import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

function makeStatLine(pid, comm, utime, stime) {
  // Fields: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime
  return `${pid} (${comm}) S 1 1 1 0 -1 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 100 0 0`;
}

function makeStatusText(rssKb, swapKb = 0) {
  return `Name:\tnode\nVmRSS:\t${rssKb} kB\nVmSwap:\t${swapKb} kB\n`;
}

describe('Linux proc-stats', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('computes memBytes from rssKb * 1024 in samplePidDetail and isolates delta scopes', async () => {
    let utime = 100;
    let readBytes = 10_000;

    const readFile = vi.fn(async (path) => {
      if (path === '/proc/42/stat') return makeStatLine(42, 'node', utime, 0);
      if (path === '/proc/42/status') return makeStatusText(2048, 512);
      if (path === '/proc/42/io') return `read_bytes: ${readBytes}\nwrite_bytes: 0\n`;
      if (path === '/proc/42/comm') return 'node\n';
      if (path === '/proc/42/cmdline') return 'node\0server.js\0';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    vi.doMock('node:fs/promises', () => ({
      readFile,
      readdir: vi.fn(async () => []),
    }));

    const mod = await import('../../lib/proc-stats.js');

    const detail = await mod.samplePidDetail(42, 'detail-scope');
    expect(detail).toMatchObject({
      pid: 42,
      comm: 'node',
      cmdline: 'node server.js',
      memBytes: 2048 * 1024,
    });

    // Two scopes sampling the same PID at different intervals must not clobber each other's deltas
    await mod.samplePid(42, 1000, 'collector');
    await mod.samplePid(42, 1000, 'window-stats');

    utime = 150;
    readBytes = 20_000;
    // window-stats polls at t=2000 (dt=1s, +50 jiffies -> 50% CPU, +10000 B/s)
    const wsSample = await mod.samplePid(42, 2000, 'window-stats');
    expect(wsSample.cpuPercent).toBeCloseTo(50, 5);
    expect(wsSample.ioBps).toBeCloseTo(10_000, 5);

    utime = 200;
    readBytes = 30_000;
    // collector polls at t=3000 (dt=2s from its own t=1000 baseline, +100 jiffies -> 50% CPU, +10000 B/s)
    const collectorSample = await mod.samplePid(42, 3000, 'collector');
    expect(collectorSample.cpuPercent).toBeCloseTo(50, 5);
    expect(collectorSample.ioBps).toBeCloseTo(10_000, 5);

    // Pruning clears stale scopes cleanly
    mod.pruneStaleSamples(0);
    const resetSample = await mod.samplePid(42, 4000, 'collector');
    expect(resetSample.cpuPercent).toBe(0);
  });

  it('bounds sampleNonTmuxByComm concurrency in batches of 32 to avoid EMFILE', async () => {
    const pidCount = 100;
    const pids = Array.from({ length: pidCount }, (_, idx) => String(idx + 100));
    let activeReads = 0;
    let peakReads = 0;

    const readFile = vi.fn(async (path) => {
      activeReads += 1;
      peakReads = Math.max(peakReads, activeReads);
      await new Promise((r) => setTimeout(r, 2));
      activeReads -= 1;
      if (path.endsWith('/stat')) return makeStatLine(100, 'worker', 10, 0);
      if (path.endsWith('/status')) return makeStatusText(8192, 0);
      if (path.endsWith('/io')) return 'read_bytes: 0\nwrite_bytes: 0\n';
      if (path.endsWith('/comm')) return 'worker\n';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    vi.doMock('node:fs/promises', () => ({
      readFile,
      readdir: vi.fn(async () => pids),
    }));

    const mod = await import('../../lib/proc-stats.js');
    const grouped = await mod.sampleNonTmuxByComm(new Set(), 'batch-test');

    expect(grouped).toHaveLength(1);
    expect(grouped[0].procCount).toBe(pidCount);
    // 32 PIDs per batch * 4 files (stat, status, io, comm) <= 128 concurrent file reads
    expect(peakReads).toBeLessThanOrEqual(128);
    expect(peakReads).toBeGreaterThan(0);
  });

  it('guards collectPids against cyclic process trees and clamps negative CPU/IO deltas on PID reuse', async () => {
    let utime = 500;
    let readBytes = 50_000;
    const readFile = vi.fn(async (path) => {
      if (path === '/proc/10/task/10/children') return '11 12\n';
      if (path === '/proc/11/task/11/children') return '10 12\n'; // cycle back to root and sibling
      if (path === '/proc/12/task/12/children') return '11\n';
      if (path === '/proc/10/stat') return makeStatLine(10, 'sh', utime, 0);
      if (path === '/proc/10/status') return makeStatusText(1024, 0);
      if (path === '/proc/10/io') return `read_bytes: ${readBytes}\nwrite_bytes: 0\n`;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    vi.doMock('node:fs/promises', () => ({
      readFile,
      readdir: vi.fn(async () => []),
    }));

    const mod = await import('../../lib/proc-stats.js');
    const pids = await mod.collectPids(10);
    expect(pids.sort((a, b) => a - b)).toEqual([10, 11, 12]);

    await mod.samplePid(10, 1000, 'reuse');
    // PID 10 recycled with smaller counters
    utime = 5;
    readBytes = 100;
    const recycled = await mod.samplePid(10, 2000, 'reuse');
    expect(recycled.cpuPercent).toBe(0);
    expect(recycled.ioBps).toBe(0);
  });

  it('captures worker-thread children via full-table /proc/<pid>/stat scan when readdir returns PIDs', async () => {
    const statLines = new Map([
      [10, '10 (node) S 1 10 10 0 -1 0 0 0 0 0 10 0 0 0 20 0 4 0 100 0 100 0'],
      [25, '25 (python3) S 10 10 10 0 -1 0 0 0 0 0 5 0 0 0 20 0 1 0 200 0 50 0'],
      [30, '30 (grep) S 25 10 10 0 -1 0 0 0 0 0 1 0 0 0 20 0 1 0 250 0 20 0'],
    ]);
    const readFile = vi.fn(async (filePath) => {
      if (filePath === '/proc/10/task/10/children') return ''; // omits worker-thread child 25
      const m = filePath.match(/^\/proc\/(\d+)\/stat$/);
      if (m && statLines.has(Number(m[1]))) return statLines.get(Number(m[1]));
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    vi.doMock('node:fs/promises', () => ({
      readFile,
      readdir: vi.fn(async () => ['10', '25', '30']),
    }));

    const mod = await import('../../lib/proc-stats.js');
    const pids = await mod.collectPids(10);
    expect(pids.sort((a, b) => a - b)).toEqual([10, 25, 30]);
  });

  it('falls back to task/<pid>/children when cold readdir(/proc) throws', async () => {
    const readFile = vi.fn(async (filePath) => {
      if (filePath === '/proc/10/task/10/children') return '11\n';
      if (filePath === '/proc/11/task/11/children') return '';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    vi.doMock('node:fs/promises', () => ({
      readFile,
      readdir: vi.fn().mockRejectedValue(Object.assign(new Error('EMFILE'), { code: 'EMFILE' })),
    }));

    const mod = await import('../../lib/proc-stats.js');
    const pids = await mod.collectPids(10);
    expect(pids.sort((a, b) => a - b)).toEqual([10, 11]);
  });
});
