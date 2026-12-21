import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SshStore } from '../../lib/ssh-store.js';
import { createSshRouter } from '../../lib/api/ssh.js';
import { tokenAuth } from '../../lib/auth.js';

describe('SSH API', () => {
  let directory, store, app, connect;
  const send = (method, path) => request(app)[method](`/api/ssh${path}`).set('Authorization', 'Bearer test-token');
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ssh-api-test-'));
    store = new SshStore(join(directory, 'ssh-store.json.aes'));
    connect = vi.fn().mockResolvedValue({ session: 'ssh-test', window: 0, pane: '%10' });
    app = express();
    app.use('/api', tokenAuth(new Map([['test-token', { expiresAt: null }]])));
    app.use('/api/ssh', createSshRouter(store, { connect }));
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('requires auth and rejects cross-origin mutations', async () => {
    expect((await request(app).get('/api/ssh')).status).toBe(401);
    expect((await send('post', '/keychains').set('Origin', 'https://untrusted.example').send({})).status).toBe(403);
  });
  it('saves keychains immediately, lists metadata only, and retrieves credentials on demand', async () => {
    const key = await send('post', '/keychains').send({ label: 'dev', username: 'tester', password: 'fixture-secret' });
    expect(key.status).toBe(201);
    expect(JSON.stringify(key.body)).not.toContain('fixture-secret');
    const list = await send('get', '');
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.body.data.keychains).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain('fixture-secret');
    const detail = await send('post', `/keychains/${key.body.data.id}/credentials`).send({});
    expect(detail.body.data.password).toBe('fixture-secret');
  });
  it('supports connection create/edit/connect/delete and protects keychain references', async () => {
    const key = await store.saveKeychain({ label: 'dev', username: 'tester', password: 'fixture-secret' });
    const input = { label: 'host', group: 'dev', host: 'example.test', port: 22, keychainId: key.id };
    const saved = await send('post', '/connections').send(input);
    const id = saved.body.data.id;
    expect(saved.status).toBe(201);
    expect((await send('put', `/connections/${id}`).send({ ...input, label: 'renamed' })).status).toBe(200);
    const connected = await send('post', `/connections/${id}/connect`).send({});
    expect(connected.body.data.pane).toBe('%10');
    expect(connect).toHaveBeenCalledWith(store, id);
    expect((await send('delete', `/keychains/${key.id}`)).status).toBe(409);
    expect((await send('delete', `/connections/${id}`)).status).toBe(200);
    expect((await send('delete', `/keychains/${key.id}`)).status).toBe(200);
    expect((await send('post', `/connections/${id}/connect`).send({})).status).toBe(404);
  });
  it('imports uploaded encrypted content, requiring explicit replacement', async () => {
    await store.saveKeychain({ label: 'dev', username: 'tester', password: '' });
    const backup = await store.exportBackup('migration-secret');
    const input = { backup, password: 'migration-secret' };
    expect((await send('post', '/import').send(input)).status).toBe(409);
    expect((await send('post', '/import').send({ ...input, replace: true })).body.data.keychains).toBe(1);
    expect((await send('post', '/import').send({ ...input, password: 'wrong', replace: true })).status).toBe(400);
  });
  it('routes imports through encrypted-format auto detection', async () => {
    const importEncrypted = vi.spyOn(store, 'importEncrypted').mockResolvedValue({ connections: 28, keychains: 11, source: 'warp-local' });
    const result = await send('post', '/import').send({ backup: '{"version":1}', password: '', replace: true });
    expect(result.status).toBe(200);
    expect(importEncrypted).toHaveBeenCalledWith('{"version":1}', '', true);
    expect(result.body.data).toMatchObject({ connections: 28, keychains: 11, source: 'warp-local' });
  });
  it('returns validation errors and redacts internal errors', async () => {
    expect((await send('post', '/connections').send({})).status).toBe(400);
    vi.spyOn(store, 'list').mockRejectedValue(new Error('private credentials / secret path'));
    const result = await send('get', '');
    expect(result.status).toBe(500);
    expect(result.text).not.toContain('secret path');
  });
  it('exports encrypted backups to a new file', async () => {
    const result = await send('post', '/export').send({ path: join(directory, 'export.json.aes'), password: 'migration-secret' });
    expect(result.status).toBe(200);
    expect(result.body.data.path).toBe(join(directory, 'export.json.aes'));
  });

  it('rejects unsupported content types and malformed JSON', async () => {
    expect((await send('post', '/keychains').type('form').send('label=test')).status).toBe(415);
    expect((await send('post', '/keychains').set('Content-Type', 'application/json').send('{broken')).status).toBe(400);
    expect((await send('get', '').set('Sec-Fetch-Site', 'cross-site')).status).toBe(403);
  });

  it('updates keychains and reads connection credentials only on explicit requests', async () => {
    const key = await store.saveKeychain({ label: 'dev', username: 'tester', password: 'fixture' });
    expect((await send('put', `/keychains/${key.id}`).send({ label: 'renamed', username: 'changed', password: 'edited' })).status).toBe(200);
    const item = await store.saveConnection({ label: 'host', host: 'example.test', keychainId: key.id });
    expect((await send('post', `/connections/${item.id}/credentials`).send({})).body.data.password).toBe('edited');
  });

  it('limits concurrent expensive migration requests', async () => {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    vi.spyOn(store, 'exportToFile').mockImplementation(() => { started(); return new Promise(resolve => { release = resolve; }); });
    const pending = send('post', '/export').send({ password: 'test' }).then(res => res);
    await ready;
    expect((await send('post', '/export').send({ password: 'test' })).status).toBe(429);
    release('backup.json.aes');
    expect((await pending).status).toBe(200);
  });

  it('suppresses duplicate concurrent connects and releases the lock after failure', async () => {
    const item = await store.saveConnection({ label: 'host', host: 'example.test', username: 'tester' });
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    connect.mockImplementationOnce(() => { started(); return new Promise((_, reject) => { release = reject; }); });
    const pending = send('post', `/connections/${item.id}/connect`).send({}).then(res => res);
    await ready;
    expect((await send('post', `/connections/${item.id}/connect`).send({})).status).toBe(429);
    release(new Error('internal'));
    expect((await pending).status).toBe(500);
    expect((await send('post', `/connections/${item.id}/connect`).send({})).status).toBe(200);
  });
});
