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
import { createAntigravityConversationResolver } from '../../lib/agent-hooks/antigravity-conversations.js';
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

export function createTmuxEventValidator({ getTmux, getCachedServerInstance = null, now = () => Date.now(), cacheTtlMs = 2000 } = {}) {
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
      const sharedInstance = typeof getCachedServerInstance === 'function'
        ? (getCachedServerInstance() || null)
        : null;
      if (sharedInstance) {
        const sharedPid = String(sharedInstance).split(':')[0];
        if (!incomingPid || (sharedPid && incomingPid === sharedPid)) {
          cachedInstance = sharedInstance;
          cachedAt = now();
          return { ignore: false, patch: { serverInstance: sharedInstance } };
        }
      }
      const tmux = typeof getTmux === 'function' ? getTmux() : null;
      if (!tmux || typeof tmux.getServerInstance !== 'function') {
        if (sharedInstance) {
          const sharedPid = String(sharedInstance).split(':')[0];
          if (incomingPid && (!sharedPid || incomingPid !== sharedPid)) {
            return { ignore: true, reason: 'tmux_server_mismatch' };
          }
          return { ignore: false, patch: { serverInstance: sharedInstance } };
        }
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
  const rawSessionId = String(event.sessionId || '').trim();
  const parentId = String(event.parentConversationId || '').trim();
  const rootId = String(event.rootConversationId || '').trim();
  if (rawSessionId && ((rootId && rootId !== rawSessionId) || (parentId && parentId !== rawSessionId))) {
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

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function boundAntigravitySession(boundMap, paneId) {
  const sig = paneId ? boundMap.get(paneId) : '';
  if (!sig || !sig.startsWith('antigravity\0')) return '';
  return sig.slice('antigravity\0'.length);
}

export function apply(ctx, options = {}) {
  const service = options.service || new AgentEventService({
    filePath: typeof options.statePath === 'string' ? options.statePath : null,
  });
  const inspectWorktree = options.inspectDirtyWorktree || inspectDirtyWorktree;
  const conversationResolver = options.conversationResolver
    || createAntigravityConversationResolver({ home: options.home || null });
  let activeTmux = options.tmux || null;
  let dockStore = null;
  let workspaceService = null;
  let statusMonitor = null;
  const boundPaneAgents = new Map();
  const hydratedPaneSessions = new Map();
  const inFlightHydrations = new Map();
  let hydrationEpoch = 0;
  const sessionPaneMap = new Map();
  const validator = createTmuxEventValidator({
    getTmux: () => activeTmux,
    getCachedServerInstance: () => statusMonitor?.getServerInstance?.() ?? statusMonitor?._serverInstance ?? null,
  });

  const resetHydrationState = () => {
    hydrationEpoch += 1;
    hydratedPaneSessions.clear();
    inFlightHydrations.clear();
  };

  const hydratePaneBinding = async (paneId, livePanes = []) => {
    if (!paneId || !/^%\d+$/.test(paneId) || !activeTmux || typeof activeTmux.run !== 'function') {
      return null;
    }
    if (hydratedPaneSessions.has(paneId)) {
      return hydratedPaneSessions.get(paneId);
    }
    if (livePanes.length > 0 && !livePanes.some((p) => p?.paneId === paneId)) {
      return null;
    }
    const existingFlight = inFlightHydrations.get(paneId);
    if (existingFlight) return existingFlight;
    const epoch = hydrationEpoch;
    const tmuxRef = activeTmux;
    const pending = (async () => {
      let out;
      try {
        out = await tmuxRef.run([
          'display-message', '-p', '-t', paneId, '#{@anymux_agent_type}\t#{@anymux_agent_session}',
        ]);
      } catch {
        return null;
      }
      const line = String(out || '').split(/\r?\n/)[0] || '';
      const tabIdx = line.indexOf('\t');
      const rawType = tabIdx >= 0 ? line.slice(0, tabIdx).trim() : '';
      const rawSid = tabIdx >= 0 ? line.slice(tabIdx + 1).trim() : '';
      const type = canonicalAgentType(rawType);
      let entry = null;
      if (type && isSafeAgentSessionId(rawSid)) {
        let rootSessionId = rawSid;
        if (type === 'antigravity') {
          const resolved = await conversationResolver.resolve(rawSid).catch(() => null);
          if (resolved?.rootConversationId && isSafeAgentSessionId(resolved.rootConversationId)) {
            rootSessionId = resolved.rootConversationId;
          }
        }
        entry = { type, sessionId: rawSid, rootSessionId };
      }
      if (epoch === hydrationEpoch) {
        hydratedPaneSessions.set(paneId, entry);
        // Keep the raw tmux value in boundPaneAgents so a subsequent root event heals a poisoned child option.
        if (entry && !boundPaneAgents.has(paneId)) {
          boundPaneAgents.set(paneId, `${entry.type}\0${entry.sessionId}`);
        }
      }
      return entry;
    })().finally(() => {
      if (inFlightHydrations.get(paneId) === pending) {
        inFlightHydrations.delete(paneId);
      }
    });
    inFlightHydrations.set(paneId, pending);
    return pending;
  };

  const syncAndRefreshBinding = async (event) => {
    const updated = await syncPaneAgentBinding(activeTmux, event, boundPaneAgents);
    if (updated && event?.paneId) {
      hydratedPaneSessions.delete(String(event.paneId));
    }
    return updated;
  };

  const validateWithPaneAttribution = async (body) => {
    const check = await validator.validate(body);
    if (check?.ignore) return check;
    const livePanes = statusMonitor?.getLivePaneDescriptors?.() || [];
    pruneSessionPaneMap(sessionPaneMap, livePanes);
    if (livePanes.length > 0) {
      const liveIds = new Set(livePanes.map((p) => p?.paneId).filter(Boolean));
      for (const paneId of boundPaneAgents.keys()) {
        if (!liveIds.has(paneId)) boundPaneAgents.delete(paneId);
      }
      for (const paneId of hydratedPaneSessions.keys()) {
        if (!liveIds.has(paneId)) hydratedPaneSessions.delete(paneId);
      }
    }

    const tmuxInfo = (body?.tmux && typeof body.tmux === 'object') ? body.tmux : {};
    const incomingPaneId = firstNonEmptyString(body?.paneId, body?.pane_id, tmuxInfo.paneId, tmuxInfo.pane_id);
    const incomingAgent = canonicalAgentType(firstNonEmptyString(body?.agent, body?.source, body?.cli));
    const incomingSessionId = firstNonEmptyString(
      body?.session_id,
      body?.sessionId,
      body?.conversation_id,
      body?.conversationId,
      body?.thread_id,
      body?.threadId,
    );
    const hadCallerMainHint = Boolean(body?.knownMainConversationId || body?.paneMainConversationId);
    const extraPatch = hadCallerMainHint ? { knownMainConversationId: '', paneMainConversationId: '' } : {};
    let bodyForAttribution = body;

    if (incomingAgent === 'antigravity') {
      const incomingState = incomingPaneId ? service.getPaneState(incomingPaneId) : null;
      let incomingHydrated = null;
      if (!incomingState?.mainConversationId && incomingPaneId) {
        incomingHydrated = await hydratePaneBinding(incomingPaneId, livePanes);
      }
      const explicitParent = firstNonEmptyString(body?.parentConversationId, body?.parent_conversation_id);
      const explicitRoot = firstNonEmptyString(
        body?.rootConversationId,
        body?.root_conversation_id,
        body?.mainConversationId,
        body?.main_conversation_id,
      );
      if (incomingSessionId && isSafeAgentSessionId(incomingSessionId)) {
        const knownParentIds = [
          incomingState?.mainConversationId,
          incomingState?.sessionId,
          incomingHydrated?.type === 'antigravity' ? incomingHydrated.rootSessionId : '',
          incomingHydrated?.type === 'antigravity' ? incomingHydrated.sessionId : '',
          boundAntigravitySession(boundPaneAgents, incomingPaneId),
          explicitRoot,
          explicitParent,
        ].filter(Boolean);
        const resolveOpts = {
          appDataDir: firstNonEmptyString(body?.appDataDir, body?.app_data_dir),
          transcriptPath: firstNonEmptyString(body?.transcriptPath, body?.transcript_path),
          artifactDirectoryPath: firstNonEmptyString(body?.artifactDirectoryPath, body?.artifact_directory_path),
          knownParentIds,
        };
        if (explicitRoot && explicitRoot !== incomingSessionId && isSafeAgentSessionId(explicitRoot)) {
          const rootResolved = await conversationResolver.resolve(explicitRoot, resolveOpts).catch(() => null);
          extraPatch.rootConversationId = rootResolved?.rootConversationId || explicitRoot;
          if (explicitParent) extraPatch.parentConversationId = explicitParent;
        } else {
          const resolved = await conversationResolver.resolve(incomingSessionId, resolveOpts).catch(() => null);
          if (resolved?.isChild) {
            extraPatch.rootConversationId = resolved.rootConversationId;
            extraPatch.parentConversationId = resolved.parentConversationId || explicitParent || resolved.rootConversationId;
          } else if (explicitParent && explicitParent !== incomingSessionId && isSafeAgentSessionId(explicitParent)) {
            const parentResolved = await conversationResolver.resolve(explicitParent, resolveOpts).catch(() => null);
            extraPatch.parentConversationId = explicitParent;
            extraPatch.rootConversationId = parentResolved?.rootConversationId || explicitParent;
          }
        }
        if (extraPatch.rootConversationId || extraPatch.parentConversationId) {
          bodyForAttribution = { ...body, ...extraPatch };
        }
      }

      const attrPatch = livePanes.length ? resolveHookPaneAttribution(bodyForAttribution, livePanes, sessionPaneMap) : null;
      const targetPaneId = attrPatch?.paneId || incomingPaneId;
      const targetState = targetPaneId ? service.getPaneState(targetPaneId) : null;
      let targetMainId = '';
      if (!targetState?.mainConversationId && targetPaneId) {
        const targetHydrated = targetPaneId === incomingPaneId
          ? (incomingHydrated || await hydratePaneBinding(targetPaneId, livePanes))
          : await hydratePaneBinding(targetPaneId, livePanes);
        if (targetHydrated?.type === 'antigravity' && targetHydrated.rootSessionId) {
          targetMainId = targetHydrated.rootSessionId;
        } else {
          const boundSid = boundAntigravitySession(boundPaneAgents, targetPaneId);
          if (boundSid) targetMainId = boundSid;
        }
      }
      if (targetMainId) {
        extraPatch.knownMainConversationId = targetMainId;
        extraPatch.paneMainConversationId = '';
      }
      const mergedPatch = { ...(check?.patch || {}), ...(attrPatch || {}), ...extraPatch };
      return Object.keys(mergedPatch).length ? { ignore: false, patch: mergedPatch } : check;
    }

    const attrPatch = livePanes.length ? resolveHookPaneAttribution(bodyForAttribution, livePanes, sessionPaneMap) : null;
    if (!attrPatch && !hadCallerMainHint) return check;
    return {
      ignore: false,
      patch: { ...(check?.patch || {}), ...(attrPatch || {}), ...extraPatch },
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
    resetHydrationState();
    innerCtx.effect(() => () => {
      if (activeTmux === innerCtx.tmux) {
        activeTmux = null;
        validator.invalidate();
        resetHydrationState();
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
    const statePath = options.statePath !== undefined
      ? options.statePath
      : (innerCtx.launch?.configDir ? join(innerCtx.launch.configDir, 'agent-states.json') : null);
    if (statePath) {
      service.attachStoreFile(statePath);
      innerCtx.effect(() => () => { service.flush(); }, 'agent-events.persist');
    }
    const spoolPath = join(innerCtx.launch.configDir, 'agent-hook-spool.jsonl');
    let disposed = false;
    innerCtx.effect(() => () => { disposed = true; }, 'agent-events.spool');
    void drainSpoolFile(spoolPath, async (record) => {
      if (disposed) return;
      const check = await validateWithPaneAttribution(record).catch(() => ({ ignore: false, patch: null }));
      if (disposed || check?.ignore) return;
      const merged = check?.patch ? { ...record, ...check.patch } : record;
      const result = service.ingest(merged, { notify: false, isReplay: true });
      if (result?.event && !result.duplicate && !result.ignored && !result.yielded) {
        syncAndRefreshBinding(result.event).catch(() => {});
        ctx.emit('status/agent-state', result.event);
      }
    }).catch(() => {});
  });
  ctx.on?.('status/tmux-restarted', () => {
    boundPaneAgents.clear();
    sessionPaneMap.clear();
    validator.invalidate();
    resetHydrationState();
  });
  if (typeof service.onDeferredEvent === 'function') {
    const unsubscribeDeferred = service.onDeferredEvent((committed) => {
      const ev = committed?.event;
      if (!ev || committed?.ignored || committed?.yielded || committed?.duplicate) return;
      ctx.emit('status/agent-state', ev);
    });
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => unsubscribeDeferred, 'agent-events.deferred');
    }
  }
  ctx.http.mount('/api/agent-events', createAgentEventsRouter(service, {
    onNotifications: (notifications) => ctx.emit('status/notifications', notifications),
    validateEvent: (body) => validateWithPaneAttribution(body),
    getTmux: () => activeTmux,
    getServerInstance: async () => {
      if (activeTmux && typeof activeTmux.getServerInstance === 'function') {
        const live = await activeTmux.getServerInstance().catch(() => null);
        if (live) return live;
      }
      return statusMonitor?.getServerInstance?.() ?? statusMonitor?._serverInstance ?? null;
    },
    getPaneStatus: (paneId) => statusMonitor?.getAgentStatus?.()?.panes?.[paneId] || null,
    onInteractiveReply: (ev) => {
      if (ev?.paneId) {
        ctx.emit('status/agent-state', ev);
      }
    },
    onEvent: async (result, rawPayload) => {
      const ev = result?.event;
      if (!ev || result?.ignored || result?.yielded || result?.debounced) return;
      ctx.emit('agent-events/raw', { event: ev, raw: rawPayload || {} });
      syncAndRefreshBinding(ev).catch(() => {});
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
