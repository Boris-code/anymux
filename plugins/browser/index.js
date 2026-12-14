// The browser block: a page of this machine's localhost, or any URL, beside
// the terminal (client/js/browser-block.js), plus an optional `agent-browser`
// CLI bridge (/api/browser/agent-browser) reusing `vercel-labs/agent-browser`.
import express from 'express';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppError, ErrorCode, handle } from '../../lib/servers/errors.js';
import { requireSameOrigin } from '../../lib/api/same-origin.js';
import { formatElementGrabNote } from '../../lib/browser/element-grab.js';
import { listCdpTargets } from '../../lib/browser/cdp-client.js';

const execFileAsync = promisify(execFile);
const ALLOWED_SUBCOMMANDS = new Set(['open', 'snapshot', 'screenshot', 'get-url', 'close']);
const SNAPSHOT_ALLOWED_FLAGS = new Set(['-i', '--interactive', '-c', '--compact', '--json']);
const GET_URL_ALLOWED_FLAGS = new Set(['--json']);

function validateAgentBrowserArgs(cmd, rawArgs) {
  if (rawArgs != null && !Array.isArray(rawArgs)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid agent-browser args');
  }
  const list = Array.isArray(rawArgs) ? rawArgs : [];
  const normalized = list.map((item) => {
    if (typeof item !== 'string' || /[\0\r\n]/.test(item) || item.length > 2048) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid agent-browser argument');
    }
    return item.trim();
  });

  if (cmd === 'open') {
    if (normalized.length !== 1) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'open requires exactly one http(s) URL');
    }
    const target = normalized[0];
    if (!target || target.startsWith('-')) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid URL argument');
    }
    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid URL argument');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Only http: and https: URLs are allowed');
    }
    return [parsed.href];
  }

  if (cmd === 'snapshot') {
    if (normalized.length > SNAPSHOT_ALLOWED_FLAGS.size) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Too many arguments for snapshot');
    }
    for (const arg of normalized) {
      if (!SNAPSHOT_ALLOWED_FLAGS.has(arg)) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, `Disallowed snapshot argument: ${arg}`);
      }
    }
    return normalized;
  }

  if (cmd === 'get-url') {
    if (normalized.length > GET_URL_ALLOWED_FLAGS.size) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Too many arguments for get-url');
    }
    for (const arg of normalized) {
      if (!GET_URL_ALLOWED_FLAGS.has(arg)) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, `Disallowed get-url argument: ${arg}`);
      }
    }
    return normalized;
  }

  if (cmd === 'screenshot' || cmd === 'close') {
    if (normalized.length > 0) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, `${cmd} does not accept arbitrary arguments`);
    }
    return [];
  }

  throw new AppError(ErrorCode.VALIDATION_ERROR, 'Unsupported agent-browser subcommand');
}

export function createBrowserRouter({ exec = execFileAsync } = {}) {
  const router = express.Router();

  router.get('/agent-browser', handle(async () => {
    try {
      const { stdout } = await exec('agent-browser', ['--version'], { timeout: 3000 });
      return { available: true, version: String(stdout || '').trim(), installHint: 'npm install -g agent-browser' };
    } catch {
      return { available: false, version: null, installHint: 'npm install -g agent-browser' };
    }
  }));

  router.post('/agent-browser', requireSameOrigin, handle(async (req) => {
    const body = req.body || {};
    const cmd = typeof body.command === 'string' ? body.command.trim() : '';
    if (!ALLOWED_SUBCOMMANDS.has(cmd)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Unsupported agent-browser subcommand');
    }
    const safeArgs = validateAgentBrowserArgs(cmd, body.args);
    const args = [cmd, ...safeArgs];
    try {
      const { stdout, stderr } = await exec('agent-browser', args, { timeout: 15_000, maxBuffer: 512 * 1024 });
      return { ok: true, command: cmd, stdout: String(stdout || ''), stderr: String(stderr || '') };
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const error = new AppError(ErrorCode.UNSUPPORTED, '未安装 agent-browser，请先运行 npm install -g agent-browser');
        error.status = 503;
        throw error;
      }
      throw new AppError(ErrorCode.INTERNAL, String(err?.stderr || err?.message || 'agent-browser 执行失败'));
    }
  }));

  router.post('/grab-format', requireSameOrigin, handle(async (req) => ({
    note: formatElementGrabNote(req.body || {}),
  })));

  router.get('/cdp/targets', handle(async (req) => {
    const endpoint = String(req.query.endpoint || 'http://127.0.0.1:9222');
    try {
      const targets = await listCdpTargets(endpoint);
      return { endpoint, targets };
    } catch (err) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, String(err?.message || '无法连接回环 CDP 端点'));
    }
  }));

  return router;
}

export const name = 'browser';

export const inject = ['http'];

export function apply(ctx) {
  ctx.http.mount('/api/browser', createBrowserRouter());
  ctx.inject(['ui'], (ctx) => ctx.ui.contribute(new URL('./client/page.json', import.meta.url)));
}
