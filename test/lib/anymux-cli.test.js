import { EventEmitter } from 'node:events';
import { createServer as createNetServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  collectSourceContext,
  formatRetryCommand,
  parsePaneArgs,
  parseSessionsArgs,
  parseTmuxServerPid,
  parseWorkspaceArgs,
  parseWorktreeArgs,
  runCli,
} from '../../bin/anymux.mjs';
import { buildRequestPlan, createPanelClient, resolveServerId } from '../../lib/cli/client.js';
import {
  buildAgentContext,
  CLI_VERSION,
  COMMAND_SPECS,
  findCommandSpec,
  formatCommandHelp,
  formatRootHelp,
  suggestCommands,
} from '../../lib/cli/specs.js';
import { APP_ROOT } from '../../kernel/dependencies.js';
import { createBrowserRouter } from '../../plugins/browser/index.js';

function createRunner(overrides = {}) {
  let out = '';
  let err = '';
  const calls = [];
  const pairing = overrides.pairing || {
    host: '127.0.0.1',
    port: 7681,
    tls: false,
    token: 'node-secret-token',
  };
  const transport = overrides.transport || (async (req) => {
    calls.push(req);
    return { status: 200, data: { success: true, data: { ok: true }, error: null } };
  });

  return {
    calls,
    get stdout() { return out; },
    get stderr() { return err; },
    async run(argv, extra = {}) {
      out = '';
      err = '';
      const code = await runCli(argv, {
        env: overrides.env || {},
        cwd: overrides.cwd || '/repo',
        pid: 4567,
        platform: 'darwin',
        scriptPath: '/opt/anymux/bin/anymux.mjs',
        readPairingFn: () => pairing,
        transport,
        writeOut: (chunk) => { out += chunk; },
        writeErr: (chunk) => { err += chunk; },
        ...extra,
      });
      return { code, stdout: out, stderr: err };
    },
  };
}

describe('anymux orchestration CLI & agent-browser bridge', () => {
  it('collects tmux server pid, pane provenance, codex thread id, and retry commands', () => {
    expect(parseTmuxServerPid('/private/tmp/tmux-501/default,18130,3')).toBe('18130');
    expect(parseTmuxServerPid('/tmp/sock,0,1')).toBeNull();
    expect(parseTmuxServerPid('')).toBeNull();

    expect(collectSourceContext({
      explicitPane: '%33',
      env: { TMUX: '/tmp/sock,1873,0', TMUX_PANE: '%0', CODEX_THREAD_ID: 'thread-123' },
      pid: 4567,
    })).toEqual({
      paneId: '%33',
      paneSource: 'arg',
      tmuxServerPid: '1873',
      callerPid: 4567,
      codexThreadId: 'thread-123',
    });

    expect(collectSourceContext({
      explicitPane: null,
      env: { TMUX: '/tmp/sock,1873,0', TMUX_PANE: '%0', CODEX_SESSION_ID: 'sess_abc' },
      pid: 4567,
    })).toEqual({
      paneId: '%0',
      paneSource: 'env',
      tmuxServerPid: '1873',
      callerPid: 4567,
      codexThreadId: 'sess_abc',
    });

    expect(collectSourceContext({ explicitPane: null, env: {}, pid: 4567 })).toEqual({
      paneSource: 'none',
      callerPid: 4567,
    });

    expect(formatRetryCommand(['open', '--dock', '--pane', '<PANE_ID>', '/tmp/my doc.md'], { scriptPath: '/opt/anymux/bin/anymux.mjs' }))
      .toBe("node /opt/anymux/bin/anymux.mjs open --dock --pane '<PANE_ID>' '/tmp/my doc.md'");
  });

  it('parses workspace, worktree, sessions, and pane CLI options accurately', () => {
    expect(parseWorkspaceArgs(['new', '--name', 'dev', '--cwd', '/repo', '--session', '$2'])).toEqual({
      sub: 'new', name: 'dev', cwd: '/repo', session: '$2',
    });
    expect(parseWorktreeArgs(['new', 'feat/abc', '--repo', '/repo', '--base', 'main', '--open'])).toEqual({
      sub: 'new', repo: '/repo', baseRef: 'main', openWindow: true, force: false, target: 'feat/abc',
    });
    expect(parseWorktreeArgs(['remove', '/tmp/wt', '--force'], '/fallback')).toEqual({
      sub: 'remove', repo: '/fallback', baseRef: null, openWindow: false, force: true, target: '/tmp/wt',
    });
    expect(parseSessionsArgs(['--provider', 'codex', '--q', 'seam', '--limit', '20'])).toEqual({
      provider: 'codex', q: 'seam', limit: 20,
    });
    expect(parsePaneArgs(['rename', 'Worker', '1', '--pane', '%5'], '%1')).toEqual({
      sub: 'rename', pane: '%5', windowId: null, dir: 'horizontal', label: 'Worker 1',
    });
    expect(parsePaneArgs(['open', 'browser', '--url', 'https://example.com', '--dir', 'v', '--window', '@2'], '%1')).toEqual({
      sub: 'open', pane: '%1', windowId: '@2', dir: 'v', label: '', kind: 'browser', payload: '{"url":"https://example.com"}',
    });
    expect(parsePaneArgs(['set-kind', 'terminal', '--pane', '%9'], '%1')).toEqual({
      sub: 'set-kind', pane: '%9', windowId: null, dir: 'horizontal', label: '', kind: 'terminal', payload: '',
    });
  });

  it('probes agent-browser availability gracefully and rejects unwhitelisted commands', async () => {
    const app = express();
    app.use('/api/browser', express.json(), createBrowserRouter({
      exec: async (_bin, args) => {
        if (args[0] === '--version') {
          const err = new Error('not found');
          err.code = 'ENOENT';
          throw err;
        }
        return { stdout: '', stderr: '' };
      },
    }));

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const probe = await request(server).get('/api/browser/agent-browser').expect(200);
      expect(probe.body.data).toMatchObject({ available: false, installHint: 'npm install -g agent-browser' });

      const invalid = await request(server).post('/api/browser/agent-browser').send({ command: 'eval' }).expect(400);
      expect(invalid.body.error.code).toBe('VALIDATION_ERROR');

      // Subcommand argument validation rejects file://, flag injection, and arbitrary screenshot/close args
      for (const badBody of [
        { command: 'open', args: ['file:///etc/passwd'] },
        { command: 'open', args: ['--eval', 'https://example.com'] },
        { command: 'open', args: [] },
        { command: 'screenshot', args: ['/tmp/pwn.png'] },
        { command: 'screenshot', args: ['--output=/tmp/pwn.png'] },
        { command: 'close', args: ['--force'] },
        { command: 'snapshot', args: ['--eval=alert(1)'] },
      ]) {
        const res = await request(server).post('/api/browser/agent-browser').send(badBody).expect(400);
        expect(res.body.error.code, JSON.stringify(badBody)).toBe('VALIDATION_ERROR');
      }

      // Valid open URL and clean screenshot/snapshot pass through
      await request(server).post('/api/browser/agent-browser').send({ command: 'open', args: ['https://example.com/path'] }).expect(200);
      await request(server).post('/api/browser/agent-browser').send({ command: 'screenshot', args: [] }).expect(200);
      await request(server).post('/api/browser/agent-browser').send({ command: 'snapshot', args: ['-i'] }).expect(200);
    } finally {
      server.closeIdleConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('declarative specs, multi-server auth isolation, and CLI execution', () => {
  it('builds machine-readable agent-context, help text, and command suggestions', () => {
    const schema = buildAgentContext();
    expect(schema.schemaVersion).toBe(1);
    expect(schema.cliVersion).toBe(CLI_VERSION);
    expect(schema.commandCount).toBe(schema.commands.length);
    expect(schema.commands.some((c) => c.command === 'status')).toBe(true);
    expect(schema.commands.some((c) => c.command === 'skills get')).toBe(true);
    expect(formatRootHelp()).toContain('Global Options:');
    expect(formatCommandHelp(['skills'])).toContain('skills get');
    expect(formatCommandHelp(['workspace', 'list'])).toContain('Usage:');
    expect(suggestCommands('worktre')).toContain('worktree');
  });

  it('isolates pairing.token from Hub routes and /n/:serverId relay calls', () => {
    const pairing = { host: '127.0.0.1', port: 7681, token: 'node-secret' };

    expect(resolveServerId({ flagValue: null, env: {} })).toBe('local');
    expect(resolveServerId({ flagValue: null, env: { ANYMUX_SERVER: 'prod-1' } })).toBe('prod-1');
    expect(resolveServerId({ flagValue: 'local', env: { ANYMUX_SERVER: 'prod-1' } })).toBe('local');
    expect(() => resolveServerId({ flagValue: 'bad/id' })).toThrowError(/Invalid server id/);

    const localNode = buildRequestPlan({
      method: 'GET', path: '/api/workspace', serverId: 'local', scope: 'node', pairing,
    });
    expect(localNode).toEqual({
      method: 'GET',
      path: '/api/workspace',
      headers: { Authorization: 'Bearer node-secret' },
    });

    const remoteLoopback = buildRequestPlan({
      method: 'GET', path: '/api/workspace', serverId: 'prod', scope: 'node', pairing,
    });
    expect(remoteLoopback).toEqual({
      method: 'GET',
      path: '/n/prod/api/workspace',
      headers: {},
    });

    const remoteWithToken = buildRequestPlan({
      method: 'GET', path: '/api/workspace', serverId: 'prod', scope: 'node', pairing, authToken: 'hub-login-tok',
    });
    expect(remoteWithToken).toEqual({
      method: 'GET',
      path: '/n/prod/api/workspace',
      headers: { Authorization: 'Bearer hub-login-tok' },
    });

    const hubPlan = buildRequestPlan({
      method: 'GET', path: '/api/servers', serverId: 'local', scope: 'hub', pairing,
    });
    expect(hubPlan).toEqual({ method: 'GET', path: '/api/servers', headers: {} });

    expect(() => buildRequestPlan({
      method: 'GET',
      path: '/api/servers',
      serverId: 'local',
      scope: 'hub',
      pairing: { host: '10.0.0.5', port: 7681, token: 'node-secret' },
    })).toThrowError(/Hub authentication token required/);
  });

  it('executes discovery, help, version, status, and remote workspace commands via runCli', async () => {
    const runner = createRunner({
      transport: async (req) => {
        runner.calls.push(req);
        if (req.path === '/api/node/info') {
          return {
            status: 200,
            data: { success: true, data: { version: '1.0.0', protocol: 1, hostname: 'mac', platform: 'darwin', arch: 'arm64', tmux: { available: true, version: 'tmux 3.5a' }, plugins: ['workbench', 'worktrees'] } },
          };
        }
        if (req.path === '/api/agent-status') {
          return { status: 200, data: { success: true, data: { panes: { '%1': { paneId: '%1', status: 'working' } } } } };
        }
        if (req.path === '/api/servers') {
          return {
            status: 200,
            data: {
              success: true,
              data: {
                servers: [
                  { id: 'local', name: '本机', status: { state: 'online', workspace: { transport: 'local' } } },
                  { id: 'prod', status: { state: 'online', workspace: { transport: 'ssh' }, node: { installed: true } } },
                ],
              },
            },
          };
        }
        if (req.path === '/n/prod/api/workspace') {
          return { status: 200, data: { success: true, data: { sessions: [{ id: '$0', name: 'main' }] } } };
        }
        return { status: 200, data: { success: true, data: {} } };
      },
    });

    const ver = await runner.run(['--version']);
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toBe(CLI_VERSION);

    const help = await runner.run(['skills', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('skills get');

    const skList = await runner.run(['skills', 'list', '--json']);
    expect(skList.code).toBe(0);
    expect(JSON.parse(skList.stdout).data.topics.map((t) => t.name)).toEqual(['anymux', 'agent-docs']);

    const skAliasText = await runner.run(['skills', 'get', 'anymux-cli']);
    expect(skAliasText.code).toBe(0);
    expect(skAliasText.stdout).toContain('AnyMux Guide');
    expect(skAliasText.stderr).toContain('skill_alias_deprecated:anymux-cli->anymux');

    const skOrchJson = await runner.run(['skills', 'get', 'anymux-orchestration', '--json']);
    expect(skOrchJson.code).toBe(0);
    const skOrchBody = JSON.parse(skOrchJson.stdout);
    expect(skOrchBody.data.reference).toBe('orchestration');
    expect(skOrchBody.warnings).toContain('skill_alias_deprecated:anymux-orchestration->anymux');

    const skDeprecatedInstall = await runner.run(['skills', 'install', 'anymux-presentation', '--json']);
    expect(skDeprecatedInstall.code).toBe(2);
    expect(JSON.parse(skDeprecatedInstall.stdout).error.code).toBe('skill_deprecated');

    const ctxRes = await runner.run(['agent-context', '--json']);
    expect(ctxRes.code).toBe(0);
    const ctxJson = JSON.parse(ctxRes.stdout);
    expect(ctxJson.ok).toBe(true);
    expect(ctxJson.data.schemaVersion).toBe(1);

    const statusRes = await runner.run(['status', '--json']);
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.ok).toBe(true);
    expect(statusJson.data.plugins).toEqual(['workbench', 'worktrees']);
    expect(Object.keys(statusJson.data.agentStatus.panes)).toHaveLength(1);

    const statusText = await runner.run(['status']);
    expect(statusText.code).toBe(0);
    expect(statusText.stdout).toContain('agents:   1 tracked pane(s)');

    const srvText = await runner.run(['server', 'list']);
    expect(srvText.code).toBe(0);
    expect(srvText.stdout).toContain('local (本机): online [local]');
    expect(srvText.stdout).toContain('prod: online [ssh]');

    const srvRes = await runner.run(['server', 'list', '--json']);
    expect(srvRes.code).toBe(0);
    expect(JSON.parse(srvRes.stdout).data.servers).toHaveLength(2);
    expect(runner.calls.at(-1).headers.Authorization).toBeUndefined();

    const wsRes = await runner.run(['workspace', 'list', '--server', 'prod', '--json']);
    expect(wsRes.code).toBe(0);
    expect(JSON.parse(wsRes.stdout)).toEqual({ ok: true, data: { sessions: [{ id: '$0', name: 'main' }] } });
    expect(runner.calls.at(-1).path).toBe('/n/prod/api/workspace');
    expect(runner.calls.at(-1).headers.Authorization).toBeUndefined();
  });

  it('returns structured errors with nextSteps and enforces local-only boundaries', async () => {
    const runner = createRunner({
      transport: async (req) => {
        if (req.path === '/n/missing/api/workspace') {
          return { status: 404, data: { success: false, error: { code: 'SERVER_NOT_FOUND', message: 'Server missing is not registered' } } };
        }
        if (req.path === '/api/servers') {
          return { status: 401, data: { success: false, error: 'Authentication required' } };
        }
        if (req.path === '/api/open') {
          return { status: 409, data: { success: false, error: 'preview_source_ambiguous: pass --pane %31' } };
        }
        return { status: 200, data: { success: true, data: {} } };
      },
    });

    const missing = await runner.run(['workspace', 'list', '--server', 'missing', '--json']);
    expect(missing.code).toBe(1);
    const missingBody = JSON.parse(missing.stdout);
    expect(missingBody.ok).toBe(false);
    expect(missingBody.error.code).toBe('server_not_found');
    expect(missingBody.error.nextSteps[0]).toContain('anymux server list --json');

    const unauth = await runner.run(['server', 'list', '--json']);
    expect(unauth.code).toBe(1);
    expect(JSON.parse(unauth.stdout).error.code).toBe('auth_required');

    const ambiguous = await runner.run(['open', '--dock', '/tmp/note.md']);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain('Retry command:');
    expect(ambiguous.stderr).toContain("open --dock --pane '<PANE_ID>' /tmp/note.md");

    const remoteSplit = await runner.run(['split', '--server', 'prod', '--json']);
    expect(remoteSplit.code).toBe(2);
    expect(JSON.parse(remoteSplit.stdout).error.code).toBe('unsupported_remote');

    const unknown = await runner.run(['worktre', '--json']);
    expect(unknown.code).toBe(2);
    const unknownBody = JSON.parse(unknown.stdout);
    expect(unknownBody.error.code).toBe('unknown_command');
    expect(unknownBody.error.data.suggestions).toContain('worktree');
  });

  it('dispatches mail and gate commands with automatic sourceContext provenance', async () => {
    const calls = [];
    const runner = createRunner({
      env: { TMUX: '/tmp/sock,2222,0', TMUX_PANE: '%94' },
      transport: async (req) => {
        calls.push(req);
        if (req.path === '/api/orchestration/mail/send') {
          return { status: 201, data: { success: true, data: { count: 1, messages: [{ id: 'msg_11', to_addr: 'pane:%104' }] } } };
        }
        if (req.path === '/api/orchestration/mail/reply') {
          return { status: 201, data: { success: true, data: { message: { id: 'msg_12', to_addr: 'pane:%94' } } } };
        }
        if (req.path === '/api/orchestration/mail/check') {
          return { status: 200, data: { success: true, data: { messages: [{ id: 'msg_11' }], formatted: '--- Anymux Messages (1) ---' } } };
        }
        if (req.path === '/api/orchestration/gates' && req.method === 'POST') {
          return { status: 201, data: { success: true, data: { gate: { id: 'gate_1', status: 'pending' } } } };
        }
        if (req.path === '/api/orchestration/gates/gate_1/resolve') {
          return { status: 200, data: { success: true, data: { gate: { id: 'gate_1', chosen_option: 'pointer' } } } };
        }
        return { status: 200, data: { success: true, data: { messages: [], gates: [] } } };
      },
    });

    const ctx = buildAgentContext();
    expect(ctx.commands.some((c) => c.command === 'mail send')).toBe(true);
    expect(ctx.commands.some((c) => c.command === 'gate resolve')).toBe(true);

    const sent = await runner.run(['mail', 'send', '--to', '%104', '--body', 'Check tests']);
    expect(sent.code).toBe(0);
    expect(sent.stdout).toContain('sent 1 message(s): msg_11');
    expect(calls.at(-1).body.sourceContext.paneId).toBe('%94');
    expect(calls.at(-1).body.sourceContext.paneSource).toBe('env');

    const checked = await runner.run(['mail', 'check']);
    expect(checked.code).toBe(0);
    expect(checked.stdout).toContain('Anymux Messages (1)');
    expect(calls.at(-1).body.addr).toBe('%94');

    const replied = await runner.run(['mail', 'reply', '--id', 'msg_11', '--body', 'Done']);
    expect(replied.code).toBe(0);
    expect(replied.stdout).toContain('replied msg_12 -> pane:%94');

    const gated = await runner.run(['gate', 'create', '--question', 'Proceed?', '--options', 'yes,no']);
    expect(gated.code).toBe(0);
    expect(gated.stdout).toContain('gate gate_1 [pending]');

    const resolved = await runner.run(['gate', 'resolve', '--id', 'gate_1', '--choice', 'pointer']);
    expect(resolved.code).toBe(0);
    expect(resolved.stdout).toContain('resolved gate_1 -> pointer');
  });

  it('dispatches whereami, context, worker, team, checkpoint, pane wait, and capture --screen commands', async () => {
    const calls = [];
    const runner = createRunner({
      env: { TMUX: '/tmp/sock,2222,0', TMUX_PANE: '%94' },
      transport: async (req) => {
        calls.push(req);
        if (req.path.startsWith('/api/context/whereami')) {
          return {
            status: 200,
            data: { success: true, data: { paneId: '%94', sessionName: 'work', windowIndex: 1, windowName: 'dev', cwd: '/repo', command: 'claude', teamCount: 2 } },
          };
        }
        if (req.path.startsWith('/api/context')) {
          return {
            status: 200,
            data: { success: true, data: { self: { paneId: '%94', sessionName: 'work', cwd: '/repo' }, window: { index: 1, name: 'dev', asciiLayout: '+--+\n|*%94|' } } },
          };
        }
        if (req.path === '/api/orchestration/workers/start') {
          return {
            status: 201,
            data: { success: true, data: { dispatch: { id: 'disp_7', name: 'review', pane_id: '%111', place_mode: 'background' } } },
          };
        }
        if (req.path === '/api/orchestration/workers/disp_7/join') {
          return { status: 200, data: { success: true, data: { dispatch: { id: 'disp_7' }, direction: 'right' } } };
        }
        if (req.path === '/api/orchestration/runs' && req.method === 'POST') {
          return { status: 201, data: { success: true, data: { run: { id: 'run_5', title: 'Audit' }, tasks: [{ id: 't1' }] } } };
        }
        if (req.path === '/api/orchestration/checkpoint') {
          return { status: 200, data: { success: true, data: { dispatch: { id: 'disp_7', checkpoint_status: 'done', checkpoint_text: 'ok' } } } };
        }
        if (req.path.includes('/panes/%2594/wait')) {
          return { status: 200, data: { success: true, data: { paneId: '%94', target: 'idle', matched: true } } };
        }
        return { status: 200, data: { success: true, data: { ok: true } } };
      },
    });

    const whereRes = await runner.run(['whereami']);
    expect(whereRes.code).toBe(0);
    expect(whereRes.stdout).toContain('%94 (work:1:dev)');

    const ctxRes = await runner.run(['context', '--ports']);
    expect(ctxRes.code).toBe(0);
    expect(ctxRes.stdout).toContain('*%94');
    expect(calls.some((c) => c.path.includes('includePorts=1'))).toBe(true);

    const startRes = await runner.run(['worker', 'start', '--agent', 'codex', '--name', 'review', '--prompt', 'check']);
    expect(startRes.code).toBe(0);
    expect(startRes.stdout).toContain('started disp_7 (review) in %111 [background]');

    const joinRes = await runner.run(['worker', 'join', 'disp_7', '--dir', 'right']);
    expect(joinRes.code).toBe(0);
    expect(joinRes.stdout).toContain('joined disp_7 (right)');

    const teamRes = await runner.run(['team', 'create', '--title', 'Audit', '--tasks', '[{"id":"t1","title":"T1"}]']);
    expect(teamRes.code).toBe(0);
    expect(teamRes.stdout).toContain('created run_5: Audit (1 tasks)');

    const cpRes = await runner.run(['workspace', 'checkpoint', '--status', 'done', '--comment', 'ok']);
    expect(cpRes.code).toBe(0);
    expect(cpRes.stdout).toContain('checkpoint disp_7 [done]: ok');

    const waitRes = await runner.run(['pane', 'wait', '--for', 'idle', '--timeout', '1500']);
    expect(waitRes.code).toBe(0);
    expect(waitRes.stdout).toContain('%94: matched idle');

    const execTmux = (args) => {
      expect(args).toEqual(['capture-pane', '-p', '-J', '-t', '%94']);
      return 'visible line\n\n\n';
    };
    const capRes = await runner.run(['capture', '--screen'], { execTmux });
    expect(capRes.code).toBe(0);
    expect(capRes.stdout).toBe('visible line\n');
  });

  it('dispatches open --changed and annotations CLI commands', async () => {
    const calls = [];
    const runner = createRunner({
      env: { TMUX: '/tmp/sock,2222,0', TMUX_PANE: '%94' },
      transport: async (req) => {
        calls.push(req);
        if (req.path === '/api/open/changed') {
          return { status: 200, data: { success: true, data: { repoRoot: '/repo', mode: 'diff', count: 2, opened: [] } } };
        }
        if (req.path === '/api/dock/annotations' && req.method === 'POST') {
          return { status: 201, data: { success: true, data: { annotation: { id: 'ann_1', path: 'src/a.js', startLine: 12, comment: 'Refactor' } } } };
        }
        if (req.path.startsWith('/api/dock/annotations')) {
          return { status: 200, data: { success: true, data: { annotations: [{ id: 'ann_1', path: 'src/a.js', startLine: 12, endLine: 12, comment: 'Refactor' }] } } };
        }
        return { status: 200, data: { success: true, data: { ok: true } } };
      },
    });

    const openCh = await runner.run(['open', '--changed', '--mode', 'diff']);
    expect(openCh.code).toBe(0);
    expect(openCh.stdout).toContain('opened 2 changed file(s) from /repo');

    const annAdd = await runner.run(['annotations', 'add', '--path', 'src/a.js', '--line', '12', '--comment', 'Refactor']);
    expect(annAdd.code).toBe(0);
    expect(annAdd.stdout).toContain('added ann_1 (src/a.js:L12)');

    const annList = await runner.run(['annotations', 'list']);
    expect(annList.code).toBe(0);
    expect(annList.stdout).toContain('src/a.js:L12  Refactor');

    const sleepCmd = await runner.run(['worker', 'sleep', 'disp_7']);
    expect(sleepCmd.code).toBe(0);
    expect(calls.at(-1).path).toBe('/api/orchestration/workers/disp_7/sleep');

    const resumeCmd = await runner.run(['worker', 'resume', 'disp_7', '--session', 'sess_42']);
    expect(resumeCmd.code).toBe(0);
    expect(calls.at(-1).path).toBe('/api/orchestration/workers/disp_7/resume');
    expect(calls.at(-1).body.sessionId).toBe('sess_42');
  });

  it('does not hijack split -h/-v as global help/version while honoring --help and leading -v', async () => {
    const tmuxCalls = [];
    const execTmux = (args) => {
      tmuxCalls.push(args);
      return '%77\n';
    };
    const runner = createRunner({ env: { TMUX_PANE: '%10' } });

    const verShort = await runner.run(['-v']);
    expect(verShort.code).toBe(0);
    expect(verShort.stdout.trim()).toBe(CLI_VERSION);

    const verJson = await runner.run(['--json', '-v']);
    expect(verJson.code).toBe(0);
    expect(JSON.parse(verJson.stdout)).toEqual({ ok: true, data: { version: CLI_VERSION } });

    const splitH = await runner.run(['split', '-h'], { execTmux });
    expect(splitH.code).toBe(0);
    expect(splitH.stdout.trim()).toBe('%77');
    expect(tmuxCalls.at(-1)).toEqual(['split-window', '-P', '-F', '#{pane_id}', '-c', '/repo', '-h', '-t', '%10']);

    const splitV = await runner.run(['split', '-v'], { execTmux });
    expect(splitV.code).toBe(0);
    expect(tmuxCalls.at(-1)).toEqual(['split-window', '-P', '-F', '#{pane_id}', '-c', '/repo', '-v', '-t', '%10']);

    const splitLongH = await runner.run(['split', '--horizontal', '--cwd=/tmp', 'bash', '-c', 'echo hi'], { execTmux });
    expect(splitLongH.code).toBe(0);
    expect(tmuxCalls.at(-1)).toEqual(['split-window', '-P', '-F', '#{pane_id}', '-c', '/tmp', '-h', '-t', '%10', '--', 'bash', '-c', 'echo hi']);

    const splitSingleShell = await runner.run(['split', 'echo hi && ls'], { execTmux });
    expect(splitSingleShell.code).toBe(0);
    expect(tmuxCalls.at(-1)).toEqual(['split-window', '-P', '-F', '#{pane_id}', '-c', '/repo', '-t', '%10', 'echo hi && ls']);

    const splitCmdWithGlobalFlags = await runner.run(['split', '-h', 'gh', 'pr', 'list', '--json', 'number'], { execTmux });
    expect(splitCmdWithGlobalFlags.code).toBe(0);
    expect(tmuxCalls.at(-1)).toEqual(['split-window', '-P', '-F', '#{pane_id}', '-c', '/repo', '-h', '-t', '%10', '--', 'gh', 'pr', 'list', '--json', 'number']);

    const splitLongV = await runner.run(['split', '--vertical'], { execTmux });
    expect(splitLongV.code).toBe(0);
    expect(tmuxCalls.at(-1)).toEqual(['split-window', '-P', '-F', '#{pane_id}', '-c', '/repo', '-v', '-t', '%10']);

    const splitHelp = await runner.run(['split', '--help'], { execTmux });
    expect(splitHelp.code).toBe(0);
    expect(splitHelp.stdout).toContain('anymux split');
  });

  it('supports --flag=value and rejects unknown flags instead of leaking them into prompts', async () => {
    const calls = [];
    const runner = createRunner({
      env: { TMUX: '/tmp/sock,2222,0', TMUX_PANE: '%94' },
      transport: async (req) => {
        calls.push(req);
        if (req.path === '/api/orchestration/workers/start') {
          return { status: 201, data: { success: true, data: { dispatch: { id: 'disp_9', name: 'qa', pane_id: '%120', place_mode: 'split-right' } } } };
        }
        if (req.path === '/api/orchestration/mail/send') {
          return { status: 201, data: { success: true, data: { count: 1, messages: [{ id: 'msg_9' }] } } };
        }
        return { status: 200, data: { success: true, data: { ok: true } } };
      },
    });

    const started = await runner.run([
      'worker', 'start',
      '--agent=codex',
      '--name=qa',
      '--place=split-right',
      '--prompt=check a=b',
      '--base=main',
      '--task=task_1',
    ]);
    expect(started.code).toBe(0);
    expect(calls.at(-1).body).toMatchObject({
      agentType: 'codex',
      name: 'qa',
      placeMode: 'split-right',
      prompt: 'check a=b',
      baseRef: 'main',
      taskId: 'task_1',
    });

    const sent = await runner.run([
      'mail', 'send',
      '--to=%104',
      '--thread=thr_1',
      '--reply-to=msg_0',
      '--body=hello=world',
    ]);
    expect(sent.code).toBe(0);
    expect(calls.at(-1).body).toMatchObject({
      to: '%104',
      threadId: 'thr_1',
      replyTo: 'msg_0',
      body: 'hello=world',
    });

    const typoPrompt = await runner.run(['worker', 'start', '--agent', 'codex', '--promt', 'fix bug', '--json']);
    expect(typoPrompt.code).toBe(2);
    const typoBody = JSON.parse(typoPrompt.stdout);
    expect(typoBody.ok).toBe(false);
    expect(typoBody.error.code).toBe('invalid_argument');
    expect(typoBody.error.message).toContain('--promt');

    const typoTimeout = await runner.run(['mail', 'check', '--timout', '1000', '--json']);
    expect(typoTimeout.code).toBe(2);
    expect(JSON.parse(typoTimeout.stdout).error.code).toBe('invalid_argument');

    const boolWithValue = await runner.run(['open', '--dock=true', './README.md', '--json']);
    expect(boolWithValue.code).toBe(2);
    expect(JSON.parse(boolWithValue.stdout).error.code).toBe('invalid_argument');

    const emptyOptValue = await runner.run(['open', '--pane=', './README.md', '--json']);
    expect(emptyOptValue.code).toBe(2);
    expect(JSON.parse(emptyOptValue.stdout).error.code).toBe('invalid_argument');

    // Explicit `--` delimiter still allows literal dash-prefixed text.
    const literal = await runner.run(['worker', 'start', '--agent=codex', '--', '--literal-flag']);
    expect(literal.code).toBe(0);
    expect(calls.at(-1).body.prompt).toBe('--literal-flag');

    // `run` preserves flags (including -h, --json, -S/--server) after the target command while rejecting unknown leading flags.
    const runCalls = [];
    const execTmux = (args) => { runCalls.push(args); return ''; };
    const runOk = await runner.run(['run', '-t', '%94', 'ls', '-la'], { execTmux });
    expect(runOk.code).toBe(0);
    expect(runCalls[0]).toEqual(['send-keys', '-t', '%94', '-l', 'ls -la']);

    const runDfH = await runner.run(['run', 'df', '-h'], { execTmux });
    expect(runDfH.code).toBe(0);
    expect(runCalls.at(-2)).toEqual(['send-keys', '-t', '%94', '-l', 'df -h']);

    const runGhJson = await runner.run(['run', 'gh', 'pr', 'list', '--json', 'number'], { execTmux });
    expect(runGhJson.code).toBe(0);
    expect(runCalls.at(-2)).toEqual(['send-keys', '-t', '%94', '-l', 'gh pr list --json number']);

    const runSshS = await runner.run(['run', 'ssh', '-S', 'none', 'host'], { execTmux });
    expect(runSshS.code).toBe(0);
    expect(runCalls.at(-2)).toEqual(['send-keys', '-t', '%94', '-l', 'ssh -S none host']);

    const runBad = await runner.run(['run', '--json', '--bogus', 'ls'], { execTmux });
    expect(runBad.code).toBe(2);
    expect(JSON.parse(runBad.stdout).error.code).toBe('invalid_argument');
  });

  it('handles unknown --help, @file ENOENT, pane subcommand validation, concise JSON usage, tmux errors, and clean events exit', async () => {
    const runner = createRunner({ env: {} });

    const unknownHelp = await runner.run(['nonexistent-cmd', '--help', '--json']);
    expect(unknownHelp.code).toBe(2);
    expect(JSON.parse(unknownHelp.stdout).error.code).toBe('unknown_command');

    const missingFile = await runner.run(['team', 'create', '--title', 'T', '--tasks', '@/no/such/anymux-tasks.json', '--json']);
    expect(missingFile.code).toBe(2);
    expect(JSON.parse(missingFile.stdout).error.code).toBe('invalid_argument');

    // `pane` validates subcommand before requiring --pane %N.
    const badPaneSub = await runner.run(['pane', 'bogus', '--json']);
    expect(badPaneSub.code).toBe(2);
    const badPaneBody = JSON.parse(badPaneSub.stdout);
    expect(badPaneBody.error.code).toBe('invalid_argument');
    expect(badPaneBody.error.message).not.toContain('pane id required');
    expect(badPaneBody.error.message.split('\n')).toHaveLength(1);

    // Concise usage error in --json mode (single-line message, not a multi-line help wall).
    const missingTo = await runner.run(['mail', 'send', '--json']);
    expect(missingTo.code).toBe(2);
    const missingToBody = JSON.parse(missingTo.stdout);
    expect(missingToBody.error.code).toBe('invalid_argument');
    expect(missingToBody.error.message.split('\n')).toHaveLength(1);
    expect(missingToBody.error.data.command).toBe('mail send');

    // Wrapped tmux errors in split/run/capture.
    const failTmux = () => {
      const err = new Error('Command failed: tmux capture-pane');
      err.status = 1;
      err.stderr = "can't find pane: %999\n";
      throw err;
    };
    const capErr = await runner.run(['capture', '-t', '%999', '--json'], { execTmux: failTmux });
    expect(capErr.code).toBe(1);
    const capErrBody = JSON.parse(capErr.stdout);
    expect(capErrBody.error.code).toBe('tmux_error');
    expect(capErrBody.error.message).toBe("can't find pane: %999");

    // `events` awaits child exit cleanly without leaking SIGINT listeners or calling process.exit.
    const sigintBefore = process.listenerCount('SIGINT');
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stdin: { end() {} },
      kill() {},
    });
    const eventsPromise = runner.run(['events', '--filter', 'window_added'], {
      execTmux: () => '@1 80x24,0,0,1\n',
      spawnTmux: () => fakeChild,
    });
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore + 1);
    fakeChild.stdout.emit('data', Buffer.from('%window-add @2\n'));
    fakeChild.emit('exit', 0, null);
    const eventsRes = await eventsPromise;
    expect(eventsRes.code).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(JSON.parse(eventsRes.stdout.trim())).toMatchObject({ event: 'window_added', windowId: '@2' });
  });

  it('keeps COMMAND_SPECS in parity with implemented flags and bounds TLS handshake timeout', async () => {
    expect(findCommandSpec(['mail', 'send']).flags).toEqual(expect.arrayContaining(['thread', 'reply-to']));
    expect(findCommandSpec(['mail', 'send']).usage).toContain('--thread');
    expect(findCommandSpec(['mail', 'send']).usage).toContain('--reply-to');

    expect(findCommandSpec(['open']).flags).toEqual(expect.arrayContaining(['preview', 'p']));
    expect(findCommandSpec(['open']).usage).toContain('--preview');

    const workerStart = findCommandSpec(['worker', 'start']);
    expect(workerStart.flags).toEqual(expect.arrayContaining(['base', 'command', 'task']));
    expect(workerStart.usage).toContain('--base');
    expect(workerStart.usage).toContain('--command');
    expect(workerStart.usage).toContain('--task');

    expect(findCommandSpec(['split']).flags).toEqual(expect.arrayContaining(['h', 'horizontal', 'v', 'vertical', 'c', 'cwd', 't']));
    expect(findCommandSpec(['split']).flags).not.toContain('server');
    expect(findCommandSpec(['split']).notes.join(' ')).toContain('--help');
    expect(findCommandSpec(['server', 'list']).flags).not.toContain('server');
    expect(findCommandSpec(['events']).flags).not.toContain('json');
    expect(findCommandSpec(['events']).flags).not.toContain('server');
    expect(findCommandSpec(['status']).flags).toContain('server');
    expect(COMMAND_SPECS.length).toBe(buildAgentContext().commandCount);

    // Hung TLS handshake times out cleanly via timeoutMs.
    const heldSockets = [];
    const server = createNetServer((sock) => {
      heldSockets.push(sock);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const client = createPanelClient({
        readPairingFn: () => ({
          host: '127.0.0.1',
          port,
          tls: true,
          tlsFingerprint: 'AA:BB',
          token: 'tok',
        }),
      });
      await expect(client.requestJson('GET', '/api/node/info', null, { timeoutMs: 120 }))
        .rejects.toMatchObject({ code: 'panel_unavailable' });
    } finally {
      for (const s of heldSockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    }

    // `panel --help` succeeds even when node_modules is missing.
    const tmp = mkdtempSync(join(tmpdir(), 'anymux-panel-help-'));
    try {
      writeFileSync(join(tmp, 'package.json'), JSON.stringify({ dependencies: { cordis: 'file:vendor/cordis' } }));
      cpSync(join(APP_ROOT, 'bin', 'panel.js'), join(tmp, 'bin', 'panel.js'));
      cpSync(join(APP_ROOT, 'kernel', 'dependencies.js'), join(tmp, 'kernel', 'dependencies.js'));
      writeFileSync(join(tmp, 'kernel', 'package.json'), '{"type":"module"}');
      writeFileSync(join(tmp, 'bin', 'package.json'), '{"type":"module"}');
      const res = spawnSync(process.execPath, [join(tmp, 'bin', 'panel.js'), '--help'], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('usage: panel');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
