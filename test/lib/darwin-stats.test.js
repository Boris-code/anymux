import { describe, expect, it } from 'vitest';
import {
  _resetDarwinSnapshotForTests,
  loadDarwinProcessSnapshot,
  parseDarwinNativeSnapshot,
  parseDarwinPs,
  parseDarwinRichPs,
  resolveDarwinProcHelperPath,
} from '../../lib/darwin-stats.js';

describe('Darwin process parsing', () => {
  it('parses relationships, CPU, RSS and full command lines', () => {
    const parsed = parseDarwinPs([
      '  101     1  12.5  2048 fish /opt/homebrew/bin/fish -l',
      '  202   101   3.2 65536 node node server/index.js --flag value',
      '',
    ].join('\n'));

    expect(parsed.size).toBe(2);
    expect(parsed.get(101)).toMatchObject({
      pid: 101, ppid: 1, cpuPercent: 12.5, rssKb: 2048, comm: 'fish',
      cmdline: '/opt/homebrew/bin/fish -l',
    });
    expect(parsed.get(202).cmdline).toBe('node server/index.js --flag value');
  });

  it('ignores malformed rows', () => {
    expect(parseDarwinPs('header\nnot a process\n')).toEqual(new Map());
  });

  it('parses 11-column uid-enhanced ps output alongside 10-column legacy ps output', () => {
    const withUid = parseDarwinRichPs([
      '  101     1   101   501 16/12   0:01.25  10.0  2048 Ss+  fish             /opt/homebrew/bin/fish -l',
      '  817     1   817     0 ??      0:05.00   2.0 32768 Ss   audiomxd         /usr/libexec/audiomxd',
    ].join('\n'));
    expect(withUid.get(101)).toMatchObject({ uid: 501, ttyDev: '16/12', foreground: true, rssKb: 2048 });
    expect(withUid.get(817)).toMatchObject({ uid: 0, ttyDev: '0', foreground: false, cmdline: '/usr/libexec/audiomxd' });
  });

  it('parses native phys_footprint TSV snapshot with delta CPU, startKey reuse detection, and EPERM RSS fallback', () => {
    const t1 = [
      '101\t1\t101\t501\t16/12\t1.000\t104857600\t20971520\tRs+\tfish\t/opt/homebrew/bin/fish -l',
      '101\t1\t101\t501\t16/12\t1.000\t104857600\t20971520\tRs+\t1700000001.000000\tfish\t/opt/homebrew/bin/fish -l',
      '202\t101\t202\t501\t16/12\t5.000\t524288000\t104857600\tR+\t1700000002.000000\tnode\tnode server.js',
      '817\t1\t817\t0\t0\t10.000\t0\t16777216\tR\t1700000000.000000\taudiomxd\t/usr/libexec/audiomxd',
    ].slice(1).join('\n');
    const map1 = parseDarwinNativeSnapshot(t1, { cpuCount: 8 });
    expect(map1.get(101)).toMatchObject({
      pid: 101,
      uid: 501,
      ttyDev: '16/12',
      foreground: true,
      footprintBytes: 104857600,
      rssKb: 102400,
      residentRssKb: 20480,
      cpuPercent: 0,
      startKey: 'fish:1700000001.000000',
    });
    // Non-same-UID fallback (footprint_bytes=0) falls back to rss_bytes
    expect(map1.get(817)).toMatchObject({
      uid: 0,
      footprintBytes: 0,
      rssKb: 16384,
      residentRssKb: 16384,
    });

    // Tick 2 after 2 seconds: node burned 0.500s CPU => 25% CPU; PID 101 reused with new startKey => 0% CPU
    const t2 = [
      '101\t1\t101\t501\t16/12\t0.100\t4194304\t4194304\tRs+\t1700000099.000000\tzsh\t/bin/zsh',
      '202\t101\t202\t501\t16/12\t5.500\t524288000\t104857600\tR+\t1700000002.000000\tnode\tnode server.js',
    ].join('\n');
    const map2 = parseDarwinNativeSnapshot(t2, { prevByPid: map1, dtSec: 2, cpuCount: 8 });
    expect(map2.get(202).cpuPercent).toBeCloseTo(25, 3);
    expect(map2.get(101).cpuPercent).toBe(0);
    expect(map2.get(101).startKey).toBe('zsh:1700000099.000000');
  });

  it('delegates loadSnapshot to rich snapshot while preserving sampleTree and samplePidDetail', async () => {
    const mod = await import('../../lib/darwin-stats.js');
    mod._resetDarwinSnapshotForTests();
    const psOut = [
      '  101     1   101 16/12   0:01.25  10.0  2048 Ss+  fish             /opt/homebrew/bin/fish -l',
      '  202   101   202 16/12   0:05.00  20.0  4096 S+   node             node server.js',
    ].join('\n');
    await mod.loadDarwinProcessSnapshot({ runner: async () => psOut, now: Date.now() });

    const tree = await mod.sampleTree(101);
    expect(tree.procCount).toBe(2);
    expect(tree.pids.sort((a, b) => a - b)).toEqual([101, 202]);
    expect(tree.cpuPercent).toBeCloseTo(30, 5);
    expect(tree.memBytes).toBe((2048 + 4096) * 1024);

    const detail = await mod.samplePidDetail(202);
    expect(detail).toMatchObject({
      pid: 202,
      comm: 'node',
      cmdline: 'node server.js',
      cpuPercent: 20,
      memBytes: 4096 * 1024,
    });
  });

  it.skipIf(process.platform !== 'darwin')('runs compiled native helper with real phys_footprint and falls back cleanly to /bin/ps when missing', async () => {
    _resetDarwinSnapshotForTests();
    const helper = resolveDarwinProcHelperPath({ refresh: true });
    if (helper) {
      const nativeSnap = await loadDarwinProcessSnapshot({ maxAgeMs: 0, helperPath: helper });
      expect(nativeSnap.source).toBe('native');
      const selfProc = nativeSnap.byPid.get(process.pid);
      expect(selfProc).toBeTruthy();
      expect(selfProc.uid).toBe(process.getuid());
      expect(selfProc.footprintBytes).toBeGreaterThan(0);
      expect(selfProc.rssKb).toBeGreaterThan(0);
    }

    _resetDarwinSnapshotForTests();
    const fallbackSnap = await loadDarwinProcessSnapshot({ maxAgeMs: 0, helperPath: '/nonexistent/anymux-proc-snapshot' });
    expect(fallbackSnap.source).toBe('ps');
    const selfFallback = fallbackSnap.byPid.get(process.pid);
    expect(selfFallback).toBeTruthy();
    expect(selfFallback.uid).toBe(process.getuid());
  });
});
