// Zero-dependency ISO/IEC 18004 QR Code SVG encoder (Byte mode, ECC level M,
// Versions 1..10, up to 213 UTF-8 bytes). Exposes `window.QrSvg`.
(function (global) {
  'use strict';

  // GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
  var EXP = new Uint8Array(512);
  var LOG = new Uint8Array(256);
  (function initGalois() {
    var v = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = v;
      LOG[v] = i;
      v <<= 1;
      if (v & 0x100) v ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();

  function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    var poly = [1];
    for (var i = 0; i < degree; i++) {
      var next = new Array(poly.length + 1).fill(0);
      var factor = EXP[i];
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsRemainder(data, ecLen) {
    var gen = rsGeneratorPoly(ecLen);
    var msg = data.slice();
    for (var k = 0; k < ecLen; k++) msg.push(0);
    for (var i = 0; i < data.length; i++) {
      var coef = msg[i];
      if (coef === 0) continue;
      for (var j = 1; j < gen.length; j++) {
        msg[i + j] ^= gfMul(gen[j], coef);
      }
    }
    return msg.slice(data.length);
  }

  // Version 1..10 tables for ECC level M:
  // [version, totalCodewords, ecPerBlock, blocksG1, dataG1, blocksG2, dataG2, alignmentCenters]
  var VERSIONS_M = [
    [1, 26, 10, 1, 16, 0, 0, []],
    [2, 44, 16, 1, 28, 0, 0, [6, 18]],
    [3, 70, 26, 1, 44, 0, 0, [6, 22]],
    [4, 100, 18, 2, 32, 0, 0, [6, 26]],
    [5, 134, 24, 2, 43, 0, 0, [6, 30]],
    [6, 172, 16, 4, 27, 0, 0, [6, 34]],
    [7, 196, 18, 4, 31, 0, 0, [6, 22, 38]],
    [8, 242, 22, 2, 38, 2, 39, [6, 24, 42]],
    [9, 292, 22, 3, 36, 2, 37, [6, 26, 46]],
    [10, 346, 26, 4, 43, 1, 44, [6, 28, 50]],
  ];

  // Precomputed 18-bit version info for versions 7..10 (Golay BCH(18,6))
  var VERSION_BITS = {
    7: 0x07c94,
    8: 0x085bc,
    9: 0x09a99,
    10: 0x0a4d3,
  };

  function utf8Bytes(str) {
    if (typeof TextEncoder === 'function') {
      return Array.from(new TextEncoder().encode(str));
    }
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var cp = str.charCodeAt(i);
      if (cp < 0x80) bytes.push(cp);
      else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
    return bytes;
  }

  function pickVersion(byteLen) {
    for (var i = 0; i < VERSIONS_M.length; i++) {
      var spec = VERSIONS_M[i];
      var ver = spec[0];
      var dataCodewords = spec[3] * spec[4] + spec[5] * spec[6];
      var countBits = ver <= 9 ? 8 : 16;
      var capacityBytes = Math.floor((dataCodewords * 8 - 4 - countBits) / 8);
      if (byteLen <= capacityBytes) return spec;
    }
    throw new Error('QR payload too long (' + byteLen + ' bytes)');
  }

  function buildCodewords(bytes, spec) {
    var ver = spec[0];
    var ecPerBlock = spec[2];
    var b1 = spec[3];
    var d1 = spec[4];
    var b2 = spec[5];
    var d2 = spec[6];
    var totalData = b1 * d1 + b2 * d2;
    var bits = [];

    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }

    pushBits(0x4, 4); // Byte mode indicator
    pushBits(bytes.length, ver <= 9 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

    var maxBits = totalData * 8;
    var term = Math.min(4, maxBits - bits.length);
    for (var t = 0; t < term; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    var data = [];
    for (var k = 0; k < bits.length; k += 8) {
      var byteVal = 0;
      for (var b = 0; b < 8; b++) byteVal = (byteVal << 1) | bits[k + b];
      data.push(byteVal);
    }
    var pad = [0xec, 0x11];
    var pIdx = 0;
    while (data.length < totalData) {
      data.push(pad[pIdx % 2]);
      pIdx++;
    }

    // Split into RS blocks & interleave
    var dataBlocks = [];
    var ecBlocks = [];
    var offset = 0;
    for (var g1 = 0; g1 < b1; g1++) {
      var blk1 = data.slice(offset, offset + d1);
      offset += d1;
      dataBlocks.push(blk1);
      ecBlocks.push(rsRemainder(blk1, ecPerBlock));
    }
    for (var g2 = 0; g2 < b2; g2++) {
      var blk2 = data.slice(offset, offset + d2);
      offset += d2;
      dataBlocks.push(blk2);
      ecBlocks.push(rsRemainder(blk2, ecPerBlock));
    }

    var interleaved = [];
    var maxDataLen = Math.max(d1, d2);
    for (var col = 0; col < maxDataLen; col++) {
      for (var r = 0; r < dataBlocks.length; r++) {
        if (col < dataBlocks[r].length) interleaved.push(dataBlocks[r][col]);
      }
    }
    for (var eCol = 0; eCol < ecPerBlock; eCol++) {
      for (var eR = 0; eR < ecBlocks.length; eR++) {
        interleaved.push(ecBlocks[eR][eCol]);
      }
    }
    return interleaved;
  }

  function formatBitsForMask(mask) {
    // ECC level M = 00 (2 bits) + 3-bit mask
    var data = (0x00 << 3) | mask;
    var rem = data << 10;
    var poly = 0x537;
    for (var i = 14; i >= 10; i--) {
      if (rem & (1 << i)) rem ^= poly << (i - 10);
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function createMatrix(size) {
    var m = [];
    for (var y = 0; y < size; y++) m.push(new Int8Array(size));
    return m;
  }

  function setFinder(modules, reserved, ox, oy) {
    var size = modules.length;
    for (var dy = -1; dy <= 7; dy++) {
      for (var dx = -1; dx <= 7; dx++) {
        var x = ox + dx;
        var y = oy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        var dark = (dx >= 0 && dx <= 6 && (dy === 0 || dy === 6))
          || (dy >= 0 && dy <= 6 && (dx === 0 || dx === 6))
          || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4);
        modules[y][x] = dark ? 1 : 0;
        reserved[y][x] = 1;
      }
    }
  }

  function setAlignment(modules, reserved, cx, cy) {
    for (var dy = -2; dy <= 2; dy++) {
      for (var dx = -2; dx <= 2; dx++) {
        var dist = Math.max(Math.abs(dx), Math.abs(dy));
        modules[cy + dy][cx + dx] = dist !== 1 ? 1 : 0;
        reserved[cy + dy][cx + dx] = 1;
      }
    }
  }

  function placeFormat(modules, reserved, mask) {
    var size = modules.length;
    var bits = formatBitsForMask(mask);
    var coords1 = [
      [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8],
      [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
    ];
    for (var i = 0; i < 15; i++) {
      var bit = (bits >>> (14 - i)) & 1;
      var c1 = coords1[i];
      modules[c1[1]][c1[0]] = bit;
      reserved[c1[1]][c1[0]] = 1;
      var x2 = i < 8 ? size - 1 - i : 8;
      var y2 = i < 8 ? 8 : size - 15 + i;
      modules[y2][x2] = bit;
      reserved[y2][x2] = 1;
    }
  }

  function placeVersion(modules, reserved, ver) {
    var bits = VERSION_BITS[ver];
    if (!bits) return;
    var size = modules.length;
    for (var i = 0; i < 18; i++) {
      var bit = (bits >>> i) & 1;
      var a = Math.floor(i / 3);
      var b = (i % 3) + size - 11;
      modules[a][b] = bit;
      reserved[a][b] = 1;
      modules[b][a] = bit;
      reserved[b][a] = 1;
    }
  }

  function maskBit(mask, x, y) {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
      case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
      case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
      case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function penaltyScore(modules) {
    var n = modules.length;
    var score = 0;
    var darkCount = 0;
    for (var y = 0; y < n; y++) {
      var runColor = modules[y][0];
      var runLen = 1;
      darkCount += runColor;
      for (var x = 1; x < n; x++) {
        var cur = modules[y][x];
        darkCount += cur;
        if (cur === runColor) {
          runLen++;
        } else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runColor = cur;
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    for (var cx = 0; cx < n; cx++) {
      var cColor = modules[0][cx];
      var cLen = 1;
      for (var cy = 1; cy < n; cy++) {
        if (modules[cy][cx] === cColor) {
          cLen++;
        } else {
          if (cLen >= 5) score += 3 + (cLen - 5);
          cColor = modules[cy][cx];
          cLen = 1;
        }
      }
      if (cLen >= 5) score += 3 + (cLen - 5);
    }
    for (var by = 0; by < n - 1; by++) {
      for (var bx = 0; bx < n - 1; bx++) {
        var sum = modules[by][bx] + modules[by][bx + 1] + modules[by + 1][bx] + modules[by + 1][bx + 1];
        if (sum === 0 || sum === 4) score += 3;
      }
    }
    var ratio = Math.abs((darkCount * 100) / (n * n) - 50);
    score += Math.floor(ratio / 5) * 10;
    return score;
  }

  function encodeMatrix(text) {
    var bytes = utf8Bytes(String(text || ''));
    var spec = pickVersion(bytes.length);
    var ver = spec[0];
    var size = ver * 4 + 17;
    var codewords = buildCodewords(bytes, spec);
    var baseModules = createMatrix(size);
    var reserved = createMatrix(size);

    setFinder(baseModules, reserved, 0, 0);
    setFinder(baseModules, reserved, size - 7, 0);
    setFinder(baseModules, reserved, 0, size - 7);

    var centers = spec[7];
    for (var i = 0; i < centers.length; i++) {
      for (var j = 0; j < centers.length; j++) {
        var ax = centers[i];
        var ay = centers[j];
        if (reserved[ay][ax]) continue;
        setAlignment(baseModules, reserved, ax, ay);
      }
    }

    for (var t = 8; t < size - 8; t++) {
      if (!reserved[6][t]) { baseModules[6][t] = t % 2 === 0 ? 1 : 0; reserved[6][t] = 1; }
      if (!reserved[t][6]) { baseModules[t][6] = t % 2 === 0 ? 1 : 0; reserved[t][6] = 1; }
    }
    baseModules[size - 8][8] = 1;
    reserved[size - 8][8] = 1;

    // Reserve format & version areas before placing data bits.
    placeFormat(baseModules, reserved, 0);
    if (ver >= 7) placeVersion(baseModules, reserved, ver);

    // Place data bits in upward/downward zigzag columns (right to left, skipping col 6)
    var bitIndex = 0;
    var totalBits = codewords.length * 8;
    var upward = true;
    for (var col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (var step = 0; step < size; step++) {
        var row = upward ? size - 1 - step : step;
        for (var dx = 0; dx < 2; dx++) {
          var x = col - dx;
          if (reserved[row][x]) continue;
          var bit = 0;
          if (bitIndex < totalBits) {
            bit = (codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
            bitIndex++;
          }
          baseModules[row][x] = bit;
        }
      }
      upward = !upward;
    }

    // Choose best mask (0..7)
    var bestMask = 0;
    var bestScore = Infinity;
    var bestMatrix = null;
    for (var mask = 0; mask < 8; mask++) {
      var candidate = createMatrix(size);
      for (var y = 0; y < size; y++) {
        for (var cx = 0; cx < size; cx++) {
          var v = baseModules[y][cx];
          if (!reserved[y][cx] && maskBit(mask, cx, y)) v ^= 1;
          candidate[y][cx] = v;
        }
      }
      placeFormat(candidate, reserved, mask);
      if (ver >= 7) placeVersion(candidate, reserved, ver);
      var s = penaltyScore(candidate);
      if (s < bestScore) {
        bestScore = s;
        bestMask = mask;
        bestMatrix = candidate;
      }
    }

    return { version: ver, size: size, mask: bestMask, modules: bestMatrix };
  }

  function renderSvg(text, options) {
    var opts = options || {};
    var margin = typeof opts.margin === 'number' ? opts.margin : 4;
    var label = String(opts.label || '连接二维码').replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
    var qr = encodeMatrix(text);
    var total = qr.size + margin * 2;
    var path = [];
    for (var y = 0; y < qr.size; y++) {
      for (var x = 0; x < qr.size; x++) {
        if (qr.modules[y][x]) {
          path.push('M' + (x + margin) + ' ' + (y + margin) + 'h1v1h-1z');
        }
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total + '"'
      + ' role="img" aria-label="' + label + '" shape-rendering="crispEdges">'
      + '<rect width="' + total + '" height="' + total + '" fill="#ffffff"/>'
      + '<path d="' + path.join('') + '" fill="#000000"/>'
      + '</svg>';
  }

  global.QrSvg = {
    encodeMatrix: encodeMatrix,
    renderSvg: renderSvg,
  };
})(typeof window !== 'undefined' ? window : globalThis);
