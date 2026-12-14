/* global Blocks, CSS, Highlight */
// Anymux Markdown Editorial Enhancement Engine (Phase 1 & 2)
// Adds markdown-it safe extensions (<details>, footnotes, CJK ZWSP cleanup),
// post-render DOM upgrades (callouts, code block bars, tables, frontmatter capsule,
// raster image lightbox, task progress), and shell UX (wide minimap, Mod+F find,
// header filename/task chips, source toggle, reading prefs, double-click edit).

(function () {
  'use strict';

  var VENDOR = {
    markdownIt: '/vendor/markdown/markdown-it.min.js',
    hljs: '/vendor/markdown/highlight.min.js',
    editorCore: '/vendor/markdown/md-editor-core.js',
  };

  var PREFS_KEY = 'anymux_md_prefs_v1';
  var MEASURE_MAP = {
    narrow: '62ch',
    normal: '72ch',
    wide: '88ch',
  };

  var CALLOUT_ICONS = {
    note: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="6.2"/><path d="M8 7v4.2M8 4.8h.01"/></svg>',
    info: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="6.2"/><path d="M8 7v4.2M8 4.8h.01"/></svg>',
    tip: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2.2a4.3 4.3 0 0 0-2.6 7.7c.5.4.8 1 .9 1.6h3.4c.1-.6.4-1.2.9-1.6A4.3 4.3 0 0 0 8 2.2ZM6.4 13.8h3.2"/></svg>',
    hint: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2.2a4.3 4.3 0 0 0-2.6 7.7c.5.4.8 1 .9 1.6h3.4c.1-.6.4-1.2.9-1.6A4.3 4.3 0 0 0 8 2.2ZM6.4 13.8h3.2"/></svg>',
    important: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2.4 14 13H2L8 2.4ZM8 6.4v3.4M8 11.4h.01"/></svg>',
    warning: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2.2 14.3 13.3H1.7L8 2.2ZM8 6.2v3.6M8 11.5h.01"/></svg>',
    caution: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2.2 14.3 13.3H1.7L8 2.2ZM8 6.2v3.6M8 11.5h.01"/></svg>',
    attention: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 2.2 14.3 13.3H1.7L8 2.2ZM8 6.2v3.6M8 11.5h.01"/></svg>',
    danger: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5.5 2h5L14 5.5v5L10.5 14h-5L2 10.5v-5L5.5 2ZM6 6l4 4M10 6l-4 4"/></svg>',
    error: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5.5 2h5L14 5.5v5L10.5 14h-5L2 10.5v-5L5.5 2ZM6 6l4 4M10 6l-4 4"/></svg>',
    bug: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="4.5" y="5" width="7" height="8" rx="3.5"/><path d="M6.2 5V3.4M9.8 5V3.4M2.5 7.5h2M11.5 7.5h2M2.5 11h2M11.5 11h2"/></svg>',
    success: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="8" cy="8" r="6.2"/><path d="m5.2 8.2 1.9 1.9 3.8-4"/></svg>',
    check: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="8" cy="8" r="6.2"/><path d="m5.2 8.2 1.9 1.9 3.8-4"/></svg>',
    done: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="8" cy="8" r="6.2"/><path d="m5.2 8.2 1.9 1.9 3.8-4"/></svg>',
    question: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="6.2"/><path d="M6.4 6.2a1.7 1.7 0 1 1 2.5 1.5c-.7.4-.9.8-.9 1.5v.4M8 11.6h.01"/></svg>',
    help: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="6.2"/><path d="M6.4 6.2a1.7 1.7 0 1 1 2.5 1.5c-.7.4-.9.8-.9 1.5v.4M8 11.6h.01"/></svg>',
    faq: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="6.2"/><path d="M6.4 6.2a1.7 1.7 0 1 1 2.5 1.5c-.7.4-.9.8-.9 1.5v.4M8 11.6h.01"/></svg>',
    example: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 4.2h10M3 8h7M3 11.8h10"/></svg>',
    quote: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4.2 6.5h2.6v3.2H4.2V6.5Zm5 0h2.6v3.2H9.2V6.5Z"/></svg>',
  };

  var CARET_SVG = '<svg class="fp-callout-caret" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.2 4.5 6 7.5l2.8-3"/></svg>';
  var COPY_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5"/></svg>';
  var CHECK_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="m3.2 8.4 3.1 3.1 6.5-6.8"/></svg>';

  var MENU_ICON_PATHS = {
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>',
    edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  };

  function resolveMenuIcon(name) {
    if (typeof window.Blocks !== 'undefined' && window.Blocks && window.Blocks.ui && typeof window.Blocks.ui.iconPaths === 'function') {
      var paths = window.Blocks.ui.iconPaths(name);
      if (paths) return paths;
    }
    return MENU_ICON_PATHS[name] || '';
  }

  var _previewActionsRegistered = false;
  var _lightboxState = null;
  var FIND_DEBOUNCE_MS = 120;
  var _wrapTimers = typeof WeakMap === 'function' ? new WeakMap() : null;
  var _fallbackTimers = typeof Set === 'function' ? new Set() : null;

  function resolveTimerBucket(el, fallbackRoot) {
    var host = (el && typeof el.closest === 'function' && el.closest('.fp-md-wrap')) || fallbackRoot || null;
    if (host && _wrapTimers) {
      var bucket = _wrapTimers.get(host);
      if (!bucket) {
        bucket = new Set();
        _wrapTimers.set(host, bucket);
      }
      return bucket;
    }
    return _fallbackTimers;
  }

  function trackTimer(el, fn, delay, fallbackRoot) {
    var bucket = resolveTimerBucket(el, fallbackRoot);
    var id = setTimeout(function () {
      if (bucket) bucket.delete(id);
      fn();
    }, delay);
    if (bucket) bucket.add(id);
    return id;
  }

  function untrackTimer(el, id, fallbackRoot) {
    if (id == null) return;
    clearTimeout(id);
    var bucket = resolveTimerBucket(el, fallbackRoot);
    if (bucket) bucket.delete(id);
  }

  function clearWrapTimers(wrap) {
    if (wrap && _wrapTimers) {
      var bucket = _wrapTimers.get(wrap);
      if (bucket) {
        bucket.forEach(function (id) { clearTimeout(id); });
        bucket.clear();
        _wrapTimers.delete(wrap);
      }
    }
  }

  function loadPrefs() {
    try {
      var raw = window.localStorage.getItem(PREFS_KEY);
      if (!raw) return { scale: 1, measure: 'normal' };
      var parsed = JSON.parse(raw);
      return {
        scale: (parsed && typeof parsed.scale === 'number' && parsed.scale >= 0.85 && parsed.scale <= 1.25) ? parsed.scale : 1,
        measure: (parsed && MEASURE_MAP[parsed.measure]) ? parsed.measure : 'normal',
      };
    } catch (_) {
      return { scale: 1, measure: 'normal' };
    }
  }

  function savePrefs(prefs) {
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch (_) { /* ignore private mode */ }
  }

  function applyPrefs(target, prefs) {
    if (!target) return;
    target.style.setProperty('--fp-md-scale', String(prefs.scale || 1));
    target.style.setProperty('--fp-md-measure', MEASURE_MAP[prefs.measure] || '72ch');
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function slugBase(filePath) {
    if (!filePath) return 'document.md';
    var normalized = String(filePath).replace(/\\/g, '/');
    var idx = normalized.lastIndexOf('/');
    return idx >= 0 ? normalized.slice(idx + 1) : normalized;
  }

  function copyText(text) {
    if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(function () {
        return execCommandCopy(text);
      });
    }
    return Promise.resolve(execCommandCopy(text));
  }

  function execCommandCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (_) {
      return false;
    }
  }

  // --- 1. markdown-it Safe Extensions --------------------------------------

  function installMarkdownExtensions(md) {
    if (!md || md.__anymuxMdExtInstalled) return md;
    md.__anymuxMdExtInstalled = true;

    // 1a. Safe <details> / <summary> block rule (supports html: false environments)
    if (md.block && md.block.ruler) {
      md.block.ruler.before('fence', 'fp_details', function fpDetailsRule(state, startLine, endLine, silent) {
        var pos = state.bMarks[startLine] + state.tShift[startLine];
        var max = state.eMarks[startLine];
        if (state.sCount[startLine] - state.blkIndent >= 4) return false;
        var line = state.src.slice(pos, max).trim();
        var openMatch = /^<details(\s+open(?:\s*=\s*(?:"[^"]*"|'[^']*'|true))?)?\s*>/i.exec(line);
        if (!openMatch) return false;
        if (silent) return true;

        var isOpen = !!openMatch[1];
        var afterOpen = line.slice(openMatch[0].length).trim();
        var summaryText = '';
        var inlineSingleClose = false;
        var summaryConsumedOnStart = false;

        if (afterOpen) {
          var smSameLine = /^<summary>([\s\S]*?)<\/summary>/i.exec(afterOpen);
          if (smSameLine) {
            summaryText = smSameLine[1].trim();
            summaryConsumedOnStart = true;
            var rem = afterOpen.slice(smSameLine[0].length).trim();
            if (/^<\/details>$/i.test(rem)) inlineSingleClose = true;
          }
        }

        var closeLine = startLine;
        if (!inlineSingleClose) {
          var depth = 1;
          var found = false;
          for (var ln = startLine + 1; ln < endLine; ln++) {
            var p = state.bMarks[ln] + state.tShift[ln];
            var m = state.eMarks[ln];
            var txt = state.src.slice(p, m).trim();
            if (/^<details(?:\s+open)?\s*>/i.test(txt) && !/<\/details>/i.test(txt)) depth++;
            if (/<\/details>\s*$/i.test(txt)) {
              depth--;
              if (depth <= 0) {
                closeLine = ln;
                found = true;
                break;
              }
            }
          }
          if (!found) return false;
        }

        var bodyStart = startLine + 1;
        if (!summaryConsumedOnStart && bodyStart < closeLine) {
          var nextPos = state.bMarks[bodyStart] + state.tShift[bodyStart];
          var nextMax = state.eMarks[bodyStart];
          var nextLine = state.src.slice(nextPos, nextMax).trim();
          var smNext = /^<summary>([\s\S]*?)<\/summary>$/i.exec(nextLine);
          if (smNext) {
            summaryText = smNext[1].trim();
            bodyStart += 1;
          }
        }

        var oldParent = state.parentType;
        var oldLineMax = state.lineMax;
        state.parentType = 'container';
        state.lineMax = closeLine;

        var openTok = state.push('fp_details_open', 'details', 1);
        openTok.block = true;
        openTok.attrSet('class', 'fp-md-details');
        if (isOpen) openTok.attrSet('open', '');
        openTok.map = [startLine, closeLine + 1];

        var sumOpen = state.push('fp_summary_open', 'summary', 1);
        sumOpen.block = true;
        var sumInline = state.push('inline', '', 0);
        sumInline.content = summaryText || '详细信息';
        sumInline.children = [];
        state.push('fp_summary_close', 'summary', -1);

        if (!inlineSingleClose && bodyStart < closeLine) {
          state.md.block.tokenize(state, bodyStart, closeLine);
        }

        state.push('fp_details_close', 'details', -1);
        state.parentType = oldParent;
        state.lineMax = oldLineMax;
        state.line = closeLine + 1;
        return true;
      });
    }

    // 1b. Footnote definition + reference rules ([^id]: text / [^id])
    if (md.block && md.block.ruler && md.inline && md.inline.ruler && md.core && md.core.ruler) {
      md.block.ruler.before('reference', 'fp_footnote_def', function fpFootnoteDef(state, startLine, endLine, silent) {
        var pos = state.bMarks[startLine] + state.tShift[startLine];
        var max = state.eMarks[startLine];
        if (state.sCount[startLine] - state.blkIndent >= 4) return false;
        var line = state.src.slice(pos, max);
        var m = /^\[\^([A-Za-z0-9_-]+)\]:\s*(.*)$/.exec(line);
        if (!m) return false;
        if (silent) return true;

        var id = m[1];
        var lines = [m[2]];
        var nextLine = startLine + 1;
        while (nextLine < endLine) {
          var np = state.bMarks[nextLine] + state.tShift[nextLine];
          var nm = state.eMarks[nextLine];
          var raw = state.src.slice(np, nm);
          if (!raw.trim()) {
            // Stop at blank line unless followed by indented continuation
            if (nextLine + 1 < endLine && state.sCount[nextLine + 1] - state.blkIndent >= 4) {
              lines.push('');
              nextLine++;
              continue;
            }
            break;
          }
          if (state.sCount[nextLine] - state.blkIndent >= 4 || /^\t/.test(state.src.slice(state.bMarks[nextLine], nm))) {
            lines.push(raw);
            nextLine++;
          } else {
            break;
          }
        }

        if (!state.env) state.env = {};
        if (!state.env.fpFootnotes) state.env.fpFootnotes = Object.create(null);
        state.env.fpFootnotes[id] = lines.join('\n').trim();
        state.line = nextLine;
        return true;
      });

      md.inline.ruler.before('link', 'fp_footnote_ref', function fpFootnoteRef(state, silent) {
        var start = state.pos;
        var max = state.posMax;
        if (start + 3 >= max) return false;
        if (state.src.charCodeAt(start) !== 0x5b || state.src.charCodeAt(start + 1) !== 0x5e) return false; // [^
        var close = state.src.indexOf(']', start + 2);
        if (close < 0 || close === start + 2 || close + 1 > max) return false;
        // Not a definition [^id]:
        if (close + 1 < max && state.src.charCodeAt(close + 1) === 0x3a) return false;
        var id = state.src.slice(start + 2, close);
        if (!/^[A-Za-z0-9_-]+$/.test(id)) return false;

        var env = state.env || {};
        if (!env.fpFootnotes || !(id in env.fpFootnotes)) return false;
        if (silent) return true;

        if (!env.fpFootnoteOrder) env.fpFootnoteOrder = [];
        if (!env.fpFootnoteCounts) env.fpFootnoteCounts = Object.create(null);
        var idx = env.fpFootnoteOrder.indexOf(id);
        if (idx < 0) {
          env.fpFootnoteOrder.push(id);
          idx = env.fpFootnoteOrder.length - 1;
        }
        var num = idx + 1;
        var occ = (env.fpFootnoteCounts[id] || 0) + 1;
        env.fpFootnoteCounts[id] = occ;

        var openSup = state.push('fp_fn_ref_open', 'sup', 1);
        openSup.attrSet('class', 'fp-md-fn-ref');
        var linkOpen = state.push('fp_fn_link_open', 'a', 1);
        linkOpen.attrSet('href', '#fp-fn-' + id);
        linkOpen.attrSet('id', 'fp-fnref-' + id + '-' + occ);
        linkOpen.attrSet('data-fn-target', 'fp-fn-' + id);
        var txt = state.push('text', '', 0);
        txt.content = '[' + num + ']';
        state.push('fp_fn_link_close', 'a', -1);
        state.push('fp_fn_ref_close', 'sup', -1);

        state.pos = close + 1;
        return true;
      });

      md.core.ruler.after('inline', 'fp_footnote_tail', function fpFootnoteTail(state) {
        var env = state.env;
        if (!env || !env.fpFootnoteOrder || !env.fpFootnoteOrder.length) return;
        var Token = state.Token;

        var secOpen = new Token('fp_footnotes_open', 'section', 1);
        secOpen.block = true;
        secOpen.attrSet('class', 'fp-md-footnotes');
        secOpen.attrSet('aria-label', '脚注');
        state.tokens.push(secOpen);

        var olOpen = new Token('ordered_list_open', 'ol', 1);
        state.tokens.push(olOpen);

        env.fpFootnoteOrder.forEach(function (id) {
          var liOpen = new Token('list_item_open', 'li', 1);
          liOpen.attrSet('id', 'fp-fn-' + id);
          state.tokens.push(liOpen);

          var pOpen = new Token('paragraph_open', 'p', 1);
          state.tokens.push(pOpen);

          var inlineTok = new Token('inline', '', 0);
          inlineTok.content = (env.fpFootnotes[id] || '') + ' ';
          inlineTok.children = [];
          md.inline.parse(inlineTok.content, md, env, inlineTok.children);
          state.tokens.push(inlineTok);

          var backOpen = new Token('fp_fn_back_open', 'a', 1);
          backOpen.attrSet('class', 'fp-md-fn-back');
          backOpen.attrSet('href', '#fp-fnref-' + id + '-1');
          backOpen.attrSet('data-fn-target', 'fp-fnref-' + id + '-1');
          backOpen.attrSet('aria-label', '返回正文引用处');
          var backTxt = new Token('text', '', 0);
          backTxt.content = ' ↩';
          state.tokens.push(backOpen, backTxt, new Token('fp_fn_back_close', 'a', -1));

          state.tokens.push(new Token('paragraph_close', 'p', -1));
          state.tokens.push(new Token('list_item_close', 'li', -1));
        });

        state.tokens.push(new Token('ordered_list_close', 'ol', -1));
        state.tokens.push(new Token('fp_footnotes_close', 'section', -1));
      });

      // 1c. CJK ZWSP sentinel cleanup after inline parsing when preprocessed
      md.core.ruler.after('fp_footnote_tail', 'fp_cjk_zwsp_cleanup', function fpCjkZwspCleanup(state) {
        if (!state.env || !state.env.anymuxCjkPreprocessed) return;
        function cleanTokens(tokens) {
          if (!tokens) return;
          for (var i = 0; i < tokens.length; i++) {
            var tok = tokens[i];
            if (tok.type === 'text' && tok.content && tok.content.indexOf('\u200B') >= 0) {
              tok.content = tok.content.replace(/\u200B/g, '');
            }
            if (tok.children && tok.children.length) cleanTokens(tok.children);
          }
        }
        cleanTokens(state.tokens);
      });
    }

    return md;
  }

  // --- 2. Post-Render DOM Fragment Enhancement ----------------------------

  function upgradeCallouts(root) {
    root.querySelectorAll('.fp-callout').forEach(function (bq) {
      if (bq.dataset.fpCalloutUpgraded === '1') return;
      bq.dataset.fpCalloutUpgraded = '1';

      var typeMatch = /\bfp-callout-([a-z0-9-]+)\b/.exec(bq.className);
      var type = typeMatch ? typeMatch[1] : 'note';
      var iconEl = bq.querySelector('.fp-callout-icon');
      if (iconEl && CALLOUT_ICONS[type]) {
        iconEl.innerHTML = CALLOUT_ICONS[type];
      }

      var fold = bq.getAttribute('data-fp-callout-fold');
      if (fold === '-' || fold === '+') {
        bq.classList.add('is-collapsible');
        if (fold === '-') bq.classList.add('is-collapsed');
        var titleEl = bq.querySelector('.fp-callout-title');
        if (titleEl) {
          titleEl.setAttribute('role', 'button');
          titleEl.setAttribute('tabindex', '0');
          titleEl.setAttribute('aria-expanded', fold === '-' ? 'false' : 'true');
          if (!titleEl.querySelector('.fp-callout-caret')) {
            titleEl.insertAdjacentHTML('beforeend', CARET_SVG);
          }
          var toggle = function () {
            var collapsed = bq.classList.toggle('is-collapsed');
            titleEl.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
          };
          titleEl.addEventListener('click', toggle);
          titleEl.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggle();
            }
          });
        }
      }
    });
  }

  function upgradeCodeBlocks(root) {
    root.querySelectorAll('pre').forEach(function (pre) {
      if (pre.closest('.fp-md-code-block, .fp-mermaid-card, .fp-svg-embed, .fp-md-source-view')) return;
      var code = pre.querySelector('code');
      if (code && code.classList.contains('language-mermaid')) return;
      if (pre.dataset.fpCodeUpgraded === '1') return;
      pre.dataset.fpCodeUpgraded = '1';

      var langMatch = code ? /\blanguage-([a-zA-Z0-9_+-]+)\b/.exec(code.className || '') : null;
      var lang = langMatch ? langMatch[1] : 'text';
      var text = code ? (code.textContent || '') : (pre.textContent || '');
      var lineCount = text ? text.replace(/\n$/, '').split('\n').length : 0;

      var wrap = document.createElement('div');
      wrap.className = 'fp-md-code-block';

      var bar = document.createElement('div');
      bar.className = 'fp-md-code-bar';

      var langSpan = document.createElement('span');
      langSpan.className = 'fp-md-code-lang';
      langSpan.textContent = lang;
      bar.appendChild(langSpan);

      var actions = document.createElement('div');
      actions.className = 'fp-md-code-actions';

      var wrapBtn = document.createElement('button');
      wrapBtn.type = 'button';
      wrapBtn.className = 'fp-md-code-btn';
      wrapBtn.textContent = '换行';
      wrapBtn.setAttribute('aria-pressed', 'false');
      wrapBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var active = wrap.classList.toggle('is-wrapped');
        wrapBtn.classList.toggle('is-active', active);
        wrapBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      actions.appendChild(wrapBtn);

      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'fp-md-code-btn';
      copyBtn.innerHTML = COPY_SVG + '<span>复制</span>';
      var copyTimer = null;
      copyBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var wasConnected = !!copyBtn.isConnected;
        var curText = code ? (code.textContent || '') : (pre.textContent || '');
        copyText(curText).then(function () {
          if (wasConnected && !copyBtn.isConnected) return;
          copyBtn.classList.add('is-copied');
          copyBtn.innerHTML = CHECK_SVG + '<span>已复制</span>';
          untrackTimer(copyBtn, copyTimer, root);
          copyTimer = trackTimer(copyBtn, function () {
            copyTimer = null;
            copyBtn.classList.remove('is-copied');
            copyBtn.innerHTML = COPY_SVG + '<span>复制</span>';
          }, 1600, root);
        });
      });
      actions.appendChild(copyBtn);

      bar.appendChild(actions);

      if (pre.parentNode) {
        pre.parentNode.insertBefore(wrap, pre);
      }
      wrap.appendChild(bar);
      wrap.appendChild(pre);

      if (lineCount > 40) {
        wrap.classList.add('is-long-collapsed');
        var foldBtn = document.createElement('button');
        foldBtn.type = 'button';
        foldBtn.className = 'fp-md-code-fold-btn';
        foldBtn.textContent = '展开全部 ' + lineCount + ' 行';
        foldBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          var collapsed = wrap.classList.toggle('is-long-collapsed');
          foldBtn.textContent = collapsed ? ('展开全部 ' + lineCount + ' 行') : '收起代码块';
        });
        wrap.appendChild(foldBtn);
      }
    });
  }

  function upgradeTables(root) {
    root.querySelectorAll('table').forEach(function (table) {
      if (table.closest('.fp-md-table-wrap, .fp-frontmatter, svg')) return;
      var wrap = document.createElement('div');
      wrap.className = 'fp-md-table-wrap';
      if (table.parentNode) {
        table.parentNode.insertBefore(wrap, table);
        wrap.appendChild(table);
      }
    });
  }

  function upgradeFrontmatter(root) {
    root.querySelectorAll('.fp-frontmatter').forEach(function (fm) {
      if (fm.dataset.fpFmUpgraded === '1') return;
      fm.dataset.fpFmUpgraded = '1';

      var rows = fm.querySelectorAll('tr, .fp-fm-row');
      var count = rows.length;
      if (count < 1) return;

      var rowsBox = document.createElement('div');
      rowsBox.className = 'fp-fm-rows';
      while (fm.firstChild) {
        rowsBox.appendChild(fm.firstChild);
      }
      fm.appendChild(rowsBox);

      if (count >= 3) {
        fm.classList.add('fp-fm-collapsible', 'is-collapsed');
        var toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'fp-fm-toggle';
        toggle.setAttribute('aria-expanded', 'false');
        toggle.innerHTML = '<span>文档元数据 · ' + count + ' 项</span><span class="fp-fm-chev">▾</span>';
        toggle.addEventListener('click', function () {
          var collapsed = fm.classList.toggle('is-collapsed');
          toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        });
        fm.insertBefore(toggle, rowsBox);
      }
    });
  }

  function syncTaskItems(root) {
    root.querySelectorAll('.fp-task-checkbox').forEach(function (cb) {
      var li = cb.closest('.fp-task-item') || cb.closest('li');
      if (li) {
        li.classList.toggle('is-done', !!cb.checked);
      }
      if (cb.dataset.fpTaskSynced !== '1') {
        cb.dataset.fpTaskSynced = '1';
        cb.addEventListener('change', function () {
          var parentLi = cb.closest('.fp-task-item') || cb.closest('li');
          if (parentLi) parentLi.classList.toggle('is-done', !!cb.checked);
          var mdWrap = cb.closest('.fp-md-wrap');
          if (mdWrap) mdWrap.dispatchEvent(new CustomEvent('fp:md-tasks-updated'));
        });
      }
    });
  }

  function bindFootnotes(root) {
    root.querySelectorAll('a[data-fn-target]').forEach(function (link) {
      if (link.dataset.fpFnBound === '1') return;
      link.dataset.fpFnBound = '1';
      link.addEventListener('click', function (e) {
        var targetId = link.getAttribute('data-fn-target');
        if (!targetId) return;
        var container = root.closest('.fp-md-wrap') || document;
        var target = container.querySelector('#' + (window.CSS && CSS.escape ? CSS.escape(targetId) : targetId));
        if (!target) return;
        e.preventDefault();
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        target.classList.remove('fp-md-jump-highlight');
        void target.offsetWidth;
        target.classList.add('fp-md-jump-highlight');
        if (target.__fpFnHighlightTimer != null) {
          untrackTimer(link, target.__fpFnHighlightTimer, root);
          target.__fpFnHighlightTimer = null;
        }
        target.__fpFnHighlightTimer = trackTimer(link, function () {
          target.__fpFnHighlightTimer = null;
          target.classList.remove('fp-md-jump-highlight');
        }, 1800, root);
      });
    });
  }

  function openImageLightbox(img) {
    if (!img || !img.src) return;
    if (_lightboxState && _lightboxState.close) _lightboxState.close();

    var useDialog = typeof HTMLDialogElement !== 'undefined' && typeof document.createElement('dialog').showModal === 'function';
    var host = document.createElement(useDialog ? 'dialog' : 'div');
    host.className = 'fp-md-img-dialog';
    host.setAttribute('aria-label', '图片预览');
    if (!useDialog) {
      host.setAttribute('role', 'dialog');
      host.setAttribute('aria-modal', 'true');
    }

    var scale = 1;
    var lightBg = false;
    host.innerHTML =
      '<div class="fp-md-img-dialog-panel">' +
      '  <div class="fp-md-img-stage">' +
      '    <img alt="" />' +
      '  </div>' +
      '  <div class="fp-md-img-controls">' +
      '    <button type="button" class="fp-md-cap-btn" data-act="zoom-out">缩小 -</button>' +
      '    <button type="button" class="fp-md-cap-btn" data-act="zoom-reset">1:1</button>' +
      '    <button type="button" class="fp-md-cap-btn" data-act="zoom-in">放大 +</button>' +
      '    <button type="button" class="fp-md-cap-btn" data-act="bg-toggle" aria-pressed="false">白底</button>' +
      '    <button type="button" class="fp-md-cap-btn" data-act="close">关闭 Esc</button>' +
      '  </div>' +
      '</div>';

    var stage = host.querySelector('.fp-md-img-stage');
    var previewImg = stage.querySelector('img');
    previewImg.src = img.currentSrc || img.src;
    previewImg.alt = img.alt || '';

    function updateTransform() {
      previewImg.style.transform = 'scale(' + scale.toFixed(2) + ')';
    }

    var closed = false;
    function close() {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      if (useDialog && host.open) {
        try { host.close(); } catch (_) { /* ignore */ }
      }
      host.remove();
      _lightboxState = null;
    }

    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    }

    if (useDialog) {
      host.addEventListener('cancel', function (e) {
        e.preventDefault();
        close();
      });
    }

    host.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-act]');
      if (btn) {
        var act = btn.dataset.act;
        if (act === 'zoom-in') { scale = Math.min(4, scale + 0.25); updateTransform(); }
        else if (act === 'zoom-out') { scale = Math.max(0.25, scale - 0.25); updateTransform(); }
        else if (act === 'zoom-reset') { scale = 1; updateTransform(); }
        else if (act === 'bg-toggle') {
          lightBg = !lightBg;
          stage.classList.toggle('is-light-bg', lightBg);
          btn.classList.toggle('is-active', lightBg);
          btn.setAttribute('aria-pressed', lightBg ? 'true' : 'false');
        } else if (act === 'close') {
          close();
        }
        return;
      }
      if (e.target === host) close();
    });

    document.body.appendChild(host);
    document.addEventListener('keydown', onKey, true);
    if (useDialog) host.showModal();
    _lightboxState = { close: close, el: host };
  }

  function bindRasterImages(root) {
    root.querySelectorAll('img').forEach(function (img) {
      if (img.classList.contains('fp-svg-embed-img')) return;
      if (img.closest('.fp-mermaid-card, .fp-svg-inline, svg')) return;
      if (img.dataset.fpImgBound === '1') return;
      img.dataset.fpImgBound = '1';
      img.addEventListener('click', function (e) {
        e.stopPropagation();
        openImageLightbox(img);
      });
    });
  }

  function enhanceFragment(root) {
    if (!root) return;
    upgradeCallouts(root);
    upgradeCodeBlocks(root);
    upgradeTables(root);
    upgradeFrontmatter(root);
    syncTaskItems(root);
    bindFootnotes(root);
    bindRasterImages(root);
  }

  // --- 3. Shell Enhancements (Outline, Minimap, Find, Source, Prefs, Edit) --

  function mountShellEnhancements(opts) {
    if (!opts || !opts.wrap) return function () {};
    var shell = opts.shell || opts.wrap;
    var wrap = opts.wrap;
    var outlineCtrl = opts.outlineCtrl || null;
    var outlineItems = Array.isArray(opts.outlineItems) ? opts.outlineItems : [];
    var filePath = opts.filePath || '';
    var paneId = opts.paneId || '';
    var readOnly = !!opts.readOnly;
    var rawContent = typeof opts.rawContent === 'string' ? opts.rawContent : '';
    var mountSection = typeof opts.mountSection === 'function' ? opts.mountSection : null;

    var cleanups = [];
    var addedShellClass = !shell.classList.contains('fp-md-shell');
    shell.classList.add('fp-md-shell');
    if (addedShellClass) {
      cleanups.push(function () {
        shell.classList.remove('fp-md-shell');
      });
    }

    var prefs = loadPrefs();
    applyPrefs(wrap, prefs);

    // 3a. Header outline file chip + task progress chip
    var taskStatEl = null;
    var fileChipEl = null;

    function updateTaskStat() {
      if (!taskStatEl) return;
      var boxes = wrap.querySelectorAll('.fp-task-checkbox');
      // Include raw counts when document has unhydrated sections
      var done = 0;
      var total = boxes.length;
      if (total > 0) {
        boxes.forEach(function (cb) { if (cb.checked) done++; });
      } else if (rawContent) {
        var matches = rawContent.match(/^[ \t]*[-*+]\s+\[[ xX]\]\s/gm);
        if (matches && matches.length) {
          total = matches.length;
          matches.forEach(function (m) { if (/\[[xX]\]/.test(m)) done++; });
        }
      }
      if (!total) {
        taskStatEl.hidden = true;
        return;
      }
      taskStatEl.hidden = false;
      taskStatEl.textContent = '✓ ' + done + '/' + total;
    }

    var outlineBar = outlineCtrl && (outlineCtrl.element || outlineCtrl.bar);
    if (outlineBar) {
      if (filePath && !outlineBar.querySelector('.fp-md-outline-file')) {
        fileChipEl = document.createElement('button');
        fileChipEl.type = 'button';
        fileChipEl.className = 'fp-md-outline-file';
        fileChipEl.textContent = slugBase(filePath);
        fileChipEl.title = filePath;
        fileChipEl.addEventListener('click', function () {
          wrap.scrollTop = 0;
        });
        outlineBar.insertBefore(fileChipEl, outlineBar.firstChild);
        cleanups.push(function () { fileChipEl.remove(); });
      }

      taskStatEl = document.createElement('span');
      taskStatEl.className = 'fp-md-task-stat';
      taskStatEl.hidden = true;
      outlineBar.appendChild(taskStatEl);
      updateTaskStat();

      var onTaskUpdated = function () { updateTaskStat(); };
      wrap.addEventListener('fp:md-tasks-updated', onTaskUpdated);
      cleanups.push(function () {
        wrap.removeEventListener('fp:md-tasks-updated', onTaskUpdated);
        if (taskStatEl) taskStatEl.remove();
      });
    }

    // 3b. Wide Minimap TOC rail
    var minimapEl = null;
    if (outlineItems.length >= 2) {
      minimapEl = document.createElement('aside');
      minimapEl.className = 'fp-md-minimap';
      minimapEl.setAttribute('aria-label', '文档导航');

      var barsBox = document.createElement('div');
      barsBox.className = 'fp-md-minimap-bars';
      var flyout = document.createElement('div');
      flyout.className = 'fp-md-minimap-flyout';

      var capped = outlineItems.slice(0, 48);
      var barEls = [];
      var flyItems = [];

      function getOutlineItemEl(item) {
        if (!item) return null;
        return typeof item.getElement === 'function' ? item.getElement() : item.el;
      }

      function findOutlineTargetById(id) {
        if (!id) return null;
        var escId = (window.CSS && typeof CSS.escape === 'function')
          ? CSS.escape(id)
          : String(id).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
        return wrap.querySelector('#' + escId);
      }

      function jumpToOutlineItem(item) {
        if (!item) return;
        if (mountSection && typeof item.sectionIndex === 'number' && item.sectionIndex >= 0) {
          mountSection(item.sectionIndex);
        }
        var target = getOutlineItemEl(item);
        if ((!target || !target.isConnected) && item.id) {
          target = findOutlineTargetById(item.id);
        }
        if (target && item.id && target.id !== item.id) {
          var exact = findOutlineTargetById(item.id);
          if (exact) target = exact;
        }
        if (target && typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }

      capped.forEach(function (item, idx) {
        var lvl = Math.min(3, Math.max(1, Number(item.level || 1)));
        var label = item.title || item.text || '';
        var barBtn = document.createElement('button');
        barBtn.type = 'button';
        barBtn.className = 'fp-md-minimap-bar';
        barBtn.setAttribute('data-level', String(lvl));
        barBtn.setAttribute('aria-label', label || ('第 ' + (idx + 1) + ' 节'));
        barBtn.title = label;
        barBtn.addEventListener('click', function () { jumpToOutlineItem(item); });
        barsBox.appendChild(barBtn);
        barEls.push(barBtn);

        var rowBtn = document.createElement('button');
        rowBtn.type = 'button';
        rowBtn.className = 'fp-md-minimap-item';
        rowBtn.setAttribute('data-level', String(lvl));
        rowBtn.textContent = label;
        rowBtn.addEventListener('click', function () { jumpToOutlineItem(item); });
        flyout.appendChild(rowBtn);
        flyItems.push(rowBtn);
      });

      minimapEl.appendChild(barsBox);
      minimapEl.appendChild(flyout);
      shell.appendChild(minimapEl);
      shell.classList.add('has-md-minimap');

      var lastActiveIdx = -1;
      var syncMinimapActive = function () {
        var top = wrap.scrollTop + 48;
        var activeIdx = 0;
        for (var i = 0; i < capped.length; i++) {
          var hEl = getOutlineItemEl(capped[i]);
          if (hEl && hEl.isConnected && hEl.offsetTop <= top) activeIdx = i;
        }
        if (activeIdx === lastActiveIdx) return;
        if (lastActiveIdx >= 0 && lastActiveIdx < barEls.length) {
          barEls[lastActiveIdx].classList.remove('is-active');
          barEls[lastActiveIdx].removeAttribute('aria-current');
          flyItems[lastActiveIdx].classList.remove('is-active');
          flyItems[lastActiveIdx].removeAttribute('aria-current');
        }
        lastActiveIdx = activeIdx;
        if (activeIdx >= 0 && activeIdx < barEls.length) {
          barEls[activeIdx].classList.add('is-active');
          barEls[activeIdx].setAttribute('aria-current', 'location');
          flyItems[activeIdx].classList.add('is-active');
          flyItems[activeIdx].setAttribute('aria-current', 'location');
        }
      };
      var minimapRafId = null;
      var minimapRafFallback = false;
      var minimapDisposed = false;
      var cancelMinimapRaf = function () {
        if (minimapRafId == null) return;
        if (minimapRafFallback) {
          clearTimeout(minimapRafId);
        } else if (typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(minimapRafId);
        }
        minimapRafId = null;
        minimapRafFallback = false;
      };
      var onMinimapScroll = function () {
        if (minimapDisposed || minimapRafId != null) return;
        if (typeof window.requestAnimationFrame === 'function') {
          minimapRafFallback = false;
          minimapRafId = window.requestAnimationFrame(function () {
            minimapRafId = null;
            if (!minimapDisposed) syncMinimapActive();
          });
        } else {
          minimapRafFallback = true;
          minimapRafId = setTimeout(function () {
            minimapRafId = null;
            minimapRafFallback = false;
            if (!minimapDisposed) syncMinimapActive();
          }, 16);
        }
      };
      wrap.addEventListener('scroll', onMinimapScroll, { passive: true });
      syncMinimapActive();
      cleanups.push(function () {
        minimapDisposed = true;
        cancelMinimapRaf();
        wrap.removeEventListener('scroll', onMinimapScroll);
        shell.classList.remove('has-md-minimap');
        minimapEl.remove();
      });
    }

    // 3c. In-doc Find Bar (Mod+F + progressive section hydration + Highlight API)
    var findBarEl = null;
    var findInputEl = null;
    var findCountEl = null;
    var findTimer = null;
    var findDisposed = false;
    var allSectionsHydrated = !mountSection;
    var rawContentLower = null;
    var findState = { matches: [], idx: -1, query: '' };
    var HIGHLIGHT_NAME = 'fp-md-search';
    var HIGHLIGHT_ACTIVE_NAME = 'fp-md-search-active';

    function cancelFindTimer() {
      if (findTimer != null) {
        clearTimeout(findTimer);
        findTimer = null;
      }
    }

    function getPendingSectionRawText(sec, idx) {
      if (opts.sections && opts.sections[idx] && typeof opts.sections[idx].text === 'string') {
        return opts.sections[idx].text;
      }
      if (sec && typeof sec.__fpRawText === 'string') return sec.__fpRawText;
      if (sec && typeof sec.getAttribute === 'function') {
        var attr = sec.getAttribute('data-fp-raw-text');
        if (attr != null) return attr;
      }
      if (sec && sec.dataset && typeof sec.dataset.fpSectionText === 'string') {
        return sec.dataset.fpSectionText;
      }
      return null;
    }

    function clearFindHighlights() {
      if (typeof CSS !== 'undefined' && CSS.highlights && typeof CSS.highlights.delete === 'function') {
        CSS.highlights.delete(HIGHLIGHT_NAME);
        CSS.highlights.delete(HIGHLIGHT_ACTIVE_NAME);
      }
      wrap.querySelectorAll('mark.fp-md-find-hit').forEach(function (mark) {
        var parent = mark.parentNode;
        if (!parent) return;
        parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
        parent.normalize();
      });
    }

    function runFind(query, jumpNext) {
      cancelFindTimer();
      clearFindHighlights();
      findState.query = query;
      findState.matches = [];
      findState.idx = -1;
      var q = (query || '').trim().toLowerCase();
      if (!q) {
        if (findCountEl) findCountEl.textContent = '0/0';
        return;
      }

      // First ensure progressive sections containing matches get hydrated when navigating
      if (!allSectionsHydrated && mountSection) {
        var pendingNodes = wrap.querySelectorAll('.fp-md-section.is-pending');
        if (!pendingNodes.length) {
          allSectionsHydrated = true;
        } else {
          var toHydrate = [];
          var skippedAny = false;
          var rawMatchPossible = true;
          if (rawContent) {
            if (rawContentLower === null) rawContentLower = rawContent.toLowerCase();
            if (rawContentLower.indexOf(q) === -1 && rawContentLower.indexOf('&') === -1) {
              rawMatchPossible = false;
            }
          }
          pendingNodes.forEach(function (sec) {
            var rawIdx = sec.getAttribute('data-fp-section-index');
            if (rawIdx == null || rawIdx === '') rawIdx = sec.getAttribute('data-fp-section');
            if (rawIdx == null || rawIdx === '') return;
            var idx = Number(rawIdx);
            if (Number.isNaN(idx)) return;
            var secText = getPendingSectionRawText(sec, idx);
            if (secText !== null) {
              if (secText.toLowerCase().indexOf(q) !== -1) {
                toHydrate.push(idx);
              } else {
                skippedAny = true;
              }
            } else if (rawMatchPossible) {
              toHydrate.push(idx);
            } else {
              skippedAny = true;
            }
          });
          for (var p = 0; p < toHydrate.length; p++) {
            mountSection(toHydrate[p]);
          }
          if (!skippedAny && !wrap.querySelector('.fp-md-section.is-pending')) {
            allSectionsHydrated = true;
          }
        }
      }

      var supportsCustomHighlight = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined' && typeof Range !== 'undefined';
      var walker = document.createTreeWalker(wrap, NodeFilter.SHOW_TEXT, {
        acceptNode: function (node) {
          if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          var p = node.parentElement;
          if (!p) return NodeFilter.FILTER_REJECT;
          if (p.closest('.fp-md-code-bar, .fp-md-minimap, .fp-md-find-bar, .fp-md-float-capsule, .fp-md-review-rail')) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      });

      var textNodes = [];
      var n;
      while ((n = walker.nextNode())) textNodes.push(n);

      var ranges = [];
      textNodes.forEach(function (tn) {
        var val = tn.nodeValue;
        var lower = val.toLowerCase();
        var from = 0;
        while (true) {
          var pos = lower.indexOf(q, from);
          if (pos < 0) break;
          if (supportsCustomHighlight) {
            var r = document.createRange();
            r.setStart(tn, pos);
            r.setEnd(tn, pos + q.length);
            ranges.push(r);
          } else {
            ranges.push({ node: tn, start: pos, end: pos + q.length });
          }
          from = pos + q.length;
        }
      });

      if (supportsCustomHighlight) {
        if (ranges.length) {
          try {
            var hl = new Highlight();
            ranges.forEach(function (r) { hl.add(r); });
            CSS.highlights.set(HIGHLIGHT_NAME, hl);
          } catch (_) { /* ignore */ }
        }
        findState.matches = ranges;
      } else {
        // Mark fallback (process back-to-front per node)
        var byNode = new Map();
        ranges.forEach(function (item) {
          if (!byNode.has(item.node)) byNode.set(item.node, []);
          byNode.get(item.node).push(item);
        });
        var marks = [];
        byNode.forEach(function (list, tn) {
          for (var i = list.length - 1; i >= 0; i--) {
            var seg = list[i];
            var after = tn.splitText(seg.end);
            var matchNode = tn.splitText(seg.start);
            var mark = document.createElement('mark');
            mark.className = 'fp-md-find-hit';
            mark.textContent = matchNode.nodeValue;
            matchNode.parentNode.replaceChild(mark, matchNode);
            marks.unshift(mark);
            void after;
          }
        });
        findState.matches = marks;
      }

      if (findState.matches.length) {
        findState.idx = jumpNext ? 0 : 0;
        focusFindMatch(0);
      } else if (findCountEl) {
        findCountEl.textContent = '0/0';
      }
    }

    function focusFindMatch(idx) {
      var list = findState.matches;
      if (!list.length) {
        if (typeof CSS !== 'undefined' && CSS.highlights && typeof CSS.highlights.delete === 'function') {
          CSS.highlights.delete(HIGHLIGHT_ACTIVE_NAME);
        }
        if (findCountEl) findCountEl.textContent = '0/0';
        return;
      }
      findState.idx = ((idx % list.length) + list.length) % list.length;
      if (findCountEl) findCountEl.textContent = (findState.idx + 1) + '/' + list.length;
      var cur = list[findState.idx];
      if (cur && cur.nodeType === 1) {
        list.forEach(function (m, i) { m.classList.toggle('is-current', i === findState.idx); });
        if (typeof cur.scrollIntoView === 'function') cur.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if (cur && cur.startContainer && cur.startContainer.parentElement) {
        if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined') {
          try {
            var activeHl = new Highlight();
            activeHl.add(cur);
            CSS.highlights.set(HIGHLIGHT_ACTIVE_NAME, activeHl);
          } catch (_) { /* ignore */ }
        }
        var host = cur.startContainer.parentElement;
        if (typeof host.scrollIntoView === 'function') host.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }

    function closeFindBar() {
      cancelFindTimer();
      if (!findBarEl) return;
      findBarEl.hidden = true;
      clearFindHighlights();
    }

    function scheduleFind(query) {
      cancelFindTimer();
      if (!String(query || '').trim()) {
        runFind('', false);
        return;
      }
      findTimer = setTimeout(function () {
        findTimer = null;
        if (!findDisposed && findBarEl && !findBarEl.hidden) {
          runFind(findInputEl ? findInputEl.value : query, true);
        }
      }, FIND_DEBOUNCE_MS);
    }

    function flushPendingFind(jumpLast) {
      var curVal = findInputEl ? findInputEl.value : '';
      if (findTimer != null || curVal !== findState.query) {
        cancelFindTimer();
        runFind(curVal, true);
        if (jumpLast && findState.matches.length > 1) {
          focusFindMatch(findState.matches.length - 1);
        }
        return true;
      }
      return false;
    }

    function openFindBar() {
      if (!findBarEl) {
        findBarEl = document.createElement('div');
        findBarEl.className = 'fp-md-find-bar';
        findBarEl.innerHTML =
          '<input class="fp-md-find-input" type="search" placeholder="文档内查找…" aria-label="文档内查找" />' +
          '<span class="fp-md-find-count">0/0</span>' +
          '<button type="button" class="fp-md-find-btn" data-act="prev" aria-label="上一个">↑</button>' +
          '<button type="button" class="fp-md-find-btn" data-act="next" aria-label="下一个">↓</button>' +
          '<button type="button" class="fp-md-find-btn" data-act="close" aria-label="关闭查找">✕</button>';
        shell.appendChild(findBarEl);

        findInputEl = findBarEl.querySelector('.fp-md-find-input');
        findCountEl = findBarEl.querySelector('.fp-md-find-count');

        findInputEl.addEventListener('input', function () {
          scheduleFind(findInputEl.value);
        });
        findInputEl.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (!flushPendingFind(!!e.shiftKey)) {
              focusFindMatch(findState.idx + (e.shiftKey ? -1 : 1));
            }
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeFindBar();
          }
        });
        findBarEl.addEventListener('click', function (e) {
          var btn = e.target.closest('button[data-act]');
          if (!btn) return;
          if (btn.dataset.act === 'prev') {
            if (!flushPendingFind(true)) focusFindMatch(findState.idx - 1);
          } else if (btn.dataset.act === 'next') {
            if (!flushPendingFind(false)) focusFindMatch(findState.idx + 1);
          } else if (btn.dataset.act === 'close') {
            closeFindBar();
          }
        });
        cleanups.push(function () {
          findDisposed = true;
          cancelFindTimer();
          clearFindHighlights();
          findBarEl.remove();
        });
      }
      findBarEl.hidden = false;
      findInputEl.focus();
      if (findInputEl.value) runFind(findInputEl.value, false);
    }

    // 3d. Source toggle view
    var sourceViewEl = null;
    function toggleSourceView(forceState) {
      var wantOpen = typeof forceState === 'boolean' ? forceState : !(sourceViewEl && !sourceViewEl.hidden);
      if (wantOpen) {
        if (!sourceViewEl) {
          sourceViewEl = document.createElement('div');
          sourceViewEl.className = 'fp-md-source-view';
          var pre = document.createElement('pre');
          var code = document.createElement('code');
          code.textContent = rawContent;
          pre.appendChild(code);
          sourceViewEl.appendChild(pre);
          shell.appendChild(sourceViewEl);
          cleanups.push(function () { sourceViewEl.remove(); });
        }
        sourceViewEl.hidden = false;
        wrap.hidden = true;
        shell.classList.add('is-md-source-view');
      } else if (sourceViewEl) {
        sourceViewEl.hidden = true;
        wrap.hidden = false;
        shell.classList.remove('is-md-source-view');
      }
      return wantOpen;
    }
    cleanups.push(function () { shell.classList.remove('is-md-source-view'); });

    shell.__fpOpenMdFind = openFindBar;
    shell.__fpToggleMdSource = toggleSourceView;
    shell.__fpCyclePrefs = function () {
      var order = ['normal', 'wide', 'narrow'];
      var next = order[(order.indexOf(prefs.measure) + 1) % order.length];
      prefs.measure = next;
      savePrefs(prefs);
      applyPrefs(wrap, prefs);
      return prefs;
    };

    // 3e. Capture-phase Mod+F and Escape handling scoped to topmost overlay
    function isTopmostShell() {
      if (!shell.isConnected) return false;
      var overlay = shell.closest('.fp-overlay');
      if (!overlay) return true;
      var overlays = document.querySelectorAll('.fp-overlay');
      return overlays.length > 0 && overlays[overlays.length - 1] === overlay;
    }

    function onDocKeydown(e) {
      if (!isTopmostShell()) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key && e.key.toLowerCase() === 'f') {
        if (shell.closest('.fp-body') && shell.closest('.fp-body').querySelector('[data-fp-hold-refresh]')) return;
        e.preventDefault();
        e.stopPropagation();
        openFindBar();
        return;
      }
      if (e.key === 'Escape' && findBarEl && !findBarEl.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeFindBar();
      }
    }
    document.addEventListener('keydown', onDocKeydown, true);
    cleanups.push(function () {
      document.removeEventListener('keydown', onDocKeydown, true);
    });

    // 3f. Double-click paragraph to open headless editor when editable
    if (!readOnly) {
      var onDblClick = function (e) {
        var targetEl = e && e.target ? (e.target.nodeType === 1 ? e.target : e.target.parentElement) : null;
        if (!targetEl || (typeof targetEl.closest === 'function' && targetEl.closest('a, button, input, textarea, select, summary, img, .fp-md-code-bar, .fp-md-find-bar, .fp-md-float-capsule, .fp-md-review-rail, .fp-md-minimap, .fp-fm-toggle, .fp-callout-title'))) return;
        var overlay = shell.closest('.fp-overlay') || document;
        var editBtn = overlay.querySelector('[data-fp-action="edit"], .fp-edit-btn');
        if (editBtn && typeof editBtn.click === 'function') {
          editBtn.click();
          return;
        }
        var curFile = null;
        try {
          curFile = typeof opts.getFile === 'function' ? opts.getFile() : opts.file;
        } catch (_) {
          curFile = opts.file || null;
        }
        if (curFile && curFile.rawContent == null && typeof rawContent === 'string') {
          curFile = Object.assign({}, curFile, { rawContent: rawContent });
        }
        var targetHost = opts.body || shell.parentElement;
        if (window.AnymuxMarkdown && typeof window.AnymuxMarkdown.openEditor === 'function' && curFile && targetHost) {
          try {
            window.AnymuxMarkdown.openEditor(targetHost, curFile, opts.refresh);
          } catch (_) { /* ignore unavailable editor host */ }
        }
      };
      wrap.addEventListener('dblclick', onDblClick);
      cleanups.push(function () { wrap.removeEventListener('dblclick', onDblClick); });
    }

    // 3g. Mount adaptive Review Rail & Selection Capsule
    if (window.AnymuxMarkdownReview && typeof window.AnymuxMarkdownReview.mount === 'function') {
      var disposeReview = window.AnymuxMarkdownReview.mount({
        shell: shell,
        wrap: wrap,
        filePath: filePath,
        paneId: paneId,
        readOnly: readOnly,
      });
      if (typeof disposeReview === 'function') cleanups.push(disposeReview);
    }

    // 3h. Register lightweight preview actions once if Blocks API available
    if (!_previewActionsRegistered && typeof window.Blocks !== 'undefined' && typeof Blocks.registerPreviewActions === 'function') {
      _previewActionsRegistered = true;
      Blocks.registerPreviewActions({
        id: 'markdown',
        order: 25,
        items: function (_file, ctx) {
          var root = ctx && ctx.body ? ctx.body : document;
          var curShell = root && root.querySelector ? root.querySelector('.fp-md-shell') : null;
          if (!curShell) return [];
          return [
            {
              label: '文档内查找',
              hint: 'Ctrl/Cmd+F',
              icon: resolveMenuIcon('search'),
              run: function () { if (curShell.__fpOpenMdFind) curShell.__fpOpenMdFind(); },
            },
            {
              label: '切换源码视图',
              icon: resolveMenuIcon('code'),
              run: function () { if (curShell.__fpToggleMdSource) curShell.__fpToggleMdSource(); },
            },
            {
              label: '切换阅读版心',
              icon: resolveMenuIcon('edit'),
              run: function () { if (curShell.__fpCyclePrefs) curShell.__fpCyclePrefs(); },
            },
          ];
        },
      });
    }

    return function disposeShellEnhancements() {
      findDisposed = true;
      cancelFindTimer();
      clearWrapTimers(wrap);
      rawContentLower = null;
      if (_lightboxState && _lightboxState.close) _lightboxState.close();
      for (var i = cleanups.length - 1; i >= 0; i--) {
        try { cleanups[i](); } catch (_) { /* ignore */ }
      }
      delete shell.__fpOpenMdFind;
      delete shell.__fpToggleMdSource;
      delete shell.__fpCyclePrefs;
      void escHtml;
    };
  }

  var api = window.AnymuxMarkdown || {};
  api.VENDOR = VENDOR;
  api.installMarkdownExtensions = installMarkdownExtensions;
  api.enhanceFragment = enhanceFragment;
  api.mountShellEnhancements = mountShellEnhancements;
  window.AnymuxMarkdown = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
