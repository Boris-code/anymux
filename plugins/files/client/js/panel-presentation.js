// Theme transport for opt-in, sandboxed information pages. No layout or reset CSS.
(function (global) {
  'use strict';
  var MESSAGE = 'anymux:presentation-theme';
  var COLORS = {
    '--pp-bg': '--workspace-bg',
    '--pp-surface': '--workspace-panel',
    '--pp-surface-alt': '--workspace-hover',
    '--pp-fg': '--workspace-text',
    '--pp-muted': '--workspace-muted',
    '--pp-border': '--workspace-line-strong',
    '--pp-accent': '--workspace-accent',
    '--pp-accent-fg': '--workspace-bg',
    '--pp-success': '--accent-green',
    '--pp-warning': '--accent-yellow',
    '--pp-danger': '--accent-red',
    '--pp-purple': '--accent-purple',
  };

  function normalizeHex(raw) {
    if (typeof raw !== 'string') return null;
    var value = raw.trim();
    if (/^#[\da-f]{6}$/i.test(value)) return value;
    var shortHex = /^#([\da-f])([\da-f])([\da-f])$/i.exec(value);
    if (shortHex) {
      return '#' + shortHex[1] + shortHex[1] + shortHex[2] + shortHex[2] + shortHex[3] + shortHex[3];
    }
    var rgb = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})(?:\s*[,/]\s*1(?:\.0*)?)?\s*\)$/i.exec(value);
    if (rgb) {
      var parts = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
      if (parts.every(function (n) { return n >= 0 && n <= 255; })) {
        return '#' + parts.map(function (n) { return n.toString(16).padStart(2, '0'); }).join('');
      }
    }
    return null;
  }

  function isInDock(frame) {
    return !!(frame && typeof frame.closest === 'function' && frame.closest('.fp-dock'));
  }

  function getTheme(frame) {
    var root = global.document.documentElement;
    var css = global.getComputedStyle(root);
    var tokens = {};
    Object.keys(COLORS).forEach(function (name) {
      var hex = normalizeHex(css.getPropertyValue(COLORS[name]));
      if (hex) tokens[name] = hex;
    });
    var theme = global.Theme;
    var inDock = isInDock(frame);
    var transparency = frame && theme && theme.supportsTransparency() ? theme.getTransparency() : 0;
    var glassIntensity = frame && theme && theme.supportsGlassIntensity() ? theme.getGlassIntensity() : 0;
    var wallpaperGlass = false;
    if (transparency === 0 && inDock && theme && typeof theme.isWallpaperActive === 'function' && theme.isWallpaperActive()) {
      var g = typeof theme.getGlass === 'function' ? theme.getGlass() : { terminalTint: 66, blurRadius: 22 };
      transparency = Math.max(1, Math.min(50, Math.round((100 - (g.terminalTint || 66)) * 0.6)));
      glassIntensity = Math.max(0, Math.min(100, Math.round(((g.blurRadius || 22) / 48) * 100)));
      wallpaperGlass = true;
    }
    return { type: MESSAGE, version: 1, themeId: root.getAttribute('data-theme') || '',
      colorScheme: root.getAttribute('data-color-scheme') === 'light' ? 'light' : 'dark', tokens: tokens,
      appearance: {
        // Modal readers and portable snapshots keep an opaque reading surface.
        material: (transparency > 0 || wallpaperGlass) && inDock ? 'native-glass' : 'solid',
        transparency: transparency, glassIntensity: glassIntensity,
      } };
  }

  // Serialized into srcdoc, so this function must not capture host variables.
  function installBridge(initial, parentOrigin) {
    var names = Object.keys(initial.tokens);
    var current;
    function apply(theme) {
      if (!theme || theme.type !== initial.type || theme.version !== 1
        || typeof theme.themeId !== 'string' || !/^[a-z0-9-]*$/.test(theme.themeId)
        || !['light', 'dark'].includes(theme.colorScheme) || !theme.tokens) return;
      // Appearance is additive to v1; older color-only messages remain valid.
      var appearance = theme.appearance || { material: 'solid', transparency: 0, glassIntensity: 0 };
      if (!['solid', 'native-glass'].includes(appearance.material)
        || !Number.isFinite(appearance.transparency) || appearance.transparency < 0 || appearance.transparency > 50
        || !Number.isFinite(appearance.glassIntensity) || appearance.glassIntensity < 0 || appearance.glassIntensity > 100
        || (appearance.material === 'native-glass' && appearance.transparency === 0)) return;
      var tokens = {};
      var validCount = 0;
      var prevTokens = (current && current.tokens) || initial.tokens || {};
      for (var i = 0; i < names.length; i++) {
        var key = names[i];
        var value = theme.tokens[key];
        if (value === undefined) {
          if (typeof prevTokens[key] === 'string' && /^#[\da-f]{6}$/i.test(prevTokens[key])) {
            tokens[key] = prevTokens[key];
          }
          continue;
        }
        if (typeof value !== 'string' || !/^#[\da-f]{6}$/i.test(value)) return;
        tokens[key] = value;
        validCount++;
      }
      if (names.length > 0 && validCount === 0) return;
      var root = document.documentElement;
      names.forEach(function (name) { root.style.setProperty(name, tokens[name]); });
      var glass = appearance.material === 'native-glass';
      root.style.setProperty('--pp-page-bg', glass ? 'transparent' : tokens['--pp-bg'] || 'Canvas');
      var surface = tokens['--pp-surface'];
      if (glass && surface) {
        var rgb = [1, 3, 5].map(function (offset) { return parseInt(surface.slice(offset, offset + 2), 16); });
        surface = 'rgba(' + rgb.join(', ') + ', 0.16)';
      }
      root.style.setProperty('--pp-glass-surface', surface || 'Canvas');
      root.style.colorScheme = theme.colorScheme;
      root.setAttribute('data-panel-theme', theme.themeId);
      root.setAttribute('data-panel-material', appearance.material);
      current = Object.freeze({ version: 1, themeId: theme.themeId, colorScheme: theme.colorScheme,
        tokens: Object.freeze(tokens), appearance: Object.freeze({ material: appearance.material,
          transparency: appearance.transparency, glassIntensity: appearance.glassIntensity }) });
      document.dispatchEvent(new CustomEvent('panel-theme-change', { detail: current }));
    }
    window.PanelPresentation = { getTheme: function () { return current; } };
    window.addEventListener('message', function (event) {
      if (event.source === parent && event.origin === parentOrigin) apply(event.data);
    });
    apply(initial);
  }

  function extractHeadSlice(content) {
    var headEnd = /<\/head\s*>/i.exec(content);
    if (headEnd) {
      var headPart = content.slice(0, headEnd.index + headEnd[0].length);
      return /anymux-presentation|tmux-panel-presentation/i.test(headPart) ? headPart : null;
    }
    var bodyStart = /<body(?=[\s>/])/i.exec(content);
    if (bodyStart) {
      var preBody = content.slice(0, bodyStart.index);
      return /anymux-presentation|tmux-panel-presentation/i.test(preBody) ? preBody : null;
    }
    if (content.length <= 262144) return content;
    var prefix = content.slice(0, 65536);
    return /anymux-presentation|tmux-panel-presentation/i.test(prefix) ? prefix : null;
  }

  function findHeadInsertOffset(content) {
    var pos = 0;
    while (pos < content.length) {
      var rest = content.slice(pos);
      var m = /^\s+/.exec(rest)
        || /^<!--[\s\S]*?-->/.exec(rest)
        || /^<!doctype\s*(?:"[^"]*"|'[^']*'|[^>"'])*>/i.exec(rest)
        || /^<html(?=[\s>])(?:"[^"]*"|'[^']*'|[^>"'])*>/i.exec(rest);
      if (!m) break;
      pos += m[0].length;
    }
    var headMatch = /^<head(?=[\s>])(?:"[^"]*"|'[^']*'|[^>"'])*>/i.exec(content.slice(pos));
    return headMatch ? pos + headMatch[0].length : pos;
  }

  function prepare(content, frame) {
    if (typeof content !== 'string' || !/anymux-presentation|tmux-panel-presentation/i.test(content)) return content;
    var headSlice = extractHeadSlice(content);
    if (!headSlice) return content;
    var doc = new global.DOMParser().parseFromString(headSlice, 'text/html');
    // tmux-panel-presentation: pages written before the rename.
    if (!doc.head || !doc.head.querySelector('meta[name="anymux-presentation"][content="1"], meta[name="tmux-panel-presentation"][content="1"]')) return content;
    // Only public appearance data goes into the frame, never URLs or credentials.
    var args = JSON.stringify([getTheme(frame), global.location.origin]).replace(/</g, '\\u003c');
    var tag = '<script>(' + installBridge.toString() + ').apply(null,' + args + ');</script>';
    var offset = findHeadInsertOffset(content);
    return content.slice(0, offset) + tag + content.slice(offset);
  }

  function send(frame) {
    if (frame && frame.contentWindow) frame.contentWindow.postMessage(getTheme(frame), '*'); // opaque sandbox origin
  }

  function attach(frame) {
    if (!frame) return;
    frame.setAttribute('data-panel-presentation', '1');
    if (!frame.__panelPresentationBound) {
      frame.__panelPresentationBound = true;
      frame.addEventListener('load', function () { send(frame); });
    }
  }

  function mount(frame, content) {
    if (!frame) return;
    var html = prepare(content, frame);
    if (html !== content) {
      frame.__panelPresentationSource = content;
      attach(frame);
    }
    frame.srcdoc = html;
  }

  function sync(root) {
    if (root) root.querySelectorAll('iframe[data-panel-presentation="1"]').forEach(send);
  }

  global.PanelPresentation = { getTheme: getTheme, prepare: prepare, attach: attach, mount: mount, sync: sync,
    snapshot: function (frame) {
      if (!frame) return '';
      return frame.__panelPresentationSource !== undefined ? prepare(frame.__panelPresentationSource) : (frame.srcdoc || '');
    } };
})(window);
