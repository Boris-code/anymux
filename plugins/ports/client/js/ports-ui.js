/* global Blocks, PanelSlots, AppShell, Api */
(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.PanelSlots || !window.Blocks) return;

  function openPortsModal() {
    var existing = document.getElementById('ports-modal-backdrop');
    if (existing) existing.remove();
    var prevFocus = document.activeElement;
    var ctx = window.Blocks.ui.currentContext ? window.Blocks.ui.currentContext() : {};
    var serverId = ctx.serverId || (window.Api?.activeServerId?.() || 'local');
    var client = window.Blocks.ui.client(serverId);

    var backdrop = document.createElement('div');
    backdrop.id = 'ports-modal-backdrop';
    backdrop.className = 'ms-modal-backdrop';
    var modal = document.createElement('div');
    modal.className = 'ms-modal ports-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', '监听端口');
    modal.innerHTML = '<div class="ports-head"><strong>监听端口</strong><div class="ports-head-actions"><button type="button" class="ms-btn" data-ports-refresh>刷新</button><button type="button" class="ms-btn" data-ports-close>关闭</button></div></div><div class="ports-list" data-ports-list>正在扫描…</div>';
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    function onKeyDown(e) {
      if (e.key === 'Escape' && !document.querySelector('.modal-overlay')) {
        e.preventDefault();
        close();
      }
    }
    function close() {
      document.removeEventListener('keydown', onKeyDown, true);
      backdrop.remove();
      if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') prevFocus.focus();
    }
    document.addEventListener('keydown', onKeyDown, true);
    var closeBtn = modal.querySelector('[data-ports-close]');
    closeBtn.addEventListener('click', close);
    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) close(); });
    modal.querySelector('[data-ports-refresh]').focus();

    function load() {
      var listEl = modal.querySelector('[data-ports-list]');
      var ownPort = serverId === 'local' ? Number(window.location && window.location.port) : 0;
      client.get('/api/ports').then(function (data) {
        var listeners = (data.listeners || []).filter(function (entry) {
          return entry && entry.port && entry.port !== ownPort;
        });
        listEl.replaceChildren();
        if (!listeners.length) {
          listEl.textContent = '未检测到用户空间监听端口 (>1024)。';
          return;
        }
        listeners.forEach(function (entry) {
          var row = document.createElement('div');
          row.className = 'ports-row';
          var meta = document.createElement('div');
          meta.className = 'ports-meta';
          var title = document.createElement('strong');
          title.textContent = ':' + entry.port + (entry.command ? ' · ' + entry.command : '');
          var sub = document.createElement('small');
          sub.textContent = 'PID ' + entry.pid + ' · ' + (entry.address || 'localhost');
          meta.append(title, sub);
          var actions = document.createElement('div');
          actions.className = 'ports-actions';
          var addr = String(entry.address || '').toLowerCase();
          var isLoopback = !addr || addr.startsWith('127.') || addr === '::1' || addr === '[::1]' || addr === 'localhost' || addr.startsWith('127.0.0.1:') || addr.startsWith('[::1]:');
          if (serverId !== 'local' && isLoopback) {
            var forwardCmd = 'ssh -N -L ' + entry.port + ':127.0.0.1:' + entry.port + ' ' + serverId;
            var copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'ms-btn';
            copyBtn.textContent = '复制转发';
            copyBtn.title = forwardCmd;
            copyBtn.addEventListener('click', function () {
              if (window._copyToClipboard) window._copyToClipboard(forwardCmd);
              else if (navigator.clipboard?.writeText) navigator.clipboard.writeText(forwardCmd).catch(function () {});
              window.Blocks?.ui?.toast?.('已复制端口转发命令：' + forwardCmd);
            });
            actions.appendChild(copyBtn);
          }
          var openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'ms-btn';
          openBtn.textContent = '在浏览器块打开';
          openBtn.addEventListener('click', function () {
            close();
            window.Blocks.openBrowser?.('http://localhost:' + entry.port);
          });
          actions.appendChild(openBtn);
          row.append(meta, actions);
          listEl.appendChild(row);
        });
      }).catch(function (err) {
        listEl.textContent = '扫描失败：' + (err.message || '');
      });
    }

    modal.querySelector('[data-ports-refresh]').addEventListener('click', load);
    load();
  }

  PanelSlots.commands.register({
    id: 'ports',
    order: 27,
    group: 'block',
    title: '监听端口',
    icon: 'plug',
    run: openPortsModal,
    keywords: 'ports dev server localhost lsof ss netstat 端口 预览',
  });
})();
