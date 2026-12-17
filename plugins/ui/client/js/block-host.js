/* global Api */

// BlockHost: where tool blocks (git, browser…) live next to the terminal.
//
// A block is docked as a tab in the right-hand sidebar it shares with file
// previews, floats as a window over the workstage, or is maximized over it.
// Phones and narrow windows show it as a full-screen sheet. Every block
// belongs to one server: switching servers swaps the set of blocks, and each
// server remembers its own blocks, modes and positions across reloads. A kind
// registered with `perWindow` (git) belongs to one tmux window as well, the way
// file tabs do, and is kept under the same identity: server, tmux instance, window.
//
// The sidebar itself (tab strip, width, hide/restore) belongs to the file
// preview; this file only declares which frames belong in it. It exists only
// next to a terminal, so a block opened anywhere else floats.

var BlockHost = (function () {
  'use strict';

  var STORAGE_PREFIX = 'anymux_blocks_v1:';
  var WINDOW_STORAGE_PREFIX = 'anymux_window_blocks_v1:';
  var VIEW_STORAGE_PREFIX = 'anymux_view_blocks_v1:';
  var FLOAT_MIN_W = 360;
  var FLOAT_MIN_H = 240;
  var FLOAT_Z_BASE = 40;
  var FLOAT_Z_MAX = 78;
  var MAX_Z = 80;
  var COMPACT_WIDTH = 900;

  var kinds = {};
  var instances = [];
  var nextId = 1;
  var zTop = FLOAT_Z_BASE;
  var dockState = {}; // scope -> { active }
  var restoredScopes = {};
  var focusedId = null;
  var applyingRemote = false;

  function nextFloatZ(activeInstance) {
    if (zTop >= FLOAT_Z_MAX) {
      var others = instances.filter(function (i) { return i !== activeInstance; })
        .sort(function (a, b) { return (a.z || FLOAT_Z_BASE) - (b.z || FLOAT_Z_BASE); });
      var z = FLOAT_Z_BASE;
      others.forEach(function (i) {
        i.z = Math.min(FLOAT_Z_MAX - 1, z++);
        if (i.mode === 'float' && i.frame) i.frame.style.zIndex = String(i.z);
      });
      zTop = Math.min(FLOAT_Z_MAX - 1, z);
    }
    return ++zTop;
  }

  // --- small DOM helpers (shared look with blocks.js) ---------------------

  var ICON_PATHS = {
    dock: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/>',
    hide: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M15 3v18"/><path d="m8 9 3 3-3 3"/>',
    float: '<rect x="3" y="4" width="18" height="16" rx="2"/><rect x="11" y="11" width="8" height="6" rx="1"/>',
    max: '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>',
    restore: '<path d="M3 8h5V3M21 8h-5V3M3 16h5v5M21 16h-5v5"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  };

  function svg(paths) {
    return '<svg class="blk-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"'
      + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + paths + '</svg>';
  }

  function iconMarkup(name) {
    if (ICON_PATHS[name]) return svg(ICON_PATHS[name]);
    if (window.Blocks && window.Blocks.icon) return window.Blocks.icon(name);
    return '';
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function iconButton(name, label, onclick, className) {
    var b = el('button', 'blk-btn blk-icon-btn' + (className ? ' ' + className : ''));
    b.type = 'button';
    b.innerHTML = iconMarkup(name);
    b.setAttribute('aria-label', label);
    b.title = label;
    b.addEventListener('click', onclick);
    return b;
  }

  // --- environment ---------------------------------------------------------

  function currentServer() {
    var ui = window.Blocks && window.Blocks.ui;
    var context = ui && ui.currentContext ? ui.currentContext() : null;
    if (context && context.onTerminal && context.serverId) return context.serverId;
    return (window.Api && Api.activeServerId) ? Api.activeServerId() : 'local';
  }

  function layout() {
    return document.querySelector('.ms-app .ms-main');
  }

  function isCompact() {
    if (window.MobileUI && typeof window.MobileUI.isMobile === 'function' && window.MobileUI.isMobile()) return true;
    return window.innerWidth < COMPACT_WIDTH || !layout();
  }

  function effectiveMode(instance) {
    return isCompact() ? 'sheet' : instance.mode;
  }

  function sidebar() {
    return window.FilePreview ? window.FilePreview.blockDock : null;
  }

  /** The tmux window on screen on this server, under the key the sidebar knows it by. */
  function currentWindow() {
    var dock = sidebar();
    var context = dock ? dock.context() : null;
    return context && context.indexOf(currentServer() + '\u0000') === 0 ? context : null;
  }

  /** What a block is saved and restored with: its window, or else its server. */
  function scopeOf(instance) {
    return instance.windowKey || instance.serverId;
  }

  function isHere(instance) {
    return instance.serverId === currentServer()
      && (!instance.windowKey || instance.windowKey === currentWindow());
  }

  function canDock() {
    var dock = sidebar();
    return !!(dock && dock.available());
  }

  /** The sidebar only exists next to a terminal: elsewhere a docked block floats. */
  function placeableMode(mode) {
    return mode === 'dock' && !isCompact() && !canDock() ? 'float' : mode;
  }

  function reducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  // --- persistence -----------------------------------------------------------

  function storageKey(scope) {
    if (scope.indexOf('\u0000') < 0) return STORAGE_PREFIX + encodeURIComponent(scope);
    if (scope.split('\u0000')[1] === 'local-view') return VIEW_STORAGE_PREFIX + encodeURIComponent(scope);
    // tmux reuses window ids after a restart, so without its instance id a window
    // cannot be told from an earlier one: memory only, the same as file tabs.
    return scope.split('\u0000')[1] ? WINDOW_STORAGE_PREFIX + encodeURIComponent(scope) : null;
  }

  function persist(scope) {
    var key = storageKey(scope);
    if (!key) return;
    var own = instances.filter(function (i) { return scopeOf(i) === scope && kinds[i.kind] && kinds[i.kind].persist !== false; });
    var state = dockState[scope] || {};
    var active = own.find(function (i) { return i.id === state.active; });
    var data = {
      version: 1,
      blocks: own.slice(0, 12).map(function (i) {
        var saved = { kind: i.kind, params: i.params, mode: i.mode, geom: i.geom || null };
        if (i.arrivalId) { saved.unread = !!i.unread; saved.arrivalId = i.arrivalId; }
        return saved;
      }),
      active: active ? own.indexOf(active) : -1,
    };
    try {
      if (own.length) window.localStorage.setItem(key, JSON.stringify(data));
      else window.localStorage.removeItem(key);
    } catch (_) { /* private mode */ }
  }

  function syncServerOp(scope, op) {
    if (applyingRemote || !window.DockSync) return;
    if (window.DockSync.isApplyingRemote && window.DockSync.isApplyingRemote()) return;
    if (scope.indexOf('\u0000') < 0) {
      if (typeof window.DockSync.sendServerBlockOp === 'function') {
        window.DockSync.sendServerBlockOp(scope, op);
      }
      return;
    }
    var parts = scope.split('\u0000');
    if (parts.length === 3 && parts[1] && parts[1] !== 'local-view' && typeof window.DockSync.sendWindowOp === 'function') {
      window.DockSync.sendWindowOp(parts[0], parts[1], parts[2], op);
    }
  }

  function syncBlockUpsert(instance, activate) {
    if (!instance || !kinds[instance.kind] || kinds[instance.kind].persist === false) return;
    var scope = scopeOf(instance);
    var state = dockState[scope] || {};
    var isActive = typeof activate === 'boolean' ? activate : (state.active === instance.id);
    syncServerOp(scope, {
      type: 'upsert-block',
      kind: instance.kind,
      persistKey: instance.key || instance.kind,
      params: instance.params || {},
      mode: instance.mode || 'dock',
      unread: !!instance.unread,
      arrivalId: instance.arrivalId || null,
      activate: isActive,
      keepUnread: !!instance.unread,
    });
  }

  function restore(scope, serverId, windowKey) {
    if (restoredScopes[scope]) return;
    restoredScopes[scope] = true;
    var key = storageKey(scope);
    if (!key) return;
    var raw = null;
    try { raw = window.localStorage.getItem(key); } catch (_) { return; }
    if (!raw) return;
    var data;
    try { data = JSON.parse(raw); } catch (_) { return; }
    if (!data || data.version !== 1 || !Array.isArray(data.blocks)) return;
    dockState[scope] = { active: null };
    var created = [];
    data.blocks.forEach(function (saved) {
      if (!saved || !kinds[saved.kind]) return;
      var mode = saved.mode === 'float' || saved.mode === 'max' ? saved.mode : 'dock';
      var instance = create(saved.kind, saved.params || {}, { mode: mode, serverId: serverId, windowKey: windowKey, geom: saved.geom,
        unread: saved.unread, arrivalId: saved.arrivalId, quiet: true });
      if (instance) created.push(instance);
    });
    var active = created[data.active];
    if (active) dockState[scope].active = active.id;
  }

  /** A window's blocks are only built once it is visited. */
  function restoreHere() {
    var sid = currentServer();
    restore(sid, sid, null);
    var win = currentWindow();
    if (win) restore(win, sid, win);
  }

  /**
   * A per-window block with no window yet, because it was opened on another page
   * or saved before blocks were per window, joins the first one it is seen in.
   */
  function adoptUnbound() {
    var win = currentWindow();
    if (!win) return;
    var sid = currentServer();
    var adopted = false;
    instances.slice().forEach(function (instance) {
      if (instance.windowKey || instance.serverId !== sid || !kinds[instance.kind].perWindow) return;
      adopted = true;
      var twin = instance.key && instances.find(function (i) { return i.windowKey === win && i.key === instance.key; });
      if (twin) {
        discard(instance);
        return;
      }
      var state = dockState[sid];
      if (state && state.active === instance.id) {
        state.active = null;
        dockState[win] = dockState[win] || { active: null };
        dockState[win].active = instance.id;
      }
      instance.windowKey = win;
    });
    if (!adopted) return;
    persist(sid);
    persist(win);
  }

  /** Windows that are gone take their blocks with them, like their file tabs. */
  function forgetWindows(serverId, isLive) {
    var gone = function (scope) {
      return scope.indexOf(serverId + '\u0000') === 0 && scope.split('\u0000')[1] !== 'local-view' && !isLive(scope);
    };
    var removed = false;
    instances.slice().forEach(function (instance) {
      if (instance.windowKey && gone(instance.windowKey)) {
        discard(instance);
        removed = true;
      }
    });
    Object.keys(restoredScopes).forEach(function (scope) {
      if (gone(scope)) delete restoredScopes[scope];
    });
    Object.keys(dockState).forEach(function (scope) {
      if (gone(scope)) delete dockState[scope];
    });
    try {
      var storage = window.localStorage;
      for (var i = storage.length - 1; i >= 0; i--) {
        var key = storage.key(i);
        if (key.indexOf(WINDOW_STORAGE_PREFIX) !== 0) continue;
        var scope;
        try { scope = decodeURIComponent(key.slice(WINDOW_STORAGE_PREFIX.length)); } catch (_) { continue; }
        if (gone(scope)) storage.removeItem(key);
      }
    } catch (_) { /* storage may be unavailable */ }
    if (removed) render();
  }

  // --- instances -------------------------------------------------------------

  function register(kind, definition) {
    kinds[kind] = definition;
  }

  function keyOf(kind, params) {
    var definition = kinds[kind];
    return definition && definition.key ? kind + ':' + definition.key(params || {}) : null;
  }

  function create(kind, params, options) {
    var definition = kinds[kind];
    if (!definition) return null;
    var serverId = options.serverId || currentServer();
    var instance = {
      id: 'blk-' + (nextId++),
      kind: kind,
      key: keyOf(kind, params),
      serverId: serverId,
      windowKey: options.windowKey || null,
      params: params || {},
      mode: options.mode || definition.defaultMode || 'dock',
      previousMode: null,
      geom: options.geom || null,
      title: definition.title,
      subtitle: '',
      tooltip: '',
      icon: definition.icon || kind,
      busy: false,
      unread: !!options.unread,
      arrivalId: options.arrivalId || null,
      sheetOpened: false,
      z: nextFloatZ(null),
    };
    buildFrame(instance);
    var api = {
      id: instance.id,
      serverId: serverId,
      params: instance.params,
      /** Coming back with its window rather than opened by the user just now. */
      restored: !!options.quiet,
      url: function (path) { return window.Api ? Api.nodeUrl(serverId, path) : path; },
      setTitle: function (title) {
        var next = title || definition.title;
        if (next === instance.title) return;
        instance.title = next;
        syncTitle(instance);
        syncSidebar();
      },
      setSubtitle: function (subtitle) {
        var next = subtitle || '';
        if (next === instance.subtitle) return;
        instance.subtitle = next;
        syncTitle(instance);
        syncSidebar();
      },
      setTooltip: function (tooltip) {
        var next = tooltip || '';
        if (next === instance.tooltip) return;
        instance.tooltip = next;
        if (instance.head) instance.head.title = next;
        syncSidebar();
      },
      setParams: function (next) {
        instance.params = Object.assign({}, instance.params, next || {});
        instance.key = keyOf(kind, instance.params);
        persist(scopeOf(instance));
        syncBlockUpsert(instance);
      },
      /** If a block here already is what `next` would make this one, that one stays and this one goes. */
      yieldToTwin: function (next) {
        var key = keyOf(kind, next);
        var twin = key && instances.find(function (i) {
          return i !== instance && i.serverId === instance.serverId && i.windowKey === instance.windowKey && i.key === key;
        });
        if (!twin) return false;
        var shown = isVisible(instance);
        discard(instance);
        render();
        persist(scopeOf(instance));
        if (shown) activate(twin.id);
        return true;
      },
      setBusy: function (busy) { instance.busy = !!busy; instance.frame.classList.toggle('is-busy', instance.busy); syncSidebar(); },
      close: function () { close(instance.id); },
      isVisible: function () { return isVisible(instance); },
      focus: function () { focusInstance(instance); },
    };
    instance.api = api;
    var impl = null;
    try {
      impl = definition.create(api) || {};
    } catch (err) {
      impl = { el: el('div', 'blk-error', '无法打开：' + (err && err.message ? err.message : err)) };
    }
    instance.impl = impl;
    if (impl.el) instance.body.appendChild(impl.el);
    instances.push(instance);
    if (!options.quiet) instance.entering = true;
    return instance;
  }

  function buildFrame(instance) {
    var frame = el('section', 'blk-frame');
    frame.dataset.blockId = instance.id;
    frame.setAttribute('role', 'region');
    var head = el('header', 'blk-frame-head');
    var icon = el('span', 'blk-frame-icon');
    var titles = el('div', 'blk-frame-titles');
    var title = el('strong', 'blk-frame-title');
    var subtitle = el('span', 'blk-frame-sub');
    titles.append(title, subtitle);
    var actions = el('div', 'blk-frame-actions');
    head.append(icon, titles, actions);
    var body = el('div', 'blk-frame-body');
    var grip = el('div', 'blk-frame-resize');
    grip.setAttribute('aria-hidden', 'true');
    frame.append(head, body, grip);
    instance.frame = frame;
    instance.head = head;
    instance.body = body;
    instance.iconEl = icon;
    instance.titleEl = title;
    instance.subtitleEl = subtitle;
    instance.actionsEl = actions;
    icon.innerHTML = iconMarkup(kinds[instance.kind].icon || instance.kind);

    frame.addEventListener('pointerdown', function () { raise(instance); focusedId = instance.id; }, true);
    frame.addEventListener('focusin', function () { focusedId = instance.id; });
    frame.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !e.defaultPrevented && instance.mode === 'max' && !isCompact()) {
        e.preventDefault();
        setMode(instance.id, instance.previousMode || 'dock');
      }
    });
    head.addEventListener('dblclick', function (e) {
      if (e.target.closest('button') || isCompact()) return;
      setMode(instance.id, instance.mode === 'max' ? (instance.previousMode || 'dock') : 'max');
    });
    installDrag(instance);
    installResize(instance);
  }

  function syncTitle(instance) {
    instance.titleEl.textContent = instance.title;
    instance.subtitleEl.textContent = instance.subtitle;
    instance.subtitleEl.hidden = !instance.subtitle;
    instance.frame.setAttribute('aria-label', instance.title + (instance.subtitle ? ' · ' + instance.subtitle : ''));
  }

  function renderActions(instance) {
    var actions = instance.actionsEl;
    actions.replaceChildren();
    var mode = effectiveMode(instance);
    if (mode === 'dock') {
      if (instance.impl.toolbar) instance.impl.toolbar.appendChild(dockMenu(instance));
      return;
    }
    if (mode === 'sheet') {
      actions.appendChild(iconButton('close', '关闭', function () { close(instance.id); }, 'blk-frame-close'));
      return;
    }
    if (mode !== 'dock' && canDock()) actions.appendChild(iconButton('dock', '停靠到右侧', function () { setMode(instance.id, 'dock'); }));
    if (mode !== 'float') actions.appendChild(iconButton('float', '浮动窗口', function () { setMode(instance.id, 'float'); }));
    actions.appendChild(mode === 'max'
      ? iconButton('restore', '还原（Esc）', function () { setMode(instance.id, instance.previousMode || 'dock'); })
      : iconButton('max', '最大化', function () { setMode(instance.id, 'max'); }));
    actions.appendChild(iconButton('close', '关闭', function () { close(instance.id); }, 'blk-frame-close'));
  }

  // --- float drag & resize -----------------------------------------------------

  function mainRect() {
    var main = layout();
    return main ? main.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  }

  function clampGeom(geom, rect) {
    var box = rect || mainRect();
    var w = Math.max(FLOAT_MIN_W, Math.min(geom.w, box.width - 16));
    var h = Math.max(FLOAT_MIN_H, Math.min(geom.h, box.height - 16));
    var x = Math.max(8, Math.min(geom.x, box.width - w - 8));
    var y = Math.max(8, Math.min(geom.y, box.height - h - 8));
    return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
  }

  function defaultGeom() {
    var rect = mainRect();
    var floats = instances.filter(function (i) { return i.mode === 'float' && isHere(i); }).length;
    var w = Math.min(760, Math.max(FLOAT_MIN_W, rect.width * 0.55));
    var h = Math.min(560, Math.max(FLOAT_MIN_H, rect.height * 0.7));
    return clampGeom({ x: rect.width - w - 24 - floats * 24, y: 24 + floats * 24, w: w, h: h }, rect);
  }

  function applyGeom(instance, rect) {
    instance.geom = clampGeom(instance.geom || defaultGeom(), rect);
    var style = instance.frame.style;
    style.transform = '';
    style.left = instance.geom.x + 'px';
    style.top = instance.geom.y + 'px';
    style.width = instance.geom.w + 'px';
    style.height = instance.geom.h + 'px';
  }

  function installDrag(instance) {
    instance.head.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || effectiveMode(instance) !== 'float' || e.target.closest('button,input,select,textarea,a')) return;
      e.preventDefault();
      if (!instance.geom) instance.geom = defaultGeom();
      var bounds = mainRect();
      var start = { x: e.clientX, y: e.clientY, gx: instance.geom.x, gy: instance.geom.y, w: instance.geom.w, h: instance.geom.h };
      var rafId = null;
      var pending = null;
      document.body.classList.add('blk-dragging');
      function flush() {
        rafId = null;
        if (!pending || !instance.frame || !instance.frame.isConnected) return;
        var pos = pending;
        pending = null;
        instance.geom = clampGeom({ x: start.gx + pos.x - start.x, y: start.gy + pos.y - start.y, w: start.w, h: start.h }, bounds);
        var dx = instance.geom.x - start.gx;
        var dy = instance.geom.y - start.gy;
        instance.frame.style.transform = 'translate3d(' + dx + 'px, ' + dy + 'px, 0)';
      }
      function move(ev) {
        pending = { x: ev.clientX, y: ev.clientY };
        if (typeof window.requestAnimationFrame !== 'function') {
          flush();
          return;
        }
        if (rafId === null) rafId = window.requestAnimationFrame(flush);
      }
      function cleanup(shouldPersist) {
        if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(rafId);
        }
        rafId = null;
        if (shouldPersist && pending) flush();
        pending = null;
        if (!shouldPersist) {
          instance.geom = clampGeom({ x: start.gx, y: start.gy, w: start.w, h: start.h }, bounds);
        }
        if (instance.frame && instance.frame.isConnected) {
          applyGeom(instance, bounds);
        } else if (instance.frame) {
          instance.frame.style.transform = '';
        }
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        document.body.classList.remove('blk-dragging');
        if (instance._cancelInteraction === cancel) instance._cancelInteraction = null;
        if (shouldPersist) persist(scopeOf(instance));
      }
      function up() { cleanup(true); }
      function cancel() { cleanup(false); }
      instance._cancelInteraction = cancel;
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    });
  }

  function installResize(instance) {
    var grip = instance.frame.querySelector('.blk-frame-resize');
    grip.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || effectiveMode(instance) !== 'float') return;
      e.preventDefault();
      if (!instance.geom) instance.geom = defaultGeom();
      var bounds = mainRect();
      var start = { x: e.clientX, y: e.clientY, gx: instance.geom.x, gy: instance.geom.y, w: instance.geom.w, h: instance.geom.h };
      var rafId = null;
      var pending = null;
      document.body.classList.add('blk-resizing-float');
      function flush() {
        rafId = null;
        if (!pending || !instance.frame || !instance.frame.isConnected) return;
        var pos = pending;
        pending = null;
        instance.geom = { x: start.gx, y: start.gy, w: start.w + pos.x - start.x, h: start.h + pos.y - start.y };
        applyGeom(instance, bounds);
      }
      function move(ev) {
        pending = { x: ev.clientX, y: ev.clientY };
        if (typeof window.requestAnimationFrame !== 'function') {
          flush();
          return;
        }
        if (rafId === null) rafId = window.requestAnimationFrame(flush);
      }
      function cleanup(shouldPersist) {
        if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(rafId);
        }
        rafId = null;
        if (shouldPersist && pending) flush();
        pending = null;
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        document.body.classList.remove('blk-resizing-float');
        if (instance._cancelInteraction === cancel) instance._cancelInteraction = null;
        if (shouldPersist) persist(scopeOf(instance));
      }
      function up() { cleanup(true); }
      function cancel() { cleanup(false); }
      instance._cancelInteraction = cancel;
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    });
  }

  // --- sidebar ---------------------------------------------------------------

  function dockMenu(instance) {
    if (instance.dockMenu) return instance.dockMenu;
    var extraItems = instance.impl && typeof instance.impl.dockMenuItems === 'function' ? instance.impl.dockMenuItems() : null;
    var hasExtra = Array.isArray(extraItems) && extraItems.length > 0;
    var menu = el('details', 'blk-window-menu');
    var more = el('summary', 'blk-btn blk-icon-btn');
    more.innerHTML = iconMarkup('more');
    more.setAttribute('aria-label', hasExtra ? '更多操作' : '更多窗口操作');
    more.title = hasExtra ? '更多操作' : '更多窗口操作';
    var actions = el('div', 'blk-menu');
    var extraControls = [];
    if (hasExtra) {
      actions.appendChild(el('div', 'blk-menu-section', (instance.impl && instance.impl.dockMenuTitle) || '操作'));
      extraItems.forEach(function (item) {
        if (!item) return;
        var button = el('button', 'blk-menu-item');
        button.type = 'button';
        button.setAttribute('role', 'menuitem');
        if (item.icon) {
          var ico = document.createElement('span');
          ico.innerHTML = iconMarkup(item.icon);
          if (ico.firstChild) button.appendChild(ico.firstChild);
        }
        button.appendChild(el('span', 'blk-menu-label', item.label || ''));
        button.disabled = typeof item.isDisabled === 'function' ? !!item.isDisabled() : !!item.disabled;
        extraControls.push({ button: button, item: item });
        button.addEventListener('click', function () {
          menu.open = false;
          more.focus();
          if (typeof item.run === 'function') item.run();
        });
        actions.appendChild(button);
      });
      actions.appendChild(el('div', 'blk-menu-section', '窗口'));
    }
    function syncExtraDisabled() {
      extraControls.forEach(function (pair) {
        pair.button.disabled = typeof pair.item.isDisabled === 'function' ? !!pair.item.isDisabled() : !!pair.item.disabled;
      });
    }
    menu.__syncExtraDisabled = syncExtraDisabled;
    menu.addEventListener('toggle', function () {
      if (menu.open) syncExtraDisabled();
    });
    [
      ['浮动窗口', function () { setMode(instance.id, 'float'); }],
      ['最大化', function () { setMode(instance.id, 'max'); }],
      ['隐藏右侧边栏（Esc）', function () { sidebar().hide(); }],
    ].forEach(function (action) {
      var button = el('button', 'blk-menu-item', action[0]);
      button.type = 'button';
      button.addEventListener('click', function () { menu.open = false; more.focus(); action[1](); });
      actions.appendChild(button);
    });
    menu.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !menu.open) return;
      e.preventDefault();
      e.stopPropagation();
      menu.open = false;
      more.focus();
    });
    instance.closeDockMenu = function (e) { if (!menu.contains(e.target)) menu.open = false; };
    document.addEventListener('mousedown', instance.closeDockMenu, true);
    menu.append(more, actions);
    instance.dockMenu = menu;
    return menu;
  }

  /** Tells the sidebar which blocks belong in its tab strip right now. */
  function syncSidebar() {
    var dock = sidebar();
    if (!dock) return;
    dock.sync(instances.filter(function (instance) {
      return isHere(instance) && effectiveMode(instance) === 'dock';
    }).map(function (instance) {
      var state = dockState[scopeOf(instance)] || {};
      return {
        key: instance.id,
        persistKey: instance.key || instance.kind,
        kind: kinds[instance.kind].icon || instance.kind,
        title: instance.title,
        subtitle: instance.subtitle,
        tooltip: instance.tooltip || '',
        icon: iconMarkup(kinds[instance.kind].icon || instance.kind),
        busy: instance.busy,
        element: instance.frame,
        active: instance.id === state.active,
        unread: instance.unread,
        arrivalId: instance.arrivalId,
        onClose: function () { close(instance.id); },
        onDoubleClick: function () { setMode(instance.id, 'max'); },
      };
    }));
  }

  /** The sidebar's tabs were dragged into a new order: blocks are saved, and come back, in it. */
  function onSidebarReorder(ids) {
    var rank = {};
    ids.forEach(function (id, i) { rank[id] = i; });
    var docked = instances.filter(function (i) { return rank[i.id] != null; })
      .sort(function (a, b) { return rank[a.id] - rank[b.id]; });
    var next = 0;
    instances = instances.map(function (i) { return rank[i.id] != null ? docked[next++] : i; });
    var scopes = {};
    docked.forEach(function (i) { scopes[scopeOf(i)] = true; });
    Object.keys(scopes).forEach(persist);
    var serverOrder = docked.filter(function (i) { return !i.windowKey; }).map(function (i) { return 'block:' + (i.key || i.kind); });
    if (serverOrder.length > 1) {
      syncServerOp(currentServer(), { type: 'reorder', order: serverOrder });
    }
  }

  var SCROLLABLE_SELECTOR = [
    '[data-blk-scroll]',
    '.blk-frame-body',
    '.git-list',
    '.git-diff-scroll',
    '.git-log',
    '.git-log-detail',
    '.git-branches-body',
    '.git-stash-list',
    '.git-conflict-view',
    '.git-conflict-code',
    '.git-preview',
    '.git-state',
    '.blk-diff-filebody',
    '.blk-hunk-lines',
    '.browser-start',
    '.browser-stage',
    '.blk-db-structure',
    '.blk-db-side',
    '.blk-grid-wrap',
    '.blk-lanes',
    '.blk-cards',
    '.fp-body',
    '.fp-md-wrap',
    '.fp-code-wrap',
    '.fp-dir-list',
    '.fp-xlsx-panes',
    '.fp-md-editor-host',
  ].join(', ');

  function captureScroll(instance) {
    if (!instance || !instance.frame || !instance.frame.isConnected) return;
    var list = [];
    if (instance.frame.scrollTop > 0 || instance.frame.scrollLeft > 0) {
      list.push([instance.frame, instance.frame.scrollTop, instance.frame.scrollLeft]);
    }
    var nodes = instance.frame.querySelectorAll(SCROLLABLE_SELECTOR);
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (node.scrollTop > 0 || node.scrollLeft > 0) {
        list.push([node, node.scrollTop, node.scrollLeft]);
      }
    }
    if (list.length) instance._scrollSnapshot = list;
  }

  function restoreScroll(instance) {
    if (!instance || !Array.isArray(instance._scrollSnapshot) || !instance._scrollSnapshot.length) return;
    var snap = instance._scrollSnapshot;
    instance._scrollSnapshot = null;
    function apply() {
      if (!instance.frame || !instance.frame.isConnected) return;
      for (var i = 0; i < snap.length; i++) {
        var entry = snap[i];
        if (entry[0] && entry[0].isConnected && instance.frame.contains(entry[0])) {
          entry[0].scrollTop = entry[1];
          entry[0].scrollLeft = entry[2];
        }
      }
    }
    apply();
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(apply);
    }
  }

  /** A tab in the sidebar came to the front (null: a file preview did). */
  function onSidebarChange(id) {
    var instance = instances.find(function (i) { return i.id === id; });
    var front = instance ? scopeOf(instance) : null;
    var clearedUnread = false;
    instances.forEach(function (other) {
      if (other !== instance && other.mode === 'dock' && isHere(other)) captureScroll(other);
    });
    if (instance && instance.unread && document.visibilityState !== 'hidden') {
      instance.unread = false;
      clearedUnread = true;
      persist(scopeOf(instance));
    }
    [currentServer(), currentWindow()].forEach(function (scope) {
      if (!scope) return;
      var state = dockState[scope] = dockState[scope] || { active: null };
      var next = scope === front ? id : null;
      if (state.active === next) return;
      state.active = next;
      persist(scope);
    });
    if (instance && (clearedUnread || front)) {
      syncServerOp(front, { type: 'activate', key: 'block:' + (instance.key || instance.kind) });
    }
    if (instance) restoreScroll(instance);
    if (instance && instance.impl && typeof instance.impl.onShow === 'function') {
      try { instance.impl.onShow(); } catch (_) { /* a block's own refresh failing must not break the tabs */ }
    }
  }

  // --- placement -------------------------------------------------------------

  function isVisible(instance) {
    return isHere(instance) && instance.frame.isConnected && !instance.frame.hidden;
  }

  function render() {
    restoreHere();
    adoptUnbound();
    var main = layout();
    // First: a frame leaving the sidebar must be released before it is placed.
    syncSidebar();

    var compact = isCompact();
    var activeSheet = compact
      ? (instances.find(function (i) { return isHere(i) && i.sheetOpened && i.id === focusedId; })
        || instances.filter(function (i) { return isHere(i) && i.sheetOpened; }).pop()
        || null)
      : null;

    instances.forEach(function (instance) {
      var frame = instance.frame;
      if (!isHere(instance)) {
        captureScroll(instance);
        frame.hidden = true;
        instance.shown = false;
        return;
      }
      if (compact && instance !== activeSheet) {
        captureScroll(instance);
        frame.hidden = true;
        if (frame.parentNode === document.body) frame.remove();
        instance.shown = false;
        return;
      }
      if (!compact) instance.sheetOpened = false;
      var mode = effectiveMode(instance);
      frame.classList.toggle('blk-mode-dock', mode === 'dock');
      frame.classList.toggle('blk-mode-float', mode === 'float');
      frame.classList.toggle('blk-mode-max', mode === 'max');
      frame.classList.toggle('blk-mode-sheet', mode === 'sheet');
      if (mode === 'float') {
        applyGeom(instance);
        frame.style.zIndex = String(instance.z);
      } else {
        frame.style.left = frame.style.top = frame.style.width = frame.style.height = '';
        frame.style.zIndex = mode === 'max' ? String(MAX_Z) : '';
      }
      // The sidebar attaches and shows docked frames itself.
      if (mode !== 'dock') {
        var target = (mode === 'sheet' ? document.body : main) || document.body;
        if (frame.parentNode !== target) target.appendChild(frame);
        frame.hidden = false;
      }
      renderActions(instance);
      syncTitle(instance);
      if (instance.entering && !reducedMotion()) {
        frame.classList.add('is-entering');
        setTimeout(function () { frame.classList.remove('is-entering'); }, 220);
      }
      instance.entering = false;
      if (mode !== 'dock') {
        // onShow fires when a block comes back into view, not on every layout pass.
        if (!instance.shown) {
          restoreScroll(instance);
          if (instance.impl && typeof instance.impl.onShow === 'function') {
            try { instance.impl.onShow(); } catch (_) { /* a block's own refresh failing must not break the host */ }
          }
        }
        instance.shown = true;
      } else {
        instance.shown = false;
      }
    });
    document.body.classList.toggle('blk-sheet-open', instances.some(function (i) {
      return isVisible(i) && effectiveMode(i) === 'sheet';
    }));
  }

  function raise(instance) {
    if (instance.mode !== 'float') return;
    instance.z = nextFloatZ(instance);
    instance.frame.style.zIndex = String(instance.z);
  }

  function focusInstance(instance) {
    focusedId = instance.id;
    var target = instance.frame.querySelector('[data-autofocus]')
      || instance.frame.querySelector('.blk-frame-body button, .blk-frame-body input, .blk-frame-body textarea, .blk-frame-body [tabindex="0"]');
    if (target && !isCompact()) target.focus({ preventScroll: true });
  }

  // --- public operations -------------------------------------------------------

  /** Save an agent arrival in its source window without navigation or focus. */
  function openInWindow(kind, params, target, opts) {
    opts = opts || {};
    if (!kinds[kind] || !kinds[kind].perWindow || !target || !target.serverId || !target.instanceId || !target.windowId) return 'unavailable';
    var scope = [target.serverId, target.instanceId, target.windowId].join('\u0000');
    var key = keyOf(kind, params);
    var arrivalId = String(Date.now()) + '-' + (nextId++);
    if (!restoredScopes[scope] && scope !== currentWindow()) {
      var storage = storageKey(scope);
      try {
        var saved = JSON.parse(window.localStorage.getItem(storage) || 'null');
        if (!saved || saved.version !== 1 || !Array.isArray(saved.blocks)) saved = { version: 1, blocks: [], active: -1 };
        var index = saved.blocks.findIndex(function (block) { return block.kind === kind && keyOf(kind, block.params) === key; });
        if (index < 0) { index = saved.blocks.length; saved.blocks.push({ kind: kind }); }
        Object.assign(saved.blocks[index], { params: Object.assign({}, saved.blocks[index].params, params), mode: 'dock', unread: true, arrivalId: arrivalId });
        saved.active = index;
        window.localStorage.setItem(storage, JSON.stringify(saved));
        if (!opts.skipServerSync) {
          syncServerOp(scope, {
            type: 'upsert-block',
            kind: kind,
            persistKey: key || kind,
            params: saved.blocks[index].params,
            mode: 'dock',
            unread: true,
            arrivalId: arrivalId,
            activate: true,
            keepUnread: true,
          });
        }
        return 'queued';
      } catch (_) { return 'unavailable'; }
    }
    restore(scope, target.serverId, scope);
    var instance = instances.find(function (i) { return i.windowKey === scope && i.key === key; });
    if (instance) {
      instance.params = Object.assign({}, instance.params, params);
      instance.mode = 'dock';
      instance.unread = true;
      instance.arrivalId = arrivalId;
      if (instance.impl && instance.impl.update) instance.impl.update(params);
    } else {
      instance = create(kind, params, { serverId: target.serverId, windowKey: scope, mode: 'dock', quiet: true, unread: true, arrivalId: arrivalId });
    }
    dockState[scope] = { active: instance.id };
    persist(scope);
    if (!opts.skipServerSync) syncBlockUpsert(instance, true);
    render();
    return scope !== currentWindow() ? 'queued' : isVisible(instance) ? 'activated' : 'hidden';
  }

  function open(kind, params, options) {
    options = options || {};
    if (!kinds[kind]) return null;
    var sid = currentServer();
    restoreHere();
    // Whatever was asked for should be what's on screen, not behind a file modal.
    if (window.FilePreview && window.FilePreview.closeModal) window.FilePreview.closeModal();
    var key = keyOf(kind, params);
    var existing = key && instances.find(function (i) { return isHere(i) && i.key === key; });
    if (existing) {
      existing.unread = false;
      if (options.mode && options.mode !== existing.mode) existing.mode = options.mode;
      existing.mode = placeableMode(existing.mode);
      if (isCompact()) existing.sheetOpened = true;
      if (existing.impl && typeof existing.impl.update === 'function') existing.impl.update(params || {});
      activate(existing.id);
      if (!options.skipServerSync) syncBlockUpsert(existing);
      return existing.api;
    }
    var mode = placeableMode(options.mode || kinds[kind].defaultMode || 'dock');
    var instance = create(kind, params || {}, { mode: mode, serverId: sid, windowKey: kinds[kind].perWindow ? currentWindow() : null });
    if (!instance) return null;
    if (isCompact()) instance.sheetOpened = true;
    activate(instance.id);
    if (!options.skipServerSync) syncBlockUpsert(instance);
    // A freshly built frame may have nothing focusable until its first load.
    setTimeout(function () { focusInstance(instance); }, 30);
    return instance.api;
  }

  /** Brings a docked block to the front of the sidebar once it is in the strip. */
  function frontInSidebar(instance) {
    if (instance.mode !== 'dock' || isCompact()) return;
    var dock = sidebar();
    if (dock) dock.activate(instance.id);
  }

  function activate(id) {
    var instance = instances.find(function (i) { return i.id === id; });
    if (!instance) return;
    if (isCompact()) {
      instances.forEach(function (i) { i.sheetOpened = (i === instance); });
      focusedId = id;
    }
    if (instance.mode === 'dock') {
      dockState[scopeOf(instance)] = dockState[scopeOf(instance)] || {};
      dockState[scopeOf(instance)].active = id;
    }
    raise(instance);
    render();
    frontInSidebar(instance);
    persist(scopeOf(instance));
    syncBlockUpsert(instance);
    focusInstance(instance);
  }

  function setMode(id, requested) {
    var instance = instances.find(function (i) { return i.id === id; });
    var mode = placeableMode(requested);
    if (!instance || instance.mode === mode) return;
    if (mode === 'max') instance.previousMode = instance.mode;
    if (mode === 'float' && !instance.geom) instance.geom = defaultGeom();
    instance.mode = mode;
    if (mode === 'dock') {
      dockState[scopeOf(instance)] = dockState[scopeOf(instance)] || {};
      dockState[scopeOf(instance)].active = id;
    }
    instance.entering = true;
    raise(instance);
    render();
    frontInSidebar(instance);
    persist(scopeOf(instance));
    syncBlockUpsert(instance);
    focusInstance(instance);
  }

  function discard(instance) {
    if (instance._cancelInteraction) instance._cancelInteraction();
    if (instance.closeDockMenu) document.removeEventListener('mousedown', instance.closeDockMenu, true);
    if (instance.impl && typeof instance.impl.dispose === 'function') {
      try { instance.impl.dispose(); } catch (_) { /* best effort */ }
    }
    instance.frame.remove();
    instances = instances.filter(function (i) { return i !== instance; });
    var state = dockState[scopeOf(instance)];
    if (state && state.active === instance.id) state.active = null;
    if (focusedId === instance.id) focusedId = null;
  }

  function close(id) {
    var instance = instances.find(function (i) { return i.id === id; });
    if (!instance) return;
    var scope = scopeOf(instance);
    var persistKey = instance.key || instance.kind;
    discard(instance);
    render();
    persist(scope);
    syncServerOp(scope, { type: 'remove-block', persistKey: persistKey });
    // Typing returns to the active terminal (native workbench or legacy) on desktop; phones would pop the keyboard.
    if (!isCompact()) {
      var session = window.Workbench && typeof window.Workbench.focusedSession === 'function'
        ? window.Workbench.focusedSession()
        : null;
      if (session && typeof session.focus === 'function') {
        session.focus();
      } else {
        var terminal = document.querySelector('.seam-pane.is-active .xterm-helper-textarea')
          || document.querySelector('.terminal-view .xterm-helper-textarea');
        if (terminal && typeof terminal.focus === 'function') terminal.focus({ preventScroll: true });
      }
    }
  }

  function focused() {
    var instance = instances.find(function (i) { return i.id === focusedId && isVisible(i); });
    if (instance) return instance;
    return instances.find(function (i) { return isHere(i) && i.id === (dockState[scopeOf(i)] || {}).active; })
      || instances.filter(isVisible).pop() || null;
  }

  function closeFocused() {
    var instance = focused();
    if (instance) close(instance.id);
    return !!instance;
  }

  function toggleFloatFocused() {
    var instance = focused();
    if (!instance) return false;
    setMode(instance.id, instance.mode === 'float' ? 'dock' : 'float');
    return true;
  }

  function toggleMaxFocused() {
    var instance = focused();
    if (!instance) return false;
    setMode(instance.id, instance.mode === 'max' ? (instance.previousMode || 'dock') : 'max');
    return true;
  }

  function list() {
    return instances.filter(isHere).map(function (i) {
      return { id: i.id, kind: i.kind, title: i.title, subtitle: i.subtitle, mode: i.mode };
    });
  }

  if (typeof window !== 'undefined') {
    var resizeTimer = null;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(render, 80);
    });
    window.addEventListener('terminal-target-server', function () { render(); });
    window.addEventListener('hashchange', function () { setTimeout(render, 0); });
    if (sidebar()) {
      sidebar().onChange(onSidebarChange);
    if (sidebar().onReorder) sidebar().onReorder(onSidebarReorder);
      sidebar().onWindowChange(render);
      sidebar().onWindowsGone(forgetWindows);
    }
  }

  function mountEmbedded(kind, container, options) {
    options = options || {};
    var definition = kinds[kind];
    if (!definition || !container) return null;
    var serverId = options.serverId || currentServer();
    var params = Object.assign({}, options.params || {});
    var id = 'emb-' + kind + '-' + (nextId++);
    var api = {
      id: id,
      serverId: serverId,
      params: params,
      restored: false,
      url: function (path) { return window.Api ? Api.nodeUrl(serverId, path) : path; },
      setTitle: function (title) { if (typeof options.onTitle === 'function') options.onTitle(title || definition.title); },
      setSubtitle: function (subtitle) { if (typeof options.onSubtitle === 'function') options.onSubtitle(subtitle || ''); },
      setTooltip: function (tooltip) { if (typeof options.onTooltip === 'function') options.onTooltip(tooltip || ''); },
      setParams: function (next) {
        api.params = Object.assign({}, api.params, next || {});
        if (typeof options.onParams === 'function') options.onParams(api.params);
      },
      yieldToTwin: function () { return false; },
      setBusy: function () {},
      close: function () { if (typeof options.onClose === 'function') options.onClose(); },
      isVisible: function () { return Boolean(container && container.isConnected); },
      focus: function () { if (impl && typeof impl.focus === 'function') impl.focus(); },
    };
    var impl = null;
    try {
      impl = definition.create(api) || {};
    } catch (err) {
      impl = { el: el('div', 'blk-error', '无法打开：' + (err && err.message ? err.message : err)) };
    }
    if (impl.el) container.replaceChildren(impl.el);
    return {
      el: impl.el || null,
      update: function (nextParams) {
        api.params = Object.assign({}, api.params, nextParams || {});
        if (impl && typeof impl.update === 'function') impl.update(api.params);
      },
      refresh: function () { if (impl && typeof impl.refresh === 'function') impl.refresh(); },
      focus: function () { if (impl && typeof impl.focus === 'function') impl.focus(); },
      dispose: function () {
        if (impl && typeof impl.dispose === 'function') {
          try { impl.dispose(); } catch (_) {}
        }
        if (impl && impl.el && impl.el.remove) impl.el.remove();
      },
    };
  }

  function applyServerScope(serverId, windowKey, state) {
    var scope = windowKey || serverId;
    if (!scope) return;
    var prevRemote = applyingRemote;
    applyingRemote = true;
    try {
      restoredScopes[scope] = true;
      var items = state && Array.isArray(state.items) ? state.items : [];
      var activeKey = state && typeof state.activeKey === 'string' ? state.activeKey : null;
      var inScope = instances.filter(function (i) {
        return i.serverId === serverId && (windowKey ? i.windowKey === windowKey : !i.windowKey);
      });
      var wanted = {};
      items.forEach(function (item) {
        if (item && item.persistKey) wanted[item.persistKey] = item;
      });
      inScope.forEach(function (instance) {
        var pk = instance.key || instance.kind;
        if (!wanted[pk]) discard(instance);
      });
      var activeInstance = null;
      items.forEach(function (item) {
        if (!item || !kinds[item.kind]) return;
        var pk = item.persistKey || item.kind;
        var existing = instances.find(function (i) {
          return i.serverId === serverId
            && (windowKey ? i.windowKey === windowKey : !i.windowKey)
            && (i.key || i.kind) === pk;
        });
        if (existing) {
          existing.mode = item.mode === 'float' || item.mode === 'max' ? item.mode : 'dock';
          existing.unread = !!item.unread;
          existing.arrivalId = item.arrivalId || null;
          if (JSON.stringify(existing.params || {}) !== JSON.stringify(item.params || {})) {
            existing.params = Object.assign({}, item.params || {});
            existing.key = keyOf(existing.kind, existing.params);
            if (existing.impl && typeof existing.impl.update === 'function') existing.impl.update(existing.params);
          }
        } else {
          existing = create(item.kind, item.params || {}, {
            mode: item.mode === 'float' || item.mode === 'max' ? item.mode : 'dock',
            serverId: serverId,
            windowKey: windowKey || null,
            quiet: true,
            unread: !!item.unread,
            arrivalId: item.arrivalId || null,
          });
        }
        if (existing && activeKey === 'block:' + pk) activeInstance = existing;
      });
      dockState[scope] = { active: activeInstance ? activeInstance.id : null };
      persist(scope);
      render();
    } finally {
      applyingRemote = prevRemote;
    }
  }

  function reloadLocalScope(serverId, windowKey) {
    var scope = windowKey || serverId;
    var key = storageKey(scope);
    if (!key) return;
    var raw = null;
    try { raw = window.localStorage.getItem(key); } catch (_) { return; }
    var data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (_) { return; }
    var items = data && Array.isArray(data.blocks) ? data.blocks.map(function (b) {
      var pk = keyOf(b.kind, b.params || {}) || b.kind;
      return {
        type: 'block',
        kind: b.kind,
        persistKey: pk,
        params: b.params || {},
        mode: b.mode || 'dock',
        unread: !!b.unread,
        arrivalId: b.arrivalId || null,
      };
    }) : [];
    var activeItem = data && Number.isInteger(data.active) ? items[data.active] : null;
    applyServerScope(serverId, windowKey, {
      items: items,
      activeKey: activeItem ? 'block:' + activeItem.persistKey : null,
    });
  }

  function forgetServer(serverId) {
    if (!serverId) return;
    var prevRemote = applyingRemote;
    applyingRemote = true;
    try {
      instances.slice().forEach(function (instance) {
        if (instance.serverId === serverId) discard(instance);
      });
      Object.keys(restoredScopes).forEach(function (scope) {
        if (scope === serverId || scope.indexOf(serverId + '\u0000') === 0) delete restoredScopes[scope];
      });
      Object.keys(dockState).forEach(function (scope) {
        if (scope === serverId || scope.indexOf(serverId + '\u0000') === 0) delete dockState[scope];
      });
      try {
        var storage = window.localStorage;
        for (var i = storage.length - 1; i >= 0; i--) {
          var key = storage.key(i);
          if (!key) continue;
          if (key === STORAGE_PREFIX + encodeURIComponent(serverId)) {
            storage.removeItem(key);
            continue;
          }
          var prefix = key.indexOf(WINDOW_STORAGE_PREFIX) === 0 ? WINDOW_STORAGE_PREFIX
            : key.indexOf(VIEW_STORAGE_PREFIX) === 0 ? VIEW_STORAGE_PREFIX : null;
          if (!prefix) continue;
          try {
            if (decodeURIComponent(key.slice(prefix.length)).split('\u0000')[0] === serverId) {
              storage.removeItem(key);
            }
          } catch (_) {}
        }
      } catch (_) {}
      render();
    } finally {
      applyingRemote = prevRemote;
    }
  }

  return {
    register: register,
    open: open,
    openInWindow: openInWindow,
    mountEmbedded: mountEmbedded,
    close: close,
    activate: activate,
    setMode: setMode,
    render: render,
    list: list,
    closeFocused: closeFocused,
    toggleFloatFocused: toggleFloatFocused,
    toggleMaxFocused: toggleMaxFocused,
    applyServerScope: applyServerScope,
    reloadLocalScope: reloadLocalScope,
    forgetServer: forgetServer,
    _test: { clampGeom: clampGeom, keyOf: keyOf, instances: function () { return instances; } },
  };
})();

if (typeof window !== 'undefined') window.BlockHost = BlockHost;
