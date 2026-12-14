import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { ShareStore } from '../../../lib/share-store.js';
import { createShareRouter } from '../../../lib/api/share.js';

const stubStore = {
  list: () => [],
  create: async () => ({ id: 'x', filename: 'f', createdAt: 0, expiresAt: 0 }),
  delete: async () => true,
};

const tempDirs = [];
const openServers = [];
afterEach(async () => {
  while (openServers.length) {
    const s = openServers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length) await rm(tempDirs.pop(), { recursive: true, force: true });
});

async function listenLocal(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  openServers.push(server);
  return server;
}

describe('share lan-host endpoint', () => {
  it('reports the machine LAN address so share links are not loopback', async () => {
    const app = express();
    app.use('/api/share', createShareRouter(stubStore));

    const res = await request(await listenLocal(app)).get('/api/share/lan-host');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const host = res.body.data.host;
    if (host !== null) {
      expect(host).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      expect(host.startsWith('127.')).toBe(false);
    }
  });

  it('reports external protocol and port when provided for local loopback clients', async () => {
    const app = express();
    app.use('/api/share', createShareRouter(stubStore, { externalProtocol: 'https', externalPort: () => 7681 }));

    const res = await request(await listenLocal(app)).get('/api/share/lan-host');
    expect(res.status).toBe(200);
    expect(res.body.data.protocol).toBe('https');
    expect(res.body.data.port).toBe(7681);
  });
});

describe('ShareStore & share API security hardening', () => {
  it('refuses path traversal and nonexistent IDs without unlinking external files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anymux-share-sec-'));
    tempDirs.push(dir);
    const victim = join(dir, 'victim.html');
    await writeFile(victim, 'keep-me');
    const store = new ShareStore(join(dir, 'shares.json'));
    await store.load();

    // Traversal attempts must return false and never touch sibling files.
    expect(await store.delete('../victim')).toBe(false);
    expect(await store.delete('../../victim')).toBe(false);
    expect(await store.delete('short')).toBe(false);
    expect(await readFile(victim, 'utf8')).toBe('keep-me');

    // Valid-looking nonexistent ID must not unlink an untracked file in snapshots/.
    const created = await store.create({ html: '<h1>ok</h1>', filename: 'a.md', ttlMs: 60_000 });
    const untracked = join(store.snapDir, 'untracked_12345678.html');
    await writeFile(untracked, 'untracked');
    expect(await store.delete('untracked_12345678')).toBe(false);
    expect(await readFile(untracked, 'utf8')).toBe('untracked');

    // Deleting an existing share works cleanly.
    expect(await store.delete(created.id)).toBe(true);
    expect(await store.get(created.id)).toBeNull();
  });

  it('validates share IDs on DELETE and enforces same-origin on POST/DELETE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anymux-share-api-'));
    tempDirs.push(dir);
    const store = new ShareStore(join(dir, 'shares.json'));
    await store.load();
    const app = express();
    app.use(express.json());
    app.use('/api/share', createShareRouter(store));
    const srv = await listenLocal(app);

    const crossPost = await request(srv)
      .post('/api/share')
      .set('Host', 'panel.test')
      .set('Origin', 'https://evil.test')
      .send({ html: '<p>x</p>', ttlMs: 60_000 });
    expect(crossPost.status).toBe(403);

    const created = await request(srv)
      .post('/api/share')
      .send({ html: '<p>x</p>', filename: 'doc.md', ttlMs: 60_000 });
    expect(created.status).toBe(200);

    const badId = await request(srv).delete('/api/share/..%2Fvictim');
    expect(badId.status).toBe(400);

    const crossDel = await request(srv)
      .delete(`/api/share/${created.body.data.id}`)
      .set('Host', 'panel.test')
      .set('Origin', 'https://evil.test');
    expect(crossDel.status).toBe(403);

    const goodDel = await request(srv).delete(`/api/share/${created.body.data.id}`);
    expect(goodDel.status).toBe(200);
    expect(goodDel.body.data.deleted).toBe(true);
  });

  it('isolates GET /s/:id snapshots with Content-Security-Policy sandbox without allow-same-origin', async () => {
    const { apply: applyShare } = await import('../../../plugins/share/index.js');
    const dir = await mkdtemp(join(tmpdir(), 'anymux-share-csp-'));
    tempDirs.push(dir);
    const app = express();
    let store = null;
    const ctx = {
      launch: { configDir: dir, tls: null, port: 7681 },
      http: {
        port: 7681,
        mount: (prefix, router, opts) => {
          if (opts?.json !== false) app.use(prefix, express.json(typeof opts?.json === 'object' ? opts.json : {}));
          app.use(prefix, router);
        },
      },
      interval: () => {},
      provide: (_name, svc) => { store = svc; },
    };
    await applyShare(ctx);
    const created = await store.create({
      html: '<!doctype html><html><body><script>localStorage.getItem("token")</script></body></html>',
      filename: 'xss.html',
      ttlMs: 60_000,
    });
    const srv = await listenLocal(app);
    const res = await request(srv).get(`/s/${created.id}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toBe(
      'sandbox allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox'
    );
    expect(res.headers['content-security-policy']).not.toContain('allow-same-origin');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
