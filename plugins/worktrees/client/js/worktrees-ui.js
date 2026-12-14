/* global Api, Blocks, PanelSlots, FilePreview, AppShell */
(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.PanelSlots || !window.Blocks) return;

  function activeRepoContext() {
    var ctx = window.Blocks.ui && window.Blocks.ui.currentContext ? window.Blocks.ui.currentContext() : {};
    var serverId = ctx.serverId || (window.Api && Api.activeServerId && Api.activeServerId()) || 'local';
    var client = window.Blocks.ui.client(serverId);
    return { serverId: serverId, paneId: ctx.paneId || '', cwd: (ctx.target && ctx.target.cwd) || '.', client: client };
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

  function openWorktreesModal() {
    if (activeClose) activeClose(false);
    var existing = document.getElementById('wt-modal-backdrop');
    if (existing) existing.remove();
    var prevFocus = document.activeElement;
    var ctx = activeRepoContext();
    var backdrop = document.createElement('div');
    backdrop.id = 'wt-modal-backdrop';
    backdrop.className = 'ms-modal-backdrop';
    var modal = document.createElement('div');
    modal.className = 'ms-modal wt-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Git Worktrees');
    modal.innerHTML = '<div class="wt-head"><strong>Git Worktrees</strong><button type="button" class="ms-btn" data-wt-close>关闭</button></div>'
      + '<div class="wt-body">'
      + '<form class="wt-form" data-wt-form>'
      + '<input type="text" class="wt-input" name="branch" placeholder="新分支名，例如 feat/auth-fix" aria-label="新分支名">'
      + '<button type="button" class="ms-btn" data-wt-slug>随机分支</button>'
      + '<label class="wt-check"><input type="checkbox" name="openWindow" checked> 同时新建 tmux 窗口</label>'
      + '<button type="submit" class="ms-btn primary">创建 Worktree</button>'
      + '</form>'
      + '<div class="wt-list" data-wt-list>正在加载…</div>'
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
    modal.querySelector('[data-wt-close]').addEventListener('click', function () { close(); });
    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) close(); });

    var branchInput = modal.querySelector('[data-wt-form] input[name="branch"]');
    if (branchInput) branchInput.focus();

    var currentRepoRoot = ctx.cwd || '.';
    function renderList() {
      var listEl = modal.querySelector('[data-wt-list]');
      ctx.client.get('/api/worktrees', { path: currentRepoRoot, paneId: ctx.paneId }).then(function (data) {
        currentRepoRoot = data.repoRoot || currentRepoRoot;
        var items = data.worktrees || [];
        if (!items.length) { listEl.textContent = '当前仓库没有 worktree。'; return; }
        listEl.replaceChildren();
        items.forEach(function (wt) {
          var card = document.createElement('div');
          card.className = 'wt-card';
          var row = document.createElement('div');
          row.className = 'wt-card-row';
          var left = document.createElement('div');
          left.className = 'wt-card-left';
          var branch = document.createElement('span');
          branch.className = 'wt-branch';
          branch.textContent = (wt.branch || (wt.detached ? 'detached' : 'worktree')) + (wt.isMain ? ' (主仓库)' : '');
          left.appendChild(branch);
          if (wt.dirtyCount > 0) {
            var dirty = document.createElement('span');
            dirty.className = 'wt-badge is-warn';
            dirty.textContent = wt.dirtyCount + ' 处未提交';
            left.appendChild(dirty);
          }
          if ((wt.activePanes || []).length > 0) {
            var active = document.createElement('span');
            active.className = 'wt-badge';
            active.textContent = wt.activePanes.length + ' 个活动窗格';
            left.appendChild(active);
          }
          if (wt.lifecycle && !wt.isMain) {
            var lifeBadge = document.createElement('span');
            if (wt.lifecycle.status === 'merged') {
              lifeBadge.className = 'wt-badge is-ok';
              lifeBadge.textContent = '已合入可清理';
            } else if (wt.lifecycle.status === 'safe') {
              lifeBadge.className = 'wt-badge is-ok';
              lifeBadge.textContent = '可安全清理';
            } else if (wt.lifecycle.status === 'at_risk') {
              lifeBadge.className = 'wt-badge is-warn';
              lifeBadge.textContent = '存在风险';
            } else {
              lifeBadge.className = 'wt-badge';
              lifeBadge.textContent = '受保护';
            }
            left.appendChild(lifeBadge);
          }
          var actions = document.createElement('div');
          actions.className = 'wt-actions';
          var openDir = document.createElement('button');
          openDir.type = 'button';
          openDir.className = 'ms-btn';
          openDir.textContent = '浏览目录';
          openDir.addEventListener('click', function () {
            close(false);
            if (window.FilePreview) FilePreview.openFile(wt.path, ctx.paneId || undefined, { source: { serverId: ctx.serverId, paneId: ctx.paneId || undefined } });
          });
          actions.appendChild(openDir);
          if (!wt.isMain) {
            var removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'ms-btn danger';
            removeBtn.textContent = '移除';
            removeBtn.addEventListener('click', function () {
              if (removeBtn.disabled) return;
              removeBtn.disabled = true;
              ctx.client.post('/api/worktrees/check-remove', { path: currentRepoRoot, worktreePath: wt.path }).then(function (check) {
                var proceed = check.safe
                  ? Promise.resolve({ ok: true, force: false })
                  : confirmDialog({
                      title: '强制移除 Worktree',
                      message: (check.reasons || []).join('；') + '。是否仍要强制移除此 Worktree？',
                      confirmText: '强制移除',
                      danger: true,
                    }).then(function (ok) { return { ok: ok, force: true }; });
                return proceed.then(function (decision) {
                  if (!decision.ok) return;
                  return ctx.client.del('/api/worktrees?path=' + encodeURIComponent(currentRepoRoot) + '&worktreePath=' + encodeURIComponent(wt.path) + (decision.force ? '&force=true' : '')).then(function () {
                    if (window.MsApp?.refreshWorkspace) window.MsApp.refreshWorkspace(ctx.serverId);
                    renderList();
                  });
                });
              }).catch(function (err) {
                window.AppShell?.toast?.(err.message || '移除失败');
              }).finally(function () {
                if (removeBtn.isConnected) removeBtn.disabled = false;
              });
            });
            actions.appendChild(removeBtn);
          }
          row.append(left, actions);
          var pathEl = document.createElement('div');
          pathEl.className = 'wt-path';
          pathEl.textContent = wt.path;
          card.append(row, pathEl);
          listEl.appendChild(card);
        });
      }).catch(function (err) {
        if (!backdrop.isConnected) return;
        listEl.replaceChildren();
        var errBox = document.createElement('div');
        errBox.className = 'wt-error';
        errBox.setAttribute('role', 'alert');
        var msg = document.createElement('span');
        msg.textContent = '加载失败：' + (err.message || '当前路径可能不是 Git 仓库');
        var retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'ms-btn';
        retry.textContent = '重试';
        retry.style.marginLeft = '8px';
        retry.addEventListener('click', renderList);
        errBox.append(msg, retry);
        listEl.appendChild(errBox);
      });
    }

    var slugBtn = modal.querySelector('[data-wt-slug]');
    if (slugBtn) {
      slugBtn.addEventListener('click', function () {
        if (slugBtn.disabled) return;
        slugBtn.disabled = true;
        ctx.client.get('/api/worktrees/slug').then(function (data) {
          var input = modal.querySelector('[data-wt-form] input[name="branch"]');
          if (input && data?.slug) input.value = 'feat/' + data.slug;
        }).catch(function () {}).finally(function () {
          if (slugBtn.isConnected) slugBtn.disabled = false;
        });
      });
    }

    modal.querySelector('[data-wt-form]').addEventListener('submit', function (event) {
      event.preventDefault();
      var form = event.currentTarget;
      var submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn && submitBtn.disabled) return;
      if (submitBtn) submitBtn.disabled = true;
      var branch = form.branch.value.trim();
      ctx.client.post('/api/worktrees', {
        path: currentRepoRoot,
        paneId: ctx.paneId || undefined,
        branch: branch || undefined,
        autoName: !branch,
        openWindow: form.openWindow.checked,
      }).then(function (created) {
        form.branch.value = '';
        if (created?.setupHook?.ran && !created.setupHook.ok) {
          window.AppShell?.toast?.('Worktree 已创建，但 setupScript 执行失败：' + (created.setupHook.stderr || ''));
        }
        if (window.MsApp?.refreshWorkspace) window.MsApp.refreshWorkspace(ctx.serverId);
        renderList();
      }).catch(function (err) {
        window.AppShell?.toast?.(err.message || '创建 Worktree 失败');
      }).finally(function () {
        if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
      });
    });

    renderList();
  }

  PanelSlots.commands.register({
    id: 'worktrees',
    order: 25,
    group: 'block',
    title: 'Git Worktrees',
    icon: 'branch',
    run: openWorktreesModal,
    keywords: 'worktree git branch parallel 并行 分支 工作树',
  });
})();
