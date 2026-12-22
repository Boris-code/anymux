// macOS per-process stats using a native libproc/proc_pid_rusage helper (real
// phys_footprint in <10 ms) with automatic graceful fallback to `/bin/ps`.
// Darwin has no Linux-style /proc tree, so build PID/PPID relationships once
// and reuse them for all windows in the same sampling cycle.

import os from 'node:os';
import path from 'node:path';
import { accessSync, constants as fsConstants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { commandBasename } from './agent-status.js';
import { appDir } from './legacy-names.js';
import { repoPath } from './paths.js';

const execFileAsync = promisify(execFile);
const PS_CACHE_MS = 1_250;
const PS_TIMEOUT_MS = 1_500;
const PS_MAX_BUFFER = 8 * 1024 * 1024;
const EFFECTIVE_CPU_COUNT = Math.max(1, os.cpus().length || 1);

let _cachedSnapshot = null;
let _cachedAt = 0;
let _lastFailed = false;
let _snapshotPromise = null;
let _darwinEpoch = 0;
let _resetSeq = 0;
let _cachedHelperPath = undefined;

function isExecutableFile(candidate) {
  if (!candidate || typeof candidate !== 'string') return false;
  try {
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the compiled macOS `anymux-proc-snapshot` helper binary if present. */
export function resolveDarwinProcHelperPath({ refresh = false } = {}) {
  if (!refresh && _cachedHelperPath !== undefined) return _cachedHelperPath;
  const candidates = [];
  if (process.env.ANYMUX_DARWIN_PROC_HELPER) {
    candidates.push(process.env.ANYMUX_DARWIN_PROC_HELPER);
  }
  try {
    const dataDir = appDir('data');
    if (dataDir) candidates.push(path.join(dataDir, 'bin', 'anymux-proc-snapshot'));
  } catch { /* ignore */ }
  candidates.push(repoPath('dist', 'darwin-proc-snapshot'));
  if (process.execPath) {
    candidates.push(path.join(path.dirname(process.execPath), 'anymux-proc-snapshot'));
  }
  const found = candidates.find((p) => isExecutableFile(p)) || null;
  _cachedHelperPath = found;
  return found;
}

function processName(command, fallback = '') {
  const first = String(command || '').trim().split(/\s+/, 1)[0];
  return fallback || (first ? path.basename(first) : 'unknown');
}

/** Parse Darwin `ps -o time=` (`MM:SS.cc`, `HH:MM:SS.cc`, `D-HH:MM:SS`) into seconds. */
export function parseDarwinCpuTime(str) {
  if (typeof str !== 'string') return 0;
  const trimmed = str.trim();
  if (!trimmed) return 0;
  const m = trimmed.match(/^(?:(\d+)-)?(\d+):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/);
  if (!m) return 0;

  const hasDays = m[1] !== undefined;
  const days = hasDays ? Number(m[1]) : 0;
  const a = Number(m[2]);
  const b = Number(m[3]);
  const hasThird = m[4] !== undefined;
  const c = hasThird ? Number(m[4]) : 0;
  const frac = m[5] !== undefined ? Number(`0.${m[5]}`) : 0;

  let total;
  if (!hasThird) {
    if (hasDays || b >= 60) return 0;
    total = a * 60 + b + frac;
  } else {
    if (b >= 60 || c >= 60) return 0;
    total = days * 86_400 + a * 3_600 + b * 60 + c + frac;
  }
  return Number.isFinite(total) && total >= 0 ? Math.round(total * 1000) / 1000 : 0;
}

function splitUcommAndCommand(rest) {
  // On macOS, ps formats ucomm= as a fixed 16-char column (MAXCOMLEN=16) before command=.
  // GUI helper binaries (e.g. "ego Helper (Node") can contain spaces inside ucomm.
  if (rest.length > 17 && rest[16] === ' ' && rest[17] !== ' ') {
    const col16 = rest.slice(0, 16);
    const after16 = rest.slice(17);
    const trimmedCol = col16.trimEnd();
    if (!col16.includes('/') && trimmedCol.includes(' ') && after16.includes(trimmedCol)) {
      return { ucomm: trimmedCol, command: after16.trim() };
    }
  }
  const m = rest.match(/^(\S+)\s*(.*)$/);
  if (!m) return { ucomm: '', command: '' };
  return { ucomm: m[1], command: m[2].trim() };
}

function resolveStartKey(comm, prev, reused, epoch) {
  if (!prev) return `${comm}:${epoch}`;
  if (!reused) return prev.startKey || `${comm}:${epoch}`;
  const m = String(prev.startKey || '').match(/:(\d+)$/);
  const nextGen = m ? Number(m[1]) + 1 : 1;
  return `${comm}:${Math.max(nextGen, epoch)}`;
}

function buildChildrenMap(byPid) {
  const children = new Map();
  for (const proc of byPid.values()) {
    if (proc.ppid <= 0 || proc.pid === proc.ppid) continue;
    let list = children.get(proc.ppid);
    if (!list) {
      list = [];
      children.set(proc.ppid, list);
    }
    list.push(proc.pid);
  }
  return children;
}

/** Parse `ps -axo pid=,ppid=,%cpu=,rss=,ucomm=,command=` output. */
export function parseDarwinPs(output) {
  const processes = new Map();
  for (const line of String(output || '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s*(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const cpuPercent = Number(m[3]);
    const rssKb = Number(m[4]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid)) continue;
    processes.set(pid, {
      pid,
      ppid,
      cpuPercent: Number.isFinite(cpuPercent) ? Math.max(0, cpuPercent) : 0,
      rssKb: Number.isFinite(rssKb) ? Math.max(0, rssKb) : 0,
      comm: processName(m[6], m[5]),
      cmdline: (m[6].trim() || m[5]).slice(0, 200),
    });
  }
  return processes;
}

/**
 * Parse TSV output from `anymux-proc-snapshot`:
 *   pid\tppid\tpgid\tuid\ttdev\tcputime_sec\tfootprint_bytes\trss_bytes\tstat\tstart_sec.usec\tcomm\tcmdline
 */
export function parseDarwinNativeSnapshot(stdout, { prevByPid = null, dtSec = 0, cpuCount: cores = EFFECTIVE_CPU_COUNT, epoch = 0 } = {}) {
  const processes = new Map();
  const maxCpu = Math.max(1, Number(cores) || EFFECTIVE_CPU_COUNT) * 100;

  for (const line of String(stdout || '').split('\n')) {
    if (!line) continue;
    const cols = line.split('\t');
    if (cols.length < 11) continue;

    const pid = Number(cols[0]);
    const ppid = Number(cols[1]);
    const pgid = Number(cols[2]);
    const uid = Number(cols[3]);
    if (
      !Number.isInteger(pid) || pid <= 0
      || !Number.isInteger(ppid) || ppid < 0
      || !Number.isInteger(pgid) || pgid < 0
    ) {
      continue;
    }

    const rawTdev = cols[4] || '0';
    const ttyDev = rawTdev === '??' || rawTdev === '-' || rawTdev === '-1' ? '0' : rawTdev;
    const rawCpuSec = Number(cols[5]);
    const cputimeSec = Number.isFinite(rawCpuSec) && rawCpuSec >= 0 ? Math.round(rawCpuSec * 1000) / 1000 : 0;
    const rawFootprint = Number(cols[6]);
    const footprintBytes = Number.isFinite(rawFootprint) && rawFootprint > 0 ? Math.round(rawFootprint) : 0;
    const rawRss = Number(cols[7]);
    const rssBytes = Number.isFinite(rawRss) && rawRss > 0 ? Math.round(rawRss) : 0;
    const effectiveMemBytes = footprintBytes > 0 ? footprintBytes : rssBytes;
    const rssKb = Math.round(effectiveMemBytes / 1024);
    const residentRssKb = Math.round(rssBytes / 1024);
    const stat = cols[8] || 'S';
    const foreground = stat.includes('+');
    const startStamp = cols[9] || '';
    const comm = (cols[10] || '').trim() || 'unknown';
    const cmdline = (cols.length >= 12 ? cols.slice(11).join(' ') : '').trim() || comm;
    const basename = commandBasename(cmdline || comm);

    const prev = prevByPid instanceof Map ? prevByPid.get(pid) : null;
    const startKey = startStamp ? `${comm}:${startStamp}` : resolveStartKey(comm, prev, prev ? (cputimeSec < prev.cputimeSec || comm !== prev.comm) : false, epoch);
    const reused = prev ? (prev.startKey !== startKey || cputimeSec < prev.cputimeSec) : false;

    let cpuPercent;
    if (!prev || reused) {
      cpuPercent = 0;
    } else if (Number.isFinite(dtSec) && dtSec > 0) {
      const deltaCpu = ((cputimeSec - prev.cputimeSec) / dtSec) * 100;
      cpuPercent = Number.isFinite(deltaCpu) ? Math.min(maxCpu, Math.max(0, deltaCpu)) : 0;
    } else {
      cpuPercent = Number.isFinite(prev.cpuPercent) ? prev.cpuPercent : 0;
    }

    processes.set(pid, {
      pid,
      ppid,
      pgid,
      sid: 0,
      uid: Number.isInteger(uid) && uid >= 0 ? uid : undefined,
      ttyDev,
      stat,
      foreground,
      cpuPercent,
      cputimeSec,
      rssKb,
      residentRssKb,
      footprintBytes,
      swapKb: 0,
      ioBps: 0,
      comm,
      cmdline,
      basename,
      startKey,
    });
  }

  return processes;
}

/**
 * Parse rich 10-column (legacy) or 11-column (`uid=`-enhanced) Darwin `ps` output
 * with delta CPU and PID-reuse detection.
 */
export function parseDarwinRichPs(stdout, { prevByPid = null, dtSec = 0, cpuCount: cores = EFFECTIVE_CPU_COUNT, epoch = 0 } = {}) {
  const processes = new Map();
  const maxCpu = Math.max(1, Number(cores) || EFFECTIVE_CPU_COUNT) * 100;

  for (const line of String(stdout || '').split('\n')) {
    // 11-col format: pid ppid pgid uid tdev time(has ':') pcpu rss stat ucomm+command
    // 10-col format: pid ppid pgid tdev time(has ':') pcpu rss stat ucomm+command
    let m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S*:\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    let hasUid = true;
    if (!m) {
      m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.+)$/);
      hasUid = false;
    }
    if (!m) continue;

    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const pgid = Number(m[3]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0 || !Number.isInteger(pgid) || pgid < 0) {
      continue;
    }

    const uid = hasUid ? Number(m[4]) : undefined;
    const offset = hasUid ? 1 : 0;
    const rawTdev = m[4 + offset];
    const ttyDev = rawTdev === '??' || rawTdev === '-' || rawTdev === '-1' ? '0' : rawTdev;
    const cputimeSec = parseDarwinCpuTime(m[5 + offset]);
    const rawPcpu = Number(m[6 + offset]);
    const warmCpu = Number.isFinite(rawPcpu) ? Math.min(maxCpu, Math.max(0, rawPcpu)) : 0;
    const rawRss = Number(m[7 + offset]);
    const rssKb = Number.isFinite(rawRss) ? Math.max(0, rawRss) : 0;
    const stat = m[8 + offset];
    const foreground = stat.includes('+');
    const { ucomm, command } = splitUcommAndCommand(m[9 + offset]);
    const cmdline = command || ucomm;
    const comm = ucomm || processName(cmdline);
    const basename = commandBasename(cmdline || comm);

    const prev = prevByPid instanceof Map ? prevByPid.get(pid) : null;
    const reused = prev ? (cputimeSec < prev.cputimeSec || comm !== prev.comm) : false;

    let cpuPercent;
    if (!prev || reused) {
      cpuPercent = warmCpu;
    } else if (Number.isFinite(dtSec) && dtSec > 0) {
      const deltaCpu = ((cputimeSec - prev.cputimeSec) / dtSec) * 100;
      cpuPercent = Number.isFinite(deltaCpu) ? Math.min(maxCpu, Math.max(0, deltaCpu)) : warmCpu;
    } else {
      cpuPercent = Number.isFinite(prev.cpuPercent) ? prev.cpuPercent : warmCpu;
    }

    processes.set(pid, {
      pid,
      ppid,
      pgid,
      sid: 0,
      ...(Number.isInteger(uid) && uid >= 0 ? { uid } : {}),
      ttyDev,
      stat,
      foreground,
      cpuPercent,
      cputimeSec,
      rssKb,
      swapKb: 0,
      ioBps: 0,
      comm,
      cmdline,
      basename,
      startKey: resolveStartKey(comm, prev, reused, epoch),
    });
  }
  return processes;
}

async function runDefaultDarwinCollector({ helperPath } = {}) {
  const resolvedHelper = helperPath !== undefined ? helperPath : resolveDarwinProcHelperPath();
  if (resolvedHelper) {
    try {
      const { stdout } = await execFileAsync(resolvedHelper, [], {
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
      });
      if (stdout && stdout.trim()) {
        return { format: 'native', stdout };
      }
    } catch {
      // Fall through cleanly to /bin/ps when native helper is missing or errors.
    }
  }
  const { stdout } = await execFileAsync('/bin/ps', [
    '-ww', '-eo', 'pid=,ppid=,pgid=,uid=,tdev=,time=,pcpu=,rss=,stat=,ucomm=,command=',
  ], { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER });
  return { format: 'ps', stdout };
}

export async function loadDarwinProcessSnapshot({ maxAgeMs = PS_CACHE_MS, runner, now, helperPath } = {}) {
  const getNow = typeof now === 'function' ? now : () => (Number.isFinite(now) ? now : Date.now());
  const checkNow = getNow();
  const effectiveMaxAge = Number.isFinite(maxAgeMs) ? Math.max(0, maxAgeMs) : PS_CACHE_MS;

  if (_cachedSnapshot && !_lastFailed && effectiveMaxAge > 0 && checkNow - _cachedAt < effectiveMaxAge) {
    return _cachedSnapshot;
  }
  if (_snapshotPromise) return _snapshotPromise;

  const seq = _resetSeq;
  let runPromise;
  runPromise = (async () => {
    try {
      let format = 'ps';
      let stdout = '';
      if (runner) {
        const raw = await runner();
        if (raw && typeof raw === 'object' && raw.format === 'native') {
          format = 'native';
          stdout = String(raw.stdout ?? '');
        } else {
          stdout = typeof raw === 'string' ? raw : (raw?.stdout ?? '');
        }
      } else {
        const res = await runDefaultDarwinCollector({ helperPath });
        format = res.format;
        stdout = res.stdout;
      }

      const sampledAt = getNow();
      const prevByPid = _cachedSnapshot ? _cachedSnapshot.byPid : null;
      const dtSec = _cachedSnapshot && _cachedSnapshot.sampledAt > 0
        ? Math.max(0, (sampledAt - _cachedSnapshot.sampledAt) / 1000)
        : 0;
      const epoch = ++_darwinEpoch;
      const byPid = format === 'native'
        ? parseDarwinNativeSnapshot(stdout, { prevByPid, dtSec, cpuCount: EFFECTIVE_CPU_COUNT, epoch })
        : parseDarwinRichPs(stdout, { prevByPid, dtSec, cpuCount: EFFECTIVE_CPU_COUNT, epoch });

      const snapshot = {
        available: true,
        stale: false,
        source: format,
        sampledAt,
        cpuCount: EFFECTIVE_CPU_COUNT,
        byPid,
        children: buildChildrenMap(byPid),
      };
      if (seq === _resetSeq) {
        _cachedSnapshot = snapshot;
        _cachedAt = sampledAt;
        _lastFailed = false;
      }
      return snapshot;
    } catch {
      if (seq === _resetSeq) {
        _lastFailed = true;
        if (_cachedSnapshot) {
          return { ..._cachedSnapshot, stale: true };
        }
      }
      return {
        available: true,
        stale: true,
        sampledAt: getNow(),
        cpuCount: EFFECTIVE_CPU_COUNT,
        byPid: new Map(),
        children: new Map(),
      };
    } finally {
      if (_snapshotPromise === runPromise) {
        _snapshotPromise = null;
      }
    }
  })();

  _snapshotPromise = runPromise;
  return runPromise;
}

async function loadSnapshot() {
  return loadDarwinProcessSnapshot();
}

async function collectPidsFromSnapshot(rootPid, snapshot) {
  const root = Number(rootPid);
  if (!Number.isInteger(root) || root <= 0 || !snapshot.byPid.has(root)) return [];
  const out = [];
  const seen = new Set();
  const stack = [root];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    for (const child of snapshot.children.get(pid) || []) stack.push(child);
  }
  return out;
}

export async function collectPids(rootPid) {
  return collectPidsFromSnapshot(rootPid, await loadSnapshot());
}

export async function sampleTree(rootPid) {
  const snapshot = await loadSnapshot();
  const pids = await collectPidsFromSnapshot(rootPid, snapshot);
  let cpuPercent = 0;
  let memBytes = 0;
  for (const pid of pids) {
    const proc = snapshot.byPid.get(pid);
    if (!proc) continue;
    cpuPercent += proc.cpuPercent;
    memBytes += proc.footprintBytes > 0 ? proc.footprintBytes : (proc.rssKb * 1024);
  }
  return {
    cpuPercent,
    memBytes,
    swapBytes: 0,
    ioBps: 0,
    procCount: pids.length,
    pids,
  };
}

export async function sampleNonTmuxByComm(excludePids) {
  const snapshot = await loadSnapshot();
  const excluded = excludePids instanceof Set ? excludePids : new Set(excludePids || []);
  const byComm = new Map();
  for (const proc of snapshot.byPid.values()) {
    if (excluded.has(proc.pid)) continue;
    let group = byComm.get(proc.comm);
    if (!group) {
      group = { comm: proc.comm, cpuPercent: 0, memBytes: 0, swapBytes: 0, ioBps: 0, procCount: 0 };
      byComm.set(proc.comm, group);
    }
    group.cpuPercent += proc.cpuPercent;
    group.memBytes += proc.footprintBytes > 0 ? proc.footprintBytes : (proc.rssKb * 1024);
    group.procCount += 1;
  }
  return Array.from(byComm.values()).filter(
    (g) => g.cpuPercent > 0.05 || g.memBytes > 4 * 1024 * 1024,
  );
}

export async function samplePidDetail(pid) {
  const proc = (await loadSnapshot()).byPid.get(Number(pid));
  if (!proc) return null;
  return {
    pid: proc.pid,
    comm: proc.comm,
    cmdline: String(proc.cmdline || proc.comm || '').slice(0, 200),
    cpuPercent: proc.cpuPercent,
    memBytes: proc.footprintBytes > 0 ? proc.footprintBytes : (proc.rssKb * 1024),
    ioBps: 0,
  };
}

export async function readDiskIo() {
  return new Map();
}

export function pruneStaleSamples() {}

export function _resetDarwinSnapshotForTests() {
  _cachedSnapshot = null;
  _cachedAt = 0;
  _lastFailed = false;
  _snapshotPromise = null;
  _darwinEpoch = 0;
  _resetSeq += 1;
  _cachedHelperPath = undefined;
}

export const cpuCount = os.cpus().length;
