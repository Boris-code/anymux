// Agent Quota main-workspace twin telemetry layer:
// - Topbar chip (.topbar-quota-chip) next to .topbar-perf-chip
// - #ms-topbar container-width 4-tier responsive folding
// - Anchored Popover / Mobile Bottom Sheet (.blk-menu.quota-popover)
// - Mobile normal-state bar (.mobile-quota-bar) inside #ms-mobile-workspace-sheet
//   and alert-only .mobile-header chip with .has-quota-alert yield

(function (global) {
  'use strict';

  var POLL_MS = 60 * 1000;
  var WARN_PCT = 80;
  var HOT_PCT = 90;
  var FULL_PCT = 100;
  var MODE_STORAGE_KEY = 'anymux.agentQuota.mode';
  var METRIC_STORAGE_KEY = 'anymux.agentQuota.metric';

  var INLINE_MONO_SVGS = {
    claude: {
      viewBox: '0 0 24 24',
      body: '<path fill="currentColor" d="M4.7 16l4.7-2.6.1-.3H8.4l-5-.2-2-.2-.5-.4v-.5l.6-.4 4.1.3 2.8.3.2-.2-2.6-1.8-3.8-2.6-.5-.7L1.8 6l.8-.5 1.1.4 3.4 2.6 2.1 1.6.2-.2L6.8 5.2 5.9 3.5l-.1-1L6.7 2l1 .4 2.2 4.3.7 1.4.2.2h.2l.4-4.7L11.8 2l.7-.5.7.4.3.8-.8 4.9-.2 1.2h.3l1.7-2.1 2-2.5.9-.8h1l.7 1-.4 1.2-2.6 3.3-.8 1.2.1.2 4.4-.9 2-.3.7.5-.2.9-2.2.6-4.7 1-.1.2 2.4.2 3.1.2.7.5.2.7-.8.5-5.6-1.3-.1.1 3.7 3.5 1.2 1.2-.2.6-.6.1-3.8-3.1-.3.1 2.2 3.4.3 1.1-.5.4h-.8L14 14.5l-.3.1-.7 7.1-.5.5-.7-.2-.3-.9.7-4.9-.1-.1-3.4 4.5-1.4 1.5-.6-.1-.2-.7 2.9-3.9 1.6-2-.1-.2-4 2.7-1.1.2-.4-.5.3-.7z"/>',
    },
    codex: {
      viewBox: '0 0 24 24',
      body: '<path fill="currentColor" fill-rule="evenodd" d="M22.3 9.8a6 6 0 0 0-.5-4.9 6 6 0 0 0-6.5-2.9A6 6 0 0 0 10.8 0a6 6 0 0 0-5.7 4.1 6 6 0 0 0-4 2.9 6 6 0 0 0 .7 7 6 6 0 0 0 .5 4.9 6 6 0 0 0 6.5 2.9A6 6 0 0 0 13.3 24a6 6 0 0 0 5.7-4.1 6 6 0 0 0 4-2.9 6 6 0 0 0-.7-7.2zM13.3 22.4c-1 0-1.9-.3-2.7-.9l4.7-2.7c.3-.2.4-.4.4-.7v-6.9l2 1.1c.1.1.2.2.2.4v5.2c0 2.5-2 4.5-4.6 4.5zM3.6 18c-.5-.9-.6-1.9-.3-2.9l4.7 2.7c.3.2.6.2.9 0l6-3.4v2.3c0 .2-.1.3-.2.4L10 19.7c-2.2 1.2-5 .5-6.4-1.7zM2.4 7.7c.5-.9 1.3-1.6 2.3-1.9v5.4c0 .3.1.6.4.7l5.9 3.4-2 1.1a.4.4 0 0 1-.5 0L4 13.8c-2.1-1.2-2.8-4-1.6-6.1zm17 4-6-3.5 2-1.1a.4.4 0 0 1 .5 0l4.5 2.6c2.1 1.2 2.9 4 1.6 6.2-.5.8-1.3 1.5-2.2 1.8v-5.3c0-.3-.1-.6-.4-.7zm1.9-3-4.7-2.8a.8.8 0 0 0-.9 0l-6 3.5V7.1c0-.2.1-.3.2-.4l4.5-2.6c2.2-1.3 5-.5 6.3 1.7.5.9.7 1.9.6 2.9zm-12.5 4.2-2-1.1c-.1-.1-.2-.2-.2-.4V6.2c0-2.5 2-4.5 4.6-4.5 1 0 1.9.3 2.7.9L9.2 5.3c-.3.2-.4.4-.4.7v6.9zM12 15.1l-2.8-1.6v-3.3L12 8.7l2.8 1.5v3.3L12 15.1z"/>',
    },
    copilot: {
      viewBox: '0 0 16 16',
      body: '<path fill="currentColor" d="M8 15c-4.6 0-7.9-2.9-8-3.7V9.3c.1-.6.7-1.7 1.6-2l.1-.8c-.2-.5-.3-1.1-.3-1.7 0-.9.1-1.8.7-2.5C2.7 1.6 3.6 1.2 4.8 1.1c1.2-.1 2.3 0 2.9.8L8 2l.3-.2c.7-.7 1.7-.9 2.9-.8 1.2.1 2.1.5 2.7 1.3.6.7.7 1.6.7 2.5 0 .6-.1 1.2-.3 1.7l.2.8c.9.4 1.5 1.5 1.6 2v2c0 .7-3.4 3.8-8 3.8zM6.3 9a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5A.75.75 0 0 1 6.3 9zm4.2 0a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5A.75.75 0 0 1 10.5 9z"/>',
    },
    deepseek: {
      viewBox: '0 0 16 16',
      body: '<path fill="currentColor" d="M8 1.6a6.4 6.4 0 1 0 6.4 6.4.7.7 0 0 0-1.4 0A5 5 0 1 1 8 3c1.1 0 2.2.4 3 1.1l-1.5 1.5a.7.7 0 0 0 .5 1.2h3.4a.7.7 0 0 0 .7-.7V2.7a.7.7 0 0 0-1.2-.5L12 3.1A6.3 6.3 0 0 0 8 1.6Z"/><circle cx="8" cy="8" r="2" fill="currentColor"/>',
    },
    minimax: {
      viewBox: '0 0 16 16',
      body: '<path fill="currentColor" d="M2 12.2V3.8c0-.5.6-.8 1-.5L6.5 6V4.1c0-.5.6-.8 1-.4L11 7l3-3.2c.4-.4 1-.1 1 .5v7.9c0 .4-.3.8-.8.8h-1.1a.7.7 0 0 1-.7-.7V7.4L10 9.8a.7.7 0 0 1-1 0L7.2 8v4.3a.7.7 0 0 1-.7.7H5.4a.7.7 0 0 1-.7-.7V7.4L3.5 6.4v5.8c0 .4-.3.8-.7.8H2.7a.7.7 0 0 1-.7-.8Z"/>',
    },
    'opencode-go': {
      viewBox: '0 0 512 512',
      body: '<path d="M320 224V352H192V224H320Z" fill="currentColor" fill-opacity="0.28"/><path fill-rule="evenodd" clip-rule="evenodd" d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z" fill="currentColor"/>',
    },
    zcode: {
      viewBox: '0 0 16 16',
      body: '<path fill="currentColor" d="M2.8 3h10.4a.7.7 0 0 1 .5 1.2L5.6 11.6h7.6a.7.7 0 0 1 0 1.4H2.8a.7.7 0 0 1-.5-1.2l8.1-7.4H2.8a.7.7 0 1 1 0-1.4Z"/>',
    },
    enterprise: {
      viewBox: '0 0 16 16',
      body: '<path fill="currentColor" d="M2.5 2h11A1.5 1.5 0 0 1 15 3.5v2A1.5 1.5 0 0 1 13.5 7h-11A1.5 1.5 0 0 1 1 5.5v-2A1.5 1.5 0 0 1 2.5 2Zm0 7h11A1.5 1.5 0 0 1 15 10.5v2a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 12.5v-2A1.5 1.5 0 0 1 2.5 9Zm2-4.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 7a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z"/>',
    },
    muse: {
      viewBox: '0 0 16 16',
      body: '<path fill="currentColor" d="M8 1.5 9.8 5.8 14.5 6.3 10.9 9.3 12 14 8 11.4 4 14l1.1-4.7-3.6-3 4.7-.5L8 1.5Z"/>',
    },
    generic: {
      viewBox: '0 0 16 16',
      body: '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="8" cy="8" r="2" fill="currentColor"/>',
    },
  };

  var IMG_ICON_KEYS = ['gemini', 'antigravity', 'qoder', 'kimi', 'grok', 'mistral-vibe', 'zcode', 'dsh', 'muse'];

  var AGENT_COMMAND_MAP = {
    claude: 'claude',
    'claude-code': 'claude',
    'claude-agent-teams': 'claude',
    openclaude: 'claude',
    codex: 'codex',
    'openai-codex': 'codex',
    antigravity: 'antigravity',
    agy: 'antigravity',
    gemini: 'gemini',
    qoder: 'qoder',
    'qoder-cn': 'qoder',
    copilot: 'copilot',
    'gh-copilot': 'copilot',
    dsh: 'deepseek',
    'dsh-tui': 'deepseek',
    deepseek: 'deepseek',
    kimi: 'kimi',
    zcode: 'zcode',
    opencode: 'opencode-go',
    'opencode-go': 'opencode-go',
    grok: 'grok',
    'mistral-vibe': 'mistral-vibe',
    vibe: 'mistral-vibe',
    muse: 'muse',
  };

  var _snapshots = new Map();
  var _fetchedAtByServer = new Map();
  var _latestSeqByServer = new Map();
  var _inFlight = new Map();
  var _pollTimers = new Map();
  var _listeners = new Set();
  var _fetchSeq = 0;
  var _explicitServerId = null;
  var _lastServerRendered = null;
  var _rafPending = false;
  var _rafId = null;
  var _popoverState = null;
  var _countdownTimer = null;
  var _topbarObserver = null;
  var _topbarElObserved = null;
  var _storeUnsub = null;
  var _localPrefs = { mode: null, metric: null };
  var _lastSyncedDisabledByServer = new Map();

  function esc(value) {
    if (global.AppShell && typeof global.AppShell.escape === 'function') {
      return global.AppShell.escape(value);
    }
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function isDocumentHidden() {
    var doc = global.document;
    if (!doc) return false;
    if (doc.visibilityState === 'hidden') return true;
    if (doc.hidden !== true) return false;
    if (doc.visibilityState !== 'prerender') return true;
    return Object.prototype.hasOwnProperty.call(doc, 'hidden');
  }

  function isMobileViewport() {
    if (global.MobileUI && typeof global.MobileUI.isMobile === 'function') {
      return global.MobileUI.isMobile();
    }
    return Number(global.innerWidth || 0) > 0 && Number(global.innerWidth) <= 767;
  }

  function getUiState() {
    var ui = global.Store && typeof global.Store.getState === 'function'
      ? (global.Store.getState().ui || {})
      : {};
    var mode = ui.agentQuotaMode;
    if (mode !== 'always' && mode !== 'warn-only' && mode !== 'off') {
      if (_localPrefs.mode) mode = _localPrefs.mode;
      else {
        try {
          var savedMode = global.localStorage && global.localStorage.getItem(MODE_STORAGE_KEY);
          if (savedMode === 'always' || savedMode === 'warn-only' || savedMode === 'off') mode = savedMode;
        } catch (_e) {}
      }
    }
    if (mode !== 'always' && mode !== 'warn-only' && mode !== 'off') mode = 'always';

    var metric = ui.agentQuotaMetric;
    if (metric !== 'used' && metric !== 'remaining') {
      if (_localPrefs.metric) metric = _localPrefs.metric;
      else {
        try {
          var savedMetric = global.localStorage && global.localStorage.getItem(METRIC_STORAGE_KEY);
          if (savedMetric === 'used' || savedMetric === 'remaining') metric = savedMetric;
        } catch (_e) {}
      }
    }
    if (metric !== 'used' && metric !== 'remaining') metric = 'used';

    var hidden = Array.isArray(ui.agentQuotaHiddenProviders) ? ui.agentQuotaHiddenProviders : [];
    return { mode: mode, metric: metric, hiddenProviders: hidden };
  }

  function setUiPref(patch) {
    if (patch.agentQuotaMode) {
      _localPrefs.mode = patch.agentQuotaMode;
      try { global.localStorage && global.localStorage.setItem(MODE_STORAGE_KEY, patch.agentQuotaMode); } catch (_e) {}
    }
    if (patch.agentQuotaMetric) {
      _localPrefs.metric = patch.agentQuotaMetric;
      try { global.localStorage && global.localStorage.setItem(METRIC_STORAGE_KEY, patch.agentQuotaMetric); } catch (_e) {}
    }
    if (global.Store && typeof global.Store.setUi === 'function') {
      global.Store.setUi(patch);
    }
    patchAll();
    if (_popoverState && _popoverState.el && _popoverState.el.isConnected) {
      renderPopoverContent(_popoverState);
      positionPopover(_popoverState.el, _popoverState.anchorEl);
    }
  }

  function getActiveServerId() {
    if (_explicitServerId) return String(_explicitServerId);
    if (global.AppShell && typeof global.AppShell.activeServerId === 'function') {
      return String(global.AppShell.activeServerId() || 'local');
    }
    if (global.Api && typeof global.Api.activeServerId === 'function') {
      return String(global.Api.activeServerId() || 'local');
    }
    return 'local';
  }

  function canPollServer(sid) {
    if (!sid) return false;
    if (global.PanelSlots && typeof global.PanelSlots.hasPlugin === 'function') {
      if (!global.PanelSlots.hasPlugin('agent-usage', sid)) return false;
    }
    if (global.AppShell && typeof global.AppShell.health === 'function') {
      var health = global.AppShell.health(sid);
      if (health && health.node && health.node.installed === false) return false;
    }
    return true;
  }

  function resolveServerTitle(sid) {
    if (global.AppShell && typeof global.AppShell.server === 'function') {
      var srv = global.AppShell.server(sid);
      if (srv && srv.name) return String(srv.name);
    }
    return sid === 'local' ? '本机' : String(sid || '本机');
  }

  function nodeUrl(sid, path) {
    if (global.Api && typeof global.Api.nodeUrl === 'function') {
      return global.Api.nodeUrl(sid, path);
    }
    return (!sid || sid === 'local') ? path : ('/n/' + encodeURIComponent(sid) + path);
  }

  function renderIconHtml(providerId, quiet) {
    var lib = global.AgentIconLibrary || {};
    var key = String(providerId || '');
    if (IMG_ICON_KEYS.indexOf(key) >= 0 && lib.img && lib.img[key]) {
      return '<img class="quota-provider-ico quota-provider-img' + (quiet ? ' is-quiet-img' : '')
        + '" src="' + esc(lib.img[key]) + '" alt="" width="12" height="12" aria-hidden="true">';
    }
    var svgSpec = null;
    if (lib.svg && lib.svg[key] && key !== 'omp') {
      svgSpec = lib.svg[key];
    } else if (key === 'opencode-go' && lib.svg && lib.svg.opencode) {
      svgSpec = lib.svg.opencode;
    } else {
      svgSpec = INLINE_MONO_SVGS[key] || INLINE_MONO_SVGS.generic;
    }
    var svgBody = String(svgSpec.body || '').replace(/\{\{UID\}\}/g, 'aq-' + esc(key));
    return '<svg class="quota-provider-ico" viewBox="' + esc(svgSpec.viewBox || '0 0 16 16')
      + '" width="12" height="12" aria-hidden="true">' + svgBody + '</svg>';
  }

  function collectEntryWindows(entry) {
    if (!entry || typeof entry !== 'object') return [];
    var out = [];
    if (entry.session) out.push(entry.session);
    if (entry.weekly) out.push(entry.weekly);
    if (entry.fableWeekly) out.push(entry.fableWeekly);
    if (entry.monthly) out.push(entry.monthly);
    if (Array.isArray(entry.buckets)) {
      for (var i = 0; i < entry.buckets.length; i += 1) {
        if (entry.buckets[i]) out.push(entry.buckets[i]);
      }
    }
    if (!out.length && entry.tightestWindow) out.push(entry.tightestWindow);
    return out;
  }

  function extractTightest(entry) {
    if (!entry || typeof entry !== 'object') return null;
    if (entry.tightestWindow && Number.isFinite(Number(entry.tightestWindow.usedPercent))) {
      return entry.tightestWindow;
    }
    var windows = collectEntryWindows(entry).filter(function (w) {
      return w && Number.isFinite(Number(w.usedPercent));
    });
    if (!windows.length) return null;
    windows.sort(function (a, b) {
      return Number(b.usedPercent) - Number(a.usedPercent);
    });
    return windows[0];
  }

  function isProviderVisible(entry, hiddenSet) {
    if (!entry || typeof entry !== 'object') return false;
    if (hiddenSet && hiddenSet.has(entry.provider)) return false;
    if (entry.status === 'ok') return true;
    var fk = entry.usageMetadata && entry.usageMetadata.failureKind;
    if (entry.status === 'error') {
      return fk !== 'missing-credentials' && fk !== 'cli-not-installed';
    }
    return false;
  }

  function normalizeProviderList(snapshot) {
    if (!snapshot || !snapshot.providers) return [];
    if (Array.isArray(snapshot.providers)) return snapshot.providers.slice();
    return Object.keys(snapshot.providers).map(function (k) {
      return snapshot.providers[k];
    }).filter(Boolean);
  }

  function detectActivePaneProvider(sid) {
    if (!global.AppShell || typeof global.AppShell.workspace !== 'function') return null;
    var ws = global.AppShell.workspace(sid);
    if (!ws) return null;
    var route = global.Store && typeof global.Store.getState === 'function' ? (global.Store.getState().route || {}) : {};
    var focused = global.Blocks && global.Blocks.ui && typeof global.Blocks.ui.selectedContext === 'function'
      ? global.Blocks.ui.selectedContext() : null;
    var paneId = (focused && focused.serverId === sid && focused.paneId) || (route.params && route.params.paneId) || null;
    if (!paneId && global.AgentStatus && typeof global.AgentStatus.getWindow === 'function' && route.params && route.params.windowId) {
      var wInfo = global.AgentStatus.getWindow(sid, route.params.windowId);
      var k = wInfo && (wInfo.appKind || wInfo.agentType);
      if (k && AGENT_COMMAND_MAP[String(k).toLowerCase()]) return AGENT_COMMAND_MAP[String(k).toLowerCase()];
    }
    if (paneId && global.AgentStatus && typeof global.AgentStatus.getPane === 'function') {
      var pInfo = global.AgentStatus.getPane(sid, paneId);
      var pk = pInfo && (pInfo.appKind || pInfo.agentType);
      if (pk && AGENT_COMMAND_MAP[String(pk).toLowerCase()]) return AGENT_COMMAND_MAP[String(pk).toLowerCase()];
    }
    var sessions = ws.sessions || [];
    for (var i = 0; i < sessions.length; i += 1) {
      var wins = sessions[i].windows || [];
      for (var j = 0; j < wins.length; j += 1) {
        var panes = wins[j].panes || [];
        for (var p = 0; p < panes.length; p += 1) {
          if (paneId ? panes[p].id === paneId : panes[p].active) {
            var cmd = String(panes[p].agentType || panes[p].command || '').split(/[\\/]+/).pop().toLowerCase().replace(/\.exe$/, '');
            if (AGENT_COMMAND_MAP[cmd]) return AGENT_COMMAND_MAP[cmd];
          }
        }
      }
    }
    return null;
  }

  function rankVisibleProviders(snapshot, hiddenProviders, sid) {
    var hiddenSet = new Set(hiddenProviders || []);
    var list = normalizeProviderList(snapshot).filter(function (entry) {
      return isProviderVisible(entry, hiddenSet);
    });
    var activeProvider = detectActivePaneProvider(sid);

    return list.map(function (entry, idx) {
      var tight = extractTightest(entry);
      var pct = tight ? Number(tight.usedPercent) : null;
      return {
        entry: entry,
        tight: tight,
        usedPercent: pct,
        alerting: pct !== null && pct >= WARN_PCT,
        isActive: activeProvider === entry.provider,
        idx: idx,
      };
    }).sort(function (a, b) {
      if (a.alerting !== b.alerting) return a.alerting ? -1 : 1;
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      var ap = a.usedPercent === null ? -1 : a.usedPercent;
      var bp = b.usedPercent === null ? -1 : b.usedPercent;
      if (ap !== bp) return bp - ap;
      return a.idx - b.idx;
    });
  }

  function displayValue(usedPercent, metric) {
    var clamped = Math.max(0, Math.min(100, Number(usedPercent)));
    return metric === 'remaining' ? Math.round(100 - clamped) : Math.round(clamped);
  }

  function formatResetCompact(msRemaining) {
    if (!Number.isFinite(msRemaining) || msRemaining <= 0) return '即将重置';
    var totalSec = Math.ceil(msRemaining / 1000);
    if (totalSec < 60) return totalSec + 's';
    var totalMin = Math.ceil(msRemaining / 60000);
    if (totalMin < 60) return totalMin + 'm';
    var hours = Math.floor(totalMin / 60);
    var mins = totalMin % 60;
    if (hours < 24) return mins > 0 ? (hours + 'h' + mins + 'm') : (hours + 'h');
    var days = Math.floor(hours / 24);
    var remHours = hours % 24;
    return remHours > 0 ? (days + 'd' + remHours + 'h') : (days + 'd');
  }

  function formatCountdownText(resetsAt, now) {
    var ms = Number(resetsAt) - now;
    if (!Number.isFinite(ms) || ms <= 0) return '即将重置';
    var totalSec = Math.ceil(ms / 1000);
    if (totalSec < 60) return totalSec + 's 后重置';
    var totalMin = Math.ceil(ms / 60000);
    if (totalMin < 60) return totalMin + ' 分钟后重置';
    var hours = Math.floor(totalMin / 60);
    var mins = totalMin % 60;
    if (hours < 24) return hours + ' 小时' + (mins > 0 ? ' ' + mins + ' 分后重置' : '后重置');
    var days = Math.floor(hours / 24);
    var remHours = hours % 24;
    return days + ' 天' + (remHours > 0 ? ' ' + remHours + ' 小时后重置' : '后重置');
  }

  function msUntilNextBoundary(resetsAt, now) {
    var diff = Number(resetsAt) - now;
    if (!Number.isFinite(diff) || diff <= 0) return 60_000;
    if (diff < 60_000) return Math.max(250, (diff % 1000) || 1000);
    return Math.max(1000, (diff % 60_000) || 60_000);
  }

  function formatPrepaidBadge(entry) {
    var prep = entry.prepaidBalance;
    if (prep && prep.available && Array.isArray(prep.entries) && prep.entries.length) {
      var first = prep.entries[0];
      var sym = first.currencyCode === 'CNY' ? '¥' : '$';
      return sym + Number(first.total).toFixed(first.total >= 10 ? 1 : 2);
    }
    var spend = entry.apiSpend;
    if (spend && Number.isFinite(spend.costUsd)) {
      return '$' + Number(spend.costUsd).toFixed(2);
    }
    return null;
  }

  function formatChipText(item, metric, now) {
    var entry = item.entry;
    if (item.usedPercent !== null) {
      var val = displayValue(item.usedPercent, metric) + '%';
      if (item.usedPercent >= FULL_PCT) {
        var extra = entry.extraUsage;
        if (extra && extra.enabled && Number.isFinite(Number(extra.balance))) {
          var sym = extra.currencyCode === 'CNY' ? '¥' : '$';
          return val + ' · ' + sym + Number(extra.balance).toFixed(0);
        }
        if (item.tight && item.tight.resetsAt && item.tight.resetsAt > now) {
          return val + ' · ' + formatResetCompact(item.tight.resetsAt - now);
        }
      }
      return val;
    }
    var currency = formatPrepaidBadge(entry);
    if (currency) return currency;
    if (entry.usageMetadata && entry.usageMetadata.failureKind === 'delegated-refresh-required') {
      return '待刷新';
    }
    return '—';
  }

  function toneClassForPct(pct) {
    if (pct === null || !Number.isFinite(pct)) return '';
    if (pct >= HOT_PCT) return 'is-hot';
    if (pct >= WARN_PCT) return 'is-warn';
    return '';
  }

  function computeTopbarTier(topbar) {
    if (!topbar) return 'wide';
    var w = Number(topbar.clientWidth || 0);
    if (!w && typeof topbar.getBoundingClientRect === 'function') {
      w = Number(topbar.getBoundingClientRect().width || 0);
    }
    if (!(w > 0)) return 'wide';
    if (w > 900) return 'wide';
    if (w > 680) return 'compact';
    if (w > 560) return 'tight';
    return 'icon-only';
  }

  function ensureTopbarObserver(doc) {
    if (!doc) return;
    var topbar = typeof doc.getElementById === 'function' ? doc.getElementById('ms-topbar') : null;
    if (!topbar) return;
    if (_topbarElObserved === topbar) return;
    if (_topbarObserver && typeof _topbarObserver.disconnect === 'function') {
      _topbarObserver.disconnect();
    }
    _topbarElObserved = topbar;
    if (typeof global.ResizeObserver === 'function') {
      _topbarObserver = new global.ResizeObserver(function () {
        schedulePatch(doc);
      });
      _topbarObserver.observe(topbar);
    }
  }

  function buildTopbarChip(doc, isMobile) {
    var btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = isMobile ? 'topbar-quota-chip is-mobile' : 'topbar-quota-chip';
    btn.setAttribute('data-quota-chip', '1');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', 'Agent 余量详情');
    btn.title = 'Agent 余量详情';
    btn.hidden = true;
    return btn;
  }

  function mountChips(targetDoc) {
    var doc = targetDoc || global.document;
    if (!doc) return;
    var mounted = false;

    var topbar = typeof doc.getElementById === 'function' ? doc.getElementById('ms-topbar') : null;
    if (topbar && !topbar.querySelector('.topbar-quota-chip[data-quota-chip]')) {
      var chip = buildTopbarChip(doc, false);
      var perfChip = topbar.querySelector('.topbar-perf-chip[data-perf-host]');
      var needsYou = typeof doc.getElementById === 'function' ? doc.getElementById('ms-needs-you-pill') : null;
      var notif = topbar.querySelector('.workspace-notification');
      if (perfChip && perfChip.parentNode === topbar) {
        topbar.insertBefore(chip, perfChip);
      } else if (needsYou && needsYou.parentNode === topbar) {
        topbar.insertBefore(chip, needsYou);
      } else if (notif && notif.parentNode === topbar) {
        topbar.insertBefore(chip, notif);
      } else {
        topbar.appendChild(chip);
      }
      ensureTopbarObserver(doc);
      mounted = true;
    }

    var mobileHeader = typeof doc.querySelector === 'function' ? doc.querySelector('.mobile-header') : null;
    if (mobileHeader && !mobileHeader.querySelector('.topbar-quota-chip[data-quota-chip]')) {
      var mChip = buildTopbarChip(doc, true);
      var mPerf = mobileHeader.querySelector('.topbar-perf-chip.is-mobile');
      var mSearch = mobileHeader.querySelector('.mobile-header-action[data-action="mobile-search"]');
      var mNotif = mobileHeader.querySelector('.mobile-header-action[data-action="notifications"]');
      var mTools = mobileHeader.querySelector('#ms-mobile-tools');
      var ref = (mPerf && mPerf.parentNode === mobileHeader)
        ? mPerf
        : ((mSearch && mSearch.parentNode === mobileHeader)
          ? mSearch
          : ((mNotif && mNotif.parentNode === mobileHeader)
            ? mNotif
            : ((mTools && mTools.parentNode === mobileHeader) ? mTools : null)));
      if (ref) mobileHeader.insertBefore(mChip, ref);
      else mobileHeader.appendChild(mChip);
      mounted = true;
    }

    if (mounted) schedulePatch(doc);
  }

  function renderChipElement(chip, ranked, ui, now, tier) {
    if (!chip) return;
    var isMobile = chip.classList.contains('is-mobile');
    if (ui.mode === 'off') {
      if (isMobile) {
        chip.hidden = true;
        return;
      }
      chip.hidden = false;
      chip.className = 'topbar-quota-chip is-off';
      chip.setAttribute('data-quota-tier', tier || 'icon-only');
      chip.innerHTML = renderIconHtml('enterprise', true);
      chip.title = 'Agent 余量已隐藏 · 点击恢复';
      return;
    }

    var hasAlert = ranked.some(function (r) { return r.alerting; });
    if (isMobile && !hasAlert) {
      chip.hidden = true;
      return;
    }
    if (!ranked.length || (ui.mode === 'warn-only' && !hasAlert)) {
      chip.hidden = true;
      return;
    }

    var maxSlots = tier === 'wide' ? 2 : 1;
    var showItems = (tier === 'icon-only' && !hasAlert) ? ranked.slice(0, 1) : ranked.slice(0, maxSlots);
    var extraCount = Math.max(0, ranked.length - showItems.length);
    var top = ranked[0];
    var topTone = toneClassForPct(top.usedPercent);
    var anyStale = showItems.some(function (r) { return r.entry.stale; });

    chip.hidden = false;
    chip.setAttribute('data-quota-tier', tier || 'wide');
    chip.className = 'topbar-quota-chip'
      + (isMobile ? ' is-mobile' : '')
      + (topTone ? ' ' + topTone : '')
      + (anyStale ? ' is-stale' : '');

    if (tier === 'icon-only') {
      chip.innerHTML = renderIconHtml(top.entry.provider, !top.alerting)
        + (hasAlert ? '<span class="quota-alert-dot" aria-hidden="true"></span>' : '');
      chip.title = ranked.map(function (r) {
        return r.entry.name + ': ' + formatChipText(r, ui.metric, now);
      }).join(' · ');
      return;
    }

    var segs = showItems.map(function (item) {
      var tone = toneClassForPct(item.usedPercent);
      var staleCls = item.entry.stale ? ' is-stale' : '';
      var quiet = !item.alerting;
      var text = formatChipText(item, ui.metric, now);
      if (tier === 'tight') {
        return '<span class="quota-seg' + (tone ? ' ' + tone : '') + staleCls + '">'
          + '<span class="quota-val">' + esc(text) + '</span></span>';
      }
      return '<span class="quota-seg' + (tone ? ' ' + tone : '') + staleCls + '">'
        + renderIconHtml(item.entry.provider, quiet)
        + '<span class="quota-val">' + esc(text) + '</span></span>';
    }).join('<span class="quota-sep" aria-hidden="true"></span>');

    var moreHtml = (extraCount > 0 && (tier === 'wide' || tier === 'compact'))
      ? '<span class="quota-more">+' + extraCount + '</span>'
      : '';
    chip.innerHTML = segs + moreHtml;
  }

  function patchMobileSheetBar(doc, ranked, ui, now) {
    var sheet = typeof doc.getElementById === 'function' ? doc.getElementById('ms-mobile-workspace-sheet') : null;
    if (!sheet) return;
    var existing = sheet.querySelector('.mobile-quota-bar[data-quota-mobile-bar]');
    if (!ranked.length || ui.mode === 'off') {
      if (existing) existing.remove();
      return;
    }
    var bar = existing;
    if (!bar) {
      bar = doc.createElement('button');
      bar.type = 'button';
      bar.className = 'mobile-quota-bar';
      bar.setAttribute('data-quota-mobile-bar', '1');
      bar.addEventListener('click', function () {
        var sid = getActiveServerId();
        if (global.AppShell && typeof global.AppShell.closeMobileWorkspaceSheet === 'function') {
          global.AppShell.closeMobileWorkspaceSheet({ restoreFocus: false });
        }
        openPopover(bar, sid);
      });
      var head = sheet.querySelector('.ms-mobile-workspace-head');
      if (head && head.parentNode === sheet) {
        head.insertAdjacentElement('afterend', bar);
      } else {
        sheet.insertBefore(bar, sheet.firstChild);
      }
    }

    var shown = ranked.slice(0, 2);
    var extra = Math.max(0, ranked.length - shown.length);
    bar.innerHTML = shown.map(function (item) {
      var tone = toneClassForPct(item.usedPercent);
      return '<span class="mobile-quota-item' + (tone ? ' ' + tone : '') + '">'
        + renderIconHtml(item.entry.provider, !item.alerting)
        + '<span>' + esc(formatChipText(item, ui.metric, now)) + '</span></span>';
    }).join('') + (extra > 0 ? '<span class="quota-more">+' + extra + '</span>' : '');
  }

  function patchAll(targetDoc) {
    var doc = targetDoc || global.document;
    if (!doc) return;
    mountChips(doc);
    var sid = getActiveServerId();
    var snapshot = _snapshots.get(sid) || null;
    var ui = getUiState();
    var ranked = rankVisibleProviders(snapshot, ui.hiddenProviders, sid);
    var now = Date.now();
    var topbar = typeof doc.getElementById === 'function' ? doc.getElementById('ms-topbar') : null;
    var tier = computeTopbarTier(topbar);

    var chips = doc.querySelectorAll('.topbar-quota-chip[data-quota-chip]');
    for (var i = 0; i < chips.length; i += 1) {
      var isMob = chips[i].classList.contains('is-mobile');
      renderChipElement(chips[i], ranked, ui, now, isMob ? 'compact' : tier);
    }

    var mobileHeader = typeof doc.querySelector === 'function' ? doc.querySelector('.mobile-header') : null;
    if (mobileHeader) {
      var hasAlert = ui.mode !== 'off' && ranked.some(function (r) { return r.alerting; });
      mobileHeader.classList.toggle('has-quota-alert', hasAlert);
    }

    patchMobileSheetBar(doc, ranked, ui, now);
  }

  function schedulePatch(targetDoc) {
    var doc = targetDoc || global.document;
    if (!doc || _rafPending) return;
    _rafPending = true;
    var raf = typeof global.requestAnimationFrame === 'function'
      ? global.requestAnimationFrame
      : function (cb) { return global.setTimeout(cb, 16); };
    _rafId = raf(function () {
      _rafPending = false;
      _rafId = null;
      patchAll(doc);
    });
  }

  function clearCountdownTimer() {
    if (_countdownTimer !== null) {
      global.clearTimeout(_countdownTimer);
      _countdownTimer = null;
    }
  }

  function scheduleNextCountdownTick() {
    clearCountdownTimer();
    if (!_popoverState || !_popoverState.el || !_popoverState.el.isConnected) return;
    var now = Date.now();
    var nodes = _popoverState.el.querySelectorAll('[data-quota-reset]');
    if (!nodes.length) return;

    var minWait = Infinity;
    for (var i = 0; i < nodes.length; i += 1) {
      var resetsAt = Number(nodes[i].getAttribute('data-quota-reset'));
      if (!Number.isFinite(resetsAt) || resetsAt <= 0) continue;
      nodes[i].textContent = formatCountdownText(resetsAt, now);
      if (resetsAt > now) {
        minWait = Math.min(minWait, msUntilNextBoundary(resetsAt, now));
      }
    }

    if (Number.isFinite(minWait) && !isDocumentHidden()) {
      _countdownTimer = global.setTimeout(function () {
        _countdownTimer = null;
        scheduleNextCountdownTick();
      }, minWait);
    }
  }

  function relativeAge(ts, now) {
    var ms = Math.max(0, now - Number(ts || 0));
    var min = Math.floor(ms / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return min + ' 分钟前';
    return Math.floor(min / 60) + ' 小时前';
  }

  function barTone(usedPercent) {
    var pct = Number(usedPercent);
    if (!Number.isFinite(pct)) return 'neutral';
    if (pct >= HOT_PCT) return 'red';
    if (pct >= WARN_PCT) return 'yellow';
    return 'green';
  }

  function renderPopoverWindow(win, metric, now) {
    if (!win || !Number.isFinite(Number(win.usedPercent))) return '';
    var used = Math.max(0, Math.min(100, Number(win.usedPercent)));
    var shown = displayValue(used, metric);
    var tone = barTone(used);
    var elapsed = null;
    if (win.windowMinutes > 0 && win.resetsAt > 0) {
      var winMs = Number(win.windowMinutes) * 60000;
      elapsed = Math.max(0, Math.min(100, ((now - (Number(win.resetsAt) - winMs)) / winMs) * 100));
    }
    var blockedCls = win.blockedByOuter ? ' is-outer-blocked' : '';
    var resetHtml = win.resetsAt > 0
      ? '<span class="qp-win-reset" data-quota-reset="' + esc(String(win.resetsAt)) + '">'
        + esc(formatCountdownText(win.resetsAt, now)) + '</span>'
      : '';
    return '<div class="qp-win-row' + blockedCls + '">'
      + '<div class="qp-win-head"><span>' + esc(win.label || win.id || '额度') + '</span>'
      + '<strong>' + (metric === 'remaining' ? '余 ' : '') + shown + '%</strong></div>'
      + '<div class="ah-quota-track qp-track">'
      + '<i class="ah-quota-used ' + tone + '" style="width:' + used + '%"></i>'
      + (elapsed === null ? '' : '<i class="ah-quota-time" style="width:' + elapsed + '%"></i>')
      + '</div>'
      + (resetHtml ? '<div class="qp-win-meta">' + resetHtml + '</div>' : '')
      + '</div>';
  }

  function renderProviderCard(item, metric, now, expandedSet) {
    var entry = item.entry;
    var pid = entry.provider;
    var fk = entry.usageMetadata && entry.usageMetadata.failureKind;
    var badges = [];
    if (entry.planType) badges.push('<span class="qp-pill">' + esc(entry.planType) + '</span>');
    if (entry.stale) {
      badges.push('<span class="qp-pill is-warn">缓存 · ' + esc(relativeAge(entry.updatedAt, now)) + '</span>');
    }
    if (fk === 'delegated-refresh-required') {
      badges.push('<span class="qp-pill">待 CLI 刷新</span>');
    }

    var primaryWindows = [entry.session, entry.weekly, entry.fableWeekly, entry.monthly].filter(Boolean);
    if (!primaryWindows.length && entry.tightestWindow) primaryWindows = [entry.tightestWindow];
    var windowsHtml = primaryWindows.map(function (w) {
      return renderPopoverWindow(w, metric, now);
    }).join('');

    var prepaidHtml = '';
    var prepText = formatPrepaidBadge(entry);
    if (prepText && !windowsHtml) {
      prepaidHtml = '<div class="qp-spend-line"><strong>' + esc(prepText) + '</strong></div>';
    }
    var extraHtml = '';
    if (entry.extraUsage && entry.extraUsage.enabled) {
      var extraBal = Number(entry.extraUsage.balance);
      if (entry.extraUsage.unlimited) {
        extraHtml = '<div class="qp-spend-line">额外额度 <strong>不限量</strong></div>';
      } else if (Number.isFinite(extraBal) && extraBal > 0) {
        if (entry.extraUsage.unit === 'credits') {
          extraHtml = '<div class="qp-spend-line">额外额度 <strong>' + Math.round(extraBal).toLocaleString() + ' Credits</strong></div>';
        } else {
          var sym = entry.extraUsage.currencyCode === 'CNY' ? '¥' : '$';
          extraHtml = '<div class="qp-spend-line">额外余额 <strong>' + sym + extraBal.toFixed(2) + '</strong></div>';
        }
      }
    }

    var primaryKeys = new Set();
    primaryWindows.forEach(function (w) {
      if (!w) return;
      if (w.id) primaryKeys.add('id:' + w.id);
      if (w.label) primaryKeys.add('lbl:' + w.label + ':' + (Number(w.windowMinutes) || 0));
    });
    var extraBuckets = (Array.isArray(entry.buckets) ? entry.buckets : []).filter(function (b) {
      if (!b) return false;
      if (b.id && primaryKeys.has('id:' + b.id)) return false;
      if (b.label && primaryKeys.has('lbl:' + b.label + ':' + (Number(b.windowMinutes) || 0))) return false;
      return true;
    });
    var hasBuckets = extraBuckets.length > 0;
    var canSwitch = pid === 'claude' || pid === 'codex';
    var expanded = expandedSet.has(pid);
    var toggleHtml = (hasBuckets || canSwitch)
      ? '<button type="button" class="qp-accordion-btn" data-qp-toggle="' + esc(pid) + '" aria-expanded="' + (expanded ? 'true' : 'false') + '">'
        + (hasBuckets ? (expanded ? '收起' : '更多') : '切换身份')
        + '</button>'
      : '';

    var detailHtml = '';
    if (expanded && hasBuckets) {
      detailHtml = '<div class="qp-accordion-body">'
        + extraBuckets.map(function (b) { return renderPopoverWindow(b, metric, now); }).join('')
        + '</div>';
    } else if (expanded && canSwitch) {
      detailHtml = '<div class="qp-accordion-body" data-qp-profiles="' + esc(pid) + '">'
        + '<div class="qp-loading">正在读取可用身份…</div></div>';
    }

    return '<article class="qp-card" data-qp-provider="' + esc(pid) + '">'
      + '<div class="qp-card-head"><div class="qp-card-title">' + renderIconHtml(pid, false)
      + '<strong>' + esc(entry.name || pid) + '</strong>' + badges.join('') + '</div>'
      + toggleHtml + '</div>'
      + windowsHtml + prepaidHtml + extraHtml + detailHtml + '</article>';
  }

  function renderPopoverContent(state) {
    if (!state || !state.el) return;
    var doc = state.doc;
    var sid = state.serverId;
    var ui = getUiState();
    var snapshot = _snapshots.get(sid) || null;
    var ranked = rankVisibleProviders(snapshot, ui.hiddenProviders, sid);
    var now = Date.now();
    var servers = global.Store && typeof global.Store.getState === 'function'
      ? Object.values((global.Store.getState().entities && global.Store.getState().entities.serversById) || {})
      : [];

    var serverSelect = servers.length > 1
      ? '<select class="qp-server-select" aria-label="选择主机">' + servers.map(function (s) {
          return '<option value="' + esc(s.id) + '"' + (s.id === sid ? ' selected' : '') + '>' + esc(s.name || s.id) + '</option>';
        }).join('') + '</select>'
      : '<span class="qp-head-title">' + esc(resolveServerTitle(sid)) + '</span>';

    var bodyHtml = ranked.length
      ? '<div class="qp-list">' + ranked.map(function (item) {
          return renderProviderCard(item, ui.metric, now, state.expanded);
        }).join('') + '</div>'
      : '<div class="blk-menu-empty">' + (state.loading ? '正在加载 Agent 余量…' : '暂无已配置的 Agent 余量数据源') + '</div>';

    var modes = [
      ['always', '常驻'],
      ['warn-only', '仅预警'],
      ['off', '隐藏'],
    ];

    state.el.innerHTML = ''
      + '<div class="qp-head">'
      + '<div class="qp-head-left">' + serverSelect + '</div>'
      + '<div class="qp-head-actions">'
      + '<div class="qp-metric-seg" role="group" aria-label="百分比显示">'
      + '<button type="button" class="qp-seg-btn' + (ui.metric === 'used' ? ' is-active' : '') + '" data-qp-metric="used">已用</button>'
      + '<button type="button" class="qp-seg-btn' + (ui.metric === 'remaining' ? ' is-active' : '') + '" data-qp-metric="remaining">剩余</button>'
      + '</div>'
      + '<button type="button" class="blk-btn-small qp-refresh-btn" data-qp-action="refresh" title="刷新"' + (state.refreshing ? ' disabled' : '') + '>↻</button>'
      + '<button type="button" class="blk-btn-small qp-close-btn" data-qp-action="close" aria-label="关闭">×</button>'
      + '</div></div>'
      + '<div class="qp-body">' + bodyHtml + '</div>'
      + '<div class="qp-foot">'
      + '<div class="qp-mode-seg" role="group" aria-label="顶栏显示模式">'
      + modes.map(function (m) {
          return '<button type="button" class="qp-mode-btn' + (ui.mode === m[0] ? ' is-active' : '') + '" data-qp-mode="' + m[0] + '">' + m[1] + '</button>';
        }).join('')
      + '</div>'
      + '<button type="button" class="blk-menu-item qp-console-link" data-qp-action="open-console">打开 Agent 控制台 →</button>'
      + '</div>';

    // Re-populate any expanded profile switchers from cached state
    state.expanded.forEach(function (pid) {
      if ((pid === 'claude' || pid === 'codex') && state.profilesCache[pid]) {
        paintInlineProfiles(state, pid);
      }
    });

    scheduleNextCountdownTick();
  }

  function paintInlineProfiles(state, pid) {
    if (!state || !state.el) return;
    var container = state.el.querySelector('[data-qp-profiles="' + pid + '"]');
    if (!container) return;
    var profiles = state.profilesCache[pid];
    if (!profiles || !profiles.length) {
      container.innerHTML = '<div class="qp-loading">暂无可切换身份</div>';
      return;
    }
    container.innerHTML = profiles.map(function (p) {
      var cls = 'qp-profile-row' + (p.active ? ' is-active' : '');
      var btn = p.active
        ? '<span class="qp-pill">当前</span>'
        : '<button type="button" class="qp-switch-btn" data-qp-activate="' + esc(p.action) + '" data-qp-agent="' + esc(pid) + '" data-qp-id="' + esc(p.id) + '">切换</button>';
      return '<div class="' + cls + '"><span>' + esc(p.name) + '</span>' + btn + '</div>';
    }).join('');
  }

  function loadInlineProfiles(state, pid) {
    var api = global.Api;
    if (!api || typeof api.get !== 'function') return;
    var token = state.token;
    var sid = state.serverId;
    api.get(nodeUrl(sid, '/api/agent-hub?inactive=0')).then(function (hub) {
      if (!_popoverState || _popoverState.token !== token || _popoverState.serverId !== sid) return;
      var list = [];
      if (pid === 'codex') {
        var accounts = (hub && hub.codexSwitcher && hub.codexSwitcher.accounts) || [];
        accounts.forEach(function (a) {
          list.push({ id: a.id, name: a.name, active: Boolean(a.active), action: 'account' });
        });
      }
      var providers = (hub && hub.ccSwitch && hub.ccSwitch.providers) || [];
      providers.filter(function (p) { return p.agent === pid && !p.requiresNativeProxy; }).forEach(function (p) {
        if (pid === 'codex' && p.category === 'official' && list.length) return;
        list.push({ id: p.id, name: p.name, active: Boolean(p.active), action: 'provider' });
      });
      state.profilesCache[pid] = list;
      paintInlineProfiles(state, pid);
    }, function () {
      if (!_popoverState || _popoverState.token !== token) return;
      state.profilesCache[pid] = [];
      paintInlineProfiles(state, pid);
    });
  }

  function positionPopover(pop, anchor) {
    if (!pop) return;
    if (isMobileViewport()) {
      pop.classList.add('is-sheet');
      pop.style.left = '';
      pop.style.top = '';
      return;
    }
    pop.classList.remove('is-sheet');
    var vw = Number(global.innerWidth || 1280);
    var vh = Number(global.innerHeight || 800);
    var width = 360;
    var popHeight = Math.min(480, Math.max(220, (pop.getBoundingClientRect && pop.getBoundingClientRect().height) || 320));
    var left = vw - width - 12;
    var top = 46;
    if (anchor && typeof anchor.getBoundingClientRect === 'function') {
      var rect = anchor.getBoundingClientRect();
      if (rect && rect.width > 0) {
        left = Math.max(8, Math.min(rect.right - width, vw - width - 8));
        top = rect.bottom + 6;
        if (top + popHeight > vh - 12 && rect.top - popHeight - 6 >= 8) {
          top = rect.top - popHeight - 6;
        }
      }
    }
    pop.style.left = Math.max(8, Math.min(left, vw - width - 8)) + 'px';
    pop.style.top = Math.max(8, Math.min(top, vh - 120)) + 'px';
  }

  function onPopoverOutsideMousedown(ev) {
    if (!_popoverState || !_popoverState.el) return;
    var target = ev && ev.target;
    if (!target) return;
    if (_popoverState.el.contains(target)) return;
    if (target.closest && target.closest('[data-quota-chip], [data-quota-mobile-bar]')) return;
    closePopover();
  }

  function onPopoverKeydown(ev) {
    if (ev && ev.key === 'Escape' && _popoverState) {
      ev.preventDefault();
      closePopover();
    }
  }

  function onPopoverHashchange() {
    closePopover();
  }

  function onPopoverResize() {
    if (_popoverState && _popoverState.el) {
      positionPopover(_popoverState.el, _popoverState.anchorEl);
    }
  }

  function closePopover() {
    clearCountdownTimer();
    if (!_popoverState) return;
    var st = _popoverState;
    _popoverState = null;
    if (st.anchorEl && typeof st.anchorEl.setAttribute === 'function') {
      st.anchorEl.setAttribute('aria-expanded', 'false');
    }
    if (st.el && st.el.parentNode) st.el.parentNode.removeChild(st.el);
    if (st.doc) {
      st.doc.removeEventListener('mousedown', onPopoverOutsideMousedown, true);
      st.doc.removeEventListener('keydown', onPopoverKeydown, true);
    }
    if (st.win) {
      st.win.removeEventListener('hashchange', onPopoverHashchange);
      st.win.removeEventListener('resize', onPopoverResize);
    }
  }

  function openPopover(anchorEl, serverId) {
    var sid = String(serverId || getActiveServerId() || 'local');
    if (_popoverState && _popoverState.anchorEl === anchorEl && _popoverState.serverId === sid) {
      closePopover();
      return;
    }
    closePopover();

    // Mutual exclusion with peer topbar/rail overlays
    if (global.PerfTelemetry && typeof global.PerfTelemetry.closePopover === 'function') {
      global.PerfTelemetry.closePopover();
    }
    if (global.AppShell) {
      if (typeof global.AppShell.hideServerPicker === 'function') global.AppShell.hideServerPicker();
      if (typeof global.AppShell.hideRailRadarPopover === 'function') global.AppShell.hideRailRadarPopover();
    }

    var doc = (anchorEl && anchorEl.ownerDocument) || global.document;
    if (!doc || !doc.body) return;
    var win = doc.defaultView || global;

    var pop = doc.createElement('div');
    pop.className = 'blk-menu quota-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Agent 余量详情');
    pop.dataset.serverId = sid;

    var state = {
      el: pop,
      anchorEl: anchorEl || null,
      doc: doc,
      win: win,
      serverId: sid,
      token: Date.now() + Math.random(),
      expanded: new Set(),
      profilesCache: {},
      loading: !_snapshots.has(sid),
      refreshing: false,
    };
    _popoverState = state;

    pop.addEventListener('change', function (ev) {
      if (ev.target && ev.target.matches('.qp-server-select')) {
        state.serverId = ev.target.value;
        state.expanded.clear();
        state.profilesCache = {};
        state.loading = !_snapshots.has(state.serverId);
        renderPopoverContent(state);
        if (!_snapshots.has(state.serverId)) fetchSummary(state.serverId, false);
      }
    });

    pop.addEventListener('click', function (ev) {
      var target = ev.target;
      if (!target || !target.closest) return;

      var metricBtn = target.closest('[data-qp-metric]');
      if (metricBtn) {
        setUiPref({ agentQuotaMetric: metricBtn.getAttribute('data-qp-metric') });
        return;
      }

      var modeBtn = target.closest('[data-qp-mode]');
      if (modeBtn) {
        setUiPref({ agentQuotaMode: modeBtn.getAttribute('data-qp-mode') });
        return;
      }

      var toggleBtn = target.closest('[data-qp-toggle]');
      if (toggleBtn) {
        var pid = toggleBtn.getAttribute('data-qp-toggle');
        if (state.expanded.has(pid)) state.expanded.delete(pid);
        else {
          state.expanded.add(pid);
          if ((pid === 'claude' || pid === 'codex') && !state.profilesCache[pid]) {
            loadInlineProfiles(state, pid);
          }
        }
        renderPopoverContent(state);
        positionPopover(state.el, state.anchorEl);
        return;
      }

      var actBtn = target.closest('[data-qp-activate]');
      if (actBtn) {
        var kind = actBtn.getAttribute('data-qp-activate');
        var aid = actBtn.getAttribute('data-qp-agent');
        var targetId = actBtn.getAttribute('data-qp-id');
        var endpoint = kind === 'account'
          ? '/api/agent-hub/codex-switcher/' + encodeURIComponent(targetId) + '/activate'
          : '/api/agent-hub/providers/' + encodeURIComponent(targetId) + '/activate';
        actBtn.disabled = true;
        global.Api.post(nodeUrl(state.serverId, endpoint), kind === 'account' ? undefined : { agent: aid })
          .then(function () {
            if (global.AppShell && global.AppShell.toast) global.AppShell.toast('已切换运行身份');
            delete state.profilesCache[aid];
            loadInlineProfiles(state, aid);
            return refresh(state.serverId);
          })
          .catch(function (err) {
            actBtn.disabled = false;
            if (global.AppShell && global.AppShell.toast) global.AppShell.toast((err && err.message) || '切换失败');
          });
        return;
      }

      var actionEl = target.closest('[data-qp-action]');
      if (!actionEl) return;
      var action = actionEl.getAttribute('data-qp-action');
      if (action === 'close') {
        closePopover();
      } else if (action === 'refresh') {
        state.refreshing = true;
        renderPopoverContent(state);
        refresh(state.serverId).finally(function () {
          if (_popoverState === state) {
            state.refreshing = false;
            renderPopoverContent(state);
          }
        });
      } else if (action === 'open-console') {
        var destSid = state.serverId;
        closePopover();
        if (global.Router && typeof global.Router.go === 'function') {
          global.Router.go({ name: 'server', params: { serverId: destSid, section: 'agents' } });
        }
      }
    });

    renderPopoverContent(state);
    doc.body.appendChild(pop);
    if (anchorEl && typeof anchorEl.setAttribute === 'function') {
      anchorEl.setAttribute('aria-expanded', 'true');
    }
    positionPopover(pop, anchorEl);

    doc.addEventListener('mousedown', onPopoverOutsideMousedown, true);
    doc.addEventListener('keydown', onPopoverKeydown, true);
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('hashchange', onPopoverHashchange);
      win.addEventListener('resize', onPopoverResize);
    }

    if (!_snapshots.has(sid)) {
      fetchSummary(sid, false).then(function () {
        if (_popoverState === state) {
          state.loading = false;
          renderPopoverContent(state);
        }
      });
    }
  }

  function setSnapshot(serverId, summary) {
    var sid = String(serverId || 'local');
    _snapshots.set(sid, summary);
    _fetchedAtByServer.set(sid, Date.now());
    _listeners.forEach(function (fn) {
      try { fn(summary, sid); } catch (_e) {}
    });
    if (sid === getActiveServerId()) {
      schedulePatch();
      if (_popoverState && _popoverState.serverId === sid) {
        _popoverState.loading = false;
        renderPopoverContent(_popoverState);
      }
    }
  }

  function fetchSummary(serverId, force) {
    var sid = String(serverId || getActiveServerId() || 'local');
    var api = global.Api;
    if (!api || !canPollServer(sid)) return Promise.resolve(null);
    if (_inFlight.has(sid) && !force) return _inFlight.get(sid);

    var seq = ++_fetchSeq;
    var req = (force && typeof api.post === 'function'
      ? api.post(nodeUrl(sid, '/api/agent-quota/refresh'), {})
      : (typeof api.get === 'function' ? api.get(nodeUrl(sid, '/api/agent-quota/summary')) : Promise.resolve(null)))
      .then(function (data) {
        var payload = data && data.providers ? data : (data && data.data && data.data.providers ? data.data : data);
        if (payload && payload.providers) {
          var latestSeq = _latestSeqByServer.get(sid) || 0;
          if (seq < latestSeq) return null;
          _latestSeqByServer.set(sid, seq);
          setSnapshot(sid, payload);
          return payload;
        }
        return null;
      }, function () {
        return null;
      })
      .finally(function () {
        if (_inFlight.get(sid) === req) _inFlight.delete(sid);
      });

    _inFlight.set(sid, req);
    return req;
  }

  function refresh(serverId) {
    return fetchSummary(serverId || getActiveServerId(), true);
  }

  function syncDisabledProviders(serverId, hiddenProviders) {
    var sid = String(serverId || getActiveServerId() || 'local');
    var api = global.Api;
    if (!api || typeof api.post !== 'function' || !canPollServer(sid)) return Promise.resolve(null);
    var source = Array.isArray(hiddenProviders) ? hiddenProviders : getUiState().hiddenProviders;
    var seen = new Set();
    var list = [];
    for (var i = 0; i < source.length; i += 1) {
      var id = typeof source[i] === 'string' ? source[i].trim() : '';
      if (id && !seen.has(id)) {
        seen.add(id);
        list.push(id);
      }
    }
    list.sort();
    var serialized = list.join(',');
    if (_lastSyncedDisabledByServer.get(sid) === serialized) {
      return Promise.resolve(null);
    }
    _lastSyncedDisabledByServer.set(sid, serialized);
    return Promise.resolve(
      api.post(nodeUrl(sid, '/api/agent-quota/preferences'), { disabledProviders: list }),
    ).catch(function () {
      return null;
    });
  }

  function ensurePolling(serverId) {
    var sid = String(serverId || getActiveServerId() || 'local');
    if (_pollTimers.has(sid)) return;
    var hidden = getUiState().hiddenProviders;
    if (hidden.length > 0 && !_lastSyncedDisabledByServer.has(sid)) {
      syncDisabledProviders(sid, hidden);
    }
    var last = _fetchedAtByServer.get(sid) || 0;
    if (!isDocumentHidden() && Date.now() - last >= POLL_MS) {
      fetchSummary(sid, false);
    }
    if (typeof global.setInterval === 'function') {
      var timer = global.setInterval(function () {
        if (isDocumentHidden()) return;
        if (sid !== getActiveServerId()) return;
        fetchSummary(sid, false);
      }, POLL_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
      _pollTimers.set(sid, timer);
    }
  }

  function notifyServerChange(serverId) {
    var sid = String(serverId || 'local');
    _explicitServerId = sid;
    if (_lastServerRendered !== sid) {
      _lastServerRendered = sid;
      ensurePolling(sid);
      if (!_snapshots.has(sid)) fetchSummary(sid, false);
    }
    schedulePatch();
  }

  function onVisibilityChange() {
    if (isDocumentHidden()) {
      clearCountdownTimer();
      return;
    }
    var sid = getActiveServerId();
    var last = _fetchedAtByServer.get(sid) || 0;
    if (Date.now() - last >= POLL_MS) {
      fetchSummary(sid, false);
    }
    schedulePatch();
    if (_popoverState) scheduleNextCountdownTick();
  }

  function onDocumentClick(ev) {
    var target = ev && ev.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('.quota-popover')) return;
    var chip = target.closest('[data-quota-chip]');
    if (chip) {
      ev.preventDefault();
      ev.stopPropagation();
      openPopover(chip, getActiveServerId());
    }
  }

  if (global.Store && typeof global.Store.subscribe === 'function') {
    _storeUnsub = global.Store.subscribe(function (_st, meta) {
      if (meta && meta.kind === 'request') return;
      schedulePatch();
      if (_popoverState && _popoverState.el && _popoverState.el.isConnected) {
        renderPopoverContent(_popoverState);
      }
    });
  }

  if (global.document && typeof global.document.addEventListener === 'function') {
    global.document.addEventListener('visibilitychange', onVisibilityChange);
    global.document.addEventListener('click', onDocumentClick, true);
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', function () {
        mountChips(global.document);
        ensurePolling(getActiveServerId());
      });
    } else {
      mountChips(global.document);
      ensurePolling(getActiveServerId());
    }
  }

  var AgentQuotaTelemetry = {
    notifyServerChange: notifyServerChange,
    schedulePatch: schedulePatch,
    openPopover: openPopover,
    closePopover: closePopover,
    getSnapshot: function (sid) { return _snapshots.get(String(sid || getActiveServerId())) || null; },
    setSnapshot: setSnapshot,
    onSnapshot: function (fn) {
      if (typeof fn !== 'function') return function () {};
      _listeners.add(fn);
      return function () { _listeners.delete(fn); };
    },
    refresh: refresh,
    syncDisabledProviders: syncDisabledProviders,
    renderIcon: renderIconHtml,
    _reset: function () {
      closePopover();
      clearCountdownTimer();
      _snapshots.clear();
      _fetchedAtByServer.clear();
      _latestSeqByServer.clear();
      _inFlight.clear();
      _pollTimers.forEach(function (t) { global.clearInterval(t); });
      _pollTimers.clear();
      _explicitServerId = null;
      _lastServerRendered = null;
      _localPrefs = { mode: null, metric: null };
      _lastSyncedDisabledByServer.clear();
      if (_topbarObserver && typeof _topbarObserver.disconnect === 'function') {
        _topbarObserver.disconnect();
      }
      _topbarObserver = null;
      _topbarElObserved = null;
    },
  };

  global.AgentQuotaTelemetry = AgentQuotaTelemetry;
})(typeof window !== 'undefined' ? window : globalThis);
