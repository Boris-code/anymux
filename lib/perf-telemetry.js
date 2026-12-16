// Shared 4-tier performance telemetry service: host/window/pane rollup, quantization, delta filtering, and REST helpers.

import os from 'node:os';
import * as tmux from './tmux.js';
import { loadProcessSnapshot } from './process-snapshot.js';
import { populateLinuxCmdlines } from './proc-stats.js';
import { OrphanEnvCache, attributeProcesses } from './perf-attribution.js';
import { readSystemMemory, sampleSystemCpuPercent } from './platform-system-stats.js';

export const TELEMETRY_KEEPALIVE_MS = 30_000;
export const TELEMETRY_MEMORY_CACHE_MS = 1_500;
export const SHARED_ATTRIBUTION_TTL_MS = 2_500;

const DELTA_CPU_THRESHOLD = 1.0;
const DELTA_MEM_MB_THRESHOLD = 4;

export function roundCpu(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 10) / 10;
}

export function roundMemMB(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n / (1024 * 1024));
}

function roundTwoDecimals(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100) / 100;
}

function tierTone(value, warnAt, hotAt) {
  if (value >= hotAt) return 'hot';
  if (value >= warnAt) return 'warn';
  return 'cool';
}

function hostCpuTone(cpu) {
  return tierTone(cpu, 60, 80);
}

function hostMemTone(memPct) {
  return tierTone(memPct, 75, 88);
}

function windowCpuTone(cpu) {
  return tierTone(cpu, 80, 180);
}

function windowMemTone(memMB, memTotalMB) {
  const total = Number.isFinite(memTotalMB) && memTotalMB > 0 ? memTotalMB : 0;
  const warnAt = Math.max(2048, total * 0.05);
  const hotAt = Math.max(4096, total * 0.08);
  return tierTone(memMB, warnAt, hotAt);
}

function paneCpuTone(cpu) {
  return tierTone(cpu, 50, 100);
}

function paneMemTone(memMB) {
  return tierTone(memMB, 1024, 2048);
}

function mapsDifferOrExceedDelta(prevMap, nextMap, checkEntry) {
  const prevKeys = Object.keys(prevMap || {});
  const nextKeys = Object.keys(nextMap || {});
  if (prevKeys.length !== nextKeys.length) return true;
  for (const key of nextKeys) {
    const prevEntry = prevMap[key];
    if (!prevEntry) return true;
    const nextEntry = nextMap[key];
    if (Math.abs(nextEntry.cpu - prevEntry.cpu) >= DELTA_CPU_THRESHOLD) return true;
    if (Math.abs(nextEntry.memMB - prevEntry.memMB) >= DELTA_MEM_MB_THRESHOLD) return true;
    if (checkEntry(prevEntry, nextEntry)) return true;
  }
  return false;
}

/** Flatten StatusMonitor / snapshot session structures into pane descriptors for attributeProcesses. */
export function extractPanesFromSessions(sessions) {
  const panes = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session) continue;
    const sessionId = session.id || session.name || '';
    const sessionName = session.name || sessionId;
    const pcByPane = new Map();
    for (const pc of Array.isArray(session._paneCommands) ? session._paneCommands : []) {
      const id = pc?.paneId || pc?.id;
      if (id) pcByPane.set(id, pc);
    }

    const winList = Array.isArray(session.windowDetails)
      ? session.windowDetails
      : (Array.isArray(session.windows) ? session.windows : []);

    for (const win of winList) {
      if (!win) continue;
      const windowIndex = Number(win.index ?? win.windowIndex ?? 0);
      const windowId = win.id || win.windowId || `${sessionId}:${windowIndex}`;
      const windowName = win.name || win.windowName || String(windowIndex);

      for (const pane of Array.isArray(win.panes) ? win.panes : []) {
        const paneId = pane?.paneId || pane?.id;
        if (!paneId) continue;
        const pc = pcByPane.get(paneId);
        panes.push({
          paneId,
          windowId,
          windowIndex,
          windowName,
          sessionId,
          sessionName,
          pid: Number(pane.pid ?? pc?.pid ?? 0) || 0,
          tty: pane.tty ?? pc?.tty,
          command: pane.command || pc?.command || '',
          label: pane.label || pc?.label || '',
        });
      }
    }
  }
  return panes;
}

/** Fetch live tmux pane descriptors via batched snapshot or per-session fallback. */
export async function collectTmuxPanes(tmuxMod = tmux) {
  let batchFn = null;
  try {
    batchFn = typeof tmuxMod.snapshotServerState === 'function' ? tmuxMod.snapshotServerState : null;
  } catch {
    batchFn = null;
  }
  const batched = batchFn ? await batchFn() : null;
  const canUseBatch = Boolean(
    batched
    && Array.isArray(batched.sessions)
    && batched.sessions.every((s) => s.id),
  );

  const serverInstance = canUseBatch ? (batched.serverInstance || '') : '';
  const serverPid = serverInstance ? serverInstance.split(':')[0] : '';
  const sessions = canUseBatch ? batched.sessions : await tmuxMod.listSessions();
  const panes = [];

  for (const s of sessions || []) {
    const sessionId = s.id || s.name || '';
    const sessionName = s.name || sessionId;
    const windows = canUseBatch
      ? (batched.windowsBySession?.get(s.id) || [])
      : await tmuxMod.listWindows(s.name);
    const paneCommands = canUseBatch
      ? (batched.paneCommandsBySession?.get(s.id) || [])
      : await tmuxMod.listPaneCommands(s.name);

    const winByIdx = new Map((windows || []).map((w) => [Number(w.index), w]));
    for (const p of paneCommands || []) {
      const win = winByIdx.get(Number(p.windowIndex));
      const windowId = win?.id || `${sessionId}:${p.windowIndex ?? 0}`;
      const paneId = p.paneId || p.id || `${windowId}:pid:${p.pid || 0}`;
      panes.push({
        paneId,
        windowId,
        windowIndex: Number(p.windowIndex ?? win?.index ?? 0),
        windowName: win?.name || String(p.windowIndex ?? ''),
        sessionId,
        sessionName,
        pid: Number(p.pid) || 0,
        tty: p.tty,
        command: p.command || '',
        label: p.label || '',
      });
    }
  }

  return { serverInstance, serverPid, panes };
}

export function summarizePaneForDrilldown(paneStats) {
  return {
    paneId: paneStats.paneId,
    windowId: paneStats.windowId,
    windowIndex: String(paneStats.windowIndex ?? ''),
    windowName: paneStats.windowName || '',
    sessionId: paneStats.sessionId || '',
    sessionName: paneStats.sessionName || '',
    command: paneStats.command || '',
    label: paneStats.label || '',
    cpuPercent: roundCpu(paneStats.cpuPercent),
    memBytes: Math.round(paneStats.memBytes || 0),
    memMB: roundMemMB(paneStats.memBytes || 0),
    procCount: paneStats.procCount || 0,
    orphanCount: paneStats.orphanCount || 0,
  };
}

export function formatDrilldownProc(proc, snapshot = null) {
  const snapProc = snapshot?.byPid?.get?.(proc.pid);
  const rawCmdline = String(snapProc?.cmdline || proc.cmdline || proc.cmd || proc.comm || '').trim();
  const cmd = String(rawCmdline || proc.comm || 'unknown').slice(0, 120);
  const cmdline = String(rawCmdline || proc.comm || 'unknown').slice(0, 200);
  return {
    pid: proc.pid,
    comm: proc.comm,
    cmd,
    cmdline,
    cpuPercent: roundCpu(proc.cpuPercent),
    memBytes: Math.round(proc.memBytes || 0),
    memMB: roundMemMB(proc.memBytes || 0),
    swapBytes: Math.round(proc.swapBytes || 0),
    ioBps: Math.round(proc.ioBps || 0),
    tier: proc.tier,
  };
}

export class PerfTelemetryService {
  constructor(options = {}) {
    this._loadSnapshot = typeof options.loadSnapshot === 'function' ? options.loadSnapshot : loadProcessSnapshot;
    this._readMemory = typeof options.readMemory === 'function' ? options.readMemory : readSystemMemory;
    this._sampleCpu = typeof options.sampleCpu === 'function' ? options.sampleCpu : sampleSystemCpuPercent;
    this._loadAvg = typeof options.loadAvg === 'function' ? options.loadAvg : () => os.loadavg();
    this._uptime = typeof options.uptime === 'function' ? options.uptime : () => os.uptime();
    this._cpuCount = Number.isFinite(options.cpuCount) && options.cpuCount > 0
      ? options.cpuCount
      : Math.max(1, os.cpus().length || 1);
    this._now = typeof options.now === 'function' ? options.now : () => Date.now();
    this._platform = options.platform || process.platform;
    this._orphanCache = options.orphanCache || new OrphanEnvCache({ platform: this._platform });
    this._populateCmdlines = typeof options.populateCmdlines === 'function'
      ? options.populateCmdlines
      : (this._platform === 'linux' ? populateLinuxCmdlines : null);
    this._loadPanes = typeof options.loadPanes === 'function' ? options.loadPanes : () => collectTmuxPanes();
    this._memoryCacheMs = Number.isFinite(options.memoryCacheMs)
      ? Math.max(0, options.memoryCacheMs)
      : TELEMETRY_MEMORY_CACHE_MS;
    this._keepaliveMs = Number.isFinite(options.keepaliveMs)
      ? Math.max(0, options.keepaliveMs)
      : TELEMETRY_KEEPALIVE_MS;

    this._latestFrame = null;
    this._latestSerialized = null;
    this._latestAttribution = null;
    this._latestSnapshot = null;
    this._lastBroadcastFrame = null;
    this._lastBroadcastAt = 0;
    this._cachedMemory = null;
    this._cachedMemoryAt = 0;
    this._memoryPromise = null;
  }

  get orphanCache() {
    return this._orphanCache;
  }

  loadSnapshot(options) {
    return this._loadSnapshot(options);
  }

  /** Hydrate Linux `/proc/<pid>/cmdline` entries onto `snapshot` when configured. */
  async populateCmdlines(snapshot, pids) {
    if (typeof this._populateCmdlines === 'function' && snapshot?.available && pids) {
      await this._populateCmdlines(snapshot, pids);
    }
  }

  getLatestFrame() {
    return this._latestFrame;
  }

  getLatestSerialized() {
    return this._latestSerialized;
  }

  getLatestAttribution() {
    return this._latestAttribution;
  }

  /** Return cached attribution if younger than `maxAgeMs` according to this service's clock. */
  getFreshAttribution(maxAgeMs = SHARED_ATTRIBUTION_TTL_MS) {
    if (!this._latestAttribution) return null;
    return (this._now() - this._latestAttribution.at) < maxAgeMs
      ? this._latestAttribution
      : null;
  }

  /** Clear cached frames, orphan cache, and last broadcast state; returns an empty reset frame. */
  reset(serverInstance = '') {
    this._orphanCache.reset();
    this._latestFrame = null;
    this._latestSerialized = null;
    this._latestAttribution = null;
    this._latestSnapshot = null;
    this._lastBroadcastFrame = null;
    this._lastBroadcastAt = 0;
    this._cachedMemory = null;
    this._cachedMemoryAt = 0;

    const supported = this._platform !== 'win32';
    const frame = {
      available: supported,
      ...(supported ? {} : { reason: 'unsupported_platform' }),
      ts: this._now(),
      serverInstance: String(serverInstance || ''),
      host: null,
      windows: {},
      panes: {},
    };
    return {
      frame,
      serialized: JSON.stringify({ type: 'perf-telemetry', data: frame }),
    };
  }

  async _getMemory(currentNow) {
    if (this._cachedMemory && (currentNow - this._cachedMemoryAt) < this._memoryCacheMs) {
      return this._cachedMemory;
    }
    if (this._memoryPromise) return this._memoryPromise;

    const run = (async () => {
      try {
        const mem = await this._readMemory();
        if (mem && Number.isFinite(mem.total) && mem.total > 0) {
          this._cachedMemory = mem;
          this._cachedMemoryAt = currentNow;
          return mem;
        }
      } catch {
        // Fallback below when system memory reader fails.
      }
      const total = os.totalmem();
      const used = Math.max(0, total - os.freemem());
      const fallback = { total, used, cached: null, availablePercent: null, metric: 'fallback' };
      this._cachedMemory = fallback;
      this._cachedMemoryAt = currentNow;
      return fallback;
    })().finally(() => {
      if (this._memoryPromise === run) this._memoryPromise = null;
    });

    this._memoryPromise = run;
    return run;
  }

  _hasSignificantChange(prev, next, currentNow) {
    if (!prev) return true;
    if ((currentNow - this._lastBroadcastAt) >= this._keepaliveMs) return true;
    if (prev.available !== next.available) return true;
    if (prev.serverInstance !== next.serverInstance) return true;
    if ((prev.reason || '') !== (next.reason || '')) return true;
    if (!next.available) return false;
    if (!prev.host || !next.host) return true;

    if (Math.abs(next.host.cpu - prev.host.cpu) >= DELTA_CPU_THRESHOLD) return true;
    if (Math.abs(next.host.memUsedMB - prev.host.memUsedMB) >= DELTA_MEM_MB_THRESHOLD) return true;
    if (hostCpuTone(next.host.cpu) !== hostCpuTone(prev.host.cpu)) return true;
    if (hostMemTone(next.host.memPct) !== hostMemTone(prev.host.memPct)) return true;

    const prevTotalMB = prev.host.memTotalMB;
    const nextTotalMB = next.host.memTotalMB;
    if (mapsDifferOrExceedDelta(prev.windows, next.windows, (pw, nw) => (
      windowCpuTone(nw.cpu) !== windowCpuTone(pw.cpu)
      || windowMemTone(nw.memMB, nextTotalMB) !== windowMemTone(pw.memMB, prevTotalMB)
    ))) {
      return true;
    }

    if (mapsDifferOrExceedDelta(prev.panes, next.panes, (pp, np) => (
      paneCpuTone(np.cpu) !== paneCpuTone(pp.cpu)
      || paneMemTone(np.memMB) !== paneMemTone(pp.memMB)
    ))) {
      return true;
    }

    return false;
  }

  async _hydrateTopCmdlines(snapshot, attribution) {
    if (!this._populateCmdlines || !snapshot?.byPid) return;
    const pids = new Set();
    for (const paneStats of attribution.panesById.values()) {
      for (const proc of paneStats.topProcs) {
        const snapProc = snapshot.byPid.get(proc.pid);
        if (snapProc && !snapProc.cmdline) pids.add(proc.pid);
      }
    }
    if (pids.size === 0) return;
    await this._populateCmdlines(snapshot, pids);
    for (const paneStats of attribution.panesById.values()) {
      for (const proc of paneStats.topProcs) {
        const cmdline = snapshot.byPid.get(proc.pid)?.cmdline;
        if (cmdline) proc.cmd = String(cmdline).trim().slice(0, 120);
      }
    }
  }

  _commitFrame(frame, currentNow) {
    const changed = this._hasSignificantChange(this._lastBroadcastFrame, frame, currentNow);
    const serialized = JSON.stringify({ type: 'perf-telemetry', data: frame });
    this._latestFrame = frame;
    this._latestSerialized = serialized;
    if (changed) {
      this._lastBroadcastFrame = frame;
      this._lastBroadcastAt = currentNow;
    }
    return { frame, changed, serialized };
  }

  /** Compute quantized telemetry frame from StatusMonitor's tmux sessions & process snapshot. */
  async updateFromMonitor({
    sessions = [],
    processSnapshot = null,
    snapshotAttempted = false,
    serverInstance = '',
    serverPid = '',
    now,
  } = {}) {
    const currentNow = Number.isFinite(now) ? now : this._now();
    let snapshot = processSnapshot;
    if (!snapshot) {
      if (snapshotAttempted) return null;
      try {
        snapshot = await this._loadSnapshot();
      } catch {
        return null;
      }
    }
    if (!snapshot) return null;

    // Cold scan failure (empty byPid + stale) must never blank a prior valid frame or emit bogus 0s.
    if (snapshot.available !== false && snapshot.stale === true && (!(snapshot.byPid instanceof Map) || snapshot.byPid.size === 0)) {
      return null;
    }

    const panes = extractPanesFromSessions(sessions);
    const instanceStr = String(serverInstance || '');
    const pidStr = String(serverPid || '');

    if (snapshot.available === false) {
      const reason = snapshot.reason || 'unsupported_platform';
      const emptyAttr = attributeProcesses({ panes, snapshot, platform: this._platform });
      this._latestSnapshot = snapshot;
      this._latestAttribution = {
        at: currentNow,
        sampledAt: snapshot.sampledAt ?? currentNow,
        serverInstance: instanceStr,
        serverPid: pidStr,
        cpuCount: Math.max(1, Number(snapshot.cpuCount) || this._cpuCount),
        available: false,
        systemMemory: null,
        systemCpuPercent: null,
        ...emptyAttr,
      };
      return this._commitFrame({
        available: false,
        reason,
        ts: currentNow,
        serverInstance: instanceStr,
        host: null,
        windows: {},
        panes: {},
      }, currentNow);
    }

    const systemMemory = await this._getMemory(currentNow);
    const memTotalBytes = Number.isFinite(systemMemory?.total) && systemMemory.total > 0
      ? systemMemory.total
      : os.totalmem();
    const cpuCount = Math.max(1, Number(snapshot.cpuCount) || this._cpuCount);

    const attribution = attributeProcesses({
      panes,
      snapshot,
      orphanCache: this._orphanCache,
      tmuxServerPid: pidStr || null,
      platform: this._platform,
      memTotalBytes,
    });

    await this._hydrateTopCmdlines(snapshot, attribution);

    let tmuxCpuRaw = 0;
    let tmuxMemBytes = 0;
    const windows = {};
    for (const [windowId, win] of attribution.windowsById) {
      tmuxCpuRaw += win.cpuPercent;
      tmuxMemBytes += win.memBytes;
      windows[windowId] = {
        sessionId: win.sessionId,
        sessionName: win.sessionName,
        windowIndex: win.windowIndex,
        windowName: win.windowName,
        cpu: roundCpu(win.cpuPercent),
        memMB: roundMemMB(win.memBytes),
        procs: win.procCount,
      };
    }

    const panesWire = {};
    for (const [paneId, pane] of attribution.panesById) {
      panesWire[paneId] = {
        cpu: roundCpu(pane.cpuPercent),
        memMB: roundMemMB(pane.memBytes),
        procs: pane.procCount,
        orphanCount: pane.orphanCount,
        top: pane.topProcs.map((p) => ({
          pid: p.pid,
          comm: p.comm,
          cmd: p.cmd,
          cpu: roundCpu(p.cpuPercent),
          memMB: roundMemMB(p.memBytes),
          tier: p.tier,
        })),
      };
    }

    const rawHostCpu = this._sampleCpu('perf-telemetry');
    const hostCpuRaw = Number.isFinite(rawHostCpu)
      ? Math.min(100, Math.max(0, rawHostCpu))
      : Math.min(100, Math.max(0, (tmuxCpuRaw + attribution.external.cpuPercent) / cpuCount));
    const memUsedBytes = Number.isFinite(systemMemory?.used) ? Math.max(0, systemMemory.used) : 0;

    const frame = {
      available: true,
      ts: currentNow,
      serverInstance: instanceStr,
      host: {
        cpu: roundCpu(hostCpuRaw),
        memUsedMB: roundMemMB(memUsedBytes),
        memTotalMB: roundMemMB(memTotalBytes),
        memPct: memTotalBytes > 0 ? roundCpu((memUsedBytes / memTotalBytes) * 100) : 0,
        load1: roundTwoDecimals(this._loadAvg()[0]),
        cpuCount,
        tmuxCpu: roundCpu(tmuxCpuRaw),
        tmuxMemMB: roundMemMB(tmuxMemBytes),
        extCpu: roundCpu(attribution.external.cpuPercent),
        extMemMB: roundMemMB(attribution.external.memBytes),
        uptime: Math.trunc(Math.max(0, Number(this._uptime()) || 0)),
      },
      windows,
      panes: panesWire,
    };

    this._latestSnapshot = snapshot;
    this._latestAttribution = {
      at: currentNow,
      sampledAt: snapshot.sampledAt ?? currentNow,
      serverInstance: instanceStr,
      serverPid: pidStr,
      cpuCount,
      available: true,
      systemMemory,
      systemCpuPercent: Number.isFinite(rawHostCpu) ? rawHostCpu : null,
      ...attribution,
    };

    return this._commitFrame(frame, currentNow);
  }

  /** Return all attributed processes for a pane, reusing fresh cached attribution or falling back to direct sampling. */
  async getPaneProcesses(paneId, { panes: overridePanes } = {}) {
    if (!paneId) return null;
    const currentNow = this._now();
    const cached = this._latestAttribution;

    if (cached && (currentNow - cached.at) < SHARED_ATTRIBUTION_TTL_MS) {
      const paneStats = cached.panesById.get(paneId);
      if (!paneStats) return null;
      const snapshot = this._latestSnapshot;
      if (this._populateCmdlines && snapshot && paneStats.pids.length > 0) {
        await this._populateCmdlines(snapshot, paneStats.pids);
      }
      return {
        pane: summarizePaneForDrilldown(paneStats),
        procs: paneStats.procs.map((p) => formatDrilldownProc(p, snapshot)),
      };
    }

    const tmuxInfo = Array.isArray(overridePanes)
      ? { serverPid: '', panes: overridePanes }
      : await this._loadPanes();
    const paneList = tmuxInfo.panes || [];
    if (!paneList.some((p) => p.paneId === paneId)) return null;

    const snapshot = await this._loadSnapshot();
    const systemMemory = snapshot?.available ? await this._getMemory(currentNow) : null;
    const attribution = attributeProcesses({
      panes: paneList,
      snapshot,
      orphanCache: this._orphanCache,
      tmuxServerPid: tmuxInfo.serverPid || null,
      platform: this._platform,
      memTotalBytes: systemMemory?.total || null,
    });
    const paneStats = attribution.panesById.get(paneId);
    if (!paneStats) return null;
    if (this._populateCmdlines && snapshot?.available && paneStats.pids.length > 0) {
      await this._populateCmdlines(snapshot, paneStats.pids);
    }
    return {
      pane: summarizePaneForDrilldown(paneStats),
      procs: paneStats.procs.map((p) => formatDrilldownProc(p, snapshot)),
    };
  }

  /**
   * Return attributed processes for a tmux window from fresh cached attribution.
   * Returns `undefined` when stale/missing, `null` when window is absent, or `{ window, procs }`.
   */
  async getFreshWindowProcesses(session, windowIndex) {
    const cached = this.getFreshAttribution();
    if (!cached) return undefined;

    const requestedIndex = Number(windowIndex);
    const win = Array.from(cached.windowsById.values()).find(
      (w) => (w.sessionName === session || w.sessionId === session) && Number(w.windowIndex) === requestedIndex,
    );
    if (!win) return null;

    const pids = [];
    const seenPids = new Set();
    const rawProcs = [];
    for (const paneKey of win.paneIds) {
      const paneStats = cached.panesById.get(paneKey);
      if (!paneStats) continue;
      for (const p of paneStats.procs) {
        if (seenPids.has(p.pid)) continue;
        seenPids.add(p.pid);
        pids.push(p.pid);
        rawProcs.push({ proc: p, paneId: paneStats.paneId });
      }
    }

    const snapshot = this._latestSnapshot;
    if (this._populateCmdlines && snapshot && pids.length > 0) {
      await this._populateCmdlines(snapshot, pids);
    }

    const procs = rawProcs
      .map(({ proc, paneId }) => ({ ...formatDrilldownProc(proc, snapshot), paneId }))
      .sort((a, b) => b.cpuPercent - a.cpuPercent || b.memBytes - a.memBytes);

    return {
      window: {
        session,
        windowIndex: String(windowIndex),
        windowName: win.windowName,
        windowId: win.windowId,
      },
      procs,
    };
  }
}
