import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
  normalizeTtyKey,
  parseTmuxPaneFromEnv,
  OrphanEnvCache,
  attributeProcesses,
} from '../../lib/perf-attribution.js';

function makeProc(overrides = {}) {
  const pid = overrides.pid ?? 1000;
  const comm = overrides.comm ?? 'node';
  return {
    pid,
    ppid: 1,
    pgid: pid,
    sid: 0,
    ttyDev: '0',
    stat: 'S',
    foreground: false,
    cpuPercent: 0,
    cputimeSec: 0,
    rssKb: 1024,
    swapKb: 0,
    ioBps: 0,
    comm,
    cmdline: overrides.cmdline ?? comm,
    basename: overrides.basename ?? comm,
    startKey: overrides.startKey ?? `${comm}:1`,
    ...overrides,
  };
}

function makeSnapshot(procs, { cpuCount = 4, available = true, stale = false } = {}) {
  const byPid = new Map();
  const children = new Map();
  for (const p of procs) {
    byPid.set(p.pid, p);
    if (p.ppid > 0 && p.ppid !== p.pid) {
      let list = children.get(p.ppid);
      if (!list) {
        list = [];
        children.set(p.ppid, list);
      }
      list.push(p.pid);
    }
  }
  return {
    available,
    stale,
    sampledAt: 1_700_000_000_000,
    cpuCount,
    byPid,
    children,
  };
}

function makePane(overrides = {}) {
  return {
    paneId: '%1',
    windowId: '@1',
    windowIndex: 0,
    windowName: 'main',
    sessionId: '$1',
    sessionName: 'dev',
    pid: 100,
    tty: '/dev/ttys001',
    command: 'zsh',
    label: '',
    ...overrides,
  };
}

describe('perf-attribution', () => {
  describe('normalizeTtyKey', () => {
    it('normalizes macOS /dev/ttysNNN paths to tdev strings and rejects invalid paths', () => {
      expect(normalizeTtyKey('/dev/ttys012', 'darwin')).toBe('16/12');
      expect(normalizeTtyKey('/dev/ttys000', 'darwin')).toBe('16/0');
      expect(normalizeTtyKey('ttys007', 'darwin')).toBe('16/7');
      expect(normalizeTtyKey('/dev/pts/4', 'darwin')).toBeNull();
      expect(normalizeTtyKey('??', 'darwin')).toBeNull();
      expect(normalizeTtyKey('', 'darwin')).toBeNull();
      expect(normalizeTtyKey(null, 'darwin')).toBeNull();
    });

    it('normalizes Linux /dev/pts/N paths to numeric tty_nr including N >= 256 extended minor encoding', () => {
      expect(normalizeTtyKey('/dev/pts/12', 'linux')).toBe((136 << 8) | 12);
      expect(normalizeTtyKey('/dev/pts/0', 'linux')).toBe(136 << 8);
      // Linux new_encode_dev(136, 256) = (0) | (136 << 8) | (256 << 12) = 1083392
      expect(normalizeTtyKey('/dev/pts/256', 'linux')).toBe(1083392);
      // Linux new_encode_dev(136, 260) = (4) | (136 << 8) | (256 << 12) = 1083396
      expect(normalizeTtyKey('/dev/pts/260', 'linux')).toBe(1083396);
      expect(normalizeTtyKey('/dev/ttys012', 'linux')).toBeNull();
      expect(normalizeTtyKey('', 'linux')).toBeNull();
    });

    it('returns null on unsupported platforms', () => {
      expect(normalizeTtyKey('/dev/ttys012', 'win32')).toBeNull();
    });
  });

  describe('parseTmuxPaneFromEnv', () => {
    it('extracts TMUX_PANE=%N from Linux NUL-delimited /proc/<pid>/environ without false matches', () => {
      expect(parseTmuxPaneFromEnv('PATH=/usr/bin\0TMUX_PANE=%12\0TERM=screen-256color\0')).toBe('%12');
      expect(parseTmuxPaneFromEnv('MY_TMUX_PANE=%99\0OTHER=1\0')).toBeNull();
      expect(parseTmuxPaneFromEnv('FOO=hello TMUX_PANE=%99\0')).toBeNull();
      expect(parseTmuxPaneFromEnv('TMUX_PANE=bad\0')).toBeNull();
    });

    it('extracts TMUX_PANE=%N from macOS ps -E lines without false matches', () => {
      expect(parseTmuxPaneFromEnv('/usr/local/bin/node server.js PATH=/bin TMUX_PANE=%7 HOME=/Users/a')).toBe('%7');
      expect(parseTmuxPaneFromEnv('TMUX_PANE=%42')).toBe('%42');
      expect(parseTmuxPaneFromEnv('node app.js FOO_TMUX_PANE=%7 BAR=TMUX_PANE=%8')).toBeNull();
      expect(parseTmuxPaneFromEnv('')).toBeNull();
      expect(parseTmuxPaneFromEnv(null)).toBeNull();
    });
  });

  describe('Tier 1 (ppid tree) & single ownership', () => {
    it('attributes shell -> child -> grandchild tree with tier ppid, truncates cmd to 120 chars, and prevents double counting', () => {
      const longCmd = `node ${'a'.repeat(150)}`;
      const panes = [
        makePane({ paneId: '%1', windowId: '@1', pid: 100, tty: '/dev/ttys001' }),
        makePane({ paneId: '%2', windowId: '@1', pid: 200, tty: '/dev/ttys002' }),
      ];
      const snapshot = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, pgid: 100, ttyDev: '16/1', cpuPercent: 1.5, rssKb: 4096, comm: 'zsh' }),
        makeProc({ pid: 101, ppid: 100, pgid: 101, ttyDev: '16/1', cpuPercent: 20.0, rssKb: 8192, comm: 'node', cmdline: longCmd }),
        makeProc({ pid: 102, ppid: 101, pgid: 101, ttyDev: '16/1', cpuPercent: 5.5, rssKb: 2048, swapKb: 512, ioBps: 1024, comm: 'worker' }),
        makeProc({ pid: 200, ppid: 50, pgid: 200, ttyDev: '16/2', cpuPercent: 2.0, rssKb: 3072, comm: 'fish' }),
        makeProc({ pid: 999, ppid: 1, pgid: 999, ttyDev: '0', cpuPercent: 3.0, rssKb: 8192, comm: 'WindowServer' }),
      ]);

      const result = attributeProcesses({ panes, snapshot, tmuxServerPid: 50, platform: 'darwin' });

      const p1 = result.panesById.get('%1');
      expect(p1).toMatchObject({
        paneId: '%1',
        windowId: '@1',
        cpuPercent: 27.0,
        memBytes: (4096 + 8192 + 2048) * 1024,
        swapBytes: 512 * 1024,
        ioBps: 1024,
        procCount: 3,
        orphanCount: 0,
      });
      expect(p1.pids.sort((a, b) => a - b)).toEqual([100, 101, 102]);
      expect(p1.procs.every((p) => p.tier === 'ppid')).toBe(true);
      const nodeProc = p1.procs.find((p) => p.pid === 101);
      expect(nodeProc.cmd).toHaveLength(120);

      const p2 = result.panesById.get('%2');
      expect(p2.pids).toEqual([200]);
      expect(result.attributedPids).toEqual(new Set([100, 101, 102, 200]));
      expect(result.external.procCount).toBe(1);
      expect(result.external.memBytes).toBe(8192 * 1024);
    });

    it('guards against cyclic ppid graphs in snapshot.children', () => {
      const panes = [makePane({ paneId: '%1', pid: 100 })];
      const snapshot = makeSnapshot([
        makeProc({ pid: 100, ppid: 101, cpuPercent: 1, rssKb: 100 }),
        makeProc({ pid: 101, ppid: 100, cpuPercent: 2, rssKb: 200 }),
      ]);
      const result = attributeProcesses({ panes, snapshot, platform: 'darwin' });
      expect(result.panesById.get('%1').pids.sort((a, b) => a - b)).toEqual([100, 101]);
      expect(result.panesById.get('%1').procCount).toBe(2);
    });
  });

  describe('Tier 2 (tty)', () => {
    it('attributes reparented ppid=1 process matching pane tty on macOS (tdev) with tier tty', () => {
      const panes = [
        makePane({ paneId: '%12', windowId: '@4', pid: 100, tty: '/dev/ttys012' }),
      ];
      const snapshot = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, pgid: 100, ttyDev: '16/12', cpuPercent: 1.0, rssKb: 2048 }),
        makeProc({ pid: 505, ppid: 1, pgid: 505, ttyDev: '16/12', cpuPercent: 15.0, rssKb: 32768, comm: 'python3' }),
      ]);

      const result = attributeProcesses({ panes, snapshot, platform: 'darwin' });
      const pane = result.panesById.get('%12');
      expect(pane.procCount).toBe(2);
      const reparented = pane.procs.find((p) => p.pid === 505);
      expect(reparented).toMatchObject({ pid: 505, tier: 'tty', cpuPercent: 15.0 });
    });

    it('attributes reparented process matching Linux tty_nr for /dev/pts/4 and extended minor /dev/pts/260', () => {
      const pts4 = normalizeTtyKey('/dev/pts/4', 'linux');
      const pts260 = normalizeTtyKey('/dev/pts/260', 'linux');
      const panes = [
        makePane({ paneId: '%1', pid: 100, tty: '/dev/pts/4' }),
        makePane({ paneId: '%2', pid: 200, tty: '/dev/pts/260' }),
      ];
      const snapshot = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, pgid: 100, ttyDev: pts4, rssKb: 1024 }),
        makeProc({ pid: 200, ppid: 50, pgid: 200, ttyDev: pts260, rssKb: 1024 }),
        makeProc({ pid: 601, ppid: 1, pgid: 601, ttyDev: pts4, cpuPercent: 8, rssKb: 4096, comm: 'worker4' }),
        makeProc({ pid: 602, ppid: 1, pgid: 602, ttyDev: pts260, cpuPercent: 9, rssKb: 4096, comm: 'worker260' }),
      ]);

      const result = attributeProcesses({ panes, snapshot, platform: 'linux' });
      expect(result.panesById.get('%1').procs.find((p) => p.pid === 601)?.tier).toBe('tty');
      expect(result.panesById.get('%2').procs.find((p) => p.pid === 602)?.tier).toBe('tty');
    });

    it('falls back to pane.pid ttyDev when pane.tty is absent and ignores ambiguous shared TTYs', () => {
      const panes = [
        makePane({ paneId: '%1', pid: 100, tty: '' }),
        makePane({ paneId: '%2', pid: 200, tty: '/dev/ttys009' }),
        makePane({ paneId: '%3', pid: 300, tty: '/dev/ttys009' }), // duplicate TTY
      ];
      const snapshot = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, ttyDev: '16/5' }),
        makeProc({ pid: 150, ppid: 1, ttyDev: '16/5', cpuPercent: 4, comm: 'reparented' }),
        makeProc({ pid: 200, ppid: 50, ttyDev: '16/9' }),
        makeProc({ pid: 300, ppid: 50, ttyDev: '16/9' }),
        makeProc({ pid: 250, ppid: 1, ttyDev: '16/9', cpuPercent: 4, comm: 'ambiguous-tty' }),
      ]);

      const result = attributeProcesses({ panes, snapshot, platform: 'darwin' });
      expect(result.panesById.get('%1').procs.find((p) => p.pid === 150)?.tier).toBe('tty');
      expect(result.attributedPids.has(250)).toBe(false);
    });
  });

  describe('Tier 3 (pgid / sid) and Review Focus #2 exclusions', () => {
    it('attributes detached stdio processes via sid === pane.pid or unique pane pgid with tier pgid', () => {
      const panes = [
        makePane({ paneId: '%1', pid: 100, tty: '/dev/pts/1' }),
      ];
      const snapshot = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, pgid: 100, sid: 100, ttyDev: 0 }),
        makeProc({ pid: 110, ppid: 100, pgid: 110, sid: 100, ttyDev: 0 }),
        // Detached ppid=1, no tty, matches sid === pane.pid
        makeProc({ pid: 301, ppid: 1, pgid: 301, sid: 100, ttyDev: 0, cpuPercent: 12, comm: 'sid-job' }),
        // Detached ppid=1, no tty, no sid, matches unique pgid 110 from Tier 1
        makeProc({ pid: 302, ppid: 1, pgid: 110, sid: 0, ttyDev: 0, cpuPercent: 7, comm: 'pgid-job' }),
      ]);

      const result = attributeProcesses({ panes, snapshot, tmuxServerPid: 50, platform: 'linux' });
      const procs = result.panesById.get('%1').procs;
      expect(procs.find((p) => p.pid === 301)?.tier).toBe('pgid');
      expect(procs.find((p) => p.pid === 302)?.tier).toBe('pgid');
    });

    it('Review Focus #2: never claims processes with pgid <= 1, tmuxServer PID/PGID/SID, or shared pgid across 2 panes', () => {
      const panes = [
        makePane({ paneId: '%1', pid: 100, tty: '/dev/ttys001' }),
        makePane({ paneId: '%2', pid: 200, tty: '/dev/ttys002' }),
      ];
      const snapshot = makeSnapshot([
        // tmux server process
        makeProc({ pid: 50, ppid: 1, pgid: 49, sid: 48, ttyDev: '0', comm: 'tmux' }),
        // Pane 1 has pgid 1 (weird), pgid 49 (tmux server pgid), and pgid 777 (shared)
        makeProc({ pid: 100, ppid: 50, pgid: 100, sid: 100, ttyDev: '16/1' }),
        makeProc({ pid: 101, ppid: 100, pgid: 1, sid: 0, ttyDev: '0' }),
        makeProc({ pid: 102, ppid: 100, pgid: 49, sid: 0, ttyDev: '0' }),
        makeProc({ pid: 103, ppid: 100, pgid: 777, sid: 0, ttyDev: '0' }),
        // Pane 2 also has a Tier 1 process with pgid 777 (shared!)
        makeProc({ pid: 200, ppid: 50, pgid: 200, sid: 200, ttyDev: '16/2' }),
        makeProc({ pid: 201, ppid: 200, pgid: 777, sid: 0, ttyDev: '0' }),
        // Unclaimed processes that MUST NOT be attributed via Tier 3
        makeProc({ pid: 801, ppid: 1, pgid: 1, sid: 0, ttyDev: '0', cpuPercent: 0.1, rssKb: 100, comm: 'pgid1' }),
        makeProc({ pid: 802, ppid: 1, pgid: 0, sid: 0, ttyDev: '0', cpuPercent: 0.1, rssKb: 100, comm: 'pgid0' }),
        makeProc({ pid: 803, ppid: 1, pgid: 49, sid: 0, ttyDev: '0', cpuPercent: 0.1, rssKb: 100, comm: 'srvpgid' }),
        makeProc({ pid: 804, ppid: 1, pgid: 50, sid: 0, ttyDev: '0', cpuPercent: 0.1, rssKb: 100, comm: 'srvpid' }),
        makeProc({ pid: 805, ppid: 1, pgid: 777, sid: 0, ttyDev: '0', cpuPercent: 0.1, rssKb: 100, comm: 'shared' }),
        makeProc({ pid: 806, ppid: 1, pgid: 806, sid: 48, ttyDev: '0', cpuPercent: 0.1, rssKb: 100, comm: 'srvsid' }),
      ]);

      const result = attributeProcesses({ panes, snapshot, tmuxServerPid: '50', platform: 'darwin' });

      for (const badPid of [801, 802, 803, 804, 805, 806]) {
        expect(result.attributedPids.has(badPid)).toBe(false);
      }
      expect(result.external.procCount).toBe(7); // tmux server (50) + 6 unclaimed (801..806)
    });
  });

  describe('Tier 4 (env), OrphanEnvCache rate limiting, and Review Focus #1', () => {
    it('enqueues active ppid===1 orphans non-blockingly, caps drain at maxBatch=8 per cycle, and attributes on next cycle', async () => {
      const probeCalls = [];
      let releaseFirstBatch;
      const firstBatchGate = new Promise((resolve) => { releaseFirstBatch = resolve; });

      const probeFn = vi.fn(async (pids) => {
        probeCalls.push([...pids]);
        if (probeCalls.length === 1) await firstBatchGate;
        const map = new Map();
        for (const pid of pids) {
          map.set(pid, pid === 9001 ? '%1' : null);
        }
        return map;
      });

      const cache = new OrphanEnvCache({ maxBatch: 8, probeFn, platform: 'darwin' });
      const panes = [makePane({ paneId: '%1', pid: 100, tty: '/dev/ttys001' })];

      // 11 active orphans (9001..9011) + 1 quiet orphan (9099: cpu <= 0.5 && rssKb <= 16384)
      const orphans = Array.from({ length: 11 }, (_, idx) => makeProc({
        pid: 9001 + idx,
        ppid: 1,
        cpuPercent: idx === 0 ? 10 : 1 + idx * 0.1,
        rssKb: 20000,
        startKey: `node:${9001 + idx}`,
      }));
      const quietOrphan = makeProc({
        pid: 9099,
        ppid: 1,
        cpuPercent: 0.5,
        rssKb: 16384,
        startKey: 'quiet:1',
      });

      const snapshot = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, ttyDev: '16/1' }),
        ...orphans,
        quietOrphan,
      ]);

      // Call 1: returns immediately even though probeFn is blocked on firstBatchGate
      const res1 = attributeProcesses({ panes, snapshot, orphanCache: cache, platform: 'darwin' });
      expect(res1.orphanCandidatesQueued).toBe(11);
      expect(res1.panesById.get('%1').orphanCount).toBe(0);
      expect(probeCalls).toHaveLength(1);
      expect(probeCalls[0]).toHaveLength(8);
      expect(probeCalls[0]).not.toContain(9099);

      // Re-running while batch 1 is still in-flight deduplicates in-flight & pending PIDs
      const resWhileInFlight = attributeProcesses({ panes, snapshot, orphanCache: cache, platform: 'darwin' });
      expect(resWhileInFlight.orphanCandidatesQueued).toBe(0);
      expect(probeCalls).toHaveLength(1);

      // Release and await batch 1
      releaseFirstBatch();
      await cache.drain();
      expect(cache.lookup(9001, 'node:9001')).toBe('%1');
      // 3 remaining candidates were NOT probed in batch 1
      expect(probeCalls).toHaveLength(1);

      // Next cycle attributes 9001 via tier: 'env' and drains remaining 3 candidates
      const res2 = attributeProcesses({ panes, snapshot, orphanCache: cache, platform: 'darwin' });
      expect(res2.panesById.get('%1').orphanCount).toBe(1);
      const envProc = res2.panesById.get('%1').procs.find((p) => p.pid === 9001);
      expect(envProc).toMatchObject({ pid: 9001, tier: 'env' });

      await cache.drain();
      expect(probeCalls).toHaveLength(2);
      expect(probeCalls[1]).toHaveLength(3);
    });

    it('Review Focus #1: drops closed-pane TMUX_PANE to external and treats recycled PID new startKey as cache miss', async () => {
      const probeFn = vi.fn(async (pids) => {
        const out = new Map();
        for (const pid of pids) {
          if (pid === 701) out.set(pid, '%99'); // closed pane
          if (pid === 702) out.set(pid, '%1');  // old incarnation
        }
        return out;
      });
      const cache = new OrphanEnvCache({ maxBatch: 8, probeFn, platform: 'darwin' });
      const panes = [makePane({ paneId: '%1', pid: 100, tty: '/dev/ttys001' })];

      const snap1 = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, ttyDev: '16/1' }),
        makeProc({ pid: 701, ppid: 1, cpuPercent: 5, rssKb: 30000, startKey: 'old701:1' }),
        makeProc({ pid: 702, ppid: 1, cpuPercent: 5, rssKb: 30000, startKey: 'node:1' }),
      ]);

      attributeProcesses({ panes, snapshot: snap1, orphanCache: cache, platform: 'darwin' });
      await cache.drain();

      // Cycle 2 with same snapshot: 701 points to closed '%99' -> external; 702 matches '%1'
      const res2 = attributeProcesses({ panes, snapshot: snap1, orphanCache: cache, platform: 'darwin' });
      expect(res2.attributedPids.has(701)).toBe(false);
      expect(res2.external.procCount).toBe(1);
      expect(res2.attributedPids.has(702)).toBe(true);
      expect(res2.panesById.get('%1').orphanCount).toBe(1);

      // Cycle 3: PID 702 is recycled with a new startKey -> MUST NOT reuse '%1', MUST re-probe
      probeFn.mockImplementationOnce(async () => new Map([[702, null]]));
      const snapRecycled = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, ttyDev: '16/1' }),
        makeProc({ pid: 701, ppid: 1, cpuPercent: 5, rssKb: 30000, startKey: 'old701:1' }),
        makeProc({ pid: 702, ppid: 1, cpuPercent: 5, rssKb: 30000, startKey: 'python3:2' }),
      ]);

      expect(cache.lookup(702, 'python3:2')).toBeUndefined();
      const res3 = attributeProcesses({ panes, snapshot: snapRecycled, orphanCache: cache, platform: 'darwin' });
      expect(res3.attributedPids.has(702)).toBe(false);
      expect(res3.panesById.get('%1').orphanCount).toBe(0);
      expect(res3.orphanCandidatesQueued).toBe(1);

      await cache.drain();
      expect(probeFn).toHaveBeenCalledTimes(2);
      expect(cache.lookup(702, 'python3:2')).toBeNull();
    });

    it('supports Darwin ps -E and Linux /proc/<pid>/environ probing, prune(), reset(), and probe error resilience', async () => {
      const execFileFn = vi.fn(async () => ({
        stdout: [
          '  501 /usr/local/bin/node bg.js PATH=/bin TMUX_PANE=%3 HOME=/tmp',
          '  502 /usr/sbin/syslogd PATH=/sbin',
        ].join('\n'),
      }));
      const darwinCache = new OrphanEnvCache({ platform: 'darwin', execFileFn });
      darwinCache.enqueue([
        { pid: 501, startKey: 'node:1' },
        { pid: 502, startKey: 'syslogd:1' },
      ]);
      await darwinCache.drain();
      expect(execFileFn).toHaveBeenCalledWith(
        '/bin/ps',
        ['-ww', '-E', '-p', '501,502', '-o', 'pid=,command='],
        expect.objectContaining({ timeout: 1500 }),
      );
      expect(darwinCache.lookup(501, 'node:1')).toBe('%3');
      expect(darwinCache.lookup(502, 'syslogd:1')).toBeNull();

      // Prune removes exited PIDs and stale startKeys
      darwinCache.prune(new Map([[501, { startKey: 'node:2' }]]));
      expect(darwinCache.lookup(501, 'node:1')).toBeUndefined();
      expect(darwinCache.lookup(502, 'syslogd:1')).toBeUndefined();

      // Linux /proc/<pid>/environ probing
      const readFileFn = vi.fn(async (filePath) => {
        if (filePath === '/proc/601/environ') return 'HOME=/root\0TMUX_PANE=%8\0';
        throw new Error('EACCES');
      });
      const linuxCache = new OrphanEnvCache({ platform: 'linux', readFileFn });
      linuxCache.enqueue([
        { pid: 601, startKey: '100' },
        { pid: 602, startKey: '101' },
      ]);
      await linuxCache.drain();
      expect(linuxCache.lookup(601, '100')).toBe('%8');
      expect(linuxCache.lookup(602, '101')).toBeNull();

      // Probe failure does not cause unhandled rejection and reset clears state
      const failingCache = new OrphanEnvCache({
        probeFn: async () => { throw new Error('ps timeout'); },
      });
      failingCache.enqueue([{ pid: 700, startKey: 'x:1' }]);
      await expect(failingCache.drain()).resolves.toBeDefined();
      expect(failingCache.lookup(700, 'x:1')).toBeUndefined();
      failingCache.reset();
      expect(failingCache.lookup(700, 'x:1')).toBeUndefined();

      // Darwin ps exit code 1 (exited PID) caches null, whereas killed timeout does not poison cache
      const darwinExitCache = new OrphanEnvCache({
        platform: 'darwin',
        execFileFn: vi.fn(async () => {
          const err = new Error('Command failed');
          err.code = 1;
          err.stdout = '';
          throw err;
        }),
      });
      darwinExitCache.enqueue([{ pid: 801, startKey: 'dead:1' }]);
      await darwinExitCache.drain();
      expect(darwinExitCache.lookup(801, 'dead:1')).toBeNull();

      const darwinTimeoutCache = new OrphanEnvCache({
        platform: 'darwin',
        execFileFn: vi.fn(async () => {
          const err = new Error('Timed out');
          err.killed = true;
          err.signal = 'SIGTERM';
          throw err;
        }),
      });
      darwinTimeoutCache.enqueue([{ pid: 802, startKey: 'slow:1' }]);
      await darwinTimeoutCache.drain();
      expect(darwinTimeoutCache.lookup(802, 'slow:1')).toBeUndefined();

      // flush() drains multiple queued batches deterministically
      const batchedProbe = vi.fn(async (pids) => Object.fromEntries(pids.map((p) => [p, '%1'])));
      const flushCache = new OrphanEnvCache({ maxBatch: 2, probeFn: batchedProbe });
      flushCache.enqueue([
        { pid: 10, startKey: 'a' },
        { pid: 11, startKey: 'b' },
        { pid: 12, startKey: 'c' },
        { pid: 13, startKey: 'd' },
        { pid: 14, startKey: 'e' },
      ]);
      await flushCache.flush();
      expect(batchedProbe).toHaveBeenCalledTimes(3);
      expect(flushCache.lookup(14, 'e')).toBe('%1');

      // lookup() normalizes undefined/null startKey to '' matching enqueue()
      const emptyKeyCache = new OrphanEnvCache({ probeFn: async () => new Map([[901, '%7']]) });
      emptyKeyCache.enqueue([{ pid: 901, startKey: undefined }]);
      await emptyKeyCache.drain();
      expect(emptyKeyCache.lookup(901, undefined)).toBe('%7');
      expect(emptyKeyCache.lookup(901, null)).toBe('%7');
      expect(emptyKeyCache.lookup(901, '')).toBe('%7');

      // Darwin ps -E non-exit-1 errors (maxBuffer, EAGAIN, ENOENT, signal) do NOT poison _cache with null
      for (const errSpec of [
        { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: 'maxBuffer exceeded' },
        { code: 'EAGAIN', message: 'resource temporarily unavailable' },
        { code: 'ENOENT', message: 'spawn /bin/ps ENOENT' },
        { code: 2, message: 'usage error' },
        { code: 1, signal: 'SIGKILL', message: 'killed' },
      ]) {
        const cache = new OrphanEnvCache({
          platform: 'darwin',
          execFileFn: vi.fn(async () => {
            const err = new Error(errSpec.message);
            err.code = errSpec.code;
            if (errSpec.signal) err.signal = errSpec.signal;
            err.stdout = '';
            throw err;
          }),
        });
        cache.enqueue([{ pid: 810, startKey: 'live:1' }]);
        await cache.drain();
        expect(cache.lookup(810, 'live:1')).toBeUndefined();
      }
    });
  });

  describe('Window rollup, topProcs cap, external byComm, and unavailable snapshot', () => {
    it('keys windowsById by stable windowId, sums panes, caps topProcs at 5 sorted by pressure, and filters external.byComm', () => {
      const panes = [
        makePane({ paneId: '%1', windowId: '@4', windowIndex: 1, windowName: 'dev', pid: 100 }),
        makePane({ paneId: '%2', windowId: '@4', windowIndex: 1, windowName: 'dev', pid: 200, tty: '/dev/ttys002' }),
      ];
      // 7 processes in pane %1 to test topProcs cap of 5
      const p1Procs = [
        makeProc({ pid: 100, ppid: 50, ttyDev: '16/1', cpuPercent: 1, rssKb: 1024, comm: 'zsh' }),
        makeProc({ pid: 101, ppid: 100, ttyDev: '16/1', cpuPercent: 10, rssKb: 2048, comm: 'c1' }),
        makeProc({ pid: 102, ppid: 100, ttyDev: '16/1', cpuPercent: 20, rssKb: 4096, comm: 'c2' }),
        makeProc({ pid: 103, ppid: 100, ttyDev: '16/1', cpuPercent: 30, rssKb: 8192, comm: 'c3' }),
        makeProc({ pid: 104, ppid: 100, ttyDev: '16/1', cpuPercent: 40, rssKb: 16384, comm: 'c4' }),
        makeProc({ pid: 105, ppid: 100, ttyDev: '16/1', cpuPercent: 50, rssKb: 32768, comm: 'c5' }),
        makeProc({ pid: 106, ppid: 100, ttyDev: '16/1', cpuPercent: 60, rssKb: 65536, comm: 'c6' }),
      ];
      const p2Procs = [
        makeProc({ pid: 200, ppid: 50, ttyDev: '16/2', cpuPercent: 5, rssKb: 2048, comm: 'fish' }),
      ];
      const extProcs = [
        makeProc({ pid: 901, ppid: 1, cpuPercent: 0.01, rssKb: 512, comm: 'tiny' }), // filtered out of byComm
        makeProc({ pid: 902, ppid: 1, cpuPercent: 2.0, rssKb: 1024, comm: 'active' }),
        makeProc({ pid: 903, ppid: 1, cpuPercent: 0.0, rssKb: 8192, comm: 'bigmem' }),
      ];

      const snapshot = makeSnapshot([...p1Procs, ...p2Procs, ...extProcs], { cpuCount: 4 });
      const result = attributeProcesses({
        panes,
        snapshot,
        platform: 'darwin',
        memTotalBytes: 16 * 1024 ** 3,
      });

      const pane1 = result.panesById.get('%1');
      expect(pane1.procs).toHaveLength(7);
      expect(pane1.topProcs).toHaveLength(5);
      expect(pane1.topProcs.map((p) => p.pid)).toEqual([106, 105, 104, 103, 102]);

      const win4 = result.windowsById.get('@4');
      expect(win4).toMatchObject({
        windowId: '@4',
        sessionId: '$1',
        sessionName: 'dev',
        windowIndex: 1,
        windowName: 'dev',
        procCount: 8,
        orphanCount: 0,
        paneIds: ['%1', '%2'],
      });
      expect(win4.cpuPercent).toBeCloseTo(216, 5);

      expect(result.external.procCount).toBe(3);
      expect(result.external.byComm.map((g) => g.comm)).toEqual(['active', 'bigmem']);
    });

    it('normalizes CPU and memory pressure onto [0, 1] scale using memTotalBytes (Ruling 5)', () => {
      const panes = [makePane({ paneId: '%1', windowId: '@1', pid: 100 })];
      const snapshot = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, ttyDev: '16/1', cpuPercent: 0, rssKb: 1024, comm: 'zsh' }),
        // 0% CPU / 64 MB -> memShare = 64/16384 ~= 0.0039
        makeProc({ pid: 101, ppid: 100, ttyDev: '16/1', cpuPercent: 0, rssKb: 64 * 1024, comm: 'idle-64m' }),
        // 150% CPU / 32 MB -> cpuShare = 150/400 = 0.375, memShare ~= 0.0020 -> 0.377
        makeProc({ pid: 102, ppid: 100, ttyDev: '16/1', cpuPercent: 150, rssKb: 32 * 1024, comm: 'hot-cpu' }),
        // 0% CPU / 8 GiB -> memShare = 8/16 = 0.5 -> 0.5
        makeProc({ pid: 103, ppid: 100, ttyDev: '16/1', cpuPercent: 0, rssKb: 8 * 1024 * 1024, comm: 'huge-mem' }),
        // 5% CPU / 16 MB -> cpuShare = 5/400 = 0.0125, memShare ~= 0.0010 -> 0.0135
        makeProc({ pid: 104, ppid: 100, ttyDev: '16/1', cpuPercent: 5, rssKb: 16 * 1024, comm: 'warm-16m' }),
      ], { cpuCount: 4 });

      const result = attributeProcesses({
        panes,
        snapshot,
        platform: 'darwin',
        memTotalBytes: 16 * 1024 ** 3,
      });

      expect(result.panesById.get('%1').topProcs.map((p) => p.comm)).toEqual([
        'huge-mem',
        'hot-cpu',
        'warm-16m',
        'idle-64m',
        'zsh',
      ]);

      // Verify non-positive os.totalmem() falls back to 16 GiB (16 * 1024 ** 3)
      const spy = vi.spyOn(os, 'totalmem').mockReturnValue(0);
      try {
        const fallbackResult = attributeProcesses({
          panes,
          snapshot,
          platform: 'darwin',
          memTotalBytes: 0,
        });
        expect(fallbackResult.panesById.get('%1').topProcs.map((p) => p.comm)).toEqual([
          'huge-mem',
          'hot-cpu',
          'warm-16m',
          'idle-64m',
          'zsh',
        ]);
      } finally {
        spy.mockRestore();
      }
    });

    it('handles unavailable snapshots safely without throwing', () => {
      const panes = [makePane({ paneId: '%1', windowId: '@4' })];
      const result = attributeProcesses({
        panes,
        snapshot: { available: false, reason: 'unsupported_platform', sampledAt: 1, cpuCount: 4, byPid: new Map(), children: new Map() },
        platform: 'win32',
      });
      expect(result.panesById.get('%1').procCount).toBe(0);
      expect(result.windowsById.get('@4').procCount).toBe(0);
      expect(result.attributedPids.size).toBe(0);
      expect(result.external).toEqual({
        cpuPercent: 0,
        memBytes: 0,
        swapBytes: 0,
        ioBps: 0,
        procCount: 0,
        byComm: [],
      });
    });

    it('filters non-same-UID and macOS system daemon prefixes before enqueueing in OrphanEnvCache', async () => {
      const probedPids = [];
      const orphanCache = new OrphanEnvCache({
        probeFn: async (pids) => {
          probedPids.push(...pids);
          return new Map(pids.map((pid) => [pid, null]));
        },
      });
      const panes = [makePane({ paneId: '%1', windowId: '@1', pid: 100 })];
      const snapshot = makeSnapshot([
        makeProc({ pid: 100, ppid: 50, uid: 501, comm: 'zsh', cmdline: 'zsh' }),
        // Root-owned daemon -> filtered by uid
        makeProc({ pid: 800, ppid: 1, uid: 0, cpuPercent: 5.0, rssKb: 65536, comm: 'audiomxd', cmdline: '/usr/sbin/audiomxd' }),
        // Same-UID macOS system daemons -> filtered by /System/, /usr/libexec/, /sbin/
        makeProc({ pid: 801, ppid: 1, uid: 501, cpuPercent: 2.0, rssKb: 65536, comm: 'WebKit', cmdline: '/System/Library/Frameworks/WebKit.framework/XPCServices/com.apple.WebKit.WebContent' }),
        makeProc({ pid: 802, ppid: 1, uid: 501, cpuPercent: 2.0, rssKb: 65536, comm: 'trustd', cmdline: '/usr/libexec/trustd --agent' }),
        makeProc({ pid: 803, ppid: 1, uid: 501, cpuPercent: 2.0, rssKb: 65536, comm: 'launchd-sub', cmdline: '/sbin/launchd-helper' }),
        // Real user-owned detached orphan -> MUST be enqueued
        makeProc({ pid: 901, ppid: 1, uid: 501, cpuPercent: 2.0, rssKb: 65536, comm: 'node', cmdline: '/opt/homebrew/bin/node /Users/me/app/server.js' }),
      ]);

      const result = attributeProcesses({
        panes,
        snapshot,
        orphanCache,
        platform: 'darwin',
        currentUid: 501,
      });
      expect(result.orphanCandidatesQueued).toBe(1);
      await orphanCache.flush();
      expect(probedPids).toEqual([901]);
    });
  });
});
