// Active runtime identity resolution for Claude and Codex.
// Prevents leftover official OAuth credentials from being misreported as active
// quota (or triggering codex app-server / 401 storms) while a third-party or
// enterprise relay is configured as the live runtime target.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';

import { runSQLiteJson } from '../sqlite-json.js';

function isZhipuHost(urlText) {
  if (!urlText) return false;
  try {
    const host = new URL(urlText).hostname.toLowerCase();
    return host === 'open.bigmodel.cn' || host.endsWith('.bigmodel.cn') || host === 'api.z.ai' || host.endsWith('.z.ai');
  } catch {
    return false;
  }
}

function isEnterpriseRelayUrl(urlText) {
  if (!urlText) return false;
  try {
    const parsed = new URL(urlText);
    const host = parsed.hostname.toLowerCase();
    return (host === '127.0.0.1' || host === 'localhost') && String(parsed.port) === '15723';
  } catch {
    return false;
  }
}

function isOfficialAnthropicUrl(urlText) {
  if (!urlText) return true;
  try {
    const host = new URL(urlText).hostname.toLowerCase();
    return host === 'api.anthropic.com' || host.endsWith('.anthropic.com');
  } catch {
    return false;
  }
}

function isOfficialOpenAiUrl(urlText) {
  if (!urlText) return true;
  try {
    const host = new URL(urlText).hostname.toLowerCase();
    return host === 'api.openai.com' || host === 'chatgpt.com' || host.endsWith('.openai.com');
  } catch {
    return false;
  }
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function readCurrentCcSwitchRow(databasePath, appType, runSQLite) {
  try {
    const sql = `select id, name, category, settings_config from providers where app_type='${appType}' and is_current=1 limit 1`;
    const stdout = await runSQLite(databasePath, sql, { readonly: true });
    const rows = parseJsonSafe(stdout);
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  } catch {
    return null;
  }
}

export async function resolveActiveClaudeIdentity({
  home = homedir(),
  env = process.env,
  claudeSettingsPath = null,
  ccSwitchDatabase = null,
  runSQLite = runSQLiteJson,
} = {}) {
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  const settingsFile = claudeSettingsPath || join(claudeDir, 'settings.json');
  const dbPath = ccSwitchDatabase || join(home, '.cc-switch', 'cc-switch.db');

  const [settingsRaw, currentRow] = await Promise.all([
    readFile(settingsFile, 'utf8').catch(() => null),
    readCurrentCcSwitchRow(dbPath, 'claude', runSQLite),
  ]);
  const settings = parseJsonSafe(settingsRaw);
  const settingsEnv = settings?.env && typeof settings.env === 'object' ? settings.env : {};
  const baseUrl = String(
    env.ANTHROPIC_BASE_URL || settingsEnv.ANTHROPIC_BASE_URL || '',
  ).trim();
  const hasTokenEnv = Boolean(
    settingsEnv.ANTHROPIC_AUTH_TOKEN || settingsEnv.ANTHROPIC_API_KEY
    || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY,
  );

  if (isEnterpriseRelayUrl(baseUrl) || currentRow?.category === 'enterprise' || String(currentRow?.id || '').includes('enterprise')) {
    return {
      mode: 'enterprise-relay',
      label: currentRow?.name || '集团中继',
      baseUrl: baseUrl || null,
      providerId: currentRow?.id || null,
    };
  }
  if (isZhipuHost(baseUrl) || currentRow?.category === 'cn_official') {
    return {
      mode: 'zhipu',
      label: currentRow?.name || '智谱 Coding Plan',
      baseUrl: baseUrl || null,
      providerId: currentRow?.id || null,
    };
  }
  if ((baseUrl && !isOfficialAnthropicUrl(baseUrl))
    || (currentRow && currentRow.category && currentRow.category !== 'official')
    || (hasTokenEnv && !baseUrl && currentRow && currentRow.category !== 'official')) {
    return {
      mode: 'third-party',
      label: currentRow?.name || (baseUrl ? new URL(baseUrl).hostname : '第三方接口'),
      baseUrl: baseUrl || null,
      providerId: currentRow?.id || null,
    };
  }
  if (hasTokenEnv && !baseUrl && !currentRow) {
    return {
      mode: 'api-key',
      label: 'Anthropic API Key',
      baseUrl: null,
      providerId: null,
    };
  }
  return {
    mode: 'official',
    label: currentRow?.name || 'Anthropic 官方',
    baseUrl: baseUrl || null,
    providerId: currentRow?.id || null,
  };
}

export async function resolveActiveCodexIdentity({
  home = homedir(),
  env = process.env,
  codexConfigPath = null,
  ccSwitchDatabase = null,
  runSQLite = runSQLiteJson,
} = {}) {
  const codexDir = env.CODEX_HOME?.trim() || join(home, '.codex');
  const configFile = codexConfigPath || join(codexDir, 'config.toml');
  const dbPath = ccSwitchDatabase || join(home, '.cc-switch', 'cc-switch.db');

  const [configRaw, currentRow] = await Promise.all([
    readFile(configFile, 'utf8').catch(() => null),
    readCurrentCcSwitchRow(dbPath, 'codex', runSQLite),
  ]);

  let parsedToml = {};
  if (configRaw) {
    try {
      parsedToml = parseToml(configRaw) || {};
    } catch {
      parsedToml = {};
    }
  }

  const modelProvider = typeof parsedToml.model_provider === 'string' ? parsedToml.model_provider.trim() : '';
  const providerTable = modelProvider && parsedToml.model_providers && typeof parsedToml.model_providers === 'object'
    ? parsedToml.model_providers[modelProvider]
    : null;
  const baseUrl = String(providerTable?.base_url || parsedToml.chatgpt_base_url || '').trim();
  const requiresOpenAiAuth = providerTable && typeof providerTable.requires_openai_auth === 'boolean'
    ? providerTable.requires_openai_auth
    : (typeof parsedToml.requires_openai_auth === 'boolean' ? parsedToml.requires_openai_auth : true);

  if (modelProvider === 'tmux_enterprise' || isEnterpriseRelayUrl(baseUrl)
    || String(currentRow?.id || '').includes('enterprise')) {
    return {
      mode: 'enterprise-relay',
      label: currentRow?.name || '集团中继',
      modelProvider: modelProvider || null,
      baseUrl: baseUrl || null,
      providerId: currentRow?.id || null,
    };
  }
  if (isZhipuHost(baseUrl) || currentRow?.category === 'cn_official') {
    return {
      mode: 'zhipu',
      label: currentRow?.name || '智谱 Coding Plan',
      modelProvider: modelProvider || null,
      baseUrl: baseUrl || null,
      providerId: currentRow?.id || null,
    };
  }
  if (requiresOpenAiAuth === false
    || (modelProvider && modelProvider !== 'openai' && baseUrl && !isOfficialOpenAiUrl(baseUrl))
    || (currentRow && currentRow.category && currentRow.category !== 'official')) {
    return {
      mode: 'third-party',
      label: currentRow?.name || providerTable?.name || modelProvider || '第三方接口',
      modelProvider: modelProvider || null,
      baseUrl: baseUrl || null,
      providerId: currentRow?.id || null,
    };
  }
  return {
    mode: 'official',
    label: currentRow?.name || 'OpenAI 官方',
    modelProvider: modelProvider || null,
    baseUrl: baseUrl || null,
    providerId: currentRow?.id || null,
  };
}
