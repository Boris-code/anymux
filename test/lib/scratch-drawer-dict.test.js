import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ScratchDictService,
  DICT_PRESETS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_CACHE_SIZE,
  defaultMacosLookup,
  parseMacosDefinition,
} from '../../lib/scratch-drawer/dict.js';

describe('ScratchDictService', () => {
  let dir, cfgPath;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anymux-sd-dict-'));
    cfgPath = join(dir, 'scratch-dict-config.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('serves built-in dev glossary offline with zero external fetches, then falls through to macOS lookup', async () => {
    const fetchSpy = vi.fn();
    const macSpy = vi.fn(async (w) => (
      w === 'serendipity'
        ? { phonetic: '/ˌser.ənˈdɪp.ə.ti/', pos: 'n.', meaningZh: '意外发现珍奇事物的运气' }
        : null
    ));
    const svc = new ScratchDictService({
      configPath: cfgPath,
      env: {},
      fetchImpl: fetchSpy,
      macosLookup: macSpy,
      platform: 'darwin',
    });
    await svc.loadConfig();

    const g = await svc.lookup('idempotent');
    expect(g.found).toBe(true);
    expect(g.source).toBe('glossary');
    expect(g.meaningZh).toBeTruthy();
    expect(macSpy).not.toHaveBeenCalled();

    // Case-insensitive glossary lookup
    const gUpper = await svc.lookup('  Backpressure  ');
    expect(gUpper.found).toBe(true);
    expect(gUpper.source).toBe('glossary');
    expect(gUpper.word).toBe('Backpressure');

    const m = await svc.lookup('serendipity');
    expect(m.found).toBe(true);
    expect(m.source).toBe('macos');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Second call hits LRU cache
    const m2 = await svc.lookup('serendipity');
    expect(m2.cached).toBe(true);
    expect(macSpy).toHaveBeenCalledTimes(1);
  });

  it('ships ~350-420 curated dev glossary entries with complete fields and required engineering terms', async () => {
    const glossaryPath = join(process.cwd(), 'lib', 'scratch-drawer', 'dev-glossary.json');
    const glossary = JSON.parse(await readFile(glossaryPath, 'utf8'));
    const keys = Object.keys(glossary);
    expect(keys.length).toBeGreaterThanOrEqual(350);
    expect(keys.length).toBeLessThanOrEqual(420);

    const requiredTerms = [
      'idempotent', 'ephemeral', 'reconcile', 'coalesce', 'invariant', 'backpressure',
      'debounce', 'throttle', 'heuristic', 'deterministic', 'orchestrate', 'quorum',
      'sharding', 'serialization', 'telemetry', 'hydration', 'immutable', 'mutex',
      'semaphore', 'deadlock', 'throughput', 'latency', 'jitter', 'idempotency',
      'pagination', 'middleware', 'polymorphism', 'encapsulation', 'abstraction',
      'refactoring', 'regression', 'deprecation', 'observability',
    ];
    for (const term of requiredTerms) {
      expect(glossary[term], `missing required term: ${term}`).toBeDefined();
    }

    for (const [term, entry] of Object.entries(glossary)) {
      expect(term).toBe(term.toLowerCase());
      expect(typeof entry.phonetic).toBe('string');
      expect(entry.phonetic.length).toBeGreaterThan(0);
      expect(typeof entry.pos).toBe('string');
      expect(entry.pos.length).toBeGreaterThan(0);
      expect(typeof entry.meaningZh).toBe('string');
      expect(entry.meaningZh.length).toBeGreaterThan(0);
      expect(typeof entry.meaningEn).toBe('string');
      expect(entry.meaningEn.length).toBeGreaterThan(0);
      expect(typeof entry.example).toBe('string');
      expect(entry.example.length).toBeGreaterThan(0);
    }
  });

  it('preserves existing apiKey when saving empty apiKey, masks secrets, sets 0o600, recovers corrupt JSON, and rejects non-http URLs', async () => {
    await writeFile(cfgPath, '{corrupt json', 'utf8');
    const svc = new ScratchDictService({
      configPath: cfgPath,
      env: {},
      fetchImpl: vi.fn(),
      macosLookup: async () => null,
    });
    await svc.loadConfig();
    expect(svc.getPublicConfig().preset).toBe('disabled');
    expect(svc.getPublicConfig().mode).toBe('disabled');

    const saved = await svc.saveConfig({ preset: 'zhipu', apiKey: 'sk-secret-9876' });
    expect(saved.baseUrl).toBe(DICT_PRESETS.zhipu.baseUrl);
    expect(saved.model).toBe('glm-4-flash');
    expect(saved.hasApiKey).toBe(true);
    expect(saved.apiKeyHint).toBe('****9876');
    expect(JSON.stringify(saved)).not.toContain('sk-secret-9876');
    const st = await stat(cfgPath);
    expect(st.mode & 0o777).toBe(0o600);

    // Updating model with empty apiKey preserves previous key
    const updated = await svc.saveConfig({ preset: 'zhipu', model: 'glm-4-flash-250414', apiKey: '' });
    expect(updated.hasApiKey).toBe(true);
    expect(updated.apiKeyHint).toBe('****9876');

    // Switching presets updates default baseUrl/model unless explicitly supplied
    const sf = await svc.saveConfig({ preset: 'siliconflow' });
    expect(sf.baseUrl).toBe(DICT_PRESETS.siliconflow.baseUrl);
    expect(sf.model).toBe(DICT_PRESETS.siliconflow.defaultModel);

    // Explicit clearApiKey wipes secret
    const cleared = await svc.saveConfig({ preset: 'disabled', clearApiKey: true });
    expect(cleared.hasApiKey).toBe(false);
    expect(cleared.apiKeyHint).toBe('');

    // Rejects file:// or javascript: URLs in baseUrl and customUrlTemplate
    await expect(svc.saveConfig({
      preset: 'openai-compatible',
      baseUrl: 'file:///etc/passwd',
      model: 'm',
      apiKey: 'k',
    })).rejects.toThrow(/http/i);
    await expect(svc.saveConfig({
      preset: 'custom-http',
      customUrlTemplate: 'javascript:alert(1)//{word}',
    })).rejects.toThrow(/http/i);
  });

  it('supports OpenAI-compatible (Zhipu/SiliconFlow) JSON parsing and Baidu MD5-signed lookup', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({
          choices: [{
            message: {
              content: '{"phonetic":"/test/","pos":"n.","meaningZh":"背压","meaningEn":"backpressure","example":"Apply backpressure on slow ws."}',
            },
          }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ trans_result: [{ src: 'quorum', dst: '法定人数' }] }),
      });

    const svc = new ScratchDictService({
      configPath: cfgPath,
      env: {},
      fetchImpl: fetchMock,
      macosLookup: async () => null,
      platform: 'linux',
    });
    await svc.loadConfig();

    await svc.saveConfig({ preset: 'zhipu', apiKey: 'zhipu-key-1234' });
    const r1 = await svc.lookup('zxq-custom-word');
    expect(r1.found).toBe(true);
    expect(r1.source).toBe('remote');
    expect(r1.meaningZh).toBe('背压');

    const [zhipuUrl, zhipuInit] = fetchMock.mock.calls[0];
    expect(zhipuUrl).toBe('https://open.bigmodel.cn/api/paas/v4/chat/completions');
    expect(zhipuInit.headers.Authorization).toBe('Bearer zhipu-key-1234');

    await svc.saveConfig({ preset: 'baidu', appId: '20260001', apiKey: 'baidu-secret-5678' });
    const r2 = await svc.lookup('quorum-custom');
    expect(r2.found).toBe(true);
    expect(r2.meaningZh).toBe('法定人数');
    const baiduUrl = new URL(fetchMock.mock.calls[1][0]);
    expect(baiduUrl.searchParams.get('appid')).toBe('20260001');
    const salt = baiduUrl.searchParams.get('salt');
    const expectedSign = createHash('md5')
      .update(`20260001quorum-custom${salt}baidu-secret-5678`)
      .digest('hex');
    expect(baiduUrl.searchParams.get('sign')).toMatch(/^[0-9a-f]{32}$/);
    expect(baiduUrl.searchParams.get('sign')).toBe(expectedSign);
  });

  it('supports custom-http template requests, env overrides, and testProvider bypassing local tiers', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url, init) => ({
      ok: true,
      text: async () => JSON.stringify({
        phonetic: '/aɪˈdɛmpətənt/',
        pos: 'adj.',
        meaningZh: '幂等的',
        meaningEn: 'Idempotent',
        echoAuth: init?.headers?.['X-API-Key'] ? 'ok' : 'missing',
        echoUrl: url,
      }),
    }));

    const svc = new ScratchDictService({
      configPath: cfgPath,
      env: {
        ANYMUX_SCRATCH_DICT_PRESET: 'custom-http',
        ANYMUX_SCRATCH_DICT_URL_TEMPLATE: 'https://dict.example.com/v1/lookup?w={word}',
        ANYMUX_SCRATCH_DICT_AUTH_HEADER: 'X-API-Key',
        ANYMUX_SCRATCH_DICT_API_KEY: 'env-secret-4321',
      },
      fetchImpl: fetchMock,
      macosLookup: async () => null,
      platform: 'linux',
    });
    await svc.loadConfig();

    const pub = svc.getPublicConfig();
    expect(pub.envManaged).toBe(true);
    expect(pub.preset).toBe('custom-http');
    expect(pub.mode).toBe('custom-http');
    expect(pub.customUrlTemplate).toBe('https://dict.example.com/v1/lookup?w={word}');
    expect(pub.customAuthHeader).toBe('X-API-Key');
    expect(pub.hasApiKey).toBe(true);
    expect(pub.apiKeyHint).toBe('****4321');
    expect(JSON.stringify(pub)).not.toContain('env-secret-4321');

    // testProvider defaults to 'idempotent' and MUST still exercise the remote provider
    const testRes = await svc.testProvider();
    expect(testRes.ok).toBe(true);
    expect(testRes.source).toBe('remote');
    expect(testRes.result?.meaningZh).toBe('幂等的');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [reqUrl, reqInit] = fetchMock.mock.calls[0];
    expect(reqUrl).toBe('https://dict.example.com/v1/lookup?w=idempotent');
    expect(reqInit.headers['X-API-Key']).toBe('env-secret-4321');
  });

  it('enforces query validation, 4s timeout, 64 KiB cap, secret redaction, and 500-entry LRU eviction', async () => {
    const secret = 'sk-topsecret-token-9999';
    const fetchMock = vi.fn()
      // 1st call: error containing plaintext apiKey -> must be redacted
      .mockRejectedValueOnce(new Error(`Upstream auth failed for Bearer ${secret}`))
      // 2nd call: oversized >64 KiB response via stream -> must abort and fail cleanly
      .mockResolvedValueOnce({
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(40 * 1024).fill(65));
            controller.enqueue(new Uint8Array(40 * 1024).fill(66));
            controller.close();
          },
        }),
      })
      // 3rd call: respects AbortController timeout signal
      .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(init.signal.reason || new Error('Aborted'));
        });
      }));

    const svc = new ScratchDictService({
      configPath: cfgPath,
      env: {},
      fetchImpl: fetchMock,
      macosLookup: async () => null,
      platform: 'linux',
      timeoutMs: 30,
      maxCacheSize: 3,
    });
    await svc.loadConfig();
    await svc.saveConfig({ preset: 'zhipu', apiKey: secret });

    // Query validation
    await expect(svc.lookup('')).rejects.toThrow(/empty/i);
    await expect(svc.lookup('   ')).rejects.toThrow(/empty/i);
    await expect(svc.lookup('a'.repeat(81))).rejects.toThrow(/80/);
    await expect(svc.lookup('bad\x00word')).rejects.toThrow(/control/i);
    await expect(svc.lookup('bad\nword')).rejects.toThrow(/control/i);

    // Redaction
    const errRes = await svc.lookup('zxq-err-1');
    expect(errRes.found).toBe(false);
    expect(errRes.error).not.toContain(secret);
    expect(errRes.error).toContain('[REDACTED]');

    // 64 KiB cap
    const capRes = await svc.lookup('zxq-oversize-2');
    expect(capRes.found).toBe(false);
    expect(capRes.error).toMatch(/64 KiB/i);

    // Timeout via AbortController
    const timeoutRes = await svc.lookup('zxq-timeout-3');
    expect(timeoutRes.found).toBe(false);
    expect(timeoutRes.error).toBeTruthy();

    // LRU eviction with maxCacheSize = 3
    let macCalls = 0;
    const macSvc = new ScratchDictService({
      configPath: cfgPath,
      env: {},
      fetchImpl: vi.fn(),
      macosLookup: async (w) => {
        macCalls += 1;
        return { meaningZh: `zh-${w}` };
      },
      platform: 'darwin',
      maxCacheSize: 3,
    });
    await macSvc.lookup('w1-test');
    await macSvc.lookup('w2-test');
    await macSvc.lookup('w3-test');
    expect(macCalls).toBe(3);
    // Touch w1-test so w2-test becomes LRU
    expect((await macSvc.lookup('w1-test')).cached).toBe(true);
    expect(macCalls).toBe(3);
    // Insert w4-test -> evicts w2-test
    await macSvc.lookup('w4-test');
    expect(macCalls).toBe(4);
    expect((await macSvc.lookup('w1-test')).cached).toBe(true);
    expect(macCalls).toBe(4);
    expect((await macSvc.lookup('w2-test')).cached).toBe(false);
    expect(macCalls).toBe(5);
  });

  it('passes macOS lookup word strictly via argv with zero interpolation and parses Dictionary.app text', async () => {
    const execMock = vi.fn((bin, args, opts, cb) => {
      cb(null, 'ephemeral | BrE ɪˈfɛm(ə)r(ə)l, AmE əˈfɛm(ə)rəl | adjective 短暂的 duǎnzàn de', '');
    });
    const word = 'ephemeral$(rm -rf /)`id`';
    const parsed = await defaultMacosLookup(word, { execFileImpl: execMock, platform: 'darwin' });

    expect(execMock).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = execMock.mock.calls[0];
    expect(bin).toBe('/usr/bin/osascript');
    expect(args[0]).toBe('-l');
    expect(args[1]).toBe('JavaScript');
    expect(args[2]).toBe('-e');
    expect(args[3]).not.toContain(word);
    expect(args[4]).toBe('--');
    expect(args[5]).toBe(word);
    expect(opts.timeout).toBe(2000);
    expect(parsed).toMatchObject({
      phonetic: 'BrE ɪˈfɛm(ə)r(ə)l, AmE əˈfɛm(ə)rəl',
      pos: 'adjective',
    });
    expect(parsed.meaningZh).toContain('短暂的');

    // Regression: leading-dash / -e option injection must stay separated by '--'
    const dashQuery = "-efunction run(){return 'OVERRIDDEN'}";
    await defaultMacosLookup(dashQuery, { execFileImpl: execMock, platform: 'darwin' });
    const [, dashArgs] = execMock.mock.calls[1];
    expect(dashArgs[4]).toBe('--');
    expect(dashArgs[5]).toBe(dashQuery);
    expect(dashArgs[3]).not.toContain(dashQuery);

    // Non-darwin and error cases return null gracefully
    expect(await defaultMacosLookup('test', { platform: 'linux' })).toBeNull();
    expect(await defaultMacosLookup('test', {
      platform: 'darwin',
      execFileImpl: (_b, _a, _o, cb) => cb(new Error('timeout')),
    })).toBeNull();
    expect(parseMacosDefinition('')).toBeNull();
  });

  it.runIf(process.platform === 'darwin')('real macOS osascript treats -e... queries strictly as argv and never executes JXA options', async () => {
    const res = await defaultMacosLookup("-efunction run(){return 'OVERRIDDEN'}");
    expect(res).toBeNull();
  });

  it('persists config round-trip across instances and handles fenced OpenAI JSON, POST custom-http, and disabled/missing testProvider checks', async () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(4000);
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(64 * 1024);
    expect(DEFAULT_CACHE_SIZE).toBe(500);

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({
          choices: [{
            message: {
              content: '```json\n{"phonetic":"/fɛnst/","pos":"adj.","meaningZh":"围栏包裹的","meaningEn":"fenced"}\n```',
            },
          }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ translation: '自定义POST结果' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => 'x'.repeat(64 * 1024 + 1),
      });

    const svc1 = new ScratchDictService({
      configPath: cfgPath,
      env: {},
      fetchImpl: fetchMock,
      macosLookup: async () => null,
      platform: 'linux',
    });
    await svc1.loadConfig();

    const disabledTest = await svc1.testProvider();
    expect(disabledTest.ok).toBe(false);
    expect(disabledTest.source).toBe('none');

    await svc1.saveConfig({ preset: 'siliconflow' });
    const missingKeyTest = await svc1.testProvider();
    expect(missingKeyTest.ok).toBe(false);
    expect(missingKeyTest.error).toMatch(/apiKey/i);

    await svc1.saveConfig({
      preset: 'openai-compatible',
      baseUrl: 'https://llm.example.com/v1',
      model: 'custom-model',
      apiKey: 'sk-custom-4567',
    });

    // Reload from disk in a fresh instance
    const svc2 = new ScratchDictService({
      configPath: cfgPath,
      env: {},
      fetchImpl: fetchMock,
      macosLookup: async () => null,
      platform: 'linux',
    });
    await svc2.loadConfig();
    const pub = svc2.getPublicConfig();
    expect(pub.preset).toBe('openai-compatible');
    expect(pub.baseUrl).toBe('https://llm.example.com/v1');
    expect(pub.model).toBe('custom-model');
    expect(pub.hasApiKey).toBe(true);
    expect(pub.apiKeyHint).toBe('****4567');

    const fenced = await svc2.lookup('zxq-fenced');
    expect(fenced.found).toBe(true);
    expect(fenced.meaningZh).toBe('围栏包裹的');

    await svc2.saveConfig({
      preset: 'custom-http',
      customUrlTemplate: 'https://api.example.com/dict',
      customMethod: 'POST',
      customAuthHeader: 'Authorization',
      apiKey: 'tok-8888',
    });
    const postRes = await svc2.lookup('zxq-post');
    expect(postRes.found).toBe(true);
    expect(postRes.meaningZh).toBe('自定义POST结果');
    expect(fetchMock.mock.calls[1][1].method).toBe('POST');
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer tok-8888');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ word: 'zxq-post' });

    // .text() fallback also enforces 64 KiB cap
    const textCapRes = await svc2.lookup('zxq-big-text');
    expect(textCapRes.found).toBe(false);
    expect(textCapRes.error).toMatch(/64 KiB/i);
  });
});
