// Codex usage statistics API.
// Reads local Codex session JSONL files via incremental scanner. No external API calls are made.

import { Router } from 'express';
import * as fsPromises from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { configDirectory } from '../runtime-config.js';
import { replaceFile } from '../atomic-file.js';
import { scanCodexJsonlFile } from '../agent-usage/incremental-scanner.js';

const CODEX_DIR = join(homedir(), '.codex');
const SESSIONS_DIR = join(CODEX_DIR, 'sessions');

function createCache(ttlMs) {
  let data = null;
  let expiry = 0;
  return {
    get() { return Date.now() < expiry ? data : null; },
    set(value) { data = value; expiry = Date.now() + ttlMs; },
  };
}

const POLL_INTERVAL = 5 * 60 * 1000;
const sessionsCache = createCache(POLL_INTERVAL + 30_000);

let latestCodexSnapshot = null;
let snapshotWrite = Promise.resolve();

function hasRateLimitSnapshot(snapshot) {
  const utilization = snapshot?.utilization;
  return Boolean(utilization?.primary || utilization?.secondary);
}

async function loadPersistedSnapshot(path) {
  try {
    const snapshot = JSON.parse(await fsPromises.readFile(path, 'utf8'));
    return hasRateLimitSnapshot(snapshot) ? snapshot : null;
  } catch {
    return null;
  }
}

function persistSnapshot(snapshot, path) {
  snapshotWrite = snapshotWrite.catch(() => {}).then(async () => {
    await fsPromises.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = path + '.tmp';
    await fsPromises.writeFile(tmp, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
    await replaceFile(tmp, path);
  });
  return snapshotWrite;
}

async function listJsonlFiles(dir) {
  const out = [];
  async function walk(current) {
    let entries;
    try {
      entries = await fsPromises.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  }
  await walk(dir);
  return out;
}

function dateKey(iso) {
  return iso ? iso.slice(0, 10) : null;
}

function hourKey(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  return String(d.getHours());
}

async function readSessions() {
  const cached = sessionsCache.get();
  if (cached) return cached;

  const files = await listJsonlFiles(SESSIONS_DIR);
  const sessions = [];
  for (const file of files) {
    try {
      const parsed = await scanCodexJsonlFile(file, { includeTurns: false });
      if (parsed) sessions.push(parsed);
    } catch {
      // skip unreadable files
    }
  }

  sessions.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  const dailyMap = {};
  const hourCounts = {};
  const aggregatedTools = {};
  const modelUsage = {};

  let firstDate = null;
  let totalTurns = 0;
  let totalTokens = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let totalReasoningTokens = 0;
  let latestRateLimits = null;
  let latestRateLimitTs = '';

  for (const s of sessions) {
    const dayKey = dateKey(s.start_time);
    if (dayKey) {
      if (!firstDate || dayKey < firstDate) firstDate = dayKey;
      if (!dailyMap[dayKey]) dailyMap[dayKey] = { date: dayKey, sessions: 0, turns: 0, tokens: 0, toolCalls: 0 };
      dailyMap[dayKey].sessions += 1;
      dailyMap[dayKey].turns += s.turns || 0;
      dailyMap[dayKey].tokens += s.tokenUsage.totalTokens || 0;
    }

    const hour = hourKey(s.start_time);
    if (hour != null) hourCounts[hour] = (hourCounts[hour] || 0) + 1;

    const model = s.model || 'unknown';
    if (!modelUsage[model]) {
      modelUsage[model] = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0, turns: 0 };
    }
    modelUsage[model].inputTokens += s.tokenUsage.inputTokens || 0;
    modelUsage[model].outputTokens += s.tokenUsage.outputTokens || 0;
    modelUsage[model].cachedInputTokens += s.tokenUsage.cachedInputTokens || 0;
    modelUsage[model].reasoningTokens += s.tokenUsage.reasoningTokens || 0;
    modelUsage[model].totalTokens += s.tokenUsage.totalTokens || 0;
    modelUsage[model].turns += s.turns || 0;

    totalTurns += s.turns || 0;
    totalTokens += s.tokenUsage.totalTokens || 0;
    totalInputTokens += s.tokenUsage.inputTokens || 0;
    totalOutputTokens += s.tokenUsage.outputTokens || 0;
    totalCachedTokens += s.tokenUsage.cachedInputTokens || 0;
    totalReasoningTokens += s.tokenUsage.reasoningTokens || 0;

    for (const [tool, count] of Object.entries(s.tool_counts || {})) {
      aggregatedTools[tool] = (aggregatedTools[tool] || 0) + count;
      if (dayKey && dailyMap[dayKey]) dailyMap[dayKey].toolCalls += count;
    }

    if (s.latestRateLimits && (!latestRateLimitTs || s.latestRateLimitTs > latestRateLimitTs)) {
      latestRateLimits = s.latestRateLimits;
      latestRateLimitTs = s.latestRateLimitTs;
    }
  }

  const result = {
    subscription: {
      type: latestRateLimits?.plan_type || null,
      limitId: latestRateLimits?.limit_id || null,
    },
    utilization: latestRateLimits ? {
      primary: latestRateLimits.primary || null,
      secondary: latestRateLimits.secondary || null,
      credits: latestRateLimits.credits || null,
      rateLimitReachedType: latestRateLimits.rate_limit_reached_type || null,
      observedAt: latestRateLimitTs,
    } : null,
    modelUsage,
    dailyActivity: Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)),
    hourCounts,
    aggregate: {
      totalSessions: sessions.length,
      totalTurns,
      totalTokens,
      totalInputTokens,
      totalOutputTokens,
      totalCachedTokens,
      totalReasoningTokens,
      firstSessionDate: firstDate,
    },
    recentSessions: sessions.slice(0, 10).map((s) => ({
      session_id: s.session_id,
      project_path: s.project_path,
      start_time: s.start_time,
      updated_at: s.updated_at,
      duration_minutes: s.duration_minutes,
      first_prompt: s.first_prompt,
      model: s.model,
      tokens: s.tokenUsage.totalTokens,
      turns: s.turns,
      tool_counts: s.tool_counts,
    })),
    aggregatedTools,
  };

  sessionsCache.set(result);
  return result;
}

async function refreshCodexSnapshot(path) {
  try {
    const snapshot = await readSessions();
    if (!hasRateLimitSnapshot(snapshot)) {
      if (!latestCodexSnapshot) latestCodexSnapshot = snapshot;
      return;
    }
    latestCodexSnapshot = snapshot;
    try {
      await persistSnapshot(snapshot, path);
    } catch (err) {
      console.error('codex-usage cache write error:', err.message);
    }
  } catch (err) {
    console.error('codex-usage poll error:', err.message);
  }
}

export default function createRouter(options = {}) {
  const router = Router();
  const path = join(configDirectory({ configDir: options.configDir }), 'codex-usage.json');
  const initialRefresh = loadPersistedSnapshot(path).then(async (snapshot) => {
    if (snapshot) latestCodexSnapshot = snapshot;
    await refreshCodexSnapshot(path);
  });

  let poller = setInterval(() => refreshCodexSnapshot(path), POLL_INTERVAL);
  poller.unref?.();

  router.getLatestSnapshot = () => latestCodexSnapshot;

  router.dispose = () => {
    if (poller) {
      clearInterval(poller);
      poller = null;
    }
  };

  router.get('/', async (_req, res) => {
    await initialRefresh;
    if (!latestCodexSnapshot) {
      return res.json({ success: false, error: 'loading' });
    }
    res.json({ success: true, data: latestCodexSnapshot });
  });

  return router;
}
