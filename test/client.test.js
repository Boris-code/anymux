import { mkdtempSync, mkdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from 'cordis';
import { afterEach, describe, expect, it } from 'vitest';
import ClientService from '../plugins/client/index.js';
import HttpService from '../plugins/http/index.js';
import UiService from '../plugins/ui/index.js';

let running = [];

afterEach(async () => {
  for (const fiber of running.splice(0)) await fiber.dispose();
});

async function start({ ui = true } = {}) {
  const ctx = new Context();
  ctx.provide('launch', { host: '127.0.0.1', port: 0, tls: null, httpPort: null, managedRuntime: false });
  const http = ctx.plugin(HttpService, { port: 0 });
  await http;
  running.push(http);
  if (ui) await ctx.plugin(UiService);
  await ctx.plugin(ClientService);
  return { ctx, base: `http://127.0.0.1:${ctx.get('http').port}` };
}

function rawGet(base, path, headers = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

function importMapOf(html) {
  const match = /<script type="importmap">(.*?)<\/script>/s.exec(html);
  return JSON.parse(match[1]);
}

describe('client service', () => {
  it('puts an import map of content-hashed module URLs and the boot script into the main page', async () => {
    const { base } = await start();
    const html = await (await fetch(`${base}/`)).text();
    const { imports } = importMapOf(html);
    expect(imports.cordis).toMatch(/^\/client\/vendor\/cordis\/index\.js\?h=[0-9a-f]{12}$/);
    expect(imports.cosmokit).toMatch(/^\/client\/vendor\/cosmokit\/index\.mjs\?h=/);
    expect(imports['@anymux/client']).toMatch(/^\/client\/lib\/index\.js\?h=/);
    expect(imports['/client/core/api.js']).toMatch(/^\/client\/core\/api\.js\?h=/);
    expect(html).toMatch(/<script type="module" src="\/client\/boot\.js\?h=[0-9a-f]{12}"><\/script>/);
    expect(html).toContain('window.__ANYMUX_CLIENT_MANIFEST__=');
    expect(html).toMatch(/<link rel="modulepreload" href="\/client\/boot\.js\?h=[0-9a-f]{12}">/);
    expect(html).toContain(`<link rel="modulepreload" href="${imports.cordis}">`);
    expect(html).toContain(`<link rel="modulepreload" href="${imports.cosmokit}">`);
    // Before any module script of the page itself.
    expect(html.indexOf('type="importmap"')).toBeLessThan(html.indexOf('type="module"'));
  });

  it('modulepreloads workbench seam-window-session.js and stage-view.js alongside plugin entry', async () => {
    const { ctx, base } = await start();
    const fiber = ctx.plugin({
      name: 'wb-preload-test',
      inject: ['client'],
      apply(c) {
        c.client.entry(new URL('../plugins/workbench/client/index.js', import.meta.url));
      },
    });
    await fiber;
    try {
      const html = await (await fetch(`${base}/`)).text();
      const { imports } = importMapOf(html);
      const seamKey = Object.keys(imports).find((k) => k.endsWith('/seam-window-session.js'));
      const stageKey = Object.keys(imports).find((k) => k.endsWith('/stage-view.js'));
      expect(seamKey).toBeTruthy();
      expect(stageKey).toBeTruthy();
      expect(html).toContain(`<link rel="modulepreload" href="${imports[seamKey]}">`);
      expect(html).toContain(`<link rel="modulepreload" href="${imports[stageKey]}">`);
    } finally {
      await fiber.dispose();
    }
  });

  it('caches a hashed URL for a year and revalidates an unhashed one', async () => {
    const { base } = await start();
    const { imports } = importMapOf(await (await fetch(`${base}/`)).text());
    const hashed = await fetch(base + imports.cordis);
    expect(hashed.status).toBe(200);
    expect(hashed.headers.get('content-type')).toMatch(/^text\/javascript/);
    expect(hashed.headers.get('cache-control')).toContain('immutable');
    const plain = await fetch(`${base}/client/vendor/cordis/index.js`);
    expect(plain.headers.get('cache-control')).toBe('no-cache');
    const stale = await fetch(`${base}/client/vendor/cordis/index.js?h=000000000000`);
    expect(stale.headers.get('cache-control')).toBe('no-cache');

    // Weak ETag and comma-separated If-None-Match (e.g. compressed HTTPS) revalidate with 304.
    const etag = plain.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{12}"$/);
    expect(await rawGet(base, '/client/vendor/cordis/index.js', { 'If-None-Match': etag })).toBe(304);
    expect(await rawGet(base, '/client/vendor/cordis/index.js', { 'If-None-Match': `W/${etag}` })).toBe(304);
    expect(await rawGet(base, '/client/vendor/cordis/index.js', { 'If-None-Match': `"other0000000", W/${etag}` })).toBe(304);
    expect(await rawGet(base, '/client/vendor/cordis/index.js', { 'If-None-Match': '"other0000000"' })).toBe(200);
  });

  it('verifies ?h= hash before marking UiService assets immutable and hashes /app-icon.png', async () => {
    const { base } = await start();
    const html = await (await fetch(`${base}/`)).text();
    const iconMatch = /href="(\/app-icon\.png\?h=([0-9a-f]{12}))"/.exec(html);
    expect(iconMatch).not.toBeNull();

    const validIcon = await fetch(base + iconMatch[1]);
    expect(validIcon.status).toBe(200);
    expect(validIcon.headers.get('cache-control')).toContain('immutable');

    const staleIcon = await fetch(`${base}/app-icon.png?h=000000000000`);
    expect(staleIcon.status).toBe(200);
    expect(staleIcon.headers.get('cache-control')).toBe('no-cache');

    const staleScript = await fetch(`${base}/js/slots.js?h=000000000000`);
    expect(staleScript.status).toBe(200);
    expect(staleScript.headers.get('cache-control')).toBe('no-cache');
  });

  it('invalidates UiService location cache on ENOENT and live-edits while honoring root fallback', async () => {
    const dirA = mkdtempSync(join(tmpdir(), 'anymux-ui-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'anymux-ui-b-'));
    try {
      mkdirSync(join(dirA, 'js'), { recursive: true });
      mkdirSync(join(dirB, 'js'), { recursive: true });
      writeFileSync(join(dirA, 'js', 'live-demo.js'), 'window.__LIVE = "A1";');
      writeFileSync(join(dirB, 'js', 'live-demo.js'), 'window.__LIVE = "B1";');
      writeFileSync(join(dirA, 'demo.html'), '<script src="/js/live-demo.js"></script>');

      const { ctx, base } = await start();
      const ui = ctx.get('ui');
      ui.serve(dirA);
      ui.serve(dirB);

      const page1 = await (await fetch(`${base}/demo.html`)).text();
      const h1 = /\/js\/live-demo\.js\?h=([0-9a-f]{12})"/.exec(page1)[1];
      const res1 = await fetch(`${base}/js/live-demo.js?h=${h1}`);
      expect(await res1.text()).toBe('window.__LIVE = "A1";');
      expect(res1.headers.get('cache-control')).toContain('immutable');

      // Live edit updates hash immediately without restart, and old hash drops immutable.
      writeFileSync(join(dirA, 'js', 'live-demo.js'), 'window.__LIVE = "A2";');
      utimesSync(join(dirA, 'js', 'live-demo.js'), new Date(), new Date(Date.now() + 5000));
      const staleAfterEdit = await fetch(`${base}/js/live-demo.js?h=${h1}`);
      expect(staleAfterEdit.headers.get('cache-control')).toBe('no-cache');
      const page2 = await (await fetch(`${base}/demo.html`)).text();
      const h2 = /\/js\/live-demo\.js\?h=([0-9a-f]{12})"/.exec(page2)[1];
      expect(h2).not.toBe(h1);

      // Removing file from dirA invalidates cached location and falls back to dirB.
      unlinkSync(join(dirA, 'js', 'live-demo.js'));
      const page3 = await (await fetch(`${base}/demo.html`)).text();
      const h3 = /\/js\/live-demo\.js\?h=([0-9a-f]{12})"/.exec(page3)[1];
      expect(h3).not.toBe(h2);
      const res3 = await fetch(`${base}/js/live-demo.js?h=${h3}`);
      expect(await res3.text()).toBe('window.__LIVE = "B1";');
      expect(res3.headers.get('cache-control')).toContain('immutable');
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('serves nothing outside its roots', async () => {
    const { base } = await start();
    expect(await rawGet(base, '/client/..%2f..%2fpackage.json')).toBe(404);
    expect(await rawGet(base, '/client/%2e%2e/kernel/app.js')).toBe(404);
    expect(await rawGet(base, '/client/vendor/cordis/../package.json')).toBe(404);
    expect(await rawGet(base, '/client/nope.js')).toBe(404);
  });

  it('lists the core services, then each entry, publicly, and drops an entry with its plugin', async () => {
    const { ctx, base } = await start({ ui: false });
    const fiber = ctx.plugin({
      name: 'feature',
      inject: ['client'],
      apply(ctx) {
        ctx.client.entry(new URL('./fixtures/client-entry/index.js', import.meta.url), { refresh: 1 });
      },
    });
    await fiber;
    const manifest = await (await fetch(`${base}/client/manifest.json`)).json();
    expect(manifest.entries[0].url).toBe('/client/core/api.js');
    const entry = manifest.entries[1];
    expect(entry.url).toMatch(/^\/@plugin\/[0-9a-f]{10}\/index\.js$/);
    expect(entry.config).toEqual({ refresh: 1 });
    expect((await fetch(base + entry.url)).status).toBe(200);

    await fiber.dispose();
    const after = await (await fetch(`${base}/client/manifest.json`)).json();
    expect(after.entries).toHaveLength(1);
    expect((await fetch(base + entry.url)).status).toBe(404);
  });

  it('leaves the main page alone when the client service goes away', async () => {
    const { ctx, base } = await start();
    expect(await (await fetch(`${base}/`)).text()).toContain('type="importmap"');
    ctx.registry.delete(ClientService);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const html = await (await fetch(`${base}/`)).text();
    expect(html).not.toContain('type="importmap"');
    expect(html).toContain('/js/ms-app.js');
  });
});
