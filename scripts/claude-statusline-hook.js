#!/usr/bin/env node
// anymux-managed-claude-statusline v1
// Passive, read-only Claude Code statusLine reporter for AnyMux Agent Quota.
// Never requires TMUX / TMUX_PANE; swaps endpoint path to /api/agent-quota/live/claude,
// applies a 30s local debounce unless usage increases, emits no stdout, and exits 0.

import http from 'node:http';
import https from 'node:https';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { adoptLegacyEnv, appDir } from '../lib/legacy-names.js';

adoptLegacyEnv();

const DEBOUNCE_MS = 30_000;
const STDIN_TIMEOUT_MS = 250;
const HTTP_TIMEOUT_MS = 2_500;

async function readStdin(timeoutMs = STDIN_TIMEOUT_MS) {
  if (process.stdin.isTTY) return {};
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', finish);
      process.stdin.removeListener('error', finish);
      process.stdin.pause();
      if (!data.trim()) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve({});
      }
    };
    const onData = (chunk) => { data += chunk; };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

function localPanelToken(configDir, tokenFileName = 'tokens.json') {
  try {
    const file = join(configDir, tokenFileName);
    const entries = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(entries)) return '';
    const now = Date.now();
    const valid = entries.find((entry) => {
      const meta = Array.isArray(entry) ? entry[1] : null;
      return meta && (meta.expiresAt === null || Number(meta.expiresAt) > now);
    });
    return valid && typeof valid[0] === 'string' ? valid[0] : '';
  } catch {
    return '';
  }
}

function readEndpointConfig(configDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir, 'hook-endpoint.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function resolveLiveUrl(endpoint) {
  const override = process.env.ANYMUX_AGENT_LIVE_URL;
  if (override) return override;
  const fallback = 'https://127.0.0.1:7681/api/agent-quota/live/claude';
  const baseUrl = process.env.ANYMUX_AGENT_EVENTS_URL || endpoint?.url;
  if (!baseUrl) return fallback;
  try {
    const target = new URL(baseUrl);
    target.pathname = '/api/agent-quota/live/claude';
    target.search = '';
    return target.toString();
  } catch {
    return fallback;
  }
}

function maxUsageFromRateLimits(rateLimits) {
  if (!rateLimits || typeof rateLimits !== 'object') return -1;
  const values = [];
  for (const key of ['five_hour', 'seven_day']) {
    const w = rateLimits[key];
    if (!w || typeof w !== 'object') continue;
    const pct = Number(w.used_percentage ?? w.utilization);
    if (Number.isFinite(pct)) values.push(pct);
  }
  return values.length ? Math.max(...values) : -1;
}

function shouldSkipDebounce(stampPath, now, currentMaxPct) {
  try {
    const prev = JSON.parse(readFileSync(stampPath, 'utf8'));
    if (!prev || typeof prev !== 'object') return false;
    const age = now - Number(prev.sentAt || 0);
    if (age < 0 || age >= DEBOUNCE_MS) return false;
    if (currentMaxPct >= 0 && Number.isFinite(prev.maxPct) && currentMaxPct > prev.maxPct) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function writeDebounceStamp(stampPath, now, maxPct) {
  try {
    writeFileSync(stampPath, JSON.stringify({ sentAt: now, maxPct }), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Best effort only.
  }
}

function postJson(url, payload, token) {
  if (!url) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const body = JSON.stringify(payload);
      const target = new URL(url);
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      const client = target.protocol === 'https:' ? https : http;
      const req = client.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'POST',
        headers,
        rejectUnauthorized: !(target.hostname === '127.0.0.1' || target.hostname === 'localhost'),
        timeout: HTTP_TIMEOUT_MS,
      }, (res) => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('timeout', () => {
        req.destroy();
        resolve();
      });
      req.on('error', () => resolve());
      req.end(body);
    } catch {
      resolve();
    }
  });
}

async function main() {
  try {
    const input = await readStdin();
    if (!input || typeof input !== 'object' || (!input.rate_limits && !input.cost && !input.model)) {
      return;
    }

    const configDir = process.env.ANYMUX_CONFIG_DIR || appDir('config');
    const endpoint = readEndpointConfig(configDir);
    const effectiveConfigDir = endpoint.configDir || configDir;
    try {
      mkdirSync(effectiveConfigDir, { recursive: true, mode: 0o700 });
    } catch { /* best effort */ }

    const now = Date.now();
    const currentMaxPct = maxUsageFromRateLimits(input.rate_limits);
    const stampPath = join(effectiveConfigDir, 'claude-statusline-last.json');
    if (shouldSkipDebounce(stampPath, now, currentMaxPct)) {
      return;
    }

    const targetUrl = resolveLiveUrl(endpoint);
    const token = process.env.ANYMUX_TOKEN || localPanelToken(effectiveConfigDir, endpoint.tokenFileName);
    const payload = {
      rate_limits: input.rate_limits,
      model: input.model,
      cost: input.cost,
      context_window: input.context_window,
      session_id: input.session_id,
      observedAt: now,
    };

    writeDebounceStamp(stampPath, now, currentMaxPct);
    await postJson(targetUrl, payload, token);
  } catch {
    // Silent failure so Claude Code UI is never disrupted.
  }
}

await main();
process.exit(0);
