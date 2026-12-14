/* global Blocks, BlockHost, Api, PanelSlots */

// The browser block (hosted by BlockHost, plugins/ui): a page of this
// machine's localhost or any URL beside the terminal, its command
// (Alt+Shift+B, the palette), and `anymux open <url>` from a pane.

(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.Blocks || !window.BlockHost || !window.PanelSlots) return;

  var ui = Blocks.ui;
  var el = ui.el, button = ui.button, iconButton = ui.iconButton, icon = Blocks.icon;
  var toast = ui.toast, errorText = ui.errorText;

  var LOOPBACK_HOSTS = { localhost: true, '127.0.0.1': true, '::1': true, '[::1]': true, '0.0.0.0': true };
  var VIEWPORTS = [
    { id: 'auto', label: '自适应', title: '自适应宽度', width: 0, height: 0 },
    { id: 'mobile', label: '390', title: '手机视口 390×844', width: 390, height: 844 },
    { id: 'tablet', label: '768', title: '平板视口 768×1024', width: 768, height: 1024 },
  ];
  var SANDBOX_DEV = 'allow-scripts allow-forms allow-same-origin allow-popups allow-modals allow-downloads';
  var SANDBOX_PREVIEW = 'allow-scripts allow-forms';

  function currentContext() {
    var ctx = ui.currentContext ? ui.currentContext() : {};
    var serverId = (ctx && ctx.serverId) || (window.Api && Api.activeServerId && Api.activeServerId()) || 'local';
    return { paneId: (ctx && ctx.paneId) || '', serverId: serverId };
  }

  function ownPanelPort() {
    var port = Number(window.location && window.location.port);
    return Number.isInteger(port) && port > 0 ? port : 0;
  }

  function isLoopbackAddress(address) {
    var raw = String(address || '').trim().toLowerCase();
    if (!raw || raw.startsWith('127.') || raw === '::1' || raw === '[::1]' || raw === 'localhost') return true;
    return raw.startsWith('127.0.0.1:') || raw.startsWith('[::1]:');
  }

  function resolveServer(serverId) {
    if (!serverId || serverId === 'local') return null;
    if (window.AppShell && typeof window.AppShell.server === 'function') {
      var fromShell = window.AppShell.server(serverId);
      if (fromShell) return fromShell;
    }
    var st = window.Store && typeof window.Store.getState === 'function' ? window.Store.getState() : null;
    return (st && st.entities && st.entities.serversById && st.entities.serversById[serverId]) || null;
  }

  function buildSshForwardCommand(server, port, fallbackId) {
    var addr = (server && server.address) || {};
    var ssh = (server && server.ssh) || {};
    var host = addr.host || ssh.host || ssh.configHost || (server && server.name) || fallbackId;
    var user = addr.user || ssh.user || '';
    var target = user ? (user + '@' + host) : host;
    var sshPort = Number(addr.port || ssh.port);
    var portFlag = Number.isInteger(sshPort) && sshPort > 0 && sshPort !== 22 ? (' -p ' + sshPort) : '';
    return 'ssh -N' + portFlag + ' -L ' + port + ':127.0.0.1:' + port + ' ' + target;
  }

  function formatHostForUrl(host) {
    var h = String(host || '').trim();
    if (!h) return 'localhost';
    if (h.indexOf(':') !== -1 && h.charAt(0) !== '[') return '[' + h + ']';
    return h;
  }

  function buildBrowserUrl(serverId, server, entry, isLoopback) {
    if (serverId === 'local' || isLoopback) {
      return 'http://localhost:' + entry.port;
    }
    var addr = (server && server.address) || {};
    var ssh = (server && server.ssh) || {};
    var host = addr.host || ssh.host || '';
    if (!host) {
      var rawAddr = String(entry.address || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      if (rawAddr && rawAddr !== '*' && rawAddr !== '0.0.0.0' && rawAddr !== '::') host = rawAddr;
    }
    return 'http://' + formatHostForUrl(host || 'localhost') + ':' + entry.port;
  }

  function normalizeUrl(value) {
    value = String(value || '').trim();
    if (!value) return '';
    if (value.startsWith('/p/')) return value;
    var portOnly = /^:?(\d{2,5})(?:([/?#].*))?$/.exec(value);
    if (portOnly) {
      var port = Number(portOnly[1]);
      if (port >= 1 && port <= 65535) {
        return 'http://localhost:' + port + (portOnly[2] || '');
      }
    }
    if (/^(javascript|data|vbscript|file):/i.test(value)) return '';
    if (/^https?:\/\//i.test(value)) return value;
    if (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(value)) return 'http://' + value;
    return 'https://' + value;
  }

  function parseTargetUrl(target) {
    try {
      return new URL(target, window.location ? window.location.href : 'http://localhost');
    } catch (_) {
      return null;
    }
  }

  function isPanelSelfUrl(target) {
    var origin = window.location && window.location.origin;
    if (!origin || origin === 'null') return false;
    var parsed = parseTargetUrl(target);
    if (!parsed) return false;
    if (parsed.origin !== origin) return false;
    return !parsed.pathname.startsWith('/p/');
  }

  function isCapabilityPreviewUrl(target) {
    var parsed = parseTargetUrl(target);
    if (!parsed) return false;
    var origin = window.location && window.location.origin;
    return parsed.pathname.startsWith('/p/') && (!origin || origin === 'null' || parsed.origin === origin);
  }

  function isMixedContentBlocked(target) {
    if (!window.location || window.location.protocol !== 'https:') return false;
    var parsed = parseTargetUrl(target);
    if (!parsed || parsed.protocol !== 'http:') return false;
    return !LOOPBACK_HOSTS[String(parsed.hostname || '').toLowerCase()];
  }

  function detectedPorts(serverId) {
    var data = window.__anymuxStatus;
    var seen = {};
    var out = [];
    var skipPort = serverId === 'local' ? ownPanelPort() : 0;
    ((data && data.sessions) || []).forEach(function (session) {
      (session.windowDetails || []).forEach(function (win) {
        (win.panes || []).forEach(function (pane) {
          (pane.ports || []).forEach(function (port) {
            if (!port || port === skipPort || seen[port]) return;
            seen[port] = true;
            out.push({ port: port, command: pane.command || '', window: win.name || '', session: session.name || '' });
          });
        });
      });
    });
    return out.sort(function (a, b) { return a.port - b.port; });
  }

  function mergePortSources(statusPorts, apiData, serverId) {
    var skipPort = serverId === 'local' ? ownPanelPort() : 0;
    var byPort = {};
    (statusPorts || []).forEach(function (p) {
      if (!p || !p.port || p.port === skipPort) return;
      byPort[p.port] = Object.assign({}, p);
    });
    if (apiData && apiData.byPane) {
      Object.values(apiData.byPane).forEach(function (paneInfo) {
        (paneInfo.ports || []).forEach(function (port) {
          if (!port || port === skipPort) return;
          var prev = byPort[port] || { port: port };
          byPort[port] = {
            port: port,
            command: prev.command || paneInfo.command || '',
            window: prev.window || paneInfo.windowName || '',
            session: prev.session || paneInfo.sessionName || '',
            address: prev.address || '',
          };
        });
      });
    }
    ((apiData && apiData.listeners) || []).forEach(function (listener) {
      var port = listener && listener.port;
      if (!port || port === skipPort) return;
      var prev = byPort[port] || { port: port };
      byPort[port] = {
        port: port,
        command: prev.command || listener.command || '',
        window: prev.window || '',
        session: prev.session || '',
        address: listener.address || prev.address || '',
      };
    });
    return Object.values(byPort).sort(function (a, b) { return a.port - b.port; });
  }

  // ===========================================================================
  // Browser block
  // ===========================================================================

  function browserBlock(api) {
    var root = el('div', 'browser-block');
    var bar = el('form', 'blk-toolbar browser-bar');
    var back = iconButton('chevronLeft', '后退', function () { go(index - 1); });
    var forward = iconButton('chevronRight', '前进', function () { go(index + 1); }, 'browser-nav-forward');
    var reload = iconButton('refresh', '重新加载', function () { reloadFrame(); });
    var homeBtn = iconButton('plug', '本机服务与首页', function () { toggleStartView(); });
    var field = el('div', 'browser-url');
    field.innerHTML = icon('browser');
    var input = el('input', 'browser-input');
    input.type = 'text';
    input.placeholder = '网址或端口，如 3000';
    input.setAttribute('aria-label', '网址');
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.setAttribute('data-autofocus', '');
    field.appendChild(input);

    var viewportIndex = 0;
    var viewportBtn = button(VIEWPORTS[0].label, function () { cycleViewport(); }, { className: 'browser-viewport-btn' });
    viewportBtn.title = VIEWPORTS[0].title;
    viewportBtn.setAttribute('aria-label', VIEWPORTS[0].title);

    var external = iconButton('external', '在新标签页打开', function () {
      var target = history[index];
      if (target) window.open(target, '_blank', 'noopener');
    });
    var grabBtn = iconButton('code', '抓取元素上下文到终端', function () { grabElementToTerminal(); });
    bar.append(back, forward, reload, homeBtn, field, viewportBtn, grabBtn, external);

    var stage = el('div', 'browser-stage');
    var banner = el('div', 'browser-banner');
    banner.hidden = true;
    var frameWrap = el('div', 'browser-frame-wrap');
    var frame = el('iframe', 'browser-frame');
    frame.setAttribute('sandbox', SANDBOX_DEV);
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = '网页';
    frameWrap.appendChild(frame);
    var start = el('div', 'browser-start');
    stage.append(banner, start, frameWrap);
    root.append(bar, stage);

    var history = [];
    var index = -1;
    var showingStart = true;
    var loadTimer = null;
    var reloadTimer = null;
    var reloadingBlank = false;
    var reloadTarget = null;
    var portsSeq = 0;
    var livePortsData = null;

    function cancelPendingReload() {
      if (reloadTimer) {
        clearTimeout(reloadTimer);
        reloadTimer = null;
      }
      reloadingBlank = false;
      reloadTarget = null;
    }

    function setLoading(active) {
      if (loadTimer) {
        clearTimeout(loadTimer);
        loadTimer = null;
      }
      stage.classList.toggle('is-loading', !!active);
      if (active) {
        loadTimer = setTimeout(function () {
          loadTimer = null;
          stage.classList.remove('is-loading');
        }, 15000);
      }
    }

    frame.addEventListener('load', function () {
      if (reloadingBlank) {
        var nextTarget = reloadTarget;
        cancelPendingReload();
        if (nextTarget && history[index] === nextTarget) {
          frame.src = nextTarget;
          return;
        }
      }
      setLoading(false);
    });
    frame.addEventListener('error', function () {
      cancelPendingReload();
      setLoading(false);
    });

    function showBanner(message, actionLabel, onAction) {
      banner.replaceChildren();
      if (!message) {
        banner.hidden = true;
        return;
      }
      banner.appendChild(el('span', 'browser-banner-text', message));
      if (actionLabel && onAction) {
        banner.appendChild(button(actionLabel, onAction, { className: 'browser-banner-btn' }));
      }
      banner.hidden = false;
    }

    function applyViewportScale() {
      var preset = VIEWPORTS[viewportIndex];
      var framed = preset.width > 0 && !showingStart;
      stage.classList.toggle('is-framed', framed);
      if (!framed) {
        frameWrap.style.width = '';
        frameWrap.style.height = '';
        frameWrap.style.transform = '';
        return;
      }
      var availW = Math.max(240, (stage.clientWidth || preset.width) - 24);
      var availH = Math.max(240, (stage.clientHeight || preset.height) - 24);
      var scale = Math.min(1, availW / preset.width, availH / preset.height);
      frameWrap.style.width = preset.width + 'px';
      frameWrap.style.height = preset.height + 'px';
      frameWrap.style.transform = scale < 0.999 ? 'scale(' + scale.toFixed(4) + ')' : '';
    }

    var resizeObserver = null;
    if (typeof window.ResizeObserver === 'function') {
      resizeObserver = new window.ResizeObserver(applyViewportScale);
      resizeObserver.observe(stage);
    }

    function cycleViewport() {
      viewportIndex = (viewportIndex + 1) % VIEWPORTS.length;
      var preset = VIEWPORTS[viewportIndex];
      var labelNode = viewportBtn.querySelector('.blk-btn-label');
      if (labelNode) labelNode.textContent = preset.label;
      else viewportBtn.textContent = preset.label;
      viewportBtn.title = preset.title;
      viewportBtn.setAttribute('aria-label', preset.title);
      applyViewportScale();
    }

    function loadFrameUrl(target) {
      if (!target) return;
      cancelPendingReload();
      if (isPanelSelfUrl(target)) {
        setLoading(false);
        showBanner('不能在浏览器块中嵌套面板自身页面。', '在新标签页打开', function () {
          window.open(target, '_blank', 'noopener');
        });
        return;
      }
      frame.setAttribute('sandbox', isCapabilityPreviewUrl(target) ? SANDBOX_PREVIEW : SANDBOX_DEV);
      if (isMixedContentBlocked(target)) {
        showBanner('当前面板为 HTTPS，浏览器会拦截非本机 HTTP 内嵌。', '在新标签页打开', function () {
          window.open(target, '_blank', 'noopener');
        });
      } else {
        showBanner(null);
      }
      setLoading(true);
      frame.src = target;
    }

    function reloadFrame() {
      var current = history[index];
      if (!current) return;
      cancelPendingReload();
      setLoading(true);
      try {
        if (frame.contentWindow && frame.contentWindow.location) {
          frame.contentWindow.location.reload();
          return;
        }
      } catch (_) { /* cross-origin iframe */ }
      reloadingBlank = true;
      reloadTarget = current;
      frame.src = 'about:blank';
      reloadTimer = setTimeout(function () {
        var nextTarget = reloadTarget;
        cancelPendingReload();
        if (nextTarget && history[index] === nextTarget) frame.src = nextTarget;
      }, 50);
    }

    function render() {
      back.disabled = index <= 0;
      forward.disabled = index >= history.length - 1;
      reload.disabled = external.disabled = index < 0;
      var current = history[index];
      var showHome = showingStart || !current;
      grabBtn.disabled = showHome;
      start.hidden = !showHome;
      frameWrap.hidden = showHome;
      homeBtn.classList.toggle('is-active', showHome);
      homeBtn.setAttribute('aria-pressed', String(showHome));
      if (current && !showHome) {
        input.value = current;
        var host = current.replace(/^https?:\/\//, '').split('/')[0];
        api.setTitle(host || '浏览器');
        api.setSubtitle('');
      } else {
        if (!current) input.value = '';
        showBanner(null);
        api.setTitle('浏览器');
        renderStart();
      }
      applyViewportScale();
    }

    function toggleStartView() {
      if (!history[index]) {
        showingStart = true;
        renderStart({ refresh: true });
        return;
      }
      showingStart = !showingStart;
      render();
    }

    function go(next) {
      if (next < 0 || next >= history.length) return;
      index = next;
      showingStart = false;
      loadFrameUrl(history[index]);
      render();
    }

    function navigate(value) {
      var target = normalizeUrl(value);
      if (!target) {
        render();
        if (String(value || '').trim()) {
          showBanner('仅支持 http://、https:// 或端口号（如 3000）。');
        }
        return;
      }
      if (isPanelSelfUrl(target)) {
        render();
        showBanner('不能在浏览器块中嵌套面板自身页面。', '在新标签页打开', function () {
          window.open(target, '_blank', 'noopener');
        });
        return;
      }
      history = history.slice(0, index + 1);
      history.push(target);
      index = history.length - 1;
      showingStart = false;
      loadFrameUrl(target);
      api.setParams({ url: target });
      render();
    }

    function renderPortList(box, ports, serverId) {
      box.replaceChildren();
      var server = resolveServer(serverId);
      var serverLabel = (server && server.name) || serverId;
      var head = el('div', 'browser-ports-head');
      head.appendChild(el('span', 'blk-menu-section', serverId === 'local' ? '本机监听服务' : '远端监听端口 (' + serverLabel + ')'));
      var refreshPorts = iconButton('refresh', '刷新端口', function () { renderStart({ refresh: true }); });
      head.appendChild(refreshPorts);
      box.appendChild(head);

      if (!ports.length) {
        box.appendChild(ui.emptyState('browser', '未检测到监听端口', ''));
        return;
      }

      ports.forEach(function (p) {
        var row = el('div', 'browser-port-row');
        var loopback = isLoopbackAddress(p.address);
        var targetUrl = buildBrowserUrl(serverId, server, p, loopback);
        var displayLabel = targetUrl.replace(/^https?:\/\//, '');
        var chip = button(displayLabel, function () { navigate(targetUrl); }, { icon: 'plug', className: 'browser-port' });
        var meta = [p.command, p.window].filter(Boolean).join(' · ');
        if (meta) chip.appendChild(el('span', 'blk-muted', meta));
        row.appendChild(chip);
        if (serverId !== 'local') {
          var forwardCmd = buildSshForwardCommand(server, p.port, serverId);
          var copyBtn = button('转发', function () {
            if (window._copyToClipboard) window._copyToClipboard(forwardCmd);
            else if (navigator.clipboard?.writeText) navigator.clipboard.writeText(forwardCmd).catch(function () {});
            toast('已复制端口转发命令：' + forwardCmd);
          }, { className: 'browser-port-ssh' });
          copyBtn.title = forwardCmd;
          row.appendChild(copyBtn);
        }
        box.appendChild(row);
      });
    }

    function refreshLivePorts(box, serverId) {
      if (!ui.client) return;
      var seq = ++portsSeq;
      var client = ui.client(serverId);
      if (!client || typeof client.get !== 'function') return;
      client.get('/api/ports').then(function (data) {
        if (seq !== portsSeq || !start.isConnected) return;
        livePortsData = { serverId: serverId, data: data };
        var merged = mergePortSources(detectedPorts(serverId), data, serverId);
        renderPortList(box, merged, serverId);
      }).catch(function () { /* keep status-based port list */ });
    }

    function renderStart(opts) {
      var ctx = currentContext();
      var serverId = ctx.serverId;
      start.replaceChildren();
      var box = el('div', 'browser-ports');
      var cached = livePortsData && livePortsData.serverId === serverId ? livePortsData.data : null;
      var initialPorts = mergePortSources(detectedPorts(serverId), cached, serverId);
      renderPortList(box, initialPorts, serverId);
      start.appendChild(box);
      if (opts?.refresh || !cached) {
        refreshLivePorts(box, serverId);
      }
    }

    bar.addEventListener('submit', function (e) { e.preventDefault(); navigate(input.value); });
    input.addEventListener('focus', function () { input.select(); });

    function grabElementToTerminal() {
      if (showingStart || !history[index]) return;
      var ctx = currentContext();
      var paneId = ctx.paneId;
      var serverId = ctx.serverId;
      var client = ui.client(serverId);
      var payload = { url: history[index] || input.value || '', selector: '', tag: '', role: '', text: '' };
      try {
        var doc = frame.contentDocument;
        if (doc) {
          var sel = doc.getSelection && doc.getSelection().toString();
          var active = doc.activeElement;
          if (active && active !== doc.body) {
            payload.tag = active.tagName;
            payload.role = active.getAttribute('role') || '';
            payload.selector = active.id ? ('#' + active.id) : active.tagName.toLowerCase();
            payload.text = sel || active.innerText || active.textContent || '';
          } else if (sel) {
            payload.text = sel;
          }
        }
      } catch { /* cross-origin iframe: fall back to manual prompt */ }

      var ready = (!payload.selector && !payload.text && typeof ui.promptText === 'function')
        ? ui.promptText({
            title: '补充元素上下文',
            message: '跨域页面无法直接读取 DOM，请输入 CSS 选择器或要点描述。',
            placeholder: '例如 #submit-btn',
            confirmLabel: '发送到终端',
          }).then(function (manual) {
            if (manual === null) return null;
            payload.selector = String(manual).trim();
            return payload;
          })
        : Promise.resolve(payload);

      ready.then(function (finalPayload) {
        if (!finalPayload) return null;
        return client.send('POST', '/api/browser/grab-format', finalPayload).then(function (res) {
          var note = res?.note || '';
          if (!note) return;
          if (paneId) {
            return client.send('POST', '/api/agent-docs/prefill', { paneId: paneId, text: note }).then(function () {
              toast('已将元素上下文填入终端');
            });
          }
          window._copyToClipboard?.(note);
          toast('未检测到目标终端，已复制到剪贴板');
        });
      }).catch(function (err) {
        toast('抓取失败：' + errorText(err), { error: true });
      });
    }

    if (api.params.url) navigate(api.params.url); else render();
    return {
      el: root,
      toolbar: bar,
      update: function (params) { if (params && params.url) navigate(params.url); },
      onShow: function () { if (showingStart || index < 0) renderStart({ refresh: true }); },
      dispose: function () {
        cancelPendingReload();
        if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
        if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
      },
    };
  }

  BlockHost.register('browser', {
    title: '浏览器',
    icon: 'browser',
    key: function () { return 'browser'; },
    create: browserBlock,
  });

  PanelSlots.commands.register({ id: 'browser', order: 60, group: 'block', title: '浏览器', icon: 'browser', keys: 'Alt+Shift+B', code: 'KeyB', run: function () { BlockHost.open('browser', {}); }, keywords: 'browser web url localhost 网页 预览' });
  Blocks.openBrowser = function (url) { return BlockHost.open('browser', url ? { url: url } : {}); };
  PanelSlots.openers.register({ id: 'open-url', run: function (event) { BlockHost.open('browser', { url: event.url }); } });
})();
