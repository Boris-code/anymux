// Panel plugins, as a panel of the management centre (PanelSlots.managementPanels,
// plugins/ui/client/js/management-page.js): install, enable, update and remove
// the reviewed packages (/api/plugins), and how an agent connects to their tools.

(function (global) {
  'use strict';
  if (!global.PanelSlots) return;

  const esc = (text) => global.AppShell.escape(text);
  const button = (label, action, extra = '', variant = '') => '<button type="button" class="ms-btn'
    + (variant ? ' ' + variant : '') + '" data-managed="' + action + '"'
    + (extra ? ' ' + extra : '') + '>' + esc(label) + '</button>';

  async function confirmDestructive(options) {
    if (typeof global.showConfirm === 'function') return Boolean(await global.showConfirm(options));
    if (global.Blocks && global.Blocks.ui && typeof global.Blocks.ui.confirmAction === 'function') {
      return Boolean(await global.Blocks.ui.confirmAction({
        title: options.title,
        message: options.message,
        confirmLabel: options.confirmText,
        danger: options.danger,
      }));
    }
    return true;
  }

  function pluginStatusBadge(plugin) {
    if (plugin.enabled) return '<span class="ms-badge green">已启用</span>';
    if (plugin.installed) return '<span class="ms-badge yellow">已停用</span>';
    return '<span class="ms-badge muted">未安装</span>';
  }

  function pluginCard(plugin) {
    return '<div class="ms-card managed-card">'
      + '<div class="managed-plugin-head"><h3>' + esc(plugin.name) + ' <small>v' + esc(plugin.installedVersion || plugin.version) + '</small></h3>'
      + pluginStatusBadge(plugin) + '</div>'
      + (plugin.description ? '<p>' + esc(plugin.description) + '</p>' : '')
      + '<div class="managed-actions">'
      + (plugin.installed
        ? button(plugin.enabled ? '停用' : '启用', 'plugin-' + (plugin.enabled ? 'disable' : 'enable'), 'data-id="' + esc(plugin.id) + '"')
          + button('卸载', 'plugin-uninstall', 'data-id="' + esc(plugin.id) + '" data-name="' + esc(plugin.name) + '"', 'danger')
        : button('安装并启用', 'plugin-install', 'data-id="' + esc(plugin.id) + '"', 'primary'))
      + (plugin.enabled ? button('Agent 接入配置', 'connection', 'data-id="' + esc(plugin.id) + '"') : '')
      + (plugin.installed ? button('更新插件', 'plugin-update', 'data-id="' + esc(plugin.id) + '"') : '')
      + '</div><div data-connection="' + esc(plugin.id) + '"></div></div>';
  }

  async function mount(host, page) {
    const remount = () => mount(host, page);
    host.innerHTML = '<p role="status">正在读取管理状态…</p>';
    let plugins;
    try {
      plugins = await global.Api.get('/api/plugins');
    } catch (error) {
      if (host.isConnected) host.innerHTML = '<p role="alert">' + esc(error.message) + '</p>' + button('重试', 'refresh');
      host.onclick = (event) => {
        if (event.target.closest('[data-managed="refresh"]')) remount();
      };
      return;
    }
    if (!host.isConnected) return;
    host.innerHTML = '<div class="section"><div class="section-head"><h3>插件</h3></div>'
      + plugins.plugins.map(pluginCard).join('') + '</div>';

    host.onclick = async (event) => {
      const target = event.target.closest('[data-managed]');
      if (!target || target.disabled) return;
      const action = target.dataset.managed;
      target.disabled = true;
      try {
        if (action === 'refresh') { await remount(); return; }
        if (action === 'connection') {
          const data = await global.Api.get('/api/plugins/' + target.dataset.id + '/connection');
          const container = host.querySelector('[data-connection="' + target.dataset.id + '"]');
          container.innerHTML = '<p>MCP 地址（Streamable HTTP）</p><pre>' + esc(data.url) + '</pre><pre>' + esc(JSON.stringify(data.config, null, 2))
            + '</pre><p>开启认证时请在客户端配置 Bearer token；此处不导出凭据。</p>'
            + button('下载 SKILL.md', 'download-skill', 'data-id="' + esc(target.dataset.id) + '"');
          container.dataset.skill = data.skill;
          return;
        }
        if (action === 'download-skill') {
          const container = host.querySelector('[data-connection="' + target.dataset.id + '"]');
          const url = URL.createObjectURL(new Blob([container.dataset.skill], { type: 'text/markdown' }));
          const link = global.document.createElement('a');
          link.href = url; link.download = 'SKILL.md'; link.click(); URL.revokeObjectURL(url);
          return;
        }
        if (action === 'plugin-uninstall') {
          const ok = await confirmDestructive({
            title: '卸载插件',
            message: '确定卸载插件“' + (target.dataset.name || target.dataset.id) + '”？',
            confirmText: '卸载',
            danger: true,
          });
          if (!ok) return;
        }
        await global.Api.post('/api/plugins/' + target.dataset.id + '/' + action.slice(7));
        global.AppShell.toast('操作完成');
        await remount();
      } catch (error) {
        await remount();
        page.feedback(error.message);
        global.AppShell.toast(error.message);
      } finally { target.disabled = false; }
    };
  }

  global.PanelSlots.managementPanels.register({ id: 'plugins', order: 20, mount: mount });
})(typeof window !== 'undefined' ? window : globalThis);
