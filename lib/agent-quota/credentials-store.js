// Owner-only (0o600) credential store for API-key-based Agent Quota providers.
// Secrets stay strictly on the host running AnyMux; only masked status hints are
// ever returned to browsers.

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { AppError, ErrorCode } from '../servers/errors.js';
import { replaceFile } from '../atomic-file.js';
import { configDirectory } from '../runtime-config.js';

export const ALLOWED_KEY_PROVIDERS = Object.freeze({
  deepseek: Object.freeze({ sites: null }),
  zcode: Object.freeze({ sites: ['bigmodel', 'zai'], defaultSite: 'bigmodel' }),
  minimax: Object.freeze({ sites: ['cn', 'intl'], defaultSite: 'intl' }),
  'opencode-go': Object.freeze({ sites: null }),
});

function maskSecret(secret) {
  const s = String(secret || '').trim();
  if (!s) return null;
  if (s.length <= 8) return `${s.slice(0, 2)}...${s.slice(-2)}`;
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

async function atomicWriteJson(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await replaceFile(tmp, filePath);
  await chmod(filePath, 0o600).catch(() => {});
}

export function createQuotaCredentialsStore({ configDir, filePath } = {}) {
  const resolvedDir = configDirectory({ configDir });
  const storePath = filePath || join(resolvedDir, 'agent-quota-credentials.json');
  let writeQueue = Promise.resolve();
  let cache = null;

  async function readAll() {
    if (cache) return cache;
    try {
      const raw = JSON.parse(await readFile(storePath, 'utf8'));
      const entries = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.providers && typeof raw.providers === 'object'
        ? raw.providers
        : {};
      cache = entries;
      return cache;
    } catch {
      cache = {};
      return cache;
    }
  }

  function assertProvider(provider) {
    if (!Object.hasOwn(ALLOWED_KEY_PROVIDERS, provider)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, `不支持在此配置凭据的服务: ${String(provider || '')}`);
    }
    return ALLOWED_KEY_PROVIDERS[provider];
  }

  async function getPublicStatus() {
    const entries = await readAll();
    const out = {};
    for (const provider of Object.keys(ALLOWED_KEY_PROVIDERS)) {
      const entry = entries[provider];
      const configured = Boolean(entry && typeof entry.apiKey === 'string' && entry.apiKey.trim());
      out[provider] = {
        configured,
        site: entry?.site || ALLOWED_KEY_PROVIDERS[provider].defaultSite || null,
        hint: configured ? maskSecret(entry.apiKey) : null,
        updatedAt: Number.isFinite(Number(entry?.updatedAt)) ? Number(entry.updatedAt) : null,
      };
    }
    return out;
  }

  async function getSecret(provider) {
    if (!Object.hasOwn(ALLOWED_KEY_PROVIDERS, provider)) return null;
    const entries = await readAll();
    const entry = entries[provider];
    if (!entry || typeof entry.apiKey !== 'string' || !entry.apiKey.trim()) return null;
    return {
      apiKey: entry.apiKey.trim(),
      site: entry.site || ALLOWED_KEY_PROVIDERS[provider].defaultSite || null,
      updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : null,
    };
  }

  async function setSecret(provider, input = {}) {
    const spec = assertProvider(provider);
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!apiKey || apiKey.length > 4096 || /[\r\n]/.test(apiKey)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'API Key 格式无效');
    }
    let site = null;
    if (spec.sites) {
      const requested = typeof input.site === 'string' ? input.site.trim() : '';
      site = requested || spec.defaultSite;
      if (!spec.sites.includes(site)) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, `不支持的站点选择: ${site}`);
      }
    }
    const op = writeQueue.catch(() => {}).then(async () => {
      const entries = await readAll();
      const next = {
        ...entries,
        [provider]: {
          apiKey,
          ...(site ? { site } : {}),
          updatedAt: Date.now(),
        },
      };
      await atomicWriteJson(storePath, { version: 1, providers: next });
      cache = next;
      return (await getPublicStatus())[provider];
    });
    writeQueue = op;
    return op;
  }

  async function deleteSecret(provider) {
    assertProvider(provider);
    const op = writeQueue.catch(() => {}).then(async () => {
      const entries = await readAll();
      if (!entries[provider]) return (await getPublicStatus())[provider];
      const next = { ...entries };
      delete next[provider];
      await atomicWriteJson(storePath, { version: 1, providers: next });
      cache = next;
      return (await getPublicStatus())[provider];
    });
    writeQueue = op;
    return op;
  }

  return {
    storePath,
    getPublicStatus,
    getSecret,
    setSecret,
    deleteSecret,
  };
}
