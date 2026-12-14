// `ctx.macosPermissions`: inspects macOS Full Disk Access, helper-bundle TCC attribution,
// watches live TCC consent prompts, and exposes /api/macos-permissions for settings & nudges.
import { Router } from 'express';
import { requireSameOrigin } from '../../lib/api/same-origin.js';
import { AppError, ErrorCode, handle } from '../../lib/servers/errors.js';
import {
  buildMacosPermissionsMatrix,
  inspectLiveTmuxAttribution,
  openPrivacySettings,
  probeFullDiskAccess,
  probeTmuxFullDiskAccess,
  probeTmuxGuiSession,
  probeTmuxRuntimePermissions,
  requestTmuxPermission,
  resolveInstalledAppPathAsync,
  resolveInstalledTmuxPath,
  revealInFinder,
} from '../../lib/macos-permissions/probe.js';
import { MacosTccPromptWatch, TccPromptStore } from '../../lib/macos-permissions/tcc-prompt-watch.js';
import { TMUX_BIN } from '../../lib/msys.js';
import { REPO_ROOT } from '../../lib/paths.js';
import { isPrivateServer } from '../../lib/tmux-server.js';

export const name = 'macos-permissions';

export const inject = ['http', 'launch', 'tmux'];

export const TCC_NUDGE_MAX_AGE_MS = 30 * 60 * 1000;
export const STATUS_CACHE_TTL_MS = 5000;

export function createMacosPermissionsRouter({
  platform = process.platform,
  tmux,
  runtimePath = null,
  projectDir = REPO_ROOT,
  store,
  onDismiss,
  probeFda = probeFullDiskAccess,
  probeTmuxFda = probeTmuxFullDiskAccess,
  probeRuntimePermissions = probeTmuxRuntimePermissions,
  probeGuiSession = probeTmuxGuiSession,
  inspectAttribution = inspectLiveTmuxAttribution,
  requestPermission = requestTmuxPermission,
  openSettings = openPrivacySettings,
  reveal = revealInFinder,
  panelProcessPath = process.execPath,
  now = () => Date.now(),
  nudgeMaxAgeMs = TCC_NUDGE_MAX_AGE_MS,
  cacheTtlMs = STATUS_CACHE_TTL_MS,
} = {}) {
  const router = Router();
  router.use(requireSameOrigin);

  const tmuxRun = tmux?.run ? (args, opts) => tmux.run(args, opts) : null;
  let cachedProbes = null;
  let cachedAt = 0;
  let inFlightProbes = null;
  let cacheGeneration = 0;

  const invalidateProbeCache = () => {
    cacheGeneration += 1;
    cachedProbes = null;
    cachedAt = 0;
    inFlightProbes = null;
  };

  async function runProbes(forceRefresh = false) {
    const currentNow = now();
    const cacheFresh = !forceRefresh
      && cacheTtlMs > 0
      && cachedProbes !== null
      && currentNow >= cachedAt
      && (currentNow - cachedAt) < cacheTtlMs;
    if (cacheFresh) return cachedProbes;

    if (!forceRefresh && inFlightProbes) {
      return inFlightProbes;
    }

    const gen = cacheGeneration;
    const pending = (async () => {
      const [panelFda, tmuxFda, runtimePermissions, guiSession, attribution] = await Promise.all([
        probeFda({ platform }),
        probeTmuxFda({ platform, tmuxRun }),
        probeRuntimePermissions({ platform, tmuxRun }),
        probeGuiSession({ platform, tmuxRun }),
        inspectAttribution({ platform, tmuxBin: TMUX_BIN, runtimePath, tmuxRun, projectDir }),
      ]);
      const permissions = buildMacosPermissionsMatrix({
        platform,
        panelFda,
        tmuxFda,
        runtimePermissions,
      });
      const appPath = attribution.app?.path || await resolveInstalledAppPathAsync();
      const tmuxInstalledPath = attribution.installed?.path || resolveInstalledTmuxPath({ tmuxBin: TMUX_BIN, runtimePath });
      const bundle = {
        panelFda,
        tmuxFda,
        permissions,
        guiSession,
        attribution,
        appPath,
        tmuxInstalledPath,
      };
      if (gen === cacheGeneration) {
        cachedProbes = bundle;
        cachedAt = now();
      }
      return bundle;
    })().finally(() => {
      if (inFlightProbes === pending) inFlightProbes = null;
    });
    inFlightProbes = pending;
    return pending;
  }

  router.get('/status', handle(async (req) => {
    if (platform !== 'darwin') {
      return {
        supported: false,
        platform,
        panelFda: 'unsupported',
        tmuxFda: 'unsupported',
        panelProcessPath: null,
        permissions: buildMacosPermissionsMatrix({ platform }),
        guiSession: { supported: false, state: 'unsupported', panelManager: null, tmuxManager: null, detail: null },
        attribution: { supported: false, state: 'unsupported', livePid: null },
        appPath: null,
        tmuxInstalledPath: null,
        tccPrompt: {
          promptCount: 0,
          lastService: null,
          lastResponsible: null,
          lastAt: null,
          dismissed: false,
          acknowledgedAt: null,
          nudgePending: false,
        },
      };
    }

    const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    const {
      panelFda,
      tmuxFda,
      permissions,
      guiSession,
      attribution,
      appPath,
      tmuxInstalledPath,
    } = await runProbes(forceRefresh);

    const promptState = store ? store.snapshot() : {
      promptCount: 0,
      lastService: null,
      lastResponsible: null,
      lastAt: null,
      dismissed: false,
      acknowledgedAt: null,
    };
    const currentNow = now();
    const promptAgeOk = typeof promptState.lastAt === 'number'
      && (currentNow - promptState.lastAt) >= 0
      && (currentNow - promptState.lastAt) <= nudgeMaxAgeMs;
    const unacknowledged = !promptState.acknowledgedAt
      || (typeof promptState.lastAt === 'number' && promptState.lastAt > promptState.acknowledgedAt);
    const supersededLegacyPrompt = attribution?.state === 'unified'
      && typeof promptState.lastResponsible === 'string'
      && /^\.tmux\.new\.\d+/.test(promptState.lastResponsible);
    const fdaSatisfied = tmuxFda === 'granted' || (tmuxFda === 'not_running' && panelFda === 'granted');
    const nudgePending = !promptState.dismissed
      && promptState.promptCount > 0
      && promptAgeOk
      && unacknowledged
      && !supersededLegacyPrompt
      && !fdaSatisfied;

    return {
      supported: true,
      platform,
      panelFda,
      tmuxFda,
      panelProcessPath,
      permissions,
      guiSession,
      attribution,
      appPath,
      tmuxInstalledPath,
      tccPrompt: {
        ...promptState,
        nudgePending,
      },
    };
  }));

  router.post('/request', handle(async (req) => {
    const id = String(req.body?.id || '').trim();
    const target = req.body?.target ? String(req.body.target).trim() : 'finder';
    const result = await requestPermission(id, { platform, tmuxRun, target });
    invalidateProbeCache();
    if (result?.fallbackOpenSettings) {
      await openSettings(id, { platform });
    }
    return result;
  }));

  router.post('/open-settings', handle(async (req) => {
    const id = String(req.body?.id || 'full-disk-access').trim();
    return openSettings(id, { platform });
  }));

  router.post('/reveal', handle(async (req) => {
    const target = String(req.body?.target || 'app').trim();
    if (target === 'app') {
      const appPath = await resolveInstalledAppPathAsync();
      if (!appPath) throw new AppError(ErrorCode.NOT_FOUND, 'Anymux.app not found on this Mac');
      return reveal(appPath, { platform });
    }
    if (target === 'tmux') {
      const tmuxPath = resolveInstalledTmuxPath({ tmuxBin: TMUX_BIN, runtimePath });
      if (!tmuxPath) throw new AppError(ErrorCode.NOT_FOUND, 'Managed tmux binary not found');
      return reveal(tmuxPath, { platform });
    }
    throw new AppError(ErrorCode.VALIDATION_ERROR, `Unsupported reveal target: ${target}`);
  }));

  router.post('/acknowledge-nudge', handle(async () => {
    const currentNow = now();
    return store ? await store.acknowledge(currentNow) : { acknowledgedAt: currentNow };
  }));

  router.post('/dismiss-nudge', handle(async () => {
    const next = store ? await store.dismiss(now()) : { dismissed: true };
    onDismiss?.();
    return next;
  }));

  return router;
}

export async function apply(ctx) {
  const store = TccPromptStore.forConfigDir(ctx.launch.configDir);
  await store.load();

  let watch = null;
  let watchTimer = null;

  const stopWatch = () => {
    if (watchTimer) {
      clearTimeout(watchTimer);
      watchTimer = null;
    }
    watch?.stop();
    watch = null;
  };

  ctx.http.mount('/api/macos-permissions', createMacosPermissionsRouter({
    tmux: ctx.tmux,
    runtimePath: ctx.launch.runtimePath,
    projectDir: REPO_ROOT,
    store,
    onDismiss: stopWatch,
  }));

  ctx.effect(() => () => stopWatch(), 'macosPermissions.tccWatch');

  if (process.platform === 'darwin' && !isPrivateServer() && !store.snapshot().dismissed) {
    watchTimer = setTimeout(() => {
      watchTimer = null;
      watch = new MacosTccPromptWatch({
        onPrompt: (event) => {
          store.recordPrompt(event).catch(() => {});
        },
      });
      watch.start();
    }, 5000);
    watchTimer.unref?.();
  }

  ctx.inject(['ui'], (innerCtx) => innerCtx.ui.contribute(new URL('./client/page.json', import.meta.url)));
}
