import { Router } from 'express';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { access, lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { IS_WINDOWS, toPosixPath } from '../msys.js';
import { SENSITIVE_PATTERNS, detectShebangLanguage, getFileInfo, getSizeLimit, pathKey } from './files.js';
import { requireSameOrigin } from './same-origin.js';
import { diagnostics } from '../diagnostics.js';
import {
  bootstrapAntigravityPaneRepos,
  discoverPaneRepos,
  formatDisplayPath,
  inspectRepoIdentity,
  invalidateRepoIdentityCache,
} from '../git/repo-discovery.js';

// The git block: status, diffs, line staging, history and commits for the
// repository that contains a path the panel can already preview. Every git
// call runs on this machine; other machines get the same API through /n/.

const READ_TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_STDERR = 1024 * 1024;
const MAX_CLAUDE_OUTPUT = 64 * 1024;
const PANE_FIELD_SEP = '=:=';
const MAX_DIFF_FOR_MESSAGE = 60 * 1024;
const LOG_LIMIT_MAX = 1000;
// A commit's whole diff comes with it only up to this size; past it, file by file.
const SHOW_INLINE_BYTES = 256 * 1024;
const SHOW_HEADER = '%H%n%an <%ae>%n%ad%n%n%B';
// A merge is shown against its first parent, as its own commit's changes.
const SHOW_CHANGES = ['-M', '--diff-merges=first-parent'];

class GitError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * Runs git and resolves its stdout; `allowExit` lists non-zero codes that still count as success.
 * `raw` resolves the bytes instead of text. Past `outputLimit` bytes git is stopped and
 * the call fails with `output_too_large`.
 */
export function runGit(cwd, args, { input = null, allowExit = [], timeout = READ_TIMEOUT_MS, env = {}, raw = false, outputLimit = MAX_OUTPUT, literalPathspecs = true } = {}) {
  const began = performance.now();
  return new Promise((resolve, reject) => {
    const gitArgs = [...(literalPathspecs ? ['--literal-pathspecs'] : []), '-c', 'core.quotepath=off', ...args];
    const child = spawn('git', gitArgs, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', ...env },
      windowsHide: true,
    });
    const out = [];
    const err = [];
    let size = 0;
    let errSize = 0;
    let timedOut = false;
    let maxOutput = false;
    let reported = false;
    const report = (code, signal, transportCode) => {
      if (reported) return;
      reported = true;
      diagnostics.record('command', { provider: 'git', operation: args[0], durationMs: performance.now() - began,
        stdoutBytes: size, stderrBytes: errSize, exitCode: code, signal, code: transportCode,
        timedOut, maxOutput, outcome: code === 0 || allowExit.includes(code) ? 'ok' : 'error' });
    };
    let killTimer = null;
    const stopChild = () => {
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, 2000);
        killTimer.unref?.();
      }
    };
    const timer = setTimeout(() => {
      if (!maxOutput) timedOut = true;
      stopChild();
    }, timeout);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > outputLimit) { maxOutput = true; stopChild(); }
      else out.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      const remaining = MAX_STDERR - errSize;
      errSize += chunk.length;
      if (remaining > 0) {
        err.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      report(null, null, error.code);
      reject(new GitError(error.code === 'ENOENT' ? 'git_not_installed' : error.message, 500));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      report(code, signal);
      if (maxOutput) return reject(new GitError('output_too_large', 413));
      if (timedOut) return reject(new GitError('git_timeout', 504));
      const bytes = Buffer.concat(out);
      if (code === 0 || allowExit.includes(code)) return resolve(raw ? bytes : bytes.toString('utf8'));
      const stderrText = Buffer.concat(err).toString('utf8').trim();
      const stdoutText = raw ? '' : bytes.toString('utf8').trim();
      const message = stderrText || (stdoutText ? stdoutText.slice(-1500) : '') || `git exited with ${code}`;
      reject(new GitError(message, 400));
    });
    child.stdin.on('error', () => {});
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** Parses `git status --porcelain=v1 -b -z`. */
export function parseStatus(output) {
  const parts = output.split('\0');
  const result = { branch: null, upstream: null, ahead: 0, behind: 0, detached: false, files: [] };
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    if (entry.startsWith('## ')) {
      const head = entry.slice(3);
      const track = /\[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?\]/.exec(head);
      if (track) {
        result.ahead = Number(track[1] || 0);
        result.behind = Number(track[2] || 0);
      }
      const names = head.replace(/\s*\[.*\]$/, '');
      if (names.startsWith('No commits yet on ')) result.branch = names.slice('No commits yet on '.length);
      else if (names.startsWith('HEAD (no branch)')) result.detached = true;
      else {
        const [branch, upstream] = names.split('...');
        result.branch = branch;
        result.upstream = upstream || null;
      }
      continue;
    }
    const x = entry[0];
    const y = entry[1];
    const path = entry.slice(3);
    let from = null;
    // A rename or copy is followed by its source path.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') from = parts[++i] || null;
    const untracked = x === '?' && y === '?';
    const conflicted = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    result.files.push({
      path,
      from,
      index: x,
      worktree: y,
      staged: !untracked && x !== ' ' && x !== '!',
      unstaged: untracked || (y !== ' ' && y !== '!'),
      untracked,
      conflicted,
    });
  }
  return result;
}

/** Changed line ranges of a working file against HEAD, from `git diff -U0`. */
export function parseLineChanges(diff) {
  const changes = [];
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let match;
  while ((match = re.exec(diff))) {
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    if (newCount === 0) {
      // Pure deletion: mark the line after which lines disappeared.
      changes.push({ type: 'deleted', start: Math.max(newStart, 1), end: Math.max(newStart, 1) });
    } else {
      changes.push({ type: oldCount === 0 ? 'added' : 'modified', start: newStart, end: newStart + newCount - 1 });
    }
  }
  return changes;
}

/** Parses `git log --graph` rows written with the RECORD format below. */
export function parseLog(output) {
  return output.split('\n').filter((line) => line.length > 0).map((line) => {
    const at = line.indexOf('\x1f');
    if (at === -1) return { graph: line, commit: null };
    const [hash, short, author, date, refs, subject, parents] = line.slice(at + 1).split('\x1f');
    return {
      graph: line.slice(0, at),
      commit: { hash, short, author, date, refs: refs ? refs.split(', ').filter(Boolean) : [], subject,
        ...(parents === undefined ? {} : { parents: parents.split(' ').filter(Boolean) }) },
    };
  });
}

const RECORD = '%x1f%H%x1f%h%x1f%an%x1f%ar%x1f%D%x1f%s%x1f%P';

/** Parses `for-each-ref` rows written with the format in GET /branches. */
export function parseBranches(output) {
  return output.split('\n').filter(Boolean).map((line) => {
    const [head, ref, name, upstream, track, date, subject, hash = '', short = ''] = line.split('\x1f');
    const ahead = /ahead (\d+)/.exec(track || '');
    const behind = /behind (\d+)/.exec(track || '');
    return {
      name,
      remote: ref.startsWith('refs/remotes/'),
      current: head === '*',
      upstream: upstream || null,
      gone: (track || '').includes('gone'),
      ahead: ahead ? Number(ahead[1]) : 0,
      behind: behind ? Number(behind[1]) : 0,
      date,
      subject,
      hash: hash || null,
      short: short || null,
    };
  }).filter((branch) => !(branch.remote && branch.name.endsWith('/HEAD')) && branch.name !== 'origin');
}

/** Rejects names git would refuse or read as an option. */
export function validBranchName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 250 && !name.startsWith('-')
    && !/[\s~^:?*[\\\0]|\.\.|@\{|\/\/|\.lock$|\/$|\.$/.test(name);
}

export function validCommit(commit) {
  return typeof commit === 'string' && /^[0-9a-f]{4,64}$/i.test(commit);
}

export function validRef(ref) {
  return ref === 'HEAD' || validCommit(ref) || validBranchName(ref);
}

export function validTagName(name) {
  return validBranchName(name);
}

export function validStashRef(ref) {
  return typeof ref === 'string' && /^stash@\{\d+\}$/.test(ref);
}

const CONFLICT_MAX_BYTES = 4 * 1024 * 1024;

/** Parses standard Git and diff3 conflict markers inside one file. */
export function parseConflictBlocks(content) {
  const text = String(content || '');
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks = [];
  let i = 0;
  let id = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.startsWith('<<<<<<<')) {
      i += 1;
      continue;
    }
    const startLine = i;
    const oursLabel = line.slice(7).trim();
    const ours = [];
    const base = [];
    const theirs = [];
    let section = 'ours';
    let closed = false;
    let theirsLabel = '';
    i += 1;
    while (i < lines.length) {
      const cur = lines[i];
      if (section === 'ours' && cur.startsWith('|||||||')) {
        section = 'base';
      } else if ((section === 'ours' || section === 'base') && cur.startsWith('=======')) {
        section = 'theirs';
      } else if (section === 'theirs' && cur.startsWith('>>>>>>>')) {
        theirsLabel = cur.slice(7).trim();
        closed = true;
        break;
      } else if (section === 'ours') {
        ours.push(cur);
      } else if (section === 'base') {
        base.push(cur);
      } else {
        theirs.push(cur);
      }
      i += 1;
    }
    if (!closed) break;
    blocks.push({
      id: id++,
      startLine,
      endLine: i,
      oursLabel: oursLabel || 'HEAD',
      theirsLabel: theirsLabel || 'incoming',
      ours: ours.join('\n'),
      base: base.length ? base.join('\n') : null,
      theirs: theirs.join('\n'),
    });
    i += 1;
  }
  return { hasConflicts: blocks.length > 0, blocks };
}

/** Applies per-block resolution choices ('ours' | 'theirs' | 'both') while preserving unrelated lines. */
export function applyConflictResolutions(content, choices) {
  const eol = String(content || '').includes('\r\n') ? '\r\n' : '\n';
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const { blocks } = parseConflictBlocks(content);
  const choiceMap = choices && typeof choices === 'object' ? choices : {};
  const out = [];
  let cursor = 0;
  let remaining = 0;
  for (const block of blocks) {
    while (cursor < block.startLine) out.push(lines[cursor++]);
    const picked = choiceMap[block.id] ?? choiceMap[String(block.id)];
    if (picked === 'ours') {
      if (block.ours.length > 0) out.push(block.ours);
    } else if (picked === 'theirs') {
      if (block.theirs.length > 0) out.push(block.theirs);
    } else if (picked === 'both') {
      if (block.ours.length > 0) out.push(block.ours);
      if (block.theirs.length > 0) out.push(block.theirs);
    } else {
      remaining += 1;
      for (let j = block.startLine; j <= block.endLine; j += 1) out.push(lines[j]);
    }
    cursor = block.endLine + 1;
  }
  while (cursor < lines.length) out.push(lines[cursor++]);
  return { content: out.join(eol), remaining };
}

function fileList(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2000) throw new GitError('invalid_files');
  for (const file of value) {
    if (typeof file !== 'string' || !file || file.includes('\0')) throw new GitError('invalid_files');
  }
  return value;
}

/** A short subject from the staged diff when no agent CLI is available. */
export function fallbackCommitMessage(nameStatus) {
  const rows = nameStatus.split('\n').map((line) => line.split('\t')).filter((row) => row.length >= 2);
  if (rows.length === 0) return '';
  const verbs = { A: 'add', D: 'remove', M: 'update', R: 'rename' };
  const kinds = new Set(rows.map((row) => row[0][0]));
  const verb = kinds.size === 1 ? (verbs[[...kinds][0]] || 'update') : 'update';
  const names = rows.map((row) => row[row.length - 1].split('/').pop());
  const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
  return `chore: ${verb} ${shown}`;
}

function generateWithClaude(diff, cwd) {
  const prompt = 'Write a git commit message for the staged diff below. Use a conventional-commit style subject '
    + 'line under 72 characters, then optionally a blank line and a short body. Output only the message.\n\n' + diff;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('claude', ['-p'], { cwd, windowsHide: true, env: process.env, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    const out = [];
    let outSize = 0;
    let truncated = false;
    const timer = setTimeout(() => child.kill(), 90_000);
    timer.unref?.();
    child.stderr?.resume?.();
    child.stdout.on('data', (chunk) => {
      const remaining = MAX_CLAUDE_OUTPUT - outSize;
      outSize += chunk.length;
      if (remaining > 0) {
        out.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
      } else if (!truncated) {
        truncated = true;
        child.kill();
      }
    });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = Buffer.concat(out).toString('utf8').trim();
      resolve(code === 0 && !truncated && text ? text : null);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

/**
 * The files a commit changed, from `--name-status -z` and `--numstat -z` of the same
 * diff. Binary files have no line counts.
 */
export function parseCommitFiles(nameStatus, numstat) {
  const counts = new Map();
  const stats = numstat.split('\0');
  for (let i = 0; i < stats.length;) {
    const head = stats[i++].replace(/^\n+/, '');
    if (!head) continue;
    const [added, removed, path] = head.split('\t');
    // A rename has no path here: the old and new names follow.
    let key = path;
    if (path === '') {
      i += 1;
      key = stats[i++];
    }
    const binary = added === '-';
    counts.set(key, { added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), binary });
  }
  const files = [];
  const names = nameStatus.split('\0');
  for (let i = 0; i < names.length;) {
    const code = names[i++].replace(/^\n+/, '');
    if (!code) continue;
    const status = code.charAt(0);
    const from = status === 'R' || status === 'C' ? names[i++] : null;
    const path = names[i++];
    files.push({ path, from, status, ...(counts.get(path) || { added: 0, removed: 0, binary: false }) });
  }
  return files;
}

/** A path inside the repository, as git names it: relative, and never above the root. */
export function repoPath(file) {
  const path = String(file || '');
  if (!path || path.startsWith('/') || /[\0\n]/.test(path) || path.split('/').includes('..')) {
    throw new GitError('invalid_path');
  }
  return path;
}

/**
 * `git cat-file` name for a file as one version has it: `INDEX` for the staging
 * area, otherwise HEAD or a commit id, either with `^` for its first parent.
 */
export function blobSpec(rev, file) {
  const path = repoPath(file);
  const version = String(rev || '');
  if (version === 'INDEX') return `:${path}`;
  if (!/^(HEAD|[0-9a-f]{4,64})\^?$/i.test(version)) throw new GitError('invalid_revision');
  return `${version}:${path}`;
}

/** Size of the blob, or 404 when that version has no such file. */
async function blobSize(root, spec) {
  const line = (await runGit(root, ['cat-file', '--batch-check'], { input: `${spec}\n` })).trim();
  const match = /^[0-9a-f]+ blob (\d+)$/.exec(line);
  if (!match) throw new GitError('not_in_revision', 404);
  return Number(match[1]);
}

export const SUMMARY_CACHE_TTL_MS = 20_000;
const PANE_REPOS_LIMIT = 20;
const PANE_REPOS_SOFT_CAP = 12;
const SUMMARY_CONCURRENCY = 6;

async function readGitMetaSignature(gitDirNative) {
  if (!gitDirNative) return '';
  const [headStat, indexStat] = await Promise.all([
    stat(resolve(gitDirNative, 'HEAD')).catch(() => null),
    stat(resolve(gitDirNative, 'index')).catch(() => null),
  ]);
  const headPart = headStat ? `${headStat.mtimeMs}:${headStat.size}` : 'none';
  const indexPart = indexStat ? `${indexStat.mtimeMs}:${indexStat.size}` : 'none';
  return `${headPart}|${indexPart}`;
}

const PANE_SOURCE_RANK = {
  cwd: 0,
  'agent-write': 1,
  worktree: 2,
  workspace: 3,
  'agent-read': 4,
};

function paneRepoSortRank(item) {
  if (item.source === 'cwd') return 0;
  if (item.dirtyCount > 0) {
    if (item.source === 'agent-write') return 1;
    if (item.source === 'worktree') return 2;
    if (item.source === 'workspace') return 3;
    return 7;
  }
  if (item.source === 'agent-write') return 4;
  if (item.source === 'worktree') return 5;
  if (item.source === 'workspace') return 6;
  return 8;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function createGitRouter({ pathGuard, generateMessage = generateWithClaude, broadcast, resolveSource, recordGitArrival = null, tmux = null, paneRepoTracker = null, roots = [], getLivePanes = null }) {
  const router = Router();
  router.use(requireSameOrigin);
  const summaryCache = new Map();

  function invalidateSummary(rootPath) {
    if (!rootPath) {
      summaryCache.clear();
      invalidateRepoIdentityCache();
      return;
    }
    const display = IS_WINDOWS ? toPosixPath(rootPath) : rootPath;
    const resolved = resolve(rootPath);
    let canonical = null;
    try {
      const nativePath = pathGuard.toNative ? pathGuard.toNative(display) : display;
      const real = realpathSync(nativePath);
      canonical = IS_WINDOWS ? toPosixPath(real) : real;
    } catch { /* ignore if deleted */ }
    summaryCache.delete(display);
    summaryCache.delete(resolved);
    if (canonical) summaryCache.delete(canonical);
    for (const [k, entry] of summaryCache.entries()) {
      if (entry.data?.root === display || (canonical && entry.data?.root === canonical)) {
        summaryCache.delete(k);
      }
    }
    invalidateRepoIdentityCache(display);
    if (canonical && canonical !== display) invalidateRepoIdentityCache(canonical);
  }
  router.invalidateSummary = invalidateSummary;

  async function repoSummary(rootPath) {
    const rawKey = IS_WINDOWS ? toPosixPath(rootPath) : rootPath;
    const nativeInput = pathGuard.toNative ? pathGuard.toNative(rawKey) : rawKey;
    const canonicalNative = await realpath(nativeInput).catch(() => resolve(nativeInput));
    const key = IS_WINDOWS ? toPosixPath(canonicalNative) : canonicalNative;
    const cached = summaryCache.get(key);
    const now = Date.now();
    if (cached && now - cached.at < SUMMARY_CACHE_TTL_MS) {
      let valid = true;
      if (cached.gitDirNative) {
        const currentSig = await readGitMetaSignature(cached.gitDirNative);
        if (currentSig && cached.gitMetaSig && currentSig !== cached.gitMetaSig) {
          valid = false;
        }
      }
      if (valid) {
        summaryCache.delete(key);
        summaryCache.set(key, cached);
        return cached.data;
      }
    }

    const [rawStatus, identity] = await Promise.all([
      runGit(canonicalNative, ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=normal'], {
        env: { GIT_OPTIONAL_LOCKS: '0' },
        timeout: 5000,
      }),
      inspectRepoIdentity(canonicalNative, { runGit }),
    ]);
    const parsed = parseStatus(rawStatus);
    const data = {
      root: identity.root,
      mainRoot: identity.mainRoot,
      repoName: identity.repoName,
      isWorktree: identity.isWorktree,
      hasWorktrees: identity.hasWorktrees,
      worktreeName: identity.worktreeName,
      branch: parsed.branch,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      detached: parsed.detached,
      dirtyCount: parsed.files.length,
    };
    const gitDirNative = identity.gitDir
      ? (pathGuard.toNative ? pathGuard.toNative(identity.gitDir) : identity.gitDir)
      : resolve(canonicalNative, '.git');
    const gitMetaSig = await readGitMetaSignature(gitDirNative);
    const entry = { at: now, data, gitDirNative, gitMetaSig };
    summaryCache.delete(key);
    summaryCache.set(key, entry);
    if (identity.root && identity.root !== key) {
      summaryCache.delete(identity.root);
      summaryCache.set(identity.root, entry);
    }
    while (summaryCache.size > 256) {
      summaryCache.delete(summaryCache.keys().next().value);
    }
    return data;
  }

  async function repo(req) {
    const source = req.method === 'GET' ? req.query : (req.body || {});
    const target = await pathGuard.resolve(source.path, source.paneId);
    if (target.error) throw new GitError(target.error, target.status);
    const dir = target.stat.isDirectory() ? target.nativePath : dirname(target.nativePath);
    let root;
    try {
      root = (await runGit(dir, ['rev-parse', '--show-toplevel'])).trim();
    } catch (error) {
      if (error.message === 'git_not_installed') throw error;
      throw new GitError('not_a_git_repository', 404);
    }
    return { root, display: IS_WINDOWS ? toPosixPath(root) : root, target };
  }

  const route = (fn) => async (req, res) => {
    try {
      res.json({ success: true, data: await fn(req), error: null });
    } catch (error) {
      res.status(error.status || 500).json({ success: false, data: null, error: error.message });
    }
  };

  async function safeRepoFile(root, file) {
    const rel = repoPath(file);
    if (rel.includes('\\') || isAbsolute(rel)) throw new GitError('invalid_path');
    const abs = resolve(root, rel);
    const diff = relative(root, abs);
    if (!diff || diff.startsWith('..') || isAbsolute(diff)) throw new GitError('invalid_path');

    const realRoot = await realpath(root).catch(() => resolve(root));
    const parentReal = await realpath(dirname(abs)).catch((error) => {
      if (error?.code === 'ENOENT') throw new GitError('not_found', 404);
      throw new GitError('invalid_path');
    });
    const relParent = relative(realRoot, parentReal);
    if (relParent.startsWith('..') || isAbsolute(relParent)) {
      throw new GitError('access_denied', 403);
    }

    let lst;
    try {
      lst = await lstat(abs);
    } catch (error) {
      if (error?.code === 'ENOENT') throw new GitError('not_found', 404);
      throw new GitError('invalid_path');
    }
    if (lst.isSymbolicLink()) {
      throw new GitError('access_denied', 403);
    }
    if (!lst.isFile()) {
      throw new GitError('not_found', 404);
    }

    const canonicalAbs = resolve(parentReal, basename(abs));
    const absPosix = pathKey(IS_WINDOWS ? toPosixPath(abs) : abs);
    const canonicalPosix = pathKey(IS_WINDOWS ? toPosixPath(canonicalAbs) : canonicalAbs);
    if (SENSITIVE_PATTERNS.some((p) => p.test(absPosix) || p.test(canonicalPosix))) {
      throw new GitError('access_denied', 403);
    }

    const canonicalRel = IS_WINDOWS ? toPosixPath(relative(realRoot, canonicalAbs)) : relative(realRoot, canonicalAbs);
    if (!canonicalRel || canonicalRel.startsWith('..') || isAbsolute(canonicalRel)) {
      throw new GitError('access_denied', 403);
    }

    return { rel: canonicalRel, abs: canonicalAbs };
  }

  async function detectOperationState(root) {
    const gitDirRaw = (await runGit(root, ['rev-parse', '--git-dir'], { env: { GIT_OPTIONAL_LOCKS: '0' } })).trim();
    const gitDir = resolve(root, gitDirRaw);
    const exists = (name) => access(resolve(gitDir, name)).then(() => true, () => false);
    const [hasMerge, hasRebaseMerge, hasRebaseApply, hasCherryPick, hasRevert] = await Promise.all([
      exists('MERGE_HEAD'),
      exists('rebase-merge'),
      exists('rebase-apply'),
      exists('CHERRY_PICK_HEAD'),
      exists('REVERT_HEAD'),
    ]);
    if (hasMerge) {
      const msg = await readFile(resolve(gitDir, 'MERGE_MSG'), 'utf8').catch(() => '');
      const first = msg.split('\n')[0]?.trim() || '';
      return { kind: 'merge', message: first };
    }
    if (hasRebaseMerge || hasRebaseApply) return { kind: 'rebase' };
    if (hasCherryPick) return { kind: 'cherry-pick' };
    if (hasRevert) return { kind: 'revert' };
    return null;
  }

  async function conflictedFiles(root) {
    const out = await runGit(root, ['diff', '--name-only', '--diff-filter=U'], { allowExit: [1] }).catch(() => '');
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  router.get('/status', route(async (req) => {
    const { root, display } = await repo(req);
    const [rawStatus, identity, mergeState, rawStashCount, rawRemotes] = await Promise.all([
      runGit(root, ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=all'], {
        env: { GIT_OPTIONAL_LOCKS: '0' },
      }),
      inspectRepoIdentity(root, { runGit }).catch(() => null),
      detectOperationState(root).catch(() => null),
      runGit(root, ['rev-list', '--walk-reflogs', '--count', 'refs/stash'], {
        allowExit: [128],
        env: { GIT_OPTIONAL_LOCKS: '0' },
      }).catch(() => '0'),
      runGit(root, ['remote'], {
        env: { GIT_OPTIONAL_LOCKS: '0' },
      }).catch(() => ''),
    ]);
    const status = parseStatus(rawStatus);
    const stashCount = Number.parseInt(String(rawStashCount || '0').trim(), 10) || 0;
    const remotes = [...new Set(String(rawRemotes || '').split('\n').map((s) => s.trim()).filter(Boolean))];
    let head = null;
    try {
      const [fullHash, hash, subject] = (await runGit(root, ['log', '-1', '--format=%H%x1f%h%x1f%s'])).trim().split('\x1f');
      head = { hash, fullHash, subject };
    } catch {
      // No commits yet.
    }
    return {
      root: display,
      mainRoot: identity ? identity.mainRoot : display,
      repoName: identity ? identity.repoName : basename(display),
      isWorktree: identity ? identity.isWorktree : false,
      hasWorktrees: identity ? identity.hasWorktrees : false,
      worktreeName: identity ? identity.worktreeName : null,
      displayPath: formatDisplayPath(display),
      head,
      remotes,
      mergeState,
      stashCount,
      ...status,
    };
  }));

  router.get('/pane-repos', route(async (req) => {
    const rawList = String(req.query.paneIds || req.query.paneId || '');
    const paneIds = [...new Set(rawList.split(',').map((s) => s.trim()).filter((id) => /^%\d+$/.test(id)))].slice(0, 16);
    if (!paneIds.length) throw new GitError('invalid_pane', 400);

    if (paneRepoTracker?.whenReady) {
      await paneRepoTracker.whenReady().catch(() => {});
    }

    const liveMetaByPane = new Map();
    let needsTmuxFallback = true;
    const monitorPanes = typeof getLivePanes === 'function' ? getLivePanes() : null;
    if (Array.isArray(monitorPanes) && monitorPanes.length > 0) {
      const byId = new Map();
      for (const p of monitorPanes) {
        if (p?.paneId) byId.set(String(p.paneId).trim(), p);
      }
      needsTmuxFallback = false;
      for (const paneId of paneIds) {
        const desc = byId.get(paneId);
        if (desc && typeof desc.path === 'string' && desc.path.trim()) {
          liveMetaByPane.set(paneId, {
            cwd: desc.path.trim(),
            agentType: String(desc.agentType || '').trim(),
            agentSession: String(desc.sessionAgentId || '').trim(),
          });
        } else {
          needsTmuxFallback = true;
        }
      }
    }

    if (needsTmuxFallback && tmux?.run) {
      try {
        const out = String(await tmux.run([
          'list-panes', '-a', '-F',
          `#{pane_id}${PANE_FIELD_SEP}#{pane_current_path}${PANE_FIELD_SEP}#{@anymux_agent_type}${PANE_FIELD_SEP}#{@anymux_agent_session}`,
        ]));
        for (const line of out.split('\n')) {
          if (!line) continue;
          const parts = line.split(PANE_FIELD_SEP);
          const id = parts[0] || '';
          const agentSession = parts.length >= 4 ? parts[parts.length - 1] : '';
          const agentType = parts.length >= 4 ? parts[parts.length - 2] : (parts[2] || '');
          const cwd = parts.length >= 4 ? parts.slice(1, parts.length - 2).join(PANE_FIELD_SEP) : (parts[1] || '');
          const trimmedId = id.trim();
          const trimmedCwd = cwd.trim();
          if (trimmedId) {
            liveMetaByPane.set(trimmedId, {
              cwd: trimmedCwd,
              agentType: agentType.trim(),
              agentSession: agentSession.trim(),
            });
          }
        }
      } catch { /* fall back per pane via pathGuard */ }
    }

    const paneDiscoveries = await Promise.all(paneIds.map(async (paneId) => {
      const meta = liveMetaByPane.get(paneId);
      const liveCwd = meta?.cwd || '';
      let resolvedCwd = '';
      if (liveCwd) {
        const checked = await pathGuard.resolve(liveCwd).catch(() => null);
        if (checked && !checked.error && checked.stat?.isDirectory()) {
          resolvedCwd = IS_WINDOWS ? toPosixPath(checked.realPath) : checked.realPath;
        }
      } else {
        const checked = await pathGuard.resolve('.', paneId).catch(() => null);
        if (checked && !checked.error && checked.stat?.isDirectory()) {
          resolvedCwd = IS_WINDOWS ? toPosixPath(checked.realPath) : checked.realPath;
        }
      }
      if (!resolvedCwd) return { paneId, cwd: '', candidates: [] };
      if (
        paneRepoTracker
        && paneRepoTracker.getPaneRepos(paneId).length === 0
        && meta?.agentType === 'antigravity'
        && meta?.agentSession
      ) {
        await bootstrapAntigravityPaneRepos({
          paneId,
          sessionId: meta.agentSession,
          tracker: paneRepoTracker,
        }).catch(() => {});
      }
      const discovered = await discoverPaneRepos({
        paneId,
        cwd: resolvedCwd,
        roots,
        tracker: paneRepoTracker,
        runGit: (dir, args, opts) => runGit(pathGuard.toNative ? pathGuard.toNative(dir) : dir, args, opts),
      });
      return { paneId, cwd: discovered.cwd, candidates: discovered.candidates };
    }));

    const uniqueRoots = [];
    const seenRoots = new Set();
    const maxCands = paneDiscoveries.reduce((max, item) => Math.max(max, item.candidates.length), 0);
    for (let idx = 0; idx < maxCands && uniqueRoots.length < 32; idx += 1) {
      for (const item of paneDiscoveries) {
        const cand = item.candidates[idx];
        if (!cand || seenRoots.has(cand.root)) continue;
        seenRoots.add(cand.root);
        uniqueRoots.push(cand.root);
        if (uniqueRoots.length >= 32) break;
      }
    }

    const summaries = new Map();
    await mapWithConcurrency(uniqueRoots, SUMMARY_CONCURRENCY, async (repoRoot) => {
      try {
        const summary = await repoSummary(repoRoot);
        summaries.set(repoRoot, summary);
      } catch { /* skip transient or deleted repos */ }
    });

    const panes = {};
    for (const item of paneDiscoveries) {
      let repos = [];
      for (const cand of item.candidates) {
        const summary = summaries.get(cand.root);
        if (!summary) continue;
        repos.push({
          ...summary,
          source: cand.source,
          lastTouchedAt: cand.lastTouchedAt,
          displayPath: formatDisplayPath(summary.root, { cwd: item.cwd }),
        });
      }
      repos.sort((a, b) => {
        const ra = paneRepoSortRank(a);
        const rb = paneRepoSortRank(b);
        if (ra !== rb) return ra - rb;
        if (a.lastTouchedAt !== b.lastTouchedAt) return b.lastTouchedAt - a.lastTouchedAt;
        const sa = PANE_SOURCE_RANK[a.source] ?? 9;
        const sb = PANE_SOURCE_RANK[b.source] ?? 9;
        if (sa !== sb) return sa - sb;
        return a.repoName.localeCompare(b.repoName) || a.root.localeCompare(b.root);
      });
      if (repos.length > PANE_REPOS_SOFT_CAP) {
        const keep = [];
        const cleanReads = [];
        for (const r of repos) {
          if (r.source === 'agent-read' && r.dirtyCount === 0) cleanReads.push(r);
          else keep.push(r);
        }
        const roomForReads = Math.max(0, PANE_REPOS_LIMIT - keep.length);
        repos = keep.slice(0, PANE_REPOS_LIMIT).concat(cleanReads.slice(0, roomForReads));
      }
      panes[item.paneId] = { cwd: item.cwd, repos };
    }
    return { panes };
  }));

  router.get('/diff', route(async (req) => {
    const { root } = await repo(req);
    const file = req.query.file;
    if (typeof file !== 'string' || !file) throw new GitError('invalid_files');
    const context = ['-U3', '--no-color', '--no-ext-diff'];
    if (req.query.untracked === '1') {
      // Untracked files have no index entry; diff them against nothing.
      const { rel } = await safeRepoFile(root, file);
      return { diff: await runGit(root, ['diff', '--no-index', ...context, '--', IS_WINDOWS ? 'NUL' : '/dev/null', rel], { allowExit: [1] }) };
    }
    const rel = repoPath(file);
    const args = req.query.staged === '1' ? ['diff', '--cached', ...context, '--', rel] : ['diff', ...context, '--', rel];
    return { diff: await runGit(root, args) };
  }));

  router.get('/line-changes', route(async (req) => {
    const { root, target } = await repo(req);
    if (!target.stat.isFile()) throw new GitError('Not a regular file');
    const file = target.nativePath;
    const tracked = await runGit(root, ['ls-files', '--error-unmatch', '--', file], { allowExit: [1] });
    if (!tracked.trim()) {
      const ignored = await runGit(root, ['check-ignore', '-q', '--', file], { allowExit: [1] }).then(() => true, () => false);
      return { tracked: false, changes: [] , untracked: !ignored };
    }
    const diff = await runGit(root, ['diff', '-U0', '--no-color', '--no-ext-diff', 'HEAD', '--', file], { allowExit: [128] })
      .catch(() => runGit(root, ['diff', '-U0', '--no-color', '--no-ext-diff', '--', file]));
    return { tracked: true, changes: parseLineChanges(diff) };
  }));

  // Resolve HEAD/abbreviations here, before delivery: the preview must never
  // drift to a later commit while its window is in the background.
  router.post('/open', route(async (req) => {
    const { paneId, commit = 'HEAD', activate = true } = req.body || {};
    if (typeof activate !== 'boolean') throw new GitError('invalid_activate');
    if (paneId != null && (typeof paneId !== 'string' || !/^%\d+$/.test(paneId))) throw new GitError('invalid_pane');
    if (typeof commit !== 'string' || !/^(HEAD|[0-9a-f]{4,64})$/i.test(commit)) throw new GitError('invalid_commit');
    const { root, display } = await repo(req);
    const hash = (await runGit(root, ['rev-parse', '--verify', `${commit}^{commit}`])).trim();
    if (!broadcast) throw new GitError('preview_unavailable', 503);
    if (!resolveSource) throw new GitError('preview_source_unavailable', 503);
    const source = await resolveSource(req.body || {});
    if (source.paneId) paneRepoTracker?.recordRepo(source.paneId, display, { kind: 'write' });
    let persistence = {};
    if (typeof recordGitArrival === 'function') {
      const recorded = await recordGitArrival({ path: display, commit: hash, activate, ...source }).catch(() => null);
      if (recorded) {
        persistence = {
          dockRevision: recorded.revision,
          noticeId: recorded.notice?.id || null,
          serverPersisted: true,
        };
      }
    }
    const payload = { path: display, commit: hash, ...source, activate, ...persistence };
    broadcast({ type: 'open-git', ...payload });
    return payload;
  }));

  router.get('/log', route(async (req) => {
    const { root } = await repo(req);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 200, 1), LOG_LIMIT_MAX);
    const orderFlag = req.query.order === 'topo' ? '--topo-order' : '--date-order';
    const args = ['log', '--graph', orderFlag, `--format=${RECORD}`, '-n', String(limit)];
    if (req.query.firstParent === '1') args.push('--first-parent');
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 200) : '';
    if (search) args.push('--fixed-strings', '-i', `--grep=${search}`);
    if (req.query.commit) {
      if (!validCommit(req.query.commit)) throw new GitError('invalid_commit');
      args.push(req.query.commit, '--');
      return { rows: parseLog(await runGit(root, args)) };
    }
    if (req.query.ref) {
      if (!validRef(req.query.ref)) throw new GitError('invalid_revision');
      args.push(req.query.ref, '--');
    } else if (req.query.scope === 'current' || req.query.all === '0') {
      // HEAD only
    } else if (req.query.scope === 'local') {
      args.push('--branches');
    } else {
      if (req.query.excludeReleases === '1') args.push('--exclude=refs/remotes/origin/releases/*');
      args.push('--all');
    }
    try {
      return { rows: parseLog(await runGit(root, args)) };
    } catch {
      return { rows: [] };
    }
  }));

  router.get('/show', route(async (req) => {
    const { root } = await repo(req);
    const commit = String(req.query.commit || '');
    if (!/^[0-9a-f]{4,64}$/i.test(commit)) throw new GitError('invalid_commit');
    // All at once: the whole diff is cut off past its limit, so a small commit still
    // takes one round and a large one costs no more than that much of it.
    const [header, nameStatus, numstat, whole] = await Promise.all([
      runGit(root, ['show', '-s', `--format=${SHOW_HEADER}`, commit]),
      runGit(root, ['show', '--format=', ...SHOW_CHANGES, '--name-status', '-z', commit]),
      runGit(root, ['show', '--format=', ...SHOW_CHANGES, '--numstat', '-z', commit]),
      runGit(root, ['show', '--no-color', '--no-ext-diff', ...SHOW_CHANGES, `--format=${SHOW_HEADER}`, commit], { outputLimit: SHOW_INLINE_BYTES })
        .catch((error) => {
          if (error.message === 'output_too_large') return null;
          throw error;
        }),
    ]);
    const files = parseCommitFiles(nameStatus, numstat);
    if (whole !== null) return { diff: whole, files };
    // Too much to send and draw at once: the page asks for each file as it comes into view.
    return { diff: header, files, diffOmitted: true };
  }));

  // One file's part of a commit. A rename names both paths, so it is still found as one.
  router.get('/show-file', route(async (req) => {
    const { root } = await repo(req);
    const commit = String(req.query.commit || '');
    if (!/^[0-9a-f]{4,64}$/i.test(commit)) throw new GitError('invalid_commit');
    const paths = [repoPath(req.query.file)];
    if (req.query.from) paths.push(repoPath(req.query.from));
    const diff = await runGit(root, ['show', '--no-color', '--no-ext-diff', ...SHOW_CHANGES, '--format=', commit, '--', ...paths]);
    return { diff };
  }));

  // One version of a file, for the file preview's renderers: what kind of file it
  // is, and its text when it is text. The bytes come from /raw.
  router.get('/file', route(async (req) => {
    const { root } = await repo(req);
    const file = String(req.query.file || '');
    const spec = blobSpec(req.query.rev, file);
    const size = await blobSize(root, spec);
    const info = getFileInfo(file);
    const data = { ...info, file, size, tooLarge: size > Math.min(getSizeLimit(info), MAX_OUTPUT) };
    if (info.isText && !data.tooLarge) {
      data.content = await runGit(root, ['cat-file', 'blob', spec]);
      data.language = info.language || detectShebangLanguage(data.content);
    }
    return data;
  }));

  router.get('/raw', async (req, res) => {
    try {
      const { root } = await repo(req);
      const file = String(req.query.file || '');
      const spec = blobSpec(req.query.rev, file);
      if (await blobSize(root, spec) > MAX_OUTPUT) throw new GitError('file_too_large', 413);
      const bytes = await runGit(root, ['cat-file', 'blob', spec], { raw: true });
      const info = getFileInfo(file);
      const name = basename(file);
      // RFC 5987, as /api/files/raw does.
      const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '\\"');
      res.setHeader('Content-Type', info.mimeType);
      res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`);
      res.setHeader('Cache-Control', 'no-store');
      if (info.mimeType === 'image/svg+xml') res.setHeader('Content-Security-Policy', 'sandbox');
      res.send(bytes);
    } catch (error) {
      res.status(error.status || 500).json({ success: false, data: null, error: error.message });
    }
  });

  router.post('/stage', route(async (req) => {
    const { root } = await repo(req);
    await runGit(root, ['add', '-A', '--', ...fileList(req.body.files)]);
    invalidateSummary(root);
    return {};
  }));

  router.post('/unstage', route(async (req) => {
    const { root } = await repo(req);
    const files = fileList(req.body.files);
    // `restore --staged` needs a HEAD; before the first commit, drop from the index.
    await runGit(root, ['restore', '--staged', '--', ...files])
      .catch(() => runGit(root, ['rm', '--cached', '-r', '-q', '--', ...files]));
    invalidateSummary(root);
    return {};
  }));

  router.post('/discard', route(async (req) => {
    const { root } = await repo(req);
    const files = fileList(req.body.files);
    const untracked = Array.isArray(req.body.untracked) ? fileList(req.body.untracked) : [];
    const tracked = files.filter((file) => !untracked.includes(file));
    if (tracked.length) await runGit(root, ['restore', '--worktree', '--', ...tracked]);
    if (untracked.length) await runGit(root, ['clean', '-f', '-q', '--', ...untracked]);
    invalidateSummary(root);
    return {};
  }));

  // Hunk and line staging: the browser builds a patch from the selected lines.
  router.post('/apply', route(async (req) => {
    const { root } = await repo(req);
    const { patch, cached = true, reverse = false } = req.body;
    if (typeof patch !== 'string' || !patch.startsWith('diff --git ') || patch.length > 8 * 1024 * 1024) {
      throw new GitError('invalid_patch');
    }
    const args = ['apply', '--whitespace=nowarn', '--recount', '--unidiff-zero'];
    if (cached) args.push('--cached');
    if (reverse) args.push('--reverse');
    await runGit(root, [...args, '-'], { input: patch.endsWith('\n') ? patch : patch + '\n' });
    invalidateSummary(root);
    return {};
  }));

  router.post('/commit', route(async (req) => {
    const { root } = await repo(req);
    const { message, amend = false } = req.body;
    if (typeof message !== 'string' || !message.trim()) throw new GitError('empty_commit_message');
    const args = ['commit', '-F', '-'];
    if (amend) args.push('--amend');
    await runGit(root, args, { input: message, timeout: 120_000 });
    invalidateSummary(root);
    const [hash, subject] = (await runGit(root, ['log', '-1', '--format=%h%x1f%s'])).trim().split('\x1f');
    return { hash, subject };
  }));

  // Undo the last commit but keep its changes staged, and hand its message
  // back so the commit box can offer it again.
  router.post('/undo-commit', route(async (req) => {
    const { root } = await repo(req);
    const message = await runGit(root, ['log', '-1', '--format=%B']);
    try {
      await runGit(root, ['rev-parse', '--verify', '-q', 'HEAD~1']);
    } catch {
      throw new GitError('no_parent_commit');
    }
    await runGit(root, ['reset', '--soft', 'HEAD~1']);
    invalidateSummary(root);
    return { message: message.trim() };
  }));

  router.get('/branches', route(async (req) => {
    const { root } = await repo(req);
    const format = '%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(committerdate:relative)%1f%(contents:subject)%1f%(objectname)%1f%(objectname:short)';
    const out = await runGit(root, ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/heads', 'refs/remotes'], {
      env: { GIT_OPTIONAL_LOCKS: '0' },
    });
    return { branches: parseBranches(out) };
  }));

  router.get('/compare', route(async (req) => {
    const { root } = await repo(req);
    const base = String(req.query.base || '');
    const head = String(req.query.head || '');
    if (!validRef(base) || !validRef(head)) throw new GitError('invalid_revision');
    const range = `${base}..${head}`;
    const [nameStatus, numstat, whole] = await Promise.all([
      runGit(root, ['diff', '-M', '--name-status', '-z', range]),
      runGit(root, ['diff', '-M', '--numstat', '-z', range]),
      runGit(root, ['diff', '--no-color', '--no-ext-diff', '-M', range], { outputLimit: SHOW_INLINE_BYTES })
        .catch((error) => {
          if (error.message === 'output_too_large') return null;
          throw error;
        }),
    ]);
    const files = parseCommitFiles(nameStatus, numstat);
    if (whole !== null) return { base, head, files, diff: whole };
    return { base, head, files, diff: '', diffOmitted: true };
  }));

  router.get('/compare-file', route(async (req) => {
    const { root } = await repo(req);
    const base = String(req.query.base || '');
    const head = String(req.query.head || '');
    if (!validRef(base) || !validRef(head)) throw new GitError('invalid_revision');
    const paths = [repoPath(req.query.file)];
    if (req.query.from) paths.push(repoPath(req.query.from));
    const diff = await runGit(root, ['diff', '--no-color', '--no-ext-diff', '-M', `${base}..${head}`, '--', ...paths]);
    return { diff };
  }));

  router.get('/conflicts', route(async (req) => {
    const { root } = await repo(req);
    const { rel, abs } = await safeRepoFile(root, req.query.file);
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new GitError('not_found', 404);
    if (st.size > CONFLICT_MAX_BYTES) throw new GitError('file_too_large', 413);
    const content = await readFile(abs, 'utf8');
    return { file: rel, ...parseConflictBlocks(content) };
  }));

  router.post('/resolve-conflict', route(async (req) => {
    const { root } = await repo(req);
    const { file, choices, markResolved = true } = req.body || {};
    const { rel, abs } = await safeRepoFile(root, file);
    if (!choices || typeof choices !== 'object' || Array.isArray(choices)) throw new GitError('invalid_choices');
    for (const v of Object.values(choices)) {
      if (v !== 'ours' && v !== 'theirs' && v !== 'both') throw new GitError('invalid_choices');
    }
    const st = await stat(abs).catch(() => null);
    if (!st || !st.isFile()) throw new GitError('not_found', 404);
    if (st.size > CONFLICT_MAX_BYTES) throw new GitError('file_too_large', 413);
    const raw = await readFile(abs, 'utf8');
    const result = applyConflictResolutions(raw, choices);
    await writeFile(abs, result.content, 'utf8');
    if (result.remaining === 0 && markResolved !== false) {
      await runGit(root, ['add', '--', rel]);
    }
    invalidateSummary(root);
    return { file: rel, remaining: result.remaining, resolved: result.remaining === 0 };
  }));

  router.post('/merge', route(async (req) => {
    const { root } = await repo(req);
    const { source, strategy = 'no-ff' } = req.body || {};
    if (!validRef(source)) throw new GitError('invalid_revision');
    if (!['no-ff', 'ff-only', 'squash'].includes(strategy)) throw new GitError('invalid_action');
    const [activeOp, beforeHead] = await Promise.all([
      detectOperationState(root).catch(() => null),
      runGit(root, ['rev-parse', '--verify', '-q', 'HEAD'], { env: { GIT_OPTIONAL_LOCKS: '0' } }).then((v) => v.trim(), () => null),
    ]);
    if (!activeOp && beforeHead) {
      const sourceCommit = (await runGit(root, ['rev-parse', '--verify', `${source}^{commit}`], {
        env: { GIT_OPTIONAL_LOCKS: '0' },
      })).trim();
      const alreadyMerged = await runGit(root, ['merge-base', '--is-ancestor', sourceCommit, beforeHead], {
        env: { GIT_OPTIONAL_LOCKS: '0' },
      }).then(() => true, () => false);
      if (alreadyMerged) {
        return {
          status: 'up_to_date',
          alreadyUpToDate: true,
          sameCommit: sourceCommit === beforeHead,
          head: beforeHead,
          sourceCommit,
          strategy,
          output: 'Already up to date.',
        };
      }
    }
    const args = ['merge'];
    if (strategy === 'squash') args.push('--squash');
    else args.push(`--${strategy}`, '--no-edit');
    args.push(source);
    try {
      const output = await runGit(root, args, { timeout: 120_000, env: { GIT_EDITOR: 'true' } });
      invalidateSummary(root);
      const afterHead = await runGit(root, ['rev-parse', '--verify', '-q', 'HEAD'], {
        env: { GIT_OPTIONAL_LOCKS: '0' },
      }).then((v) => v.trim(), () => null);
      if (strategy === 'squash') {
        const stagedFiles = await runGit(root, ['diff', '--cached', '--name-only'], {
          env: { GIT_OPTIONAL_LOCKS: '0' },
        }).catch(() => '');
        const hasChanges = Boolean(stagedFiles.trim());
        if (!hasChanges) {
          return {
            status: 'up_to_date',
            alreadyUpToDate: true,
            squashed: true,
            hasChanges: false,
            head: afterHead,
            strategy,
            output: output.trim(),
          };
        }
        return {
          status: 'ok',
          squashed: true,
          hasChanges: true,
          head: afterHead,
          strategy,
          output: output.trim(),
        };
      }
      if (beforeHead && afterHead === beforeHead) {
        return {
          status: 'up_to_date',
          alreadyUpToDate: true,
          head: afterHead,
          strategy,
          output: output.trim(),
        };
      }
      return {
        status: 'ok',
        head: afterHead,
        previousHead: beforeHead,
        strategy,
        output: output.trim(),
      };
    } catch (error) {
      const conflicts = await conflictedFiles(root);
      if (conflicts.length > 0) {
        invalidateSummary(root);
        return { status: 'conflict', conflicts };
      }
      throw error;
    }
  }));

  router.post('/operation', route(async (req) => {
    const { root } = await repo(req);
    const { action, message = '' } = req.body || {};
    if (action !== 'continue' && action !== 'abort') throw new GitError('invalid_action');
    const op = await detectOperationState(root);
    if (!op) throw new GitError('no_active_operation', 400);
    if (action === 'abort') {
      await runGit(root, [op.kind, '--abort'], { timeout: 60_000 });
      invalidateSummary(root);
      return { status: 'aborted', kind: op.kind };
    }
    try {
      if (op.kind === 'merge' && typeof message === 'string' && message.trim()) {
        await runGit(root, ['commit', '-F', '-'], { input: message, timeout: 120_000 });
      } else {
        await runGit(root, [op.kind, '--continue'], { timeout: 120_000, env: { GIT_EDITOR: 'true' } });
      }
      invalidateSummary(root);
      return { status: 'ok', kind: op.kind };
    } catch (error) {
      const conflicts = await conflictedFiles(root);
      if (conflicts.length > 0) {
        invalidateSummary(root);
        return { status: 'conflict', kind: op.kind, conflicts };
      }
      throw error;
    }
  }));

  router.post('/rebase', route(async (req) => {
    const { root } = await repo(req);
    const { onto } = req.body || {};
    if (!validRef(onto)) throw new GitError('invalid_revision');
    const beforeHead = await runGit(root, ['rev-parse', '--verify', '-q', 'HEAD'], {
      env: { GIT_OPTIONAL_LOCKS: '0' },
    }).then((v) => v.trim(), () => null);
    try {
      const output = await runGit(root, ['rebase', onto], { timeout: 120_000, env: { GIT_EDITOR: 'true' } });
      invalidateSummary(root);
      const afterHead = await runGit(root, ['rev-parse', '--verify', '-q', 'HEAD'], {
        env: { GIT_OPTIONAL_LOCKS: '0' },
      }).then((v) => v.trim(), () => null);
      if (beforeHead && afterHead === beforeHead) {
        return {
          status: 'up_to_date',
          alreadyUpToDate: true,
          head: afterHead,
          output: output.trim(),
        };
      }
      return {
        status: 'ok',
        head: afterHead,
        previousHead: beforeHead,
        output: output.trim(),
      };
    } catch (error) {
      const conflicts = await conflictedFiles(root);
      if (conflicts.length > 0) {
        invalidateSummary(root);
        return { status: 'conflict', conflicts };
      }
      throw error;
    }
  }));

  router.post('/cherry-pick', route(async (req) => {
    const { root } = await repo(req);
    const { commit } = req.body || {};
    if (!validCommit(commit)) throw new GitError('invalid_commit');
    try {
      const output = await runGit(root, ['cherry-pick', commit], { timeout: 120_000, env: { GIT_EDITOR: 'true' } });
      invalidateSummary(root);
      return { status: 'ok', output: output.trim() };
    } catch (error) {
      const conflicts = await conflictedFiles(root);
      if (conflicts.length > 0) {
        invalidateSummary(root);
        return { status: 'conflict', conflicts };
      }
      throw error;
    }
  }));

  router.post('/revert', route(async (req) => {
    const { root } = await repo(req);
    const { commit } = req.body || {};
    if (!validCommit(commit)) throw new GitError('invalid_commit');
    try {
      const output = await runGit(root, ['revert', '--no-edit', commit], { timeout: 120_000, env: { GIT_EDITOR: 'true' } });
      invalidateSummary(root);
      return { status: 'ok', output: output.trim() };
    } catch (error) {
      const conflicts = await conflictedFiles(root);
      if (conflicts.length > 0) {
        invalidateSummary(root);
        return { status: 'conflict', conflicts };
      }
      throw error;
    }
  }));

  router.post('/reset', route(async (req) => {
    const { root } = await repo(req);
    const { commit, mode = 'mixed' } = req.body || {};
    if (!validCommit(commit)) throw new GitError('invalid_commit');
    if (!['soft', 'mixed', 'hard'].includes(mode)) throw new GitError('invalid_action');
    await runGit(root, ['reset', `--${mode}`, commit], { timeout: 60_000 });
    invalidateSummary(root);
    return { status: 'ok', commit, mode };
  }));

  router.post('/branch-delete', route(async (req) => {
    const { root } = await repo(req);
    const { branch, force = false } = req.body || {};
    if (!validBranchName(branch)) throw new GitError('invalid_branch');
    await runGit(root, ['branch', force ? '-D' : '-d', branch]);
    invalidateSummary(root);
    return { deleted: branch };
  }));

  router.post('/branch-rename', route(async (req) => {
    const { root } = await repo(req);
    const { oldName, newName } = req.body || {};
    if (!validBranchName(oldName) || !validBranchName(newName)) throw new GitError('invalid_branch');
    await runGit(root, ['branch', '-m', oldName, newName]);
    invalidateSummary(root);
    return { oldName, newName };
  }));

  router.post('/tag', route(async (req) => {
    const { root } = await repo(req);
    const { name, commit = 'HEAD', delete: del = false, message = '' } = req.body || {};
    if (!validTagName(name)) throw new GitError('invalid_tag');
    if (del) {
      await runGit(root, ['tag', '-d', name]);
      invalidateSummary(root);
      return { deleted: name };
    }
    if (commit !== 'HEAD' && !validCommit(commit)) throw new GitError('invalid_commit');
    const msg = typeof message === 'string' ? message.trim() : '';
    const args = msg ? ['tag', '-a', name, '-m', msg, commit] : ['tag', name, commit];
    await runGit(root, args);
    invalidateSummary(root);
    return { tag: name, commit };
  }));

  router.get('/stashes', route(async (req) => {
    const { root } = await repo(req);
    const out = await runGit(root, ['stash', 'list', '--format=%gd%x1f%h%x1f%ar%x1f%gs'], {
      env: { GIT_OPTIONAL_LOCKS: '0' },
    }).catch(() => '');
    const stashes = out.split('\n').filter(Boolean).map((line) => {
      const [ref = '', hash = '', date = '', message = ''] = line.split('\x1f');
      return { ref, hash, date, message };
    }).filter((item) => validStashRef(item.ref));
    return { stashes };
  }));

  router.get('/stash-show', route(async (req) => {
    const { root } = await repo(req);
    const ref = String(req.query.ref || '');
    if (!validStashRef(ref)) throw new GitError('invalid_stash');
    const diff = await runGit(root, ['stash', 'show', '-p', '--no-color', '--no-ext-diff', ref], {
      outputLimit: SHOW_INLINE_BYTES,
    });
    return { ref, diff };
  }));

  router.post('/stash', route(async (req) => {
    const { root } = await repo(req);
    const { action, ref, message = '', includeUntracked = true } = req.body || {};
    if (action === 'push') {
      const args = ['stash', 'push'];
      if (includeUntracked !== false) args.push('-u');
      const msg = typeof message === 'string' ? message.trim() : '';
      if (msg) args.push('-m', msg);
      const output = await runGit(root, args, { timeout: 60_000, literalPathspecs: false });
      invalidateSummary(root);
      return { status: 'ok', output: output.trim() };
    }
    if (!['apply', 'pop', 'drop'].includes(action)) throw new GitError('invalid_action');
    if (!validStashRef(ref)) throw new GitError('invalid_stash');
    try {
      const output = await runGit(root, ['stash', action, ref], { timeout: 60_000, literalPathspecs: false });
      invalidateSummary(root);
      return { status: 'ok', output: output.trim() };
    } catch (error) {
      const conflicts = await conflictedFiles(root);
      if (conflicts.length > 0) {
        invalidateSummary(root);
        return { status: 'conflict', conflicts };
      }
      throw error;
    }
  }));

  router.post('/checkout', route(async (req) => {
    const { root } = await repo(req);
    const { branch, create = false, from = null } = req.body;
    if (!validBranchName(branch)) throw new GitError('invalid_branch');
    if (create) {
      const args = ['switch', '-c', branch];
      if (from != null) {
        if (!validRef(from)) throw new GitError('invalid_branch');
        args.push(from);
      }
      await runGit(root, args);
    } else if (/^[^/]+\/.+/.test(branch) && req.body.remote === true) {
      // A remote branch checks out as a local tracking branch.
      await runGit(root, ['switch', '--track', branch]);
    } else {
      await runGit(root, ['switch', branch]);
    }
    invalidateSummary(root);
    return {};
  }));

  // Fetch, pull (fast-forward only) or push. A branch without an upstream is
  // pushed to origin and starts tracking it.
  router.post('/sync', route(async (req) => {
    const { root } = await repo(req);
    const action = req.body.action;
    // No terminal is attached, so a credential prompt fails instead of hanging.
    const options = { timeout: 120_000 };
    let output;
    if (action === 'fetch') output = await runGit(root, ['fetch', '--all', '--prune'], options);
    else if (action === 'pull') output = await runGit(root, ['pull', '--ff-only'], options);
    else if (action === 'push') {
      const upstream = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { allowExit: [128] });
      if (upstream.trim()) output = await runGit(root, ['push'], options);
      else {
        const branch = (await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
        if (!branch || branch === 'HEAD') throw new GitError('detached_head');
        output = await runGit(root, ['push', '-u', 'origin', branch], options);
      }
    } else throw new GitError('invalid_action');
    invalidateSummary(root);
    return { output: output.trim() };
  }));

  router.post('/commit-message', route(async (req) => {
    const { root } = await repo(req);
    let diff = await runGit(root, ['diff', '--cached', '--no-color', '--no-ext-diff', '--stat', '--patch']);
    if (!diff.trim()) throw new GitError('nothing_staged');
    if (diff.length > MAX_DIFF_FOR_MESSAGE) diff = diff.slice(0, MAX_DIFF_FOR_MESSAGE) + '\n[diff truncated]\n';
    const generated = await generateMessage(diff, root);
    if (generated) return { message: generated, source: 'claude' };
    const nameStatus = await runGit(root, ['diff', '--cached', '--name-status']);
    return { message: fallbackCommitMessage(nameStatus), source: 'summary' };
  }));

  return router;
}
