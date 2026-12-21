/* global Theme */
// Transient launch/jump controller for Anymux (Web static relay & Android
// built-in offline bootstrap). Tokens travel only in URL fragments and never
// reach DNS resolvers or DOM href attributes.
(function () {
  'use strict';

  var root = document.documentElement;

  // --- Themes gallery page (relay/themes.html) ---
  function initThemesGallery() {
    var grid = document.getElementById('themes');
    if (!grid || !window.Theme || typeof window.Theme.getThemeList !== 'function') return;
    var list = window.Theme.getThemeList();

    function syncActive() {
      var cur = window.Theme.getCurrent();
      var cards = grid.querySelectorAll('[data-theme-card]');
      for (var i = 0; i < cards.length; i++) {
        var active = cards[i].dataset.themeCard === cur;
        cards[i].classList.toggle('is-active', active);
        cards[i].setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }

    list.forEach(function (theme) {
      var c = theme.colors || {};
      var card = document.createElement('article');
      card.className = 'theme-tile';

      var pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'theme-preview';
      pickBtn.dataset.themeCard = theme.id;
      pickBtn.style.setProperty('--t-bg', c['--workspace-bg'] || '#07191d');
      pickBtn.style.setProperty('--t-panel', c['--workspace-panel'] || '#0e262b');
      pickBtn.style.setProperty('--t-text', c['--workspace-text'] || '#e4f4f1');
      pickBtn.style.setProperty('--t-muted', c['--workspace-muted'] || '#b2d1cc');
      pickBtn.style.setProperty('--t-accent', c['--workspace-accent'] || '#4edcb7');
      pickBtn.style.setProperty('--t-on-accent', c['--workspace-on-accent'] || '#07191d');
      pickBtn.style.setProperty('--t-line', c['--workspace-line'] || '#1f4247');
      pickBtn.style.setProperty('--t-red', c['--accent-red'] || '#f2929c');

      var mini = document.createElement('span');
      mini.className = 'mini-card';
      mini.setAttribute('aria-hidden', 'true');
      mini.innerHTML =
        '<span class="mini-head"><span class="mini-dot"></span><span class="mini-title">Anymux</span></span>'
        + '<span class="mini-bar"><i></i></span>'
        + '<span class="mini-lines"><span></span><span class="short"></span></span>'
        + '<span class="mini-cta">进入工作台</span>';
      pickBtn.appendChild(mini);

      pickBtn.addEventListener('click', function () {
        try { window.Theme.apply(theme.id, { persist: true }); } catch (_e) {}
        syncActive();
      });

      var footer = document.createElement('div');
      footer.className = 'theme-meta';
      var title = document.createElement('h2');
      title.textContent = theme.name;
      var previewLink = document.createElement('a');
      previewLink.className = 'theme-action';
      previewLink.href = 'preview.html?theme=' + encodeURIComponent(theme.id);
      previewLink.textContent = '使用并预览';
      previewLink.addEventListener('click', function () {
        try { window.Theme.apply(theme.id, { persist: true }); } catch (_e) {}
        syncActive();
      });
      footer.append(title, previewLink);

      card.append(pickBtn, footer);
      grid.appendChild(card);
    });

    syncActive();
  }

  if (root.dataset.relayThemes === '1') {
    initThemesGallery();
    return;
  }

  // Static appearance preview never resolves DNS or handles tokens.
  if (root.dataset.relayPreview === '1') {
    root.dataset.revealed = '1';
    return;
  }

  // --- DOM references ---
  var statusBox = document.getElementById('status-box');
  var statusText = document.getElementById('status-text');
  var progress = document.getElementById('progress');
  var targetBox = document.getElementById('target-box');
  var targetAddr = document.getElementById('target-addr');
  var targetNote = document.getElementById('target-note');
  var actionsEl = document.getElementById('actions');
  var goBtn = document.getElementById('go');
  var retryBtn = document.getElementById('retry');
  var useLastBtn = document.getElementById('use-last');
  var manualForm = document.getElementById('manual-form');
  var manualInput = document.getElementById('manual-input');
  var manualError = document.getElementById('manual-error');
  var scanQrBtn = document.getElementById('scan-qr');
  var caBox = document.getElementById('ca-box');
  var caFpWrap = document.getElementById('ca-fp-wrap');
  var caFpEl = document.getElementById('ca-fingerprint');
  var caStepsEl = document.getElementById('ca-steps');
  var moreHelp = document.getElementById('more-help');
  var toggleManualBtn = document.getElementById('toggle-manual');
  var moreCaLink = document.getElementById('more-ca-link');
  var moreThemesLink = document.getElementById('more-themes-link');

  var revealTimer = null;
  function revealNow() {
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
    root.dataset.revealed = '1';
  }

  function scheduleReveal(ms) {
    if (root.dataset.revealed === '1' || revealTimer) return;
    revealTimer = setTimeout(function () {
      revealTimer = null;
      root.dataset.revealed = '1';
    }, ms);
  }

  function setStatus(state, text) {
    document.body.dataset.state = state;
    if (statusText) statusText.textContent = text;
    if (statusBox) {
      if (state === 'failed' || state === 'unreachable') {
        statusBox.setAttribute('role', 'alert');
        statusBox.setAttribute('aria-live', 'assertive');
      } else {
        statusBox.setAttribute('role', 'status');
        statusBox.setAttribute('aria-live', 'polite');
      }
    }
    if (progress) {
      progress.setAttribute('aria-label', text);
      progress.hidden = state === 'failed' || state === 'unreachable' || state === 'setup';
      if (state === 'ready') progress.setAttribute('aria-valuenow', '100');
      else progress.removeAttribute('aria-valuenow');
    }
  }

  function syncActionsVisibility() {
    if (!actionsEl) return;
    var anyVisible = Boolean(
      (goBtn && !goBtn.hidden) ||
      (retryBtn && !retryBtn.hidden) ||
      (useLastBtn && !useLastBtn.hidden)
    );
    actionsEl.hidden = !anyVisible;
  }

  function setTarget(addr, note) {
    if (!targetBox) return;
    if (!addr) {
      targetBox.hidden = true;
      if (targetAddr) targetAddr.textContent = '';
      if (targetNote) targetNote.textContent = '';
      return;
    }
    if (targetAddr) targetAddr.textContent = addr;
    if (targetNote) {
      targetNote.textContent = note || '';
      targetNote.hidden = !note;
    }
    targetBox.hidden = false;
  }

  // --- Anti-clickjacking iframe guard ---
  var inIframe = false;
  try {
    inIframe = window.top !== window.self;
  } catch (_e) {
    inIframe = true;
  }
  if (inIframe) {
    revealNow();
    setStatus('failed', '为保护登录状态，引导页不支持在嵌入框中打开');
    return;
  }

  // --- Storage & Android bridge helpers ---
  function readStored(key) {
    try { return localStorage.getItem(key); } catch (_e) { return null; }
  }
  function writeStored(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (_e) {
      return false;
    }
  }

  function hasAndroidBridge() {
    return Boolean(window.TmuxAndroid && typeof window.TmuxAndroid.postMessage === 'function');
  }
  function postAndroid(payload) {
    if (!hasAndroidBridge()) return;
    try { window.TmuxAndroid.postMessage(JSON.stringify(payload)); } catch (_e) {}
  }

  // --- Defensive Theme integration (never throws, never emits theme=undefined) ---
  var VALID_THEME_RE = /^[a-z][a-z0-9-]{0,63}$/;
  function readActiveTheme() {
    try {
      var id = root.dataset.theme;
      if (!id && window.Theme && typeof window.Theme.getCurrent === 'function') {
        id = window.Theme.getCurrent();
      }
      return (typeof id === 'string' && VALID_THEME_RE.test(id)) ? id : '';
    } catch (_e) {
      return '';
    }
  }

  function syncThemeMeta() {
    try {
      var meta = document.querySelector('meta[name="theme-color"]');
      if (!meta) return;
      var bg = getComputedStyle(root).getPropertyValue('--workspace-bg').trim()
        || getComputedStyle(root).getPropertyValue('--relay-bg').trim();
      if (bg) meta.content = bg;
    } catch (_e) {}
  }

  function persistThemeSafe(id) {
    if (!id || !VALID_THEME_RE.test(id)) return;
    try {
      if (window.Theme && typeof window.Theme.apply === 'function') {
        window.Theme.apply(id, { persist: true });
      } else {
        writeStored('panel_relay_theme', id);
      }
    } catch (_e) {
      writeStored('panel_relay_theme', id);
    }
    syncThemeMeta();
  }

  syncThemeMeta();
  document.addEventListener('tmux-theme-change', function (ev) {
    syncThemeMeta();
    try {
      var detail = ev && ev.detail;
      var id = (detail && detail.themeId) || readActiveTheme();
      if (detail && detail.persist === true && id) {
        writeStored('panel_relay_theme', id);
      }
    } catch (_e) {}
  });

  // --- Strict IPv4 validation & allowlist (anti-octal, RFC1918 + Tailscale/CGNAT + allowCidrs) ---
  var OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
  var DNS_FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
  var DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

  function parseStrictIpv4(str) {
    if (typeof str !== 'string') return null;
    var parts = str.split('.');
    if (parts.length !== 4) return null;
    var octets = [];
    for (var i = 0; i < 4; i++) {
      if (!OCTET_RE.test(parts[i])) return null;
      var n = Number(parts[i]);
      if (n < 0 || n > 255) return null;
      octets.push(n);
    }
    var num = (((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0);
    return { octets: octets, num: num };
  }

  function isForbiddenIpv4(o) {
    if (o[0] === 0) return true; // 0.0.0.0/8
    if (o[0] === 127) return true; // 127.0.0.0/8 loopback
    if (o[0] === 169 && o[1] === 254) return true; // 169.254.0.0/16 link-local
    if (o[0] >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
    return false;
  }

  function isDefaultAllowedIpv4(o) {
    if (o[0] === 10) return true; // 10.0.0.0/8
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true; // 172.16.0.0/12
    if (o[0] === 192 && o[1] === 168) return true; // 192.168.0.0/16
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true; // 100.64.0.0/10 Tailscale / CGNAT
    return false;
  }

  var FORBIDDEN_RANGES = [
    [0x00000000, 0x00ffffff], // 0.0.0.0/8
    [0x7f000000, 0x7fffffff], // 127.0.0.0/8 loopback
    [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 link-local
    [0xe0000000, 0xffffffff], // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  ];

  function uint32ToIpv4(num) {
    var n = num >>> 0;
    return ((n >>> 24) & 255) + '.' + ((n >>> 16) & 255) + '.' + ((n >>> 8) & 255) + '.' + (n & 255);
  }

  function parseValidCidr(raw) {
    if (typeof raw !== 'string') return null;
    var trimmed = raw.trim();
    var idx = trimmed.indexOf('/');
    if (idx <= 0 || trimmed.indexOf('/', idx + 1) !== -1) return null;
    var net = parseStrictIpv4(trimmed.slice(0, idx));
    var pStr = trimmed.slice(idx + 1);
    if (!net || !/^(?:[89]|[12]\d|3[0-2])$/.test(pStr)) return null;
    var prefix = Number(pStr);
    var mask = prefix === 32 ? 0xffffffff : ((0xffffffff << (32 - prefix)) >>> 0);
    var start = (net.num & mask) >>> 0;
    var end = (start | ((~mask) >>> 0)) >>> 0;
    for (var i = 0; i < FORBIDDEN_RANGES.length; i++) {
      if (start <= FORBIDDEN_RANGES[i][1] && end >= FORBIDDEN_RANGES[i][0]) return null;
    }
    return {
      cidr: uint32ToIpv4(start) + '/' + prefix,
      start: start,
      mask: mask,
      prefix: prefix,
    };
  }

  function parseAllowCidrsStrict(raw) {
    var list = Array.isArray(raw) ? raw : String(raw || '').split(',');
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < list.length; i++) {
      var item = String(list[i] || '').trim();
      if (!item) continue;
      var parsed = parseValidCidr(item);
      if (!parsed) return null;
      if (!seen[parsed.cidr]) {
        seen[parsed.cidr] = true;
        out.push(parsed.cidr);
      }
    }
    return out;
  }

  function sanitizeAllowCidrs(raw) {
    var list = Array.isArray(raw) ? raw : String(raw || '').split(',');
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < list.length; i++) {
      var item = String(list[i] || '').trim();
      if (!item) continue;
      var parsed = parseValidCidr(item);
      if (parsed && !seen[parsed.cidr]) {
        seen[parsed.cidr] = true;
        out.push(parsed.cidr);
      }
    }
    return out;
  }

  function mergeAllowCidrs(baseList, extraList) {
    return sanitizeAllowCidrs((baseList || []).concat(extraList || []));
  }

  function matchesCidr(ipNum, cidr) {
    var parsed = parseValidCidr(cidr);
    if (!parsed) return false;
    return ((ipNum & parsed.mask) >>> 0) === parsed.start;
  }

  function isAllowedPanelIp(ipStr, extraCidrs) {
    var parsed = parseStrictIpv4(ipStr);
    if (!parsed) return false;
    if (isForbiddenIpv4(parsed.octets)) return false;
    if (isDefaultAllowedIpv4(parsed.octets)) return true;
    if (Array.isArray(extraCidrs)) {
      for (var i = 0; i < extraCidrs.length; i++) {
        if (matchesCidr(parsed.num, extraCidrs[i])) return true;
      }
    }
    return false;
  }

  function parseValidPort(raw, fallback) {
    var n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
    return fallback;
  }

  // --- Runtime configuration & scoped storage ---
  var rawConfig = (window.PANEL_RELAY_CONFIG && typeof window.PANEL_RELAY_CONFIG === 'object')
    ? window.PANEL_RELAY_CONFIG
    : {};
  var isBuiltin = Boolean(rawConfig.builtin);
  var caFingerprint = typeof rawConfig.caFingerprint === 'string' ? rawConfig.caFingerprint.trim() : '';

  var BUILTIN_CFG_KEY = 'panel_relay_builtin_config';
  function loadBuiltinSaved() {
    if (!isBuiltin) return {};
    try {
      var parsed = JSON.parse(readStored(BUILTIN_CFG_KEY) || '{}');
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (_e) {
      return {};
    }
  }
  function saveBuiltinConfig(patch) {
    if (!isBuiltin) return;
    var cur = loadBuiltinSaved();
    var next = Object.assign({}, cur, patch);
    writeStored(BUILTIN_CFG_KEY, JSON.stringify(next));
  }

  var builtinSaved = loadBuiltinSaved();
  var allowCidrs = mergeAllowCidrs(rawConfig.allowCidrs, builtinSaved.allowCidrs);
  var activeName = String(rawConfig.name || builtinSaved.name || '').trim().toLowerCase();
  var activePort = parseValidPort(rawConfig.port || builtinSaved.port, 7681);

  function currentScope() {
    var hostKey = activeName || (isBuiltin ? 'builtin' : (location.pathname || '/'));
    return hostKey + ':' + activePort;
  }
  function tokenKey() { return 'panel_relay_token:' + currentScope(); }
  function lastIpKey() { return 'panel_relay_last_ip:' + currentScope(); }
  var LEGACY_TOKEN_KEY = 'panel_relay_token';

  function readToken() {
    return readStored(tokenKey()) || readStored(LEGACY_TOKEN_KEY) || '';
  }
  function writeToken(token) {
    return writeStored(tokenKey(), token);
  }

  function parseAllowedOriginUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
    var trimmed = rawUrl.trim();
    if (trimmed.indexOf('https://') !== 0) return null;
    var hostStart = 8;
    var hostEnd = trimmed.length;
    for (var i = hostStart; i < trimmed.length; i++) {
      var ch = trimmed.charAt(i);
      if (ch === ':' || ch === '/' || ch === '?' || ch === '#' || ch === '@') {
        hostEnd = i;
        break;
      }
    }
    var rawHost = trimmed.slice(hostStart, hostEnd);
    if (!isAllowedPanelIp(rawHost, allowCidrs)) return null;
    try {
      var u = new URL(trimmed);
      if (u.protocol !== 'https:' || u.username || u.password) return null;
      if (u.pathname !== '/' || u.search) return null;
      if (u.hostname !== rawHost || !isAllowedPanelIp(u.hostname, allowCidrs)) return null;
      var p = u.port ? parseValidPort(u.port, 0) : 443;
      if (!p) return null;
      return { origin: 'https://' + u.hostname + ':' + p + '/', ip: u.hostname, port: p };
    } catch (_e) {
      return null;
    }
  }

  function readLastEndpoint() {
    var candidates = [rawConfig.lastUrl, readStored(lastIpKey()), builtinSaved.lastUrl];
    for (var i = 0; i < candidates.length; i++) {
      var ok = parseAllowedOriginUrl(candidates[i]);
      if (ok) return ok;
    }
    return null;
  }

  function saveLastEndpoint(origin) {
    var parsed = parseAllowedOriginUrl(origin);
    if (!parsed) return;
    writeStored(lastIpKey(), parsed.origin);
    if (isBuiltin) saveBuiltinConfig({ lastUrl: parsed.origin, port: parsed.port });
    postAndroid({ type: 'saveLastEndpoint', url: parsed.origin });
  }

  // --- Configure static UI elements for Web vs Builtin (Android) ---
  if (isBuiltin) {
    if (moreCaLink) moreCaLink.hidden = true;
    if (moreThemesLink) moreThemesLink.hidden = true;
    if (scanQrBtn && hasAndroidBridge()) scanQrBtn.hidden = false;
  }
  if (caFingerprint && caFpEl && caFpWrap) {
    caFpEl.textContent = caFingerprint;
    caFpWrap.hidden = false;
  }
  if (caStepsEl) {
    var ua = (navigator && navigator.userAgent) || '';
    if (/iPhone|iPad|iPod/i.test(ua)) {
      caStepsEl.innerHTML = '<li>下载证书后在「设置 → 已下载描述文件」中安装</li><li>在「设置 → 通用 → 关于本机 → 证书信任设置」开启完全信任</li>';
    } else if (/Android/i.test(ua)) {
      caStepsEl.innerHTML = '<li>下载证书后前往「设置 → 安全 → 加密与凭据 → 安装 CA 证书」</li><li>选择刚下载的 <code>anymux-ca.crt</code> 完成信任</li>';
    }
  }

  // --- Navigation helpers (tokens live only in memory, never in DOM href) ---
  var pendingTargetHref = '';
  function navReplace(href) { location.replace(href); }
  function navAssign(href) { location.assign(href); }

  function buildTargetUrl(ip, port, token) {
    var target = new URL('https://' + ip + ':' + port + '/');
    var params = new URLSearchParams();
    if (token) params.set('handoff', token);
    var theme = readActiveTheme();
    if (theme) params.set('theme', theme);
    params.set('relay', '1');
    target.hash = params.toString();
    return target;
  }

  // --- DoH & panel reachability preflight ---
  var DOH_ENDPOINTS = ['https://dns.alidns.com/resolve', 'https://dns.google/resolve'];
  var runSeq = 0;
  var activeControllers = [];

  function cancelActiveRequests() {
    for (var i = 0; i < activeControllers.length; i++) {
      try { activeControllers[i].abort(); } catch (_e) {}
    }
    activeControllers = [];
  }

  function makeController(timeoutMs) {
    var controller = new AbortController();
    activeControllers.push(controller);
    var timer = setTimeout(function () {
      try { controller.abort(); } catch (_e) {}
    }, timeoutMs);
    return {
      controller: controller,
      cleanup: function () {
        clearTimeout(timer);
        var idx = activeControllers.indexOf(controller);
        if (idx >= 0) activeControllers.splice(idx, 1);
      },
    };
  }

  async function probePanel(originUrl, timeoutMs) {
    var req = makeController(timeoutMs);
    try {
      var res = await fetch(originUrl.replace(/\/$/, '') + '/api/auth/ping', {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: req.controller.signal,
      });
      return Boolean(res && (res.ok || res.status === 204));
    } catch (_e) {
      return false;
    } finally {
      req.cleanup();
    }
  }

  async function querySingleDoh(endpoint, fqdn, timeoutMs) {
    var req = makeController(timeoutMs);
    try {
      var res = await fetch(endpoint + '?name=' + encodeURIComponent(fqdn) + '&type=A', {
        signal: req.controller.signal,
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
      if (!res || !res.ok) return { ok: false, reason: 'network' };
      var payload = await res.json();
      if (!payload || typeof payload !== 'object') return { ok: false, reason: 'network' };
      if (payload.Status === 3) return { ok: false, reason: 'nxdomain' };
      if (payload.Status !== 0) return { ok: false, reason: 'network' };
      var answers = Array.isArray(payload.Answer) ? payload.Answer : [];
      var sawTypeA = false;
      var firstRejectedIp = '';
      for (var i = 0; i < answers.length; i++) {
        var a = answers[i];
        if (!a || a.type !== 1 || typeof a.data !== 'string') continue;
        sawTypeA = true;
        if (isAllowedPanelIp(a.data, allowCidrs)) {
          return { ok: true, ip: a.data };
        }
        if (!firstRejectedIp) firstRejectedIp = a.data;
      }
      return sawTypeA
        ? { ok: false, reason: 'invalid', rejectedIp: firstRejectedIp }
        : { ok: false, reason: 'nxdomain' };
    } catch (err) {
      var isTimeout = Boolean(req.controller.signal.aborted || (err && err.name === 'AbortError'));
      return { ok: false, reason: isTimeout ? 'timeout' : 'network' };
    } finally {
      req.cleanup();
    }
  }

  function resolveDohRace(fqdn) {
    return new Promise(function (resolve) {
      var settled = false;
      var remaining = DOH_ENDPOINTS.length;
      var reasons = [];
      var rejectedIp = '';
      var secondStarted = false;
      var hedgeTimer = null;

      function finish(result) {
        if (settled) return;
        settled = true;
        if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
        resolve(result);
      }

      function pickReason() {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
        if (reasons.indexOf('invalid') >= 0) return 'invalid';
        if (reasons.indexOf('nxdomain') >= 0) return 'nxdomain';
        if (reasons.indexOf('timeout') >= 0) return 'timeout';
        return 'network';
      }

      function launch(idx) {
        querySingleDoh(DOH_ENDPOINTS[idx], fqdn, 4000).then(function (r) {
          if (settled) return;
          if (r.ok) {
            finish(r);
            return;
          }
          reasons.push(r.reason);
          if (!rejectedIp && r.rejectedIp) rejectedIp = r.rejectedIp;
          remaining--;
          if (idx === 0 && !secondStarted) {
            secondStarted = true;
            if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
            launch(1);
            return;
          }
          if (remaining <= 0) {
            var reason = pickReason();
            finish(reason === 'invalid' && rejectedIp
              ? { ok: false, reason: reason, rejectedIp: rejectedIp }
              : { ok: false, reason: reason });
          }
        });
      }

      launch(0);
      hedgeTimer = setTimeout(function () {
        hedgeTimer = null;
        if (!settled && !secondStarted) {
          secondStarted = true;
          launch(1);
        }
      }, 350);
    });
  }

  function enterReachable(ip, port, token, message, revealImmediately) {
    cancelActiveRequests();
    var origin = 'https://' + ip + ':' + port + '/';
    var target = buildTargetUrl(ip, port, token);
    saveLastEndpoint(origin);
    pendingTargetHref = target.href;
    setStatus('ready', message || '正在进入工作台…');
    if (goBtn) {
      goBtn.textContent = '进入工作台';
      goBtn.hidden = !revealImmediately;
    }
    if (retryBtn) retryBtn.hidden = true;
    if (useLastBtn) useLastBtn.hidden = true;
    syncActionsVisibility();

    if (revealImmediately) {
      revealNow();
      setTarget(ip + ':' + port, '');
    } else {
      // If browser blocks automatic replace or stalls during TLS, expose manual action.
      var mySeq = runSeq;
      setTimeout(function () {
        if (mySeq !== runSeq) return;
        revealNow();
        setTarget(ip + ':' + port, '若未自动跳转，请点击下方按钮继续');
        if (goBtn) goBtn.hidden = false;
        syncActionsVisibility();
      }, 1500);
    }
    navReplace(target.href);
  }

  function showUnreachable(ip, port, token) {
    cancelActiveRequests();
    revealNow();
    var target = buildTargetUrl(ip, port, token);
    pendingTargetHref = target.href;
    setStatus('unreachable', '已定位地址，但暂时无法连通');
    setTarget(ip + ':' + port, '请确认设备与电脑在同一网络、面板已运行，且已安装并信任本机 CA 证书');
    if (goBtn) {
      goBtn.textContent = '仍要前往';
      goBtn.hidden = false;
    }
    if (retryBtn) retryBtn.hidden = false;
    if (useLastBtn) useLastBtn.hidden = true;
    syncActionsVisibility();
    if (caBox && !isBuiltin) caBox.hidden = false;
  }

  function showFailure(reason, details) {
    revealNow();
    var messages = {
      offline: '当前未连接网络，请检查 Wi-Fi 或局域网连接',
      nxdomain: '未查询到该域名的地址记录，请先在电脑端同步动态域名',
      invalid: '解析返回的地址不在允许的内网范围内，已拒绝连接',
      timeout: '地址解析超时，请检查网络后重试',
      network: '未能定位工作台地址，请检查网络或手动输入局域网地址',
    };
    setStatus('failed', messages[reason] || messages.network);
    if (goBtn) goBtn.hidden = true;
    if (retryBtn) retryBtn.hidden = false;

    var rejectedIp = details && typeof details.rejectedIp === 'string' ? details.rejectedIp.trim() : '';
    var last = readLastEndpoint();
    if (reason === 'invalid' && rejectedIp) {
      if (useLastBtn) useLastBtn.hidden = !last;
      setTarget(rejectedIp, '该地址不在允许的内网网段内，可在电脑端「设置 → 手机与漫游」添加允许网段后重试');
    } else if (last && useLastBtn) {
      useLastBtn.hidden = false;
      setTarget(last.ip + ':' + last.port, '可尝试直接连接上次可用地址');
    } else {
      if (useLastBtn) useLastBtn.hidden = true;
      setTarget('', '');
    }
    syncActionsVisibility();
    if (manualForm) manualForm.hidden = false;
  }

  function enterSetupMode() {
    cancelActiveRequests();
    runSeq++;
    revealNow();
    setStatus('setup', isBuiltin ? '配置工作台连接' : '首次连接配置');
    if (retryBtn) retryBtn.hidden = true;
    if (useLastBtn) useLastBtn.hidden = true;
    if (isBuiltin) {
      if (goBtn) goBtn.hidden = true;
      if (manualForm) manualForm.hidden = false;
      if (caBox) caBox.hidden = true;
    } else {
      if (caBox) caBox.hidden = false;
      if (goBtn) {
        goBtn.textContent = '已安装，进入工作台';
        goBtn.hidden = false;
      }
      pendingTargetHref = '';
    }
    syncActionsVisibility();
  }

  async function resolvePanel() {
    cancelActiveRequests();
    var mySeq = ++runSeq;
    pendingTargetHref = '';
    if (goBtn) goBtn.hidden = true;
    if (retryBtn) retryBtn.hidden = true;
    if (useLastBtn) useLastBtn.hidden = true;
    if (caBox) caBox.hidden = true;
    if (manualError) manualError.hidden = true;
    setTarget('', '');
    syncActionsVisibility();

    var last = readLastEndpoint();
    if (!activeName && !last) {
      if (isBuiltin) enterSetupMode();
      else showFailure('network');
      return;
    }

    scheduleReveal(220);
    setStatus('resolving', '正在定位工作台…');
    var savedToken = readToken();

    // Fast path: probe last known LAN IP in parallel with DoH.
    var lastProbePromise = last ? probePanel(last.origin, 1200) : null;

    if (!activeName && last) {
      var aliveDirect = await lastProbePromise;
      if (mySeq !== runSeq) return;
      if (aliveDirect) {
        enterReachable(last.ip, last.port, savedToken, '正在进入工作台…', false);
      } else {
        showUnreachable(last.ip, last.port, savedToken);
        if (manualForm) manualForm.hidden = false;
      }
      return;
    }

    var dohPromise = resolveDohRace(activeName);

    if (lastProbePromise) {
      var winner = await Promise.race([
        lastProbePromise.then(function (ok) { return { kind: 'last', ok: ok }; }),
        dohPromise.then(function (res) { return { kind: 'doh', res: res }; }),
      ]);
      if (mySeq !== runSeq) return;
      if (winner.kind === 'last' && winner.ok) {
        cancelActiveRequests();
        enterReachable(last.ip, last.port, savedToken, '正在进入工作台…', false);
        return;
      }
      if (winner.kind === 'doh') {
        var dohRes = winner.res;
        if (!dohRes.ok) {
          var lastOkAfterFail = await lastProbePromise;
          if (mySeq !== runSeq) return;
          if (lastOkAfterFail) {
            enterReachable(last.ip, last.port, savedToken, '正在进入工作台…', false);
            return;
          }
          showFailure(dohRes.reason, dohRes);
          return;
        }
        var dohOrigin = 'https://' + dohRes.ip + ':' + activePort + '/';
        var reachable = (last && last.origin === dohOrigin)
          ? await lastProbePromise
          : await probePanel(dohOrigin, 1500);
        if (mySeq !== runSeq) return;
        if (reachable) enterReachable(dohRes.ip, activePort, savedToken, '地址已找到，正在进入工作台…', false);
        else showUnreachable(dohRes.ip, activePort, savedToken);
        return;
      }
      // Last probe returned false first; wait for DoH.
    }

    var resolved = await dohPromise;
    if (mySeq !== runSeq) return;
    if (!resolved.ok) {
      showFailure(resolved.reason, resolved);
      return;
    }
    var targetOrigin = 'https://' + resolved.ip + ':' + activePort + '/';
    var ok = await probePanel(targetOrigin, 1500);
    if (mySeq !== runSeq) return;
    if (ok) enterReachable(resolved.ip, activePort, savedToken, '地址已找到，正在进入工作台…', false);
    else showUnreachable(resolved.ip, activePort, savedToken);
  }

  // --- Manual input parsing & submission ---
  function parseManualInput(raw) {
    var value = String(raw || '').trim();
    if (!value) return { error: '请输入局域网地址、DuckDNS 域名或配对链接' };

    if (value.indexOf('anymux://') === 0) {
      try {
        var uri = new URL(value);
        if (uri.hostname !== 'connect' || uri.username || uri.password || uri.hash) {
          return { error: '无法识别的配对链接' };
        }
        var ip = (uri.searchParams.get('ip') || '').trim();
        var dns = (uri.searchParams.get('dns') || '').trim().toLowerCase();
        var port = parseValidPort(uri.searchParams.get('port'), activePort);
        var fp = (uri.searchParams.get('fp') || '').trim();
        var relay = (uri.searchParams.get('relay') || '').trim();
        var rawAllow = (uri.searchParams.get('allow') || '').trim();
        var parsedAllow = [];
        if (rawAllow) {
          parsedAllow = parseAllowCidrsStrict(rawAllow);
          if (!parsedAllow || !parsedAllow.length) {
            return { error: '配对链接中的允许网段格式无效' };
          }
        }
        var effectiveAllowCidrs = mergeAllowCidrs(allowCidrs, parsedAllow);
        if (ip && !isAllowedPanelIp(ip, effectiveAllowCidrs)) return { error: '配对链接中的 IP 不在允许的内网范围内' };
        var fqdn = dns ? (dns.indexOf('.') >= 0 ? dns : dns + '.duckdns.org') : '';
        if (fqdn && !DNS_FQDN_RE.test(fqdn)) return { error: '配对链接中的域名格式无效' };
        if (fp && !/^[0-9A-Fa-f:]{8,95}$/.test(fp)) return { error: '配对链接中的证书指纹格式无效' };
        var relayUrl = '';
        if (relay) {
          var parsedRelay = new URL(relay);
          if (parsedRelay.protocol !== 'https:' || parsedRelay.username || parsedRelay.password || parsedRelay.search || parsedRelay.hash) {
            return { error: '配对链接中的跳转页地址无效（仅支持不含凭据与参数的 HTTPS 地址）' };
          }
          relayUrl = parsedRelay.href;
        }
        if (!ip && !fqdn && !relayUrl) return { error: '配对链接缺少服务器地址或域名' };
        return {
          ip: ip,
          fqdn: fqdn,
          port: port,
          fp: fp ? fp.toUpperCase() : '',
          relayUrl: relayUrl,
          allowCidrs: parsedAllow,
        };
      } catch (_e) {
        return { error: '配对链接格式无效' };
      }
    }

    if (value.indexOf('http://') === 0) {
      return { error: '仅支持 HTTPS 地址，请使用 https://' };
    }

    var candidate = value.indexOf('https://') === 0 ? value : ('https://' + value);
    try {
      var parsed = new URL(candidate);
      if (parsed.username || parsed.password) return { error: '地址不能包含账号或密码' };
      var host = parsed.hostname.toLowerCase();
      var p = parsed.port ? parseValidPort(parsed.port, 0) : activePort;
      if (!p) return { error: '端口号无效（须为 1–65535）' };
      if (parseStrictIpv4(host)) {
        if (!isAllowedPanelIp(host, allowCidrs)) return { error: '该 IP 不在允许的内网范围内' };
        return { ip: host, fqdn: '', port: p, fp: '' };
      }
      if (DNS_LABEL_RE.test(host)) {
        return { ip: '', fqdn: host + '.duckdns.org', port: p, fp: '' };
      }
      if (DNS_FQDN_RE.test(host)) {
        return { ip: '', fqdn: host, port: p, fp: '' };
      }
      return { error: '地址格式无效，请输入局域网 IP 或 DuckDNS 域名' };
    } catch (_e) {
      return { error: '地址格式无效，请输入局域网 IP 或 DuckDNS 域名' };
    }
  }

  // --- Event wiring ---
  if (goBtn) {
    goBtn.addEventListener('click', function () {
      if (document.body.dataset.state === 'setup' && !pendingTargetHref) {
        isSetupQuery = false;
        resolvePanel();
        return;
      }
      if (pendingTargetHref) navAssign(pendingTargetHref);
    });
  }

  if (retryBtn) {
    retryBtn.addEventListener('click', function () {
      isSetupQuery = false;
      resolvePanel();
    });
  }

  if (useLastBtn) {
    useLastBtn.addEventListener('click', function () {
      var last = readLastEndpoint();
      if (!last) return;
      var target = buildTargetUrl(last.ip, last.port, readToken());
      navAssign(target.href);
    });
  }

  if (toggleManualBtn && manualForm) {
    toggleManualBtn.addEventListener('click', function () {
      manualForm.hidden = !manualForm.hidden;
      if (!manualForm.hidden && manualInput) manualInput.focus();
    });
  }

  if (scanQrBtn) {
    scanQrBtn.addEventListener('click', function () {
      postAndroid({ type: 'openScanner' });
    });
  }

  if (manualForm && manualInput) {
    manualForm.addEventListener('submit', async function (event) {
      event.preventDefault();
      if (manualError) manualError.hidden = true;
      var parsed = parseManualInput(manualInput.value);
      if (parsed.error) {
        if (manualError) {
          manualError.textContent = parsed.error;
          manualError.hidden = false;
        }
        return;
      }

      if (parsed.allowCidrs && parsed.allowCidrs.length) {
        allowCidrs = mergeAllowCidrs(allowCidrs, parsed.allowCidrs);
      }
      activePort = parsed.port;
      if (parsed.fqdn) activeName = parsed.fqdn;
      var lanUrl = parsed.ip ? ('https://' + parsed.ip + ':' + parsed.port + '/') : '';

      if (isBuiltin && (parsed.ip || parsed.fqdn)) {
        var builtinPatch = { name: activeName, port: activePort, lastUrl: lanUrl || undefined };
        if (allowCidrs.length) builtinPatch.allowCidrs = allowCidrs.slice();
        saveBuiltinConfig(builtinPatch);
        var bridgePayload = {
          type: 'saveConnectionConfig',
          lanUrl: lanUrl,
          duckdnsDomain: activeName,
          port: activePort,
          caFingerprint: parsed.fp || '',
        };
        if (allowCidrs.length) bridgePayload.allowCidrs = allowCidrs.slice();
        if (parsed.relayUrl) bridgePayload.externalRelayUrl = parsed.relayUrl;
        postAndroid(bridgePayload);
      }

      if (parsed.ip) {
        cancelActiveRequests();
        var mySeq = ++runSeq;
        setStatus('resolving', '正在检测工作台…');
        setTarget(parsed.ip + ':' + parsed.port, '');
        var ok = await probePanel(lanUrl, 1500);
        if (mySeq !== runSeq) return;
        var token = readToken();
        if (ok) enterReachable(parsed.ip, parsed.port, token, '连接就绪，正在进入工作台…', true);
        else showUnreachable(parsed.ip, parsed.port, token);
      } else if (parsed.fqdn) {
        isSetupQuery = false;
        resolvePanel();
      } else if (parsed.relayUrl) {
        navAssign(parsed.relayUrl);
      }
    });
  }

  // --- #store= hardened token deposit flow ---
  var query = new URLSearchParams(location.search);
  var isSetupQuery = query.get('setup') === '1';
  var rawHash = location.hash ? location.hash.slice(1) : '';
  var fragment = new URLSearchParams(rawHash);

  if (fragment.has('store')) {
    // Strip fragment immediately so tokens never linger in address bar or history.
    try { history.replaceState(null, '', location.pathname + location.search); } catch (_e) {}

    var depositToken = fragment.get('store') || '';
    var rawReturn = fragment.get('return') || '';
    var validatedReturn = null;
    if (depositToken && !/\s/.test(depositToken) && rawReturn) {
      validatedReturn = parseAllowedOriginUrl(rawReturn);
      if (validatedReturn && !isBuiltin && validatedReturn.port !== activePort) {
        validatedReturn = null;
      }
    }

    if (!validatedReturn) {
      revealNow();
      setStatus('failed', '返回地址无效或不在允许范围内，请重新打开引导链接');
      if (retryBtn) retryBtn.hidden = false;
      syncActionsVisibility();
      return;
    }

    var savedOk = writeToken(depositToken);
    saveLastEndpoint(validatedReturn.origin);
    var queryTheme = query.get('theme');
    if (queryTheme && VALID_THEME_RE.test(queryTheme)) {
      persistThemeSafe(queryTheme);
    }

    var backTarget = buildTargetUrl(validatedReturn.ip, validatedReturn.port, depositToken);
    pendingTargetHref = backTarget.href;

    if (!savedOk) {
      revealNow();
      setStatus('ready', '当前浏览器已限制本地存储，本次登录无法持久保留，正在返回工作台…');
      setTarget(validatedReturn.ip + ':' + validatedReturn.port, '下次更换网络时可能需要重新登录');
      if (goBtn) {
        goBtn.textContent = '返回工作台';
        goBtn.hidden = false;
      }
      syncActionsVisibility();
      navReplace(backTarget.href);
      return;
    }

    setStatus('ready', '登录状态已接续，正在返回工作台…');
    navReplace(backTarget.href);
    return;
  }

  // --- Normal launch / setup & bfcache recovery ---
  window.addEventListener('pageshow', function (event) {
    if (event && event.persisted && !isSetupQuery) {
      resolvePanel();
    }
  });

  if (isSetupQuery) enterSetupMode();
  else resolvePanel();
})();
