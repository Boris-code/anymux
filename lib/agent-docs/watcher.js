// Finds documents agents write without asking the agent to do anything: for
// the projects the panes are in, it looks at the document directories of
// lib/agent-docs/profiles.js and announces each new file once. Works the same
// for Claude, Codex, Qoder, DeepSeek Harness or anything else that writes a
// file, including skills (superpowers) that never heard of the panel.
//
// The first look at a project only records what is already there; documents
// that existed before are never opened. A changed document is not announced
// again: a tab that shows it refreshes itself, and one the person closed stays
// closed.

import { promises as fs } from 'node:fs';
import { classifyDoc, WATCH_DIRS } from './profiles.js';
import { findProjectRoot, pathSpace, resolveGitDirs, withinRoots } from './project.js';

const PANE_REFRESH_MS = 10_000;
const ROOT_CACHE_MS = 60_000;
const MAX_PROJECTS = 32;
const MAX_FILES_PER_DIR = 200;
const MAX_PANES_PER_EVENT = 32;
const MAX_SEEN_PER_PROJECT = 5_000;
const MAX_NEW_PER_TICK = 4;
const GIT_LOCK_FRESH_MS = 60_000;
const MTIME_SAFETY_WINDOW_MS = 1_500;
const REFLOG_TAIL_BYTES = 4096;
const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const ZERO_OID_RE = /^0{40}(?:0{24})?$/;
const PLAIN_COMMIT_ACTION_RE = /^commit(?: \((?:initial|amend)\))?:/;
const REFLOG_OIDS_RE = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\s+([0-9a-f]{40}(?:[0-9a-f]{24})?)\s/i;

export class DocWatcher {
  /**
   * @param {object} options
   * @param {() => Promise<{paneId: string, windowId: string, path: string}[]>} options.listPanes
   * @param {string[]} options.roots the preview roots; projects outside them are not watched
   * @param {(event: object) => void} options.emit
   */
  constructor({ listPanes, roots, emit, space = pathSpace, now = Date.now,
    paneRefreshMs = PANE_REFRESH_MS, maxProjects = MAX_PROJECTS, maxNewPerTick = MAX_NEW_PER_TICK }) {
    this.listPanes = listPanes;
    this.roots = roots;
    this.emit = emit;
    this.space = space;
    this.now = now;
    this.paneRefreshMs = paneRefreshMs;
    this.maxProjects = maxProjects;
    this.maxNewPerTick = maxNewPerTick;
    this.projects = new Map();
    this.rootByCwd = new Map();
    this.panesAt = -Infinity;
    this.running = null;
    this.disposed = false;
  }

  /** One round: re-reads the panes now and then, looks at every project's document directories. */
  tick() {
    if (this.disposed) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this._tick().finally(() => { this.running = null; });
    return this.running;
  }

  dispose() {
    this.disposed = true;
    this.projects.clear();
    this.rootByCwd.clear();
  }

  async _tick() {
    if (this.now() - this.panesAt >= this.paneRefreshMs) await this._refreshPanes();
    for (const project of this.projects.values()) {
      if (this.disposed) return;
      if (project.gitDirs === undefined) {
        project.gitDirs = await this._resolveGitDirs(project.root);
        if (this.disposed) return;
      }
      if (project.gitDirs && await this._isGitBusy(project.gitDirs)) continue;
      const { found, hadError } = await this._scan(project.root, project);
      if (this.disposed) return;
      if (project.gitDirs && await this._isGitBusy(project.gitDirs)) continue;
      const nextHead = project.gitDirs ? await this._readGitHead(project.gitDirs, project) : null;
      if (this.disposed) return;
      if (project.gitHead && nextHead === null) continue;
      if (project.seen) {
        const prevHead = project.gitHead;
        if (nextHead !== null) project.gitHead = nextHead;
        const newPaths = [];
        for (const path of found) {
          if (!project.seen.has(path)) {
            project.seen.add(path);
            newPaths.push(path);
          }
        }
        if (newPaths.length > 0) {
          const gitTransition = await this._isGitTreeTransition(prevHead, nextHead, project.gitDirs);
          if (this.disposed) return;
          const bulkBurst = newPaths.length > this.maxNewPerTick;
          if (!gitTransition && !bulkBurst) {
            for (const path of newPaths) this._announce(project, path);
          }
        }
        if (project.seen.size > MAX_SEEN_PER_PROJECT) {
          for (const oldPath of project.seen) {
            if (!found.has(oldPath)) project.seen.delete(oldPath);
            if (project.seen.size <= MAX_SEEN_PER_PROJECT) break;
          }
        }
      } else if (!hadError) {
        project.seen = new Set(found);
        project.gitHead = nextHead;
      }
    }
  }

  async _projectRoot(cwd) {
    const cached = this.rootByCwd.get(cwd);
    if (cached && this.now() - cached.at < ROOT_CACHE_MS) return cached.root;
    const project = await findProjectRoot(cwd, this.space).catch(() => null);
    const root = project && withinRoots(project.root, this.roots, this.space) ? project.root : null;
    this.rootByCwd.set(cwd, { root, at: this.now() });
    return root;
  }

  async _refreshPanes() {
    this.panesAt = this.now();
    let panes;
    try { panes = await this.listPanes(); } catch { return; }
    if (this.disposed) return;
    const next = new Map();
    for (const pane of panes) {
      if (!pane || typeof pane.path !== 'string' || !pane.path.startsWith('/')) continue;
      const root = await this._projectRoot(pane.path);
      if (!root) continue;
      const key = this.space.key(root);
      let project = next.get(key);
      if (!project) {
        if (next.size >= this.maxProjects) continue;
        const previous = this.projects.get(key);
        project = {
          root,
          paneIds: [],
          seen: previous ? previous.seen : null,
          gitDirs: previous ? previous.gitDirs : undefined,
          gitHead: previous ? previous.gitHead : undefined,
          packedRefCache: previous ? previous.packedRefCache : null,
          dirCache: previous ? previous.dirCache : new Map(),
          headFileCache: previous ? previous.headFileCache : null,
        };
        next.set(key, project);
      }
      if (!project.paneIds.includes(pane.paneId)) project.paneIds.push(pane.paneId);
    }
    this.projects = next;
    // Directories no pane is in any more do not need their roots remembered.
    const live = new Set(panes.map((pane) => pane && pane.path));
    for (const cwd of this.rootByCwd.keys()) if (!live.has(cwd)) this.rootByCwd.delete(cwd);
  }

  async _resolveGitDirs(root) {
    const dotGit = (root === '/' ? '' : root) + '/.git';
    try {
      const info = await fs.stat(this.space.toFs(dotGit));
      return await resolveGitDirs({ root, dotGit, isFile: info.isFile() }, this.space);
    } catch {
      return null;
    }
  }

  async _isGitBusy(gitDirs) {
    for (const lockName of ['index.lock', 'HEAD.lock']) {
      try {
        const info = await fs.stat(this.space.toFs(gitDirs.gitDir + '/' + lockName));
        if (Math.abs(this.now() - info.mtimeMs) < GIT_LOCK_FRESH_MS) return true;
      } catch { /* no active lock */ }
    }
    return false;
  }

  async _resolveRefOid(gitDirs, refName, depth = 0, project = null) {
    if (depth >= 4 || !refName || refName.startsWith('/') || refName.includes('..') || /[\x00-\x1f\s]/.test(refName)) {
      return null;
    }
    const candidates = gitDirs.gitDir !== gitDirs.commonDir
      ? [gitDirs.gitDir + '/' + refName, gitDirs.commonDir + '/' + refName]
      : [gitDirs.commonDir + '/' + refName];
    for (const file of candidates) {
      try {
        const raw = (await fs.readFile(this.space.toFs(file), 'utf8')).trim();
        if (HEX_OID_RE.test(raw)) return raw.toLowerCase();
        if (raw.startsWith('ref:')) return this._resolveRefOid(gitDirs, raw.slice(4).trim(), depth + 1, project);
      } catch { /* try next candidate or packed-refs */ }
    }
    const packedPath = this.space.toFs(gitDirs.commonDir + '/packed-refs');
    try {
      const info = await fs.stat(packedPath);
      const cache = project && project.packedRefCache;
      if (cache && cache.refName === refName && cache.mtimeMs === info.mtimeMs && cache.size === info.size) {
        return cache.oid;
      }
      const packed = await fs.readFile(packedPath, 'utf8');
      let oid = null;
      for (const line of packed.split(/\r?\n/)) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx <= 0) continue;
        if (line.slice(spaceIdx + 1).trim() === refName) {
          const candidate = line.slice(0, spaceIdx).trim();
          if (HEX_OID_RE.test(candidate)) { oid = candidate.toLowerCase(); break; }
        }
      }
      if (project) project.packedRefCache = { refName, mtimeMs: info.mtimeMs, size: info.size, oid };
      return oid;
    } catch { /* no packed-refs */ }
    return null;
  }

  async _readGitHead(gitDirs, project = null) {
    const headFs = this.space.toFs(gitDirs.gitDir + '/HEAD');
    let headStat = null;
    try {
      headStat = await fs.stat(headFs);
    } catch {
      return null;
    }
    const cache = project && project.headFileCache;
    const now = this.now();
    if (
      cache
      && cache.mtimeMs === headStat.mtimeMs
      && cache.size === headStat.size
      && (now - headStat.mtimeMs) > MTIME_SAFETY_WINDOW_MS
    ) {
      if (cache.detached) return cache.result;
      if (cache.refFs) {
        try {
          const refStat = await fs.stat(cache.refFs);
          if (
            refStat.mtimeMs === cache.refMtimeMs
            && refStat.size === cache.refSize
            && (now - refStat.mtimeMs) > MTIME_SAFETY_WINDOW_MS
          ) {
            return cache.result;
          }
        } catch { /* ref file moved or packed; fall through to re-read */ }
      }
    }
    let raw;
    try {
      raw = (await fs.readFile(headFs, 'utf8')).trim();
    } catch {
      return null;
    }
    if (!raw) return null;
    if (HEX_OID_RE.test(raw)) {
      const result = { ref: null, sha: raw.toLowerCase(), reftable: null };
      if (project) project.headFileCache = { mtimeMs: headStat.mtimeMs, size: headStat.size, detached: true, result };
      return result;
    }
    if (!raw.startsWith('ref:')) return null;
    const ref = raw.slice(4).trim();
    if (ref === 'refs/heads/.invalid') {
      const parts = [];
      for (const dir of gitDirs.gitDir !== gitDirs.commonDir ? [gitDirs.gitDir, gitDirs.commonDir] : [gitDirs.commonDir]) {
        try { parts.push((await fs.readFile(this.space.toFs(dir + '/reftable/tables.list'), 'utf8')).trim()); } catch { /* ignore */ }
      }
      const result = { ref, sha: null, reftable: parts.join('\n') };
      if (project) project.headFileCache = null;
      return result;
    }
    const sha = await this._resolveRefOid(gitDirs, ref, 0, project);
    const result = { ref, sha, reftable: null };
    if (project) {
      let refFs = null;
      let refMtimeMs = 0;
      let refSize = 0;
      const candidates = gitDirs.gitDir !== gitDirs.commonDir
        ? [gitDirs.gitDir + '/' + ref, gitDirs.commonDir + '/' + ref]
        : [gitDirs.commonDir + '/' + ref];
      for (const candidate of candidates) {
        const fsPath = this.space.toFs(candidate);
        try {
          const st = await fs.stat(fsPath);
          refFs = fsPath;
          refMtimeMs = st.mtimeMs;
          refSize = st.size;
          break;
        } catch { /* try next */ }
      }
      project.headFileCache = refFs
        ? { mtimeMs: headStat.mtimeMs, size: headStat.size, detached: false, refFs, refMtimeMs, refSize, result }
        : null;
    }
    return result;
  }

  async _readLastHeadReflog(gitDirs) {
    if (!gitDirs) return null;
    let handle;
    try {
      handle = await fs.open(this.space.toFs(gitDirs.gitDir + '/logs/HEAD'), 'r');
      const { size } = await handle.stat();
      if (!size) return null;
      const len = Math.min(size, REFLOG_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await handle.read(buf, 0, len, size - len);
      const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
      const minIdx = size > len ? 1 : 0;
      for (let i = lines.length - 1; i >= minIdx; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        const tab = line.indexOf('\t');
        const meta = tab >= 0 ? line.slice(0, tab) : line;
        const message = tab >= 0 ? line.slice(tab + 1) : '';
        const match = REFLOG_OIDS_RE.exec(meta);
        if (!match) return null;
        return { oldSha: match[1].toLowerCase(), newSha: match[2].toLowerCase(), message };
      }
      return null;
    } catch {
      return null;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async _isGitTreeTransition(prevHead, nextHead, gitDirs) {
    if (!nextHead) return false;
    if (!prevHead) {
      if (!nextHead.sha && !nextHead.reftable) return false;
      const entry = await this._readLastHeadReflog(gitDirs);
      return !(entry && ZERO_OID_RE.test(entry.oldSha) && entry.newSha === nextHead.sha
        && PLAIN_COMMIT_ACTION_RE.test(entry.message));
    }
    if (prevHead.reftable !== nextHead.reftable) return true;
    if (prevHead.sha === nextHead.sha) return false;
    const entry = await this._readLastHeadReflog(gitDirs);
    if (!entry) return true;
    const oldMatches = prevHead.sha === null
      ? ZERO_OID_RE.test(entry.oldSha)
      : entry.oldSha === prevHead.sha;
    const isSinglePlainCommit = Boolean(
      oldMatches
      && entry.newSha === nextHead.sha
      && PLAIN_COMMIT_ACTION_RE.test(entry.message),
    );
    return !isSinglePlainCommit;
  }

  async _list(dir) {
    try {
      return (await fs.readdir(this.space.toFs(dir), { withFileTypes: true })).slice(0, MAX_FILES_PER_DIR);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return [];
      return null;
    }
  }

  async _scan(root, project = null) {
    const found = new Set();
    let hadError = false;
    const dirCache = project && project.dirCache instanceof Map ? project.dirCache : null;
    const now = this.now();

    for (const watch of WATCH_DIRS) {
      const base = (root === '/' ? '' : root) + '/' + watch.dir;
      const baseFs = this.space.toFs(base);
      let baseStat = null;
      try {
        baseStat = await fs.stat(baseFs);
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
          if (dirCache) dirCache.delete(base);
          continue;
        }
        hadError = true;
        continue;
      }

      const cached = dirCache ? dirCache.get(base) : null;
      const baseUnchanged = Boolean(
        cached
        && cached.mtimeMs === baseStat.mtimeMs
        && cached.ctimeMs === baseStat.ctimeMs
        && (now - baseStat.mtimeMs) > MTIME_SAFETY_WINDOW_MS,
      );

      if (watch.depth === 1) {
        if (baseUnchanged) {
          for (const docPath of cached.docs) found.add(docPath);
          continue;
        }
        const entries = await this._list(base);
        if (entries === null) {
          hadError = true;
          continue;
        }
        const docs = [];
        for (const entry of entries) {
          const path = base + '/' + entry.name;
          if ((entry.isFile() || entry.isSymbolicLink()) && classifyDoc(path)) {
            found.add(path);
            docs.push(path);
          }
        }
        if (dirCache) {
          dirCache.set(base, { mtimeMs: baseStat.mtimeMs, ctimeMs: baseStat.ctimeMs, docs });
        }
        continue;
      }

      // depth === 2: check subdirectories for watch.file
      let subdirNames = null;
      if (baseUnchanged && cached && Array.isArray(cached.subdirNames)) {
        subdirNames = cached.subdirNames;
      } else {
        const entries = await this._list(base);
        if (entries === null) {
          hadError = true;
          continue;
        }
        subdirNames = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      }

      const prevSubdirs = (cached && cached.subdirs instanceof Map) ? cached.subdirs : new Map();
      const nextSubdirs = new Map();
      for (const name of subdirNames) {
        const subDir = base + '/' + name;
        const path = subDir + '/' + watch.file;
        if (!classifyDoc(path)) continue;
        let subStat = null;
        try {
          subStat = await fs.stat(this.space.toFs(subDir));
        } catch {
          continue;
        }
        const prevSub = prevSubdirs.get(name);
        if (
          prevSub
          && prevSub.mtimeMs === subStat.mtimeMs
          && prevSub.ctimeMs === subStat.ctimeMs
          && (now - subStat.mtimeMs) > MTIME_SAFETY_WINDOW_MS
        ) {
          nextSubdirs.set(name, prevSub);
          if (prevSub.hasDoc) found.add(path);
          continue;
        }
        let hasDoc = false;
        try {
          hasDoc = (await fs.stat(this.space.toFs(path))).isFile();
        } catch { /* not written yet */ }
        if (hasDoc) found.add(path);
        nextSubdirs.set(name, { mtimeMs: subStat.mtimeMs, ctimeMs: subStat.ctimeMs, hasDoc });
      }
      if (dirCache) {
        dirCache.set(base, {
          mtimeMs: baseStat.mtimeMs,
          ctimeMs: baseStat.ctimeMs,
          subdirNames,
          subdirs: nextSubdirs,
        });
      }
    }
    return { found, hadError };
  }

  _announce(project, path) {
    const profile = classifyDoc(path);
    if (!profile) return;
    this.emit({
      type: 'open-file',
      path,
      // A shared project directory identifies candidates, not which agent wrote it.
      paneId: project.paneIds.length === 1 ? project.paneIds[0] : null,
      paneIds: project.paneIds.slice(0, MAX_PANES_PER_EVENT),
      placement: 'dock',
      activate: profile.open !== 'background',
      origin: 'agent-doc',
      kind: profile.kind,
      owner: profile.owner,
    });
  }
}
