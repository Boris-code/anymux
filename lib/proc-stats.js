// Per-process stats from /proc — CPU, memory, IO with delta sampling.
// Stateless reads + a stateful Map of previous samples for delta calculation.

import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import { commandBasename } from './agent-status.js';

const CLK_TCK = 100; // Linux default; SC_CLK_TCK
const CPU_COUNT = os.cpus().length;
const EFFECTIVE_CPU_COUNT = Math.max(1, CPU_COUNT || 1);
const PROC_BATCH_SIZE = 32;
const PROC_CACHE_MS = 1_250;
const DEFAULT_PAGE_SIZE = 4096;

// scope → Map<pid, { utime, stime, rb, wb, ts, starttime, cpuPercent }>
const _prevByScope = new Map();
const _prevDiskStats = new Map(); // device-name → { readSectors, writeSectors, ts }

let _cachedSnapshot = null;
let _cachedAt = 0;
let _lastFailed = false;
let _snapshotPromise = null;
let _resetSeq = 0;

function prevMapForScope(scope = 'default') {
  const key = scope || 'default';
  let map = _prevByScope.get(key);
  if (!map) {
    map = new Map();
    _prevByScope.set(key, map);
  }
  return map;
}

function splitLinuxStatFields(buf) {
  const text = String(buf || '').trim();
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open <= 0 || close <= open) return null;
  const pid = Number(text.slice(0, open).trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const comm = text.slice(open + 1, close);
  const after = text.slice(close + 1).trim();
  if (!after) return null;
  const rest = after.split(/\s+/);
  return { pid, comm, rest };
}

/** Parse `/proc/<pid>/stat` line into structured fields; returns null when malformed. */
export function parseLinuxStatLine(buf) {
  const split = splitLinuxStatFields(buf);
  if (!split || split.rest.length < 22) return null;
  const { pid, comm, rest } = split;
  const state = rest[0];
  const ppid = Number(rest[1]);
  const pgrp = Number(rest[2]);
  const session = Number(rest[3]);
  const ttyNr = Number(rest[4]);
  const tpgid = Number(rest[5]);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const starttime = Number(rest[19]);
  const rssPages = Number(rest[21]);

  if (
    !state
    || !Number.isInteger(ppid) || ppid < 0
    || !Number.isInteger(pgrp)
    || !Number.isInteger(session)
    || !Number.isFinite(ttyNr)
    || !Number.isFinite(tpgid)
    || !Number.isFinite(utime) || utime < 0
    || !Number.isFinite(stime) || stime < 0
    || !Number.isFinite(starttime) || starttime < 0
    || !Number.isFinite(rssPages) || rssPages < 0
  ) {
    return null;
  }

  return {
    pid,
    comm,
    state,
    ppid,
    pgrp,
    session,
    ttyNr,
    tpgid,
    utime,
    stime,
    starttime,
    rssPages,
  };
}

async function readStat(pid) {
  const buf = await readFile(`/proc/${pid}/stat`, 'utf8');
  const split = splitLinuxStatFields(buf);
  if (!split || split.rest.length < 13) {
    throw new Error(`Invalid /proc/${pid}/stat`);
  }
  return {
    utime: Number(split.rest[11]),
    stime: Number(split.rest[12]),
  };
}

async function readStatus(pid) {
  const buf = await readFile(`/proc/${pid}/status`, 'utf8');
  const r = buf.match(/^VmRSS:\s+(\d+)\s+kB/m);
  const s = buf.match(/^VmSwap:\s+(\d+)\s+kB/m);
  return { rssKb: r ? Number(r[1]) : 0, swapKb: s ? Number(s[1]) : 0 };
}

async function readIo(pid) {
  try {
    const buf = await readFile(`/proc/${pid}/io`, 'utf8');
    const r = buf.match(/^read_bytes:\s+(\d+)/m);
    const w = buf.match(/^write_bytes:\s+(\d+)/m);
    return { rb: r ? Number(r[1]) : 0, wb: w ? Number(w[1]) : 0 };
  } catch {
    // EACCES if not owner; fall back to 0
    return { rb: 0, wb: 0 };
  }
}

async function readChildren(pid) {
  try {
    const buf = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8');
    return buf.trim().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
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

function collectPidsFromSnapshot(rootPid, snapshot) {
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
    for (const c of snapshot.children.get(pid) || []) {
      if (!seen.has(c)) stack.push(c);
    }
  }
  return out;
}

async function collectPidsViaTaskChildren(rootPid) {
  const out = [];
  const seen = new Set();
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    const children = await readChildren(pid);
    for (const c of children) {
      if (!seen.has(c)) stack.push(c);
    }
  }
  return out;
}

// Walk the process tree rooted at `rootPid`, returning all descendant PIDs (incl. root).
export async function collectPids(rootPid) {
  const root = Number(rootPid);
  if (!Number.isInteger(root) || root <= 0) return [];
  const snapshot = await loadLinuxProcessSnapshot();
  if (snapshot.byPid.size > 0) {
    return collectPidsFromSnapshot(root, snapshot);
  }
  return collectPidsViaTaskChildren(root);
}

// Sample one PID; returns { cpuPercent (delta-based), rssKb, ioBps }.
export async function samplePid(pid, now, scope = 'default') {
  const [stat, status, io] = await Promise.all([
    readStat(pid).catch(() => null),
    readStatus(pid).catch(() => null),
    readIo(pid),
  ]);
  if (!stat || !status) return null;

  const prevMap = prevMapForScope(scope);
  const prev = prevMap.get(pid);
  prevMap.set(pid, {
    utime: stat.utime,
    stime: stat.stime,
    rb: io.rb,
    wb: io.wb,
    ts: now,
  });

  let cpuPercent = 0;
  let ioBps = 0;
  if (prev) {
    const dtSec = (now - prev.ts) / 1000;
    if (dtSec > 0) {
      const jiffies = Math.max(0, (stat.utime + stat.stime) - (prev.utime + prev.stime));
      cpuPercent = (jiffies / CLK_TCK / dtSec) * 100; // single-core %
      const ioDelta = Math.max(0, io.rb - prev.rb) + Math.max(0, io.wb - prev.wb);
      ioBps = ioDelta / dtSec;
    }
  }
  return { cpuPercent, rssKb: status.rssKb, swapKb: status.swapKb, ioBps };
}

// Aggregate stats for a process tree rooted at rootPid.
export async function sampleTree(rootPid, scope = 'default') {
  const pids = await collectPids(rootPid);
  const now = Date.now();
  const samples = [];
  for (let i = 0; i < pids.length; i += PROC_BATCH_SIZE) {
    const batch = pids.slice(i, i + PROC_BATCH_SIZE);
    const batchSamples = await Promise.all(batch.map((pid) => samplePid(pid, now, scope)));
    samples.push(...batchSamples);
  }
  let cpu = 0, rss = 0, swap = 0, io = 0, count = 0;
  for (const s of samples) {
    if (!s) continue;
    cpu += s.cpuPercent;
    rss += s.rssKb;
    swap += s.swapKb;
    io += s.ioBps;
    count++;
  }
  return {
    cpuPercent: cpu,
    memBytes: rss * 1024,
    swapBytes: swap * 1024,
    ioBps: io,
    procCount: count,
    pids,
  };
}

export async function readDiskIo() {
  const buf = await readFile('/proc/diskstats', 'utf8').catch(() => '');
  const now = Date.now();
  const out = new Map();
  for (const line of buf.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 14) continue;
    const name = parts[2];
    if (name.startsWith('loop') || name.startsWith('ram')) continue;
    const readSectors = Number(parts[5]);
    const writeSectors = Number(parts[9]);
    if (!Number.isFinite(readSectors) || !Number.isFinite(writeSectors)) continue;
    const prev = _prevDiskStats.get(name);
    _prevDiskStats.set(name, { readSectors, writeSectors, ts: now });
    if (!prev) {
      out.set(name, { readBps: 0, writeBps: 0 });
      continue;
    }
    const dt = (now - prev.ts) / 1000;
    if (dt <= 0) {
      out.set(name, { readBps: 0, writeBps: 0 });
      continue;
    }
    const SECTOR = 512;
    out.set(name, {
      readBps: Math.max(0, ((readSectors - prev.readSectors) * SECTOR) / dt),
      writeBps: Math.max(0, ((writeSectors - prev.writeSectors) * SECTOR) / dt),
    });
  }
  return out;
}

// Garbage-collect _prev entries that weren't touched in the last N polls.
export function pruneStaleSamples(maxAgeMs, scope = null) {
  const cutoff = Date.now() - maxAgeMs;
  const targets = scope ? [[scope, _prevByScope.get(scope)]] : [..._prevByScope.entries()];
  for (const [scopeKey, map] of targets) {
    if (!map) continue;
    for (const [pid, v] of map) {
      if (v.ts < cutoff) map.delete(pid);
    }
    if (map.size === 0) _prevByScope.delete(scopeKey);
  }
}

async function readComm(pid) {
  try {
    const buf = await readFile(`/proc/${pid}/comm`, 'utf8');
    return buf.trim();
  } catch {
    return null;
  }
}

function filterPidEntries(entries) {
  const pids = [];
  for (const e of entries) {
    if (/^\d+$/.test(e)) {
      const n = Number(e);
      if (Number.isInteger(n) && n > 0) pids.push(n);
    }
  }
  return pids;
}

async function listAllPids(readdirFn = readdir) {
  try {
    return filterPidEntries(await readdirFn('/proc'));
  } catch {
    return [];
  }
}

export async function loadLinuxProcessSnapshot({
  maxAgeMs = PROC_CACHE_MS,
  now,
  pageSize = DEFAULT_PAGE_SIZE,
  readFileFn = readFile,
  readdirFn = readdir,
  scope = 'snapshot',
} = {}) {
  const getNow = typeof now === 'function' ? now : () => (Number.isFinite(now) ? now : Date.now());
  const checkNow = getNow();
  const effectiveMaxAge = Number.isFinite(maxAgeMs) ? Math.max(0, maxAgeMs) : PROC_CACHE_MS;

  if (_cachedSnapshot && !_lastFailed && effectiveMaxAge > 0 && checkNow - _cachedAt < effectiveMaxAge) {
    return _cachedSnapshot;
  }
  if (_snapshotPromise) return _snapshotPromise;

  const seq = _resetSeq;
  let runPromise;
  runPromise = (async () => {
    try {
      const pids = filterPidEntries(await readdirFn('/proc'));
      const parsedList = [];
      for (let i = 0; i < pids.length; i += PROC_BATCH_SIZE) {
        const batch = pids.slice(i, i + PROC_BATCH_SIZE);
        const buffers = await Promise.all(
          batch.map((pid) => readFileFn(`/proc/${pid}/stat`, 'utf8').catch(() => null)),
        );
        for (const buf of buffers) {
          if (!buf) continue;
          const parsed = parseLinuxStatLine(buf);
          if (parsed) parsedList.push(parsed);
        }
      }

      const sampledAt = getNow();
      const prevMap = prevMapForScope(scope);
      const effectivePageSize = Number.isFinite(pageSize) && pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE;
      const maxCpu = EFFECTIVE_CPU_COUNT * 100;
      const byPid = new Map();

      for (const stat of parsedList) {
        const prev = prevMap.get(stat.pid);
        const reused = prev ? prev.starttime !== stat.starttime : false;
        let cpuPercent = 0;

        if (prev && !reused) {
          const dtSec = (sampledAt - prev.ts) / 1000;
          if (dtSec > 0) {
            const jiffies = Math.max(0, (stat.utime + stat.stime) - (prev.utime + prev.stime));
            cpuPercent = Math.min(maxCpu, (jiffies / CLK_TCK / dtSec) * 100);
          } else {
            cpuPercent = Number.isFinite(prev.cpuPercent) ? prev.cpuPercent : 0;
          }
        }

        prevMap.set(stat.pid, {
          utime: stat.utime,
          stime: stat.stime,
          starttime: stat.starttime,
          ts: sampledAt,
          cpuPercent,
        });

        const foreground = stat.tpgid > 0 && stat.tpgid === stat.pgrp;
        byPid.set(stat.pid, {
          pid: stat.pid,
          ppid: stat.ppid,
          pgid: stat.pgrp,
          sid: stat.session,
          ttyDev: stat.ttyNr,
          stat: foreground ? `${stat.state}+` : stat.state,
          foreground,
          cpuPercent,
          cputimeSec: (stat.utime + stat.stime) / CLK_TCK,
          rssKb: (stat.rssPages * effectivePageSize) / 1024,
          swapKb: 0,
          ioBps: 0,
          comm: stat.comm,
          cmdline: '',
          basename: commandBasename(stat.comm),
          startKey: String(stat.starttime),
        });
      }

      for (const pid of prevMap.keys()) {
        if (!byPid.has(pid)) prevMap.delete(pid);
      }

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

/** Lazily hydrate `cmdline` (and `basename`) only for requested PIDs. */
export async function populateLinuxCmdlines(snapshot, pids, readFileFn = readFile) {
  if (!snapshot || !(snapshot.byPid instanceof Map) || !pids) return;
  const targets = [];
  const seen = new Set();
  for (const rawPid of pids) {
    const pid = Number(rawPid);
    if (seen.has(pid)) continue;
    seen.add(pid);
    const proc = snapshot.byPid.get(pid);
    if (proc && !proc.cmdline) targets.push(proc);
  }
  for (let i = 0; i < targets.length; i += PROC_BATCH_SIZE) {
    const batch = targets.slice(i, i + PROC_BATCH_SIZE);
    await Promise.all(
      batch.map(async (proc) => {
        const raw = await readFileFn(`/proc/${proc.pid}/cmdline`, 'utf8').catch(() => '');
        const clean = raw.replace(/\0+/g, ' ').trim();
        if (clean) {
          proc.cmdline = clean;
          proc.basename = commandBasename(clean);
        }
      }),
    );
  }
}

export function _resetLinuxSnapshotForTests() {
  _cachedSnapshot = null;
  _cachedAt = 0;
  _lastFailed = false;
  _snapshotPromise = null;
  _prevByScope.clear();
  _prevDiskStats.clear();
  _resetSeq += 1;
}

// Sample every PID NOT in `excludePids`, group by command name (comm).
// Returns array of { comm, cpuPercent, memBytes, swapBytes, ioBps, procCount }.
export async function sampleNonTmuxByComm(excludePids, scope = 'default') {
  const exclude = excludePids instanceof Set ? excludePids : new Set(excludePids);
  const allPids = await listAllPids();
  const targets = allPids.filter((p) => !exclude.has(p));
  const now = Date.now();
  const items = [];
  for (let i = 0; i < targets.length; i += PROC_BATCH_SIZE) {
    const batch = targets.slice(i, i + PROC_BATCH_SIZE);
    const batchItems = await Promise.all(
      batch.map(async (pid) => {
        const [sample, comm] = await Promise.all([
          samplePid(pid, now, scope).catch(() => null),
          readComm(pid),
        ]);
        return { pid, comm, sample };
      }),
    );
    items.push(...batchItems);
  }
  const byComm = new Map();
  for (const it of items) {
    if (!it.sample || !it.comm) continue;
    let g = byComm.get(it.comm);
    if (!g) {
      g = { comm: it.comm, cpuPercent: 0, memBytes: 0, swapBytes: 0, ioBps: 0, procCount: 0 };
      byComm.set(it.comm, g);
    }
    g.cpuPercent += it.sample.cpuPercent;
    g.memBytes += it.sample.rssKb * 1024;
    g.swapBytes += it.sample.swapKb * 1024;
    g.ioBps += it.sample.ioBps;
    g.procCount += 1;
  }
  // Drop near-zero noise to keep payload small
  return Array.from(byComm.values()).filter(
    (g) => g.cpuPercent > 0.05 || g.memBytes > 4 * 1024 * 1024 || g.ioBps > 0 || g.swapBytes > 0,
  );
}

export async function samplePidDetail(pid, scope = 'default') {
  const now = Date.now();
  const [base, comm, cmdline] = await Promise.all([
    samplePid(pid, now, scope),
    readFile(`/proc/${pid}/comm`, 'utf8').catch(() => ''),
    readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => ''),
  ]);
  if (!base) return null;
  // /proc/<pid>/cmdline uses NUL separators; convert to spaces and trim.
  const cmdlineClean = (cmdline.replace(/\0+/g, ' ').trim() || comm.trim()).slice(0, 200);
  return {
    pid,
    comm: comm.trim(),
    cmdline: cmdlineClean,
    cpuPercent: base.cpuPercent,
    memBytes: base.rssKb * 1024,
    ioBps: base.ioBps,
  };
}

export const cpuCount = CPU_COUNT;
