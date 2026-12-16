// macOS per-process stats based on one cached `ps` snapshot.
// Darwin has no Linux-style /proc tree, so build PID/PPID relationships once
// and reuse them for all windows in the same sampling cycle.

import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { commandBasename } from './agent-status.js';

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
    // ucomm is a whitespace-free executable name on Darwin; command is the
    // remainder and may contain arbitrary spaces.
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

/** Parse rich 10-column Darwin `ps` output with delta CPU and PID-reuse detection. */
export function parseDarwinRichPs(stdout, { prevByPid = null, dtSec = 0, cpuCount: cores = EFFECTIVE_CPU_COUNT, epoch = 0 } = {}) {
  const processes = new Map();
  const maxCpu = Math.max(1, Number(cores) || EFFECTIVE_CPU_COUNT) * 100;

  for (const line of String(stdout || '').split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const pgid = Number(m[3]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0 || !Number.isInteger(pgid) || pgid < 0) {
      continue;
    }

    const rawTdev = m[4];
    const ttyDev = rawTdev === '??' || rawTdev === '-' || rawTdev === '-1' ? '0' : rawTdev;
    const cputimeSec = parseDarwinCpuTime(m[5]);
    const rawPcpu = Number(m[6]);
    const warmCpu = Number.isFinite(rawPcpu) ? Math.min(maxCpu, Math.max(0, rawPcpu)) : 0;
    const rawRss = Number(m[7]);
    const rssKb = Number.isFinite(rawRss) ? Math.max(0, rawRss) : 0;
    const stat = m[8];
    const foreground = stat.includes('+');
    const { ucomm, command } = splitUcommAndCommand(m[9]);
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

export async function loadDarwinProcessSnapshot({ maxAgeMs = PS_CACHE_MS, runner, now } = {}) {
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
      const raw = runner
        ? await runner()
        : await execFileAsync('/bin/ps', [
            '-ww', '-eo', 'pid=,ppid=,pgid=,tdev=,time=,pcpu=,rss=,stat=,ucomm=,command=',
          ], { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER });
      const stdout = typeof raw === 'string' ? raw : (raw?.stdout ?? '');
      const sampledAt = getNow();
      const prevByPid = _cachedSnapshot ? _cachedSnapshot.byPid : null;
      const dtSec = _cachedSnapshot && _cachedSnapshot.sampledAt > 0
        ? Math.max(0, (sampledAt - _cachedSnapshot.sampledAt) / 1000)
        : 0;
      const epoch = ++_darwinEpoch;
      const byPid = parseDarwinRichPs(stdout, {
        prevByPid,
        dtSec,
        cpuCount: EFFECTIVE_CPU_COUNT,
        epoch,
      });
      const snapshot = {
        available: true,
        stale: false,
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
  let rssKb = 0;
  for (const pid of pids) {
    const proc = snapshot.byPid.get(pid);
    if (!proc) continue;
    cpuPercent += proc.cpuPercent;
    rssKb += proc.rssKb;
  }
  return {
    cpuPercent,
    memBytes: rssKb * 1024,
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
    group.memBytes += proc.rssKb * 1024;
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
    memBytes: proc.rssKb * 1024,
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
}

export const cpuCount = os.cpus().length;
