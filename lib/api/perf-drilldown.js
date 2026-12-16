import { Router } from 'express';
import * as tmux from '../tmux.js';
import * as procStats from '../process-stats.js';
import { loadProcessSnapshot } from '../process-snapshot.js';
import { populateLinuxCmdlines } from '../proc-stats.js';
import { OrphanEnvCache, attributeProcesses } from '../perf-attribution.js';
import {
  collectTmuxPanes,
  formatDrilldownProc,
  summarizePaneForDrilldown,
} from '../perf-telemetry.js';

let _sharedTelemetry = null;
let _fallbackOrphanCache = null;

export function setSharedTelemetry(service) {
  _sharedTelemetry = service || null;
  return () => {
    if (_sharedTelemetry === service) _sharedTelemetry = null;
  };
}

async function collectPaneDrilldownFallback(paneId) {
  const { serverPid, panes } = await collectTmuxPanes(tmux);
  if (!panes.some((p) => p.paneId === paneId)) return null;

  const snapshot = await loadProcessSnapshot();
  if (!_fallbackOrphanCache) _fallbackOrphanCache = new OrphanEnvCache();

  const attribution = attributeProcesses({
    panes,
    snapshot,
    orphanCache: _fallbackOrphanCache,
    tmuxServerPid: serverPid || null,
  });
  const paneStats = attribution.panesById.get(paneId);
  if (!paneStats) return null;

  if (process.platform === 'linux' && snapshot?.available && paneStats.pids.length > 0) {
    await populateLinuxCmdlines(snapshot, paneStats.pids);
  }
  return {
    pane: summarizePaneForDrilldown(paneStats),
    procs: paneStats.procs.map((p) => formatDrilldownProc(p, snapshot)),
  };
}

const router = Router();

router.get('/', async (req, res) => {
  try {
    const { session, windowIndex, comm, paneId } = req.query;

    if (!comm && !paneId && !(session && windowIndex != null)) {
      return res.status(400).json({
        success: false, data: null,
        error: 'require paneId, session+windowIndex, or comm',
      });
    }

    if (comm) {
      // External (non-tmux) comm group — out of scope for v1
      return res.status(501).json({
        success: false, data: null,
        error: 'comm-group drilldown not yet implemented',
      });
    }

    if (paneId) {
      const targetPaneId = String(paneId).trim();
      const result = _sharedTelemetry
        ? await _sharedTelemetry.getPaneProcesses(targetPaneId)
        : await collectPaneDrilldownFallback(targetPaneId);
      if (!result) {
        return res.status(404).json({
          success: false, data: null,
          error: `pane ${targetPaneId} not found`,
        });
      }
      return res.json({
        success: true,
        data: result,
        error: null,
      });
    }

    const sharedWindow = _sharedTelemetry?.getFreshWindowProcesses
      ? await _sharedTelemetry.getFreshWindowProcesses(session, windowIndex)
      : undefined;
    if (sharedWindow !== undefined) {
      if (!sharedWindow) {
        return res.status(404).json({
          success: false, data: null,
          error: `window ${session}:${windowIndex} not found`,
        });
      }
      return res.json({
        success: true,
        data: sharedWindow,
        error: null,
      });
    }

    // Fallback: direct legacy collection when shared telemetry is unset or stale.
    const panes = await tmux.listPaneCommands(session);
    const requestedIndex = Number(windowIndex);
    const roots = panes
      .filter((p) => Number(p.windowIndex) === requestedIndex && p.pid)
      .map((p) => p.pid);
    if (roots.length === 0) {
      return res.status(404).json({
        success: false, data: null,
        error: `window ${session}:${windowIndex} not found`,
      });
    }

    const windows = await tmux.listWindows(session);
    const windowName = (windows.find((w) => Number(w.index) === requestedIndex) || {}).name || String(windowIndex);

    // Collect all descendant PIDs across pane roots
    const allPids = new Set();
    for (const r of roots) {
      const pids = await procStats.collectPids(r);
      pids.forEach((p) => allPids.add(p));
    }

    const details = await Promise.all(Array.from(allPids).map((p) => procStats.samplePidDetail(p, 'drilldown')));
    const procs = details.filter(Boolean).sort((a, b) => b.cpuPercent - a.cpuPercent);

    res.json({
      success: true,
      data: {
        window: { session, windowIndex: String(windowIndex), windowName },
        procs,
      },
      error: null,
    });
  } catch (err) {
    res.status(500).json({ success: false, data: null, error: err.message });
  }
});

export default router;
