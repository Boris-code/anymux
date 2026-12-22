(function (global) {
  var ICONS = {
    terminal: '<svg class="ms-icon" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>',
    gauge: '<svg class="ms-icon" viewBox="0 0 24 24"><path d="M20 13a8 8 0 1 0-16 0"/><path d="m12 13 4-4"/><path d="M5 19h14"/></svg>',
    settings: '<svg class="ms-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .4 1.9l-2.9 2.9a1.7 1.7 0 0 0-1.9-.4 1.7 1.7 0 0 0-1 1.6h-4a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.4l-2.9-2.9a1.7 1.7 0 0 0 .4-1.9A1.7 1.7 0 0 0 3 14v-4a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.4-1.9l2.9-2.9a1.7 1.7 0 0 0 1.9.4A1.7 1.7 0 0 0 10 3h4a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.4l2.9 2.9a1.7 1.7 0 0 0-.4 1.9 1.7 1.7 0 0 0 1.6 1v4a1.7 1.7 0 0 0-1.6 1Z"/></svg>',
    bell: '<svg class="ms-icon" viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></svg>',
    server: '<svg class="ms-icon" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01M17 7h1M17 17h1"/></svg>',
    overview: '<svg class="ms-icon" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
    plus: '<svg class="ms-icon" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    refresh: '<svg class="ms-icon" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
    chevron: '<svg class="ms-icon" viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg>',
  };

  var TREE_BRANCH_SVG = '<svg class="tree-act-svg" viewBox="0 0 24 24" aria-hidden="true"><circle cx="6.5" cy="6" r="2.2"/><circle cx="6.5" cy="18" r="2.2"/><circle cx="17.5" cy="9" r="2.2"/><path d="M6.5 8.2v7.6M8.7 16c4.5 0 8.8-1.4 8.8-4.8"/></svg>';
  var TREE_PLUS_SVG = '<svg class="tree-act-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
  var TREE_DOTS_SVG = '<svg class="tree-dots-svg" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>';
  var COLLAPSE_TRI_SVG = '<svg class="sb-collapse-tri" viewBox="0 0 8 8" aria-hidden="true"><path d="M2 1.2 6 4 2 6.8Z"/></svg>';
  var WINDOW_CHEV_SVG = '<svg class="tree-win-chev" viewBox="0 0 8 8" aria-hidden="true"><path d="M2 1.2 6 4 2 6.8Z"/></svg>';
  var CHILD_TIMER_SVG = '<svg class="agent-child-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8.5" r="5"/><path d="M8 5.8v2.9l2 1.2M6.2 2h3.6"/></svg>';
  var CHILD_CMD_SVG = '<svg class="agent-child-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 5.5 3 2.5-3 2.5M9 10.5h3"/></svg>';
  var FALLBACK_SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'nu', 'nushell', 'pwsh', 'powershell', 'cmd', 'login']);

  /** Health state -> the dot class and the words next to it. */
  var STATE_TONE = {
    online: { dot: 'online', tone: 'green', label: '在线' },
    degraded: { dot: 'warn', tone: 'yellow', label: '需关注' },
    checking: { dot: 'checking', tone: 'muted', label: '检测中' },
    unknown: { dot: 'checking', tone: 'muted', label: '未检测' },
    offline: { dot: 'offline', tone: 'red', label: '离线' },
    auth_required: { dot: 'auth', tone: 'red', label: '认证失败' },
    host_key_error: { dot: 'auth', tone: 'red', label: '指纹变化' },
    disabled: { dot: 'offline', tone: 'muted', label: '已停用' },
  };

  function icon(name) { return ICONS[name] || ''; }

  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function tone(state) {
    return STATE_TONE[state] || STATE_TONE.unknown;
  }

  /** Unknown, unsupported and failed all render as an em dash, never as 0. */
  function metricCell(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) {
      return '<span class="muted">—</span>';
    }
    var pct = Math.round(Number(value));
    var color = pct >= 85 ? 'var(--accent-red)' : pct >= 70 ? 'var(--accent-yellow)' : 'var(--accent-blue)';
    return '<div><span class="metric">' + pct + '%</span><div class="metric-bar">'
      + '<i style="width:' + pct + '%;background:' + color + '"></i></div></div>';
  }

  function badge(toneName, text) {
    return '<span class="ms-badge ' + toneName + '">' + esc(text) + '</span>';
  }

  function providerBadge(workspace) {
    if (!workspace) return '';
    if (workspace.provider === 'tmux') return '<span class="provider-badge" hidden>TMUX</span>';
    if (workspace.provider === 'ssh') return '<span class="provider-badge" hidden>SSH</span>';
    return '';
  }

  function el(id) { return global.document.getElementById(id); }
  function mobileLayout() { return global.MobileUI ? global.MobileUI.isMobile() : global.innerWidth < 768; }

  function terminalViews() { return global.PanelSlots?.terminalViews?.list() || []; }
  function terminalView(route) { return global.PanelSlots?.terminalViews?.get(route?.name); }

  var AppShell = {
    _started: false,
    _statusUnsub: null,
    _mobileWorkspaceKeydown: null,
    _lastTerminalServerId: null,
    _lastPerfServerId: null,
    _sidebarScrollByServer: {},
    _lastSidebarServerId: null,
    _crossWindowActivityByServer: {},
    _crossWindowActivityTimers: {},
    _crumbRollTimer: null,
    _lastAnimatedWindowId: null,
    _lastAnimatedWindowIndex: null,
    _recentCache: null,
    _sidebarTreeDirty: false,
    _wasMobileLayout: null,
    _worktreeGrouping: false,
    _liveStripCollapsed: false,
    _liveStripShowAll: false,
    _hoverCardOpenTimer: null,
    _hoverCardCloseTimer: null,
    _hoverCardTarget: null,
    _hoverCardDrafts: Object.create(null),
    _hoverCardPinnedInput: false,
    HOVER_CARD_OPEN_MS: 220,
    HOVER_CARD_CLOSE_MS: 160,
    _collapsedWorktreeGroups: Object.create(null),
    WORKTREE_GROUPING_KEY: 'anymux_worktree_grouping_v1',
    WORKTREE_COLLAPSED_KEY: 'anymux_worktree_collapsed_v1',

    icon: icon,
    escape: esc,
    tone: tone,
    metricCell: metricCell,

    /** Server list ordered with the built-in local record first. */
    servers: function () {
      var byId = global.Store.getState().entities.serversById;
      return Object.keys(byId).map(function (id) { return byId[id]; }).sort(function (a, b) {
        if (a.id === 'local') return -1;
        if (b.id === 'local') return 1;
        return String(a.name || a.id).localeCompare(String(b.name || b.id));
      });
    },

    server: function (serverId) {
      return global.Store.getState().entities.serversById[serverId] || null;
    },

    health: function (serverId) {
      var server = this.server(serverId);
      var stored = global.Store.getState().entities.healthByServerId[serverId];
      return stored || (server && server.status) || { state: 'unknown' };
    },

    workspace: function (serverId) {
      return global.Store.getState().entities.workspaceByServerId[serverId] || null;
    },

    /** The server the current route is about, falling back to local. */
    activeServerId: function () {
      var route = global.Store.getState().route || {};
      var params = route.params || {};
      return params.serverId || 'local';
    },

    /** Server the terminal home button should return to, preserving context across settings. */
    terminalHomeServerId: function (route) {
      var params = (route && route.params) || {};
      if (params.serverId) return params.serverId;
      var servers = this.servers();
      var hasList = servers.length > 0;
      if (this._lastTerminalServerId && (!hasList || this.server(this._lastTerminalServerId))) {
        return this._lastTerminalServerId;
      }
      var recents = this._recentAll();
      for (var i = 0; i < recents.length; i += 1) {
        var entry = recents[i];
        if (entry && entry.serverId && (!hasList || this.server(entry.serverId))) {
          return entry.serverId;
        }
      }
      return 'local';
    },

    /** The shell mode drives which sidebar is rendered and how wide it is. */
    mode: function (route) {
      var name = route && route.name ? route.name : 'terminal';
      if (name === 'servers' || name === 'server') return 'status';
      if (name === 'settings') return 'settings';
      return 'terminal';
    },

    /**
     * Status mode always has a selected server: the routed one, else the last
     * one looked at, else the built-in local record.
     */
    statusServerId: function (route) {
      var params = (route && route.params) || {};
      if (params.serverId) return params.serverId;
      var remembered = global.Store.getState().ui.lastStatusServerId;
      if (remembered && this.server(remembered)) return remembered;
      return 'local';
    },

    /** What the plugins on this page put on a server's page (PanelSlots), hidden or not. */
    _serverSections: function () {
      return global.PanelSlots ? global.PanelSlots.serverSections.list() : [];
    },

    /** The status pages the page-visibility settings leave visible, in tab order. */
    localStatusSections: function () {
      var ui = global.Store.getState().ui;
      return this._serverSections().filter(function (entry) {
        return entry.monitor && (!entry.visible || entry.visible(ui));
      }).map(function (entry) { return entry.id; });
    },

    /** Every section a server's page shows, in tab order: visible status pages and the rest. */
    statusSections: function () {
      var ui = global.Store.getState().ui;
      return this._serverSections().filter(function (entry) {
        return !entry.monitor || !entry.visible || entry.visible(ui);
      });
    },

    defaultStatusSection: function () {
      var shown = this.statusSections();
      var ui = global.Store && typeof global.Store.getState === 'function' ? (global.Store.getState().ui || {}) : {};
      var remembered = ui.lastStatusSection;
      if (remembered && remembered !== 'connection' && shown.some(function (entry) { return entry.id === remembered; })) {
        return remembered;
      }
      return this.localStatusSections()[0] || (shown[0] && shown[0].id) || 'connection';
    },

    resolveStatusSection: function (serverId, section) {
      if (section === 'connection') return 'connection';
      if (!this.server(serverId)) return this.defaultStatusSection(serverId);
      // An alias (the former claude and codex pages) resolves to its section.
      var entry = global.PanelSlots ? global.PanelSlots.serverSections.get(section) : null;
      if (entry && this.statusSections().indexOf(entry) >= 0) return entry.id;
      return this.defaultStatusSection(serverId);
    },

    render: function () {
      var route = global.Store.getState().route || {};
      this._syncMode(route);
      var context = el('ms-server-context');
      var focused = global.document.activeElement;
      var attrs = ['data-route', 'data-session-toggle', 'data-window-toggle', 'data-action', 'data-session', 'data-window', 'data-pane'];
      var identity = context && context.contains(focused) && focused.tagName === 'BUTTON'
        ? attrs.map(function (name) { return focused.getAttribute(name); }) : null;
      this._renderSidebar(route);
      if (identity && !focused.isConnected) {
        var replacement = Array.from(context.querySelectorAll('button')).find(function (button) {
          return attrs.every(function (name, index) { return button.getAttribute(name) === identity[index]; });
        });
        if (replacement) replacement.focus({ preventScroll: true });
      }
      if (mobileLayout() || this.isMobileWorkspaceOpen()) {
        this._renderMobile(route);
      }
      this._syncMobileWorkspaceSheet(route);
      this._syncNav(route);
      if (typeof global.NotificationPanel !== 'undefined' && global.NotificationPanel.syncAttention) {
        global.NotificationPanel.syncAttention();
      }
      var perfMode = this.mode(route);
      var perfSid = perfMode === 'status'
        ? this.statusServerId(route)
        : (perfMode === 'settings' ? this.terminalHomeServerId(route) : this.activeServerId());
      var perfHealth = this.health(perfSid);
      var perfNodeInstalled = !(perfHealth && perfHealth.node && perfHealth.node.installed === false);
      if (this._lastPerfServerId !== perfSid) {
        this._lastPerfServerId = perfSid;
        this._lastPerfNodeInstalled = perfNodeInstalled;
        if (global.PerfTelemetry && typeof global.PerfTelemetry.notifyServerChange === 'function') {
          global.PerfTelemetry.notifyServerChange(perfSid);
        }
        if (global.AgentQuotaTelemetry && typeof global.AgentQuotaTelemetry.notifyServerChange === 'function') {
          global.AgentQuotaTelemetry.notifyServerChange(perfSid);
        }
      } else if (this._lastPerfNodeInstalled !== perfNodeInstalled) {
        this._lastPerfNodeInstalled = perfNodeInstalled;
        if (global.PerfTelemetry && typeof global.PerfTelemetry.schedulePatch === 'function') {
          global.PerfTelemetry.schedulePatch();
        }
        if (global.AgentQuotaTelemetry && typeof global.AgentQuotaTelemetry.schedulePatch === 'function') {
          global.AgentQuotaTelemetry.schedulePatch();
        }
      }
    },

    isStandaloneStatus: function (route) {
      var standalone = new URLSearchParams(global.location.search).get('standalone');
      return Boolean(route && route.name === 'server' && (standalone === 'status' || standalone === 'agents'));
    },

    _syncMode: function (route) {
      var app = global.document.querySelector('.ms-app');
      if (!app) return;
      var mode = this.mode(route);
      global.document.documentElement.classList.toggle('status-standalone', this.isStandaloneStatus(route));
      app.classList.toggle('mode-terminal', mode === 'terminal');
      app.classList.toggle('mode-status', mode === 'status');
      app.classList.toggle('mode-settings', mode === 'settings');
    },

    _renderSidebar: function (route) {
      var context = el('ms-server-context');
      if (!context) return;
      var mode = this.mode(route);
      var first = context.firstElementChild;
      if (mode !== 'terminal') {
        this._renderCollapsedRadar(null, null);
        this.hideRailRadarPopover();
        this.hideAgentHoverCard();
      }
      if (mode !== 'terminal' && context._sidebarMode === 'terminal' && first && first.classList.contains('subnav')) {
        this._sidebarScrollByServer[this._lastSidebarServerId || 'local'] = first.scrollTop;
      }
      var html;
      if (mode === 'status') {
        html = this._renderServerRail(route);
      } else if (mode === 'settings') {
        html = this._renderSettingsNav();
      } else {
        var serverId = this.activeServerId();
        this._renderCollapsedRadar(serverId, route);
        this._syncHeaderHost(serverId);
        var appEl = global.document.querySelector('.ms-app');
        if (appEl && appEl.classList.contains('sidebar-collapsed')) {
          this._sidebarTreeDirty = true;
          return;
        }
        this._sidebarTreeDirty = false;
        var treeHtml = this._renderTree(serverId, route);
        if (context._sidebarMode === 'terminal' && first && first.classList.contains('subnav')) {
          var switchedServer = this._lastSidebarServerId && this._lastSidebarServerId !== serverId;
          if (switchedServer) {
            this._sidebarScrollByServer[this._lastSidebarServerId] = first.scrollTop;
          }
          var nextScrollTop = switchedServer ? (this._sidebarScrollByServer[serverId] || 0) : first.scrollTop;
          this._lastSidebarServerId = serverId;
          if (first._lastTreeHtml !== treeHtml) {
            var previousBar = context.querySelector('.sb-active-bar');
            var previousTop = previousBar && previousBar.getBoundingClientRect
              ? previousBar.getBoundingClientRect().top : null;
            first._lastTreeHtml = treeHtml;
            first.innerHTML = treeHtml;
            first.scrollTop = nextScrollTop;
            this._animateActiveBar(previousTop, context);
            if (global.AgentIcons && typeof global.AgentIcons.syncSpinnerPhases === 'function') {
              global.AgentIcons.syncSpinnerPhases(first);
            }
            if (global.PerfTelemetry && typeof global.PerfTelemetry.schedulePatch === 'function') {
              global.PerfTelemetry.schedulePatch(first);
            }
          }
          return;
        }

        this._lastSidebarServerId = serverId;
        context._sidebarMode = 'terminal';
        context._lastSidebarHtml = '';
        context.innerHTML = '<div class="subnav">' + treeHtml + '</div>';
        if (context.firstElementChild) {
          context.firstElementChild._lastTreeHtml = treeHtml;
          context.firstElementChild.scrollTop = this._sidebarScrollByServer[serverId] || 0;
          if (global.AgentIcons && typeof global.AgentIcons.syncSpinnerPhases === 'function') {
            global.AgentIcons.syncSpinnerPhases(context.firstElementChild);
          }
          if (global.PerfTelemetry && typeof global.PerfTelemetry.schedulePatch === 'function') {
            global.PerfTelemetry.schedulePatch(context.firstElementChild);
          }
        }
        return;
      }
      if (context._sidebarMode === mode && context._lastSidebarHtml === html && context.childElementCount > 0) return;
      context._sidebarMode = mode;
      context._lastSidebarHtml = html;
      context.innerHTML = html;
    },

    _hostMeta: function (serverId) {
      var server = this.server(serverId);
      var health = this.health(serverId);
      var stateTone = tone(health.state);
      var hostName = server ? server.name : serverId;
      var address = this._addressOf(server);
      var latency = this._latencyOf(health);
      var parts = [address, latency].filter(Boolean);
      return {
        text: hostName,
        kind: 'host',
        serverId: serverId,
        dot: stateTone.dot,
        latency: latency,
        address: address,
        title: parts.length ? (hostName + ' · ' + parts.join(' · ')) : hostName,
      };
    },

    _applyHostButtonMeta: function (btn, meta) {
      if (!btn || !meta) return;
      btn.dataset.serverId = meta.serverId || '';
      btn.dataset.latency = meta.latency || '';
      btn.title = meta.title || meta.text;
      btn.setAttribute('aria-label', '切换服务器，当前 ' + meta.text);
      var dot = btn.querySelector('.dot');
      if (dot) dot.className = 'dot ' + (meta.dot || 'checking');
      var nameEl = btn.querySelector('.crumb-host-name');
      if (nameEl) nameEl.textContent = meta.text;
      var popover = el('ms-server-popover');
      var open = Boolean(popover && !popover.hidden && this._serverPickerAnchor === btn);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    },

    _syncHeaderHost: function (serverId) {
      var topbar = el('ms-topbar');
      var crumb = el('ms-crumb');
      if (!crumb) return;
      if (topbar) topbar.classList.add('terminal-layout');
      var meta = this._hostMeta(serverId);
      var existing = crumb.querySelector('.crumb-host.server-switcher');
      if (existing) {
        this._applyHostButtonMeta(existing, meta);
        return;
      }
      var hasSession = crumb.querySelector('.crumb-session');
      if (!hasSession) {
        this._renderCrumb(crumb, [meta]);
      }
    },

    /**
     * Status mode sidebar: the server overview list itself, so choosing a server
     * only swaps the detail pane instead of routing through a separate list page.
     */
    _renderServerRail: function (route) {
      var self = this;
      var selectedId = this.statusServerId(route);
      var section = (route && route.params && route.params.section) || 'performance';
      var metricsById = global.Store.getState().entities.metricsByServerId;

      var rows = this.servers().map(function (server) {
        var health = self.health(server.id);
        var stateTone = tone(health.state);
        var metrics = metricsById[server.id] || {};
        var target = {
          name: 'server',
          params: { serverId: server.id, section: self.resolveStatusSection(server.id, section) },
        };
        return '<button type="button" class="server-rail-item' + (server.id === selectedId ? ' selected' : '') + '"'
          + ' data-route="' + esc(global.Router.serialize(target)) + '"'
          + ' data-rail-server="' + esc(server.id) + '"'
          + ' title="' + esc(server.name) + '"'
          + (server.id === selectedId ? ' aria-current="true"' : '') + '>'
          + '<span class="server-rail-head"><span class="dot ' + stateTone.dot + '"></span>'
          + '<strong>' + esc(server.name) + '</strong>'
          + '<small>' + esc(stateTone.label) + '</small></span>'
          + '<span class="server-rail-address">' + esc(self._addressOf(server))
          + ' · ' + esc(self._latencyOf(health)) + '</span>'
          + '<span class="server-rail-metrics">'
          + self._railMetric('CPU', metrics.cpuPercent)
          + self._railMetric('内存', metrics.memPercent)
          + '</span></button>';
      }).join('');

      return '<div class="tree-section-head"><span>服务器</span>'
        + '<button type="button" class="tree-add-button" data-action="add-server" title="添加服务器"'
        + ' aria-label="添加服务器">+</button></div>'
        + '<div class="server-rail">' + rows + '</div>';
    },

    /** Unknown stays an em dash here too; a 0% bar would read as real data. */
    _railMetric: function (label, value) {
      var known = value !== null && value !== undefined && Number.isFinite(Number(value));
      var pct = known ? Math.round(Number(value)) : null;
      var color = !known ? 'var(--text-muted)'
        : pct >= 85 ? 'var(--accent-red)'
          : pct >= 70 ? 'var(--accent-yellow)' : 'var(--accent-blue)';
      return '<span class="server-rail-metric"><small>' + esc(label) + '</small>'
        + '<span class="metric">' + (known ? pct + '%' : '—') + '</span>'
        + '<span class="metric-bar"><i style="width:' + (known ? pct : 0)
        + '%;background:' + color + '"></i></span></span>';
    },

    /** The settings page's sections, the shell's own and the plugins' (PanelSlots). */
    settingsSections: function () {
      if (!global.PanelSlots) return [];
      return global.PanelSlots.settingsSections.list().filter(function (entry) {
        return !entry.available || entry.available();
      });
    },

    /** The section with this id, or the first one when it is not there (its plugin is off). */
    settingsSection: function (id) {
      var sections = this.settingsSections();
      for (var i = 0; i < sections.length; i++) if (sections[i].id === id) return sections[i];
      return sections[0] || null;
    },

    _renderSettingsNav: function () {
      var active = this.settingsSection(global.ServersPage ? global.ServersPage.settingsSection : null);
      return '<div class="tree-section-head"><span>设置</span></div>'
        + '<div class="settings-nav">' + this.settingsSections().map(function (entry) {
          var isActive = entry === active;
          return '<button type="button" class="settings-nav-item' + (isActive ? ' selected' : '') + '"'
            + ' data-settings-section="' + esc(entry.id) + '"'
            + (isActive ? ' aria-current="page"' : '') + '>' + esc(entry.label) + '</button>';
        }).join('') + '</div>';
    },

    _addressOf: function (server) {
      if (!server) return '—';
      if (server.kind === 'local') return '本机';
      var address = server.address || {};
      if (!address.host) return (server.ssh && server.ssh.configHost) || '—';
      return address.host;
    },

    _latencyOf: function (health) {
      if (!health || health.latencyMs === null || health.latencyMs === undefined) return '—';
      return health.latencyMs + 'ms';
    },

    /**
     * Session bubbles with their windows nested inside, matching the demo. The
     * tree is the terminal entry point, so it stays visible on every page.
     */
    _renderTree: function (serverId, route, mobile) {
      var workspace = this.workspace(serverId);
      var health = this.health(serverId);

      if (!workspace) {
        if (health.state === 'offline' || health.state === 'auth_required' || health.state === 'host_key_error') {
          return this._renderUnavailableTree(serverId, health);
        }
        return '<div class="tree-section-head"><span>工作区</span></div>'
          + '<div class="workspace-missing"><strong>正在检测</strong><p>正在确认该服务器的 tmux 与 SSH 能力。</p></div>';
      }

      if (workspace.provider === 'unavailable') return this._renderUnavailableTree(serverId, health);

      var sessions = this._visibleSessions(workspace);
      var actions = workspace.actions || {};
      var localViews = terminalViews().map(function (entry) {
        return entry.renderNavigation ? entry.renderNavigation(serverId, route, workspace) : '';
      }).join('');
      var params = (route && route.params) || {};
      var activityHtml = this._renderCrossWindowActivityStrip(serverId, sessions, params);
      var head = activityHtml + localViews + '<div class="tree-section-head"><span>会话</span>'
        + providerBadge(workspace)
        + (actions.createSession
          ? '<button type="button" class="tree-view-toggle" data-action="toggle-worktree-grouping"'
            + ' title="按工作区/Worktree 分组" aria-label="按工作区/Worktree 分组" aria-pressed="' + (this._worktreeGrouping ? 'true' : 'false') + '">' + TREE_BRANCH_SVG + '</button>'
            + '<button type="button" class="tree-add-button" data-action="new-session" title="在当前服务器新建会话"'
            + ' aria-label="新建会话">' + TREE_PLUS_SVG + '</button>'
          : '')
        + '</div>';

      if (sessions.length === 0) {
        return head + '<div class="workspace-missing"><strong>还没有会话</strong>'
          + (actions.createSession
            ? '<div class="workspace-missing-actions"><button type="button" class="ms-btn primary" data-action="new-session">+ 新建会话</button></div>'
            : '')
          + '</div>';
      }

      if (this._worktreeGrouping) {
        return head + '<div class="tree">' + this._renderWorktreeGroupedTree(serverId, sessions, params) + '</div>';
      }

      var self = this;
      var focused = global.Blocks && global.Blocks.ui && typeof global.Blocks.ui.selectedContext === 'function'
        ? global.Blocks.ui.selectedContext()
        : null;
      var activeSessionId = params.sessionId
        || (focused && focused.onTerminal && focused.serverId === serverId ? focused.sessionId : null);
      var tree = sessions.map(function (session) {
        var expanded = global.Store.isSessionExpanded(serverId, session.id) || activeSessionId === session.id;
        var isActive = activeSessionId === session.id;
        var windows = session.windows || [];
        var sessionRightHtml = '';
        if (!expanded) {
          var sCounts = self._collectPaneStatusCounts(serverId, windows);
          var sessionStatusHtml = self._renderStatusPills(sCounts);
          if (!sessionStatusHtml) {
            var sessionAgent = global.AgentStatus && typeof global.AgentStatus.getSession === 'function'
              ? global.AgentStatus.getSession(serverId, session)
              : null;
            if (sessionAgent && sessionAgent.status && global.AgentIcons) {
              sessionStatusHtml = global.AgentIcons.statusIcon(sessionAgent.status, sessionAgent.unread, {
                surface: 'session',
                updatedAt: sessionAgent.updatedAt,
                interactiveKind: sessionAgent.interactiveKind,
              });
            }
          }
          sessionRightHtml = '<span class="tree-session-right">'
            + (sessionStatusHtml ? '<span class="tree-session-status">' + sessionStatusHtml + '</span>' : '')
            + '<span class="sb-collapse-pill" aria-hidden="true">' + COLLAPSE_TRI_SVG + windows.length + '</span>'
            + '</span>';
        }
        var rowActions = terminalViews().map(function (entry) { return entry.renderSessionActions ? entry.renderSessionActions(serverId, session) : ''; }).join('')
          + (actions.createWindow
            ? '<button type="button" class="tree-add-button tree-create-window" data-action="new-window"'
              + ' data-session="' + esc(session.id) + '" title="新建窗口" aria-label="在 ' + esc(session.sshGroup || session.name) + ' 中新建窗口">' + TREE_PLUS_SVG + '</button>'
            : '')
          + ((actions.createWindow || actions.renameSession || actions.closeSession)
            ? '<button type="button" class="tree-add-button tree-menu-button" data-action="workspace-entity-menu"'
              + ' aria-label="' + esc(session.sshGroup || session.name) + ' 的会话操作" aria-haspopup="menu" aria-expanded="false"'
              + ' aria-controls="ms-sidebar-context-menu">' + TREE_DOTS_SVG + '</button>'
            : '');
        return '<div class="tree-session-group ' + (isActive ? 'active' : '') + '">'
          + '<div class="tree-session-row ' + (isActive ? 'active' : '') + '"'
          + ' data-sidebar-entity="session" data-server-id="' + esc(serverId) + '"'
          + ' data-provider="' + esc(workspace.provider) + '"'
          + ' data-session="' + esc(session.id) + '" data-entity-name="' + esc(session.sshGroup || session.name) + '">'
          + '<button type="button" class="tree-item" data-session-toggle="' + esc(session.id) + '"'
          + ' data-rail-label="' + esc(String(session.sshGroup || session.name || '?').charAt(0)) + '"'
          + ' title="' + esc(session.sshGroup || session.name) + '"'
          + ' aria-expanded="' + (expanded ? 'true' : 'false') + '">'
          + '<span class="tree-session-name">' + esc(session.sshGroup || session.name) + '</span>'
          + sessionRightHtml
          + '<span class="cmd">' + windows.length + ' 个窗口</span>'
          + '</button>'
          + (rowActions ? '<span class="tree-row-actions">' + rowActions + '</span>' : '')
          + '</div>'
          + (expanded ? self._renderWindows(serverId, session, params, mobile) : '')
          + '</div>';
      }).join('');

      return head + '<div class="tree">' + tree + '</div>';
    },

    _isIdleShellCommand: function (cmd) {
      if (!cmd) return false;
      if (global.AgentIcons && typeof global.AgentIcons.isShellCommand === 'function') {
        return global.AgentIcons.isShellCommand(cmd);
      }
      var token = String(cmd).trim().split(/\s+/)[0] || '';
      var base = (token.split(/[\\/]+/).filter(Boolean).pop() || '').replace(/^-+/, '').replace(/\.exe$/i, '').toLowerCase();
      return Boolean(base && FALLBACK_SHELLS.has(base));
    },

    _isQuestionStatus: function (info) {
      if (!info) return false;
      if (info.interactiveKind === 'question' || info.interactiveKind === 'plan') return true;
      return Boolean(
        global.AgentIcons
        && typeof global.AgentIcons.inferInteractiveKind === 'function'
        && ['question', 'plan'].includes(global.AgentIcons.inferInteractiveKind(info))
      );
    },

    _decodedInteractiveCue: function (info) {
      if (!info) return '';
      if (global.AgentIcons && typeof global.AgentIcons.formatInteractivePrompt === 'function') {
        return global.AgentIcons.formatInteractivePrompt(info.interactivePrompt, info.reason, info.toolName) || '';
      }
      var raw = info.interactivePrompt;
      if (typeof raw === 'string' && raw.trim() && raw.trim().charAt(0) !== '{') return raw.trim();
      return typeof info.reason === 'string' ? info.reason.trim() : '';
    },

    _collectPaneStatusCounts: function (serverId, windows) {
      var counts = { question: 0, attention: 0, failed: 0, working: 0, doneUnread: 0 };
      if (!global.AgentStatus) return counts;
      var self = this;
      var hasPaneLookup = typeof global.AgentStatus.getWindowAgentPanes === 'function';
      var hasWinLookup = typeof global.AgentStatus.getWindow === 'function';
      (windows || []).forEach(function (win) {
        var panes = hasPaneLookup ? global.AgentStatus.getWindowAgentPanes(serverId, win) : [];
        if (panes.length > 0) {
          panes.forEach(function (entry) {
            var status = entry.info && entry.info.status;
            if (status === 'permission' || status === 'needs_you') {
              if (self._isQuestionStatus(entry.info)) counts.question += 1;
              else counts.attention += 1;
            }
            else if (status === 'failed') counts.failed += 1;
            else if (status === 'working') counts.working += 1;
            else if (status === 'done' && entry.info.unread) counts.doneUnread += 1;
          });
          return;
        }
        if (hasWinLookup) {
          var winAgent = global.AgentStatus.getWindow(serverId, win);
          var st = winAgent && winAgent.status;
          if (st === 'permission' || st === 'needs_you') {
            if (self._isQuestionStatus(winAgent)) counts.question += 1;
            else counts.attention += 1;
          }
          else if (st === 'failed') counts.failed += 1;
          else if (st === 'working') counts.working += 1;
          else if (st === 'done' && winAgent.unread) counts.doneUnread += 1;
        }
      });
      return counts;
    },

    _renderStatusPills: function (counts) {
      if (!counts) return '';
      var hasIcons = Boolean(global.AgentIcons && typeof global.AgentIcons.statusIcon === 'function');
      var pills = '';
      if (counts.question) {
        pills += '<span class="sb-win-pill is-question" title="等待回答 ' + counts.question + '">'
          + (hasIcons ? global.AgentIcons.statusIcon('permission', true, { surface: 'pane', interactiveKind: 'question' }) : '?')
          + '<span>' + counts.question + '</span></span>';
      }
      if (counts.attention) {
        pills += '<span class="sb-win-pill is-attention" title="需要处理 ' + counts.attention + '">'
          + (hasIcons ? global.AgentIcons.statusIcon('permission', true, { surface: 'pane' }) : '!')
          + '<span>' + counts.attention + '</span></span>';
      }
      if (counts.failed) {
        pills += '<span class="sb-win-pill is-failed" title="失败 ' + counts.failed + '">'
          + (hasIcons ? global.AgentIcons.statusIcon('failed', false, { surface: 'pane' }) : '×')
          + '<span>' + counts.failed + '</span></span>';
      }
      if (counts.working) {
        pills += '<span class="sb-win-pill is-working" title="处理中 ' + counts.working + '">'
          + (hasIcons ? global.AgentIcons.statusIcon('working', false, { surface: 'pane' }) : '●')
          + '<span>' + counts.working + '</span></span>';
      }
      if (counts.doneUnread) {
        pills += '<span class="sb-win-pill is-done-unread" title="未读完成 ' + counts.doneUnread + '">'
          + (hasIcons ? global.AgentIcons.statusIcon('done', true, { surface: 'pane' }) : '✓')
          + '<span>' + counts.doneUnread + '</span></span>';
      }
      return pills ? '<span class="sb-win-pills">' + pills + '</span>' : '';
    },

    _renderCrossWindowActivityStrip: function (serverId, sessions, params) {
      if (!global.AgentStatus || typeof global.AgentStatus.getWindowAgentPanes !== 'function' || !global.AgentIcons) return '';
      var workspace = this.workspace(serverId);
      var isTmuxProvider = Boolean(workspace && workspace.provider === 'tmux');
      var focused = global.Blocks?.ui?.selectedContext?.();
      var currentWindowId = params.windowId
        || (focused && focused.onTerminal && focused.serverId === serverId ? focused.windowId : null);
      var currentPaneId = params.paneId
        || (focused && focused.onTerminal && focused.serverId === serverId && (!currentWindowId || focused.windowId === currentWindowId) ? focused.paneId : null)
        || (currentWindowId && typeof this.recentPaneFor === 'function' ? this.recentPaneFor(serverId, currentWindowId) : null);
      var items = [];
      var ranks = { permission: 0, needs_you: 0, failed: 1, working: 2, monitoring: 2.5, done: 3 };
      (sessions || []).forEach(function (session) {
        (session.windows || []).forEach(function (win) {
          global.AgentStatus.getWindowAgentPanes(serverId, win).forEach(function (entry) {
            var info = entry.info || {};
            var status = info.status === 'needs_you' ? 'permission' : info.status;
            var hasChildItems = (Array.isArray(info.subagents) && info.subagents.length > 0)
              || (Array.isArray(info.backgroundCommands) && info.backgroundCommands.length > 0);
            if (!['permission', 'failed', 'working'].includes(status)
              && !(status === 'monitoring' && hasChildItems)
              && !(status === 'done' && info.unread === true)) return;
            items.push({
              key: [win.id, entry.pane.id].join('\u0000'), session: session, win: win,
              pane: entry.pane, info: info, status: status,
            });
          });
        });
      });
      items.sort(function (a, b) {
        return (ranks[a.status] - ranks[b.status])
          || (Number(b.info.updatedAt || 0) - Number(a.info.updatedAt || 0))
          || String(a.key).localeCompare(String(b.key));
      });

      var state = this._crossWindowActivityByServer[serverId]
        || (this._crossWindowActivityByServer[serverId] = { order: [], statuses: {}, html: '', uiKey: '', frozen: false, pending: '', pendingAt: 0 });
      var uiKey = [
        this._liveStripCollapsed ? '1' : '0',
        this._liveStripShowAll ? '1' : '0',
        currentWindowId || '',
        currentPaneId || '',
      ].join(':');
      if (state.frozen && state.html && state.uiKey === uiKey) return state.html;
      var byKey = Object.create(null);
      items.forEach(function (item) { byKey[item.key] = item; });
      var rawOrder = items.map(function (item) { return item.key; });
      var rawSignature = rawOrder.join('\u0001');
      var oldSignature = state.order.join('\u0001');
      var urgent = items.some(function (item) {
        var previous = state.statuses[item.key];
        return (item.status === 'permission' || item.status === 'failed')
          && (!previous || previous !== item.status);
      });
      var now = Date.now();
      var displayOrder;
      if (state.frozen && state.order.length) {
        displayOrder = state.order.filter(function (key) { return Boolean(byKey[key]); });
        rawOrder.forEach(function (key) { if (displayOrder.indexOf(key) < 0) displayOrder.push(key); });
      } else if (!state.order.length || rawSignature === oldSignature || urgent) {
        displayOrder = rawOrder;
        state.pending = '';
        state.pendingAt = 0;
        global.clearTimeout(this._crossWindowActivityTimers[serverId]);
        delete this._crossWindowActivityTimers[serverId];
      } else {
        if (state.pending !== rawSignature) {
          state.pending = rawSignature;
          state.pendingAt = now;
        }
        if (now - state.pendingAt >= 3000) {
          displayOrder = rawOrder;
          state.pending = '';
          state.pendingAt = 0;
          global.clearTimeout(this._crossWindowActivityTimers[serverId]);
          delete this._crossWindowActivityTimers[serverId];
        } else {
          displayOrder = state.order.filter(function (key) { return Boolean(byKey[key]); });
          rawOrder.forEach(function (key) { if (displayOrder.indexOf(key) < 0) displayOrder.push(key); });
          if (!this._crossWindowActivityTimers[serverId]) {
            var self = this;
            this._crossWindowActivityTimers[serverId] = global.setTimeout(function () {
              delete self._crossWindowActivityTimers[serverId];
              if (global.Router && typeof global.Router.current === 'function') self.render(global.Router.current());
            }, Math.max(0, 3000 - (now - state.pendingAt)));
          }
        }
      }

      var windowAction = terminalViews().map(function (entry) {
        return entry.windowAction && entry.windowAction(serverId);
      }).find(Boolean);
      var liveCounts = { question: 0, attention: 0, failed: 0, working: 0, monitoring: 0, doneUnread: 0 };
      var selfLive = this;
      displayOrder.forEach(function (key) {
        var item = byKey[key];
        if (!item) return;
        if (item.status === 'permission') {
          if (selfLive._isQuestionStatus(item.info)) liveCounts.question += 1;
          else liveCounts.attention += 1;
        }
        else if (item.status === 'failed') liveCounts.failed += 1;
        else if (item.status === 'working') liveCounts.working += 1;
        else if (item.status === 'monitoring') liveCounts.monitoring += 1;
        else if (item.status === 'done') liveCounts.doneUnread += 1;
      });
      var visibleKeys = this._liveStripShowAll ? displayOrder : displayOrder.slice(0, 3);
      var hiddenCount = Math.max(0, displayOrder.length - visibleKeys.length);
      var inner = visibleKeys.map(function (key) {
        var item = byKey[key];
        if (!item) return '';
        var pane = item.pane;
        var info = item.info;
        var isQuestion = item.status === 'permission' && selfLive._isQuestionStatus(info);
        var kind = isQuestion ? (info.interactiveKind || 'question') : (info.interactiveKind || '');
        var cue = isQuestion ? (kind === 'plan' ? '待审方案' : '待回答')
          : item.status === 'permission' ? '需确认'
            : item.status === 'failed' ? '失败'
              : item.status === 'monitoring' ? '后台监控'
                : item.status === 'unconfirmed' ? '待确认'
                  : item.status === 'done' ? '已完成' : '';
        var promptCue = item.status === 'permission' ? selfLive._decodedInteractiveCue(info) : '';
        var allowTool = item.status === 'working' || item.status === 'permission';
        var liveTool = allowTool ? (info.toolName || '') : '';
        var customLabel = pane.label && String(pane.label).trim();
        var paneTitle = customLabel
          || (item.status === 'permission' ? (promptCue || info.prompt || info.reason || info.lastMessage || info.label || liveTool || pane.command || '')
            : item.status === 'monitoring' ? ((Array.isArray(info.backgroundCommands) && info.backgroundCommands[0] && (typeof info.backgroundCommands[0] === 'string' ? info.backgroundCommands[0] : (info.backgroundCommands[0].label || info.backgroundCommands[0].name || info.backgroundCommands[0].command))) || info.lastMessage || info.prompt || '后台监控中')
              : item.status === 'unconfirmed' ? (info.reason || info.prompt || '待确认状态')
                : (info.prompt || info.reason || info.lastMessage || info.label || liveTool || pane.command || ''));
        paneTitle = String(paneTitle).replace(/\s+/g, ' ').trim();
        var target = { name: 'terminal', params: {
          serverId: serverId, sessionId: item.session.id, windowId: item.win.id, paneId: pane.id,
        } };
        var idAttrs = ' data-server-id="' + esc(serverId) + '" data-session="' + esc(item.session.id) + '" data-window="' + esc(item.win.id) + '" data-pane="' + esc(pane.id) + '"';
        var navAttrs = windowAction
          ? ' data-action="' + esc(windowAction) + '"' + idAttrs
          : ' data-route="' + esc(global.Router.serialize(target)) + '"' + idAttrs;
        var dragAttrs = isTmuxProvider
          ? ' draggable="true" data-pane-drag="1" data-provider="tmux"'
            + ' data-pane-count="' + esc(String((item.win.panes || []).length)) + '"'
          : '';
        var appKind = info.appKind || info.agentType || global.AgentIcons.resolveKind(pane.command || pane.name, pane.agentType);
        var iconHtml = global.AgentIcons.appIcon(appKind || 'shell', 'live-' + pane.id);
        var statusHtml = global.AgentIcons.statusIcon(item.status, info.unread, {
          surface: 'pane', updatedAt: info.updatedAt, interactiveKind: kind,
        });
        var tsBucket = info.updatedAt ? Math.floor(Number(info.updatedAt) / 15000) * 15000 : 0;
        var relTime = tsBucket ? global.AgentIcons.formatRelativeTime(tsBucket) : '';
        var titleHtml = paneTitle && paneTitle !== item.win.name
          ? '<strong>' + esc(paneTitle) + '</strong><span> · ' + esc(item.win.name) + '</span>'
          : '<strong>' + esc(item.win.name) + '</strong>';
        var rightHtml = item.status === 'working'
          ? statusHtml
          : ((cue ? '<span class="sb-live-cue">' + cue + '</span>' : '')
            + (relTime && relTime !== 'now'
              ? '<span class="sb-live-time" data-ts="' + esc(String(tsBucket)) + '">' + esc(relTime) + '</span>'
              : ''));
        var tooltip = promptCue && customLabel && promptCue !== customLabel
          ? (customLabel + '：' + promptCue + ' · ' + item.win.name)
          : ((paneTitle ? paneTitle + ' · ' : '') + item.win.name);
        var itemCls = isQuestion ? 'question'
          : (item.status === 'permission' ? 'attention' : item.status === 'done' ? 'done-unread' : item.status);
        var isCurrent = Boolean(
          currentWindowId && item.win.id === currentWindowId
          && (currentPaneId ? pane.id === currentPaneId : Boolean(pane.active))
        );
        var btnHtml = '<button type="button" class="sb-live-item is-' + esc(itemCls) + (isCurrent ? ' is-active' : '') + '"'
          + (isCurrent ? ' aria-current="true"' : '')
          + dragAttrs
          + navAttrs + ' data-locate="1" title="' + esc(tooltip) + '">'
          + iconHtml + '<span class="sb-live-title">' + titleHtml + '</span>'
          + (rightHtml ? '<span class="sb-live-right">' + rightHtml + '</span>' : '')
          + '</button>';
        var liveChildrenHtml = selfLive._renderAgentChildrenHtml(info, { maxRows: 3, compactClass: 'is-live-children' });
        return liveChildrenHtml ? ('<div class="sb-live-entry">' + btnHtml + liveChildrenHtml + '</div>') : btnHtml;
      }).join('');
      var moreHtml = displayOrder.length > 3
        ? '<button type="button" class="sb-live-more" data-action="toggle-live-strip-all">'
          + (hiddenCount > 0 ? ('展开其余 ' + hiddenCount + ' 项') : '收起多余项') + '</button>'
        : '';
      var summaryParts = [];
      if (liveCounts.question) summaryParts.push('待回答 ' + liveCounts.question);
      if (liveCounts.attention) summaryParts.push('待确认 ' + liveCounts.attention);
      if (liveCounts.failed) summaryParts.push('失败 ' + liveCounts.failed);
      if (liveCounts.working) summaryParts.push('进行中 ' + liveCounts.working);
      if (liveCounts.monitoring) summaryParts.push('监控 ' + liveCounts.monitoring);
      if (liveCounts.doneUnread) summaryParts.push('已完成 ' + liveCounts.doneUnread);
      var summaryLabel = summaryParts.join(' · ');
      var liveDotCls = (liveCounts.attention + liveCounts.failed)
        ? ' is-urgent'
        : (liveCounts.question ? ' is-question' : (!liveCounts.working && liveCounts.doneUnread ? ' is-done' : ''));
      var headHtml = items.length
        ? '<div class="sb-live-head">'
          + '<span class="sb-live-summary"><span class="sb-live-dot' + liveDotCls + '" aria-hidden="true"></span><span>' + esc(summaryLabel) + '</span></span>'
          + '<button type="button" class="sb-live-toggle" data-action="toggle-live-strip" aria-expanded="' + (this._liveStripCollapsed ? 'false' : 'true') + '">' + (this._liveStripCollapsed ? '展开' : '收起') + '</button>'
          + '</div>'
        : '';
      state.order = displayOrder;
      state.statuses = Object.create(null);
      items.forEach(function (item) { state.statuses[item.key] = item.status; });
      state.uiKey = uiKey;
      state.html = '<div class="sb-live-collapse' + (items.length ? ' is-open' : '') + '"><div class="sb-live-inner">'
        + headHtml
        + '<div class="sb-live-strip" role="region" aria-label="跨窗口动态"' + (this._liveStripCollapsed ? ' hidden' : '') + '>' + inner + moreHtml + '</div>'
        + '</div></div>';
      return state.html;
    },

    setCrossWindowActivityFrozen: function (serverId, frozen) {
      var state = this._crossWindowActivityByServer[serverId];
      if (!state || state.frozen === Boolean(frozen)) return;
      state.frozen = Boolean(frozen);
      if (!state.frozen && global.Router && typeof global.Router.current === 'function') this.render(global.Router.current());
    },

    _renderCollapsedRadar: function (serverId, route) {
      var radar = el('ms-rail-radar');
      if (!radar) return;
      if (!serverId) {
        radar.innerHTML = '';
        radar._lastHtml = '';
        return;
      }
      var workspace = this.workspace(serverId);
      var sessions = this._visibleSessions(workspace);
      var params = (route && route.params) || {};
      var focused = global.Blocks?.ui?.selectedContext?.();
      var currentWindowId = params.windowId
        || (focused && focused.onTerminal && focused.serverId === serverId ? focused.windowId : null);
      var currentPaneId = params.paneId
        || (focused && focused.onTerminal && focused.serverId === serverId ? focused.paneId : null);
      var rank = { permission: 0, needs_you: 0, failed: 1, working: 2, done: 3 };
      var hasAgentPanes = Boolean(global.AgentStatus && typeof global.AgentStatus.getWindowAgentPanes === 'function');
      var windows = [];
      sessions.forEach(function (session) {
        (session.windows || []).forEach(function (win) {
          var paneEntries = hasAgentPanes ? global.AgentStatus.getWindowAgentPanes(serverId, win) : [];
          var activePrimary = paneEntries.find(function (entry) {
            var status = entry.info && entry.info.status;
            return status === 'permission' || status === 'needs_you' || status === 'failed' || status === 'working'
              || (status === 'done' && entry.info.unread === true);
          }) || null;
          var primary = activePrimary || paneEntries[0] || null;
          var isCurrent = win.id === currentWindowId;
          if (!isCurrent && !primary) return;
          var status = primary && primary.info.status === 'needs_you' ? 'permission'
            : primary && primary.info.status || (isCurrent ? 'current' : '');
          var pane = (currentPaneId && isCurrent && (win.panes || []).find(function (item) { return item.id === currentPaneId; }))
            || (activePrimary && activePrimary.pane)
            || (win.panes || []).find(function (item) { return item.active; }) || (win.panes || [])[0] || null;
          windows.push({ session: session, win: win, pane: pane, info: primary && primary.info, status: status, current: isCurrent });
        });
      });
      windows.sort(function (a, b) {
        if (a.current !== b.current) return a.current ? -1 : 1;
        return (rank[a.status] == null ? 9 : rank[a.status]) - (rank[b.status] == null ? 9 : rank[b.status])
          || Number(a.win.index || 0) - Number(b.win.index || 0);
      });
      var windowAction = terminalViews().map(function (entry) {
        return entry.windowAction && entry.windowAction(serverId);
      }).find(Boolean);
      var html = windows.slice(0, 6).map(function (entry) {
        var target = { name: 'terminal', params: {
          serverId: serverId, sessionId: entry.session.id, windowId: entry.win.id,
        } };
        var navAttrs = windowAction
          ? ' data-action="' + esc(windowAction) + '" data-server-id="' + esc(serverId) + '"'
            + ' data-session="' + esc(entry.session.id) + '" data-window="' + esc(entry.win.id) + '"'
          : ' data-route="' + esc(global.Router.serialize(target)) + '"'
            + ' data-server-id="' + esc(serverId) + '" data-session="' + esc(entry.session.id) + '" data-window="' + esc(entry.win.id) + '"';
        var winNameStr = String(entry.win.name || entry.win.id || '?').trim();
        var isAsciiWin = /^[A-Za-z0-9]/.test(winNameStr);
        var badge = isAsciiWin ? winNameStr.slice(0, 2) : winNameStr.slice(0, 1);
        var radarDotStatus = entry.status === 'permission' && this._isQuestionStatus(entry.info)
          ? 'question'
          : (entry.status || 'current');
        return '<button type="button" class="radar-dot-btn' + (entry.current ? ' is-current' : '') + '"'
          + navAttrs + ' data-locate="1"'
          + ' data-status="' + esc(radarDotStatus) + '"'
          + ' aria-label="' + esc(entry.win.name + ' · ' + (entry.session.sshGroup || entry.session.name)) + '"'
          + ' aria-describedby="ms-rail-radar-popover">'
          + '<span class="radar-window-badge">' + esc(badge) + '</span>'
          + '<span class="radar-perf-bar" data-perf-radar-win="' + esc(entry.win.id) + '" data-perf-server="' + esc(serverId) + '" aria-hidden="true" hidden></span>'
          + '<span class="radar-status-dot is-' + esc(radarDotStatus) + '" aria-hidden="true"></span></button>';
      }, this).join('');
      if (radar._lastHtml !== html) {
        radar._lastHtml = html;
        radar.innerHTML = html;
        if (global.PerfTelemetry && typeof global.PerfTelemetry.schedulePatch === 'function') {
          global.PerfTelemetry.schedulePatch(radar);
        }
      }
    },

    showRailRadarPopover: function (anchor, serverId, sessionId, windowId) {
      var popover = el('ms-rail-radar-popover');
      if (!popover || !anchor) return;
      if (global.AgentQuotaTelemetry && typeof global.AgentQuotaTelemetry.closePopover === 'function') {
        global.AgentQuotaTelemetry.closePopover();
      }
      if (global.PerfTelemetry && typeof global.PerfTelemetry.closePopover === 'function') {
        global.PerfTelemetry.closePopover();
      }
      var workspace = this.workspace(serverId);
      var session = this._findSession(workspace, sessionId);
      var win = this._findWindow(session, windowId);
      if (!session || !win) return;
      var allEntries = (global.AgentStatus && typeof global.AgentStatus.getWindowAgentPanes === 'function')
        ? global.AgentStatus.getWindowAgentPanes(serverId, win)
        : (win.panes || []).map(function (pane) { return { pane: pane, info: {} }; });
      if (!allEntries.length && (win.panes || []).length) {
        allEntries = win.panes.map(function (pane) { return { pane: pane, info: {} }; });
      }
      var visibleEntries = allEntries.slice(0, 4);
      var overflowCount = Math.max(0, allEntries.length - visibleEntries.length);
      var windowAction = terminalViews().map(function (entry) {
        return entry.windowAction && entry.windowAction(serverId);
      }).find(Boolean);
      var self = this;
      var rows = visibleEntries.map(function (entry, idx) {
        var pane = entry.pane || {};
        var info = entry.info || {};
        var status = info.status === 'needs_you' ? 'permission' : info.status;
        var promptCue = status === 'permission' ? self._decodedInteractiveCue(info) : '';
        var rawTitle = pane.label || promptCue || info.prompt || info.reason || info.lastMessage || info.label || self._paneDisplayTitle(serverId, pane) || '';
        var title = String(rawTitle).replace(/\s+/g, ' ').trim() || ('窗格 ' + (Number.isInteger(pane.index) ? (pane.index + 1) : (idx + 1)));
        var target = {
          name: 'terminal',
          params: { serverId: serverId, sessionId: session.id, windowId: win.id, paneId: pane.id },
        };
        var navAttrs = windowAction
          ? ' data-action="' + esc(windowAction) + '" data-server-id="' + esc(serverId) + '"'
            + ' data-session="' + esc(session.id) + '" data-window="' + esc(win.id) + '"'
            + (pane.id ? ' data-pane="' + esc(pane.id) + '"' : '')
          : ' data-route="' + esc(global.Router.serialize(target)) + '"';
        return '<button type="button" class="crumb-option rail-radar-row"' + navAttrs + ' data-locate="1">'
          + (global.AgentIcons ? global.AgentIcons.statusIcon(status, info.unread, {
            surface: 'pane', updatedAt: info.updatedAt, interactiveKind: info.interactiveKind,
          }) : '')
          + '<span>' + esc(title) + '</span>'
          + (pane.id ? '<span class="rail-radar-perf" data-perf-pane="' + esc(pane.id) + '" data-perf-server="' + esc(serverId) + '" data-perf-variant="inline" data-perf-single="1" hidden></span>' : '')
          + '</button>';
      }).join('');
      var moreHtml = overflowCount > 0
        ? '<small class="rail-radar-more">+' + esc(String(overflowCount)) + ' 个窗格</small>'
        : '';
      popover.innerHTML = '<strong>' + esc(win.name || win.id) + '</strong><small>' + esc(session.sshGroup || session.name) + '</small>'
        + (rows ? '<div class="rail-radar-rows">' + rows + moreHtml + '</div>' : '');
      if (global.PerfTelemetry && typeof global.PerfTelemetry.schedulePatch === 'function') {
        global.PerfTelemetry.schedulePatch(popover);
      }
      popover.setAttribute('role', 'region');
      popover.setAttribute('aria-label', (win.name || win.id) + ' 窗格');
      popover.hidden = false;
      var anchorRect = anchor.getBoundingClientRect();
      var rail = el('ms-rail-radar');
      var railRect = rail && rail.getBoundingClientRect ? rail.getBoundingClientRect() : anchorRect;
      var width = popover.getBoundingClientRect().width || 248;
      var height = popover.getBoundingClientRect().height || 64;
      popover.style.left = Math.max(8, Math.min(railRect.right + 8, global.innerWidth - width - 8)) + 'px';
      popover.style.top = Math.max(8, Math.min(anchorRect.top, global.innerHeight - height - 8)) + 'px';
    },

    hideRailRadarPopover: function () {
      var popover = el('ms-rail-radar-popover');
      if (popover) popover.hidden = true;
    },

    _loadWorktreePrefs: function () {
      try {
        var saved = global.localStorage && global.localStorage.getItem(this.WORKTREE_GROUPING_KEY);
        if (saved === '1' || saved === 'true') this._worktreeGrouping = true;
        else if (saved === '0' || saved === 'false') this._worktreeGrouping = false;
      } catch (_e) { /* ignore storage errors */ }
      try {
        var rawCollapsed = global.localStorage && global.localStorage.getItem(this.WORKTREE_COLLAPSED_KEY);
        if (rawCollapsed) {
          var parsed = JSON.parse(rawCollapsed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            this._collapsedWorktreeGroups = Object.assign(Object.create(null), parsed);
          }
        }
      } catch (_e) { /* ignore storage errors */ }
    },

    _saveWorktreeCollapsed: function () {
      try {
        if (global.localStorage) {
          global.localStorage.setItem(this.WORKTREE_COLLAPSED_KEY, JSON.stringify(this._collapsedWorktreeGroups));
        }
      } catch (_e) { /* ignore storage errors */ }
    },

    _renderWorktreeGroupedTree: function (serverId, sessions, params) {
      var groups = Object.create(null);
      var order = [];
      for (var sIdx = 0; sIdx < sessions.length; sIdx += 1) {
        var session = sessions[sIdx];
        var windows = session.windows || [];
        for (var wIdx = 0; wIdx < windows.length; wIdx += 1) {
          var win = windows[wIdx];
          var panes = win.panes || [];
          var ap = panes.find(function (p) { return p.active; }) || panes[0];
          var cwd = (ap && (ap.cwd || ap.path)) || '';
          var folder = cwd ? (cwd.split(/[\\/]+/).filter(Boolean).pop() || cwd) : (session.sshGroup || session.name);
          var key = cwd || ('session:' + session.id);
          if (!groups[key]) {
            groups[key] = { label: folder, cwd: cwd, items: [] };
            order.push(key);
          }
          groups[key].items.push({ session: session, win: win });
        }
      }
      var self = this;
      return order.map(function (key) {
        var grp = groups[key];
        var collapsed = Boolean(self._collapsedWorktreeGroups[key]);
        var expanded = !collapsed;
        var rows = expanded ? grp.items.map(function (entry) {
          return self._renderWindowRow(serverId, entry.session, entry.win, params);
        }).join('') : '';
        var rightHtml = '';
        if (!expanded) {
          var grpWins = grp.items.map(function (entry) { return entry.win; });
          var grpPills = self._renderStatusPills(self._collectPaneStatusCounts(serverId, grpWins));
          rightHtml = '<span class="tree-session-right">'
            + (grpPills ? '<span class="tree-session-status">' + grpPills + '</span>' : '')
            + '<span class="sb-collapse-pill" aria-hidden="true">' + COLLAPSE_TRI_SVG + grp.items.length + '</span>'
            + '</span>';
        }
        return '<div class="tree-session-group" data-worktree-group="' + esc(key) + '"><div class="tree-session-row" data-entity-name="' + esc(grp.label) + '" data-worktree-key="' + esc(key) + '">'
          + '<button type="button" class="tree-item" data-worktree-toggle="' + esc(key) + '" title="' + esc(grp.cwd || grp.label) + '" aria-expanded="' + (expanded ? 'true' : 'false') + '">'
          + '<span class="tree-session-name">' + esc(grp.label) + '</span>'
          + rightHtml
          + '<span class="cmd">' + grp.items.length + '</span></button></div>'
          + (expanded ? ('<div class="tree-window-list">' + rows + '</div>') : '')
          + '</div>';
      }).join('');
    },

    setWorktreeGrouping: function (enabled) {
      this._worktreeGrouping = Boolean(enabled);
      try {
        if (global.localStorage) {
          global.localStorage.setItem(this.WORKTREE_GROUPING_KEY, this._worktreeGrouping ? '1' : '0');
        }
      } catch (_e) { /* ignore storage errors */ }
      if (typeof this.render === 'function' && global.Router && typeof global.Router.current === 'function') {
        try { this.render(global.Router.current()); } catch { /* ignore */ }
      }
    },

    toggleWorktreeGroup: function (groupKey) {
      if (!groupKey) return;
      if (this._collapsedWorktreeGroups[groupKey]) delete this._collapsedWorktreeGroups[groupKey];
      else this._collapsedWorktreeGroups[groupKey] = true;
      this._saveWorktreeCollapsed();
      if (typeof this.render === 'function' && global.Router && typeof global.Router.current === 'function') {
        try { this.render(global.Router.current()); } catch { /* ignore */ }
      }
    },

    _renderAgentChildrenHtml: function (info, opts) {
      if (!info || !global.AgentIcons || typeof global.AgentIcons.formatChildRows !== 'function') return '';
      var o = opts && typeof opts === 'object' ? opts : {};
      var formatted = global.AgentIcons.formatChildRows(info, { maxRows: o.maxRows || 3, now: o.now });
      if (!formatted || !formatted.rows || !formatted.rows.length) return '';
      var extraCls = o.compactClass ? (' ' + o.compactClass) : '';
      var rowsHtml = formatted.rows.map(function (row) {
        var icoHtml = row.kind === 'timer'
          ? '<span class="agent-child-ico is-timer" aria-hidden="true">' + CHILD_TIMER_SVG + '</span>'
          : (row.kind === 'command'
              ? '<span class="agent-child-ico is-cmd" aria-hidden="true">' + CHILD_CMD_SVG + '</span>'
              : '<span class="agent-child-ico is-dot is-' + esc(row.status || 'working') + '" aria-hidden="true"></span>');
        var trailText = row.detail || '';
        var timeAttr = row.expiresAt > 0 ? ' data-expires-at="' + esc(String(row.expiresAt)) + '"' : '';
        var timeHtml = row.timeText
          ? '<span class="agent-child-time"' + timeAttr + '>' + esc(row.timeText) + '</span>'
          : '';
        var tipParts = [row.name, trailText, row.timeText].filter(Boolean);
        return '<div class="tree-agent-child is-kind-' + esc(row.kind) + ' is-' + esc(row.status || 'working') + '" role="listitem" title="' + esc(tipParts.join(' · ')) + '">'
          + icoHtml
          + '<span class="agent-child-line">'
          + '<span class="agent-child-name">' + esc(row.name) + '</span>'
          + (trailText ? '<span class="agent-child-sep" aria-hidden="true">·</span><span class="agent-child-detail">' + esc(trailText) + '</span>' : '')
          + '</span>'
          + timeHtml
          + '</div>';
      }).join('');
      if (formatted.overflow > 0) {
        rowsHtml += '<div class="tree-agent-child is-overflow" role="listitem">+' + esc(String(formatted.overflow)) + '</div>';
      }
      return '<div class="tree-agent-children' + extraCls + '" role="list" aria-label="子任务与后台任务">' + rowsHtml + '</div>';
    },

    _renderAgentRows: function (serverId, session, win, params, windowAction) {
      if (!global.AgentStatus || typeof global.AgentStatus.getWindowAgentPanes !== 'function' || !global.AgentIcons) {
        return '';
      }
      var agentPanes = global.AgentStatus.getWindowAgentPanes(serverId, win);
      if (!agentPanes.length) return '';

      var displayCommand = '';
      var panes = win.panes || [];
      var dp = panes.find(function (item) { return item.active; }) || panes[0];
      if (dp) {
        displayCommand = String(dp.command || dp.name || '').split(/[\\/]+/).filter(Boolean).pop() || '';
        displayCommand = displayCommand.replace(/\.exe$/i, '');
      }

      var single = agentPanes[0];
      var singleInfo = single && single.info;
      var hasSingleSubagents = Boolean(singleInfo && Array.isArray(singleInfo.subagents) && singleInfo.subagents.length > 0);
      var hasSingleBg = Boolean(singleInfo && Array.isArray(singleInfo.backgroundCommands) && singleInfo.backgroundCommands.length > 0);
      var richSingle = agentPanes.length === 1 && Boolean(
        singleInfo.shortModel
        || singleInfo.prompt
        || singleInfo.subagentCount > 0
        || hasSingleSubagents
        || hasSingleBg
        || (singleInfo.status && singleInfo.status !== 'idle' && singleInfo.label && singleInfo.label !== displayCommand && singleInfo.label !== win.name)
      );
      if (agentPanes.length < 2 && !richSingle) return '';

      var focused = global.Blocks?.ui?.selectedContext();
      var activePaneId = (focused && focused.onTerminal && focused.serverId === serverId && focused.windowId === win.id && focused.paneId)
        || (params.windowId === win.id ? params.paneId : null);

      var selfAgentRows = this;
      var rows = agentPanes.map(function (entry) {
        var pane = entry.pane;
        var info = entry.info;
        var isPaneActive = Boolean(activePaneId && pane.id === activePaneId);
        var isQuestion = info.status === 'permission' && selfAgentRows._isQuestionStatus(info);
        var stateClass = isQuestion
          ? ' is-question'
          : (info.status === 'permission'
              ? ' is-attention'
              : (info.status === 'failed' ? ' is-failed' : (info.status === 'done' && info.unread ? ' is-done-unread' : '')));
        var customPaneName = pane && pane.label && String(pane.label).trim();
        var promptCue = info.status === 'permission' ? selfAgentRows._decodedInteractiveCue(info) : '';
        var detailText = promptCue || info.prompt || info.label || (pane && pane.title && global.AgentIcons.stripTitle ? global.AgentIcons.stripTitle(pane.title) : '');
        var titleText = customPaneName || detailText || global.AgentIcons.labelOf(info.agentType || info.appKind);
        var tooltipText = customPaneName && detailText && detailText !== customPaneName
          ? (customPaneName + ' · ' + detailText)
          : titleText;
        var relTime = info.updatedAt ? global.AgentIcons.formatRelativeTime(info.updatedAt) : '';
        var modelText = info.shortModel || '';
        var target = {
          name: 'terminal',
          params: {
            serverId: serverId,
            sessionId: session.id,
            windowId: win.id,
            paneId: pane.id,
          },
        };
        var navAttrs = windowAction
          ? ' data-action="' + esc(windowAction) + '" data-server-id="' + esc(serverId) + '" data-session="' + esc(session.id) + '" data-window="' + esc(win.id) + '" data-pane="' + esc(pane.id) + '"'
          : ' data-route="' + esc(global.Router.serialize(target)) + '"';
        var childrenHtml = selfAgentRows._renderAgentChildrenHtml(info, { maxRows: 3 });
        var subagentHtml = (!childrenHtml && info.subagentCount > 0)
          ? '<span class="agent-row-subagents" title="活跃子代理">×' + esc(String(info.subagentCount)) + '</span>'
          : '';
        var tsBucket = info.updatedAt ? Math.floor(Number(info.updatedAt) / 15000) * 15000 : 0;
        var metaHtml = (modelText || relTime)
          ? '<span class="agent-row-meta">'
            + (modelText ? '<span class="agent-row-model">' + esc(modelText) + '</span>' : '')
            + (relTime ? '<span class="agent-row-time" data-ts="' + esc(String(tsBucket || '')) + '">' + esc(relTime) + '</span>' : '')
            + '</span>'
          : '';

        return '<div class="tree-agent-row' + stateClass + (childrenHtml ? ' has-children' : '') + '" data-pane="' + esc(pane.id) + '" data-session="' + esc(session.id) + '" data-window="' + esc(win.id) + '" data-server-id="' + esc(serverId) + '">'
          + '<button type="button" class="tree-agent-btn ' + (isPaneActive ? 'active' : '') + '"'
          + navAttrs
          + ' title="' + esc(tooltipText) + '">'
          + global.AgentIcons.statusIcon(info.status, info.unread, {
              surface: 'pane',
              updatedAt: info.updatedAt,
              interactiveKind: info.interactiveKind,
            })
          + global.AgentIcons.appIcon(info.appKind || info.agentType || 'shell', 'pane-' + pane.id)
          + '<span class="agent-row-title">' + esc(titleText) + '</span>'
          + subagentHtml
          + metaHtml
          + '<span class="agent-row-perf" data-perf-pane="' + esc(pane.id) + '" data-perf-server="' + esc(serverId) + '" data-perf-variant="inline" hidden></span>'
          + '</button>'
          + childrenHtml
          + '</div>';
      }).join('');

      return '<div class="tree-agent-list" data-window="' + esc(win.id) + '">' + rows + '</div>';
    },

    _resolveWindowStageMode: function (serverId, windowId, isActive) {
      if (global.Workbench && typeof global.Workbench.getStageMode === 'function') {
        var wbMode = global.Workbench.getStageMode(serverId, windowId);
        if (wbMode) return String(wbMode);
      }
      if (isActive && global.document && typeof global.document.querySelector === 'function') {
        var modeNode = global.document.querySelector('[data-stage-mode]');
        var domMode = modeNode && modeNode.getAttribute('data-stage-mode');
        if (domMode) return String(domMode);
      }
      return null;
    },

    _renderPaneRows: function (serverId, session, win, params, windowAction) {
      var workspace = this.workspace(serverId);
      var provider = (workspace && workspace.provider) || '';
      var isTmux = provider === 'tmux';
      var panes = Array.isArray(win && win.panes) ? win.panes : [];
      if (panes.length < 2) return '';

      var infoByPaneId = Object.create(null);
      if (global.AgentStatus && typeof global.AgentStatus.getWindowAgentPanes === 'function') {
        global.AgentStatus.getWindowAgentPanes(serverId, win).forEach(function (entry) {
          if (entry && entry.pane && entry.pane.id && entry.info) {
            infoByPaneId[entry.pane.id] = entry.info;
          }
        });
      }

      var focused = global.Blocks?.ui?.selectedContext?.();
      var activeWindow = params.windowId === win.id
        || Boolean(focused && focused.onTerminal && focused.serverId === serverId && focused.windowId === win.id);
      var activePaneId = (focused && focused.onTerminal && focused.serverId === serverId && focused.windowId === win.id && focused.paneId)
        || (params.windowId === win.id ? params.paneId : null);

      var selfPaneRows = this;
      var hasIcons = Boolean(global.AgentIcons);
      var rows = panes.map(function (pane, idx) {
        var info = infoByPaneId[pane.id]
          || (global.AgentStatus && typeof global.AgentStatus.getPane === 'function'
            ? global.AgentStatus.getPane(serverId, pane.id)
            : null);
        var status = info && info.status === 'needs_you' ? 'permission' : (info && info.status) || '';
        var isQuestion = status === 'permission' && selfPaneRows._isQuestionStatus(info);
        var stateClass = isQuestion
          ? ' is-question'
          : (status === 'permission'
              ? ' is-attention'
              : (status === 'failed'
                  ? ' is-failed'
                  : (status === 'done' && info && info.unread ? ' is-done-unread' : '')));
        var isPaneActive = Boolean(activeWindow && (activePaneId ? pane.id === activePaneId : Boolean(pane.active)));

        var customLabel = pane && pane.label && String(pane.label).trim();
        var strippedTitle = pane && pane.title
          ? (hasIcons && typeof global.AgentIcons.stripTitle === 'function'
              ? global.AgentIcons.stripTitle(pane.title)
              : String(pane.title))
          : '';
        strippedTitle = String(strippedTitle || '').replace(/\s+/g, ' ').trim();
        var cmdBase = pane ? String(pane.command || pane.name || '').split(/[\\/]+/).filter(Boolean).pop() || '' : '';
        cmdBase = cmdBase.replace(/\.exe$/i, '').trim();
        var agentLabel = info && (info.label
          || (hasIcons && typeof global.AgentIcons.labelOf === 'function' && (info.agentType || info.appKind)
            ? global.AgentIcons.labelOf(info.agentType || info.appKind)
            : ''));
        var paneName = customLabel
          || (info && info.label && String(info.label).trim())
          || strippedTitle
          || cmdBase
          || agentLabel
          || ('窗格 ' + (pane && pane.index != null ? pane.index : idx));

        var statusHtml = (hasIcons && status)
          ? global.AgentIcons.statusIcon(status, Boolean(info && info.unread), {
              surface: 'pane',
              updatedAt: info && info.updatedAt,
              interactiveKind: info && info.interactiveKind,
            })
          : '';
        var appKind = (info && (info.appKind || info.agentType))
          || (hasIcons && typeof global.AgentIcons.resolveKind === 'function'
            ? global.AgentIcons.resolveKind((pane && (pane.command || pane.name)) || '', pane && pane.agentType)
            : '');
        var appIconHtml = (hasIcons && appKind)
          ? global.AgentIcons.appIcon(appKind, 'pane-' + pane.id)
          : '';

        var cue = isQuestion
          ? (info && info.interactiveKind === 'plan' ? '待审方案' : '待回答')
          : status === 'permission' ? '需确认'
            : status === 'failed' ? '失败'
              : status === 'monitoring' ? '监控'
                : status === 'unconfirmed' ? '待确认'
                  : (status === 'done' && info && info.unread) ? '已完成' : '';

        var subagentHtml = (info && info.subagentCount > 0)
          ? '<span class="agent-row-subagents" title="活跃子代理">×' + esc(String(info.subagentCount)) + '</span>'
          : '';
        var tsBucket = (info && info.updatedAt) ? Math.floor(Number(info.updatedAt) / 15000) * 15000 : 0;
        var relTime = (tsBucket && hasIcons && typeof global.AgentIcons.formatRelativeTime === 'function')
          ? global.AgentIcons.formatRelativeTime(tsBucket)
          : '';
        if (relTime === 'now') relTime = '';
        var metaHtml = (cue || relTime)
          ? '<span class="agent-row-meta">'
            + (cue ? '<span class="tree-pane-cue">' + esc(cue) + '</span>' : '')
            + (relTime ? '<span class="agent-row-time" data-ts="' + esc(String(tsBucket)) + '">' + esc(relTime) + '</span>' : '')
            + '</span>'
          : '';

        var target = {
          name: 'terminal',
          params: {
            serverId: serverId,
            sessionId: session.id,
            windowId: win.id,
            paneId: pane.id,
          },
        };
        var navAttrs = windowAction
          ? ' data-action="' + esc(windowAction) + '" data-server-id="' + esc(serverId) + '"'
            + ' data-session="' + esc(session.id) + '" data-window="' + esc(win.id) + '" data-pane="' + esc(pane.id) + '"'
          : ' data-route="' + esc(global.Router.serialize(target)) + '"'
            + ' data-server-id="' + esc(serverId) + '" data-session="' + esc(session.id) + '"'
            + ' data-window="' + esc(win.id) + '" data-pane="' + esc(pane.id) + '"';
        var dragAttrs = isTmux
          ? ' draggable="true" data-pane-drag="1" data-provider="tmux" data-pane-count="' + esc(String(panes.length)) + '"'
          : ' data-provider="' + esc(provider) + '"';

        return '<button type="button" class="tree-pane-row' + stateClass + (isPaneActive ? ' active' : '') + '"'
          + (isPaneActive ? ' aria-current="true"' : '')
          + dragAttrs
          + navAttrs
          + ' data-locate="1"'
          + ' title="' + esc(paneName) + '">'
          + statusHtml
          + appIconHtml
          + '<span class="agent-row-title">' + esc(paneName) + '</span>'
          + subagentHtml
          + metaHtml
          + '</button>';
      }).join('');

      return '<div class="tree-pane-list" data-sidebar-pane-list="1"'
        + ' data-server-id="' + esc(serverId) + '" data-provider="' + esc(provider) + '"'
        + ' data-session="' + esc(session.id) + '" data-window="' + esc(win.id) + '"'
        + ' data-entity-name="' + esc(win.name) + '">'
        + rows
        + '</div>';
    },

    _renderWindowRow: function (serverId, session, win, params) {
      var workspace = this.workspace(serverId);
      var actions = (workspace && workspace.actions) || {};
      var windowAction = terminalViews().map(function (entry) { return entry.windowAction && entry.windowAction(serverId); }).find(Boolean);
      var focused = global.Blocks?.ui?.selectedContext();
      var active = params.windowId === win.id || !!(focused && focused.onTerminal && focused.serverId === serverId && focused.windowId === win.id);
      var panes = Array.isArray(win.panes) ? win.panes : [];
      var isMultiPane = panes.length >= 2;
      var stageMode = isMultiPane ? this._resolveWindowStageMode(serverId, win.id, active) : null;
      var windowExpanded = isMultiPane && Boolean(
        global.Store && typeof global.Store.isWindowExpanded === 'function'
        && global.Store.isWindowExpanded(serverId, win.id, { active: active, stageMode: stageMode })
      );
      var pane = panes[0];
      var displayPane = panes.find(function (item) { return item.active; }) || pane;
      var targetPane = this.resolveWindowPane(serverId, win);
      var target = {
        name: 'terminal',
        params: {
          serverId: serverId,
          sessionId: session.id,
          windowId: win.id,
          paneId: targetPane ? targetPane.id : undefined,
        },
      };
      var command = displayPane ? String(displayPane.command || displayPane.name || '').split(/[\\/]+/).filter(Boolean).pop() || '' : '';
      command = command.replace(/\.exe$/i, '');
      if (command === win.name || this._isIdleShellCommand(command)) command = '';

      var winAgent = global.AgentStatus && typeof global.AgentStatus.getWindow === 'function'
        ? global.AgentStatus.getWindow(serverId, win)
        : null;
      var counts = this._collectPaneStatusCounts(serverId, [win]);
      var winPillsHtml = this._renderStatusPills(counts);
      var appKind = (winAgent && winAgent.appKind)
        || (global.AgentIcons && displayPane ? global.AgentIcons.resolveKind(displayPane.command || displayPane.name, displayPane.agentType) : '');
      var winAppHtml = (appKind && global.AgentIcons) ? global.AgentIcons.appIcon(appKind, 'win-' + win.id) : '';
      if (winAppHtml && global.AgentIcons && typeof global.AgentIcons.isAgentKind === 'function' && global.AgentIcons.isAgentKind(appKind)) {
        command = '';
      }
      var stateCls = winAgent && winAgent.status === 'permission'
        ? (this._isQuestionStatus(winAgent) ? ' is-question' : ' is-attention')
        : (winAgent && winAgent.status === 'failed'
            ? ' is-failed'
            : (winAgent && winAgent.status === 'done' && winAgent.unread ? ' is-done-unread' : ''));
      var hasWinExtras = Boolean(command || winPillsHtml);
      var winPerfHtml = '<span class="sb-win-pill is-perf"'
        + ' data-perf-win="' + esc(win.id) + '"'
        + ' data-perf-server="' + esc(serverId) + '"'
        + ' data-perf-has-pills="' + (winPillsHtml ? '1' : '0') + '"'
        + ' hidden></span>';
      var winRightHtml = '<span class="sb-win-right' + (hasWinExtras ? '' : ' is-perf-only') + '">'
        + (command ? '<span class="cmd">' + esc(command) + '</span>' : '')
        + winPillsHtml
        + winPerfHtml
        + '</span>';
      var menuHtml = (windowAction || actions.renameWindow || actions.closeWindow)
        ? '<span class="tree-row-actions"><button type="button" class="tree-add-button tree-menu-button" data-action="workspace-entity-menu"'
          + ' aria-label="' + esc(win.name) + ' 的窗口操作" aria-haspopup="menu" aria-expanded="false"'
          + ' aria-controls="ms-sidebar-context-menu">' + TREE_DOTS_SVG + '</button></span>'
        : '';
      var toggleHtml = isMultiPane
        ? '<button type="button" class="tree-window-toggle"'
          + ' data-window-toggle="' + esc(win.id) + '"'
          + ' data-server-id="' + esc(serverId) + '"'
          + ' data-window-active="' + (active ? '1' : '0') + '"'
          + ' aria-expanded="' + (windowExpanded ? 'true' : 'false') + '"'
          + ' aria-label="' + (windowExpanded ? '折叠 ' : '展开 ') + esc(win.name) + ' 的窗格"'
          + ' title="' + (windowExpanded ? '折叠窗格' : '展开窗格') + '">'
          + WINDOW_CHEV_SVG
          + '</button>'
        : '';
      var paneListHtml = windowExpanded
        ? this._renderPaneRows(serverId, session, win, params, windowAction)
        : '';

      var winChildrenHtml = '';
      if (global.AgentStatus && typeof global.AgentStatus.getWindowAgentPanes === 'function' && global.AgentIcons && typeof global.AgentIcons.formatChildRows === 'function') {
        var winAgentPanes = global.AgentStatus.getWindowAgentPanes(serverId, win);
        if (winAgentPanes.length) {
          var combinedSubs = [];
          var combinedBg = [];
          var anchorStart = 0;
          var anchorUpdate = 0;
          winAgentPanes.forEach(function (entry) {
            var pi = entry && entry.info;
            if (!pi) return;
            if (Array.isArray(pi.subagents) && pi.subagents.length) combinedSubs = combinedSubs.concat(pi.subagents);
            if (Array.isArray(pi.backgroundCommands) && pi.backgroundCommands.length) combinedBg = combinedBg.concat(pi.backgroundCommands);
            if (!anchorStart && (pi.stateStartedAt || pi.startedAt)) anchorStart = pi.stateStartedAt || pi.startedAt;
            if (!anchorUpdate && pi.updatedAt) anchorUpdate = pi.updatedAt;
          });
          if (combinedSubs.length || combinedBg.length) {
            winChildrenHtml = this._renderAgentChildrenHtml(
              { subagents: combinedSubs, backgroundCommands: combinedBg, startedAt: anchorStart, updatedAt: anchorUpdate },
              { maxRows: 3, compactClass: 'is-window-children' }
            );
          }
        }
      }

      return '<div class="tree-window-row'
        + (isMultiPane ? ' has-panes' : '')
        + (windowExpanded ? ' is-expanded' : '')
        + (winChildrenHtml ? ' has-agent-children' : '')
        + '" data-sidebar-entity="window"'
        + ' data-server-id="' + esc(serverId) + '" data-provider="' + esc(workspace.provider) + '"'
        + ' data-session="' + esc(session.id) + '" data-window="' + esc(win.id) + '"'
        + ' data-window-index="' + esc(String(win.index)) + '"'
        + ' data-entity-name="' + esc(win.name) + '">'
        + toggleHtml
        + '<button type="button" class="tree-item ' + (active ? 'active' : '') + stateCls + '"'
        + (windowAction ? ' data-action="' + esc(windowAction) + '" data-server-id="' + esc(serverId) + '" data-session="' + esc(session.id) + '" data-window="' + esc(win.id) + '"' : ' data-route="' + esc(global.Router.serialize(target)) + '"')
        + ' title="' + esc(win.name) + '"'
        + (active ? ' aria-current="page"' : '')
        + '>'
        + (winAppHtml ? '<span class="sb-icon-slot">' + winAppHtml + '</span>' : '')
        + '<span class="tree-item-name">' + esc(win.name) + '</span>'
        + (active ? '<span class="sb-active-bar sb-active-dot" aria-hidden="true"></span>' : '')
        + winRightHtml + '</button>'
        + menuHtml
        + winChildrenHtml
        + '</div>'
        + paneListHtml;
    },

    _renderWindows: function (serverId, session, params, mobile) {
      var windows = session.windows || [];
      if (windows.length === 0) return '';
      var self = this;
      return '<div class="tree-window-list">' + windows.map(function (win) {
        return self._renderWindowRow(serverId, session, win, params);
      }).join('') + '</div>';
    },

    _renderUnavailableTree: function (serverId, health) {
      var stateTone = tone(health.state);
      var repair = health.state === 'auth_required' || health.state === 'host_key_error'
        ? '<button type="button" class="ms-btn primary" data-route="'
          + esc(global.Router.serialize({ name: 'server', params: { serverId: serverId, section: 'connection' } }))
          + '">修复连接</button>'
        : '<button type="button" class="ms-btn primary" data-action="probe">' + icon('refresh') + '重新检测</button>';
      return '<div class="tree-section-head"><span>工作区</span></div>'
        + '<div class="workspace-missing"><strong>' + esc(stateTone.label) + '</strong>'
        + '<p>当前无法连接工作区。</p>'
        + '<div class="workspace-missing-actions">' + repair + '</div></div>';
    },

    _renderMobile: function (route) {
      var title = el('ms-mobile-title');
      var subtitle = el('ms-mobile-subtitle');
      var trigger = global.document.querySelector('.mobile-workspace-trigger');
      if (!title || !subtitle || !trigger) return;
      var serverId = this.activeServerId();
      var server = this.server(serverId);
      var isTerminal = route && (route.name === 'terminal' || !!terminalView(route));
      trigger.hidden = false;
      trigger.disabled = false;
      trigger.setAttribute('aria-expanded', String(this.isMobileWorkspaceOpen()));

      if (isTerminal) {
        var params = route.params || {};
        var workspace = this.workspace(serverId);
        var entry = terminalView(route);
        if (entry) {
          var ctx = typeof entry.currentContext === 'function' ? entry.currentContext() : null;
          var wbSession = this._findSession(workspace, ctx && ctx.sessionId);
          var wbWin = this._findWindow(wbSession, ctx && ctx.windowId);
          title.textContent = wbWin ? (wbWin.index + ' ' + wbWin.name) : entry.title(route);
          subtitle.textContent = wbSession ? wbSession.name : (server ? server.name : serverId);
        } else {
          var session = this._findSession(workspace, params.sessionId);
          var win = this._findWindow(session, params.windowId);
          title.textContent = win ? (win.index + ' ' + win.name) : '选择工作区';
          subtitle.textContent = session ? (session.sshGroup || session.name) : (server ? server.name : serverId);
        }
      } else {
        title.textContent = this._titleFor(route);
        subtitle.textContent = server ? server.name : serverId;
      }

      trigger.title = subtitle.textContent + ' / ' + title.textContent;
      trigger.setAttribute('aria-label', trigger.title + ' · 会话与窗口菜单');

      var filesDisabled = !isTerminal || !this.mobilePaneId(route);
      var filesTitle = filesDisabled ? '进入终端后浏览文件' : '浏览当前窗格目录';
      global.document.querySelectorAll('.mobile-dock [data-action="mobile-files"], .ms-mobile-sheet-nav [data-action="mobile-files"]').forEach(function (files) {
        files.disabled = filesDisabled;
        files.title = filesTitle;
      });
      this._syncMobileTriggers();
    },

    mobilePaneId: function (route) {
      var entry = terminalView(route);
      if (entry) return entry.currentContext().paneId;
      var params = (route && route.params) || {};
      var session = this._findSession(this.workspace(params.serverId || 'local'), params.sessionId);
      var win = this._findWindow(session, params.windowId);
      var live = global.state;
      var target = global.TerminalTarget;
      if (live && target && target.serverId === (params.serverId || 'local')
        && target.sessionId === params.sessionId && target.windowId === params.windowId && live.currentPane) return live.currentPane;
      return params.paneId || (win && win.panes && win.panes[0] && win.panes[0].id) || null;
    },

    _syncMobileTriggers: function () {
      var open = this.isMobileWorkspaceOpen();
      global.document.querySelectorAll('[data-action="mobile-workspace"]').forEach(function (button) {
        button.setAttribute('aria-expanded', String(open));
        button.setAttribute('aria-controls', 'ms-mobile-workspace-sheet');
      });
    },

    isMobileWorkspaceOpen: function () {
      return !!el('ms-mobile-workspace-sheet');
    },

    _mobileWorkspaceTrigger: function () {
      return global.document.querySelector('.mobile-workspace-trigger');
    },

    _renderMobileWorkspaceTree: function () {
      var tree = el('ms-mobile-workspace-tree');
      if (!tree) return;
      var route = global.Store.getState().route || {};
      var nextHtml = this._renderTree(this.activeServerId(), route, true);
      if (tree._lastMobileTreeHtml !== nextHtml) {
        var prevScrollTop = tree.scrollTop;
        tree._lastMobileTreeHtml = nextHtml;
        tree.innerHTML = nextHtml;
        tree.scrollTop = prevScrollTop;
        if (global.AgentIcons && typeof global.AgentIcons.syncSpinnerPhases === 'function') {
          global.AgentIcons.syncSpinnerPhases(tree);
        }
        if (global.PerfTelemetry && typeof global.PerfTelemetry.schedulePatch === 'function') {
          global.PerfTelemetry.schedulePatch(tree);
        }
        var filter = el('ms-mobile-workspace-filter');
        if (filter && filter.value) this._applyMobileWorkspaceFilter(filter.value);
      }
      var sheet = el('ms-mobile-workspace-sheet');
      var isTerm = route.name === 'terminal' || !!terminalView(route);
      if (sheet) {
        sheet.classList.toggle('has-terminal', isTerm);
        var existingNav = sheet.querySelector('.ms-mobile-sheet-nav');
        if (isTerm) {
          if (!existingNav) {
            var nav = global.document.createElement('nav');
            nav.className = 'ms-mobile-sheet-nav';
            nav.setAttribute('aria-label', '工作台快捷切换');
            nav.innerHTML = '<button type="button" data-action="mobile-files"><svg class="ms-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9H3Z"/></svg><span>文件</span></button>'
              + '<button type="button" data-route="#/servers">' + icon('gauge') + '<span>状态</span></button>'
              + '<button type="button" data-route="#/settings">' + icon('settings') + '<span>设置</span></button>';
            var serverBtn = sheet.querySelector('.mobile-menu-server');
            if (serverBtn) sheet.insertBefore(nav, serverBtn);
            else sheet.appendChild(nav);
            var self = this;
            var sheetFilesBtn = nav.querySelector('[data-action="mobile-files"]');
            if (sheetFilesBtn) {
              sheetFilesBtn.addEventListener('click', function () {
                if (!sheetFilesBtn.disabled) self.closeMobileWorkspaceSheet({ restoreFocus: false });
              });
            }
          }
          var navFiles = sheet.querySelector('.ms-mobile-sheet-nav [data-action="mobile-files"]');
          if (navFiles) {
            navFiles.disabled = !this.mobilePaneId(route);
            navFiles.title = navFiles.disabled ? '进入终端后浏览文件' : '浏览当前窗格目录';
          }
        } else if (existingNav) {
          existingNav.remove();
        }
      }
    },

    _applyMobileWorkspaceFilter: function (rawQuery) {
      var tree = el('ms-mobile-workspace-tree');
      if (!tree) return;
      var q = String(rawQuery || '').trim().toLowerCase();
      var serverId = this.activeServerId();
      var workspace = this.workspace(serverId);
      var route = (global.Store && global.Store.getState && global.Store.getState().route) || {};
      var params = (route && route.params) || {};
      var groups = tree.querySelectorAll('.tree-session-group');
      var visibleGroups = 0;

      for (var i = 0; i < groups.length; i += 1) {
        var group = groups[i];
        var sessRow = group.querySelector('.tree-session-row');
        var toggleBtn = sessRow && sessRow.querySelector('[data-session-toggle], [data-worktree-toggle]');
        var injectedList = group.querySelector('.tree-window-list[data-filter-expanded="1"]');
        if (!q) {
          if (injectedList) {
            injectedList.remove();
            if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
          }
          group.hidden = false;
          var allRows = group.querySelectorAll('.tree-window-row');
          for (var r = 0; r < allRows.length; r += 1) {
            allRows[r].hidden = false;
            var al = allRows[r].nextElementSibling;
            if (al && al.classList && (al.classList.contains('tree-pane-list') || al.classList.contains('tree-agent-list'))) al.hidden = false;
          }
          visibleGroups += 1;
          continue;
        }

        var sessName = ((sessRow && sessRow.getAttribute('data-entity-name')) || '').toLowerCase();
        var sessMatch = sessName.indexOf(q) >= 0;

        // Auto-expand collapsed session/worktree groups so windows inside them are searchable.
        if (!group.querySelector('.tree-window-list') && sessRow && workspace) {
          var collapsedHtml = '';
          var sid = sessRow.getAttribute('data-session');
          var wtKey = sessRow.getAttribute('data-worktree-key');
          if (sid) {
            var sessObj = this._findSession(workspace, sid);
            if (sessObj && (sessObj.windows || []).length) {
              collapsedHtml = this._renderWindows(serverId, sessObj, params, true);
            }
          } else if (wtKey) {
            var visibleSessions = this._visibleSessions(workspace);
            var matchedRows = [];
            for (var si = 0; si < visibleSessions.length; si += 1) {
              var sItem = visibleSessions[si];
              var sWins = sItem.windows || [];
              for (var wi = 0; wi < sWins.length; wi += 1) {
                var wItem = sWins[wi];
                var wPanes = wItem.panes || [];
                var ap = wPanes.find(function (p) { return p.active; }) || wPanes[0];
                var cwd = (ap && (ap.cwd || ap.path)) || '';
                var wKey = cwd || ('session:' + sItem.id);
                if (wKey === wtKey) matchedRows.push(this._renderWindowRow(serverId, sItem, wItem, params));
              }
            }
            if (matchedRows.length) collapsedHtml = '<div class="tree-window-list">' + matchedRows.join('') + '</div>';
          }
          if (collapsedHtml) {
            var holder = global.document.createElement('div');
            holder.innerHTML = collapsedHtml;
            var nextList = holder.firstElementChild;
            if (nextList) {
              nextList.setAttribute('data-filter-expanded', '1');
              group.appendChild(nextList);
              injectedList = nextList;
              if (global.PerfTelemetry && typeof global.PerfTelemetry.schedulePatch === 'function') {
                global.PerfTelemetry.schedulePatch(nextList);
              }
            }
          }
        }

        var winRows = group.querySelectorAll('.tree-window-row');
        var anyWinMatch = false;
        for (var j = 0; j < winRows.length; j += 1) {
          var row = winRows[j];
          var winName = (row.getAttribute('data-entity-name') || row.textContent || '').toLowerCase();
          var hit = sessMatch || winName.indexOf(q) >= 0;
          row.hidden = !hit;
          var agentList = row.nextElementSibling;
          if (agentList && agentList.classList && (agentList.classList.contains('tree-pane-list') || agentList.classList.contains('tree-agent-list'))) {
            agentList.hidden = !hit;
          }
          if (hit) anyWinMatch = true;
        }
        var groupVisible = sessMatch || anyWinMatch;
        group.hidden = !groupVisible;
        if (injectedList) {
          if (groupVisible) {
            if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true');
          } else {
            injectedList.remove();
            if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
          }
        }
        if (groupVisible) visibleGroups += 1;
      }

      var emptyEl = tree.querySelector('.ms-mobile-filter-empty');
      if (q && groups.length > 0 && visibleGroups === 0) {
        if (!emptyEl) {
          emptyEl = global.document.createElement('div');
          emptyEl.className = 'workspace-missing ms-mobile-filter-empty';
          emptyEl.setAttribute('role', 'status');
          emptyEl.textContent = '没有匹配的会话或窗口';
          tree.appendChild(emptyEl);
        }
      } else if (emptyEl) {
        emptyEl.remove();
      }
    },

    _syncMobileWorkspaceSheet: function (route) {
      if (!this.isMobileWorkspaceOpen()) return;
      if (!route || !mobileLayout()) {
        this.closeMobileWorkspaceSheet({ restoreFocus: false });
        return;
      }
      this._renderMobileWorkspaceTree();
      if (global.AgentQuotaTelemetry && typeof global.AgentQuotaTelemetry.schedulePatch === 'function') {
        global.AgentQuotaTelemetry.schedulePatch();
      }
    },

    openMobileWorkspaceSheet: function () {
      var route = global.Store.getState().route || {};
      if (!mobileLayout() || this.isMobileWorkspaceOpen()) return;
      this.hideServerPicker();
      if (global.NotificationPanel && global.NotificationPanel.close) global.NotificationPanel.close();
      var focused = global.document.activeElement;
      if (focused && focused.matches('.xterm-helper-textarea')) focused.blur();
      this._mobileWorkspaceOrigin = focused;

      var overlay = global.document.createElement('div');
      overlay.id = 'ms-mobile-workspace-overlay';
      overlay.className = 'ms-mobile-workspace-overlay';

      var sheet = global.document.createElement('section');
      sheet.id = 'ms-mobile-workspace-sheet';
      sheet.className = 'ms-mobile-workspace-sheet';
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-modal', 'true');
      sheet.setAttribute('aria-label', '会话与窗口');
      var self = this;
      sheet.innerHTML = '<div class="ms-mobile-workspace-head">'
        + '<div><strong>会话与窗口</strong></div>'
        + '<button type="button" class="icon-btn" data-action="mobile-workspace-close" aria-label="关闭菜单">×</button>'
        + '</div><div id="ms-mobile-workspace-tree" class="ms-mobile-workspace-tree"></div>'
        + '<div class="ms-mobile-workspace-search">'
        + '<input type="search" id="ms-mobile-workspace-filter" class="ms-mobile-workspace-filter" placeholder="筛选会话或窗口…" aria-label="筛选会话或窗口">'
        + '</div><div id="ms-mobile-workspace-tools" class="ms-mobile-workspace-tools"></div>'
        + '<button type="button" class="ms-btn mobile-menu-server" data-action="mobile-server">切换服务器 · '
        + esc((this.server(this.activeServerId()) || {}).name || this.activeServerId()) + '</button>';

      global.document.body.appendChild(overlay);
      global.document.body.appendChild(sheet);
      var app = global.document.querySelector('.ms-app');
      if (app) { this._mobileAppWasInert = app.inert; app.inert = true; }
      this._renderMobileWorkspaceTree();
      if (global.AgentQuotaTelemetry && typeof global.AgentQuotaTelemetry.schedulePatch === 'function') {
        global.AgentQuotaTelemetry.schedulePatch();
      }
      if (global.NotificationPanel && global.NotificationPanel.syncAttention) global.NotificationPanel.syncAttention();
      this._syncNav(route);
      this._moveMobileToolsToSheet();
      var filterInput = el('ms-mobile-workspace-filter');
      if (filterInput) {
        filterInput.addEventListener('input', function () {
          self._applyMobileWorkspaceFilter(filterInput.value);
        });
      }
      var trigger = this._mobileWorkspaceTrigger();
      if (trigger) trigger.setAttribute('aria-expanded', 'true');
      this._syncMobileTriggers();

      overlay.addEventListener('click', function () { self.closeMobileWorkspaceSheet(); });
      this._mobileWorkspaceKeydown = function (event) {
        if (event.key === 'Tab') {
          var targets = Array.from(sheet.querySelectorAll('*')).filter(function (node) {
            return (node.matches('button,input,select,textarea') && !node.disabled)
              || node.matches('a[href],summary,[tabindex="0"]');
          });
          var first = targets[0];
          var last = targets[targets.length - 1];
          if (!first) return;
          if (event.shiftKey && (global.document.activeElement === first || !sheet.contains(global.document.activeElement))) {
            event.preventDefault(); last.focus();
          } else if (!event.shiftKey && (global.document.activeElement === last || !sheet.contains(global.document.activeElement))) {
            event.preventDefault(); first.focus();
          }
          return;
        }
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        self.closeMobileWorkspaceSheet();
      };
      global.document.addEventListener('keydown', this._mobileWorkspaceKeydown);
      var close = sheet.querySelector('[data-action="mobile-workspace-close"]');
      if (close) close.focus();
    },

    closeMobileWorkspaceSheet: function (options) {
      var sheet = el('ms-mobile-workspace-sheet');
      var overlay = el('ms-mobile-workspace-overlay');
      if (!sheet && !overlay) return;
      if (global.MsApp) global.MsApp._hideSidebarContextMenu();
      this._moveMobileToolsToStaging();
      var app = global.document.querySelector('.ms-app');
      if (app) app.inert = !!this._mobileAppWasInert;
      if (sheet) sheet.remove();
      if (overlay) overlay.remove();
      if (this._mobileWorkspaceKeydown) {
        global.document.removeEventListener('keydown', this._mobileWorkspaceKeydown);
        this._mobileWorkspaceKeydown = null;
      }
      var trigger = this._mobileWorkspaceTrigger();
      if (trigger) {
        trigger.setAttribute('aria-expanded', 'false');
        if (!options || options.restoreFocus !== false) {
          var origin = this._mobileWorkspaceOrigin;
          (origin && origin.isConnected && origin.matches('button,a[href],summary,[tabindex="0"]') ? origin : trigger).focus();
        }
      }
      this._mobileWorkspaceOrigin = null;
      this._syncMobileTriggers();
    },

    toggleMobileWorkspaceSheet: function () {
      if (this.isMobileWorkspaceOpen()) this.closeMobileWorkspaceSheet();
      else this.openMobileWorkspaceSheet();
    },

    _moveMobileToolsToSheet: function () {
      var staging = el('ms-mobile-tools');
      var target = el('ms-mobile-workspace-tools');
      if (!staging || !target) return;
      while (staging.firstChild) target.appendChild(staging.firstChild);
    },

    _moveMobileToolsToStaging: function () {
      var staging = el('ms-mobile-tools');
      var source = el('ms-mobile-workspace-tools');
      if (!staging || !source) return;
      while (source.firstChild) staging.appendChild(source.firstChild);
    },

    _titleFor: function (route) {
      if (!route || !route.name) return '终端工作台';
      if (route.name === 'servers') return '状态';
      if (route.name === 'settings') return '设置';
      if (route.name === 'ssh') return 'SSH 管理';
      if (route.name === 'server') {
        var slots = global.PanelSlots && global.PanelSlots.serverSections;
        var entry = slots && (slots.get(route.params.section) || slots.get(this.defaultStatusSection()));
        return entry ? entry.label : '状态';
      }
      return '终端工作台';
    },

    /** Marks the active top-level entry, matching the demo's rules. */
    _syncNav: function (route) {
      var name = route && route.name ? route.name : 'terminal';
      var isTerminal = name === 'terminal' || !!terminalView({ name: name });
      if (isTerminal && route && route.params && route.params.serverId) {
        this._lastTerminalServerId = route.params.serverId;
      }
      var homeRoute = global.Router.serialize({
        name: 'terminal',
        params: { serverId: this.terminalHomeServerId(route) },
      });
      global.document.querySelectorAll('[data-terminal-home]').forEach(function (home) {
        home.dataset.route = homeRoute;
      });
      var nodes = global.document.querySelectorAll('.sidebar-footer [data-route], .mobile-dock [data-route]');
      for (var i = 0; i < nodes.length; i += 1) {
        var target = nodes[i].dataset.route || '';
        var isActive = false;
        if (isTerminal) isActive = target.indexOf('#/terminal/') === 0;
        else if (name === 'servers' || name === 'server') isActive = target === '#/servers';
        else isActive = target === '#/' + name;
        nodes[i].classList.toggle('active', isActive);
        nodes[i].setAttribute('aria-current', isActive ? 'page' : 'false');
      }
    },

    _createCrumbChevron: function (doc, className) {
      var chev = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      chev.setAttribute('class', className);
      chev.setAttribute('viewBox', '0 0 16 16');
      chev.setAttribute('fill', 'none');
      chev.setAttribute('stroke', 'currentColor');
      chev.setAttribute('stroke-width', '1.6');
      chev.setAttribute('stroke-linecap', 'round');
      chev.setAttribute('stroke-linejoin', 'round');
      chev.setAttribute('aria-hidden', 'true');
      var path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M4.5 6.5 8 10l3.5-3.5');
      chev.appendChild(path);
      return chev;
    },

    _renderCrumb: function (crumbEl, parts) {
      if (!crumbEl) return;
      var doc = crumbEl.ownerDocument || global.document;
      var items = (parts || []).filter(function (item) {
        return item && String(item.text || '');
      });
      var popover = el('ms-server-popover');
      var pageTitle = el('ms-page-title');
      var prevAction = (popover && !popover.hidden && this._serverPickerAnchor
        && (crumbEl.contains(this._serverPickerAnchor) || (pageTitle && pageTitle.contains(this._serverPickerAnchor))))
        ? this._serverPickerAnchor.getAttribute('data-action')
        : null;
      crumbEl.textContent = '';
      for (var i = 0; i < items.length; i += 1) {
        if (i > 0) {
          var sep = doc.createElement('span');
          sep.className = 'crumb-sep';
          sep.setAttribute('aria-hidden', 'true');
          sep.textContent = ' / ';
          crumbEl.appendChild(sep);
        }
        var kind = items[i].kind || 'segment';
        if (kind === 'host') {
          var btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'crumb-seg crumb-host server-switcher';
          btn.setAttribute('data-action', 'server-switcher');
          btn.setAttribute('aria-haspopup', 'menu');
          btn.setAttribute('aria-controls', 'ms-server-popover');
          var dot = doc.createElement('span');
          dot.className = 'dot ' + (items[i].dot || 'checking');
          dot.setAttribute('aria-hidden', 'true');
          var nameSpan = doc.createElement('span');
          nameSpan.className = 'crumb-host-name';
          nameSpan.textContent = String(items[i].text);
          btn.append(dot, nameSpan, this._createCrumbChevron(doc, 'crumb-host-chev'));
          if (prevAction === 'server-switcher') this._serverPickerAnchor = btn;
          this._applyHostButtonMeta(btn, items[i]);
          crumbEl.appendChild(btn);
        } else if ((kind === 'session' && items[i].sessionId) || (kind === 'window' && items[i].windowId)) {
          var isWindow = kind === 'window';
          var actionName = isWindow ? 'window-switcher' : 'session-switcher';
          var trigger = doc.createElement('button');
          trigger.type = 'button';
          trigger.className = 'crumb-seg crumb-' + kind + ' crumb-trigger';
          trigger.setAttribute('data-action', actionName);
          if (items[i].serverId) trigger.setAttribute('data-server-id', String(items[i].serverId));
          trigger.setAttribute('data-session', String(items[i].sessionId || ''));
          if (isWindow) trigger.setAttribute('data-window', String(items[i].windowId));
          trigger.setAttribute('aria-haspopup', 'menu');
          trigger.setAttribute('aria-controls', 'ms-server-popover');
          trigger.setAttribute('aria-label', (isWindow ? '切换窗口，当前 ' : '切换会话，当前 ') + String(items[i].text));
          trigger.title = String(items[i].text);
          var labelSpan = doc.createElement('span');
          labelSpan.className = 'crumb-trigger-name';
          labelSpan.textContent = String(items[i].text);
          trigger.append(labelSpan, this._createCrumbChevron(doc, 'crumb-trigger-chev'));
          if (prevAction === actionName) {
            this._serverPickerAnchor = trigger;
            trigger.setAttribute('aria-expanded', 'true');
          } else {
            trigger.setAttribute('aria-expanded', 'false');
          }
          crumbEl.appendChild(trigger);
        } else {
          var seg = doc.createElement('span');
          seg.className = 'crumb-seg crumb-' + kind;
          seg.textContent = String(items[i].text);
          crumbEl.appendChild(seg);
        }
      }
    },

    /** Host > session > window > focused pane; primary title highlights focused pane. */
    setTerminalHeader: function (serverId, workspace, params) {
      var topbar = el('ms-topbar');
      var crumb = el('ms-crumb');
      var pageTitle = el('ms-page-title');
      if (!topbar || !crumb || !pageTitle) return;
      topbar.classList.add('terminal-layout');

      params = params || {};
      var hostMeta = this._hostMeta(serverId);
      var session = this._findSession(workspace, params.sessionId);
      var win = this._findWindow(session, params.windowId);
      var pane = this._findPane(win, params.paneId);
      var explicitTitle = params.paneTitle != null ? String(params.paneTitle).trim() : '';
      var paneName = explicitTitle || this._paneDisplayTitle(serverId, pane);
      if (win && paneName && (!win.panes || win.panes.length <= 1) && paneName === win.name) {
        paneName = '';
      }
      var previousTitle = pageTitle.textContent;
      var titleText = (win && paneName) ? paneName : (win ? win.name : (session ? (session.sshGroup || session.name) : '终端工作台'));
      if (params.titleOnly && win) {
        var usePaneSwitcherFast = Boolean(paneName || (win.panes || []).length > 1);
        var titleActionFast = usePaneSwitcherFast ? 'pane-switcher' : 'window-switcher';
        var expectedSession = session ? session.id : '';
        var expectedWindow = win.id;
        var expectedPane = usePaneSwitcherFast ? (pane ? pane.id : '') : '';
        var existingTrigger = pageTitle.querySelector('button.crumb-trigger');
        if (
          existingTrigger
          && existingTrigger.dataset.serverId === String(serverId)
          && existingTrigger.dataset.session === expectedSession
          && existingTrigger.dataset.window === expectedWindow
          && existingTrigger.dataset.action === titleActionFast
          && (existingTrigger.dataset.pane || '') === expectedPane
          && topbar.classList.contains('has-pane-crumb') === Boolean(win && paneName)
        ) {
          var existingName = existingTrigger.querySelector('.crumb-trigger-name');
          if (existingName) existingName.textContent = titleText;
          existingTrigger.title = titleText;
          existingTrigger.setAttribute('aria-label', (usePaneSwitcherFast ? '切换窗格，当前 ' : '切换窗口，当前 ') + titleText);
          this._setHeaderCopy(
            session && win
              ? (paneName ? [hostMeta.text, session.sshGroup || session.name, win.name, paneName].join(' / ') : [hostMeta.text, session.sshGroup || session.name, win.name].join(' / '))
              : null
          );
          return;
        }
      }
      var popover = el('ms-server-popover');
      var previousAction = popover && !popover.hidden && this._serverPickerAnchor
        && pageTitle.contains(this._serverPickerAnchor)
        ? this._serverPickerAnchor.getAttribute('data-action') : null;
      var parts = [hostMeta];
      if (session) parts.push({ text: session.sshGroup || session.name, kind: 'session', serverId: serverId, sessionId: session.id });
      if (win && paneName) parts.push({ text: win.name, kind: 'window', serverId: serverId, sessionId: session.id, windowId: win.id });
      this._renderCrumb(crumb, parts);
      if (win) {
        var usePaneSwitcher = Boolean(paneName || (win.panes || []).length > 1);
        var titleAction = usePaneSwitcher ? 'pane-switcher' : 'window-switcher';
        var trigger = global.document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'crumb-seg crumb-pane crumb-trigger';
        trigger.dataset.action = titleAction;
        trigger.dataset.serverId = serverId;
        trigger.dataset.session = session ? session.id : '';
        trigger.dataset.window = win.id;
        if (usePaneSwitcher) trigger.dataset.pane = pane ? pane.id : '';
        trigger.setAttribute('aria-haspopup', 'menu');
        trigger.setAttribute('aria-controls', 'ms-server-popover');
        trigger.setAttribute('aria-expanded', previousAction === titleAction ? 'true' : 'false');
        trigger.setAttribute('aria-label', (usePaneSwitcher ? '切换窗格，当前 ' : '切换窗口，当前 ') + titleText);
        trigger.title = titleText;
        var titleName = global.document.createElement('span');
        titleName.className = 'crumb-trigger-name';
        titleName.textContent = titleText;
        trigger.append(titleName, this._createCrumbChevron(global.document, 'crumb-trigger-chev'));
        pageTitle.replaceChildren(trigger);
        if (previousAction === titleAction) this._serverPickerAnchor = trigger;
      } else {
        pageTitle.textContent = titleText;
      }
      topbar.classList.toggle('has-pane-crumb', Boolean(win && paneName));
      if (previousTitle && previousTitle !== titleText) {
        global.clearTimeout(this._crumbRollTimer);
        if (pageTitle.classList.contains('is-crumb-rolling')) {
          pageTitle.classList.remove('is-crumb-rolling');
          var scheduleCrumb = typeof global.requestAnimationFrame === 'function'
            ? function (fn) { return global.requestAnimationFrame(fn); }
            : function (fn) { return global.setTimeout(fn, 0); };
          scheduleCrumb(function () {
            pageTitle.classList.add('is-crumb-rolling');
          });
        } else {
          pageTitle.classList.add('is-crumb-rolling');
        }
        var self = this;
        this._crumbRollTimer = global.setTimeout(function () {
          pageTitle.classList.remove('is-crumb-rolling');
          self._crumbRollTimer = null;
        }, 200);
      }
      this._animateTerminalWindowChange(workspace, session, win);
      this._setHeaderCopy(
        session && win
          ? (paneName ? [hostMeta.text, session.sshGroup || session.name, win.name, paneName].join(' / ') : [hostMeta.text, session.sshGroup || session.name, win.name].join(' / '))
          : null
      );
    },

    _setHeaderCopy: function (text) {
      var context = el('ms-window-context');
      if (!context) return;
      var copyBtn = el('ms-window-context-copy') || context.querySelector('.window-context-copy');
      var self = this;
      global.clearTimeout(this._headerCopyTimer);
      this._headerCopyTimer = null;
      context.classList.remove('is-copied');
      context.classList.toggle('copyable', Boolean(text));
      context.onclick = null;
      context.onkeydown = null;
      ['role', 'tabindex', 'title', 'aria-label'].forEach(function (name) { context.removeAttribute(name); });
      if (!copyBtn) return;
      copyBtn.classList.remove('is-copied');
      copyBtn.hidden = !text;
      copyBtn.onclick = text ? function (event) {
        if (event && event.stopPropagation) event.stopPropagation();
        global._copyToClipboard(text);
        context.classList.add('is-copied');
        copyBtn.classList.add('is-copied');
        global.clearTimeout(self._headerCopyTimer);
        self._headerCopyTimer = global.setTimeout(function () {
          context.classList.remove('is-copied');
          copyBtn.classList.remove('is-copied');
        }, 1200);
      } : null;
      copyBtn.onkeydown = text ? function (event) {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          copyBtn.click();
        }
      } : null;
      if (text) {
        copyBtn.title = '复制：' + text;
        copyBtn.setAttribute('aria-label', '复制完整标题：' + text);
      } else {
        copyBtn.removeAttribute('title');
        copyBtn.setAttribute('aria-label', '复制路径');
      }
    },

    setHeader: function (crumbText, title, actionsHtml) {
      var topbar = el('ms-topbar');
      var crumb = el('ms-crumb');
      var pageTitle = el('ms-page-title');
      var actions = el('ms-top-actions');
      if (!topbar || !crumb || !pageTitle) return;
      topbar.classList.remove('terminal-layout');
      this._setHeaderCopy(null);
      var parts = String(crumbText || '').split(' / ').filter(Boolean).map(function (text) {
        return { text: text, kind: 'segment' };
      });
      this._renderCrumb(crumb, parts);
      pageTitle.textContent = title;
      if (actions) actions.innerHTML = actionsHtml || '';
    },

    setTopActions: function (html) {
      var actions = el('ms-top-actions');
      if (actions) actions.innerHTML = html || '';
    },

    _isInternalSession: function (session) {
      return Boolean(session && (session.internal || session.name === '_anymux-internal'));
    },

    _visibleSessions: function (workspace) {
      var self = this;
      return ((workspace && workspace.sessions) || []).filter(function (s) {
        return !self._isInternalSession(s);
      });
    },

    _findSession: function (workspace, sessionId) {
      if (!workspace || !sessionId) return null;
      var sessions = workspace.sessions || [];
      for (var i = 0; i < sessions.length; i += 1) {
        if (sessions[i].id === sessionId) return sessions[i];
      }
      return null;
    },

    _findWindow: function (session, windowId) {
      if (!session || !windowId) return null;
      var windows = session.windows || [];
      for (var i = 0; i < windows.length; i += 1) {
        if (windows[i].id === windowId) return windows[i];
      }
      return null;
    },

    _findPane: function (win, paneId) {
      if (!win || !Array.isArray(win.panes) || !win.panes.length) return null;
      if (paneId) {
        for (var i = 0; i < win.panes.length; i += 1) {
          if (win.panes[i].id === paneId) return win.panes[i];
        }
      }
      for (var j = 0; j < win.panes.length; j += 1) {
        if (win.panes[j].active) return win.panes[j];
      }
      return win.panes[0] || null;
    },

    _paneDisplayTitle: function (serverId, pane) {
      if (!pane) return '';
      var label = pane.label != null ? String(pane.label).trim() : '';
      if (label) return label;
      if (pane.kind && pane.kind !== 'terminal') {
        if (pane.kind === 'diff') {
          var payloadPath = '';
          if (pane.payload) {
            try {
              var parsed = typeof pane.payload === 'string' ? JSON.parse(pane.payload) : pane.payload;
              payloadPath = parsed && parsed.path ? String(parsed.path) : '';
            } catch (_) {}
          }
          if (payloadPath && payloadPath !== '.') {
            var base = payloadPath.split(/[\\/]+/).filter(Boolean).pop() || '';
            if (base) return 'Git · ' + base;
          }
          return 'Git 预览';
        }
        return '[' + pane.kind + ']';
      }
      var info = global.AgentStatus && typeof global.AgentStatus.getPane === 'function'
        ? global.AgentStatus.getPane(serverId, pane.id)
        : null;
      var title = pane.title != null ? String(pane.title).trim() : '';
      if (title && info && info.status && info.status !== 'idle' && info.status !== 'session_ended'
        && global.AgentIcons && typeof global.AgentIcons.stripTitle === 'function') {
        title = global.AgentIcons.stripTitle(title) || title;
      }
      if (title) return title;
      var cmd = pane.command || pane.name || '';
      if (cmd) {
        cmd = String(cmd).split(/[\\/]+/).filter(Boolean).pop() || '';
        cmd = cmd.replace(/\.exe$/i, '').trim();
        if (cmd) return cmd;
      }
      if (Number.isInteger(pane.index)) return '窗格 ' + (pane.index + 1);
      return pane.id ? String(pane.id) : '';
    },

    /**
     * Resolves a bare `#/terminal/:serverId` to a concrete window: the most
     * recently visited one for that server that still exists, else the first available.
     */
    resolveDefaultTarget: function (serverId) {
      var workspace = this.workspace(serverId);
      if (!workspace) return null;
      var recents = this._recentAll();
      var sessions = this._visibleSessions(workspace);
      var i;
      var j;
      var k;
      for (k = 0; k < recents.length; k += 1) {
        var recent = recents[k];
        if (!recent || recent.serverId !== serverId) continue;
        for (i = 0; i < sessions.length; i += 1) {
          if (recent.sessionId && sessions[i].id !== recent.sessionId) continue;
          for (j = 0; j < (sessions[i].windows || []).length; j += 1) {
            if (sessions[i].windows[j].id === recent.windowId) {
              return this._targetFrom(serverId, sessions[i], sessions[i].windows[j], recent.paneId);
            }
          }
        }
      }
      for (i = 0; i < sessions.length; i += 1) {
        var windows = sessions[i].windows || [];
        if (windows.length > 0) return this._targetFrom(serverId, sessions[i], windows[0]);
      }
      return null;
    },

    /**
     * Resolves the landing pane for a window in priority order:
     * explicit preferredPaneId > remembered leaving pane > live running/attention pane > tmux active > panes[0].
     */
    resolveWindowPane: function (serverId, win, opts) {
      var panes = (win && win.panes) || [];
      if (!panes.length) return null;
      var preferredPaneId = opts && opts.preferredPaneId;
      if (preferredPaneId) {
        var explicit = panes.find(function (p) { return p.id === preferredPaneId; });
        if (explicit) return explicit;
      }
      var remembered = win.id ? this.recentPaneFor(serverId, win.id) : null;
      if (remembered) {
        var recentPane = panes.find(function (p) { return p.id === remembered; });
        if (recentPane) return recentPane;
      }
      if (global.AgentStatus) {
        var agentMap = Object.create(null);
        if (typeof global.AgentStatus.getWindowAgentPanes === 'function') {
          (global.AgentStatus.getWindowAgentPanes(serverId, win) || []).forEach(function (entry) {
            if (entry && entry.pane && entry.pane.id && entry.info) {
              agentMap[entry.pane.id] = entry.info;
            }
          });
        }
        var bestPane = null;
        var bestScore = 0;
        var bestUpdated = 0;
        var bestIdx = Infinity;
        for (var i = 0; i < panes.length; i += 1) {
          var candidate = panes[i];
          var info = (typeof global.AgentStatus.getPane === 'function' && global.AgentStatus.getPane(serverId, candidate.id))
            || agentMap[candidate.id]
            || null;
          if (!info) continue;
          var score = info.status === 'permission' || info.status === 'needs_you' ? 4
            : info.status === 'failed' ? 3
              : info.status === 'working' ? 2
                : (info.status === 'done' && info.unread === true) ? 1
                  : 0;
          if (score <= 0) continue;
          var updatedAt = Number(info.updatedAt || 0);
          var idx = Number.isInteger(candidate.index) ? candidate.index : i;
          var beats = score > bestScore
            || (score === bestScore && Boolean(candidate.active) !== Boolean(bestPane && bestPane.active) && Boolean(candidate.active))
            || (score === bestScore && Boolean(candidate.active) === Boolean(bestPane && bestPane.active) && updatedAt > bestUpdated)
            || (score === bestScore && Boolean(candidate.active) === Boolean(bestPane && bestPane.active) && updatedAt === bestUpdated && idx < bestIdx);
          if (beats) {
            bestPane = candidate;
            bestScore = score;
            bestUpdated = updatedAt;
            bestIdx = idx;
          }
        }
        if (bestPane) return bestPane;
      }
      return panes.find(function (p) { return p.active; }) || panes[0];
    },

    _targetFrom: function (serverId, session, win, preferredPaneId) {
      var pane = this.resolveWindowPane(serverId, win, { preferredPaneId: preferredPaneId });
      return {
        name: 'terminal',
        params: {
          serverId: serverId,
          sessionId: session.id,
          windowId: win.id,
          paneId: pane ? pane.id : undefined,
        },
      };
    },

    RECENT_KEY: 'tmux_recent_targets',

    _recentAll: function () {
      if (this._recentCache !== null) return this._recentCache;
      try {
        var parsed = JSON.parse(global.localStorage.getItem(this.RECENT_KEY));
        this._recentCache = Array.isArray(parsed) ? parsed : [];
      } catch (_e) {
        this._recentCache = [];
      }
      return this._recentCache;
    },

    _recentFor: function (serverId) {
      var all = this._recentAll();
      for (var i = 0; i < all.length; i += 1) {
        if (all[i].serverId === serverId) return all[i];
      }
      return null;
    },

    recentPaneFor: function (serverId, windowId) {
      if (!serverId || !windowId) return null;
      var all = this._recentAll();
      for (var i = 0; i < all.length; i += 1) {
        var entry = all[i];
        if (entry && entry.serverId === serverId && entry.windowId === windowId) {
          return entry.paneId || null;
        }
      }
      return null;
    },

    /** Recent entries are keyed by server so two hosts cannot collide. */
    noteRecent: function (target) {
      if (!target || !target.serverId || !target.windowId) return;
      var existing = null;
      var all = this._recentAll().filter(function (entry) {
        if (entry && entry.serverId === target.serverId && entry.windowId === target.windowId) {
          if (!existing) existing = entry;
          return false;
        }
        return true;
      });
      var keepPaneId = !target.paneId && existing && existing.paneId
        && (!target.sessionId || !existing.sessionId || existing.sessionId === target.sessionId);
      all.unshift({
        serverId: target.serverId,
        sessionId: target.sessionId || (existing && existing.sessionId) || null,
        windowId: target.windowId,
        paneId: target.paneId || (keepPaneId ? existing.paneId : null),
        name: target.name || (existing && existing.name) || null,
        at: target.at || 0,
      });
      if (all.length > 24) all = all.slice(0, 24);
      this._recentCache = all;
      try {
        global.localStorage.setItem(this.RECENT_KEY, JSON.stringify(all));
      } catch (_e) { /* storage full or blocked */ }
    },

    recentTargets: function () {
      return this._recentAll().slice();
    },

    toast: function (message) {
      var node = el('ms-toast');
      if (!node) return;
      node.textContent = message;
      node.classList.add('show');
      global.clearTimeout(this._toastTimer);
      this._toastTimer = global.setTimeout(function () { node.classList.remove('show'); }, 2400);
    },

    _bindPopoverKeyboard: function (popover) {
      if (!popover || popover._crumbKeyBound) return;
      popover._crumbKeyBound = true;
      popover.addEventListener('keydown', function (event) {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
        var items = Array.prototype.slice.call(popover.querySelectorAll('button:not(:disabled)'));
        if (!items.length) return;
        event.preventDefault();
        var at = items.indexOf(global.document.activeElement);
        var next = event.key === 'Home' ? 0
          : event.key === 'End' ? items.length - 1
            : event.key === 'ArrowDown' ? (at < 0 ? 0 : (at + 1) % items.length)
              : (at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length);
        items[next].focus();
      });
    },

    _positionPopover: function (popover, anchor, fallbackWidth) {
      this._bindPopoverKeyboard(popover);
      var rect = anchor.getBoundingClientRect();
      popover.hidden = false;
      popover.style.maxHeight = mobileLayout() ? '' : Math.min(420, global.innerHeight - 24) + 'px';
      var size = popover.getBoundingClientRect();
      var width = size.width || fallbackWidth || 306;
      var top = rect.bottom + 6;
      if (top + size.height > global.innerHeight - 12) top = rect.top - size.height - 6;
      popover.style.left = Math.max(12, Math.min(rect.left, global.innerWidth - width - 12)) + 'px';
      popover.style.top = Math.max(12, Math.min(top, global.innerHeight - size.height - 12)) + 'px';
      var initialFocus = popover.querySelector('.crumb-option.is-current:not(:disabled), .crumb-option:not(:disabled), button:not(:disabled)');
      if (initialFocus && typeof initialFocus.focus === 'function') {
        initialFocus.focus({ preventScroll: true });
      }
    },

    _beginCrumbPopover: function (anchor) {
      this.closeMobileWorkspaceSheet({ restoreFocus: false });
      var popover = el('ms-server-popover');
      if (!popover || !anchor) return null;
      if (!popover.hidden && this._serverPickerAnchor === anchor) {
        this.hideServerPicker();
        return null;
      }
      if (global.NotificationPanel && global.NotificationPanel.close) global.NotificationPanel.close();
      if (this._serverPickerAnchor) this._serverPickerAnchor.setAttribute('aria-expanded', 'false');
      this._serverPickerAnchor = anchor;
      anchor.setAttribute('aria-expanded', 'true');
      return popover;
    },

    _windowNavAttrs: function (serverId, session, win) {
      if (!session || !win) return '';
      var windowAction = terminalViews().map(function (entry) {
        return entry.windowAction && entry.windowAction(serverId);
      }).find(Boolean);
      if (windowAction) {
        return ' data-action="' + esc(windowAction) + '" data-server-id="' + esc(serverId) + '" data-session="' + esc(session.id) + '" data-window="' + esc(win.id) + '"';
      }
      var target = {
        name: 'terminal',
        params: {
          serverId: serverId,
          sessionId: session.id,
          windowId: win.id,
        },
      };
      return ' data-route="' + esc(global.Router.serialize(target)) + '"';
    },

    _sessionTargetWindow: function (serverId, session) {
      var windows = (session && session.windows) || [];
      if (!windows.length) return null;
      var recents = this._recentAll();
      for (var i = 0; i < recents.length; i += 1) {
        var r = recents[i];
        if (!r || r.serverId !== serverId || (r.sessionId && r.sessionId !== session.id)) continue;
        for (var j = 0; j < windows.length; j += 1) {
          if (windows[j].id === r.windowId) return windows[j];
        }
      }
      for (var k = 0; k < windows.length; k += 1) {
        if (windows[k].active) return windows[k];
      }
      return windows[0];
    },

    _crumbOptionStatusHtml: function (statusInfo, isCurrent) {
      if (statusInfo && statusInfo.status && statusInfo.status !== 'idle' && statusInfo.status !== 'session_ended'
        && global.AgentIcons && typeof global.AgentIcons.statusIcon === 'function') {
        return '<span class="crumb-option-status">'
          + global.AgentIcons.statusIcon(statusInfo.status, statusInfo.unread, {
            surface: 'window',
            updatedAt: statusInfo.updatedAt,
            interactiveKind: statusInfo.interactiveKind,
          })
          + '</span>';
      }
      if (isCurrent) {
        return '<span class="crumb-option-status is-check" aria-hidden="true">'
          + '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5 6.5 11.5 12.5 4.8"/></svg>'
          + '</span>';
      }
      return '<span class="crumb-option-status is-idle" aria-hidden="true"></span>';
    },

    _sessionAgentStatus: function (serverId, session) {
      if (!global.AgentStatus || typeof global.AgentStatus.getWindow !== 'function' || !session) return null;
      var rank = { permission: 0, failed: 1, working: 2, done: 3 };
      var best = null;
      var bestScore = 99;
      var windows = session.windows || [];
      for (var i = 0; i < windows.length; i += 1) {
        var info = global.AgentStatus.getWindow(serverId, windows[i]);
        if (!info || !info.status || !(info.status in rank)) continue;
        var score = rank[info.status] * 2 + (info.status === 'done' && !info.unread ? 1 : 0);
        if (score < bestScore) {
          bestScore = score;
          best = info;
        }
      }
      return best;
    },

    /** Server picker popover, anchored under whatever opened it. */
    showServerPicker: function (anchor) {
      if (global.AgentQuotaTelemetry && typeof global.AgentQuotaTelemetry.closePopover === 'function') {
        global.AgentQuotaTelemetry.closePopover();
      }
      if (global.PerfTelemetry && typeof global.PerfTelemetry.closePopover === 'function') {
        global.PerfTelemetry.closePopover();
      }
      this.hideRailRadarPopover();
      var popover = this._beginCrumbPopover(anchor);
      if (!popover) return;
      var self = this;
      var activeId = this.activeServerId();
      popover.classList.add('is-crumb-menu');
      popover.dataset.pickerKind = 'server';
      popover.setAttribute('role', 'menu');
      popover.setAttribute('aria-label', '切换服务器');
      popover.innerHTML = this.servers().map(function (server) {
        var health = self.health(server.id);
        var stateTone = tone(health.state);
        var workspace = self.workspace(server.id);
        var provider = workspace ? workspace.provider : null;
        var summary = provider === 'tmux' ? 'tmux 工作区' : stateTone.label;
        var route = health.state === 'offline' || health.state === 'auth_required' || health.state === 'host_key_error'
          ? { name: 'server', params: { serverId: server.id, section: 'connection' } }
          : { name: 'terminal', params: { serverId: server.id } };
        var isCurrent = server.id === activeId;
        var latency = self._latencyOf(health);
        return '<button type="button" class="crumb-option server-option' + (isCurrent ? ' is-current' : '') + '" role="menuitemradio" aria-checked="' + (isCurrent ? 'true' : 'false') + '" data-route="' + esc(global.Router.serialize(route)) + '">'
          + '<span class="crumb-option-status" aria-hidden="true"><span class="dot ' + stateTone.dot + '"></span></span>'
          + '<span class="crumb-option-main"><span class="crumb-option-name">' + esc(server.name) + '</span>'
          + '<span class="crumb-option-cue">' + esc(self._addressOf(server)) + ' · ' + esc(summary) + '</span></span>'
          + (latency && latency !== '—' ? '<span class="crumb-option-meta">' + esc(latency) + '</span>' : '')
          + '</button>';
      }).join('')
        + '<div class="crumb-popover-footer"><button type="button" class="crumb-popover-action" data-route="#/servers">状态</button></div>';

      this._positionPopover(popover, anchor, 268);
    },

    showSessionPicker: function (anchor, serverId, activeSessionId) {
      var popover = this._beginCrumbPopover(anchor);
      if (!popover) return;
      var sid = serverId || this.activeServerId();
      var workspace = this.workspace(sid);
      var sessions = this._visibleSessions(workspace);
      var self = this;
      var actions = (workspace && workspace.actions) || {};
      popover.classList.add('is-crumb-menu');
      popover.dataset.pickerKind = 'session';
      popover.setAttribute('role', 'menu');
      popover.setAttribute('aria-label', '切换会话');
      var listHtml = sessions.length
        ? sessions.map(function (session) {
          var win = self._sessionTargetWindow(sid, session);
          var navAttrs = win ? self._windowNavAttrs(sid, session, win) : '';
          var isCurrent = Boolean(activeSessionId && session.id === activeSessionId);
          var statusInfo = self._sessionAgentStatus(sid, session);
          var winCount = (session.windows || []).length;
          return '<button type="button" class="crumb-option' + (isCurrent ? ' is-current' : '') + '" role="menuitemradio" aria-checked="' + (isCurrent ? 'true' : 'false') + '"'
            + (win ? '' : ' disabled')
            + navAttrs + '>'
            + self._crumbOptionStatusHtml(statusInfo, isCurrent)
            + '<span class="crumb-option-name">' + esc(session.sshGroup || session.name) + '</span>'
            + '<span class="crumb-option-meta">' + esc(String(winCount)) + ' 窗口</span>'
            + '</button>';
        }).join('')
        : '<div class="crumb-popover-empty">暂无会话</div>';
      var footerHtml = actions.createSession
        ? '<div class="crumb-popover-footer"><button type="button" class="crumb-popover-action" data-action="new-session" data-server-id="' + esc(sid) + '">+ 新建会话</button></div>'
        : '';
      popover.innerHTML = listHtml + footerHtml;
      this._positionPopover(popover, anchor, 248);
    },

    showWindowPicker: function (anchor, serverId, sessionId, activeWindowId) {
      var popover = this._beginCrumbPopover(anchor);
      if (!popover) return;
      var sid = serverId || this.activeServerId();
      var workspace = this.workspace(sid);
      var session = this._findSession(workspace, sessionId);
      var windows = (session && session.windows) || [];
      var self = this;
      var actions = (workspace && workspace.actions) || {};
      popover.classList.add('is-crumb-menu');
      popover.dataset.pickerKind = 'window';
      popover.setAttribute('role', 'menu');
      popover.setAttribute('aria-label', '切换窗口');
      var listHtml = windows.length
        ? windows.map(function (win) {
          var navAttrs = self._windowNavAttrs(sid, session, win);
          var isCurrent = Boolean(activeWindowId && win.id === activeWindowId);
          var winAgent = global.AgentStatus && typeof global.AgentStatus.getWindow === 'function'
            ? global.AgentStatus.getWindow(sid, win)
            : null;
          var paneCount = (win.panes || []).length;
          return '<button type="button" class="crumb-option' + (isCurrent ? ' is-current' : '') + '" role="menuitemradio" aria-checked="' + (isCurrent ? 'true' : 'false') + '"'
            + navAttrs + '>'
            + self._crumbOptionStatusHtml(winAgent, isCurrent)
            + '<span class="crumb-option-name">' + esc(win.name) + '</span>'
            + (paneCount > 1 ? '<span class="crumb-option-meta">' + esc(String(paneCount)) + ' 窗格</span>' : '')
            + '</button>';
        }).join('')
        : '<div class="crumb-popover-empty">暂无窗口</div>';
      var footerHtml = actions.createWindow && session
        ? '<div class="crumb-popover-footer"><button type="button" class="crumb-popover-action" data-action="new-window"'
          + ' data-server-id="' + esc(sid) + '"'
          + ' data-session="' + esc(session.id) + '"'
          + ' data-entity-name="' + esc(session.sshGroup || session.name) + '"'
          + ' data-provider="' + esc((workspace && workspace.provider) || '') + '">+ 新建窗口</button></div>'
        : '';
      popover.innerHTML = listHtml + footerHtml;
      this._positionPopover(popover, anchor, 248);
    },

    showPanePicker: function (anchor, serverId, sessionId, windowId, activePaneId) {
      var popover = this._beginCrumbPopover(anchor);
      if (!popover) return;
      var sid = serverId || this.activeServerId();
      var workspace = this.workspace(sid);
      var session = this._findSession(workspace, sessionId);
      var win = this._findWindow(session, windowId);
      var panes = (win && win.panes) || [];
      var self = this;
      var windowAction = terminalViews().map(function (entry) {
        return entry.windowAction && entry.windowAction(sid);
      }).find(Boolean);
      popover.classList.add('is-crumb-menu');
      popover.dataset.pickerKind = 'pane';
      popover.setAttribute('role', 'menu');
      popover.setAttribute('aria-label', '切换窗格');
      var listHtml = panes.length
        ? panes.map(function (pane, idx) {
          var paneInfo = global.AgentStatus && typeof global.AgentStatus.getPane === 'function'
            ? global.AgentStatus.getPane(sid, pane.id)
            : null;
          var isCurrent = Boolean(activePaneId ? pane.id === activePaneId : pane.active);
          var rawDisplay = self._paneDisplayTitle(sid, pane);
          var genericIdxFallback = Number.isInteger(pane.index)
            && (rawDisplay === ('窗格 ' + (pane.index + 1)) || rawDisplay === ('窗格 ' + pane.index));
          var paneTitle = genericIdxFallback ? '窗格' : (rawDisplay || '窗格');
          var decodedPrompt = paneInfo ? self._decodedInteractiveCue(paneInfo) : '';
          var allowPickerTool = Boolean(paneInfo && (paneInfo.status === 'working' || paneInfo.status === 'permission'));
          var pickerTool = allowPickerTool ? (paneInfo.toolName || '') : '';
          var rawCue = paneInfo
            ? (paneInfo.status === 'monitoring'
                ? ((Array.isArray(paneInfo.backgroundCommands) && paneInfo.backgroundCommands[0]) || paneInfo.lastMessage || '后台监控中')
                : paneInfo.status === 'unconfirmed'
                  ? (paneInfo.reason || '待确认状态')
                  : (decodedPrompt || paneInfo.reason || pickerTool || paneInfo.lastMessage || paneInfo.prompt || pane.command || ''))
            : (pane.command || '');
          var cue = String(rawCue).replace(/\s+/g, ' ').trim();
          if (cue === paneTitle) cue = '';
          var target = {
            name: 'terminal',
            params: { serverId: sid, sessionId: session.id, windowId: win.id, paneId: pane.id },
          };
          var navAttrs = windowAction
            ? ' data-action="' + esc(windowAction) + '" data-server-id="' + esc(sid) + '"'
              + ' data-session="' + esc(session.id) + '" data-window="' + esc(win.id) + '" data-pane="' + esc(pane.id) + '"'
            : ' data-route="' + esc(global.Router.serialize(target)) + '"';
          return '<button type="button" class="crumb-option' + (isCurrent ? ' is-current' : '') + '" role="menuitemradio" aria-checked="' + (isCurrent ? 'true' : 'false') + '"'
            + navAttrs + '>'
            + self._crumbOptionStatusHtml(paneInfo, isCurrent)
            + '<span class="crumb-option-main"><span class="crumb-option-name">#' + esc(String(idx + 1)) + ' ' + esc(paneTitle) + '</span>'
            + (cue ? '<span class="crumb-option-cue">' + esc(cue) + '</span>' : '')
            + '</span></button>';
        }).join('')
        : '<div class="crumb-popover-empty">暂无窗格</div>';
      var footerHtml = session && win && (!workspace || workspace.provider !== 'ssh')
        ? '<div class="crumb-popover-footer"><button type="button" class="crumb-popover-action" data-action="new-pane"'
          + ' data-server-id="' + esc(sid) + '"'
          + ' data-session="' + esc(session.id) + '"'
          + ' data-window="' + esc(win.id) + '">+ 新建窗格</button></div>'
        : '';
      popover.innerHTML = listHtml + footerHtml;
      this._positionPopover(popover, anchor, 268);
    },

    _animateActiveBar: function (previousTop, context) {
      if (previousTop === null || previousTop === undefined || !context) return;
      if (global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var nextBar = context.querySelector('.sb-active-bar');
      if (!nextBar || typeof nextBar.getBoundingClientRect !== 'function' || typeof nextBar.animate !== 'function') return;
      var nextTop = nextBar.getBoundingClientRect().top;
      var dy = previousTop - nextTop;
      if (!Number.isFinite(dy) || Math.abs(dy) < 1 || Math.abs(dy) > 600) return;
      try {
        nextBar.animate(
          [{ transform: 'translateY(' + dy + 'px)' }, { transform: 'translateY(0)' }],
          { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        );
      } catch (_e) { /* animation optional in headless/jsdom */ }
    },

    _animateTerminalWindowChange: function (workspace, _session, win) {
      if (!win) {
        this._lastAnimatedWindowId = null;
        this._lastAnimatedWindowIndex = null;
        return;
      }
      var sessions = this._visibleSessions(workspace);
      var flatIndex = null;
      var cursor = 0;
      for (var i = 0; i < sessions.length; i += 1) {
        var wins = sessions[i].windows || [];
        for (var j = 0; j < wins.length; j += 1) {
          if (wins[j].id === win.id) {
            flatIndex = cursor;
            break;
          }
          cursor += 1;
        }
        if (flatIndex !== null) break;
      }
      var prevId = this._lastAnimatedWindowId;
      var prevIndex = this._lastAnimatedWindowIndex;
      this._lastAnimatedWindowId = win.id;
      this._lastAnimatedWindowIndex = flatIndex;
      if (!prevId || prevId === win.id) return;
      var reducedMotion = Boolean(global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches);
      if (reducedMotion) return;
      var dir = (prevIndex !== null && flatIndex !== null && flatIndex < prevIndex) ? -1 : 1;
      global.__anymuxPendingWindowTransition = {
        serverId: (workspace && workspace.serverId) || this.activeServerId(),
        windowId: win.id,
        dir: dir,
        until: Date.now() + 900,
      };
      var isNative = Boolean(global.__anymuxNativeTerminal === true
        || (global.document && global.document.querySelector && global.document.querySelector('.seam-native-terminal')));
      if (isNative) return;
      var view = el('ms-view');
      if (!view || typeof view.animate !== 'function') return;
      var offset = dir * 14;
      try {
        if (this._windowSwitchAnim && typeof this._windowSwitchAnim.cancel === 'function') {
          this._windowSwitchAnim.cancel();
        }
        this._windowSwitchAnim = view.animate(
          [
            { opacity: 0.86, transform: 'translate3d(0, ' + offset + 'px, 0)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: 210, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        );
      } catch (_e) { /* animation optional in headless/jsdom */ }
    },

    hideServerPicker: function (opts) {
      var popover = el('ms-server-popover');
      var prev = this._serverPickerAnchor;
      if (popover) {
        popover.hidden = true;
        popover.classList.remove('is-crumb-menu');
        delete popover.dataset.pickerKind;
      }
      if (prev) prev.setAttribute('aria-expanded', 'false');
      this._serverPickerAnchor = null;
      if (opts && opts.restoreFocus && prev && prev.isConnected) {
        prev.focus();
      }
    },

    _applySidebarCollapsedDom: function (collapsed) {
      var app = global.document.querySelector('.ms-app');
      if (!app) return;
      var wasCollapsed = app.classList.contains('sidebar-collapsed');
      var next = Boolean(collapsed);
      app.classList.toggle('sidebar-collapsed', next);
      if (next) this.hideAgentHoverCard();
      if (wasCollapsed && !next && this._sidebarTreeDirty) {
        this._sidebarTreeDirty = false;
        if (global.Store && typeof global.Store.getState === 'function') {
          this._renderSidebar(global.Store.getState().route || {});
          if (typeof global.NotificationPanel !== 'undefined' && global.NotificationPanel.syncAttention) {
            global.NotificationPanel.syncAttention();
          }
        }
      }
      if (wasCollapsed !== next) {
        var target = next
          ? global.document.querySelector('.ms-sidebar .rail-radar')
          : global.document.querySelector('.ms-sidebar .subnav');
        if (target) {
          global.clearTimeout(target._sbFadeTimer);
          if (target.classList.contains('is-sb-fading')) {
            target.classList.remove('is-sb-fading');
            var scheduleSb = typeof global.requestAnimationFrame === 'function'
              ? function (fn) { return global.requestAnimationFrame(fn); }
              : function (fn) { return global.setTimeout(fn, 0); };
            scheduleSb(function () {
              target.classList.add('is-sb-fading');
            });
          } else {
            target.classList.add('is-sb-fading');
          }
          target._sbFadeTimer = global.setTimeout(function () {
            target.classList.remove('is-sb-fading');
            target._sbFadeTimer = null;
          }, 160);
        }
      }
      var toggle = global.document.querySelector('.sidebar-toggle');
      if (toggle) {
        var label = next ? '展开侧边栏' : '收起侧边栏';
        toggle.setAttribute('aria-expanded', String(!next));
        toggle.setAttribute('aria-label', label);
        toggle.title = label;
      }
    },

    setSidebarCollapsed: function (collapsed) {
      var next = Boolean(collapsed);
      this._sidebarAutoCollapsed = false;
      this._sidebarManualNarrowOverride = !next && !mobileLayout() && global.innerWidth >= 768 && global.innerWidth < 960;
      this._applySidebarCollapsedDom(next);
      global.Store.setUi({ sidebarCollapsed: next });
    },

    syncResponsiveSidebar: function () {
      var ui = global.Store && global.Store.getState && global.Store.getState().ui;
      if (!ui) return;
      var w = Number(global.innerWidth) || 0;
      if (!mobileLayout() && w >= 768 && w < 960) {
        if (!ui.sidebarCollapsed && !this._sidebarManualNarrowOverride) {
          this._sidebarAutoCollapsed = true;
          this._applySidebarCollapsedDom(true);
        }
      } else if (w >= 960) {
        this._sidebarManualNarrowOverride = false;
        if (this._sidebarAutoCollapsed) {
          this._sidebarAutoCollapsed = false;
          this._applySidebarCollapsedDom(Boolean(ui.sidebarCollapsed));
        }
      } else if (w < 768) {
        this._sidebarManualNarrowOverride = false;
        if (this._sidebarAutoCollapsed) {
          this._sidebarAutoCollapsed = false;
          this._applySidebarCollapsedDom(Boolean(ui.sidebarCollapsed));
        }
      }
    },

    _isMacPlatform: function () {
      var nav = global.navigator;
      return Boolean(nav && /Mac|iPhone|iPad|iPod/i.test(nav.platform || nav.userAgent || ''));
    },

    _syncShortcutHints: function () {
      if (!global.document || typeof global.document.querySelector !== 'function') return;
      var modK = this._isMacPlatform() ? '⌘K' : 'Ctrl+K';
      var jump = global.document.querySelector('.workspace-jump');
      if (jump) {
        jump.title = '搜索窗口与命令 (' + modK + ')';
        var kbd = jump.querySelector('kbd');
        if (kbd) kbd.textContent = modK;
      }
      var railSearch = global.document.querySelector('.nav-rail-search');
      if (railSearch) {
        railSearch.title = '快速切换 (' + modK + ')';
        var railKbd = railSearch.querySelector('kbd');
        if (railKbd) railKbd.textContent = modK;
      }
    },

    setSidebarWidth: function (width, options) {
      var app = global.document.querySelector('.ms-app');
      if (!app) return;
      var clamped = Math.max(global.Store.SIDEBAR_MIN_WIDTH, Math.min(global.Store.SIDEBAR_MAX_WIDTH, Math.round(width)));
      // The shell stylesheet reads --ms-sidebar-width; the unprefixed name
      // belongs to the legacy sidebar and setting it here would do nothing.
      app.style.setProperty('--ms-sidebar-width', clamped + 'px');
      var resizer = global.document.querySelector('.sidebar-resizer');
      if (resizer) resizer.setAttribute('aria-valuenow', String(clamped));
      if (!options || options.commit !== false) {
        global.Store.setUi({ sidebarWidth: clamped });
      }
      return clamped;
    },

    _isFinePointerDesktop: function () {
      if (mobileLayout()) return false;
      if (typeof global.matchMedia === 'function') {
        try {
          if (global.matchMedia('(hover: none)').matches || global.matchMedia('(pointer: coarse)').matches) {
            return false;
          }
        } catch (_e) { /* ignore */ }
      }
      return true;
    },

    _hoverCardStatusLabel: function (info) {
      var st = info && info.status === 'needs_you' ? 'permission' : (info && info.status) || 'idle';
      var kind = info && info.interactiveKind ? String(info.interactiveKind) : '';
      if (st === 'permission') {
        if (kind === 'question') return { text: '待回答', cls: 'is-question' };
        if (kind === 'plan') return { text: '待审方案', cls: 'is-question' };
        if (kind === 'trust') return { text: '信任目录', cls: 'is-attention' };
        if (kind === 'menu') return { text: '待选择', cls: 'is-attention' };
        return { text: '待确认', cls: 'is-attention' };
      }
      if (st === 'working') return { text: '运行中', cls: 'is-working' };
      if (st === 'monitoring') return { text: '后台监控', cls: 'is-monitoring' };
      if (st === 'failed') return { text: '异常失败', cls: 'is-failed' };
      if (st === 'unconfirmed') return { text: '待确认', cls: 'is-unconfirmed' };
      if (st === 'interrupted') return { text: '已中断', cls: 'is-interrupted' };
      if (st === 'done') return { text: '已完成', cls: 'is-done' };
      return { text: '空闲', cls: 'is-idle' };
    },

    _resolveHoverPaneContext: function (serverId, sessionId, windowId, paneId) {
      var sid = serverId || this.activeServerId();
      var workspace = this.workspace(sid);
      var matchedSession = null;
      var matchedWin = null;
      var matchedPane = null;
      if (workspace && Array.isArray(workspace.sessions)) {
        for (var si = 0; si < workspace.sessions.length && !matchedPane; si += 1) {
          var s = workspace.sessions[si];
          if (sessionId && s.id !== sessionId) continue;
          var wins = s.windows || [];
          for (var wi = 0; wi < wins.length && !matchedPane; wi += 1) {
            var w = wins[wi];
            if (windowId && w.id !== windowId) continue;
            var panes = w.panes || [];
            if (paneId) {
              for (var pi = 0; pi < panes.length; pi += 1) {
                if (panes[pi] && panes[pi].id === paneId) {
                  matchedSession = s;
                  matchedWin = w;
                  matchedPane = panes[pi];
                  break;
                }
              }
            } else {
              matchedSession = s;
              matchedWin = w;
              break;
            }
          }
        }
        // Fallback scan across all sessions/windows by paneId
        if (!matchedPane && paneId) {
          for (var s2 = 0; s2 < workspace.sessions.length && !matchedPane; s2 += 1) {
            var ws = workspace.sessions[s2];
            var wwList = ws.windows || [];
            for (var w2 = 0; w2 < wwList.length && !matchedPane; w2 += 1) {
              var pList = wwList[w2].panes || [];
              for (var p2 = 0; p2 < pList.length; p2 += 1) {
                if (pList[p2] && pList[p2].id === paneId) {
                  matchedSession = ws;
                  matchedWin = wwList[w2];
                  matchedPane = pList[p2];
                  break;
                }
              }
            }
          }
        }
      }
      var info = null;
      if (paneId && global.AgentStatus && typeof global.AgentStatus.getPane === 'function') {
        info = global.AgentStatus.getPane(sid, paneId);
      }
      if (!info && matchedPane && global.AgentIcons && typeof global.AgentIcons.detectFromPane === 'function') {
        info = global.AgentIcons.detectFromPane(matchedPane);
      }
      if (!matchedPane && !paneId && matchedWin && global.AgentStatus && typeof global.AgentStatus.getWindowAgentPanes === 'function') {
        var agentPanes = global.AgentStatus.getWindowAgentPanes(sid, matchedWin);
        if (agentPanes && agentPanes.length > 0) {
          matchedPane = agentPanes[0].pane;
          info = agentPanes[0].info;
          paneId = matchedPane && matchedPane.id ? matchedPane.id : '';
        }
      }
      if (!info) return null;
      return {
        serverId: sid,
        serverInstance: (workspace && workspace.instanceId) || (global.AgentStatus && global.AgentStatus.getSnapshot && (global.AgentStatus.getSnapshot(sid) || {}).serverInstance) || '',
        sessionId: (matchedSession && matchedSession.id) || sessionId || '',
        windowId: (matchedWin && matchedWin.id) || windowId || '',
        windowName: (matchedWin && matchedWin.name) || '',
        paneId: paneId || (matchedPane && matchedPane.id) || '',
        pane: matchedPane,
        info: info,
      };
    },

    _jumpToHoverTarget: function (ctx) {
      if (!ctx) return;
      this.hideAgentHoverCard();
      var params = {
        serverId: ctx.serverId || 'local',
        sessionId: ctx.sessionId || undefined,
        windowId: ctx.windowId || undefined,
        paneId: ctx.paneId || undefined,
      };
      if (ctx.paneId && global.Workbench && typeof global.Workbench.selectPane === 'function') {
        try { global.Workbench.selectPane(ctx.paneId); } catch (_e) {}
      }
      if (global.Router && typeof global.Router.go === 'function' && ctx.sessionId && ctx.windowId) {
        global.Router.go({ name: 'terminal', params: params });
      }
    },

    _ensureAgentHoverCardEl: function () {
      var card = el('ms-agent-hover-card');
      if (card) return card;
      if (!global.document || !global.document.body) return null;
      card = global.document.createElement('div');
      card.id = 'ms-agent-hover-card';
      card.className = 'agent-hover-card';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-label', 'Agent 预览');
      card.hidden = true;
      var self = this;
      card.addEventListener('mouseenter', function () {
        self._cancelHoverCardClose();
      });
      card.addEventListener('mouseleave', function () {
        if (!self._hoverCardPinnedInput) {
          self._scheduleHoverCardClose();
        }
      });
      global.document.body.appendChild(card);
      return card;
    },

    _cancelHoverCardOpen: function () {
      if (this._hoverCardOpenTimer) {
        global.clearTimeout(this._hoverCardOpenTimer);
        this._hoverCardOpenTimer = null;
      }
    },

    _cancelHoverCardClose: function () {
      if (this._hoverCardCloseTimer) {
        global.clearTimeout(this._hoverCardCloseTimer);
        this._hoverCardCloseTimer = null;
      }
    },

    _scheduleHoverCardClose: function () {
      this._cancelHoverCardOpen();
      this._cancelHoverCardClose();
      var self = this;
      this._hoverCardCloseTimer = global.setTimeout(function () {
        self._hoverCardCloseTimer = null;
        if (!self._hoverCardPinnedInput) {
          self.hideAgentHoverCard();
        }
      }, this.HOVER_CARD_CLOSE_MS);
    },

    _positionAgentHoverCard: function (card, anchor) {
      if (!card || !anchor || typeof anchor.getBoundingClientRect !== 'function') return;
      var anchorRect = anchor.getBoundingClientRect();
      var sidebar = anchor.closest && anchor.closest('.ms-sidebar');
      var sidebarRect = sidebar && typeof sidebar.getBoundingClientRect === 'function' ? sidebar.getBoundingClientRect() : null;
      var rightEdge = sidebarRect && sidebarRect.width > 0 ? Math.max(sidebarRect.right, anchorRect.right) : anchorRect.right;
      var size = card.getBoundingClientRect();
      var cardW = size.width || 308;
      var cardH = size.height || 140;
      var vw = Number(global.innerWidth) || 1280;
      var vh = Number(global.innerHeight) || 800;
      var left = rightEdge + 8;
      if (left + cardW > vw - 8) {
        var flippedLeft = anchorRect.left - cardW - 8;
        left = flippedLeft >= 8 ? flippedLeft : Math.max(8, vw - cardW - 8);
      }
      var top = anchorRect.top - 6;
      if (top + cardH > vh - 8) {
        top = Math.max(8, vh - cardH - 8);
      }
      card.style.left = Math.round(Math.max(8, left)) + 'px';
      card.style.top = Math.round(Math.max(8, top)) + 'px';
    },

    showAgentHoverCard: function (anchor, targetInfo) {
      if (!anchor || !targetInfo || !global.AgentIcons) return false;
      var ctx = this._resolveHoverPaneContext(
        targetInfo.serverId,
        targetInfo.sessionId,
        targetInfo.windowId,
        targetInfo.paneId
      );
      if (!ctx || !ctx.info) return false;
      var card = this._ensureAgentHoverCardEl();
      if (!card) return false;

      var doc = card.ownerDocument || global.document;
      var info = ctx.info;
      var pane = ctx.pane || {};
      var appKind = info.appKind || info.agentType || global.AgentIcons.resolveKind(pane.command || pane.name, pane.agentType);
      var displayName = (pane.label && String(pane.label).trim())
        || ctx.windowName
        || (info.label && String(info.label).trim())
        || global.AgentIcons.labelOf(info.agentType || appKind);
      var statusMeta = this._hoverCardStatusLabel(info);
      var relTime = info.updatedAt ? global.AgentIcons.formatRelativeTime(info.updatedAt) : '';
      var isPermission = info.status === 'permission' || info.status === 'needs_you';
      var parsedPrompt = isPermission && typeof global.AgentIcons.parseInteractivePrompt === 'function'
        ? global.AgentIcons.parseInteractivePrompt(info.interactivePrompt, {
            agentType: info.agentType || appKind,
            toolName: info.toolName,
            interactiveKind: info.interactiveKind,
            reason: info.reason,
            asyncAttention: info.asyncAttention,
          })
        : null;

      var cleanPrompt = typeof global.AgentIcons.sanitizePreviewText === 'function'
        ? global.AgentIcons.sanitizePreviewText(info.prompt, info.status)
        : (info.prompt || '');
      var cleanLastMsg = typeof global.AgentIcons.sanitizePreviewText === 'function'
        ? global.AgentIcons.sanitizePreviewText(info.lastMessage, info.status)
        : (info.lastMessage || '');
      var cleanReason = typeof global.AgentIcons.sanitizePreviewText === 'function'
        ? global.AgentIcons.sanitizePreviewText(info.reason, info.status)
        : (info.reason || '');

      var summaryText = '';
      if (info.status === 'working') {
        summaryText = cleanPrompt || cleanLastMsg;
      } else if (info.status === 'failed' || info.status === 'unconfirmed' || info.status === 'interrupted') {
        summaryText = cleanReason || cleanLastMsg || cleanPrompt;
      } else if (isPermission) {
        if (parsedPrompt) {
          summaryText = cleanLastMsg && cleanLastMsg !== parsedPrompt.summary ? cleanLastMsg : '';
        } else {
          summaryText = cleanReason || cleanLastMsg || cleanPrompt;
        }
      } else {
        summaryText = cleanLastMsg || cleanPrompt;
      }

      var childrenHtml = this._renderAgentChildrenHtml(info, { maxRows: 3, compactClass: 'is-hover-children' });
      var self = this;

      card.textContent = '';
      card.dataset.pane = ctx.paneId || '';
      card.dataset.serverId = ctx.serverId || '';

      var head = doc.createElement('div');
      head.className = 'ahc-head';
      var headLeft = doc.createElement('div');
      headLeft.className = 'ahc-head-main';
      headLeft.innerHTML = global.AgentIcons.appIcon(appKind || 'shell', 'ahc-' + (ctx.paneId || 'p'));
      var titleEl = doc.createElement('span');
      titleEl.className = 'ahc-title';
      titleEl.textContent = displayName;
      titleEl.title = displayName;
      headLeft.appendChild(titleEl);
      var statusBadge = doc.createElement('span');
      statusBadge.className = 'ahc-status ' + statusMeta.cls;
      statusBadge.textContent = statusMeta.text;
      headLeft.appendChild(statusBadge);
      head.appendChild(headLeft);

      var headRight = doc.createElement('div');
      headRight.className = 'ahc-head-right';
      if (relTime) {
        var timeEl = doc.createElement('span');
        timeEl.className = 'ahc-time';
        timeEl.dataset.ts = String(info.updatedAt);
        timeEl.textContent = relTime;
        headRight.appendChild(timeEl);
      }
      var jumpBtn = doc.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'ahc-jump-btn';
      jumpBtn.textContent = '跳转';
      jumpBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        self._jumpToHoverTarget(ctx);
      });
      headRight.appendChild(jumpBtn);
      head.appendChild(headRight);
      card.appendChild(head);

      if (childrenHtml) {
        var childWrap = doc.createElement('div');
        childWrap.className = 'ahc-children';
        childWrap.innerHTML = childrenHtml;
        card.appendChild(childWrap);
      }

      if (summaryText) {
        var bodyEl = doc.createElement('div');
        bodyEl.className = 'ahc-summary';
        bodyEl.textContent = summaryText;
        card.appendChild(bodyEl);
      }

      if (isPermission && ctx.paneId && typeof global.AgentIcons.mountInteractivePrompt === 'function') {
        var effectiveParsed = parsedPrompt || {
          kind: 'approval',
          replyKind: 'approval',
          structured: true,
          tool: info.toolName || '',
          summary: '',
          requiresTerminal: false,
        };
        var draftKey = (ctx.serverId || 'local') + '\u0000' + ctx.paneId;
        var draftState = this._hoverCardDrafts[draftKey] || (this._hoverCardDrafts[draftKey] = { step: 0, selections: [] });
        var interactiveHost = doc.createElement('div');
        interactiveHost.className = 'ahc-interactive';
        global.AgentIcons.mountInteractivePrompt(interactiveHost, {
          parsed: effectiveParsed,
          serverId: ctx.serverId,
          paneId: ctx.paneId,
          serverInstance: ctx.serverInstance,
          baselineUpdatedAt: info.updatedAt || 0,
          baselineStateStartedAt: info.stateStartedAt || 0,
          compact: true,
          showFreeform: true,
          draftState: draftState,
          onJump: function () { self._jumpToHoverTarget(ctx); },
          onSuccess: function () {
            delete self._hoverCardDrafts[draftKey];
            self.hideAgentHoverCard();
          },
          onError: function (res) {
            if (res && res.status === 409) {
              delete self._hoverCardDrafts[draftKey];
              self.hideAgentHoverCard();
            }
          },
          onFocusChange: function (focused) {
            self._hoverCardPinnedInput = Boolean(focused);
          },
        });
        card.appendChild(interactiveHost);
      }

      this._hoverCardTarget = {
        anchor: anchor,
        serverId: ctx.serverId,
        sessionId: ctx.sessionId,
        windowId: ctx.windowId,
        paneId: ctx.paneId,
      };
      card.hidden = false;
      this._positionAgentHoverCard(card, anchor);
      return true;
    },

    hideAgentHoverCard: function () {
      this._cancelHoverCardOpen();
      this._cancelHoverCardClose();
      this._hoverCardTarget = null;
      this._hoverCardPinnedInput = false;
      var card = el('ms-agent-hover-card');
      if (card) card.hidden = true;
    },

    _resolveHoverAnchor: function (elNode) {
      if (!elNode || typeof elNode.closest !== 'function') return null;
      var agentRow = elNode.closest('.tree-agent-row');
      if (agentRow) {
        return {
          anchor: agentRow,
          target: {
            serverId: agentRow.dataset.serverId || this.activeServerId(),
            sessionId: agentRow.dataset.session || '',
            windowId: agentRow.dataset.window || '',
            paneId: agentRow.dataset.pane || '',
          },
        };
      }
      var liveItem = elNode.closest('.sb-live-item');
      if (liveItem) {
        return {
          anchor: liveItem,
          target: {
            serverId: liveItem.dataset.serverId || this.activeServerId(),
            sessionId: liveItem.dataset.session || '',
            windowId: liveItem.dataset.window || '',
            paneId: liveItem.dataset.pane || '',
          },
        };
      }
      var paneRow = elNode.closest('.tree-pane-row');
      if (paneRow) {
        return {
          anchor: paneRow,
          target: {
            serverId: paneRow.dataset.serverId || this.activeServerId(),
            sessionId: paneRow.dataset.session || '',
            windowId: paneRow.dataset.window || '',
            paneId: paneRow.dataset.pane || '',
          },
        };
      }
      var winRow = elNode.closest('.tree-window-row');
      if (winRow && !elNode.closest('.preview-window-notice, .tree-row-actions, .tree-window-toggle')) {
        return {
          anchor: winRow,
          target: {
            serverId: winRow.dataset.serverId || this.activeServerId(),
            sessionId: winRow.dataset.session || '',
            windowId: winRow.dataset.window || '',
            paneId: '',
          },
        };
      }
      return null;
    },

    applyUiPrefs: function () {
      var ui = global.Store.getState().ui;
      this._loadWorktreePrefs();
      this.setSidebarWidth(ui.sidebarWidth);
      this.setSidebarCollapsed(ui.sidebarCollapsed);
      this.syncResponsiveSidebar();
      this._syncShortcutHints();
    },
  };

  // Native hit-test regions let AppKit drag blank chrome without stealing web controls.
  var nativeHandlers = global.webkit && global.webkit.messageHandlers;
  // tmuxPanelAction: a native app from before the rename.
  var nativeActions = nativeHandlers && (nativeHandlers.anymuxAction || nativeHandlers.tmuxPanelAction);
  var chrome = global.document.querySelector('.workspace-chrome');
  if (chrome) {
    chrome.addEventListener('mousedown', function (event) {
      if (event.target.closest('.sidebar-toggle, .top-actions button, .workspace-notification, .needs-you-pill, .topbar-perf-chip, .topbar-quota-chip')) {
        event.preventDefault();
      }
    });
  }
  var requestTitlebarSync = null;
  if (nativeActions && chrome) {
    var pendingTitlebar = false;
    var lastTitlebar = null;
    var syncTitlebar = function () {
      if (pendingTitlebar) return;
      pendingTitlebar = true;
      global.requestAnimationFrame(function () {
        pendingTitlebar = false;
        if (!global.document || !chrome.isConnected) return;
        var rect = chrome.getBoundingClientRect();
        var controls = Array.from(chrome.querySelectorAll('button,a,input,select,textarea,summary,[role="button"],[contenteditable="true"]'));
        var dockControls = Array.from(global.document.querySelectorAll('.fp-dock:not(.fp-side-maximized) .fp-dock-tabs button, .fp-dock:not(.fp-side-maximized) .fp-dock-tabs [role="tab"], .fp-dock:not(.fp-side-maximized) .fp-side-resizer'));
        if (dockControls.length) controls = controls.concat(dockControls);
        var covered = global.document.querySelector('.fp-overlay:not(.fp-side):not(.fp-restoring),.fp-side-maximized,.fp-mermaid-dialog,.fp-svg-dialog,.fp-colfilter-pop,.fp-menu,.pane-git-popover,.perf-popover:not([hidden]),.quota-popover:not([hidden]),.fp-share-overlay,.cmd-palette-overlay,.modal-overlay,.ms-modal-backdrop:not([hidden]),.notification-panel,#ms-server-popover:not([hidden]),#ms-rail-radar-popover:not([hidden]),#ms-agent-hover-card:not([hidden]),#ms-sidebar-context-menu:not([hidden]),.seam-context-menu:not([hidden]),#lp-view-popover:not([hidden]),.am-roster-popover:not([hidden]),.blk-picker-overlay:not([hidden]),.blk-dialog-overlay:not([hidden]),.git-tool-menu,.git-branch-menu,.git-wt-menu,.git-ref-menu:not([hidden]),dialog[open]');
        var height = covered ? 0 : rect.height;
        var exclusions = [];
        if (height > 0) {
          var rectTop = Number(rect.top) || 0;
          var rectBottom = rectTop + height;
          controls.forEach(function (control) {
            var closedDetails = control.closest && control.closest('details:not([open])');
            if (closedDetails) {
              var parentSummary = control.closest('summary');
              if (!parentSummary || parentSummary.parentElement !== closedDetails) return;
            }
            var r = control.getBoundingClientRect();
            if (!(r.width > 0 && r.height > 0)) return;
            var rTop = Number(r.top) || 0;
            var rBottom = rTop + r.height;
            if (rBottom <= rectTop || rTop >= rectBottom) return;
            var clippedTop = Math.max(rectTop, rTop);
            var clippedBottom = Math.min(rectBottom, rBottom);
            exclusions.push({
              x: r.left,
              y: clippedTop - rectTop,
              width: r.width,
              height: clippedBottom - clippedTop,
            });
          });
        }
        var payload = {
          action: 'titlebarDragRegions', height: height, viewportWidth: global.innerWidth,
          exclusions: exclusions,
        };
        var serialized = JSON.stringify(payload);
        if (serialized !== lastTitlebar) {
          lastTitlebar = serialized;
          nativeActions.postMessage(payload);
        }
      });
    };
    requestTitlebarSync = syncTitlebar;
    var OVERLAY_MUTATION_SELECTOR = '.fp-overlay,.fp-side-maximized,.fp-mermaid-dialog,.fp-svg-dialog,.fp-colfilter-pop,.fp-menu,.pane-git-popover,.perf-popover,.quota-popover,.fp-share-overlay,.cmd-palette-overlay,.modal-overlay,.ms-modal-backdrop,.notification-panel,#ms-server-popover,#ms-rail-radar-popover,#ms-agent-hover-card,#ms-sidebar-context-menu,.seam-context-menu,#lp-view-popover,.am-roster-popover,.blk-picker-overlay,.blk-dialog-overlay,.git-tool-menu,.git-branch-menu,.git-wt-menu,.git-ref-menu,dialog';
    var observedOverlays = typeof global.WeakSet === 'function' ? new global.WeakSet() : null;
    var overlayAttrObserver = new global.MutationObserver(syncTitlebar);
    var watchOverlayNode = function (node) {
      if (!node || node.nodeType !== 1 || !node.matches || !node.matches(OVERLAY_MUTATION_SELECTOR)) return false;
      if (observedOverlays) {
        if (observedOverlays.has(node)) return true;
        observedOverlays.add(node);
      }
      overlayAttrObserver.observe(node, { attributes: true, attributeFilter: ['class', 'hidden', 'open'] });
      return true;
    };
    var observedDock = null;
    var observedDockTabs = null;
    var dockObserver = new global.MutationObserver(syncTitlebar);
    var syncDockObserver = function () {
      var dock = global.document ? global.document.querySelector('.fp-dock') : null;
      var tabs = dock ? dock.querySelector('.fp-dock-tabs') : null;
      if (dock === observedDock && tabs === observedDockTabs) return;
      dockObserver.disconnect();
      observedDock = dock;
      observedDockTabs = tabs;
      if (dock) {
        dockObserver.observe(dock, { childList: true, attributes: true, attributeFilter: ['class', 'hidden'] });
      }
      if (tabs) {
        dockObserver.observe(tabs, { childList: true, subtree: true, attributes: true });
      }
    };
    new global.MutationObserver(syncTitlebar).observe(chrome, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'style', 'open', 'aria-modal', 'aria-pressed'],
    });
    if (global.document && global.document.body) {
      Array.prototype.forEach.call(global.document.body.children || [], watchOverlayNode);
      new global.MutationObserver(function (mutations) {
        var relevant = false;
        for (var i = 0; i < mutations.length; i += 1) {
          var m = mutations[i];
          for (var a = 0; m.addedNodes && a < m.addedNodes.length; a += 1) {
            var an = m.addedNodes[a];
            if (an && an.nodeType === 1) {
              if (watchOverlayNode(an) || (an.matches && an.matches('.fp-dock'))) relevant = true;
            }
          }
          for (var r = 0; m.removedNodes && r < m.removedNodes.length; r += 1) {
            var rn = m.removedNodes[r];
            if (rn && rn.nodeType === 1 && rn.matches && (rn.matches(OVERLAY_MUTATION_SELECTOR) || rn.matches('.fp-dock'))) {
              relevant = true;
            }
          }
        }
        syncDockObserver();
        if (relevant) syncTitlebar();
      }).observe(global.document.body, { childList: true });
    }
    syncDockObserver();
    if (global.ResizeObserver) new global.ResizeObserver(syncTitlebar).observe(chrome);
    global.addEventListener('resize', syncTitlebar);
    global.addEventListener('anymux-dock-layout', function () {
      syncDockObserver();
      syncTitlebar();
    });
    syncTitlebar();
  }

  global.document.addEventListener('anymux-native-fullscreen', function (event) {
    var active = Boolean(event && event.detail && event.detail.active);
    global.document.documentElement.classList.toggle('tmux-native-fullscreen', active);
    if (requestTitlebarSync) requestTitlebarSync();
  });

  global.addEventListener('resize', function () {
    var wasMobile = AppShell._wasMobileLayout;
    var isMobile = mobileLayout();
    AppShell._wasMobileLayout = isMobile;
    AppShell.syncResponsiveSidebar();
    if (isMobile && wasMobile === false && global.Store && typeof global.Store.getState === 'function') {
      AppShell._renderMobile(global.Store.getState().route || {});
    }
  });

  global.addEventListener('storage', function (event) {
    if (!event || !event.key || event.key === AppShell.RECENT_KEY) {
      AppShell._recentCache = null;
    }
  });

  global.document.addEventListener('click', function (event) {
    var target = event.target && event.target.closest;
    if (!target) return;
    var wtBtn = event.target.closest('[data-action="toggle-worktree-grouping"]');
    if (wtBtn) {
      event.preventDefault();
      AppShell.setWorktreeGrouping(!AppShell._worktreeGrouping);
      return;
    }
    var liveToggle = event.target.closest('[data-action="toggle-live-strip"]');
    if (liveToggle) {
      event.preventDefault();
      AppShell._liveStripCollapsed = !AppShell._liveStripCollapsed;
      if (typeof AppShell.render === 'function' && global.Router && typeof global.Router.current === 'function') {
        AppShell.render(global.Router.current());
      }
      return;
    }
    var liveMore = event.target.closest('[data-action="toggle-live-strip-all"]');
    if (liveMore) {
      event.preventDefault();
      AppShell._liveStripShowAll = !AppShell._liveStripShowAll;
      if (typeof AppShell.render === 'function' && global.Router && typeof global.Router.current === 'function') {
        AppShell.render(global.Router.current());
      }
      return;
    }
    var wtGroupToggle = event.target.closest('[data-worktree-toggle]');
    if (wtGroupToggle) {
      event.preventDefault();
      var wtKey = wtGroupToggle.getAttribute('data-worktree-toggle');
      if (wtKey) AppShell.toggleWorktreeGroup(wtKey);
      return;
    }
    var winToggle = event.target.closest('[data-window-toggle]');
    if (winToggle) {
      event.preventDefault();
      var winId = winToggle.getAttribute('data-window-toggle');
      var sid = winToggle.getAttribute('data-server-id') || AppShell.activeServerId();
      var isWinActive = winToggle.getAttribute('data-window-active') === '1';
      var stageMode = AppShell._resolveWindowStageMode(sid, winId, isWinActive);
      if (winId && global.Store && typeof global.Store.toggleWindowExpanded === 'function') {
        global.Store.toggleWindowExpanded(sid, winId, { active: isWinActive, stageMode: stageMode });
        if (typeof AppShell.render === 'function') {
          AppShell.render();
        }
      }
    }
  });

  // Sidebar hover rich preview card delegation (desktop fine pointer only)
  global.document.addEventListener('mouseover', function (event) {
    if (!AppShell._isFinePointerDesktop()) return;
    var resolved = AppShell._resolveHoverAnchor(event.target);
    if (!resolved) return;
    if (event.relatedTarget && resolved.anchor.contains(event.relatedTarget)) return;
    AppShell._cancelHoverCardClose();
    var card = el('ms-agent-hover-card');
    var alreadyOpen = Boolean(card && !card.hidden);
    if (alreadyOpen && AppShell._hoverCardTarget && AppShell._hoverCardTarget.anchor === resolved.anchor) {
      return;
    }
    AppShell._cancelHoverCardOpen();
    var delay = alreadyOpen ? 80 : AppShell.HOVER_CARD_OPEN_MS;
    AppShell._hoverCardOpenTimer = global.setTimeout(function () {
      AppShell._hoverCardOpenTimer = null;
      if (!resolved.anchor.isConnected || !AppShell._isFinePointerDesktop()) return;
      AppShell.showAgentHoverCard(resolved.anchor, resolved.target);
    }, delay);
  });

  global.document.addEventListener('mouseout', function (event) {
    var resolved = AppShell._resolveHoverAnchor(event.target);
    if (!resolved) return;
    var next = event.relatedTarget;
    if (next && resolved.anchor.contains(next)) return;
    var card = el('ms-agent-hover-card');
    if (next && card && card.contains(next)) {
      AppShell._cancelHoverCardClose();
      return;
    }
    AppShell._scheduleHoverCardClose();
  });

  global.document.addEventListener('scroll', function (event) {
    var card = el('ms-agent-hover-card');
    if (!card || card.hidden) return;
    if (event.target && card.contains && card.contains(event.target)) return;
    AppShell.hideAgentHoverCard();
  }, true);

  global.document.addEventListener('pointerdown', function (event) {
    var card = el('ms-agent-hover-card');
    if (!card || card.hidden) return;
    if (event.target && card.contains(event.target)) return;
    AppShell.hideAgentHoverCard();
  }, true);

  global.document.addEventListener('click', function (event) {
    var card = el('ms-agent-hover-card');
    if (!card || card.hidden) return;
    if (event.target && card.contains(event.target)) return;
    var anchor = AppShell._hoverCardTarget && AppShell._hoverCardTarget.anchor;
    if (anchor && event.target && anchor.contains && anchor.contains(event.target)) return;
    AppShell.hideAgentHoverCard();
  }, true);

  global.document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    var card = el('ms-agent-hover-card');
    if (!card || card.hidden) return;
    AppShell.hideAgentHoverCard();
  });

  global.addEventListener('hashchange', function () {
    AppShell.hideAgentHoverCard();
  });

  global.addEventListener('agent-status-changed', function () {
    var card = el('ms-agent-hover-card');
    if (!card || card.hidden || !AppShell._hoverCardTarget || AppShell._hoverCardPinnedInput) return;
    var t = AppShell._hoverCardTarget;
    if (!t.anchor || !t.anchor.isConnected) {
      AppShell.hideAgentHoverCard();
      return;
    }
    if (!AppShell.showAgentHoverCard(t.anchor, t)) {
      AppShell.hideAgentHoverCard();
    }
  });

  AppShell._loadWorktreePrefs();
  AppShell._syncShortcutHints();

  global.AppShell = AppShell;
})(typeof window !== 'undefined' ? window : globalThis);
