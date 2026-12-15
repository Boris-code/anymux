// Pure, DOM-free synchronous smart lookup parser for scratch-drawer.
// Zero eval / zero Function; safe against malformed, hostile, or oversized inputs.
var ScratchLookupEngine = (function () {
  'use strict';

  var MAX_INPUT_LEN = 131072; // 128 KiB
  var MAX_MATH_DEPTH = 64;

  var BYTE_UNITS = {
    b: { name: 'B', factor: 1 },
    byte: { name: 'B', factor: 1 },
    bytes: { name: 'B', factor: 1 },
    kb: { name: 'KB', factor: 1e3 },
    mb: { name: 'MB', factor: 1e6 },
    gb: { name: 'GB', factor: 1e9 },
    tb: { name: 'TB', factor: 1e12 },
    pb: { name: 'PB', factor: 1e15 },
    kib: { name: 'KiB', factor: 1024 },
    mib: { name: 'MiB', factor: Math.pow(1024, 2) },
    gib: { name: 'GiB', factor: Math.pow(1024, 3) },
    tib: { name: 'TiB', factor: Math.pow(1024, 4) },
    pib: { name: 'PiB', factor: Math.pow(1024, 5) },
  };

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatLocalDate(d) {
    var offMin = -d.getTimezoneOffset();
    var sign = offMin >= 0 ? '+' : '-';
    var absMin = Math.abs(offMin);
    var oh = Math.floor(absMin / 60);
    var om = absMin % 60;
    var tz = 'UTC' + sign + oh + (om ? ':' + pad2(om) : '');
    return (
      d.getFullYear() +
      '-' +
      pad2(d.getMonth() + 1) +
      '-' +
      pad2(d.getDate()) +
      ' ' +
      pad2(d.getHours()) +
      ':' +
      pad2(d.getMinutes()) +
      ':' +
      pad2(d.getSeconds()) +
      ' (' +
      tz +
      ')'
    );
  }

  function formatRelative(targetMs, nowMs) {
    var diffSec = Math.round((targetMs - nowMs) / 1000);
    var abs = Math.abs(diffSec);
    if (abs < 5) return '刚刚';
    var suffix = diffSec < 0 ? '前' : '后';
    if (abs < 60) return abs + ' 秒' + suffix;
    var mins = Math.floor(abs / 60);
    if (mins < 60) return mins + ' 分钟' + suffix;
    var hours = Math.floor(abs / 3600);
    if (hours < 24) return hours + ' 小时' + suffix;
    var days = Math.floor(abs / 86400);
    if (days < 30) return days + ' 天' + suffix;
    var months = Math.floor(days / 30);
    if (months < 12) return months + ' 个月' + suffix;
    var years = Math.floor(days / 365);
    return years + ' 年' + suffix;
  }

  function formatCleanNumber(n) {
    if (!Number.isFinite(n)) return String(n);
    if (Object.is(n, -0)) return '0';
    if (Number.isInteger(n)) return String(n);
    var cleaned = parseFloat(n.toPrecision(12));
    return String(cleaned);
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str);
    }
    var encoded = unescape(encodeURIComponent(str));
    var out = new Uint8Array(encoded.length);
    for (var i = 0; i < encoded.length; i++) out[i] = encoded.charCodeAt(i);
    return out;
  }

  function encodeBase64Utf8(str) {
    try {
      var bytes = utf8Bytes(str);
      var bin = '';
      for (var i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      }
      return btoa(bin);
    } catch (_err) {
      return '';
    }
  }

  function decodeBase64Utf8(raw, isUrlSafe) {
    var s = raw;
    if (isUrlSafe) {
      s = s.replace(/-/g, '+').replace(/_/g, '/');
      var mod = s.length % 4;
      if (mod === 1) throw new Error('Base64URL 长度非法');
      if (mod === 2) s += '==';
      else if (mod === 3) s += '=';
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || s.length % 4 !== 0) {
      throw new Error('非法的 Base64 字符');
    }
    var bin = atob(s);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
    return decodeURIComponent(escape(bin));
  }

  function makeTimestampResult(ms, nowMs, sourceLabel) {
    var d = new Date(ms);
    if (!Number.isFinite(d.getTime())) {
      return {
        kind: 'timestamp',
        title: '时间戳无效',
        badge: 'UNIX',
        rows: [{ label: '错误', value: '超出有效日期范围', tone: 'danger' }],
        copyText: '',
        shouldQueryDict: false,
        error: 'Invalid timestamp range',
      };
    }
    var sec = Math.floor(ms / 1000);
    var isoStr = d.toISOString();
    var localStr = formatLocalDate(d);
    var relStr = formatRelative(ms, nowMs);
    var rows = [
      { label: '本地时间', value: localStr, mono: true },
      { label: 'ISO UTC', value: isoStr, mono: true },
      { label: '相对时间', value: relStr },
      { label: '秒 (10位)', value: String(sec), mono: true },
      { label: '毫秒 (13位)', value: String(ms), mono: true },
    ];
    if (sourceLabel) {
      rows.unshift({ label: '输入类型', value: sourceLabel });
    }
    return {
      kind: 'timestamp',
      title: 'Unix 时间戳',
      badge: 'UNIX',
      rows: rows,
      copyText: isoStr,
      shouldQueryDict: false,
    };
  }

  function tryTimestamp(trimmed, nowMs) {
    if (/^now$/i.test(trimmed)) {
      return makeTimestampResult(nowMs, nowMs, '当前时间 (now)');
    }
    if (/^\d{10}$/.test(trimmed)) {
      return makeTimestampResult(Number(trimmed) * 1000, nowMs, '10 位秒级时间戳');
    }
    if (/^\d{13}$/.test(trimmed)) {
      return makeTimestampResult(Number(trimmed), nowMs, '13 位毫秒级时间戳');
    }
    return null;
  }

  function tryDate(trimmed, nowMs) {
    var m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      trimmed
    );
    if (!m) return null;

    var year = Number(m[1]);
    var month = Number(m[2]);
    var day = Number(m[3]);
    var hour = m[4] !== undefined ? Number(m[4]) : 0;
    var min = m[5] !== undefined ? Number(m[5]) : 0;
    var sec = m[6] !== undefined ? Number(m[6]) : 0;
    var msPart = m[7] !== undefined ? Number((m[7] + '00').slice(0, 3)) : 0;
    var tz = m[8];

    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    if (hour > 23 || min > 59 || sec > 59) return null;

    var calCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      calCheck.getUTCFullYear() !== year ||
      calCheck.getUTCMonth() !== month - 1 ||
      calCheck.getUTCDate() !== day
    ) {
      return null;
    }

    var ms;
    if (tz) {
      var offsetMs = 0;
      if (tz !== 'Z') {
        var tzSign = tz[0] === '+' ? 1 : -1;
        var tzDigits = tz.slice(1).replace(':', '');
        var tzH = Number(tzDigits.slice(0, 2));
        var tzM = Number(tzDigits.slice(2, 4));
        if (tzH > 23 || tzM > 59) return null;
        offsetMs = tzSign * (tzH * 60 + tzM) * 60000;
      }
      ms = Date.UTC(year, month - 1, day, hour, min, sec, msPart) - offsetMs;
    } else {
      ms = new Date(year, month - 1, day, hour, min, sec, msPart).getTime();
    }

    var d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return null;

    var secVal = Math.floor(ms / 1000);
    var isoStr = d.toISOString();
    return {
      kind: 'date',
      title: '日期时间',
      badge: 'DATE',
      rows: [
        { label: '秒 (10位)', value: String(secVal), mono: true },
        { label: '毫秒 (13位)', value: String(ms), mono: true },
        { label: 'ISO UTC', value: isoStr, mono: true },
        { label: '本地时间', value: formatLocalDate(d), mono: true },
        { label: '相对时间', value: formatRelative(ms, nowMs) },
      ],
      copyText: String(secVal),
      shouldQueryDict: false,
    };
  }

  function isPlainObject(val) {
    return typeof val === 'object' && val !== null && !Array.isArray(val);
  }

  function tryJwt(trimmed, nowMs) {
    if (/\s/.test(trimmed)) return null;
    var parts = trimmed.split('.');
    if (parts.length !== 3) return null;

    var looksLikeJwt = parts[0].indexOf('eyJ') === 0;
    var allB64Url =
      /^[A-Za-z0-9_-]+$/.test(parts[0]) &&
      /^[A-Za-z0-9_-]+$/.test(parts[1]) &&
      /^[A-Za-z0-9_-]*$/.test(parts[2]);

    if (!looksLikeJwt && (!allB64Url || parts[0].length < 4 || parts[1].length < 2)) {
      return null;
    }

    if (!allB64Url) {
      return {
        kind: 'jwt',
        title: 'JWT 解析失败',
        badge: 'JWT',
        rows: [{ label: '错误', value: 'Base64URL 编码包含非法字符', tone: 'danger' }],
        copyText: '',
        shouldQueryDict: false,
        error: 'Malformed Base64URL in JWT',
      };
    }

    var headerObj;
    var payloadObj;
    try {
      headerObj = JSON.parse(decodeBase64Utf8(parts[0], true));
      payloadObj = JSON.parse(decodeBase64Utf8(parts[1], true));
    } catch (err) {
      if (!looksLikeJwt) return null;
      var msg = err && err.message ? err.message : 'JWT 解码失败';
      return {
        kind: 'jwt',
        title: 'JWT 解析失败',
        badge: 'JWT',
        rows: [{ label: '错误', value: msg, mono: true, tone: 'danger' }],
        copyText: '',
        shouldQueryDict: false,
        error: msg,
      };
    }

    if (!isPlainObject(headerObj) || !isPlainObject(payloadObj)) {
      if (!looksLikeJwt) return null;
      return {
        kind: 'jwt',
        title: 'JWT 解析失败',
        badge: 'JWT',
        rows: [{ label: '错误', value: 'Header 或 Payload 不是 JSON 对象', tone: 'danger' }],
        copyText: '',
        shouldQueryDict: false,
        error: 'JWT header/payload must be JSON objects',
      };
    }

    var rows = [];
    var badge = 'JWT';

    if (typeof payloadObj.exp === 'number' && Number.isFinite(payloadObj.exp)) {
      var expMs = payloadObj.exp * 1000;
      var expired = expMs <= nowMs;
      badge = expired ? 'JWT · 已过期' : 'JWT · 有效';
      rows.push({
        label: '状态',
        value: (expired ? '已过期' : '有效') + ' (' + formatRelative(expMs, nowMs) + ')',
        tone: expired ? 'danger' : 'success',
      });
      rows.push({
        label: 'exp (过期)',
        value: formatLocalDate(new Date(expMs)) + ' / ' + new Date(expMs).toISOString(),
        mono: true,
      });
    }

    if (typeof payloadObj.iat === 'number' && Number.isFinite(payloadObj.iat)) {
      var iatMs = payloadObj.iat * 1000;
      rows.push({
        label: 'iat (签发)',
        value: formatLocalDate(new Date(iatMs)) + ' / ' + new Date(iatMs).toISOString(),
        mono: true,
      });
    }

    if (typeof payloadObj.nbf === 'number' && Number.isFinite(payloadObj.nbf)) {
      var nbfMs = payloadObj.nbf * 1000;
      rows.push({
        label: 'nbf (生效)',
        value: formatLocalDate(new Date(nbfMs)) + ' / ' + new Date(nbfMs).toISOString(),
        mono: true,
      });
    }

    var headerPretty = JSON.stringify(headerObj, null, 2);
    var payloadPretty = JSON.stringify(payloadObj, null, 2);

    rows.push({ label: 'Header', value: headerPretty, mono: true });
    rows.push({ label: 'Payload', value: payloadPretty, mono: true });
    rows.push({ label: 'Signature', value: parts[2] || '(无签名)', mono: true });

    return {
      kind: 'jwt',
      title: 'JWT 令牌',
      badge: badge,
      rows: rows,
      copyText: payloadPretty,
      shouldQueryDict: false,
    };
  }

  function tryJson(trimmed) {
    var first = trimmed.charAt(0);
    if (first !== '{' && first !== '[') return null;

    try {
      var parsed = JSON.parse(trimmed);
      var pretty = JSON.stringify(parsed, null, 2);
      var minified = JSON.stringify(parsed);
      var stats = Array.isArray(parsed)
        ? '数组 · ' + parsed.length + ' 项'
        : isPlainObject(parsed)
          ? '对象 · ' + Object.keys(parsed).length + ' 个键'
          : typeof parsed;
      return {
        kind: 'json',
        title: 'JSON 格式化',
        badge: 'JSON',
        rows: [
          { label: '结构', value: stats },
          { label: '格式化', value: pretty, mono: true },
          { label: '压缩', value: minified, mono: true },
        ],
        copyText: pretty,
        shouldQueryDict: false,
      };
    } catch (err) {
      var msg = err && err.message ? err.message : 'JSON 语法错误';
      return {
        kind: 'json',
        title: 'JSON 语法错误',
        badge: 'JSON',
        rows: [{ label: '错误', value: msg, mono: true, tone: 'danger' }],
        copyText: '',
        shouldQueryDict: false,
        error: msg,
      };
    }
  }

  function describePermDigit(digit) {
    var bits = '';
    bits += digit & 4 ? 'r' : '-';
    bits += digit & 2 ? 'w' : '-';
    bits += digit & 1 ? 'x' : '-';
    var labels = [];
    if (digit & 4) labels.push('读');
    if (digit & 2) labels.push('写');
    if (digit & 1) labels.push('执行');
    return bits + ' (' + (labels.length ? labels.join('/') : '无权限') + ')';
  }

  function tryChmod(trimmed) {
    var numMatch = /^chmod\s+([0-7]{3,4})$/i.exec(trimmed);
    var symMatch = /^(?:chmod\s+)?(?:[-dlcbps])?([r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-])$/.exec(
      trimmed
    );

    if (!numMatch && !symMatch) return null;

    var sp = 0;
    var u, g, o;
    var sym;
    var fromSymbolic = Boolean(symMatch);

    if (numMatch) {
      var digits = numMatch[1];
      if (digits.length === 4) {
        sp = Number(digits[0]);
        u = Number(digits[1]);
        g = Number(digits[2]);
        o = Number(digits[3]);
      } else {
        u = Number(digits[0]);
        g = Number(digits[1]);
        o = Number(digits[2]);
      }
      sym =
        (u & 4 ? 'r' : '-') +
        (u & 2 ? 'w' : '-') +
        (sp & 4 ? (u & 1 ? 's' : 'S') : u & 1 ? 'x' : '-') +
        (g & 4 ? 'r' : '-') +
        (g & 2 ? 'w' : '-') +
        (sp & 2 ? (g & 1 ? 's' : 'S') : g & 1 ? 'x' : '-') +
        (o & 4 ? 'r' : '-') +
        (o & 2 ? 'w' : '-') +
        (sp & 1 ? (o & 1 ? 't' : 'T') : o & 1 ? 'x' : '-');
    } else {
      sym = symMatch[1];
      u = (sym[0] === 'r' ? 4 : 0) + (sym[1] === 'w' ? 2 : 0) + (sym[2] === 'x' || sym[2] === 's' ? 1 : 0);
      g = (sym[3] === 'r' ? 4 : 0) + (sym[4] === 'w' ? 2 : 0) + (sym[5] === 'x' || sym[5] === 's' ? 1 : 0);
      o = (sym[6] === 'r' ? 4 : 0) + (sym[7] === 'w' ? 2 : 0) + (sym[8] === 'x' || sym[8] === 't' ? 1 : 0);
      sp =
        (sym[2] === 's' || sym[2] === 'S' ? 4 : 0) +
        (sym[5] === 's' || sym[5] === 'S' ? 2 : 0) +
        (sym[8] === 't' || sym[8] === 'T' ? 1 : 0);
    }

    var octal3 = '' + u + g + o;
    var octal4 = '' + sp + octal3;
    var octalDisplay = sp > 0 ? octal4 : octal3 + ' (' + octal4 + ')';

    var rows = [
      { label: '八进制', value: octalDisplay, mono: true },
      { label: '符号表示', value: sym, mono: true },
      { label: '所有者 (u)', value: describePermDigit(u), mono: true },
      { label: '所属组 (g)', value: describePermDigit(g), mono: true },
      { label: '其他人 (o)', value: describePermDigit(o), mono: true },
    ];
    if (sp > 0) {
      var spLabels = [];
      if (sp & 4) spLabels.push('SUID');
      if (sp & 2) spLabels.push('SGID');
      if (sp & 1) spLabels.push('Sticky');
      rows.push({ label: '特殊位', value: spLabels.join(' + '), mono: true });
    }

    return {
      kind: 'chmod',
      title: '文件权限 (chmod)',
      badge: 'CHMOD',
      rows: rows,
      copyText: fromSymbolic ? (sp > 0 ? octal4 : octal3) : sym,
      shouldQueryDict: false,
    };
  }

  function tryRadix(trimmed) {
    var m = /^([+-])?(0x[0-9a-f]+|0b[01]+|0o[0-7]+)$/i.exec(trimmed);
    if (!m) return null;

    var neg = m[1] === '-';
    var body = m[2].toLowerCase();
    var val;
    try {
      val = BigInt(body);
    } catch (_err) {
      return null;
    }

    var prefix = neg && val !== 0n ? '-' : '';
    var decStr = prefix + val.toString(10);
    var hexStr = prefix + '0x' + val.toString(16).toUpperCase();
    var binStr = prefix + '0b' + val.toString(2);
    var octStr = prefix + '0o' + val.toString(8);

    return {
      kind: 'radix',
      title: '进制转换',
      badge: 'RADIX',
      rows: [
        { label: 'DEC (十进制)', value: decStr, mono: true },
        { label: 'HEX (十六进制)', value: hexStr, mono: true },
        { label: 'BIN (二进制)', value: binStr, mono: true },
        { label: 'OCT (八进制)', value: octStr, mono: true },
      ],
      copyText: decStr,
      shouldQueryDict: false,
    };
  }

  function tryUnits(trimmed) {
    var m = /^(\d+(?:\.\d+)?)\s*(B|Bytes?|KiB|MiB|GiB|TiB|PiB|KB|MB|GB|TB|PB)(?:\s+(?:to|in|as|->|=>|=)\s+(B|Bytes?|KiB|MiB|GiB|TiB|PiB|KB|MB|GB|TB|PB))?$/i.exec(
      trimmed
    );
    if (!m) return null;

    var amount = Number(m[1]);
    var srcMeta = BYTE_UNITS[m[2].toLowerCase()];
    var dstMeta = m[3] ? BYTE_UNITS[m[3].toLowerCase()] : null;
    if (!Number.isFinite(amount) || !srcMeta) return null;

    var bytes = amount * srcMeta.factor;
    if (!Number.isFinite(bytes)) return null;

    var rows = [];
    var copyVal;
    if (dstMeta) {
      var converted = bytes / dstMeta.factor;
      copyVal = formatCleanNumber(converted);
      rows.push({
        label: formatCleanNumber(amount) + ' ' + srcMeta.name + ' → ' + dstMeta.name,
        value: copyVal + ' ' + dstMeta.name,
        mono: true,
      });
    } else {
      copyVal = formatCleanNumber(bytes);
    }

    rows.push({ label: '字节 (B)', value: formatCleanNumber(bytes) + ' B', mono: true });
    rows.push({
      label: 'IEC (1024)',
      value:
        formatCleanNumber(bytes / BYTE_UNITS.mib.factor) +
        ' MiB · ' +
        formatCleanNumber(bytes / BYTE_UNITS.gib.factor) +
        ' GiB',
      mono: true,
    });
    rows.push({
      label: 'SI (1000)',
      value:
        formatCleanNumber(bytes / BYTE_UNITS.mb.factor) +
        ' MB · ' +
        formatCleanNumber(bytes / BYTE_UNITS.gb.factor) +
        ' GB',
      mono: true,
    });

    return {
      kind: 'units',
      title: '字节单位换算',
      badge: 'UNITS',
      rows: rows,
      copyText: copyVal,
      shouldQueryDict: false,
    };
  }

  function tokenizeMath(str) {
    var tokens = [];
    var i = 0;
    var len = str.length;
    var hasOp = false;
    var hasNum = false;

    while (i < len) {
      if (tokens.length > 1024) return null;
      var ch = str.charAt(i);
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        i++;
        continue;
      }
      if (ch === '*' && str.charAt(i + 1) === '*') {
        tokens.push({ type: 'op', value: '**' });
        hasOp = true;
        i += 2;
        continue;
      }
      if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%') {
        tokens.push({ type: 'op', value: ch });
        hasOp = true;
        i++;
        continue;
      }
      if (ch === '(' || ch === ')') {
        tokens.push({ type: 'paren', value: ch });
        i++;
        continue;
      }
      if (ch === '0' && i + 1 < len) {
        var next = str.charAt(i + 1).toLowerCase();
        var radixMatch = null;
        if (next === 'x') radixMatch = /^0x[0-9a-f]+/i.exec(str.slice(i));
        else if (next === 'b') radixMatch = /^0b[01]+/i.exec(str.slice(i));
        else if (next === 'o') radixMatch = /^0o[0-7]+/i.exec(str.slice(i));
        if (radixMatch) {
          tokens.push({ type: 'num', value: Number(radixMatch[0]) });
          hasNum = true;
          i += radixMatch[0].length;
          continue;
        }
      }
      if ((ch >= '0' && ch <= '9') || ch === '.') {
        var numMatch = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(str.slice(i));
        if (!numMatch) return null;
        var val = Number(numMatch[0]);
        if (Number.isNaN(val)) return null;
        tokens.push({ type: 'num', value: val });
        hasNum = true;
        i += numMatch[0].length;
        continue;
      }
      return null;
    }

    if (!hasOp || !hasNum || tokens.length === 0 || tokens.length > 1024) return null;
    return tokens;
  }

  function evaluateTokens(tokens) {
    var pos = 0;

    function peek() {
      return pos < tokens.length ? tokens[pos] : null;
    }

    function consume() {
      return tokens[pos++];
    }

    function parseExpr(depth) {
      if (depth > MAX_MATH_DEPTH) throw new Error('表达式括号嵌套过深');
      return parseAddSub(depth);
    }

    function parseAddSub(depth) {
      var left = parseMulDiv(depth);
      while (true) {
        var t = peek();
        if (!t || t.type !== 'op' || (t.value !== '+' && t.value !== '-')) break;
        consume();
        var right = parseMulDiv(depth);
        left = t.value === '+' ? left + right : left - right;
      }
      return left;
    }

    function parseMulDiv(depth) {
      var left = parseUnary(depth);
      while (true) {
        var t = peek();
        if (!t || t.type !== 'op' || (t.value !== '*' && t.value !== '/' && t.value !== '%')) break;
        consume();
        var right = parseUnary(depth);
        if ((t.value === '/' || t.value === '%') && right === 0) {
          throw new Error('除数不能为零');
        }
        if (t.value === '*') left = left * right;
        else if (t.value === '/') left = left / right;
        else left = left % right;
      }
      return left;
    }

    function parseUnary(depth) {
      if (depth > MAX_MATH_DEPTH) throw new Error('表达式递归过深');
      var t = peek();
      if (t && t.type === 'op' && (t.value === '+' || t.value === '-')) {
        consume();
        var val = parseUnary(depth + 1);
        return t.value === '-' ? -val : val;
      }
      return parsePower(depth);
    }

    function parsePower(depth) {
      var base = parsePrimary(depth);
      var t = peek();
      if (t && t.type === 'op' && t.value === '**') {
        consume();
        var exp = parseUnary(depth + 1);
        return Math.pow(base, exp);
      }
      return base;
    }

    function parsePrimary(depth) {
      var t = peek();
      if (!t) throw new Error('表达式不完整');
      if (t.type === 'num') {
        consume();
        return t.value;
      }
      if (t.type === 'paren' && t.value === '(') {
        consume();
        var inner = parseExpr(depth + 1);
        var close = peek();
        if (!close || close.type !== 'paren' || close.value !== ')') {
          throw new Error('缺少右括号');
        }
        consume();
        return inner;
      }
      throw new Error('表达式语法有误');
    }

    var result = parseExpr(0);
    if (pos < tokens.length) {
      throw new Error('表达式存在多余符号');
    }
    if (!Number.isFinite(result)) {
      throw new Error('计算结果超出有限数值范围');
    }
    return result;
  }

  function tryMath(trimmed) {
    if (/^%[0-9a-fA-F]{2}/.test(trimmed)) return null;
    var tokens = tokenizeMath(trimmed);
    if (!tokens) return null;
    if (tokens[0].type === 'op' && tokens[0].value === '%') return null;

    var hasPercentEscape = /%[0-9a-fA-F]{2}/.test(trimmed);
    if (hasPercentEscape) {
      for (var i = 0; i < tokens.length; i++) {
        if (tokens[i].type === 'op' && tokens[i].value === '%') {
          var prev = i > 0 ? tokens[i - 1] : null;
          if (!prev || (prev.type !== 'num' && !(prev.type === 'paren' && prev.value === ')'))) {
            return null;
          }
        }
      }
    }

    try {
      var val = evaluateTokens(tokens);
      var formatted = formatCleanNumber(val);
      var rows = [{ label: '结果', value: formatted, mono: true }];
      if (Number.isInteger(val) && Math.abs(val) <= Number.MAX_SAFE_INTEGER) {
        var sign = val < 0 ? '-' : '';
        rows.push({
          label: 'HEX',
          value: sign + '0x' + Math.abs(val).toString(16).toUpperCase(),
          mono: true,
        });
      }
      return {
        kind: 'math',
        title: '表达式计算',
        badge: 'MATH',
        rows: rows,
        copyText: formatted,
        shouldQueryDict: false,
      };
    } catch (err) {
      if (hasPercentEscape) return null;
      var msg = err && err.message ? err.message : '表达式无效';
      return {
        kind: 'math',
        title: '算术错误',
        badge: 'MATH',
        rows: [{ label: '错误', value: msg, tone: 'danger' }],
        copyText: '',
        shouldQueryDict: false,
        error: msg,
      };
    }
  }

  function isReadableDecodedText(str) {
    if (!str || str.length === 0) return false;
    // Reject ASCII control chars except tab/newline/CR and reject DEL
    if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(str)) return false;
    return true;
  }

  function tryCodec(trimmed) {
    // 1. URL-encoded (%XX)
    if (/%[0-9A-Fa-f]{2}/.test(trimmed)) {
      try {
        var urlDecoded = decodeURIComponent(trimmed);
        if (urlDecoded !== trimmed) {
          return {
            kind: 'codec',
            title: 'URL 解码',
            badge: 'URL',
            rows: [
              { label: '解码结果', value: urlDecoded, mono: true },
              { label: '重新编码', value: encodeURIComponent(urlDecoded), mono: true },
            ],
            copyText: urlDecoded,
            shouldQueryDict: false,
          };
        }
      } catch (_err) {
        return {
          kind: 'codec',
          title: 'URL 解码失败',
          badge: 'URL',
          rows: [{ label: '错误', value: '包含不完整或非法的 %XX UTF-8 序列', tone: 'danger' }],
          copyText: '',
          shouldQueryDict: false,
          error: 'Invalid URL percent-encoding',
        };
      }
    }

    // 2. Unicode escape (\uXXXX or \u{XXXXX})
    if (/\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/.test(trimmed)) {
      var outOfRange = false;
      var uniDecoded = trimmed
        .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, function (match, hex) {
          var cp = parseInt(hex, 16);
          if (cp > 0x10ffff) {
            outOfRange = true;
            return match;
          }
          return String.fromCodePoint(cp);
        })
        .replace(/\\u([0-9a-fA-F]{4})/g, function (_match, hex) {
          return String.fromCharCode(parseInt(hex, 16));
        });

      if (outOfRange) {
        return {
          kind: 'codec',
          title: 'Unicode 转义错误',
          badge: 'UNICODE',
          rows: [{ label: '错误', value: '存在超出 U+10FFFF 的码点', tone: 'danger' }],
          copyText: '',
          shouldQueryDict: false,
          error: 'Unicode code point out of range',
        };
      }

      return {
        kind: 'codec',
        title: 'Unicode 解码',
        badge: 'UNICODE',
        rows: [
          { label: '解码结果', value: uniDecoded, mono: true },
          { label: '字节长度', value: utf8Bytes(uniDecoded).length + ' 字节' },
        ],
        copyText: uniDecoded,
        shouldQueryDict: false,
      };
    }

    // 3. Base64 (require len >= 8, len % 4 === 0, valid UTF-8, and '=' padding or whitespace/punct/non-ASCII)
    if (
      trimmed.length >= 8 &&
      trimmed.length % 4 === 0 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)
    ) {
      try {
        var b64Decoded = decodeBase64Utf8(trimmed, false);
        var hasPadding = trimmed.indexOf('=') !== -1;
        var hasSignalChar = /[\s!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]|[^\x20-\x7E]/.test(
          b64Decoded
        );
        if (isReadableDecodedText(b64Decoded) && (hasPadding || hasSignalChar)) {
          return {
            kind: 'codec',
            title: 'Base64 解码',
            badge: 'BASE64',
            rows: [
              { label: '解码结果', value: b64Decoded, mono: true },
              { label: '字节长度', value: utf8Bytes(b64Decoded).length + ' 字节' },
            ],
            copyText: b64Decoded,
            shouldQueryDict: false,
          };
        }
      } catch (_err2) {
        // Not valid Base64 UTF-8; fall through to word/text
      }
    }

    return null;
  }

  function tryWord(trimmed) {
    if (!/^[A-Za-z][A-Za-z0-9' -]{0,78}$/.test(trimmed)) return null;
    var normalized = trimmed.replace(/\s+/g, ' ');
    var words = normalized.split(' ');
    if (words.length > 4) return null;

    return {
      kind: 'word',
      title: '英文查词',
      badge: 'WORD',
      rows: [
        { label: '词条', value: normalized, mono: true },
        { label: 'Base64 编码', value: encodeBase64Utf8(normalized), mono: true },
        { label: 'URL 编码', value: encodeURIComponent(normalized), mono: true },
      ],
      copyText: normalized,
      shouldQueryDict: true,
      dictQuery: normalized,
    };
  }

  function buildTextResult(trimmed) {
    var b64 = encodeBase64Utf8(trimmed);
    var urlEnc = '';
    try {
      urlEnc = encodeURIComponent(trimmed);
    } catch (_err) {
      urlEnc = '(包含无法 URI 编码的孤立代理项)';
    }
    return {
      kind: 'text',
      title: '文本工具',
      badge: 'TEXT',
      rows: [
        {
          label: '统计',
          value: trimmed.length + ' 字符 · ' + utf8Bytes(trimmed).length + ' 字节',
        },
        { label: 'Base64 编码', value: b64, mono: true },
        { label: 'URL 编码', value: urlEnc, mono: true },
      ],
      copyText: b64,
      shouldQueryDict: false,
    };
  }

  function analyze(rawInput, nowMs) {
    try {
      var input = rawInput == null ? '' : typeof rawInput === 'string' ? rawInput : String(rawInput);

      if (input.length > MAX_INPUT_LEN) {
        return {
          kind: 'text',
          title: '输入过长',
          badge: 'TEXT',
          rows: [
            {
              label: '长度',
              value: input.length + ' 字符 (超过 ' + MAX_INPUT_LEN + ' 上限)',
              mono: true,
              tone: 'warn',
            },
          ],
          copyText: '',
          shouldQueryDict: false,
          error: '输入长度超过 128 KiB 上限，已跳过解析',
        };
      }

      var now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
      var trimmed = input.trim();

      if (trimmed === '') {
        return {
          kind: 'empty',
          title: '智能速查',
          badge: 'READY',
          rows: [],
          copyText: '',
          shouldQueryDict: false,
        };
      }

      return (
        tryTimestamp(trimmed, now) ||
        tryDate(trimmed, now) ||
        tryJwt(trimmed, now) ||
        tryJson(trimmed) ||
        tryChmod(trimmed) ||
        tryRadix(trimmed) ||
        tryUnits(trimmed) ||
        tryMath(trimmed) ||
        tryCodec(trimmed) ||
        tryWord(trimmed) ||
        buildTextResult(trimmed)
      );
    } catch (err) {
      var msg = err && err.message ? err.message : '解析异常';
      return {
        kind: 'text',
        title: '解析失败',
        badge: 'TEXT',
        rows: [{ label: '错误', value: msg, tone: 'danger' }],
        copyText: '',
        shouldQueryDict: false,
        error: msg,
      };
    }
  }

  return {
    analyze: analyze,
  };
})();

if (typeof window !== 'undefined') window.ScratchLookupEngine = ScratchLookupEngine;
if (typeof globalThis !== 'undefined') globalThis.ScratchLookupEngine = ScratchLookupEngine;
if (typeof module !== 'undefined' && module.exports) module.exports = ScratchLookupEngine;
