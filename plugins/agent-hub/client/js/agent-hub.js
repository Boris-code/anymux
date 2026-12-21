// Agent operations view. Third-party stores are adapter inputs only; the UI
// uses its own Agent -> runtime profile -> quota/session/readings model.
var AgentHub = (function () {
  var POLL_MS = 30000;
  function onMachine(method) {
    return function (path) {
      var args = Array.prototype.slice.call(arguments, 1);
      return window.Api[method].apply(window.Api, [window.Api.activeUrl(path)].concat(args));
    };
  }
  var machineApi = { get: onMachine('get'), post: onMachine('post') };
  var timer = null;
  var root = null;
  var mountSeq = 0;
  var loadToken = 0;
  var lastLoadedAt = 0;
  var visibilityBound = false;

  var state = {
    serverId: null,
    hub: null,
    claude: null,
    codex: null,
    quota: null,
    readings: null,
    credentials: null,
    statusLine: null,
    selectedAgent: 'codex',
    loading: false,
    error: null,
    warmingProfileKey: null,
    updatingAutoProfileKey: null,
    keyModalOpen: false,
    keySaving: false,
    statusLineBusy: false,
    localMetric: null,
    localMode: null,
  };

  function currentServerId() {
    if (window.AppShell && typeof window.AppShell.activeServerId === 'function') {
      return String(window.AppShell.activeServerId() || 'local');
    }
    if (window.Api && typeof window.Api.activeServerId === 'function') {
      return String(window.Api.activeServerId() || 'local');
    }
    return 'local';
  }

  function isDocumentHidden() {
    if (typeof document === 'undefined' || !document) return false;
    if (document.visibilityState === 'hidden') return true;
    if (document.hidden !== true) return false;
    if (document.visibilityState !== 'prerender') return true;
    return Object.prototype.hasOwnProperty.call(document, 'hidden');
  }

  function esc(value) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(value);
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }

  function fmt(value) {
    var n = Number(value) || 0;
    if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return String(n);
  }

  function relative(iso) {
    var time = typeof iso === 'number' ? iso : Date.parse(iso || '');
    if (!Number.isFinite(time) || time <= 0) return '暂无记录';
    var minutes = Math.max(0, Math.round((Date.now() - time) / 60000));
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return minutes + ' 分钟前';
    if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时前';
    return Math.floor(minutes / 1440) + ' 天前';
  }

  function uiPrefs() {
    var ui = window.Store && window.Store.getState ? (window.Store.getState().ui || {}) : {};
    var metric = ui.agentQuotaMetric === 'remaining' || ui.agentQuotaMetric === 'used'
      ? ui.agentQuotaMetric
      : (state.localMetric || 'used');
    var mode = ui.agentQuotaMode === 'always' || ui.agentQuotaMode === 'warn-only' || ui.agentQuotaMode === 'off'
      ? ui.agentQuotaMode
      : (state.localMode || 'always');
    var hidden = Array.isArray(ui.agentQuotaHiddenProviders) ? ui.agentQuotaHiddenProviders.slice() : [];
    if (ui.showClaude === false && hidden.indexOf('claude') < 0) hidden.push('claude');
    if (ui.showCodex === false && hidden.indexOf('codex') < 0) hidden.push('codex');
    return {
      metric: metric,
      mode: mode,
      hidden: hidden,
      showClaude: ui.showClaude !== false && hidden.indexOf('claude') < 0,
      showCodex: ui.showCodex !== false && hidden.indexOf('codex') < 0,
    };
  }

  function updateUiPref(patch) {
    if (patch.agentQuotaMetric) state.localMetric = patch.agentQuotaMetric;
    if (patch.agentQuotaMode) state.localMode = patch.agentQuotaMode;
    if (window.Store && typeof window.Store.setUi === 'function') {
      window.Store.setUi(patch);
    }
    paint();
  }

  function claudeWindow(quotaWindow, windowMinutes) {
    if (!quotaWindow) return null;
    var used = Number(quotaWindow.utilization == null ? NaN : quotaWindow.utilization);
    var limit = Number(quotaWindow.limit);
    var remaining = Number(quotaWindow.remaining);
    if (!Number.isFinite(used) && Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)) {
      used = ((limit - remaining) / limit) * 100;
    }
    return {
      usedPercent: used,
      windowMinutes: windowMinutes,
      resetsAt: Date.parse(quotaWindow.resets_at || quotaWindow.reset_at || '') / 1000,
    };
  }

  function toResetMs(resetsAt) {
    if (resetsAt == null || resetsAt === '') return NaN;
    var n = Number(resetsAt);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    if (typeof resetsAt === 'string') {
      var parsed = Date.parse(resetsAt);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return NaN;
  }

  function timeProgress(quotaWindow) {
    var windowMs = Number(quotaWindow && quotaWindow.windowMinutes) * 60000;
    var resetMs = toResetMs(quotaWindow && quotaWindow.resetsAt);
    if (!(windowMs > 0) || !(resetMs > 0)) return null;
    return Math.max(0, Math.min(100, ((Date.now() - (resetMs - windowMs)) / windowMs) * 100));
  }

  function quotaPace(usedPct, resetMs, totalMs) {
    var used = Number(usedPct);
    var now = Date.now();
    var remaining = Number(resetMs) - now;
    if (!Number.isFinite(used) || !Number.isFinite(resetMs) || !Number.isFinite(totalMs)
      || totalMs <= 0 || remaining < 0 || remaining > totalMs) {
      return { valid: false, usedPct: 0, elapsedPct: 0, remainingMs: 0, colorClass: 'neutral', status: '' };
    }
    used = Math.min(100, Math.max(0, used));
    var elapsed = ((totalMs - remaining) / totalMs) * 100;
    var delta = used - elapsed;
    var status = delta <= 0 ? '健康' : delta <= 10 ? '略超前' : '明显超前';
    var colorClass = delta <= 0 ? 'green' : delta <= 10 ? 'yellow' : 'red';
    return { valid: true, usedPct: used, elapsedPct: elapsed, remainingMs: remaining, colorClass: colorClass, status: status };
  }

  function quotaTone(percent) {
    var n = Number(percent);
    if (!Number.isFinite(n)) return 'muted';
    if (n >= 85) return 'red';
    if (n >= 60) return 'yellow';
    return 'green';
  }

  function quotaItems(usage, fallbacks) {
    return [usage && usage.primary, usage && usage.secondary].filter(Boolean).map(function (value, index) {
      var minutes = Number(value.windowMinutes);
      var label = fallbacks[index];
      if (minutes === 10080) label = '周额度';
      else if (Number.isFinite(minutes) && minutes > 0 && minutes % 1440 === 0) label = (minutes / 1440) + ' 天';
      else if (Number.isFinite(minutes) && minutes > 0 && minutes % 60 === 0) label = (minutes / 60) + ' 小时';
      else if (Number.isFinite(minutes) && minutes > 0) label = minutes + ' 分钟';
      return { label: label, value: value };
    });
  }

  function quotaBar(label, quotaWindow) {
    if (!quotaWindow || quotaWindow.usedPercent == null || !Number.isFinite(Number(quotaWindow.usedPercent))) {
      return '<div class="ah-quota unavailable"><span>' + esc(label) + '</span><strong>—</strong></div>';
    }
    var prefs = uiPrefs();
    var percent = Math.max(0, Math.min(100, Number(quotaWindow.usedPercent)));
    var displayPct = prefs.metric === 'remaining' ? Math.round(100 - percent) : Math.round(percent);
    var elapsed = timeProgress(quotaWindow);
    var resetMs = toResetMs(quotaWindow.resetsAt);
    var reset = Number.isFinite(resetMs) ? new Date(resetMs) : null;
    var resetText = reset && !Number.isNaN(reset.getTime())
      ? (quotaWindow.expiresAt ? '到期 ' : '重置 ') + reset.toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : '重置时间未知';
    if (elapsed !== null) resetText += ' · 时间 ' + Math.round(elapsed) + '%';

    var totalMs = Number(quotaWindow.windowMinutes) * 60000;
    var pace = quotaPace(percent, resetMs, totalMs);
    var paceBadge = pace.valid && pace.status
      ? ' <span class="ah-pace-badge ' + pace.colorClass + '">' + esc(pace.status) + '</span>'
      : '';
    var blockedCls = quotaWindow.blockedByOuter ? ' is-outer-blocked' : '';
    var fillTone = pace.valid ? pace.colorClass : quotaTone(percent);

    var used = quotaWindow.usedCredits == null ? quotaWindow.used : quotaWindow.usedCredits;
    var total = quotaWindow.totalCredits == null ? quotaWindow.total : quotaWindow.totalCredits;
    var remaining = quotaWindow.remainingCredits == null ? quotaWindow.remaining : quotaWindow.remainingCredits;
    var counts = Number.isFinite(used) && Number.isFinite(total) ? '已用 ' + fmt(used) + ' / ' + fmt(total) : '';
    if (Number.isFinite(remaining)) counts += (counts ? ' · ' : '') + '剩余 ' + fmt(remaining);
    var valueLabel = (prefs.metric === 'remaining' ? '余 ' : '') + displayPct + '%';

    return '<div class="ah-quota' + blockedCls + '"><div><span>' + esc(label) + paceBadge + '</span><small>' + esc(resetText) + '</small></div>'
      + '<div class="ah-quota-track" title="额度已用 ' + Math.round(percent) + '%' + (elapsed === null ? '' : '；时间已过 ' + Math.round(elapsed) + '%') + '">'
      + '<i class="ah-quota-used ' + fillTone + '" style="width:' + percent + '%"></i>'
      + (elapsed === null ? '' : '<i class="ah-quota-time" style="width:' + elapsed + '%"></i>') + '</div>'
      + '<strong>' + esc(valueLabel) + '</strong>'
      + (counts ? '<small class="ah-quota-counts">' + esc(counts) + '</small>' : '') + '</div>';
  }

  function renderSkeleton() {
    return '<section id="agent-hub" class="agent-hub"><div class="ah-loading">正在汇总 Agent、运行身份与用量…</div></section>';
  }

  function profileTypeLabel(profile) {
    if (profile.enterprise) return '集团 Credits';
    return profile.kind === 'subscription' ? '官方订阅' : 'API 服务';
  }

  function isQuotaConfigured(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.status === 'ok') return true;
    var fk = entry.usageMetadata && entry.usageMetadata.failureKind;
    return entry.status === 'error' && fk !== 'missing-credentials' && fk !== 'cli-not-installed';
  }

  function windowsFromQuotaEntry(entry) {
    if (!entry) return [];
    var out = [];
    if (entry.session) out.push({ label: entry.session.label || '5 小时', value: entry.session });
    if (entry.weekly) out.push({ label: entry.weekly.label || '周额度', value: entry.weekly });
    if (entry.fableWeekly) out.push({ label: entry.fableWeekly.label || 'Fable', value: entry.fableWeekly });
    if (entry.monthly) out.push({ label: entry.monthly.label || '月预算', value: entry.monthly });
    if (!out.length && entry.tightestWindow) out.push({ label: entry.tightestWindow.label || '配额', value: entry.tightestWindow });
    return out;
  }

  function normalizeAgents() {
    var hub = state.hub || {};
    var claude = state.claude || {};
    var codex = state.codex || {};
    var qProviders = (state.quota && state.quota.providers) || {};
    var prefs = uiPrefs();
    var hiddenSet = new Set(prefs.hidden);

    var providers = (hub.ccSwitch && hub.ccSwitch.providers) || [];
    var accounts = (hub.codexSwitcher && hub.codexSwitcher.accounts) || [];
    var qoder = hub.qoder || {};
    var dsh = hub.dsh || {};
    var enterprise = hub.enterprise || {};
    var tokenSwitch = enterprise.tokenSwitch || {};
    var enterprisePool = (enterprise.pools || []).find(function (pool) { return pool.id === 'enterprise'; });
    var qoderPool = (enterprise.pools || []).find(function (pool) { return pool.id === 'qoder-ide'; });
    var groupModels = (tokenSwitch.models || []).filter(function (model) { return model.app === 'codex'; });
    var groupIds = groupModels.map(function (model) { return model.id; });

    function managedProfiles(agentId) {
      return groupModels.map(function (model) {
        var catalog = model.meta.managedCatalog;
        var active = providers.find(function (provider) {
          return provider.agent === agentId && provider.active && provider.embeddedEnterprise && provider.enterpriseModelId === model.id;
        });
        if (agentId === 'dsh') active = dsh.enterpriseModelId === model.id;
        return {
          id: model.id, name: model.name, kind: 'subscription', enterprise: true, current: Boolean(active),
          switchable: tokenSwitch.canSwitchInPanel === true && (agentId !== 'dsh' || dsh.installed), switchAction: 'activate-managed', agentId: agentId,
          detail: (agentId === 'claude' ? '集团资源池 · 兼容路由' : '集团资源池') + (catalog.multiplier == null ? '' : ' · ' + catalog.multiplier + '×'),
          capabilityNote: catalog.description,
          message: tokenSwitch.loggedIn ? (tokenSwitch.canSwitchInPanel ? null : tokenSwitch.error) : '集团登录已过期，请刷新登录态',
          quota: enterprisePool && enterprisePool.usage ? [{ label: '集团 Credits', value: enterprisePool.usage }] : [],
        };
      });
    }

    var claudeProviders = providers.filter(function (provider) { return provider.agent === 'claude'; });
    var codexProviders = providers.filter(function (provider) { return provider.agent === 'codex'; });
    var activeClaudeProvider = claudeProviders.find(function (provider) { return provider.active; });
    var activeCodexProvider = codexProviders.find(function (provider) { return provider.active; });
    var codexOfficial = !activeCodexProvider || activeCodexProvider.category === 'official';
    var claudeQuotaEntry = qProviders.claude || null;
    var codexQuotaEntry = qProviders.codex || null;

    var claudeDetected = Boolean(claude.subscription || claude.aggregate || claude.utilization || claudeProviders.length || isQuotaConfigured(claudeQuotaEntry));
    var claudeOfficialDetected = Boolean(claude.subscription || claude.utilization
      || (activeClaudeProvider && activeClaudeProvider.category === 'official'));

    var claudeOfficialEntryWindows = claudeQuotaEntry && claudeQuotaEntry.activeProfile && claudeQuotaEntry.activeProfile.mode === 'official'
      ? windowsFromQuotaEntry(claudeQuotaEntry)
      : [];
    var storedClaudeOfficial = claudeProviders.find(function (provider) { return provider.category === 'official'; });
    var claudeProfiles = (!storedClaudeOfficial && claudeOfficialDetected ? [{
      id: 'claude-official', name: 'Anthropic 官方订阅',
      detail: (claude.subscription && claude.subscription.type) || (claudeQuotaEntry && claudeQuotaEntry.activeProfile && claudeQuotaEntry.activeProfile.mode === 'official' && claudeQuotaEntry.planType) || '已检测到官方登录',
      kind: 'subscription', current: claudeDetected && !activeClaudeProvider, switchable: false,
      message: claude.quotaUnavailable || (claudeQuotaEntry && claudeQuotaEntry.error) || null,
      quota: claude.utilization ? [
        { label: '5 小时', value: claudeWindow(claude.utilization && claude.utilization.five_hour, 300) },
        { label: '7 天', value: claudeWindow(claude.utilization && claude.utilization.seven_day, 10080) },
      ] : claudeOfficialEntryWindows,
    }] : []).concat(!claudeProviders.length && !claudeOfficialDetected && isQuotaConfigured(claudeQuotaEntry) ? [{
      id: 'claude-live',
      name: (claudeQuotaEntry.activeProfile && claudeQuotaEntry.activeProfile.name) || 'Claude',
      detail: claudeQuotaEntry.planType || '在线配额',
      kind: 'subscription',
      current: true,
      switchable: false,
      message: claudeQuotaEntry.error || null,
      quota: windowsFromQuotaEntry(claudeQuotaEntry),
    }] : []).concat(claudeProviders.filter(function (provider) {
      return !(provider.embeddedEnterprise && groupIds.includes(provider.enterpriseModelId)) && !(provider.enterpriseRelay && !provider.active);
    }).map(function (provider) {
      var official = provider.category === 'official';
      var zhipuSubscription = provider.category === 'cn_official';
      return {
        id: provider.id, name: provider.name, detail: provider.enterpriseRelay ? 'CC Switch → Token Switch' : (official ? 'Anthropic 官方订阅' : (zhipuSubscription ? '智谱 Coding Plan' : (provider.category || '自定义接口'))), kind: official || zhipuSubscription || provider.enterpriseRelay ? 'subscription' : 'api',
        enterprise: provider.enterpriseRelay,
        current: provider.active, switchable: !provider.requiresNativeProxy, switchAction: 'activate-provider', agentId: 'claude', provider: provider,
        externalApp: provider.requiresNativeProxy ? 'ccswitch' : null, externalLabel: '在 CC Switch 启用',
        message: provider.enterpriseRelay ? '在 CC Switch 启用 Claude 本地路由，并在 Token Switch 启用集团模型；额度归属以集团账单为准。' : (official ? (claude.quotaUnavailable || (claudeQuotaEntry && claudeQuotaEntry.error)) : (provider.usage && (provider.usage.error || provider.usage.unavailable))),
        quota: official ? (claude.utilization ? [
          { label: '5 小时', value: claudeWindow(claude.utilization && claude.utilization.five_hour, 300) },
          { label: '7 天', value: claudeWindow(claude.utilization && claude.utilization.seven_day, 10080) },
        ] : claudeOfficialEntryWindows)
          : (provider.enterpriseRelay && enterprisePool && enterprisePool.usage ? [{ label: '集团 Credits', value: enterprisePool.usage }] : quotaItems(provider.usage, ['短周期', '长周期'])),
      };
    }));

    var codexOfficialFallback = codexQuotaEntry && codexQuotaEntry.status === 'ok'
      && codexQuotaEntry.activeProfile && codexQuotaEntry.activeProfile.mode === 'official'
      ? windowsFromQuotaEntry(codexQuotaEntry)
      : [];

    var codexProfiles = accounts.map(function (account) {
      var usage = account.usage || {};
      var isCurrentOfficial = Boolean(account.active && codexOfficial);
      var acctQuota = quotaItems(usage, ['5 小时', '7 天']);
      var hasAcctQuota = acctQuota.some(function (q) {
        return q.value && q.value.usedPercent != null && Number.isFinite(Number(q.value.usedPercent));
      });
      var useFallback = isCurrentOfficial && !hasAcctQuota && codexOfficialFallback.length > 0;
      return {
        id: account.id, name: account.name,
        detail: account.authKind === 'api_key' ? 'OpenAI API Key' : (account.planType || (useFallback && codexQuotaEntry.planType) || 'ChatGPT'),
        secondary: !account.masked && account.email && account.email !== account.name ? account.email : null,
        kind: account.authKind === 'api_key' ? 'api' : 'subscription',
        current: isCurrentOfficial, switchable: true, switchAction: 'activate-account',
        warmupAction: account.authKind === 'chatgpt', lastWarmupAt: account.lastWarmupAt,
        lastWarmupMode: account.lastWarmupMode, autoWarmupEnabled: Boolean(account.autoWarmupEnabled),
        lastUsedAt: account.lastUsedAt, expiresAt: account.subscriptionExpiresAt,
        message: useFallback ? null : (usage.error || usage.unavailable || null),
        quota: useFallback ? codexOfficialFallback : acctQuota,
      };
    }).concat(codexProviders.filter(function (provider) {
      return !(accounts.length && provider.category === 'official') && !(provider.embeddedEnterprise && groupIds.includes(provider.enterpriseModelId));
    }).map(function (provider) {
      var zhipuSubscription = provider.category === 'cn_official';
      return {
        id: provider.id, name: provider.name, detail: zhipuSubscription ? '智谱 Coding Plan' : (provider.category || '自定义接口'),
        kind: provider.category === 'official' || zhipuSubscription ? 'subscription' : 'api',
        current: provider.active, switchable: true, switchAction: 'activate-provider', agentId: 'codex', provider: provider,
        warmupAction: zhipuSubscription, warmupTarget: 'provider', lastWarmupAt: provider.lastWarmupAt,
        lastWarmupMode: provider.lastWarmupMode, autoWarmupEnabled: Boolean(provider.autoWarmupEnabled),
        message: provider.usage && (provider.usage.error || provider.usage.unavailable),
        quota: quotaItems(provider.usage, ['短周期', '长周期']),
      };
    }));

    if (!codexProfiles.length && isQuotaConfigured(codexQuotaEntry)) {
      codexProfiles.push({
        id: 'codex-live',
        name: (codexQuotaEntry.activeProfile && codexQuotaEntry.activeProfile.name) || 'Codex',
        detail: codexQuotaEntry.planType || 'Codex CLI',
        kind: 'subscription',
        current: true,
        switchable: false,
        message: codexQuotaEntry.error || null,
        quota: windowsFromQuotaEntry(codexQuotaEntry),
      });
    }

    codexProfiles = codexProfiles.concat(managedProfiles('codex'));
    claudeProfiles = claudeProfiles.concat(managedProfiles('claude'));

    var dsQuota = qProviders.deepseek || null;
    var coreAgents = [
      {
        id: 'claude', name: 'Claude', mark: 'C', installed: claudeDetected,
        quotaEntry: claudeQuotaEntry,
        profiles: claudeProfiles, sessions: claude.recentSessions || [],
        modelUsage: claude.modelUsage || {},
        consumption: [
          { label: '会话', value: fmt(claude.aggregate && claude.aggregate.totalSessions) },
          { label: '消息', value: fmt(claude.aggregate && claude.aggregate.totalMessages) },
          { label: 'Tokens', value: claude.aggregate && claude.aggregate.totalTokens != null ? fmt(claude.aggregate.totalTokens) : '—' },
        ],
      },
      {
        id: 'codex', name: 'Codex', mark: 'X', installed: Boolean(codex.subscription || codex.aggregate || codexProfiles.length || isQuotaConfigured(codexQuotaEntry)),
        quotaEntry: codexQuotaEntry,
        profiles: codexProfiles, sessions: codex.recentSessions || [],
        modelUsage: codex.modelUsage || {},
        consumption: [
          { label: '会话', value: fmt(codex.aggregate && codex.aggregate.totalSessions) },
          { label: 'Tokens', value: fmt(codex.aggregate && codex.aggregate.totalTokens) },
        ],
      },
      {
        id: 'dsh', name: 'dsh-tui', mark: 'D', installed: Boolean(dsh.installed || isQuotaConfigured(dsQuota)),
        quotaEntry: dsQuota,
        profiles: (dsh.profiles || []).map(function (item) {
          return { id: JSON.stringify({ provider: item.provider, model: item.model }), name: item.name,
            detail: item.providerName, kind: 'api',
            current: dsh.backend === 'dsh' && dsh.provider === item.provider && dsh.model === item.model,
            switchable: true, switchAction: 'activate-dsh', agentId: 'dsh', quota: [] };
        }).concat(managedProfiles('dsh')).concat(!dsh.profiles?.length && !groupModels.length && isQuotaConfigured(dsQuota) ? [{
          id: 'deepseek-api', name: 'DeepSeek API', detail: dsQuota.planType || '余额计费',
          kind: 'api', current: true, switchable: false, message: dsQuota.error || null, quota: windowsFromQuotaEntry(dsQuota),
        }] : []),
        note: dsh.reason || (dsh.installed ? '原生 DSH 后端 · 启动：dsh-tui --backend dsh；已有会话可用 /model 选择集团模型。' : '尚未发现本机 dsh-tui profile'),
        sessions: [], modelUsage: {},
        consumption: [{ label: '版本', value: dsh.version || '—' }, { label: '后端', value: dsh.backend || '—' }],
      },
      {
        id: 'qoder', name: 'Qoder', mark: 'Q', installed: Boolean(qoder.installed || isQuotaConfigured(qProviders.qoder)),
        quotaEntry: qProviders.qoder || null,
        profiles: qoder.installed ? [{
          id: 'qoder-official', name: 'Qoder 当前登录', detail: enterprise.qoder && enterprise.qoder.userType === 'teams' ? '集团账号' : '官方账号', kind: 'subscription', current: true, switchable: false,
          message: qoder.usage && (qoder.usage.error || qoder.usage.unavailable),
          configureAction: qoderPool && qoderPool.usage ? null : 'configure-qoder',
          externalApp: enterprise.available ? 'alilang' : null, externalLabel: '在阿里郎查看',
          capabilityNote: enterprise.qoder && enterprise.qoder.reason,
          quota: qoder.usage && qoder.usage.usedPercent != null ? [{ label: 'Credits', value: qoder.usage }] : [],
        }] : [],
        sessions: qoder.recentSessions || [],
        modelUsage: qoder.modelUsage || {}, usageScope: qoder.usageScope,
        consumption: [
          { label: '会话', value: fmt(qoder.totalSessions || 0) },
          { label: '消息（近期）', cardLabel: '消息', value: fmt(qoder.totalMessages || 0) },
          { label: 'Tokens', value: Number.isFinite(qoder.totalTokens) ? fmt(qoder.totalTokens) : '—' },
          { label: '本地任务', cardLabel: '任务', value: fmt(qoder.taskCount || 0) },
        ],
      },
    ];

    // Append configured unified-quota agents (Antigravity, Gemini, Copilot, Kimi, ZCode, OpenCode Go, MiniMax, Grok, Mistral Vibe, Muse, DeepSeek if standalone)
    var EXTRA_QUOTA_AGENTS = [
      { id: 'antigravity', name: 'Antigravity', mark: 'A' },
      { id: 'gemini', name: 'Gemini', mark: 'G' },
      { id: 'copilot', name: 'Copilot', mark: 'P' },
      { id: 'kimi', name: 'Kimi', mark: 'K' },
      { id: 'zcode', name: 'ZCode', mark: 'Z' },
      { id: 'opencode-go', name: 'OpenCode Go', mark: 'O' },
      { id: 'minimax', name: 'MiniMax', mark: 'M' },
      { id: 'grok', name: 'Grok', mark: 'R' },
      { id: 'mistral-vibe', name: 'Mistral Vibe', mark: 'V' },
      { id: 'muse', name: 'Muse', mark: 'U' },
    ];

    var extraAgents = EXTRA_QUOTA_AGENTS.map(function (meta) {
      var entry = qProviders[meta.id];
      if (!entry || !isQuotaConfigured(entry)) return null;
      var windows = windowsFromQuotaEntry(entry);
      var profName = (entry.activeProfile && entry.activeProfile.name) || entry.planType || meta.name;
      var isApi = Boolean(entry.prepaidBalance || (entry.usageMetadata && entry.usageMetadata.apiKeyBilling));
      return {
        id: meta.id,
        name: entry.name || meta.name,
        mark: meta.mark,
        installed: true,
        quotaEntry: entry,
        profiles: [{
          id: meta.id + '-default',
          name: profName,
          detail: entry.planType || (isApi ? 'API / 余额计费' : '在线配额'),
          kind: isApi ? 'api' : 'subscription',
          current: true,
          switchable: false,
          message: entry.error || null,
          quota: windows,
        }],
        sessions: [],
        modelUsage: {},
        consumption: [
          { label: '状态', value: entry.stale ? '缓存' : (entry.status === 'ok' ? '正常' : '异常') },
          { label: '模型池', value: String((entry.buckets || []).length || (windows.length ? windows.length : '—')) },
        ],
      };
    }).filter(Boolean);

    return coreAgents.concat(extraAgents).filter(function (agent) {
      if (agent.id === 'dsh') return !hiddenSet.has('deepseek') && !hiddenSet.has('dsh');
      return !hiddenSet.has(agent.id);
    });
  }

  function currentProfile(agent) {
    return agent.profiles.find(function (profile) { return profile.current; }) || null;
  }

  function primaryQuota(profile, agent) {
    var prefs = uiPrefs();
    var entry = agent && agent.quotaEntry;
    if (!profile && entry && entry.prepaidBalance && entry.prepaidBalance.available && entry.prepaidBalance.entries?.length) {
      var b0 = entry.prepaidBalance.entries[0];
      return '余额 ' + (b0.currencyCode === 'CNY' ? '¥' : '$') + Number(b0.total).toFixed(2);
    }
    if (!profile) return '未识别运行身份';
    var quota = (profile.quota || []).find(function (item) {
      return item.value && item.value.usedPercent != null && Number.isFinite(Number(item.value.usedPercent));
    });
    if (quota) {
      var usedPct = Math.round(Number(quota.value.usedPercent));
      if (prefs.metric === 'remaining') return quota.label + ' 剩余 ' + Math.max(0, 100 - usedPct) + '%';
      return quota.label + ' 已用 ' + usedPct + '%';
    }
    if (entry && entry.prepaidBalance && entry.prepaidBalance.available && entry.prepaidBalance.entries?.length) {
      var e0 = entry.prepaidBalance.entries[0];
      return '余额 ' + (e0.currencyCode === 'CNY' ? '¥' : '$') + Number(e0.total).toFixed(2);
    }
    if (profile.provider && Number.isFinite(profile.provider.monthlyLimitUsd)) return '月预算 $' + profile.provider.monthlyLimitUsd;
    return profile.kind === 'api' ? '供应商侧计费' : '额度暂不可用';
  }

  function renderAgentMark(agent) {
    var lib = window.AgentIconLibrary || null;
    var svgKey = agent.id === 'opencode-go' ? 'opencode' : agent.id;
    var imgKey = agent.id === 'deepseek' ? 'dsh' : agent.id;
    if (lib && lib.img && lib.img[imgKey]) {
      return '<img class="ah-agent-icon-img" src="' + esc(lib.img[imgKey]) + '" alt="" width="22" height="22" aria-hidden="true" draggable="false">';
    }
    if (lib && lib.svg && lib.svg[svgKey]) {
      var spec = lib.svg[svgKey];
      var body = String(spec.body || '').replace(/\{\{UID\}\}/g, 'ah-' + esc(agent.id));
      return '<svg class="ah-agent-icon-svg" viewBox="' + esc(spec.viewBox || '0 0 24 24') + '" width="20" height="20" aria-hidden="true">' + body + '</svg>';
    }
    if (window.AgentQuotaTelemetry && typeof window.AgentQuotaTelemetry.renderIcon === 'function') {
      return window.AgentQuotaTelemetry.renderIcon(agent.id === 'dsh' ? 'deepseek' : agent.id, false);
    }
    return esc(agent.mark);
  }

  function renderAgentCards(agents) {
    return '<div class="ah-source-grid">' + agents.map(function (agent) {
      var profile = currentProfile(agent);
      var selected = agent.id === state.selectedAgent;
      var qEntry = agent.quotaEntry;
      var staleTag = qEntry && qEntry.stale ? ' · 缓存' : '';
      return '<button type="button" class="ah-source-card ' + agent.id + (selected ? ' selected' : '') + '" data-agent-id="' + agent.id + '" aria-pressed="' + (selected ? 'true' : 'false') + '">'
        + '<div class="ah-source-head"><span class="ah-agent-mark">' + renderAgentMark(agent) + '</span><div><h3>' + esc(agent.name) + '</h3>'
        + '<p>' + esc(profile ? profile.name : (agent.installed ? '未识别运行身份' : '尚未发现')) + esc(staleTag) + '</p></div>'
        + '<span class="ms-badge ' + (profile ? 'green' : (agent.installed ? 'yellow' : 'muted')) + '">' + (profile ? '当前' : (agent.installed ? '待配置' : '离线')) + '</span></div>'
        + '<div class="ah-card-route"><strong>' + esc(profile ? profileTypeLabel(profile) : '—') + '</strong><span>' + esc(primaryQuota(profile, agent)) + '</span></div>'
        + '<div class="ah-source-stats">' + agent.consumption.map(function (item) {
          return '<span><strong>' + esc(item.value) + '</strong> ' + esc(item.cardLabel || item.label) + '</span>';
        }).join('') + '</div></button>';
    }).join('') + '</div>';
  }

  function renderCurrentProfile(agent) {
    var profile = currentProfile(agent);
    if (!profile) {
      return '<div class="ah-current-profile unknown"><div><small>当前运行身份</small><strong>未识别</strong></div></div>';
    }
    return '<div class="ah-current-profile"><div class="ah-current-main"><small>当前运行身份</small><strong>' + esc(profile.name) + '</strong>'
      + '<span>' + esc(agent.name) + ' · ' + esc(profileTypeLabel(profile)) + (profile.detail ? ' · ' + esc(profile.detail) : '') + '</span></div>'
      + '<div class="ah-current-next"><small>生效范围</small><strong>新会话</strong></div></div>';
  }

  function renderEnterprisePools(agent) {
    if (['claude', 'codex', 'dsh', 'qoder', 'enterprise'].indexOf(agent.id) < 0) return '';
    var enterprise = state.hub && state.hub.enterprise;
    if (!enterprise || !enterprise.available) return '';
    return (enterprise.pools || []).filter(function (pool) {
      return !(agent.id === 'qoder' && pool.id === 'qoder-ide' && pool.usage);
    }).map(function (pool) {
      var needsAuthorization = !pool.usage && pool.status === 'needs-authorization';
      var statusLabel = pool.usage ? '当前登录账号' : (needsAuthorization ? '等待系统授权' : '查询未接通');
      return '<article class="ah-usage-card ah-enterprise-pool"><div class="ah-usage-title"><strong>' + esc(pool.name)
        + '</strong><span>' + statusLabel + '</span></div>'
        + (pool.usage ? quotaBar('月 Credits', pool.usage) : '<p class="ah-enterprise-status">' + esc(pool.reason || '暂未获得额度数据') + '</p>')
        + (needsAuthorization ? '<p class="ah-enterprise-help">若 macOS 弹出证书或私钥访问提示，请选择“允许”后重试。</p>' : '')
        + '<button type="button" class="ms-btn ghost compact" data-ah-action="refresh-enterprise-quota">重新读取额度</button></article>';
    }).join('');
  }

  function renderPrepaidOrSpend(quotaEntry) {
    if (!quotaEntry) return '';
    var parts = [];
    if (quotaEntry.prepaidBalance && quotaEntry.prepaidBalance.available && Array.isArray(quotaEntry.prepaidBalance.entries)) {
      quotaEntry.prepaidBalance.entries.forEach(function (item) {
        var sym = item.currencyCode === 'CNY' ? '¥' : '$';
        parts.push('<span>账户余额 <strong>' + sym + Number(item.total).toFixed(2) + '</strong></span>');
      });
    }
    if (quotaEntry.extraUsage && quotaEntry.extraUsage.enabled) {
      var extraBal = Number(quotaEntry.extraUsage.balance);
      if (quotaEntry.extraUsage.unlimited) {
        parts.push('<span>额外额度 <strong>不限量</strong></span>');
      } else if (Number.isFinite(extraBal) && extraBal > 0) {
        if (quotaEntry.extraUsage.unit === 'credits') {
          parts.push('<span>额外额度 <strong>' + Math.round(extraBal).toLocaleString() + ' Credits</strong></span>');
        } else {
          var esym = quotaEntry.extraUsage.currencyCode === 'CNY' ? '¥' : '$';
          parts.push('<span>额外用量余额 <strong>' + esym + extraBal.toFixed(2) + '</strong></span>');
        }
      }
    }
    if (quotaEntry.apiSpend && Number.isFinite(Number(quotaEntry.apiSpend.tokens)) && quotaEntry.apiSpend.tokens > 0) {
      var spendTxt = fmt(quotaEntry.apiSpend.tokens) + ' tokens';
      if (Number.isFinite(Number(quotaEntry.apiSpend.costUsd))) {
        spendTxt = '$' + Number(quotaEntry.apiSpend.costUsd).toFixed(2) + ' · ' + spendTxt;
      }
      parts.push('<span>本地统计 <strong>' + esc(spendTxt) + '</strong></span>');
    }
    return parts.length ? '<div class="ah-budget-list">' + parts.join('') + '</div>' : '';
  }

  function renderProfileQuota(profile, quotaEntry) {
    var notice = profile.message ? '<div class="ah-account-message">' + esc(profile.message) + '</div>' : '';
    var bars = (profile.quota || []).map(function (item) { return quotaBar(item.label, item.value); }).join('');
    var provider = profile.provider;
    var usage = provider && provider.usage;
    var financials = '';
    if (usage && (Number.isFinite(usage.balance) || Number.isFinite(usage.spent))) {
      financials = '<div class="ah-budget-list">'
        + (Number.isFinite(usage.balance) ? '<span>余额 <strong>¥' + esc(usage.balance.toFixed(2)) + '</strong></span>' : '')
        + (Number.isFinite(usage.spent) ? '<span>累计消费 <strong>¥' + esc(usage.spent.toFixed(2)) + '</strong></span>' : '') + '</div>';
    }
    var unifiedExtras = renderPrepaidOrSpend(quotaEntry);
    if (bars) return notice + bars + financials + unifiedExtras;
    if (financials || unifiedExtras) return notice + financials + unifiedExtras;
    if (provider && (Number.isFinite(provider.dailyLimitUsd) || Number.isFinite(provider.monthlyLimitUsd))) {
      return notice + '<div class="ah-budget-list">'
        + (Number.isFinite(provider.dailyLimitUsd) ? '<span>日预算 <strong>$' + esc(provider.dailyLimitUsd) + '</strong></span>' : '')
        + (Number.isFinite(provider.monthlyLimitUsd) ? '<span>月预算 <strong>$' + esc(provider.monthlyLimitUsd) + '</strong></span>' : '') + '</div>';
    }
    return notice || '<div class="ah-account-message">' + (profile.kind === 'api' ? '用量由 API 服务侧计费' : '暂未读取到额度') + '</div>';
  }

  function renderProfiles(agent) {
    if (!agent.profiles.length) return '<div class="ah-empty">未发现可用运行身份。</div>';
    function card(profile) {
      var managed = profile.switchAction === 'activate-managed';
      var controls = [];
      if (profile.externalApp) controls.push('<button type="button" class="ms-btn ghost compact" data-ah-action="open-enterprise-app" data-app="'
        + esc(profile.externalApp) + '">' + esc(profile.externalLabel || '打开应用') + '</button>');
      if (profile.configureAction) {
        controls.push('<span class="ms-badge green">当前</span><button type="button" class="ms-btn ghost compact" data-ah-action="configure-qoder">配置额度</button>');
      } else if (profile.current) {
        controls.push('<span class="ms-badge green">当前</span>');
      } else if (profile.switchable) {
        var idAttr = profile.switchAction === 'activate-account' ? ' data-account-id="' : ' data-provider-id="';
        controls.push('<button type="button" class="ms-btn ghost compact" data-ah-action="' + esc(profile.switchAction) + '" data-agent-id="' + esc(profile.agentId || 'codex') + '" data-target-name="' + esc(profile.name) + '"'
          + idAttr + esc(profile.id) + '">切换</button>');
      } else {
        controls.push('<span class="ms-badge muted">只读</span>');
      }
      var warmupKey = (profile.warmupTarget || 'account') + ':' + profile.id;
      var warmupIdAttr = profile.warmupTarget === 'provider' ? ' data-provider-id="' : ' data-account-id="';
      if (profile.warmupAction) controls.push('<button type="button" class="ms-btn ghost compact" data-ah-action="warmup-' + esc(profile.warmupTarget || 'account') + '"'
        + warmupIdAttr + esc(profile.id) + '" data-target-name="' + esc(profile.name) + '"' + (state.warmingProfileKey === warmupKey ? ' disabled' : '') + '>'
        + (state.warmingProfileKey === warmupKey ? '暖号中…' : '暖号') + '</button>');
      if (profile.warmupAction) controls.push('<button type="button" class="ms-btn ' + (profile.autoWarmupEnabled ? 'primary' : 'ghost')
        + ' compact" data-ah-action="toggle-auto-warmup"' + warmupIdAttr + esc(profile.id)
        + '" data-target-name="' + esc(profile.name) + '" data-enabled="' + (profile.autoWarmupEnabled ? 'true' : 'false') + '"'
        + (state.updatingAutoProfileKey === warmupKey ? ' disabled' : '') + '>'
        + (state.updatingAutoProfileKey === warmupKey ? '保存中…' : ('自动：' + (profile.autoWarmupEnabled ? '开' : '关'))) + '</button>');
      var control = '<div class="ah-card-controls">' + controls.join('') + '</div>';
      var footMeta = profile.lastWarmupAt
        ? '最近' + (profile.lastWarmupMode === 'automatic' ? '自动' : '') + '暖号 ' + esc(relative(profile.lastWarmupAt))
        : (profile.expiresAt
          ? '订阅至 ' + esc(profile.expiresAt.slice(0, 10))
          : (profile.lastUsedAt ? '最近使用 ' + esc(relative(profile.lastUsedAt)) : ''));
      return '<article class="ah-profile-card' + (managed ? ' ah-managed-profile' : '') + (profile.current ? ' active' : '') + '"><div class="ah-account-top"><div>'
        + '<div class="ah-profile-type">' + esc(profileTypeLabel(profile)) + '</div><div class="ah-account-name">' + esc(profile.name) + '</div>'
        + '<div class="ah-account-meta">' + esc(profile.detail || '') + (profile.secondary ? ' · ' + esc(profile.secondary) : '') + '</div></div>' + control + '</div>'
        + (managed ? '' : renderProfileQuota(profile, profile.current ? agent.quotaEntry : null))
        + (profile.capabilityNote ? '<p class="ah-capability-note">' + esc(profile.capabilityNote) + '</p>' : '')
        + (!managed && footMeta ? '<div class="ah-account-foot"><span>' + footMeta + '</span></div>' : '') + '</article>';
    }
    var managed = agent.profiles.filter(function (profile) { return profile.switchAction === 'activate-managed'; });
    var regular = agent.profiles.filter(function (profile) { return profile.switchAction !== 'activate-managed'; });
    var managedMessage = managed.find(function (profile) { return profile.message; });
    return (agent.note ? '<p class="ah-managed-note">' + esc(agent.note) + '</p>' : '') + '<div class="ah-profile-grid">' + regular.map(card).join('')
      + (managed.length ? '<div class="ah-managed-models"><p class="ah-managed-note">'
        + esc(managedMessage ? managedMessage.message : '集团模型共用月 Credits，额度统一见下方“额度与消耗”。切换仅对新会话生效。')
        + '</p>' + managed.map(card).join('') + '</div>' : '') + '</div>';
  }

  function renderReadingsSparkline(agentId) {
    var seriesMap = state.readings;
    if (!seriesMap || typeof seriesMap !== 'object') return '';
    var prefix = agentId === 'dsh' ? 'deepseek:' : (agentId + ':');
    var keys = Object.keys(seriesMap).filter(function (k) {
      return k.indexOf(prefix) === 0 && Array.isArray(seriesMap[k]) && seriesMap[k].length >= 2;
    });
    if (!keys.length) return '';

    var key = keys.find(function (k) { return k.endsWith(':weekly'); })
      || keys.find(function (k) { return k.endsWith(':session'); })
      || keys[0];
    var points = seriesMap[key];
    var width = 320;
    var height = 56;
    var minT = points[0][0];
    var maxT = points[points.length - 1][0];
    var spanT = Math.max(1, maxT - minT);

    var coords = points.map(function (pt, idx) {
      var x = points.length === 1 ? width / 2 : (((pt[0] - minT) / spanT) * (width - 8)) + 4;
      var pct = Math.max(0, Math.min(100, Number(pt[1]) || 0));
      var y = (height - 6) - ((pct / 100) * (height - 12));
      return x.toFixed(1) + ',' + y.toFixed(1);
    }).join(' ');

    var lastPt = points[points.length - 1];
    var firstDay = new Date(minT * 1000).toLocaleDateString([], { month: 'numeric', day: 'numeric' });
    var lastDay = new Date(maxT * 1000).toLocaleDateString([], { month: 'numeric', day: 'numeric' });
    var seriesName = key.slice(prefix.length);

    return '<article class="ah-usage-card ah-spark-card">'
      + '<div class="ah-usage-title"><strong>14 天趋势</strong><span>' + esc(seriesName) + ' · 最近 ' + Math.round(Number(lastPt[1]) || 0) + '%</span></div>'
      + '<svg class="ah-spark-svg" viewBox="0 0 ' + width + ' ' + height + '" preserveAspectRatio="none" aria-label="14 天余量趋势">'
      + '<polyline fill="none" stroke="var(--workspace-accent, var(--accent-blue))" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="' + esc(coords) + '"/>'
      + '</svg>'
      + '<div class="ah-spark-dates"><span>' + esc(firstDay) + '</span><span>' + esc(lastDay) + '</span></div>'
      + '</article>';
  }

  function renderClaudeStatusLineCard() {
    var sl = state.statusLine;
    if (!sl || !sl.supported) return '';
    var badgeCls = sl.conflict ? 'yellow' : (sl.enabled ? 'green' : 'muted');
    var badgeLabel = sl.conflict ? '已有自定义配置（未覆盖）' : (sl.enabled ? '已开启' : '未启用');
    var actionBtn = sl.conflict
      ? ''
      : ('<button type="button" class="ms-btn ' + (sl.enabled ? 'ghost' : 'primary') + ' compact"'
        + ' data-ah-action="toggle-claude-statusline" data-next-enabled="' + (sl.enabled ? 'false' : 'true') + '"'
        + (state.statusLineBusy ? ' disabled' : '') + '>'
        + (state.statusLineBusy ? '保存中…' : (sl.enabled ? '关闭上报' : '开启 statusLine 上报'))
        + '</button>');
    var cmdText = '';
    if (sl.conflict && sl.existingCommand) {
      if (/\.orca\/agent-hooks\/claude-statusline/i.test(sl.existingCommand)) {
        cmdText = '<p class="ah-enterprise-status">检测到 Orca statusLine Hook（已自动退让保留，不会覆盖）</p>';
      } else {
        var snippet = sl.existingCommand.length > 90 ? (sl.existingCommand.slice(0, 90) + '…') : sl.existingCommand;
        cmdText = '<p class="ah-enterprise-status">当前 command：<code class="mono ah-cmd-snippet">' + esc(snippet) + '</code>（已自动退让保留）</p>';
      }
    } else {
      cmdText = '<p class="ah-enterprise-status">通过 Claude CLI hooks 被动接收实时窗口百分比，无需轮询官方接口。</p>';
    }
    return '<article class="ah-usage-card ah-statusline-card">'
      + '<div class="ah-usage-title"><strong>Claude statusLine 实时上报</strong>'
      + '<span class="ms-badge ' + badgeCls + '">' + esc(badgeLabel) + '</span></div>'
      + cmdText
      + actionBtn + '</article>';
  }

  function renderBucketsCard(agent) {
    var buckets = agent.quotaEntry && Array.isArray(agent.quotaEntry.buckets) ? agent.quotaEntry.buckets : [];
    if (!buckets.length) return '';
    var profile = currentProfile(agent);
    var shownKeys = new Set();
    ((profile && Array.isArray(profile.quota)) ? profile.quota : []).forEach(function (item) {
      if (!item || !item.value) return;
      if (item.value.id) shownKeys.add('id:' + item.value.id);
      var lbl = item.label || item.value.label;
      if (lbl) shownKeys.add('lbl:' + lbl + ':' + (Number(item.value.windowMinutes) || 0));
    });
    var extraBuckets = buckets.filter(function (b) {
      if (!b) return false;
      if (b.id && shownKeys.has('id:' + b.id)) return false;
      var lbl = b.label || b.id;
      if (lbl && shownKeys.has('lbl:' + lbl + ':' + (Number(b.windowMinutes) || 0))) return false;
      return true;
    });
    if (!extraBuckets.length) return '';
    return '<article class="ah-usage-card ah-buckets-card">'
      + '<div class="ah-usage-title"><strong>更多配额</strong><span>' + extraBuckets.length + ' 项</span></div>'
      + extraBuckets.map(function (b) { return quotaBar(b.label || b.id, b); }).join('')
      + '</article>';
  }

  function renderUsage(agent) {
    var profile = currentProfile(agent);
    var sharedQuota = profile && profile.enterprise && state.hub && state.hub.enterprise
      && state.hub.enterprise.available && (state.hub.enterprise.pools || []).some(function (pool) { return pool.id === 'enterprise'; });
    var quota = profile ? renderProfileQuota(profile, agent.quotaEntry) : '<div class="ah-account-message">当前运行身份未识别</div>';
    var models = Object.entries(agent.modelUsage || {}).map(function (entry) {
      var usage = entry[1];
      var cache = Number(usage.cachedInputTokens || 0) + Number(usage.cacheReadInputTokens || 0) + Number(usage.cacheCreationInputTokens || 0);
      // Codex input includes cached tokens; Claude/Qoder report them separately.
      var input = Math.max(0, Number(usage.inputTokens || 0) - Number(usage.cachedInputTokens || 0));
      var output = Number(usage.outputTokens || 0);
      var total = usage.totalTokens == null ? input + output + cache : Number(usage.totalTokens);
      return { name: entry[0], input: input, output: output, cache: cache, total: total };
    }).sort(function (a, b) { return b.total - a.total; });
    var details = models.length ? '<div class="ah-model-usage"><table role="table"><caption>模型用量 · ' + esc(agent.usageScope || '本地历史会话')
      + '</caption><thead><tr role="row"><th scope="col">模型</th><th scope="col">非缓存输入</th><th scope="col">输出</th><th scope="col">缓存</th><th scope="col">总 Tokens</th></tr></thead><tbody role="rowgroup">'
      + models.map(function (model) {
        return '<tr role="row"><th role="rowheader" scope="row">' + esc(model.name) + '</th>'
          + '<td role="cell" data-label="非缓存输入">' + fmt(model.input) + '</td><td role="cell" data-label="输出">' + fmt(model.output)
          + '</td><td role="cell" data-label="缓存">' + fmt(model.cache) + '</td><td role="cell" data-label="总 Tokens">' + fmt(model.total) + '</td></tr>';
      }).join('') + '</tbody></table></div>' : '<div class="ah-account-message">本地日志尚未记录 Token 明细</div>';
    return '<div class="ah-usage-grid">' + (sharedQuota ? '' : '<article class="ah-usage-card"><div class="ah-usage-title"><strong>' + (agent.id === 'qoder' && profile && !profile.configureAction ? 'Qoder 月额度' : '额度') + '</strong></div>' + quota + '</article>')
      + '<article class="ah-usage-card"><div class="ah-usage-title"><strong>本地消耗</strong>' + (agent.usageScope ? '<span>' + esc(agent.usageScope) + '</span>' : '') + '</div><div class="ah-consumption">'
      + agent.consumption.map(function (item) { return '<div><strong>' + esc(item.value) + '</strong><span>' + esc(item.label) + '</span></div>'; }).join('')
      + '</div></article>'
      + renderBucketsCard(agent)
      + renderReadingsSparkline(agent.id)
      + (agent.id === 'claude' ? renderClaudeStatusLineCard() : '')
      + renderEnterprisePools(agent)
      + '</div>' + details;
  }

  function renderSessions(agent) {
    var events = (state.hub && state.hub.profileEvents || []).filter(function (event) { return event.agent === agent.id; });
    var rows = (agent.sessions || []).map(function (session) {
      var path = session.project_path || '未知工作区';
      var tokens = session.tokens || (Number(session.input_tokens || 0) + Number(session.output_tokens || 0));
      var startedAt = Date.parse(session.start_time || '');
      var event = Number.isFinite(startedAt) ? events.filter(function (candidate) {
        var switchedAt = Date.parse(candidate.switchedAt || '');
        return Number.isFinite(switchedAt) && switchedAt <= startedAt;
      }).sort(function (a, b) { return Date.parse(b.switchedAt) - Date.parse(a.switchedAt); })[0] : null;
      return {
        path: path, name: path.split('/').filter(Boolean).pop() || path,
        at: session.updated_at || session.start_time,
        detail: tokens ? fmt(tokens) + ' tokens' : (session.duration_minutes || 0) + ' 分钟',
        model: session.model || '模型未记录',
        profile: session.profile_name || (event && event.profileName) || '运行身份未记录',
      };
    }).sort(function (a, b) { return Date.parse(b.at || '') - Date.parse(a.at || ''); });
    if (!rows.length) {
      return '<div class="ah-empty">暂无本地会话记录。</div>';
    }
    return '<div class="ah-activity-list">' + rows.slice(0, 8).map(function (item) {
      return '<div class="ah-activity-row"><div><strong>' + esc(item.name) + '</strong><small title="' + esc(item.path) + '">' + esc(item.path) + '</small></div>'
        + '<span>' + esc(item.model) + '</span><span class="ah-session-profile">' + esc(item.profile) + '</span><span>' + esc(item.detail) + '</span><time>' + esc(relative(item.at)) + '</time></div>';
    }).join('') + '</div>';
  }

  function renderKeyModal() {
    if (!state.keyModalOpen) return '';
    var credList = state.credentials || {};
    var manualProviders = [
      { id: 'deepseek', label: 'DeepSeek', sites: [] },
      { id: 'zcode', label: 'ZCode (GLM)', sites: [{ id: 'cn', label: '国内站 (bigmodel.cn)' }, { id: 'intl', label: '国际站 (z.ai)' }] },
      { id: 'minimax', label: 'MiniMax', sites: [{ id: 'cn', label: '国内站 (minimaxi.com)' }, { id: 'global', label: '国际站 (minimax.io)' }] },
      { id: 'opencode-go', label: 'OpenCode Go', sites: [] },
    ];
    return '<div class="ah-key-panel ms-card" role="region" aria-label="手动密钥配置">'
      + '<div class="ah-usage-title"><strong>手动密钥 / 站点配置</strong>'
      + '<button type="button" class="ms-btn ghost compact" data-ah-action="close-key-modal">关闭</button></div>'
      + '<div class="ah-key-grid">'
      + manualProviders.map(function (p) {
        var cur = credList[p.id] || {};
        var siteSelect = p.sites.length
          ? '<select class="ah-key-site" data-key-site="' + p.id + '" aria-label="' + esc(p.label) + ' 站点">'
            + p.sites.map(function (s) {
              return '<option value="' + s.id + '"' + (cur.site === s.id ? ' selected' : '') + '>' + esc(s.label) + '</option>';
            }).join('') + '</select>'
          : '';
        return '<div class="ah-key-item" data-key-provider="' + p.id + '">'
          + '<div class="ah-key-head"><strong>' + esc(p.label) + '</strong>'
          + '<span class="ms-badge ' + (cur.configured ? 'green' : 'muted') + '">'
          + (cur.configured ? ('已配置 ' + esc(cur.keyHint || '')) : '未配置') + '</span></div>'
          + '<div class="ah-key-inputs">'
          + siteSelect
          + '<input type="password" class="ah-key-input" data-key-input="' + p.id + '" placeholder="输入新密钥（仅存本机 0600 文件）">'
          + '<button type="button" class="ms-btn primary compact" data-ah-action="save-key" data-provider-id="' + p.id + '"' + (state.keySaving ? ' disabled' : '') + '>保存</button>'
          + (cur.configured ? '<button type="button" class="ms-btn ghost compact" data-ah-action="delete-key" data-provider-id="' + p.id + '"' + (state.keySaving ? ' disabled' : '') + '>清除</button>' : '')
          + '</div></div>';
      }).join('')
      + '</div></div>';
  }

  function selectedAgent(agents) {
    return agents.find(function (agent) { return agent.id === state.selectedAgent; }) || agents[0];
  }

  function paint() {
    if (!root || !root.isConnected) return;
    if (!state.hub && !state.quota && state.loading) {
      root.innerHTML = '<div class="ah-loading">正在汇总 Agent、运行身份与用量…</div>';
      return;
    }
    var agents = normalizeAgents();
    if (!agents.length) {
      root.innerHTML = '<div class="ah-empty">当前未启用任何 Agent 数据源，可在“工作区设置”中开启。</div>';
      return;
    }
    var agent = selectedAgent(agents);
    var prefs = uiPrefs();
    var error = state.error ? '<div class="ah-error">部分数据刷新失败：' + esc(state.error) + '</div>' : '';
    var modes = [
      ['always', '常驻'],
      ['warn-only', '仅预警'],
      ['off', '隐藏'],
    ];

    root.innerHTML = '<div class="ah-actions">'
      + '<div class="ah-controls-left">'
      + '<div class="ah-seg" role="group" aria-label="百分比显示">'
      + '<button type="button" class="ms-btn compact' + (prefs.metric === 'used' ? ' primary' : ' ghost') + '" data-ah-action="set-metric" data-metric="used">已用</button>'
      + '<button type="button" class="ms-btn compact' + (prefs.metric === 'remaining' ? ' primary' : ' ghost') + '" data-ah-action="set-metric" data-metric="remaining">剩余</button>'
      + '</div>'
      + '<div class="ah-seg" role="group" aria-label="顶栏显示模式">'
      + modes.map(function (m) {
        return '<button type="button" class="ms-btn compact' + (prefs.mode === m[0] ? ' primary' : ' ghost') + '" data-ah-action="set-mode" data-mode="' + m[0] + '">' + m[1] + '</button>';
      }).join('')
      + '</div>'
      + '</div>'
      + '<div class="ah-controls-right">'
      + '<button type="button" class="ms-btn ghost compact" data-ah-action="open-key-modal">密钥配置</button>'
      + '<button type="button" class="ms-btn ghost compact" data-ah-action="refresh">刷新</button>'
      + '</div></div>'
      + renderKeyModal()
      + error + renderAgentCards(agents) + renderCurrentProfile(agent)
      + '<section><div class="section-head"><h3>' + esc(agent.name) + ' 运行身份</h3></div>' + renderProfiles(agent) + '</section>'
      + '<section><div class="section-head"><h3>额度与消耗</h3></div>' + renderUsage(agent) + '</section>'
      + '<section><div class="section-head"><h3>' + esc(agent.name) + ' 会话</h3></div>' + renderSessions(agent) + '</section>';
  }

  function unwrapData(resp) {
    if (!resp || typeof resp !== 'object') return null;
    if (resp.success === false) return null;
    return resp.data && typeof resp.data === 'object' ? resp.data : resp;
  }

  function load() {
    var seq = mountSeq;
    var token = ++loadToken;
    var reqServerId = currentServerId();
    state.loading = true;
    state.error = null;
    paint();

    var prefs = uiPrefs();
    var query = [];
    if (!prefs.showClaude) query.push('claude=0');
    if (!prefs.showCodex) query.push('codex=0');

    var summaryPromise = machineApi.get('/api/agent-quota/summary').then(function (resp) {
      if (seq !== mountSeq || token !== loadToken || reqServerId !== currentServerId()) return resp;
      var qPayload = unwrapData(resp);
      if (qPayload && qPayload.providers) {
        state.quota = qPayload;
        if (window.AgentQuotaTelemetry && typeof window.AgentQuotaTelemetry.setSnapshot === 'function') {
          window.AgentQuotaTelemetry.setSnapshot(reqServerId, qPayload);
        }
        if (!state.hub) paint();
      }
      return resp;
    });

    return Promise.allSettled([
      machineApi.get('/api/agent-hub' + (query.length ? '?' + query.join('&') : '')),
      prefs.showClaude ? machineApi.get('/api/claude-usage') : Promise.resolve({}),
      prefs.showCodex ? machineApi.get('/api/codex-usage') : Promise.resolve({}),
      summaryPromise,
      machineApi.get('/api/agent-quota/readings?days=14'),
      machineApi.get('/api/agent-quota/credentials'),
      machineApi.get('/api/agent-quota/claude-statusline'),
    ]).then(function (results) {
      if (seq !== mountSeq || token !== loadToken || reqServerId !== currentServerId()) return;
      state.loading = false;
      lastLoadedAt = Date.now();
      if (results[0].status === 'fulfilled') state.hub = results[0].value;
      if (results[1].status === 'fulfilled') state.claude = results[1].value;
      if (results[2].status === 'fulfilled') state.codex = results[2].value;

      var qPayload = results[3].status === 'fulfilled' ? unwrapData(results[3].value) : null;
      if (qPayload && qPayload.providers) {
        state.quota = qPayload;
        if (window.AgentQuotaTelemetry && typeof window.AgentQuotaTelemetry.setSnapshot === 'function') {
          window.AgentQuotaTelemetry.setSnapshot(reqServerId, qPayload);
        }
      }
      var rPayload = results[4].status === 'fulfilled' ? unwrapData(results[4].value) : null;
      if (rPayload && rPayload.series) state.readings = rPayload.series;
      var cPayload = results[5].status === 'fulfilled' ? unwrapData(results[5].value) : null;
      if (cPayload && cPayload.providers) state.credentials = cPayload.providers;
      var sPayload = results[6].status === 'fulfilled' ? unwrapData(results[6].value) : null;
      if (sPayload && 'supported' in sPayload) state.statusLine = sPayload;

      // Only the 3 primary endpoints trigger the panel-level error banner if rejected
      var failed = results.slice(0, 3).find(function (result) {
        if (result.status !== 'rejected') return false;
        var message = String(result.reason && result.reason.message || '');
        return message !== 'loading' && message !== 'not_configured';
      });
      state.error = failed ? (failed.reason.message || '数据源暂时不可用') : null;
      paint();
    });
  }

  function onClick(event) {
    var agentButton = event.target.closest('[data-agent-id]');
    if (agentButton && !agentButton.dataset.ahAction) {
      state.selectedAgent = agentButton.dataset.agentId;
      paint();
      return;
    }
    var button = event.target.closest('[data-ah-action]');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    var action = button.dataset.ahAction;
    if (action === 'set-metric') {
      updateUiPref({ agentQuotaMetric: button.dataset.metric });
      return;
    }
    if (action === 'set-mode') {
      updateUiPref({ agentQuotaMode: button.dataset.mode });
      return;
    }
    if (action === 'open-key-modal') {
      state.keyModalOpen = !state.keyModalOpen;
      paint();
      return;
    }
    if (action === 'close-key-modal') {
      state.keyModalOpen = false;
      paint();
      return;
    }
    if (action === 'save-key') {
      var kp = button.dataset.providerId;
      var input = root.querySelector('[data-key-input="' + kp + '"]');
      var siteSel = root.querySelector('[data-key-site="' + kp + '"]');
      var apiKey = input ? input.value.trim() : '';
      if (!apiKey) {
        window.AppShell.toast('请输入密钥');
        return;
      }
      var body = { apiKey: apiKey };
      if (siteSel && siteSel.value) body.site = siteSel.value;
      state.keySaving = true;
      paint();
      machineApi.post('/api/agent-quota/credentials/' + encodeURIComponent(kp), body)
        .then(function () {
          window.AppShell.toast('凭据已保存');
          return machineApi.post('/api/agent-quota/refresh', { provider: kp }).catch(function () {});
        })
        .then(function () { state.keySaving = false; return load(); })
        .catch(function (err) {
          state.keySaving = false;
          paint();
          window.AppShell.toast((err && err.message) || '保存失败');
        });
      return;
    }
    if (action === 'delete-key') {
      var dp = button.dataset.providerId;
      state.keySaving = true;
      paint();
      var delFn = window.Api && typeof window.Api.delete === 'function'
        ? window.Api.delete(window.Api.activeUrl('/api/agent-quota/credentials/' + encodeURIComponent(dp)))
        : fetch(window.Api.activeUrl('/api/agent-quota/credentials/' + encodeURIComponent(dp)), { method: 'DELETE' }).then(function (r) { return r.json(); });
      Promise.resolve(delFn)
        .then(function () {
          window.AppShell.toast('已清除凭据');
          return machineApi.post('/api/agent-quota/refresh', { provider: dp }).catch(function () {});
        })
        .then(function () { state.keySaving = false; return load(); })
        .catch(function (err) {
          state.keySaving = false;
          paint();
          window.AppShell.toast((err && err.message) || '清除失败');
        });
      return;
    }
    if (action === 'toggle-claude-statusline') {
      var nextEnabled = button.dataset.nextEnabled === 'true';
      state.statusLineBusy = true;
      paint();
      machineApi.post('/api/agent-quota/claude-statusline', { enabled: nextEnabled })
        .then(function () {
          window.AppShell.toast(nextEnabled ? '已开启 Claude statusLine 实时上报' : '已关闭 Claude statusLine 上报');
          state.statusLineBusy = false;
          return load();
        })
        .catch(function (err) {
          state.statusLineBusy = false;
          window.AppShell.toast((err && err.message) || '配置失败');
          return load();
        });
      return;
    }
    if (action === 'refresh') {
      machineApi.post('/api/agent-quota/refresh', {}).catch(function () {}).finally(function () {
        load();
      });
      return;
    }
    if (action === 'open-enterprise-app') {
      button.disabled = true;
      machineApi.post('/api/agent-hub/enterprise/apps/' + encodeURIComponent(button.dataset.app) + '/open')
        .then(function () { window.AppShell.toast('已打开应用，请在应用内查看额度或切换模型'); })
        .catch(function (error) { window.AppShell.toast(error.message || '无法打开应用'); })
        .finally(function () { button.disabled = false; });
      return;
    }
    if (action === 'refresh-enterprise-quota') {
      button.disabled = true;
      var refreshLabel = button.textContent;
      button.textContent = '正在读取…';
      machineApi.post('/api/agent-hub/enterprise/quota/refresh').then(function (result) {
        var alilang = result && result.alilang;
        if (alilang && alilang.status !== 'available' && alilang.reason) window.AppShell.toast(alilang.reason);
        return load();
      })
        .catch(function (error) { window.AppShell.toast(error.message || '额度读取失败'); })
        .finally(function () { button.disabled = false; button.textContent = refreshLabel; });
      return;
    }
    if (action === 'configure-qoder') {
      var prompt = window.showPrompt ? window.showPrompt({
        title: '配置 Qoder 网页会话 Cookie',
        placeholder: '从 qoder.com 请求中复制完整 Cookie 请求头',
        type: 'password',
        confirmText: '保存并读取额度',
      }) : Promise.resolve(window.prompt('Qoder Cookie'));
      prompt.then(function (cookieHeader) {
        if (!cookieHeader) return;
        button.disabled = true;
        return machineApi.post('/api/agent-hub/qoder/session', { cookieHeader: cookieHeader, site: 'international' })
          .then(function () { window.AppShell.toast('Qoder 额度配置已保存'); return load(); })
          .catch(function (error) { button.disabled = false; window.AppShell.toast(error.message || '配置失败'); });
      });
      return;
    }
    if (action === 'warmup-account' || action === 'warmup-provider') {
      var warmupProvider = action === 'warmup-provider';
      var warmupProfileId = warmupProvider ? button.dataset.providerId : button.dataset.accountId;
      var warmupKey = (warmupProvider ? 'provider:' : 'account:') + warmupProfileId;
      var warmupName = button.dataset.targetName || '这个账号';
      var confirmWarmup = window.showConfirm ? window.showConfirm({
        title: '暖号 ' + warmupName,
        message: warmupProvider
          ? '这会向智谱发送一次最小模型请求，并消耗 Coding Plan 的 5 小时与周订阅额度。暖号不会切换当前 Provider，是否继续？'
          : '这会向 OpenAI 发送一次最小模型请求，并消耗该账号的周额度。暖号不会切换当前账号，是否继续？',
        confirmText: '暖号',
      }) : Promise.resolve(window.confirm('暖号会消耗周额度，是否继续？'));
      confirmWarmup.then(function (yes) {
        if (!yes) return;
        state.warmingProfileKey = warmupKey;
        paint();
        var endpoint = warmupProvider ? '/api/agent-hub/providers/' : '/api/agent-hub/codex-switcher/';
        return machineApi.post(endpoint + encodeURIComponent(warmupProfileId) + '/warmup')
          .then(function () {
            window.AppShell.toast('已完成 ' + warmupName + ' 的暖号请求');
            state.warmingProfileKey = null;
            return load();
          })
          .catch(function (error) {
            state.warmingProfileKey = null;
            paint();
            window.AppShell.toast(error.message || '暖号失败');
          });
      });
      return;
    }
    if (action === 'toggle-auto-warmup') {
      var autoProvider = Boolean(button.dataset.providerId);
      var autoProfileId = autoProvider ? button.dataset.providerId : button.dataset.accountId;
      var autoKey = (autoProvider ? 'provider:' : 'account:') + autoProfileId;
      var autoName = button.dataset.targetName || '这个账号';
      var enableAuto = button.dataset.enabled !== 'true';
      var saveAuto = function () {
        state.updatingAutoProfileKey = autoKey;
        paint();
        var endpoint = autoProvider ? '/api/agent-hub/providers/' : '/api/agent-hub/codex-switcher/';
        return machineApi.post(endpoint + encodeURIComponent(autoProfileId) + '/auto-warmup', { enabled: enableAuto })
          .then(function () {
            window.AppShell.toast(autoName + '自动暖号已' + (enableAuto ? '开启' : '关闭'));
            state.updatingAutoProfileKey = null;
            return load();
          })
          .catch(function (error) {
            state.updatingAutoProfileKey = null;
            paint();
            window.AppShell.toast(error.message || '自动暖号配置失败');
          });
      };
      if (!enableAuto) {
        saveAuto();
        return;
      }
      var confirmAuto = window.showConfirm ? window.showConfirm({
        title: '开启自动暖号',
        message: autoProvider
          ? '服务会在智谱新的 5 小时订阅窗口开始时，为“' + autoName + '”发送一次最小请求，并在周额度接近耗尽时停止。页面关闭后仍会运行。'
          : '服务会在新的周额度窗口开始后自动为“' + autoName + '”发送一次最小请求。即使页面关闭，只要本机面板服务运行就会执行，并消耗周额度。',
        confirmText: '开启',
      }) : Promise.resolve(window.confirm('自动暖号会消耗周额度，是否开启？'));
      confirmAuto.then(function (yes) { if (yes) return saveAuto(); });
      return;
    }
    if (action === 'activate-account' || action === 'activate-provider' || action === 'activate-managed' || action === 'activate-dsh') {
      var isAccount = action === 'activate-account';
      var agentId = isAccount ? 'codex' : (button.dataset.agentId || 'codex');
      var agentName = agentId === 'dsh' ? 'dsh-tui' : agentId === 'claude' ? 'Claude' : 'Codex';
      var targetName = button.dataset.targetName || '这个运行身份';
      var proceed = window.showConfirm ? window.showConfirm({
        title: '切换 ' + agentName + ' 运行身份',
        message: '切换到“' + targetName + '”。新启动的 ' + agentName + ' 会话将使用它；正在运行的会话不会改变。',
        confirmText: '切换',
      }) : Promise.resolve(window.confirm('切换 Codex 运行身份？'));
      proceed.then(function (yes) {
        if (!yes) return;
        button.disabled = true;
        var endpoint = action === 'activate-dsh' ? '/api/agent-hub/dsh/models/activate' : action === 'activate-managed'
          ? '/api/agent-hub/enterprise/models/' + encodeURIComponent(button.dataset.providerId) + '/activate'
          : isAccount
          ? '/api/agent-hub/codex-switcher/' + encodeURIComponent(button.dataset.accountId) + '/activate'
          : '/api/agent-hub/providers/' + encodeURIComponent(button.dataset.providerId) + '/activate';
        return machineApi.post(endpoint, action === 'activate-dsh' ? JSON.parse(button.dataset.providerId) : isAccount ? undefined : { agent: agentId })
          .then(function () { window.AppShell.toast('已切换到 ' + targetName + '，新会话生效'); return load(); })
          .catch(function (error) { button.disabled = false; window.AppShell.toast(error.message || '切换失败'); });
      });
    }
  }

  function onVisibilityChange() {
    if (isDocumentHidden()) return;
    if (!root || !root.isConnected) return;
    if (Date.now() - lastLoadedAt >= POLL_MS) load();
  }

  function resetServerScopedState() {
    state.hub = null;
    state.claude = null;
    state.codex = null;
    state.quota = null;
    state.readings = null;
    state.credentials = null;
    state.statusLine = null;
    state.error = null;
    state.loading = false;
    state.keyModalOpen = false;
  }

  function start() {
    stop();
    mountSeq += 1;
    root = document.getElementById('agent-hub');
    if (!root) return;
    var activeServer = currentServerId();
    if (state.serverId !== null && state.serverId !== activeServer) {
      resetServerScopedState();
    }
    state.serverId = activeServer;
    root.addEventListener('click', onClick);
    if (!visibilityBound && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      visibilityBound = true;
    }
    load();
    timer = setInterval(function () {
      if (!isDocumentHidden()) load();
    }, POLL_MS);
  }

  function stop() {
    mountSeq += 1;
    if (timer) clearInterval(timer);
    timer = null;
    if (root) root.removeEventListener('click', onClick);
    root = null;
    if (visibilityBound && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      visibilityBound = false;
    }
  }

  return { renderSkeleton: renderSkeleton, start: start, stop: stop, _state: state, _normalizeAgents: normalizeAgents };
})();
