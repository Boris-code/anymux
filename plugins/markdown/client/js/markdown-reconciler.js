/* global module */

// Pure logic helpers for Markdown safety, lossless diff-match-patch reconciliation,
// AI streaming tolerance, and CJK emphasis boundary fixing.
// Works in both browser globals (window.AnymuxMarkdownReconciler) and CommonJS/ESM tests.

(function (root) {
  'use strict';

  var RICH_MAX_BYTES = 600 * 1024;
  var RECONCILE_SIZE_CAP = 50000;
  var RECONCILE_DIFF_TIMEOUT_SEC = 0.01;
  var FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

  var SAFE_INLINE_HTML_TAGS = new Set([
    'br', 'hr', 'img', 'kbd', 'sub', 'sup', 'ins', 'del', 'mark', 'abbr',
  ]);

  function utf8ByteLength(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str).length;
    }
    var bytes = 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }

  function extractFrontmatterRaw(content) {
    var text = String(content == null ? '' : content);
    var m = FRONTMATTER_RE.exec(text);
    if (!m) {
      return { frontmatter: '', body: text, lineOffset: 0 };
    }
    var rawFm = m[0];
    var lineOffset = (rawFm.match(/\n/g) || []).length;
    return {
      frontmatter: rawFm,
      body: text.slice(rawFm.length),
      lineOffset: lineOffset,
    };
  }

  function stripMarkdownCode(content) {
    var lines = String(content || '').split('\n');
    var out = [];
    var fenceChar = null;
    var fenceLen = 0;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/\r$/, '');
      var m = /^\s*(`{3,}|~{3,})/.exec(line);
      if (m) {
        var ch = m[1][0];
        var len = m[1].length;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = len;
          out.push('');
          continue;
        }
        if (ch === fenceChar && len >= fenceLen && /^\s*$/.test(line.slice(m[0].length))) {
          fenceChar = null;
          fenceLen = 0;
          out.push('');
          continue;
        }
      }
      if (fenceChar) {
        out.push('');
      } else {
        out.push(line.replace(/`+[^`\n]*`+/g, ''));
      }
    }
    return out.join('\n');
  }

  function hasUnsupportedHtmlOrJsx(strippedBody) {
    if (/<!--[\s\S]*?-->/.test(strippedBody)) return true;
    var tagRe = /<\/?([A-Za-z][\w.:-]*)(\s[^<>]*)?\/?>/g;
    var match;
    while ((match = tagRe.exec(strippedBody)) !== null) {
      var tag = match[1].toLowerCase();
      var full = match[0];
      // Autolinks like <https://...> or <mailto:...> are standard CommonMark, not HTML.
      if (/^<(?:https?:|mailto:)/i.test(full)) continue;
      // Preserve simple safe inline tags like <br>, <br/>, <img ...> which markdown/editor handle.
      if (tag === 'br' && /^<br\s*\/?>$/i.test(full)) continue;
      if (tag === 'img' && /^<img\s+[^<>]*>$/i.test(full)) continue;
      if (!SAFE_INLINE_HTML_TAGS.has(tag) || /^<\//.test(full) || /\s(?:class|style|id|data-|on\w+)=/i.test(full)) {
        return true;
      }
    }
    return false;
  }

  function checkRichModeEligibility(content) {
    var text = String(content == null ? '' : content);
    var fm = extractFrontmatterRaw(text);
    if (utf8ByteLength(text) > RICH_MAX_BYTES) {
      return {
        eligible: false,
        reason: 'size-limit',
        message: '文档超过 600KB，已自动切换至源码模式',
        frontmatter: fm.frontmatter,
        body: fm.body,
      };
    }

    var stripped = stripMarkdownCode(fm.body);
    if (/^\[\^[^\]]+\]:\s+/m.test(stripped)) {
      return {
        eligible: false,
        reason: 'footnotes',
        message: '文档含脚注定义，已自动切换至源码模式以保护原格式',
        frontmatter: fm.frontmatter,
        body: fm.body,
      };
    }
    if (/^\[[^\]]+\]:\s+\S+/m.test(stripped)) {
      return {
        eligible: false,
        reason: 'reference-links',
        message: '文档含引用式链接，已自动切换至源码模式以保护原格式',
        frontmatter: fm.frontmatter,
        body: fm.body,
      };
    }
    if (hasUnsupportedHtmlOrJsx(stripped)) {
      return {
        eligible: false,
        reason: 'html-or-jsx',
        message: '文档含原生 HTML/JSX，已自动切换至源码模式以保护原格式',
        frontmatter: fm.frontmatter,
        body: fm.body,
      };
    }

    return {
      eligible: true,
      reason: null,
      message: null,
      frontmatter: fm.frontmatter,
      body: fm.body,
    };
  }

  function detectDominantEol(text) {
    if (!text || text.indexOf('\r') === -1) return '\n';
    var totalLf = (text.match(/\n/g) || []).length;
    var crlf = (text.match(/\r\n/g) || []).length;
    var lfOnly = totalLf - crlf;
    return crlf > 0 && crlf >= lfOnly ? '\r\n' : '\n';
  }

  function toLf(text) {
    return String(text == null ? '' : text).replace(/\r\n/g, '\n');
  }

  function restoreEol(lfText, eol) {
    return eol === '\r\n' ? lfText.replace(/\n/g, '\r\n') : lfText;
  }

  function hasRepeatedHalfMatchSeed(textA, textB) {
    var minLen = Math.min(textA.length, textB.length);
    var prefix = 0;
    while (prefix < minLen && textA.charCodeAt(prefix) === textB.charCodeAt(prefix)) prefix++;
    var suffix = 0;
    while (
      suffix < minLen - prefix &&
      textA.charCodeAt(textA.length - suffix - 1) === textB.charCodeAt(textB.length - suffix - 1)
    ) {
      suffix++;
    }
    var midA = textA.slice(prefix, textA.length - suffix);
    var midB = textB.slice(prefix, textB.length - suffix);
    var longText = midA.length > midB.length ? midA : midB;
    var shortText = midA.length > midB.length ? midB : midA;
    if (longText.length < 4 || shortText.length * 2 < longText.length) return false;
    var seedLen = Math.floor(longText.length / 4);
    var starts = [Math.ceil(longText.length / 4), Math.ceil(longText.length / 2)];
    for (var i = 0; i < starts.length; i++) {
      var seed = longText.slice(starts[i], starts[i] + seedLen);
      var first = shortText.indexOf(seed);
      if (first !== -1 && shortText.indexOf(seed, first + 1) !== -1) return true;
    }
    return false;
  }

  function getUtf8OffsetsAtIndices(text, indices) {
    var sorted = Array.from(new Set(indices)).sort(function (a, b) { return a - b; });
    var map = new Map();
    var idx = 0;
    var byteOffset = 0;
    for (var i = 0; i < sorted.length; i++) {
      var target = Math.max(0, Math.min(sorted[i], text.length));
      while (idx < target) {
        var cp = text.codePointAt(idx);
        if (cp <= 0x7f) byteOffset += 1;
        else if (cp <= 0x7ff) byteOffset += 2;
        else if (cp <= 0xffff) byteOffset += 3;
        else byteOffset += 4;
        idx += cp > 0xffff ? 2 : 1;
      }
      map.set(sorted[i], byteOffset);
    }
    return map;
  }

  function reconcileMarkdown(params) {
    var originalSource = String(params && params.originalSource != null ? params.originalSource : '');
    var baseCanonical = String(params && params.baseCanonical != null ? params.baseCanonical : '');
    var edited = String(params && params.edited != null ? params.edited : '');
    var roundTrip = params && typeof params.roundTrip === 'function' ? params.roundTrip : null;
    var dmp = params && params.dmp ? params.dmp : null;

    if (edited === baseCanonical) {
      return originalSource;
    }

    var eol = detectDominantEol(originalSource);
    var origLf = toLf(originalSource);
    var baseLf = toLf(baseCanonical);
    var editedLf = toLf(edited);

    var origTrailing = (origLf.match(/\n+$/) || [''])[0];
    if (
      origTrailing.length <= 1 &&
      !editedLf.endsWith('\n') &&
      origLf.replace(/\n+$/, '') === baseLf.replace(/\n+$/, '')
    ) {
      return restoreEol(editedLf + origTrailing, eol);
    }

    if (
      !dmp ||
      typeof dmp.makeDiff !== 'function' ||
      typeof dmp.makePatches !== 'function' ||
      typeof dmp.applyPatches !== 'function' ||
      Math.max(originalSource.length, baseCanonical.length, edited.length) > RECONCILE_SIZE_CAP ||
      hasRepeatedHalfMatchSeed(baseLf, editedLf)
    ) {
      return restoreEol(editedLf + (origTrailing && !editedLf.endsWith('\n') ? origTrailing : ''), eol);
    }

    var diffs = dmp.makeDiff(baseLf, editedLf, {
      checkLines: true,
      timeout: RECONCILE_DIFF_TIMEOUT_SEC,
    });
    if (diffs.length > 2) {
      if (typeof dmp.cleanupSemantic === 'function') diffs = dmp.cleanupSemantic(diffs);
      if (typeof dmp.cleanupEfficiency === 'function') diffs = dmp.cleanupEfficiency(diffs);
    }
    var patches = dmp.makePatches(baseLf, diffs);
    var starts = [];
    for (var i = 0; i < patches.length; i++) {
      starts.push(patches[i].start1, patches[i].start2);
    }
    var utf8Map = getUtf8OffsetsAtIndices(origLf, starts);
    for (var j = 0; j < patches.length; j++) {
      patches[j].start1 = utf8Map.get(patches[j].start1) || 0;
      patches[j].start2 = utf8Map.get(patches[j].start2) || 0;
    }

    var applied = dmp.applyPatches(patches, origLf);
    var reconciledLf = applied[0];
    var results = applied[1] || [];
    for (var k = 0; k < results.length; k++) {
      if (!results[k]) {
        return restoreEol(editedLf, eol);
      }
    }

    if (roundTrip) {
      var reparsed = roundTrip(reconciledLf);
      if (reparsed == null || toLf(reparsed).trimEnd() !== editedLf.trimEnd()) {
        return restoreEol(editedLf, eol);
      }
    }

    return restoreEol(reconciledLf, eol);
  }

  function normalizeStreamingMarkdown(content) {
    var text = String(content == null ? '' : content);
    if (!text) return text;
    var lines = text.split(/\r?\n/);
    var fenceChar = null;
    var fenceLen = 0;
    var inMath = false;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        var ch = fenceMatch[1][0];
        var len = fenceMatch[1].length;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = len;
        } else if (ch === fenceChar && len >= fenceLen && /^\s*$/.test(line.slice(fenceMatch[0].length))) {
          fenceChar = null;
          fenceLen = 0;
        }
        continue;
      }
      if (!fenceChar && /^\s*\$\$\s*$/.test(line)) {
        inMath = !inMath;
      }
    }

    var suffix = '';
    if (fenceChar) {
      suffix += (text.endsWith('\n') ? '' : '\n') + fenceChar.repeat(fenceLen) + '\n';
    } else if (inMath) {
      suffix += (text.endsWith('\n') ? '' : '\n') + '$$\n';
    }
    return suffix ? text + suffix : text;
  }

  // CommonMark suppresses emphasis when `**` or `__` borders full-width CJK punctuation
  // directly next to a CJK/ASCII word character. Inserting a hair-space-free zero-width boundary
  // or `<strong>` safe hint? Wait: in markdown-it with `html: false`, raw `<strong>` would be escaped!
  // Instead, inserting U+200B (ZERO WIDTH SPACE) right outside the flanking punctuation?
  // No: CommonMark treats U+200B as non-whitespace/non-punctuation (letter-like!), wait:
  // If `**「文本」**后`, `「` is punctuation (Pd/Ps) so `**` before `「` and after `」` fails flanking if preceded/followed by CJK!
  // Placing `\u200B` BETWEEN `**` and the outer character or inside? Wait:
  // `文本**「粗体」**文本`: `文本` is letter, `**` is delimiter, `「` is punctuation.
  // In CommonMark, left-flanking requires NOT followed by whitespace, AND (not followed by punctuation OR preceded by whitespace/punctuation).
  // Here `**` is preceded by `本` (non-ws, non-punct) and followed by `「` (punct) -> NOT left-flanking!
  // If we place `\u200B` outside `**` (`文本\u200B**「粗体」**\u200B文本`)? Wait: is `\u200B` whitespace/punctuation in markdown-it?
  // Let's check: in Unicode, `\u200B` is Cf (Format), NOT Zs/Punctuation in markdown-it's `isPunctChar` / `isWhiteSpace`, wait —
  // markdown-it checks `isWhiteSpace` (`0x200B` is NOT) and `isMdAsciiPunct`/`isPunctChar` (`0x200B` is NOT)!
  //Wait: if `**` is preceded by `「` (which is punct) and followed by `文` (letter) -> `「**文**」` works, whereas `文**「粗」**文` fails!
  // Wait: if we insert `\u200B`? Let's actually use a clean `markdown-it` inline rule in markdown-enhance.js OR test exact CommonMark behavior in Node!
  var CJK_PUNCT_RE = /[\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F\u2026\u2014]/;
  function preprocessCjkBold(content) {
    var text = String(content == null ? '' : content);
    if (text.indexOf('**') === -1 && text.indexOf('__') === -1) return text;
    var lines = text.split('\n');
    var fenceChar = null;
    var fenceLen = 0;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        var ch = fenceMatch[1][0];
        var len = fenceMatch[1].length;
        if (!fenceChar) { fenceChar = ch; fenceLen = len; }
        else if (ch === fenceChar && len >= fenceLen && /^\s*$/.test(line.slice(fenceMatch[0].length))) {
          fenceChar = null; fenceLen = 0;
        }
        continue;
      }
      if (fenceChar) continue;
      // Preserve inline code spans verbatim while fixing CJK punctuation emphasis outside them.
      var parts = line.split(/(`+[^`]*`+)/g);
      for (var p = 0; p < parts.length; p++) {
        if (p % 2 === 1) continue;
        parts[p] = parts[p].replace(/\*\*([^*\n]+?)\*\*/g, function (full, inner, offset, str) {
          var prev = offset > 0 ? str[offset - 1] : '';
          var next = offset + full.length < str.length ? str[offset + full.length] : '';
          var first = inner[0] || '';
          var last = inner[inner.length - 1] || '';
          var needsLeftFix = CJK_PUNCT_RE.test(first) && prev && !/\s/.test(prev) && !CJK_PUNCT_RE.test(prev);
          var needsRightFix = CJK_PUNCT_RE.test(last) && next && !/\s/.test(next) && !CJK_PUNCT_RE.test(next);
          if (!needsLeftFix && !needsRightFix) return full;
          return (needsLeftFix ? '\u200B' : '') + '**' + (needsLeftFix ? '\u200B' : '')
            + inner
            + (needsRightFix ? '\u200B' : '') + '**' + (needsRightFix ? '\u200B' : '');
        });
      }
      lines[i] = parts.join('');
    }
    return lines.join('\n');
  }

  var api = {
    RICH_MAX_BYTES: RICH_MAX_BYTES,
    extractFrontmatterRaw: extractFrontmatterRaw,
    checkRichModeEligibility: checkRichModeEligibility,
    reconcileMarkdown: reconcileMarkdown,
    normalizeStreamingMarkdown: normalizeStreamingMarkdown,
    preprocessCjkBold: preprocessCjkBold,
    _detectDominantEol: detectDominantEol,
  };

  if (typeof window !== 'undefined') window.AnymuxMarkdownReconciler = api;
  if (typeof globalThis !== 'undefined') globalThis.AnymuxMarkdownReconciler = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
