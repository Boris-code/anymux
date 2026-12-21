// Opt-in management for Claude Code's `statusLine` command in ~/.claude/settings.json.
// Strictly uses empty-slot injection: if the user or a third-party tool (e.g. Orca)
// already configured `statusLine`, AnyMux yields immediately without overwriting.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { configDirectory } from '../runtime-config.js';
import { atomicWriteFile, withInstallLock } from './install-lock.js';

export const MANAGED_STATUSLINE_MARKER = 'claude-statusline-hook.js';
const DEFAULT_SCRIPT_PATH = fileURLToPath(new URL('../../scripts/claude-statusline-hook.js', import.meta.url));

export function isManagedStatusLine(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const cmd = typeof entry.command === 'string' ? entry.command : '';
  return cmd.includes(MANAGED_STATUSLINE_MARKER);
}

function describeStatusLine(statusLine, settingsPath) {
  if (!statusLine || (typeof statusLine === 'object' && !statusLine.command && !statusLine.type)) {
    return {
      enabled: false,
      managed: false,
      conflict: false,
      status: 'disabled',
      existingCommand: null,
      settingsPath,
    };
  }
  const cmd = typeof statusLine === 'object'
    ? String(statusLine.command || statusLine.type || '')
    : String(statusLine);
  if (isManagedStatusLine(statusLine)) {
    return {
      enabled: true,
      managed: true,
      conflict: false,
      status: 'enabled',
      existingCommand: cmd || null,
      settingsPath,
    };
  }
  return {
    enabled: false,
    managed: false,
    conflict: true,
    status: 'conflict',
    existingCommand: cmd || null,
    settingsPath,
  };
}

async function readSettingsObject(settingsPath) {
  let raw;
  try {
    raw = await readFile(settingsPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, settings: {} };
    throw err;
  }
  if (!raw.trim()) return { exists: true, settings: {} };
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Claude settings.json 根节点不是 JSON 对象');
  }
  return { exists: true, settings: parsed };
}

export function createClaudeStatusLineManager({
  home = homedir(),
  configDir = null,
  settingsPath = null,
  scriptPath = DEFAULT_SCRIPT_PATH,
  nodeBin = process.execPath,
} = {}) {
  const resolvedConfigDir = configDirectory({ configDir, home });
  const targetSettingsPath = settingsPath || join(home, '.claude', 'settings.json');
  const lockPath = join(resolvedConfigDir, 'claude-statusline.lock');
  const command = `"${nodeBin}" "${scriptPath}"`;

  async function inspect() {
    let settings = {};
    try {
      const read = await readSettingsObject(targetSettingsPath);
      settings = read.settings;
    } catch {
      return {
        enabled: false,
        managed: false,
        conflict: false,
        status: 'disabled',
        existingCommand: null,
        settingsPath: targetSettingsPath,
      };
    }
    return describeStatusLine(settings.statusLine, targetSettingsPath);
  }

  async function setEnabled(enabled) {
    return withInstallLock(lockPath, async () => {
      const { settings } = await readSettingsObject(targetSettingsPath);
      const current = describeStatusLine(settings.statusLine, targetSettingsPath);

      if (enabled) {
        if (current.conflict) {
          return {
            ok: false,
            ...current,
          };
        }
        if (current.enabled && current.existingCommand === command) {
          return { ok: true, ...current };
        }
        const next = {
          ...settings,
          statusLine: { type: 'command', command },
        };
        await atomicWriteFile(targetSettingsPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
        return {
          ok: true,
          enabled: true,
          managed: true,
          conflict: false,
          status: 'enabled',
          existingCommand: command,
          settingsPath: targetSettingsPath,
        };
      }

      if (current.conflict) {
        return {
          ok: false,
          ...current,
        };
      }
      if (!('statusLine' in settings)) {
        return {
          ok: true,
          enabled: false,
          managed: false,
          conflict: false,
          status: 'disabled',
          existingCommand: null,
          settingsPath: targetSettingsPath,
        };
      }
      const next = { ...settings };
      delete next.statusLine;
      await atomicWriteFile(targetSettingsPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      return {
        ok: true,
        enabled: false,
        managed: false,
        conflict: false,
        status: 'disabled',
        existingCommand: null,
        settingsPath: targetSettingsPath,
      };
    });
  }

  return {
    inspect,
    setEnabled,
    settingsPath: targetSettingsPath,
    command,
  };
}
