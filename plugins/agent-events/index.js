// `ctx.agentEvents`: what agent hooks report (/api/agent-events, written by
// scripts/agent-event-router.js from Claude, Codex and Qoder hooks): a pane's
// agent stopped, waits for permission or failed (lib/agent-events.js). The
// status monitor uses them for pane state; with the notifications plugin
// loaded they also become notices.

import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AgentEventService, extractTmuxServerPid } from '../../lib/agent-events.js';
import { createAgentEventsRouter } from '../../lib/api/agent-events.js';
import { drainSpoolFile } from '../../lib/agent-hooks/spool.js';
import { resolveHookPaneAttribution } from '../../lib/agent-hooks/pane-resolver.js';
import { canonicalAgentType, isSafeAgentSessionId } from '../../lib/session-protection/catalog.js';

const execFileAsync = promisify(execFile);

export const name = 'agent-events';

export const inject = ['http'];

export const SESSION_PANE_MAP_MAX = 500;

export function pruneSessionPaneMap(sessionPaneMap, livePanes = [], maxEntries = SESSION_PANE_MAP_MAX) {
  if (!(sessionPaneMap instanceof Map)) return;
  if (Array.isArray(livePanes) && livePanes.length > 0) {
    const liveIds = new Set();
    for (const pane of livePanes) {
      if (pane?.paneId) liveIds.add(pane.paneId);
    }
    for (const [sessionId, paneId] of sessionPaneMap) {
      if (!liveIds.has(paneId)) sessionPaneMap.delete(sessionId);
    }
  }
  while (sessionPaneMap.size > maxEntries) {
    const oldest = sessionPaneMap.keys().next().value;
    if (oldest === undefined) break;
    sessionPaneMap.delete(oldest);
  }
}

export function createTmuxEventValidator({ getTmux, now = () => Date.now(), cacheTtlMs = 2000 } = {}) {
  let cachedInstance = null;
  let cachedAt = 0;
  let inFlight = null;
  let generation = 0;

  const refresh = (tmux) => {
    if (!inFlight) {
      const gen = generation;
      const pending = Promise.resolve()
        .then(() => tmux.getServerInstance())
        .catch(() => null)
        .then((instance) => {
          if (gen === generation) {
            cachedInstance = instance;
            cachedAt = now();
          }
          return instance;
        })
        .finally(() => {
          if (inFlight === pending) inFlight = null;
        });
      inFlight = pending;
    }
    return inFlight;
  };

  return {
    invalidate() {
      generation += 1;
      cachedInstance = null;
      cachedAt = 0;
      inFlight = null;
    },
    async validate(body) {
      const incomingPid = extractTmuxServerPid(body);
      const tmux = typeof getTmux === 'function' ? getTmux() : null;
      if (!tmux || typeof tmux.getServerInstance !== 'function') {
        return { ignore: false, patch: null };
      }
      const currentNow = now();
      const cachedPid = cachedInstance ? cachedInstance.split(':')[0] : '';
      const staleCache = !cachedInstance || (currentNow - cachedAt >= cacheTtlMs) || (currentNow < cachedAt);
      const pidMismatch = Boolean(incomingPid && cachedPid && incomingPid !== cachedPid);
      let instance = cachedInstance;
      if (staleCache || pidMismatch) {
        instance = await refresh(tmux);
      }
      const livePid = instance ? instance.split(':')[0] : '';
      if (incomingPid && (!livePid || incomingPid !== livePid)) {
        return { ignore: true, reason: 'tmux_server_mismatch' };
      }
      return { ignore: false, patch: instance ? { serverInstance: instance } : null };
    },
  };
}

export async function syncPaneAgentBinding(tmux, event, boundMap = null) {
  if (!tmux || typeof tmux.run !== 'function' || !event?.paneId || !/^%\d+$/.test(String(event.paneId))) {
    return false;
  }
  const paneId = String(event.paneId);
  if (event.state === 'session_ended' || event.state === 'process_exited') {
    boundMap?.delete(paneId);
    await tmux.run([
      'set-option', '-p', '-u', '-t', paneId, '@anymux_agent_type', ';',
      'set-option', '-p', '-u', '-t', paneId, '@anymux_agent_session',
    ]).catch(() => {});
    return true;
  }
  const agentType = canonicalAgentType(event.agentType || event.source);
  const sessionId = String(event.sessionId || '').trim();
  if (!agentType || !isSafeAgentSessionId(sessionId)) return false;
  const sig = `${agentType}\0${sessionId}`;
  if (boundMap && boundMap.get(paneId) === sig) return false;
  boundMap?.set(paneId, sig);
  try {
    await tmux.run([
      'set-option', '-p', '-t', paneId, '@anymux_agent_type', agentType, ';',
      'set-option', '-p', '-t', paneId, '@anymux_agent_session', sessionId,
    ]);
    return true;
  } catch {
    boundMap?.delete(paneId);
    return false;
  }
}

export async function inspectDirtyWorktree(cwd, exec = execFileAsync) {
  if (!cwd) return null;
  try {
    const { stdout: rootOut } = await exec('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 2000 });
    const repoRoot = String(rootOut || '').trim();
    if (!repoRoot) return null;
    const { stdout: statusOut } = await exec('git', ['-C', repoRoot, 'status', '--porcelain'], { timeout: 2000 });
    const lines = String(statusOut || '').trim().split('\n').filter(Boolean);
    if (!lines.length) return null;
    return { repoRoot, dirtyCount: lines.length };
  } catch {
    return null;
  }
}

export function apply(ctx, options = {}) {
  const service = new AgentEventService();
  const inspectWorktree = options.inspectDirtyWorktree || inspectDirtyWorktree;
  let activeTmux = options.tmux || null;
  let dockStore = null;
  let workspaceService = null;
  let statusMonitor = null;
  const boundPaneAgents = new Map();
  const sessionPaneMap = new Map();
  const validator = createTmuxEventValidator({ getTmux: () => activeTmux });
  const validateWithPaneAttribution = async (body) => {
    const check = await validator.validate(body);
    if (check?.ignore) return check;
    const livePanes = statusMonitor?.getLivePaneDescriptors?.() || [];
    const attrPatch = livePanes.length ? resolveHookPaneAttribution(body, livePanes, sessionPaneMap) : null;
    pruneSessionPaneMap(sessionPaneMap, livePanes);
    if (livePanes.length > 0 && boundPaneAgents.size > 0) {
      const liveIds = new Set(livePanes.map((p) => p?.paneId).filter(Boolean));
      for (const paneId of boundPaneAgents.keys()) {
        if (!liveIds.has(paneId)) boundPaneAgents.delete(paneId);
      }
    }
    if (!attrPatch) return check;
    return {
      ignore: false,
      patch: { ...(check?.patch || {}), ...attrPatch },
    };
  };
  ctx.inject(['dock'], (innerCtx) => {
    dockStore = innerCtx.dock;
    innerCtx.effect(() => () => {
      if (dockStore === innerCtx.dock) dockStore = null;
    }, 'agent-events.dock');
  });
  ctx.inject(['status'], (innerCtx) => {
    statusMonitor = innerCtx.status;
    innerCtx.effect(() => () => {
      if (statusMonitor === innerCtx.status) statusMonitor = null;
    }, 'agent-events.status');
  });
  ctx.inject(['workspace'], (innerCtx) => {
    workspaceService = innerCtx.workspace;
    innerCtx.effect(() => () => {
      if (workspaceService === innerCtx.workspace) workspaceService = null;
    }, 'agent-events.workspace');
  });
  ctx.inject(['tmux'], (innerCtx) => {
    activeTmux = innerCtx.tmux;
    validator.invalidate();
    innerCtx.effect(() => () => {
      if (activeTmux === innerCtx.tmux) {
        activeTmux = null;
        validator.invalidate();
      }
    }, 'agent-events.tmux');
  });
  ctx.inject(['notifications'], (ctx) => {
    service.notificationStore = ctx.notifications;
    ctx.effect(() => () => {
      if (service.notificationStore === ctx.notifications) service.notificationStore = null;
    }, 'agent-events.notices');
  });
  ctx.inject(['launch'], (innerCtx) => {
    const spoolPath = join(innerCtx.launch.configDir, 'agent-hook-spool.jsonl');
    let disposed = false;
    innerCtx.effect(() => () => { disposed = true; }, 'agent-events.spool');
    void drainSpoolFile(spoolPath, async (record) => {
      if (disposed) return;
      const check = await validateWithPaneAttribution(record).catch(() => ({ ignore: false, patch: null }));
      if (disposed || check?.ignore) return;
      const merged = check?.patch ? { ...record, ...check.patch } : record;
      const result = service.ingest(merged, { notify: false, isReplay: true });
      if (result?.event && !result.duplicate) {
        syncPaneAgentBinding(activeTmux, result.event, boundPaneAgents).catch(() => {});
        ctx.emit('status/agent-state', result.event);
      }
    }).catch(() => {});
  });
  ctx.on?.('status/tmux-restarted', () => {
    boundPaneAgents.clear();
    sessionPaneMap.clear();
    validator.invalidate();
  });
  ctx.http.mount('/api/agent-events', createAgentEventsRouter(service, {
    onNotifications: (notifications) => ctx.emit('status/notifications', notifications),
    validateEvent: (body) => validateWithPaneAttribution(body),
    onEvent: async (result, rawPayload) => {
      const ev = result?.event;
      if (!ev) return;
      ctx.emit('agent-events/raw', { event: ev, raw: rawPayload || {} });
      syncPaneAgentBinding(activeTmux, ev, boundPaneAgents).catch(() => {});
      if (!result?.duplicate) {
        ctx.emit('status/agent-state', ev);
      }
      if (result?.duplicate || !ev?.cwd) return;
      if (ev.state !== 'agent_stopped' && ev.state !== 'waiting_attention') return;
      const dirty = await inspectWorktree(ev.cwd);
      if (!dirty) return;
      let persistence = {};
      if (dockStore && workspaceService) {
        const ws = await workspaceService.getWorkspace().catch(() => null);
        if (ws && ws.instanceId) {
          let matchSession = null;
          let matchWin = null;
          for (const session of ws.sessions || []) {
            for (const win of session.windows || []) {
              const hit = (ev.windowId && win.id === ev.windowId)
                || (ev.paneId && (win.panes || []).some((pane) => pane.id === ev.paneId));
              if (hit) { matchSession = session; matchWin = win; break; }
            }
            if (matchWin) break;
          }
          if (matchWin) {
            const recorded = await dockStore.recordGitArrival({
              path: dirty.repoRoot,
              commit: 'WORKTREE',
              dirtyCount: dirty.dirtyCount,
              paneId: ev.paneId || null,
              windowId: matchWin.id,
              instanceId: ws.instanceId,
              sessionId: matchSession?.id || '',
              sessionName: matchSession?.name || '',
              windowIndex: matchWin.index ?? null,
              windowName: matchWin.name || '',
              activate: false,
            }).catch(() => null);
            if (recorded) {
              persistence = {
                instanceId: ws.instanceId,
                windowId: matchWin.id,
                dockRevision: recorded.revision,
                noticeId: recorded.notice?.id || null,
                serverPersisted: true,
              };
            }
          }
        }
      }
      ctx.emit('status/event', {
        type: 'open-git',
        path: dirty.repoRoot,
        commit: 'WORKTREE',
        dirtyCount: dirty.dirtyCount,
        paneId: ev.paneId || undefined,
        windowId: ev.windowId || undefined,
        activate: false,
        ...persistence,
      });
    },
  }));
  ctx.provide('agentEvents', service);
}
