import { request } from 'node:http';
import { Context } from 'cordis';
import { afterEach, describe, expect, it } from 'vitest';
import HttpService, { HttpError, parseRedirectHost } from '../plugins/http/index.js';
import { compilePath, matchPath, readJson } from '../plugins/http/router.js';
import { AppError, ErrorCode, handle } from '../lib/servers/errors.js';

let running = [];

afterEach(async () => {
  for (const fiber of running.splice(0)) await fiber.dispose();
});

async function startHttp() {
  const ctx = new Context();
  ctx.provide('launch', { host: '127.0.0.1', port: 0, tls: null, httpPort: null });
  const fiber = ctx.plugin(HttpService, { port: 0 });
  await fiber;
  running.push(fiber);
  const http = ctx.get('http');
  return { ctx, base: `http://127.0.0.1:${http.port}` };
}

function rawGet(base, path) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method: 'GET' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('router', () => {
  it('matches params and a trailing wildcard', () => {
    expect(matchPath(compilePath('/api/panes/:id'), '/api/panes/%251')).toEqual({ id: '%1' });
    expect(matchPath(compilePath('/client/*'), '/client/a/b.js')).toEqual({ '*': 'a/b.js' });
    expect(matchPath(compilePath('/client/*'), '/client')).toEqual({ '*': '' });
    expect(matchPath(compilePath('/'), '/')).toEqual({});
    expect(matchPath(compilePath('/'), '/x')).toBeNull();
    expect(() => matchPath(compilePath('/a/:x'), '/a/%E0%A4%A')).toThrow(HttpError);
  });
});

describe('HttpService', () => {
  it('routes belong to the plugin that added them and go away with it', async () => {
    const { ctx, base } = await startHttp();
    const fiber = ctx.plugin({
      name: 'echo',
      inject: ['http'],
      apply(ctx) {
        ctx.http.get('/api/echo/:word', ({ params }) => ({ word: params.word }));
      },
    });
    await fiber;
    let response = await fetch(`${base}/api/echo/hi`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ word: 'hi' });
    await fiber.dispose();
    response = await fetch(`${base}/api/echo/hi`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  });

  it('answers 405 for a known path with another method, 204 for no result, and maps errors', async () => {
    const { ctx, base } = await startHttp();
    await ctx.plugin({
      name: 'mixed',
      inject: ['http'],
      apply(ctx) {
        ctx.http.post('/api/thing', async ({ body }) => ({ got: await body() }));
        ctx.http.delete('/api/thing', () => undefined);
        ctx.http.get('/api/denied', () => { throw new HttpError(403, 'FORBIDDEN', 'No'); });
        ctx.http.get('/api/crash', () => { throw new Error('secret detail'); });
      },
    });
    expect((await fetch(`${base}/api/thing`)).status).toBe(405);
    const posted = await fetch(`${base}/api/thing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    expect(await posted.json()).toEqual({ got: { a: 1 } });
    const notJson = await fetch(`${base}/api/thing`, { method: 'POST', body: 'x' });
    expect(notJson.status).toBe(415);
    expect((await fetch(`${base}/api/thing`, { method: 'DELETE' })).status).toBe(204);
    const denied = await fetch(`${base}/api/denied`);
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.code).toBe('FORBIDDEN');
    const crashed = await fetch(`${base}/api/crash`);
    expect(crashed.status).toBe(500);
    expect(JSON.stringify(await crashed.json())).not.toContain('secret');
  });

  it('runs middleware before routes and lets it refuse a request', async () => {
    const { ctx, base } = await startHttp();
    await ctx.plugin({
      name: 'guarded',
      inject: ['http'],
      apply(ctx) {
        ctx.http.use((req, _res, next) => {
          if (req.headers.authorization !== 'Bearer ok') throw new HttpError(401, 'AUTH_REQUIRED', 'Login required');
          next();
        });
        ctx.http.get('/api/me', () => ({ me: true }));
      },
    });
    expect((await fetch(`${base}/api/me`)).status).toBe(401);
    expect((await fetch(`${base}/api/me`, { headers: { Authorization: 'Bearer ok' } })).status).toBe(200);
  });

  it('prefers exact routes over wildcards regardless of registration order', async () => {
    const { ctx, base } = await startHttp();
    await ctx.plugin({
      name: 'order',
      inject: ['http'],
      apply(ctx) {
        ctx.http.get('/files/*', () => ({ from: 'wildcard' }));
        ctx.http.get('/files/special', () => ({ from: 'exact' }));
      },
    });
    expect(await (await fetch(`${base}/files/special`)).json()).toEqual({ from: 'exact' });
    expect(await (await fetch(`${base}/files/other`)).json()).toEqual({ from: 'wildcard' });
  });

  it('rejects malformed escapes with 400', async () => {
    const { ctx, base } = await startHttp();
    await ctx.plugin({ name: 'p', inject: ['http'], apply(ctx) { ctx.http.get('/api/x/:id', () => ({})); } });
    expect(await rawGet(base, '/api/x/%E0%A4%A')).toBe(400);
  });

  it('rejects dot-segment traversal paths early with 404 and caches compressed static responses by ETag', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const express = (await import('express')).default;
    const { ctx, base } = await startHttp();
    const dir = await mkdtemp(join(tmpdir(), 'anymux-http-static-'));
    try {
      const assetPath = join(dir, 'bundle.js');
      await writeFile(assetPath, 'console.log("' + 'a'.repeat(4000) + '");\n');
      await ctx.plugin({
        name: 'static-and-api',
        inject: ['http'],
        apply(ctx) {
          ctx.http.get('/api/secret', () => ({ ok: true }));
          ctx.http.mount('/js', express.static(dir, { etag: true, lastModified: true }), { json: false });
        },
      });

      expect(await rawGet(base, '/x/../api/secret')).toBe(404);
      expect(await rawGet(base, '/x/%2e%2e/api/secret')).toBe(404);

      const httpSvc = ctx.get('http');
      const r1 = await fetch(`${base}/js/bundle.js`, { headers: { 'Accept-Encoding': 'br' } });
      expect(r1.status).toBe(200);
      expect(r1.headers.get('content-encoding')).toBe('br');
      expect(await r1.text()).toContain('a'.repeat(100));
      expect(httpSvc._staticCache.entries.size).toBe(1);

      // Second request serves from cache
      const r2 = await fetch(`${base}/js/bundle.js`, { headers: { 'Accept-Encoding': 'br' } });
      expect(r2.status).toBe(200);
      expect(r2.headers.get('content-encoding')).toBe('br');
      expect(await r2.text()).toContain('a'.repeat(100));

      // Modifying file on disk changes ETag/mtime and immediately serves new content (zero-restart static edit)
      await writeFile(assetPath, 'console.log("' + 'b'.repeat(4500) + '");\n');
      const r3 = await fetch(`${base}/js/bundle.js`, { headers: { 'Accept-Encoding': 'br' } });
      expect(r3.status).toBe(200);
      expect(await r3.text()).toContain('b'.repeat(100));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses an upgrade nobody handles and stops listening when disposed', async () => {
    const { base } = await startHttp();
    const { hostname, port } = new URL(base);
    const status = await new Promise((resolve, reject) => {
      const req = request({ hostname, port, path: '/ws/nothing', headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
      req.on('response', (res) => resolve(res.statusCode));
      req.on('upgrade', () => reject(new Error('upgraded')));
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(404);
    for (const fiber of running.splice(0)) await fiber.dispose();
    await expect(fetch(`${base}/`)).rejects.toThrow();
  });

  it('parses IPv6, IPv4, and domain redirect hosts safely without breaking brackets', () => {
    expect(parseRedirectHost('[::1]:8080')).toBe('[::1]');
    expect(parseRedirectHost('[2001:db8::1]')).toBe('[2001:db8::1]');
    expect(parseRedirectHost('127.0.0.1:8080')).toBe('127.0.0.1');
    expect(parseRedirectHost('panel.example.com:80')).toBe('panel.example.com');
    expect(parseRedirectHost('bad host\r\nX: 1')).toBe('');
    expect(parseRedirectHost('')).toBe('');
  });

  it('flushes 413 PAYLOAD_TOO_LARGE cleanly in readJson without destroying socket mid-response', async () => {
    const { ctx, base } = await startHttp();
    await ctx.plugin({
      name: 'small-body',
      inject: ['http'],
      apply(ctx) {
        ctx.http.post('/api/small', async ({ req }) => ({ parsed: await readJson(req, 32) }));
      },
    });
    const res = await fetch(`${base}/api/small`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: 'x'.repeat(256) }),
    });
    expect(res.status).toBe(413);
    const json = await res.json();
    expect(json.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('catches async websocket handler rejections and does not leak finish/close listeners on mount pass-through', async () => {
    const { ctx, base } = await startHttp();
    const { WebSocket } = await import('ws');
    let observedFinishListeners = 0;
    await ctx.plugin({
      name: 'hardening',
      inject: ['http'],
      apply(ctx) {
        ctx.http.mount('/api', (_req, _res, next) => next(), { json: false });
        ctx.http.mount('/api', (_req, _res, next) => next(), { json: false });
        ctx.http.mount('/api', (_req, _res, next) => next(), { json: false });
        ctx.http.get('/api/listeners', ({ res }) => {
          observedFinishListeners = res.listenerCount('finish');
          return { ok: true };
        });
        ctx.http.websocket('/ws/fail', async () => {
          throw new Error('async ws boom');
        });
      },
    });

    const res = await fetch(`${base}/api/listeners`);
    expect(res.status).toBe(200);
    expect(observedFinishListeners).toBeLessThanOrEqual(1);

    const wsUrl = base.replace(/^http/, 'ws') + '/ws/fail';
    const closeCode = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl);
      ws.once('close', (code) => resolve(code));
    });
    expect(closeCode).toBe(1011);
  });

  it('defines HTTP client ErrorCodes and logs unexpected errors in handle()', async () => {
    expect(new AppError(ErrorCode.NOT_FOUND, 'missing')).toMatchObject({ code: 'NOT_FOUND', status: 404, retryable: false });
    expect(new AppError(ErrorCode.BAD_REQUEST, 'bad')).toMatchObject({ code: 'BAD_REQUEST', status: 400, retryable: false });
    expect(new AppError(ErrorCode.UNAUTHORIZED, 'noauth')).toMatchObject({ code: 'UNAUTHORIZED', status: 401, retryable: false });
    expect(new AppError(ErrorCode.FORBIDDEN, 'forbid')).toMatchObject({ code: 'FORBIDDEN', status: 403, retryable: false });
    expect(new AppError(ErrorCode.PERMISSION_DENIED, 'deny')).toMatchObject({ code: 'PERMISSION_DENIED', status: 403, retryable: false });

    const { vi } = await import('vitest');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const wrapped = handle(async () => { throw new Error('unexpected crash'); });
      let status = null;
      let payload = null;
      const res = {
        headersSent: false,
        status(code) { status = code; return this; },
        json(body) { payload = body; return this; },
      };
      await wrapped({ method: 'GET', url: '/boom' }, res);
      expect(status).toBe(500);
      expect(payload.error.code).toBe('INTERNAL');
      expect(errSpy).toHaveBeenCalledTimes(1);
    } finally {
      errSpy.mockRestore();
    }
  });
});
