// Claude Code usage statistics API.
// Reads local Claude CLI data (credentials with Keychain fallback, stats,
// incremental session logs) and optionally fetches live utilization from the
// Anthropic OAuth API only when the active runtime identity is official.

import { Router } from 'express';
import * as fsPromises from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { scanClaudeJsonlFile } from '../agent-usage/incremental-scanner.js';

// ── Pricing per 1M tokens ────────────────────────────────────────────

const PRICING = {
  'claude-opus-4-7':            { input: 5.0,  output: 25.0 },
  'claude-opus-4-6':            { input: 5.0,  output: 25.0 },
  'claude-sonnet-4-6':          { input: 3.0,  output: 15.0 },
  'claude-sonnet-4-5-20250929': { input: 3.0,  output: 15.0 },
  'claude-haiku-4-5':           { input: 1.0,  output: 5.0  },
};

// ── Cache helpers ────────────────────────────────────────────────────

function createCache(ttlMs) {
  let data = null;
  let expiry = 0;
  return {
    get()        { return Date.now() < expiry ? data : null; },
    set(value)   { data = value; expiry = Date.now() + ttlMs; },
    clear()      { data = null; expiry = 0; },
  };
}

const POLL_INTERVAL = 5 * 60 * 1000; // 5 min background poll

const utilizationCache = createCache(POLL_INTERVAL + 30_000);
const statsCache       = createCache(30 * 1000);
const sessionsCache    = createCache(30 * 1000);

let latestSnapshot = null;

// ── File readers ─────────────────────────────────────────────────────

const CLAUDE_DIR = join(homedir(), '.claude');

async function readCredentials() {
  try {
    const raw = await fsPromises.readFile(join(CLAUDE_DIR, '.credentials.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.claudeAiOauth?.accessToken) return parsed;
  } catch {
    // Fall through to read-only Keychain lookup.
  }
  try {
    const { readClaudeCredentials } = await import('../agent-quota/collectors/claude.js');
    const res = await readClaudeCredentials();
    return res?.credentials || null;
  } catch {
    return null;
  }
}

async function resolveActiveIdentitySafe() {
  try {
    const { resolveActiveClaudeIdentity } = await import('../agent-quota/active-identity.js');
    const dbPath = join(homedir(), '.cc-switch', 'cc-switch.db');
    let canReadDb = false;
    try {
      if (typeof fsPromises.access === 'function') {
        await fsPromises.access(dbPath);
        canReadDb = true;
      }
    } catch {
      canReadDb = false;
    }
    return await resolveActiveClaudeIdentity({
      claudeSettingsPath: join(CLAUDE_DIR, 'settings.json'),
      ...(canReadDb ? {} : { runSQLite: async () => '' }),
    });
  } catch {
    return { mode: 'official', label: 'Anthropic 官方' };
  }
}

async function readStatsCache() {
  const cached = statsCache.get();
  if (cached) return cached;
  try {
    const raw = await fsPromises.readFile(join(CLAUDE_DIR, 'stats-cache.json'), 'utf8');
    const data = JSON.parse(raw);
    statsCache.set(data);
    return data;
  } catch {
    return null;
  }
}

export async function readClaudeConversation(path) {
  const scanned = await scanClaudeJsonlFile(path, { includeTurns: false });
  if (!scanned) {
    return {
      session_id: '',
      tool_counts: {},
      modelUsage: {},
      user_message_count: 0,
      assistant_message_count: 0,
      input_tokens: 0,
      output_tokens: 0,
    };
  }
  const session = {
    session_id: scanned.session_id,
    tool_counts: scanned.tool_counts,
    modelUsage: scanned.modelUsage,
    user_message_count: scanned.user_message_count,
    assistant_message_count: scanned.assistant_message_count,
    input_tokens: scanned.input_tokens,
    output_tokens: scanned.output_tokens,
  };
  if (scanned.project_path) session.project_path = scanned.project_path;
  if (scanned.model) session.model = scanned.model;
  if (scanned.start_time) session.start_time = scanned.start_time;
  if (scanned.updated_at) session.updated_at = scanned.updated_at;
  return session;
}

async function readSessionsMeta() {
  const cached = sessionsCache.get();
  if (cached) return cached;
  try {
    const sessDir = join(CLAUDE_DIR, 'sessions');
    const sessFiles = (await fsPromises.readdir(sessDir).catch(() => [])).filter((f) => f.endsWith('.json'));
    const sessions = [];
    for (const file of sessFiles) {
      try {
        const raw = await fsPromises.readFile(join(sessDir, file), 'utf8');
        sessions.push(JSON.parse(raw));
      } catch { /* skip */ }
    }
    const value = (session, camel, snake) => session[camel] ?? session[snake];
    const millis = (input) => typeof input === 'number' ? input : Date.parse(input || '') || 0;

    // Native conversation logs also exist when Claude uses an API provider
    // without an Anthropic login or stats-cache.json.
    const projDir = join(CLAUDE_DIR, 'projects');
    const byId = new Map(sessions.map((session) => [value(session, 'sessionId', 'session_id'), session]));
    const modelUsage = {};
    for (const folder of await fsPromises.readdir(projDir).catch(() => [])) {
      const folderPath = join(projDir, folder);
      for (const file of await fsPromises.readdir(folderPath).catch(() => [])) {
        if (!file.endsWith('.jsonl')) continue;
        try {
          const conversation = await readClaudeConversation(join(folderPath, file));
          if (!conversation.user_message_count && !conversation.assistant_message_count) continue;
          const existing = byId.get(conversation.session_id);
          if (existing?.modelUsage && millis(value(existing, 'updatedAt', 'updated_at')) > millis(conversation.updated_at)) continue;
          const merged = { ...existing, ...conversation };
          for (const key of ['inputTokens', 'outputTokens', 'userMessageCount', 'assistantMessageCount', 'toolCounts', 'startedAt', 'updatedAt']) delete merged[key];
          byId.set(conversation.session_id, merged);
        } catch { /* history can rotate while scanning */ }
      }
    }
    sessions.splice(0, sessions.length, ...byId.values());
    for (const session of sessions) {
      for (const [model, usage] of Object.entries(session.modelUsage || {})) {
        const total = modelUsage[model] ||= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
        for (const key of Object.keys(total)) total[key] += usage[key];
      }
    }
    sessions.sort((a, b) => millis(value(b, 'startedAt', 'start_time')) - millis(value(a, 'startedAt', 'start_time')));

    const recent = sessions.slice(0, 10).map((s) => {
      const startedAt = millis(value(s, 'startedAt', 'start_time'));
      const updatedAt = millis(value(s, 'updatedAt', 'updated_at'));
      return {
        session_id: value(s, 'sessionId', 'session_id'),
        project_path: value(s, 'cwd', 'project_path') || '',
        start_time: startedAt ? new Date(startedAt).toISOString() : '',
        updated_at: updatedAt ? new Date(updatedAt).toISOString() : '',
        duration_minutes: value(s, 'durationMinutes', 'duration_minutes')
          ?? (startedAt && updatedAt ? Math.round((updatedAt - startedAt) / 60000) : 0),
        version: s.version || '',
        model: s.model || '',
        first_prompt: value(s, 'firstPrompt', 'first_prompt') || '',
        input_tokens: Number(value(s, 'inputTokens', 'input_tokens')) || 0,
        output_tokens: Number(value(s, 'outputTokens', 'output_tokens')) || 0,
      };
    });

    const dailyMap = {};
    const hourCounts = {};
    let firstDate = null;
    let totalMessages = 0;
    for (const s of sessions) {
      const startedAt = millis(value(s, 'startedAt', 'start_time'));
      if (!startedAt) continue;
      const d = new Date(startedAt);
      const date = d.toISOString().slice(0, 10);
      if (!firstDate || date < firstDate) firstDate = date;
      if (!dailyMap[date]) dailyMap[date] = { date, sessions: 0, messages: 0, tokens: 0, toolCalls: 0 };
      dailyMap[date].sessions += 1;
      const messages = (Number(value(s, 'userMessageCount', 'user_message_count')) || 0)
        + (Number(value(s, 'assistantMessageCount', 'assistant_message_count')) || 0);
      const tokens = (Number(value(s, 'inputTokens', 'input_tokens')) || 0)
        + (Number(value(s, 'outputTokens', 'output_tokens')) || 0);
      dailyMap[date].messages += messages;
      dailyMap[date].tokens += tokens;
      totalMessages += messages;
      const hours = value(s, 'messageHours', 'message_hours');
      if (Array.isArray(hours) && hours.length) {
        for (const hour of hours) hourCounts[String(hour)] = (hourCounts[String(hour)] || 0) + 1;
      } else {
        const h = String(d.getHours());
        hourCounts[h] = (hourCounts[h] || 0) + 1;
      }
    }
    const dailyActivity = Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date));

    const aggregatedTools = {};
    for (const session of sessions) {
      const tools = value(session, 'toolCounts', 'tool_counts') || {};
      for (const [name, count] of Object.entries(tools)) {
        aggregatedTools[name] = (aggregatedTools[name] || 0) + (Number(count) || 0);
      }
    }

    const totalLinesAdded = sessions.reduce((sum, s) => sum + (Number(value(s, 'linesAdded', 'lines_added')) || 0), 0);
    const totalLinesRemoved = sessions.reduce((sum, s) => sum + (Number(value(s, 'linesRemoved', 'lines_removed')) || 0), 0);
    const totalCommits = sessions.reduce((sum, s) => sum + (Number(value(s, 'gitCommits', 'git_commits')) || 0), 0);

    const result = {
      recent, aggregatedTools, modelUsage,
      totalLinesAdded, totalLinesRemoved, totalCommits,
      totalSessions: sessions.length,
      totalMessages,
      firstDate,
      dailyActivity, hourCounts,
    };

    try {
      const raw = await fsPromises.readFile(join(CLAUDE_DIR, 'stats-cache.json'), 'utf8');
      const stats = JSON.parse(raw);
      if (!result.totalMessages && stats.totalMessages) result.totalMessages = stats.totalMessages;
      if (!result.totalSessions && stats.totalSessions) result.totalSessions = stats.totalSessions;
      if (!result.firstDate && stats.firstSessionDate) {
        result.firstDate = stats.firstSessionDate.slice(0, 10);
      }
    } catch { /* no stats-cache */ }

    sessionsCache.set(result);
    return result;
  } catch {
    return {
      recent: [], aggregatedTools: {}, modelUsage: {},
      totalLinesAdded: 0, totalLinesRemoved: 0, totalCommits: 0,
      totalSessions: 0, totalMessages: 0, firstDate: null,
      dailyActivity: [], hourCounts: {},
    };
  }
}

// ── Utilization fetch ────────────────────────────────────────────────

async function fetchUtilization(accessToken) {
  const cached = utilizationCache.get();
  if (cached) return cached;
  try {
    const resp = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      console.error('fetchUtilization: HTTP', resp.status);
      return null;
    }
    const data = await resp.json();
    utilizationCache.set(data);
    return data;
  } catch (err) {
    console.error('fetchUtilization error:', err.message);
    return null;
  }
}

// ── Cost estimation ──────────────────────────────────────────────────

function estimateCost(modelUsage) {
  let total = 0;
  for (const [model, usage] of Object.entries(modelUsage)) {
    const price = PRICING[model];
    if (!price) continue;
    const input       = usage.inputTokens || 0;
    const output      = usage.outputTokens || 0;
    const cacheRead   = usage.cacheReadInputTokens || 0;
    const cacheCreate = usage.cacheCreationInputTokens || 0;
    total += (
      input * price.input +
      output * price.output +
      cacheRead * price.input * 0.1 +
      cacheCreate * price.input * 1.25
    ) / 1_000_000;
  }
  return Math.round(total * 100) / 100;
}

// ── Background poller ────────────────────────────────────────────────

async function refreshSnapshot() {
  try {
    const [creds, stats, sessionData, identity] = await Promise.all([
      readCredentials(), readStatsCache(), readSessionsMeta(), resolveActiveIdentitySafe(),
    ]);
    const oauth = creds?.claudeAiOauth;
    if (!oauth && !sessionData.totalSessions && !Object.keys(stats?.modelUsage || {}).length) {
      latestSnapshot = null;
      return;
    }
    const isNonOfficial = identity && identity.mode && identity.mode !== 'official';
    const utilization = (!isNonOfficial && oauth?.accessToken)
      ? await fetchUtilization(oauth.accessToken)
      : null;

    const modelUsage = Object.keys(sessionData.modelUsage).length ? sessionData.modelUsage : (stats?.modelUsage || {});
    const tokenTotals = Object.values(modelUsage).reduce((total, usage) => {
      total.totalInputTokens += usage.inputTokens || 0;
      total.totalOutputTokens += usage.outputTokens || 0;
      total.totalCachedTokens += (usage.cacheReadInputTokens || 0) + (usage.cacheCreationInputTokens || 0);
      return total;
    }, { totalInputTokens: 0, totalOutputTokens: 0, totalCachedTokens: 0 });
    const estimatedCost = estimateCost(modelUsage);

    let quotaUnavailable = null;
    if (isNonOfficial) {
      quotaUnavailable = `当前运行身份为 ${identity.label || identity.mode}；官方配额未查询`;
    } else if (!oauth) {
      quotaUnavailable = '未登录 Anthropic 官方账号；第三方服务额度请查看对应运行身份';
    } else if (!utilization) {
      quotaUnavailable = '暂时无法读取 Anthropic 官方额度';
    }

    latestSnapshot = {
      subscription: (!isNonOfficial && oauth) ? {
        type: oauth.subscriptionType,
        rateLimitTier: oauth.rateLimitTier,
      } : null,
      quotaUnavailable,
      utilization,
      modelUsage,
      estimatedCost,
      ccusageDaily:     null,
      ccusageTotals:    null,
      dailyActivity:    sessionData.dailyActivity,
      hourCounts:       sessionData.hourCounts,
      aggregate: {
        ...tokenTotals,
        totalTokens: tokenTotals.totalInputTokens + tokenTotals.totalOutputTokens + tokenTotals.totalCachedTokens,
        totalSessions:    sessionData.totalSessions,
        totalMessages:    sessionData.totalMessages,
        firstSessionDate: sessionData.firstDate,
      },
      recentSessions:   sessionData.recent,
      aggregatedTools:  sessionData.aggregatedTools,
      totalLinesAdded:  sessionData.totalLinesAdded,
      totalLinesRemoved: sessionData.totalLinesRemoved,
      totalCommits:     sessionData.totalCommits,
    };
  } catch (err) {
    console.error('claude-usage poll error:', err.message);
  }
}

// ── Router factory ───────────────────────────────────────────────────

export default function createRouter() {
  const router = Router();

  const initialRefresh = refreshSnapshot();
  let poller = setInterval(refreshSnapshot, POLL_INTERVAL);
  poller.unref?.();

  router.getLatestSnapshot = () => latestSnapshot;

  router.dispose = () => {
    if (poller) {
      clearInterval(poller);
      poller = null;
    }
  };

  router.get('/', async (_req, res) => {
    await initialRefresh;
    if (!latestSnapshot) {
      const credentials = await readCredentials();
      return res.json({ success: false, error: credentials && credentials.claudeAiOauth ? 'loading' : 'not_configured' });
    }
    res.json({ success: true, data: latestSnapshot });
  });

  return router;
}
