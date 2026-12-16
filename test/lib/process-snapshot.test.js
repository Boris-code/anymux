import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  loadProcessSnapshot,
  toAgentProcessMap,
  _resetProcessSnapshotForTests,
} from '../../lib/process-snapshot.js';
import {
  parseDarwinCpuTime,
  parseDarwinRichPs,
  loadDarwinProcessSnapshot,
  _resetDarwinSnapshotForTests,
} from '../../lib/darwin-stats.js';
import {
  parseLinuxStatLine,
  loadLinuxProcessSnapshot,
  populateLinuxCmdlines,
  _resetLinuxSnapshotForTests,
} from '../../lib/proc-stats.js';
import { getProcessBackend } from '../../lib/process-stats.js';
import { resolvePaneAgentFromProcesses } from '../../lib/agent-status.js';

function makeLinuxStat({
  pid,
  comm = 'node',
  state = 'S',
  ppid = 1,
  pgrp = pid,
  session = pid,
  ttyNr = 0,
  tpgid = -1,
  utime = 0,
  stime = 0,
  starttime = 1000,
  rssPages = 512,
}) {
  // Fields 1..24 in /proc/<pid>/stat:
  // pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime vsize rss
  return `${pid} (${comm}) ${state} ${ppid} ${pgrp} ${session} ${ttyNr} ${tpgid} 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${starttime} 0 ${rssPages} 0`;
}

describe('process-snapshot', () => {
  beforeEach(() => {
    _resetProcessSnapshotForTests();
    _resetDarwinSnapshotForTests();
    _resetLinuxSnapshotForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('parseDarwinCpuTime', () => {
    it('parses MM:SS.cc, HH:MM:SS.cc, D-HH:MM:SS, and returns 0 for invalid values', () => {
      expect(parseDarwinCpuTime('0:01.25')).toBeCloseTo(1.25, 5);
      expect(parseDarwinCpuTime('12:34.50')).toBeCloseTo(754.5, 5);
      expect(parseDarwinCpuTime('1:02:03.10')).toBeCloseTo(3723.1, 5);
      expect(parseDarwinCpuTime('2-03:04:05')).toBe(183845);
      expect(parseDarwinCpuTime('2123:23.53')).toBeCloseTo(127403.53, 5);

      expect(parseDarwinCpuTime('')).toBe(0);
      expect(parseDarwinCpuTime('invalid')).toBe(0);
      expect(parseDarwinCpuTime('-1:05.00')).toBe(0);
      expect(parseDarwinCpuTime('1:75.00')).toBe(0);
      expect(parseDarwinCpuTime(null)).toBe(0);
      expect(parseDarwinCpuTime(undefined)).toBe(0);
    });
  });

  describe('parseDarwinRichPs', () => {
    it('parses all 10 columns, warm-starts %cpu on first sight, computes clamped delta CPU, and guards PID reuse', () => {
      const sample1 = [
        '  101     1   101 16/12   0:01.25  12.5  2048 Ss+  fish             /opt/homebrew/bin/fish -l',
        '  202   101   202 16/12   0:10.00  25.0 65536 S+   node             node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume',
        '  303     1   303   ??    1:02:03.10   0.5 16384 S    ego Helper (Node /Applications/ego lite.app/Contents/MacOS/ego Helper (Node) --type=utility',
      ].join('\n');

      const map1 = parseDarwinRichPs(sample1, { cpuCount: 4 });
      expect(map1.size).toBe(3);

      const p101 = map1.get(101);
      expect(p101).toMatchObject({
        pid: 101,
        ppid: 1,
        pgid: 101,
        sid: 0,
        ttyDev: '16/12',
        stat: 'Ss+',
        foreground: true,
        cpuPercent: 12.5,
        cputimeSec: 1.25,
        rssKb: 2048,
        swapKb: 0,
        ioBps: 0,
        comm: 'fish',
        cmdline: '/opt/homebrew/bin/fish -l',
        basename: 'fish',
      });
      expect(typeof p101.startKey).toBe('string');
      expect(p101.startKey.length).toBeGreaterThan(0);

      const p303 = map1.get(303);
      expect(p303).toMatchObject({
        pid: 303,
        ppid: 1,
        pgid: 303,
        ttyDev: '0',
        stat: 'S',
        foreground: false,
        comm: 'ego Helper (Node',
        cmdline: '/Applications/ego lite.app/Contents/MacOS/ego Helper (Node) --type=utility',
        basename: 'ego',
      });

      // Second sample: dt = 2s; PID 101 burned +1.0s CPU -> 50%; PID 202 burned +20.0s (1000% raw) -> clamped to 400% (4 cores * 100)
      // PID 303 reused by python (comm changed); PID 404 added; also test same-comm cputime regression on PID 101 in sample3
      const sample2 = [
        '  101     1   101 16/12   0:02.25   4.0  2048 Ss+  fish             /opt/homebrew/bin/fish -l',
        '  202   101   202 16/12   0:30.00  90.0 65536 R+   node             node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume',
        '  303     1   303   ??    0:00.50   3.0  8192 S    python3          python3 -m worker',
      ].join('\n');

      const map2 = parseDarwinRichPs(sample2, { prevByPid: map1, dtSec: 2, cpuCount: 4 });
      expect(map2.get(101).cpuPercent).toBeCloseTo(50, 5);
      expect(map2.get(101).startKey).toBe(p101.startKey);

      expect(map2.get(202).cpuPercent).toBe(400);

      const reused303 = map2.get(303);
      expect(reused303.cpuPercent).toBeGreaterThanOrEqual(0);
      expect(Number.isNaN(reused303.cpuPercent)).toBe(false);
      expect(reused303.cpuPercent).toBeCloseTo(3.0, 5);
      expect(reused303.startKey).not.toBe(p303.startKey);

      // Same-comm PID reuse where cputimeSec < prev.cputimeSec
      const sample3 = [
        '  101     1   101 16/12   0:00.10   1.0  2048 Ss+  fish             /opt/homebrew/bin/fish -l',
      ].join('\n');
      const map3 = parseDarwinRichPs(sample3, { prevByPid: map2, dtSec: 2, cpuCount: 4 });
      expect(map3.get(101).cpuPercent).toBeGreaterThanOrEqual(0);
      expect(Number.isNaN(map3.get(101).cpuPercent)).toBe(false);
      expect(map3.get(101).cpuPercent).toBeCloseTo(1.0, 5);
      expect(map3.get(101).startKey).not.toBe(map2.get(101).startKey);
    });
  });

  describe('loadDarwinProcessSnapshot resilience (Review Focus #5)', () => {
    it('returns prior valid snapshot marked stale:true on runner failure and clears _snapshotPromise so subsequent calls recover', async () => {
      const validPs = '  101     1   101 16/12   0:01.00   5.0  2048 Ss+  fish             /opt/homebrew/bin/fish -l\n';
      const validPs2 = '  101     1   101 16/12   0:02.00   5.0  2048 Ss+  fish             /opt/homebrew/bin/fish -l\n';

      // Cold failure does not throw and does not poison subsequent healthy call
      const coldFailRunner = vi.fn().mockRejectedValue(Object.assign(new Error('ETIMEDOUT'), { killed: true }));
      const coldSnap = await loadDarwinProcessSnapshot({ runner: coldFailRunner, now: 1000 });
      expect(coldSnap.available).toBe(true);
      expect(coldSnap.stale).toBe(true);
      expect(coldSnap.byPid.size).toBe(0);

      // Subsequent healthy call succeeds immediately
      const okRunner1 = vi.fn().mockResolvedValue(validPs);
      const snap1 = await loadDarwinProcessSnapshot({ runner: okRunner1, now: 2000 });
      expect(snap1.available).toBe(true);
      expect(snap1.stale).toBe(false);
      expect(snap1.byPid.get(101).rssKb).toBe(2048);

      // Runner fails after cache expires -> returns prior valid snapshot marked stale: true
      const failRunner = vi.fn().mockRejectedValue(new Error('ps timeout'));
      const staleSnap = await loadDarwinProcessSnapshot({ runner: failRunner, now: 4000 });
      expect(staleSnap.available).toBe(true);
      expect(staleSnap.stale).toBe(true);
      expect(staleSnap.byPid.get(101).rssKb).toBe(2048);

      // Subsequent healthy call even right after failure recovers (not stuck behind stale cache or hung promise)
      const okRunner2 = vi.fn().mockResolvedValue(validPs2);
      const recovered = await loadDarwinProcessSnapshot({ runner: okRunner2, now: 4000 });
      expect(recovered.stale).toBe(false);
      expect(recovered.byPid.get(101).cpuPercent).toBeCloseTo(50, 5);
    });

    it('deduplicates concurrent in-flight Darwin ps scans via single-flight promise', async () => {
      let resolvePs;
      const runner = vi.fn(() => new Promise((resolve) => { resolvePs = resolve; }));

      const p1 = loadDarwinProcessSnapshot({ runner, now: 1000 });
      const p2 = loadDarwinProcessSnapshot({ runner, now: 1000 });
      expect(runner).toHaveBeenCalledTimes(1);

      resolvePs('  101     1   101 16/12   0:01.00   2.0  1024 Ss+  zsh -zsh\n');
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe(r2);
      expect(r1.byPid.get(101).basename).toBe('zsh');
    });
  });

  describe('loadLinuxProcessSnapshot & parseLinuxStatLine', () => {
    it('parses /proc/<pid>/stat lines including comm with spaces and nested parentheses', () => {
      const line = makeLinuxStat({
        pid: 42,
        comm: 'Web Content (1)',
        state: 'R',
        ppid: 10,
        pgrp: 42,
        session: 10,
        ttyNr: (136 << 8) | 4,
        tpgid: 42,
        utime: 150,
        stime: 50,
        starttime: 987654,
        rssPages: 256,
      });

      expect(parseLinuxStatLine(line)).toEqual({
        pid: 42,
        comm: 'Web Content (1)',
        state: 'R',
        ppid: 10,
        pgrp: 42,
        session: 10,
        ttyNr: (136 << 8) | 4,
        tpgid: 42,
        utime: 150,
        stime: 50,
        starttime: 987654,
        rssPages: 256,
      });
      expect(parseLinuxStatLine('bad line')).toBeNull();
    });

    it('reads /proc/<pid>/stat in bounded batches of 32, captures worker-thread children, computes scoped delta CPU, and guards PID reuse via starttime', async () => {
      const totalExtra = 80;
      const allStat = new Map();
      // Root shell pid 100, foreground worker child pid 200 (ppid=100, absent from task/100/children), grandchild 300
      allStat.set(100, {
        pid: 100, comm: 'bash', state: 'S', ppid: 90, pgrp: 100, session: 100,
        ttyNr: (136 << 8) | 2, tpgid: 200, utime: 100, stime: 0, starttime: 1000, rssPages: 256,
      });
      allStat.set(200, {
        pid: 200, comm: 'claude', state: 'S', ppid: 100, pgrp: 200, session: 100,
        ttyNr: (136 << 8) | 2, tpgid: 200, utime: 500, stime: 100, starttime: 2000, rssPages: 1024,
      });
      allStat.set(300, {
        pid: 300, comm: 'rg', state: 'R', ppid: 200, pgrp: 200, session: 100,
        ttyNr: (136 << 8) | 2, tpgid: 200, utime: 20, stime: 10, starttime: 3000, rssPages: 512,
      });
      for (let i = 0; i < totalExtra; i += 1) {
        const pid = 1000 + i;
        allStat.set(pid, {
          pid, comm: 'worker', state: 'S', ppid: 1, pgrp: pid, session: 1,
          ttyNr: 0, tpgid: -1, utime: 10, stime: 0, starttime: 5000 + i, rssPages: 100,
        });
      }

      let activeReads = 0;
      let peakReads = 0;
      const readdirFn = vi.fn(async () => Array.from(allStat.keys(), String).concat(['self', 'meminfo']));
      const readFileFn = vi.fn(async (filePath) => {
        activeReads += 1;
        peakReads = Math.max(peakReads, activeReads);
        await new Promise((r) => setTimeout(r, 1));
        activeReads -= 1;
        const m = filePath.match(/^\/proc\/(\d+)\/stat$/);
        if (!m) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        const entry = allStat.get(Number(m[1]));
        if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return makeLinuxStat(entry);
      });

      const snap1 = await loadLinuxProcessSnapshot({
        now: 1000,
        pageSize: 4096,
        readFileFn,
        readdirFn,
      });

      expect(snap1.available).toBe(true);
      expect(peakReads).toBeLessThanOrEqual(32);
      expect(peakReads).toBeGreaterThan(0);

      // Worker-thread child 200 is directly attached to root 100 in children map
      expect(snap1.children.get(100)).toEqual([200]);
      expect(snap1.children.get(200)).toEqual([300]);

      const proc200 = snap1.byPid.get(200);
      expect(proc200).toMatchObject({
        pid: 200,
        ppid: 100,
        pgid: 200,
        sid: 100,
        ttyDev: (136 << 8) | 2,
        foreground: true,
        cpuPercent: 0,
        cputimeSec: 6,
        rssKb: (1024 * 4096) / 1024,
        swapKb: 0,
        ioBps: 0,
        comm: 'claude',
        basename: 'claude',
        startKey: '2000',
      });
      expect(snap1.byPid.get(100).foreground).toBe(false);

      // Second sample at t=3000 (dt=2s):
      // - PID 200 adds +100 jiffies (1.0s CPU over 2s -> 50%)
      // - PID 300 is reused with higher utime=999 AND a new starttime=9999 -> resets to 0 CPU and updates startKey
      allStat.get(200).utime = 600;
      allStat.set(300, {
        pid: 300, comm: 'rg', state: 'R', ppid: 200, pgrp: 200, session: 100,
        ttyNr: (136 << 8) | 2, tpgid: 200, utime: 999, stime: 10, starttime: 9999, rssPages: 512,
      });

      const snap2 = await loadLinuxProcessSnapshot({
        now: 3000,
        pageSize: 4096,
        readFileFn,
        readdirFn,
      });

      expect(snap2.byPid.get(200).cpuPercent).toBeCloseTo(50, 5);
      expect(snap2.byPid.get(300).cpuPercent).toBe(0);
      expect(snap2.byPid.get(300).startKey).toBe('9999');
    });

    it('returns prior snapshot marked stale:true, preserves CPU baselines, and recovers after readdir failure', async () => {
      let utime = 100;
      const readFileFn = vi.fn(async (filePath) => {
        if (filePath === '/proc/200/stat') {
          return makeLinuxStat({ pid: 200, comm: 'node', ppid: 1, utime, starttime: 555 });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

      // Cold readdir failure does not throw and returns stale empty snapshot
      const coldFailSnap = await loadLinuxProcessSnapshot({
        now: 1000,
        readFileFn,
        readdirFn: vi.fn().mockRejectedValue(Object.assign(new Error('EMFILE'), { code: 'EMFILE' })),
      });
      expect(coldFailSnap.available).toBe(true);
      expect(coldFailSnap.stale).toBe(true);
      expect(coldFailSnap.byPid.size).toBe(0);

      // Healthy poll at t=2000 succeeds and establishes CPU baseline (utime=100)
      const okSnap = await loadLinuxProcessSnapshot({
        now: 2000,
        readFileFn,
        readdirFn: vi.fn().mockResolvedValue(['200']),
      });
      expect(okSnap.stale).toBe(false);
      expect(okSnap.byPid.get(200).cpuPercent).toBe(0);

      // Transient readdir failure at t=4000 returns prior snapshot marked stale: true without wiping baseline
      const staleSnap = await loadLinuxProcessSnapshot({
        now: 4000,
        readFileFn,
        readdirFn: vi.fn().mockRejectedValue(Object.assign(new Error('EMFILE'), { code: 'EMFILE' })),
      });
      expect(staleSnap.available).toBe(true);
      expect(staleSnap.stale).toBe(true);
      expect(staleSnap.byPid.get(200)).toBeDefined();

      // Immediate recovery at t=4000 computes delta CPU against preserved t=2000 baseline (+200 jiffies / 2s = 100%)
      utime = 300;
      const recovered = await loadLinuxProcessSnapshot({
        now: 4000,
        readFileFn,
        readdirFn: vi.fn().mockResolvedValue(['200']),
      });
      expect(recovered.stale).toBe(false);
      expect(recovered.byPid.get(200).cpuPercent).toBeCloseTo(100, 5);
    });
  });

  describe('Windows win32 guard', () => {
    it('returns unavailable empty snapshot for win32 without throwing or touching /proc', async () => {
      const snap = await loadProcessSnapshot({ platform: 'win32', now: 12345 });
      expect(snap).toMatchObject({
        available: false,
        reason: 'unsupported_platform',
        sampledAt: 12345,
      });
      expect(snap.byPid).toEqual(new Map());
      expect(snap.children).toEqual(new Map());
      expect(toAgentProcessMap(snap)).toEqual(new Map());
    });

    it('returns safe no-op unavailable backend for win32 in lib/process-stats.js', async () => {
      const winBackend = getProcessBackend('win32');
      expect(await winBackend.collectPids(100)).toEqual([]);
      expect(await winBackend.sampleTree(100)).toMatchObject({
        available: false,
        reason: 'unsupported_platform',
        cpuPercent: 0,
        memBytes: 0,
        procCount: 0,
        pids: [],
      });
      expect(await winBackend.sampleNonTmuxByComm(new Set())).toEqual([]);
      expect(await winBackend.samplePidDetail(100)).toBeNull();
      expect(await winBackend.readDiskIo()).toEqual(new Map());
    });
  });

  describe('toAgentProcessMap', () => {
    it('adapts snapshot records for resolvePaneAgentFromProcesses parity', () => {
      const sample = [
        '  100     1   100 16/12   0:00.10   0.1  1024 Ss   zsh              -zsh',
        '  200   100   100 16/12   0:05.00   2.0 32768 S    node             node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js',
        '  201   200   201 16/12   0:10.00   8.0 65536 S+   claude           claude --dangerously-skip-permissions',
      ].join('\n');

      const byPid = parseDarwinRichPs(sample, { cpuCount: 4 });
      const agentMap = toAgentProcessMap({ available: true, byPid, children: new Map(), sampledAt: 1000 });

      expect(agentMap.get(100)).toEqual({
        pid: 100,
        ppid: 1,
        stat: 'Ss',
        foreground: false,
        command: '-zsh',
        basename: 'zsh',
      });
      expect(agentMap.get(201)).toEqual({
        pid: 201,
        ppid: 200,
        stat: 'S+',
        foreground: true,
        command: 'claude --dangerously-skip-permissions',
        basename: 'claude',
      });

      const resolved = resolvePaneAgentFromProcesses(100, agentMap);
      expect(resolved).toMatchObject({
        agentType: 'claude',
        pid: 201,
        foreground: true,
      });
    });

    it('dispatches loadProcessSnapshot by platform and hydrates Linux cmdlines lazily', async () => {
      const darwinSnap = await loadProcessSnapshot({
        platform: 'darwin',
        now: 1000,
        runner: async () => '  101     1   101 16/0   0:01.00   2.0  1024 Ss+  zsh -zsh\n',
      });
      expect(darwinSnap.available).toBe(true);
      expect(darwinSnap.byPid.get(101).ttyDev).toBe('16/0');

      const linuxSnap = await loadProcessSnapshot({
        platform: 'linux',
        now: 2000,
        readdirFn: async () => ['200'],
        readFileFn: async (filePath) => {
          if (filePath === '/proc/200/stat') {
            return makeLinuxStat({ pid: 200, comm: 'node', ppid: 1, tpgid: -1, starttime: 42 });
          }
          if (filePath === '/proc/200/cmdline') {
            return '/usr/bin/node\0/opt/claude-code/cli.js\0';
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      });
      expect(linuxSnap.byPid.get(200).cmdline).toBe('');
      await populateLinuxCmdlines(linuxSnap, [200], async (filePath) => {
        if (filePath === '/proc/200/cmdline') return '/usr/bin/node\0/opt/claude-code/cli.js\0';
        throw new Error('ENOENT');
      });
      expect(linuxSnap.byPid.get(200).cmdline).toBe('/usr/bin/node /opt/claude-code/cli.js');
      const resolved = resolvePaneAgentFromProcesses(1, toAgentProcessMap(linuxSnap));
      expect(resolved).toMatchObject({ agentType: 'claude', pid: 200 });
    });
  });
});
