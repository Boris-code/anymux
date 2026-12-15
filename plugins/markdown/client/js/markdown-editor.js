/* global Blocks, AnymuxMarkdownReconciler, AnymuxMdEditorCore, module */

// Headless WYSIWYG + lossless Source Markdown editor for the file preview panel.
// Depends on window.AnymuxMarkdownReconciler and lazy-loads /vendor/markdown/md-editor-core.js.

(function (root) {
  'use strict';

  var VENDOR_EDITOR_SRC = '/vendor/markdown/md-editor-core.js';
  var MERMAID_DEBOUNCE_MS = 350;
  var DOCLINK_MAX_ITEMS = 12;

  var SLASH_ITEMS = [
    {
      id: 'h2',
      label: '二级标题',
      hint: '##',
      keywords: 'h2 heading title 标题',
      run: function (editor) { editor.chain().setHeading({ level: 2 }).run(); },
    },
    {
      id: 'h3',
      label: '三级标题',
      hint: '###',
      keywords: 'h3 heading subtitle 标题',
      run: function (editor) { editor.chain().setHeading({ level: 3 }).run(); },
    },
    {
      id: 'ul',
      label: '无序列表',
      hint: '- ',
      keywords: 'ul bullet list 列表',
      run: function (editor) { editor.chain().toggleBulletList().run(); },
    },
    {
      id: 'task',
      label: '任务清单',
      hint: '- [ ]',
      keywords: 'task todo checklist 待办',
      run: function (editor) { editor.chain().toggleTaskList().run(); },
    },
    {
      id: 'code',
      label: '代码块',
      hint: '```',
      keywords: 'code pre fence 代码',
      run: function (editor) { editor.chain().toggleCodeBlock().run(); },
    },
    {
      id: 'mermaid',
      label: 'Mermaid 图表',
      hint: 'graph',
      keywords: 'mermaid diagram chart 流程图',
      run: function (editor) {
        editor.chain().insertContent({
          type: 'codeBlock',
          attrs: { language: 'mermaid' },
          content: [{ type: 'text', text: 'flowchart LR\n  A[开始] --> B[完成]' }],
        }).run();
      },
    },
    {
      id: 'quote',
      label: '引用块',
      hint: '>',
      keywords: 'quote blockquote 引用',
      run: function (editor) { editor.chain().toggleBlockquote().run(); },
    },
    {
      id: 'table',
      label: '表格 3×3',
      hint: '3×3',
      keywords: 'table grid 表格',
      run: function (editor) { editor.chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(); },
    },
    {
      id: 'hr',
      label: '分割线',
      hint: '---',
      keywords: 'hr divider line 分割线',
      run: function (editor) { editor.chain().setHorizontalRule().run(); },
    },
  ];

  function getReconciler() {
    if (root.AnymuxMarkdownReconciler) return root.AnymuxMarkdownReconciler;
    if (typeof require === 'function') {
      try { return require('./markdown-reconciler.js'); } catch (_) { /* ignore */ }
    }
    return null;
  }

  function makeEl(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function buildExtensions(core) {
    return [
      core.StarterKit.configure({ link: { openOnClick: false } }),
      core.Image,
      core.Highlight,
      core.Table.configure({ resizable: false }),
      core.TableRow,
      core.TableHeader,
      core.TableCell,
      core.TaskList,
      core.TaskItem.configure({ nested: true }),
      core.Placeholder.configure({ placeholder: '输入 / 插入块，[[ 引用文档' }),
      core.Markdown,
    ];
  }

  function createFallbackUi() {
    return {
      el: makeEl,
      button: function (label, onClick, opts) {
        var btn = makeEl('button', 'blk-btn ' + ((opts && opts.className) || ''), label);
        btn.type = 'button';
        if (onClick) btn.addEventListener('click', onClick);
        return btn;
      },
      spinnerLine: function (label) { return makeEl('div', 'blk-loading', label || '加载中…'); },
      toast: function () {},
      errorText: function (err) { return (err && err.message) || String(err || '未知错误'); },
      confirmAction: function (opts) {
        if (typeof window.confirm === 'function') {
          try { return Promise.resolve(window.confirm((opts && opts.title) || '确认操作？')); } catch (_) { /* ignore */ }
        }
        return Promise.resolve(true);
      },
      promptText: null,
      busy: function (btn) {
        if (btn) btn.disabled = true;
        return function () { if (btn) btn.disabled = false; };
      },
      loadScript: function (src) {
        return new Promise(function (resolve, reject) {
          var s = document.createElement('script');
          s.src = src;
          s.onload = function () { resolve(); };
          s.onerror = function () { reject(new Error('Failed to load ' + src)); };
          document.head.appendChild(s);
        });
      },
      client: function () {
        return {
          get: function () { return Promise.reject(new Error('client_unavailable')); },
          send: function () { return Promise.reject(new Error('client_unavailable')); },
        };
      },
    };
  }

  function createCodeBlockNodeView(scheduleMermaid) {
    return function (node) {
      var wrap = document.createElement('div');
      var pre = document.createElement('pre');
      var code = document.createElement('code');
      if (node.attrs.language) code.className = 'language-' + node.attrs.language;
      pre.appendChild(code);
      wrap.appendChild(pre);

      var preview = null;
      var lastSource = null;

      function syncPreview(curNode) {
        var isMermaid = String(curNode.attrs.language || '').toLowerCase() === 'mermaid';
        if (!isMermaid) {
          if (preview) {
            preview.remove();
            preview = null;
            lastSource = null;
          }
          code.__fpMermaidRenderedSource = null;
          code.__fpMermaidRenderedLib = false;
          code.__fpMermaidPendingSource = null;
          return;
        }
        if (!preview) {
          preview = document.createElement('div');
          preview.className = 'fp-md-edit-mermaid-preview';
          preview.setAttribute('contenteditable', 'false');
          wrap.appendChild(preview);
        }
        var source = curNode.textContent || '';
        if (source !== lastSource) {
          lastSource = source;
          var lines = source.split('\n').filter(function (l) { return l.trim().length > 0; }).length;
          if (!preview.querySelector('svg')) {
            preview.textContent = 'Mermaid 图表预览 (' + lines + ' 行)';
          }
          scheduleMermaid();
        }
      }

      syncPreview(node);

      return {
        dom: wrap,
        contentDOM: code,
        update: function (updatedNode) {
          if (updatedNode.type !== node.type) return false;
          node = updatedNode;
          code.className = node.attrs.language ? 'language-' + node.attrs.language : '';
          syncPreview(node);
          return true;
        },
        stopEvent: function (ev) {
          return !!(preview && ev && ev.target && preview.contains(ev.target));
        },
        ignoreMutation: function (mutation) {
          return !!(preview && mutation && (mutation.target === preview || preview.contains(mutation.target)));
        },
      };
    };
  }

  function openEditor(body, file, refresh, opts) {
    if (!body) return null;
    var ui = (opts && opts.ui) || (root.Blocks && root.Blocks.ui) || createFallbackUi();
    var reconciler = getReconciler();
    if (!reconciler) {
      throw new Error('AnymuxMarkdownReconciler is required for markdown-editor.js');
    }

    var fileObj = file || {};
    var filePath = fileObj.absPath || fileObj.path || '';
    var fileName = fileObj.filename || (filePath ? filePath.split('/').pop() : '未命名.md');
    var initialContent = String(fileObj.rawContent != null ? fileObj.rawContent : '');
    var expected = { mtimeMs: fileObj.mtimeMs, size: fileObj.size };

    var initialFm = reconciler.extractFrontmatterRaw(initialContent);
    var frontmatter = initialFm.frontmatter;
    var originalBody = initialFm.body;
    var baseCanonical = '';

    var mode = 'visual';
    var dirty = false;
    var saving = false;
    var destroyed = false;
    var editor = null;
    var core = null;
    var sourceArea = null;
    var pmHost = null;

    var slashState = { open: false, range: null, items: [], selected: 0 };
    var doclinkState = { open: false, range: null, items: [], selected: 0 };
    var docFilesCache = null;
    var docFilesPromise = null;
    var mermaidTimer = null;
    var mermaidSeq = 0;
    var mermaidGen = 0;
    var mermaidQueue = Promise.resolve();
    var viewportRafId = null;
    var viewportRafFallback = false;

    // --- DOM scaffold ---------------------------------------------------------
    var prevMdWrap = body.querySelector && body.querySelector('.fp-md-wrap');
    if (prevMdWrap && typeof prevMdWrap.__fpMarkdownDispose === 'function') {
      try { prevMdWrap.__fpMarkdownDispose(); } catch (_) { /* ignore */ }
    }
    body.innerHTML = '';
    var wrap = makeEl('div', 'fp-md-editor');
    wrap.setAttribute('data-fp-hold-refresh', '1');

    var bar = makeEl('div', 'fp-md-editor-bar');
    var titleBox = makeEl('div', 'fp-md-editor-title');
    var titleName = makeEl('strong', '', fileName);
    titleName.title = filePath || fileName;
    titleBox.append(titleName);

    var seg = makeEl('div', 'fp-md-editor-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', '编辑模式');
    var visualBtn = makeEl('button', 'fp-md-editor-seg-btn is-active', '所见即所得');
    visualBtn.type = 'button';
    visualBtn.setAttribute('data-mode', 'visual');
    visualBtn.setAttribute('aria-pressed', 'true');
    var sourceBtn = makeEl('button', 'fp-md-editor-seg-btn', '源码');
    sourceBtn.type = 'button';
    sourceBtn.setAttribute('data-mode', 'source');
    sourceBtn.setAttribute('aria-pressed', 'false');
    seg.append(visualBtn, sourceBtn);

    var reasonEl = makeEl('span', 'fp-md-editor-reason');
    reasonEl.hidden = true;

    var statusEl = makeEl('span', 'fp-md-editor-status', '已保存');
    statusEl.setAttribute('role', 'status');
    statusEl.setAttribute('aria-live', 'polite');

    var actions = makeEl('div', 'fp-md-editor-actions');
    var cancelBtn = ui.button('取消', onCancel, { className: 'blk-btn-ghost blk-btn-small' });
    var saveBtn = ui.button('保存', onSave, { className: 'blk-btn-primary blk-btn-small', kbd: 'Mod+S' });
    actions.append(cancelBtn, saveBtn);

    bar.append(titleBox, seg, reasonEl, statusEl, actions);

    var host = makeEl('div', 'fp-md-editor-host');
    var fmCapsule = makeEl('details', 'fp-md-editor-fm');
    var fmSummary = makeEl('summary', 'fp-md-editor-fm-head');
    var fmLabel = makeEl('span', 'fp-md-editor-fm-label', '文档属性');
    var fmEditBtn = makeEl('button', 'fp-md-editor-fm-action', '源码编辑');
    fmEditBtn.type = 'button';
    fmEditBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (mode === 'source' || destroyed) return;
      mountSourceMode(computeVisualContent());
    });
    fmSummary.append(fmLabel, fmEditBtn);
    var fmPre = makeEl('pre', '', '');
    fmCapsule.append(fmSummary, fmPre);
    fmCapsule.hidden = true;

    wrap.append(bar, host);

    // Floating popovers (position: fixed, kept inside wrap for clean DOM lifecycle)
    var bubbleEl = makeEl('div', 'fp-md-edit-bubble');
    bubbleEl.setAttribute('role', 'toolbar');
    bubbleEl.setAttribute('aria-label', '文本格式');
    bubbleEl.hidden = true;
    var slashEl = makeEl('div', 'fp-md-slash-menu');
    slashEl.setAttribute('role', 'listbox');
    slashEl.setAttribute('aria-label', '插入内容块');
    slashEl.hidden = true;
    var doclinkEl = makeEl('div', 'fp-md-doclink-menu');
    doclinkEl.setAttribute('role', 'listbox');
    doclinkEl.setAttribute('aria-label', '引用仓库文档');
    doclinkEl.hidden = true;
    var tableGhostLayer = makeEl('div', 'fp-md-table-ghost-layer');
    tableGhostLayer.setAttribute('role', 'toolbar');
    tableGhostLayer.setAttribute('aria-label', '表格操作');
    tableGhostLayer.hidden = true;

    wrap.append(bubbleEl, slashEl, doclinkEl, tableGhostLayer);
    body.appendChild(wrap);

    // --- status & UI state helpers --------------------------------------------

    function setDirty(nextDirty) {
      dirty = !!nextDirty;
      if (dirty) wrap.setAttribute('data-fp-dirty', '1');
      else wrap.removeAttribute('data-fp-dirty');
      statusEl.classList.toggle('is-dirty', dirty);
      if (dirty) {
        statusEl.classList.remove('is-error');
        statusEl.textContent = '未保存';
      } else if (!statusEl.classList.contains('is-error')) {
        statusEl.textContent = '已保存';
      }
    }

    function setStatus(text, isError) {
      statusEl.textContent = text;
      statusEl.classList.toggle('is-error', !!isError);
      if (isError) statusEl.classList.remove('is-dirty');
    }

    function updateModeButtons() {
      var isVisual = mode === 'visual';
      visualBtn.classList.toggle('is-active', isVisual);
      visualBtn.setAttribute('aria-pressed', isVisual ? 'true' : 'false');
      sourceBtn.classList.toggle('is-active', !isVisual);
      sourceBtn.setAttribute('aria-pressed', !isVisual ? 'true' : 'false');
    }

    function syncFmCapsule() {
      if (mode === 'visual' && frontmatter) {
        fmPre.textContent = frontmatter.trimEnd();
        fmCapsule.hidden = false;
      } else {
        fmCapsule.hidden = true;
      }
    }

    function updateReasonBanner(elig) {
      if (elig && !elig.eligible) {
        var msg = elig.message || elig.reason || '文档含不适合可视化编辑的语法，已切换至源码模式';
        reasonEl.textContent = msg;
        reasonEl.hidden = false;
      } else {
        reasonEl.textContent = '';
        reasonEl.hidden = true;
      }
    }

    function hideAllPopovers() {
      bubbleEl.hidden = true;
      slashState.open = false;
      slashEl.hidden = true;
      doclinkState.open = false;
      doclinkEl.hidden = true;
      tableGhostLayer.hidden = true;
    }

    // --- floating format bubble -----------------------------------------------

    var bubbleButtons = [];

    function buildBubble() {
      var defs = [
        { label: 'B', title: '粗体', active: function (ed) { return ed.isActive('bold'); }, run: function (ed) { ed.chain().toggleBold().run(); } },
        { label: 'I', title: '斜体', active: function (ed) { return ed.isActive('italic'); }, run: function (ed) { ed.chain().toggleItalic().run(); } },
        { label: 'S', title: '删除线', active: function (ed) { return ed.isActive('strike'); }, run: function (ed) { ed.chain().toggleStrike().run(); } },
        { label: '<>', title: '行内代码', active: function (ed) { return ed.isActive('code'); }, run: function (ed) { ed.chain().toggleCode().run(); } },
        { label: '高亮', title: '文本高亮', active: function (ed) { return ed.isActive('highlight'); }, run: function (ed) { ed.chain().toggleHighlight().run(); } },
        { sep: true },
        { label: 'H2', title: '二级标题', active: function (ed) { return ed.isActive('heading', { level: 2 }); }, run: function (ed) { ed.chain().toggleHeading({ level: 2 }).run(); } },
        { label: 'H3', title: '三级标题', active: function (ed) { return ed.isActive('heading', { level: 3 }); }, run: function (ed) { ed.chain().toggleHeading({ level: 3 }).run(); } },
        { label: '链', title: '设置或取消链接', active: function (ed) { return ed.isActive('link'); }, run: handleLinkAction },
      ];

      defs.forEach(function (def) {
        if (def.sep) {
          bubbleEl.appendChild(makeEl('span', 'fp-md-cap-sep'));
          return;
        }
        var btn = makeEl('button', 'fp-md-cap-btn', def.label);
        btn.type = 'button';
        btn.title = def.title;
        btn.setAttribute('aria-pressed', 'false');
        btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
        btn.addEventListener('click', function () {
          if (!editor || destroyed) return;
          def.run(editor);
          focusEditor();
          updateBubble();
        });
        bubbleEl.appendChild(btn);
        bubbleButtons.push({ btn: btn, def: def });
      });
    }

    function focusEditor() {
      if (editor && editor.commands && typeof editor.commands.focus === 'function') {
        try { editor.commands.focus(); } catch (_) { /* ignore headless focus without rAF */ }
      }
    }

    function applyLinkValue(ed, range, url) {
      if (url == null || destroyed) return;
      var trimmed = String(url).trim();
      var chain = ed.chain().setTextSelection(range);
      if (!trimmed) {
        chain.unsetLink().run();
      } else {
        chain.setLink({ href: trimmed }).run();
      }
      focusEditor();
      updateBubble();
    }

    function handleLinkAction(ed) {
      var sel = ed.state.selection;
      var range = { from: sel.from, to: sel.to };
      var existing = (ed.getAttributes('link') && ed.getAttributes('link').href) || '';
      if (ui && typeof ui.promptText === 'function') {
        ui.promptText({
          title: '链接地址',
          placeholder: 'https://example.com（留空移除链接）',
          value: existing,
          confirmLabel: '应用',
        }).then(function (val) {
          applyLinkValue(ed, range, val);
        });
        return;
      }
      if (typeof window.prompt === 'function') {
        try {
          var val = window.prompt('输入链接地址（留空则移除链接）', existing);
          applyLinkValue(ed, range, val);
        } catch (_) { /* jsdom throws Not implemented */ }
      }
    }

    function getCaretRect(pos) {
      if (editor && editor.view && typeof editor.view.coordsAtPos === 'function') {
        try {
          var c = editor.view.coordsAtPos(pos);
          if (c && (c.left || c.top || c.right || c.bottom)) {
            return {
              left: c.left,
              right: c.right || c.left,
              top: c.top,
              bottom: c.bottom || c.top + 18,
            };
          }
        } catch (_) { /* fallback */ }
      }
      var sel = window.getSelection && window.getSelection();
      if (sel && sel.rangeCount > 0) {
        var r = sel.getRangeAt(0).getBoundingClientRect();
        if (r && (r.left || r.top || r.width || r.height)) return r;
      }
      var hostRect = pmHost ? pmHost.getBoundingClientRect() : { left: 24, top: 80, right: 200, bottom: 100 };
      return { left: hostRect.left + 16, right: hostRect.left + 16, top: hostRect.top + 16, bottom: hostRect.top + 36 };
    }

    function positionPopupNearCaret(el, pos, preferAbove) {
      var rect = getCaretRect(pos);
      var vw = window.innerWidth || 1024;
      var vh = window.innerHeight || 768;
      var width = el.offsetWidth || 248;
      var height = el.offsetHeight || 36;
      var left = clamp(rect.left, 8, Math.max(8, vw - width - 8));
      var top = preferAbove ? rect.top - height - 8 : rect.bottom + 6;
      if (preferAbove && top < 8) top = rect.bottom + 8;
      if (!preferAbove && top + height > vh - 8) top = Math.max(8, rect.top - height - 6);
      el.style.left = Math.round(left) + 'px';
      el.style.top = Math.round(clamp(top, 8, Math.max(8, vh - height - 8))) + 'px';
    }

    function updateBubble() {
      if (mode !== 'visual' || !editor || destroyed) {
        bubbleEl.hidden = true;
        return;
      }
      var sel = editor.state.selection;
      if (!sel || sel.empty || editor.isActive('codeBlock') || slashState.open || doclinkState.open) {
        bubbleEl.hidden = true;
        return;
      }
      bubbleButtons.forEach(function (entry) {
        var active = !!entry.def.active(editor);
        entry.btn.classList.toggle('is-active', active);
        entry.btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      bubbleEl.hidden = false;
      positionPopupNearCaret(bubbleEl, sel.from, true);
    }

    // --- slash & doclink contextual menus ------------------------------------

    function renderMenuOptions(menuEl, state, onPick, getSubLabel) {
      menuEl.innerHTML = '';
      if (!state.items.length) {
        menuEl.appendChild(makeEl('div', 'fp-md-menu-hint', '无匹配项'));
        return;
      }
      state.items.forEach(function (item, idx) {
        var selected = idx === state.selected;
        var btn = makeEl('button', 'fp-md-menu-opt' + (selected ? ' is-selected' : ''));
        btn.type = 'button';
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
        var labelSpan = makeEl('span', '', item.label || item.name || item);
        var hintSpan = makeEl('span', 'fp-md-menu-hint', getSubLabel(item));
        btn.append(labelSpan, hintSpan);
        btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
        btn.addEventListener('click', function () { onPick(item); });
        menuEl.appendChild(btn);
      });
    }

    function executeSlashItem(item) {
      if (!editor || !slashState.range || !item) return;
      var range = slashState.range;
      slashState.open = false;
      slashEl.hidden = true;
      editor.chain().deleteRange(range).run();
      item.run(editor);
      focusEditor();
      updateMenusAndHandles();
    }

    function executeDoclinkItem(item) {
      if (!editor || !doclinkState.range || !item) return;
      var range = doclinkState.range;
      doclinkState.open = false;
      doclinkEl.hidden = true;
      editor.chain().deleteRange(range).insertContent('[[' + item.path + ']]').run();
      focusEditor();
      updateMenusAndHandles();
    }

    function ensureDocFilesLoaded() {
      if (docFilesCache) return Promise.resolve(docFilesCache);
      if (docFilesPromise) return docFilesPromise;
      var req = (root.Blocks && typeof root.Blocks.fileIndex === 'function')
        ? root.Blocks.fileIndex()
        : ui.client(fileObj.serverId).get('/api/files/index', { path: '.', paneId: fileObj.paneId });

      docFilesPromise = Promise.resolve(req).then(function (data) {
        var list = (data && data.files) || [];
        docFilesCache = list
          .map(function (entry) { return typeof entry === 'string' ? entry : (entry && entry.path) || ''; })
          .filter(function (p) { return /\.(md|markdown|mdx)$/i.test(p); });
        return docFilesCache;
      }).catch(function () {
        docFilesPromise = null;
        return [];
      });
      return docFilesPromise;
    }

    function refreshDoclinkMenu(query, range) {
      doclinkState.open = true;
      doclinkState.range = range;
      doclinkState.selected = 0;

      function applyList(paths) {
        if (destroyed || !doclinkState.open || !editor) return;
        var q = String(query || '').toLowerCase();
        var filtered = paths.filter(function (p) {
          return !q || p.toLowerCase().indexOf(q) !== -1;
        }).slice(0, DOCLINK_MAX_ITEMS).map(function (p) {
          var slashIdx = p.lastIndexOf('/');
          return {
            path: p,
            name: slashIdx >= 0 ? p.slice(slashIdx + 1) : p,
          };
        });
        doclinkState.items = filtered;
        doclinkState.selected = 0;
        renderMenuOptions(doclinkEl, doclinkState, executeDoclinkItem, function (it) { return it.path; });
        doclinkEl.hidden = false;
        positionPopupNearCaret(doclinkEl, range.to, false);
      }

      if (docFilesCache) {
        applyList(docFilesCache);
      } else {
        doclinkEl.innerHTML = '';
        doclinkEl.appendChild(makeEl('div', 'fp-md-menu-hint', '正在索引仓库 Markdown…'));
        doclinkEl.hidden = false;
        positionPopupNearCaret(doclinkEl, range.to, false);
        ensureDocFilesLoaded().then(applyList);
      }
    }

    function updateContextualTriggers() {
      if (mode !== 'visual' || !editor || destroyed) {
        slashState.open = false;
        slashEl.hidden = true;
        doclinkState.open = false;
        doclinkEl.hidden = true;
        return;
      }
      var sel = editor.state.selection;
      if (!sel || !sel.empty || editor.isActive('codeBlock')) {
        slashState.open = false;
        slashEl.hidden = true;
        doclinkState.open = false;
        doclinkEl.hidden = true;
        return;
      }

      var $from = sel.$from;
      var blockStart = $from.start();
      var textBefore = editor.state.doc.textBetween(blockStart, $from.pos, '\n', '\0');

      var docMatch = /\[\[([^\[\]\n]*)$/.exec(textBefore);
      if (docMatch) {
        slashState.open = false;
        slashEl.hidden = true;
        var docRange = { from: $from.pos - docMatch[0].length, to: $from.pos };
        refreshDoclinkMenu(docMatch[1], docRange);
        return;
      }
      doclinkState.open = false;
      doclinkEl.hidden = true;

      var slashMatch = /(?:^|\s)\/([a-z0-9-]*)$/.exec(textBefore);
      if (slashMatch) {
        var q = slashMatch[1].toLowerCase();
        var slashOffset = slashMatch[0].indexOf('/');
        var slashFrom = $from.pos - (slashMatch[0].length - slashOffset);
        var items = SLASH_ITEMS.filter(function (it) {
          return !q || it.id.indexOf(q) !== -1 || it.label.toLowerCase().indexOf(q) !== -1 || it.keywords.toLowerCase().indexOf(q) !== -1;
        });
        if (items.length) {
          slashState.open = true;
          slashState.range = { from: slashFrom, to: $from.pos };
          slashState.items = items;
          slashState.selected = 0;
          renderMenuOptions(slashEl, slashState, executeSlashItem, function (it) { return it.hint; });
          slashEl.hidden = false;
          positionPopupNearCaret(slashEl, $from.pos, false);
          return;
        }
      }
      slashState.open = false;
      slashEl.hidden = true;
    }

    // --- table ghost handles --------------------------------------------------

    function buildTableGhosts() {
      var defs = [
        { label: '+行', title: '在下方插入行', run: function (ed) { ed.chain().addRowAfter().run(); } },
        { label: '+列', title: '在右侧插入列', run: function (ed) { ed.chain().addColumnAfter().run(); } },
        { label: '删行', title: '删除当前行', run: function (ed) { ed.chain().deleteRow().run(); } },
        { label: '删列', title: '删除当前列', run: function (ed) { ed.chain().deleteColumn().run(); } },
        { label: '删表', title: '删除整张表格', run: function (ed) { ed.chain().deleteTable().run(); } },
      ];
      defs.forEach(function (def) {
        var btn = makeEl('button', 'fp-md-table-ghost-btn', def.label);
        btn.type = 'button';
        btn.title = def.title;
        btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
        btn.addEventListener('click', function () {
          if (!editor || destroyed) return;
          def.run(editor);
          focusEditor();
          updateMenusAndHandles();
        });
        tableGhostLayer.appendChild(btn);
      });
    }

    function updateTableGhosts() {
      if (mode !== 'visual' || !editor || destroyed || !editor.isActive('table')) {
        tableGhostLayer.hidden = true;
        return;
      }
      var tableEl = null;
      try {
        var domAt = editor.view.domAtPos(editor.state.selection.from);
        var node = domAt && domAt.node;
        var el = node && (node.nodeType === 1 ? node : node.parentElement);
        tableEl = el && el.closest ? el.closest('table') : null;
      } catch (_) { /* ignore */ }

      if (!tableEl) {
        tableEl = pmHost && pmHost.querySelector('table');
      }
      if (!tableEl) {
        tableGhostLayer.hidden = true;
        return;
      }

      var rect = tableEl.getBoundingClientRect();
      var vw = window.innerWidth || 1024;
      var vh = window.innerHeight || 768;
      tableGhostLayer.hidden = false;
      var lw = tableGhostLayer.offsetWidth || 210;
      var lh = tableGhostLayer.offsetHeight || 24;
      var top = rect.top > lh + 10 ? rect.top - lh - 4 : rect.bottom + 4;
      var left = rect.right ? rect.right - lw : rect.left;
      tableGhostLayer.style.left = Math.round(clamp(left, 8, Math.max(8, vw - lw - 8))) + 'px';
      tableGhostLayer.style.top = Math.round(clamp(top, 8, Math.max(8, vh - lh - 8))) + 'px';
    }

    function updateMenusAndHandles() {
      updateContextualTriggers();
      updateBubble();
      updateTableGhosts();
    }

    // --- live Mermaid preview -------------------------------------------------

    function renderMermaidPreviews() {
      if (destroyed || mode !== 'visual' || !pmHost) return;
      var codeNodes = pmHost.querySelectorAll('pre > code.language-mermaid');
      var hasMermaid = !!(root.mermaid && typeof root.mermaid.render === 'function');
      var dirtyTasks = [];

      for (var i = 0; i < codeNodes.length; i++) {
        var codeEl = codeNodes[i];
        var pre = codeEl.parentElement;
        if (!pre) continue;
        var preview = pre.nextElementSibling;
        if (!preview || !preview.classList.contains('fp-md-edit-mermaid-preview')) continue;
        var src = codeEl.textContent || '';
        if (!src.trim()) {
          if (codeEl.__fpMermaidRenderedSource !== '' || codeEl.__fpMermaidRenderedLib !== hasMermaid) {
            codeEl.__fpMermaidRenderedSource = '';
            codeEl.__fpMermaidRenderedLib = hasMermaid;
            codeEl.__fpMermaidPendingSource = null;
            preview.textContent = 'Mermaid 图表预览 (空)';
          }
          continue;
        }
        if (!hasMermaid) {
          if (codeEl.__fpMermaidRenderedSource !== src || codeEl.__fpMermaidRenderedLib !== false) {
            var plainLines = src.split('\n').filter(function (l) { return l.trim().length > 0; }).length;
            codeEl.__fpMermaidRenderedSource = src;
            codeEl.__fpMermaidRenderedLib = false;
            codeEl.__fpMermaidPendingSource = null;
            preview.textContent = 'Mermaid 图表预览 (' + plainLines + ' 行)';
          }
          continue;
        }
        if (codeEl.__fpMermaidRenderedSource === src && codeEl.__fpMermaidRenderedLib === true) {
          continue;
        }
        dirtyTasks.push({ codeEl: codeEl, preview: preview, src: src });
      }

      if (!dirtyTasks.length) return;
      var allAlreadyPending = dirtyTasks.every(function (t) { return t.codeEl.__fpMermaidPendingSource === t.src; });
      if (allAlreadyPending) return;

      var gen = ++mermaidGen;
      dirtyTasks.forEach(function (task) {
        task.codeEl.__fpMermaidPendingSource = task.src;
        mermaidQueue = mermaidQueue.then(function () {
          if (destroyed || mode !== 'visual' || gen !== mermaidGen) return;
          if (!task.preview.isConnected || !task.codeEl.isConnected) return;
          if ((task.codeEl.textContent || '') !== task.src) return;
          if (task.codeEl.__fpMermaidRenderedSource === task.src && task.codeEl.__fpMermaidRenderedLib === true) return;
          if (!root.mermaid || typeof root.mermaid.render !== 'function') return;

          var lines = task.src.split('\n').filter(function (l) { return l.trim().length > 0; }).length;
          var renderId = 'fp-md-edit-mmd-' + (++mermaidSeq);
          var renderPromise;
          try {
            renderPromise = Promise.resolve(root.mermaid.render(renderId, task.src));
          } catch (syncErr) {
            renderPromise = Promise.reject(syncErr);
          }

          return renderPromise.then(function (res) {
            if (task.codeEl.__fpMermaidPendingSource === task.src) task.codeEl.__fpMermaidPendingSource = null;
            if (destroyed || mode !== 'visual' || !task.preview.isConnected || !task.codeEl.isConnected) return;
            if ((task.codeEl.textContent || '') !== task.src) return;
            if (res && typeof res.svg === 'string') {
              task.preview.innerHTML = res.svg;
            } else if (typeof res === 'string') {
              task.preview.innerHTML = res;
            }
            task.codeEl.__fpMermaidRenderedSource = task.src;
            task.codeEl.__fpMermaidRenderedLib = true;
          }).catch(function () {
            if (task.codeEl.__fpMermaidPendingSource === task.src) task.codeEl.__fpMermaidPendingSource = null;
            if (destroyed || mode !== 'visual' || !task.preview.isConnected || !task.codeEl.isConnected) return;
            if ((task.codeEl.textContent || '') !== task.src) return;
            task.preview.textContent = 'Mermaid 语法等待完善 (' + lines + ' 行)';
            task.codeEl.__fpMermaidRenderedSource = task.src;
            task.codeEl.__fpMermaidRenderedLib = true;
          });
        });
      });
    }

    function scheduleMermaidRender() {
      if (mermaidTimer) clearTimeout(mermaidTimer);
      mermaidTimer = setTimeout(function () {
        mermaidTimer = null;
        renderMermaidPreviews();
      }, MERMAID_DEBOUNCE_MS);
    }

    // --- serialization & lossless reconciliation ------------------------------

    function normalizeDoclinks(md) {
      return String(md || '').replace(/\\\[\\\[([^\]\n]+?)\\\]\\\]/g, '[[$1]]');
    }

    function getEditorMarkdown(ed) {
      return normalizeDoclinks(ed ? ed.getMarkdown() : '');
    }

    function roundTripCandidate(candidate) {
      if (!core) return candidate;
      var tmpHost = document.createElement('div');
      var tmp = new core.Editor({
        element: tmpHost,
        extensions: buildExtensions(core),
        content: candidate,
        contentType: 'markdown',
      });
      var out = getEditorMarkdown(tmp);
      tmp.destroy();
      return out;
    }

    function computeVisualContent() {
      if (!editor) return frontmatter + originalBody;
      var edited = getEditorMarkdown(editor);
      var reconciledBody = reconciler.reconcileMarkdown({
        originalSource: originalBody,
        baseCanonical: baseCanonical,
        edited: edited,
        dmp: core && core.dmp,
        roundTrip: roundTripCandidate,
      });
      return frontmatter + reconciledBody;
    }

    function getFinalContent() {
      if (mode === 'source' && sourceArea) {
        return sourceArea.value;
      }
      return computeVisualContent();
    }

    // --- mount visual / source modes ------------------------------------------

    function destroyVisualEditor() {
      cancelViewportRaf();
      mermaidGen += 1;
      if (mermaidTimer) {
        clearTimeout(mermaidTimer);
        mermaidTimer = null;
      }
      hideAllPopovers();
      if (editor) {
        try { editor.destroy(); } catch (_) { /* ignore */ }
        editor = null;
      }
      pmHost = null;
    }

    function mountSourceMode(text) {
      destroyVisualEditor();
      mode = 'source';
      updateModeButtons();
      syncFmCapsule();
      host.innerHTML = '';
      sourceArea = makeEl('textarea', 'fp-md-source-area');
      sourceArea.spellcheck = false;
      sourceArea.setAttribute('aria-label', '编辑 ' + fileName);
      sourceArea.value = text;
      sourceArea.addEventListener('input', function () {
        setDirty(true);
      });
      sourceArea.addEventListener('keydown', function (e) {
        if (e.key === 'Tab' && !e.shiftKey) {
          e.preventDefault();
          if (typeof sourceArea.setRangeText === 'function') {
            sourceArea.setRangeText('  ', sourceArea.selectionStart, sourceArea.selectionEnd, 'end');
          } else {
            var s = sourceArea.selectionStart;
            var end = sourceArea.selectionEnd;
            sourceArea.value = sourceArea.value.slice(0, s) + '  ' + sourceArea.value.slice(end);
            sourceArea.selectionStart = sourceArea.selectionEnd = s + 2;
          }
          setDirty(true);
        }
      });
      host.appendChild(sourceArea);
      if (!dirty) setStatus('已保存', false);
      sourceArea.focus();
    }

    function createVisualEditor(loadedCore) {
      if (destroyed) return;
      core = loadedCore;
      mode = 'visual';
      updateModeButtons();
      host.innerHTML = '';
      syncFmCapsule();
      host.appendChild(fmCapsule);

      pmHost = makeEl('div', 'fp-md-prosemirror-host');
      host.appendChild(pmHost);

      var suppressUpdates = true;
      editor = new core.Editor({
        element: pmHost,
        extensions: buildExtensions(core),
        content: originalBody,
        contentType: 'markdown',
        onUpdate: function () {
          if (suppressUpdates || destroyed) return;
          if (getEditorMarkdown(editor).trim() !== baseCanonical.trim()) setDirty(true);
          if (pmHost && pmHost.querySelector('code.language-mermaid')) {
            scheduleMermaidRender();
          }
          updateMenusAndHandles();
        },
        onSelectionUpdate: function () {
          if (destroyed) return;
          updateMenusAndHandles();
        },
      });

      if (editor && editor.view && typeof editor.view.setProps === 'function') {
        editor.view.setProps({
          nodeViews: Object.assign({}, editor.view.props && editor.view.props.nodeViews, {
            codeBlock: createCodeBlockNodeView(scheduleMermaidRender),
          }),
        });
      }

      renderMermaidPreviews();
      focusEditor();
      baseCanonical = getEditorMarkdown(editor);
      suppressUpdates = false;
      if (!dirty) setStatus('已保存', false);
      updateMenusAndHandles();
    }

    function mountVisualMode(fullText) {
      var elig = reconciler.checkRichModeEligibility(fullText);
      updateReasonBanner(elig);
      if (!elig.eligible) {
        mountSourceMode(fullText);
        return;
      }

      var fm = reconciler.extractFrontmatterRaw(fullText);
      frontmatter = fm.frontmatter;
      originalBody = fm.body;
      sourceArea = null;

      if (root.AnymuxMdEditorCore) {
        createVisualEditor(root.AnymuxMdEditorCore);
        return;
      }

      mode = 'visual';
      updateModeButtons();
      host.innerHTML = '';
      host.appendChild(ui.spinnerLine('正在加载所见编辑器…'));

      ui.loadScript(VENDOR_EDITOR_SRC).then(function () {
        if (destroyed) return;
        if (!root.AnymuxMdEditorCore) {
          throw new Error('editor_core_missing');
        }
        createVisualEditor(root.AnymuxMdEditorCore);
      }).catch(function () {
        if (destroyed) return;
        ui.toast('所见编辑器加载失败，已切换至源码模式', { error: true });
        mountSourceMode(fullText);
      });
    }

    // --- mode switching, save, cancel, keyboard -------------------------------

    visualBtn.addEventListener('click', function () {
      if (mode === 'visual' || destroyed) return;
      var current = sourceArea ? sourceArea.value : initialContent;
      var elig = reconciler.checkRichModeEligibility(current);
      updateReasonBanner(elig);
      if (!elig.eligible) {
        var msg = elig.message || elig.reason || '文档含不适合可视化编辑的语法';
        ui.toast(msg);
        setStatus(msg, false);
        return;
      }
      mountVisualMode(current);
    });

    sourceBtn.addEventListener('click', function () {
      if (mode === 'source' || destroyed) return;
      var current = computeVisualContent();
      mountSourceMode(current);
    });

    function onSave(saveOpts) {
      var stayInEditor = !!(saveOpts && saveOpts.stayInEditor);
      if (destroyed || saving) return;
      saving = true;
      var finalContent = getFinalContent();
      var done = ui.busy(saveBtn, '保存中');
      ui.client(fileObj.serverId).send('PUT', '/api/files/content', {
        path: filePath,
        content: finalContent,
        expectedMtimeMs: expected.mtimeMs,
        expectedSize: expected.size,
      }).then(function (res) {
        saving = false;
        done();
        if (destroyed) return;
        if (res && typeof res === 'object') {
          if (res.mtimeMs != null) {
            expected.mtimeMs = res.mtimeMs;
            fileObj.mtimeMs = res.mtimeMs;
          }
          if (res.size != null) {
            expected.size = res.size;
            fileObj.size = res.size;
          }
        }
        fileObj.rawContent = finalContent;
        var savedFm = reconciler.extractFrontmatterRaw(finalContent);
        frontmatter = savedFm.frontmatter;
        originalBody = savedFm.body;
        if (mode === 'visual' && editor) {
          baseCanonical = getEditorMarkdown(editor);
        }
        syncFmCapsule();
        setDirty(false);
        setStatus('已保存', false);
        ui.toast('已保存 ' + fileName);
        if (stayInEditor) return;
        destroy();
        if (typeof refresh === 'function') refresh();
      }).catch(function (err) {
        saving = false;
        done();
        if (destroyed) return;
        var msg = (err && err.message === 'file_changed_on_disk')
          ? '磁盘上的文件已变化，未保存（复制改动后刷新）'
          : ui.errorText(err);
        setStatus(msg, true);
        ui.toast(msg, { error: true });
      });
    }

    function onCancel() {
      if (destroyed) return;
      if (!dirty) {
        destroy();
        if (typeof refresh === 'function') refresh();
        return;
      }
      ui.confirmAction({
        title: '放弃未保存的修改？',
        confirmLabel: '放弃',
        danger: true,
      }).then(function (ok) {
        if (!ok || destroyed) return;
        destroy();
        if (typeof refresh === 'function') refresh();
      });
    }

    function handleActiveMenuKey(e, state, menuEl, onPick) {
      if (!state.open || !state.items.length) return false;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        state.selected = (state.selected + 1) % state.items.length;
        renderMenuOptions(menuEl, state, onPick, function (it) { return it.hint || it.path || ''; });
        return true;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        state.selected = (state.selected - 1 + state.items.length) % state.items.length;
        renderMenuOptions(menuEl, state, onPick, function (it) { return it.hint || it.path || ''; });
        return true;
      }
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        onPick(state.items[state.selected]);
        return true;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        state.open = false;
        menuEl.hidden = true;
        return true;
      }
      return false;
    }

    function onWrapKeyDownCapture(e) {
      if (destroyed) return;
      if (slashState.open && handleActiveMenuKey(e, slashState, slashEl, executeSlashItem)) return;
      if (doclinkState.open && handleActiveMenuKey(e, doclinkState, doclinkEl, executeDoclinkItem)) return;
    }

    function isParked() {
      return !!(wrap.closest && wrap.closest('[data-fp-parked="1"]'));
    }

    function isFocusInsideEditor(e) {
      if (e && e.target && wrap.contains(e.target)) return true;
      var active = ownerDoc && ownerDoc.activeElement;
      return !!(active && wrap.contains(active));
    }

    function onDocumentKeyDown(e) {
      if (destroyed || !wrap.isConnected) return;
      if (wrap.closest && wrap.closest('[hidden]')) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 's') {
        if (!isFocusInsideEditor(e)) return;
        if (ownerDoc && ownerDoc.querySelector('.blk-dialog-overlay')) return;
        e.preventDefault();
        e.stopPropagation();
        onSave({ stayInEditor: true });
      }
    }

    function cancelViewportRaf() {
      if (viewportRafId == null) return;
      if (viewportRafFallback) {
        clearTimeout(viewportRafId);
      } else if (typeof root.cancelAnimationFrame === 'function') {
        root.cancelAnimationFrame(viewportRafId);
      }
      viewportRafId = null;
      viewportRafFallback = false;
    }

    function runViewportChange() {
      if (destroyed || mode !== 'visual') return;
      updateBubble();
      updateTableGhosts();
    }

    function onViewportChange() {
      if (destroyed || mode !== 'visual' || viewportRafId != null) return;
      if (typeof root.requestAnimationFrame === 'function') {
        viewportRafFallback = false;
        viewportRafId = root.requestAnimationFrame(function () {
          viewportRafId = null;
          runViewportChange();
        });
      } else {
        viewportRafFallback = true;
        viewportRafId = setTimeout(function () {
          viewportRafId = null;
          viewportRafFallback = false;
          runViewportChange();
        }, 16);
      }
    }

    var ownerDoc = body.ownerDocument || (typeof document !== 'undefined' ? document : null);
    var ownerWin = (ownerDoc && ownerDoc.defaultView) || (typeof window !== 'undefined' ? window : null);

    wrap.addEventListener('keydown', onWrapKeyDownCapture, true);
    if (ownerDoc) ownerDoc.addEventListener('keydown', onDocumentKeyDown, true);
    host.addEventListener('scroll', onViewportChange, { passive: true });
    if (ownerWin) ownerWin.addEventListener('resize', onViewportChange);

    var unmountObserver = null;
    function bindUnmountObserver() {
      if (destroyed || typeof MutationObserver === 'undefined') return;
      if (unmountObserver) {
        unmountObserver.disconnect();
        unmountObserver = null;
      }
      if (!body || (body.nodeType !== 1 && body.nodeType !== 11)) return;
      unmountObserver = new MutationObserver(function () {
        if (destroyed) return;
        if (!wrap.isConnected) {
          if (isParked()) {
            cancelViewportRaf();
            hideAllPopovers();
            return;
          }
          destroy();
        }
      });
      unmountObserver.observe(body, { childList: true });
    }
    bindUnmountObserver();

    function pauseForPark() {
      if (destroyed) return;
      cancelViewportRaf();
      hideAllPopovers();
    }

    wrap.__fpEditorDirty = function () { return !destroyed && dirty; };
    wrap.__fpEditorDispose = destroy;
    wrap.__fpEditorPause = pauseForPark;
    wrap.__fpEditorRebindObserver = bindUnmountObserver;

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      wrap.removeAttribute('data-fp-dirty');
      cancelViewportRaf();
      destroyVisualEditor();
      wrap.removeEventListener('keydown', onWrapKeyDownCapture, true);
      if (ownerDoc && typeof ownerDoc.removeEventListener === 'function') {
        ownerDoc.removeEventListener('keydown', onDocumentKeyDown, true);
      }
      host.removeEventListener('scroll', onViewportChange);
      if (ownerWin && typeof ownerWin.removeEventListener === 'function') {
        ownerWin.removeEventListener('resize', onViewportChange);
      }
      if (unmountObserver) {
        unmountObserver.disconnect();
        unmountObserver = null;
      }
    }

    buildBubble();
    buildTableGhosts();
    mountVisualMode(initialContent);

    return {
      destroy: destroy,
      getMode: function () { return mode; },
      getContent: getFinalContent,
      isDirty: function () { return !destroyed && dirty; },
    };
  }

  root.AnymuxMarkdown = root.AnymuxMarkdown || {};
  root.AnymuxMarkdown.openEditor = openEditor;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { openEditor: openEditor };
  }
})(typeof window !== 'undefined' ? window : globalThis);
