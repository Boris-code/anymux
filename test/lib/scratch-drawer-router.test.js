import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Context } from 'cordis';
import express from 'express';
import request from 'supertest';
import { ScratchDrawerStore } from '../../lib/scratch-drawer/store.js';
import { ScratchDictService } from '../../lib/scratch-drawer/dict.js';
import { createScratchShellService } from '../../lib/scratch-drawer/shell.js';
import { createScratchHubRouter, createScratchNodeRouter } from '../../lib/scratch-drawer/router.js';
import { isRelayable } from '../../lib/hub/proxy.js';
import HttpService from '../../plugins/http/index.js';
import * as scratchDrawerPlugin from '../../plugins/scratch-drawer/index.js';

const tempDirs = [];
const openServers = [];
const openFibers = [];

afterEach(async () => {
  while (openFibers.length) {
    await openFibers.pop().dispose();
  }
  await Promise.all(openServers.splice(0).map((s) => new Promise((resolveClose) => s.close(resolveClose))));
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'anymux-sd-router-'));
  tempDirs.push(dir);
  return dir;
}

function loadClientApi() {
  const src = readFileSync(resolve('plugins/ui/client/js/api.js'), 'utf8');
  const win = { location: { href: 'http://localhost/' }, fetch: vi.fn() };
  new Function('window', src)(win);
  return { Api: win.Api, win };
}

async function setupRouters({
  shellState = { cmd: 'zsh', inMode: '0', cwd: '/tmp' },
  targetCwd = '/Users/dev/project',
  fetchImpl = vi.fn(),
  macosLookup = async () => null,
} = {}) {
  const dir = makeTempDir();
  const store = new ScratchDrawerStore(join(dir, 'scratch-drawer.json'));
  await store.load();
  const dict = new ScratchDictService({
    configPath: join(dir, 'scratch-dict-config.json'),
    env: {},
    fetchImpl,
    macosLookup,
    platform: 'linux',
  });
  await dict.loadConfig();

  let paneExists = true;
  let paneId = '%99';
  let windowId = '@9';
  const sent = [];
  const tmuxCalls = [];
  const tmux = {
    getServerInstance: vi.fn(async () => '100:1700000000'),
    sendKeys: vi.fn(async (id, cmd) => { sent.push([id, cmd]); }),
    capturePane: vi.fn(async () => 'out-1\n\x1b[32mout-2\x1b[0m\nout-3\n'),
    run: vi.fn(async (args) => {
      tmuxCalls.push(args);
      if (args[0] === 'list-panes') {
        return paneExists
          ? `$9=:=${windowId}=:=${paneId}=:=_scratch=:=${shellState.cmd}=:=${shellState.inMode}=:=${shellState.cwd}`
          : '';
      }
      if (args[0] === 'display-message') return targetCwd;
      if (args[0] === 'kill-window') {
        paneExists = false;
        return '';
      }
      if (args[0] === 'new-session') {
        paneExists = true;
        windowId = '@10';
        paneId = '%100';
        shellState.cmd = 'zsh';
        shellState.inMode = '0';
        return `$10=:=${windowId}=:=${paneId}=:=${shellState.cwd}`;
      }
      return '';
    }),
  };
  const shell = createScratchShellService({ tmux });
  const events = [];

  const expressApp = express();
  expressApp.use(express.json({ limit: '1mb' }));
  expressApp.use('/api/scratch-hub', createScratchHubRouter({
    store,
    dict,
    onChange: (ev) => events.push(ev),
  }));
  expressApp.use('/api/scratch-drawer', createScratchNodeRouter({ shell }));

  const server = await new Promise((resolveListen) => {
    const s = expressApp.listen(0, '127.0.0.1', () => resolveListen(s));
  });
  openServers.push(server);

  return { dir, server, store, dict, shell, events, sent, tmuxCalls, shellState };
}

describe('ScratchDrawer HTTP routers', () => {
  it('serves Hub state, enforces same-origin & 512 KiB limit, persists patches, and emits onChange', async () => {
    const { dir, server, events } = await setupRouters();

    const initial = await request(server).get('/api/scratch-hub/state').expect(200);
    expect(initial.body.success).toBe(true);
    expect(initial.body.data.version).toBe(1);
    expect(initial.body.data.revision).toBe(0);

    const crossOrigin = await request(server)
      .put('/api/scratch-hub/state')
      .set('Host', 'panel.test')
      .set('Origin', 'https://evil.example')
      .send({ globalNote: { text: 'blocked' } });
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.body.error.code).toBe('FORBIDDEN_ORIGIN');

    const tooLarge = await request(server)
      .put('/api/scratch-hub/state')
      .send({ globalNote: { text: 'a'.repeat(513 * 1024) } });
    expect([400, 413]).toContain(tooLarge.status);
    expect(tooLarge.body.success).toBe(false);
    expect(tooLarge.body.error.code).toBe('VALIDATION_ERROR');
    expect(events).toHaveLength(0);

    const updated = await request(server)
      .put('/api/scratch-hub/state')
      .send({ globalNote: { text: 'saved draft' } })
      .expect(200);
    expect(updated.body.success).toBe(true);
    expect(updated.body.data.revision).toBe(1);
    expect(updated.body.data.state.globalNote.text).toBe('saved draft');
    expect(events).toEqual([{ type: 'scratch-drawer-changed', revision: 1 }]);

    // No-op patch should not emit a duplicate status event
    await request(server)
      .put('/api/scratch-hub/state')
      .send({ globalNote: { text: 'saved draft' } })
      .expect(200);
    expect(events).toHaveLength(1);

    const reloaded = new ScratchDrawerStore(join(dir, 'scratch-drawer.json'));
    await reloaded.load();
    expect(reloaded.getSnapshot().globalNote.text).toBe('saved draft');
  });

  it('serves dictionary lookup, redacts apiKey on config GET, enforces same-origin on PUT/POST, and tests provider', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify({
        choices: [{ message: { content: '{"meaningZh":"幂等","meaningEn":"idempotent"}' } }],
      }),
    }));
    const { dir, server } = await setupRouters({ fetchImpl });

    const hit = await request(server).get('/api/scratch-hub/dict?q=idempotent').expect(200);
    expect(hit.body.success).toBe(true);
    expect(hit.body.data.found).toBe(true);
    expect(hit.body.data.source).toBe('glossary');

    const emptyQ = await request(server).get('/api/scratch-hub/dict').expect(400);
    expect(emptyQ.body.error.code).toBe('VALIDATION_ERROR');

    const crossPut = await request(server)
      .put('/api/scratch-hub/dict/config')
      .set('Host', 'panel.test')
      .set('Origin', 'https://evil.example')
      .send({ preset: 'zhipu', apiKey: 'secret-1234' });
    expect(crossPut.status).toBe(403);

    const saved = await request(server)
      .put('/api/scratch-hub/dict/config')
      .send({ preset: 'zhipu', apiKey: 'sk-super-secret-6789' })
      .expect(200);
    expect(saved.body.data.hasApiKey).toBe(true);
    expect(saved.body.data.apiKeyHint).toBe('****6789');
    expect(JSON.stringify(saved.body)).not.toContain('sk-super-secret-6789');

    const cfgFileStat = await stat(join(dir, 'scratch-dict-config.json'));
    expect(cfgFileStat.mode & 0o777).toBe(0o600);

    const publicCfg = await request(server).get('/api/scratch-hub/dict/config').expect(200);
    expect(publicCfg.body.data.hasApiKey).toBe(true);
    expect(publicCfg.body.data.apiKeyHint).toBe('****6789');
    expect(JSON.stringify(publicCfg.body)).not.toContain('sk-super-secret-6789');

    const crossTest = await request(server)
      .post('/api/scratch-hub/dict/test')
      .set('Host', 'panel.test')
      .set('Origin', 'https://evil.example')
      .send({});
    expect(crossTest.status).toBe(403);

    const testRes = await request(server)
      .post('/api/scratch-hub/dict/test')
      .send({ word: 'idempotent' })
      .expect(200);
    expect(testRes.body.data.ok).toBe(true);
    expect(testRes.body.data.source).toBe('remote');
  });

  it('enforces same-origin on Node shell mutations, propagates 409 SCRATCH_SHELL_BUSY, and validates pane-capture params', async () => {
    const shellState = { cmd: 'zsh', inMode: '0', cwd: '/tmp' };
    const { server, sent } = await setupRouters({ shellState });

    for (const [path, body] of [
      ['/api/scratch-drawer/shell', {}],
      ['/api/scratch-drawer/shell/cwd', { targetPaneId: '%1' }],
      ['/api/scratch-drawer/shell/run', { command: 'ls' }],
      ['/api/scratch-drawer/shell/reset', {}],
    ]) {
      const blocked = await request(server)
        .post(path)
        .set('Host', 'panel.test')
        .set('Origin', 'https://evil.example')
        .send(body);
      expect(blocked.status, path).toBe(403);
    }

    const ensured = await request(server).post('/api/scratch-drawer/shell').send({}).expect(200);
    expect(ensured.body.data.paneId).toBe('%99');

    const synced = await request(server)
      .post('/api/scratch-drawer/shell/cwd')
      .send({ targetPaneId: '%1' })
      .expect(200);
    expect(synced.body.data).toEqual({ synced: true, cwd: '/Users/dev/project' });

    const ran = await request(server)
      .post('/api/scratch-drawer/shell/run')
      .send({ command: 'pwd', cwdPaneId: '%1', followCwd: true })
      .expect(200);
    expect(ran.body.data.executed).toBe(true);
    expect(sent.at(-1)).toEqual(['%99', 'pwd']);

    shellState.cmd = 'vim';
    const busy = await request(server)
      .post('/api/scratch-drawer/shell/run')
      .send({ command: 'ls' })
      .expect(409);
    expect(busy.body.error.code).toBe('SCRATCH_SHELL_BUSY');

    const reset = await request(server).post('/api/scratch-drawer/shell/reset').send({}).expect(200);
    expect(reset.body.data.paneId).toBe('%100');

    await request(server).get('/api/scratch-drawer/pane-capture?paneId=bad').expect(400);
    await request(server).get('/api/scratch-drawer/pane-capture?paneId=%251&lines=nope').expect(400);
    await request(server).get('/api/scratch-drawer/pane-capture?paneId=%251&lines=%20%20').expect(400);

    const cap = await request(server).get('/api/scratch-drawer/pane-capture?paneId=%251&lines=2').expect(200);
    expect(cap.body.data).toEqual({ paneId: '%1', lines: 2, text: 'out-2\nout-3' });

    const clamped = await request(server).get('/api/scratch-drawer/pane-capture?paneId=%251&lines=999').expect(200);
    expect(clamped.body.data.lines).toBe(100);
  });

  it('keeps Hub-only vs relayable boundary aligned between proxy.js and client api.js', () => {
    expect(isRelayable('/api/scratch-hub/state')).toBe(false);
    expect(isRelayable('/api/scratch-hub/dict')).toBe(false);
    expect(isRelayable('/api/scratch-drawer/shell')).toBe(true);
    expect(isRelayable('/api/scratch-drawer/pane-capture')).toBe(true);

    const { Api, win } = loadClientApi();
    expect(Api.isHubPath('/api/scratch-hub/state')).toBe(true);
    expect(Api.isHubPath('/api/scratch-hub/dict?q=idempotent')).toBe(true);
    expect(Api.isHubPath('/api/scratch-drawer/shell')).toBe(false);

    win.TerminalTarget = { serverId: 'gpu-1' };
    expect(Api.activeUrl('/api/scratch-hub/state')).toBe('/api/scratch-hub/state');
    expect(Api.activeUrl('/api/scratch-drawer/shell')).toBe('/n/gpu-1/api/scratch-drawer/shell');
  });
});

describe('Cordis scratch-drawer plugin', () => {
  async function startPlugin({ nodeOnly = false, withUi = true } = {}) {
    const dir = makeTempDir();
    const ctx = new Context();
    const statusEvents = [];
    const uiContributed = [];
    const tmuxCalls = [];

    ctx.provide('launch', Object.freeze({
      host: '127.0.0.1',
      port: 0,
      localPort: null,
      tls: null,
      httpPort: null,
      managedRuntime: false,
      configDir: dir,
      nodeOnly,
    }));
    ctx.provide('tmux', {
      run: vi.fn(async (args) => {
        tmuxCalls.push(args);
        if (args[0] === 'list-panes') return '';
        return '';
      }),
      getServerInstance: vi.fn(async () => 'inst-live'),
      sendKeys: vi.fn(async () => {}),
      capturePane: vi.fn(async () => 'line-a\nline-b\n'),
    });

    const httpFiber = ctx.plugin(HttpService, { port: 0, compression: false });
    await httpFiber;
    openFibers.push(httpFiber);

    if (withUi) {
      ctx.provide('ui', {
        contribute: (url) => {
          uiContributed.push(url);
          return () => {};
        },
      });
    }

    ctx.on('status/event', (ev) => statusEvents.push(ev));

    const pluginFiber = ctx.plugin(scratchDrawerPlugin);
    await pluginFiber;
    openFibers.push(pluginFiber);

    const baseUrl = `http://127.0.0.1:${ctx.get('http').port}`;
    return { ctx, dir, baseUrl, statusEvents, uiContributed, tmuxCalls };
  }

  it('mounts Hub + Node routers, skips eager tmux spawn, emits status/event, migrates restored windows, and contributes page.json', async () => {
    const { ctx, baseUrl, statusEvents, uiContributed, tmuxCalls } = await startPlugin({ nodeOnly: false, withUi: true });

    // Must not spawn _anymux-internal/_scratch eagerly at boot
    expect(tmuxCalls).toHaveLength(0);
    expect(ctx.get('scratchDrawer')?.store).toBeTruthy();
    expect(ctx.get('scratchDrawer')?.dict).toBeTruthy();
    expect(ctx.get('scratchDrawer')?.shell).toBeTruthy();
    expect(uiContributed).toHaveLength(1);
    expect(String(uiContributed[0])).toMatch(/plugins\/scratch-drawer\/client\/page\.json$/);

    // Accepts a 200 KiB note (above default 100kb JSON limit) and rejects > 512 KiB
    const largeValid = await fetch(`${baseUrl}/api/scratch-hub/state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        globalNote: { text: 'n'.repeat(200 * 1024) },
        windowNote: {
          serverId: 'local',
          instanceId: 'inst-old',
          windowId: '@1',
          sessionName: 'work',
          windowIndex: 0,
          windowName: 'api',
          text: 'window-draft-1',
        },
      }),
    });
    expect(largeValid.status).toBe(200);
    expect(statusEvents.at(-1)).toEqual({ type: 'scratch-drawer-changed', revision: 1 });

    const tooBig = await fetch(`${baseUrl}/api/scratch-hub/state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ globalNote: { text: 'x'.repeat(520 * 1024) } }),
    });
    expect(tooBig.status).toBe(413);

    // session-protection/restored migrates local window notes and emits scratch-drawer-changed
    ctx.emit('session-protection/restored', {
      instanceId: 'inst-new',
      mappings: [{ origWindowId: '@1', newWindowId: '@9', sessionName: 'work', windowIndex: 0, windowName: 'api' }],
    });
    await vi.waitFor(() => expect(statusEvents.some((e) => e.revision === 2)).toBe(true));
    const migratedNote = ctx.get('scratchDrawer').store.resolveWindowNote({
      serverId: 'local',
      instanceId: 'inst-new',
      windowId: '@9',
    });
    expect(migratedNote?.note.text).toBe('window-draft-1');

    // Node route also works on panel
    const capRes = await fetch(`${baseUrl}/api/scratch-drawer/pane-capture?paneId=%251&lines=1`);
    expect(capRes.status).toBe(200);
    const capJson = await capRes.json();
    expect(capJson.data).toEqual({ paneId: '%1', lines: 1, text: 'line-b' });
  });

  it('skips Hub store, dict service, and /api/scratch-hub mounting when nodeOnly is true', async () => {
    const { ctx, dir, baseUrl } = await startPlugin({ nodeOnly: true, withUi: false });

    expect(ctx.get('scratchDrawer')?.store).toBeNull();
    expect(ctx.get('scratchDrawer')?.dict).toBeNull();
    expect(ctx.get('scratchDrawer')?.shell).toBeTruthy();
    expect(existsSync(join(dir, 'scratch-drawer.json'))).toBe(false);
    expect(existsSync(join(dir, 'scratch-dict-config.json'))).toBe(false);

    const hubStateRes = await fetch(`${baseUrl}/api/scratch-hub/state`);
    expect(hubStateRes.status).toBe(404);

    const capRes = await fetch(`${baseUrl}/api/scratch-drawer/pane-capture?paneId=%251&lines=2`);
    expect(capRes.status).toBe(200);
  });
});
