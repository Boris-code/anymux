// Settings section: "手机与漫游" — progressive 4-step setup wizard.
// Follows project UI principles: zero slogans, zero filler subtitles, layout carries meaning.
(function (global) {
  'use strict';

  var state = {
    status: null,
    checks: null,
    loading: false,
    busyAction: '',
    expandedStep: null,
    caPlatform: 'android',
    accessMode: 'android',
    qrMode: 'android',
    exportResult: null,
    error: '',
  };

  function esc(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg) {
    if (global.AppShell && typeof global.AppShell.toast === 'function') {
      global.AppShell.toast(msg);
    }
  }

  function copyText(text, label) {
    if (!text) return;
    if (global.navigator && global.navigator.clipboard && typeof global.navigator.clipboard.writeText === 'function') {
      global.navigator.clipboard.writeText(text)
        .then(function () { toast((label || '内容') + '已复制'); })
        .catch(function () { toast('复制失败，请手动选择文本'); });
      return;
    }
    toast('当前环境不支持一键复制，请手动选择文本');
  }

  function formatTime(ts) {
    if (!ts) return '尚未同步';
    try {
      return new Date(ts).toLocaleString('zh-CN', { hour12: false });
    } catch (_e) {
      return String(ts);
    }
  }

  function stepDone(status) {
    if (!status) return { 1: false, 2: false, 3: false, 4: false };
    var ipAllowed = !status.network || status.network.primaryIpAllowed !== false;
    var step1 = Boolean(status.listen && status.listen.lanEnabled && status.listen.tlsEnabled && status.ca && status.ca.exists && status.ca.leafValidForIp && ipAllowed);
    var step2 = Boolean(status.duckdns && status.duckdns.enabled && status.duckdns.domain && status.duckdns.hasToken);
    var step3 = Boolean(status.pairingUri || (status.relay && status.relay.pagesUrl));
    var step4 = Boolean(state.checks && Array.isArray(state.checks.items) && state.checks.items.every(function (i) { return i.status === 'pass' || i.status === 'skip'; }));
    return { 1: step1, 2: step2, 3: step3, 4: step4 };
  }

  function defaultExpandedStep(status) {
    var done = stepDone(status);
    if (!done[1]) return 1;
    if (!done[3]) return 3;
    return 4;
  }

  function caInstallGuide(platform) {
    if (platform === 'ios') {
      return '<ol class="roam-guide-list">'
        + '<li>用 Safari 下载 <code>anymux-ca.crt</code>，前往「设置 → 已下载描述文件」安装</li>'
        + '<li>前往「设置 → 通用 → 关于本机 → 证书信任设置」开启完全信任</li>'
        + '</ol>';
    }
    if (platform === 'macos') {
      return '<ol class="roam-guide-list">'
        + '<li>双击 <code>anymux-ca.crt</code> 导入钥匙串访问（登录或系统）</li>'
        + '<li>展开证书「信任」设为「始终信任」</li>'
        + '</ol>';
    }
    return '<ol class="roam-guide-list">'
      + '<li>若使用本机编译的 Anymux APK，证书已自动内置；独立安装或浏览器访问请下载 <code>anymux-ca.crt</code></li>'
      + '<li>手机「设置 → 安全 → 加密与凭据 → 安装 CA 证书」选择该文件</li>'
      + '</ol>';
  }

  function badgeHtml(kind, text) {
    var cls = kind === 'pass' ? 'green' : kind === 'warn' ? 'yellow' : kind === 'fail' ? 'red' : 'muted';
    return '<span class="ms-badge ' + cls + '">' + esc(text) + '</span>';
  }

  function renderStatusStrip(status) {
    var listenText = status.listen.lanEnabled
      ? (status.network.primaryIp ? status.network.primaryIp + ':' + status.listen.port : '0.0.0.0:' + status.listen.port)
      : '仅本机 (' + status.listen.host + ')';
    var listenBadge = status.listen.lanEnabled && status.listen.tlsEnabled
      ? (status.network && status.network.primaryIpAllowed === false ? badgeHtml('warn', '需放行网段') : badgeHtml('pass', 'HTTPS'))
      : status.listen.lanEnabled
        ? badgeHtml('warn', 'HTTP')
        : badgeHtml('fail', '未开放');

    var certText = !status.ca.exists ? '未生成' : (status.ca.leafValidForIp ? '已覆盖当前 IP' : '需要更新');
    var certBadge = status.ca.exists && status.ca.leafValidForIp
      ? badgeHtml('pass', '就绪')
      : status.ca.exists ? badgeHtml('warn', '待续签') : badgeHtml('fail', '缺失');

    var dnsText = status.duckdns.enabled && status.duckdns.fqdn ? status.duckdns.fqdn : '未配置（可选）';
    var dnsBadge = status.duckdns.enabled && status.duckdns.domain && status.duckdns.hasToken
      ? badgeHtml('pass', status.duckdns.autoSyncRunning ? '自动同步' : '已配置')
      : badgeHtml('muted', '可选');

    var entryText = status.relay.pagesUrl ? 'App + 浏览器跳转页' : 'Android 内置离线页';
    var entryBadge = status.pairingUri ? badgeHtml('pass', '可扫码') : badgeHtml('muted', '待就绪');

    return '<div class="roam-kpi-grid">'
      + '<div class="ms-card roam-kpi"><span class="roam-kpi-label">局域网访问</span><div class="roam-actions"><span class="roam-kpi-value">' + esc(listenText) + '</span>' + listenBadge + '</div></div>'
      + '<div class="ms-card roam-kpi"><span class="roam-kpi-label">HTTPS 证书</span><div class="roam-actions"><span class="roam-kpi-value">' + esc(certText) + '</span>' + certBadge + '</div></div>'
      + '<div class="ms-card roam-kpi"><span class="roam-kpi-label">动态域名</span><div class="roam-actions"><span class="roam-kpi-value">' + esc(dnsText) + '</span>' + dnsBadge + '</div></div>'
      + '<div class="ms-card roam-kpi"><span class="roam-kpi-label">接入入口</span><div class="roam-actions"><span class="roam-kpi-value">' + esc(entryText) + '</span>' + entryBadge + '</div></div>'
      + '</div>';
  }

  function renderAllowlistBanner(status) {
    var net = status && status.network;
    if (!net || net.primaryIpAllowed !== false || !Array.isArray(net.suggestedCidrs) || !net.suggestedCidrs.length) {
      return '';
    }
    var cidr8 = '';
    var cidr16 = '';
    var others = [];
    net.suggestedCidrs.forEach(function (cidr) {
      if (!cidr8 && /\/8$/.test(cidr)) cidr8 = cidr;
      else if (!cidr16 && /\/16$/.test(cidr)) cidr16 = cidr;
      else others.push(cidr);
    });
    var ordered = [];
    if (cidr8) ordered.push({ cidr: cidr8, label: '放行 ' + cidr8 + '（整个企业网段）', primary: true });
    if (cidr16) ordered.push({ cidr: cidr16, label: '放行 ' + cidr16, primary: !cidr8 });
    others.forEach(function (cidr) {
      ordered.push({ cidr: cidr, label: '放行 ' + cidr, primary: ordered.length === 0 });
    });
    var busy = state.busyAction === 'allow-cidr';
    return '<div class="roam-banner roam-banner-alert" role="alert" data-roam-cidr-banner="1">'
      + '<div class="roam-banner-text">当前局域网地址 <code>' + esc(net.primaryIp) + '</code> 不在默认私有网段（RFC 1918 / 100.64/10）内，手机跳转页与 Android 客户端会拒绝连接。点击下方按钮一键放行并更新配对码：</div>'
      + '<div class="roam-actions">'
      + ordered.map(function (btn) {
        return '<button type="button" class="ms-btn' + (btn.primary ? ' primary' : '') + '" data-roam-action="allow-cidr" data-roam-cidr="' + esc(btn.cidr) + '"' + (busy ? ' disabled' : '') + '>'
          + esc(btn.label) + '</button>';
      }).join('')
      + '</div></div>';
  }

  function renderStepCard(num, title, done, summary, optionalLabel, bodyHtml) {
    var open = state.expandedStep === num;
    var badge = done
      ? badgeHtml('pass', '已完成')
      : (optionalLabel ? badgeHtml('muted', optionalLabel) : badgeHtml('warn', '待配置'));
    return '<section class="ms-card roam-step' + (done ? ' is-done' : '') + '" data-roam-step="' + num + '">'
      + '<button type="button" class="roam-step-head" data-roam-toggle="' + num + '" aria-expanded="' + (open ? 'true' : 'false') + '">'
      + '<span class="roam-step-lead">'
      + '<span class="roam-step-num" aria-hidden="true">' + (done ? '✓' : num) + '</span>'
      + '<span class="roam-step-title">' + esc(title) + '</span>'
      + (summary && !open ? '<span class="roam-step-summary">' + esc(summary) + '</span>' : '')
      + '</span>'
      + '<span class="roam-step-tail">' + badge + '<span class="roam-step-summary">' + (open ? '收起' : (done ? '修改' : '展开')) + '</span></span>'
      + '</button>'
      + '<div class="roam-step-body"' + (open ? '' : ' hidden') + '>' + bodyHtml + '</div>'
      + '</section>';
  }

  function renderStep1Body(status) {
    var parts = [];
    if (!status.listen.lanEnabled) {
      parts.push(
        '<div class="roam-banner">当前仅监听 <code>' + esc(status.listen.host) + '</code>。'
        + (status.runtimeMode === 'managed-desktop'
          ? '请先在 Anymux 桌面客户端「基础设置」开启“允许局域网设备连接”并重启面板。'
          : '请将服务监听改为 <code>HOST=0.0.0.0</code> 并启用 <code>TLS_AUTO=1</code> 后重启服务。')
        + '</div>',
      );
    } else if (!status.listen.tlsEnabled) {
      parts.push(
        '<div class="roam-banner">当前以明文 HTTP 运行。生成本地 CA 证书后需启用 TLS（<code>TLS_CERT</code>/<code>TLS_KEY</code>）重启面板生效。</div>',
      );
    }

    parts.push(
      '<div class="detail-list">'
      + '<div class="detail-row"><span>局域网地址</span><code>' + esc(status.network.directUrl || '未检测到局域网 IP') + '</code></div>'
      + '<div class="detail-row"><span>叶证书状态</span><span>' + esc(status.ca.leafValidForIp ? '已覆盖当前 IP' : '未覆盖或未启用') + (status.ca.leafExpiresAt ? ' · 到期 ' + esc(status.ca.leafExpiresAt.slice(0, 10)) : '') + '</span></div>'
      + (status.ca.fingerprint
        ? '<div class="detail-row"><span>CA SHA-256 指纹</span><code class="roam-fp">' + esc(status.ca.fingerprint) + '</code></div>'
        : '')
      + '</div>',
    );

    parts.push(
      '<div class="roam-actions">'
      + '<button type="button" class="ms-btn primary" data-roam-action="ensure-ca"' + (state.busyAction === 'ensure-ca' ? ' disabled' : '') + '>'
      + (state.busyAction === 'ensure-ca' ? '正在生成…' : (status.ca.exists ? '续签并热重载证书' : '生成并应用证书')) + '</button>'
      + (status.ca.exists
        ? '<button type="button" class="ms-btn" data-roam-action="download-ca">下载 ca.crt</button>'
        + '<button type="button" class="ms-btn" data-roam-action="copy-fp">复制指纹</button>'
        : '')
      + '</div>',
    );

    if (status.ca.exists) {
      parts.push(
        '<div class="appearance-segmented" role="tablist" aria-label="证书安装平台">'
        + ['android', 'ios', 'macos'].map(function (p) {
          var labels = { android: 'Android', ios: 'iOS', macos: 'macOS' };
          var active = state.caPlatform === p;
          return '<button type="button" class="appearance-seg-btn' + (active ? ' active' : '') + '" data-roam-platform="' + p + '" aria-pressed="' + (active ? 'true' : 'false') + '">' + labels[p] + '</button>';
        }).join('')
        + '</div>'
        + caInstallGuide(state.caPlatform),
      );
    }

    return parts.join('');
  }

  function renderStep2Body(status) {
    var d = status.duckdns;
    return '<label class="roam-switch">'
      + '<input type="checkbox" id="roam-duck-enabled"' + (d.enabled ? ' checked' : '') + '>'
      + '<span>启用 DuckDNS 动态域名（DHCP 换 IP 自动跟踪）</span>'
      + '</label>'
      + '<div class="roam-grid">'
      + '<label class="roam-field"><span>子域名</span>'
      + '<div class="roam-input-group"><input id="roam-duck-domain" type="text" autocapitalize="none" spellcheck="false" placeholder="mybox" value="' + esc(d.domain) + '"><span class="roam-input-suffix">.duckdns.org</span></div>'
      + '</label>'
      + '<label class="roam-field"><span>DuckDNS Token</span>'
      + '<input id="roam-duck-token" type="password" autocomplete="off" placeholder="' + (d.hasToken ? '已保存，留空保留原 Token' : '从 duckdns.org 复制 Token') + '">'
      + '</label>'
      + '</div>'
      + '<div class="roam-actions">'
      + '<button type="button" class="ms-btn primary" data-roam-action="save-dns"' + (state.busyAction === 'save-dns' ? ' disabled' : '') + '>'
      + (state.busyAction === 'save-dns' ? '正在同步…' : '保存并立即同步') + '</button>'
      + (d.hasToken ? '<button type="button" class="ms-btn" data-roam-action="clear-dns-token">清除 Token</button>' : '')
      + '</div>'
      + '<p class="roam-inline-note">上次同步：' + esc(d.lastSyncedIp ? d.lastSyncedIp + ' · ' + formatTime(d.lastSyncedAt) : '尚未同步')
      + (d.lastError ? ' · 最近异常：' + esc(d.lastError) : '') + '</p>';
  }

  function renderAllowCidrsEditor(status) {
    var current = (status.relay && Array.isArray(status.relay.allowCidrs)) ? status.relay.allowCidrs.join(', ') : '';
    return '<div class="roam-cidr-section">'
      + '<label class="roam-field"><span>额外允许的内网网段（CIDR，可选）</span>'
      + '<input id="roam-allow-cidrs" type="text" autocapitalize="none" spellcheck="false" placeholder="如 198.51.100.0/24" value="' + esc(current) + '">'
      + '</label>'
      + '<div class="roam-actions">'
      + '<button type="button" class="ms-btn" data-roam-action="save-allow-cidrs"' + (state.busyAction === 'save-allow-cidrs' ? ' disabled' : '') + '>'
      + (state.busyAction === 'save-allow-cidrs' ? '保存中…' : '保存允许网段') + '</button>'
      + '<span class="roam-inline-note">多个网段用英文逗号分隔，支持 /8–/32（默认已放行 RFC 1918 与 100.64/10）。</span>'
      + '</div></div>';
  }

  function renderStep3Body(status) {
    var mode = state.accessMode;
    var seg = '<div class="appearance-segmented" role="tablist" aria-label="手机接入方式" style="margin-top:14px">'
      + '<button type="button" class="appearance-seg-btn' + (mode === 'android' ? ' active' : '') + '" data-roam-access="android" aria-pressed="' + (mode === 'android' ? 'true' : 'false') + '">Android App（推荐 · 离线可用）</button>'
      + '<button type="button" class="appearance-seg-btn' + (mode === 'browser' ? ' active' : '') + '" data-roam-access="browser" aria-pressed="' + (mode === 'browser' ? 'true' : 'false') + '">浏览器静态跳转页（可选）</button>'
      + '</div>';
    var cidrEditor = renderAllowCidrsEditor(status);

    if (mode === 'android') {
      return seg
        + '<p class="roam-inline-note">Android App 已内置离线跳转页：无需 GitHub Pages，公网断开时也能自动按上次局域网地址直连。</p>'
        + '<div class="roam-actions">'
        + '<button type="button" class="ms-btn primary" data-roam-goto-step="4">前往步骤 4 扫码配对</button>'
        + '</div>'
        + cidrEditor;
    }

    var exportedNote = state.exportResult
      ? '<p class="roam-inline-note">已生成至 <code>' + esc(state.exportResult.siteDir) + '</code>（共 ' + state.exportResult.files.length + ' 个文件），可上传至任意 HTTPS 静态托管。</p>'
      : (status.relay.siteRenderedAt
        ? '<p class="roam-inline-note">配置目录已有导出产物：<code>' + esc(status.relay.siteDir) + '</code>' + (status.relay.siteStale ? '（配置已变更，建议重新生成）' : '') + '</p>'
        : '');

    return seg
      + '<label class="roam-field"><span>静态跳转页 HTTPS 地址（支持任意自定义域名或 GitHub Pages）</span>'
      + '<input id="roam-pages-url" type="url" inputmode="url" autocapitalize="none" spellcheck="false" placeholder="https://relay.example.com/ 或 https://you.github.io/relay/" value="' + esc(status.relay.pagesUrl) + '">'
      + '</label>'
      + '<div class="roam-actions">'
      + '<button type="button" class="ms-btn primary" data-roam-action="save-relay"' + (state.busyAction === 'save-relay' ? ' disabled' : '') + '>'
      + (state.busyAction === 'save-relay' ? '保存中…' : '保存地址') + '</button>'
      + '<button type="button" class="ms-btn" data-roam-action="export-relay"' + (state.busyAction === 'export-relay' ? ' disabled' : '') + '>'
      + (state.busyAction === 'export-relay' ? '生成中…' : '生成跳转页到配置目录') + '</button>'
      + '</div>'
      + exportedNote
      + cidrEditor;
  }

  function renderStep4Body(status) {
    var items = (state.checks && Array.isArray(state.checks.items)) ? state.checks.items : [
      { id: 'lanHttps', label: '局域网监听与 HTTPS', status: 'skip', detail: '点击下方按钮运行自检' },
      { id: 'ipAllowlist', label: '局域网网段白名单', status: 'skip', detail: '—' },
      { id: 'certSanMatch', label: '证书 SAN 匹配当前 IP', status: 'skip', detail: '—' },
      { id: 'pingEndpoint', label: '探活接口 /api/auth/ping', status: 'skip', detail: '—' },
      { id: 'duckdnsMatch', label: 'DuckDNS 解析一致', status: 'skip', detail: '—' },
      { id: 'relayPageReachable', label: '浏览器跳转页可达', status: 'skip', detail: '—' },
    ];
    var statusLabels = { pass: '通过', warn: '警告', fail: '失败', skip: '跳过' };

    var checksHtml = '<div class="roam-check-list">'
      + items.map(function (item) {
        return '<div class="roam-check-item">'
          + '<div class="roam-check-meta"><strong>' + esc(item.label) + '</strong>'
          + '<span class="roam-check-detail">' + esc(item.detail || '') + '</span></div>'
          + badgeHtml(item.status, statusLabels[item.status] || item.status)
          + '</div>';
      }).join('')
      + '<div class="roam-actions">'
      + '<button type="button" class="ms-btn primary" data-roam-action="run-check"' + (state.busyAction === 'run-check' ? ' disabled' : '') + '>'
      + (state.busyAction === 'run-check' ? '检测中…' : '运行自检') + '</button>'
      + '</div></div>';

    var qrTarget = state.qrMode === 'android'
      ? (status.pairingUri || status.network.directUrl)
      : (status.relay.pagesUrl || status.network.directUrl);
    var qrSvg = qrTarget && global.QrSvg && typeof global.QrSvg.renderSvg === 'function'
      ? global.QrSvg.renderSvg(qrTarget, { label: state.qrMode === 'android' ? 'Android 客户端配对二维码' : '浏览器访问二维码' })
      : '<p class="roam-inline-note">暂无可用连接地址</p>';

    var setupUrl = status.relay.pagesUrl ? (status.relay.pagesUrl + '?setup=1') : '';
    var qrHtml = '<div class="roam-qr-panel">'
      + '<div class="appearance-segmented" role="tablist" aria-label="二维码类型">'
      + '<button type="button" class="appearance-seg-btn' + (state.qrMode === 'android' ? ' active' : '') + '" data-roam-qr="android" aria-pressed="' + (state.qrMode === 'android' ? 'true' : 'false') + '">Android 配对码</button>'
      + '<button type="button" class="appearance-seg-btn' + (state.qrMode === 'https' ? ' active' : '') + '" data-roam-qr="https" aria-pressed="' + (state.qrMode === 'https' ? 'true' : 'false') + '">HTTPS 链接</button>'
      + '</div>'
      + '<div class="roam-qr-frame">' + qrSvg + '</div>'
      + '<code class="roam-qr-url">' + esc(qrTarget || '未就绪') + '</code>'
      + '<div class="roam-actions">'
      + (qrTarget ? '<button type="button" class="ms-btn" data-roam-action="copy-qr">复制链接</button>' : '')
      + (setupUrl ? '<button type="button" class="ms-btn" data-roam-action="copy-setup">复制首次装证入口 (?setup=1)</button>' : '')
      + '</div></div>';

    return '<div class="roam-step4-grid">' + checksHtml + qrHtml + '</div>'
      + '<details class="appearance-disclosure" style="margin-top:8px">'
      + '<summary>登录安全状态（TOTP 双因素：' + (status.totpEnabled ? '已开启' : '未开启') + '）</summary>'
      + '<div class="appearance-disclosure-body">'
      + '<p class="roam-inline-note">' + (status.totpEnabled
        ? '已启用 TOTP 双因素验证。如需关闭，删除配置目录中的 <code>totp.json</code> 即可生效。'
        : '可在终端执行 <code>./scripts/setup-totp.sh</code> 开启双因素验证码，无需重启服务。') + '</p>'
      + '</div></details>';
  }

  function renderInto(host) {
    if (!host) return;
    if (state.loading && !state.status) {
      host.innerHTML = '<div class="roam-root"><div class="intro roam-head"><h2>手机与漫游</h2></div><div class="ms-card" style="padding:18px">正在读取连接状态…</div></div>';
      return;
    }
    if (!state.status) {
      host.innerHTML = '<div class="roam-root"><div class="intro roam-head"><h2>手机与漫游</h2>'
        + '<button type="button" class="ms-btn" data-roam-action="refresh">重试</button></div>'
        + '<div class="ms-card" style="padding:18px">' + esc(state.error || '未能读取漫游连接状态') + '</div></div>';
      return;
    }

    var s = state.status;
    var done = stepDone(s);
    if (state.expandedStep === null) state.expandedStep = defaultExpandedStep(s);

    host.innerHTML = '<div class="roam-root">'
      + '<div class="intro roam-head"><h2>手机与漫游</h2>'
      + '<button type="button" class="ms-btn" data-roam-action="refresh"' + (state.loading ? ' disabled' : '') + '>刷新状态</button></div>'
      + renderStatusStrip(s)
      + renderAllowlistBanner(s)
      + '<div class="roam-steps">'
      + renderStepCard(1, '1. 本机 HTTPS 与证书', done[1], s.network.directUrl || s.listen.host, '', renderStep1Body(s))
      + renderStepCard(2, '2. 局域网动态域名（DuckDNS）', done[2], s.duckdns.fqdn || '未启用', '可选', renderStep2Body(s))
      + renderStepCard(3, '3. 手机接入方式', done[3], s.relay.pagesUrl || 'Android 内置离线页', '', renderStep3Body(s))
      + renderStepCard(4, '4. 连通性自检与扫码开用', done[4], s.pairingUri ? '已生成配对码' : '', '', renderStep4Body(s))
      + '</div></div>';
  }

  async function downloadCaCert() {
    var headers = (global.Auth && typeof global.Auth.headers === 'function') ? global.Auth.headers() : {};
    var res = await global.fetch('/api/roaming/ca.crt', { headers: headers });
    if (!res || !res.ok) throw new Error('下载 CA 证书失败');
    var blob = await res.blob();
    var url = URL.createObjectURL(blob);
    var a = global.document.createElement('a');
    a.href = url;
    a.download = 'anymux-ca.crt';
    global.document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_e) {} }, 1500);
  }

  async function refresh(host) {
    if (!global.Api || typeof global.Api.get !== 'function') return;
    state.loading = true;
    state.error = '';
    renderInto(host);
    try {
      state.status = await global.Api.get('/api/roaming/status');
      if (state.status && state.status.relay && state.status.relay.pagesUrl && state.expandedStep === null) {
        state.accessMode = 'browser';
      }
    } catch (err) {
      state.error = (err && err.message) || '未能读取漫游连接状态';
    } finally {
      state.loading = false;
      renderInto(host);
    }
  }

  function bindHost(host) {
    if (!host || host._roamingBound) return;
    host._roamingBound = true;
    host.addEventListener('click', async function (event) {
      var toggle = event.target.closest('[data-roam-toggle]');
      if (toggle) {
        var n = Number(toggle.dataset.roamToggle);
        state.expandedStep = state.expandedStep === n ? 0 : n;
        renderInto(host);
        return;
      }

      var plat = event.target.closest('[data-roam-platform]');
      if (plat) {
        state.caPlatform = plat.dataset.roamPlatform;
        renderInto(host);
        return;
      }

      var acc = event.target.closest('[data-roam-access]');
      if (acc) {
        state.accessMode = acc.dataset.roamAccess;
        renderInto(host);
        return;
      }

      var qrSwitch = event.target.closest('[data-roam-qr]');
      if (qrSwitch) {
        state.qrMode = qrSwitch.dataset.roamQr;
        renderInto(host);
        return;
      }

      var gotoStep = event.target.closest('[data-roam-goto-step]');
      if (gotoStep) {
        state.expandedStep = Number(gotoStep.dataset.roamGotoStep);
        renderInto(host);
        return;
      }

      var act = event.target.closest('[data-roam-action]');
      if (!act || !global.Api) return;
      var action = act.dataset.roamAction;

      if (action === 'refresh') {
        await refresh(host);
        return;
      }
      if (action === 'copy-fp') {
        copyText(state.status && state.status.ca && state.status.ca.fingerprint, 'CA 指纹');
        return;
      }
      if (action === 'copy-qr') {
        var target = state.qrMode === 'android'
          ? (state.status.pairingUri || state.status.network.directUrl)
          : (state.status.relay.pagesUrl || state.status.network.directUrl);
        copyText(target, '连接地址');
        return;
      }
      if (action === 'copy-setup') {
        copyText(state.status && state.status.relay && state.status.relay.pagesUrl ? (state.status.relay.pagesUrl + '?setup=1') : '', '首次装证链接');
        return;
      }
      if (action === 'download-ca') {
        try { await downloadCaCert(); }
        catch (err) { toast((err && err.message) || '下载失败'); }
        return;
      }

      var dnsDraft = null;
      if (action === 'save-dns') {
        var enabledEl = host.querySelector('#roam-duck-enabled');
        var domainEl = host.querySelector('#roam-duck-domain');
        var tokenEl = host.querySelector('#roam-duck-token');
        dnsDraft = {
          enabled: Boolean(enabledEl && enabledEl.checked),
          domain: domainEl ? domainEl.value.trim() : '',
          token: tokenEl ? tokenEl.value.trim() : '',
        };
      }
      var clickedCidr = action === 'allow-cidr' ? (act.dataset.roamCidr || '').trim() : '';
      var allowCidrsDraft = '';
      var hasAllowCidrsInput = false;
      var pagesUrlDraft = '';
      if (action === 'save-allow-cidrs' || action === 'save-relay') {
        var cidrInputEl = host.querySelector('#roam-allow-cidrs');
        if (cidrInputEl) {
          hasAllowCidrsInput = true;
          allowCidrsDraft = cidrInputEl.value.trim();
        }
      }
      if (action === 'save-relay') {
        var urlInputEl = host.querySelector('#roam-pages-url');
        pagesUrlDraft = urlInputEl ? urlInputEl.value.trim() : '';
      }

      state.busyAction = action;
      renderInto(host);
      try {
        if (action === 'ensure-ca') {
          var caRes = await global.Api.post('/api/roaming/ca/ensure', {});
          if (caRes && caRes.status) state.status = caRes.status;
          toast(caRes && caRes.reloaded ? '证书已更新并热重载' : '本地 CA 证书已就绪');
        } else if (action === 'save-dns') {
          var payload = {
            duckdns: {
              enabled: dnsDraft.enabled,
              domain: dnsDraft.domain,
            },
          };
          if (dnsDraft.token) payload.duckdns.token = dnsDraft.token;
          state.status = await global.Api.put('/api/roaming/config', payload);
          if (payload.duckdns.enabled) {
            var syncRes = await global.Api.post('/api/roaming/sync', {});
            if (syncRes && syncRes.status) state.status = syncRes.status;
            toast(syncRes && syncRes.sync && syncRes.sync.duckdnsOk ? 'DuckDNS 已保存并同步' : '已保存，但同步未成功');
          } else {
            toast('动态域名设置已保存');
          }
        } else if (action === 'clear-dns-token') {
          state.status = await global.Api.put('/api/roaming/config', {
            duckdns: { enabled: false, clearToken: true },
          });
          toast('DuckDNS Token 已清除');
        } else if (action === 'allow-cidr') {
          if (clickedCidr) {
            var existingCidrs = (state.status && state.status.relay && Array.isArray(state.status.relay.allowCidrs))
              ? state.status.relay.allowCidrs.slice()
              : [];
            if (existingCidrs.indexOf(clickedCidr) === -1) existingCidrs.push(clickedCidr);
            state.status = await global.Api.put('/api/roaming/config', {
              relay: { allowCidrs: existingCidrs },
            });
            state.checks = null;
            toast('已放行网段 ' + clickedCidr + '，配对码已更新');
          }
        } else if (action === 'save-allow-cidrs') {
          state.status = await global.Api.put('/api/roaming/config', {
            relay: { allowCidrs: allowCidrsDraft },
          });
          state.checks = null;
          toast(allowCidrsDraft ? '允许网段已保存' : '已清空额外允许网段');
        } else if (action === 'save-relay') {
          var relayPayload = { pagesUrl: pagesUrlDraft };
          if (hasAllowCidrsInput) relayPayload.allowCidrs = allowCidrsDraft;
          state.status = await global.Api.put('/api/roaming/config', {
            relay: relayPayload,
          });
          toast('跳转页地址已实时生效');
        } else if (action === 'export-relay') {
          var expRes = await global.Api.post('/api/roaming/export-relay', {});
          state.exportResult = expRes;
          if (expRes && expRes.status) state.status = expRes.status;
          toast('静态跳转页已生成到配置目录');
        } else if (action === 'run-check') {
          state.checks = await global.Api.post('/api/roaming/check', {});
        }
      } catch (err) {
        toast((err && err.message) || '操作失败');
      } finally {
        state.busyAction = '';
        renderInto(host);
      }
    });
  }

  async function mount(view) {
    var host = view ? view.querySelector('#roaming-settings-root') : (global.document && global.document.querySelector('#roaming-settings-root'));
    if (!host) return;
    bindHost(host);
    await refresh(host);
  }

  global.RoamingSettings = {
    mount: mount,
    render: function () { return '<div id="roaming-settings-root"></div>'; },
  };

  if (global.PanelSlots && global.PanelSlots.settingsSections) {
    global.PanelSlots.settingsSections.register({
      id: 'roaming',
      label: '手机与漫游',
      order: 28,
      render: function () { return '<div id="roaming-settings-root"></div>'; },
      mount: mount,
    });
  }
})(typeof window !== 'undefined' ? window : globalThis);
