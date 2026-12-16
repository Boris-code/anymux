import { describe, expect, it } from 'vitest';
import { parseDarwinPs } from '../../lib/darwin-stats.js';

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
});
