#!/usr/bin/env node
// anymux-managed-hook-router v7

import http from 'node:http';
import https from 'node:https';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { adoptLegacyEnv, appDir } from '../lib/legacy-names.js';
import { appendSpoolRecord } from '../lib/agent-hooks/spool.js';

adoptLegacyEnv();

function parseArgs(argv) {
  const args = { bell: false };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-bell') {
      args.bell = false;
    } else if (arg === '--bell') {
      args.bell = true;
    } else if (arg.startsWith('--') && i + 1 < argv.length) {
      args[arg.slice(2)] = argv[++i];
    }
  }
  return args;
}

async function readStdin(totalTimeoutMs = 1500, idleTimeoutMs = 250) {
  if (process.stdin.isTTY) return {};
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    let totalTimer = null;
    let idleTimer = null;
    const finish = (parsedValue) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      clearTimeout(idleTimer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onEnd);
      process.stdin.pause();
      process.stdin.unref?.();
      if (parsedValue !== undefined) return resolve(parsedValue);
      if (!data.trim()) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve({ message: data.trim() });
      }
    };
    const onEnd = () => finish();
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(onEnd, idleTimeoutMs);
    };
    const onData = (chunk) => {
      data += chunk;
      armIdle();
      const trimmed = data.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            finish(parsed);
          }
        } catch {
          // Incomplete JSON chunk; keep reading until complete or bounded timeout.
        }
      }
    };
    totalTimer = setTimeout(onEnd, totalTimeoutMs);
    armIdle();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onEnd);
    process.stdin.resume();
  });
}

const BELL_EVENTS = new Set([
  'Stop',
  'agent_stop',
  'agent_stopped',
  'PermissionRequest',
  'permission_wait',
  'waiting_attention',
  'Notification',
  'notification',
  'StopFailure',
  'stop_failure',
  'failed',
]);

function shouldBell(event) {
  return BELL_EVENTS.has(event);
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

function postJson(url, payload, token) {
  if (!url) return Promise.resolve();
  return new Promise((resolve, reject) => {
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
      timeout: 4000,
    }, (res) => {
      res.resume();
      res.on('end', () => {
        if ((res.statusCode || 0) >= 400) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        resolve();
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('request timed out'));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function parseTmuxServerPid(tmuxEnv) {
  const parts = String(tmuxEnv || '').split(',');
  if (parts.length < 3) return '';
  const pid = parts[parts.length - 2].trim();
  return /^\d+$/.test(pid) ? pid : '';
}

const args = parseArgs(process.argv);
if (args['stdout-json']) {
  process.stdout.write(`${args['stdout-json']}\n`);
}
const input = await readStdin();
const event = args.event || input.hook_event_name || input.hookEventName || input.event || 'notification';
const session = args.session || input.session || input.tmux_session || '';
const windowId = args.windowId || args['window-id'] || input.windowId || input.window_id || '';
const paneId = args.paneId || args['pane-id'] || input.paneId || input.pane_id || process.env.TMUX_PANE || '';
const tmuxServerPid = args.tmuxServerPid || args['tmux-server-pid'] || input.tmuxServerPid || input.tmux_server_pid || parseTmuxServerPid(process.env.TMUX);
if (!paneId && !session && !windowId && !process.env.TMUX && !process.env.TMUX_PANE) {
  process.exit(0);
}
const envConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';
const payload = {
  ...input,
  ...(envConversationId && !input.conversationId && !input.conversation_id ? { conversationId: envConversationId } : {}),
  agent: args.agent || input.agent || input.source || 'agent',
  event,
  session,
  windowIndex: args.windowIndex ?? args['window-index'] ?? input.windowIndex ?? input.window_index,
  windowId,
  paneId,
  ...(tmuxServerPid ? { tmuxServerPid } : {}),
  tty: args.tty || input.tty || process.env.TTY || '',
};

if (args.bell && shouldBell(event)) {
  try {
    writeFileSync('/dev/tty', '\u0007');
  } catch {
    // Best effort.
  }
}

const configDir = process.env.ANYMUX_CONFIG_DIR || appDir('config');
const endpoint = readEndpointConfig(configDir);
const effectiveConfigDir = endpoint.configDir || configDir;
const panelUrl = args.panelUrl || args['panel-url'] || process.env.ANYMUX_AGENT_EVENTS_URL || endpoint.url || 'https://127.0.0.1:7681/api/agent-events';
const panelToken = args.panelToken || args['panel-token'] || process.env.ANYMUX_TOKEN || localPanelToken(effectiveConfigDir, endpoint.tokenFileName);
const monitorUrl = args.monitorUrl || args['monitor-url'] || process.env.AGENT_MONITOR_URL || '';
const monitorToken = args.monitorToken || args['monitor-token'] || process.env.AGENT_MONITOR_TOKEN || '';

const results = await Promise.allSettled([
  postJson(panelUrl, payload, panelToken),
  postJson(monitorUrl, payload, monitorToken),
]);
if (panelUrl && results[0]?.status === 'rejected') {
  try {
    appendSpoolRecord(join(effectiveConfigDir, 'agent-hook-spool.jsonl'), payload);
  } catch {
    // Spooling is best effort.
  }
}
