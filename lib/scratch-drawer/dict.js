import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { replaceFile } from '../atomic-file.js';
import { AppError, ErrorCode } from '../servers/errors.js';

export const DEFAULT_TIMEOUT_MS = 4000;
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_CACHE_SIZE = 500;
export const MAX_QUERY_LENGTH = 80;

const MACOS_LOOKUP_TIMEOUT_MS = 2000;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const RAW_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CJK_RE = /[\u4e00-\u9fff]/;

const ENV_OVERRIDE_KEYS = [
  'ANYMUX_SCRATCH_DICT_PRESET',
  'ANYMUX_SCRATCH_DICT_BASE_URL',
  'ANYMUX_SCRATCH_DICT_MODEL',
  'ANYMUX_SCRATCH_DICT_APP_ID',
  'ANYMUX_SCRATCH_DICT_API_KEY',
  'ANYMUX_SCRATCH_DICT_URL_TEMPLATE',
  'ANYMUX_SCRATCH_DICT_AUTH_HEADER',
];

export const DICT_PRESETS = Object.freeze({
  disabled: Object.freeze({
    label: '仅本地（关闭在线词典）',
    mode: 'disabled',
    baseUrl: '',
    defaultModel: '',
  }),
  zhipu: Object.freeze({
    label: '智谱 BigModel (glm-4-flash)',
    mode: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
  }),
  siliconflow: Object.freeze({
    label: '硅基流动 SiliconFlow (Qwen2.5-7B)',
    mode: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
  }),
  baidu: Object.freeze({
    label: '百度翻译 (通用/词典 API)',
    mode: 'baidu',
    baseUrl: 'https://fanyi-api.baidu.com/api/trans/vip/translate',
    defaultModel: '',
  }),
  'openai-compatible': Object.freeze({
    label: 'OpenAI 兼容接口',
    mode: 'openai',
    baseUrl: '',
    defaultModel: '',
  }),
  'custom-http': Object.freeze({
    label: '自定义 HTTP REST',
    mode: 'custom-http',
    baseUrl: '',
    defaultModel: '',
  }),
});

const JXA_DICT_SCRIPT = [
  'ObjC.import("CoreServices");',
  'function run(argv) {',
  '  var word = String((argv && argv[0]) || "");',
  '  if (!word) return "";',
  '  var range = $.CFRangeMake(0, word.length);',
  '  var res = $.DCSCopyTextDefinition($(), $(word), range);',
  '  if (!res || (res.isNil && res.isNil())) return "";',
  '  var ns = ObjC.castRefToObject(res);',
  '  return ns ? String(ObjC.unwrap(ns) || "") : "";',
  '}',
].join('\n');

const GLOSSARY_INDEX = loadGlossaryIndex();

function loadGlossaryIndex() {
  const raw = readFileSync(new URL('./dev-glossary.json', import.meta.url), 'utf8');
  const parsed = JSON.parse(raw);
  const index = new Map();
  for (const [term, entry] of Object.entries(parsed)) {
    index.set(term.toLowerCase(), Object.freeze({ ...entry }));
  }
  return index;
}

function validationError(message) {
  return new AppError(ErrorCode.VALIDATION_ERROR, message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanString(value, maxLen = 1024) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function validateQuery(rawWord) {
  if (typeof rawWord !== 'string') {
    throw validationError('Lookup query must be a string');
  }
  if (RAW_CONTROL_RE.test(rawWord)) {
    throw validationError('Lookup query must not contain control characters');
  }
  const word = rawWord.trim();
  if (!word) {
    throw validationError('Lookup query must not be empty');
  }
  if (word.length > MAX_QUERY_LENGTH) {
    throw validationError(`Lookup query exceeds ${MAX_QUERY_LENGTH} characters`);
  }
  if (CONTROL_RE.test(word)) {
    throw validationError('Lookup query must not contain control characters');
  }
  return word;
}

function assertHttpUrl(rawUrl, label = 'URL') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_RE.test(rawUrl)) {
    throw validationError(`${label} must be a valid http: or https: URL`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw validationError(`${label} must be a valid http: or https: URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw validationError(`${label} must use http: or https: protocol`);
  }
  return parsed.toString();
}

function validateTemplateUrl(rawTemplate) {
  if (typeof rawTemplate !== 'string' || !rawTemplate.trim() || CONTROL_RE.test(rawTemplate)) {
    throw validationError('customUrlTemplate must be a valid http: or https: URL template');
  }
  const probe = rawTemplate.trim().split('{word}').join('test');
  assertHttpUrl(probe, 'customUrlTemplate');
  return rawTemplate.trim();
}

function validateHeaderName(rawName) {
  const name = cleanString(rawName, 128);
  if (!name) return '';
  if (!HTTP_HEADER_NAME_RE.test(name)) {
    throw validationError('customAuthHeader must be a valid HTTP header name');
  }
  return name;
}

function maskApiKey(apiKey) {
  if (!apiKey) return '';
  return apiKey.length > 4 ? `****${apiKey.slice(-4)}` : '****';
}

function redactSecrets(text, secrets) {
  let out = String(text || '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue;
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out;
}

function defaultStoredConfig() {
  return {
    preset: 'disabled',
    mode: 'disabled',
    baseUrl: '',
    model: '',
    appId: '',
    apiKey: '',
    customUrlTemplate: '',
    customMethod: 'GET',
    customAuthHeader: 'Authorization',
  };
}

function sanitizeStoredConfig(raw) {
  const base = defaultStoredConfig();
  if (!isPlainObject(raw)) return base;

  const preset = typeof raw.preset === 'string' && Object.hasOwn(DICT_PRESETS, raw.preset)
    ? raw.preset
    : 'disabled';
  const presetMeta = DICT_PRESETS[preset];

  let baseUrl = cleanString(raw.baseUrl, 512) || presetMeta.baseUrl;
  if (baseUrl) {
    try {
      assertHttpUrl(baseUrl, 'baseUrl');
    } catch {
      baseUrl = presetMeta.baseUrl;
    }
  }

  let customUrlTemplate = cleanString(raw.customUrlTemplate, 1024);
  if (customUrlTemplate) {
    try {
      customUrlTemplate = validateTemplateUrl(customUrlTemplate);
    } catch {
      customUrlTemplate = '';
    }
  }

  let customAuthHeader = 'Authorization';
  if (typeof raw.customAuthHeader === 'string' && raw.customAuthHeader.trim()) {
    try {
      customAuthHeader = validateHeaderName(raw.customAuthHeader) || 'Authorization';
    } catch {
      customAuthHeader = 'Authorization';
    }
  }

  const method = String(raw.customMethod || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';

  return {
    preset,
    mode: presetMeta.mode,
    baseUrl,
    model: cleanString(raw.model, 256) || presetMeta.defaultModel,
    appId: cleanString(raw.appId, 128),
    apiKey: typeof raw.apiKey === 'string' && !CONTROL_RE.test(raw.apiKey) ? raw.apiKey.trim() : '',
    customUrlTemplate,
    customMethod: method,
    customAuthHeader,
  };
}

function normalizeEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const entry = {};
  const phonetic = cleanString(raw.phonetic, 160);
  const pos = cleanString(raw.pos, 64);
  const meaningZh = cleanString(raw.meaningZh, 1200);
  const meaningEn = cleanString(raw.meaningEn, 1200);
  const example = cleanString(raw.example, 600);
  if (phonetic) entry.phonetic = phonetic;
  if (pos) entry.pos = pos;
  if (meaningZh) entry.meaningZh = meaningZh;
  if (meaningEn) entry.meaningEn = meaningEn;
  if (example) entry.example = example;
  if (!entry.meaningZh && !entry.meaningEn) return null;
  return entry;
}

/**
 * Parses raw text returned by macOS CoreServices DCSCopyTextDefinition into
 * structured dictionary fields.
 */
export function parseMacosDefinition(rawText) {
  if (typeof rawText !== 'string') return null;
  const cleaned = rawText.replace(/\r\n?/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;

  let phonetic = '';
  let body = cleaned;

  if (cleaned.includes('|')) {
    const parts = cleaned.split('|');
    if (parts.length >= 3) {
      phonetic = parts[1].trim();
      body = parts.slice(2).join('|').trim();
    } else if (parts.length === 2) {
      body = parts[1].trim();
    }
  }

  if (!body) return null;

  let pos = '';
  const posMatch = body.match(
    /^(?:[A-Z]\.\s+)?(transitive verb|intransitive verb|phrasal verb|plural noun|noun|verb|adjective|adverb|preposition|conjunction|pronoun|interjection|abbreviation|exclamation|determiner|n\.|v\.|adj\.|adv\.|prep\.|conj\.|pron\.|interj\.)\b\s*(.*)$/i
  );
  if (posMatch) {
    pos = posMatch[1].trim();
    if (posMatch[2]?.trim()) {
      body = posMatch[2].trim();
    }
  }

  let example = '';
  const exampleIdx = body.indexOf('▸');
  if (exampleIdx > 0) {
    example = body.slice(exampleIdx + 1).trim();
    body = body.slice(0, exampleIdx).trim();
  }

  const out = {};
  if (phonetic) out.phonetic = phonetic;
  if (pos) out.pos = pos;
  if (CJK_RE.test(body)) {
    out.meaningZh = body;
  } else {
    out.meaningEn = body;
  }
  if (example) out.example = example;
  return normalizeEntry(out);
}

/**
 * Queries macOS Dictionary.app via JXA CoreServices without shell interpolation.
 */
export function defaultMacosLookup(word, {
  execFileImpl = execFile,
  platform = process.platform,
  timeoutMs = MACOS_LOOKUP_TIMEOUT_MS,
} = {}) {
  if (platform !== 'darwin' || typeof word !== 'string' || !word) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      execFileImpl(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', JXA_DICT_SCRIPT, '--', word],
        { timeout: timeoutMs, maxBuffer: DEFAULT_MAX_RESPONSE_BYTES },
        (err, stdout) => {
          if (err || typeof stdout !== 'string') {
            resolve(null);
            return;
          }
          resolve(parseMacosDefinition(stdout));
        }
      );
    } catch {
      resolve(null);
    }
  });
}

async function readCappedText(res, maxBytes) {
  const lenHeader = res?.headers?.get?.('content-length');
  if (lenHeader !== null && lenHeader !== undefined && lenHeader !== '') {
    const contentLength = Number(lenHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Response exceeds ${Math.round(maxBytes / 1024)} KiB limit`);
    }
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const chunks = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response exceeds ${Math.round(maxBytes / 1024)} KiB limit`);
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      return chunks.join('');
    } finally {
      reader.releaseLock?.();
    }
  }

  const text = typeof res?.text === 'function' ? await res.text() : '';
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Response exceeds ${Math.round(maxBytes / 1024)} KiB limit`);
  }
  return text;
}

async function boundedFetchText(fetchImpl, url, init, { timeoutMs, maxResponseBytes }) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Dictionary request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const bodyText = await readCappedText(res, maxResponseBytes);
    if (!res.ok) {
      const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 200);
      throw new Error(`HTTP ${res.status || 'error'}${snippet ? `: ${snippet}` : ''}`);
    }
    return bodyText;
  } finally {
    clearTimeout(timer);
  }
}

function tryParseJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // continue to brace fallback
      }
    }
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function parseOpenAiPayload(bodyText) {
  const payload = tryParseJson(bodyText);
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) return null;

  const parsed = tryParseJson(content);
  if (isPlainObject(parsed)) {
    if (parsed.found === false) return null;
    return normalizeEntry(parsed);
  }

  const plain = content.trim();
  if (!plain || plain.includes('"found":false') || plain.includes('"found": false')) {
    return null;
  }
  return normalizeEntry(CJK_RE.test(plain) ? { meaningZh: plain } : { meaningEn: plain });
}

function parseCustomHttpPayload(bodyText) {
  const parsed = tryParseJson(bodyText);
  if (Array.isArray(parsed) && parsed.length > 0 && isPlainObject(parsed[0])) {
    const first = parsed[0];
    const firstMeaning = Array.isArray(first.meanings) ? first.meanings[0] : null;
    const firstDef = Array.isArray(firstMeaning?.definitions) ? firstMeaning.definitions[0] : null;
    return normalizeEntry({
      phonetic: first.phonetic || first.phonetics?.find((p) => p?.text)?.text,
      pos: firstMeaning?.partOfSpeech,
      meaningEn: firstDef?.definition,
      example: firstDef?.example,
    });
  }
  if (isPlainObject(parsed)) {
    if (parsed.found === false) return null;
    if (Array.isArray(parsed.trans_result) && parsed.trans_result.length > 0) {
      const dst = parsed.trans_result.map((r) => r?.dst).filter(Boolean).join('; ').trim();
      return normalizeEntry({ meaningZh: dst });
    }
    const zh = parsed.meaningZh ?? parsed.zh ?? parsed.translation ?? parsed.dst;
    const en = parsed.meaningEn ?? parsed.en ?? parsed.definition ?? parsed.meaning;
    return normalizeEntry({
      phonetic: parsed.phonetic,
      pos: parsed.pos ?? parsed.partOfSpeech,
      meaningZh: typeof zh === 'string' ? zh : '',
      meaningEn: typeof en === 'string' ? en : '',
      example: parsed.example,
    });
  }
  const plain = String(bodyText || '').trim();
  if (!plain || plain.startsWith('<')) return null;
  return normalizeEntry(CJK_RE.test(plain) ? { meaningZh: plain } : { meaningEn: plain });
}

function buildRemoteMissingReason(cfg) {
  if (cfg.mode === 'disabled') return 'Remote dictionary provider is disabled';
  if (cfg.mode === 'openai') {
    if (!cfg.baseUrl) return 'baseUrl is required for OpenAI-compatible lookup';
    if (!cfg.model) return 'model is required for OpenAI-compatible lookup';
    if ((cfg.preset === 'zhipu' || cfg.preset === 'siliconflow') && !cfg.apiKey) {
      return `apiKey is required for ${cfg.preset} preset`;
    }
    return '';
  }
  if (cfg.mode === 'baidu') {
    if (!cfg.appId || !cfg.apiKey) return 'appId and apiKey are required for baidu preset';
    return '';
  }
  if (cfg.mode === 'custom-http') {
    if (!cfg.customUrlTemplate) return 'customUrlTemplate is required for custom-http preset';
    return '';
  }
  return 'Unsupported dictionary mode';
}

const REMOTE_HANDLERS = {
  async openai(word, cfg, opts) {
    const normalizedBase = assertHttpUrl(cfg.baseUrl, 'baseUrl').replace(/\/+$/, '');
    const endpoint = normalizedBase.endsWith('/chat/completions')
      ? normalizedBase
      : `${normalizedBase}/chat/completions`;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (cfg.apiKey) {
      headers.Authorization = `Bearer ${cfg.apiKey}`;
    }
    const body = JSON.stringify({
      model: cfg.model,
      temperature: 0.1,
      max_tokens: 300,
      messages: [
        {
          role: 'system',
          content: 'You are a concise English-Chinese software engineering dictionary. Reply ONLY with JSON: {"phonetic":"","pos":"","meaningZh":"","meaningEn":"","example":""}. If unknown, reply {"found":false}.',
        },
        { role: 'user', content: `Define: ${word}` },
      ],
    });
    const text = await boundedFetchText(opts.fetchImpl, endpoint, { method: 'POST', headers, body }, opts);
    return parseOpenAiPayload(text);
  },

  async baidu(word, cfg, opts) {
    const endpoint = new URL(assertHttpUrl(cfg.baseUrl || DICT_PRESETS.baidu.baseUrl, 'baseUrl'));
    const salt = String(Date.now());
    const sign = createHash('md5').update(`${cfg.appId}${word}${salt}${cfg.apiKey}`).digest('hex');
    endpoint.searchParams.set('q', word);
    endpoint.searchParams.set('from', 'auto');
    endpoint.searchParams.set('to', 'zh');
    endpoint.searchParams.set('appid', cfg.appId);
    endpoint.searchParams.set('salt', salt);
    endpoint.searchParams.set('sign', sign);

    const text = await boundedFetchText(opts.fetchImpl, endpoint.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }, opts);
    const data = tryParseJson(text);
    if (!isPlainObject(data)) {
      throw new Error('Invalid JSON response from Baidu Translate');
    }
    if (data.error_code && String(data.error_code) !== '52000') {
      throw new Error(`Baidu Translate error ${data.error_code}: ${data.error_msg || 'request failed'}`);
    }
    if (!Array.isArray(data.trans_result) || data.trans_result.length === 0) return null;
    const dst = data.trans_result.map((item) => item?.dst).filter(Boolean).join('; ').trim();
    return normalizeEntry({ meaningZh: dst });
  },

  async 'custom-http'(word, cfg, opts) {
    const targetUrl = assertHttpUrl(
      validateTemplateUrl(cfg.customUrlTemplate).split('{word}').join(encodeURIComponent(word)),
      'customUrlTemplate'
    );
    const method = cfg.customMethod === 'POST' ? 'POST' : 'GET';
    const headers = { Accept: 'application/json' };
    if (cfg.apiKey) {
      const headerName = validateHeaderName(cfg.customAuthHeader) || 'Authorization';
      headers[headerName] = headerName.toLowerCase() === 'authorization'
        && !/^(Bearer|Basic|Token)\s+/i.test(cfg.apiKey)
        ? `Bearer ${cfg.apiKey}`
        : cfg.apiKey;
    }
    const init = { method, headers };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify({ word });
    }
    const text = await boundedFetchText(opts.fetchImpl, targetUrl, init, opts);
    return parseCustomHttpPayload(text);
  },
};

function resolvePreset(input, existing) {
  if (input.preset !== undefined) {
    if (typeof input.preset !== 'string' || !Object.hasOwn(DICT_PRESETS, input.preset)) {
      throw validationError(`Unsupported dictionary preset: ${String(input.preset)}`);
    }
    return input.preset;
  }
  if (input.mode !== undefined) {
    if (input.mode === 'disabled') return 'disabled';
    if (input.mode === 'baidu') return 'baidu';
    if (input.mode === 'custom-http') return 'custom-http';
    if (input.mode === 'openai' || input.mode === 'openai-compatible') {
      return DICT_PRESETS[existing.preset]?.mode === 'openai' ? existing.preset : 'openai-compatible';
    }
    throw validationError(`Unsupported dictionary mode: ${String(input.mode)}`);
  }
  return existing.preset;
}

/**
 * 3-tier dictionary lookup service (built-in dev glossary -> macOS Dictionary ->
 * configurable remote provider) with 0o600 config persistence and LRU cache.
 */
export class ScratchDictService {
  constructor({
    configPath = '',
    env = process.env,
    fetchImpl = fetch,
    macosLookup = defaultMacosLookup,
    platform = process.platform,
    maxCacheSize = DEFAULT_CACHE_SIZE,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  } = {}) {
    this.configPath = configPath;
    this._env = env || {};
    this._fetchImpl = fetchImpl;
    this._macosLookup = macosLookup;
    this._platform = platform;
    this._maxCacheSize = Math.max(1, Number(maxCacheSize) || DEFAULT_CACHE_SIZE);
    this._timeoutMs = Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this._maxResponseBytes = Math.max(1024, Number(maxResponseBytes) || DEFAULT_MAX_RESPONSE_BYTES);
    this._stored = defaultStoredConfig();
    this._cache = new Map();
    this._queue = Promise.resolve();
    this._writeSeq = 0;
  }

  async loadConfig() {
    if (!this.configPath) return;
    try {
      const raw = await readFile(this.configPath, 'utf8');
      this._stored = sanitizeStoredConfig(JSON.parse(raw));
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.warn('[scratch-dict] failed to parse config, resetting to defaults');
      }
      this._stored = defaultStoredConfig();
    }
  }

  _hasEnvOverrides() {
    return ENV_OVERRIDE_KEYS.some((key) => typeof this._env[key] === 'string' && this._env[key].trim() !== '');
  }

  _effectiveConfig() {
    const base = { ...this._stored };
    const env = this._env;

    const envPresetRaw = typeof env.ANYMUX_SCRATCH_DICT_PRESET === 'string' ? env.ANYMUX_SCRATCH_DICT_PRESET.trim() : '';
    if (envPresetRaw && Object.hasOwn(DICT_PRESETS, envPresetRaw)) {
      const presetMeta = DICT_PRESETS[envPresetRaw];
      if (envPresetRaw !== base.preset) {
        base.baseUrl = presetMeta.baseUrl;
        base.model = presetMeta.defaultModel;
      }
      base.preset = envPresetRaw;
      base.mode = presetMeta.mode;
    }

    if (typeof env.ANYMUX_SCRATCH_DICT_BASE_URL === 'string' && env.ANYMUX_SCRATCH_DICT_BASE_URL.trim()) {
      base.baseUrl = env.ANYMUX_SCRATCH_DICT_BASE_URL.trim();
    }
    if (typeof env.ANYMUX_SCRATCH_DICT_MODEL === 'string' && env.ANYMUX_SCRATCH_DICT_MODEL.trim()) {
      base.model = env.ANYMUX_SCRATCH_DICT_MODEL.trim();
    }
    if (typeof env.ANYMUX_SCRATCH_DICT_APP_ID === 'string' && env.ANYMUX_SCRATCH_DICT_APP_ID.trim()) {
      base.appId = env.ANYMUX_SCRATCH_DICT_APP_ID.trim();
    }
    if (typeof env.ANYMUX_SCRATCH_DICT_API_KEY === 'string' && env.ANYMUX_SCRATCH_DICT_API_KEY.trim()) {
      base.apiKey = env.ANYMUX_SCRATCH_DICT_API_KEY.trim();
    }
    if (typeof env.ANYMUX_SCRATCH_DICT_URL_TEMPLATE === 'string' && env.ANYMUX_SCRATCH_DICT_URL_TEMPLATE.trim()) {
      base.customUrlTemplate = env.ANYMUX_SCRATCH_DICT_URL_TEMPLATE.trim();
    }
    if (typeof env.ANYMUX_SCRATCH_DICT_AUTH_HEADER === 'string' && env.ANYMUX_SCRATCH_DICT_AUTH_HEADER.trim()) {
      base.customAuthHeader = env.ANYMUX_SCRATCH_DICT_AUTH_HEADER.trim();
    }

    return base;
  }

  _allSecrets(cfg) {
    return [
      cfg?.apiKey,
      this._stored?.apiKey,
      this._env?.ANYMUX_SCRATCH_DICT_API_KEY,
    ];
  }

  getPublicConfig() {
    const cfg = this._effectiveConfig();
    return {
      mode: cfg.mode,
      preset: cfg.preset,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      appId: cfg.appId,
      customUrlTemplate: cfg.customUrlTemplate,
      customMethod: cfg.customMethod,
      customAuthHeader: cfg.customAuthHeader,
      hasApiKey: Boolean(cfg.apiKey),
      apiKeyHint: maskApiKey(cfg.apiKey),
      envManaged: this._hasEnvOverrides(),
      presets: DICT_PRESETS,
    };
  }

  saveConfig(input) {
    if (!isPlainObject(input)) {
      return Promise.reject(validationError('Dictionary config payload must be an object'));
    }
    return this._enqueue(async () => {
      if (!this.configPath) {
        throw validationError('configPath is required to persist dictionary config');
      }

      const prev = this._stored;
      const preset = resolvePreset(input, prev);
      const presetMeta = DICT_PRESETS[preset];
      const presetChanged = preset !== prev.preset;

      let nextBaseUrl;
      if (input.baseUrl !== undefined) {
        if (typeof input.baseUrl !== 'string') throw validationError('baseUrl must be a string');
        const trimmed = input.baseUrl.trim();
        nextBaseUrl = trimmed ? assertHttpUrl(trimmed, 'baseUrl') : presetMeta.baseUrl;
      } else {
        nextBaseUrl = presetChanged ? presetMeta.baseUrl : (prev.baseUrl || presetMeta.baseUrl);
      }

      let nextModel;
      if (input.model !== undefined) {
        if (typeof input.model !== 'string') throw validationError('model must be a string');
        const trimmed = input.model.trim();
        if (CONTROL_RE.test(trimmed)) throw validationError('model must not contain control characters');
        nextModel = trimmed || presetMeta.defaultModel;
      } else {
        nextModel = presetChanged ? presetMeta.defaultModel : (prev.model || presetMeta.defaultModel);
      }

      let nextAppId = prev.appId;
      if (input.appId !== undefined) {
        if (typeof input.appId !== 'string') throw validationError('appId must be a string');
        if (CONTROL_RE.test(input.appId)) throw validationError('appId must not contain control characters');
        nextAppId = input.appId.trim().slice(0, 128);
      }

      let nextUrlTemplate = prev.customUrlTemplate;
      if (input.customUrlTemplate !== undefined) {
        if (typeof input.customUrlTemplate !== 'string') throw validationError('customUrlTemplate must be a string');
        const trimmed = input.customUrlTemplate.trim();
        nextUrlTemplate = trimmed ? validateTemplateUrl(trimmed) : '';
      }

      let nextMethod = prev.customMethod;
      if (input.customMethod !== undefined) {
        const upper = String(input.customMethod).trim().toUpperCase();
        if (upper !== 'GET' && upper !== 'POST') {
          throw validationError('customMethod must be GET or POST');
        }
        nextMethod = upper;
      }

      let nextAuthHeader = prev.customAuthHeader;
      if (input.customAuthHeader !== undefined) {
        if (typeof input.customAuthHeader !== 'string') throw validationError('customAuthHeader must be a string');
        nextAuthHeader = validateHeaderName(input.customAuthHeader) || 'Authorization';
      }

      let nextApiKey = prev.apiKey;
      if (input.clearApiKey === true) {
        nextApiKey = '';
      } else if (input.apiKey !== undefined) {
        if (typeof input.apiKey !== 'string') throw validationError('apiKey must be a string');
        if (CONTROL_RE.test(input.apiKey)) throw validationError('apiKey must not contain control characters');
        const trimmed = input.apiKey.trim();
        if (trimmed) {
          nextApiKey = trimmed;
        }
      }

      const nextConfig = {
        preset,
        mode: presetMeta.mode,
        baseUrl: nextBaseUrl,
        model: nextModel,
        appId: nextAppId,
        apiKey: nextApiKey,
        customUrlTemplate: nextUrlTemplate,
        customMethod: nextMethod,
        customAuthHeader: nextAuthHeader,
      };

      await this._writeConfigUnsafe(nextConfig);
      this._stored = nextConfig;
      this._clearRemoteCache();
      return this.getPublicConfig();
    });
  }

  async lookup(rawWord) {
    const word = validateQuery(rawWord);
    const key = word.toLowerCase();

    const glossaryHit = GLOSSARY_INDEX.get(key);
    if (glossaryHit) {
      return { word, found: true, source: 'glossary', ...glossaryHit, cached: false };
    }

    const cached = this._getCache(key);
    if (cached) {
      return { word, found: true, ...cached, cached: true };
    }

    if (this._platform === 'darwin' && typeof this._macosLookup === 'function') {
      let macResult = null;
      try {
        macResult = normalizeEntry(await this._macosLookup(word));
      } catch {
        macResult = null;
      }
      if (macResult) {
        const entry = { source: 'macos', ...macResult };
        this._setCache(key, entry);
        return { word, found: true, ...entry, cached: false };
      }
    }

    const cfg = this._effectiveConfig();
    if (buildRemoteMissingReason(cfg)) {
      return { word, found: false, source: 'none' };
    }

    try {
      const remoteResult = await this._lookupRemote(word, cfg);
      if (remoteResult) {
        const entry = { source: 'remote', ...remoteResult };
        this._setCache(key, entry);
        return { word, found: true, ...entry, cached: false };
      }
      return { word, found: false, source: 'none' };
    } catch (err) {
      return {
        word,
        found: false,
        source: 'none',
        error: redactSecrets(err?.message || 'Remote dictionary lookup failed', this._allSecrets(cfg)),
      };
    }
  }

  async testProvider(rawWord = 'idempotent') {
    const word = validateQuery(rawWord);
    const cfg = this._effectiveConfig();
    const missingReason = buildRemoteMissingReason(cfg);
    if (missingReason) {
      return {
        ok: false,
        latencyMs: 0,
        source: cfg.mode === 'disabled' ? 'none' : 'remote',
        error: missingReason,
      };
    }

    const started = performance.now();
    try {
      const remoteResult = await this._lookupRemote(word, cfg);
      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      if (!remoteResult) {
        return {
          ok: false,
          latencyMs,
          source: 'remote',
          error: 'Provider returned an empty definition',
        };
      }
      return {
        ok: true,
        latencyMs,
        source: 'remote',
        result: { word, found: true, source: 'remote', ...remoteResult },
      };
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      return {
        ok: false,
        latencyMs,
        source: 'remote',
        error: redactSecrets(err?.message || 'Remote dictionary test failed', this._allSecrets(cfg)),
      };
    }
  }

  async _lookupRemote(word, cfg) {
    const handler = REMOTE_HANDLERS[cfg.mode];
    if (!handler) return null;
    return handler(word, cfg, {
      fetchImpl: this._fetchImpl,
      timeoutMs: this._timeoutMs,
      maxResponseBytes: this._maxResponseBytes,
    });
  }

  _getCache(key) {
    if (!this._cache.has(key)) return null;
    const val = this._cache.get(key);
    this._cache.delete(key);
    this._cache.set(key, val);
    return val;
  }

  _setCache(key, val) {
    if (this._cache.has(key)) {
      this._cache.delete(key);
    } else if (this._cache.size >= this._maxCacheSize) {
      const oldestKey = this._cache.keys().next().value;
      if (oldestKey !== undefined) {
        this._cache.delete(oldestKey);
      }
    }
    this._cache.set(key, val);
  }

  _clearRemoteCache() {
    for (const [key, entry] of this._cache.entries()) {
      if (entry.source === 'remote') {
        this._cache.delete(key);
      }
    }
  }

  _enqueue(fn) {
    const next = this._queue.then(fn, fn);
    this._queue = next.catch(() => {});
    return next;
  }

  async _writeConfigUnsafe(config) {
    await mkdir(dirname(this.configPath), { recursive: true, mode: DIR_MODE });
    const tmp = `${this.configPath}.${process.pid}.${++this._writeSeq}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(config, null, 2), { mode: FILE_MODE });
      await chmod(tmp, FILE_MODE);
      await replaceFile(tmp, this.configPath);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }
}
