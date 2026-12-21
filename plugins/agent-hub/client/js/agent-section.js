// A server's Agent console, put on the server page through PanelSlots
// (plugins/ui/client/js/slots.js). The former Claude and Codex usage pages
// lead here.

(function (global) {
  'use strict';
  if (!global.PanelSlots) return;

  function hub() {
    return global.AgentHub && typeof global.AgentHub.renderSkeleton === 'function' ? global.AgentHub : null;
  }

  global.PanelSlots.serverSections.register({
    id: 'agents',
    label: 'Agent 控制台',
    order: 20,
    aliases: ['claude', 'codex'],
    monitor: true,
    visible: function (ui) {
      var hasHub = !global.PanelSlots.hasPlugin || global.PanelSlots.hasPlugin('agent-hub', global.Api && typeof global.Api.activeServerId === 'function' ? global.Api.activeServerId() : 'local');
      return ui.showAgents !== false && hasHub;
    },
    render: function () {
      var agents = hub();
      if (!agents) return '<div class="ms-card empty"><h3>Agent 控制台组件未加载</h3></div>';
      return '<div class="section local-agent-host">' + agents.renderSkeleton() + '</div>';
    },
    mount: function () {
      var agents = hub();
      if (!agents || typeof agents.start !== 'function' || !global.document.getElementById('agent-hub')) return false;
      agents.start();
      return true;
    },
    unmount: function () {
      var agents = hub();
      if (agents && typeof agents.stop === 'function') agents.stop();
    },
  });

  if (global.PanelSlots.commands && typeof global.PanelSlots.commands.register === 'function') {
    global.PanelSlots.commands.register({
      id: 'agent-console',
      order: 72,
      group: 'block',
      title: 'Agent 控制台',
      icon: 'cpu',
      keys: 'Alt+Shift+U',
      code: 'KeyU',
      keywords: 'agent quota usage claude codex gemini copilot 余量 配额 额度',
      run: function () {
        if (global.Router && global.Api) {
          global.Router.go({ name: 'server', params: { serverId: global.Api.activeServerId(), section: 'agents' } });
        }
      },
    });
  }
})(typeof window !== 'undefined' ? window : globalThis);
