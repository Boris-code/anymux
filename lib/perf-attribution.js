// Four-tier pane process attribution engine and async rate-limited orphan env cache.

import os from 'node:os';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_ORPHAN_BATCH = 8;
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const ORPHAN_MIN_CPU_PERCENT = 0.5;
const ORPHAN_MIN_RSS_KB = 16_384;
const TOP_PROCS_LIMIT = 5;
const CMD_MAX_LEN = 120;
const LINUX_PTS_MAJOR = 136;
const EXT_MIN_CPU_PERCENT = 0.05;
const EXT_MIN_MEM_BYTES = 4 * 1024 * 1024;
const FALLBACK_MEM_TOTAL_BYTES = 16 * 1024 ** 3;
const TMUX_PANE_ID_RE = /^%\d+$/;
const DARWIN_SYSTEM_ORPHAN_PREFIXES = ['/System/', '/usr/libexec/', '/sbin/'];

function isSkippableOrphanProcess(proc, { platform = process.platform, currentUid = null } = {}) {
  if (!proc) return true;
  if (currentUid !== null && Number.isInteger(proc.uid) && proc.uid !== currentUid) {
    return true;
  }
  if (platform === 'darwin') {
    const cmd = String(proc.cmdline || '').trim();
    if (cmd && DARWIN_SYSTEM_ORPHAN_PREFIXES.some((prefix) => cmd.startsWith(prefix))) {
      return true;
    }
  }
  return false;
}

/** Normalize a tmux pane tty path into the host snapshot's `ttyDev` key (`'16/N'` on macOS, `tty_nr` on Linux). */
export function normalizeTtyKey(ttyPath, platform = process.platform) {
  if (typeof ttyPath !== 'string') return null;
  const trimmed = ttyPath.trim();
  if (!trimmed) return null;

  if (platform === 'darwin') {
    const m = trimmed.match(/^(?:\/dev\/)?ttys(\d+)$/);
    return m ? `16/${Number(m[1])}` : null;
  }

  if (platform === 'linux') {
    const m = trimmed.match(/^(?:\/dev\/)?pts\/(\d+)$/);
    if (!m) return null;
    const minor = Number(m[1]);
    if (!Number.isInteger(minor) || minor < 0) return null;
    return ((minor & 0xff) | (LINUX_PTS_MAJOR << 8) | ((minor & ~0xff) << 12)) >>> 0;
  }

  return null;
}

/** Extract `TMUX_PANE=%<id>` from Linux NUL-delimited `/proc/<pid>/environ` or macOS `ps -E` output. */
export function parseTmuxPaneFromEnv(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;

  if (rawText.includes('\0')) {
    for (const entry of rawText.split('\0')) {
      if (!entry.startsWith('TMUX_PANE=')) continue;
      const val = entry.slice('TMUX_PANE='.length).trim();
      if (TMUX_PANE_ID_RE.test(val)) return val;
    }
    return null;
  }

  let matchPane = null;
  const re = /(?:^|\s)TMUX_PANE=(%\d+)(?=\s|$)/g;
  for (const m of rawText.matchAll(re)) {
    matchPane = m[1];
  }
  return matchPane;
}

function parseDarwinPsEnvOutput(stdout, requestedPids) {
  const requestedSet = new Set(requestedPids);
  const chunksByPid = new Map();
  let currentPid = null;

  for (const line of String(stdout || '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (m && requestedSet.has(Number(m[1]))) {
      currentPid = Number(m[1]);
      chunksByPid.set(currentPid, [m[2]]);
    } else if (currentPid !== null && line) {
      chunksByPid.get(currentPid).push(line);
    }
  }

  const out = new Map();
  for (const pid of requestedPids) {
    const chunks = chunksByPid.get(pid);
    out.set(pid, chunks ? parseTmuxPaneFromEnv(chunks.join('\n')) : null);
  }
  return out;
}

function normalizeProbeResults(rawResults, pids) {
  const out = new Map();
  if (rawResults instanceof Map) {
    for (const pid of pids) {
      const val = rawResults.get(pid);
      out.set(pid, typeof val === 'string' && TMUX_PANE_ID_RE.test(val) ? val : null);
    }
    return out;
  }
  if (rawResults && typeof rawResults === 'object') {
    for (const pid of pids) {
      const val = rawResults[pid] ?? rawResults[String(pid)];
      out.set(pid, typeof val === 'string' && TMUX_PANE_ID_RE.test(val) ? val : null);
    }
  }
  return out;
}

/** Async rate-limited cache mapping `(pid, startKey)` to `TMUX_PANE` IDs without blocking attribution ticks. */
export class OrphanEnvCache {
  constructor({
    maxBatch = DEFAULT_ORPHAN_BATCH,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    probeFn = null,
    platform = process.platform,
    execFileFn = execFileAsync,
    readFileFn = readFile,
  } = {}) {
    this._maxBatch = Number.isInteger(maxBatch) && maxBatch > 0 ? maxBatch : DEFAULT_ORPHAN_BATCH;
    this._timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
    this._probeFn = typeof probeFn === 'function' ? probeFn : null;
    this._platform = platform;
    this._execFile = execFileFn;
    this._readFile = readFileFn;
    this._cache = new Map();    // pid -> { startKey, paneId }
    this._pending = new Map();  // pid -> startKey
    this._inFlight = new Map(); // pid -> startKey
    this._drainPromise = null;
    this._epoch = 0;
  }

  /** Return `'%N'`, `null` (probed without `TMUX_PANE`), or `undefined` (miss / `startKey` changed). */
  lookup(pid, startKey) {
    const entry = this._cache.get(Number(pid));
    const key = startKey ?? '';
    if (!entry || entry.startKey !== key) return undefined;
    return entry.paneId;
  }

  /** Queue unseen `(pid, startKey)` candidates and start one non-blocking background batch if idle. */
  enqueue(candidates) {
    if (!candidates) return 0;
    let queued = 0;
    for (const item of candidates) {
      const pid = Number(item?.pid);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const startKey = item.startKey ?? '';
      const cached = this._cache.get(pid);
      if (cached && cached.startKey === startKey) continue;
      if (this._inFlight.get(pid) === startKey) continue;
      if (this._pending.get(pid) === startKey) continue;
      this._pending.set(pid, startKey);
      queued += 1;
    }
    if (this._pending.size > 0 && !this._drainPromise) {
      void this.drain();
    }
    return queued;
  }

  /** Drain at most one batch of `maxBatch` PIDs; returns the active batch Promise if already draining. */
  drain() {
    if (this._drainPromise) return this._drainPromise;
    if (this._pending.size === 0) return Promise.resolve(0);

    const batch = new Map();
    for (const [pid, startKey] of this._pending) {
      batch.set(pid, startKey);
      this._pending.delete(pid);
      this._inFlight.set(pid, startKey);
      if (batch.size >= this._maxBatch) break;
    }

    const pids = Array.from(batch.keys());
    const epoch = this._epoch;

    const runPromise = (async () => {
      try {
        const rawResults = await this._probeBatch(pids);
        if (epoch !== this._epoch) return 0;
        const normalized = normalizeProbeResults(rawResults, pids);
        for (const [pid, startKey] of batch) {
          // Discard result if PID was recycled with a new startKey while this batch was in flight.
          if (this._pending.has(pid) && this._pending.get(pid) !== startKey) continue;
          const paneId = normalized.get(pid) ?? null;
          this._cache.set(pid, { startKey, paneId });
        }
        return pids.length;
      } catch {
        return 0;
      } finally {
        if (epoch === this._epoch) {
          for (const [pid, startKey] of batch) {
            if (this._inFlight.get(pid) === startKey) {
              this._inFlight.delete(pid);
            }
          }
          if (this._drainPromise === runPromise) {
            this._drainPromise = null;
          }
        }
      }
    })();

    this._drainPromise = runPromise;
    return runPromise;
  }

  /** Drain all queued batches sequentially (test helper). */
  async flush() {
    let total = 0;
    while (this._drainPromise || this._pending.size > 0) {
      total += await this.drain();
    }
    return total;
  }

  async _probeBatch(pids) {
    if (this._probeFn) {
      return this._probeFn(pids);
    }

    if (this._platform === 'darwin') {
      let stdout = '';
      try {
        const res = await this._execFile(
          '/bin/ps',
          ['-ww', '-E', '-p', pids.join(','), '-o', 'pid=,command='],
          { timeout: this._timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        );
        stdout = typeof res === 'string' ? res : (res?.stdout ?? '');
      } catch (err) {
        // `ps` exits 1 with empty stdout when queried PIDs already exited; rethrow all other errors.
        if (err?.code !== 1 || err?.killed || Boolean(err?.signal)) throw err;
        stdout = err?.stdout ?? '';
      }
      return parseDarwinPsEnvOutput(stdout, pids);
    }

    if (this._platform === 'linux') {
      const out = new Map();
      await Promise.all(
        pids.map(async (pid) => {
          try {
            const raw = await this._readFile(`/proc/${pid}/environ`, {
              encoding: 'utf8',
              signal: AbortSignal.timeout(this._timeoutMs),
            });
            out.set(pid, parseTmuxPaneFromEnv(raw));
          } catch {
            out.set(pid, null);
          }
        }),
      );
      return out;
    }

    return new Map();
  }

  /** Remove exited PIDs and entries whose `startKey` no longer matches `livePids`. */
  prune(livePids) {
    const isMap = livePids instanceof Map;
    const liveSet = isMap ? null : (livePids instanceof Set ? livePids : new Set(livePids || []));

    const shouldKeep = (pid, startKey) => {
      if (isMap) {
        if (!livePids.has(pid)) return false;
        const val = livePids.get(pid);
        const liveKey = typeof val === 'string' ? val : val?.startKey;
        return liveKey === undefined || liveKey === startKey;
      }
      return liveSet.has(pid);
    };

    for (const [pid, entry] of this._cache) {
      if (!shouldKeep(pid, entry.startKey)) this._cache.delete(pid);
    }
    for (const [pid, startKey] of this._pending) {
      if (!shouldKeep(pid, startKey)) this._pending.delete(pid);
    }
  }

  /** Clear cached entries, pending queue, and discard any in-flight batch results. */
  reset() {
    this._epoch += 1;
    this._cache.clear();
    this._pending.clear();
    this._inFlight.clear();
    this._drainPromise = null;
  }
}

function isValidTtyDev(ttyDev) {
  if (ttyDev == null) return false;
  if (typeof ttyDev === 'number') return Number.isFinite(ttyDev) && ttyDev > 0;
  if (typeof ttyDev === 'string') {
    const trimmed = ttyDev.trim();
    return trimmed !== '' && trimmed !== '0' && trimmed !== '-1' && trimmed !== '??' && trimmed !== '-';
  }
  return false;
}

function buildFallbackChildrenMap(byPid) {
  const children = new Map();
  for (const proc of byPid.values()) {
    if (!proc || proc.ppid <= 0 || proc.pid === proc.ppid) continue;
    let list = children.get(proc.ppid);
    if (!list) {
      list = [];
      children.set(proc.ppid, list);
    }
    list.push(proc.pid);
  }
  return children;
}

function resolveMemTotalBytes(memTotalBytes) {
  if (Number.isFinite(memTotalBytes) && memTotalBytes > 0) return memTotalBytes;
  const sysTotal = os.totalmem();
  return Number.isFinite(sysTotal) && sysTotal > 0 ? sysTotal : FALLBACK_MEM_TOTAL_BYTES;
}

function procPressure(cpuPercent, memBytes, cpuCount, memTotalBytes) {
  const cpuShare = cpuCount > 0 ? cpuPercent / (cpuCount * 100) : 0;
  const memShare = memTotalBytes > 0 ? memBytes / memTotalBytes : 0;
  return cpuShare + memShare;
}

function compareByPressureDesc(a, b, cpuCount, memTotalBytes) {
  const aCpu = Number.isFinite(a.cpuPercent) ? a.cpuPercent : 0;
  const bCpu = Number.isFinite(b.cpuPercent) ? b.cpuPercent : 0;
  const aMem = Number.isFinite(a.memBytes) ? a.memBytes : ((Number.isFinite(a.rssKb) ? a.rssKb : 0) * 1024);
  const bMem = Number.isFinite(b.memBytes) ? b.memBytes : ((Number.isFinite(b.rssKb) ? b.rssKb : 0) * 1024);
  const diff = procPressure(bCpu, bMem, cpuCount, memTotalBytes)
    - procPressure(aCpu, aMem, cpuCount, memTotalBytes);
  if (diff !== 0) return diff;
  return bCpu - aCpu || bMem - aMem || (a.pid || 0) - (b.pid || 0);
}

function initPaneAndWindowMaps(panes) {
  const panesById = new Map();
  const windowsById = new Map();
  const paneList = [];
  const paneRootSet = new Set();

  for (const pane of Array.isArray(panes) ? panes : []) {
    if (!pane || !pane.paneId) continue;
    if (panesById.has(pane.paneId)) continue;

    const windowId = pane.windowId || `${pane.sessionId || pane.sessionName || ''}:${pane.windowIndex ?? ''}`;
    const entry = {
      paneId: pane.paneId,
      windowId,
      windowIndex: pane.windowIndex,
      windowName: pane.windowName || '',
      sessionId: pane.sessionId || '',
      sessionName: pane.sessionName || '',
      command: pane.command || '',
      label: pane.label || '',
      cpuPercent: 0,
      memBytes: 0,
      swapBytes: 0,
      ioBps: 0,
      procCount: 0,
      orphanCount: 0,
      pids: [],
      procs: [],
      topProcs: [],
    };
    panesById.set(pane.paneId, entry);
    paneList.push(pane);

    const pid = Number(pane.pid);
    if (Number.isInteger(pid) && pid > 0) paneRootSet.add(pid);

    let win = windowsById.get(windowId);
    if (!win) {
      win = {
        windowId,
        sessionId: pane.sessionId || '',
        sessionName: pane.sessionName || '',
        windowIndex: pane.windowIndex,
        windowName: pane.windowName || '',
        cpuPercent: 0,
        memBytes: 0,
        swapBytes: 0,
        ioBps: 0,
        procCount: 0,
        orphanCount: 0,
        paneIds: [],
      };
      windowsById.set(windowId, win);
    }
    win.paneIds.push(pane.paneId);
  }

  return { panesById, windowsById, paneList, paneRootSet };
}

function assignProc(paneStats, proc, tier, assignedPids, tier12ProcsByPane = null) {
  if (!proc || !Number.isInteger(proc.pid) || proc.pid <= 0 || assignedPids.has(proc.pid)) return false;
  assignedPids.add(proc.pid);

  const cpuPercent = Number.isFinite(proc.cpuPercent) ? Math.max(0, proc.cpuPercent) : 0;
  const rssKb = Number.isFinite(proc.rssKb) ? Math.max(0, proc.rssKb) : 0;
  const swapKb = Number.isFinite(proc.swapKb) ? Math.max(0, proc.swapKb) : 0;
  const ioBps = Number.isFinite(proc.ioBps) ? Math.max(0, proc.ioBps) : 0;
  const memBytes = rssKb * 1024;
  const swapBytes = swapKb * 1024;
  const comm = String(proc.comm || proc.basename || 'unknown');
  const cmd = String(proc.cmdline || comm).trim().slice(0, CMD_MAX_LEN);

  paneStats.cpuPercent += cpuPercent;
  paneStats.memBytes += memBytes;
  paneStats.swapBytes += swapBytes;
  paneStats.ioBps += ioBps;
  paneStats.procCount += 1;
  if (tier === 'env') paneStats.orphanCount += 1;
  paneStats.pids.push(proc.pid);
  paneStats.procs.push({
    pid: proc.pid,
    comm,
    cmd,
    cpuPercent,
    rssKb,
    memBytes,
    swapBytes,
    ioBps,
    tier,
  });

  if (tier12ProcsByPane) {
    let list = tier12ProcsByPane.get(paneStats.paneId);
    if (!list) {
      list = [];
      tier12ProcsByPane.set(paneStats.paneId, list);
    }
    list.push(proc);
  }

  return true;
}

function claimSubtree(rootPid, tier, paneStats, { byPid, children, assignedPids, skipRoots, tier12ProcsByPane }) {
  const stack = [rootPid];
  const visited = new Set();

  while (stack.length > 0) {
    const pid = stack.pop();
    if (visited.has(pid)) continue;
    visited.add(pid);

    const proc = byPid.get(pid);
    if (proc) {
      assignProc(paneStats, proc, tier, assignedPids, tier12ProcsByPane);
    }

    for (const childPid of children.get(pid) || []) {
      if (visited.has(childPid)) continue;
      if (skipRoots && childPid !== rootPid && skipRoots.has(childPid)) continue;
      stack.push(childPid);
    }
  }
}

function buildTtyToPaneMap(paneList, byPid, platform) {
  const ttyToPane = new Map();
  const registerTty = (rawKey, paneId) => {
    if (!isValidTtyDev(rawKey)) return;
    const key = String(rawKey);
    if (!ttyToPane.has(key)) {
      ttyToPane.set(key, paneId);
    } else if (ttyToPane.get(key) !== paneId) {
      // Ambiguous TTY shared by two panes -> disable Tier 2 matching for this key.
      ttyToPane.set(key, null);
    }
  };

  for (const pane of paneList) {
    registerTty(normalizeTtyKey(pane.tty, platform), pane.paneId);
    const rootProc = byPid.get(Number(pane.pid));
    if (rootProc) {
      registerTty(rootProc.ttyDev, pane.paneId);
    }
  }
  return ttyToPane;
}

function buildTier3Lookups(paneList, byPid, tier12ProcsByPane, tmuxServerPid) {
  const excludedPgids = new Set();
  const excludedSids = new Set();

  const serverPid = Number(tmuxServerPid);
  if (Number.isInteger(serverPid) && serverPid > 0) {
    excludedPgids.add(serverPid);
    excludedSids.add(serverPid);
    const serverProc = byPid.get(serverPid);
    if (serverProc) {
      if (Number.isInteger(serverProc.pgid) && serverProc.pgid > 0) excludedPgids.add(serverProc.pgid);
      if (Number.isInteger(serverProc.sid) && serverProc.sid > 0) excludedSids.add(serverProc.sid);
    }
  }

  const sidToPane = new Map();
  for (const pane of paneList) {
    const pid = Number(pane.pid);
    if (!Number.isInteger(pid) || pid <= 1 || excludedSids.has(pid)) continue;
    if (!sidToPane.has(pid)) {
      sidToPane.set(pid, pane.paneId);
    } else if (sidToPane.get(pid) !== pane.paneId) {
      sidToPane.set(pid, null);
    }
  }

  const pgidOwners = new Map();
  for (const [paneId, procs] of tier12ProcsByPane) {
    for (const proc of procs) {
      const pgid = Number(proc.pgid);
      if (!Number.isInteger(pgid) || pgid <= 1 || excludedPgids.has(pgid)) continue;
      let owners = pgidOwners.get(pgid);
      if (!owners) {
        owners = new Set();
        pgidOwners.set(pgid, owners);
      }
      owners.add(paneId);
    }
  }

  const uniquePgidToPane = new Map();
  for (const [pgid, owners] of pgidOwners) {
    if (owners.size === 1) {
      uniquePgidToPane.set(pgid, owners.values().next().value);
    }
  }

  return { excludedPgids, excludedSids, sidToPane, uniquePgidToPane };
}

function attributeTier4Orphans({
  orphanCache,
  snapshot,
  byPid,
  children,
  panesById,
  attributedPids,
  paneRootSet,
  cpuCount,
  memTotalBytes,
  platform,
  currentUid,
}) {
  if (!orphanCache) return 0;
  if (!snapshot.stale && byPid.size > 0) {
    orphanCache.prune(byPid);
  }

  const candidates = [];
  for (const proc of byPid.values()) {
    if (!proc || attributedPids.has(proc.pid) || proc.ppid !== 1) continue;
    if (isSkippableOrphanProcess(proc, { platform, currentUid })) continue;
    const cachedPaneId = orphanCache.lookup(proc.pid, proc.startKey);
    if (cachedPaneId !== undefined) {
      if (cachedPaneId) {
        const paneStats = panesById.get(cachedPaneId);
        if (paneStats) {
          claimSubtree(proc.pid, 'env', paneStats, {
            byPid,
            children,
            assignedPids: attributedPids,
            skipRoots: paneRootSet,
          });
        }
      }
      continue;
    }
    const cpu = Number.isFinite(proc.cpuPercent) ? proc.cpuPercent : 0;
    const rssKb = Number.isFinite(proc.rssKb) ? proc.rssKb : 0;
    if (cpu > ORPHAN_MIN_CPU_PERCENT || rssKb > ORPHAN_MIN_RSS_KB) {
      candidates.push(proc);
    }
  }

  if (candidates.length === 0) return 0;
  candidates.sort((a, b) => compareByPressureDesc(a, b, cpuCount, memTotalBytes));
  return orphanCache.enqueue(
    candidates.map((proc) => ({ pid: proc.pid, startKey: proc.startKey })),
  );
}

function rollupExternalProcesses(byPid, attributedPids, cpuCount, memTotalBytes) {
  const commMap = new Map();
  let cpuPercent = 0;
  let memBytes = 0;
  let swapBytes = 0;
  let ioBps = 0;
  let procCount = 0;

  for (const proc of byPid.values()) {
    if (!proc || !Number.isInteger(proc.pid) || proc.pid <= 0 || attributedPids.has(proc.pid)) continue;
    const cpu = Number.isFinite(proc.cpuPercent) ? Math.max(0, proc.cpuPercent) : 0;
    const mem = (Number.isFinite(proc.rssKb) ? Math.max(0, proc.rssKb) : 0) * 1024;
    const swap = (Number.isFinite(proc.swapKb) ? Math.max(0, proc.swapKb) : 0) * 1024;
    const io = Number.isFinite(proc.ioBps) ? Math.max(0, proc.ioBps) : 0;
    const comm = String(proc.comm || proc.basename || 'unknown');

    cpuPercent += cpu;
    memBytes += mem;
    swapBytes += swap;
    ioBps += io;
    procCount += 1;

    let group = commMap.get(comm);
    if (!group) {
      group = { comm, cpuPercent: 0, memBytes: 0, swapBytes: 0, ioBps: 0, procCount: 0 };
      commMap.set(comm, group);
    }
    group.cpuPercent += cpu;
    group.memBytes += mem;
    group.swapBytes += swap;
    group.ioBps += io;
    group.procCount += 1;
  }

  const byComm = Array.from(commMap.values())
    .filter((g) => g.cpuPercent > EXT_MIN_CPU_PERCENT || g.memBytes > EXT_MIN_MEM_BYTES || g.ioBps > 0 || g.swapBytes > 0)
    .sort((a, b) => compareByPressureDesc(a, b, cpuCount, memTotalBytes));

  return { cpuPercent, memBytes, swapBytes, ioBps, procCount, byComm };
}

/**
 * Attribute host snapshot processes across live tmux panes in strict single-ownership order:
 * Tier 1 (`ppid`) -> Tier 2 (`tty`) -> Tier 3 (`pgid` / `sid`) -> Tier 4 (`env`) -> `external`.
 */
export function attributeProcesses({
  panes = [],
  snapshot,
  orphanCache = null,
  tmuxServerPid = null,
  platform = process.platform,
  memTotalBytes = null,
  currentUid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
  const { panesById, windowsById, paneList, paneRootSet } = initPaneAndWindowMaps(panes);
  const attributedPids = new Set();
  const emptyExternal = {
    cpuPercent: 0,
    memBytes: 0,
    swapBytes: 0,
    ioBps: 0,
    procCount: 0,
    byComm: [],
  };

  if (!snapshot || !snapshot.available || !(snapshot.byPid instanceof Map)) {
    return {
      panesById,
      windowsById,
      attributedPids,
      external: emptyExternal,
      orphanCandidatesQueued: 0,
    };
  }

  const byPid = snapshot.byPid;
  const children = snapshot.children instanceof Map ? snapshot.children : buildFallbackChildrenMap(byPid);
  const cpuCount = Math.max(1, Number(snapshot.cpuCount) || 1);
  const resolvedMemTotal = resolveMemTotalBytes(memTotalBytes);
  const tier12ProcsByPane = new Map();

  // Tier 1: ppid tree rooted at each pane's shell PID.
  for (const pane of paneList) {
    const rootPid = Number(pane.pid);
    if (!Number.isInteger(rootPid) || rootPid <= 0) continue;
    const paneStats = panesById.get(pane.paneId);
    claimSubtree(rootPid, 'ppid', paneStats, {
      byPid,
      children,
      assignedPids: attributedPids,
      skipRoots: paneRootSet,
      tier12ProcsByPane,
    });
  }

  // Tier 2: controlling terminal match (`tdev` on macOS, `tty_nr` on Linux).
  const ttyToPane = buildTtyToPaneMap(paneList, byPid, platform);
  if (ttyToPane.size > 0) {
    for (const proc of byPid.values()) {
      if (!proc || attributedPids.has(proc.pid) || !isValidTtyDev(proc.ttyDev)) continue;
      const paneId = ttyToPane.get(String(proc.ttyDev));
      if (!paneId) continue;
      const paneStats = panesById.get(paneId);
      if (paneStats) {
        assignProc(paneStats, proc, 'tty', attributedPids, tier12ProcsByPane);
      }
    }
  }

  // Tier 3: session ID (`sid === pane.pid`) or unambiguous Tier 1/2 process group (`pgid`).
  const { excludedPgids, excludedSids, sidToPane, uniquePgidToPane } = buildTier3Lookups(
    paneList,
    byPid,
    tier12ProcsByPane,
    tmuxServerPid,
  );
  for (const proc of byPid.values()) {
    if (!proc || attributedPids.has(proc.pid)) continue;
    let paneId = null;
    if (Number.isInteger(proc.sid) && proc.sid > 1 && !excludedSids.has(proc.sid)) {
      paneId = sidToPane.get(proc.sid) || null;
    }
    if (!paneId && Number.isInteger(proc.pgid) && proc.pgid > 1 && !excludedPgids.has(proc.pgid)) {
      paneId = uniquePgidToPane.get(proc.pgid) || null;
    }
    if (paneId) {
      const paneStats = panesById.get(paneId);
      if (paneStats) {
        assignProc(paneStats, proc, 'pgid', attributedPids);
      }
    }
  }

  // Tier 4: async rate-limited `TMUX_PANE` cache for detached `ppid === 1` orphans.
  const orphanCandidatesQueued = attributeTier4Orphans({
    orphanCache,
    snapshot,
    byPid,
    children,
    panesById,
    attributedPids,
    paneRootSet,
    cpuCount,
    memTotalBytes: resolvedMemTotal,
    platform,
    currentUid,
  });

  // External rollup over all remaining unclaimed processes.
  const external = rollupExternalProcesses(byPid, attributedPids, cpuCount, resolvedMemTotal);

  // Finalize pane sorting & topProcs, and aggregate into windowsById.
  for (const paneStats of panesById.values()) {
    paneStats.procs.sort((a, b) => compareByPressureDesc(a, b, cpuCount, resolvedMemTotal));
    paneStats.topProcs = paneStats.procs.slice(0, TOP_PROCS_LIMIT);

    const win = windowsById.get(paneStats.windowId);
    if (win) {
      win.cpuPercent += paneStats.cpuPercent;
      win.memBytes += paneStats.memBytes;
      win.swapBytes += paneStats.swapBytes;
      win.ioBps += paneStats.ioBps;
      win.procCount += paneStats.procCount;
      win.orphanCount += paneStats.orphanCount;
    }
  }

  return {
    panesById,
    windowsById,
    attributedPids,
    external,
    orphanCandidatesQueued,
  };
}
