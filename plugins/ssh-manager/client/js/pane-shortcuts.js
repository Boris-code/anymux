(function (global) {
  var busy = false;

  async function run(direction) {
    var route = global.Router.current();
    if (route.name === 'workbench' && global.Workbench) {
      var workbench = global.Workbench;
      if (direction) return workbench.split(direction, null, { label: '' });
      var focused = await workbench.focusedContext();
      var result = await global.Api.get(global.Api.workspaceUrl(focused.serverId,
        '/windows/' + encodeURIComponent(focused.windowId) + '/panes'));
      if (workbench.currentContext().key !== focused.key) return;
      if ((result.panes || []).length > 1) return workbench.closePane(focused.paneId);
      return;
    }
    var state = global.state;
    var target = global.TerminalTarget;
    if (!state || !target || !target.supportsTmuxActions()) return;
    var serverId = target.serverId, windowId = target.windowId;
    var panes = await target.listPanes(state.currentSession, state.currentWindow);
    if (global.Router.current().name !== 'terminal' || target.serverId !== serverId || target.windowId !== windowId) return;
    var pane = panes.find(function (item) { return item.active; }) || panes.find(function (item) { return item.id === state.currentPane; });
    if (!pane) return;
    if (direction) await target.splitPane(state.currentSession, state.currentWindow, pane.id, direction);
    else if (panes.length > 1) await target.closePane(state.currentSession, state.currentWindow, pane.id);
    else return;
    if (target.serverId === serverId && target.windowId === windowId) await global.MsApp.refreshCurrentTerminal();
  }

  global.document.addEventListener('keydown', function (event) {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.isComposing) return;
    var key = String(event.key || '').toLowerCase();
    var split = key === 'd';
    var close = (key === 'x' && event.shiftKey)
      || (key === 'w' && event.metaKey && !event.shiftKey && global.webkit);
    if (!split && !close) return;
    var route = global.Router.current();
    if (route.name !== 'terminal' && route.name !== 'workbench') return;
    var editable = event.target && event.target.closest && event.target.closest('input,textarea,[contenteditable="true"]');
    if (editable && !editable.closest('.seam-pane,.terminal-container')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat || busy) return;
    busy = true;
    Promise.resolve(run(split ? (event.shiftKey ? 'vertical' : 'horizontal') : null)).catch(function (error) {
      if (global.AppShell && global.AppShell.toast) global.AppShell.toast(error.message || '窗格操作失败');
    }).finally(function () { busy = false; });
  }, true);
})(window);
