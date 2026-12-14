/* global Blocks, PanelSlots, Api */
(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.PanelSlots || !window.Blocks) return;

  var ui = window.Blocks.ui;
  var el = ui.el;
  var button = ui.button;
  var iconButton = ui.iconButton;

  function openOrchestrationModal() {
    var existing = document.getElementById('orch-modal-backdrop');
    if (existing) existing.remove();
    var previousFocus = document.activeElement;
    var ctx = ui.currentContext ? ui.currentContext() : {};
    var serverId = ctx.serverId || (window.Api?.activeServerId?.() || 'local');
    var client = ui.client(serverId);

    var backdrop = el('div', 'ms-modal-backdrop');
    backdrop.id = 'orch-modal-backdrop';
    var modal = el('div', 'ms-modal orch-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    var headingId = 'orch-modal-title-' + Date.now();
    modal.setAttribute('aria-labelledby', headingId);

    var head = el('div', 'orch-head');
    var titleWrap = el('div', 'orch-head-title');
    titleWrap.innerHTML = window.Blocks.icon ? window.Blocks.icon('activity') : '';
    var titleEl = el('strong', '', 'Agent 编排');
    titleEl.id = headingId;
    titleWrap.appendChild(titleEl);

    var actions = el('div', 'orch-head-actions');
    var refreshBtn = iconButton('refresh', '刷新', function () { load(); });
    refreshBtn.setAttribute('data-orch-refresh', '');
    var closeBtn = iconButton('close', '关闭', function () { closeModal(); });
    closeBtn.setAttribute('data-orch-close', '');
    actions.append(refreshBtn, closeBtn);
    head.append(titleWrap, actions);

    var body = el('div', 'orch-body');
    body.setAttribute('data-orch-body', '');
    modal.append(head, body);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    function onKeydown(e) {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    }

    function closeModal() {
      document.removeEventListener('keydown', onKeydown, true);
      backdrop.remove();
      if (previousFocus && previousFocus.focus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    }

    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) closeModal(); });
    document.addEventListener('keydown', onKeydown, true);
    closeBtn.focus({ preventScroll: true });

    function load() {
      body.replaceChildren(ui.spinnerLine('读取编排运行'));
      client.get('/api/orchestration/runs').then(function (data) {
        if (!backdrop.isConnected) return;
        var runs = (data && data.runs) || [];
        body.replaceChildren();
        if (!runs.length) {
          body.appendChild(ui.emptyState('activity', '暂无编排运行', ''));
          return;
        }
        runs.forEach(function (run) {
          var card = el('section', 'orch-card');
          var cardHead = el('div', 'orch-card-head');
          var runTitle = el('strong', 'orch-card-title', run.title || run.id);
          var meta = el('div', 'orch-card-meta');
          meta.appendChild(el('span', 'blk-pill', run.status || 'unknown'));
          var tasksWrap = el('div', 'orch-tasks');
          var expanded = false;
          var expandBtn = button('任务 DAG', function () {
            if (expanded) {
              expanded = false;
              expandBtn.setAttribute('aria-expanded', 'false');
              tasksWrap.replaceChildren();
              return;
            }
            expanded = true;
            expandBtn.setAttribute('aria-expanded', 'true');
            tasksWrap.replaceChildren(ui.spinnerLine('读取任务'));
            client.get('/api/orchestration/runs/' + encodeURIComponent(run.id)).then(function (detail) {
              if (!expanded || !tasksWrap.isConnected) return;
              var tasks = (detail && detail.tasks) || [];
              tasksWrap.replaceChildren();
              if (!tasks.length) {
                tasksWrap.appendChild(el('div', 'orch-task-row blk-muted', '无子任务'));
                return;
              }
              tasks.forEach(function (t) {
                var row = el('div', 'orch-task-row');
                row.append(
                  el('span', 'orch-task-title', t.title || t.id),
                  el('span', 'orch-task-meta', [t.agent_type, t.status].filter(Boolean).join(' · ')),
                );
                tasksWrap.appendChild(row);
              });
            }).catch(function (err) {
              if (!expanded || !tasksWrap.isConnected) return;
              tasksWrap.replaceChildren(ui.errorBox(err));
            });
          }, { className: 'blk-btn-ghost blk-btn-small' });
          expandBtn.setAttribute('aria-expanded', 'false');
          meta.appendChild(expandBtn);
          cardHead.append(runTitle, meta);
          card.append(cardHead, tasksWrap);
          body.appendChild(card);
        });
      }).catch(function (err) {
        if (!backdrop.isConnected) return;
        var box = ui.errorBox(err);
        box.appendChild(button('重试', load, { icon: 'refresh', className: 'blk-btn-small' }));
        body.replaceChildren(box);
      });
    }

    load();
  }

  PanelSlots.commands.register({
    id: 'orchestration',
    order: 28,
    group: 'block',
    title: 'Agent 编排',
    icon: 'activity',
    run: openOrchestrationModal,
    keywords: 'orchestration dag lease multi-agent workflow 编排 调度 租约',
  });
})();
