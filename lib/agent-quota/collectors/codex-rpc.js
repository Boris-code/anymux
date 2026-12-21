// Short-lived `codex app-server` JSON-RPC probe for reading active Codex
// rate limits (`account/rateLimits/read`) without rotating unselected tokens.
// Respects AnyMux's codex-provider-switch lock and account-switch recovery
// journal so it never collides with account switching or 30s auto-warmup.

import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  MONTHLY_WINDOW_MINUTES,
  SESSION_WINDOW_MINUTES,
  STATUS_ENUM,
  WEEKLY_WINDOW_MINUTES,
  clampPercent,
  normalizeEpochMs,
  normalizeWindow,
} from '../model.js';
import { findExecutable, makeProviderResult } from './common.js';

const INIT_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 10_000;
const CODEX_PROBE_ARGS = ['app-server', '--analytics-default-enabled'];

async function pathExists(filePath) {
  if (!filePath) return false;
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function classifyWindowDuration(windowMinutes) {
  if (!Number.isFinite(windowMinutes)) return null;
  if (Math.abs(windowMinutes - SESSION_WINDOW_MINUTES) <= 1) return 'session';
  if (Math.abs(windowMinutes - WEEKLY_WINDOW_MINUTES) <= 1) return 'weekly';
  return null;
}

export function mapCodexRpcResponse(result, now = Date.now()) {
  const rl = result?.rateLimits;
  if (!rl || typeof rl !== 'object') return null;

  const candidates = [rl.primary, rl.secondary].filter((w) => w && typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent));
  let rawSession = null;
  let rawWeekly = null;
  for (const w of candidates) {
    const mins = Number(w.windowDurationMins);
    const kind = classifyWindowDuration(mins);
    if (kind === 'session' && !rawSession) rawSession = w;
    else if (kind === 'weekly' && !rawWeekly) rawWeekly = w;
  }
  if (!rawSession && candidates[0] && classifyWindowDuration(Number(candidates[0].windowDurationMins)) === null) {
    rawSession = candidates[0];
  }
  if (!rawWeekly && candidates[1] && candidates[1] !== rawSession && classifyWindowDuration(Number(candidates[1].windowDurationMins)) === null) {
    rawWeekly = candidates[1];
  }

  const session = rawSession ? normalizeWindow({
    id: 'session',
    label: '5h',
    usedPercent: clampPercent(rawSession.usedPercent),
    windowMinutes: Number(rawSession.windowDurationMins) || SESSION_WINDOW_MINUTES,
    resetsAt: normalizeEpochMs(rawSession.resetsAt),
  }) : null;
  const weekly = rawWeekly ? normalizeWindow({
    id: 'weekly',
    label: '7d',
    usedPercent: clampPercent(rawWeekly.usedPercent),
    windowMinutes: Number(rawWeekly.windowDurationMins) || WEEKLY_WINDOW_MINUTES,
    resetsAt: normalizeEpochMs(rawWeekly.resetsAt),
  }) : null;

  let monthly = null;
  if (!session && !weekly && rl.individualLimit && Number.isFinite(Number(rl.individualLimit.remainingPercent))) {
    monthly = normalizeWindow({
      id: 'monthly',
      label: '月额度',
      usedPercent: clampPercent(100 - Number(rl.individualLimit.remainingPercent)),
      windowMinutes: MONTHLY_WINDOW_MINUTES,
      resetsAt: normalizeEpochMs(rl.individualLimit.resetsAt),
    });
  }

  const credits = rl.credits;
  const extraUsage = credits && typeof credits === 'object' ? {
    unit: 'credits',
    enabled: Boolean(credits.hasCredits || credits.unlimited || Number(credits.balance) > 0),
    unlimited: Boolean(credits.unlimited),
    balance: Number.isFinite(Number(credits.balance)) ? Number(credits.balance) : 0,
  } : null;

  const resetInfo = result?.rateLimitResetCredits;
  const resetCredits = resetInfo && typeof resetInfo === 'object' && Number.isFinite(Number(resetInfo.availableCount))
    ? {
        availableCount: Number(resetInfo.availableCount),
        nextExpiresAt: normalizeEpochMs(resetInfo.nextExpiresAt),
      }
    : null;

  return makeProviderResult('codex', {
    status: session || weekly || monthly ? STATUS_ENUM.OK : STATUS_ENUM.UNAVAILABLE,
    updatedAt: now,
    session,
    weekly,
    monthly,
    extraUsage,
    resetCredits,
    planType: typeof rl.planType === 'string' ? rl.planType : null,
    usageMetadata: { source: 'cli', credentialSource: 'codex-app-server', lastSuccessfulSource: 'cli' },
  });
}

export async function probeCodexAppServer({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  configDir = null,
  spawnImpl = spawn,
  signal,
  now = Date.now(),
} = {}) {
  // Never spawn codex app-server while an account/provider switch lock or journal exists.
  if (configDir) {
    const [lockBusy, journalBusy] = await Promise.all([
      pathExists(join(configDir, 'codex-provider-switch.lock')),
      pathExists(join(configDir, 'codex-account-switch.json')),
    ]);
    if (lockBusy || journalBusy) {
      return { ok: false, skipped: true, failureKind: 'paused', error: 'Codex 账号正在切换中' };
    }
  }

  const codexBin = await findExecutable(['codex'], { home, env, platform });
  if (!codexBin) {
    return { ok: false, skipped: false, failureKind: 'cli-unavailable', error: '未检测到 codex CLI' };
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(codexBin, CODEX_PROBE_ARGS, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, failureKind: 'cli-unavailable', error: err?.message || 'spawn failed' });
      return;
    }

    let settled = false;
    let buffer = '';
    let stderr = '';
    let rpcId = 0;
    let initId = null;
    let reqId = null;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      resolve(outcome);
    };

    const onAbort = () => settle({ ok: false, failureKind: 'timeout', error: 'aborted' });
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const armTimer = (ms) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => settle({ ok: false, failureKind: 'timeout', error: 'Codex RPC 超时' }), ms);
      timer.unref?.();
    };
    armTimer(INIT_TIMEOUT_MS);

    const sendRpc = (method, params = {}) => {
      const id = ++rpcId;
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return id;
    };

    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8192);
    });
    child.on('error', (err) => {
      settle({ ok: false, failureKind: 'cli-unavailable', error: err?.message || 'Codex RPC 启动失败' });
    });
    child.stdin?.on('error', () => {});
    child.on('close', (code) => {
      if (!settled) {
        const lower = stderr.toLowerCase();
        const failureKind = lower.includes('401') || lower.includes('unauthorized') || lower.includes('login')
          ? 'stale-token'
          : 'usage-unavailable';
        settle({ ok: false, failureKind, error: `codex app-server 退出 (${code ?? 'signal'})` });
      }
    });

    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id == null) continue;
        if (msg.id === initId) {
          if (msg.error) {
            settle({ ok: false, failureKind: 'server', error: msg.error.message || 'RPC init error' });
            return;
          }
          armTimer(RPC_TIMEOUT_MS);
          try {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
            reqId = sendRpc('account/rateLimits/read', {});
          } catch (err) {
            settle({ ok: false, failureKind: 'network', error: err?.message || 'RPC write failed' });
          }
          continue;
        }
        if (msg.id === reqId) {
          if (msg.error) {
            const code = Number(msg.error.code);
            const message = String(msg.error.message || 'RPC error');
            const failureKind = /401|unauth|expired|login/i.test(message) ? 'stale-token'
              : (code === -32601 ? 'unsupported' : 'usage-unavailable');
            settle({ ok: false, failureKind, error: message });
            return;
          }
          const mapped = mapCodexRpcResponse(msg.result, now);
          if (!mapped) {
            settle({ ok: false, failureKind: 'parse', error: 'Codex RPC 返回无配额数据' });
            return;
          }
          settle({ ok: true, reading: mapped });
          return;
        }
      }
    });

    try {
      initId = sendRpc('initialize', { clientInfo: { name: 'anymux', version: '1.0.0' } });
    } catch (err) {
      settle({ ok: false, failureKind: 'cli-unavailable', error: err?.message || 'RPC send failed' });
    }
  });
}
