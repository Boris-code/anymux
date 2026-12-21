import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveActiveClaudeIdentity, resolveActiveCodexIdentity } from '../../lib/agent-quota/active-identity.js';
import { collectAntigravityQuota, resetAntigravityGuardState } from '../../lib/agent-quota/collectors/antigravity.js';
import { clearClaudeFreezeCache, collectClaudeQuota } from '../../lib/agent-quota/collectors/claude.js';
import { collectCodexQuota } from '../../lib/agent-quota/collectors/codex.js';
import { collectCopilotQuota } from '../../lib/agent-quota/collectors/copilot.js';
import { collectGeminiQuota } from '../../lib/agent-quota/collectors/gemini.js';
import {
  collectDeepSeekQuota,
  collectGrokQuota,
  collectKimiQuota,
  collectMiniMaxQuota,
  collectMistralVibeQuota,
  collectMuseQuota,
  collectOpenCodeGoQuota,
  collectZcodeQuota,
} from '../../lib/agent-quota/collectors/longtail.js';
import { createQuotaCredentialsStore } from '../../lib/agent-quota/credentials-store.js';

const dirs = [];
async function tempHome() {
  const dir = await mkdtemp(join(tmpdir(), 'anymux-quota-coll-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearClaudeFreezeCache();
  resetAntigravityGuardState();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function okFetch(payload, status = 200) {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => payload,
    body: { cancel: async () => {} },
  }));
}

describe('active identity routing & conflict avoidance', () => {
  it('routes Claude to Zhipu and ignores leftover official credentials.json', async () => {
    const home = await tempHome();
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'old-official-token' },
    }));
    await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'zp-key' },
    }));

    const identity = await resolveActiveClaudeIdentity({ home, env: {} });
    expect(identity.mode).toBe('zhipu');

    const fetchMock = vi.fn();
    const res = await collectClaudeQuota({
      home,
      env: {},
      fetchImpl: fetchMock,
      activeIdentity: identity,
      hubData: {
        ccSwitch: {
          providers: [{
            id: 'zp-1',
            agent: 'claude',
            name: 'Zhipu GLM',
            active: true,
            category: 'cn_official',
            usage: { primary: { usedPercent: 25, windowMinutes: 300, resetsAt: 1_800_000_000 }, balance: 88.5 },
          }],
        },
      },
    });
    expect(res.status).toBe('ok');
    expect(res.session.usedPercent).toBe(25);
    expect(res.activeProfile.mode).toBe('zhipu');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('routes Codex to enterprise relay and never spawns codex app-server or hits wham/usage', async () => {
    const home = await tempHome();
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({
      tokens: { access_token: 'old-chatgpt-token' },
    }));
    await writeFile(join(home, '.codex', 'config.toml'), 'model_provider = "tmux_enterprise"\n\n[model_providers.tmux_enterprise]\nbase_url = "http://127.0.0.1:15723/v1"\nrequires_openai_auth = false\n');

    const identity = await resolveActiveCodexIdentity({ home, env: {} });
    expect(identity.mode).toBe('enterprise-relay');

    const fetchMock = vi.fn();
    const rpcMock = vi.fn();
    const res = await collectCodexQuota({
      home,
      env: {},
      fetchImpl: fetchMock,
      rpcProbe: rpcMock,
      activeIdentity: identity,
      enterpriseData: {
        available: true,
        pools: [{ id: 'enterprise', status: 'available', usage: { usedPercent: 18, usedCredits: 18, totalCredits: 100 } }],
      },
    });
    expect(res.status).toBe('ok');
    expect(res.monthly.usedPercent).toBe(18);
    expect(res.activeProfile.mode).toBe('enterprise-relay');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

describe('Claude, Antigravity, Gemini & Copilot collectors', () => {
  it('reads Claude OAuth via macOS Keychain fallback and freezes 401 token for 1h', async () => {
    const home = await tempHome();
    const execMock = vi.fn(async (cmd) => {
      if (cmd === 'security') {
        return { code: 0, timedOut: false, stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'kc-token', subscriptionType: 'max' } }), stderr: '' };
      }
      return { code: 1, timedOut: false, stdout: '', stderr: '' };
    });

    const fetchMock = okFetch({
      five_hour: { utilization: 62, resets_at: '2026-12-22T00:00:00Z' },
      seven_day: { utilization: 31, resets_at: '2026-12-27T00:00:00Z' },
    });

    const ok = await collectClaudeQuota({
      home,
      env: { USER: 'tester' },
      platform: 'darwin',
      exec: execMock,
      fetchImpl: fetchMock,
      activeIdentity: { mode: 'official' },
    });
    expect(ok.status).toBe('ok');
    expect(ok.session.usedPercent).toBe(62);
    expect(ok.usageMetadata.credentialSource).toBe('keychain');

    const fail401 = okFetch({}, 401);
    const errRes = await collectClaudeQuota({
      home,
      env: { USER: 'tester' },
      platform: 'darwin',
      exec: execMock,
      fetchImpl: fail401,
      activeIdentity: { mode: 'official' },
      now: 1_700_000_000_000,
    });
    expect(errRes.status).toBe('error');
    expect(errRes.usageMetadata.failureKind).toBe('delegated-refresh-required');

    // Second call within 1h skips network completely
    const secondFetch = vi.fn();
    const frozenRes = await collectClaudeQuota({
      home,
      env: { USER: 'tester' },
      platform: 'darwin',
      exec: execMock,
      fetchImpl: secondFetch,
      activeIdentity: { mode: 'official' },
      now: 1_700_000_060_000,
    });
    expect(frozenRes.usageMetadata.failureKind).toBe('delegated-refresh-required');
    expect(secondFetch).not.toHaveBeenCalled();
  });

  it('enforces agy >= 1.5.22 hard gate, parses buckets, and trips circuit-breaker on model turn', async () => {
    const home = await tempHome();
    const detectOld = async () => ({ found: true, path: '/usr/local/bin/agy' });
    const execOld = vi.fn(async (_cmd, args) => (
      args[0] === '--version'
        ? { code: 0, timedOut: false, stdout: '1.5.21', stderr: '' }
        : { code: 0, timedOut: false, stdout: '', stderr: '' }
    ));
    const oldRes = await collectAntigravityQuota({
      home,
      detectCli: detectOld,
      exec: execOld,
      statFile: async () => ({ mtimeMs: 1, size: 10 }),
    });
    expect(oldRes.status).toBe('unavailable');
    expect(execOld).toHaveBeenCalledTimes(1);

    const execOk = vi.fn(async (_cmd, args) => {
      if (args[0] === '--version') return { code: 0, timedOut: false, stdout: '1.6.1', stderr: '' };
      expect(args).toEqual(['usage', '--output-format', 'json']);
      return {
        code: 0,
        timedOut: false,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              description: 'Within each group, models share a weekly limit and a 5-hour limit.',
              groups: [
                {
                  name: 'Claude',
                  buckets: [{ id: 'claude-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.25, reset_time: '2026-12-22T01:00:00Z' }],
                },
                {
                  name: 'Gemini',
                  buckets: [
                    { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.85, reset_time: '2026-12-22T01:00:00Z' },
                    { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-12-28T01:00:00Z' },
                  ],
                },
              ],
            },
          },
        }),
        stderr: '',
      };
    });
    const okRes = await collectAntigravityQuota({
      home,
      detectCli: detectOld,
      exec: execOk,
      statFile: async () => ({ mtimeMs: 2, size: 20 }),
    });
    expect(okRes.status).toBe('ok');
    expect(okRes.planType).toBe('agy 1.6.1');
    expect(okRes.usageMetadata.description).toContain('Within each group');
    expect(okRes.session.usedPercent).toBe(75);
    expect(okRes.weekly.usedPercent).toBe(20);
    expect(okRes.buckets).toHaveLength(3);
    expect(okRes.buckets[1].label).toBe('Gemini · 5h');
    expect(okRes.buckets[2].label).toBe('Gemini · 7d');

    const execTurn = vi.fn(async (_cmd, args) => (
      args[0] === '--version'
        ? { code: 0, timedOut: false, stdout: '1.6.1', stderr: '' }
        : { code: 0, timedOut: false, stdout: JSON.stringify({ num_turns: 1, conversation_id: 'abc' }), stderr: '' }
    ));
    const tripped = await collectAntigravityQuota({
      home,
      detectCli: detectOld,
      exec: execTurn,
      statFile: async () => ({ mtimeMs: 2, size: 20 }),
    });
    expect(tripped.usageMetadata.failureKind).toBe('paused');
  });

  it('reads Gemini strictly read-only without mutating oauth_creds.json on expiry', async () => {
    const home = await tempHome();
    await mkdir(join(home, '.gemini'), { recursive: true });
    const credsContent = JSON.stringify({ access_token: 'gem-expired', refresh_token: 'ref', expiry_date: 1000 });
    await writeFile(join(home, '.gemini', 'oauth_creds.json'), credsContent);

    const fetchMock = vi.fn();
    const res = await collectGeminiQuota({
      home,
      env: {},
      fetchImpl: fetchMock,
      vaultSummary: { byProvider: { gemini: { sessions: 3, inputTokens: 1200, outputTokens: 300 } } },
      now: 1_700_000_000_000,
    });
    expect(res.status).toBe('error');
    expect(res.usageMetadata.failureKind).toBe('delegated-refresh-required');
    expect(res.apiSpend.tokens).toBe(1500);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readFile(join(home, '.gemini', 'oauth_creds.json'), 'utf8')).toBe(credsContent);
  });

  it('reads Copilot via gh api matching logged-in user', async () => {
    const home = await tempHome();
    await mkdir(join(home, '.copilot'), { recursive: true });
    await writeFile(join(home, '.copilot', 'config.json'), JSON.stringify({
      lastLoggedInUser: { login: 'octocat', host: 'github.com' },
    }));
    const res = await collectCopilotQuota({
      home,
      env: {},
      findBin: async () => '/usr/local/bin/gh',
      exec: async () => ({
        code: 0,
        timedOut: false,
        stderr: '',
        stdout: JSON.stringify({
          login: 'octocat',
          copilot_plan: 'individual_pro',
          quota_reset_date_utc: '2027-01-01T00:00:00Z',
          quota_snapshots: {
            premium_interactions: { entitlement: 300, remaining: 150, percent_remaining: 50 },
          },
        }),
      }),
    });
    expect(res.status).toBe('ok');
    expect(res.planType).toBe('Pro');
    expect(res.monthly.usedPercent).toBe(50);
  });
});

describe('longtail collectors', () => {
  it('collects DeepSeek, Kimi, ZCode, OpenCode Go, MiniMax, Grok, Mistral Vibe, and Muse', async () => {
    const home = await tempHome();
    const store = createQuotaCredentialsStore({ configDir: home });
    await store.setSecret('deepseek', { apiKey: 'ds-key-1234' });
    await store.setSecret('zcode', { apiKey: 'zc-key-1234', site: 'zai' });
    await store.setSecret('opencode-go', { apiKey: 'oc-key-1234' });
    await store.setSecret('minimax', { apiKey: 'mm-key-1234', site: 'cn' });

    const ds = await collectDeepSeekQuota({
      home,
      env: {},
      credentialsStore: store,
      fetchImpl: okFetch({
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '18.50', granted_balance: '0', topped_up_balance: '18.50' }],
      }),
    });
    expect(ds.status).toBe('ok');
    expect(ds.prepaidBalance.entries[0].total).toBe(18.5);

    await mkdir(join(home, '.kimi', 'credentials'), { recursive: true });
    await writeFile(join(home, '.kimi', 'credentials', 'kimi-code.json'), JSON.stringify({
      access_token: 'kimi-tok',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }));
    const kimi = await collectKimiQuota({
      home,
      env: {},
      fetchImpl: okFetch({
        usage: { limit: 1000, used: 400, resetTime: '2026-12-27T00:00:00Z' },
        limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: 100, remaining: 25 } }],
      }),
    });
    expect(kimi.status).toBe('ok');
    expect(kimi.session.usedPercent).toBe(75);
    expect(kimi.weekly.usedPercent).toBe(40);

    const zc = await collectZcodeQuota({
      home,
      env: {},
      credentialsStore: store,
      fetchImpl: okFetch({
        success: true,
        data: {
          level: 'Pro',
          limits: [
            { type: 'TOKENS_LIMIT', unit: 3, number: 5, usage: 100, currentValue: 30 },
            { type: 'TOKENS_LIMIT', unit: 6, number: 1, usage: 100, currentValue: 15 },
          ],
        },
      }),
    });
    expect(zc.status).toBe('ok');
    expect(zc.session.usedPercent).toBe(30);
    expect(zc.activeProfile.name).toBe('Z.ai Coding Plan');

    const oc = await collectOpenCodeGoQuota({
      home,
      env: {},
      credentialsStore: store,
      fetchImpl: okFetch({
        usage: {
          rolling: { percent: 12, resetsAt: '2026-12-22T01:00:00Z' },
          weekly: { percent: 45, resetsAt: '2026-12-28T00:00:00Z' },
        },
      }),
    });
    expect(oc.status).toBe('ok');
    expect(oc.session.usedPercent).toBe(12);

    const mm = await collectMiniMaxQuota({
      env: {},
      credentialsStore: store,
      fetchImpl: okFetch({
        base_resp: { status_code: 0 },
        model_remains: [{
          model_name: 'general',
          current_interval_remaining_percent: 20,
          start_time: 1000,
          end_time: 2000,
          current_weekly_remaining_percent: 65,
          weekly_end_time: 9000,
        }],
      }),
    });
    expect(mm.status).toBe('ok');
    expect(mm.session.usedPercent).toBe(80);
    expect(mm.weekly.usedPercent).toBe(35);

    await mkdir(join(home, '.grok'), { recursive: true });
    await writeFile(join(home, '.grok', 'auth.json'), JSON.stringify({
      'https://auth.x.ai': { key: 'grok-tok', email: 'u@x.ai', expires_at: '2099-01-01T00:00:00Z' },
    }));
    const grok = await collectGrokQuota({
      home,
      env: {},
      fetchImpl: okFetch({ config: { creditUsagePercent: 55, subscriptionTier: 'SuperGrok' } }),
    });
    expect(grok.status).toBe('ok');
    expect(grok.weekly.usedPercent).toBe(55);

    await mkdir(join(home, '.vibe'), { recursive: true });
    await writeFile(join(home, '.vibe', '.env'), 'MISTRAL_API_KEY=vibe-secret-123\n');
    const vibe = await collectMistralVibeQuota({
      home,
      env: {},
      fetchImpl: okFetch({ vibe_budget: { usage_percentage: 48, initial_budget: 20, reset_at: '2027-01-01T00:00:00Z' } }),
    });
    expect(vibe.status).toBe('ok');
    expect(vibe.monthly.usedPercent).toBe(48);

    const muse = await collectMuseQuota({
      home,
      env: {},
      findBin: async () => '/usr/local/bin/muse',
      statFile: async () => ({ mtimeMs: 1, size: 1 }),
      exec: async (_cmd, args) => {
        if (args[0] === '--help') return { code: 0, timedOut: false, stdout: 'Commands:\n  usage  Show allowance\n', stderr: '' };
        return {
          code: 0,
          timedOut: false,
          stdout: JSON.stringify({ schemaVersion: 1, allowance: { tier: 'Plus', window: { usedPercent: 33 }, weekly: { usedPercent: 11 } } }),
          stderr: '',
        };
      },
    });
    expect(muse.status).toBe('ok');
    expect(muse.session.usedPercent).toBe(33);
  });
});
