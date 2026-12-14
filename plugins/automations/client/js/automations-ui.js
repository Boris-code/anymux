/* global Blocks, PanelSlots, AppShell */
(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.PanelSlots || !window.Blocks) return;

  function ensureStyles() {
    if (document.getElementById('anymux-automations-style')) return;
    var style = document.createElement('style');
    style.id = 'anymux-automations-style';
    style.textContent = [
      '.ms-modal.auto-modal{width:min(760px,94vw);max-height:82dvh;padding:0;display:flex;flex-direction:column;overflow:hidden}',
      '.auto-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 16px;border-bottom:1px solid var(--workspace-line,var(--border))}',
      '.auto-head strong{font-size:14px;font-weight:600;color:var(--workspace-text,var(--text-primary))}',
      '.auto-body{flex:1 1 auto;overflow:auto;padding:14px 16px;display:flex;flex-direction:column;gap:12px}',
      '.auto-form{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 12px;border:1px solid var(--workspace-line,var(--border));border-radius:10px;background:var(--workspace-bg,var(--bg-primary))}',
      '.auto-input{flex:1 1 160px;min-width:0;height:34px;padding:0 10px;border:1px solid var(--workspace-line-strong,var(--border));border-radius:7px;background:var(--workspace-panel,var(--bg-card));color:var(--workspace-text,var(--text-primary));font-size:13px}',
      '.auto-input:focus-visible{outline:2px solid var(--workspace-accent,var(--accent-blue));outline-offset:1px}',
      '.auto-list{display:flex;flex-direction:column;gap:8px}',
      '.auto-card{display:flex;flex-direction:column;gap:6px;padding:11px 13px;border:1px solid var(--workspace-line,var(--border));border-radius:10px;background:var(--workspace-panel,var(--bg-card))}',
      '.auto-card-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.auto-card-left{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}',
      '.auto-title{font-weight:600;font-size:13px;color:var(--workspace-text,var(--text-primary))}',
      '.auto-badge{padding:2px 7px;border-radius:999px;font-size:11px;font-family:var(--ms-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-variant-numeric:tabular-nums;border:1px solid var(--workspace-line,var(--border));color:var(--workspace-muted,var(--text-secondary))}',
      '.auto-cmd{font-family:var(--ms-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;color:var(--workspace-muted,var(--text-secondary));word-break:break-all}',
      '.auto-actions{display:flex;gap:6px;flex-wrap:wrap}',
      '.auto-modal .ms-btn.danger{color:var(--accent-red);border-color:color-mix(in srgb,var(--accent-red) 42%,var(--workspace-line,var(--border)));background:color-mix(in srgb,var(--accent-red) 8%,transparent)}',
      '.auto-modal .ms-btn.danger:hover,.auto-modal .ms-btn.danger:focus-visible{color:var(--accent-red);border-color:var(--accent-red);background:color-mix(in srgb,var(--accent-red) 15%,transparent)}',
      '@media (max-width:767px){.auto-input{height:44px;font-size:16px}.auto-modal .ms-btn{min-height:44px}.auto-actions{width:100%}.auto-actions .ms-btn{flex:1 1 auto}}',
    ].join('');
    document.head.appendChild(style);
  }

  var STATUS_LABELS = {
    ok: '成功',
    success: '成功',
    succeeded: '成功',
    failed: '失败',
    error: '失败',
    running: '运行中',
    timeout: '超时',
    skipped: '已跳过',
  };

  function localizeRunStatus(raw) {
    var key = String(raw || '').trim().toLowerCase();
    return STATUS_LABELS[key] || (raw ? String(raw) : '成功');
  }

  function confirmDialog(opts) {
    if (typeof window.showConfirm === 'function') return window.showConfirm(opts);
    return Promise.resolve(window.confirm([opts.title, opts.message].filter(Boolean).join('\n')));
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

  function openAutomationsModal() {
    ensureStyles();
    if (activeClose) activeClose(false);
    var existing = document.getElementById('auto-modal-backdrop');
    if (existing) existing.remove();
    var prevFocus = document.activeElement;
    var serverId = (window.Blocks.ui.currentContext && window.Blocks.ui.currentContext().serverId) || (window.Api?.activeServerId?.() || 'local');
    var client = window.Blocks.ui.client(serverId);

    var backdrop = document.createElement('div');
    backdrop.id = 'auto-modal-backdrop';
    backdrop.className = 'ms-modal-backdrop';
    var modal = document.createElement('div');
    modal.className = 'ms-modal auto-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', '定时任务');
    modal.innerHTML = '<div class="auto-head"><strong>定时任务</strong><button type="button" class="ms-btn" data-auto-close>关闭</button></div>'
      + '<div class="auto-body">'
      + '<form class="auto-form" data-auto-form>'
      + '<input type="text" class="auto-input" name="name" placeholder="任务名称" aria-label="任务名称" required>'
      + '<input type="text" class="auto-input" name="schedule" placeholder="Cron 表达式，如 */15 * * * *" aria-label="Cron 表达式" required>'
      + '<input type="text" class="auto-input" name="command" placeholder="执行的 Shell 命令" aria-label="执行的 Shell 命令" required>'
      + '<button type="submit" class="ms-btn primary">添加任务</button>'
      + '</form>'
      + '<div class="auto-list" data-auto-list>正在加载…</div>'
      + '</div>';
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    function onKeyDown(e) {
      if (window.CommandPalette?.isOpen?.() || document.querySelector('.cmd-palette-overlay, .modal-overlay, .blk-dialog-overlay')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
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
    function close(restoreFocus) {
      document.removeEventListener('keydown', onKeyDown, true);
      if (activeClose === close) activeClose = null;
      backdrop.remove();
      if (restoreFocus !== false && prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') prevFocus.focus();
    }
    activeClose = close;
    document.addEventListener('keydown', onKeyDown, true);
    modal.querySelector('[data-auto-close]').addEventListener('click', function () { close(); });
    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) close(); });

    var nameInput = modal.querySelector('[data-auto-form] input[name="name"]');
    if (nameInput) nameInput.focus();

    function refresh() {
      var list = modal.querySelector('[data-auto-list]');
      client.get('/api/automations').then(function (data) {
        var jobs = data.jobs || [];
        list.replaceChildren();
        if (!jobs.length) { list.textContent = '暂无定时任务。'; return; }
        jobs.forEach(function (job) {
          var card = document.createElement('div');
          card.className = 'auto-card';
          var row = document.createElement('div');
          row.className = 'auto-card-row';
          var left = document.createElement('div');
          left.className = 'auto-card-left';
          var title = document.createElement('span');
          title.className = 'auto-title';
          title.textContent = job.name;
          var sched = document.createElement('span');
          sched.className = 'auto-badge';
          sched.textContent = job.schedule;
          left.append(title, sched);
          if (job.lastStatus) {
            var status = document.createElement('span');
            status.className = 'auto-badge';
            status.textContent = '上次: ' + localizeRunStatus(job.lastStatus);
            left.appendChild(status);
          }
          var acts = document.createElement('div');
          acts.className = 'auto-actions';
          var runBtn = document.createElement('button');
          runBtn.type = 'button'; runBtn.className = 'ms-btn'; runBtn.textContent = '立即执行';
          runBtn.addEventListener('click', function () {
            if (runBtn.disabled) return;
            runBtn.disabled = true;
            client.post('/api/automations/' + encodeURIComponent(job.id) + '/run', {}).then(function (res) {
              window.AppShell?.toast?.('执行完成: ' + localizeRunStatus(res.run?.status));
              refresh();
            }).catch(function (err) {
              window.AppShell?.toast?.(err.message || '执行失败');
            }).finally(function () {
              if (runBtn.isConnected) runBtn.disabled = false;
            });
          });
          var delBtn = document.createElement('button');
          delBtn.type = 'button'; delBtn.className = 'ms-btn danger'; delBtn.textContent = '删除';
          delBtn.addEventListener('click', function () {
            if (delBtn.disabled) return;
            confirmDialog({
              title: '删除定时任务',
              message: '确定删除「' + job.name + '」？',
              confirmText: '删除',
              danger: true,
            }).then(function (ok) {
              if (!ok) return;
              delBtn.disabled = true;
              return client.del('/api/automations/' + encodeURIComponent(job.id))
                .then(function () {
                  window.AppShell?.toast?.('已删除定时任务：' + job.name);
                  refresh();
                })
                .catch(function (err) { window.AppShell?.toast?.(err.message || '删除失败'); })
                .finally(function () { if (delBtn.isConnected) delBtn.disabled = false; });
            });
          });
          acts.append(runBtn, delBtn);
          row.append(left, acts);
          var cmd = document.createElement('div');
          cmd.className = 'auto-cmd';
          cmd.textContent = job.command;
          card.append(row, cmd);
          list.appendChild(card);
        });
      }).catch(function (err) {
        if (!backdrop.isConnected) return;
        list.replaceChildren();
        var errBox = document.createElement('div');
        errBox.setAttribute('role', 'alert');
        var msg = document.createElement('span');
        msg.textContent = '加载失败：' + (err.message || '');
        var retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'ms-btn';
        retry.textContent = '重试';
        retry.style.marginLeft = '8px';
        retry.addEventListener('click', refresh);
        errBox.append(msg, retry);
        list.appendChild(errBox);
      });
    }

    modal.querySelector('[data-auto-form]').addEventListener('submit', function (e) {
      e.preventDefault();
      var form = e.currentTarget;
      var submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn && submitBtn.disabled) return;
      if (submitBtn) submitBtn.disabled = true;
      client.post('/api/automations', {
        name: form.name.value.trim(),
        schedule: form.schedule.value.trim(),
        command: form.command.value.trim(),
      }).then(function () {
        form.reset();
        refresh();
      }).catch(function (err) {
        window.AppShell?.toast?.(err.message || '添加失败');
      }).finally(function () {
        if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
      });
    });

    refresh();
  }

  PanelSlots.commands.register({
    id: 'automations',
    order: 27,
    group: 'block',
    title: '定时任务',
    icon: 'activity',
    run: openAutomationsModal,
    keywords: 'automation cron schedule timer task 定时 自动 任务',
  });
})();
