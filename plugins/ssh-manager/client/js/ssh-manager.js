/* global api, state, navigate */
var SshManager = (function () {
  'use strict';
  var current = null;
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function button(action, label, extra) {
    return '<button type="button" class="btn ' + (extra || '') + '" data-action="' + action + '">' + label + '</button>';
  }
  function cleanup() {
    if (!current) return;
    current.disposed = true;
    clearTimeout(current.confirmTimer);
    if (current.closeModal) current.closeModal();
    current.root.remove();
    current = null;
  }
  function message(ctx, text, error) {
    if (ctx.disposed) return;
    var target = ctx.root.querySelector('.ssh-status');
    target.textContent = text;
    target.classList.toggle('ssh-error', !!error);
  }
  function resetDelete(ctx) {
    clearTimeout(ctx.confirmTimer);
    if (ctx.confirmButton && ctx.confirmButton.isConnected) {
      ctx.confirmButton.textContent = 'Delete';
      ctx.confirmButton.classList.remove('ssh-confirm-delete');
    }
    ctx.confirmButton = null;
  }
  async function refresh(ctx) {
    ctx.loading = true;
    drawList(ctx);
    try {
      var response = await api.get('/api/ssh');
      if (ctx.disposed) return;
      ctx.data = response.data;
      ctx.loaded = true;
      if (ctx.loadError) message(ctx, '');
      ctx.loadError = '';
      ctx.root.querySelector('[data-action="add"]').disabled = false;
    } catch (err) {
      ctx.loadError = err.status === 404
        ? 'SSH 接口未加载（404）。请重启面板服务后点击「重新读取」。'
        : err.message;
      message(ctx, ctx.loadError, true);
      throw err;
    } finally {
      ctx.loading = false;
      if (!ctx.disposed) drawList(ctx);
    }
  }
  function drawList(ctx) {
    resetDelete(ctx);
    ctx.root.querySelector('[data-action="add"]').textContent = ctx.tab === 'connections' ? '+ Add connection' : '+ Add keychain';
    ctx.root.querySelectorAll('[data-tab]').forEach(function (tab) {
      var active = tab.dataset.tab === ctx.tab;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    });
    if (!ctx.loaded) {
      ctx.root.querySelector('.ssh-count').textContent = ctx.loading ? '正在读取本地 SSH store…' : 'SSH 数据未加载';
      ctx.root.querySelector('.ssh-list').innerHTML = ctx.loading
        ? '<p class="ssh-muted">正在加载…</p>' : button('retry', '重新读取');
      return;
    }
    var data = ctx.data;
    var query = ctx.query.toLowerCase().trim();
    var matches = function (item) {
      return [item.label, item.group, item.username, item.host, item.port, item.keychainLabel].join(' ').toLowerCase().includes(query);
    };
    var items = data[ctx.tab].filter(matches);
    ctx.root.querySelector('.ssh-count').textContent = data.connections.length + ' connections · ' + data.keychains.length + ' keychains';
    var html = '';
    if (!items.length) {
      html = '<div class="ssh-empty"><span class="ssh-empty-mark" aria-hidden="true">' + (ctx.tab === 'connections' ? '&gt;_' : '•••') + '</span><h2>' +
        (query ? '没有匹配的条目' : ctx.tab === 'connections' ? '保存你的第一个 SSH 连接' : '复用常用账号密码') + '</h2><p>' +
        (query ? '试试连接名称、分组、主机或用户名。' : ctx.tab === 'connections' ? '添加主机，下次直接 Connect。' : '添加 Keychain 后，可在多个 SSH 连接中选择使用。') + '</p></div>';
    } else if (ctx.tab === 'keychains') {
      html = '<div class="ssh-keychains">';
      items.forEach(function (key) {
        html += '<article class="ssh-keychain" data-id="' + esc(key.id) + '"><div class="ssh-row-title"><strong>' + esc(key.label) + '</strong>' +
          '<span class="ssh-muted">' + (key.usedBy || 0) + ' 个连接引用</span></div><code>' + esc(key.username) + '</code>' +
          '<div class="ssh-actions">' + button('edit-keychain', 'Edit') + button('delete-keychain', 'Delete', 'ssh-delete') + '</div></article>';
      });
      html += '</div>';
    } else {
      var groups = new Map();
      items.forEach(function (item) { var group = item.group || ''; if (!groups.has(group)) groups.set(group, []); groups.get(group).push(item); });
      Array.from(groups.keys()).sort(function (a, b) { return a.localeCompare(b); }).forEach(function (group) {
        html += '<details class="ssh-group" data-group="' + esc(group) + '"' + (ctx.collapsed.has(group) && !query ? '' : ' open') + '><summary><span>' + esc(group || 'Ungrouped') + '</span><span class="ssh-group-count">' + groups.get(group).length + '</span></summary><div class="ssh-connections">';
        groups.get(group).forEach(function (item) {
          html += '<article class="ssh-connection" data-id="' + esc(item.id) + '"><div class="ssh-card-heading"><span class="ssh-host-mark" aria-hidden="true">&gt;_</span><h2>' + esc(item.label) + '</h2></div>' +
            '<div class="ssh-address"><code>' + esc(item.username) + '@' + esc(item.host.includes(':') ? '[' + item.host + ']' : item.host) + '</code><span class="ssh-port">:' + item.port + '</span></div>' +
            '<div class="ssh-card-footer"><span class="ssh-muted ssh-key-label">' + esc(item.keychainLabel || '独立凭据') + '</span><div class="ssh-actions">' +
            button('connect', 'Connect', 'btn-primary') + button('edit-connection', 'Edit') + button('delete-connection', 'Delete', 'ssh-delete') + '</div></div></article>';
        });
        html += '</div></details>';
      });
    }
    var list = ctx.root.querySelector('.ssh-list');
    list.innerHTML = html;
    list.querySelectorAll('details').forEach(function (group) {
      group.addEventListener('toggle', function () {
        if (!ctx.query) { if (group.open) ctx.collapsed.delete(group.dataset.group); else ctx.collapsed.add(group.dataset.group); }
      });
    });
  }

  function modal(ctx, title, body, saveText) {
    if (ctx.closeModal) ctx.closeModal();
    var previousFocus = document.activeElement;
    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay ssh-overlay';
    overlay.innerHTML = '<form class="modal-box ssh-dialog" role="dialog" aria-modal="true" aria-labelledby="ssh-dialog-title"><h2 id="ssh-dialog-title">' + esc(title) + '</h2><fieldset>' + body +
      '<p class="ssh-form-status" role="status"></p><p class="ssh-form-error ssh-error" role="alert"></p><div class="modal-actions">' +
      button('cancel', 'Cancel', 'modal-btn') + '<button type="submit" class="modal-btn modal-btn-primary" data-action="save">' + (saveText || 'Save') + '</button></div></fieldset></form>';
    ctx.root.appendChild(overlay);
    var form = overlay.querySelector('form');
    var close = function () {
      form.querySelectorAll('input').forEach(function (input) { input.value = ''; });
      overlay.remove();
      if (ctx.closeModal === close) ctx.closeModal = null;
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
    ctx.closeModal = close;
    overlay.querySelector('[data-action="cancel"]').onclick = close;
    overlay.addEventListener('click', function (event) { if (event.target === overlay && !form.querySelector('fieldset').disabled) close(); });
    overlay.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !form.querySelector('fieldset').disabled) { event.preventDefault(); close(); }
      if (event.key === 'Tab') {
        var focusable = Array.from(form.querySelectorAll('input, button')).filter(function (el) { return !el.disabled && !el.closest('fieldset[disabled]'); });
        if (!focusable.length) { event.preventDefault(); return; }
        var first = focusable[0], last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });
    form.querySelector('input').focus();
    return { form: form, close: close, alive: function () { return !ctx.disposed && overlay.isConnected; } };
  }
  function field(name, label, type, options) {
    return '<label class="ssh-field"><span>' + label + '</span><input class="modal-input" name="' + name + '" type="' + (type || 'text') + '" ' + (options || '') + '></label>';
  }
  function passwordField() {
    return '<div class="ssh-password-field">' + field('password', 'Password', 'password', 'maxlength="4096" autocomplete="new-password"') + button('show-password', '显示', 'ssh-show-password') + '</div>';
  }
  function attachPassword(form) {
    form.querySelector('[data-action="show-password"]').onclick = function (event) {
      var input = form.elements.password;
      input.type = input.type === 'password' ? 'text' : 'password';
      event.currentTarget.textContent = input.type === 'password' ? '显示' : '隐藏';
      event.currentTarget.setAttribute('aria-pressed', String(input.type === 'text'));
    };
  }
  async function formTask(dialog, action) {
    var form = dialog.form;
    if (form.querySelector('fieldset').disabled) return;
    form.querySelector('.ssh-form-error').textContent = '';
    form.querySelector('fieldset').disabled = true;
    form.setAttribute('aria-busy', 'true');
    try { await action(); }
    catch (err) { if (dialog.alive()) form.querySelector('.ssh-form-error').textContent = err.message; }
    finally { form.querySelector('fieldset').disabled = false; form.removeAttribute('aria-busy'); }
  }
  function options(items, property) { return items.map(function (item) { return '<option value="' + esc(property ? item[property] : item) + '"></option>'; }).join(''); }

  function edit(ctx, kind, item) {
    var isConnection = kind === 'connections';
    var initial = item || {};
    var body = '<div class="ssh-form-grid">' + field('label', 'Label', 'text', 'required maxlength="128" autocomplete="off"');
    if (isConnection) body += field('group', 'Group', 'text', 'list="ssh-groups" maxlength="128" autocomplete="off"') +
      field('host', 'IP / Host', 'text', 'required maxlength="253" spellcheck="false" autocomplete="off"') + field('port', 'Port', 'number', 'required min="1" max="65535" step="1"') +
      '</div><datalist id="ssh-groups">' + options(Array.from(new Set(ctx.data.connections.map(function (c) { return c.group; }).filter(Boolean)))) + '</datalist>' +
      '<div class="ssh-credential-block">' + field('keychainLabel', 'Keychain label', 'text', 'list="ssh-keychain-options" maxlength="128" autocomplete="off"') +
      '<datalist id="ssh-keychain-options">' + options(ctx.data.keychains, 'label') + '</datalist><p class="ssh-keychain-hint ssh-muted">选择已有 Keychain，或输入新 label。留空时凭据仅保存在此连接。</p><div class="ssh-form-grid">';
    body += field('username', 'Username', 'text', 'required maxlength="128" autocomplete="off" spellcheck="false"') + passwordField() + '</div>';
    if (isConnection) body += button('save-keychain', 'Save keychain') + '</div>';
    var dialog = modal(ctx, (item ? 'Edit ' : 'Add ') + (isConnection ? 'connection' : 'keychain'), body);
    var form = dialog.form;
    var fields = form.elements;
    ['label', 'group', 'host', 'username', 'password'].forEach(function (name) { if (fields[name]) fields[name].value = initial[name] || ''; });
    if (isConnection) { fields.port.value = initial.port || 22; fields.keychainLabel.value = initial.keychainLabel || ''; }
    attachPassword(form);
    var selected = initial.keychainId ? { id: initial.keychainId, label: initial.keychainLabel, username: initial.username, password: initial.password } : null;
    var selectVersion = 0;
    var selecting = false;
    function keyPayload() { return { label: fields.keychainLabel.value.trim(), username: fields.username.value.trim(), password: fields.password.value }; }
    function hint() {
      form.querySelector('.ssh-keychain-hint').textContent = selected
        ? '此连接引用 Keychain。修改账号密码后点击 Save keychain，会同步影响引用它的连接。'
        : '输入新 label 后 Save 会同时创建 Keychain；也可先点击 Save keychain 单独保存。留空时凭据仅保存在此连接。';
    }
    if (isConnection) {
      hint();
      fields.keychainLabel.addEventListener('input', async function () {
        var version = ++selectVersion;
        selected = null;
        selecting = false;
        fields.username.readOnly = fields.password.readOnly = false;
        var label = fields.keychainLabel.value.trim().toLowerCase();
        var key = ctx.data.keychains.find(function (key) { return key.label.toLowerCase() === label; });
        hint();
        form.querySelector('.ssh-form-error').textContent = '';
        if (!key) return;
        selecting = true;
        fields.username.readOnly = fields.password.readOnly = true;
        try {
          var response = await api.post('/api/ssh/keychains/' + encodeURIComponent(key.id) + '/credentials', {});
          if (!dialog.alive() || version !== selectVersion) return;
          selected = response.data;
          fields.username.value = selected.username;
          fields.password.value = selected.password;
          hint();
        } catch (err) { if (dialog.alive() && version === selectVersion) form.querySelector('.ssh-form-error').textContent = err.message; }
        finally { if (version === selectVersion) { selecting = false; fields.username.readOnly = fields.password.readOnly = false; } }
      });
      form.querySelector('[data-action="save-keychain"]').onclick = function () {
        formTask(dialog, async function () {
          if (selecting) throw new Error('正在读取 Keychain，请稍后保存');
          var payload = keyPayload();
          if (!payload.label || !payload.username) throw new Error('请填写 Keychain label 和 Username');
          var key = ctx.data.keychains.find(function (k) { return k.label.toLowerCase() === payload.label.toLowerCase(); });
          var response = key ? await api.put('/api/ssh/keychains/' + encodeURIComponent(key.id), payload) : await api.post('/api/ssh/keychains', payload);
          if (!dialog.alive()) return;
          selected = Object.assign({}, payload, { id: key ? key.id : response.data.id });
          hint();
          form.querySelector('.ssh-form-status').textContent = 'Keychain 已保存，可在 Keychain 页签查看。';
          await refresh(ctx);
        });
      };
    }
    form.onsubmit = function (event) {
      event.preventDefault();
      formTask(dialog, async function () {
        if (selecting) throw new Error('正在读取 Keychain，请稍后保存');
        var payload = { label: fields.label.value.trim(), username: fields.username.value.trim(), password: fields.password.value };
        if (isConnection) {
          Object.assign(payload, { group: fields.group.value.trim(), host: fields.host.value.trim(), port: Number(fields.port.value), keychainId: null });
          if (selected) {
            if (payload.username !== selected.username || payload.password !== selected.password) throw new Error('账号密码已修改，请先点击 Save keychain，或使用新的 Keychain label');
            payload.keychainId = selected.id;
            delete payload.username; delete payload.password;
          } else if (fields.keychainLabel.value.trim()) payload.keychainLabel = fields.keychainLabel.value.trim();
        }
        if (item) await api.put('/api/ssh/' + kind + '/' + encodeURIComponent(item.id), payload);
        else await api.post('/api/ssh/' + kind, payload);
        if (!dialog.alive()) return;
        dialog.close();
        message(ctx, isConnection ? '连接已保存' : 'Keychain 已保存');
        await refresh(ctx);
      });
    };
  }

  function migrate(ctx, exporting) {
    var body = exporting
      ? field('path', '备份文件路径（面板服务所在电脑）', 'text', 'required spellcheck="false" autocomplete="off"')
      : field('file', '选择加密备份文件', 'file', 'required accept=".aes,.json.aes"');
    body += field('migrationPassword', exporting ? '迁移密码' : '迁移密码（Warp 本机 store 无需填写）', 'password', (exporting ? 'required ' : '') + 'maxlength="1024" autocomplete="new-password"');
    body += '<p class="ssh-muted">' + (exporting ? '使用迁移密码加密 Connections 和 Keychain，可在另一台电脑导入。请妥善保管密码。已有文件会被保留，请使用新文件名。' : '支持面板迁移备份和同一系统用户生成的 ~/.warp/ssh/ssh-store.json.aes。导入会替换当前电脑的数据，建议先导出当前数据。') + '</p>';
    if (!exporting) body += '<label class="ssh-replace"><input name="replace" type="checkbox" required> 我确认替换当前 SSH 管理数据</label>';
    var dialog = modal(ctx, exporting ? 'Export SSH backup' : 'Import SSH backup', body, exporting ? 'Export' : 'Import');
    var form = dialog.form;
    if (exporting) form.elements.path.value = '~/.ssh/ssh-store-export.json.aes';
    form.onsubmit = function (event) {
      event.preventDefault();
      formTask(dialog, async function () {
        var password = form.elements.migrationPassword.value;
        var result;
        if (exporting) result = await api.post('/api/ssh/export', { path: form.elements.path.value.trim(), password: password });
        else {
          var file = form.elements.file.files[0];
          if (!file || file.size > 8 * 1024 * 1024) throw new Error('请选择不超过 8 MB 的加密备份文件');
          if (!form.elements.replace.checked) throw new Error('请先确认替换当前数据');
          result = await api.post('/api/ssh/import', { backup: await file.text(), password: password, replace: true });
        }
        if (!dialog.alive()) return;
        dialog.close();
        message(ctx, exporting ? '备份已保存：' + result.data.path : '已导入 ' + result.data.connections + ' 个连接、' + result.data.keychains + ' 个 Keychain');
        if (!exporting) await refresh(ctx);
      });
    };
  }

  async function render(container) {
    cleanup();
    var root = document.createElement('section');
    root.className = 'ssh-view';
    root.innerHTML = '<header class="ssh-header"><div><div class="ssh-eyebrow">REMOTE ACCESS</div><h1>SSH 管理</h1><p class="ssh-count ssh-muted">正在读取本地 SSH store…</p></div><div class="ssh-actions">' + button('import', 'Import') + button('export', 'Export') + '</div></header>' +
      '<div class="ssh-tabbar"><div class="ssh-tabs" role="tablist" aria-label="SSH 管理"><button type="button" role="tab" data-tab="connections" class="active" aria-selected="true">Connections</button><button type="button" role="tab" data-tab="keychains" aria-selected="false">Keychain</button></div><span class="ssh-encryption">AES-256-GCM · 本地加密</span></div>' +
      '<div class="ssh-toolbar"><input class="modal-input ssh-search" type="search" name="search" aria-label="搜索 SSH 连接或 Keychain" placeholder="搜索名称、分组、主机或用户名…" autocomplete="off">' + button('add', '+ Add connection', 'btn-primary') + '</div>' +
      '<p class="ssh-status" role="status" aria-live="polite"></p><div class="ssh-list"><p class="ssh-muted">正在加载…</p></div>';
    container.replaceChildren(root);
    var ctx = { root: root, data: { connections: [], keychains: [] }, loaded: false, loading: false, loadError: '', tab: 'connections', query: '', collapsed: new Set(), disposed: false, actionVersion: 0 };
    current = ctx;
    root.querySelector('[data-action="add"]').disabled = true;
    root.querySelector('[name="search"]').addEventListener('input', function (event) { ctx.query = event.target.value; drawList(ctx); });
    root.addEventListener('click', async function (event) {
      if (event.target.closest('.ssh-overlay')) return;
      var tab = event.target.closest('[data-tab]');
      if (tab) { ctx.actionVersion++; ctx.tab = tab.dataset.tab; ctx.query = ''; root.querySelector('[name="search"]').value = ''; drawList(ctx); return; }
      var btn = event.target.closest('[data-action]');
      if (!btn || btn.disabled) return;
      var actionVersion = ++ctx.actionVersion;
      var action = btn.dataset.action;
      var article = btn.closest('[data-id]');
      var id = article && article.dataset.id;
      if (ctx.confirmButton !== btn) resetDelete(ctx);
      if (action.indexOf('delete-') === 0 && ctx.confirmButton !== btn) {
        ctx.confirmButton = btn;
        btn.textContent = '确认删除';
        btn.classList.add('ssh-confirm-delete');
        ctx.confirmTimer = setTimeout(function () { resetDelete(ctx); }, 5000);
        return;
      }
      btn.disabled = true;
      try {
        if (action === 'add') edit(ctx, ctx.tab);
        else if (action === 'import' || action === 'export') migrate(ctx, action === 'export');
        else if (action === 'retry') await refresh(ctx);
        else if (action === 'connect') {
          btn.textContent = 'Connecting…';
          var connected = await api.post('/api/ssh/connections/' + encodeURIComponent(id) + '/connect', {});
          if (!ctx.disposed) {
            // Show the group immediately, before the next status snapshot arrives.
            var connection = ctx.data.connections.find(function (item) { return item.id === id; });
            if (connection && typeof state !== 'undefined') {
              var session = state.sessions.find(function (item) { return item.name === connected.data.session; });
              if (!session) { session = { name: connected.data.session, windows: 1 }; state.sessions.push(session); }
              session.sshGroup = connection.group || 'Ungrouped';
            }
            if (window.MsApp && typeof window.MsApp.openSshTerminal === 'function') {
              await window.MsApp.openSshTerminal(connected.data);
            } else {
              navigate('terminal', { currentSession: connected.data.session, currentWindow: connected.data.window, currentPane: connected.data.pane });
            }
          }
        } else {
          var kind = action.endsWith('keychain') ? 'keychains' : 'connections';
          if (action.startsWith('edit-')) {
            var detail = await api.post('/api/ssh/' + kind + '/' + encodeURIComponent(id) + '/credentials', {});
            if (!ctx.disposed && actionVersion === ctx.actionVersion) edit(ctx, kind, detail.data);
          } else if (action.startsWith('delete-')) {
            resetDelete(ctx);
            await api.delete('/api/ssh/' + kind + '/' + encodeURIComponent(id));
            message(ctx, kind === 'keychains' ? 'Keychain 已删除' : '连接已删除');
            await refresh(ctx);
          }
        }
      } catch (err) { if (action !== 'retry') message(ctx, err.message, true); }
      finally { btn.disabled = false; if (action === 'connect') btn.textContent = 'Connect'; }
    });
    try { await refresh(ctx); }
    catch (_err) { /* refresh displays the read error and retry control. */ }
  }
  return { render: render, cleanup: cleanup };
})();
