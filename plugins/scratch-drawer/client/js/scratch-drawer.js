/* global Api, Auth, AppShell, Blocks, CommandPalette, FitAddon, PanelSlots, ScratchDrawerSettings, ScratchLookupEngine, Store, Terminal, TerminalTarget, Unicode11Addon */

(function (global) {
  'use strict';

  if (global.ScratchDrawer) return;

  var OUTBOX_KEY = 'anymux_scratch_outbox_v1';
  var MAX_PREFILL_BYTES = 16 * 1024;
  var MAX_CLIP_BYTES = 32 * 1024;
  var MIN_HEIGHT = 200;
  var SHELL_MIN_HEIGHT = 240;
  var NOTE_DEBOUNCE_MS = 400;
  var DICT_DEBOUNCE_MS = 220;

  var TABS = [
    { id: 'scratchpad', label: '随手记' },
    { id: 'lookup', label: '智能速查' },
    { id: 'shell', label: '临时命令' },
    { id: 'clips', label: '片段 / 中转' },
  ];

  var VALID_TABS = new Set(TABS.map(function (t) { return t.id; }));
  var VALID_SCOPES = new Set(['window', 'global', 'prompts']);

  function defaultState() {
    return {
      version: 1,
      revision: 0,
      prefs: {
        activeTab: 'scratchpad',
        scope: 'window',
        height: 340,
        translucent: false,
        pinned: false,
        followCwd: true,
      },
      globalNote: { text: '', updatedAt: 0 },
      windowNotes: {},
      promptQueue: [],
      snippets: [],
      clipRing: [],
      recentWords: [],
    };
  }

  function emptyOutbox() {
    return {
      prefs: null,
      globalNote: null,
      windowNotes: {},
      recentWords: null,
      promptOps: [],
      snippetOps: [],
      clipOps: [],
    };
  }

  function clone(val) {
    return val === undefined ? undefined : JSON.parse(JSON.stringify(val));
  }

  function unwrapData(res) {
    if (res && typeof res === 'object' && !Array.isArray(res) && res.success === true && 'data' in res) {
      return res.data;
    }
    return res;
  }

  function utf8ByteLength(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str).length;
    }
    return unescape(encodeURIComponent(str)).length;
  }

  function isMacPlatform() {
    if (typeof navigator === 'undefined') return false;
    return /(Mac|iPhone|iPad|iPod)/i.test(navigator.platform || navigator.userAgent || '');
  }

  function storage() {
    try { return global.localStorage || null; } catch (_err) { return null; }
  }

  function readOutbox() {
    var ls = storage();
    if (!ls) return emptyOutbox();
    try {
      var raw = ls.getItem(OUTBOX_KEY);
      if (!raw) return emptyOutbox();
      var parsed = JSON.parse(raw);
      return Object.assign(emptyOutbox(), parsed && typeof parsed === 'object' ? parsed : {});
    } catch (_err) {
      return emptyOutbox();
    }
  }

  function hasPendingOutbox(box) {
    if (!box) return false;
    return Boolean(
      box.prefs
      || box.globalNote
      || (box.windowNotes && Object.keys(box.windowNotes).length > 0)
      || box.recentWords
      || (box.promptOps && box.promptOps.length > 0)
      || (box.snippetOps && box.snippetOps.length > 0)
      || (box.clipOps && box.clipOps.length > 0)
    );
  }

  function saveOutbox(box) {
    var ls = storage();
    if (!ls) return;
    try {
      if (hasPendingOutbox(box)) ls.setItem(OUTBOX_KEY, JSON.stringify(box));
      else ls.removeItem(OUTBOX_KEY);
    } catch (_err) { /* ignore quota/private mode */ }
  }

  function nodeUrl(serverId, path) {
    var sid = serverId || 'local';
    if (global.Api && typeof global.Api.nodeUrl === 'function') {
      return global.Api.nodeUrl(sid, path);
    }
    if (!sid || sid === 'local') return path;
    return '/n/' + encodeURIComponent(String(sid)) + path;
  }

  function wsBaseUrl(serverId, path) {
    var proto = global.location && global.location.protocol === 'https:' ? 'wss:' : 'ws:';
    var host = (global.location && global.location.host) || 'localhost';
    return proto + '//' + host + nodeUrl(serverId, path);
  }

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgIcon(doc, paths, viewBox) {
    var svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', viewBox || '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    paths.forEach(function (def) {
      var shape = doc.createElementNS('http://www.w3.org/2000/svg', def.tag);
      Object.keys(def.attrs).forEach(function (k) { shape.setAttribute(k, def.attrs[k]); });
      svg.appendChild(shape);
    });
    return svg;
  }

  function drawerTriggerSvg(doc) {
    return svgIcon(doc, [
      { tag: 'rect', attrs: { x: '3', y: '4', width: '18', height: '16', rx: '2' } },
      { tag: 'path', attrs: { d: 'M3 10h18M9 7h6' } },
    ]);
  }

  function notify(msg, isError) {
    if (global.Blocks && global.Blocks.ui && typeof global.Blocks.ui.toast === 'function') {
      global.Blocks.ui.toast(msg, { error: !!isError });
    } else if (global.AppShell && typeof global.AppShell.toast === 'function') {
      global.AppShell.toast(msg);
    }
  }

  function copyText(text) {
    var str = String(text || '');
    try {
      var handlers = global.webkit && global.webkit.messageHandlers;
      var nativeClip = handlers && (handlers.anymuxClipboard || handlers.tmuxPanelClipboard);
      if (nativeClip && typeof nativeClip.postMessage === 'function') {
        nativeClip.postMessage({ text: str });
        notify('已复制到剪贴板');
        return Promise.resolve(true);
      }
    } catch (_err) { /* fallback */ }

    if (global.navigator && global.navigator.clipboard && global.isSecureContext) {
      return global.navigator.clipboard.writeText(str).then(function () {
        notify('已复制到剪贴板');
        return true;
      }, function () {
        return execCommandCopy(str);
      });
    }
    return Promise.resolve(execCommandCopy(str));
  }

  function execCommandCopy(str) {
    var doc = global.document;
    if (!doc || !doc.body) return false;
    var ta = doc.createElement('textarea');
    ta.value = str;
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
    doc.body.appendChild(ta);
    ta.focus();
    ta.select();
    var ok = false;
    try { ok = doc.execCommand('copy'); } catch (_err) { ok = false; }
    ta.remove();
    if (ok) notify('已复制到剪贴板');
    return ok;
  }

  function windowNoteKey(serverId, instanceId, windowId) {
    return (serverId || 'local') + '::' + (instanceId || '') + '::' + (windowId || '');
  }

  function decodeBase64Bytes(b64) {
    var bin = global.atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function truncateUtf8Bytes(str, maxBytes) {
    var s = String(str || '');
    if (utf8ByteLength(s) <= maxBytes) return s;
    var lo = 0;
    var hi = s.length;
    while (lo < hi) {
      var mid = Math.ceil((lo + hi) / 2);
      if (utf8ByteLength(s.slice(0, mid)) <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    var out = s.slice(0, lo);
    if (out.length > 0) {
      var last = out.charCodeAt(out.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
    }
    return out;
  }

  var localIdCounter = 0;
  function makeClientId(prefix) {
    localIdCounter = (localIdCounter + 1) % 1000000;
    return prefix + '_' + Date.now().toString(36) + '_' + localIdCounter.toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function extractPlaceholders(text) {
    var vars = [];
    var seen = new Set();
    var re = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
    var m;
    while ((m = re.exec(String(text || '')))) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        vars.push(m[1]);
      }
    }
    return vars;
  }

  function substituteVariables(text, values) {
    return String(text || '').replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, function (full, name) {
      var val = values && Object.prototype.hasOwnProperty.call(values, name) ? values[name] : '';
      return val !== undefined && val !== null && val !== '' ? String(val) : full;
    });
  }

  var COMPACT_THRESHOLD = 540;
  var COMFORT_WIDTH = 520;
  var EXTREME_FLOOR_WIDTH = 500;
  var DEFAULT_MAX_WIDTH = 760;
  var WORKPLANE_MAX_WIDTH = 680;
  var DECK_MIN_REMAINING_HEIGHT = 260;

  var layoutRafId = null;
  var layoutResizeObserver = null;
  var layoutMutationObserver = null;
  var layoutObservedResize = typeof WeakSet === 'function' ? new WeakSet() : null;
  var layoutObservedMut = typeof WeakSet === 'function' ? new WeakSet() : null;
  var lastLayoutSig = '';
  var currentLayoutMetrics = {
    top: 44,
    bottomClearance: 24,
    maxHeight: null,
    stageKind: 'default',
    tier: 0,
    deckDetached: false,
  };

  function clampDrawerHeight(rawHeight) {
    var vh = Number(global.innerHeight) || 800;
    var defaultMaxH = Math.max(MIN_HEIGHT, Math.min(Math.round(vh * 0.68), vh - 88));
    var maxH = Number.isFinite(currentLayoutMetrics.maxHeight)
      ? Math.max(MIN_HEIGHT, Math.round(currentLayoutMetrics.maxHeight))
      : defaultMaxH;
    return Math.max(MIN_HEIGHT, Math.min(maxH, Math.round(Number(rawHeight) || 340)));
  }

  function readVisibleRect(node) {
    if (!node || !node.isConnected) return null;
    if (node.closest && node.closest('[hidden], .is-parked, [inert]')) return null;
    var rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
    if (!rect || !(rect.width > 0 && rect.height > 0)) return null;
    if (typeof global.getComputedStyle === 'function') {
      try {
        var st = global.getComputedStyle(node);
        if (st && (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse')) {
          return null;
        }
      } catch (_err) { /* ignore */ }
    }
    return rect;
  }

  function isMobileViewport(doc) {
    var vw = Number(global.innerWidth) || (doc && doc.documentElement && doc.documentElement.clientWidth) || 0;
    if (vw > 0 && vw < 768) return true;
    if (typeof global.matchMedia === 'function') {
      try {
        if (global.matchMedia('(max-width: 767px)').matches) return true;
        if (global.matchMedia('(pointer: coarse) and (max-height: 560px) and (max-width: 1023px)').matches) return true;
      } catch (_err) { /* ignore */ }
    }
    return false;
  }

  function findActiveWorkbench(doc, stageEl) {
    var scope = stageEl || doc;
    if (!scope || typeof scope.querySelectorAll !== 'function') return null;
    var list = scope.querySelectorAll('.wb-stage:not(.is-parked):not([hidden])');
    for (var i = 0; i < list.length; i += 1) {
      if (readVisibleRect(list[i])) return list[i];
    }
    return null;
  }

  function findRibbonColumnWidth(ribbonWrap, trackRect) {
    if (!ribbonWrap) return Math.round(trackRect.width * 0.68);
    var cols = ribbonWrap.querySelectorAll('.seam-ribbon-col:not(.seam-ribbon-add-col)');
    var target = null;
    for (var i = 0; i < cols.length; i += 1) {
      if (cols[i].querySelector && cols[i].querySelector('.seam-pane.is-active')) {
        target = cols[i];
        break;
      }
    }
    if (!target && cols.length) target = cols[0];
    var colW = 0;
    if (target) {
      var rect = readVisibleRect(target);
      colW = Number(target.offsetWidth) || (rect ? rect.width : 0);
    }
    if (!(colW > 0)) colW = Math.round(trackRect.width * 0.68);
    return Math.min(Math.round(trackRect.width), Math.round(colW));
  }

  function computeSpatialLayout(doc) {
    if (!doc) return { mode: 'fallback' };
    var vw = Number(global.innerWidth) || (doc.documentElement && doc.documentElement.clientWidth) || 0;
    var vh = Number(global.innerHeight) || (doc.documentElement && doc.documentElement.clientHeight) || 800;

    if (isMobileViewport(doc)) {
      return { mode: 'mobile', vw: vw, vh: vh };
    }

    var chromeEl = doc.querySelector('.workspace-chrome');
    var chromeRect = readVisibleRect(chromeEl);
    var chromeBottom = chromeRect ? Math.round(chromeRect.bottom) : 44;

    var maxDock = doc.querySelector('.fp-side-maximized');
    var maxDockRect = readVisibleRect(maxDock);
    if (maxDockRect && vw > 0) {
      var maxHeader = maxDock.querySelector('.fp-dock-tabs, .fp-header');
      var maxHeaderRect = readVisibleRect(maxHeader);
      var maxTop = maxHeaderRect ? Math.round(maxHeaderRect.bottom) : chromeBottom;
      var maxW = Math.min(DEFAULT_MAX_WIDTH, Math.max(300, Math.round(vw - 48)));
      var maxLeft = Math.round((vw - maxW) / 2);
      var maxDockH = Math.max(MIN_HEIGHT, Math.min(Math.round(vh * 0.68), vh - maxTop - 24));
      return {
        mode: 'desktop',
        stageKind: 'maximized',
        tier: 3,
        left: maxLeft,
        width: maxW,
        top: maxTop,
        maxHeight: maxDockH,
        bottomClearance: 24,
        compact: maxW < COMPACT_THRESHOLD,
        deckDetached: false,
        workplane: false,
        backdropTop: maxTop,
        scrimLeft: 0,
        scrimWidth: vw,
        triggerLeft: null,
      };
    }

    var stageEl = doc.querySelector('.ms-content');
    var stageRect = readVisibleRect(stageEl);
    if (!stageRect || !(vw > 0)) {
      return { mode: 'fallback' };
    }

    var appRoot = doc.querySelector('.ms-app');
    var isTerminalView = !appRoot || appRoot.classList.contains('mode-terminal');
    var focusRect = stageRect;
    var stageKind = isTerminalView ? 'tile' : 'page';
    var prefMax = DEFAULT_MAX_WIDTH;
    var padFocus = isTerminalView ? 24 : 32;
    var bottomClearance = 24;
    var drawerTop = chromeBottom;
    var deckDetached = false;
    var workplane = false;

    if (isTerminalView) {
      var wbRoot = findActiveWorkbench(doc, stageEl);
      if (wbRoot) {
        var wpEl = wbRoot.querySelector('.seam-workplane-viewport');
        var wpRect = readVisibleRect(wpEl);
        var cockpitEl = !wpRect ? wbRoot.querySelector('.seam-cockpit-stage') : null;
        var cockpitRect = !wpRect ? readVisibleRect(cockpitEl) : null;
        var deckEl = (!wpRect && !cockpitRect) ? wbRoot.querySelector('.seam-deck-stage') : null;
        var deckRect = (!wpRect && !cockpitRect) ? readVisibleRect(deckEl) : null;
        var ribbonWrap = (!wpRect && !cockpitRect && !deckRect) ? wbRoot.querySelector('.seam-ribbon-wrap') : null;
        var ribbonTrack = ribbonWrap ? ribbonWrap.querySelector('.seam-ribbon-track') : null;
        var ribbonTrackRect = readVisibleRect(ribbonTrack);

        if (wpRect) {
          stageKind = 'workplane';
          workplane = true;
          focusRect = wpRect;
          prefMax = WORKPLANE_MAX_WIDTH;
          padFocus = 56;
          var zoomRect = readVisibleRect(wpEl.querySelector('.seam-wp-zoom-controls'));
          bottomClearance = zoomRect ? Math.round(zoomRect.height + 24) : 54;
        } else if (cockpitRect) {
          stageKind = 'cockpit';
          focusRect = cockpitRect;
          padFocus = 24;
        } else if (deckRect) {
          stageKind = 'deck';
          focusRect = deckRect;
          padFocus = 24;
          var hasBackCards = Boolean(deckEl.querySelector('.seam-deck-back'));
          var deckFrontRect = readVisibleRect(deckEl.querySelector('.seam-deck-front'));
          if (hasBackCards && state.prefs.pinned && deckFrontRect) {
            var frontTop = Math.round(deckFrontRect.top);
            if (frontTop > chromeBottom + 12 && (vh - frontTop) >= DECK_MIN_REMAINING_HEIGHT) {
              drawerTop = frontTop;
              deckDetached = true;
            }
          }
        } else if (ribbonTrackRect) {
          stageKind = 'ribbon';
          var colW = findRibbonColumnWidth(ribbonWrap, ribbonTrackRect);
          var trackCenterX = ribbonTrackRect.left + ribbonTrackRect.width / 2;
          focusRect = {
            left: trackCenterX - colW / 2,
            width: colW,
            right: trackCenterX + colW / 2,
            top: ribbonTrackRect.top,
            bottom: ribbonTrackRect.bottom,
            height: ribbonTrackRect.height,
          };
          var miniRect = readVisibleRect(ribbonWrap.querySelector('.seam-ribbon-minimap'));
          bottomClearance = miniRect ? Math.round(miniRect.height + 20) : 48;
        }
      }
    }

    var focusCap = Math.max(0, Math.round(focusRect.width - padFocus));
    var stageCap = Math.max(0, Math.round(stageRect.width - 24));
    var drawerW;
    var drawerLeft;
    var tier;

    if (focusCap >= COMFORT_WIDTH) {
      tier = 1;
      drawerW = Math.min(prefMax, focusCap);
      drawerLeft = Math.round(focusRect.left + (focusRect.width - drawerW) / 2);
    } else if (stageCap >= COMFORT_WIDTH) {
      tier = 2;
      drawerW = Math.min(COMFORT_WIDTH, stageCap);
      var idealT2 = Math.round(focusRect.left + (focusRect.width - drawerW) / 2);
      var minT2 = Math.round(stageRect.left + 12);
      var maxT2 = Math.round(stageRect.left + stageRect.width - drawerW - 12);
      drawerLeft = Math.max(minT2, Math.min(maxT2, idealT2));
    } else {
      tier = 3;
      drawerW = Math.min(EXTREME_FLOOR_WIDTH, Math.max(280, Math.round(vw - 32)));
      var idealT3 = Math.round(stageRect.left + (stageRect.width - drawerW) / 2);
      drawerLeft = Math.max(16, Math.min(Math.round(vw - drawerW - 16), idealT3));
    }

    var maxH = Math.max(MIN_HEIGHT, Math.min(Math.round(vh * 0.68), Math.round(vh - drawerTop - bottomClearance)));

    var triggerLeft = null;
    if (chromeRect && chromeRect.width > 0) {
      var drawerCenterX = drawerLeft + drawerW / 2;
      var topbarEl = chromeEl.querySelector('.ms-topbar');
      var topbarRect = readVisibleRect(topbarEl);
      var minX = topbarRect ? (topbarRect.left - chromeRect.left + 32) : 32;
      var maxX = topbarRect ? (topbarRect.right - chromeRect.left - 32) : (chromeRect.width - 32);
      var actionsEl = doc.getElementById('ms-top-actions');
      var actionsRect = readVisibleRect(actionsEl);
      if (actionsRect && actionsRect.left > chromeRect.left + minX + 40) {
        maxX = Math.min(maxX, actionsRect.left - chromeRect.left - 28);
      }
      if (maxX >= minX) {
        triggerLeft = Math.round(Math.max(minX, Math.min(maxX, drawerCenterX - chromeRect.left)));
      }
    }

    var scrimLeft = tier === 3 ? 0 : Math.round(stageRect.left);
    var scrimWidth = tier === 3 ? vw : Math.round(stageRect.width);

    return {
      mode: 'desktop',
      stageKind: stageKind,
      tier: tier,
      left: drawerLeft,
      width: drawerW,
      top: drawerTop,
      maxHeight: maxH,
      bottomClearance: bottomClearance,
      compact: drawerW < COMPACT_THRESHOLD,
      deckDetached: deckDetached,
      workplane: workplane,
      backdropTop: chromeBottom,
      scrimLeft: scrimLeft,
      scrimWidth: scrimWidth,
      triggerLeft: triggerLeft,
    };
  }

  function observeLayoutNode(node, kind, options) {
    if (!node || node.nodeType !== 1) return;
    if (kind === 'resize' && layoutResizeObserver) {
      if (layoutObservedResize && layoutObservedResize.has(node)) return;
      if (layoutObservedResize) layoutObservedResize.add(node);
      try { layoutResizeObserver.observe(node); } catch (_err) { /* ignore */ }
    } else if (kind === 'mutation' && layoutMutationObserver) {
      if (layoutObservedMut && layoutObservedMut.has(node)) return;
      if (layoutObservedMut) layoutObservedMut.add(node);
      try { layoutMutationObserver.observe(node, options); } catch (_err) { /* ignore */ }
    }
  }

  function refreshLayoutObserverTargets(doc) {
    if (!doc) return;
    observeLayoutNode(doc.documentElement, 'mutation', { attributes: true, attributeFilter: ['style', 'class'] });
    observeLayoutNode(doc.body, 'mutation', { childList: true, attributes: true, attributeFilter: ['class', 'style'] });
    var appRoot = doc.querySelector('.ms-app');
    if (appRoot) {
      observeLayoutNode(appRoot, 'mutation', { attributes: true, attributeFilter: ['class', 'style'] });
    }
    var chromeEl = doc.querySelector('.workspace-chrome');
    if (chromeEl) observeLayoutNode(chromeEl, 'resize');
    var stageEl = doc.querySelector('.ms-content');
    if (stageEl) {
      observeLayoutNode(stageEl, 'resize');
      observeLayoutNode(stageEl, 'mutation', { childList: true });
    }
    var dockEl = doc.querySelector('.fp-dock');
    if (dockEl) {
      observeLayoutNode(dockEl, 'resize');
      observeLayoutNode(dockEl, 'mutation', { attributes: true, attributeFilter: ['class', 'style'] });
    }
    var wbRoot = findActiveWorkbench(doc, stageEl);
    if (wbRoot) {
      observeLayoutNode(wbRoot, 'resize');
      observeLayoutNode(wbRoot, 'mutation', { childList: true, attributes: true, attributeFilter: ['class', 'hidden'] });
      var treeHost = wbRoot.querySelector('.seam-tree-host');
      if (treeHost) {
        observeLayoutNode(treeHost, 'resize');
        observeLayoutNode(treeHost, 'mutation', { childList: true });
      }
      var cockpitLayout = wbRoot.querySelector('.seam-cockpit-layout, .seam-edge-stage');
      if (cockpitLayout) {
        observeLayoutNode(cockpitLayout, 'resize');
        observeLayoutNode(cockpitLayout, 'mutation', { childList: true, attributes: true, attributeFilter: ['class', 'style'] });
      }
      var stageNode = wbRoot.querySelector('.seam-cockpit-stage, .seam-deck-stage, .seam-ribbon-wrap, .seam-workplane-viewport');
      if (stageNode) {
        observeLayoutNode(stageNode, 'resize');
        observeLayoutNode(stageNode, 'mutation', { childList: true, attributes: true, attributeFilter: ['class', 'style'] });
      }
      var ribbonTrack = wbRoot.querySelector('.seam-ribbon-track');
      if (ribbonTrack) {
        observeLayoutNode(ribbonTrack, 'resize');
        observeLayoutNode(ribbonTrack, 'mutation', { childList: true });
      }
      var ribbonCol = wbRoot.querySelector('.seam-ribbon-col:not(.seam-ribbon-add-col)');
      if (ribbonCol) {
        observeLayoutNode(ribbonCol, 'resize');
        observeLayoutNode(ribbonCol, 'mutation', { attributes: true, attributeFilter: ['style', 'class'] });
      }
      var deckFront = wbRoot.querySelector('.seam-deck-front');
      if (deckFront) {
        observeLayoutNode(deckFront, 'mutation', { attributes: true, attributeFilter: ['style', 'class'] });
      }
    }
  }

  function syncDrawerLayout() {
    var doc = global.document;
    if (!doc || !drawerEl) return null;
    refreshLayoutObserverTargets(doc);
    var layout = computeSpatialLayout(doc);

    if (layout.mode !== 'desktop') {
      currentLayoutMetrics = {
        top: 44,
        bottomClearance: 24,
        maxHeight: null,
        stageKind: layout.mode,
        tier: 0,
        deckDetached: false,
      };
      var resetSig = layout.mode;
      if (resetSig !== lastLayoutSig) {
        lastLayoutSig = resetSig;
        drawerEl.classList.remove('is-positioned', 'is-compact', 'is-deck-detached', 'is-workplane');
        drawerEl.style.removeProperty('--sd-left');
        drawerEl.style.removeProperty('--sd-width');
        drawerEl.style.removeProperty('--sd-top');
        drawerEl.style.removeProperty('--sd-max-height');
        delete drawerEl.dataset.sdStageKind;
        delete drawerEl.dataset.sdTier;
        if (backdropEl) {
          backdropEl.style.removeProperty('--sd-backdrop-top');
          backdropEl.style.removeProperty('--sd-scrim-left');
          backdropEl.style.removeProperty('--sd-scrim-width');
        }
        if (edgeTriggerEl) {
          edgeTriggerEl.style.removeProperty('--sd-trigger-left');
        }
      }
      return layout;
    }

    currentLayoutMetrics = {
      top: layout.top,
      bottomClearance: layout.bottomClearance,
      maxHeight: layout.maxHeight,
      stageKind: layout.stageKind,
      tier: layout.tier,
      deckDetached: layout.deckDetached,
    };

    var sig = [
      layout.stageKind,
      layout.tier,
      layout.left,
      layout.width,
      layout.top,
      layout.maxHeight,
      layout.compact ? 1 : 0,
      layout.deckDetached ? 1 : 0,
      layout.workplane ? 1 : 0,
      layout.backdropTop,
      layout.scrimLeft,
      layout.scrimWidth,
      layout.triggerLeft == null ? 'n' : layout.triggerLeft,
    ].join('|');

    if (sig !== lastLayoutSig) {
      lastLayoutSig = sig;
      drawerEl.classList.add('is-positioned');
      drawerEl.classList.toggle('is-compact', Boolean(layout.compact));
      drawerEl.classList.toggle('is-deck-detached', Boolean(layout.deckDetached));
      drawerEl.classList.toggle('is-workplane', Boolean(layout.workplane));
      drawerEl.dataset.sdStageKind = layout.stageKind;
      drawerEl.dataset.sdTier = String(layout.tier);
      drawerEl.style.setProperty('--sd-left', layout.left + 'px');
      drawerEl.style.setProperty('--sd-width', layout.width + 'px');
      drawerEl.style.setProperty('--sd-top', layout.top + 'px');
      drawerEl.style.setProperty('--sd-max-height', layout.maxHeight + 'px');

      if (backdropEl) {
        backdropEl.style.setProperty('--sd-backdrop-top', layout.backdropTop + 'px');
        backdropEl.style.setProperty('--sd-scrim-left', layout.scrimLeft + 'px');
        backdropEl.style.setProperty('--sd-scrim-width', layout.scrimWidth + 'px');
      }

      if (edgeTriggerEl) {
        if (layout.triggerLeft !== null) {
          edgeTriggerEl.style.setProperty('--sd-trigger-left', layout.triggerLeft + 'px');
        } else {
          edgeTriggerEl.style.removeProperty('--sd-trigger-left');
        }
      }

      if (isOpenFlag) {
        var nextH = clampDrawerHeight(state.prefs.height || 340);
        if (state.prefs.activeTab === 'shell' && nextH < SHELL_MIN_HEIGHT) {
          nextH = clampDrawerHeight(SHELL_MIN_HEIGHT);
        }
        drawerEl.style.height = nextH + 'px';
        if (state.prefs.activeTab === 'shell') {
          fitShellTerminal();
        }
      }
    }
    return layout;
  }

  function scheduleLayoutSync() {
    if (!drawerEl) return;
    if (layoutRafId != null) return;
    if (typeof global.requestAnimationFrame === 'function') {
      layoutRafId = global.requestAnimationFrame(function () {
        layoutRafId = null;
        syncDrawerLayout();
      });
    } else {
      syncDrawerLayout();
    }
  }

  function bindLayoutObservers(doc) {
    if (!doc) return;
    if (!layoutResizeObserver && typeof global.ResizeObserver === 'function') {
      layoutResizeObserver = new global.ResizeObserver(function () {
        scheduleLayoutSync();
      });
    }
    if (!layoutMutationObserver && typeof global.MutationObserver === 'function') {
      layoutMutationObserver = new global.MutationObserver(function () {
        scheduleLayoutSync();
      });
    }
    refreshLayoutObserverTargets(doc);
  }

  // --- Controller State ------------------------------------------------------

  var state = defaultState();
  var outbox = readOutbox();
  var loadedOnce = false;
  var hasServerState = false;
  var explicitTab = false;
  var explicitScope = false;
  var autoGlobalFromNonTerminal = false;
  var loadPromise = null;
  var flushChain = Promise.resolve();
  var syncStatus = hasPendingOutbox(outbox) ? 'offline' : 'saved';
  var isOpenFlag = false;
  var lastOpenTransitionState = false;
  var drawerTransitionTimer = null;
  var drawerTransitionCleanup = null;
  var previousFocus = null;
  var noteSaveTimers = new Map();
  var promptSaveTimers = new Map();
  var dictDebounceTimer = null;
  var dictQuerySeq = 0;
  var lastDictResult = null;
  var lastLookupResult = null;
  var dirty = { windowKeys: new Set(), globalNote: false, promptIds: new Set() };
  var currentRenderedWindowKey = '';
  var renderedWindowKey = '';
  var renderedWindowCtx = null;
  var lastContextSig = '';
  var lastContextServerId = '';
  var snippetSearchQuery = '';
  var snippetFormOpen = false;
  var editingSnippetId = null;
  var snippetVarValues = Object.create(null);

  // Quick Shell runtime state
  var shellInfo = null;
  var shellServerId = null;
  var shellTerm = null;
  var shellFitAddon = null;
  var shellWs = null;
  var shellConnectSeq = 0;
  var shellConnecting = false;
  var shellConnectingServerId = null;
  var shellConnectPromise = null;
  var shellResizeAllowed = true;
  var pendingFocusShell = false;
  var lastBusyCommand = '';

  // DOM refs
  var backdropEl = null;
  var drawerEl = null;
  var edgeTriggerEl = null;
  var topbarTriggerEl = null;
  var mobileTriggerEl = null;
  var syncStatusEl = null;
  var tabButtons = {};
  var panelEls = {};
  var translucentBtn = null;
  var pinBtn = null;
  var resizerEl = null;
  var noteTextareaEl = null;
  var noteContextEl = null;
  var scopeButtons = {};
  var promptAddBoxEl = null;
  var promptNewInputEl = null;
  var promptListEl = null;
  var lookupInputEl = null;
  var recentWordsEl = null;
  var lookupResultEl = null;
  var shellFollowCwdBtn = null;
  var shellCwdEl = null;
  var shellBusyBannerEl = null;
  var shellBusyMsgEl = null;
  var shellDisconnectBannerEl = null;
  var shellDisconnectMsgEl = null;
  var shellNoticeEl = null;
  var shellTermEl = null;
  var snippetSearchEl = null;
  var snippetFormEl = null;
  var snippetListEl = null;
  var clipInputEl = null;
  var clipListEl = null;
  var topActionsObserver = null;

  // --- Context Resolution ----------------------------------------------------

  function resolveSyncContext() {
    var selected = global.Blocks && global.Blocks.ui && typeof global.Blocks.ui.selectedContext === 'function'
      ? global.Blocks.ui.selectedContext()
      : null;
    var storeState = global.Store && typeof global.Store.getState === 'function' ? global.Store.getState() : null;
    var route = storeState && storeState.route;
    var routeName = route && route.name;
    var params = (route && route.params) || {};
    var target = global.TerminalTarget;
    var nonTerminalRoute = Boolean(routeName && routeName !== 'terminal' && routeName !== 'workbench')
      || (Boolean(selected) && selected.onTerminal === false && routeName !== 'workbench');
    var serverId = (selected && selected.serverId)
      || (target && target.serverId)
      || params.serverId
      || (global.Api && typeof global.Api.activeServerId === 'function' && global.Api.activeServerId())
      || 'local';
    var workspace = global.AppShell && typeof global.AppShell.workspace === 'function'
      ? global.AppShell.workspace(serverId)
      : null;
    var server = global.AppShell && typeof global.AppShell.server === 'function'
      ? global.AppShell.server(serverId)
      : null;
    var sessionId = nonTerminalRoute
      ? ''
      : ((selected && selected.sessionId)
        || (routeName === 'terminal' ? params.sessionId : '')
        || (target && target.sessionId)
        || params.sessionId
        || '');
    var windowId = nonTerminalRoute
      ? ''
      : ((selected && selected.windowId)
        || (routeName === 'terminal' ? params.windowId : '')
        || (target && target.windowId)
        || params.windowId
        || '');
    var paneId = nonTerminalRoute
      ? ''
      : ((selected && selected.paneId)
        || (routeName === 'terminal' ? params.paneId : '')
        || (global.state && global.state.currentPane)
        || params.paneId
        || '');
    var instanceId = (selected && selected.instanceId) || (workspace && workspace.instanceId) || '';

    var sessionName = '';
    var windowName = '';
    var windowIndex = null;
    if (workspace && Array.isArray(workspace.sessions)) {
      for (var i = 0; i < workspace.sessions.length; i += 1) {
        var sess = workspace.sessions[i];
        if (!sess) continue;
        if (sessionId && sess.id !== sessionId) continue;
        var wins = sess.windows || [];
        for (var j = 0; j < wins.length; j += 1) {
          var win = wins[j];
          if (win && win.id === windowId) {
            sessionName = sess.name || '';
            windowName = win.name || '';
            windowIndex = win.index !== undefined ? win.index : null;
            if (!paneId && Array.isArray(win.panes) && win.panes.length) {
              var activePane = win.panes.find(function (p) { return p && p.active; }) || win.panes[0];
              paneId = activePane ? activePane.id : '';
            }
            break;
          }
        }
        if (windowName) break;
      }
    }

    return {
      serverId: serverId,
      serverName: (server && server.name) || serverId,
      instanceId: instanceId,
      sessionId: sessionId,
      windowId: windowId,
      paneId: paneId,
      sessionName: sessionName,
      windowName: windowName,
      windowIndex: windowIndex,
    };
  }

  function resolveFocusedContext() {
    var base = resolveSyncContext();
    if (global.Blocks && global.Blocks.ui && typeof global.Blocks.ui.focusedContext === 'function') {
      return Promise.resolve()
        .then(function () { return global.Blocks.ui.focusedContext(); })
        .then(function (ctx) {
          return Object.assign({}, base, ctx || {});
        }, function () {
          return base;
        });
    }
    return Promise.resolve(base);
  }

  function resolveWindowNoteEntry(ctx) {
    var notes = state.windowNotes || {};
    if (!ctx || !ctx.windowId) return null;
    var exactKey = windowNoteKey(ctx.serverId, ctx.instanceId, ctx.windowId);
    if (notes[exactKey]) return notes[exactKey];
    if (!ctx.sessionName || !ctx.windowName) return null;
    var best = null;
    Object.keys(notes).forEach(function (k) {
      var entry = notes[k];
      if (!entry || entry.serverId !== ctx.serverId) return;
      if (entry.sessionName !== ctx.sessionName || entry.windowName !== ctx.windowName) return;
      if (!best) {
        best = entry;
        return;
      }
      var sameIdx = ctx.windowIndex != null && entry.windowIndex != null && String(entry.windowIndex) === String(ctx.windowIndex);
      var bestSameIdx = ctx.windowIndex != null && best.windowIndex != null && String(best.windowIndex) === String(ctx.windowIndex);
      if (sameIdx && !bestSameIdx) best = entry;
      else if (sameIdx === bestSameIdx && (entry.updatedAt || 0) >= (best.updatedAt || 0)) best = entry;
    });
    return best;
  }

  // --- Sync & Outbox ---------------------------------------------------------

  function setSyncStatus(mode) {
    syncStatus = mode;
    if (!syncStatusEl) return;
    if (mode === 'saving') {
      syncStatusEl.textContent = '保存中…';
      syncStatusEl.dataset.tone = 'saving';
    } else if (mode === 'offline') {
      syncStatusEl.textContent = '离线暂存';
      syncStatusEl.dataset.tone = 'offline';
    } else {
      syncStatusEl.textContent = '已保存';
      syncStatusEl.dataset.tone = 'saved';
    }
  }

  function applyOptimisticPatch(patch) {
    if (!patch || typeof patch !== 'object') return;
    if (patch.prefs) {
      state.prefs = Object.assign({}, state.prefs, patch.prefs);
    }
    if (patch.globalNote && typeof patch.globalNote.text === 'string') {
      state.globalNote = { text: patch.globalNote.text, updatedAt: Date.now() };
    }
    if (patch.windowNote && patch.windowNote.windowId) {
      var wn = patch.windowNote;
      var k = windowNoteKey(wn.serverId || 'local', wn.instanceId || '', wn.windowId);
      state.windowNotes[k] = Object.assign({}, state.windowNotes[k] || {}, wn, { updatedAt: Date.now() });
    }
    if (Array.isArray(patch.recentWords)) {
      state.recentWords = patch.recentWords.slice(0, 12);
    }
    if (Array.isArray(patch.promptOps)) {
      applyLocalListOps(state.promptQueue, patch.promptOps, false);
    }
    if (Array.isArray(patch.snippetOps)) {
      applyLocalListOps(state.snippets, patch.snippetOps, false);
    }
    if (Array.isArray(patch.clipOps)) {
      applyLocalListOps(state.clipRing, patch.clipOps, true);
    }
  }

  function applyOutboxToState(targetState, box) {
    if (!box || !hasPendingOutbox(box)) return;
    if (box.prefs) {
      targetState.prefs = Object.assign({}, targetState.prefs, box.prefs);
    }
    if (box.globalNote && typeof box.globalNote.text === 'string') {
      targetState.globalNote = clone(box.globalNote);
    }
    if (box.windowNotes) {
      Object.keys(box.windowNotes).forEach(function (k) {
        var wn = box.windowNotes[k];
        if (wn && wn.windowId) {
          var key = windowNoteKey(wn.serverId || 'local', wn.instanceId || '', wn.windowId);
          targetState.windowNotes[key] = Object.assign({}, targetState.windowNotes[key] || {}, clone(wn));
        }
      });
    }
    if (Array.isArray(box.recentWords)) {
      targetState.recentWords = box.recentWords.slice(0, 12);
    }
    if (Array.isArray(box.promptOps) && box.promptOps.length) {
      applyLocalListOps(targetState.promptQueue, box.promptOps, false);
    }
    if (Array.isArray(box.snippetOps) && box.snippetOps.length) {
      applyLocalListOps(targetState.snippets, box.snippetOps, false);
    }
    if (Array.isArray(box.clipOps) && box.clipOps.length) {
      applyLocalListOps(targetState.clipRing, box.clipOps, true);
    }
  }

  function seedStateFromOutbox() {
    applyOutboxToState(state, outbox);
  }

  seedStateFromOutbox();

  function applyLocalListOps(list, ops, prependNew) {
    ops.forEach(function (op) {
      if (!op || !op.op) return;
      if (op.op === 'upsert' && op.item) {
        var idx = op.item.id ? list.findIndex(function (i) { return i.id === op.item.id; }) : -1;
        if (idx >= 0) {
          list[idx] = Object.assign({}, list[idx], op.item, { updatedAt: Date.now() });
        } else {
          var created = Object.assign({ createdAt: Date.now(), updatedAt: Date.now() }, op.item);
          if (prependNew) list.unshift(created);
          else list.push(created);
        }
      } else if ((op.op === 'delete' || op.op === 'remove') && op.id) {
        for (var i = list.length - 1; i >= 0; i -= 1) {
          if (list[i].id === op.id) list.splice(i, 1);
        }
      } else if (op.op === 'reorder' && Array.isArray(op.ids)) {
        var rank = new Map();
        op.ids.forEach(function (id, idx) { rank.set(id, idx); });
        list.sort(function (a, b) {
          var ra = rank.has(a.id) ? rank.get(a.id) : 999999;
          var rb = rank.has(b.id) ? rank.get(b.id) : 999999;
          return ra - rb;
        });
      }
    });
  }

  function enqueueIntoOutbox(patch) {
    if (patch.prefs) {
      outbox.prefs = Object.assign({}, outbox.prefs || {}, patch.prefs);
    }
    if (patch.globalNote) {
      outbox.globalNote = clone(patch.globalNote);
    }
    if (patch.windowNote && patch.windowNote.windowId) {
      var wn = patch.windowNote;
      var k = windowNoteKey(wn.serverId || 'local', wn.instanceId || '', wn.windowId);
      outbox.windowNotes[k] = clone(wn);
    }
    if (Array.isArray(patch.recentWords)) {
      outbox.recentWords = patch.recentWords.slice(0, 12);
    }
    if (Array.isArray(patch.promptOps)) {
      outbox.promptOps = outbox.promptOps.concat(clone(patch.promptOps));
    }
    if (Array.isArray(patch.snippetOps)) {
      outbox.snippetOps = outbox.snippetOps.concat(clone(patch.snippetOps));
    }
    if (Array.isArray(patch.clipOps)) {
      outbox.clipOps = outbox.clipOps.concat(clone(patch.clipOps));
    }
    saveOutbox(outbox);
  }

  function buildPayloadBatchFromOutbox() {
    var payloads = [];
    var windowKeys = Object.keys(outbox.windowNotes || {});
    var base = {};
    var hasBase = false;
    if (outbox.prefs) { base.prefs = clone(outbox.prefs); hasBase = true; }
    if (outbox.globalNote) { base.globalNote = clone(outbox.globalNote); hasBase = true; }
    if (outbox.recentWords) { base.recentWords = clone(outbox.recentWords); hasBase = true; }
    if (outbox.promptOps && outbox.promptOps.length) { base.promptOps = clone(outbox.promptOps); hasBase = true; }
    if (outbox.snippetOps && outbox.snippetOps.length) { base.snippetOps = clone(outbox.snippetOps); hasBase = true; }
    if (outbox.clipOps && outbox.clipOps.length) { base.clipOps = clone(outbox.clipOps); hasBase = true; }
    if (windowKeys.length > 0) {
      base.windowNote = clone(outbox.windowNotes[windowKeys[0]]);
      hasBase = true;
    }
    if (hasBase) payloads.push({ payload: base, firstWindowKey: windowKeys[0] || null });
    for (var i = 1; i < windowKeys.length; i += 1) {
      payloads.push({
        payload: { windowNote: clone(outbox.windowNotes[windowKeys[i]]) },
        firstWindowKey: windowKeys[i],
      });
    }
    return payloads;
  }

  function clearSentFromOutbox(batch) {
    var p = batch.payload;
    if (p.prefs && outbox.prefs && JSON.stringify(p.prefs) === JSON.stringify(outbox.prefs)) outbox.prefs = null;
    if (p.globalNote && outbox.globalNote && p.globalNote.text === outbox.globalNote.text) outbox.globalNote = null;
    if (p.recentWords && outbox.recentWords && JSON.stringify(p.recentWords) === JSON.stringify(outbox.recentWords)) outbox.recentWords = null;
    if (p.promptOps && outbox.promptOps.length >= p.promptOps.length) outbox.promptOps.splice(0, p.promptOps.length);
    if (p.snippetOps && outbox.snippetOps.length >= p.snippetOps.length) outbox.snippetOps.splice(0, p.snippetOps.length);
    if (p.clipOps && outbox.clipOps.length >= p.clipOps.length) outbox.clipOps.splice(0, p.clipOps.length);
    if (batch.firstWindowKey && outbox.windowNotes[batch.firstWindowKey] && p.windowNote
      && outbox.windowNotes[batch.firstWindowKey].text === p.windowNote.text) {
      delete outbox.windowNotes[batch.firstWindowKey];
    }
    saveOutbox(outbox);
  }

  function isNonRetryableClientError(err) {
    if (!err || typeof err.status !== 'number') return false;
    return err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 408 && err.status !== 429;
  }

  function applyRemoteStateSafely(remoteState) {
    if (!remoteState || typeof remoteState !== 'object') return;
    var isInitialHydration = !hasServerState;
    hasServerState = true;
    var activeEl = global.document ? global.document.activeElement : null;
    var noteFocused = Boolean(noteTextareaEl && activeEl === noteTextareaEl);
    var currentScope = state.prefs.scope;
    var hasTypedBeforeLoad = Boolean(noteTextareaEl && noteTextareaEl.value !== '');
    var protectFocusedNote = noteFocused && (!isInitialHydration || hasTypedBeforeLoad);

    var focusedCtx = (renderedWindowCtx && renderedWindowCtx.windowId) ? renderedWindowCtx : resolveSyncContext();
    var activeWinKey = focusedCtx.windowId
      ? windowNoteKey(focusedCtx.serverId, focusedCtx.instanceId, focusedCtx.windowId)
      : '';

    var prevWindowNotes = state.windowNotes || {};
    var prevGlobalNote = state.globalNote;
    var prevPromptQueue = state.promptQueue || [];
    var prevPrefs = state.prefs;

    var nextState = Object.assign(defaultState(), clone(remoteState));
    // Replay pending offline edits so GET/status refreshes never wipe queued outbox ops
    applyOutboxToState(nextState, outbox);

    // Overlay local unsaved note edits for only the dirty/focused key(s)
    if ((protectFocusedNote && currentScope === 'global') || dirty.globalNote) {
      nextState.globalNote = prevGlobalNote;
    }

    var keysToPreserve = new Set(dirty.windowKeys);
    if (protectFocusedNote && currentScope === 'window' && activeWinKey) {
      keysToPreserve.add(activeWinKey);
    }
    keysToPreserve.forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(prevWindowNotes, k)) {
        nextState.windowNotes[k] = prevWindowNotes[k];
      }
    });

    if (dirty.promptIds.size > 0) {
      var prevPromptById = new Map();
      prevPromptQueue.forEach(function (item) {
        if (item && item.id) prevPromptById.set(item.id, item);
      });
      nextState.promptQueue = (nextState.promptQueue || []).map(function (item) {
        if (item && item.id && dirty.promptIds.has(item.id) && prevPromptById.has(item.id)) {
          return Object.assign({}, item, { text: prevPromptById.get(item.id).text });
        }
        return item;
      });
    }

    if (isOpenFlag) {
      var preservedPrefs = {};
      if (!outbox.prefs || outbox.prefs.activeTab === undefined) {
        if (!isInitialHydration || explicitTab) preservedPrefs.activeTab = prevPrefs.activeTab;
      }
      if (!outbox.prefs || outbox.prefs.scope === undefined) {
        if (!isInitialHydration || explicitScope) preservedPrefs.scope = prevPrefs.scope;
      }
      nextState.prefs = Object.assign({}, nextState.prefs, preservedPrefs);
    }

    state = nextState;

    var activeNoteProtected = (state.prefs.scope === 'window' && Boolean(
      (protectFocusedNote && currentScope === 'window') || (activeWinKey && dirty.windowKeys.has(activeWinKey)),
    ))
      || (state.prefs.scope === 'global' && (protectFocusedNote || dirty.globalNote));
    renderFromState({ forceSyncNoteInput: Boolean(isInitialHydration && !activeNoteProtected) });
  }

  function flushOutbox() {
    flushChain = flushChain.then(function () {
      return flushOutboxStep();
    }, function () {
      return flushOutboxStep();
    });
    return flushChain;
  }

  async function flushOutboxStep() {
    if (!global.Api || typeof global.Api.put !== 'function') return null;
    if (!hasPendingOutbox(outbox)) {
      setSyncStatus('saved');
      return null;
    }
    setSyncStatus('saving');
    var droppedInvalid = false;
    try {
      while (hasPendingOutbox(outbox)) {
        var batches = buildPayloadBatchFromOutbox();
        if (!batches.length) break;
        var batch = batches[0];
        try {
          var res = unwrapData(await global.Api.put('/api/scratch-hub/state', batch.payload));
          clearSentFromOutbox(batch);
          if (res && typeof res.revision === 'number') {
            state.revision = Math.max(state.revision || 0, res.revision);
          }
          if (res && res.state && !hasPendingOutbox(outbox)) {
            applyRemoteStateSafely(res.state);
          }
        } catch (err) {
          if (isNonRetryableClientError(err)) {
            clearSentFromOutbox(batch);
            droppedInvalid = true;
            notify('部分离线修改校验失败，已跳过：' + ((err && err.message) || ('HTTP ' + err.status)), true);
            continue;
          }
          throw err;
        }
      }
      if (droppedInvalid) {
        await syncFromServer();
      }
      setSyncStatus(hasPendingOutbox(outbox) ? 'offline' : 'saved');
      return true;
    } catch (_err) {
      saveOutbox(outbox);
      setSyncStatus('offline');
      return false;
    }
  }

  function commitPatch(patch) {
    applyOptimisticPatch(patch);
    enqueueIntoOutbox(patch);
    renderFromState();
    return flushOutbox();
  }

  async function syncFromServer() {
    if (!global.Api || typeof global.Api.get !== 'function') return null;
    try {
      var remote = unwrapData(await global.Api.get('/api/scratch-hub/state'));
      if (remote && typeof remote === 'object') {
        loadedOnce = true;
        if (hasServerState && typeof remote.revision === 'number' && typeof state.revision === 'number'
          && remote.revision < state.revision) {
          return state;
        }
        applyRemoteStateSafely(remote);
        setSyncStatus(hasPendingOutbox(outbox) ? 'offline' : 'saved');
      }
      return remote;
    } catch (_err) {
      return null;
    }
  }

  function ensureLoaded() {
    if (loadedOnce) return Promise.resolve(state);
    if (loadPromise) return loadPromise;
    loadPromise = syncFromServer()
      .then(function () {
        if (hasPendingOutbox(outbox)) return flushOutbox();
        return state;
      })
      .finally(function () {
        loadPromise = null;
      });
    return loadPromise;
  }

  // --- Prefill & Capture -----------------------------------------------------

  async function prefillActivePane(rawText) {
    var text = String(rawText || '');
    if (!text.trim()) {
      notify('没有可填入的内容', true);
      return false;
    }
    if (utf8ByteLength(text) > MAX_PREFILL_BYTES) {
      notify('内容超过 16 KiB 上限，请缩短或分段填入', true);
      return false;
    }
    var ctx = await resolveFocusedContext();
    if (!ctx.paneId) {
      await copyText(text);
      notify('未定位到活动终端窗格，已复制到剪贴板', true);
      return false;
    }
    var body = { paneId: ctx.paneId, text: text };
    if (ctx.instanceId) body.serverInstance = ctx.instanceId;
    try {
      await global.Api.post(nodeUrl(ctx.serverId, '/api/agent-docs/prefill'), body);
      notify('已填入终端 ' + ctx.paneId + '（不会自动回车）');
      return true;
    } catch (err) {
      await copyText(text);
      var msg = (err && err.message) ? err.message : '填入失败';
      notify(msg + '（已复制到剪贴板兜底）', true);
      return false;
    }
  }

  function isNodeCapable(serverId) {
    var sid = serverId || 'local';
    if (global.PanelSlots && typeof global.PanelSlots.hasPlugin === 'function' && !global.PanelSlots.hasPlugin('scratch-drawer', sid)) {
      return { ok: false, reason: '该节点未启用 scratch-drawer 插件' };
    }
    var workspace = global.AppShell && typeof global.AppShell.workspace === 'function' ? global.AppShell.workspace(sid) : null;
    var health = global.AppShell && typeof global.AppShell.health === 'function' ? global.AppShell.health(sid) : null;
    if ((workspace && workspace.provider === 'ssh') || (health && health.node && health.node.installed === false)) {
      return {
        ok: false,
        reason: '当前主机为基础 SSH 模式（未安装 Node / tmux），不支持临时命令与抓窗格；随手记、速查与片段功能可正常使用。',
      };
    }
    return { ok: true };
  }

  function isShellSupported(serverId) {
    var base = isNodeCapable(serverId);
    if (!base.ok) return base;
    var health = global.AppShell && typeof global.AppShell.health === 'function' ? global.AppShell.health(serverId || 'local') : null;
    if (health && health.capabilities && health.capabilities.controlTerminal && health.capabilities.controlTerminal.available === false) {
      return {
        ok: false,
        reason: '当前服务器 tmux 版本不支持原生 pane-stream 快照，无法挂载临时终端。',
      };
    }
    return { ok: true };
  }

  async function capturePaneIntoScratchpad(lines) {
    var ctx = await resolveFocusedContext();
    var cap = isNodeCapable(ctx.serverId);
    if (!cap.ok) {
      notify(cap.reason, true);
      return;
    }
    if (!ctx.paneId) {
      notify('当前没有活动终端窗格', true);
      return;
    }
    try {
      var res = unwrapData(await global.Api.get(
        nodeUrl(ctx.serverId, '/api/scratch-drawer/pane-capture?paneId=' + encodeURIComponent(ctx.paneId) + '&lines=' + encodeURIComponent(lines || 20))
      ));
      var captured = (res && typeof res.text === 'string') ? res.text : '';
      if (!captured.trim()) {
        notify('窗格输出为空');
        return;
      }
      var quoted = captured.split('\n').map(function (line) { return '> ' + line; }).join('\n');
      appendTextToScratchpad(quoted);
      notify('已抓取近 ' + (lines || 20) + ' 行到随手记');
    } catch (err) {
      notify('抓窗格失败：' + ((err && err.message) || '请稍后重试'), true);
    }
  }

  function contextSignature(ctx) {
    if (!ctx) return '';
    return [ctx.serverId || 'local', ctx.windowId || '', ctx.sessionId || '', ctx.instanceId || ''].join('\u0000');
  }

  function flushPendingWindowNotes(exceptWinKey) {
    var pending = [];
    noteSaveTimers.forEach(function (entry, timerKey) {
      if (timerKey.indexOf('window::') !== 0) return;
      if (exceptWinKey && entry && entry.winKey === exceptWinKey) return;
      pending.push({ timerKey: timerKey, entry: entry });
    });
    pending.forEach(function (item) {
      if (item.entry && item.entry.timer) global.clearTimeout(item.entry.timer);
      noteSaveTimers.delete(item.timerKey);
      if (item.entry && typeof item.entry.flush === 'function') {
        item.entry.flush();
      }
    });
  }

  function handleRuntimeContextChange(forceShellServerCheck) {
    var nextCtx = resolveSyncContext();
    var nextSig = contextSignature(nextCtx);
    var sigChanged = nextSig !== lastContextSig;
    var prevServerId = lastContextServerId;
    if (!sigChanged && !forceShellServerCheck) return;

    lastContextSig = nextSig;
    lastContextServerId = nextCtx.serverId;

    var nextWinKey = nextCtx.windowId
      ? windowNoteKey(nextCtx.serverId, nextCtx.instanceId, nextCtx.windowId)
      : '';
    if (sigChanged) {
      flushPendingWindowNotes(nextWinKey);
    }

    if (!isOpenFlag) return;

    if (sigChanged) {
      renderScratchpadPanel();
    }
    if (state.prefs.activeTab === 'shell'
      && (forceShellServerCheck || nextCtx.serverId !== prevServerId || (shellServerId && nextCtx.serverId !== shellServerId))) {
      ensureShellConnected();
    }
  }

  function syncContextBaseline() {
    var ctx = resolveSyncContext();
    lastContextSig = contextSignature(ctx);
    lastContextServerId = ctx.serverId;
  }

  function ensureNoteScopeForAppend(ctx) {
    var targetScope = (ctx && ctx.windowId) ? 'window' : 'global';
    if (state.prefs.scope === 'prompts' || (state.prefs.scope === 'window' && targetScope === 'global')) {
      explicitScope = true;
      commitPatch({ prefs: { scope: targetScope } });
    }
    return state.prefs.scope;
  }

  function appendTextToScratchpad(addition) {
    var scope = state.prefs.scope;
    if (scope === 'prompts') {
      if (promptNewInputEl) {
        promptNewInputEl.value = promptNewInputEl.value ? (promptNewInputEl.value + '\n\n' + addition) : addition;
      }
      return;
    }
    var ctx = resolveSyncContext();
    if (scope === 'window' && !ctx.windowId) {
      scope = ensureNoteScopeForAppend(ctx);
    } else if (scope === 'window') {
      var targetWinKey = windowNoteKey(ctx.serverId, ctx.instanceId, ctx.windowId);
      if (renderedWindowKey !== targetWinKey) {
        flushPendingWindowNotes(targetWinKey);
        renderScratchpadPanel();
      }
    }
    var current = getActiveNoteText(ctx);
    var next = current ? (current + '\n\n' + addition) : addition;
    if (noteTextareaEl) {
      noteTextareaEl.disabled = false;
      noteTextareaEl.value = next;
      currentRenderedWindowKey = scope + '::' + windowNoteKey(ctx.serverId, ctx.instanceId, ctx.windowId);
    }
    scheduleSaveActiveNote(next, true, ctx);
  }

  // --- Scratchpad Tab --------------------------------------------------------

  function getActiveNoteText(optCtx) {
    if (state.prefs.scope === 'global') {
      return (state.globalNote && state.globalNote.text) || '';
    }
    var ctx = optCtx || ((renderedWindowCtx && renderedWindowCtx.windowId) ? renderedWindowCtx : resolveSyncContext());
    var entry = resolveWindowNoteEntry(ctx);
    return (entry && entry.text) || '';
  }

  function scheduleSaveActiveNote(text, immediate, explicitCtx) {
    var scope = state.prefs.scope;
    if (scope === 'global') {
      state.globalNote = { text: text, updatedAt: Date.now() };
      dirty.globalNote = true;
      var prevGlobalTimer = noteSaveTimers.get('global');
      if (prevGlobalTimer && prevGlobalTimer.timer) global.clearTimeout(prevGlobalTimer.timer);
      var runGlobal = function () {
        noteSaveTimers.delete('global');
        dirty.globalNote = false;
        commitPatch({ globalNote: { text: text } });
      };
      if (immediate) runGlobal();
      else {
        noteSaveTimers.set('global', {
          timer: global.setTimeout(runGlobal, NOTE_DEBOUNCE_MS),
          flush: runGlobal,
        });
      }
      return;
    }

    var ctx = (explicitCtx && explicitCtx.windowId)
      ? explicitCtx
      : ((renderedWindowCtx && renderedWindowCtx.windowId) ? renderedWindowCtx : resolveSyncContext());
    if (!ctx.windowId) return;
    var winKey = windowNoteKey(ctx.serverId, ctx.instanceId, ctx.windowId);
    var timerKey = 'window::' + winKey;
    var payload = {
      serverId: ctx.serverId,
      instanceId: ctx.instanceId,
      windowId: ctx.windowId,
      sessionName: ctx.sessionName,
      windowIndex: ctx.windowIndex,
      windowName: ctx.windowName,
      text: text,
    };
    state.windowNotes[winKey] = Object.assign({}, state.windowNotes[winKey] || {}, payload, { updatedAt: Date.now() });
    dirty.windowKeys.add(winKey);
    var prevWinTimer = noteSaveTimers.get(timerKey);
    if (prevWinTimer && prevWinTimer.timer) global.clearTimeout(prevWinTimer.timer);
    var runWindow = function () {
      noteSaveTimers.delete(timerKey);
      dirty.windowKeys.delete(winKey);
      commitPatch({ windowNote: payload });
    };
    if (immediate) runWindow();
    else {
      noteSaveTimers.set(timerKey, {
        timer: global.setTimeout(runWindow, NOTE_DEBOUNCE_MS),
        flush: runWindow,
        winKey: winKey,
      });
    }
  }

  function setScope(scope) {
    if (!VALID_SCOPES.has(scope)) return;
    explicitScope = true;
    autoGlobalFromNonTerminal = false;
    if (state.prefs.scope !== scope) {
      commitPatch({ prefs: { scope: scope } });
    } else {
      renderScratchpadPanel();
    }
  }

  function renderScratchpadPanel(opts) {
    if (!drawerEl) return;
    var scope = VALID_SCOPES.has(state.prefs.scope) ? state.prefs.scope : 'window';
    Object.keys(scopeButtons).forEach(function (key) {
      var active = key === scope;
      scopeButtons[key].classList.toggle('is-active', active);
      scopeButtons[key].setAttribute('aria-pressed', String(active));
    });

    var ctx = resolveSyncContext();
    var isPrompts = scope === 'prompts';
    if (noteTextareaEl) noteTextareaEl.hidden = isPrompts;
    if (promptAddBoxEl) promptAddBoxEl.hidden = !isPrompts;
    if (promptListEl) promptListEl.hidden = !isPrompts;

    if (noteContextEl) {
      if (scope === 'window') {
        noteContextEl.textContent = ctx.windowId
          ? [ctx.serverName, ctx.sessionName, ctx.windowName || ctx.windowId].filter(Boolean).join(' / ')
          : '未打开终端窗口（可切到全局暂存）';
      } else if (scope === 'global') {
        noteContextEl.textContent = '跨主机全局共享';
      } else {
        noteContextEl.textContent = (state.promptQueue || []).length + ' 条队列';
      }
    }

    if (!isPrompts && noteTextareaEl) {
      var noteScopeKey = windowNoteKey(ctx.serverId, ctx.instanceId, ctx.windowId);
      var winKey = scope + '::' + noteScopeKey;
      var isFocused = global.document && global.document.activeElement === noteTextareaEl;
      var isDirty = scope === 'window' ? dirty.windowKeys.has(noteScopeKey) : dirty.globalNote;
      noteTextareaEl.disabled = scope === 'window' && !ctx.windowId;
      if (scope !== 'window' || !ctx.windowId) {
        renderedWindowKey = '';
        renderedWindowCtx = null;
      }
      if (currentRenderedWindowKey !== winKey || (!isFocused && !isDirty) || (opts && opts.forceSyncNoteInput && !isDirty)) {
        noteTextareaEl.value = getActiveNoteText(ctx);
        currentRenderedWindowKey = winKey;
        if (scope === 'window' && ctx.windowId) {
          renderedWindowKey = noteScopeKey;
          renderedWindowCtx = {
            serverId: ctx.serverId,
            instanceId: ctx.instanceId,
            windowId: ctx.windowId,
            sessionName: ctx.sessionName,
            windowIndex: ctx.windowIndex,
            windowName: ctx.windowName,
          };
        }
      }
    } else {
      renderedWindowKey = '';
      renderedWindowCtx = null;
    }

    if (isPrompts) renderPromptQueue();
  }

  function cancelPromptSaveTimer(id) {
    var pending = promptSaveTimers.get(id);
    if (pending) {
      global.clearTimeout(pending.timer);
      promptSaveTimers.delete(id);
    }
    dirty.promptIds.delete(id);
  }

  function takePendingPromptText(id) {
    var pending = promptSaveTimers.get(id);
    if (!pending) return null;
    var text = pending.getText();
    cancelPromptSaveTimer(id);
    return text;
  }

  function drainAllPendingPromptUpserts() {
    var ops = [];
    promptSaveTimers.forEach(function (pending, id) {
      global.clearTimeout(pending.timer);
      dirty.promptIds.delete(id);
      if ((state.promptQueue || []).some(function (i) { return i && i.id === id; })) {
        ops.push({ op: 'upsert', item: { id: id, text: pending.getText() } });
      }
    });
    promptSaveTimers.clear();
    return ops;
  }

  function renderPromptQueue() {
    if (!promptListEl || !global.document) return;
    var doc = global.document;
    var activeEl = doc.activeElement;
    var activeRow = (activeEl && activeEl.closest) ? activeEl.closest('.sd-prompt-item') : null;
    var activeId = activeRow ? (activeRow.dataset.sdPromptId || null) : null;
    var activeIsTextarea = Boolean(activeEl && activeEl.classList && activeEl.classList.contains('sd-prompt-text'));
    if (activeIsTextarea && activeId && dirty.promptIds.has(activeId)) return;

    promptListEl.replaceChildren();
    var list = state.promptQueue || [];
    if (!list.length) {
      promptListEl.appendChild(el(doc, 'div', 'sd-empty', '暂无待发 Prompt，在上方起草并添加。'));
      return;
    }

    list.forEach(function (item, idx) {
      var card = el(doc, 'div', 'sd-prompt-item' + (item.sent ? ' is-sent' : ''));
      card.dataset.sdPromptId = item.id;

      var row = el(doc, 'div', 'sd-prompt-row');
      var cb = doc.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(item.sent);
      cb.setAttribute('aria-label', '标记已发送');

      var ta = el(doc, 'textarea', 'sd-textarea sd-prompt-text');
      ta.value = item.text || '';

      cb.addEventListener('change', function () {
        var pendingText = takePendingPromptText(item.id);
        var upsert = { id: item.id, sent: cb.checked };
        if (pendingText !== null) upsert.text = pendingText;
        commitPatch({ promptOps: [{ op: 'upsert', item: upsert }] });
      });

      ta.addEventListener('input', function () {
        cancelPromptSaveTimer(item.id);
        item.text = ta.value;
        dirty.promptIds.add(item.id);
        var timer = global.setTimeout(function () {
          promptSaveTimers.delete(item.id);
          dirty.promptIds.delete(item.id);
          var stillExists = (state.promptQueue || []).some(function (p) { return p && p.id === item.id; });
          if (!stillExists) return;
          commitPatch({ promptOps: [{ op: 'upsert', item: { id: item.id, text: ta.value } }] });
        }, NOTE_DEBOUNCE_MS);
        promptSaveTimers.set(item.id, { timer: timer, getText: function () { return ta.value; } });
      });
      row.append(cb, ta);

      var acts = el(doc, 'div', 'sd-prompt-actions');
      var fillBtn = el(doc, 'button', 'sd-btn is-sm is-primary', '填到终端');
      fillBtn.type = 'button';
      fillBtn.addEventListener('click', function () { prefillActivePane(ta.value); });

      var upBtn = el(doc, 'button', 'sd-btn is-sm', '↑');
      upBtn.type = 'button';
      upBtn.disabled = idx === 0;
      upBtn.setAttribute('aria-label', '上移');
      upBtn.addEventListener('click', function () { reorderPrompt(idx, -1); });

      var downBtn = el(doc, 'button', 'sd-btn is-sm', '↓');
      downBtn.type = 'button';
      downBtn.disabled = idx === list.length - 1;
      downBtn.setAttribute('aria-label', '下移');
      downBtn.addEventListener('click', function () { reorderPrompt(idx, 1); });

      var delBtn = el(doc, 'button', 'sd-btn is-sm is-danger', '删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', function () {
        cancelPromptSaveTimer(item.id);
        commitPatch({ promptOps: [{ op: 'delete', id: item.id }] });
      });

      acts.append(fillBtn, upBtn, downBtn, delBtn);
      card.append(row, acts);
      promptListEl.appendChild(card);
    });
  }

  function reorderPrompt(index, delta) {
    var list = (state.promptQueue || []).slice();
    var target = index + delta;
    if (target < 0 || target >= list.length) return;
    var ops = drainAllPendingPromptUpserts();
    var moved = list.splice(index, 1)[0];
    list.splice(target, 0, moved);
    ops.push({ op: 'reorder', ids: list.map(function (i) { return i.id; }) });
    commitPatch({ promptOps: ops });
  }

  // --- Lookup Tab ------------------------------------------------------------

  function computeNextRecentWords(clean) {
    return [clean].concat((state.recentWords || []).filter(function (w) {
      return String(w).toLowerCase() !== clean.toLowerCase();
    })).slice(0, 12);
  }

  async function recordRecentWord(word) {
    var clean = String(word || '').trim();
    if (!clean) return;
    if (!hasServerState || loadPromise) {
      try {
        await ensureLoaded();
      } catch (_err) {
        return;
      }
      if (!hasServerState) {
        var offlineNext = computeNextRecentWords(clean);
        if (JSON.stringify(offlineNext) !== JSON.stringify(state.recentWords || [])) {
          state.recentWords = offlineNext;
          renderRecentWords();
        }
        return;
      }
    }
    var next = computeNextRecentWords(clean);
    if (JSON.stringify(next) !== JSON.stringify(state.recentWords || [])) {
      commitPatch({ recentWords: next });
    }
  }

  function renderRecentWords() {
    if (!recentWordsEl || !global.document) return;
    var doc = global.document;
    recentWordsEl.replaceChildren();
    (state.recentWords || []).forEach(function (w) {
      var chip = el(doc, 'button', 'sd-word-chip', w);
      chip.type = 'button';
      chip.addEventListener('click', function () {
        openLookup(w);
      });
      recentWordsEl.appendChild(chip);
    });
  }

  function renderLookupResult() {
    if (!lookupResultEl || !global.document) return;
    var doc = global.document;
    lookupResultEl.replaceChildren();
    var res = lastLookupResult;
    if (!res || res.kind === 'empty') {
      lookupResultEl.appendChild(el(doc, 'div', 'sd-empty', '输入英文词、时间戳、JWT、JSON、chmod、进制、算式或 Base64/URL'));
      return;
    }

    if (res.kind === 'word' && lastDictResult) {
      lookupResultEl.appendChild(renderDictCard(doc, lastDictResult));
    }

    var card = el(doc, 'div', 'sd-card');
    var head = el(doc, 'div', 'sd-card-head');
    head.appendChild(el(doc, 'span', 'sd-badge', res.badge || 'INFO'));
    head.appendChild(el(doc, 'strong', '', res.title || '解析结果'));
    head.appendChild(el(doc, 'span', 'sd-toolbar-spacer'));
    if (res.copyText) {
      var copyBtn = el(doc, 'button', 'sd-btn is-sm', '复制');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', function () { copyText(res.copyText); });
      var fillBtn = el(doc, 'button', 'sd-btn is-sm', '填入终端');
      fillBtn.type = 'button';
      fillBtn.addEventListener('click', function () { prefillActivePane(res.copyText); });
      head.append(copyBtn, fillBtn);
    }
    card.appendChild(head);

    var kvList = el(doc, 'div', 'sd-kv-list');
    (res.rows || []).forEach(function (row) {
      var r = el(doc, 'div', 'sd-kv-row');
      r.appendChild(el(doc, 'span', 'sd-kv-label', row.label || ''));
      var valCls = 'sd-kv-val' + (row.mono ? ' is-mono' : '') + (row.tone ? ' tone-' + row.tone : '');
      r.appendChild(el(doc, 'span', valCls, row.value || ''));
      var rowCopy = el(doc, 'button', 'sd-btn is-sm', '复制');
      rowCopy.type = 'button';
      rowCopy.addEventListener('click', function () { copyText(row.value || ''); });
      r.appendChild(rowCopy);
      kvList.appendChild(r);
    });
    card.appendChild(kvList);
    lookupResultEl.appendChild(card);
  }

  function renderDictCard(doc, dictState) {
    var card = el(doc, 'div', 'sd-card');
    var head = el(doc, 'div', 'sd-card-head');
    var tierLabel = dictState.loading
      ? '词典查询中…'
      : dictState.source === 'glossary'
        ? '内置词库'
        : dictState.source === 'macos'
          ? 'macOS 本机词典'
          : dictState.source === 'remote'
            ? '在线词典'
            : '词典未命中';
    head.appendChild(el(doc, 'span', 'sd-badge', tierLabel));
    head.appendChild(el(doc, 'strong', '', dictState.word || ''));
    card.appendChild(head);

    if (dictState.loading) {
      card.appendChild(el(doc, 'div', 'sd-meta-chip', '正在查词…'));
      return card;
    }

    if (dictState.found) {
      var meta = el(doc, 'div', 'sd-dict-meta');
      meta.appendChild(el(doc, 'span', 'sd-dict-word', dictState.word || ''));
      if (dictState.phonetic) meta.appendChild(el(doc, 'span', 'sd-dict-phonetic', dictState.phonetic));
      if (dictState.pos) meta.appendChild(el(doc, 'span', 'sd-dict-pos', dictState.pos));
      card.appendChild(meta);
      if (dictState.meaningZh) card.appendChild(el(doc, 'div', '', dictState.meaningZh));
      if (dictState.meaningEn) card.appendChild(el(doc, 'div', '', dictState.meaningEn));
      if (dictState.example) card.appendChild(el(doc, 'blockquote', 'sd-dict-example', dictState.example));
    } else {
      card.appendChild(el(doc, 'div', 'sd-kv-val', dictState.error || '未找到匹配词条，可在右上角「词典设置」配置在线兜底接口。'));
    }
    return card;
  }

  function executeDictLookup(query) {
    if (!global.Api || typeof global.Api.get !== 'function') return Promise.resolve(null);
    var seq = ++dictQuerySeq;
    lastDictResult = { word: query, loading: true };
    renderLookupResult();
    return global.Api.get('/api/scratch-hub/dict?q=' + encodeURIComponent(query))
      .then(function (raw) {
        if (seq !== dictQuerySeq) return null;
        var res = unwrapData(raw) || { word: query, found: false, source: 'none' };
        lastDictResult = res;
        renderLookupResult();
        if (res.found) recordRecentWord(res.word || query);
        return res;
      })
      .catch(function (err) {
        if (seq !== dictQuerySeq) return null;
        lastDictResult = { word: query, found: false, source: 'none', error: (err && err.message) || '查词请求失败' };
        renderLookupResult();
        return null;
      });
  }

  function handleLookupInput(immediateDict) {
    if (!lookupInputEl) return;
    var raw = lookupInputEl.value;
    global.clearTimeout(dictDebounceTimer);
    dictDebounceTimer = null;

    if (global.ScratchLookupEngine && typeof global.ScratchLookupEngine.analyze === 'function') {
      lastLookupResult = global.ScratchLookupEngine.analyze(raw);
    } else {
      lastLookupResult = { kind: 'empty', rows: [], shouldQueryDict: false };
    }

    if (!lastLookupResult.shouldQueryDict) {
      dictQuerySeq += 1;
      lastDictResult = null;
      renderLookupResult();
      return;
    }

    var q = lastLookupResult.dictQuery;
    if (immediateDict) {
      executeDictLookup(q);
    } else {
      lastDictResult = null;
      renderLookupResult();
      dictDebounceTimer = global.setTimeout(function () {
        dictDebounceTimer = null;
        executeDictLookup(q);
      }, DICT_DEBOUNCE_MS);
    }
  }

  // --- Quick Shell Tab -------------------------------------------------------

  function showShellDisconnectBanner(message) {
    if (shellDisconnectMsgEl) shellDisconnectMsgEl.textContent = message || '临时终端连接已断开';
    if (shellDisconnectBannerEl) shellDisconnectBannerEl.hidden = false;
  }

  function hideShellDisconnectBanner() {
    if (shellDisconnectBannerEl) shellDisconnectBannerEl.hidden = true;
  }

  function disposeShellTransport() {
    shellConnectSeq += 1;
    if (shellWs) {
      try {
        shellWs.onopen = null;
        shellWs.onmessage = null;
        shellWs.onclose = null;
        shellWs.onerror = null;
        shellWs.close();
      } catch (_err) { /* ignore */ }
      shellWs = null;
    }
    if (shellTerm) {
      try { shellTerm.dispose(); } catch (_err) { /* ignore */ }
      shellTerm = null;
    }
    shellFitAddon = null;
    if (shellTermEl) shellTermEl.replaceChildren();
  }

  function disposeShellClient() {
    disposeShellTransport();
    shellInfo = null;
    shellServerId = null;
    shellConnecting = false;
    shellConnectingServerId = null;
    shellConnectPromise = null;
    hideShellDisconnectBanner();
  }

  function showShellUnsupported(message) {
    hideShellDisconnectBanner();
    if (shellNoticeEl) {
      shellNoticeEl.textContent = message;
      shellNoticeEl.hidden = false;
    }
    if (shellTermEl) shellTermEl.hidden = true;
  }

  function hideShellUnsupported() {
    if (shellNoticeEl) shellNoticeEl.hidden = true;
    if (shellTermEl) shellTermEl.hidden = false;
  }

  function showShellBusyBanner(message, cmd) {
    lastBusyCommand = cmd || '';
    if (shellBusyMsgEl) shellBusyMsgEl.textContent = message || '临时终端正忙或处于复制模式，未自动发送回车。';
    if (shellBusyBannerEl) shellBusyBannerEl.hidden = false;
  }

  function hideShellBusyBanner() {
    if (shellBusyBannerEl) shellBusyBannerEl.hidden = true;
  }

  function fitShellTerminal() {
    if (!shellFitAddon || !shellTerm) return;
    try { shellFitAddon.fit(); } catch (_err) { /* ignore */ }
    if (shellResizeAllowed && shellWs && shellWs.readyState === WebSocket.OPEN && shellTerm.cols && shellTerm.rows) {
      shellWs.send(JSON.stringify({ type: 'resize', cols: shellTerm.cols, rows: shellTerm.rows }));
    }
  }

  function connectShellSocket(serverId, info) {
    if (!info || !info.paneId) {
      disposeShellClient();
      showShellUnsupported('无法获取临时终端窗格标识，请点击「重置终端」重试。');
      return;
    }
    if (!shellTermEl || typeof global.Terminal !== 'function' || typeof global.WebSocket !== 'function') return;

    disposeShellTransport();
    hideShellDisconnectBanner();
    var mySeq = ++shellConnectSeq;
    var outputDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { fatal: false }) : null;

    var term = new global.Terminal({
      theme: (global.Theme && typeof global.Theme.getTerminalTheme === 'function') ? global.Theme.getTerminalTheme() : undefined,
      fontFamily: "'Anymux Mono', 'JetBrains Mono', monospace",
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: true,
      scrollback: 2000,
      allowProposedApi: true,
    });
    var fitAddon = (global.FitAddon && global.FitAddon.FitAddon) ? new global.FitAddon.FitAddon() : null;
    if (fitAddon) term.loadAddon(fitAddon);
    if (global.Unicode11Addon && global.Unicode11Addon.Unicode11Addon) {
      try {
        term.loadAddon(new global.Unicode11Addon.Unicode11Addon());
        if (term.unicode) term.unicode.activeVersion = '11';
      } catch (_err) { /* fallback */ }
    }
    term.open(shellTermEl);
    if (fitAddon) {
      try { fitAddon.fit(); } catch (_err) { /* ignore */ }
    }

    var wsPath = '/ws/pane-stream/' + encodeURIComponent(info.paneId)
      + '?protocol=1'
      + '&instanceId=' + encodeURIComponent(info.instanceId || '')
      + '&sessionId=' + encodeURIComponent(info.sessionId || '')
      + '&windowId=' + encodeURIComponent(info.windowId || '');
    var tokenParam = (global.Auth && typeof global.Auth.wsTokenParam === 'function') ? global.Auth.wsTokenParam() : '';
    if (tokenParam) wsPath += '&' + tokenParam;

    var ws = new global.WebSocket(wsBaseUrl(serverId, wsPath));
    shellTerm = term;
    shellFitAddon = fitAddon;
    shellWs = ws;
    shellResizeAllowed = true;

    if (isOpenFlag && state.prefs.activeTab === 'shell' && pendingFocusShell) {
      pendingFocusShell = false;
      if (typeof term.focus === 'function') term.focus();
    }

    term.onData(function (data) {
      if (shellWs === ws && shellConnectSeq === mySeq && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data: data }));
      }
    });

    function isCurrentSocket() {
      return shellWs === ws && shellConnectSeq === mySeq;
    }

    var disconnectHandled = false;
    function handleSocketDrop(message) {
      if (!isCurrentSocket() || disconnectHandled) return;
      disconnectHandled = true;
      shellWs = null;
      if (isOpenFlag && state.prefs.activeTab === 'shell') {
        showShellDisconnectBanner(message || '临时终端连接已断开');
      }
    }

    ws.onopen = function () {
      if (!isCurrentSocket()) return;
      hideShellDisconnectBanner();
      if (isOpenFlag && state.prefs.activeTab === 'shell') {
        ws.send(JSON.stringify({ type: 'visibility', visible: true }));
        fitShellTerminal();
      } else {
        ws.send(JSON.stringify({ type: 'visibility', visible: false }));
      }
    };

    ws.onerror = function () {
      handleSocketDrop('临时终端连接异常断开，可点击重新连接');
    };

    ws.onclose = function (event) {
      var code = event && event.code;
      var msg = (code && code !== 1000) ? ('临时终端连接已断开（' + code + '）') : '临时终端连接已断开';
      handleSocketDrop(msg);
    };

    ws.onmessage = function (event) {
      if (!isCurrentSocket()) return;
      var msg;
      try { msg = JSON.parse(event.data); } catch (_err) { return; }
      if (!msg) return;
      if (msg.type === 'ready') {
        shellResizeAllowed = msg.resizeAllowed !== false;
        fitShellTerminal();
      } else if (msg.type === 'snapshot') {
        outputDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { fatal: false }) : null;
        var snapText = '';
        if (msg.encoding === 'base64' && msg.data) {
          var bytes = decodeBase64Bytes(msg.data);
          var hasRis = bytes.length >= 2 && bytes[0] === 0x1b && bytes[1] === 0x63;
          if (!hasRis && typeof term.reset === 'function') term.reset();
          var snapDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { fatal: false }) : null;
          snapText = snapDecoder ? snapDecoder.decode(bytes) : '';
        } else {
          if (typeof term.reset === 'function') term.reset();
          snapText = String(msg.data || '');
        }
        if (snapText) term.write(snapText);
      } else if (msg.type === 'output') {
        var outText = '';
        if (msg.encoding === 'base64' && msg.data) {
          var outBytes = decodeBase64Bytes(msg.data);
          outText = outputDecoder ? outputDecoder.decode(outBytes, { stream: true }) : '';
        } else {
          outText = String(msg.data || '');
        }
        if (outText) term.write(outText);
      } else if (msg.type === 'error') {
        if (msg.code === 'UNSUPPORTED') {
          disposeShellClient();
          showShellUnsupported(msg.message || '当前服务器不支持临时命令终端。');
        } else {
          notify(msg.message || '临时终端连接异常', true);
        }
      } else if (msg.type === 'exit') {
        notify('临时终端已退出，可点击「重置终端」重建');
      }
    };
  }

  async function ensureShellConnected() {
    var ctx = resolveSyncContext();
    var sid = ctx.serverId || 'local';
    var support = isShellSupported(sid);
    if (!support.ok) {
      disposeShellClient();
      showShellUnsupported(support.reason);
      return null;
    }
    hideShellUnsupported();
    hideShellDisconnectBanner();

    if (shellServerId === sid && shellInfo && shellWs && (shellWs.readyState === WebSocket.OPEN || shellWs.readyState === WebSocket.CONNECTING)) {
      if (shellWs.readyState === WebSocket.OPEN) {
        shellWs.send(JSON.stringify({ type: 'visibility', visible: true }));
      }
      fitShellTerminal();
      if (isOpenFlag && state.prefs.activeTab === 'shell' && pendingFocusShell && shellTerm && typeof shellTerm.focus === 'function') {
        pendingFocusShell = false;
        shellTerm.focus();
      }
      return shellInfo;
    }

    if (shellConnecting && shellConnectingServerId === sid && shellConnectPromise) {
      return shellConnectPromise;
    }

    if ((shellServerId && shellServerId !== sid) || (shellConnecting && shellConnectingServerId !== sid)) {
      disposeShellClient();
    } else {
      disposeShellTransport();
    }

    var reqSeq = shellConnectSeq;
    shellConnecting = true;
    shellConnectingServerId = sid;
    var activePromise = (async function () {
      try {
        var body = (state.prefs.followCwd && ctx.paneId) ? { cwdPaneId: ctx.paneId } : {};
        var info = unwrapData(await global.Api.post(nodeUrl(sid, '/api/scratch-drawer/shell'), body));
        if (reqSeq !== shellConnectSeq) return null;
        if (resolveSyncContext().serverId !== sid) return null;
        if (!info || !info.paneId) {
          showShellUnsupported('无法获取临时终端窗格标识，请点击「重置终端」重试。');
          return null;
        }
        shellInfo = info;
        shellServerId = sid;
        if (shellCwdEl) shellCwdEl.textContent = info.cwd || '~';
        connectShellSocket(sid, info);
        return info;
      } catch (err) {
        if (reqSeq !== shellConnectSeq) return null;
        if (err && (err.status === 404 || err.status === 501 || err.code === 'UNSUPPORTED')) {
          showShellUnsupported('当前服务器未启用或不支持临时命令终端。');
        } else {
          showShellUnsupported('无法打开临时终端：' + ((err && err.message) || '请稍后重试'));
        }
        return null;
      } finally {
        if (shellConnectPromise === activePromise) {
          shellConnecting = false;
          shellConnectingServerId = null;
          shellConnectPromise = null;
        }
      }
    })();
    shellConnectPromise = activePromise;
    return activePromise;
  }

  async function syncShellCwd() {
    var ctx = await resolveFocusedContext();
    if (!ctx.paneId) {
      notify('当前没有可同步目录的活动窗格', true);
      return;
    }
    try {
      var res = unwrapData(await global.Api.post(nodeUrl(ctx.serverId, '/api/scratch-drawer/shell/cwd'), {
        targetPaneId: ctx.paneId,
      }));
      if (res && res.cwd && shellCwdEl) shellCwdEl.textContent = res.cwd;
      if (res && res.synced) notify('已同步工作目录：' + (res.cwd || ''));
      else notify('临时终端正忙，未切换目录', true);
    } catch (err) {
      notify('同步目录失败：' + ((err && err.message) || '请稍后重试'), true);
    }
  }

  async function resetShell() {
    var ctx = await resolveFocusedContext();
    var support = isShellSupported(ctx.serverId);
    if (!support.ok) {
      showShellUnsupported(support.reason);
      return null;
    }
    hideShellBusyBanner();
    disposeShellClient();
    var reqSeq = shellConnectSeq;
    try {
      var body = (state.prefs.followCwd && ctx.paneId) ? { cwdPaneId: ctx.paneId } : {};
      var info = unwrapData(await global.Api.post(nodeUrl(ctx.serverId, '/api/scratch-drawer/shell/reset'), body));
      if (reqSeq !== shellConnectSeq) return null;
      if (!info || !info.paneId) {
        showShellUnsupported('无法获取临时终端窗格标识，请点击「重置终端」重试。');
        return null;
      }
      shellInfo = info;
      shellServerId = ctx.serverId;
      if (shellCwdEl) shellCwdEl.textContent = info.cwd || '~';
      connectShellSocket(ctx.serverId, info);
      notify('临时终端已重置');
      return info;
    } catch (err) {
      if (reqSeq !== shellConnectSeq) return null;
      notify('重置终端失败：' + ((err && err.message) || '请稍后重试'), true);
      return null;
    }
  }

  async function captureShellToScratchpad() {
    if (!shellInfo || !shellInfo.paneId) {
      notify('临时终端尚未启动', true);
      return;
    }
    var sid = shellServerId || resolveSyncContext().serverId;
    try {
      var res = unwrapData(await global.Api.get(
        nodeUrl(sid, '/api/scratch-drawer/pane-capture?paneId=' + encodeURIComponent(shellInfo.paneId) + '&lines=40')
      ));
      var txt = (res && typeof res.text === 'string') ? res.text : '';
      if (!txt.trim()) {
        notify('临时终端输出为空');
        return;
      }
      ensureNoteScopeForAppend(resolveSyncContext());
      appendTextToScratchpad('```sh\n' + txt + '\n```');
      notify('已转存近 40 行输出到随手记');
    } catch (err) {
      notify('捕获输出失败：' + ((err && err.message) || '请稍后重试'), true);
    }
  }

  async function runCommand(rawCmd) {
    var cmd = String(rawCmd || '').trim();
    if (!cmd) return false;
    await open('shell');
    var ctx = await resolveFocusedContext();
    var support = isShellSupported(ctx.serverId);
    if (!support.ok) {
      showShellUnsupported(support.reason);
      notify(support.reason, true);
      return false;
    }
    hideShellBusyBanner();
    try {
      var res = unwrapData(await global.Api.post(nodeUrl(ctx.serverId, '/api/scratch-drawer/shell/run'), {
        command: cmd,
        cwdPaneId: ctx.paneId || undefined,
        followCwd: Boolean(state.prefs.followCwd),
      }));
      if (res && res.cwd && shellCwdEl) shellCwdEl.textContent = res.cwd;
      return true;
    } catch (err) {
      if (err && (err.status === 409 || err.code === 'SCRATCH_SHELL_BUSY' || err.code === 'TERMINAL_BUSY')) {
        var msg = '临时终端正忙或处于复制模式，未自动发送回车';
        showShellBusyBanner(msg, cmd);
        notify(msg, true);
        return false;
      }
      notify('运行失败：' + ((err && err.message) || '请稍后重试'), true);
      return false;
    }
  }

  // --- Snippets & Clip Ring Tab ----------------------------------------------

  function renderSnippets() {
    if (!snippetListEl || !global.document) return;
    var doc = global.document;
    snippetListEl.replaceChildren();
    var q = snippetSearchQuery.trim().toLowerCase();
    var list = (state.snippets || []).slice().filter(function (s) {
      if (!q) return true;
      var hay = [s.title || '', s.text || '', (s.tags || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });
    list.sort(function (a, b) {
      return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
        || (Number(b.useCount || 0) - Number(a.useCount || 0))
        || (Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    });

    if (!list.length) {
      snippetListEl.appendChild(el(doc, 'div', 'sd-empty', q ? '没有匹配的片段' : '暂无片段'));
      return;
    }

    list.forEach(function (item) {
      var card = el(doc, 'div', 'sd-item-card');
      card.dataset.sdSnippetId = item.id;

      var head = el(doc, 'div', 'sd-item-head');
      head.appendChild(el(doc, 'span', 'sd-item-title', item.title || '未命名片段'));
      (item.tags || []).forEach(function (tag) {
        head.appendChild(el(doc, 'span', 'sd-badge', tag));
      });
      head.appendChild(el(doc, 'span', 'sd-toolbar-spacer'));
      if (item.pinned) head.appendChild(el(doc, 'span', 'sd-meta-chip', '置顶'));
      card.appendChild(head);

      var codeEl = el(doc, 'pre', 'sd-item-code');
      var vars = extractPlaceholders(item.text);
      var varMap = snippetVarValues[item.id] || (snippetVarValues[item.id] = Object.create(null));
      var refreshCodePreview = function () {
        codeEl.textContent = vars.length ? substituteVariables(item.text, varMap) : (item.text || '');
      };
      refreshCodePreview();
      card.appendChild(codeEl);

      if (vars.length) {
        var varRow = el(doc, 'div', 'sd-var-row');
        vars.forEach(function (vName) {
          var field = el(doc, 'label', 'sd-var-field');
          field.appendChild(doc.createTextNode(vName + '='));
          var inp = el(doc, 'input', 'sd-input');
          inp.type = 'text';
          inp.placeholder = vName;
          inp.value = varMap[vName] || '';
          inp.dataset.sdVar = vName;
          inp.addEventListener('input', function () {
            varMap[vName] = inp.value;
            refreshCodePreview();
          });
          field.appendChild(inp);
          varRow.appendChild(field);
        });
        card.appendChild(varRow);
      }

      var acts = el(doc, 'div', 'sd-item-actions');
      var runBtn = el(doc, 'button', 'sd-btn is-sm is-primary', '抽屉跑');
      runBtn.type = 'button';
      runBtn.dataset.sdAction = 'snippet-run';
      runBtn.addEventListener('click', function () {
        var expanded = substituteVariables(item.text, varMap);
        commitPatch({ snippetOps: [{ op: 'upsert', item: { id: item.id, useCount: (item.useCount || 0) + 1 } }] });
        runCommand(expanded);
      });

      var fillBtn = el(doc, 'button', 'sd-btn is-sm', '填主终端');
      fillBtn.type = 'button';
      fillBtn.dataset.sdAction = 'snippet-prefill';
      fillBtn.addEventListener('click', function () {
        var expanded = substituteVariables(item.text, varMap);
        commitPatch({ snippetOps: [{ op: 'upsert', item: { id: item.id, useCount: (item.useCount || 0) + 1 } }] });
        prefillActivePane(expanded);
      });

      var editBtn = el(doc, 'button', 'sd-btn is-sm', '编辑');
      editBtn.type = 'button';
      editBtn.addEventListener('click', function () { openSnippetForm(item); });

      var delBtn = el(doc, 'button', 'sd-btn is-sm is-danger', '删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', function () {
        commitPatch({ snippetOps: [{ op: 'delete', id: item.id }] });
      });

      acts.append(runBtn, fillBtn, editBtn, delBtn);
      card.appendChild(acts);
      snippetListEl.appendChild(card);
    });
  }

  function openSnippetForm(item) {
    if (!snippetFormEl) return;
    editingSnippetId = item ? item.id : null;
    snippetFormOpen = true;
    snippetFormEl.hidden = false;
    snippetFormEl.querySelector('[data-sd-sn-field="title"]').value = item ? (item.title || '') : '';
    snippetFormEl.querySelector('[data-sd-sn-field="tags"]').value = item && Array.isArray(item.tags) ? item.tags.join(', ') : '';
    snippetFormEl.querySelector('[data-sd-sn-field="text"]').value = item ? (item.text || '') : '';
    snippetFormEl.querySelector('[data-sd-sn-field="pinned"]').checked = Boolean(item && item.pinned);
  }

  function renderClipRing() {
    if (!clipListEl || !global.document) return;
    var doc = global.document;
    clipListEl.replaceChildren();
    var list = state.clipRing || [];
    if (!list.length) {
      clipListEl.appendChild(el(doc, 'div', 'sd-empty', '中转箱为空，可暂存文本或抓取当前节点 tmux 缓冲。'));
      return;
    }

    list.forEach(function (clip) {
      var card = el(doc, 'div', 'sd-item-card');
      card.dataset.sdClipId = clip.id;

      var head = el(doc, 'div', 'sd-item-head');
      head.appendChild(el(doc, 'span', 'sd-badge', (clip.from || 'local') + (clip.paneId ? ' ' + clip.paneId : '')));
      head.appendChild(el(doc, 'span', 'sd-toolbar-spacer'));
      if (clip.pinned) head.appendChild(el(doc, 'span', 'sd-meta-chip', '已置顶'));
      card.appendChild(head);

      card.appendChild(el(doc, 'pre', 'sd-item-code', clip.text || ''));

      var acts = el(doc, 'div', 'sd-item-actions');
      var copyBtn = el(doc, 'button', 'sd-btn is-sm', '复制');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', function () { copyText(clip.text || ''); });

      var fillBtn = el(doc, 'button', 'sd-btn is-sm', '填主终端');
      fillBtn.type = 'button';
      fillBtn.addEventListener('click', function () { prefillActivePane(clip.text || ''); });

      var toNoteBtn = el(doc, 'button', 'sd-btn is-sm', '转入随手记');
      toNoteBtn.type = 'button';
      toNoteBtn.addEventListener('click', function () {
        ensureNoteScopeForAppend(resolveSyncContext());
        appendTextToScratchpad(clip.text || '');
        notify('已转入随手记');
      });

      var pinClipBtn = el(doc, 'button', 'sd-btn is-sm', clip.pinned ? '取消置顶' : '置顶');
      pinClipBtn.type = 'button';
      pinClipBtn.addEventListener('click', function () {
        commitPatch({ clipOps: [{ op: 'upsert', item: { id: clip.id, pinned: !clip.pinned } }] });
      });

      var delBtn = el(doc, 'button', 'sd-btn is-sm is-danger', '删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', function () {
        commitPatch({ clipOps: [{ op: 'delete', id: clip.id }] });
      });

      acts.append(copyBtn, fillBtn, toNoteBtn, pinClipBtn, delBtn);
      card.appendChild(acts);
      clipListEl.appendChild(card);
    });
  }

  async function captureTmuxBuffer() {
    var ctx = await resolveFocusedContext();
    var cap = isNodeCapable(ctx.serverId);
    if (!cap.ok) {
      notify(cap.reason, true);
      return;
    }
    try {
      var res = unwrapData(await global.Api.get(nodeUrl(ctx.serverId, '/api/files/tmux-buffer')));
      var text = (res && (res.raw || res.path)) || '';
      if (!String(text).trim()) {
        notify('当前 tmux 缓冲区为空');
        return;
      }
      if (utf8ByteLength(text) > MAX_CLIP_BYTES) {
        notify('tmux 缓冲区超过 32 KiB 上限，已截断', true);
        text = truncateUtf8Bytes(text, MAX_CLIP_BYTES);
      }
      await commitPatch({
        clipOps: [{
          op: 'upsert',
          item: {
            id: makeClientId('cl'),
            text: text,
            from: ctx.serverName || ctx.serverId,
            paneId: ctx.paneId || null,
          },
        }],
      });
      notify('已抓取 tmux 缓冲到中转箱');
    } catch (err) {
      notify('抓取 tmux 缓冲失败：' + ((err && err.message) || '请稍后重试'), true);
    }
  }

  // --- Drawer Render & Lifecycle ---------------------------------------------

  function renderFromState(opts) {
    if (!drawerEl) return;
    var activeTab = VALID_TABS.has(state.prefs.activeTab) ? state.prefs.activeTab : 'scratchpad';
    TABS.forEach(function (t) {
      var active = t.id === activeTab;
      if (tabButtons[t.id]) {
        tabButtons[t.id].classList.toggle('is-active', active);
        tabButtons[t.id].setAttribute('aria-selected', String(active));
      }
      if (panelEls[t.id]) {
        panelEls[t.id].classList.toggle('is-active', active);
      }
    });

    syncDrawerLayout();

    var h = clampDrawerHeight(state.prefs.height || 340);
    if (activeTab === 'shell' && h < SHELL_MIN_HEIGHT) {
      h = clampDrawerHeight(SHELL_MIN_HEIGHT);
    }
    drawerEl.style.height = h + 'px';
    drawerEl.classList.toggle('is-pinned', Boolean(state.prefs.pinned));
    drawerEl.classList.toggle('is-translucent', Boolean(state.prefs.translucent));
    if (translucentBtn) translucentBtn.setAttribute('aria-pressed', String(Boolean(state.prefs.translucent)));
    if (pinBtn) pinBtn.setAttribute('aria-pressed', String(Boolean(state.prefs.pinned)));
    if (shellFollowCwdBtn) shellFollowCwdBtn.setAttribute('aria-pressed', String(Boolean(state.prefs.followCwd)));
    if (backdropEl) {
      backdropEl.classList.toggle('is-open', isOpenFlag && !state.prefs.pinned);
    }
    syncOverlayRegistration();

    renderScratchpadPanel(opts);
    renderRecentWords();
    renderLookupResult();
    renderSnippets();
    renderClipRing();
  }

  function syncOverlayRegistration() {
    var overlays = global.AnymuxOverlays;
    if (!overlays) return;
    if (isOpenFlag) {
      if (drawerEl && typeof overlays.register === 'function') {
        overlays.register(state.prefs.pinned ? 'obstruction' : 'menu', drawerEl);
      }
      if (backdropEl) {
        if (!state.prefs.pinned && typeof overlays.register === 'function') {
          overlays.register('menu', backdropEl);
        } else if (typeof overlays.unregister === 'function') {
          overlays.unregister(backdropEl);
        }
      }
    } else if (typeof overlays.unregister === 'function') {
      if (drawerEl) overlays.unregister(drawerEl);
      if (backdropEl) overlays.unregister(backdropEl);
    }
  }

  function clearDrawerTransition() {
    if (typeof drawerTransitionCleanup === 'function') {
      drawerTransitionCleanup();
      drawerTransitionCleanup = null;
    }
    if (drawerTransitionTimer != null) {
      global.clearTimeout(drawerTransitionTimer);
      drawerTransitionTimer = null;
    }
    if (drawerEl) drawerEl.classList.remove('is-transitioning');
  }

  function dispatchDrawerTransition(detail) {
    var CustomEv = global.CustomEvent || CustomEvent;
    if (typeof global.dispatchEvent === 'function' && CustomEv) {
      global.dispatchEvent(new CustomEv('anymux-drawer-transition', { detail: detail }));
    }
  }

  function syncOpenClasses() {
    if (!drawerEl) return;
    drawerEl.classList.toggle('is-open', isOpenFlag);
    drawerEl.setAttribute('aria-hidden', String(!isOpenFlag));
    if ('inert' in drawerEl) drawerEl.inert = !isOpenFlag;
    if (backdropEl) {
      backdropEl.classList.toggle('is-open', isOpenFlag && !state.prefs.pinned);
    }
    if (edgeTriggerEl) {
      edgeTriggerEl.hidden = isOpenFlag;
      edgeTriggerEl.classList.toggle('is-hidden', isOpenFlag);
    }
    if (topbarTriggerEl) {
      topbarTriggerEl.classList.toggle('is-active', isOpenFlag);
      topbarTriggerEl.setAttribute('aria-expanded', String(isOpenFlag));
    }
    if (mobileTriggerEl) {
      mobileTriggerEl.classList.toggle('is-active', isOpenFlag);
      mobileTriggerEl.setAttribute('aria-expanded', String(isOpenFlag));
    }
    syncOverlayRegistration();
    var nextOpen = Boolean(isOpenFlag);
    if (nextOpen !== lastOpenTransitionState) {
      lastOpenTransitionState = nextOpen;
      clearDrawerTransition();
      drawerEl.classList.add('is-transitioning');
      dispatchDrawerTransition({ open: nextOpen, durationMs: 220, element: drawerEl });
      var settled = false;
      var finish = function () {
        if (settled) return;
        settled = true;
        clearDrawerTransition();
        dispatchDrawerTransition({ open: nextOpen, done: true, element: drawerEl });
      };
      var onTransitionEnd = function (event) {
        if (!event || event.target !== drawerEl || event.propertyName !== 'transform') return;
        finish();
      };
      drawerTransitionCleanup = function () {
        settled = true;
        drawerEl.removeEventListener('transitionend', onTransitionEnd);
      };
      drawerEl.addEventListener('transitionend', onTransitionEnd);
      drawerTransitionTimer = global.setTimeout(finish, 260);
    }
  }

  function closeMobileFabDrawerIfOpen() {
    var doc = global.document;
    if (!doc) return;
    var openFabClose = doc.querySelector('.fab-drawer-mount.open .fab-drawer-close, .fab-drawer.open .fab-drawer-close');
    if (openFabClose && typeof openFabClose.click === 'function') {
      openFabClose.click();
    }
  }

  function focusActiveTabControl() {
    if (!drawerEl) return;
    var activeTab = state.prefs.activeTab;
    if (activeTab === 'scratchpad') {
      if (state.prefs.scope === 'prompts' && promptNewInputEl) promptNewInputEl.focus();
      else if (noteTextareaEl && !noteTextareaEl.disabled) noteTextareaEl.focus();
    } else if (activeTab === 'lookup' && lookupInputEl) {
      lookupInputEl.focus();
    } else if (activeTab === 'shell' && shellTerm && typeof shellTerm.focus === 'function') {
      shellTerm.focus();
    }
  }

  function open(tab, options) {
    ensureMounted();
    var opts = options || {};
    syncContextBaseline();
    if (!isOpenFlag && global.document && global.document.activeElement && !drawerEl.contains(global.document.activeElement)) {
      previousFocus = global.document.activeElement;
    }
    closeMobileFabDrawerIfOpen();
    var prevActiveTab = state.prefs.activeTab;
    if (tab && VALID_TABS.has(tab)) {
      state.prefs.activeTab = tab;
      explicitTab = true;
    }
    if (opts.scope && VALID_SCOPES.has(opts.scope)) {
      state.prefs.scope = opts.scope;
      explicitScope = true;
      autoGlobalFromNonTerminal = false;
    } else {
      var openCtx = resolveSyncContext();
      var appEl = global.document && global.document.querySelector('.ms-app');
      var isNonTerminalPage = Boolean(appEl && (appEl.classList.contains('mode-status') || appEl.classList.contains('mode-settings')));
      if (!explicitScope && state.prefs.scope === 'window' && !openCtx.windowId && isNonTerminalPage) {
        state.prefs.scope = 'global';
        autoGlobalFromNonTerminal = true;
      } else if (autoGlobalFromNonTerminal && openCtx.windowId && !isNonTerminalPage) {
        state.prefs.scope = 'window';
        autoGlobalFromNonTerminal = false;
      }
    }
    pendingFocusShell = opts.focusInput !== false;
    isOpenFlag = true;
    renderFromState();
    syncOpenClasses();

    if (tab && VALID_TABS.has(tab) && !opts.skipPersistTab && (!hasServerState || tab !== prevActiveTab)) {
      // Persist active tab without blocking UI open
      commitPatch({ prefs: { activeTab: tab } });
    }

    var p = ensureLoaded().then(function () {
      if (!isOpenFlag) return null;
      renderFromState();
      if (state.prefs.activeTab === 'shell' && !opts.skipShellConnect) {
        return ensureShellConnected();
      }
      return null;
    });

    if (opts.focusInput !== false) {
      focusActiveTabControl();
    }
    return p;
  }

  function close(options) {
    if (!isOpenFlag) return;
    var opts = options || {};
    isOpenFlag = false;
    syncOpenClasses();
    if (shellWs && shellWs.readyState === WebSocket.OPEN) {
      shellWs.send(JSON.stringify({ type: 'visibility', visible: false }));
    }
    if (opts.restoreFocus !== false && previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
      var hiddenOrigin = previousFocus.closest && previousFocus.closest('[hidden], .is-parked, [inert]');
      if (!hiddenOrigin) {
        try { previousFocus.focus({ preventScroll: true }); } catch (_err) { /* ignore */ }
      }
    }
    previousFocus = null;
    scheduleLayoutSync();
  }

  function toggle(tab) {
    if (isOpenFlag && (!tab || tab === state.prefs.activeTab)) {
      close();
      return Promise.resolve();
    }
    return open(tab);
  }

  function openLookup(query) {
    var q = String(query || '').trim();
    var promise = open('lookup', { focusInput: true });
    if (lookupInputEl) {
      lookupInputEl.value = q;
      handleLookupInput(true);
      lookupInputEl.focus();
    }
    return promise;
  }

  function handleStatusEvent(event) {
    if (!event || event.type !== 'scratch-drawer-changed') return Promise.resolve(null);
    if (typeof event.revision === 'number' && event.revision <= (state.revision || 0)) {
      return Promise.resolve(null);
    }
    return syncFromServer();
  }

  function onStatusReconnect() {
    return flushOutbox().then(function () {
      return syncFromServer();
    });
  }

  // --- DOM Creation & Event Binding ------------------------------------------

  function buildDrawerDom(doc) {
    backdropEl = el(doc, 'div', 'sd-drawer-backdrop');
    backdropEl.addEventListener('click', function () {
      if (!state.prefs.pinned) close();
    });

    drawerEl = el(doc, 'section', 'sd-drawer');
    drawerEl.setAttribute('role', 'dialog');
    drawerEl.setAttribute('aria-modal', 'false');
    drawerEl.setAttribute('aria-label', '下拉抽屉');
    drawerEl.setAttribute('aria-hidden', 'true');
    if ('inert' in drawerEl) drawerEl.inert = true;

    // Header
    var header = el(doc, 'header', 'sd-header');
    var tabsWrap = el(doc, 'div', 'sd-tabs');
    tabsWrap.setAttribute('role', 'tablist');
    TABS.forEach(function (t) {
      var btn = el(doc, 'button', 'sd-tab', t.label);
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.dataset.sdTab = t.id;
      btn.addEventListener('click', function () { open(t.id); });
      tabButtons[t.id] = btn;
      tabsWrap.appendChild(btn);
    });

    var controls = el(doc, 'div', 'sd-header-controls');
    syncStatusEl = el(doc, 'span', 'sd-sync-status', hasPendingOutbox(outbox) ? '离线暂存' : '已保存');
    syncStatusEl.dataset.tone = hasPendingOutbox(outbox) ? 'offline' : 'saved';

    translucentBtn = el(doc, 'button', 'sd-icon-btn');
    translucentBtn.type = 'button';
    translucentBtn.title = '透视模式';
    translucentBtn.setAttribute('aria-label', '切换透视模式');
    translucentBtn.setAttribute('aria-pressed', 'false');
    translucentBtn.dataset.sdAction = 'translucent';
    translucentBtn.appendChild(svgIcon(doc, [
      { tag: 'rect', attrs: { x: '4', y: '4', width: '11', height: '11', rx: '2' } },
      { tag: 'rect', attrs: { x: '9', y: '9', width: '11', height: '11', rx: '2' } },
    ]));
    translucentBtn.addEventListener('click', function () {
      commitPatch({ prefs: { translucent: !state.prefs.translucent } });
    });

    pinBtn = el(doc, 'button', 'sd-icon-btn');
    pinBtn.type = 'button';
    pinBtn.title = '钉住抽屉';
    pinBtn.setAttribute('aria-label', '钉住或取消钉住');
    pinBtn.setAttribute('aria-pressed', 'false');
    pinBtn.dataset.sdAction = 'pin';
    pinBtn.appendChild(svgIcon(doc, [
      { tag: 'path', attrs: { d: 'M12 17v5M9 4h6l-1 5 3 3v2H7v-2l3-3-1-5z' } },
    ]));
    pinBtn.addEventListener('click', function () {
      commitPatch({ prefs: { pinned: !state.prefs.pinned } });
    });

    var closeBtn = el(doc, 'button', 'sd-icon-btn');
    closeBtn.type = 'button';
    closeBtn.title = '收起 (Esc)';
    closeBtn.setAttribute('aria-label', '收起抽屉');
    closeBtn.dataset.sdAction = 'close';
    closeBtn.appendChild(svgIcon(doc, [{ tag: 'path', attrs: { d: 'M18 6 6 18M6 6l12 12' } }]));
    closeBtn.addEventListener('click', function () { close(); });

    controls.append(syncStatusEl, translucentBtn, pinBtn, closeBtn);
    header.append(tabsWrap, controls);

    // Body
    var body = el(doc, 'div', 'sd-body');

    // Tab 1: Scratchpad
    var p1 = el(doc, 'div', 'sd-panel');
    p1.dataset.sdPanel = 'scratchpad';
    var p1Bar = el(doc, 'div', 'sd-toolbar');
    var scopeSeg = el(doc, 'div', 'sd-segmented');
    [
      { id: 'window', label: '当前窗口' },
      { id: 'global', label: '全局暂存' },
      { id: 'prompts', label: 'Prompt 队列' },
    ].forEach(function (sc) {
      var b = el(doc, 'button', 'sd-seg-btn', sc.label);
      b.type = 'button';
      b.dataset.sdScope = sc.id;
      b.addEventListener('click', function () { setScope(sc.id); });
      scopeButtons[sc.id] = b;
      scopeSeg.appendChild(b);
    });
    noteContextEl = el(doc, 'span', 'sd-meta-chip', '');
    var captureBtn = el(doc, 'button', 'sd-btn', '抓窗格近 20 行');
    captureBtn.type = 'button';
    captureBtn.dataset.sdAction = 'capture-pane';
    captureBtn.addEventListener('click', function () { capturePaneIntoScratchpad(20); });

    var prefillNoteBtn = el(doc, 'button', 'sd-btn is-primary', '填到当前终端');
    prefillNoteBtn.type = 'button';
    prefillNoteBtn.dataset.sdAction = 'prefill-note';
    prefillNoteBtn.addEventListener('click', function () {
      if (!noteTextareaEl) return;
      var s = noteTextareaEl.selectionStart;
      var e = noteTextareaEl.selectionEnd;
      var text = (typeof s === 'number' && typeof e === 'number' && e > s)
        ? noteTextareaEl.value.slice(s, e)
        : noteTextareaEl.value;
      prefillActivePane(text);
    });

    var copyNoteBtn = el(doc, 'button', 'sd-btn', '复制');
    copyNoteBtn.type = 'button';
    copyNoteBtn.dataset.sdAction = 'copy-note';
    copyNoteBtn.addEventListener('click', function () {
      if (noteTextareaEl) copyText(noteTextareaEl.value);
    });

    p1Bar.append(scopeSeg, noteContextEl, el(doc, 'span', 'sd-toolbar-spacer'), captureBtn, prefillNoteBtn, copyNoteBtn);

    noteTextareaEl = el(doc, 'textarea', 'sd-textarea sd-note-textarea');
    noteTextareaEl.placeholder = '记录思路、排障线索或命令草稿（自动保存，填入主终端不会发送回车）';
    noteTextareaEl.addEventListener('input', function () {
      scheduleSaveActiveNote(noteTextareaEl.value, false);
    });

    promptAddBoxEl = el(doc, 'div', 'sd-prompt-add');
    promptAddBoxEl.hidden = true;
    promptNewInputEl = el(doc, 'textarea', 'sd-textarea sd-prompt-new');
    promptNewInputEl.placeholder = '起草下一轮发给 Agent 的 Prompt…';
    var addPromptBtn = el(doc, 'button', 'sd-btn is-primary', '+ 添加');
    addPromptBtn.type = 'button';
    addPromptBtn.dataset.sdAction = 'add-prompt';
    addPromptBtn.addEventListener('click', function () {
      var val = promptNewInputEl.value;
      if (!val.trim()) return;
      if (utf8ByteLength(val) > MAX_CLIP_BYTES) {
        notify('Prompt 内容超过 32 KiB 上限，请缩短', true);
        return;
      }
      promptNewInputEl.value = '';
      var now = Date.now();
      commitPatch({
        promptOps: [{
          op: 'upsert',
          item: { id: makeClientId('pr'), text: val, sent: false, createdAt: now, updatedAt: now },
        }],
      });
    });
    promptAddBoxEl.append(promptNewInputEl, addPromptBtn);

    promptListEl = el(doc, 'div', 'sd-prompt-list');
    promptListEl.hidden = true;

    p1.append(p1Bar, noteTextareaEl, promptAddBoxEl, promptListEl);
    panelEls.scratchpad = p1;

    // Tab 2: Smart Lookup
    var p2 = el(doc, 'div', 'sd-panel');
    p2.dataset.sdPanel = 'lookup';
    var p2Row = el(doc, 'div', 'sd-lookup-row');
    lookupInputEl = el(doc, 'textarea', 'sd-textarea sd-lookup-input');
    lookupInputEl.rows = 1;
    lookupInputEl.placeholder = '英文单词 / 时间戳 / JWT / JSON / chmod 755 / 0xFF / 4 GiB to MB / Base64';
    lookupInputEl.addEventListener('input', function () { handleLookupInput(false); });
    lookupInputEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        handleLookupInput(true);
      }
    });
    var dictSettingsBtn = el(doc, 'button', 'sd-btn', '词典设置 →');
    dictSettingsBtn.type = 'button';
    dictSettingsBtn.dataset.sdAction = 'dict-settings';
    dictSettingsBtn.addEventListener('click', function () {
      if (global.ScratchDrawerSettings && typeof global.ScratchDrawerSettings.open === 'function') {
        close({ restoreFocus: false });
        global.ScratchDrawerSettings.open();
      }
    });
    p2Row.append(lookupInputEl, dictSettingsBtn);
    recentWordsEl = el(doc, 'div', 'sd-recent-words');
    lookupResultEl = el(doc, 'div', 'sd-lookup-result');
    p2.append(p2Row, recentWordsEl, lookupResultEl);
    panelEls.lookup = p2;

    // Tab 3: Quick Shell
    var p3 = el(doc, 'div', 'sd-panel');
    p3.dataset.sdPanel = 'shell';
    var p3Bar = el(doc, 'div', 'sd-toolbar');
    shellFollowCwdBtn = el(doc, 'button', 'sd-btn is-sm', '跟随 cwd');
    shellFollowCwdBtn.type = 'button';
    shellFollowCwdBtn.dataset.sdAction = 'toggle-follow-cwd';
    shellFollowCwdBtn.setAttribute('aria-pressed', String(Boolean(state.prefs.followCwd)));
    shellFollowCwdBtn.addEventListener('click', function () {
      commitPatch({ prefs: { followCwd: !state.prefs.followCwd } });
    });

    var syncCwdBtn = el(doc, 'button', 'sd-btn is-sm', '同步 cwd');
    syncCwdBtn.type = 'button';
    syncCwdBtn.dataset.sdAction = 'sync-cwd';
    syncCwdBtn.addEventListener('click', syncShellCwd);

    shellCwdEl = el(doc, 'span', 'sd-meta-chip sd-shell-cwd', '~');

    var toNoteBtn = el(doc, 'button', 'sd-btn is-sm', '输出转草稿');
    toNoteBtn.type = 'button';
    toNoteBtn.dataset.sdAction = 'shell-to-note';
    toNoteBtn.addEventListener('click', captureShellToScratchpad);

    var resetBtn = el(doc, 'button', 'sd-btn is-sm is-danger', '重置终端');
    resetBtn.type = 'button';
    resetBtn.dataset.sdAction = 'shell-reset';
    resetBtn.addEventListener('click', resetShell);

    p3Bar.append(shellFollowCwdBtn, syncCwdBtn, shellCwdEl, el(doc, 'span', 'sd-toolbar-spacer'), toNoteBtn, resetBtn);

    shellBusyBannerEl = el(doc, 'div', 'sd-shell-busy-banner');
    shellBusyBannerEl.hidden = true;
    shellBusyBannerEl.setAttribute('role', 'alert');
    shellBusyMsgEl = el(doc, 'span', '', '');
    var busyPrefillBtn = el(doc, 'button', 'sd-btn is-sm is-primary', '仅填入主终端（不回车）');
    busyPrefillBtn.type = 'button';
    busyPrefillBtn.dataset.sdAction = 'busy-prefill';
    busyPrefillBtn.addEventListener('click', function () {
      hideShellBusyBanner();
      prefillActivePane(lastBusyCommand);
    });
    var busyResetBtn = el(doc, 'button', 'sd-btn is-sm', '重置临时终端');
    busyResetBtn.type = 'button';
    busyResetBtn.dataset.sdAction = 'busy-reset';
    busyResetBtn.addEventListener('click', resetShell);
    var busyDismissBtn = el(doc, 'button', 'sd-btn is-sm', '关闭');
    busyDismissBtn.type = 'button';
    busyDismissBtn.addEventListener('click', hideShellBusyBanner);
    shellBusyBannerEl.append(shellBusyMsgEl, busyPrefillBtn, busyResetBtn, busyDismissBtn);

    shellDisconnectBannerEl = el(doc, 'div', 'sd-shell-busy-banner sd-shell-disconnect-banner');
    shellDisconnectBannerEl.hidden = true;
    shellDisconnectBannerEl.setAttribute('role', 'status');
    shellDisconnectMsgEl = el(doc, 'span', '', '');
    var reconnectBtn = el(doc, 'button', 'sd-btn is-sm is-primary', '重新连接');
    reconnectBtn.type = 'button';
    reconnectBtn.dataset.sdAction = 'shell-reconnect';
    reconnectBtn.addEventListener('click', function () {
      hideShellDisconnectBanner();
      ensureShellConnected();
    });
    var disconnectResetBtn = el(doc, 'button', 'sd-btn is-sm', '重置终端');
    disconnectResetBtn.type = 'button';
    disconnectResetBtn.dataset.sdAction = 'shell-disconnect-reset';
    disconnectResetBtn.addEventListener('click', resetShell);
    shellDisconnectBannerEl.append(shellDisconnectMsgEl, reconnectBtn, disconnectResetBtn);

    shellNoticeEl = el(doc, 'div', 'sd-shell-notice');
    shellNoticeEl.hidden = true;

    shellTermEl = el(doc, 'div', 'sd-shell-term');
    p3.append(p3Bar, shellBusyBannerEl, shellDisconnectBannerEl, shellNoticeEl, shellTermEl);
    panelEls.shell = p3;

    // Tab 4: Snippets & Clip Ring
    var p4 = el(doc, 'div', 'sd-panel');
    p4.dataset.sdPanel = 'clips';
    var clipsLayout = el(doc, 'div', 'sd-clips-layout');

    // Left col: Snippets
    var snCol = el(doc, 'div', 'sd-col');
    var snHead = el(doc, 'div', 'sd-col-head');
    snHead.appendChild(el(doc, 'span', '', '常用片段'));
    snippetSearchEl = el(doc, 'input', 'sd-input');
    snippetSearchEl.type = 'search';
    snippetSearchEl.placeholder = '筛选片段…';
    snippetSearchEl.style.maxWidth = '150px';
    snippetSearchEl.addEventListener('input', function () {
      snippetSearchQuery = snippetSearchEl.value;
      renderSnippets();
    });
    var newSnippetBtn = el(doc, 'button', 'sd-btn is-sm', '+ 新建');
    newSnippetBtn.type = 'button';
    newSnippetBtn.dataset.sdAction = 'new-snippet';
    newSnippetBtn.addEventListener('click', function () {
      if (snippetFormOpen) {
        snippetFormOpen = false;
        snippetFormEl.hidden = true;
      } else {
        openSnippetForm(null);
      }
    });
    snHead.append(el(doc, 'span', 'sd-toolbar-spacer'), snippetSearchEl, newSnippetBtn);

    snippetFormEl = el(doc, 'form', 'sd-snippet-form');
    snippetFormEl.hidden = true;
    var snTitleIn = el(doc, 'input', 'sd-input');
    snTitleIn.placeholder = '片段标题';
    snTitleIn.dataset.sdSnField = 'title';
    var snTagsIn = el(doc, 'input', 'sd-input');
    snTagsIn.placeholder = '标签（逗号分隔）';
    snTagsIn.dataset.sdSnField = 'tags';
    var snTextIn = el(doc, 'textarea', 'sd-textarea');
    snTextIn.placeholder = '命令或 Prompt，支持 {{变量}} 占位符';
    snTextIn.dataset.sdSnField = 'text';
    var snPinWrap = el(doc, 'label', 'sd-var-field');
    var snPinCb = doc.createElement('input');
    snPinCb.type = 'checkbox';
    snPinCb.dataset.sdSnField = 'pinned';
    snPinWrap.append(snPinCb, doc.createTextNode('置顶'));
    var snFormActs = el(doc, 'div', 'sd-item-actions');
    var snSaveBtn = el(doc, 'button', 'sd-btn is-sm is-primary', '保存片段');
    snSaveBtn.type = 'submit';
    var snCancelBtn = el(doc, 'button', 'sd-btn is-sm', '取消');
    snCancelBtn.type = 'button';
    snCancelBtn.addEventListener('click', function () {
      snippetFormOpen = false;
      snippetFormEl.hidden = true;
    });
    snFormActs.append(snSaveBtn, snCancelBtn);
    snippetFormEl.append(snTitleIn, snTagsIn, snTextIn, snPinWrap, snFormActs);
    snippetFormEl.addEventListener('submit', function (e) {
      e.preventDefault();
      var title = snTitleIn.value.trim() || '未命名片段';
      var text = snTextIn.value;
      if (!text.trim()) return;
      if (utf8ByteLength(text) > MAX_CLIP_BYTES) {
        notify('片段内容超过 32 KiB 上限，请缩短', true);
        return;
      }
      var tags = snTagsIn.value.split(',').map(function (t) { return t.trim(); }).filter(Boolean);
      var item = {
        id: editingSnippetId || makeClientId('sn'),
        title: title,
        text: text,
        tags: tags,
        pinned: snPinCb.checked,
      };
      snippetFormOpen = false;
      snippetFormEl.hidden = true;
      commitPatch({ snippetOps: [{ op: 'upsert', item: item }] });
    });

    snippetListEl = el(doc, 'div', 'sd-col-list');
    snCol.append(snHead, snippetFormEl, snippetListEl);

    // Right col: Clip Ring
    var clCol = el(doc, 'div', 'sd-col');
    var clHead = el(doc, 'div', 'sd-col-head');
    clHead.appendChild(el(doc, 'span', '', '跨主机中转箱'));
    var grabBufBtn = el(doc, 'button', 'sd-btn is-sm', '+ 抓取当前节点 tmux 缓冲');
    grabBufBtn.type = 'button';
    grabBufBtn.dataset.sdAction = 'capture-tmux-buffer';
    grabBufBtn.addEventListener('click', captureTmuxBuffer);
    clHead.append(el(doc, 'span', 'sd-toolbar-spacer'), grabBufBtn);

    var clAddRow = el(doc, 'div', 'sd-clip-add');
    clipInputEl = el(doc, 'input', 'sd-input');
    clipInputEl.placeholder = '粘贴一段文本暂存到中转箱…';
    var addClipBtn = el(doc, 'button', 'sd-btn is-sm is-primary', '+ 暂存');
    addClipBtn.type = 'button';
    addClipBtn.dataset.sdAction = 'add-clip';
    addClipBtn.addEventListener('click', function () {
      var val = clipInputEl.value;
      if (!val.trim()) return;
      if (utf8ByteLength(val) > MAX_CLIP_BYTES) {
        notify('内容超过 32 KiB 上限，请缩短或分段暂存', true);
        return;
      }
      clipInputEl.value = '';
      var ctx = resolveSyncContext();
      commitPatch({
        clipOps: [{
          op: 'upsert',
          item: {
            id: makeClientId('cl'),
            text: val,
            from: ctx.serverName || ctx.serverId,
            paneId: ctx.paneId || null,
          },
        }],
      });
    });
    clAddRow.append(clipInputEl, addClipBtn);

    clipListEl = el(doc, 'div', 'sd-col-list');
    clCol.append(clHead, clAddRow, clipListEl);

    clipsLayout.append(snCol, clCol);
    p4.appendChild(clipsLayout);
    panelEls.clips = p4;

    body.append(p1, p2, p3, p4);

    // Bottom resizer
    resizerEl = el(doc, 'div', 'sd-resizer');
    resizerEl.setAttribute('role', 'separator');
    resizerEl.setAttribute('aria-orientation', 'horizontal');
    resizerEl.setAttribute('aria-label', '调整下拉抽屉高度');
    bindResizer(doc);

    drawerEl.append(header, body, resizerEl);
    doc.body.append(backdropEl, drawerEl);
  }

  function bindResizer(doc) {
    if (!resizerEl) return;
    function startResize(startY) {
      var startHeight = parseInt(drawerEl.style.height, 10) || state.prefs.height || 340;
      var latestHeight = startHeight;
      var win = doc.defaultView || global;
      var rafId = null;
      drawerEl.classList.add('is-resizing');

      function applyHeight() {
        rafId = null;
        drawerEl.style.height = latestHeight + 'px';
      }

      function onMove(ev) {
        var clientY = ev.touches && ev.touches[0] ? ev.touches[0].clientY : ev.clientY;
        if (!Number.isFinite(clientY)) return;
        latestHeight = clampDrawerHeight(startHeight + (clientY - startY));
        if (typeof win.requestAnimationFrame === 'function') {
          if (rafId === null) rafId = win.requestAnimationFrame(applyHeight);
        } else {
          applyHeight();
        }
      }

      function onEnd() {
        if (rafId !== null && typeof win.cancelAnimationFrame === 'function') {
          win.cancelAnimationFrame(rafId);
        }
        rafId = null;
        applyHeight();
        doc.removeEventListener('mousemove', onMove);
        doc.removeEventListener('mouseup', onEnd);
        doc.removeEventListener('touchmove', onMove);
        doc.removeEventListener('touchend', onEnd);
        drawerEl.classList.remove('is-resizing');
        if (latestHeight !== state.prefs.height) {
          commitPatch({ prefs: { height: latestHeight } });
        }
        if (state.prefs.activeTab === 'shell') {
          fitShellTerminal();
        }
      }

      doc.addEventListener('mousemove', onMove);
      doc.addEventListener('mouseup', onEnd);
      doc.addEventListener('touchmove', onMove, { passive: true });
      doc.addEventListener('touchend', onEnd);
    }

    resizerEl.addEventListener('mousedown', function (e) {
      e.preventDefault();
      startResize(e.clientY);
    });
    resizerEl.addEventListener('touchstart', function (e) {
      if (!e.touches || !e.touches[0]) return;
      e.preventDefault();
      startResize(e.touches[0].clientY);
    }, { passive: false });
  }

  function ensureChromeTriggers(doc) {
    // 1. 3px flush hairline inside .workspace-chrome bottom center
    var chrome = doc.querySelector('.workspace-chrome');
    if (chrome && (!edgeTriggerEl || !edgeTriggerEl.isConnected)) {
      edgeTriggerEl = el(doc, 'button', 'sd-edge-trigger');
      edgeTriggerEl.type = 'button';
      edgeTriggerEl.setAttribute('aria-label', '打开下拉抽屉');
      edgeTriggerEl.title = '下拉抽屉 (⌘\\ / Ctrl+\\)';
      edgeTriggerEl.addEventListener('click', function () { toggle(); });
      chrome.appendChild(edgeTriggerEl);
    }

    // 2. Desktop topbar toggle button inside #ms-top-actions
    var topActions = doc.getElementById('ms-top-actions');
    if (topActions) {
      if (!topbarTriggerEl) {
        topbarTriggerEl = el(doc, 'button', 'wb-icon-button sd-topbar-trigger');
        topbarTriggerEl.type = 'button';
        topbarTriggerEl.setAttribute('aria-label', '下拉抽屉');
        topbarTriggerEl.setAttribute('aria-expanded', 'false');
        topbarTriggerEl.title = '下拉抽屉 (⌘\\ / Ctrl+\\)';
        topbarTriggerEl.appendChild(drawerTriggerSvg(doc));
        topbarTriggerEl.addEventListener('click', function () { toggle(); });
      }
      if (topbarTriggerEl.parentElement !== topActions) {
        topActions.appendChild(topbarTriggerEl);
      }
      if (!topActionsObserver && typeof global.MutationObserver === 'function') {
        topActionsObserver = new global.MutationObserver(function () {
          if (topbarTriggerEl && topActions.isConnected && topbarTriggerEl.parentElement !== topActions) {
            topActions.appendChild(topbarTriggerEl);
          }
        });
        topActionsObserver.observe(topActions, { childList: true });
      }
    }

    // 3. Mobile header toggle button inside .mobile-header
    var mobileHeader = doc.querySelector('.mobile-header');
    if (mobileHeader && (!mobileTriggerEl || !mobileTriggerEl.isConnected)) {
      mobileTriggerEl = el(doc, 'button', 'mobile-header-action sd-mobile-trigger');
      mobileTriggerEl.type = 'button';
      mobileTriggerEl.setAttribute('aria-label', '下拉抽屉');
      mobileTriggerEl.setAttribute('aria-expanded', 'false');
      mobileTriggerEl.appendChild(drawerTriggerSvg(doc));
      mobileTriggerEl.addEventListener('click', function () { toggle(); });
      var mobileTools = doc.getElementById('ms-mobile-tools');
      if (mobileTools && mobileTools.parentElement === mobileHeader) {
        mobileHeader.insertBefore(mobileTriggerEl, mobileTools);
      } else {
        mobileHeader.appendChild(mobileTriggerEl);
      }
    }
  }

  var BLOCKING_OVERLAY_SELECTOR = [
    '.cmd-palette-overlay',
    'dialog[open]',
    '[aria-modal="true"]:not(.sd-drawer)',
    '.modal-overlay',
    '.ms-modal-backdrop:not([hidden])',
    '.fp-overlay:not(.fp-dock):not(.fp-side):not(.fp-restoring)',
    '.fp-mermaid-dialog',
    '.fp-svg-dialog',
    '.fp-menu',
    '.fp-colfilter-pop',
    '.fp-share-overlay',
    '.blk-dialog-overlay:not([hidden])',
    '.blk-picker-overlay:not([hidden])',
    '.seam-context-menu:not([hidden])',
    '.context-menu:not([hidden])',
    '.pane-git-popover',
    '.notification-panel',
    '#ms-server-popover:not([hidden])',
    '#ms-rail-radar-popover:not([hidden])',
    '#ms-sidebar-context-menu:not([hidden])',
    '.lp-view-popover:not([hidden])',
    '#lp-view-popover:not([hidden])',
    '.am-roster-popover:not([hidden])',
  ].join(', ');

  function hasBlockingOverlayOpen(doc) {
    if (typeof global.CommandPalette !== 'undefined' && typeof global.CommandPalette.isOpen === 'function' && global.CommandPalette.isOpen()) {
      return true;
    }
    return Boolean(doc && doc.querySelector(BLOCKING_OVERLAY_SELECTOR));
  }

  function bindGlobalListeners(doc) {
    doc.addEventListener('keydown', function (e) {
      if (e.isComposing) return;
      var mac = isMacPlatform();
      var modMatch = mac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
      if (modMatch && !e.shiftKey && !e.altKey && (e.code === 'Backslash' || e.key === '\\')) {
        e.preventDefault();
        e.stopPropagation();
        toggle();
        return;
      }

      if (e.key === 'Escape' && isOpenFlag) {
        if (hasBlockingOverlayOpen(doc)) return;
        var target = e.target;
        var active = doc.activeElement;
        if ((target && target.closest && target.closest('.sd-shell-term'))
          || (active && active.closest && active.closest('.sd-shell-term'))) {
          return;
        }
        if (state.prefs.pinned && drawerEl && active && !drawerEl.contains(active) && target && !drawerEl.contains(target)) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    }, true);

    doc.addEventListener('click', function (e) {
      if (isOpenFlag && e.target && e.target.closest && e.target.closest('.fab-tool')) {
        close({ restoreFocus: false });
      }
    }, true);

    if (typeof global.addEventListener === 'function') {
      global.addEventListener('terminal-target-server', function () {
        handleRuntimeContextChange(true);
      });
      global.addEventListener('terminal-views-changed', function () {
        handleRuntimeContextChange(false);
        scheduleLayoutSync();
      });
      global.addEventListener('terminal-context-changed', function () {
        handleRuntimeContextChange(false);
        scheduleLayoutSync();
      });
      global.addEventListener('hashchange', function () {
        handleRuntimeContextChange(false);
        scheduleLayoutSync();
      });
      global.addEventListener('resize', function () {
        syncDrawerLayout();
        if (!drawerEl || !isOpenFlag) return;
        var h = clampDrawerHeight(state.prefs.height || 340);
        if (state.prefs.activeTab === 'shell' && h < SHELL_MIN_HEIGHT) {
          h = clampDrawerHeight(SHELL_MIN_HEIGHT);
        }
        drawerEl.style.height = h + 'px';
        if (state.prefs.activeTab === 'shell') {
          fitShellTerminal();
        }
      });
      global.addEventListener('pagehide', function () {
        clearDrawerTransition();
        var overlays = global.AnymuxOverlays;
        if (overlays && typeof overlays.unregister === 'function') {
          if (drawerEl) overlays.unregister(drawerEl);
          if (backdropEl) overlays.unregister(backdropEl);
        }
      });
    }
    if (global.Store && typeof global.Store.subscribe === 'function') {
      global.Store.subscribe(function () {
        handleRuntimeContextChange(false);
        scheduleLayoutSync();
      });
    }
  }

  function registerCommands() {
    if (!global.PanelSlots || !global.PanelSlots.commands) return;
    global.PanelSlots.commands.register({
      id: 'scratch-drawer',
      order: 20,
      group: 'block',
      title: '下拉抽屉（切换）',
      icon: 'command',
      keys: 'Mod+\\',
      keywords: 'scratch drawer drop sheet 抽屉 临时',
      run: function () { toggle(); },
    });
    global.PanelSlots.commands.register({
      id: 'scratch-note',
      order: 21,
      group: 'block',
      title: '抽屉：随手记',
      icon: 'edit',
      keywords: 'scratchpad note prompt 随手记 笔记',
      run: function () { open('scratchpad'); },
    });
    global.PanelSlots.commands.register({
      id: 'scratch-lookup',
      order: 22,
      group: 'block',
      title: '抽屉：智能速查',
      icon: 'search',
      keywords: 'lookup dict jwt json timestamp chmod 速查 词典',
      run: function () { open('lookup'); },
    });
    global.PanelSlots.commands.register({
      id: 'scratch-shell',
      order: 23,
      group: 'block',
      title: '抽屉：临时命令',
      icon: 'terminal',
      keywords: 'quick shell scratch terminal 临时命令',
      run: function () { open('shell'); },
    });
    global.PanelSlots.commands.register({
      id: 'scratch-clips',
      order: 24,
      group: 'block',
      title: '抽屉：片段 / 中转',
      icon: 'copy',
      keywords: 'snippets clip ring tmux buffer 片段 中转 剪贴板',
      run: function () { open('clips'); },
    });
  }

  var mounted = false;
  function ensureMounted() {
    if (mounted || !global.document || !global.document.body) return;
    mounted = true;
    syncContextBaseline();
    buildDrawerDom(global.document);
    ensureChromeTriggers(global.document);
    bindGlobalListeners(global.document);
    bindLayoutObservers(global.document);
    renderFromState();
    syncOpenClasses();
  }

  registerCommands();

  function onDomReady() {
    ensureMounted();
    if (global.document) ensureChromeTriggers(global.document);
  }

  if (global.document) {
    if (global.document.body) {
      onDomReady();
    }
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
    }
  }

  global.ScratchDrawer = {
    open: open,
    close: close,
    toggle: toggle,
    isOpen: function () { return isOpenFlag; },
    openLookup: openLookup,
    runCommand: runCommand,
    syncLayout: syncDrawerLayout,
    handleStatusEvent: handleStatusEvent,
    onStatusReconnect: onStatusReconnect,
  };
})(typeof window !== 'undefined' ? window : globalThis);
