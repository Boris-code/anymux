/* global Blocks, PanelSlots, Api */
(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.PanelSlots || !window.Blocks) return;

  var ui = window.Blocks.ui;
  var el = ui.el;
  var button = ui.button;
  var iconButton = ui.iconButton;

  var STATUS_LABELS = {
    working: '执行中',
    running: '运行中',
    active: '运行中',
    in_progress: '进行中',
    idle: '空闲',
    pending: '待审批',
    queued: '排队中',
    waiting: '等待中',
    waiting_attention: '待处理',
    needs_you: '待处理',
    approved: '已批准',
    rejected: '已拒绝',
    done: '已完成',
    completed: '已完成',
    succeeded: '已完成',
    failed: '失败',
    error: '失败',
    stopped: '已停止',
    cancelled: '已取消',
    canceled: '已取消',
    unknown: '未知',
  };

  function localizeStatus(raw) {
    var key = String(raw || '').trim().toLowerCase();
    return STATUS_LABELS[key] || (raw ? String(raw) : '未知');
  }

  function modalFocusables(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    return Array.prototype.slice.call(root.querySelectorAll('*')).filter(function (node) {
      if (node.hidden || (node.closest && node.closest('[hidden]'))) return false;
      if (node.matches && node.matches('button,input,select,textarea')) return !node.disabled;
      return Boolean(node.matches && node.matches('a[href],summary,[tabindex]:not([tabindex="-1"])'));
    });
  }

  var activeClose = null;

  function openOrchestrationModal() {
    if (activeClose) activeClose(false);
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
      if (window.CommandPalette?.isOpen?.() || document.querySelector('.cmd-palette-overlay, .modal-overlay, .blk-dialog-overlay')) return;
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
        return;
      }
      if (e.key === 'Tab') {
        var items = modalFocusables(modal);
        if (!items.length) {
          e.preventDefault();
          return;
        }
        var first = items[0];
        var last = items[items.length - 1];
        var current = document.activeElement;
        if (e.shiftKey) {
          if (current === first || !modal.contains(current)) {
            e.preventDefault();
            last.focus();
          }
        } else if (current === last || !modal.contains(current)) {
          e.preventDefault();
          first.focus();
        }
      }
    }

    function closeModal(restoreFocus) {
      document.removeEventListener('keydown', onKeydown, true);
      if (activeClose === closeModal) activeClose = null;
      backdrop.remove();
      if (restoreFocus !== false && previousFocus && previousFocus.focus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    }

    activeClose = closeModal;
    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) closeModal(); });
    document.addEventListener('keydown', onKeydown, true);
    closeBtn.focus({ preventScroll: true });

    function load() {
      if (refreshBtn.disabled) return;
      refreshBtn.disabled = true;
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
          meta.appendChild(el('span', 'blk-pill', localizeStatus(run.status)));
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
                  el('span', 'orch-task-meta', [t.agent_type, t.status ? localizeStatus(t.status) : ''].filter(Boolean).join(' · ')),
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
        box.setAttribute('role', 'alert');
        box.appendChild(button('重试', load, { icon: 'refresh', className: 'blk-btn-small' }));
        body.replaceChildren(box);
      }).finally(function () {
        if (refreshBtn.isConnected) refreshBtn.disabled = false;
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
