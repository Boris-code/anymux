/* global FilePreview, Blocks */

// The source bar for paths opened from a pane. Agent documents (lib/agent-docs)
// also show their kind, a Reply button and, on a draft whose front matter
// suggests a place in the project, Confirm / Elsewhere / Keep as draft.
//
// Every button types a line into the agent's pane and stops: nothing presses
// Enter. The agent may be busy or showing a permission prompt, and a submitted
// line could answer that instead; the person reads it in the terminal and
// sends it.

(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.FilePreview || typeof FilePreview.registerDecorator !== 'function') return;

  var KIND_HINTS = {
    draft: '草稿，不进 git',
    spec: 'superpowers 设计',
    plan: 'superpowers 计划',
    progress: 'superpowers 执行进度',
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(label, title, run) {
    var node = el('button', 'ad-btn', label);
    node.type = 'button';
    if (title) node.title = title;
    node.addEventListener('click', run);
    return node;
  }

  function toast(message, error) {
    if (window.Blocks && Blocks.ui && Blocks.ui.toast) Blocks.ui.toast(message, { error: !!error });
  }

  function client(serverId) {
    return window.Blocks && Blocks.ui && Blocks.ui.client ? Blocks.ui.client(serverId) : null;
  }

  function name(path) {
    return String(path || '').split('/').filter(Boolean).pop() || path;
  }

  function sourceParts(context) {
    var shell = window.AppShell;
    var serverId = context.source && context.source.serverId;
    var server = shell && shell.server && shell.server(serverId);
    var workspace = shell && shell.workspace && shell.workspace(serverId);
    var parts = server && server.name ? [server.name] : [];
    var locations = [];
    (workspace && workspace.sessions || []).forEach(function (session) {
      (session.windows || []).forEach(function (win) {
        var pane = (win.panes || []).find(function (pane) { return pane.id === context.paneId; });
        if (pane) locations.push({ session: session, win: win, pane: pane });
      });
    });
    // A linked tmux window can be in several sessions: do not guess which one.
    if (locations.length === 1 && locations[0].session.name) parts.push(locations[0].session.name);
    if (locations.length && locations[0].win.name) parts.push(locations[0].win.name);
    var pane = locations.length && locations[0].pane;
    var label = pane && pane.label ? '[' + pane.label + '] ' : '';
    var index = pane && Number.isInteger(pane.index) && pane.index >= 0 ? pane.index + ':' : '';
    parts.push(label + index + (pane && pane.command || '窗格'));
    return parts;
  }

  function sourceLabel(context) {
    var parts = sourceParts(context);
    return '来自' + (parts.length > 1 ? ' ' : '') + parts.join(' / ');
  }

  /** Types `text` into the pane; the terminal gets the keyboard back when it shows that pane. */
  function reply(serverId, paneId, text) {
    var api = client(serverId);
    if (!api) return;
    api.send('POST', '/api/agent-docs/reply', { paneId: paneId, text: text }).then(function () {
      var pane = sourceParts({ source: { serverId: serverId }, paneId: paneId }).pop();
      toast('已填入' + (pane === '窗格' ? pane : ' ' + pane) + '，在终端里补充后按回车发送');
      var ctx = Blocks.ui.selectedContext ? Blocks.ui.selectedContext() : null;
      var isMobile = window.MobileUI && typeof window.MobileUI.isMobile === 'function' && window.MobileUI.isMobile();
      if (!isMobile && ctx && ctx.paneId === paneId) {
        var session = window.Workbench && typeof window.Workbench.focusedSession === 'function'
          ? window.Workbench.focusedSession()
          : null;
        if (session && typeof session.focus === 'function') {
          session.focus(paneId);
        } else {
          var term = typeof terminalState !== 'undefined' ? terminalState.term : null; // eslint-disable-line no-undef
          if (term && typeof term.focus === 'function') {
            term.focus();
          } else {
            var activeTextarea = document.querySelector('.seam-pane.is-active .xterm-helper-textarea')
              || document.querySelector('.terminal-view .xterm-helper-textarea');
            if (activeTextarea && typeof activeTextarea.focus === 'function') activeTextarea.focus({ preventScroll: true });
          }
        }
      }
    }, function (err) {
      var msg = (err && typeof err.message === 'string' && err.message.trim())
        ? err.message.trim()
        : (typeof err === 'string' && err.trim() ? err.trim() : '请稍后重试');
      toast('没能填入窗格：' + msg, true);
    });
  }

  function render(bar, info, context) {
    var doc = info && info.doc;
    var paneId = context.paneId;
    var modal = bar.parentElement;
    bar.replaceChildren();
    if (!doc && !paneId) {
      bar.hidden = true;
      bar.classList.remove('ad-has-doc', 'ad-has-proposal');
      if (modal && modal.classList) modal.classList.remove('fp-has-ad-bar', 'fp-has-ad-proposal');
      return;
    }
    bar.hidden = false;
    if (doc) bar.setAttribute('data-kind', doc.kind);
    else bar.removeAttribute('data-kind');
    var serverId = context.source && context.source.serverId;
    var file = name(context.file.absPath);
    var fullSource = paneId ? sourceLabel(context) : '';
    var hasProposal = !!(doc && doc.proposal && doc.proposal.status === 'proposed' && doc.proposal.target);

    bar.classList.toggle('ad-has-doc', !!doc);
    bar.classList.toggle('ad-has-proposal', hasProposal);
    if (modal && modal.classList) {
      modal.classList.add('fp-has-ad-bar');
      modal.classList.toggle('fp-has-ad-proposal', hasProposal);
    }

    var row = el('div', 'ad-row');
    if (doc) {
      var chip = el('span', 'ad-chip', doc.label);
      chip.title = (KIND_HINTS[doc.kind] || doc.owner) + (fullSource ? ' · ' + fullSource : '');
      row.appendChild(chip);
    }
    if (paneId) {
      var sourceEl = el('span', 'ad-source', fullSource);
      sourceEl.title = fullSource;
      row.appendChild(sourceEl);
    }
    row.appendChild(el('span', 'ad-spacer'));
    if (doc && paneId) {
      row.appendChild(button('回复…', '在 Agent 的输入框里填入"关于 ' + file + '："，不发送', function () {
        reply(serverId, paneId, '关于 ' + file + '：');
      }));
    }
    bar.appendChild(row);
    if (!hasProposal) return;

    var proposal = doc.proposal;
    var box = el('div', 'ad-proposal');
    var text = el('div', 'ad-proposal-text');
    text.appendChild(document.createTextNode('建议放进项目：'));
    text.appendChild(el('code', '', proposal.target));
    if (proposal.reason) text.appendChild(document.createTextNode(' · ' + proposal.reason));
    box.appendChild(text);
    if ((proposal.alternatives && proposal.alternatives.length) || proposal.also) {
      var more = [];
      if (proposal.alternatives && proposal.alternatives.length) more.push('也可以：' + proposal.alternatives.join('、'));
      if (proposal.also) more.push('同时：' + proposal.also);
      box.appendChild(el('div', 'ad-proposal-more', more.join('；')));
    }
    if (paneId) {
      var actions = el('div', 'ad-actions');
      actions.appendChild(button('确认', '填入确认的答复，不发送', function () {
        reply(serverId, paneId, '确认：把 ' + file + ' 放到 ' + proposal.target);
      }));
      actions.appendChild(button('改位置…', '填入开头，由你写位置', function () {
        reply(serverId, paneId, '把 ' + file + ' 放到 ');
      }));
      actions.appendChild(button('保持草稿', '填入保持草稿的答复，不发送', function () {
        reply(serverId, paneId, '先保持草稿：' + file);
      }));
      box.appendChild(actions);
    }
    bar.appendChild(box);
  }

  FilePreview.registerDecorator(function (context) {
    var modal = context.modal;
    var body = context.body;
    var file = context.file;
    var bar = modal.querySelector(':scope > .ad-bar');
    if (!file || !file.absPath) {
      if (bar) bar.remove();
      if (modal && modal.classList) modal.classList.remove('fp-has-ad-bar', 'fp-has-ad-proposal');
      return;
    }
    var serverId = context.source && context.source.serverId;
    var api = client(serverId);
    if (!bar) {
      bar = el('div', 'ad-bar');
      bar.hidden = true;
      modal.insertBefore(bar, body);
    }
    var requested = [file.absPath, file.mtimeMs || 0, serverId || '', context.paneId || ''].join('\u0000');
    bar.setAttribute('data-request', requested);
    render(bar, null, context);
    if (file.isDirectory || !api) return;
    api.get('/api/agent-docs/info', { path: file.absPath, paneId: context.paneId }).then(function (info) {
      if (!bar.isConnected && !modal.contains(bar)) return;
      if (bar.getAttribute('data-request') !== requested) return;
      render(bar, info, context);
    }, function () {
      // Source identity does not depend on agent metadata or Node version.
      if (bar.getAttribute('data-request') === requested) render(bar, null, context);
    });
  });
})();
