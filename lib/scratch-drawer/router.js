import { Router } from 'express';
import { AppError, ErrorCode, handle } from '../servers/errors.js';
import { requireSameOrigin } from '../api/same-origin.js';

export const MAX_HUB_STATE_BYTES = 512 * 1024;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readJsonObjectBody(req) {
  if (req.body === undefined) return {};
  if (!isPlainObject(req.body)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Request body must be a JSON object');
  }
  return req.body;
}

/**
 * Hub-only REST router for persistent Scratch Drawer state and 3-tier dictionary lookup (`/api/scratch-hub`).
 */
export function createScratchHubRouter({ store, dict, onChange = null }) {
  const router = Router();
  router.use(requireSameOrigin);

  router.get('/state', handle(() => store.getSnapshot()));

  router.put('/state', handle(async (req) => {
    const patch = readJsonObjectBody(req);
    const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8');
    if (bytes > MAX_HUB_STATE_BYTES) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Scratch state payload exceeds 512 KiB limit', { status: 413 });
    }
    const result = await store.applyPatch(patch);
    if (result.changed && typeof onChange === 'function') {
      onChange({ type: 'scratch-drawer-changed', revision: result.revision });
    }
    return result;
  }));

  router.get('/dict', handle((req) => dict.lookup(req.query.q)));

  router.get('/dict/config', handle(() => dict.getPublicConfig()));

  router.put('/dict/config', handle((req) => dict.saveConfig(readJsonObjectBody(req))));

  router.post('/dict/test', handle((req) => {
    const body = readJsonObjectBody(req);
    const word = body.word ?? body.q ?? req.query?.q;
    return dict.testProvider(word);
  }));

  return router;
}

/**
 * Node-scoped REST router for the lazy `_anymux-internal/_scratch` shell and pane capture (`/api/scratch-drawer`).
 */
export function createScratchNodeRouter({ shell }) {
  const router = Router();
  router.use(requireSameOrigin);

  router.post('/shell', handle((req) => {
    const body = readJsonObjectBody(req);
    return shell.ensureShell({ cwdPaneId: body.cwdPaneId });
  }));

  router.post('/shell/cwd', handle((req) => {
    const body = readJsonObjectBody(req);
    return shell.syncCwd({ targetPaneId: body.targetPaneId });
  }));

  router.post('/shell/run', handle((req) => {
    const body = readJsonObjectBody(req);
    return shell.runCommand({
      command: body.command,
      cwdPaneId: body.cwdPaneId,
      followCwd: Boolean(body.followCwd),
    });
  }));

  router.post('/shell/reset', handle((req) => {
    const body = readJsonObjectBody(req);
    return shell.resetShell({ cwdPaneId: body.cwdPaneId });
  }));

  router.get('/pane-capture', handle((req) => {
    const rawLines = req.query.lines;
    if (rawLines !== undefined && rawLines !== '' && (typeof rawLines !== 'string' || !rawLines.trim())) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'lines must be a finite number');
    }
    return shell.capturePaneTail({
      paneId: req.query.paneId,
      lines: rawLines,
    });
  }));

  return router;
}
