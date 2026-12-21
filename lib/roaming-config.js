// Unified roaming & relay runtime configuration store.
//
// All personal configuration (DuckDNS credentials, optional relay pagesURL,
// extra allowed CIDRs) lives strictly under `configDir` (0600) — `settings.json`
// for managed macOS desktop runtimes or `roaming.json` for source installs —
// with read-only fallback compatibility for legacy `duckdns.env`.
// Never writes personal URLs, domains, or tokens into the git repository.

import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { validateRelayInputs } from './relay-builder.js';

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TOKEN_MAX_LEN = 2048;

export function normalizeDuckDnsSubdomain(raw) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/\.duckdns\.org\.?$/, '');
  if (!cleaned) return '';
  if (!DNS_LABEL_RE.test(cleaned)) {
    throw new Error('DuckDNS 子域名格式不正确，请只填写子域名（如 mybox）');
  }
  return cleaned;
}

export function normalizePagesUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const validated = validateRelayInputs({ builtin: true, pagesUrl: value });
  return validated.pagesUrl;
}

export function normalizeAllowCidrs(raw) {
  if (!raw || (Array.isArray(raw) && raw.length === 0)) return [];
  const validated = validateRelayInputs({ builtin: true, allowCidrs: raw });
  return validated.allowCidrs;
}

export function extractRelayPageFromLegacyJs(content) {
  if (typeof content !== 'string' || !content.trim()) return '';
  const match = content.match(/PANEL_RELAY_PAGE\s*=\s*(['"])([^'"\r\n]+)\1/);
  if (!match) return '';
  try {
    return normalizePagesUrl(match[2]);
  } catch {
    return '';
  }
}

export function parseEnvFileContent(content) {
  const values = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    values[key] = val;
  }
  return values;
}

export function roamingConfigPath(configDir) {
  return configDir ? join(configDir, 'roaming.json') : null;
}

export function legacyDuckDnsEnvPath(configDir, env = process.env) {
  if (env?.DUCKDNS_CONFIG) return env.DUCKDNS_CONFIG;
  return configDir ? join(configDir, 'duckdns.env') : null;
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* Windows / non-POSIX */ }
  renameSync(tmp, filePath);
  try { chmodSync(filePath, 0o600); } catch { /* Windows / non-POSIX */ }
}

/**
 * Reads normalized roaming configuration from `settings.json` (managed desktop)
 * or `roaming.json` + legacy `duckdns.env` fallback (source install).
 */
export function readRoamingConfig({
  configDir,
  roamingPath = null,
  settingsPath = null,
  managedRuntime = false,
  env = process.env,
} = {}) {
  if (managedRuntime && settingsPath) {
    const settings = readJsonSafe(settingsPath) || {};
    const relay = settings.relay && typeof settings.relay === 'object' ? settings.relay : {};
    let domain = '';
    try { domain = normalizeDuckDnsSubdomain(relay.domain || ''); } catch { domain = ''; }
    let pagesUrl = '';
    try { pagesUrl = normalizePagesUrl(relay.pagesURL || relay.pagesUrl || ''); } catch { pagesUrl = ''; }
    let allowCidrs = [];
    try { allowCidrs = normalizeAllowCidrs(relay.allowCidrs || []); } catch { allowCidrs = []; }
    const token = typeof relay.duckdnsToken === 'string' ? relay.duckdnsToken.trim() : '';
    const duckdnsEnabled = Boolean(relay.enabled && (domain || token));
    return {
      source: 'settings.json',
      path: settingsPath,
      duckdns: {
        enabled: duckdnsEnabled,
        domain,
        fqdn: domain ? `${domain}.duckdns.org` : '',
        token,
        hasToken: Boolean(token),
      },
      relay: {
        enabled: Boolean(relay.enabled || pagesUrl),
        pagesUrl,
        allowCidrs,
      },
      updatedAt: Number(relay.updatedAt || 0) || 0,
    };
  }

  const filePath = roamingPath || roamingConfigPath(configDir);
  const raw = readJsonSafe(filePath) || {};
  const rawDuck = raw.duckdns && typeof raw.duckdns === 'object' ? raw.duckdns : {};
  const rawRelay = raw.relay && typeof raw.relay === 'object' ? raw.relay : {};

  // Read-only fallback to legacy duckdns.env when roaming.json does not define DuckDNS.
  let legacyEnv = {};
  const envPath = legacyDuckDnsEnvPath(configDir, env);
  if (envPath && existsSync(envPath)) {
    try {
      legacyEnv = parseEnvFileContent(readFileSync(envPath, 'utf8'));
    } catch { /* ignore */ }
  }

  const rawDomain = rawDuck.domain ?? rawRelay.domain ?? legacyEnv.DUCKDNS_DOMAIN ?? '';
  let domain = '';
  try { domain = normalizeDuckDnsSubdomain(rawDomain); } catch { domain = ''; }

  const token = typeof rawDuck.token === 'string'
    ? rawDuck.token.trim()
    : (typeof legacyEnv.DUCKDNS_TOKEN === 'string' ? legacyEnv.DUCKDNS_TOKEN.trim() : '');

  const duckdnsEnabled = rawDuck.enabled !== undefined
    ? Boolean(rawDuck.enabled)
    : Boolean(domain && token);

  let pagesUrl = '';
  try { pagesUrl = normalizePagesUrl(rawRelay.pagesURL || rawRelay.pagesUrl || ''); } catch { pagesUrl = ''; }
  let allowCidrs = [];
  try { allowCidrs = normalizeAllowCidrs(rawRelay.allowCidrs || []); } catch { allowCidrs = []; }

  return {
    source: raw.version ? 'roaming.json' : (legacyEnv.DUCKDNS_DOMAIN ? 'duckdns.env' : 'none'),
    path: filePath,
    duckdns: {
      enabled: duckdnsEnabled,
      domain,
      fqdn: domain ? `${domain}.duckdns.org` : '',
      token,
      hasToken: Boolean(token),
    },
    relay: {
      enabled: Boolean(pagesUrl || rawRelay.enabled),
      pagesUrl,
      allowCidrs,
    },
    updatedAt: Number(raw.updatedAt || 0) || 0,
  };
}

/**
 * Validates and atomically writes updated roaming settings into `settings.json`
 * (managed desktop) or `roaming.json` (source install) with 0600 permissions.
 */
export function writeRoamingConfig(
  { configDir, roamingPath = null, settingsPath = null, managedRuntime = false, env = process.env } = {},
  patch = {},
) {
  const current = readRoamingConfig({ configDir, roamingPath, settingsPath, managedRuntime, env });

  const duckPatch = patch.duckdns && typeof patch.duckdns === 'object' ? patch.duckdns : {};
  const relayPatch = patch.relay && typeof patch.relay === 'object' ? patch.relay : {};

  const nextDomain = duckPatch.domain !== undefined
    ? normalizeDuckDnsSubdomain(duckPatch.domain)
    : current.duckdns.domain;

  let nextToken = current.duckdns.token;
  if (duckPatch.clearToken === true) {
    nextToken = '';
  } else if (typeof duckPatch.token === 'string') {
    const trimmed = duckPatch.token.trim();
    if (trimmed.length > TOKEN_MAX_LEN || /[\r\n\u0000-\u001f]/.test(trimmed)) {
      throw new Error('DuckDNS Token 格式不正确');
    }
    if (trimmed) nextToken = trimmed;
  }

  const nextDuckEnabled = duckPatch.enabled !== undefined
    ? Boolean(duckPatch.enabled)
    : current.duckdns.enabled;

  const rawPages = relayPatch.pagesUrl !== undefined
    ? relayPatch.pagesUrl
    : (relayPatch.pagesURL !== undefined ? relayPatch.pagesURL : patch.pagesUrl);
  const nextPagesUrl = rawPages !== undefined
    ? normalizePagesUrl(rawPages)
    : current.relay.pagesUrl;

  const nextAllowCidrs = relayPatch.allowCidrs !== undefined
    ? normalizeAllowCidrs(relayPatch.allowCidrs)
    : current.relay.allowCidrs;

  let nextPort;
  if (relayPatch.port !== undefined && relayPatch.port !== null && relayPatch.port !== '') {
    nextPort = validateRelayInputs({ builtin: true, port: relayPatch.port }).port;
  }

  const now = Date.now();

  if (managedRuntime && settingsPath) {
    const existing = readJsonSafe(settingsPath);
    if (!existing) throw new Error('桌面设置文件 settings.json 不存在，无法保存');
    const nextSettings = {
      ...existing,
      relay: {
        ...(existing.relay && typeof existing.relay === 'object' ? existing.relay : {}),
        enabled: Boolean(nextDuckEnabled || nextPagesUrl),
        domain: nextDomain,
        pagesURL: nextPagesUrl,
        duckdnsToken: nextToken,
        allowCidrs: nextAllowCidrs,
        updatedAt: now,
      },
    };
    atomicWriteJson(settingsPath, nextSettings);
    return readRoamingConfig({ configDir, settingsPath, managedRuntime, env });
  }

  const target = roamingPath || roamingConfigPath(configDir);
  if (!target) throw new Error('configDir is required to save roaming configuration');
  const existing = readJsonSafe(target) || {};
  const existingRelay = existing.relay && typeof existing.relay === 'object' ? existing.relay : {};
  const nextRelay = {
    ...existingRelay,
    enabled: Boolean(nextPagesUrl),
    domain: nextDomain ? `${nextDomain}.duckdns.org` : '',
    pagesURL: nextPagesUrl,
    allowCidrs: nextAllowCidrs,
  };
  if (nextPort !== undefined) nextRelay.port = nextPort;
  const nextData = {
    ...existing,
    version: 1,
    updatedAt: now,
    duckdns: {
      enabled: nextDuckEnabled,
      domain: nextDomain,
      token: nextToken,
    },
    relay: nextRelay,
  };
  atomicWriteJson(target, nextData);
  return readRoamingConfig({ configDir, roamingPath, settingsPath, managedRuntime, env });
}

/**
 * Resolves the active relay page HTTPS URL for dynamic `/js/relay-config.js`
 * responses. Priority: ANYMUX_RELAY_PAGE env -> stored roaming config.
 */
export function resolveRelayPageUrl({
  configDir,
  settingsPath = null,
  managedRuntime = false,
  env = process.env,
} = {}) {
  const envOverride = String(env?.ANYMUX_RELAY_PAGE || '').trim();
  if (envOverride) {
    try {
      return normalizePagesUrl(envOverride);
    } catch {
      return '';
    }
  }
  const cfg = readRoamingConfig({ configDir, settingsPath, managedRuntime, env });
  return cfg.relay.pagesUrl || '';
}
