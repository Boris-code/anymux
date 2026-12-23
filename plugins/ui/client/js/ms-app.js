(function (global) {
  var POLL_MS = 10000;
  /** A workspace read is what the first screen waits on, so it fails early. */
  var WORKSPACE_TIMEOUT_MS = 20000;
  /** After this the panes in a workspace still get used, and checked in the background. */
  var PANES_FRESH_MS = 15000;
  var STAGE_PANE_MIME = 'application/x-anymux-stage-pane';
  var SIDEBAR_HOVER_EXPAND_MS = 450;

  function promptDialog(options) {
    if (typeof global.showPrompt === 'function') return global.showPrompt(options);
    return Promise.resolve(global.prompt(options.title || '', options.value || ''));
  }

  function confirmDialog(options) {
    if (typeof global.showConfirm === 'function') return global.showConfirm(options);
    return Promise.resolve(global.confirm([options.title, options.message].filter(Boolean).join('\n')));
  }

  var MsApp = {
    _pollTimer: null,
    _pollVisibilityHandler: null,
    _missedPoll: false,
    _sidebarContextUsingShared: false,
    _sidebarContextClosedRow: null,
    _sidebarContextClosedAt: 0,
    _modalKeydownHandler: null,
    _modalBackdropHandler: null,
    _modalReturnFocus: null,
    _submittingServer: false,
    _submittingEditServer: false,
    _trustingHostKey: false,
    _scanningHostKey: false,
    /** serverId -> latest install job status from the hub. */
    _installJobs: {},
    _installPolls: {},
    _installStarts: {},
    _installReads: {},
    _resizing: false,
    /** The server page section (PanelSlots) the current route started, to stop on leaving. */
    _mountedSection: null,
    /** Bumped per route: whatever an older route was waiting for no longer applies. */
    _routeGeneration: 0,
    /** serverId -> the workspace read under way, and when the last one arrived. */
    _workspaceRequests: {},
    _workspaceReadAt: {},
    _metricsRequests: {},
    _serversRequest: null,
    /** What the live terminal shows, so showing it again does not attach again. */
    _terminalMountKey: null,
    _mountedTerminalView: null,
    _resolvingDefaultWindow: false,
    _explicitLegacyTerminal: null,
    _upgradingTerminalRoute: false,

    /**
     * A failed render used to leave a blank page with no trace. Always leave
     * evidence: the console for the developer, a toast for the user.
     */
    _reportRouteFailure(err) {
      const message = err && err.message ? err.message : String(err);
      // eslint-disable-next-line no-console
      console.error('[MsApp] route render failed:', err);
      if (global.AppShell && typeof global.AppShell.toast === 'function') {
        global.AppShell.toast('页面加载失败：' + message);
      }
    },

    async start() {
      global.Store.loadUiPrefs();
      global.AppShell.applyUiPrefs();
      this._bindEvents();
      if (global.AgentStatus && typeof global.AgentStatus.startRelativeTimeTick === 'function') {
        global.AgentStatus.startRelativeTimeTick();
      }
      // Loads alongside everything else, so it is there when the first terminal asks.
      if (global.TerminalFonts) global.TerminalFonts.coreReady(0);

      global.Router.subscribe((route) => {
        global.Store.setRoute(route);
        this._onRoute(route).catch((err) => this._reportRouteFailure(err));
      });

      global.Store.subscribe((_state, meta) => {
        if (meta && meta.kind === 'request') return;
        global.AppShell.render();
      });

      const initialRoute = typeof global.Router.parse === 'function'
        ? global.Router.parse((global.location && global.location.hash) || '')
        : null;
      const initialServerId = (initialRoute && initialRoute.params && initialRoute.params.serverId) || 'local';
      const needsServerRecord = Boolean(initialRoute && (initialRoute.name === 'server' || initialRoute.name === 'servers'));

      const serversPromise = this.refreshServers();
      if (!initialRoute || initialRoute.name === 'terminal' || initialRoute.name === 'workbench' || initialRoute.name === 'server') {
        this.refreshWorkspace(initialServerId, { shared: true });
      }
      if (global.Theme && typeof global.Theme.syncFromServer === 'function') {
        global.Theme.syncFromServer();
      }
      if (needsServerRecord) {
        await serversPromise;
      }
      global.Router.start();
      this._startPolling();
      if (!needsServerRecord) {
        await serversPromise;
      }
    },

    /** Server list plus each server's last known health. A slow answer is not asked for twice. */
    refreshServers() {
      if (this._serversRequest) return this._serversRequest;
      const request = (async () => {
        try {
          const data = await global.Api.get('/api/servers');
          const servers = (data && data.servers) || [];
          const currentState = global.Store && typeof global.Store.getState === 'function' ? global.Store.getState() : null;
          const entities = currentState && currentState.entities;
          let unchanged = Boolean(entities && Object.keys(entities.serversById || {}).length === servers.length);
          if (unchanged) {
            for (const server of servers) {
              const prevServer = entities.serversById[server.id];
              if (!prevServer || JSON.stringify(prevServer) !== JSON.stringify(server)) {
                unchanged = false;
                break;
              }
              if (server.status) {
                const prevHealth = entities.healthByServerId[server.id];
                if (!prevHealth || JSON.stringify(prevHealth) !== JSON.stringify(server.status)) {
                  unchanged = false;
                  break;
                }
              }
            }
          }
          if (unchanged) return;
          const applyServers = () => {
            global.Store.setServers(servers);
            for (const server of servers) {
              if (server.status) global.Store.setHealth(server.id, server.status);
            }
          };
          if (typeof global.Store.batch === 'function') global.Store.batch(applyServers);
          else applyServers();
          for (const server of servers) {
            this._updateMoshCard(server.id);
          }
        } catch (err) {
          global.AppShell.toast('无法读取服务器列表：' + (err && err.message ? err.message : '未知错误'));
        } finally {
          this._serversRequest = null;
        }
      })();
      this._serversRequest = request;
      return request;
    },

    /**
     * Loads a server's workspace. The request token makes a slow response for
     * one server unable to land on another server's page.
     *
     * `shared` joins a read already under way. Anyone who has just changed something
     * must not: that read may predate the change. They start a new one, which
     * replaces the old, and whoever waited on the old gets the new answer.
     */
    refreshWorkspace(serverId, { shared = false } = {}) {
      const running = this._workspaceRequests[serverId];
      if (shared && running) return running.promise;
      if (running && running.controller) running.controller.abort();
      const request = {
        controller: typeof global.AbortController === 'function' ? new global.AbortController() : null,
        promise: null,
      };
      this._workspaceRequests[serverId] = request;
      request.promise = this._readWorkspace(serverId, request);
      return request.promise;
    },

    async _readWorkspace(serverId, request) {
      const token = global.Store.beginRequest('workspace', serverId);
      const replaced = () => {
        const latest = this._workspaceRequests[serverId];
        return latest && latest !== request ? latest.promise : (global.AppShell.workspace(serverId) || null);
      };
      try {
        const workspace = await global.Api.get(global.Api.workspaceUrl(serverId), {
          timeout: WORKSPACE_TIMEOUT_MS,
          signal: request.controller ? request.controller.signal : undefined,
        });
        if (!global.Store.isCurrentRequest('workspace', serverId, token)) return replaced();
        if (global.FilePreview && typeof global.FilePreview.reconcileWorkspace === 'function') {
          global.FilePreview.reconcileWorkspace(serverId, workspace);
        }
        if (global.DockSync && typeof global.DockSync.onWorkspace === 'function') {
          global.DockSync.onWorkspace(serverId, workspace);
        }
        for (const entry of global.PanelSlots?.terminalViews?.list() || []) entry.reconcileWorkspace?.(serverId, workspace);
        this._workspaceReadAt[serverId] = Date.now();
        const prevHealth = global.AppShell.health(serverId);
        if (prevHealth && prevHealth.error && prevHealth.error.transient) {
          global.Store.setHealth(serverId, {
            ...prevHealth,
            state: prevHealth.state === 'degraded' ? 'online' : prevHealth.state,
            error: null,
          });
        }
        global.Store.setWorkspace(serverId, workspace);
        return workspace;
      } catch (err) {
        if (!global.Store.isCurrentRequest('workspace', serverId, token)) return replaced();
        const code = err && err.code;
        const shouldClear = code === 'SERVER_DISABLED'
          || code === 'SERVER_NOT_FOUND'
          || code === 'SSH_AUTH_REQUIRED'
          || code === 'SSH_HOST_KEY_ERROR'
          || (err && err.status === 404);
        const existing = global.AppShell.workspace(serverId);
        // Keep the previous tree: a failed refresh must not blank the sidebar.
        if (shouldClear || !existing) {
          global.Store.setWorkspace(serverId, null);
        }
        if (err && code !== 'ABORTED') {
          const prevHealth = global.AppShell.health(serverId);
          const transient = !shouldClear && !!existing;
          const nextState = code === 'SERVER_DISABLED'
            ? 'disabled'
            : code === 'SSH_AUTH_REQUIRED'
              ? 'auth_required'
              : code === 'SSH_HOST_KEY_ERROR'
                ? 'host_key_error'
                : (transient && prevHealth.state === 'online' ? 'degraded' : prevHealth.state);
          global.Store.setHealth(serverId, {
            ...prevHealth,
            state: nextState,
            error: { code: err.code, message: err.message, action: err.action, transient },
          });
        }
        return null;
      } finally {
        if (this._workspaceRequests[serverId] === request) delete this._workspaceRequests[serverId];
      }
    },

    /** One read per server at a time: a poll never stacks up behind a slow link. */
    refreshMetrics(serverId) {
      // A server without the metrics plugin has nothing to show in the rail.
      if (global.PanelSlots && !global.PanelSlots.hasPlugin('metrics', serverId)) return Promise.resolve();
      if (this._metricsRequests[serverId]) return this._metricsRequests[serverId];
      const request = this._readMetrics(serverId).finally(() => {
        delete this._metricsRequests[serverId];
      });
      this._metricsRequests[serverId] = request;
      return request;
    },

    async _readMetrics(serverId) {
      const token = global.Store.beginRequest('metrics', serverId);
      try {
        const [current, history] = await Promise.all([
          global.Api.get(global.Api.nodeUrl(serverId, '/api/metrics/current')),
          global.Api.get(global.Api.nodeUrl(serverId, '/api/metrics/history?window=300')),
        ]);
        if (!global.Store.isCurrentRequest('metrics', serverId, token)) return;
        global.Store.setMetrics(serverId, { ...current, historyPoints: (history && history.points) || [] });
      } catch (_err) {
        // The current snapshot already encodes failure; nothing to add here.
      }
    },

    /**
     * Points the file preview dock at one window, or clears it.
     *
     * The dock reads the panel host's own filesystem, so leaving a stale one up
     * after switching machines would show local files under a remote server.
     */
    _setDockContext(serverId, windowId, instanceId) {
      if (!global.FilePreview || typeof global.FilePreview.switchDockContext !== 'function') return;
      global.FilePreview.switchDockContext(serverId, windowId, instanceId);
    },

    allowLegacyTerminal(serverId, sessionId = null, windowId = null) {
      this._explicitLegacyTerminal = {
        serverId: serverId || 'local',
        sessionId: sessionId || null,
        windowId: windowId || null,
      };
    },

    _isLegacyTerminalAllowed(serverId, _sessionId = null, windowId = null) {
      const allowed = this._explicitLegacyTerminal;
      if (!allowed || allowed.serverId !== (serverId || 'local')) return false;
      return !allowed.windowId || !windowId || allowed.windowId === windowId;
    },

    async _tryUpgradeTerminalRoute(serverId, workspace, params, generation) {
      if (this._isLegacyTerminalAllowed(serverId, params.sessionId, params.windowId)) return false;
      const entry = (global.PanelSlots?.terminalViews?.list() || [])
        .find((item) => item.windowAction?.(serverId) && typeof item.openTarget === 'function');
      if (!entry) return false;
      const explicitSession = params.windowId ? global.AppShell._findSession(workspace, params.sessionId) : null;
      const explicitWin = explicitSession ? global.AppShell._findWindow(explicitSession, params.windowId) : null;
      const resolved = explicitWin
        ? { sessionId: explicitSession.id, windowId: explicitWin.id, paneId: params.paneId }
        : global.AppShell.resolveDefaultTarget(serverId)?.params;
      if (!resolved?.sessionId || !resolved?.windowId) return false;
      this._upgradingTerminalRoute = true;
      try {
        return Boolean(await entry.openTarget({
          serverId,
          sessionId: resolved.sessionId,
          windowId: resolved.windowId,
          paneId: resolved.paneId,
          replace: true,
          isCurrent: () => generation === this._routeGeneration,
        }));
      } catch (_err) {
        return false;
      } finally {
        this._upgradingTerminalRoute = false;
      }
    },

    async _onRoute(route) {
      const generation = ++this._routeGeneration;
      if (route?.name !== 'terminal') this._explicitLegacyTerminal = null;
      this._hideSidebarContextMenu();
      const view = global.document.getElementById('ms-view');
      if (!view) return;
      if (global.SshManager) global.SshManager.cleanup();
      if (this._panePickerObserver) {
        this._panePickerObserver.disconnect();
        this._panePickerObserver = null;
      }
      global.document.querySelectorAll('.mobile-header > .mobile-pane-strip, .mobile-header > .terminal-refresh-btn')
        .forEach(node => node.remove());
      const terminalView = global.PanelSlots?.terminalViews?.get(route.name);
      if (this._mountedTerminalView && this._mountedTerminalView !== terminalView) {
        if (!terminalView && typeof this._mountedTerminalView.park === 'function') {
          this._mountedTerminalView.park();
        } else {
          this._mountedTerminalView.unmount();
        }
        this._mountedTerminalView = null;
      }
      if (route.name !== 'terminal') {
        if (!terminalView && typeof global.FilePreview?.closeDocked === 'function') global.FilePreview.closeDocked();
        if (!terminalView) this._setDockContext(null, null);
        // Otherwise its attach client stays connected with nothing on screen.
        this._terminalMountKey = null;
        this._resolvingDefaultWindow = false;
        if (typeof global.cleanupTerminal === 'function') global.cleanupTerminal();
      }
      // A section may own timers (the performance page polls); leaving its route stops them.
      this._unmountServerSection();
      const serverId = (route.params && route.params.serverId) || 'local';

      if (terminalView) {
        this._mountedTerminalView = terminalView;
        await terminalView.mount({ route, serverId, view, isCurrent: () => generation === this._routeGeneration });
        return;
      }

      if (route.name === 'servers') {
        // Status mode is always a selected server, never a list to click through.
        const target = global.AppShell.statusServerId(route);
        if (route.params && route.params.intent === 'new') this.openAddServer();
        global.Router.go(
          { name: 'server', params: { serverId: target, section: global.AppShell.defaultStatusSection(target) } },
          { replace: true },
        );
        return;
      }

      if (route.name === 'ssh') {
        view.classList.remove('terminal-mode');
        global.AppShell.setHeader('全局', 'SSH 管理', '');
        await global.SshManager.render(view);
        return;
      }

      if (route.name === 'settings') {
        view.classList.remove('terminal-mode');
        view.innerHTML = global.ServersPage.renderSettings();
        const settings = global.AppShell.settingsSection(global.ServersPage.settingsSection);
        if (settings && typeof settings.mount === 'function') await settings.mount(view);
        return;
      }

      if (route.name === 'server') {
        const requestedSection = (route.params || {}).section || 'performance';
        const section = global.AppShell.resolveStatusSection(serverId, requestedSection);
        if (section !== requestedSection) {
          global.Router.go(
            { name: 'server', params: { serverId, section } },
            { replace: true },
          );
          return;
        }
        const ui = global.Store.getState().ui || {};
        const nextSection = (section === 'performance' || section === 'agents') ? section : ui.lastStatusSection;
        if (ui.lastStatusServerId !== serverId || ui.lastStatusSection !== nextSection) {
          global.Store.setUi({
            lastStatusServerId: serverId,
            ...(nextSection ? { lastStatusSection: nextSection } : {}),
          });
        }
        // The performance and agent components address "the server in view".
        if (global.TerminalTarget.serverId !== serverId) global.TerminalTarget.set({ serverId });
        const wasBasic = Boolean(global.AppShell.health(serverId).node?.installed === false);
        view.classList.remove('terminal-mode');
        view.innerHTML = global.ServersPage.renderServer(route);
        this._mountServerSection(route);
        if (section === 'connection' || wasBasic) {
          this._restoreInstallJob(serverId, route, generation);
        }
        await this.refreshWorkspace(serverId, { shared: true });
        // The rail shows CPU and memory for every server, not just this one.
        await Promise.all(global.AppShell.servers().map((s) => this.refreshMetrics(s.id)));
        // The route may have moved on while those two were in flight.
        if (generation !== this._routeGeneration || !global.Router.isSame(global.Router.current(), route)) return;
        const isNowBasic = Boolean(global.AppShell.health(serverId).node?.installed === false);
        if (this._mountedSection && section !== 'connection' && wasBasic === isNowBasic) {
          const currentHero = view.querySelector('.server-hero');
          if (currentHero && typeof global.ServersPage.renderServerHero === 'function') {
            const tmp = global.document.createElement('div');
            tmp.innerHTML = global.ServersPage.renderServerHero(route);
            if (tmp.firstElementChild) currentHero.replaceWith(tmp.firstElementChild);
          }
          return;
        }
        this._unmountServerSection();
        view.innerHTML = global.ServersPage.renderServer(route);
        this._mountServerSection(route);
        return;
      }

      if (route.name !== 'terminal') {
        view.classList.remove('terminal-mode');
        view.textContent = '此页面插件未启用。请从会话列表打开终端。';
        return;
      }
      await this._renderTerminal(route, serverId, view, generation);
    },

    /** Starts the section a server route shows (PanelSlots), once its HTML is in the page. */
    _mountServerSection(route) {
      if (!route || route.name !== 'server') return;
      const entry = global.PanelSlots && global.PanelSlots.serverSections.get((route.params || {}).section);
      if (!entry || typeof entry.mount !== 'function') return;
      if (entry.mount(route)) this._mountedSection = entry;
    },

    /** Stops the section the last server route started. */
    _unmountServerSection() {
      const entry = this._mountedSection;
      this._mountedSection = null;
      if (entry && typeof entry.unmount === 'function') entry.unmount();
    },

    async _renderTerminal(route, serverId, view, generation) {
      const params = route.params || {};
      if (global.TerminalTrace) {
        // A bare route resolving to its default window is still the same navigation.
        global.TerminalTrace.begin(serverId + ' ' + (params.windowId || ''), { continues: this._resolvingDefaultWindow });
      }
      this._resolvingDefaultWindow = false;
      let workspace = global.AppShell.workspace(serverId);
      // A window this copy has never heard of may simply be newer than the copy.
      const missing = workspace && params.windowId
        && !global.AppShell._findWindow(global.AppShell._findSession(workspace, params.sessionId), params.windowId);
      if (!workspace || missing) {
        const fetched = await this.refreshWorkspace(serverId, { shared: true });
        // The user moved on while that was running, and what they moved to is on
        // screen by now: nothing here may touch the page, the target or the dock.
        if (generation !== this._routeGeneration) return;
        workspace = fetched || global.AppShell.workspace(serverId);
      }
      if (global.TerminalTrace) global.TerminalTrace.mark('workspace');

      if (!workspace || workspace.provider === 'unavailable') {
        this._setDockContext(null, null);
        view.classList.remove('terminal-mode');
        view.innerHTML = this._unavailableWorkspace(serverId);
        global.AppShell.setHeader(
          global.AppShell.server(serverId) ? global.AppShell.server(serverId).name : serverId,
          '终端工作台',
          '',
        );
        return;
      }

      if (await this._tryUpgradeTerminalRoute(serverId, workspace, params, generation)) return;
      if (generation !== this._routeGeneration) return;

      // A bare #/terminal/:serverId resolves to the most recent window, or the
      // first one. This is a page-level default, not a global entry point.
      if (!params.windowId) {
        const target = global.AppShell.resolveDefaultTarget(serverId);
        if (target) {
          this._resolvingDefaultWindow = true;
          global.Router.go(target, { replace: true });
          return;
        }
        this._setDockContext(null, null);
        view.classList.remove('terminal-mode');
        view.innerHTML = this._emptyWorkspace(serverId, workspace);
        global.AppShell.setHeader(
          global.AppShell.server(serverId) ? global.AppShell.server(serverId).name : serverId,
          '终端工作台',
          '',
        );
        return;
      }

      global.AppShell.setTerminalHeader(serverId, workspace, params);
      global.AppShell.noteRecent({
        serverId,
        sessionId: params.sessionId,
        windowId: params.windowId,
        paneId: params.paneId,
        at: Date.now(),
      });

      // The same target again, say after a rename refreshed the shell: rebuilding
      // would only throw away a working terminal and clear the screen.
      const mountKey = this._mountKeyFor(serverId, workspace, params);
      if (mountKey && mountKey === this._terminalMountKey && typeof global.isTerminalLive === 'function' && global.isTerminalLive()) {
        return;
      }
      this._terminalMountKey = mountKey;

      view.classList.add('terminal-mode');
      view.innerHTML = '<section class="section terminal-stage" id="ms-terminal-host"></section>';
      this._mountTerminal(serverId, workspace, params);
    },

    async openSshTerminal(connected) {
      const generation = this._routeGeneration;
      const workspace = await this.refreshWorkspace('local');
      if (generation !== this._routeGeneration) return;
      const session = workspace && (workspace.sessions || []).find(item => item.name === connected.session);
      const win = session && (session.windows || []).find(item => Number(item.index) === Number(connected.window));
      if (!win) throw new Error('SSH 终端已创建，工作区暂未加载，请重试');
      global.Router.go({ name: 'terminal', params: {
        serverId: 'local', sessionId: session.id, windowId: win.id, paneId: connected.pane,
      } });
    },

    _mountKeyFor(serverId, workspace, params) {
      const session = global.AppShell._findSession(workspace, params.sessionId);
      const win = global.AppShell._findWindow(session, params.windowId);
      if (!session || !win) return null;
      const panes = (win.panes || []).map((pane) => pane.id).join();
      return [serverId, workspace.instanceId || '', session.id, win.id, params.paneId || '', panes].join('\u0000');
    },

    /**
     * The panes a workspace listed for this window, if they can be used right away.
     * A failed read, an empty list or a route naming a pane they do not include all
     * mean asking tmux. The terminal socket checks the pane either way.
     */
    _knownPanes(serverId, workspace, win, paneId) {
      const panes = win.panes;
      if (!Array.isArray(panes) || panes.length === 0 || win.panesComplete === false) return null;
      if (paneId && !panes.some((pane) => pane.id === paneId)) return null;
      const readAt = this._workspaceReadAt[serverId] || 0;
      return { panes, verifyPanes: workspace.complete !== true || Date.now() - readAt > PANES_FRESH_MS };
    },

    /**
     * Bridges the new route to the existing terminal renderer, which still
     * addresses panes by session name and window index.
     */
    _mountTerminal(serverId, workspace, params) {
      const host = global.document.getElementById('ms-terminal-host');
      if (!host) return;
      const session = global.AppShell._findSession(workspace, params.sessionId);
      const win = global.AppShell._findWindow(session, params.windowId);

      if (!session || !win) {
        this._setDockContext(null, null);
        host.innerHTML = '<div class="ms-card empty"><h3>目标窗口不存在</h3>'
          + '<p>它可能已被关闭。工作区已刷新。</p></div>';
        this.refreshWorkspace(serverId);
        return;
      }

      if (typeof global.renderTerminal !== 'function' || !global.state) {
        this._setDockContext(null, null);
        host.innerHTML = '<div class="ms-card empty"><h3>终端组件未加载</h3></div>';
        return;
      }

      // Every API call and the socket address resolve through this target, so a
      // remote window can never act on the panel's own machine.
      global.TerminalTarget.set({
        serverId,
        provider: workspace.provider,
        sessionId: session.id,
        windowId: win.id,
      });

      global.state.currentSession = session.name;
      global.state.currentWindow = String(win.index);
      const resolvedPane = global.AppShell?.resolveWindowPane?.(serverId, win, { preferredPaneId: params.paneId })
        || (win.panes && (win.panes.find((p) => p.active) || win.panes[0]))
        || null;
      global.state.currentPane = params.paneId || (resolvedPane ? resolvedPane.id : null);
      global.state.panes = win.panes || [];
      global.state.currentTab = 'terminal';
      if (global.NotificationPanel && global.NotificationPanel._markReadByWindow) {
        global.NotificationPanel._markReadByWindow(session.name, win.index);
      }
      if (global.AgentStatus && typeof global.AgentStatus.acknowledge === 'function') {
        global.AgentStatus.acknowledge(serverId, {
          windowId: win.id,
          paneId: global.state.currentPane || '',
        });
      }
      // renderTerminal calls embedTerminalChrome itself, on every render. It mounts
      // the terminal asynchronously, so the dock below has taken its space by then.
      global.renderTerminal(host, this._knownPanes(serverId, workspace, win, params.paneId) || undefined);
      this._setDockContext(serverId, win.id, workspace.instanceId);
    },

    /**
     * The renderer builds its own header with a back button. The shell already
     * owns the Window Bar, so the renderer's own header is stripped for parts
     * and then removed.
     *
     * This is invoked from renderTerminal itself, not from the call site: the
     * renderer is also re-entered by pane switch, split, close and the viewport
     * handler, and each of those rebuilt a full legacy header with a back button
     * and a duplicate toolbar.
     */
    _isMobileLayout() {
      return global.MobileUI ? global.MobileUI.isMobile() : global.innerWidth < 768;
    },

    /** The visible bar for this viewport; the other one is display:none. */
    _chromeTarget() {
      const sheetTools = global.document.getElementById('ms-mobile-workspace-tools');
      const mobile = sheetTools || global.document.getElementById('ms-mobile-tools');
      const desktop = global.document.getElementById('ms-top-actions');
      if (this._isMobileLayout() && mobile) return { target: mobile, other: desktop };
      return { target: desktop, other: mobile };
    },

    _createPanePicker(pills) {
      const picker = global.document.createElement('details');
      picker.className = 'workspace-pane-picker';
      const summary = global.document.createElement('summary');
      const current = global.document.createElement('span');
      current.className = 'workspace-pane-current';
      summary.appendChild(current);
      summary.insertAdjacentHTML('beforeend', '<svg class="ms-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 10 4 4 4-4"/></svg>');
      pills.classList.add('workspace-pane-menu');
      pills.setAttribute('role', 'group');
      pills.setAttribute('aria-label', '选择窗格');
      picker.append(summary, pills);
      const sync = () => {
        const entries = [...pills.querySelectorAll('.pane-pill')];
        picker.hidden = entries.length < 2;
        if (picker.hidden) picker.open = false;
        const active = entries.find(pill => pill.classList.contains('active') || pill.getAttribute('aria-pressed') === 'true') || entries[0];
        const index = active && active.querySelector('.pane-pill-index');
        const label = active && active.querySelector('.pane-pill-label');
        const text = index && label ? index.textContent + ' · ' + label.textContent : (active ? active.textContent.trim() : '窗格');
        current.textContent = text;
        summary.setAttribute('aria-label', '切换窗格，当前：' + text);
        summary.title = text;
      };
      // renderTerminal fills this live node asynchronously after it is moved.
      // Observe only pills; writing the summary cannot trigger this observer.
      this._panePickerObserver = new global.MutationObserver(sync);
      this._panePickerObserver.observe(pills, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'aria-pressed'] });
      sync();
      picker.addEventListener('click', event => {
        const pill = event.target.closest('.pane-pill');
        if (!pill) return;
        picker.open = false;
        // Selecting the current pane is a no-op, so no terminal re-mount will
        // rescue focus from this now-hidden button. Real switches own focus.
        if (pill.classList.contains('active') || pill.getAttribute('aria-pressed') === 'true') {
          summary.focus({ preventScroll: true });
          // Native keyboard activation can move focus to BODY after capture
          // closes details. Recheck after that default action, without taking
          // focus from a newly mounted terminal or another chosen control.
          global.setTimeout(() => {
            const focused = global.document.activeElement;
            if (summary.isConnected && !picker.open && (focused === global.document.body || focused === pill)) {
              summary.focus({ preventScroll: true });
            }
          }, 0);
        }
      }, true); // Pane listeners stop propagation; capture keeps their actions intact.
      picker.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          picker.open = false;
          summary.focus();
          return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const entries = [...pills.querySelectorAll('.pane-pill')];
        if (!entries.length) return;
        event.preventDefault();
        picker.open = true;
        const at = entries.indexOf(global.document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1
          : at < 0 ? (event.key === 'ArrowUp' ? entries.length - 1 : 0)
            : (at + (event.key === 'ArrowUp' ? -1 : 1) + entries.length) % entries.length;
        entries[next].focus();
      });
      return picker;
    },

    embedTerminalChrome(view) {
      const root = view || global.document.querySelector('#ms-terminal-host .terminal-view');
      if (!root) return;
      const header = root.querySelector('.terminal-header');
      const { target: actions, other } = this._chromeTarget();
      if (!header || !actions) return;
      if (this._panePickerObserver) {
        this._panePickerObserver.disconnect();
        this._panePickerObserver = null;
      }

      // Every server runs the full panel, so only the pop-out window (a page of
      // this panel that addresses its own panes) is limited to the local server.
      const remote = global.AppShell.activeServerId() !== 'local';

      // The shell's sidebar and Window Bar replace the title.
      const title = header.querySelector('.terminal-header-title');
      if (title) title.remove();

      const toolbar = header.querySelector('.terminal-header-actions');
      if (toolbar) {
        if (remote) {
          const popout = toolbar.querySelector('.terminal-popout-btn');
          if (popout) popout.remove();
        }
        // Shells hosted for a basic-mode server have no tmux behind them.
        const workspace = global.AppShell.workspace(global.AppShell.activeServerId()) || {};
        if (workspace.provider === 'ssh') {
          for (const selector of ['.terminal-mode-toggle', '.terminal-open-buf-btn']) {
            const node = toolbar.querySelector(selector);
            if (node) node.remove();
          }
        }
      }

      actions.innerHTML = '';
      // Crossing the breakpoint re-renders; without this the previous viewport's
      // bar would keep a stale copy of the toolbar.
      if (other && other !== actions) other.innerHTML = '';

      // Move the live nodes so their bound listeners keep working. The renderer
      // keeps its own reference to the pills node, so relocating it is safe.
      global.document.querySelectorAll('.mobile-header > .mobile-pane-strip, .mobile-header > .terminal-refresh-btn')
        .forEach(node => node.remove());
      const pills = header.querySelector('.terminal-header-pills');
      if (pills) {
        pills.classList.add('ms-hoisted-pills');
        if (this._isMobileLayout()) {
          pills.classList.add('mobile-pane-strip');
          const mobileHeader = global.document.querySelector('.mobile-header');
          (mobileHeader || root).appendChild(pills);
        } else {
          (toolbar || actions).appendChild(this._createPanePicker(pills));
        }
      }
      if (toolbar) {
        if (this._isMobileLayout()) {
          const refresh = toolbar.querySelector('.terminal-refresh-btn');
          const mobileHeader = global.document.querySelector('.mobile-header');
          if (refresh && mobileHeader) {
            refresh.classList.add('mobile-header-action');
            mobileHeader.appendChild(refresh);
          }
        }
        const secondary = (this._isMobileLayout()
          ? ['.terminal-label-btn', '.terminal-popout-btn', '.terminal-fullscreen-btn']
          : ['.terminal-refresh-btn', '.terminal-font-toggle', '.terminal-label-btn', '.terminal-popout-btn', '.terminal-fullscreen-btn'])
          .map((selector) => toolbar.querySelector(selector)).filter(Boolean);
        if (secondary.length) {
          const more = global.document.createElement('details');
          more.className = 'workspace-terminal-more';
          const summary = global.document.createElement('summary');
          summary.setAttribute('aria-label', '更多终端操作');
          summary.title = '更多终端操作';
          summary.innerHTML = '<svg class="ms-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg>';
          const panel = global.document.createElement('div');
          panel.className = 'workspace-terminal-menu';
          for (const button of secondary) {
            if (button.tagName === 'BUTTON') {
              const label = global.document.createElement('span');
              label.textContent = button.getAttribute('aria-label') || button.title;
              button.appendChild(label);
            }
            panel.appendChild(button);
          }
          more.append(summary, panel);
          more.addEventListener('click', (event) => {
            const button = event.target.closest('button');
            if (button && !button.closest('.terminal-font-toggle')) more.open = false;
          }, true);
          more.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') { event.preventDefault(); more.open = false; summary.focus(); }
          });
          toolbar.appendChild(more);
        }
        actions.appendChild(toolbar);
      }

      // Nothing left worth showing: remove it so only one bar exists.
      header.remove();
    },

    /**
     * Refresh invoked from the terminal toolbar. Refetches this server's
     * workspace, corrects the route if the window is gone, and re-renders in
     * place — the legacy render() would jump back to the hidden old shell.
     */
    async refreshCurrentTerminal() {
      const generation = this._routeGeneration;
      const route = global.Router.current();
      const serverId = (route.params && route.params.serverId) || 'local';
      const workspace = await this.refreshWorkspace(serverId);
      // The user may have gone elsewhere meanwhile, maybe to another server. This
      // tree must not reach that page's header, terminal or dock.
      if (generation !== this._routeGeneration || !global.Router.isSame(global.Router.current(), route)) return;
      if (global.PanelSlots?.terminalViews?.get(route.name)) {
        global.AppShell.render();
        return;
      }
      if (!workspace) {
        if (global.AppShell.workspace(serverId)) {
          const health = global.AppShell.health(serverId);
          const reason = (health && health.error && health.error.message) || '网络异常';
          global.AppShell.render();
          if (typeof global.showToast === 'function') {
            global.showToast('刷新工作区失败：' + reason, 'error');
          }
          return;
        }
        await this._onRoute(route);
        return;
      }

      const params = route.params || {};
      const session = global.AppShell._findSession(workspace, params.sessionId);
      const win = global.AppShell._findWindow(session, params.windowId);
      if (!session || !win) {
        // The target vanished; fall back to this server's default target.
        const target = global.AppShell.resolveDefaultTarget(serverId);
        if (target) global.Router.go(target, { replace: true });
        else await this._onRoute(route);
        return;
      }

      global.AppShell.render();
      global.AppShell.setTerminalHeader(serverId, workspace, params);
      const host = global.document.getElementById('ms-terminal-host');
      if (host) {
        global.state.panes = win.panes || [];
        this._terminalMountKey = this._mountKeyFor(serverId, workspace, params);
        global.renderTerminal(host, this._knownPanes(serverId, workspace, win, params.paneId) || undefined);
        // tmux may have restarted, which makes this another window under the same id.
        this._setDockContext(serverId, win.id, workspace.instanceId);
      }
    },

    _unavailableWorkspace(serverId) {
      const health = global.AppShell.health(serverId);
      const stateTone = global.AppShell.tone(health.state);
      const repair = health.state === 'auth_required' || health.state === 'host_key_error'
        ? '<button type="button" class="ms-btn primary" data-route="'
          + global.AppShell.escape(global.Router.serialize({
            name: 'server',
            params: { serverId, section: 'connection' },
          }))
          + '">修复连接</button>'
        : '<button type="button" class="ms-btn primary" data-action="probe">重新检测</button>';

      return '<div class="workspace-onboarding"><div class="workspace-onboarding-card">'
        + '<div class="workspace-onboarding-icon">' + global.AppShell.icon('terminal') + '</div>'
        + '<h2>工作区不可用 · ' + global.AppShell.escape(stateTone.label) + '</h2>'
        + '<div class="workspace-onboarding-actions">' + repair
        + '<button type="button" class="ms-btn" data-route="'
        + global.AppShell.escape(global.Router.serialize({ name: 'server', params: { serverId, section: 'performance' } }))
        + '">服务器详情</button></div></div></div>';
    },

    _emptyWorkspace() {
      return '<div class="workspace-onboarding"><div class="workspace-onboarding-card">'
        + '<div class="workspace-onboarding-icon">' + global.AppShell.icon('terminal') + '</div>'
        + '<h2>还没有会话</h2>'
        + '<div class="workspace-onboarding-actions">'
        + '<button type="button" class="ms-btn primary" data-action="new-session">新建会话</button></div></div></div>';
    },

    _isDocumentHidden() {
      const doc = global.document;
      if (!doc) return false;
      if (doc.visibilityState === 'hidden') return true;
      return doc.hidden === true && doc.visibilityState !== 'prerender';
    },

    _pollTick() {
      if (this._isDocumentHidden()) {
        this._missedPoll = true;
        return;
      }
      this._missedPoll = false;
      const route = global.Router.current();
      this.refreshServers();
      if (global.AppShell.mode(route) === 'status') {
        // Every rail row shows live CPU and memory.
        global.AppShell.servers().forEach((server) => this.refreshMetrics(server.id));
      }
    },

    _startPolling() {
      this._stopPolling();
      this._missedPoll = false;
      this._pollTimer = global.setInterval(() => {
        this._pollTick();
      }, POLL_MS);
      if (global.document && typeof global.document.addEventListener === 'function') {
        this._pollVisibilityHandler = () => {
          if (!this._isDocumentHidden() && this._pollTimer && this._missedPoll) {
            this._pollTick();
          }
        };
        global.document.addEventListener('visibilitychange', this._pollVisibilityHandler);
      }
    },

    _stopPolling() {
      if (this._pollTimer) global.clearInterval(this._pollTimer);
      this._pollTimer = null;
      this._missedPoll = false;
      if (this._pollVisibilityHandler && global.document && typeof global.document.removeEventListener === 'function') {
        global.document.removeEventListener('visibilitychange', this._pollVisibilityHandler);
        this._pollVisibilityHandler = null;
      }
    },

    _ensureSidebarContextMenu() {
      let menu = global.document.getElementById('ms-sidebar-context-menu');
      if (menu) return menu;
      menu = global.document.createElement('div');
      menu.id = 'ms-sidebar-context-menu';
      menu.className = 'context-menu ms-sidebar-context-menu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      menu.addEventListener('keydown', (event) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const items = Array.from(menu.querySelectorAll('[role="menuitem"]:not(:disabled)'));
        if (!items.length) return;
        event.preventDefault();
        const at = items.indexOf(global.document.activeElement);
        const next = event.key === 'Home' ? 0
          : event.key === 'End' ? items.length - 1
            : event.key === 'ArrowDown' ? (at < 0 ? 0 : (at + 1) % items.length)
              : (at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length);
        items[next].focus();
      });
      global.document.body.appendChild(menu);
      return menu;
    },

    _hideSidebarContextMenu({ restoreFocus = false } = {}) {
      if (this._sidebarContextUsingShared && global.ContextMenu && typeof global.ContextMenu.close === 'function') {
        this._sidebarContextUsingShared = false;
        global.ContextMenu.close({ restoreFocus });
        return;
      }
      const menu = global.document.getElementById('ms-sidebar-context-menu');
      if (!menu || menu.hidden) return;
      menu.hidden = true;
      menu.replaceChildren();
      const trigger = this._sidebarContextOrigin && this._sidebarContextOrigin.querySelector('.tree-menu-button');
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus && this._sidebarContextOrigin && this._sidebarContextOrigin.isConnected) {
        const target = trigger || this._sidebarContextOrigin.querySelector('.tree-item');
        if (target) target.focus();
      }
      this._sidebarContextOrigin = null;
    },

    _positionSidebarContextMenu(menu, row, event) {
      const gutter = 8;
      const rowRect = row.getBoundingClientRect();
      const hasPoint = Boolean(
        event
        && Number.isFinite(event.clientX)
        && Number.isFinite(event.clientY)
        && (event.clientX > 0 || event.clientY > 0),
      );
      menu.style.left = '0px';
      menu.style.top = '0px';
      menu.style.visibility = 'hidden';
      menu.hidden = false;
      const rect = menu.getBoundingClientRect();
      let left;
      let top;
      if (hasPoint) {
        left = Number(event.clientX);
        top = Number(event.clientY);
        if (top + rect.height > global.innerHeight - gutter) {
          top = Number(event.clientY) - rect.height;
        }
        if (left + rect.width > global.innerWidth - gutter) {
          left = Number(event.clientX) - rect.width;
        }
      } else {
        const trigger = row.querySelector('.tree-menu-button');
        if (trigger) {
          const anchor = trigger.getBoundingClientRect();
          const container = row.closest('.subnav, .ms-sidebar, #ms-mobile-workspace-tree');
          const cRect = container && typeof container.getBoundingClientRect === 'function'
            ? container.getBoundingClientRect()
            : null;
          const anchorRight = cRect && cRect.width > 0 && anchor.right > cRect.right
            ? cRect.right
            : anchor.right;
          left = anchorRight - rect.width;
          top = anchor.bottom + 4;
          if (top + rect.height > global.innerHeight - gutter) {
            top = anchor.top - rect.height - 4;
          }
        } else {
          left = rowRect.left + 16;
          top = rowRect.bottom;
        }
      }
      left = Math.max(gutter, Math.min(left, global.innerWidth - rect.width - gutter));
      top = Math.max(gutter, Math.min(top, global.innerHeight - rect.height - gutter));
      menu.style.left = Math.round(left) + 'px';
      menu.style.top = Math.round(top) + 'px';
      menu.style.visibility = '';
    },

    _sidebarMenuIcon(action) {
      if (action === 'new-window') {
        return '<svg class="ms-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
      }
      if (action === 'open-legacy-terminal') {
        return '<svg class="ms-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>';
      }
      if (action.indexOf('rename-') === 0) {
        return '<svg class="ms-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
      }
      return '<svg class="ms-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    },

    _showSidebarContextMenu(row, event) {
      this._hideSidebarContextMenu();
      global.AppShell.hideServerPicker();
      const serverId = row.dataset.serverId;
      const workspace = global.AppShell.workspace(serverId);
      const actions = (workspace && workspace.actions) || {};
      const entity = row.dataset.sidebarEntity;
      const entries = entity === 'session'
        ? [
          actions.createWindow && ['new-window', '新建窗口', false],
          actions.renameSession && ['rename-session', '重命名', false],
          actions.closeSession && ['close-session', '关闭', true],
        ]
        : [
          global.PanelSlots?.terminalViews?.list().length && ['open-legacy-terminal', '打开兼容终端', false],
          actions.renameWindow && ['rename-window', '重命名', false],
          actions.closeWindow && ['close-window', '关闭', true],
        ];
      const available = entries.filter(Boolean);
      if (available.length === 0) return;

      const label = (entity === 'session' ? '会话' : '窗口') + '操作';
      const trigger = row.querySelector('.tree-menu-button');

      if (global.ContextMenu && typeof global.ContextMenu.open === 'function') {
        const hasPoint = Boolean(
          event
          && Number.isFinite(event.clientX)
          && Number.isFinite(event.clientY)
          && (event.clientX > 0 || event.clientY > 0),
        );
        const contextPayload = {
          provider: row.dataset.provider || null,
          name: row.dataset.entityName || null,
        };
        const sessionId = row.dataset.session || '';
        const windowId = row.dataset.window || '';
        const items = [];
        available.forEach((entry, index) => {
          const [action, text, danger] = entry;
          if (danger && index > 0) items.push({ separator: true });
          items.push({
            id: action,
            label: text,
            icon: this._sidebarMenuIcon(action),
            danger: Boolean(danger),
            action: () => {
              const run = () => {
                if (action === 'new-window') return this._createWindow(serverId, sessionId, contextPayload);
                if (action === 'rename-session') return this._renameSession(serverId, sessionId, contextPayload);
                if (action === 'close-session') return this._closeSession(serverId, sessionId, contextPayload);
                if (action === 'open-legacy-terminal') {
                  this.allowLegacyTerminal(serverId, sessionId, windowId);
                  global.Router.go({ name: 'terminal', params: { serverId, sessionId, windowId } });
                  return undefined;
                }
                if (action === 'rename-window') return this._renameWindow(serverId, windowId, contextPayload);
                if (action === 'close-window') return this._closeWindow(serverId, windowId, contextPayload);
                return undefined;
              };
              Promise.resolve(run()).catch((err) => {
                global.AppShell.toast(err && err.message ? err.message : '操作失败');
              });
            },
          });
        });

        this._sidebarContextOrigin = row;
        this._sidebarContextUsingShared = true;
        if (trigger) trigger.setAttribute('aria-expanded', 'true');
        global.ContextMenu.open({
          label,
          items,
          x: hasPoint ? Number(event.clientX) : undefined,
          y: hasPoint ? Number(event.clientY) : undefined,
          anchor: hasPoint ? undefined : (trigger || row),
          returnFocus: trigger || row.querySelector('.tree-item') || row,
          onClose: () => {
            if (trigger) trigger.setAttribute('aria-expanded', 'false');
            if (this._sidebarContextOrigin === row) {
              this._sidebarContextClosedRow = row;
              this._sidebarContextClosedAt = Date.now();
              this._sidebarContextOrigin = null;
            }
            this._sidebarContextUsingShared = false;
          },
        });
        return;
      }

      const menu = this._ensureSidebarContextMenu();
      menu.classList.toggle('mobile-entity-menu', !!row.closest('#ms-mobile-workspace-sheet'));
      menu.setAttribute('aria-label', label);
      menu.innerHTML = available.map((entry) => {
        const action = entry[0];
        const icon = this._sidebarMenuIcon(action);
        return '<button type="button" role="menuitem" class="context-menu-item'
          + (entry[2] ? ' context-menu-item-danger' : '') + '" data-action="' + action + '"'
          + ' data-server-id="' + global.AppShell.escape(serverId) + '"'
          + ' data-provider="' + global.AppShell.escape(row.dataset.provider || '') + '"'
          + ' data-session="' + global.AppShell.escape(row.dataset.session || '') + '"'
          + ' data-window="' + global.AppShell.escape(row.dataset.window || '') + '"'
          + ' data-entity-name="' + global.AppShell.escape(row.dataset.entityName || '') + '">'
          + '<span class="context-menu-icon" aria-hidden="true">' + icon + '</span>'
          + entry[1] + '</button>';
      }).join('');
      this._sidebarContextOrigin = row;
      this._sidebarContextUsingShared = false;
      if (trigger) trigger.setAttribute('aria-expanded', 'true');
      this._positionSidebarContextMenu(menu, row, event);
      const first = menu.querySelector('[role="menuitem"]');
      if (first) first.focus();
    },

    _hasUnreadForServer(serverId, windowId, paneId) {
      if (!global.AgentStatus || typeof global.AgentStatus.getSnapshot !== 'function') return true;
      const snap = global.AgentStatus.getSnapshot(serverId);
      if (!snap) return false;
      if (paneId || windowId) {
        if (paneId && snap.panes && snap.panes[paneId]?.unread) return true;
        if (windowId && snap.windows && snap.windows[windowId]?.unread) return true;
        return false;
      }
      if (snap.windows) {
        for (const key in snap.windows) {
          if (snap.windows[key] && snap.windows[key].unread) return true;
        }
      }
      if (snap.panes) {
        for (const key in snap.panes) {
          if (snap.panes[key] && snap.panes[key].unread) return true;
        }
      }
      return false;
    },

    /** Single delegated listener for the whole shell. */
    _bindEvents() {
      const hasUnreadForServer = (serverId, windowId, paneId) => this._hasUnreadForServer(serverId, windowId, paneId);
      const acknowledgeCurrentTerminal = () => {
        if (global.document && global.document.visibilityState === 'hidden') return;
        if (!global.AgentStatus || typeof global.AgentStatus.acknowledge !== 'function') return;
        const selected = global.Blocks?.ui?.selectedContext?.();
        if (selected && selected.onTerminal && (selected.windowId || selected.paneId)) {
          const sid = selected.serverId || 'local';
          const wid = selected.windowId || '';
          const pid = selected.paneId || '';
          if (!hasUnreadForServer(sid, wid, pid)) return;
          global.AgentStatus.acknowledge(sid, { windowId: wid, paneId: pid });
          return;
        }
        const route = global.Router?.current?.();
        if (route && route.name === 'terminal' && route.params && route.params.windowId) {
          const sid = route.params.serverId || 'local';
          const wid = route.params.windowId;
          const pid = global.state?.currentPane || route.params.paneId || '';
          if (!hasUnreadForServer(sid, wid, pid)) return;
          global.AgentStatus.acknowledge(sid, { windowId: wid, paneId: pid });
        }
      };
      global.addEventListener('terminal-context-changed', (event) => {
        const ctx = event && event.detail;
        if (!ctx || !ctx.onTerminal) return;
        if (global.AgentStatus && typeof global.AgentStatus.acknowledge === 'function') {
          global.AgentStatus.acknowledge(ctx.serverId || 'local', {
            windowId: ctx.windowId,
            paneId: ctx.paneId,
          });
        }
        if (ctx.paneId && global.NotificationPanel && typeof global.NotificationPanel.markReadByPane === 'function') {
          global.NotificationPanel.markReadByPane(ctx.paneId);
        }
      });
      global.addEventListener('focus', acknowledgeCurrentTerminal);
      if (global.document && typeof global.document.addEventListener === 'function') {
        global.document.addEventListener('visibilitychange', () => {
          if (global.document.visibilityState === 'visible') acknowledgeCurrentTerminal();
        });
        const onTerminalInteraction = (event) => {
          const view = global.document.getElementById('ms-view');
          if (!view || !view.classList.contains('terminal-mode')) return;
          if (event && event.target && typeof view.contains === 'function' && !view.contains(event.target)) return;
          acknowledgeCurrentTerminal();
        };
        global.document.addEventListener('pointerdown', onTerminalInteraction);
        global.document.addEventListener('keydown', onTerminalInteraction);
      }
      global.addEventListener('terminal-views-changed', () => {
        global.AppShell.render();
        const route = global.Router.current();
        const sid = route?.params?.serverId || 'local';
        if (this._mountedTerminalView
          || global.PanelSlots?.terminalViews?.get(route?.name)
          || (route?.name === 'terminal' && !this._upgradingTerminalRoute
            && !this._isLegacyTerminalAllowed(sid, route.params?.sessionId, route.params?.windowId))) {
          this._onRoute(route).catch(err => this._reportRouteFailure(err));
        }
      });
      global.document.addEventListener('toggle', (event) => {
        const disclosure = event.target && event.target.dataset && event.target.dataset.disclosure;
        if (disclosure && global.ServersPage) {
          global.ServersPage._openDisclosures = global.ServersPage._openDisclosures || {};
          global.ServersPage._openDisclosures[disclosure] = Boolean(event.target.open);
        }
      }, true);
      global.document.addEventListener('input', (event) => {
        if (!global.Theme) return;
        if (event.target.id === 'appearance-accent-picker' && typeof global.Theme.setAccentOverride === 'function') {
          global.Theme.setAccentOverride(event.target.value);
          global.ServersPage?.updateAppearancePreview?.();
          return;
        }
        const sliderSpec = event.target.dataset && event.target.dataset.appearanceSlider;
        if (sliderSpec) {
          const parts = sliderSpec.split('.');
          const group = parts[0], key = parts[1];
          const val = Number(event.target.value);
          const out = global.document.getElementById(event.target.id + '-value');
          if (out) {
            const unit = event.target.dataset.unit || (group === 'wallpaper' ? '%' : '');
            out.textContent = (key === 'lineHeight' ? val.toFixed(2) : String(val)) + unit;
          }
          const patch = {};
          patch[key] = val;
          if (group === 'surface' && typeof global.Theme.setSurface === 'function') {
            global.Theme.setSurface(patch);
          } else if (group === 'terminal' && typeof global.Theme.setTerminalTypography === 'function') {
            global.Theme.setTerminalTypography(patch);
          } else if (group === 'glass' && typeof global.Theme.setGlass === 'function') {
            global.Theme.setGlass(patch);
          } else if (group === 'wallpaper' && typeof global.Theme.setWallpaper === 'function') {
            global.Theme.setWallpaper(patch);
          }
          global.ServersPage?.updateAppearancePreview?.();
        }
      });
      global.document.addEventListener('change', (event) => {
        if (!global.Theme) return;
        const target = event.target;
        if (target.id === 'wallpaper-upload-input' && target.files && target.files[0] && typeof global.Theme.uploadCustomWallpaper === 'function') {
          const file = target.files[0];
          target.value = '';
          global.Theme.uploadCustomWallpaper(file).then(() => {
            global.AppShell.toast('壁纸已上传并应用');
            if (!global.ServersPage?.refreshAppearanceSection?.(['surface'])) {
              return this._onRoute(global.Router.current());
            }
          }).catch((err) => {
            global.AppShell.toast(err && err.message ? err.message : '壁纸上传失败');
          });
          return;
        }
        const selectKey = target.dataset && target.dataset.appearanceSelect;
        if (selectKey === 'lightThemeId' && typeof global.Theme.setLightThemeId === 'function') {
          global.Theme.setLightThemeId(target.value);
          if (!global.ServersPage?.refreshAppearanceSection?.(['theme', 'surface'])) {
            this._onRoute(global.Router.current());
          }
          return;
        }
        if (selectKey === 'darkThemeId' && typeof global.Theme.setDarkThemeId === 'function') {
          global.Theme.setDarkThemeId(target.value);
          if (!global.ServersPage?.refreshAppearanceSection?.(['theme', 'surface'])) {
            this._onRoute(global.Router.current());
          }
        }
      });
      global.document.addEventListener('anymux-appearance-change', () => {
        if (this._handlingAppearanceAction) return;
        const route = global.Router && global.Router.current ? global.Router.current() : null;
        if (!route || route.name !== 'settings' || global.ServersPage?.settingsSection !== 'appearance') return;
        const active = global.document.activeElement;
        if (active && (active.type === 'range' || active.type === 'color' || active.id === 'theme-import-textarea')) return;
        if (!global.ServersPage?.refreshAppearanceSection?.(['theme', 'surface', 'terminal'])) {
          this._onRoute(route);
        }
      });
      let radarCloseTimer = null;
      const cancelRadarClose = () => {
        if (radarCloseTimer) {
          global.clearTimeout(radarCloseTimer);
          radarCloseTimer = null;
        }
      };
      const scheduleRadarClose = () => {
        cancelRadarClose();
        radarCloseTimer = global.setTimeout(() => {
          radarCloseTimer = null;
          global.AppShell?.hideRailRadarPopover?.();
        }, 120);
      };
      const radar = global.document.getElementById('ms-rail-radar');
      const radarPopover = global.document.getElementById('ms-rail-radar-popover');
      if (radar) {
        radar.addEventListener('mouseover', (event) => {
          const btn = event.target.closest('.radar-dot-btn');
          if (!btn) return;
          cancelRadarClose();
          if (typeof global.AppShell?.showRailRadarPopover === 'function') {
            global.AppShell.showRailRadarPopover(
              btn,
              btn.dataset.serverId || global.AppShell.activeServerId(),
              btn.dataset.session || '',
              btn.dataset.window || '',
            );
          }
        });
        radar.addEventListener('focusin', (event) => {
          const btn = event.target.closest('.radar-dot-btn');
          if (!btn) return;
          cancelRadarClose();
          if (typeof global.AppShell?.showRailRadarPopover === 'function') {
            global.AppShell.showRailRadarPopover(
              btn,
              btn.dataset.serverId || global.AppShell.activeServerId(),
              btn.dataset.session || '',
              btn.dataset.window || '',
            );
          }
        });
        radar.addEventListener('mouseleave', () => scheduleRadarClose());
        radar.addEventListener('focusout', (event) => {
          const next = event.relatedTarget;
          if (next && (radar.contains(next) || (radarPopover && radarPopover.contains(next)))) return;
          scheduleRadarClose();
        });
      }
      if (radarPopover) {
        radarPopover.addEventListener('mouseenter', () => cancelRadarClose());
        radarPopover.addEventListener('mouseleave', () => scheduleRadarClose());
      }
      global.document.addEventListener('pointerdown', (event) => {
        if (!event.target.closest('#ms-rail-radar-popover, #ms-rail-radar')) {
          cancelRadarClose();
          global.AppShell?.hideRailRadarPopover?.();
        }
      }, true);
      const sidebarContext = global.document.getElementById('ms-server-context');
      if (sidebarContext) {
        sidebarContext.addEventListener('mouseover', (event) => {
          const strip = event.target.closest('.sb-live-strip');
          if (!strip || (event.relatedTarget && strip.contains(event.relatedTarget))) return;
          if (typeof global.AppShell.setCrossWindowActivityFrozen === 'function') {
            global.AppShell.setCrossWindowActivityFrozen(global.AppShell.activeServerId(), true);
          }
        });
        sidebarContext.addEventListener('mouseout', (event) => {
          const strip = event.target.closest('.sb-live-strip');
          if (!strip || (event.relatedTarget && strip.contains(event.relatedTarget))) return;
          if (typeof global.AppShell.setCrossWindowActivityFrozen === 'function') {
            global.AppShell.setCrossWindowActivityFrozen(global.AppShell.activeServerId(), false);
          }
        });
        sidebarContext.addEventListener('focusin', (event) => {
          if (!event.target.closest('.sb-live-strip')) return;
          if (typeof global.AppShell.setCrossWindowActivityFrozen === 'function') {
            global.AppShell.setCrossWindowActivityFrozen(global.AppShell.activeServerId(), true);
          }
        });
        sidebarContext.addEventListener('focusout', (event) => {
          const strip = event.target.closest('.sb-live-strip');
          if (!strip || (event.relatedTarget && strip.contains(event.relatedTarget))) return;
          if (typeof global.AppShell.setCrossWindowActivityFrozen === 'function') {
            global.AppShell.setCrossWindowActivityFrozen(global.AppShell.activeServerId(), false);
          }
        });
      }
      global.document.addEventListener('click', (event) => {
        if (!event.target.closest('#ms-rail-radar-popover') || event.target.closest('#ms-rail-radar-popover .rail-radar-row')) {
          cancelRadarClose();
          global.AppShell?.hideRailRadarPopover?.();
        }
        for (const more of global.document.querySelectorAll('.workspace-terminal-more[open], .workspace-pane-picker[open]')) {
          if (!more.contains(event.target)) more.open = false;
        }
        const isMobileViewport = global.MobileUI ? global.MobileUI.isMobile() : global.innerWidth < 768;
        if (isMobileViewport) {
          for (const ops of global.document.querySelectorAll('.mobile-server-operations[open]')) {
            const insideOps = ops.contains(event.target);
            const clickedAction = insideOps && Boolean(event.target.closest('button, a[href]')) && !event.target.closest('summary');
            if (!insideOps || clickedAction) ops.open = false;
          }
        }
        const actionTarget = event.target.closest('[data-action]');
        if (!actionTarget || actionTarget.dataset.action !== 'workspace-entity-menu') {
          this._hideSidebarContextMenu();
        }
        const routeTarget = event.target.closest('[data-route]');
        if (routeTarget) {
          if (routeTarget.closest('#ms-mobile-workspace-sheet') || global.AppShell.isMobileWorkspaceOpen?.()) {
            global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
          }
          global.AppShell.hideServerPicker();
          if (routeTarget.hasAttribute('data-terminal-home') && typeof global.Router?.parse === 'function') {
            const currentRoute = global.Router.current();
            const targetRoute = global.Router.parse(routeTarget.dataset.route);
            const currentTerminalView = global.PanelSlots?.terminalViews?.get(currentRoute.name);
            const onTerminal = currentRoute.name === 'terminal' || Boolean(currentTerminalView);
            const currentServerId = (currentRoute.params && currentRoute.params.serverId) || 'local';
            const targetServerId = (targetRoute.params && targetRoute.params.serverId) || 'local';
            if (onTerminal && currentServerId === targetServerId && (currentRoute.name !== 'terminal' || currentRoute.params?.windowId)) {
              return;
            }
          }
          global.location.hash = routeTarget.dataset.route;
          return;
        }

        const toggleTarget = event.target.closest('[data-session-toggle]');
        if (toggleTarget) {
          global.Store.toggleSessionExpanded(
            global.AppShell.activeServerId(),
            toggleTarget.dataset.sessionToggle,
          );
          return;
        }

        const settingsTarget = event.target.closest('[data-settings-section]');
        if (settingsTarget) {
          global.ServersPage.settingsSection = settingsTarget.dataset.settingsSection;
          global.AppShell.render();
          this._onRoute(global.Router.current()).catch((err) => this._reportRouteFailure(err));
          return;
        }

        if (!actionTarget) {
          if (!event.target.closest('#ms-server-popover')) global.AppShell.hideServerPicker();
          return;
        }
        if (actionTarget.tagName === 'BUTTON' && actionTarget.type === 'submit' && actionTarget.closest('form.ms-modal-form')) {
          return;
        }
        this._handleAction(actionTarget.dataset.action, actionTarget, event).catch((err) => {
          global.AppShell.toast(err && err.message ? err.message : '操作失败');
        });
      });

      global.document.addEventListener('contextmenu', (event) => {
        const sidebar = event.target.closest('.ms-sidebar, #ms-mobile-workspace-tree');
        if (!sidebar) return;
        event.preventDefault();
        const row = event.target.closest('[data-sidebar-entity]');
        if (!row) {
          this._hideSidebarContextMenu();
          return;
        }
        this._showSidebarContextMenu(row, event);
      });
      if (global.ContextMenu && global.ContextMenu.installLongPress) {
        global.ContextMenu.installLongPress(
          global.document,
          '.ms-sidebar [data-sidebar-entity], #ms-mobile-workspace-tree [data-sidebar-entity]',
          (row, coords) => this._showSidebarContextMenu(row, coords),
        );
      }

      global.document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        cancelRadarClose();
        global.AppShell?.hideRailRadarPopover?.();
        for (const more of global.document.querySelectorAll('.workspace-terminal-more[open], .workspace-pane-picker[open]')) {
          more.open = false;
        }
        if (global.MobileUI ? global.MobileUI.isMobile() : global.innerWidth < 768) {
          for (const ops of global.document.querySelectorAll('.mobile-server-operations[open]')) {
            ops.open = false;
          }
        }
        const popover = global.document.getElementById('ms-server-popover');
        if (popover && !popover.hidden) {
          event.preventDefault();
          global.AppShell.hideServerPicker({ restoreFocus: true });
        } else {
          global.AppShell.hideServerPicker();
        }
        const menu = global.document.getElementById('ms-sidebar-context-menu');
        if (!menu || menu.hidden) return;
        event.preventDefault();
        this._hideSidebarContextMenu({ restoreFocus: true });
      });
      global.document.addEventListener('scroll', (event) => {
        const rawTarget = event && event.target;
        const targetEl = rawTarget && (rawTarget.nodeType === 1 ? rawTarget : rawTarget.parentElement);
        if (targetEl && typeof targetEl.closest === 'function') {
          if (targetEl.closest('.xterm, .terminal, .seam-pane, #ms-sidebar-context-menu, #ms-rail-radar-popover, .context-menu, #ms-server-popover')) {
            return;
          }
        }
        this._hideSidebarContextMenu();
        cancelRadarClose();
        global.AppShell?.hideRailRadarPopover?.();
      }, true);
      global.addEventListener('resize', () => {
        this._hideSidebarContextMenu();
        cancelRadarClose();
        global.AppShell?.hideRailRadarPopover?.();
        global.AppShell.hideServerPicker();
        if (!this._isMobileLayout()) global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
      });

      this._bindResizer();
      this._bindSidebarPaneDrop();
    },

    _bindSidebarPaneDrop() {
      const container = global.document.getElementById('ms-server-context')
        || global.document.querySelector('.ms-sidebar');
      if (!container || container._paneDropBound) return;
      container._paneDropBound = true;

      const ROW_SELECTOR = '.tree-window-row[data-sidebar-entity="window"], .tree-session-row[data-sidebar-entity="session"]';
      let activeDropRow = null;
      let hoverRow = null;
      let hoverDepth = 0;
      let hoverExpandTimer = null;
      let hoverExpandKey = null;
      let startedOwnDrag = false;
      let ownDragServerId = null;
      let activeDragSource = null;

      const normalizeEl = (node) => (node && (node.nodeType === 1 ? node : node.parentElement)) || null;
      const resolveDropRow = (node) => {
        const el = normalizeEl(node);
        if (!el || typeof el.closest !== 'function') return null;
        const direct = el.closest(ROW_SELECTOR);
        if (direct) return direct;
        const paneList = el.closest('.tree-pane-list[data-sidebar-pane-list="1"]');
        if (!paneList) return null;
        const prev = paneList.previousElementSibling;
        if (prev && prev.matches && prev.matches('.tree-window-row[data-sidebar-entity="window"]')
          && prev.dataset.serverId === paneList.dataset.serverId
          && prev.dataset.window === paneList.dataset.window) {
          return prev;
        }
        return Array.from(container.querySelectorAll('.tree-window-row[data-sidebar-entity="window"]'))
          .find((candidate) => (
            candidate.dataset.serverId === paneList.dataset.serverId
            && candidate.dataset.window === paneList.dataset.window
          )) || null;
      };
      const hasType = (dt, mime) => {
        const types = dt && dt.types;
        if (!types) return false;
        if (typeof types.contains === 'function') return types.contains(mime);
        if (typeof types.includes === 'function') return types.includes(mime);
        try { return Array.from(types).includes(mime); } catch (_e) { return false; }
      };
      const readDrag = (event) => {
        const dt = event && event.dataTransfer;
        const hasMime = hasType(dt, STAGE_PANE_MIME);
        if (!hasMime && hasType(dt, 'Files')) return null;

        const active = global.__anymuxPaneDrag;
        if (active && typeof active === 'object' && active.kind === 'stage-pane') {
          return active;
        }
        if (dt && typeof dt.getData === 'function') {
          try {
            const raw = dt.getData(STAGE_PANE_MIME);
            if (raw) {
              const parsed = JSON.parse(raw);
              if (parsed && typeof parsed === 'object' && parsed.kind === 'stage-pane') {
                return parsed;
              }
            }
          } catch (_e) { /* ignore unreadable or non-JSON drag payload */ }
        }
        return null;
      };
      const isCollapsedSessionRow = (row) => {
        if (!row) return false;
        const toggle = row.querySelector('[data-session-toggle]');
        if (toggle) return toggle.getAttribute('aria-expanded') === 'false';
        return row.getAttribute('aria-expanded') === 'false';
      };
      const isSameSessionSinglePane = (drag, targetSessionId) => {
        if (!drag || !targetSessionId || drag.sessionId !== targetSessionId) return false;
        if (drag.sourcePaneCount === null || drag.sourcePaneCount === undefined || drag.sourcePaneCount === '') {
          return false;
        }
        const count = Number(drag.sourcePaneCount);
        return Number.isFinite(count) && count <= 1;
      };
      const cancelHoverExpand = () => {
        if (hoverExpandTimer !== null) {
          global.clearTimeout(hoverExpandTimer);
          hoverExpandTimer = null;
        }
        hoverExpandKey = null;
      };
      const clearHighlight = () => {
        if (activeDropRow) {
          activeDropRow.classList.remove('is-pane-drop-target');
          activeDropRow = null;
        }
        for (const el of container.querySelectorAll('.is-pane-drop-target')) {
          el.classList.remove('is-pane-drop-target');
        }
      };
      const setHighlight = (row) => {
        if (activeDropRow === row && row && row.classList.contains('is-pane-drop-target')) return;
        clearHighlight();
        if (row) {
          row.classList.add('is-pane-drop-target');
          activeDropRow = row;
        }
      };
      const clearOwnDrag = () => {
        const dragServerId = ownDragServerId
          || (global.__anymuxPaneDrag && global.__anymuxPaneDrag.serverId)
          || null;
        if (activeDragSource) {
          activeDragSource.classList.remove('is-dragging-source');
          activeDragSource = null;
        }
        for (const el of container.querySelectorAll('.is-dragging-source')) {
          el.classList.remove('is-dragging-source');
        }
        if (startedOwnDrag) {
          startedOwnDrag = false;
          ownDragServerId = null;
          global.__anymuxPaneDrag = null;
          if (global.document && global.document.body && global.document.body.classList) {
            global.document.body.classList.remove('is-dragging-pane');
          }
          if (global.AppShell && typeof global.AppShell.setCrossWindowActivityFrozen === 'function') {
            const targetServerId = dragServerId
              || (typeof global.AppShell.activeServerId === 'function' ? global.AppShell.activeServerId() : null);
            if (targetServerId) global.AppShell.setCrossWindowActivityFrozen(targetServerId, false);
          }
        }
      };
      const clearAll = () => {
        cancelHoverExpand();
        clearHighlight();
        hoverRow = null;
        hoverDepth = 0;
      };
      const handleDragEnd = () => {
        const dragServerId = ownDragServerId
          || (global.__anymuxPaneDrag && global.__anymuxPaneDrag.serverId)
          || (global.AppShell && typeof global.AppShell.activeServerId === 'function' ? global.AppShell.activeServerId() : null);
        clearAll();
        clearOwnDrag();
        if (dragServerId && global.AppShell && typeof global.AppShell.setCrossWindowActivityFrozen === 'function') {
          global.AppShell.setCrossWindowActivityFrozen(dragServerId, false);
        }
      };
      const scheduleHoverExpand = (row, serverId, sessionId) => {
        const key = serverId + '\0' + sessionId;
        if (hoverExpandKey === key && hoverExpandTimer !== null) return;
        cancelHoverExpand();
        hoverExpandKey = key;
        hoverExpandTimer = global.setTimeout(() => {
          hoverExpandTimer = null;
          hoverExpandKey = null;
          const wasHighlighted = Boolean(row && row.classList.contains('is-pane-drop-target'));
          if (global.Store && typeof global.Store.setSessionExpanded === 'function') {
            global.Store.setSessionExpanded(serverId, sessionId, true);
          } else if (global.Store && typeof global.Store.toggleSessionExpanded === 'function') {
            if (!global.Store.isSessionExpanded || !global.Store.isSessionExpanded(serverId, sessionId)) {
              global.Store.toggleSessionExpanded(serverId, sessionId);
            }
          }
          if (wasHighlighted && row && !row.isConnected) {
            const replacement = Array.from(
              container.querySelectorAll('.tree-session-row[data-sidebar-entity="session"]'),
            ).find((candidate) => (
              candidate.dataset.serverId === serverId && candidate.dataset.session === sessionId
            ));
            if (replacement) {
              setHighlight(replacement);
              hoverRow = replacement;
            }
          }
        }, SIDEBAR_HOVER_EXPAND_MS);
      };
      const evaluateTarget = (row, drag) => {
        if (!row || !drag) return { kind: null, canDrop: false, canExpand: false };
        const entity = row.dataset.sidebarEntity;
        const provider = row.dataset.provider;
        const serverId = row.dataset.serverId;
        if (provider !== 'tmux' || !serverId || serverId !== drag.serverId) {
          return { kind: entity, canDrop: false, canExpand: false };
        }
        if (entity === 'window') {
          const targetWindowId = row.dataset.window;
          const canDrop = Boolean(targetWindowId) && targetWindowId !== drag.windowId;
          return { kind: 'window', serverId, targetWindowId, canDrop, canExpand: false };
        }
        if (entity === 'session') {
          const targetSessionId = row.dataset.session;
          if (!targetSessionId) return { kind: 'session', canDrop: false, canExpand: false };
          const canExpand = isCollapsedSessionRow(row);
          const canDrop = !isSameSessionSinglePane(drag, targetSessionId);
          return { kind: 'session', serverId, targetSessionId, canDrop, canExpand };
        }
        return { kind: null, canDrop: false, canExpand: false };
      };

      container.addEventListener('dragstart', (event) => {
        const targetEl = normalizeEl(event.target);
        const source = targetEl && typeof targetEl.closest === 'function'
          ? targetEl.closest('[data-pane-drag="1"]')
          : null;
        if (!source) return;
        const provider = source.dataset.provider;
        const serverId = source.dataset.serverId;
        const sessionId = source.dataset.session || null;
        const windowId = source.dataset.window;
        const paneId = source.dataset.pane;
        if (provider !== 'tmux' || !serverId || !windowId || !paneId) return;

        const parsedCount = Number(source.dataset.paneCount);
        const sourcePaneCount = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 1;
        const dragPayload = {
          kind: 'stage-pane',
          serverId,
          sessionId,
          windowId,
          paneId,
          paneIds: [paneId],
          groupId: null,
          stageGroup: null,
          sourcePaneCount,
        };

        global.__anymuxPaneDrag = dragPayload;
        startedOwnDrag = true;
        ownDragServerId = serverId;
        activeDragSource = source;
        source.classList.add('is-dragging-source');
        if (global.document && global.document.body && global.document.body.classList) {
          global.document.body.classList.add('is-dragging-pane');
        }

        const dt = event.dataTransfer;
        if (dt) {
          try { dt.effectAllowed = 'move'; } catch (_e) { /* ignore */ }
          if (typeof dt.setData === 'function') {
            try { dt.setData('text/plain', 'stage-pane:' + paneId); } catch (_e) { /* ignore */ }
            try { dt.setData(STAGE_PANE_MIME, JSON.stringify(dragPayload)); } catch (_e) { /* ignore */ }
          }
        }
      });

      container.addEventListener('dragenter', (event) => {
        const drag = readDrag(event);
        if (!drag) return;
        const row = resolveDropRow(event.target);
        if (!row) {
          clearAll();
          return;
        }
        if (row === hoverRow) {
          hoverDepth += 1;
        } else {
          if (activeDropRow && activeDropRow !== row) clearHighlight();
          if (hoverRow && hoverRow !== row) cancelHoverExpand();
          hoverRow = row;
          hoverDepth = 1;
        }
      });

      container.addEventListener('dragover', (event) => {
        const drag = readDrag(event);
        if (!drag) {
          if (activeDropRow || hoverExpandTimer !== null || hoverRow) clearAll();
          return;
        }
        const row = resolveDropRow(event.target);
        if (!row) {
          clearAll();
          return;
        }
        if (row !== hoverRow) {
          hoverRow = row;
          hoverDepth = 0;
        }
        const result = evaluateTarget(row, drag);
        if (result.canExpand) {
          scheduleHoverExpand(row, result.serverId, result.targetSessionId);
        } else {
          cancelHoverExpand();
        }
        if (!result.canDrop) {
          clearHighlight();
          return;
        }
        event.preventDefault();
        if (event.dataTransfer) {
          try { event.dataTransfer.dropEffect = 'move'; } catch (_e) { /* ignore read-only dropEffect */ }
        }
        setHighlight(row);
      });

      container.addEventListener('dragleave', (event) => {
        const drag = readDrag(event);
        if (!drag && !activeDropRow && hoverExpandTimer === null && !hoverRow) return;
        const row = resolveDropRow(event.target);
        const nextEl = normalizeEl(event.relatedTarget);
        if (!row) {
          if (!nextEl || !container.contains(nextEl)) clearAll();
          return;
        }
        if (nextEl && (row.contains(nextEl) || resolveDropRow(nextEl) === row)) {
          hoverDepth = Math.max(0, hoverDepth - 1);
          return;
        }
        if (!nextEl && row === hoverRow && hoverDepth > 1) {
          hoverDepth -= 1;
          return;
        }
        const isSameSessionTimer = row.dataset.sidebarEntity === 'session'
          && hoverExpandKey === (row.dataset.serverId + '\0' + row.dataset.session);
        if (row === hoverRow || isSameSessionTimer) {
          hoverRow = null;
          hoverDepth = 0;
          cancelHoverExpand();
        }
        if (row === activeDropRow) {
          clearHighlight();
        }
      });

      container.addEventListener('drop', (event) => {
        const drag = readDrag(event);
        if (!drag) {
          if (activeDropRow || hoverExpandTimer !== null || hoverRow) clearAll();
          return;
        }
        const row = resolveDropRow(event.target);
        const result = evaluateTarget(row, drag);
        clearAll();
        if (!result.canDrop) return;

        event.preventDefault();
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        clearOwnDrag();

        const moveFn = global.Workbench && global.Workbench.movePanesToTarget;
        if (typeof moveFn !== 'function') return;

        const payload = result.kind === 'window'
          ? {
            serverId: result.serverId,
            sourceWindowId: drag.windowId,
            paneId: drag.paneId,
            paneIds: drag.paneIds,
            targetWindowId: result.targetWindowId,
            stageGroup: drag.stageGroup,
            groupId: drag.groupId,
            targetLabel: row.dataset.entityName,
          }
          : {
            serverId: result.serverId,
            sourceWindowId: drag.windowId,
            paneId: drag.paneId,
            paneIds: drag.paneIds,
            targetSessionId: result.targetSessionId,
            stageGroup: drag.stageGroup,
            groupId: drag.groupId,
            targetLabel: row.dataset.entityName,
          };

        Promise.resolve(moveFn.call(global.Workbench, payload)).catch((err) => {
          // eslint-disable-next-line no-console
          console.error('[MsApp] sidebar pane drop failed:', err);
        });
      });

      global.document.addEventListener('dragend', handleDragEnd);
      global.addEventListener('dragend', handleDragEnd);
    },

    _bindResizer() {
      const resizer = global.document.querySelector('.sidebar-resizer');
      if (!resizer) return;
      let pendingWidth = null;
      let dragWidth = null;
      let rafId = null;
      const flushPreview = () => {
        rafId = null;
        if (pendingWidth === null) return;
        dragWidth = global.AppShell.setSidebarWidth(pendingWidth, { commit: false });
        pendingWidth = null;
      };
      const schedulePreview = (clientX) => {
        pendingWidth = clientX;
        if (rafId !== null) return;
        if (typeof global.requestAnimationFrame === 'function') {
          rafId = global.requestAnimationFrame(flushPreview);
        } else {
          flushPreview();
        }
      };
      const finishResize = (event) => {
        if (!this._resizing) return;
        this._resizing = false;
        if (rafId !== null && typeof global.cancelAnimationFrame === 'function') {
          global.cancelAnimationFrame(rafId);
          rafId = null;
        }
        const finalWidth = pendingWidth !== null ? pendingWidth : dragWidth;
        pendingWidth = null;
        dragWidth = null;
        const app = global.document.querySelector('.ms-app');
        if (app) app.classList.remove('resizing-sidebar');
        if (event && event.pointerId !== undefined) {
          try {
            resizer.releasePointerCapture(event.pointerId);
          } catch (_e) { /* pointer already released */ }
        }
        if (finalWidth !== null && Number.isFinite(finalWidth)) {
          global.AppShell.setSidebarWidth(finalWidth, { commit: true });
        }
      };
      resizer.addEventListener('pointerdown', (event) => {
        if (this._isMobileLayout()) return;
        this._resizing = true;
        global.AppShell.setSidebarCollapsed(false);
        const app = global.document.querySelector('.ms-app');
        if (app) app.classList.add('resizing-sidebar');
        if (typeof resizer.setPointerCapture === 'function') {
          try { resizer.setPointerCapture(event.pointerId); } catch (_e) { /* ignore */ }
        }
        schedulePreview(event.clientX);
      });
      resizer.addEventListener('pointermove', (event) => {
        if (this._resizing) schedulePreview(event.clientX);
      });
      resizer.addEventListener('pointerup', finishResize);
      resizer.addEventListener('pointercancel', finishResize);
      resizer.addEventListener('lostpointercapture', finishResize);
      resizer.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return;
        event.preventDefault();
        global.AppShell.setSidebarCollapsed(false);
        const current = global.Store.getState().ui.sidebarWidth;
        const next = event.key === 'Home'
          ? global.Store.SIDEBAR_DEFAULT_WIDTH
          : current + (event.key === 'ArrowLeft' ? -12 : 12);
        global.AppShell.setSidebarWidth(next);
      });
    },

    async _handleAction(action, node, event) {
      const isPickerTrigger = action === 'server-switcher' || action === 'mobile-server'
        || action === 'session-switcher' || action === 'window-switcher' || action === 'pane-switcher';
      if ((node.closest && node.closest('#ms-server-popover')) || !isPickerTrigger) {
        global.AppShell.hideServerPicker();
      }
      const row = node.closest('[data-sidebar-entity]');
      const serverId = node.dataset.serverId || (row && row.dataset.serverId) || global.AppShell.activeServerId();
      const entityContext = {
        provider: node.dataset.provider || (row && row.dataset.provider) || null,
        name: node.dataset.entityName || (row && row.dataset.entityName) || null,
      };

      const owner = (global.PanelSlots?.terminalViews?.list() || []).find((entry) => {
        if (!entry.actions?.[action]) return false;
        if (action === 'new-pane') {
          if (typeof entry.available === 'function' && !entry.available(serverId)) return false;
          if (typeof entry.windowAction === 'function' && !entry.windowAction(serverId)) return false;
          if (typeof global.Workbench?.available === 'function' && !global.Workbench.available(serverId)) return false;
        }
        return true;
      });
      if (owner) {
        if (global.AppShell.isMobileWorkspaceOpen?.()) {
          global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        }
        const generation = this._routeGeneration, route = global.Router.current();
        await owner.actions[action]({ serverId, node, row,
          isCurrent: () => generation === this._routeGeneration && global.Router.isSame(global.Router.current(), route) });
        return;
      }

      if (action === 'open-legacy-terminal') {
        const sessionId = node.dataset.session || (row && row.dataset.session);
        const windowId = node.dataset.window || (row && row.dataset.window);
        if (global.AppShell.isMobileWorkspaceOpen?.()) {
          global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        }
        this.allowLegacyTerminal(serverId, sessionId, windowId);
        global.Router.go({ name: 'terminal', params: { serverId, sessionId, windowId } });
        return;
      }

      if (action === 'detach-status') {
        const route = global.Router.current();
        if (route.name !== 'server') return;
        const url = new URL(global.location.href);
        url.searchParams.set('standalone', route.params.section === 'agents' ? 'agents' : 'status');
        url.hash = global.Router.serialize(route);
        global.open(url.href, '_blank');
        return;
      }
      if (action === 'workspace-entity-menu') {
        if (row && row === this._sidebarContextOrigin) {
          this._hideSidebarContextMenu({ restoreFocus: true });
        } else if (row && row === this._sidebarContextClosedRow && Date.now() - (this._sidebarContextClosedAt || 0) < 250) {
          this._sidebarContextClosedRow = null;
          const trigger = row.querySelector('.tree-menu-button');
          if (trigger && trigger.isConnected) trigger.focus();
        } else if (row) {
          this._sidebarContextClosedRow = null;
          this._showSidebarContextMenu(row, {});
        }
        return;
      }
      if (action === 'server-switcher' || action === 'mobile-server') {
        const anchor = node.closest('#ms-mobile-workspace-sheet')
          ? global.AppShell._mobileWorkspaceTrigger() : node;
        global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        global.AppShell.showServerPicker(anchor);
        return;
      }
      if (action === 'session-switcher') {
        global.AppShell.showSessionPicker(node, serverId, node.dataset.session || null);
        return;
      }
      if (action === 'window-switcher') {
        global.AppShell.showWindowPicker(node, serverId, node.dataset.session || null, node.dataset.window || null);
        return;
      }
      if (action === 'pane-switcher') {
        global.AppShell.showPanePicker(
          node,
          serverId,
          node.dataset.session || null,
          node.dataset.window || null,
          node.dataset.pane || null,
        );
        return;
      }
      if (action === 'new-pane') {
        if (global.AppShell.isMobileWorkspaceOpen?.()) {
          global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        }
        const sessionId = node.dataset.session || null;
        const windowId = node.dataset.window || null;
        const workspace = global.AppShell.workspace(serverId);
        const session = global.AppShell._findSession(workspace, sessionId);
        const win = global.AppShell._findWindow(session, windowId);
        const activePane = (win && global.AppShell._findPane(win, node.dataset.pane || null)) || null;
        if (session && win && global.Api && typeof global.Api.post === 'function') {
          const url = typeof global.Api.workspaceUrl === 'function'
            ? global.Api.workspaceUrl(serverId, '/windows/' + encodeURIComponent(win.id) + '/panes')
            : global.Api.nodeUrl(serverId, '/api/workspace/windows/' + encodeURIComponent(win.id) + '/panes');
          const created = await global.Api.post(url, {
            ...(activePane ? { paneId: activePane.id } : {}),
            direction: 'horizontal',
          });
          await this.refreshWorkspace(serverId);
          const nextPaneId = (created && (created.paneId || created.id)) || undefined;
          if (nextPaneId) {
            global.Router.go({
              name: 'terminal',
              params: { serverId, sessionId: session.id, windowId: win.id, paneId: nextPaneId },
            });
            return;
          }
          await this._onRoute(global.Router.current());
          return;
        }
        const splitBtn = global.document.querySelector('.terminal-split-btn');
        if (splitBtn && typeof splitBtn.click === 'function') splitBtn.click();
        return;
      }
      if (action === 'mobile-search') {
        global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        global.AppShell.hideServerPicker();
        if (global.NotificationPanel && global.NotificationPanel.close) global.NotificationPanel.close();
        if (global.CommandPalette) global.CommandPalette.open(node);
        return;
      }
      if (action === 'mobile-files') {
        const route = global.Router.current();
        const server = global.AppShell.server(serverId);
        const paneId = global.AppShell.mobilePaneId(route);
        if ((route.name !== 'terminal' && !global.PanelSlots?.terminalViews?.get(route.name)) || !server || !paneId) return;
        global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        if (global.FilePreview) {
          global.FilePreview.openFile('.', paneId, { source: { serverId, paneId } });
        }
        return;
      }
      if (action === 'mobile-workspace') {
        global.AppShell.toggleMobileWorkspaceSheet();
        return;
      }
      if (action === 'mobile-workspace-close') {
        global.AppShell.closeMobileWorkspaceSheet();
        return;
      }
      if (action === 'sidebar-toggle') {
        const app = global.document.querySelector('.ms-app');
        global.AppShell.setSidebarCollapsed(!app.classList.contains('sidebar-collapsed'));
        return;
      }
      if (action === 'notifications') {
        global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        global.AppShell.hideServerPicker();
        if (global.NotificationPanel) global.NotificationPanel.render(event, node);
        return;
      }
      if (action === 'probe') {
        global.AppShell.toast('正在检测 TCP、SSH、认证、指标和 tmux 能力…');
        await global.Api.post(global.Api.serverPath(serverId, '/probe'));
        await this.refreshServers();
        await this.refreshWorkspace(serverId);
        await this._onRoute(global.Router.current());
        return;
      }
      if (action === 'add-server') {
        global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        this.openAddServer();
        return;
      }
      const refreshAppearance = async (parts) => {
        if (!global.ServersPage?.refreshAppearanceSection?.(parts)) {
          await this._onRoute(global.Router.current());
        }
      };
      if (action === 'set-theme' || action === 'set-theme-mode' || action === 'set-accent' || action === 'reset-accent'
        || action === 'export-theme-json' || action === 'toggle-import-theme' || action === 'submit-import-theme'
        || action === 'delete-custom-theme' || action === 'set-surface-mode' || action === 'set-wallpaper-source'
        || action === 'set-wallpaper' || action === 'trigger-upload-wallpaper' || action === 'delete-wallpaper'
        || action === 'set-wallpaper-fit' || action === 'set-web-preset' || action === 'set-native-glass-engine'
        || action === 'set-cursor-style' || action === 'toggle-cursor-blink'
        || action === 'reset-terminal-font-offsets' || action === 'reset-appearance') {
        this._handlingAppearanceAction = true;
        try {
          if (action === 'set-theme') {
            if (global.Theme && node.dataset.theme) {
              const surf = typeof global.Theme.getSurface === 'function' ? global.Theme.getSurface() : null;
              const follow = Boolean(surf && surf.mode === 'wallpaper' && surf.wallpaperSource !== 'custom');
              global.Theme.apply(node.dataset.theme, follow ? { wallpaperFollow: true } : undefined);
            }
            await refreshAppearance(['theme']);
            return;
          }
          if (action === 'set-theme-mode') {
            if (global.Theme?.setThemeMode && node.dataset.mode) global.Theme.setThemeMode(node.dataset.mode);
            await refreshAppearance(['theme', 'surface']);
            return;
          }
          if (action === 'set-accent') {
            if (global.Theme?.setAccentOverride && node.dataset.accent) global.Theme.setAccentOverride(node.dataset.accent);
            await refreshAppearance(['theme']);
            return;
          }
          if (action === 'reset-accent') {
            if (global.Theme?.setAccentOverride) global.Theme.setAccentOverride(null);
            await refreshAppearance(['theme']);
            return;
          }
          if (action === 'export-theme-json') {
            if (global.Theme?.exportThemeJson) {
              const jsonText = global.Theme.exportThemeJson();
              if (global.navigator?.clipboard?.writeText) {
                try { await global.navigator.clipboard.writeText(jsonText); } catch (_err) { /* clipboard optional */ }
              }
              global.AppShell.toast('已复制当前主题 JSON 到剪贴板');
            }
            return;
          }
          if (action === 'toggle-import-theme') {
            global.ServersPage._showImportPanel = !global.ServersPage._showImportPanel;
            const panel = global.document.getElementById('theme-import-panel');
            if (panel) panel.hidden = !global.ServersPage._showImportPanel;
            const trigger = global.document.querySelector('[data-action="toggle-import-theme"]');
            if (trigger) trigger.setAttribute('aria-expanded', String(global.ServersPage._showImportPanel));
            return;
          }
          if (action === 'submit-import-theme') {
            const area = global.document.getElementById('theme-import-textarea');
            if (!area || !global.Theme?.importThemeJson) return;
            try {
              const imported = global.Theme.importThemeJson(area.value);
              global.ServersPage._showImportPanel = false;
              global.AppShell.toast('已导入主题：' + imported.name);
              await refreshAppearance(['theme', 'surface']);
            } catch (err) {
              global.AppShell.toast(err && err.message ? err.message : '导入失败');
            }
            return;
          }
          if (action === 'delete-custom-theme') {
            if (global.Theme?.deleteCustomTheme && node.dataset.theme) {
              global.Theme.deleteCustomTheme(node.dataset.theme);
              await refreshAppearance(['theme', 'surface']);
            }
            return;
          }
          if (action === 'set-surface-mode') {
            if (global.Theme?.setSurface && node.dataset.mode) {
              global.Theme.setSurface({ mode: node.dataset.mode });
              await refreshAppearance(['surface']);
            }
            return;
          }
          if (action === 'set-wallpaper-source') {
            if (global.Theme?.setSurface && node.dataset.source) {
              global.Theme.setSurface({ mode: 'wallpaper', wallpaperSource: node.dataset.source, wallpaperId: null });
              await refreshAppearance(['surface']);
            }
            return;
          }
          if (action === 'set-wallpaper') {
            if (global.Theme?.setSurface) {
              const wpSource = node.dataset.wpSource || (node.dataset.wpMode === 'custom' ? 'custom' : 'builtin');
              global.Theme.setSurface({ mode: 'wallpaper', wallpaperSource: wpSource, wallpaperId: node.dataset.wpId || null });
              await refreshAppearance(['surface']);
            }
            return;
          }
          if (action === 'trigger-upload-wallpaper') {
            const input = global.document.getElementById('wallpaper-upload-input');
            if (input) input.click();
            return;
          }
          if (action === 'delete-wallpaper') {
            if (global.Theme?.deleteCustomWallpaper && node.dataset.wpId) {
              await global.Theme.deleteCustomWallpaper(node.dataset.wpId);
              global.AppShell.toast('已删除自定义壁纸');
              await refreshAppearance(['surface']);
            }
            return;
          }
          if (action === 'set-wallpaper-fit') {
            if (global.Theme?.setSurface && node.dataset.fit) {
              global.Theme.setSurface({ wallpaperFit: node.dataset.fit });
              await refreshAppearance(['surface']);
            }
            return;
          }
          if (action === 'set-web-preset') {
            if (global.Theme?.applyWebPreset && node.dataset.preset) {
              global.Theme.applyWebPreset(node.dataset.preset);
              await refreshAppearance(['surface']);
            }
            return;
          }
          if (action === 'set-native-glass-engine') {
            if (global.Theme?.setSurface && node.dataset.engine) {
              global.Theme.setSurface({ nativeEngine: node.dataset.engine });
              await refreshAppearance(['surface']);
            }
            return;
          }
          if (action === 'set-cursor-style') {
            if (global.Theme?.setTerminalTypography && node.dataset.cursor) {
              global.Theme.setTerminalTypography({ cursorStyle: node.dataset.cursor });
              await refreshAppearance(['terminal']);
            }
            return;
          }
          if (action === 'toggle-cursor-blink') {
            node.setAttribute('aria-checked', String(Boolean(node.checked)));
            if (global.Theme?.setTerminalTypography) {
              global.Theme.setTerminalTypography({ cursorBlink: Boolean(node.checked) });
              global.ServersPage?.updateAppearancePreview?.();
            }
            return;
          }
          if (action === 'reset-terminal-font-offsets') {
            global.document.dispatchEvent(new global.CustomEvent('anymux-reset-font-offsets'));
            global.AppShell.toast('已重置各窗口临时字号偏移');
            return;
          }
          if (action === 'reset-appearance') {
            if (global.Theme?.resetAppearance) {
              global.Theme.resetAppearance();
              global.AppShell.toast('已恢复默认外观设置');
              await refreshAppearance(['theme', 'surface', 'terminal']);
            }
            return;
          }
        } finally {
          this._handlingAppearanceAction = false;
        }
      }
      if (action === 'toggle-monitor-page') {
        const key = node.dataset.uiKey;
        if (key !== 'showPerformance' && key !== 'showAgents' && key !== 'showClaude' && key !== 'showCodex') return;
        const patch = {};
        patch[key] = node.checked;
        global.Store.setUi(patch);
        await this._onRoute(global.Router.current());
        return;
      }
      if (action === 'set-agent-quota-mode') {
        const mode = node.dataset.mode;
        if (mode !== 'always' && mode !== 'warn-only' && mode !== 'off') return;
        global.Store.setUi({ agentQuotaMode: mode });
        await this._onRoute(global.Router.current());
        return;
      }
      if (action === 'set-agent-quota-metric') {
        const metric = node.dataset.metric;
        if (metric !== 'used' && metric !== 'remaining') return;
        global.Store.setUi({ agentQuotaMetric: metric });
        await this._onRoute(global.Router.current());
        return;
      }
      if (action === 'toggle-agent-quota-provider') {
        const pid = node.dataset.providerId;
        if (!pid) return;
        const current = Array.isArray(global.Store.getState().ui?.agentQuotaHiddenProviders)
          ? global.Store.getState().ui.agentQuotaHiddenProviders.slice()
          : [];
        const next = node.checked
          ? current.filter((id) => id !== pid)
          : [...new Set([...current, pid])];
        global.Store.setUi({ agentQuotaHiddenProviders: next });
        if (global.AgentQuotaTelemetry && typeof global.AgentQuotaTelemetry.syncDisabledProviders === 'function') {
          global.AgentQuotaTelemetry.syncDisabledProviders(serverId || undefined, next);
        }
        await this._onRoute(global.Router.current());
        return;
      }
      if (action === 'logout') {
        if (global.Auth) global.Auth.logout();
        return;
      }
      if (action === 'edit-server') {
        global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        this.openEditServer(serverId);
        return;
      }
      if (action === 'submit-edit-server') {
        await this._submitEditServer(serverId);
        return;
      }
      if (action === 'rename-session') {
        await this._renameSession(serverId, node.dataset.session, entityContext);
        return;
      }
      if (action === 'close-session') {
        await this._closeSession(serverId, node.dataset.session, entityContext);
        return;
      }
      if (action === 'rename-window') {
        await this._renameWindow(serverId, node.dataset.window, entityContext);
        return;
      }
      if (action === 'close-window') {
        await this._closeWindow(serverId, node.dataset.window, entityContext);
        return;
      }
      if (action === 'close-modal') {
        this.closeModal();
        return;
      }
      if (action === 'submit-server') {
        await this._submitServer();
        return;
      }
      if (action === 'new-session') {
        await this._createSession(serverId);
        return;
      }
      if (action === 'new-window') {
        await this._createWindow(serverId, node.dataset.session, entityContext);
        return;
      }
      if (action === 'install-node') {
        const prepare = node.closest('.install-node-card')?.querySelector('[data-prepare-mosh]');
        await this._installNode(serverId, prepare ? { skipMosh: !prepare.checked } : {});
        return;
      }
      if (action === 'install-mosh') {
        await this._installMosh(serverId);
        return;
      }
      if (action === 'scan-host-key') {
        await this._scanHostKey(serverId);
        return;
      }
      if (action === 'trust-host-key') {
        await this._trustHostKey(serverId, node.dataset.fingerprint);
        return;
      }
      if (action === 'delete-server') {
        await this._deleteServer(serverId);
      }
    },

    async _createSession(serverId) {
      const server = global.AppShell.server(serverId) || {};
      const name = await promptDialog({
        title: '在 ' + (server.name || serverId) + ' 新建会话',
        placeholder: '会话名称',
        confirmText: '创建',
      });
      if (!name) return;
      const created = await global.Api.post(global.Api.workspaceUrl(serverId, '/sessions'), { name });
      await this.refreshWorkspace(serverId);
      if (created && created.id) {
        const workspace = global.AppShell.workspace(serverId);
        const session = global.AppShell._findSession(workspace, created.id);
        const win = session && ((created.windowId && global.AppShell._findWindow(session, created.windowId)) || (session.windows || [])[0]);
        const windowId = created.windowId || (win && win.id);
        const paneId = created.paneId || (win && win.panes && win.panes[0] && win.panes[0].id);
        global.Store.setSessionExpanded(serverId, created.id, true);
        if (windowId) {
          global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
          global.Router.go({
            name: 'terminal',
            params: { serverId, sessionId: created.id, windowId, ...(paneId ? { paneId } : {}) },
          });
          return;
        }
      }
      await this._onRoute(global.Router.current());
    },

    async _createWindow(serverId, sessionId, context = {}) {
      if (!sessionId) return;
      const name = await promptDialog({
        title: '新建窗口',
        placeholder: '窗口名称（可留空）',
        confirmText: '创建',
      });
      if (name === null) return;
      const path = global.Api.workspaceUrl(serverId, '/sessions/' + encodeURIComponent(sessionId) + '/windows');
      const created = await global.Api.post(path, name ? { name } : {});
      await this.refreshWorkspace(serverId);
      if (created && created.id) {
        const workspace = global.AppShell.workspace(serverId);
        const session = global.AppShell._findSession(workspace, sessionId);
        const win = global.AppShell._findWindow(session, created.id);
        const paneId = created.paneId || (win && win.panes && win.panes[0] && win.panes[0].id);
        global.Store.setSessionExpanded(serverId, sessionId, true);
        global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        global.Router.go({
          name: 'terminal',
          params: { serverId, sessionId, windowId: created.id, ...(paneId ? { paneId } : {}) },
        });
        return;
      }
      await this._onRoute(global.Router.current());
    },

    installJob(serverId) {
      return this._installJobs[serverId] || null;
    },

    /** Re-renders the server page if it is the one in view. */
    _rerenderServer(serverId) {
      const route = global.Router.current();
      if (route && route.name === 'server' && route.params && route.params.serverId === serverId) {
        this._onRoute(route).catch((err) => this._reportRouteFailure(err));
      }
    },

    _installPath(serverId, operation) {
      return global.Api.serverPath(serverId, operation === 'mosh' ? '/components/mosh/install' : '/node/install');
    },

    /** Recover the server's job after reloading this page without starting an installation. */
    async _restoreInstallJob(serverId, route, generation) {
      if (this._installJobs[serverId] || this._installReads[serverId]) return;
      // Installing is this hub's node-installer plugin.
      if (global.PanelSlots && !global.PanelSlots.hasPlugin('node-installer')) return;
      this._installReads[serverId] = true;
      try {
        const status = await global.Api.get(this._installPath(serverId, 'node'));
        if (generation !== this._routeGeneration || !global.Router.isSame(global.Router.current(), route)) return;
        if (!status || !status.state) return;
        this._installJobs[serverId] = { ...status };
        if (status.operation === 'mosh' && status.state === 'succeeded' && status.result === 'ready') {
          this._waitMoshCapability(serverId, this._installJobs[serverId]);
        }
        if (status.state !== 'idle') this._rerenderServer(serverId);
        if (status.state === 'running') this._pollInstall(serverId);
      } catch (_err) {
        // The page keeps its measured capabilities; a failed read is no installation result.
      } finally {
        delete this._installReads[serverId];
      }
    },

    _installNode(serverId, options = {}) {
      return this._startInstall(serverId, 'node', options);
    },

    _installMosh(serverId, options = {}) {
      return this._startInstall(serverId, 'mosh', options);
    },

    /** The existing health refresh repaints only this card, never the terminal or workspace. */
    _updateMoshCard(serverId) {
      const server = global.AppShell.server(serverId);
      if (!server) return;
      const health = global.AppShell.health(serverId);
      const caps = health.capabilities || {};
      const ready = caps.mosh?.available && (server.kind !== 'local'
        || caps.moshClient?.available || caps.moshClient?.reason === 'client_platform');
      const job = this._installJobs[serverId];
      if (ready && job?.capabilityChecking) {
        if (this._installPolls[serverId] === job.capabilityTimer) delete this._installPolls[serverId];
        global.clearTimeout(job.capabilityTimer);
        job.capabilityChecking = false;
        job.capabilityCheckFinished = true;
      }
      const route = global.Router.current();
      if (route?.name !== 'server' || route.params?.serverId !== serverId || route.params?.section !== 'connection') return;
      const card = global.document.querySelector('.mosh-component-card');
      if (!card || !global.ServersPage?._moshCard) return;
      const next = global.document.createElement('div');
      next.innerHTML = global.ServersPage._moshCard(server, health);
      const details = next.querySelector('details');
      if (details && card.querySelector('details')?.open) details.open = true;
      if (card.parentElement.outerHTML !== next.innerHTML) card.parentElement.replaceWith(next.firstElementChild);
    },

    /** Old nodes may not report Mosh at all. Waiting for their capability is bounded. */
    _waitMoshCapability(serverId, job) {
      if (job.capabilityChecking || job.capabilityCheckFinished) return;
      job.capabilityChecking = true;
      const timer = global.setTimeout(() => {
        if (this._installPolls[serverId] === timer) delete this._installPolls[serverId];
        if (this._installJobs[serverId] !== job) return;
        job.capabilityChecking = false;
        job.capabilityCheckFinished = true;
        this._updateMoshCard(serverId);
      }, 40000);
      job.capabilityTimer = timer;
      this._installPolls[serverId] = timer;
      this._updateMoshCard(serverId);
    },

    /** The two fixed operations share one per-server job, progress poll and sudo flow. */
    async _startInstall(serverId, operation, { sudoPassword = null, skipMosh } = {}) {
      const server = global.AppShell.server(serverId) || {};
      const job = this._installJobs[serverId];
      if (this._installStarts[serverId]) return;
      if (job && job.state === 'running') {
        global.AppShell.toast('这台机器已有安装任务，正在显示进度');
        this._pollInstall(serverId);
        return;
      }
      this._installStarts[serverId] = true;
      const component = operation === 'mosh';
      const health = global.AppShell.health(serverId);
      const windows = /^(windows|win32)$/.test(health.facts?.platform || health.node?.platform || '');
      const sameOperation = job && (job.operation || 'node') === operation;
      const skip = skipMosh === undefined ? Boolean(sameOperation && job.skipMosh) : skipMosh;
      try {
        if (sameOperation && job.state === 'needs_password' && sudoPassword === null && !windows) {
          sudoPassword = await promptDialog({
            title: (server.name || serverId) + ' 的 sudo 密码（安装缺少的软件包用，不会保存）',
            placeholder: 'sudo 密码', type: 'password', confirmText: '继续安装',
          });
          if (!sudoPassword) return;
        }
        if (sudoPassword === null && !await confirmDialog({
          title: '在 ' + (server.name || serverId) + (component ? ' 上准备 Mosh 组件' : ' 上安装面板服务'),
          message: component
            ? '只检查并安装缺少的 Mosh 组件，不重装面板或切换已有终端。需要升级共享运行组件时会提示维护；组件就绪后仍需验证 UDP 连通性。'
            : '会把本客户端的面板代码经 SFTP 传到那台机器，安装缺少的依赖、Node.js 和 tmux，'
              + '再以只监听 127.0.0.1 的用户服务运行。首次安装需要编译 tmux，可能需要几分钟。'
              + (skip ? '这次跳过可选 Mosh 组件。' : '同时尝试准备可选 Mosh 组件，失败不影响面板安装。'),
          confirmText: component ? '准备组件' : '开始安装',
        })) return;
        if (job?.capabilityChecking) {
          global.clearTimeout(job.capabilityTimer);
          delete this._installPolls[serverId];
          job.capabilityChecking = false;
          job.capabilityCheckFinished = true;
        }
        const body = { ...(sudoPassword ? { sudoPassword } : {}), ...(!component && skip ? { skipMosh: true } : {}) };
        const status = await global.Api.post(this._installPath(serverId, operation), body);
        this._installJobs[serverId] = { ...status, operation: status.operation || operation,
          ...(!component ? { skipMosh: status.skipMosh === undefined ? skip : status.skipMosh } : {}) };
      } catch (err) {
        // A lost response is not proof that the write failed. Recover only by reading.
        let running;
        try { running = await global.Api.get(this._installPath(serverId, operation)); } catch (_readError) { running = null; }
        if (running && (running.state === 'running' || (running.state !== 'idle' && running.operation === operation
          && running.startedAt && running.startedAt !== job?.startedAt))) {
          this._installJobs[serverId] = { ...running };
          this._rerenderServer(serverId);
          this._pollInstall(serverId);
          return;
        }
        global.AppShell.toast('无法开始安装：' + (err && err.message ? err.message : '未知错误'));
        return;
      } finally {
        delete this._installStarts[serverId];
      }
      this._rerenderServer(serverId);
      this._pollInstall(serverId);
    },

    /** Patch install progress cards in place so polling preserves open logs and scroll. */
    _patchInstallCards(serverId) {
      const route = global.Router.current();
      if (!route || route.name !== 'server' || !route.params || route.params.serverId !== serverId) return true;
      const server = global.AppShell.server(serverId);
      if (!server || !global.ServersPage) return false;
      const health = global.AppShell.health(serverId);
      let patched = false;
      const patchCard = (selector, renderer) => {
        const card = global.document.querySelector(selector);
        if (!card || typeof renderer !== 'function') return;
        const detailsOpen = Boolean(card.querySelector('details')?.open);
        const prevLog = card.querySelector('.install-log');
        const prevScrollTop = prevLog ? prevLog.scrollTop : 0;
        const wasAtBottom = prevLog
          ? (prevLog.scrollHeight - prevLog.clientHeight - prevLog.scrollTop <= 8)
          : false;
        const prevPrepare = card.querySelector('[data-prepare-mosh]');
        const prepareChecked = prevPrepare ? prevPrepare.checked : null;
        const next = global.document.createElement('div');
        next.innerHTML = renderer.call(global.ServersPage, server, health);
        const nextCard = next.querySelector(selector);
        if (!nextCard) return;
        const nextDetails = nextCard.querySelector('details');
        if (nextDetails && detailsOpen) nextDetails.open = true;
        const nextPrepare = nextCard.querySelector('[data-prepare-mosh]');
        if (nextPrepare && prepareChecked !== null) nextPrepare.checked = prepareChecked;
        if (card.outerHTML !== nextCard.outerHTML) {
          card.replaceWith(nextCard);
          const nextLog = nextCard.querySelector('.install-log');
          if (nextLog) {
            nextLog.scrollTop = wasAtBottom ? nextLog.scrollHeight : prevScrollTop;
          }
        }
        patched = true;
      };
      patchCard('.install-node-card', global.ServersPage._installCard);
      patchCard('.mosh-component-card', global.ServersPage._moshCard);
      return patched;
    },

    _pollInstall(serverId) {
      if (this._installPolls[serverId]) return;
      const tick = async () => {
        let status;
        try {
          status = await global.Api.get(this._installPath(serverId, this._installJobs[serverId]?.operation));
        } catch (_err) {
          status = null;
        }
        const previous = this._installJobs[serverId];
        if (status) this._installJobs[serverId] = { ...status, operation: status.operation || previous?.operation || 'node',
          skipMosh: status.skipMosh === undefined ? Boolean(previous?.skipMosh) : status.skipMosh };
        else if (previous) previous.pollError = true;
        if (!this._patchInstallCards(serverId)) {
          this._rerenderServer(serverId);
        }
        if ((status && status.state === 'running') || (!status && previous?.state === 'running')) {
          this._installPolls[serverId] = global.setTimeout(tick, 2000);
          return;
        }
        delete this._installPolls[serverId];
        if (status && status.state === 'succeeded') {
          const component = (status.operation || previous?.operation) === 'mosh';
          const optional = status.component;
          global.AppShell.toast(component ? (status.result === 'skipped' ? '已跳过 Mosh 组件准备，继续使用 SSH' : 'Mosh 组件已就绪，正在更新检测结果')
            : optional && optional.result && optional.result !== 'ready' && optional.result !== 'skipped'
              ? '面板服务已安装，Mosh 尚未准备完成，可在连接页面处理' : '面板服务已安装，正在切换到完整模式');
          if (component && status.result === 'ready') this._waitMoshCapability(serverId, this._installJobs[serverId]);
          await this.refreshServers();
          if (!component) await this.refreshWorkspace(serverId);
          this._rerenderServer(serverId);
        } else if (status && status.state === 'needs_password') {
          const health = global.AppShell.health(serverId);
          if (/^(windows|win32)$/.test(health.facts?.platform || health.node?.platform || '')) {
            global.AppShell.toast('需要 Windows 管理员权限，请在目标机器处理后重新检查组件');
          } else if ((status.operation || previous?.operation) === 'mosh') await this._installMosh(serverId);
          else await this._installNode(serverId);
        }
      };
      this._installPolls[serverId] = global.setTimeout(tick, 1000);
    },

    async _scanHostKey(serverId) {
      if (this._scanningHostKey) return;
      this._scanningHostKey = true;
      const scanBtns = Array.from(global.document.querySelectorAll('[data-action="scan-host-key"]'));
      scanBtns.forEach((b) => { b.disabled = true; });
      try {
        const result = await global.Api.post(global.Api.serverPath(serverId, '/host-key/scan'));
        const keys = (result && result.keys) || [];
        if (keys.length === 0) {
          global.AppShell.toast('未获取到主机密钥');
          return;
        }
        this.openModal('确认主机指纹',
          '<p>请通过可信渠道核对指纹后再信任。面板不会自动信任或覆盖主机密钥。</p>'
          + '<div class="ms-card detail-list">'
          + keys.map((key) => '<div class="detail-row"><span>' + global.AppShell.escape(key.algorithm) + '</span>'
            + '<strong class="mono">' + global.AppShell.escape(key.fingerprint) + '</strong></div>').join('')
          + '</div>',
          keys.map((key) => '<button type="button" class="ms-btn primary" data-action="trust-host-key" data-server-id="'
            + global.AppShell.escape(serverId) + '" data-fingerprint="'
            + global.AppShell.escape(key.fingerprint) + '">信任 ' + global.AppShell.escape(key.algorithm)
            + ' 并检测</button>').join(''));
      } finally {
        this._scanningHostKey = false;
        scanBtns.forEach((b) => { if (b.isConnected) b.disabled = false; });
      }
    },

    async _trustHostKey(serverId, fingerprint) {
      if (this._trustingHostKey) return;
      this._trustingHostKey = true;
      const trustBtns = Array.from(global.document.querySelectorAll('#ms-modal [data-action="trust-host-key"]'));
      trustBtns.forEach((b) => { b.disabled = true; });
      try {
        await global.Api.post(global.Api.serverPath(serverId, '/host-key/trust'), { fingerprint });
        this.closeModal();
        global.AppShell.toast('已信任主机密钥，正在重新检测');
        await this.refreshServers();
        await this._onRoute(global.Router.current());
      } finally {
        this._trustingHostKey = false;
        trustBtns.forEach((b) => { if (b.isConnected) b.disabled = false; });
      }
    },

    async _deleteServer(serverId) {
      const server = global.AppShell.server(serverId);
      if (!server || server.immutable) return;
      if (!await confirmDialog({
        title: '删除服务器',
        message: '删除服务器“' + server.name + '”？注册信息会被移除。',
        confirmText: '删除',
        danger: true,
      })) return;
      await global.Api.del(global.Api.serverPath(serverId));
      global.Store.removeServer(serverId);
      if (global.FilePreview && typeof global.FilePreview.forgetServer === 'function') global.FilePreview.forgetServer(serverId);
      if (global.BlockHost && typeof global.BlockHost.forgetServer === 'function') global.BlockHost.forgetServer(serverId);
      if (global.DockSync && typeof global.DockSync.forgetServer === 'function') global.DockSync.forgetServer(serverId);
      await this.refreshServers();
      global.Router.go({ name: 'servers', params: {} });
    },

    /**
     * Parses a port field. Empty means "use the default"; anything that is not a
     * valid port is an error, because silently treating "abc" as 22 would
     * connect somewhere the user did not ask for.
     */
    _parsePort(raw) {
      const text = String(raw === undefined || raw === null ? '' : raw).trim();
      if (text === '') return { port: 22 };
      if (!/^\d+$/.test(text)) return { error: 'SSH 端口必须是数字' };
      const port = Number(text);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { error: 'SSH 端口必须在 1-65535 之间' };
      }
      return { port };
    },

    openEditServer(serverId) {
      const server = global.AppShell.server(serverId);
      if (!server) return;
      if (server.immutable) {
        // Only the display alias of the built-in local record is editable.
        this.openModal('编辑本机',
          '<div class="form-grid"><div class="field full"><label for="ms-edit-name">显示名称</label>'
          + '<input id="ms-edit-name" value="' + global.AppShell.escape(server.name) + '"></div></div>',
          '<button type="submit" class="ms-btn primary" data-action="submit-edit-server" data-server-id="'
          + global.AppShell.escape(serverId) + '">保存</button>',
          { submitAction: 'submit-edit-server' });
        return;
      }

      const address = server.address || {};
      const ssh = server.ssh || {};
      this.openModal('编辑服务器',
        '<div class="form-grid">'
        + '<div class="field full"><label for="ms-edit-name">显示名称</label>'
        + '<input id="ms-edit-name" value="' + global.AppShell.escape(server.name) + '"></div>'
        + '<div class="field"><label for="ms-edit-host">主机地址</label>'
        + '<input id="ms-edit-host" value="' + global.AppShell.escape(address.host || '') + '"></div>'
        + '<div class="field"><label for="ms-edit-port">SSH 端口</label>'
        + '<input id="ms-edit-port" value="' + global.AppShell.escape(address.port || 22) + '"></div>'
        + '<div class="field full"><label for="ms-edit-user">用户名</label>'
        + '<input id="ms-edit-user" autocomplete="username" value="' + global.AppShell.escape(address.user || '') + '"></div>'
        + this._sshAuthFields('ms-edit', ssh)
        + this._transportFields('ms-edit', server.transport || {})
        + '</div>',
        '<button type="submit" class="ms-btn primary" data-action="submit-edit-server" data-server-id="'
        + global.AppShell.escape(serverId) + '">保存并检测</button>',
        { submitAction: 'submit-edit-server' });
    },

    /** Which way terminals, and everything else, take to the node. SSH unless asked otherwise. */
    _transportFields(prefix, transport) {
      const select = (id, label, current, choices) => '<div class="field"><label for="' + prefix + '-' + id + '">' + label + '</label>'
        + '<select id="' + prefix + '-' + id + '">'
        + choices.map(([value, text]) => '<option value="' + value + '"' + ((current || 'ssh') === value ? ' selected' : '') + '>' + text + '</option>').join('')
        + '</select></div>';
      const ssh = ['ssh', 'SSH 隧道'];
      const direct = ['direct', '直连 HTTPS（实验）'];
      return select('transport-terminal', '终端通道', transport.terminal, [ssh, direct, ['mosh', 'Mosh（实验）']])
        + select('transport-api', '文件 / Git / 监控', transport.api, [ssh, direct])
        + '<p class="field full muted">仅对新连接生效，已有终端保持当前连接；Mosh / 直连不可用时回退 SSH。</p>';
    },

    async _submitEditServer(serverId) {
      if (this._submittingEditServer) return;
      const server = global.AppShell.server(serverId);
      if (!server) return;
      const focusField = (id) => {
        const node = global.document.getElementById(id);
        if (node && typeof node.focus === 'function') node.focus();
      };
      const value = (id) => {
        const node = global.document.getElementById(id);
        return node ? node.value.trim() : '';
      };

      const name = value('ms-edit-name');
      if (!name) {
        global.AppShell.toast('显示名称不能为空');
        focusField('ms-edit-name');
        return;
      }

      const submitBtn = global.document.querySelector('#ms-modal [data-action="submit-edit-server"]');
      if (server.immutable) {
        this._submittingEditServer = true;
        if (submitBtn) submitBtn.disabled = true;
        try {
          await global.Api.patch(global.Api.serverPath(serverId), { name });
          this.closeModal();
          await this.refreshServers();
        } catch (err) {
          global.AppShell.toast('保存失败：' + (err && err.message ? err.message : ''));
        } finally {
          this._submittingEditServer = false;
          if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
        }
        return;
      }

      const host = value('ms-edit-host');
      const user = value('ms-edit-user');
      const parsedPort = this._parsePort(value('ms-edit-port'));
      const ssh = this._readSshAuth('ms-edit', server.ssh);
      if (!ssh) return;
      if (!host) {
        global.AppShell.toast('主机地址不能为空');
        focusField('ms-edit-host');
        return;
      }
      if (parsedPort.error) {
        global.AppShell.toast(parsedPort.error);
        focusField('ms-edit-port');
        return;
      }
      const port = parsedPort.port;

      const address = server.address || {};
      const connectionChanged = host !== (address.host || '')
        || port !== Number(address.port || 22)
        || user !== (address.user || '')
        || ssh.authMethod !== (server.ssh?.authMethod || 'agent')
        || Boolean(ssh.password || ssh.identityFile);

      const body = { name };
      if (connectionChanged) {
        body.address = { host, port, user: user || null };
        body.ssh = ssh;
      }
      const transport = { terminal: value('ms-edit-transport-terminal') || 'ssh', api: value('ms-edit-transport-api') || 'ssh' };
      const savedTransport = server.transport || {};
      if (transport.terminal !== (savedTransport.terminal || 'ssh') || transport.api !== (savedTransport.api || 'ssh')) {
        body.transport = transport;
      }

      this._submittingEditServer = true;
      if (submitBtn) submitBtn.disabled = true;
      try {
        await global.Api.patch(global.Api.serverPath(serverId), body);
        this.closeModal();
        global.AppShell.toast('已保存，正在重新检测…');
        await this.refreshServers();
        await this.refreshWorkspace(serverId);
        await this._onRoute(global.Router.current());
      } catch (err) {
        const field = err && err.details && err.details.field ? '（' + err.details.field + '）' : '';
        global.AppShell.toast('保存失败' + field + '：' + (err.message || ''));
      } finally {
        this._submittingEditServer = false;
        if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
      }
    },

    async _renameSession(serverId, sessionId, context = {}) {
      if (!sessionId) return;
      const workspace = global.AppShell.workspace(serverId);
      const session = global.AppShell._findSession(workspace, sessionId);
      const name = await promptDialog({
        title: '重命名会话',
        placeholder: '新名称',
        value: context.name || (session ? session.name : ''),
        confirmText: '保存',
      });
      if (!name) return;
      await global.Api.patch(global.Api.workspaceUrl(serverId, '/sessions/' + encodeURIComponent(sessionId)), { name });
      await this.refreshWorkspace(serverId);
      await this._onRoute(global.Router.current());
    },

    async _closeSession(serverId, sessionId, context = {}) {
      if (!sessionId) return;
      const workspace = global.AppShell.workspace(serverId);
      const session = global.AppShell._findSession(workspace, sessionId);
      const label = context.name || (session ? session.name : sessionId);
      if (!await confirmDialog({
        title: '关闭会话',
        message: '关闭会话“' + label + '”？其中所有窗口都会结束。',
        confirmText: '关闭',
        danger: true,
      })) return;

      const routeBefore = global.Router.current();
      const affected = this._matchesClosedTarget(serverId, routeBefore, { sessionId });
      await global.Api.del(global.Api.workspaceUrl(serverId, '/sessions/' + encodeURIComponent(sessionId)));
      if (session && Array.isArray(session.windows) && global.FilePreview && typeof global.FilePreview.forgetWindow === 'function') {
        session.windows.forEach((win) => global.FilePreview.forgetWindow(serverId, win.id, workspace && workspace.instanceId));
      }
      this._forgetWorkbenchViews(serverId, { sessionId }, workspace && workspace.instanceId);
      await this.refreshWorkspace(serverId);
      if (affected && !global.Router.isSame(global.Router.current(), routeBefore)) return;
      this._correctRouteAfterClose(serverId, { sessionId, affected });
    },

    async _renameWindow(serverId, windowId, context = {}) {
      if (!windowId) return;
      const route = global.Router.current();
      const workspace = global.AppShell.workspace(serverId);
      const session = global.AppShell._findSession(workspace, route.params && route.params.sessionId);
      const win = global.AppShell._findWindow(session, windowId);
      const name = await promptDialog({
        title: '重命名窗口',
        placeholder: '新名称',
        value: context.name || (win ? win.name : ''),
        confirmText: '保存',
      });
      if (!name) return;
      await global.Api.patch(global.Api.workspaceUrl(serverId, '/windows/' + encodeURIComponent(windowId)), { name });
      await this.refreshWorkspace(serverId);
      await this._onRoute(global.Router.current());
    },

    async _closeWindow(serverId, windowId, context = {}) {
      if (!windowId) return;
      const workspace = global.AppShell.workspace(serverId);
      const label = context.name || '这个窗口';
      if (!await confirmDialog({
        title: '关闭窗口',
        message: '关闭“' + label + '”？其中的窗格都会结束。',
        confirmText: '关闭',
        danger: true,
      })) return;
      const routeBefore = global.Router.current();
      const affected = this._matchesClosedTarget(serverId, routeBefore, { windowId });
      await global.Api.del(global.Api.workspaceUrl(serverId, '/windows/' + encodeURIComponent(windowId)));
      if (global.FilePreview && typeof global.FilePreview.forgetWindow === 'function') {
        global.FilePreview.forgetWindow(serverId, windowId, workspace && workspace.instanceId);
      }
      this._forgetWorkbenchViews(serverId, { windowId }, workspace && workspace.instanceId);
      await this.refreshWorkspace(serverId);
      if (affected && !global.Router.isSame(global.Router.current(), routeBefore)) return;
      this._correctRouteAfterClose(serverId, { windowId, affected });
    },

    _matchesClosedTarget(serverId, route, closed) {
      const params = (route && route.params) || {};
      const viewCtx = this._mountedTerminalView?.currentContext?.() || null;
      const savedView = route?.name === 'workbench' && params.viewId
        ? global.Workbench?.get?.(params.viewId) : null;
      const currentServerId = params.serverId || viewCtx?.serverId || savedView?.serverId;
      if (currentServerId && currentServerId !== serverId) return false;
      const currentSessionId = params.sessionId || viewCtx?.sessionId || savedView?.sessionId;
      const currentWindowId = params.windowId || viewCtx?.windowId || savedView?.windowId;
      return Boolean(
        (closed.sessionId && currentSessionId === closed.sessionId)
        || (closed.windowId && currentWindowId === closed.windowId),
      );
    },

    _forgetWorkbenchViews(serverId, closed, instanceId) {
      if (!global.Workbench || typeof global.Workbench.list !== 'function' || typeof global.Workbench.closeView !== 'function') return;
      (global.Workbench.list(serverId) || []).forEach((view) => {
        if (instanceId && view.instanceId && view.instanceId !== instanceId) return;
        const matches = (closed.sessionId && view.sessionId === closed.sessionId)
          || (closed.windowId && view.windowId === closed.windowId);
        if (matches) global.Workbench.closeView(view.id);
      });
    },

    /**
     * After a close, the route may point at something that no longer exists.
     * Move to this server's default target rather than rendering a dead window.
     */
    _correctRouteAfterClose(serverId, closed) {
      const route = global.Router.current();
      const affected = Boolean(closed.affected) || this._matchesClosedTarget(serverId, route, closed);
      if (!affected) {
        this._onRoute(route).catch((err) => this._reportRouteFailure(err));
        return;
      }
      const target = global.AppShell.resolveDefaultTarget(serverId)
        || { name: 'terminal', params: { serverId } };
      // Router.go fires hashchange, which renders. Rendering here too would
      // mount the terminal twice.
      if (global.Router.isSame(route, target)) {
        this._onRoute(route).catch((err) => this._reportRouteFailure(err));
        return;
      }
      global.Router.go(target, { replace: true });
    },

    openAddServer() {
      this.openModal('添加服务器',
        '<div class="form-grid">'
        + '<div class="field full"><label for="ms-name">显示名称</label><input id="ms-name" value=""></div>'
        + '<div class="field"><label for="ms-host">主机地址</label><input id="ms-host" placeholder="10.0.0.21"></div>'
        + '<div class="field"><label for="ms-port">SSH 端口</label><input id="ms-port" value="22"></div>'
        + '<div class="field full"><label for="ms-user">用户名</label><input id="ms-user" autocomplete="username" value=""></div>'
        + this._sshAuthFields('ms')
        + '</div>',
        '<button type="submit" class="ms-btn primary" data-action="submit-server">保存并检测</button>',
        { submitAction: 'submit-server' });
    },

    _sshAuthFields(prefix, ssh = {}) {
      const password = ssh.authMethod === 'password';
      return '<div class="field full"><label for="' + prefix + '-auth">认证方式</label>'
        + '<select id="' + prefix + '-auth" data-ssh-auth><option value="agent">SSH Agent / 私钥路径</option>'
        + '<option value="password"' + (password ? ' selected' : '') + '>用户名密码</option></select></div>'
        + '<div class="field full" data-ssh-password' + (password ? '' : ' hidden') + '>'
        + '<label for="' + prefix + '-password">SSH 密码</label>'
        + '<div class="field-password-row">'
        + '<input id="' + prefix + '-password" type="password" autocomplete="current-password" maxlength="1024" placeholder="'
        + (password ? '已保存，留空保持不变' : '输入 SSH 登录密码') + '">'
        + '<button type="button" class="ms-btn ghost field-password-toggle" data-show-ssh-password aria-pressed="false">显示密码</button>'
        + '</div></div>'
        + '<div class="field full" data-ssh-identity' + (password ? ' hidden' : '') + '>'
        + '<label for="' + prefix + '-identity">私钥路径（可选，仅保存路径）</label>'
        + '<input id="' + prefix + '-identity" placeholder="'
        + (ssh.usesIdentityFile ? '已配置，留空保持不变' : '~/.ssh/id_ed25519') + '"></div>';
    },

    _readSshAuth(prefix, previous = {}) {
      const authMethod = global.document.getElementById(prefix + '-auth').value;
      if (authMethod === 'password') {
        const user = global.document.getElementById(prefix + '-user');
        const input = global.document.getElementById(prefix + '-password');
        if (!user.value.trim() || (!input.value && previous?.authMethod !== 'password')) {
          global.AppShell.toast('用户名和 SSH 密码不能为空');
          (!user.value.trim() ? user : input).focus();
          return null;
        }
        // Passwords are not trimmed: whitespace may be part of the credential.
        return { authMethod, ...(input.value ? { password: input.value } : {}) };
      }
      const identityFile = global.document.getElementById(prefix + '-identity').value.trim();
      return { authMethod, ...(identityFile ? { identityFile } : {}) };
    },

    async _submitServer() {
      if (this._submittingServer) return;
      const focusField = (id) => {
        const node = global.document.getElementById(id);
        if (node && typeof node.focus === 'function') node.focus();
      };
      const value = (id) => {
        const node = global.document.getElementById(id);
        return node ? node.value.trim() : '';
      };
      const host = value('ms-host');
      if (!host) {
        global.AppShell.toast('主机地址不能为空');
        focusField('ms-host');
        return;
      }
      const parsedPort = this._parsePort(value('ms-port'));
      if (parsedPort.error) {
        global.AppShell.toast(parsedPort.error);
        focusField('ms-port');
        return;
      }
      const port = parsedPort.port;
      const ssh = this._readSshAuth('ms');
      if (!ssh) return;
      const body = {
        name: value('ms-name') || host,
        address: { host, port, user: value('ms-user') || undefined },
        ssh,
      };
      const submitBtn = global.document.querySelector('#ms-modal [data-action="submit-server"]');
      this._submittingServer = true;
      if (submitBtn) submitBtn.disabled = true;
      try {
        const created = await global.Api.post('/api/servers', body);
        this.closeModal();
        global.AppShell.toast('已保存，正在检测连接…');
        await this.refreshServers();
        global.Router.go({ name: 'server', params: { serverId: created.id, section: 'connection' } });
      } catch (err) {
        const field = err && err.details && err.details.field ? '（' + err.details.field + '）' : '';
        global.AppShell.toast('保存失败' + field + '：' + (err.message || ''));
      } finally {
        this._submittingServer = false;
        if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
      }
    },

    _modalFocusables(dialog) {
      if (!dialog || typeof dialog.querySelectorAll !== 'function') return [];
      return Array.from(dialog.querySelectorAll('*')).filter((node) => {
        if (node.hidden || (node.closest && node.closest('[hidden]'))) return false;
        if (node.matches && node.matches('button,input,select,textarea')) return !node.disabled;
        return Boolean(node.matches && node.matches('a[href],summary,[tabindex]:not([tabindex="-1"])'));
      });
    },

    _teardownModalListeners() {
      const backdrop = global.document.getElementById('ms-modal');
      if (this._modalKeydownHandler && global.document && typeof global.document.removeEventListener === 'function') {
        global.document.removeEventListener('keydown', this._modalKeydownHandler, true);
      }
      this._modalKeydownHandler = null;
      if (this._modalBackdropHandler && backdrop && typeof backdrop.removeEventListener === 'function') {
        backdrop.removeEventListener('click', this._modalBackdropHandler);
      }
      this._modalBackdropHandler = null;
    },

    openModal(title, bodyHtml, actionsHtml, options = {}) {
      const backdrop = global.document.getElementById('ms-modal');
      if (!backdrop) return;
      this._teardownModalListeners();
      const active = global.document.activeElement;
      if (active && (!backdrop.contains || !backdrop.contains(active))) {
        this._modalReturnFocus = active;
      }
      const submitAction = options && options.submitAction ? String(options.submitAction) : '';
      const inner = bodyHtml
        + '<div class="ms-modal-actions"><button type="button" class="ms-btn ghost" data-action="close-modal">取消</button>'
        + (actionsHtml || '') + '</div>';
      backdrop.innerHTML = '<div class="ms-modal" role="dialog" aria-modal="true" aria-labelledby="ms-modal-title" tabindex="-1">'
        + '<h3 id="ms-modal-title">' + global.AppShell.escape(title) + '</h3>'
        + (submitAction ? '<form class="ms-modal-form" novalidate>' + inner + '</form>' : inner)
        + '</div>';
      backdrop.hidden = false;
      const dialog = backdrop.querySelector('.ms-modal');
      const form = backdrop.querySelector('form.ms-modal-form');
      if (form && submitAction) {
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          const submitNode = form.querySelector('[data-action="' + submitAction + '"]') || form;
          this._handleAction(submitAction, submitNode, event).catch((err) => {
            global.AppShell.toast(err && err.message ? err.message : '操作失败');
          });
        });
      }
      const auth = backdrop.querySelector('[data-ssh-auth]');
      if (auth) auth.addEventListener('change', () => {
        const password = auth.value === 'password';
        backdrop.querySelector('[data-ssh-password]').hidden = !password;
        backdrop.querySelector('[data-ssh-identity]').hidden = password;
      });
      const showPassword = backdrop.querySelector('[data-show-ssh-password]');
      if (showPassword) showPassword.addEventListener('click', () => {
        const input = backdrop.querySelector('[data-ssh-password] input');
        const visible = input.type === 'password';
        input.type = visible ? 'text' : 'password';
        showPassword.textContent = visible ? '隐藏密码' : '显示密码';
        showPassword.setAttribute('aria-pressed', String(visible));
      });
      this._modalBackdropHandler = (event) => {
        if (event.target === backdrop) this.closeModal();
      };
      backdrop.addEventListener('click', this._modalBackdropHandler);
      this._modalKeydownHandler = (event) => {
        if (backdrop.hidden) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          this.closeModal();
          return;
        }
        if (event.key === 'Tab') {
          const items = this._modalFocusables(dialog);
          if (!items.length) {
            event.preventDefault();
            return;
          }
          const first = items[0];
          const last = items[items.length - 1];
          const current = global.document.activeElement;
          if (event.shiftKey) {
            if (current === first || !dialog.contains(current)) {
              event.preventDefault();
              last.focus();
            }
          } else if (current === last || !dialog.contains(current)) {
            event.preventDefault();
            first.focus();
          }
        }
      };
      if (global.document && typeof global.document.addEventListener === 'function') {
        global.document.addEventListener('keydown', this._modalKeydownHandler, true);
      }
      const focusables = this._modalFocusables(dialog);
      const initial = focusables.find((node) => node.matches && node.matches('input,select,textarea'))
        || focusables[0]
        || dialog;
      if (initial && typeof initial.focus === 'function') {
        try { initial.focus(); } catch (_e) { /* ignore focus errors */ }
      }
    },

    closeModal() {
      const backdrop = global.document.getElementById('ms-modal');
      this._teardownModalListeners();
      if (backdrop) {
        backdrop.hidden = true;
        backdrop.innerHTML = '';
      }
      const prev = this._modalReturnFocus;
      this._modalReturnFocus = null;
      if (prev && prev.isConnected && typeof prev.focus === 'function') {
        try { prev.focus(); } catch (_e) { /* ignore focus errors */ }
      }
    },
  };

  global.MsApp = MsApp;
})(typeof window !== 'undefined' ? window : globalThis);
