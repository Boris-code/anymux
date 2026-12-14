/* global ReviewNotes, Blocks, CSS */
// Anymux Markdown Selection Review & Adaptive Review Rail
// Provides non-intrusive floating text-selection actions (Quote to Agent,
// Add Note, Copy), an adaptive right/bottom Review Rail that stays hidden
// when empty, and selection-aware refresh deferral helpers.

(function () {
  'use strict';

  var DEFER_MAX_MS = 3000;
  var DEFER_RETRY_MS = 350;
  var SELECTION_DEBOUNCE_MS = 40;
  var JUMP_HIGHLIGHT_MS = 1800;

  var _deferMap = new WeakMap();

  function getWindow() {
    return typeof window !== 'undefined' ? window : null;
  }

  function getReviewNotes() {
    var win = getWindow();
    if (win && win.ReviewNotes) return win.ReviewNotes;
    if (typeof ReviewNotes !== 'undefined') return ReviewNotes;
    return null;
  }

  function getBlocksUi() {
    var win = getWindow();
    if (win && win.Blocks && win.Blocks.ui) return win.Blocks.ui;
    if (typeof Blocks !== 'undefined' && Blocks && Blocks.ui) return Blocks.ui;
    return null;
  }

  function showToast(msg) {
    var ui = getBlocksUi();
    if (ui && typeof ui.toast === 'function') {
      ui.toast(msg);
    }
  }

  function nodeInContainer(container, node) {
    if (!container || !node || typeof container.contains !== 'function') return false;
    if (container === node) return true;
    var target = node.nodeType === 3 ? node.parentNode : node;
    return !!(target && container.contains(target));
  }

  function getCurrentSelection() {
    var win = getWindow();
    if (win && typeof win.getSelection === 'function') return win.getSelection();
    if (typeof document !== 'undefined' && typeof document.getSelection === 'function') {
      return document.getSelection();
    }
    return null;
  }

  function hasActiveSelection(body) {
    if (!body || typeof body.querySelector !== 'function') return false;
    if (body.querySelector('[data-fp-hold-refresh], .fp-md-note-popover')) {
      return true;
    }
    var sel = getCurrentSelection();
    if (!sel || sel.isCollapsed) return false;
    if (!String(sel.toString() || '').trim().length) return false;
    if (nodeInContainer(body, sel.anchorNode) || nodeInContainer(body, sel.focusNode)) {
      return true;
    }
    if (sel.rangeCount > 0) {
      var range = sel.getRangeAt(0);
      if (nodeInContainer(body, range.commonAncestorContainer)
        || nodeInContainer(body, range.startContainer)
        || nodeInContainer(body, range.endContainer)) {
        return true;
      }
      if (typeof range.intersectsNode === 'function') {
        try {
          if (range.intersectsNode(body)) return true;
        } catch (_) { /* ignore */ }
      }
    }
    return false;
  }

  function clearDeferState(body) {
    if (!body || typeof body !== 'object') return;
    var state = _deferMap.get(body);
    if (state) {
      if (state.timer) clearTimeout(state.timer);
      _deferMap.delete(body);
    }
  }

  function shouldDeferRefresh(body, retryFn) {
    if (!body || typeof body !== 'object' || !hasActiveSelection(body)) {
      clearDeferState(body);
      return false;
    }
    var now = Date.now();
    var state = _deferMap.get(body);
    if (!state) {
      state = { pendingSince: now, timer: null };
      _deferMap.set(body, state);
    }
    if ((now - state.pendingSince) >= DEFER_MAX_MS) {
      clearDeferState(body);
      return false;
    }
    if (!state.timer && typeof retryFn === 'function') {
      state.timer = setTimeout(function () {
        var cur = _deferMap.get(body);
        if (cur) cur.timer = null;
        retryFn();
      }, DEFER_RETRY_MS);
    }
    return true;
  }

  function execCommandCopy(text) {
    if (typeof document === 'undefined' || !document.body) return false;
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
    return ok;
  }

  function copyText(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(function () {
        return execCommandCopy(text);
      });
    }
    return Promise.resolve(execCommandCopy(text));
  }

  function findSourceLine(node, wrap) {
    var cur = node && node.nodeType === 3 ? node.parentElement : node;
    while (cur && cur !== wrap && cur.nodeType === 1) {
      var attr = cur.getAttribute && cur.getAttribute('data-fp-source-line');
      if (attr != null && attr !== '') {
        var num = Number(attr);
        if (!Number.isNaN(num) && num >= 1) return Math.floor(num);
      }
      cur = cur.parentElement;
    }
    if (wrap && cur === wrap && wrap.getAttribute) {
      var wrapAttr = wrap.getAttribute('data-fp-source-line');
      if (wrapAttr != null && wrapAttr !== '') {
        var wrapNum = Number(wrapAttr);
        if (!Number.isNaN(wrapNum) && wrapNum >= 1) return Math.floor(wrapNum);
      }
    }
    return 1;
  }

  function isExcludedElement(node, wrap) {
    var el = node && node.nodeType === 3 ? node.parentElement : node;
    if (!el || typeof el.closest !== 'function') return false;
    if (el.closest('input, textarea, select, [contenteditable="true"], .fp-md-code-bar, .fp-md-find-bar, .fp-md-minimap, .fp-md-float-capsule, .fp-md-note-popover, .fp-md-review-rail')) {
      return true;
    }
    return wrap ? !nodeInContainer(wrap, el) : false;
  }

  function getSelectionInWrap(wrap) {
    var sel = getCurrentSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    var text = String(sel.toString() || '').trim();
    if (!text) return null;
    var range = sel.getRangeAt(0);
    if (!nodeInContainer(wrap, range.startContainer) || !nodeInContainer(wrap, range.endContainer)) {
      return null;
    }
    if (isExcludedElement(range.startContainer, wrap) || isExcludedElement(range.endContainer, wrap)) {
      return null;
    }
    return { sel: sel, range: range, text: text };
  }

  function positionFloatingNearRect(el, rangeRect, shell, fallbackW) {
    if (!el || !el.style) return;
    var win = getWindow();
    var shellRect = (shell && typeof shell.getBoundingClientRect === 'function')
      ? shell.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };
    var elW = el.offsetWidth || fallbackW || 240;
    var elH = el.offsetHeight || 36;
    var sLeft = shellRect.left || 0;
    var sTop = shellRect.top || 0;
    var sWidth = shellRect.width || (shell && shell.clientWidth) || (win && win.innerWidth) || 640;
    var hasRect = !!(rangeRect && (rangeRect.width > 0 || rangeRect.height > 0 || rangeRect.top > 0 || rangeRect.left > 0));
    var left;
    var top;

    if (hasRect) {
      var center = rangeRect.left + (rangeRect.width / 2);
      var minLeft = Math.max(8, sLeft + 8);
      var maxLeft = Math.max(minLeft, sLeft + sWidth - elW - 8);
      left = Math.max(minLeft, Math.min(maxLeft, Math.round(center - (elW / 2))));
      top = Math.round(rangeRect.top - elH - 8);
      var minTop = Math.max(8, sTop + 8);
      if (top < minTop) {
        top = Math.round(rangeRect.bottom + 8);
      }
    } else {
      left = Math.max(8, Math.round(sLeft + ((sWidth - elW) / 2)));
      top = Math.max(8, Math.round(sTop + 12));
    }

    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }

  function formatLineLabel(startLine, endLine) {
    var start = Math.max(1, Number(startLine || 1));
    var end = Math.max(start, Number(endLine || start));
    return end > start ? ('L' + start + '-L' + end) : ('L' + start);
  }

  function findTargetBlockForLine(wrap, startLine) {
    var targetLine = Math.max(1, Number(startLine || 1));
    var exact = wrap.querySelector('[data-fp-source-line="' + targetLine + '"]');
    if (exact) return exact;
    var blocks = wrap.querySelectorAll('[data-fp-source-line]');
    var best = null;
    var bestDiff = Infinity;
    for (var i = 0; i < blocks.length; i++) {
      var n = Number(blocks[i].getAttribute('data-fp-source-line') || 0);
      if (!n) continue;
      var diff = Math.abs(n - targetLine);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = blocks[i];
      }
    }
    return best;
  }

  function mount(opts) {
    if (!opts || !opts.wrap) return function () {};
    var wrap = opts.wrap;
    var shell = opts.shell || wrap;
    var filePath = opts.filePath || '';
    var paneId = opts.paneId || '';
    var readOnly = !!opts.readOnly;
    var scopeKey = 'md:' + filePath;
    var win = getWindow();

    var capsuleEl = null;
    var popoverEl = null;
    var selectionTimer = null;
    var jumpTimer = null;
    var disposed = false;

    // --- Adaptive Review Rail ---
    var railEl = document.createElement('aside');
    railEl.className = 'fp-md-review-rail';
    railEl.setAttribute('aria-label', '文档批注栏');
    railEl.hidden = true;
    shell.appendChild(railEl);

    function flashJumpTarget(target) {
      if (!target || !target.classList) return;
      if (jumpTimer) {
        clearTimeout(jumpTimer);
        jumpTimer = null;
      }
      wrap.querySelectorAll('.fp-md-jump-highlight').forEach(function (el) {
        el.classList.remove('fp-md-jump-highlight');
      });
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      void target.offsetWidth;
      target.classList.add('fp-md-jump-highlight');
      jumpTimer = setTimeout(function () {
        jumpTimer = null;
        if (target.classList) target.classList.remove('fp-md-jump-highlight');
      }, JUMP_HIGHLIGHT_MS);
    }

    function emitReviewChanged() {
      var ev = typeof CustomEvent === 'function'
        ? new CustomEvent('fp:md-review-changed', { bubbles: true, detail: { scopeKey: scopeKey } })
        : null;
      if (ev && shell && typeof shell.dispatchEvent === 'function') {
        shell.dispatchEvent(ev);
      }
    }

    function renderRail() {
      if (disposed) return;
      var rn = getReviewNotes();
      var notes = (rn && typeof rn.listNotes === 'function') ? rn.listNotes(scopeKey) : [];
      railEl.innerHTML = '';

      if (!notes.length) {
        railEl.hidden = true;
        shell.classList.remove('has-md-review-rail');
        return;
      }

      railEl.hidden = false;
      shell.classList.add('has-md-review-rail');

      var head = document.createElement('div');
      head.className = 'fp-md-review-rail-head';

      var title = document.createElement('span');
      title.textContent = '批注 · ' + notes.length;

      var headActions = document.createElement('div');
      headActions.className = 'fp-md-review-rail-actions';

      var sendAllBtn = document.createElement('button');
      sendAllBtn.type = 'button';
      sendAllBtn.className = 'fp-md-cap-btn is-primary';
      sendAllBtn.textContent = '发送到 Agent';
      sendAllBtn.addEventListener('click', function () {
        var curRn = getReviewNotes();
        if (!curRn || typeof curRn.injectToTerminal !== 'function') return;
        Promise.resolve(curRn.injectToTerminal(notes, { paneId: paneId })).then(function () {
          showToast('批注已发送到 Agent（不会自动回车）');
        }).catch(function (err) {
          showToast((err && err.message) || '发送批注失败');
        });
      });

      var clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'fp-md-cap-btn';
      clearBtn.textContent = '清空';
      clearBtn.addEventListener('click', function () {
        var curRn = getReviewNotes();
        if (curRn && typeof curRn.clearNotes === 'function') {
          curRn.clearNotes(scopeKey);
        }
        renderRail();
        emitReviewChanged();
      });

      headActions.appendChild(sendAllBtn);
      headActions.appendChild(clearBtn);
      head.appendChild(title);
      head.appendChild(headActions);
      railEl.appendChild(head);

      var cardsEl = document.createElement('div');
      cardsEl.className = 'fp-md-review-cards';

      notes.forEach(function (note) {
        var lineLabel = formatLineLabel(note.startLine, note.endLine);
        var card = document.createElement('div');
        card.className = 'fp-md-review-card';
        card.setAttribute('role', 'button');
        card.setAttribute('tabindex', '0');
        card.setAttribute('aria-label', '跳转到 ' + lineLabel);

        var meta = document.createElement('div');
        meta.className = 'fp-md-review-card-meta';

        var lineSpan = document.createElement('span');
        lineSpan.textContent = lineLabel;

        var delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'fp-md-cap-btn fp-md-review-del';
        delBtn.setAttribute('aria-label', '删除批注');
        delBtn.title = '删除批注';
        delBtn.textContent = '✕';
        delBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          var curRn = getReviewNotes();
          if (curRn && typeof curRn.removeNote === 'function') {
            curRn.removeNote(scopeKey, note.id);
          }
          renderRail();
          emitReviewChanged();
        });

        meta.appendChild(lineSpan);
        meta.appendChild(delBtn);
        card.appendChild(meta);

        if (note.excerpt) {
          var excerptEl = document.createElement('div');
          excerptEl.className = 'fp-md-review-card-excerpt';
          excerptEl.textContent = note.excerpt;
          card.appendChild(excerptEl);
        }

        var commentEl = document.createElement('div');
        commentEl.className = 'fp-md-review-card-comment';
        commentEl.textContent = note.comment || '';
        card.appendChild(commentEl);

        function jumpToNote() {
          var target = findTargetBlockForLine(wrap, note.startLine);
          if (target) flashJumpTarget(target);
        }

        card.addEventListener('click', jumpToNote);
        card.addEventListener('keydown', function (e) {
          if (e.target !== card) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            jumpToNote();
          }
        });

        cardsEl.appendChild(card);
      });

      railEl.appendChild(cardsEl);
    }

    // --- Floating Capsule & Note Popover ---
    function hideCapsule() {
      if (!capsuleEl) return;
      capsuleEl.hidden = true;
      capsuleEl.style.display = 'none';
      if (capsuleEl.parentNode) capsuleEl.remove();
    }

    function closePopover() {
      if (!popoverEl) return;
      if (popoverEl.parentNode) popoverEl.remove();
      popoverEl = null;
    }

    function clearSelectionAndHideCapsule() {
      hideCapsule();
      var sel = getCurrentSelection();
      if (sel && typeof sel.removeAllRanges === 'function') {
        try { sel.removeAllRanges(); } catch (_) { /* ignore */ }
      }
    }

    function openNotePopover(ctx) {
      closePopover();
      hideCapsule();

      var pop = document.createElement('div');
      pop.className = 'fp-md-note-popover';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', '添加批注');
      pop.setAttribute('data-fp-hold-refresh', '1');

      var info = document.createElement('div');
      info.className = 'fp-md-review-card-meta';
      info.textContent = formatLineLabel(ctx.startLine, ctx.endLine);
      pop.appendChild(info);

      var ta = document.createElement('textarea');
      ta.placeholder = '输入批注…';
      ta.setAttribute('aria-label', '批注内容');
      pop.appendChild(ta);

      var actions = document.createElement('div');
      actions.className = 'fp-md-note-pop-actions';

      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'fp-md-cap-btn';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', function () {
        closePopover();
      });

      var addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'fp-md-cap-btn';
      addBtn.textContent = '加入批注栏';
      addBtn.addEventListener('click', function () {
        var comment = String(ta.value || '').trim();
        if (!comment) {
          ta.focus();
          return;
        }
        var rn = getReviewNotes();
        if (rn && typeof rn.addNote === 'function') {
          rn.addNote({
            scopeKey: scopeKey,
            path: filePath,
            startLine: ctx.startLine,
            endLine: ctx.endLine,
            excerpt: ctx.excerpt,
            comment: comment,
          });
        }
        closePopover();
        clearSelectionAndHideCapsule();
        renderRail();
        emitReviewChanged();
      });

      var sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.className = 'fp-md-cap-btn is-primary';
      sendBtn.textContent = '直接发送';
      sendBtn.addEventListener('click', function () {
        var comment = String(ta.value || '').trim();
        if (!comment) {
          ta.focus();
          return;
        }
        var rn = getReviewNotes();
        var note = null;
        if (rn && typeof rn.addNote === 'function') {
          note = rn.addNote({
            scopeKey: scopeKey,
            path: filePath,
            startLine: ctx.startLine,
            endLine: ctx.endLine,
            excerpt: ctx.excerpt,
            comment: comment,
          });
        }
        renderRail();
        emitReviewChanged();
        closePopover();
        clearSelectionAndHideCapsule();
        if (rn && typeof rn.injectToTerminal === 'function' && note) {
          Promise.resolve(rn.injectToTerminal([note], { paneId: paneId })).then(function () {
            showToast('批注已发送到 Agent（不会自动回车）');
          }).catch(function (err) {
            showToast((err && err.message) || '发送批注失败');
          });
        }
      });

      ta.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closePopover();
        } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          sendBtn.click();
        }
      });

      actions.appendChild(cancelBtn);
      actions.appendChild(addBtn);
      actions.appendChild(sendBtn);
      pop.appendChild(actions);

      shell.appendChild(pop);
      popoverEl = pop;
      positionFloatingNearRect(pop, ctx.rect, shell, 300);
      if (typeof ta.focus === 'function') ta.focus();
    }

    function ensureCapsule() {
      if (capsuleEl) return capsuleEl;
      capsuleEl = document.createElement('div');
      capsuleEl.className = 'fp-md-float-capsule';
      capsuleEl.setAttribute('role', 'toolbar');
      capsuleEl.setAttribute('aria-label', '文本批注操作');
      capsuleEl.addEventListener('mousedown', function (e) {
        e.preventDefault();
        e.stopPropagation();
      });
      return capsuleEl;
    }

    function showCapsuleForSelection() {
      if (disposed || popoverEl) return;
      var info = getSelectionInWrap(wrap);
      if (!info) {
        hideCapsule();
        return;
      }

      var rn = getReviewNotes();
      var cap = ensureCapsule();
      cap.innerHTML = '';
      cap.hidden = false;
      cap.style.display = '';

      var startLine = findSourceLine(info.range.startContainer, wrap);
      var endLine = findSourceLine(info.range.endContainer, wrap);
      if (startLine > endLine) {
        var tmp = startLine;
        startLine = endLine;
        endLine = tmp;
      }
      var excerpt = info.text.slice(0, 280);
      var rect = typeof info.range.getBoundingClientRect === 'function'
        ? info.range.getBoundingClientRect()
        : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };

      var hasAgentButtons = false;

      if (rn) {
        hasAgentButtons = true;
        var quoteBtn = document.createElement('button');
        quoteBtn.type = 'button';
        quoteBtn.className = 'fp-md-cap-btn is-primary';
        quoteBtn.textContent = '引用到 Agent';
        quoteBtn.addEventListener('click', function () {
          var curRn = getReviewNotes();
          if (!curRn || typeof curRn.injectToTerminal !== 'function') return;
          var quote = {
            path: filePath,
            startLine: startLine,
            endLine: endLine,
            excerpt: excerpt,
            comment: '',
          };
          clearSelectionAndHideCapsule();
          Promise.resolve(curRn.injectToTerminal([quote], { paneId: paneId })).then(function () {
            showToast('已引用到 Agent（不会自动回车）');
          }).catch(function (err) {
            showToast((err && err.message) || '引用失败');
          });
        });
        cap.appendChild(quoteBtn);

        if (!readOnly) {
          var noteBtn = document.createElement('button');
          noteBtn.type = 'button';
          noteBtn.className = 'fp-md-cap-btn';
          noteBtn.textContent = '加批注';
          noteBtn.addEventListener('click', function () {
            openNotePopover({
              startLine: startLine,
              endLine: endLine,
              excerpt: excerpt,
              rect: rect,
            });
          });
          cap.appendChild(noteBtn);
        }
      }

      if (hasAgentButtons) {
        var sep = document.createElement('span');
        sep.className = 'fp-md-cap-sep';
        cap.appendChild(sep);
      }

      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'fp-md-cap-btn';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', function () {
        var rawText = info.text;
        clearSelectionAndHideCapsule();
        copyText(rawText).then(function () {
          showToast('已复制选中文本');
        });
      });
      cap.appendChild(copyBtn);

      if (cap.parentNode !== shell) {
        shell.appendChild(cap);
      }
      positionFloatingNearRect(cap, rect, shell, 240);
    }

    function scheduleSelectionCheck() {
      if (selectionTimer) clearTimeout(selectionTimer);
      selectionTimer = setTimeout(function () {
        selectionTimer = null;
        showCapsuleForSelection();
      }, SELECTION_DEBOUNCE_MS);
    }

    function onWrapMouseUp() {
      if (selectionTimer) {
        clearTimeout(selectionTimer);
        selectionTimer = null;
      }
      showCapsuleForSelection();
    }

    function onWrapKeyUp() {
      scheduleSelectionCheck();
    }

    function isCapsuleVisible() {
      return !!(capsuleEl && !capsuleEl.hidden && capsuleEl.parentNode);
    }

    function onSelectionChange() {
      if (disposed || popoverEl) return;
      var sel = getCurrentSelection();
      var anchor = sel ? sel.anchorNode : null;
      if (!anchor && sel && !sel.isCollapsed && sel.rangeCount > 0) {
        try { anchor = sel.getRangeAt(0).startContainer; } catch (_) { anchor = null; }
      }
      if (!sel || sel.isCollapsed || !nodeInContainer(wrap, anchor)) {
        if (selectionTimer) {
          clearTimeout(selectionTimer);
          selectionTimer = null;
        }
        if (isCapsuleVisible()) {
          hideCapsule();
        }
        return;
      }
      scheduleSelectionCheck();
    }

    function onDocPointerDown(e) {
      var target = e.target;
      if (popoverEl && !popoverEl.contains(target)) {
        closePopover();
      }
      if (capsuleEl && capsuleEl.parentNode && !capsuleEl.contains(target) && !nodeInContainer(wrap, target)) {
        hideCapsule();
      }
    }

    function onDocKeyDown(e) {
      if (e.key === 'Escape') {
        if (popoverEl) {
          closePopover();
        } else if (capsuleEl && capsuleEl.parentNode) {
          hideCapsule();
        }
      }
    }

    var lastHandledEvent = null;
    function onReviewChanged(e) {
      if (e && e === lastHandledEvent) return;
      lastHandledEvent = e || null;
      renderRail();
    }

    wrap.addEventListener('mouseup', onWrapMouseUp);
    wrap.addEventListener('keyup', onWrapKeyUp);
    if (typeof document !== 'undefined') {
      document.addEventListener('selectionchange', onSelectionChange);
      document.addEventListener('pointerdown', onDocPointerDown, true);
      document.addEventListener('keydown', onDocKeyDown, true);
    }
    if (shell && typeof shell.addEventListener === 'function') {
      shell.addEventListener('fp:md-review-changed', onReviewChanged);
    }
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('fp:md-review-changed', onReviewChanged);
    }

    renderRail();

    return function disposeMarkdownReview() {
      disposed = true;
      if (selectionTimer) {
        clearTimeout(selectionTimer);
        selectionTimer = null;
      }
      if (jumpTimer) {
        clearTimeout(jumpTimer);
        jumpTimer = null;
      }
      wrap.querySelectorAll('.fp-md-jump-highlight').forEach(function (el) {
        el.classList.remove('fp-md-jump-highlight');
      });
      wrap.removeEventListener('mouseup', onWrapMouseUp);
      wrap.removeEventListener('keyup', onWrapKeyUp);
      if (typeof document !== 'undefined') {
        document.removeEventListener('selectionchange', onSelectionChange);
        document.removeEventListener('pointerdown', onDocPointerDown, true);
        document.removeEventListener('keydown', onDocKeyDown, true);
      }
      if (shell && typeof shell.removeEventListener === 'function') {
        shell.removeEventListener('fp:md-review-changed', onReviewChanged);
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('fp:md-review-changed', onReviewChanged);
      }
      closePopover();
      hideCapsule();
      if (railEl && railEl.parentNode) railEl.remove();
      shell.classList.remove('has-md-review-rail');
    };
  }

  var api = {
    mount: mount,
    shouldDeferRefresh: shouldDeferRefresh,
    hasActiveSelection: hasActiveSelection,
  };

  if (typeof window !== 'undefined') {
    window.AnymuxMarkdownReview = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
