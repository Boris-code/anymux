import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { parseSsOutput, filterPortsForPid } from '../../lib/ports.js';
import { createPortsRouter } from '../../plugins/ports/index.js';

describe('parseSsOutput', () => {
  it('returns empty array for empty input', () => {
    expect(parseSsOutput('')).toEqual([]);
    expect(parseSsOutput(null)).toEqual([]);
    expect(parseSsOutput(undefined)).toEqual([]);
  });

  it('parses a single listening port with pid', () => {
    const output = `Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
tcp   LISTEN 0      128    0.0.0.0:3000       0.0.0.0:*         users:(("node",pid=1234,fd=12))`;
    const result = parseSsOutput(output);
    expect(result).toEqual([{ port: 3000, pid: 1234 }]);
  });

  it('parses multiple ports', () => {
    const output = `Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
tcp   LISTEN 0      128    0.0.0.0:3000       0.0.0.0:*         users:(("node",pid=1234,fd=12))
tcp   LISTEN 0      128    0.0.0.0:8080       0.0.0.0:*         users:(("python",pid=5678,fd=5))`;
    const result = parseSsOutput(output);
    expect(result).toHaveLength(2);
    expect(result).toEqual(expect.arrayContaining([
      { port: 3000, pid: 1234 },
      { port: 8080, pid: 5678 },
    ]));
  });

  it('excludes ports <= 1024', () => {
    const output = `Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
tcp   LISTEN 0      128    0.0.0.0:80         0.0.0.0:*         users:(("nginx",pid=100,fd=3))
tcp   LISTEN 0      128    0.0.0.0:1024       0.0.0.0:*         users:(("daemon",pid=101,fd=4))
tcp   LISTEN 0      128    0.0.0.0:1025       0.0.0.0:*         users:(("app",pid=102,fd=5))`;
    const result = parseSsOutput(output);
    expect(result).toHaveLength(1);
    expect(result[0].port).toBe(1025);
  });

  it('excludes ports > 65535', () => {
    const output = `Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
tcp   LISTEN 0      128    0.0.0.0:65535      0.0.0.0:*         users:(("app",pid=200,fd=5))
tcp   LISTEN 0      128    0.0.0.0:65536      0.0.0.0:*         users:(("bad",pid=201,fd=6))`;
    const result = parseSsOutput(output);
    expect(result).toHaveLength(1);
    expect(result[0].port).toBe(65535);
  });

  it('skips lines without pid', () => {
    const output = `Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
tcp   LISTEN 0      128    0.0.0.0:3000       0.0.0.0:*         `;
    const result = parseSsOutput(output);
    expect(result).toEqual([]);
  });

  it('handles IPv6 format [::]:port', () => {
    const output = `Netid State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process
tcp   LISTEN 0      128    [::]:4000           [::]:*             users:(("node",pid=9999,fd=7))`;
    const result = parseSsOutput(output);
    expect(result).toEqual([{ port: 4000, pid: 9999 }]);
  });

  it('handles *:port format', () => {
    const output = `Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
tcp   LISTEN 0      128    *:5000             *:*               users:(("ruby",pid=7777,fd=8))`;
    const result = parseSsOutput(output);
    expect(result).toEqual([{ port: 5000, pid: 7777 }]);
  });
});

describe('filterPortsForPid', () => {
  it('returns empty array when no ports match pid or descendants', () => {
    const allPorts = [
      { port: 3000, pid: 1234 },
      { port: 8080, pid: 5678 },
    ];
    const result = filterPortsForPid(allPorts, 9999, new Set());
    expect(result).toEqual([]);
  });

  it('returns ports owned directly by the pid', () => {
    const allPorts = [
      { port: 3000, pid: 1234 },
      { port: 8080, pid: 5678 },
    ];
    const result = filterPortsForPid(allPorts, 1234, new Set());
    expect(result).toEqual([3000]);
  });

  it('returns ports owned by descendant pids', () => {
    const allPorts = [
      { port: 3000, pid: 100 },
      { port: 4000, pid: 200 },
      { port: 5000, pid: 300 },
    ];
    const result = filterPortsForPid(allPorts, 50, new Set([200, 300]));
    expect(result).toEqual(expect.arrayContaining([4000, 5000]));
    expect(result).toHaveLength(2);
  });

  it('returns ports owned by both pid and descendants', () => {
    const allPorts = [
      { port: 3000, pid: 1234 },
      { port: 4000, pid: 5678 },
    ];
    const result = filterPortsForPid(allPorts, 1234, new Set([5678]));
    expect(result).toEqual(expect.arrayContaining([3000, 4000]));
    expect(result).toHaveLength(2);
  });

  it('handles empty allPorts', () => {
    const result = filterPortsForPid([], 1234, new Set([5678]));
    expect(result).toEqual([]);
  });

  it('deduplicates ports if same port appears multiple times for same pid', () => {
    const allPorts = [
      { port: 3000, pid: 1234 },
      { port: 3000, pid: 1234 },
    ];
    const result = filterPortsForPid(allPorts, 1234, new Set());
    expect(result).toEqual([3000]);
  });
});

describe('ports plugin router caching and parallelism', () => {
  it('runs probes in parallel, coalesces concurrent requests, and caches for 2s TTL', async () => {
    let currentNow = 10_000;
    let portsStarted = false;
    let treeStarted = false;
    let procStarted = false;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });

    const listPorts = vi.fn(async () => {
      portsStarted = true;
      await gate;
      return [{ port: 3000, pid: 200 }];
    });
    const getWorkspace = vi.fn(async () => {
      treeStarted = true;
      await gate;
      return {
        sessions: [{ id: '$1', name: 'main', windows: [{ id: '@1', name: 'dev', panes: [{ id: '%1', pid: 100, command: 'node' }] }] }],
      };
    });
    const getProcessTree = vi.fn(async () => {
      procStarted = true;
      await gate;
      return new Map([[100, [200]]]);
    });

    const app = express();
    app.use('/api/ports', createPortsRouter({
      workspace: { getWorkspace },
      listPorts,
      getProcessTree,
      now: () => currentNow,
    }));
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const p1 = request(server).get('/api/ports').then((r) => r);
      const p2 = request(server).get('/api/ports').then((r) => r);
      await vi.waitFor(() => expect(portsStarted && treeStarted && procStarted).toBe(true));
      release();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.body.data.byPane['%1'].ports).toEqual([3000]);
      // Parallel + single-flight: each probe ran exactly once
      expect(listPorts).toHaveBeenCalledTimes(1);
      expect(getWorkspace).toHaveBeenCalledTimes(1);
      expect(getProcessTree).toHaveBeenCalledTimes(1);

      // Within 2s TTL -> cache hit
      currentNow += 1_500;
      await request(server).get('/api/ports').expect(200);
      expect(listPorts).toHaveBeenCalledTimes(1);

      // After 2s TTL -> cache miss
      currentNow += 1_000;
      await request(server).get('/api/ports').expect(200);
      expect(listPorts).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('prevents a slower in-flight snapshot from overwriting a newer forceRefresh snapshot', async () => {
    let releaseSlow;
    const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
    let callNum = 0;

    const listPorts = vi.fn(async () => {
      callNum += 1;
      if (callNum === 1) {
        await slowGate;
        return [{ port: 3001, pid: 200 }];
      }
      return [{ port: 4002, pid: 200 }];
    });
    const getWorkspace = vi.fn(async () => ({
      sessions: [{ id: '$1', name: 'main', windows: [{ id: '@1', name: 'dev', panes: [{ id: '%1', pid: 100, command: 'node' }] }] }],
    }));
    const getProcessTree = vi.fn(async () => new Map([[100, [200]]]));

    const app = express();
    app.use('/api/ports', createPortsRouter({
      workspace: { getWorkspace },
      listPorts,
      getProcessTree,
      now: () => 10_000,
    }));
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const slowReq = request(server).get('/api/ports').then((r) => r);
      await vi.waitFor(() => expect(listPorts).toHaveBeenCalledTimes(1));

      // Force refresh completes first with fresher port 4002.
      const freshRes = await request(server).get('/api/ports?refresh=1').expect(200);
      expect(freshRes.body.data.byPane['%1'].ports).toEqual([4002]);

      // Slow initial snapshot finishes later with stale port 3001.
      releaseSlow();
      await slowReq;

      // Cached value must remain the fresher 4002 snapshot, not stale 3001.
      const cachedRes = await request(server).get('/api/ports').expect(200);
      expect(cachedRes.body.data.byPane['%1'].ports).toEqual([4002]);
      expect(listPorts).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
