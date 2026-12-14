import express from 'express';
import { handle } from '../../lib/servers/errors.js';
import { listListeningPorts } from '../../lib/ports/listeners.js';
import { buildProcessTree, filterPortsForPid, getDescendantPids } from '../../lib/ports.js';
import { extractAdvertisedUrls } from '../../lib/ports/advertised-urls.js';

export const name = 'ports';

export const inject = ['http', 'workspace'];

export const PORTS_CACHE_TTL_MS = 2_000;

export function createPortsRouter({
  workspace,
  listPorts = listListeningPorts,
  getProcessTree = buildProcessTree,
  cacheTtlMs = PORTS_CACHE_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const router = express.Router();
  let cached = null;
  let cachedAt = 0;
  let inFlight = null;
  let gen = 0;

  async function computePortsSnapshot() {
    const [listeners, tree, procTree] = await Promise.all([
      listPorts(),
      workspace?.getWorkspace?.().catch(() => null) ?? null,
      getProcessTree(),
    ]);
    const byPane = {};
    for (const session of tree?.sessions || []) {
      for (const win of session.windows || []) {
        for (const pane of win.panes || []) {
          const pid = Number(pane.pid);
          if (!Number.isFinite(pid) || pid <= 0) continue;
          const desc = getDescendantPids(pid, procTree);
          const ports = filterPortsForPid(listeners, pid, desc);
          if (ports.length) {
            byPane[pane.id] = {
              sessionId: session.id,
              sessionName: session.name,
              windowId: win.id,
              windowName: win.name,
              command: pane.command || '',
              ports,
            };
          }
        }
      }
    }
    return { listeners, byPane };
  }

  router.get('/', handle(async (req) => {
    const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    const currentNow = now();
    if (
      !forceRefresh
      && cacheTtlMs > 0
      && cached !== null
      && currentNow >= cachedAt
      && (currentNow - cachedAt) < cacheTtlMs
    ) {
      return cached;
    }
    if (!forceRefresh && inFlight) {
      return inFlight;
    }
    const myGen = ++gen;
    const pending = computePortsSnapshot()
      .then((snapshot) => {
        if (myGen === gen) {
          cached = snapshot;
          cachedAt = now();
        }
        return snapshot;
      })
      .finally(() => {
        if (inFlight === pending) inFlight = null;
      });
    inFlight = pending;
    return pending;
  }));

  router.post('/extract-urls', handle(async (req) => ({
    urls: extractAdvertisedUrls(String(req.body?.text || '')),
  })));

  return router;
}

export function apply(ctx) {
  ctx.http.mount('/api/ports', createPortsRouter({ workspace: ctx.workspace }));
  ctx.inject(['ui'], (innerCtx) => innerCtx.ui.contribute(new URL('./client/page.json', import.meta.url)));
}
