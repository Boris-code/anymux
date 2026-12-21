import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  MANAGED_STATUSLINE_MARKER,
  createClaudeStatusLineManager,
  isManagedStatusLine,
} from '../../lib/agent-hooks/claude-statusline.js';

const execFileAsync = promisify(execFile);
const HOOK_SCRIPT = fileURLToPath(new URL('../../scripts/claude-statusline-hook.js', import.meta.url));

const dirs = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'anymux-statusline-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('Claude statusLine opt-in manager & passive hook', () => {
  it('injects into an empty slot and refuses to overwrite a third-party statusLine', async () => {
    const dir = await tempDir();
    const claudeDir = join(dir, '.claude');
    await mkdir(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, 'settings.json');
    await writeFile(settingsPath, JSON.stringify({ env: { KEEP: '1' } }), 'utf8');

    const manager = createClaudeStatusLineManager({ home: dir, configDir: join(dir, 'cfg') });
    expect(await manager.inspect()).toMatchObject({ enabled: false, managed: false, conflict: false, status: 'disabled' });

    const enabledRes = await manager.setEnabled(true);
    expect(enabledRes).toMatchObject({ ok: true, enabled: true, managed: true, conflict: false, status: 'enabled' });
    const saved = JSON.parse(await readFile(settingsPath, 'utf8'));
    expect(saved.env).toEqual({ KEEP: '1' });
    expect(isManagedStatusLine(saved.statusLine)).toBe(true);
    expect(saved.statusLine.command).toContain(MANAGED_STATUSLINE_MARKER);

    const disabledRes = await manager.setEnabled(false);
    expect(disabledRes).toMatchObject({ ok: true, enabled: false, status: 'disabled' });
    const afterDisable = JSON.parse(await readFile(settingsPath, 'utf8'));
    expect(afterDisable.statusLine).toBeUndefined();
    expect(afterDisable.env).toEqual({ KEEP: '1' });

    // Third-party / Orca statusLine must never be overwritten or removed
    await writeFile(settingsPath, JSON.stringify({
      statusLine: { type: 'command', command: '/Applications/Orca.app/statusline.sh' },
    }), 'utf8');
    const inspectConflict = await manager.inspect();
    expect(inspectConflict).toMatchObject({
      enabled: false,
      managed: false,
      conflict: true,
      status: 'conflict',
      existingCommand: '/Applications/Orca.app/statusline.sh',
    });

    const enableConflict = await manager.setEnabled(true);
    expect(enableConflict).toMatchObject({ ok: false, status: 'conflict' });
    const disableConflict = await manager.setEnabled(false);
    expect(disableConflict).toMatchObject({ ok: false, status: 'conflict' });
    const stillUntouched = JSON.parse(await readFile(settingsPath, 'utf8'));
    expect(stillUntouched.statusLine.command).toBe('/Applications/Orca.app/statusline.sh');
  });

  it('posts stdin rate_limits without TMUX env, respects 30s debounce, and bypasses debounce when usage increases', async () => {
    const dir = await tempDir();
    const cfgDir = join(dir, 'cfg');
    await mkdir(cfgDir, { recursive: true });
    await writeFile(join(cfgDir, 'tokens.json'), JSON.stringify([['tok-123', { expiresAt: null }]]), 'utf8');

    const received = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        received.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
        res.statusCode = 200;
        res.end('{"ok":true}');
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await writeFile(join(cfgDir, 'hook-endpoint.json'), JSON.stringify({
      url: `http://127.0.0.1:${port}/api/agent-events`,
      configDir: cfgDir,
    }), 'utf8');

    const runHook = (payloadObj) => new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [HOOK_SCRIPT], {
        env: {
          PATH: process.env.PATH || '',
          HOME: dir,
          ANYMUX_CONFIG_DIR: cfgDir,
          // Intentionally omit TMUX and TMUX_PANE
        },
        timeout: 5000,
      }, (err, stdout, stderr) => {
        if (err) return reject(err);
        resolve({ stdout, stderr });
      });
      child.stdin.end(JSON.stringify(payloadObj));
    });

    try {
      const r1 = await runHook({
        session_id: 's-1',
        rate_limits: { five_hour: { used_percentage: 35, resets_at: 2_000_000_000 } },
      });
      expect(r1.stdout).toBe('');
      expect(received).toHaveLength(1);
      expect(received[0].url).toBe('/api/agent-quota/live/claude');
      expect(received[0].auth).toBe('Bearer tok-123');
      expect(received[0].body.rate_limits.five_hour.used_percentage).toBe(35);

      // Same utilization within 30s -> debounced out
      await runHook({
        session_id: 's-1',
        rate_limits: { five_hour: { used_percentage: 35, resets_at: 2_000_000_000 } },
      });
      expect(received).toHaveLength(1);

      // Increased utilization within 30s -> bypasses debounce and posts immediately
      await runHook({
        session_id: 's-1',
        rate_limits: { five_hour: { used_percentage: 48, resets_at: 2_000_000_000 } },
      });
      expect(received).toHaveLength(2);
      expect(received[1].body.rate_limits.five_hour.used_percentage).toBe(48);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
