// Workbench-specific shell integration. The shell and tools only see the
// terminal-view contract; they never need the native client's implementation.
export function registerWorkbenchShell(global, api) {
  const slots = global.PanelSlots;
  if (!slots) return () => {};
  let mountKey = null, mountedHost = null, lastContext = null, lastNotedKey = null, lastSyncedSig = null;
  let titleChangeTimer = null, pendingTitleCtx = null, lastTitleSyncAt = 0;
  function clearTitleChangeTimer(resetCooldown = false) {
    if (titleChangeTimer != null) {
      global.clearTimeout(titleChangeTimer);
      titleChangeTimer = null;
    }
    pendingTitleCtx = null;
    if (resetCooldown) lastTitleSyncAt = 0;
  }
  const routeNow = () => global.Store?.getState().route || global.Router?.current();
  function noteRecentWindow(serverId, sessionId, windowId, paneId) {
    if (!serverId || !windowId || typeof global.AppShell?.noteRecent !== 'function') return;
    const key = [serverId, sessionId || '', windowId, paneId || ''].join('\u0000');
    if (key === lastNotedKey) return;
    lastNotedKey = key;
    global.AppShell.noteRecent({
      serverId,
      sessionId: sessionId || null,
      windowId,
      paneId: paneId || null,
      at: Date.now(),
    });
  }
  const matches = (route, context) => route?.name === 'workbench'
    && context?.onTerminal && context.serverId === route.params?.serverId && context.viewId === route.params?.viewId;
  const escape = value => global.AppShell.escape(value == null ? '' : String(value));
  const available = serverId => slots.hasPlugin('control-terminal', serverId)
    && !!global.AppShell?.health(serverId)?.capabilities?.windowStream?.available;
  function currentContext() {
    const route = routeNow(), params = route?.params || {}, current = api.currentContext?.();
    if (matches(route, current)) return { ...current };
    return { onTerminal: true, serverId: params.serverId || 'local', viewId: params.viewId,
      paneId: null, key: ['workbench', params.serverId, params.viewId, 'pending'].join('\u0000') };
  }
  function syncHeader(serverId, context = null, saved = null, opts = null) {
    const workspace = global.AppShell?.workspace?.(serverId);
    const sessionId = context?.sessionId || saved?.sessionId;
    const windowId = context?.windowId || saved?.windowId;
    const session = global.AppShell?._findSession?.(workspace, sessionId);
    const win = global.AppShell?._findWindow?.(session, windowId);
    if (workspace && session && win && typeof global.AppShell?.setTerminalHeader === 'function') {
      global.AppShell.setTerminalHeader(serverId, workspace, {
        sessionId,
        windowId,
        paneId: context?.paneId || null,
        paneTitle: context?.paneTitle || null,
        ...(opts?.titleOnly ? { titleOnly: true } : {}),
      });
      return true;
    }
    return false;
  }
  function sync(context) {
    if (!matches(routeNow(), context)) return;
    clearTitleChangeTimer(true);
    const syncSig = context?.key
      ? [
        context.key,
        context.sessionId || '',
        context.windowId || '',
        context.paneId || '',
        context.paneTitle || '',
        context.label || '',
      ].join('\u0000')
      : null;
    if (syncSig && syncSig === lastSyncedSig) return;
    const workspace = global.AppShell?.workspace(context.serverId);
    const session = workspace?.sessions?.find(item => item.id === context.sessionId);
    const win = session?.windows?.find(item => item.id === context.windowId);
    const known = workspace?.instanceId === context.instanceId && win?.panes?.some(item => item.id === context.paneId);
    const sameView = Boolean(lastContext && lastContext.viewId && lastContext.viewId === context.viewId);
    const switched = sameView && (lastContext.sessionId !== context.sessionId || lastContext.windowId !== context.windowId);
    lastContext = context;
    // Native prefix actions don't pass through workspace mutations. Read only
    // for a new/changed window or unknown pane, never for ordinary keystrokes.
    if (context.paneId && (!known || switched)) global.MsApp?.refreshWorkspace(context.serverId, { shared: true });
    global.TerminalTarget?.set({ ...context, provider: 'tmux' });
    if (global.state) global.state.currentPane = context.paneId || null;
    const saved = api.get?.(context.viewId);
    noteRecentWindow(
      context.serverId,
      context.sessionId || saved?.sessionId || null,
      context.windowId || saved?.windowId || null,
      context.paneId || null,
    );
    syncHeader(context.serverId, context, saved);
    lastSyncedSig = syncSig;
    if (global.AppShell?.scheduleRender) global.AppShell.scheduleRender();
    else global.AppShell?.render();
  }
  async function openOrCreate({ serverId, instanceId, session, win = null, paneId = null, replace = false, isCurrent = () => true }) {
    const existing = api.list?.(serverId).find(item => item.instanceId === instanceId
      && item.sessionId === session.id && item.windowId === win?.id);
    const alreadyWarm = Boolean(existing?.id && api.isWarm?.(existing.id));
    const targetPaneId = paneId || (!alreadyWarm && win ? global.AppShell?.resolveWindowPane?.(serverId, win)?.id || null : null);
    const created = existing || await api.create({ serverId, sessionId: session.id, instanceId,
      ...(win ? { windowId: win.id } : {}), title: win?.name || session.name });
    if (isCurrent() && created?.id) {
      if (win?.id) {
        noteRecentWindow(serverId, session.id, win.id, paneId || null);
        global.AgentStatus?.acknowledge?.(serverId, {
          windowId: win.id,
          paneId: targetPaneId || '',
        });
      }
      if (replace) api.open(created.id, { replace: true });
      else api.open(created.id);
      if (targetPaneId) api.selectPane?.(targetPaneId);
    }
    return created;
  }
  async function openTarget({ serverId, sessionId, windowId = null, paneId = null, replace = false, isCurrent = () => true }) {
    if (!available(serverId)) return false;
    const workspace = global.AppShell.workspace(serverId)
      || await global.MsApp.refreshWorkspace(serverId, { shared: true });
    if (!isCurrent()) return false;
    const session = global.AppShell._findSession(workspace, sessionId);
    if (!session || !workspace?.instanceId) return false;
    const win = (session.windows || []).find(item => item.id === windowId)
      || (!windowId && ((session.windows || []).find(item => item.active) || session.windows?.[0]));
    if (!win) return false;
    await openOrCreate({ serverId, instanceId: workspace.instanceId, session, win, paneId, replace, isCurrent });
    return true;
  }
  async function openWindow({ serverId, node, row, isCurrent }) {
    const workspace = global.AppShell.workspace(serverId)
      || await global.MsApp.refreshWorkspace(serverId, { shared: true });
    if (!isCurrent()) return;
    const sessionId = node.dataset.session || row?.dataset.session;
    const session = global.AppShell._findSession(workspace, sessionId);
    if (!session || !workspace.instanceId) throw new Error('请等待会话读取完成');
    const windowId = node.dataset.window || row?.dataset.window;
    const win = (session.windows || []).find(item => item.id === windowId)
      || (!windowId && ((session.windows || []).find(item => item.active) || session.windows?.[0]));
    if (windowId && !win) throw new Error('此窗口已不存在，请刷新会话列表');
    const paneId = node.dataset.pane || row?.dataset.pane || null;
    const opened = await openOrCreate({
      serverId, instanceId: workspace.instanceId, session, win,
      paneId, isCurrent,
    });
    const result = { view: opened, serverId, windowId: win?.id || null, paneId };
    const locate = node?.dataset?.locate === '1' || row?.dataset?.locate === '1';
    if (locate && paneId && win?.id) {
      await dispatchToWorkbench('anymux-locate-pane', { serverId, windowId: win.id, paneId });
    }
    return result;
  }
  function dispatchToWorkbench(name, detail) {
    const CustomEv = global.CustomEvent || CustomEvent;
    if (typeof api.focusedSession !== 'function') {
      global.dispatchEvent?.(new CustomEv(name, { detail }));
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      let retryTimer = null;
      const cleanup = () => {
        global.removeEventListener('terminal-context-changed', check);
        global.clearTimeout(timeout);
        if (retryTimer != null) global.clearTimeout(retryTimer);
      };
      const finish = (sent) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(sent);
      };
      const check = () => {
        const session = api.focusedSession?.();
        const target = session?.target;
        const paneReady = !detail.paneId || !session?.panes || Boolean(session.panes.get(detail.paneId)?.el?.isConnected);
        if (target?.serverId === detail.serverId && target?.windowId === detail.windowId && paneReady) {
          global.dispatchEvent(new CustomEv(name, { detail }));
          finish(true);
          return;
        }
        retryTimer = global.setTimeout(check, 24);
      };
      const timeout = global.setTimeout(() => finish(false), 5000);
      global.addEventListener('terminal-context-changed', check);
      check();
    });
  }
  async function addPaneFromWindow(options) {
    const opened = await openWindow(options);
    if (!opened.windowId) throw new Error('请先选择工作台窗口');
    await dispatchToWorkbench('anymux-new-pane', {
      serverId: opened.serverId,
      windowId: opened.windowId,
      options: { mode: 'standalone', kind: 'terminal' },
    });
  }
  const entry = {
    id: 'workbench', currentContext,
    async focusedContext() {
      if (!api.focusedContext) throw new Error('原生终端尚未确认当前窗格');
      const fresh = await api.focusedContext();
      const current = currentContext();
      if (!fresh?.paneId || !matches(routeNow(), fresh) || fresh.key !== current.key) {
        throw new Error('原生终端焦点已变化或尚未确认');
      }
      return { ...fresh };
    },
    async mount({ route, serverId, view, isCurrent }) {
      const viewId = route.params.viewId, key = serverId + '\u0000' + viewId;
      if (mountKey === key && mountedHost?.isConnected && view.contains(mountedHost)) return;
      const saved = api.get(viewId);
      if (!saved || saved.serverId !== serverId) {
        api.unmount(); mountKey = null;
        global.TerminalTarget.set({ serverId, viewId, provider: 'tmux' });
        if (global.state) global.state.currentTab = 'terminal';
        view.classList.add('terminal-mode');
        view.innerHTML = '<section class="section terminal-stage" id="ms-workbench-host"></section>';
        const host = view.firstElementChild;
        global.FilePreview?.switchDockContext(null, null);
        if (global.document?.createElement && typeof host.replaceChildren === 'function') {
          const empty = global.document.createElement('div');
          empty.className = 'wb-empty';
          empty.setAttribute('role', 'status');
          empty.textContent = '工作台视图不存在';
          host.replaceChildren(empty);
        } else {
          host.textContent = '工作台视图不存在';
        }
        return;
      }
      mountKey = null;
      if (saved.windowId) noteRecentWindow(serverId, saved.sessionId, saved.windowId, null);
      global.TerminalTarget.set({ serverId, viewId, provider: 'tmux' });
      if (global.state) global.state.currentTab = 'terminal';
      view.classList.add('terminal-mode');
      let host = view.querySelector?.(':scope > #ms-workbench-host') || view.querySelector?.('#ms-workbench-host');
      if (!host) {
        view.innerHTML = '<section class="section terminal-stage" id="ms-workbench-host"></section>';
        host = view.firstElementChild;
      }
      if (!global.AppShell.workspace(serverId)) global.MsApp.refreshWorkspace(serverId, { shared: true });
      if (!syncHeader(serverId, null, saved)) {
        global.AppShell.setHeader(global.AppShell.server(serverId)?.name || serverId, saved.title || '工作台', '');
      }
      // Reserve restored dock width before xterm measures its first grid.
      global.FilePreview?.switchDockContext(serverId, saved.windowId, saved.instanceId);
      mountKey = key; mountedHost = host; lastSyncedSig = null;
      await api.render(serverId, viewId, { container: host });
      if (isCurrent()) sync(api.currentContext());
    },
    park() {
      clearTitleChangeTimer(true);
      mountKey = null; mountedHost = null; lastContext = null; lastNotedKey = null; lastSyncedSig = null;
      if (typeof api.park === 'function') api.park();
      else api.unmount();
    },
    unmount() { clearTitleChangeTimer(true); mountKey = null; mountedHost = null; lastContext = null; lastNotedKey = null; lastSyncedSig = null; api.unmount(); },
    reconcileWorkspace: (serverId, workspace) => {
      api.reconcileWorkspace?.(serverId, workspace);
      const ctx = currentContext();
      if (matches(routeNow(), ctx) && ctx.serverId === serverId) {
        syncHeader(serverId, ctx, api.get?.(ctx.viewId));
      }
    },
    windowAction: serverId => available(serverId) ? 'open-workbench' : null,
    openTarget,
    title: route => api.get?.(route.params.viewId)?.title || '工作台',
    actions: { 'new-workbench': openWindow, 'open-workbench': openWindow, 'new-pane': addPaneFromWindow },
  };
  const unregister = slots.terminalViews.register(entry);
  const focus = event => sync(event.detail);
  const titleChanged = (event) => {
    const ctx = event.detail;
    if (!matches(routeNow(), ctx)) return;
    lastSyncedSig = null;
    const now = Date.now();
    const elapsed = now - lastTitleSyncAt;
    if (titleChangeTimer == null && elapsed >= 250) {
      lastTitleSyncAt = now;
      syncHeader(ctx.serverId, ctx, api.get?.(ctx.viewId));
      return;
    }
    pendingTitleCtx = ctx;
    if (titleChangeTimer != null) return;
    const delay = Math.max(0, 250 - elapsed);
    titleChangeTimer = global.setTimeout(() => {
      titleChangeTimer = null;
      const nextCtx = pendingTitleCtx;
      pendingTitleCtx = null;
      if (!nextCtx || !matches(routeNow(), nextCtx)) return;
      lastTitleSyncAt = Date.now();
      syncHeader(nextCtx.serverId, nextCtx, api.get?.(nextCtx.viewId), { titleOnly: true });
    }, delay);
  };
  const changed = () => {
    const ctx = currentContext();
    if (matches(routeNow(), ctx)) syncHeader(ctx.serverId, ctx, api.get?.(ctx.viewId));
    if (global.AppShell?.scheduleRender) global.AppShell.scheduleRender();
    else global.AppShell?.render();
  };
  global.addEventListener('terminal-context-changed', focus);
  global.addEventListener('workbench-pane-title-changed', titleChanged);
  global.addEventListener('workbench-views-changed', changed);
  global.dispatchEvent(new global.CustomEvent('terminal-views-changed'));
  return () => {
    clearTitleChangeTimer(true);
    unregister(); entry.unmount();
    global.removeEventListener('terminal-context-changed', focus);
    global.removeEventListener('workbench-pane-title-changed', titleChanged);
    global.removeEventListener('workbench-views-changed', changed);
    global.dispatchEvent(new global.CustomEvent('terminal-views-changed'));
  };
}
