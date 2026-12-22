import { beforeEach, describe, expect, it } from 'vitest';
import {
  _resetSystemCpuForTests,
  DISK_STATS_CACHE_MS,
  parseDarwinDf,
  parseDarwinIostat,
  parseDarwinSwap,
  parseDarwinVmStat,
  readDiskStats,
  sampleDarwinDiskIoDelta,
  sampleSystemCpuPercent,
} from '../../lib/platform-system-stats.js';
import { sampleWindowStats, _resetWindowStatsCacheForTests } from '../../lib/api/window-stats.js';

describe('Darwin host metric parsers', () => {
  it('parses swap units', () => {
    expect(parseDarwinSwap('total = 8192.00M  used = 6878.06M  free = 1313.94M')).toEqual({
      total: 8192 * 1024 ** 2,
      used: 6878.06 * 1024 ** 2,
    });
  });

  it('matches Activity Monitor memory-used semantics from vm_stat pages', () => {
    const pageSize = 4096;
    const total = 1000 * pageSize;
    expect(parseDarwinVmStat([
      `Mach Virtual Memory Statistics: (page size of ${pageSize} bytes)`,
      'Pages free: 10.',
      'Pages speculative: 5.',
      'File-backed pages: 100.',
    ].join('\n'), total)).toEqual({
      total,
      used: 885 * pageSize,
      cached: 115 * pageSize,
      availablePercent: 11.5,
      metric: 'activity-monitor',
    });
  });

  it('rejects incomplete vm_stat output instead of inventing usage', () => {
    expect(parseDarwinVmStat('Mach Virtual Memory Statistics: (page size of 4096 bytes)', 4096000)).toBeNull();
  });

  it('parses BSD df and filters internal APFS helper mounts', () => {
    const disks = parseDarwinDf([
      'Filesystem 1024-blocks Used Available Capacity Mounted on',
      '/dev/disk3s3s1 482797652 12160216 252932576 5% /',
      '/dev/disk3s6 482797652 8388632 252932576 4% /System/Volumes/VM',
      '/dev/disk3s1 482797652 196345104 252932576 44% /System/Volumes/Data',
      'devfs 218 218 0 100% /dev',
    ].join('\n'));
    expect(disks.map((d) => d.mount)).toEqual(['/', '/System/Volumes/Data']);
    expect(disks[0]).toMatchObject({ percent: 5, total: 482797652 * 1024 });
  });

  it('parses the last iostat interval across disks', () => {
    const bps = parseDarwinIostat([
      '          disk0           disk2',
      '    KB/t xfrs MB     KB/t xfrs MB',
      '   40.30 8279 325.1  10.0 100 20.0',
      '   34.77  905  30.5   8.0  10  1.5',
    ].join('\n'));
    expect(bps).toBe((30.5 + 1.5) * 1024 ** 2);
  });
});
describe('system CPU delta sampling', () => {
  beforeEach(() => _resetSystemCpuForTests());

  it('returns null for the baseline then whole-machine utilization', () => {
    const sample = (idle, user) => [{ times: { idle, user, nice: 0, sys: 0, irq: 0 } }];
    expect(sampleSystemCpuPercent(sample(800, 200))).toBeNull();
    expect(sampleSystemCpuPercent(sample(850, 250))).toBeCloseTo(50, 5);
  });

  it('isolates CPU baselines across caller scopes so metrics and window-stats do not collide', () => {
    const sample = (idle, user) => [{ times: { idle, user, nice: 0, sys: 0, irq: 0 } }];
    expect(sampleSystemCpuPercent('metrics', sample(800, 200))).toBeNull();
    expect(sampleSystemCpuPercent('window-stats', sample(800, 200))).toBeNull();
    // window-stats samples at 100% utilization while metrics hasn't polled yet
    expect(sampleSystemCpuPercent('window-stats', sample(800, 300))).toBeCloseTo(100, 5);
    // metrics sees full delta from its own baseline (50% idle, 50% user)
    expect(sampleSystemCpuPercent('metrics', sample(900, 300))).toBeCloseTo(50, 5);
  });

  it('computes instantaneous Darwin disk IO bytes/sec deltas without clamping loss', () => {
    expect(sampleDarwinDiskIoDelta(10_000_000, 1_000)).toBe(0);
    expect(sampleDarwinDiskIoDelta(12_000_000, 3_000)).toBeCloseTo(1_000_000, 5);
    // Counter drop (e.g. external disk ejected) clamps to 0 instead of going negative
    expect(sampleDarwinDiskIoDelta(5_000_000, 4_000)).toBe(0);
  });

  it('caches readDiskStats for 30s and allows sampleWindowStats({ includeDiskAndSwap: false }) without poisoning full cache', async () => {
    expect(DISK_STATS_CACHE_MS).toBe(30_000);
    _resetSystemCpuForTests();
    _resetWindowStatsCacheForTests();

    const firstDisks = await readDiskStats();
    const secondDisks = await readDiskStats();
    expect(secondDisks).toEqual(firstDisks);
    if (firstDisks.length > 0) {
      expect(secondDisks[0]).not.toBe(firstDisks[0]); // defensive shallow clone
    }

    const light = await sampleWindowStats({ includeDiskAndSwap: false });
    expect(light.disks).toEqual([]);
    expect(light.total.systemSwapTotal).toBe(0);
    expect(light.total.systemSwapUsed).toBe(0);

    // Subsequent full request MUST NOT reuse the diskless lightweight snapshot
    const full = await sampleWindowStats({ includeDiskAndSwap: true });
    expect(Array.isArray(full.disks)).toBe(true);
    if (firstDisks.length > 0) {
      expect(full.disks.length).toBeGreaterThan(0);
    }
    _resetWindowStatsCacheForTests();
  });
});
