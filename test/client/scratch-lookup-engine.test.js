import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const enginePath = resolve('plugins/scratch-drawer/client/js/lookup-engine.js');

function bootEngine() {
  const src = readFileSync(enginePath, 'utf8');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://panel.local/',
    runScripts: 'outside-only',
  });
  dom.window.eval(src);
  return { win: dom.window, engine: dom.window.ScratchLookupEngine, src };
}

function rowByLabel(res, substr) {
  return res.rows.find((r) => r.label.includes(substr));
}

describe('ScratchLookupEngine (no-eval pure smart lookup parser)', () => {
  it('contains zero eval and zero new Function calls', () => {
    const { src, engine } = bootEngine();
    expect(engine).toBeTruthy();
    expect(typeof engine.analyze).toBe('function');
    expect(src).not.toMatch(/\beval\s*\(/);
    expect(src).not.toMatch(/\bnew\s+Function\b/);
  });

  it('handles empty and whitespace-only inputs', () => {
    const { engine } = bootEngine();
    for (const input of ['', '   ', '\n\t', null, undefined]) {
      const res = engine.analyze(input, 1765799000000);
      expect(res.kind).toBe('empty');
      expect(res.shouldQueryDict).toBe(false);
      expect(res.rows).toEqual([]);
      expect(res.copyText).toBe('');
    }
  });

  it('converts 10-digit, 13-digit, and "now" Unix timestamps', () => {
    const { engine } = bootEngine();
    const nowMs = 1765799060000; // 60s after 1765799000

    const secRes = engine.analyze('1765799000', nowMs);
    expect(secRes.kind).toBe('timestamp');
    expect(secRes.shouldQueryDict).toBe(false);
    expect(rowByLabel(secRes, 'ISO')?.value).toBe('2025-12-15T11:43:20.000Z');
    expect(rowByLabel(secRes, '秒')?.value).toBe('1765799000');
    expect(rowByLabel(secRes, '毫秒')?.value).toBe('1765799000000');
    expect(rowByLabel(secRes, '本地')?.value).toBeTruthy();
    expect(rowByLabel(secRes, '相对')?.value).toContain('前');

    const msRes = engine.analyze('1765799000000', nowMs);
    expect(msRes.kind).toBe('timestamp');
    expect(rowByLabel(msRes, 'ISO')?.value).toBe('2025-12-15T11:43:20.000Z');
    expect(rowByLabel(msRes, '秒')?.value).toBe('1765799000');
    expect(rowByLabel(msRes, '毫秒')?.value).toBe('1765799000000');

    const nowRes = engine.analyze('now', nowMs);
    expect(nowRes.kind).toBe('timestamp');
    expect(rowByLabel(nowRes, '毫秒')?.value).toBe(String(nowMs));
    expect(rowByLabel(nowRes, '秒')?.value).toBe(String(Math.floor(nowMs / 1000)));
  });

  it('parses date strings into seconds, milliseconds, and ISO UTC', () => {
    const { engine } = bootEngine();
    const nowMs = 1765799000000;

    const localInput = '2026-12-15 20:00:00';
    const expectedLocalMs = new Date(2026, 11, 15, 20, 0, 0, 0).getTime();
    const localRes = engine.analyze(localInput, nowMs);
    expect(localRes.kind).toBe('date');
    expect(localRes.shouldQueryDict).toBe(false);
    expect(rowByLabel(localRes, '秒')?.value).toBe(String(Math.floor(expectedLocalMs / 1000)));
    expect(rowByLabel(localRes, '毫秒')?.value).toBe(String(expectedLocalMs));
    expect(rowByLabel(localRes, 'ISO')?.value).toBe(new Date(expectedLocalMs).toISOString());

    const utcRes = engine.analyze('2026-12-15T20:00:00Z', nowMs);
    expect(utcRes.kind).toBe('date');
    const expectedUtcMs = Date.UTC(2026, 11, 15, 20, 0, 0, 0);
    expect(rowByLabel(utcRes, '毫秒')?.value).toBe(String(expectedUtcMs));
    expect(rowByLabel(utcRes, 'ISO')?.value).toBe('2026-12-15T20:00:00.000Z');

    const slashRes = engine.analyze('2026/12/15 20:00:00', nowMs);
    expect(slashRes.kind).toBe('date');
    expect(rowByLabel(slashRes, '毫秒')?.value).toBe(String(expectedLocalMs));

    // Invalid calendar date should not throw or misclassify as valid date
    expect(() => engine.analyze('2026-02-30 10:00:00', nowMs)).not.toThrow();
    expect(engine.analyze('2026-02-30 10:00:00', nowMs).kind).not.toBe('date');
  });

  it('decodes valid JWTs with expiration status and handles malformed JWTs safely', () => {
    const { engine } = bootEngine();
    const b64u = (obj) =>
      Buffer.from(JSON.stringify(obj), 'utf8')
        .toString('base64')
        .replace(/=+$/, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');

    const nowMs = 1765799000000;
    const nowSec = Math.floor(nowMs / 1000);
    const header = { alg: 'HS256', typ: 'JWT' };

    const validJwt = `${b64u(header)}.${b64u({ sub: 'u1', name: '张三', iat: nowSec - 60, exp: nowSec + 3600 })}.sig123`;
    const validRes = engine.analyze(validJwt, nowMs);
    expect(validRes.kind).toBe('jwt');
    expect(validRes.error).toBeUndefined();
    expect(validRes.badge).toContain('有效');
    expect(rowByLabel(validRes, 'Header')?.value).toContain('"HS256"');
    expect(rowByLabel(validRes, 'Payload')?.value).toContain('"张三"');
    const validStatus = rowByLabel(validRes, '状态');
    expect(validStatus?.value).toContain('有效');
    expect(validStatus?.tone).toBe('success');
    expect(rowByLabel(validRes, 'iat')).toBeTruthy();
    expect(rowByLabel(validRes, 'exp')).toBeTruthy();

    const expiredJwt = `${b64u(header)}.${b64u({ sub: 'u1', iat: nowSec - 7200, exp: nowSec - 60 })}.sig123`;
    const expRes = engine.analyze(expiredJwt, nowMs);
    expect(expRes.kind).toBe('jwt');
    expect(expRes.badge).toContain('已过期');
    const expStatus = rowByLabel(expRes, '状态');
    expect(expStatus?.value).toContain('已过期');
    expect(expStatus?.tone).toBe('danger');

    // Malformed Base64URL JWTs must not throw
    for (const bad of ['eyJ!!!.eyJ@@@.sig', `${b64u(header)}.not-valid-json.sig`, 'eyJabc.def.']) {
      let res;
      expect(() => {
        res = engine.analyze(bad, nowMs);
      }).not.toThrow();
      expect(res.kind).toBe('jwt');
      expect(res.error).toBeTruthy();
    }
  });

  it('formats valid JSON and returns structured error for unclosed JSON', () => {
    const { engine } = bootEngine();
    const ok = engine.analyze('{"a":1,"b":[2,3]}');
    expect(ok.kind).toBe('json');
    expect(ok.error).toBeUndefined();
    expect(ok.copyText).toBe('{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}');
    expect(rowByLabel(ok, '格式化')?.value).toBe(ok.copyText);
    expect(rowByLabel(ok, '压缩')?.value).toBe('{"a":1,"b":[2,3]}');

    let bad;
    expect(() => {
      bad = engine.analyze('{"a":');
    }).not.toThrow();
    expect(bad.kind).toBe('json');
    expect(bad.error).toBeTruthy();
    expect(bad.rows[0].tone).toBe('danger');
  });

  it('converts radix literals accurately including 64-bit hex', () => {
    const { engine } = bootEngine();
    const hexRes = engine.analyze('0x1f40');
    expect(hexRes.kind).toBe('radix');
    expect(rowByLabel(hexRes, 'DEC')?.value).toBe('8000');
    expect(rowByLabel(hexRes, 'HEX')?.value.toLowerCase()).toBe('0x1f40');
    expect(rowByLabel(hexRes, 'BIN')?.value).toBe('0b1111101000000');
    expect(rowByLabel(hexRes, 'OCT')?.value).toBe('0o17500');
    expect(hexRes.copyText).toBe('8000');

    const binRes = engine.analyze('0b101010');
    expect(binRes.kind).toBe('radix');
    expect(rowByLabel(binRes, 'DEC')?.value).toBe('42');
    expect(rowByLabel(binRes, 'HEX')?.value.toLowerCase()).toBe('0x2a');
    expect(rowByLabel(binRes, 'OCT')?.value).toBe('0o52');

    const octRes = engine.analyze('0o755');
    expect(octRes.kind).toBe('radix');
    expect(rowByLabel(octRes, 'DEC')?.value).toBe('493');

    const u64Res = engine.analyze('0xffffffffffffffff');
    expect(u64Res.kind).toBe('radix');
    expect(rowByLabel(u64Res, 'DEC')?.value).toBe('18446744073709551615');
  });

  it('converts chmod octal and symbolic permissions bidirectionally', () => {
    const { engine } = bootEngine();
    const numRes = engine.analyze('chmod 755');
    expect(numRes.kind).toBe('chmod');
    expect(rowByLabel(numRes, '符号')?.value).toBe('rwxr-xr-x');
    expect(rowByLabel(numRes, '八进制')?.value).toContain('755');
    expect(rowByLabel(numRes, '所有者')?.value).toContain('rwx');

    const num4Res = engine.analyze('chmod 0644');
    expect(num4Res.kind).toBe('chmod');
    expect(rowByLabel(num4Res, '符号')?.value).toBe('rw-r--r--');

    const symRes = engine.analyze('rwxr-xr-x');
    expect(symRes.kind).toBe('chmod');
    expect(rowByLabel(symRes, '八进制')?.value).toContain('755');
    expect(symRes.copyText).toBe('755');

    const sym2Res = engine.analyze('rw-r--r--');
    expect(sym2Res.kind).toBe('chmod');
    expect(rowByLabel(sym2Res, '八进制')?.value).toContain('644');
  });

  it('evaluates safe recursive-descent arithmetic and blocks hostile inputs', () => {
    const { engine } = bootEngine();

    const r1 = engine.analyze('(256 + 128) * 1024');
    expect(r1.kind).toBe('math');
    expect(r1.copyText).toBe('393216');
    expect(rowByLabel(r1, '结果')?.value).toBe('393216');

    expect(engine.analyze('2 ** 10').copyText).toBe('1024');
    expect(engine.analyze('2 ** 3 ** 2').copyText).toBe('512');
    expect(engine.analyze('-2 ** 2').copyText).toBe('-4');
    expect(engine.analyze('2 ** -1').copyText).toBe('0.5');
    expect(engine.analyze('0.1 + 0.2').copyText).toBe('0.3');
    expect(engine.analyze('0x10 + 16').copyText).toBe('32');
    expect(engine.analyze('17 % 5').copyText).toBe('2');

    // Division by zero and Infinity do not throw
    const div0 = engine.analyze('10 / 0');
    expect(div0.kind).toBe('math');
    expect(div0.error).toBeTruthy();

    const infRes = engine.analyze('10 ** 10000');
    expect(infRes.kind).toBe('math');
    expect(infRes.error).toBeTruthy();

    // Plain single number is NOT grabbed as math
    expect(engine.analyze('42').kind).not.toBe('math');

    // Hostile expression does not execute and does not throw
    let hostile;
    expect(() => {
      hostile = engine.analyze('process.exit(1)');
    }).not.toThrow();
    expect(hostile.kind).not.toBe('math');

    // Deeply nested parentheses must not cause stack overflow
    let deep;
    expect(() => {
      deep = engine.analyze('('.repeat(200) + '1+1' + ')'.repeat(200));
    }).not.toThrow();
    expect(deep.kind).toBe('math');
    expect(deep.error).toBeTruthy();

    // Valid modulo still evaluates cleanly
    expect(engine.analyze('10 % 3')).toMatchObject({ kind: 'math', copyText: '1' });
    expect(engine.analyze('100 % 20')).toMatchObject({ kind: 'math', copyText: '0' });
    expect(engine.analyze('10 % 0')).toMatchObject({ kind: 'math' });
    expect(engine.analyze('10 % 0').error).toBeTruthy();

    // Operator-only punctuation must not be grabbed as 算术错误
    for (const punct of ['---', '+++', '***']) {
      const pRes = engine.analyze(punct);
      expect(pRes.kind).toBe('text');
      expect(pRes.error).toBeUndefined();
    }
  });

  it('converts byte units accurately', () => {
    const { engine } = bootEngine();
    const u1 = engine.analyze('4 GiB to MB');
    expect(u1.kind).toBe('units');
    expect(u1.copyText).toBe('4294.967296');
    expect(u1.rows[0].value).toContain('4294.967296');

    const u2 = engine.analyze('1024 MB to GiB');
    expect(u2.kind).toBe('units');
    expect(Number(u2.copyText)).toBeCloseTo(0.95367431640625, 10);

    const u3 = engine.analyze('2.5 GB in B');
    expect(u3.kind).toBe('units');
    expect(u3.copyText).toBe('2500000000');
  });

  it('decodes URL, Unicode escapes, and UTF-8 Base64 without false-positiving English words', () => {
    const { engine } = bootEngine();

    const urlRes = engine.analyze('%E4%B8%AD%E6%96%87');
    expect(urlRes.kind).toBe('codec');
    expect(urlRes.copyText).toBe('中文');
    expect(rowByLabel(urlRes, '解码')?.value).toBe('中文');

    // Numeric percent-encoded strings must fall through from tryMath() to tryCodec() URL decoder
    const pctSpace = engine.analyze('%20');
    expect(pctSpace.kind).toBe('codec');
    expect(pctSpace.copyText).toBe(' ');
    expect(pctSpace.error).toBeUndefined();

    const pctPair = engine.analyze('%20%21');
    expect(pctPair.kind).toBe('codec');
    expect(pctPair.copyText).toBe(' !');
    expect(pctPair.error).toBeUndefined();

    const pctParen = engine.analyze('(%20)');
    expect(pctParen.kind).toBe('codec');
    expect(pctParen.copyText).toBe('( )');

    const pctPlus = engine.analyze('1+%20');
    expect(pctPlus.kind).toBe('codec');
    expect(pctPlus.copyText).toBe('1+ ');

    // Malformed URL escape does not throw
    let badUrl;
    expect(() => {
      badUrl = engine.analyze('%E4%B8%');
    }).not.toThrow();
    expect(badUrl.kind).toBe('codec');
    expect(badUrl.error).toBeTruthy();

    const uniRes = engine.analyze('\\u4e2d\\u6587');
    expect(uniRes.kind).toBe('codec');
    expect(uniRes.copyText).toBe('中文');

    const emojiUni = engine.analyze('\\u{1F600}');
    expect(emojiUni.kind).toBe('codec');
    expect(emojiUni.copyText).toBe('😀');

    const b64Res = engine.analyze('aGVsbG8gd29ybGQ=');
    expect(b64Res.kind).toBe('codec');
    expect(b64Res.copyText).toBe('hello world');

    const utf8B64 = engine.analyze('5Lit5paH'); // "中文" in Base64 (no =)
    expect(utf8B64.kind).toBe('codec');
    expect(utf8B64.copyText).toBe('中文');

    // English words must fall through to 'word', NOT Base64
    for (const w of ['idempotent', 'reconcile', 'abstract', 'platform', 'architecture']) {
      const wRes = engine.analyze(w);
      expect(wRes.kind).toBe('word');
      expect(wRes.shouldQueryDict).toBe(true);
      expect(wRes.dictQuery).toBe(w);
    }

    const phrase = engine.analyze('event loop');
    expect(phrase.kind).toBe('word');
    expect(phrase.shouldQueryDict).toBe(true);
    expect(phrase.dictQuery).toBe('event loop');
  });

  it('handles general text, length guard (>128 KiB), and lone surrogates safely', () => {
    const { engine } = bootEngine();

    const textRes = engine.analyze('你好世界');
    expect(textRes.kind).toBe('text');
    expect(textRes.shouldQueryDict).toBe(false);
    expect(rowByLabel(textRes, 'Base64')?.value).toBe('5L2g5aW95LiW55WM');

    // > 128 KiB input guard
    const huge = 'a'.repeat(140000);
    const start = Date.now();
    const hugeRes = engine.analyze(huge);
    const elapsed = Date.now() - start;
    expect(hugeRes.error).toBeTruthy();
    expect(hugeRes.shouldQueryDict).toBe(false);
    expect(elapsed).toBeLessThan(100);

    // Lone surrogate does not throw
    expect(() => engine.analyze('bad\uD800pair')).not.toThrow();
  });
});
