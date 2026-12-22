// Per-window resource stats: aggregates CPU/MEM/IO across each window's pane process trees.

import { Router } from 'express';
import os from 'node:os';
import * as tmux from '../tmux.js';
import * as procStats from '../process-stats.js';
import { loadProcessSnapshot } from '../process-snapshot.js';
import { OrphanEnvCache, attributeProcesses } from '../perf-attribution.js';
import { SHARED_ATTRIBUTION_TTL_MS, collectTmuxPanes } from '../perf-telemetry.js';
import {
  platformCapabilities,
  readDiskStats,
  readSystemDiskIo,
  readSystemMemory,
  readSystemSwap,
  sampleSystemCpuPercent,
} from '../platform-system-stats.js';

const SNAPSHOT_CACHE_MS = 1_750;

let _cachedSnapshot = null;
let _cachedAt = 0;
let _cachedIncludesDiskAndSwap = false;
let _samplePromise = null;
let _samplePromiseIncludesDiskAndSwap = false;
let _sharedTelemetry = null;
let _fallbackOrphanCache = null;

export function setSharedTelemetry(service) {
  _sharedTelemetry = service || null;
  return () => {
    if (_sharedTelemetry === service) _sharedTelemetry = null;
  };
}

async function resolveAttribution() {
  let latest = null;
  if (_sharedTelemetry) {
    if (typeof _sharedTelemetry.getFreshAttribution === 'function') {
      latest = _sharedTelemetry.getFreshAttribution(SHARED_ATTRIBUTION_TTL_MS);
    } else {
      const candidate = _sharedTelemetry.getLatestAttribution?.();
      if (candidate && (Date.now() - candidate.at) < SHARED_ATTRIBUTION_TTL_MS) {
        latest = candidate;
      }
    }
  }
  if (latest) {
    const systemMemory = latest.systemMemory || await readSystemMemory();
    return {
      windowsById: latest.windowsById,
      panesById: latest.panesById,
      externalAll: latest.external?.byComm || [],
      cpuCount: latest.cpuCount || procStats.cpuCount,
      systemMemory,
      statOnly: true,
    };
  }

  const hasProcessStats = Boolean(platformCapabilities.processStats);
  const [{ serverPid, panes }, systemMemory, snapshot] = await Promise.all([
    collectTmuxPanes(tmux),
    readSystemMemory(),
    hasProcessStats
      ? loadProcessSnapshot()
      : Promise.resolve({
          available: false,
          reason: 'unsupported_platform',
          sampledAt: Date.now(),
          cpuCount: procStats.cpuCount,
          byPid: new Map(),
          children: new Map(),
        }),
  ]);

  let orphanCache = _sharedTelemetry?.orphanCache || null;
  if (!orphanCache && hasProcessStats) {
    if (!_fallbackOrphanCache) _fallbackOrphanCache = new OrphanEnvCache();
    orphanCache = _fallbackOrphanCache;
  }

  const attribution = attributeProcesses({
    panes,
    snapshot,
    orphanCache,
    tmuxServerPid: serverPid || null,
    memTotalBytes: systemMemory.total,
  });

  return {
    windowsById: attribution.windowsById,
    panesById: attribution.panesById,
    externalAll: attribution.external.byComm,
    cpuCount: snapshot.cpuCount || procStats.cpuCount,
    systemMemory,
    statOnly: true,
  };
}

async function collectWindowStats({ includeDiskAndSwap = true } = {}) {
  const [attr, sysSwap, disks, darwinDiskIo] = await Promise.all([
    resolveAttribution(),
    includeDiskAndSwap ? readSystemSwap() : Promise.resolve({ total: 0, used: 0 }),
    includeDiskAndSwap ? readDiskStats() : Promise.resolve([]),
    readSystemDiskIo(),
  ]);

  const { windowsById, panesById, externalAll, cpuCount, systemMemory } = attr;
  const diskIo = includeDiskAndSwap && platformCapabilities.diskIoPerDevice
    ? await procStats.readDiskIo()
    : new Map();
  disks.forEach((d) => {
    const devName = (d.device || '').replace(/^\/dev\//, '');
    const io = diskIo.get(devName);
    d.readBps = io ? io.readBps : null;
    d.writeBps = io ? io.writeBps : null;
  });

  const windowStats = Array.from(windowsById.values()).map((w) => ({
    windowId: w.windowId,
    session: w.sessionName,
    windowIndex: w.windowIndex,
    windowName: w.windowName,
    cpuPercent: w.cpuPercent,
    memBytes: w.memBytes,
    swapBytes: w.swapBytes,
    ioBps: w.ioBps,
    procCount: w.procCount,
    orphanCount: w.orphanCount,
    paneIds: w.paneIds,
  }));

  const panes = {};
  for (const p of panesById.values()) {
    panes[p.paneId] = {
      paneId: p.paneId,
      windowId: p.windowId,
      windowIndex: p.windowIndex,
      windowName: p.windowName,
      sessionId: p.sessionId,
      sessionName: p.sessionName,
      command: p.command,
      label: p.label,
      cpuPercent: p.cpuPercent,
      memBytes: p.memBytes,
      swapBytes: p.swapBytes,
      ioBps: p.ioBps,
      procCount: p.procCount,
      orphanCount: p.orphanCount,
      topProcs: p.topProcs,
    };
  }

  const sumCpu = windowStats.reduce((a, w) => a + w.cpuPercent, 0);
  const sumMem = windowStats.reduce((a, w) => a + w.memBytes, 0);
  const sumSwap = windowStats.reduce((a, w) => a + w.swapBytes, 0);
  const sumIo = windowStats.reduce((a, w) => a + w.ioBps, 0);
  const external = externalAll.slice(0, 50);

  procStats.pruneStaleSamples(30_000);

  const perDiskIo = disks.reduce((sum, d) => {
    return sum + (Number(d.readBps) || 0) + (Number(d.writeBps) || 0);
  }, 0);
  const systemDiskIoBps = Number.isFinite(darwinDiskIo)
    ? darwinDiskIo
    : (platformCapabilities.diskIoPerDevice ? perDiskIo : null);
  const capabilities = {
    ...platformCapabilities,
    systemDiskIo: Number.isFinite(systemDiskIoBps),
    ...(attr.statOnly ? { processIo: false, processSwap: false } : {}),
  };

  return {
    capabilities,
    windows: windowStats,
    panes,
    external,
    disks,
    total: {
      windowCpuPercent: sumCpu,
      windowMemBytes: sumMem,
      windowSwapBytes: sumSwap,
      windowIoBps: sumIo,
      systemCpuPercent: sampleSystemCpuPercent('window-stats'),
      systemMemTotal: systemMemory.total,
      systemMemUsed: systemMemory.used,
      systemMemCached: systemMemory.cached,
      systemMemAvailablePercent: systemMemory.availablePercent,
      systemMemoryMetric: systemMemory.metric,
      systemSwapTotal: sysSwap.total,
      systemSwapUsed: sysSwap.used,
      systemDiskIoBps,
      externalGroupCount: externalAll.length,
      cpuCount,
      hostname: os.hostname(),
      uptime: os.uptime(),
      load1: os.loadavg()[0],
    },
  };
}

// The history sampler and the visible panel both poll every two seconds. Share
// one in-flight/recent snapshot so Linux delta counters are not consumed twice
// and Darwin does not run duplicate ps/iostat commands. Callers that do not need
// disk/swap tables (perf-history) pass `{ includeDiskAndSwap: false }` to avoid
// spawning `df`/`sysctl` while still reusing a fresh full snapshot if available.
export async function sampleWindowStats({ includeDiskAndSwap = true } = {}) {
  const now = Date.now();
  const needFull = includeDiskAndSwap !== false;
  if (_cachedSnapshot && now - _cachedAt < SNAPSHOT_CACHE_MS && (!needFull || _cachedIncludesDiskAndSwap)) {
    return _cachedSnapshot;
  }
  if (_samplePromise && (!needFull || _samplePromiseIncludesDiskAndSwap)) {
    return _samplePromise;
  }
  const run = collectWindowStats({ includeDiskAndSwap: needFull })
    .then((snapshot) => {
      if (needFull || !_cachedSnapshot || !_cachedIncludesDiskAndSwap || (Date.now() - _cachedAt) >= SNAPSHOT_CACHE_MS) {
        _cachedSnapshot = snapshot;
        _cachedAt = Date.now();
        _cachedIncludesDiskAndSwap = needFull;
      }
      return snapshot;
    })
    .finally(() => {
      if (_samplePromise === run) {
        _samplePromise = null;
        _samplePromiseIncludesDiskAndSwap = false;
      }
    });
  _samplePromise = run;
  _samplePromiseIncludesDiskAndSwap = needFull;
  return run;
}

export function _resetWindowStatsCacheForTests() {
  _cachedSnapshot = null;
  _cachedAt = 0;
  _cachedIncludesDiskAndSwap = false;
  _samplePromise = null;
  _samplePromiseIncludesDiskAndSwap = false;
  _fallbackOrphanCache?.reset();
  _fallbackOrphanCache = null;
}

const router = Router();

router.get('/', async (_req, res) => {
  try {
    const data = await sampleWindowStats();
    res.json({ success: true, data, error: null });
  } catch (err) {
    res.status(500).json({ success: false, data: null, error: err.message });
  }
});

export default router;
