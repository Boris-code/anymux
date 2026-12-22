// Cross-platform host memory, swap, CPU and disk collectors.

import os from 'node:os';
import { readFile, statfs } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const IS_DARWIN = process.platform === 'darwin';
const IS_WINDOWS = process.platform === 'win32';

const _previousCpuByScope = new Map();
let _previousDarwinDiskIo = null;
export const DISK_STATS_CACHE_MS = 30_000;
let _cachedDiskStats = null;
let _cachedDiskStatsAt = 0;
let _diskStatsPromise = null;

const EXCLUDED_FS = new Set([
  'tmpfs', 'devtmpfs', 'sysfs', 'proc', 'devpts', 'securityfs',
  'cgroup', 'cgroup2', 'pstore', 'debugfs', 'hugetlbfs', 'mqueue',
  'configfs', 'fusectl', 'tracefs', 'bpf', 'efivarfs', 'autofs',
  'overlay', 'squashfs', 'nsfs', 'binfmt_misc',
]);

function bytesFromUnit(value, unit) {
  const multipliers = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
  return Number(value) * (multipliers[String(unit || '').toUpperCase()] || 1);
}

export function parseDarwinSwap(output) {
  const total = String(output || '').match(/total\s*=\s*([\d.]+)([KMGT])/i);
  const used = String(output || '').match(/used\s*=\s*([\d.]+)([KMGT])/i);
  if (!total || !used) return null;
  return { total: bytesFromUnit(total[1], total[2]), used: bytesFromUnit(used[1], used[2]) };
}

export function parseDarwinVmStat(output, totalBytes) {
  const text = String(output || '');
  const pageSizeMatch = text.match(/page size of\s+(\d+)\s+bytes/i);
  if (!pageSizeMatch || !Number.isFinite(totalBytes) || totalBytes <= 0) return null;

  const pageCounts = new Map();
  for (const line of text.split('\n')) {
    const m = line.match(/^([^:]+):\s+(\d+)\.?\s*$/);
    if (m) pageCounts.set(m[1].trim(), Number(m[2]));
  }

  const pageSize = Number(pageSizeMatch[1]);
  const freePages = pageCounts.get('Pages free');
  const speculativePages = pageCounts.get('Pages speculative');
  const fileBackedPages = pageCounts.get('File-backed pages');
  if (
    !Number.isFinite(pageSize) || pageSize <= 0 ||
    !Number.isFinite(freePages) ||
    !Number.isFinite(speculativePages) ||
    !Number.isFinite(fileBackedPages)
  ) return null;

  // Activity Monitor presents file-backed/cache and currently reclaimable pages
  // outside "Memory Used". `memory_pressure -Q` reports a pressure-derived
  // availability score, not physical free bytes, so it must not be multiplied by
  // total RAM to manufacture an in-use byte count.
  const cached = Math.max(0, Math.min(
    totalBytes,
    (freePages + speculativePages + fileBackedPages) * pageSize,
  ));
  const used = Math.max(0, totalBytes - cached);
  return {
    total: totalBytes,
    used,
    cached,
    availablePercent: (cached / totalBytes) * 100,
    metric: 'activity-monitor',
  };
}

export function parseDarwinDf(output) {
  const disks = [];
  const excludedMount = /^\/System\/Volumes\/(?:VM|Preboot|Update|xarts|iSCPreboot|Hardware)(?:\/|$)/;
  for (const line of String(output || '').trim().split('\n').slice(1)) {
    const m = line.match(/^(\/dev\/\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/);
    if (!m || excludedMount.test(m[6])) continue;
    const total = Number(m[2]) * 1024;
    if (!Number.isFinite(total) || total <= 0) continue;
    disks.push({
      device: m[1],
      fstype: null,
      mount: m[6],
      total,
      used: Number(m[3]) * 1024,
      avail: Number(m[4]) * 1024,
      percent: Number(m[5]),
    });
  }
  return disks;
}

export function parseDarwinIostat(output) {
  const lines = String(output || '').trim().split('\n').filter(Boolean);
  const deviceLine = lines.find((line) => /\bdisk\d+\b/.test(line));
  const deviceCount = deviceLine ? (deviceLine.match(/\bdisk\d+\b/g) || []).length : 0;
  if (deviceCount === 0) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const values = lines[i].trim().split(/\s+/).map(Number);
    if (values.length < deviceCount * 3 || values.some((v) => !Number.isFinite(v))) continue;
    let transferredMb = 0;
    for (let d = 0; d < deviceCount; d++) transferredMb += values[d * 3 + 2];
    return transferredMb * 1024 * 1024;
  }
  return null;
}

export function sampleSystemCpuPercent(cpusOrScope = undefined, maybeScope = undefined) {
  let cpus;
  let scope;
  if (typeof cpusOrScope === 'string') {
    scope = cpusOrScope || 'default';
    cpus = Array.isArray(maybeScope) ? maybeScope : os.cpus();
  } else {
    cpus = Array.isArray(cpusOrScope) ? cpusOrScope : os.cpus();
    scope = typeof maybeScope === 'string' && maybeScope ? maybeScope : 'default';
  }
  const current = cpus.reduce((sum, cpu) => {
    const times = cpu.times || {};
    const idle = Number(times.idle) || 0;
    const total = Object.values(times).reduce((a, v) => a + (Number(v) || 0), 0);
    return { idle: sum.idle + idle, total: sum.total + total };
  }, { idle: 0, total: 0 });
  const previous = _previousCpuByScope.get(scope) || null;
  _previousCpuByScope.set(scope, current);
  if (!previous) return null;
  const totalDelta = current.total - previous.total;
  const idleDelta = current.idle - previous.idle;
  if (totalDelta <= 0) return null;
  return Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100));
}

export async function readSystemMemory() {
  const total = os.totalmem();
  if (IS_DARWIN) {
    try {
      const { stdout } = await execFileAsync('/usr/bin/vm_stat', [], { timeout: 3_000 });
      const parsed = parseDarwinVmStat(stdout, total);
      if (parsed) return parsed;
    } catch {}
  }
  const free = os.freemem();
  return {
    total,
    used: Math.max(0, total - free),
    cached: null,
    availablePercent: total > 0 ? (free / total) * 100 : null,
    metric: IS_DARWIN ? 'os-free-fallback' : 'allocated',
  };
}

export async function readSystemSwap() {
  // Windows grows its page file on demand; there is no fixed swap to report.
  if (IS_WINDOWS) return { total: 0, used: 0 };
  if (IS_DARWIN) {
    try {
      const { stdout } = await execFileAsync('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { timeout: 3_000 });
      return parseDarwinSwap(stdout) || { total: 0, used: 0 };
    } catch {
      return { total: 0, used: 0 };
    }
  }
  try {
    const buf = await readFile('/proc/meminfo', 'utf8');
    const total = buf.match(/^SwapTotal:\s+(\d+)\s+kB/m);
    const free = buf.match(/^SwapFree:\s+(\d+)\s+kB/m);
    const totalBytes = total ? Number(total[1]) * 1024 : 0;
    const freeBytes = free ? Number(free[1]) * 1024 : 0;
    return { total: totalBytes, used: Math.max(0, totalBytes - freeBytes) };
  } catch {
    return { total: 0, used: 0 };
  }
}

/** The system drive plus the drive holding the user profile, e.g. C: and D:. */
export async function readWindowsDiskStats({ env = process.env, home = os.homedir(), stat = statfs } = {}) {
  const drives = [env.SystemDrive || 'C:', home.slice(0, 2)]
    .map((drive) => drive.toUpperCase())
    .filter((drive, index, all) => /^[A-Z]:$/.test(drive) && all.indexOf(drive) === index);
  const disks = [];
  for (const drive of drives) {
    try {
      const s = await stat(drive + '\\');
      const total = s.blocks * s.bsize;
      if (!(total > 0)) continue;
      const used = Math.max(0, total - s.bfree * s.bsize);
      disks.push({
        device: drive, fstype: null, mount: drive + '\\', total,
        used, avail: s.bavail * s.bsize, percent: Math.round((used / total) * 1000) / 10,
      });
    } catch {}
  }
  return disks;
}

async function readDiskStatsUncached() {
  if (IS_WINDOWS) return readWindowsDiskStats();
  if (IS_DARWIN) {
    try {
      const { stdout } = await execFileAsync('/bin/df', ['-kP'], { timeout: 3_000 });
      return parseDarwinDf(stdout);
    } catch {
      return [];
    }
  }
  try {
    const { stdout } = await execFileAsync('df', [
      '-B1', '--output=source,fstype,size,used,avail,pcent,target',
    ], { timeout: 3_000, maxBuffer: 1024 * 1024 });
    const disks = [];
    for (const line of stdout.trim().split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 7) continue;
      const [source, fstype, size, used, avail, pcent, ...mountParts] = parts;
      if (EXCLUDED_FS.has(fstype) || source.startsWith('/dev/loop')) continue;
      const total = Number(size);
      if (total <= 0) continue;
      disks.push({
        device: source, fstype, mount: mountParts.join(' '), total,
        used: Number(used), avail: Number(avail), percent: parseFloat(pcent),
      });
    }
    return disks;
  } catch {
    return [];
  }
}

export async function readDiskStats({ force = false, maxAgeMs = DISK_STATS_CACHE_MS } = {}) {
  const now = Date.now();
  const effectiveMaxAge = Number.isFinite(maxAgeMs) ? Math.max(0, maxAgeMs) : DISK_STATS_CACHE_MS;
  if (!force && _cachedDiskStats && effectiveMaxAge > 0 && (now - _cachedDiskStatsAt) < effectiveMaxAge) {
    return _cachedDiskStats.map((d) => ({ ...d }));
  }
  if (!force && _diskStatsPromise) {
    const pending = await _diskStatsPromise;
    return pending.map((d) => ({ ...d }));
  }
  const run = readDiskStatsUncached()
    .then((disks) => {
      _cachedDiskStats = disks;
      _cachedDiskStatsAt = Date.now();
      return disks;
    })
    .finally(() => {
      if (_diskStatsPromise === run) _diskStatsPromise = null;
    });
  _diskStatsPromise = run;
  const disks = await run;
  return disks.map((d) => ({ ...d }));
}

export function sampleDarwinDiskIoDelta(totalBytes, now = Date.now()) {
  if (!Number.isFinite(totalBytes) || totalBytes < 0) return null;
  const previous = _previousDarwinDiskIo;
  _previousDarwinDiskIo = { bytes: totalBytes, ts: now };
  if (!previous) return 0;
  const dtSec = (now - previous.ts) / 1000;
  if (dtSec <= 0) return 0;
  return Math.max(0, (totalBytes - previous.bytes) / dtSec);
}

export async function readSystemDiskIo() {
  if (!IS_DARWIN) return null;
  try {
    const { stdout } = await execFileAsync('/usr/sbin/iostat', ['-Id'], {
      timeout: 3_000,
      maxBuffer: 1024 * 1024,
    });
    const totalBytes = parseDarwinIostat(stdout);
    if (totalBytes === null) return null;
    return sampleDarwinDiskIoDelta(totalBytes, Date.now());
  } catch {
    return null;
  }
}

export const platformCapabilities = Object.freeze(IS_DARWIN ? {
  platform: 'darwin',
  systemCpu: true,
  systemMemory: true,
  systemSwap: true,
  systemDiskIo: true,
  diskCapacity: true,
  diskIoPerDevice: false,
  processStats: true,
  processCpu: true,
  processMemory: true,
  processSwap: false,
  processIo: false,
  externalProcesses: true,
} : IS_WINDOWS ? {
  // Pane pids are MSYS pids and Windows has no /proc, so process sampling is
  // off; host CPU, memory and drive capacity still come from Node.
  platform: 'windows',
  systemCpu: true,
  systemMemory: true,
  systemSwap: false,
  systemDiskIo: false,
  diskCapacity: true,
  diskIoPerDevice: false,
  processStats: false,
  processCpu: false,
  processMemory: false,
  processSwap: false,
  processIo: false,
  externalProcesses: false,
} : {
  platform: process.platform,
  systemCpu: true,
  systemMemory: true,
  systemSwap: true,
  systemDiskIo: true,
  diskCapacity: true,
  diskIoPerDevice: true,
  processStats: true,
  processCpu: true,
  processMemory: true,
  processSwap: true,
  processIo: true,
  externalProcesses: true,
});

export function _resetSystemCpuForTests() {
  _previousCpuByScope.clear();
  _previousDarwinDiskIo = null;
  _cachedDiskStats = null;
  _cachedDiskStatsAt = 0;
  _diskStatsPromise = null;
}
