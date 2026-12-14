/* global Api, Store, state, FilePreview */

// The block kit: the shared UI of the tools beside the shell (icons, keys,
// spinners, dialogs, toasts, request merging, unified diffs), used by the
// blocks, the file preview's renderers, the workspace pickers and the palette.
// The renderers and actions of the file preview are registered here by the
// plugins that own them (Blocks.registerRenderer, Blocks.registerPreviewActions):
// notebooks, SQLite, the TODO.md board, the Git gutter.

var Blocks = (function () {
  'use strict';

  var CDN = {
    markdownIt: 'https://unpkg.com/markdown-it@14.1.0/dist/markdown-it.min.js',
    hljs: 'https://unpkg.com/@highlightjs/cdn-assets@11.11.1/highlight.min.js',
    diff2html: 'https://unpkg.com/diff2html@3.4.48/bundles/js/diff2html.min.js',
    diff2htmlCss: 'https://unpkg.com/diff2html@3.4.48/bundles/css/diff2html.min.css',
    sortable: 'https://unpkg.com/sortablejs@1.15.6/Sortable.min.js',
    toastEditor: 'https://unpkg.com/@toast-ui/editor@3.2.2/dist/toastui-editor-all.min.js',
    toastEditorCss: 'https://unpkg.com/@toast-ui/editor@3.2.2/dist/toastui-editor.min.css',
    toastEditorDarkCss: 'https://unpkg.com/@toast-ui/editor@3.2.2/dist/theme/toastui-editor-dark.min.css',
  };

  // --- loading ---------------------------------------------------------------

  var _loaded = {};
  function loadScript(url) {
    if (!_loaded[url]) {
      _loaded[url] = new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = url;
        s.onload = resolve;
        s.onerror = function () { delete _loaded[url]; reject(new Error('无法加载 ' + url)); };
        document.head.appendChild(s);
      });
    }
    return _loaded[url];
  }
  function loadCss(url) {
    if (!_loaded[url]) {
      _loaded[url] = Promise.resolve();
      var l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = url;
      document.head.appendChild(l);
    }
    return _loaded[url];
  }

  // --- DOM kit -----------------------------------------------------------------

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  var ICONS = {
    git: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="8" r="2.5"/><path d="M6 8.5v7"/><path d="M18 10.5c0 4-5 3.5-10.2 6.2"/>',
    branch: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="8" r="2.5"/><path d="M6 8.5v7"/><path d="M18 10.5c0 4-5 3.5-10.2 6.2"/>',
    commit: '<circle cx="12" cy="12" r="3.5"/><path d="M3 12h5.5M15.5 12H21"/>',
    browser: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z"/>',
    database: '<ellipse cx="12" cy="5.5" rx="8" ry="2.8"/><path d="M4 5.5v13c0 1.5 3.6 2.8 8 2.8s8-1.3 8-2.8v-13"/><path d="M4 12c0 1.5 3.6 2.8 8 2.8s8-1.3 8-2.8"/>',
    board: '<rect x="3" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="11" rx="1.5"/><rect x="17" y="4" width="4" height="7" rx="1.5"/>',
    notebook: '<path d="M6 3h11a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6z"/><path d="M9.5 3v18M13 8h3M13 12h3"/>',
    terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    file: '<path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3v5h5"/>',
    document: '<path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3v5h5"/><path d="M8.5 13h7M8.5 16.5h5"/>',
    markdown: '<rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="M6 15V9l2.5 3L11 9v6"/><path d="M16 9v6m-2-2 2 2 2-2"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5L5 20"/>',
    video: '<rect x="3" y="5" width="13" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3"/>',
    archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9"/><path d="M10 13h4"/>',
    activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
    server: '<rect x="3" y="4" width="18" height="6.5" rx="2"/><rect x="3" y="13.5" width="18" height="6.5" rx="2"/><path d="M7 7.2h.01M7 16.8h.01"/>',
    theme: '<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.8-.8 1.8-1.8 0-.5-.2-.9-.5-1.3-.3-.3-.5-.8-.5-1.2 0-1 .8-1.8 1.8-1.8h2.2A4.2 4.2 0 0 0 21 10.7C21 6.4 17 3 12 3z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7" r="1"/><circle cx="15" cy="7" r="1"/>',
    keyboard: '<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M7.5 14h9"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7"/>',
    up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
    fetch: '<path d="M4 12a8 8 0 0 1 13.7-5.7L20 8.5"/><path d="M20 4v4.5h-4.5"/><path d="M20 12a8 8 0 0 1-13.7 5.7L4 15.5"/><path d="M4 20v-4.5h4.5"/>',
    external: '<path d="M14 4h6v6M10 14 20 4M18 14v5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 19V7.5A1.5 1.5 0 0 1 5.5 6H10"/>',
    play: '<path d="M7 4.5v15l12.5-7.5z"/>',
    sparkles: '<path d="M11 3.5 12.6 8l4.4 1.6-4.4 1.6L11 15.7l-1.6-4.5L5 9.6 9.4 8z"/><path d="m18.5 14 .8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.5"/><path d="M3.5 3.5v5h5M12 7.5V12l3 2"/>',
    changes: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
    table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9.5 4v16"/>',
    code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>',
    structure: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><path d="M6.5 10v4.5a2 2 0 0 0 2 2H14"/>',
    download: '<path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/>',
    edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>',
    plug: '<path d="M9 3v5M15 3v5M6 8h12v3.5a6 6 0 0 1-12 0z"/><path d="M12 17.5V21"/>',
    command: '<path d="M9 6.5A2.5 2.5 0 1 0 6.5 9H17.5A2.5 2.5 0 1 0 15 6.5v11A2.5 2.5 0 1 0 17.5 15h-11A2.5 2.5 0 1 0 9 17.5z"/>',
    dot: '<circle cx="12" cy="12" r="4"/>',
    float: '<rect x="3" y="4" width="18" height="16" rx="2"/><rect x="11" y="11" width="8" height="6" rx="1"/>',
    max: '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>',
    merge: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M6 8.5v7"/><path d="M6 8.5c0 4 6 3 10.5 7.2"/>',
    rebase: '<circle cx="6" cy="18" r="2.5"/><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="10" r="2.5"/><path d="M6 8.5v7"/><path d="M15.5 10H10l2.5-2.5M10 10l2.5 2.5"/>',
    cherryPick: '<circle cx="12" cy="16" r="4"/><path d="M12 12V6c0-1.5 1.5-2.5 3.5-2.5"/><path d="M12 7c-2 0-4-1.5-4-3.5"/>',
    revert: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H13"/>',
    tag: '<path d="M12.6 3.5H5.5A2 2 0 0 0 3.5 5.5v7.1a2 2 0 0 0 .6 1.4l6.5 6.5a2 2 0 0 0 2.8 0l7.1-7.1a2 2 0 0 0 0-2.8L14 4.1a2 2 0 0 0-1.4-.6Z"/><circle cx="8" cy="8" r="1.2"/>',
    stash: '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v9.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V9"/><path d="M12 12v5m-2.5-2.5L12 17l2.5-2.5"/>',
    filter: '<path d="M4 5h16l-6.2 7.2V18l-3.6 2v-7.8z"/>',
    compare: '<path d="M7 7h13m0 0-3-3m3 3-3 3"/><path d="M17 17H4m0 0 3-3m-3 3 3 3"/>',
    more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
    lanes: '<path d="M6 4v16M12 4v16M18 4v16"/><circle cx="6" cy="8" r="2"/><circle cx="12" cy="15" r="2"/><circle cx="18" cy="10" r="2"/>',
    smartlog: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="17" cy="12" r="2"/><path d="M6 7v3m0 4v3m0-7c4 0 5 2 9 2m-9 2c4 0 5-2 9-2"/>',
    firstParent: '<circle cx="8" cy="5" r="2.2"/><circle cx="8" cy="12" r="2.2"/><circle cx="8" cy="19" r="2.2"/><path d="M8 7.2v2.6m0 4.4v2.6M13 12h7"/>',
    diffUnified: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h6M7 17h10"/>',
    diffSplit: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M6 9h3M6 13h3M15 9h3M15 13h3"/>',
    conflict: '<path d="m12 3.5 9 16H3z"/><path d="M12 9.5v4.5M12 17h.01"/>',
    locate: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
    headPin: '<circle cx="12" cy="12" r="7.5" stroke-width="2.2"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
    remote: '<path d="M6.5 18.5h11a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.6 8.8 3.5 3.5 0 0 0 6.5 18.5Z"/>',
  };

  function icon(name) {
    var paths = ICONS[name];
    if (!paths) return '';
    return '<svg class="blk-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"'
      + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + paths + '</svg>';
  }

  /** Button with an optional icon; `label` is visible text unless iconOnly. */
  function button(label, onclick, options) {
    options = options || {};
    var b = el('button', 'blk-btn' + (options.className ? ' ' + options.className : ''));
    b.type = 'button';
    if (options.icon) b.innerHTML = icon(options.icon);
    if (options.iconOnly) {
      b.classList.add('blk-icon-btn');
      b.setAttribute('aria-label', label);
      b.title = options.title || label;
    } else {
      b.appendChild(el('span', 'blk-btn-label', label));
      if (options.title) b.title = options.title;
    }
    if (options.kbd) {
      b.appendChild(kbd(options.kbd));
      if (!b.title) b.title = label + ' (' + keysText(options.kbd) + ')';
    }
    if (onclick) b.addEventListener('click', onclick);
    return b;
  }

  function iconButton(name, label, onclick, className) {
    return button(label, onclick, { icon: name, iconOnly: true, className: className });
  }

  // --- keys ------------------------------------------------------------------

  var IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');
  var MAC_SYMBOLS = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Mod: '⌘', Cmd: '⌘', Enter: '↵', Escape: 'esc', Up: '↑', Down: '↓' };

  /** "Alt+Shift+G" → ["⌥","⇧","G"] on a Mac, ["Alt","Shift","G"] elsewhere. Mod is ⌘ or Ctrl. */
  function keyParts(combo) {
    return String(combo).split('+').map(function (part) {
      if (part === 'Mod') return IS_MAC ? '⌘' : 'Ctrl';
      if (IS_MAC && MAC_SYMBOLS[part]) return MAC_SYMBOLS[part];
      if (part === 'Up') return '↑';
      if (part === 'Down') return '↓';
      if (part === 'Enter') return '↵';
      if (part === 'Escape') return 'Esc';
      return part;
    });
  }

  function keysText(combo) {
    var parts = keyParts(combo);
    return IS_MAC ? parts.join('') : parts.join('+');
  }

  function kbd(combo) {
    var wrap = el('span', 'blk-kbd');
    keyParts(combo).forEach(function (part) { wrap.appendChild(el('kbd', '', part)); });
    return wrap;
  }

  // --- feedback ----------------------------------------------------------------

  var BRAILLE = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

  /** Puts a button into a working state with a braille spinner and elapsed seconds. */
  function busy(target, label) {
    var original = Array.prototype.slice.call(target.childNodes);
    var wasDisabled = target.disabled;
    var started = Date.now();
    var frame = 0;
    var text = el('span', 'blk-spin');
    target.replaceChildren(text);
    target.disabled = true;
    target.classList.add('is-busy');
    function tick() {
      var seconds = Math.floor((Date.now() - started) / 1000);
      text.textContent = BRAILLE[frame++ % BRAILLE.length] + ' ' + label + (seconds >= 1 ? ' ' + seconds + 's' : '');
    }
    tick();
    var timer = setInterval(tick, 80);
    return function done() {
      clearInterval(timer);
      target.replaceChildren.apply(target, original);
      target.disabled = wasDisabled;
      target.classList.remove('is-busy');
    };
  }

  function spinnerLine(label) {
    var node = el('div', 'blk-loading');
    var frame = 0;
    var started = Date.now();
    function tick() {
      if (!node.isConnected && frame > 2) { clearInterval(timer); return; }
      var seconds = Math.floor((Date.now() - started) / 1000);
      node.textContent = BRAILLE[frame++ % BRAILLE.length] + ' ' + label + (seconds >= 2 ? ' ' + seconds + 's' : '');
    }
    var timer = setInterval(tick, 80);
    tick();
    return node;
  }

  var _toastTimer = null;
  /** Bottom toast; `options.action` adds a button (e.g. 撤销), `options.error` the error tone. */
  function toast(message, options) {
    if (typeof options === 'boolean') options = { error: options };
    options = options || {};
    var host = document.getElementById('ms-toast');
    if (!host) {
      if (options.error) console.error(message);
      return;
    }
    host.replaceChildren(el('span', 'blk-toast-text', message));
    if (options.action) {
      var action = el('button', 'blk-toast-action', options.action.label);
      action.type = 'button';
      action.addEventListener('click', function () {
        host.classList.remove('show');
        options.action.run();
      });
      host.appendChild(action);
    }
    host.classList.toggle('is-error', !!options.error);
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    if (options.dismissible) {
      var dismiss = el('button', 'blk-toast-dismiss');
      dismiss.type = 'button';
      dismiss.setAttribute('aria-label', '关闭提示');
      dismiss.innerHTML = icon('close');
      dismiss.addEventListener('click', function () { host.classList.remove('show'); clearTimeout(_toastTimer); });
      host.appendChild(dismiss);
    }
    host.classList.add('show');
    clearTimeout(_toastTimer);
    var duration = typeof options.duration === 'number' ? options.duration : (options.action ? 6000 : 3200);
    function resume() {
      clearTimeout(_toastTimer);
      if (duration > 0) _toastTimer = setTimeout(function () { host.classList.remove('show'); }, duration);
    }
    host.onpointerenter = host.onfocusin = function () { clearTimeout(_toastTimer); };
    host.onpointerleave = host.onfocusout = resume;
    resume();
  }

  function errorText(err) {
    var message = err && err.message ? err.message : String(err || '未知错误');
    var known = {
      not_a_git_repository: '当前目录不在 Git 仓库中',
      nothing_staged: '还没有暂存任何改动',
      git_not_installed: '这台机器上没有安装 git',
      file_changed_on_disk: '文件已被其它程序修改',
      jupyter_not_installed: '这台机器上没有 Jupyter（pip install jupyter）',
      no_parent_commit: '这是第一个提交，无法撤销',
      empty_commit_message: '请填写提交说明',
      invalid_branch: '分支名不合法',
      invalid_revision: '引用或提交不合法',
      invalid_tag: '标签名不合法',
      invalid_stash: '贮藏引用不合法',
      invalid_operation: '当前没有进行中的合并或变基操作',
      no_active_operation: '当前没有可继续或中止的操作',
      merge_conflict: '存在未解决的合并冲突',
      dirty_worktree: '工作区存在未提交改动',
      detached_head: '当前不在任何分支上',
      sqlite_unavailable: '这台机器的 Node 不支持 node:sqlite（需要 22.5 以上）',
    };
    if (known[message]) return known[message];
    return message.split('\n').filter(Boolean).slice(-3).join('\n');
  }

  // Small modal used for confirmations and one-line inputs. Replaces the
  // browser's confirm()/prompt(), which block the page and ignore the theme.
  function dialog(options) {
    return new Promise(function (resolve) {
      var previous = document.activeElement;
      var overlay = el('div', 'blk-dialog-overlay');
      var box = el('div', 'blk-dialog' + (options.danger ? ' is-danger' : ''));
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-modal', 'true');
      var title = el('h3', 'blk-dialog-title', options.title);
      title.id = 'blk-dialog-title-' + Date.now();
      box.setAttribute('aria-labelledby', title.id);
      box.appendChild(title);
      if (options.message) box.appendChild(el('p', 'blk-dialog-message', options.message));
      var input = null;
      var hint = null;
      if (options.input) {
        input = el('input', 'blk-input blk-dialog-input');
        input.value = options.value || '';
        input.placeholder = options.placeholder || '';
        input.spellcheck = false;
        input.autocomplete = 'off';
        box.appendChild(input);
        hint = el('div', 'blk-dialog-hint');
        box.appendChild(hint);
      }
      var row = el('div', 'blk-dialog-actions');
      var cancel = button(options.cancelLabel || '取消', function () { finish(null); }, { className: 'blk-btn-ghost' });
      var ok = button(options.confirmLabel || '确定', function () { submit(); }, { className: options.danger ? 'blk-btn-danger-solid' : 'blk-btn-primary' });
      row.append(cancel, ok);
      box.appendChild(row);
      overlay.appendChild(box);
      document.body.appendChild(overlay);

      function validate() {
        if (!input || !options.validate) return true;
        var problem = options.validate(input.value);
        hint.textContent = problem || '';
        ok.disabled = !!problem;
        return !problem;
      }
      function submit() {
        if (!validate()) return;
        finish(input ? input.value : true);
      }
      function finish(value) {
        overlay.remove();
        if (previous && previous.focus && previous.isConnected) previous.focus({ preventScroll: true });
        resolve(value === null ? (input ? null : false) : value);
      }
      if (input) input.addEventListener('input', validate);
      overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) finish(null); });
      overlay.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
        else if (e.key === 'Enter' && !e.isComposing && (input ? e.target === input : true)) { e.preventDefault(); submit(); }
        else if (e.key === 'Tab') {
          var controls = Array.prototype.filter.call(box.querySelectorAll('input,button'), function (n) { return !n.disabled; });
          var index = controls.indexOf(document.activeElement);
          e.preventDefault();
          controls[(index + (e.shiftKey ? controls.length - 1 : 1)) % controls.length].focus();
        }
      });
      validate();
      setTimeout(function () { (input || (options.danger ? cancel : ok)).focus(); if (input) input.select(); }, 0);
    });
  }

  function confirmAction(options) { return dialog(options).then(function (value) { return value === true; }); }
  function promptText(options) { return dialog(Object.assign({ input: true }, options)); }

  function isDark() {
    var scheme = document.documentElement.style.colorScheme || '';
    if (scheme) return scheme.indexOf('dark') !== -1;
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  // --- requests ---------------------------------------------------------------

  // Reads in flight, by address: the same read asked for again joins the one under
  // way. A write that finishes on a server starts a new generation there, so a read
  // asked for after it never gets an answer from before it. Joined callers share the
  // result and must not change it.
  var _readsInFlight = {};
  var _writeGeneration = {};

  /** Requests to one server's node; `serverId` defaults to the server in view. */
  function client(serverId) {
    function server() {
      return serverId || Api.activeServerId();
    }
    function url(path) {
      return Api.nodeUrl(server(), path);
    }
    function qs(params) {
      return Object.keys(params || {}).filter(function (k) { return params[k] != null && params[k] !== ''; })
        .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
    }
    function send(method, path, body, opts) {
      var sid = server();
      var sent = opts !== undefined ? Api.request(method, url(path), body, opts) : Api.request(method, url(path), body);
      // Before the caller hears of it, so the read it asks for next is a new one.
      var done = function () { _writeGeneration[sid] = (_writeGeneration[sid] || 0) + 1; };
      sent.then(done, done);
      return sent;
    }
    return {
      url: url,
      get: function (path, params) {
        var q = qs(params);
        var address = url(path) + (q ? '?' + q : '');
        var key = (_writeGeneration[server()] || 0) + ' ' + address;
        if (_readsInFlight[key]) return _readsInFlight[key];
        var read = Api.get(address);
        _readsInFlight[key] = read;
        var forget = function () { if (_readsInFlight[key] === read) delete _readsInFlight[key]; };
        read.then(forget, forget);
        return read;
      },
      send: send,
      request: send,
      post: function (path, body, opts) { return send('POST', path, body, opts); },
      put: function (path, body, opts) { return send('PUT', path, body, opts); },
      patch: function (path, body, opts) { return send('PATCH', path, body, opts); },
      del: function (path, opts) { return send('DELETE', path, null, opts); },
    };
  }

  /** The pane in view: its cwd anchors quick-open and new files. Git follows focus instead. */
  function currentContext() {
    var view = terminalView();
    if (view) return view.currentContext();
    var snapshot = typeof Store !== 'undefined' && Store.getState ? Store.getState() : null;
    var params = (snapshot && snapshot.route && snapshot.route.params) || {};
    var legacy = typeof state !== 'undefined' ? state : {};
    return {
      serverId: Api.activeServerId(),
      sessionId: params.sessionId || legacy.currentSession || null,
      windowId: params.windowId || null,
      paneId: params.paneId || legacy.currentPane || null,
    };
  }

  /**
   * The pane selected in the terminal in view. The route only says which pane it
   * opened with, and pane pills leave it behind. Until the terminal has caught up
   * with a new route there is no answer: all it knows is about the window being left.
   * `key` changes whenever an answer found for this one no longer applies.
   */
  function windowTarget(serverId, paneIds, workspace, source) {
    source = source || {};
    if (source.instanceId && (!workspace || workspace.instanceId !== source.instanceId)) return null;
    var key = window.FilePreview && FilePreview.blockDock && FilePreview.blockDock.context();
    var parts = key ? key.split('\u0000') : [];
    var targets = [];
    (workspace && workspace.sessions || []).forEach(function (session) {
      (session.windows || []).forEach(function (win) {
        if (source.windowId && win.id !== source.windowId) return;
        var pane = (win.panes || []).filter(function (p) { return paneIds.indexOf(p.id) >= 0; })[0];
        if (pane || source.windowId) targets.push({ serverId: serverId, sessionId: session.id, windowId: win.id,
          instanceId: workspace.instanceId || (parts[0] === serverId ? parts[1] : null),
          paneId: pane ? pane.id : null, windowName: win.name, session: session.name, windowIndex: win.index });
      });
    });
    return targets.filter(function (target) { return parts[0] === serverId && target.windowId === parts[2]; })[0] || targets[0] || null;
  }


  /** Explicit View waits for the destination and its saved previews. */
  function revealWindow(target, open) {
    if (!window.FilePreview) return Promise.resolve(false);
    var serverId = target.serverId;
    var current = target;
    if (window.Router) Router.go({ name: 'terminal', params: { serverId: serverId, sessionId: target.sessionId, windowId: target.windowId, paneId: target.paneId } });
    var until = Date.now() + 5000;
    var wantedContext = [serverId, current.instanceId, current.windowId].join('\u0000');
    function stillWanted() {
      var route = window.Router && Router.current && Router.current();
      if (!route) return true;
      if (route.name === 'terminal') {
        return route.params.serverId === serverId && (!route.params.windowId || route.params.windowId === current.windowId);
      }
      if (route.name === 'workbench' && route.params.serverId === serverId) {
        var ctx = window.FilePreview && FilePreview.blockDock && FilePreview.blockDock.context && FilePreview.blockDock.context();
        if (ctx === wantedContext) return true;
        var view = window.Workbench && typeof window.Workbench.get === 'function' ? window.Workbench.get(route.params.viewId) : null;
        return !view || !view.windowId || view.windowId === current.windowId;
      }
      return false;
    }
    return new Promise(function (resolve) {
      function reveal() {
        if (!stillWanted()) return resolve(false);
        var context = window.FilePreview && FilePreview.blockDock.context();
        if (context === wantedContext) {
          // Context changes before its saved file tabs finish restoring.
          // An explicit open closes modals, so wait rather than cancelling
          // a file preview that is still being restored in this window.
          return FilePreview.blockDock.ready().then(function () {
            if (!stillWanted() || FilePreview.blockDock.context() !== wantedContext) return resolve(false);
            Promise.resolve().then(open).then(resolve, function () { resolve(false); });
          }, function () { resolve(false); });
        }
        if (Date.now() >= until) return resolve(false);
        window.setTimeout(reveal, 40);
      }
      reveal();
    });
  }

  function selectedContext() {
    var view = terminalView();
    if (view) return view.currentContext();
    var snapshot = typeof Store !== 'undefined' && Store.getState ? Store.getState() : null;
    var route = (snapshot && snapshot.route) || {};
    var params = route.params || {};
    var target = window.TerminalTarget;
    var legacy = typeof state !== 'undefined' ? state : {};
    var settled = !!target && !!target.windowId
      && (!params.serverId || params.serverId === target.serverId)
      && (!params.sessionId || params.sessionId === target.sessionId)
      && (!params.windowId || params.windowId === target.windowId);
    var paneId = settled ? legacy.currentPane || null : null;
    var serverId = Api.activeServerId();
    var followsTmux = typeof _focusFollowsTmux === 'function' && _focusFollowsTmux();
    return {
      serverId: serverId,
      paneId: paneId,
      onTerminal: route.name === 'terminal',
      key: [route.name, serverId, params.serverId, params.sessionId, params.windowId, paneId, followsTmux].join('\u0000'),
    };
  }

  /**
   * The same, for what has to follow where the user is working: in a native split tmux
   * moves focus with neither the route nor state.currentPane knowing. Rejects when tmux
   * cannot say, as the pane the terminal attached with would be the wrong answer.
   */
  function focusedContext() {
    var view = terminalView();
    if (view) return Promise.resolve().then(function () { return view.focusedContext(); });
    var ctx = selectedContext();
    if (!ctx.paneId || typeof _resolveFocusedPaneId !== 'function') return Promise.resolve(ctx);
    return _resolveFocusedPaneId().then(function (paneId) {
      return Object.assign({}, ctx, { paneId: paneId });
    });
  }

  // --- unified diffs -----------------------------------------------------------
  function terminalView() {
    var route = typeof Store !== 'undefined' && Store.getState ? Store.getState().route : null;
    return window.PanelSlots?.terminalViews && route ? window.PanelSlots.terminalViews.get(route.name) : null;
  }

  /** Splits a multi-file unified diff into files with header lines and hunks. */
  function parseUnifiedDiff(text) {
    var files = [];
    var file = null, hunk = null;
    String(text || '').split('\n').forEach(function (line) {
      if (line.indexOf('diff --git ') === 0 || (!file && line.indexOf('--- ') === 0)) {
        file = { header: [line], hunks: [], name: '', added: 0, removed: 0, binary: false };
        files.push(file);
        hunk = null;
        if (line.indexOf('diff --git ') === 0) {
          var m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
          if (m) file.name = m[2];
        }
        return;
      }
      if (!file) return;
      if (line.indexOf('@@') === 0) {
        hunk = { header: line, lines: [] };
        file.hunks.push(hunk);
        return;
      }
      if (hunk) {
        if (line === '') return; // the diff's trailing newline
        hunk.lines.push(line);
        if (line.charAt(0) === '+') file.added++;
        else if (line.charAt(0) === '-') file.removed++;
      } else {
        file.header.push(line);
        if (line.indexOf('Binary files') === 0) file.binary = true;
        if (line.indexOf('+++ ') === 0 && !file.name) file.name = line.slice(4).replace(/^b\//, '');
      }
    });
    return files;
  }

  /**
   * Patch for the selected lines of one hunk. Forward (staging from the
   * worktree): unselected additions vanish and unselected deletions become
   * context. Reverse (unstaging a staged hunk with `apply --reverse`): the
   * opposite, since the index already has those lines.
   */
  function buildPatch(file, hunk, selected, reverse) {
    var out = [];
    var any = false;
    hunk.lines.forEach(function (line, i) {
      var kind = line.charAt(0);
      var picked = !selected || selected[i];
      if (kind === '+' || kind === '-') {
        if (picked) { out.push(line); any = true; return; }
        var keepAsContext = reverse ? kind === '+' : kind === '-';
        if (keepAsContext) out.push(' ' + line.slice(1));
        return;
      }
      out.push(line);
    });
    if (!any) return null;
    return file.header.join('\n') + '\n' + hunk.header + '\n' + out.join('\n') + '\n';
  }

  /** Changed span between an old and a new line, or null when most of the line changed. */
  function wordSpan(a, b) {
    // Minified/generated lines are paged, without scanning or highlighting the whole line.
    if (a.length > DIFF_LINE_CHARS || b.length > DIFF_LINE_CHARS) return null;
    var p = 0;
    while (p < a.length && p < b.length && a.charAt(p) === b.charAt(p)) p++;
    var s = 0;
    while (s < a.length - p && s < b.length - p && a.charAt(a.length - 1 - s) === b.charAt(b.length - 1 - s)) s++;
    var aMid = a.length - p - s;
    var bMid = b.length - p - s;
    var longest = Math.max(a.length, b.length) || 1;
    if (Math.max(aMid, bMid) / longest > 0.7) return null;
    return { start: p, aEnd: a.length - s, bEnd: b.length - s };
  }

  /** Pairs each run of deletions with the additions right after it. */
  function pairChanges(lines) {
    var pairs = {};
    var i = 0;
    while (i < lines.length) {
      if (lines[i].charAt(0) !== '-') { i++; continue; }
      var delStart = i;
      while (i < lines.length && lines[i].charAt(0) === '-') i++;
      var addStart = i;
      while (i < lines.length && lines[i].charAt(0) === '+') i++;
      var count = Math.min(addStart - delStart, i - addStart);
      for (var k = 0; k < count; k++) {
        var span = wordSpan(lines[delStart + k].slice(1), lines[addStart + k].slice(1));
        if (span) {
          pairs[delStart + k] = { start: span.start, end: span.aEnd };
          pairs[addStart + k] = { start: span.start, end: span.bEnd };
        }
      }
    }
    return pairs;
  }

  var EXT_LANG = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    py: 'python', java: 'java', kt: 'kotlin', kts: 'kotlin', swift: 'swift',
    go: 'go', rs: 'rust', rb: 'ruby', php: 'php', c: 'c', h: 'c',
    cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', cs: 'csharp',
    m: 'objectivec', mm: 'objectivec', css: 'css', scss: 'scss', less: 'less',
    html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', plist: 'xml', vue: 'xml', xaml: 'xml',
    json: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml',
    md: 'markdown', markdown: 'markdown', sh: 'bash', bash: 'bash', zsh: 'bash',
    ps1: 'powershell', sql: 'sql', toml: 'ini', ini: 'ini', conf: 'ini', cfg: 'ini',
    lua: 'lua', r: 'r', pl: 'perl', pm: 'perl', gradle: 'groovy', groovy: 'groovy',
    graphql: 'graphql', gql: 'graphql', diff: 'diff', patch: 'diff', dart: 'dart', proto: 'protobuf',
  };

  function languageFromPath(path) {
    var name = String(path || '').split(/[\\/]/).pop().toLowerCase();
    if (!name) return null;
    if (name === 'dockerfile') return 'dockerfile';
    if (name === 'makefile' || name === 'gnumakefile') return 'makefile';
    if (name === 'cmakelists.txt') return 'cmake';
    var dot = name.lastIndexOf('.');
    if (dot === -1 || dot === name.length - 1) return null;
    return EXT_LANG[name.slice(dot + 1)] || null;
  }

  function ensureHljs() {
    if (typeof window !== 'undefined' && window.hljs) return Promise.resolve(window.hljs);
    if (typeof document === 'undefined' || !document.head) return Promise.resolve(null);
    return loadScript(CDN.hljs).then(function () {
      return (typeof window !== 'undefined' && window.hljs) || null;
    }, function () { return null; });
  }

  /** Splits highlight.js HTML across newlines while keeping open <span> tags balanced on each line. */
  function splitHighlightedLines(html) {
    var openTags = [];
    var lines = [];
    var current = '';
    var re = /<[^>]+>|\n/g;
    var last = 0;
    var m;
    while ((m = re.exec(html))) {
      if (m.index > last) current += html.slice(last, m.index);
      var tok = m[0];
      if (tok === '\n') {
        lines.push(current + openTags.map(function () { return '</span>'; }).join(''));
        current = openTags.join('');
      } else if (/^<span\b/i.test(tok) && !/\/>$/.test(tok)) {
        openTags.push(tok);
        current += tok;
      } else if (/^<\/span>/i.test(tok)) {
        if (openTags.length) openTags.pop();
        current += tok;
      } else {
        current += tok;
      }
      last = m.index + tok.length;
    }
    if (last < html.length) current += html.slice(last);
    lines.push(current + openTags.map(function () { return '</span>'; }).join(''));
    return lines;
  }

  /** Overlays <span class="blk-wd"> for [start, end) across existing highlighted text nodes. */
  function applyWordDiffRange(containerEl, start, end) {
    if (!containerEl || start == null || end == null || end <= start) return;
    var doc = containerEl.ownerDocument || document;
    var nodes = [];
    function collect(node) {
      if (node.nodeType === 3) { nodes.push(node); return; }
      for (var i = 0; i < node.childNodes.length; i++) collect(node.childNodes[i]);
    }
    collect(containerEl);
    var pos = 0;
    nodes.forEach(function (tn) {
      var text = tn.nodeValue || '';
      var nStart = pos;
      var nEnd = pos + text.length;
      pos = nEnd;
      var ovStart = Math.max(start, nStart);
      var ovEnd = Math.min(end, nEnd);
      if (ovStart >= ovEnd) return;
      var s = ovStart - nStart;
      var e = ovEnd - nStart;
      var frag = doc.createDocumentFragment();
      if (s > 0) frag.appendChild(doc.createTextNode(text.slice(0, s)));
      var wd = doc.createElement('span');
      wd.className = 'blk-wd';
      wd.textContent = text.slice(s, e);
      frag.appendChild(wd);
      if (e < text.length) frag.appendChild(doc.createTextNode(text.slice(e)));
      if (tn.parentNode) tn.parentNode.replaceChild(frag, tn);
    });
  }

  /** Syntax-highlights a code element synchronously if hljs is loaded, else lazily after CDN load. */
  function highlightCodeElement(node, text, pathOrLang) {
    if (!node || !text || text.length > DIFF_RENDER_CHARS) return;
    var lang = languageFromPath(pathOrLang) || (typeof pathOrLang === 'string' && pathOrLang.indexOf('.') === -1 && pathOrLang.indexOf('/') === -1 ? pathOrLang : null);
    if (!lang) return;
    function apply(hljs, requireConnected) {
      if (!hljs || (requireConnected && !node.isConnected) || typeof hljs.getLanguage !== 'function' || !hljs.getLanguage(lang)) return;
      try {
        node.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
      } catch (_) { /* keep plain text */ }
    }
    if (typeof window !== 'undefined' && window.hljs) apply(window.hljs, false);
    else ensureHljs().then(function (hljs) { apply(hljs, true); });
  }

  function codeWithSpan(text, span) {
    var code = el('span', 'blk-code');
    code.appendChild(document.createTextNode(text.charAt(0)));
    var body = text.slice(1, DIFF_LINE_CHARS + 1);
    if (body.length < text.length - 1 && /[\uD800-\uDBFF]/.test(body.slice(-1))) body = body.slice(0, -1);
    if (!span) {
      code.appendChild(document.createTextNode(body));
      return code;
    }
    code.appendChild(document.createTextNode(body.slice(0, span.start)));
    code.appendChild(el('span', 'blk-wd', body.slice(span.start, span.end)));
    code.appendChild(document.createTextNode(body.slice(span.end)));
    return code;
  }

  /** Pairs hunk lines side-by-side for Split Diff mode while keeping exact line indices. */
  function buildSplitRows(lines, oldStart, newStart, pairs) {
    var rows = [];
    var i = 0;
    var oldNo = oldStart;
    var newNo = newStart;
    pairs = pairs || {};
    while (i < lines.length) {
      var line = lines[i];
      var kind = line.charAt(0);
      if (kind === '\\') {
        rows.push({ meta: true, idx: i, text: line });
        i++;
        continue;
      }
      if (kind === ' ') {
        rows.push({
          left: { idx: i, kind: ' ', no: oldNo++, text: line, span: null },
          right: { idx: i, kind: ' ', no: newNo++, text: line, span: null },
        });
        i++;
        continue;
      }
      var dels = [];
      var adds = [];
      while (i < lines.length && lines[i].charAt(0) === '-') {
        dels.push({ idx: i, kind: '-', no: oldNo++, text: lines[i], span: pairs[i] || null });
        i++;
      }
      while (i < lines.length && lines[i].charAt(0) === '+') {
        adds.push({ idx: i, kind: '+', no: newNo++, text: lines[i], span: pairs[i] || null });
        i++;
      }
      var count = Math.max(dels.length, adds.length);
      for (var k = 0; k < count; k++) {
        rows.push({ left: dels[k] || null, right: adds[k] || null });
      }
    }
    return rows;
  }

  // Lines drawn at once. A diff of tens of thousands of lines would hold the page for
  // seconds; the rest is drawn when asked for, from where it stopped.
  var DIFF_RENDER_LINES = 1000;
  var DIFF_LINE_CHARS = 4000;
  var DIFF_RENDER_CHARS = 64000;

  /**
   * Renders a unified diff. `options.actions(file, hunk, selection)` returns
   * buttons for each hunk header and makes changed lines selectable.
   * `options.maxLines` is how many lines are drawn at first and per "show more".
   */
  function renderDiffInto(container, text, options) {
    options = options || {};
    container.replaceChildren();
    var files = parseUnifiedDiff(text);
    if (!files.length || files.every(function (f) { return !f.hunks.length; })) {
      var empty = el('div', 'blk-empty');
      empty.appendChild(el('strong', '', options.emptyTitle || '没有文本差异'));
      empty.appendChild(el('span', '', options.emptyText || '可能是二进制文件，或只改了文件权限。'));
      container.appendChild(empty);
      return files;
    }
    var isSplit = options.layout === 'split';
    var budget = options.maxLines || DIFF_RENDER_LINES;
    var drawn = 0;

    function openFile(file) {
      var fileBox = el('section', 'blk-diff-filebox');
      if (options.fileHeaders !== false && files.length > 1) {
        var head = el('button', 'blk-diff-filehead');
        head.type = 'button';
        head.innerHTML = icon('chevronDown');
        head.appendChild(el('span', 'blk-diff-filename', file.name));
        var stats = el('span', 'blk-diff-stats');
        stats.append(el('span', 'is-add', '+' + file.added), el('span', 'is-del', '−' + file.removed));
        head.appendChild(stats);
        head.setAttribute('aria-expanded', 'true');
        head.addEventListener('click', function () {
          var open = fileBox.classList.toggle('is-collapsed');
          head.setAttribute('aria-expanded', String(!open));
        });
        fileBox.appendChild(head);
      }
      fileBox.appendChild(el('div', 'blk-diff-filebody'));
      container.appendChild(fileBox);
      return fileBox;
    }

    function buildSplitSideIndices(hunk) {
      var oldIdxMap = {};
      var newIdxMap = {};
      var oldCode = [];
      var newCode = [];
      hunk.lines.forEach(function (line, i) {
        var k = line.charAt(0);
        if (k === '\\') return;
        var body = line.slice(1);
        if (k === ' ' || k === '-') {
          oldIdxMap[i] = oldCode.length;
          oldCode.push(body);
        }
        if (k === ' ' || k === '+') {
          newIdxMap[i] = newCode.length;
          newCode.push(body);
        }
      });
      return { oldIdxMap: oldIdxMap, newIdxMap: newIdxMap, oldCode: oldCode, newCode: newCode };
    }

    function openHunk(fileBox, file, hunk) {
      var box = el('div', 'blk-hunk');
      var bar = el('div', 'blk-hunk-head');
      var range = /^(@@[^@]*@@)(.*)$/.exec(hunk.header);
      bar.appendChild(el('code', 'blk-hunk-range', range ? range[1] : hunk.header));
      if (range && range[2].trim()) bar.appendChild(el('span', 'blk-hunk-context', range[2].trim()));
      var selected = {};
      if (options.actions) {
        var actionsBox = el('div', 'blk-hunk-actions');
        options.actions(file, hunk, function () {
          return Object.keys(selected).some(function (k) { return selected[k]; }) ? selected : null;
        }).forEach(function (b) { actionsBox.appendChild(b); });
        bar.appendChild(actionsBox);
      }
      box.appendChild(bar);
      var rows = el('div', 'blk-hunk-lines' + (isSplit ? ' is-split' : ''));
      box.appendChild(rows);
      var notesBar = el('div', 'blk-diff-notes-bar');
      box.appendChild(notesBar);
      fileBox.querySelector('.blk-diff-filebody').appendChild(box);
      var m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(hunk.header);
      var chars = 0;
      var large = hunk.lines.length > DIFF_RENDER_LINES || hunk.lines.some(function (line) {
        chars += line.length;
        return chars > DIFF_RENDER_CHARS;
      });
      var pairs = large ? {} : pairChanges(hunk.lines);
      var oldNo = m ? Number(m[1]) : 0;
      var newNo = m ? Number(m[2]) : 0;
      var splitRows = isSplit ? buildSplitRows(hunk.lines, oldNo, newNo, pairs) : null;
      var lang = large || options.syntaxHighlight === false ? null : languageFromPath(file.name || options.fileName || '');
      var sideData = lang ? buildSplitSideIndices(hunk) : null;
      var hunkCtx = {
        file: file, hunk: hunk, box: box, rows: rows, notesBar: notesBar, selected: selected,
        pairs: pairs, oldNo: oldNo, newNo: newNo, splitRows: splitRows,
        lang: lang, sideData: sideData, hlTargets: [], hlOldLines: null, hlNewLines: null,
      };
      renderHunkNotes(hunkCtx);
      return hunkCtx;
    }

    function applyHunkSyntax(h, hljs, requireConnected) {
      if (!h || !h.lang || !h.hlTargets.length || !container.contains(h.box) || (requireConnected && !h.box.isConnected)) return;
      if (!hljs || typeof hljs.getLanguage !== 'function' || !hljs.getLanguage(h.lang)) return;
      var targets = h.hlTargets.splice(0, h.hlTargets.length);
      var needsOld = targets.some(function (t) { return t.side === 'old'; });
      var needsNew = targets.some(function (t) { return t.side === 'new'; });
      try {
        if (needsOld && !h.hlOldLines) {
          h.hlOldLines = splitHighlightedLines(hljs.highlight(h.sideData.oldCode.join('\n'), { language: h.lang, ignoreIllegals: true }).value);
        }
        if (needsNew && !h.hlNewLines) {
          h.hlNewLines = splitHighlightedLines(hljs.highlight(h.sideData.newCode.join('\n'), { language: h.lang, ignoreIllegals: true }).value);
        }
      } catch (_) {
        return;
      }
      var doc = h.box.ownerDocument || document;
      targets.forEach(function (t) {
        if (!t.codeEl || !h.box.contains(t.codeEl) || (requireConnected && !t.codeEl.isConnected)) return;
        var htmlLines = t.side === 'old' ? h.hlOldLines : h.hlNewLines;
        var lineHtml = htmlLines && htmlLines[t.sideIdx];
        if (typeof lineHtml !== 'string') return;
        var tmp = doc.createElement('span');
        tmp.innerHTML = lineHtml;
        if (t.span) applyWordDiffRange(tmp, t.span.start, t.span.end);
        var frag = doc.createDocumentFragment();
        frag.appendChild(doc.createTextNode(t.kind));
        while (tmp.firstChild) frag.appendChild(tmp.firstChild);
        t.codeEl.replaceChildren(frag);
      });
    }

    var total = files.reduce(function (n, f) {
      return n + f.hunks.reduce(function (m, h) {
        if (!isSplit) return m + h.lines.length;
        var parsedRange = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(h.header);
        return m + buildSplitRows(h.lines, parsedRange ? Number(parsedRange[1]) : 0, parsedRange ? Number(parsedRange[2]) : 0, null).length;
      }, 0);
    }, 0);

    var reviewScopeKey = options.reviewScope || (files.map(function (f) { return f.name; }).join('|') || 'diff');
    var dragState = null;

    function ensureSplitNoteStyles() {
      var doc = container && container.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!doc || !doc.head || doc.getElementById('blk-split-note-styles')) return;
      var style = doc.createElement('style');
      style.id = 'blk-split-note-styles';
      style.textContent = [
        '.blk-split-half:hover .blk-diff-note-btn,.blk-split-half:focus-within .blk-diff-note-btn,.blk-split-half.is-note-range .blk-diff-note-btn{opacity:1;pointer-events:auto;}',
        '.blk-split-half.is-note-range{background:color-mix(in srgb,var(--b-accent) 14%,transparent);}',
      ].join('\n');
      doc.head.appendChild(style);
    }
    if (isSplit && options.reviewNotes !== false && typeof window !== 'undefined' && window.ReviewNotes) {
      ensureSplitNoteStyles();
    }

    function rowLineNo(row) {
      var n = row.dataset.diffLineNew || row.dataset.diffLineOld || '1';
      return Math.max(1, Number(n) || 1);
    }

    function clearDragSelection() {
      container.querySelectorAll('.blk-line.is-note-range, .blk-split-half.is-note-range').forEach(function (r) {
        r.classList.remove('is-note-range');
      });
    }

    function openNoteForRows(hCtx, anchorRow, endRow, selectedRows) {
      var list = selectedRows && selectedRows.length ? selectedRows : [anchorRow];
      var startL = Math.min.apply(null, list.map(rowLineNo));
      var endL = Math.max.apply(null, list.map(rowLineNo));
      var excerpt = list.map(function (r) {
        var codeEl = r.querySelector('.blk-code, code');
        return codeEl ? codeEl.textContent : '';
      }).filter(Boolean).join('\n');
      openInlineNoteEditor(hCtx, endRow || anchorRow, startL, endL, excerpt, (anchorRow && anchorRow.dataset.diffSide) || 'new');
    }

    function finishNoteDrag() {
      if (!dragState) return;
      var st = dragState;
      dragState = null;
      clearDragSelection();
      openNoteForRows(st.h, st.anchorRow, st.endRow, st.rows);
    }

    function openInlineNoteEditor(hCtx, anchorRow, startLine, endLine, excerpt, side) {
      if (!window.ReviewNotes) return;
      var previous = document.activeElement;
      var existing = hCtx.box.querySelector('.blk-diff-note-editor');
      if (existing) existing.remove();
      var editor = el('form', 'blk-diff-note-editor');
      editor.setAttribute('data-blk-note-editor', '1');
      var head = el('div', 'blk-diff-note-editor-head', hCtx.file.name + ':L' + startLine + (endLine > startLine ? '-L' + endLine : '') + (side === 'old' ? ' (旧)' : ''));
      var textarea = document.createElement('textarea');
      textarea.className = 'blk-diff-note-input';
      textarea.rows = 2;
      textarea.placeholder = '输入批注…';
      textarea.setAttribute('aria-label', '批注内容');
      var closeEditor = function () {
        editor.remove();
        if (previous && previous.focus && previous.isConnected) previous.focus({ preventScroll: true });
      };
      var btns = el('div', 'blk-diff-note-editor-actions');
      var saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'blk-btn blk-btn-primary blk-btn-small';
      saveBtn.textContent = '添加批注';
      var cancelBtn = button('取消', closeEditor, { className: 'blk-btn-ghost blk-btn-small' });
      btns.append(cancelBtn, saveBtn);
      editor.append(head, textarea, btns);
      editor.addEventListener('click', function (e) { e.stopPropagation(); });
      textarea.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeEditor(); }
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); editor.requestSubmit ? editor.requestSubmit() : editor.dispatchEvent(new Event('submit', { cancelable: true })); }
      });
      editor.addEventListener('submit', function (e) {
        e.preventDefault();
        e.stopPropagation();
        var val = textarea.value.trim();
        if (!val) return;
        window.ReviewNotes.addNote({
          scopeKey: reviewScopeKey,
          path: hCtx.file.name,
          startLine: startLine,
          endLine: endLine,
          side: side,
          excerpt: excerpt,
          comment: val,
        });
        editor.remove();
        renderHunkNotes(hCtx);
      });
      var insertAnchor = anchorRow;
      if (insertAnchor && insertAnchor.parentNode !== hCtx.rows && insertAnchor.closest) {
        insertAnchor = insertAnchor.closest('.blk-split-row, .blk-line');
      }
      if (insertAnchor && insertAnchor.parentNode === hCtx.rows && insertAnchor.nextSibling) {
        hCtx.rows.insertBefore(editor, insertAnchor.nextSibling);
      } else {
        hCtx.rows.appendChild(editor);
      }
      textarea.focus();
    }

    function renderHunkNotes(hCtx) {
      if (!hCtx || !hCtx.notesBar) return;
      hCtx.notesBar.replaceChildren();
      if (!window.ReviewNotes || options.reviewNotes === false) return;
      var rangeMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))?/.exec(hCtx.hunk.header);
      var oldStart = rangeMatch ? Number(rangeMatch[1]) : 1;
      var newStart = rangeMatch ? Number(rangeMatch[3]) : 1;
      var actualOld = 0;
      var actualNew = 0;
      hCtx.hunk.lines.forEach(function (l) {
        var k = l.charAt(0);
        if (k === ' ' || k === '-') actualOld++;
        if (k === ' ' || k === '+') actualNew++;
      });
      var oldSpan = Math.max(rangeMatch && rangeMatch[2] != null ? Number(rangeMatch[2]) : (actualOld || 1), actualOld);
      var newSpan = Math.max(rangeMatch && rangeMatch[4] != null ? Number(rangeMatch[4]) : (actualNew || 1), actualNew);
      var oldEnd = oldSpan > 0 ? oldStart + oldSpan - 1 : oldStart - 1;
      var newEnd = newSpan > 0 ? newStart + newSpan - 1 : newStart - 1;
      var allNotes = window.ReviewNotes.listNotes(reviewScopeKey).filter(function (n) {
        if (n.path !== hCtx.file.name) return false;
        if (n.side === 'old') return oldSpan > 0 && n.startLine >= oldStart && n.startLine <= oldEnd;
        return newSpan > 0 && n.startLine >= newStart && n.startLine <= newEnd;
      });
      if (!allNotes.length) return;
      allNotes.forEach(function (n) {
        var chip = el('div', 'blk-diff-note-chip');
        var loc = n.path + ':L' + n.startLine + (n.endLine > n.startLine ? '-L' + n.endLine : '') + (n.side === 'old' ? ' (旧)' : '');
        chip.appendChild(el('strong', 'blk-diff-note-loc', loc));
        chip.appendChild(el('span', 'blk-diff-note-body', n.comment));
        var del = iconButton('close', '删除批注', function (e) {
          e.stopPropagation();
          window.ReviewNotes.removeNote(reviewScopeKey, n.id);
          renderHunkNotes(hCtx);
        }, 'blk-btn-small blk-btn-danger');
        chip.appendChild(del);
        hCtx.notesBar.appendChild(chip);
      });
      var sendAll = button('注入到终端', function (e) {
        e.stopPropagation();
        window.ReviewNotes.injectToTerminal(window.ReviewNotes.listNotes(reviewScopeKey), {
          paneId: options.paneId,
          serverId: options.serverId,
        }).catch(function (err) { toast(errorText(err), { error: true }); });
      }, { className: 'blk-btn-ghost blk-btn-small blk-diff-note-inject' });
      hCtx.notesBar.appendChild(sendAll);
    }

    function addRow(h, i) {
      var line = h.hunk.lines[i];
      var kind = line.charAt(0);
      var row = el('div', 'blk-line' + (kind === '+' ? ' is-add' : kind === '-' ? ' is-del' : kind === '\\' ? ' is-meta' : ''));
      var a = kind === '+' || kind === '\\' ? '' : h.oldNo++;
      var b = kind === '-' || kind === '\\' ? '' : h.newNo++;
      row.dataset.diffFile = h.file.name;
      row.dataset.diffSide = kind === '-' ? 'old' : 'new';
      row.dataset.diffLineOld = a === '' ? '' : String(a);
      row.dataset.diffLineNew = b === '' ? '' : String(b);
      var lnA = el('span', 'blk-ln', String(a));
      var lnB = el('span', 'blk-ln', String(b));
      if (options.reviewNotes !== false && typeof window !== 'undefined' && window.ReviewNotes && kind !== '\\') {
        var noteBtn = document.createElement('button');
        noteBtn.type = 'button';
        noteBtn.className = 'blk-diff-note-btn';
        noteBtn.innerHTML = icon('plus');
        noteBtn.setAttribute('aria-label', '添加行级评审批注');
        noteBtn.title = '添加批注（拖拽可选多行）';
        var handledByDrag = false;
        noteBtn.addEventListener('mousedown', function (e) {
          e.stopPropagation();
          e.preventDefault();
          handledByDrag = true;
          dragState = { h: h, anchorRow: row, endRow: row, rows: [row] };
          clearDragSelection();
          row.classList.add('is-note-range');
          document.addEventListener('mouseup', finishNoteDrag, { once: true });
        });
        noteBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          e.preventDefault();
          if (handledByDrag) { handledByDrag = false; return; }
          openNoteForRows(h, row, row, [row]);
        });
        row.addEventListener('mouseenter', function () {
          if (!dragState || dragState.h !== h) return;
          dragState.endRow = row;
          var allRows = Array.from(h.rows.querySelectorAll('.blk-line'));
          var i0 = allRows.indexOf(dragState.anchorRow);
          var i1 = allRows.indexOf(row);
          if (i0 === -1 || i1 === -1) return;
          var lo = Math.min(i0, i1), hi = Math.max(i0, i1);
          clearDragSelection();
          dragState.rows = allRows.slice(lo, hi + 1);
          dragState.rows.forEach(function (r) { r.classList.add('is-note-range'); });
        });
        lnB.appendChild(noteBtn);
      }
      row.appendChild(lnA);
      row.appendChild(lnB);
      var code = codeWithSpan(line, h.pairs[i]);
      row.appendChild(code);
      if (h.lang && h.sideData && kind !== '\\' && line.length - 1 <= DIFF_LINE_CHARS) {
        var side = kind === '-' ? 'old' : 'new';
        var sideIdx = side === 'old' ? h.sideData.oldIdxMap[i] : h.sideData.newIdxMap[i];
        if (sideIdx != null) h.hlTargets.push({ codeEl: code, kind: kind, side: side, sideIdx: sideIdx, span: h.pairs[i] });
      }
      if (line.length - 1 > DIFF_LINE_CHARS) {
        var body = line.slice(1), offsets = [0], page = 0;
        while (offsets[offsets.length - 1] < body.length) {
          var end = Math.min(offsets[offsets.length - 1] + DIFF_LINE_CHARS, body.length);
          if (end < body.length && /[\uD800-\uDBFF]/.test(body.charAt(end - 1))) end--;
          offsets.push(end);
        }
        var controls = el('div', 'blk-line-pages');
        var label = el('span');
        function showPage() {
          code.textContent = kind + body.slice(offsets[page], offsets[page + 1]);
          label.textContent = '超长行 · 字符 ' + (offsets[page] + 1) + '–' + offsets[page + 1] + ' / ' + body.length;
          prev.disabled = page === 0;
          next.disabled = page === offsets.length - 2;
        }
        var prev = button('上一段', function () { page--; showPage(); }, { className: 'blk-btn-ghost blk-btn-small' });
        var next = button('下一段', function () { page++; showPage(); }, { className: 'blk-btn-ghost blk-btn-small' });
        prev.setAttribute('aria-label', '上一段');
        next.setAttribute('aria-label', '下一段');
        controls.addEventListener('click', function (e) { e.stopPropagation(); });
        controls.append(label, prev, next);
        row.appendChild(controls);
        showPage();
      }
      if (options.actions && (kind === '+' || kind === '-')) {
        row.classList.add('is-selectable');
        row.addEventListener('click', function () {
          h.selected[i] = !h.selected[i];
          row.classList.toggle('is-selected', h.selected[i]);
          h.box.classList.toggle('has-selection', Object.keys(h.selected).some(function (k) { return h.selected[k]; }));
        });
      }
      h.rows.appendChild(row);
    }

    function addSplitRow(h, i) {
      var sr = h.splitRows[i];
      if (sr.meta) {
        var metaRow = el('div', 'blk-line blk-split-meta is-meta');
        metaRow.append(el('span', 'blk-ln', ''), el('span', 'blk-ln', ''), codeWithSpan(sr.text, null));
        h.rows.appendChild(metaRow);
        return;
      }
      var row = el('div', 'blk-split-row');
      function renderHalf(cell, side) {
        var half = el('div', 'blk-split-half is-' + side + (!cell ? ' is-empty' : cell.kind === '-' ? ' is-del' : cell.kind === '+' ? ' is-add' : ''));
        var ln = el('span', 'blk-ln', cell ? String(cell.no) : '');
        var code = cell ? codeWithSpan(cell.text, cell.span) : el('span', 'blk-code', '');
        if (cell && h.lang && h.sideData && cell.text.length - 1 <= DIFF_LINE_CHARS) {
          var sIdx = side === 'old' ? h.sideData.oldIdxMap[cell.idx] : h.sideData.newIdxMap[cell.idx];
          if (sIdx != null) h.hlTargets.push({ codeEl: code, kind: cell.kind, side: side, sideIdx: sIdx, span: cell.span });
        }
        if (cell) {
          half.dataset.diffFile = h.file.name;
          half.dataset.diffSide = side;
          half.dataset.diffLineOld = side === 'old' ? String(cell.no) : '';
          half.dataset.diffLineNew = side === 'new' ? String(cell.no) : '';
          if (options.reviewNotes !== false && typeof window !== 'undefined' && window.ReviewNotes) {
            var noteBtn = document.createElement('button');
            noteBtn.type = 'button';
            noteBtn.className = 'blk-diff-note-btn';
            noteBtn.innerHTML = icon('plus');
            noteBtn.setAttribute('aria-label', '添加行级评审批注');
            noteBtn.title = '添加批注（拖拽可选多行）';
            var handledByDrag = false;
            noteBtn.addEventListener('mousedown', function (e) {
              e.stopPropagation();
              e.preventDefault();
              handledByDrag = true;
              dragState = { h: h, side: side, anchorRow: half, endRow: half, rows: [half] };
              clearDragSelection();
              half.classList.add('is-note-range');
              document.addEventListener('mouseup', finishNoteDrag, { once: true });
            });
            noteBtn.addEventListener('click', function (e) {
              e.stopPropagation();
              e.preventDefault();
              if (handledByDrag) { handledByDrag = false; return; }
              openNoteForRows(h, half, half, [half]);
            });
            half.addEventListener('mouseenter', function () {
              if (!dragState || dragState.h !== h || dragState.side !== side) return;
              dragState.endRow = half;
              var allHalves = Array.from(h.rows.querySelectorAll('.blk-split-half.is-' + side + ':not(.is-empty)'));
              var i0 = allHalves.indexOf(dragState.anchorRow);
              var i1 = allHalves.indexOf(half);
              if (i0 === -1 || i1 === -1) return;
              var lo = Math.min(i0, i1), hi = Math.max(i0, i1);
              clearDragSelection();
              dragState.rows = allHalves.slice(lo, hi + 1);
              dragState.rows.forEach(function (r) { r.classList.add('is-note-range'); });
            });
            ln.appendChild(noteBtn);
          }
          if (options.actions && (cell.kind === '+' || cell.kind === '-')) {
            half.classList.add('is-selectable');
            half.addEventListener('click', function () {
              h.selected[cell.idx] = !h.selected[cell.idx];
              half.classList.toggle('is-selected', h.selected[cell.idx]);
              h.box.classList.toggle('has-selection', Object.keys(h.selected).some(function (k) { return h.selected[k]; }));
            });
          }
        }
        half.append(ln, code);
        return half;
      }
      row.append(renderHalf(sr.left, 'old'), renderHalf(sr.right, 'new'));
      h.rows.appendChild(row);
    }

    // Where drawing stopped: which file, which hunk, which line.
    var fileIndex = 0, hunkIndex = 0, lineIndex = 0;
    var fileBox = null, current = null, more = null;
    function draw(limit) {
      if (more) { more.remove(); more = null; }
      var used = 0, chars = 0, blocks = 0;
      var touchedHunks = [];
      function noteTouched(h) {
        if (h && h.lang && h.hlTargets.length && touchedHunks.indexOf(h) === -1) touchedHunks.push(h);
      }
      while (fileIndex < files.length && used < limit && chars < DIFF_RENDER_CHARS && blocks < 100) {
        var file = files[fileIndex];
        if (!fileBox) { fileBox = openFile(file); blocks++; }
        if (hunkIndex >= file.hunks.length) {
          fileIndex++;
          hunkIndex = 0;
          fileBox = null;
          continue;
        }
        if (!current) {
          if (blocks >= 100) break;
          current = openHunk(fileBox, file, file.hunks[hunkIndex]);
          blocks++;
        }
        var itemsLen = isSplit ? current.splitRows.length : current.hunk.lines.length;
        if (lineIndex >= itemsLen) {
          hunkIndex++;
          lineIndex = 0;
          current = null;
          continue;
        }
        var cost = 0;
        if (isSplit) {
          var srItem = current.splitRows[lineIndex];
          cost = srItem.meta ? srItem.text.length
            : ((srItem.left ? Math.min(srItem.left.text.length, DIFF_LINE_CHARS + 1) : 0)
              + (srItem.right ? Math.min(srItem.right.text.length, DIFF_LINE_CHARS + 1) : 0));
        } else {
          cost = Math.min(current.hunk.lines[lineIndex].length, DIFF_LINE_CHARS + 1);
        }
        if (used && chars + cost > DIFF_RENDER_CHARS) break;
        noteTouched(current);
        if (isSplit) addSplitRow(current, lineIndex++);
        else addRow(current, lineIndex++);
        noteTouched(current);
        used++;
        drawn++;
        chars += cost;
        if (lineIndex >= itemsLen) {
          hunkIndex++;
          lineIndex = 0;
          current = null;
        }
      }
      if (!current && fileBox && hunkIndex >= files[fileIndex].hunks.length) {
        fileIndex++;
        hunkIndex = 0;
        fileBox = null;
      }
      if (fileIndex < files.length) {
        more = button(total > drawn ? '显示剩余 ' + (total - drawn) + ' 行' : '显示更多文件', function () { draw(budget); }, { className: 'blk-btn-ghost blk-btn-small blk-diff-more' });
        container.appendChild(more);
      }
      if (touchedHunks.length && options.syntaxHighlight !== false) {
        if (typeof window !== 'undefined' && window.hljs) {
          touchedHunks.forEach(function (h) { applyHunkSyntax(h, window.hljs, false); });
        } else {
          ensureHljs().then(function (hljs) {
            if (hljs) touchedHunks.forEach(function (h) { applyHunkSyntax(h, hljs, true); });
          });
        }
      }
    }
    draw(budget);
    return files;
  }

  // --- generic pieces ---------------------------------------------------------

  function emptyState(iconName, title, text) {
    var box = el('div', 'blk-empty');
    if (iconName) {
      var mark = el('span', 'blk-empty-icon');
      mark.innerHTML = icon(iconName);
      box.appendChild(mark);
    }
    box.appendChild(el('strong', '', title));
    if (text) box.appendChild(el('span', '', text));
    return box;
  }

  function downloadText(name, text, type) {
    var blob = new Blob(['﻿' + text], { type: type || 'text/csv;charset=utf-8' });
    var link = el('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    document.body.appendChild(link);
    link.click();
    setTimeout(function () { URL.revokeObjectURL(link.href); link.remove(); }, 0);
  }

  function errorBox(err, hint) {
    var box = el('div', 'blk-error');
    box.setAttribute('role', 'alert');
    box.appendChild(el('strong', '', '出错了'));
    box.appendChild(el('pre', '', errorText(err)));
    if (hint) box.appendChild(el('span', 'blk-muted', hint));
    return box;
  }

  // --- file preview hooks ---------------------------------------------------------

  function byOrder(a, b) { return (a.order || 0) - (b.order || 0); }
  var _renderers = [];
  var _previewActionSources = [];

  /** A renderer for some files: { id, order, test(path, readOnly), render(body, content, info) }. */
  function registerRenderer(renderer) {
    _renderers = _renderers.filter(function (r) { return r.id !== renderer.id; }).concat(renderer).sort(byOrder);
  }

  /** The render function of the first renderer that takes this path, or null. */
  function rendererFor(path, readOnly) {
    for (var i = 0; i < _renderers.length; i++) if (_renderers[i].test(path, readOnly)) return _renderers[i].render;
    return null;
  }

  /** Items for the preview's "more" menu: { id, order, items(file, ctx) → [{ label, hint, icon, run }] }. */
  function registerPreviewActions(source) {
    _previewActionSources = _previewActionSources.filter(function (s) { return s.id !== source.id; }).concat(source).sort(byOrder);
  }

  function previewActions(file, ctx) {
    return _previewActionSources.reduce(function (all, source) { return all.concat(source.items(file, ctx) || []); }, []);
  }

  return {
    // file preview hooks; renderSqlite and decorateGitGutter come with their plugins
    registerRenderer: registerRenderer,
    rendererFor: rendererFor,
    registerPreviewActions: registerPreviewActions,
    previewActions: previewActions,
    icon: icon,
    ui: {
      CDN: CDN, loadScript: loadScript, loadCss: loadCss, esc: esc, el: el, button: button, iconButton: iconButton,
      kbd: kbd, keysText: keysText, keyParts: keyParts, isMac: IS_MAC, busy: busy, spinnerLine: spinnerLine,
      toast: toast, errorText: errorText, errorBox: errorBox, confirmAction: confirmAction, promptText: promptText,
      emptyState: emptyState, isDark: isDark, client: client, currentContext: currentContext,
      selectedContext: selectedContext, focusedContext: focusedContext, windowTarget: windowTarget, revealWindow: revealWindow,
      renderDiffInto: renderDiffInto, highlightCodeElement: highlightCodeElement,
      buildPatch: buildPatch, parseUnifiedDiff: parseUnifiedDiff, downloadText: downloadText,
      iconPaths: function (name) { return ICONS[name]; },
    },
    _test: {
      parseUnifiedDiff: parseUnifiedDiff,
      buildPatch: buildPatch,
      buildSplitRows: buildSplitRows,
      languageFromPath: languageFromPath,
      splitHighlightedLines: splitHighlightedLines,
      applyWordDiffRange: applyWordDiffRange,
      wordSpan: wordSpan,
      pairChanges: pairChanges,
      keyParts: keyParts,
    },
  };
})();

if (typeof window !== 'undefined') window.Blocks = Blocks;
