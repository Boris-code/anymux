// `ctx.http`: the HTTP(S) server, its routes and its upgrades.
//
// Every registration — route, mounted router, middleware, upgrade handler — is
// an effect of the plugin that made it: when that plugin is disposed, its
// paths answer 404 again. No plugin cleans up after itself here.
//
// Requests go through Express so ported routers keep their semantics
// (req.params, res.json, multer, streaming). The pipeline:
//
//   middlewares with order < 0    raw streams: byte counting, the /n/ relay
//   compression                   pages, scripts and JSON
//   middlewares with order >= 0   e.g. the /api login guard
//   routes and mounts             in registration order, exact paths first
//   404
//
// Upgrades run their hooks in the same order (a hook may handle the socket),
// then the upgrade routes.

import { readFileSync } from 'node:fs';
import { chmod, mkdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { Service } from 'cordis';
import compression from 'compression';
import express from 'express';
import { WebSocketServer } from 'ws';
import { replaceFile } from '../../lib/atomic-file.js';
import { SOCKET_DEFLATE } from '../../lib/terminal/protocol.js';
import { isPrivateServer } from '../../lib/tmux-server.js';
import { compilePath, HttpError, matchPath, readJson, sendError, sendJson } from './router.js';

export { HttpError, readJson, sendJson } from './router.js';

export const name = 'http';

/** The WebSocket an upgrade became; diagnostics reads its buffered bytes. */
export const UPGRADED_SOCKET = Symbol.for('anymux.upgradedSocket');


const JSON_LIMIT = '100kb';
const STATIC_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const STATIC_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const STATIC_COMPRESS_THRESHOLD = 1024;
const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const STATIC_ASSET_PREFIX_RE = /^\/(?:js|css|vendor|fonts)\//;
const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|svg|map|json)$/i;

/**
 * Checks a raw request URL pathname for malformed percent-encoding or dot-segment traversal.
 * Returns `'malformed'`, `'traversal'`, or `null`.
 */
function inspectRequestPath(rawUrl) {
  const urlStr = String(rawUrl || '/');
  const qIdx = urlStr.indexOf('?');
  const rawPath = qIdx === -1 ? urlStr : urlStr.slice(0, qIdx);
  if (/(^|\/)\.\.(\/|$)/.test(rawPath)) return 'traversal';
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return 'malformed';
  }
  const normalized = decoded.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (/(^|\/)\.\.(\/|$)/.test(normalized)) return 'traversal';
  return null;
}

function isStaticAssetPath(pathname) {
  if (!pathname || pathname.startsWith('/api/') || pathname.startsWith('/n/') || pathname.startsWith('/s/') || pathname.startsWith('/p/')) {
    return false;
  }
  return STATIC_ASSET_PREFIX_RE.test(pathname) || STATIC_ASSET_EXT_RE.test(pathname);
}

function pickAcceptedEncoding(header) {
  if (typeof header !== 'string' || !header) return null;
  const lower = header.toLowerCase();
  const allows = (enc) => {
    const match = new RegExp(`(?:^|[,\\s])${enc}(?:\\s*;\\s*q=([0-9.]+))?(?:\\s*,|$)`).exec(lower);
    if (!match) return false;
    return match[1] === undefined || Number(match[1]) > 0;
  };
  if (allows('br')) return 'br';
  if (allows('gzip')) return 'gzip';
  return null;
}

function appendVary(res, value) {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', value);
    return;
  }
  const list = String(existing).split(',').map((s) => s.trim().toLowerCase());
  if (!list.includes(value.toLowerCase())) {
    res.setHeader('Vary', `${existing}, ${value}`);
  }
}

class CompressedAssetCache {
  constructor(maxBytes = STATIC_CACHE_MAX_BYTES) {
    this.maxBytes = maxBytes;
    this.totalBytes = 0;
    this.entries = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key, body) {
    const bytes = body.length;
    if (bytes > this.maxBytes || bytes > STATIC_CACHE_MAX_ENTRY_BYTES) return;
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes -= prev.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { body, bytes });
    this.totalBytes += bytes;
    while (this.totalBytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest ? oldest.bytes : 0;
    }
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

function remove(list, item) {
  const index = list.indexOf(item);
  if (index >= 0) list.splice(index, 1);
}

function byOrder(a, b) {
  return a.order - b.order || a.seq - b.seq;
}

/** Lower order first; within an order, exact routes before wildcards, then registration order. */
function byPrecedence(a, b) {
  return (a.order ?? 0) - (b.order ?? 0) || Number(a.wildcard) - Number(b.wildcard) || a.seq - b.seq;
}

/**
 * @typedef {object} HttpConfig
 * @property {string} [host] default: the launch settings' host
 * @property {number} [port] default: the launch settings' port; 0 picks a free port
 * @property {number | null} [localPort] optional uncompressed 127.0.0.1 plain-HTTP port (only with TLS)
 * @property {string | null} [localEndpointPath] override path for local-endpoint.json discovery file
 * @property {{ cert: string, key: string } | null} [tls] default: the launch settings'
 * @property {number | null} [httpPort] plain-HTTP port that redirects to HTTPS (only with TLS)
 * @property {boolean} [compression] default true
 */

export default class HttpService extends Service {
  static inject = ['launch'];

  /** @param {HttpConfig} [config] */
  constructor(ctx, config) {
    super(ctx, 'http');
    const launch = ctx.launch;
    const explicitPortZero = config?.port === 0 && config?.localPort === undefined;
    this.config = {
      host: config?.host ?? launch.host,
      port: config?.port ?? launch.port,
      localPort: config?.localPort !== undefined ? config.localPort : (explicitPortZero ? null : (launch.localPort ?? null)),
      localEndpointPath: config?.localEndpointPath ?? null,
      tls: config?.tls !== undefined ? config.tls : launch.tls,
      httpPort: config?.httpPort !== undefined ? config.httpPort : launch.httpPort,
      compression: config?.compression ?? true,
    };
    this._seq = 0;
    this.routes = [];
    this.middlewares = [];
    this.upgrades = [];
    this.upgradeHooks = [];
    this.port = null;
    this.localPort = null;
    this.localUrl = null;
    this.localServer = null;
    this.localWss = null;
    this.redirectServer = null;
    this._wroteLocalEndpoint = false;
    this._staticCache = new CompressedAssetCache();

    const app = express();
    app.disable('x-powered-by');
    app.use((req, res, next) => {
      const issue = inspectRequestPath(req.url);
      if (issue === 'malformed') {
        sendError(res, new HttpError(400, 'BAD_REQUEST', 'Invalid path'));
        return;
      }
      if (issue === 'traversal') {
        sendError(res, new HttpError(404, 'NOT_FOUND', 'Not found'));
        return;
      }
      next();
    });
    app.use((req, res, next) => this._runMiddlewares(req, res, next, (mw) => mw.order < 0));
    if (this.config.compression) {
      app.use((req, res, next) => this._staticCompressionCache(req, res, next));
      app.use(compression({
        threshold: STATIC_COMPRESS_THRESHOLD,
        brotli: { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } },
        // Raw files are streamed with byte ranges (video), uploads stream in,
        // and the local loopback HTTP listener skips compression to cut latency.
        filter: (req, res) => !req._staticCompressionHandled
          && (!this.localServer || req.socket?.server !== this.localServer)
          && !req.path.startsWith('/api/files/raw')
          && !req.path.startsWith('/api/git/raw')
          && !req.path.startsWith('/api/upload')
          && !req.path.startsWith('/api/appearance/wallpapers/')
          && !req.path.startsWith('/p/')
          && compression.filter(req, res),
      }));
    }
    app.use((req, res, next) => this._runMiddlewares(req, res, next, (mw) => mw.order >= 0));
    app.use((req, res, next) => this._dispatch(req, res, next));
    app.use((req, res) => sendError(res, new HttpError(404, 'NOT_FOUND', 'Not found')));
    // eslint-disable-next-line no-unused-vars
    app.use((error, req, res, next) => this._fail(res, error));
    this.app = app;

    this.server = this.config.tls
      ? createSecureServer({ cert: readFileSync(this.config.tls.cert), key: readFileSync(this.config.tls.key) }, app)
      : createServer(app);
    this.server.on('upgrade', (req, socket, head) => this._upgrade(req, socket, head, { local: false }));

    // One WebSocket server for every socket path, as before.
    this.wss = new WebSocketServer({
      noServer: true,
      // A terminal frame is keystrokes or a paste; nothing legitimate is larger.
      maxPayload: 1024 * 1024,
      // Keystroke echoes go out uncompressed because each output frame says so
      // (outputFrameOptions); the threshold alone does not do it.
      perMessageDeflate: SOCKET_DEFLATE,
    });

    if (this.config.tls && this.config.localPort !== null && !launch.nodeOnly) {
      this.localServer = createServer(app);
      this.localWss = new WebSocketServer({
        noServer: true,
        maxPayload: 1024 * 1024,
        perMessageDeflate: false,
      });
      this.localServer.on('upgrade', (req, socket, head) => this._upgrade(req, socket, head, { local: true }));
    }
  }

  _localEndpointFile() {
    if (this.config.localEndpointPath) return this.config.localEndpointPath;
    if (!isPrivateServer() && this.config.port !== 0 && this.ctx.launch.configDir) {
      return join(this.ctx.launch.configDir, 'local-endpoint.json');
    }
    return null;
  }

  async _syncLocalEndpointFile() {
    const targetPath = this._localEndpointFile();
    if (!targetPath) return;
    if (!this.localServer || !this.localPort || !this.localUrl) {
      await unlink(targetPath).catch(() => {});
      return;
    }
    await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
    const tempPath = `${targetPath}.${process.pid}.tmp`;
    const payload = JSON.stringify({
      url: this.localUrl,
      host: '127.0.0.1',
      port: this.localPort,
      externalProtocol: this.config.tls ? 'https' : 'http',
      externalPort: this.port,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    }, null, 2) + '\n';
    await writeFile(tempPath, payload, { mode: 0o600 });
    await chmod(tempPath, 0o600).catch(() => {});
    await replaceFile(tempPath, targetPath);
    this._wroteLocalEndpoint = true;
  }

  async _cleanupLocalEndpointFile() {
    if (!this._wroteLocalEndpoint) return;
    this._wroteLocalEndpoint = false;
    const targetPath = this._localEndpointFile();
    if (targetPath) await unlink(targetPath).catch(() => {});
  }

  async [Service.init]() {
    const { host, port, tls, httpPort } = this.config;
    await listen(this.server, port, host);
    this.port = this.server.address().port;
    this.ctx.logger.info('listening on %s://%s:%d', tls ? 'https' : 'http', host, this.port);
    if (this.localServer) {
      try {
        try {
          await listen(this.localServer, this.config.localPort, '127.0.0.1');
        } catch (error) {
          if (error?.code === 'EADDRINUSE' && this.config.localPort > 0) {
            this.ctx.logger.warn('local loopback port %d in use, falling back to ephemeral port', this.config.localPort);
            await listen(this.localServer, 0, '127.0.0.1');
          } else {
            throw error;
          }
        }
        this.localPort = this.localServer.address().port;
        this.localUrl = `http://127.0.0.1:${this.localPort}/`;
        this.ctx.logger.info('local loopback HTTP listening on %s (uncompressed)', this.localUrl);
      } catch (error) {
        this.server.close();
        this.server.closeAllConnections();
        throw error;
      }
    }
    await this._syncLocalEndpointFile().catch((error) => {
      this.ctx.logger.warn('failed to update local-endpoint.json: %s', error?.message || error);
    });
    if (tls && httpPort !== null && httpPort !== undefined) this._startRedirect(httpPort);
    return () => Promise.all([
      new Promise((resolve) => {
        for (const client of this.wss.clients) client.close(1001, 'Server shutting down');
        this.wss.close();
        this.server.close(() => resolve());
        this.server.closeAllConnections();
      }),
      this.redirectServer ? new Promise((resolve) => {
        const redirect = this.redirectServer;
        this.redirectServer = null;
        if (!redirect.listening) {
          try { redirect.close(); } catch { /* not listening */ }
          resolve();
          return;
        }
        redirect.close(() => resolve());
        redirect.closeAllConnections?.();
      }) : Promise.resolve(),
      this.localServer ? new Promise((resolve) => {
        for (const client of this.localWss?.clients || []) client.close(1001, 'Server shutting down');
        this.localWss?.close();
        this.localServer.close(() => resolve());
        this.localServer.closeAllConnections();
      }) : Promise.resolve(),
      this._cleanupLocalEndpointFile(),
    ]);
  }

  /** Reload TLS cert and key on the active HTTPS server without dropping HTTP(S) or tmux. */
  reloadTls(nextTls = this.config.tls) {
    const target = nextTls && nextTls.cert && nextTls.key ? nextTls : this.config.tls;
    if (!target || !target.cert || !target.key || typeof this.server?.setSecureContext !== 'function') return false;
    const cert = readFileSync(target.cert);
    const key = readFileSync(target.key);
    this.server.setSecureContext({ cert, key });
    if (nextTls && nextTls.cert && nextTls.key) {
      this.config = {
        ...this.config,
        tls: { ...(this.config.tls || {}), ...nextTls },
      };
    }
    this.ctx.logger.info('reloaded TLS certificate context from %s', target.cert);
    return true;
  }

  /** Plain HTTP on `httpPort` answers every request with a redirect to HTTPS. */
  _startRedirect(httpPort) {
    const target = this.port;
    const server = createServer((req, res) => {
      const host = parseRedirectHost(req.headers.host);
      if (!host) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      const portSuffix = target === 443 ? '' : `:${target}`;
      const rawUrl = String(req.url || '/').replace(/[\r\n]/g, '');
      const targetPath = '/' + rawUrl.replace(/^\/+/, '');
      res.writeHead(301, { Location: `https://${host}${portSuffix}${targetPath}` });
      res.end();
    });
    server.on('error', (error) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') {
        this.ctx.logger.info('HTTP redirect on port %d skipped (%s)', httpPort, error.code);
      } else {
        this.ctx.logger.warn(error);
      }
    });
    server.listen(httpPort, this.config.host, () => {
      this.ctx.logger.info('HTTP redirect listening on http://%s:%d -> https', this.config.host, httpPort);
    });
    this.redirectServer = server;
  }

  /**
   * Adds a route for the calling plugin. The handler gets
   * `{ req, res, url, params, body }` and either returns a value (sent as
   * JSON; undefined → 204) or answers `res` itself.
   */
  route(method, path, handler, { order = 0 } = {}) {
    const route = { kind: 'route', method: method.toUpperCase(), path, handler, order, ...compilePath(path) };
    return this._register(this.routes, route, byPrecedence, `http.route(${route.method} ${path})`);
  }

  get(path, handler) { return this.route('GET', path, handler); }
  post(path, handler) { return this.route('POST', path, handler); }
  put(path, handler) { return this.route('PUT', path, handler); }
  patch(path, handler) { return this.route('PATCH', path, handler); }
  delete(path, handler) { return this.route('DELETE', path, handler); }

  /**
   * Mounts an Express router (or any `(req, res, next)` handler) at `prefix`,
   * like `app.use(prefix, router)`. JSON bodies are parsed first unless
   * `json: false`; `json: { limit }` raises the limit. A higher `order` is
   * tried later (the static site mounts at `/` with a high order).
   */
  mount(prefix, handler, { json = true, order = 0 } = {}) {
    if (typeof prefix !== 'string' || !prefix.startsWith('/')) throw new Error(`mount prefix must start with "/": ${prefix}`);
    const router = express.Router();
    if (json) router.use(prefix, express.json(json === true ? { limit: JSON_LIMIT } : json));
    router.use(prefix, handler);
    // `:params` work as in app.use(); the prefix matches itself and everything below.
    const scope = compilePath(prefix === '/' ? '/*' : `${prefix.replace(/\/+$/, '')}/*`);
    const mount = { kind: 'mount', prefix, router, scope, wildcard: true, order };
    return this._register(this.routes, mount, byPrecedence, `http.mount(${prefix})`);
  }

  /**
   * Runs before routes. `order < 0` runs before compression and body parsing
   * (raw streams); the default 0 runs after. A middleware is
   * `(req, res, next)`; it may also answer the request or throw an HttpError.
   */
  use(middleware, { order = 0 } = {}) {
    return this._register(this.middlewares, { middleware, order }, byOrder, 'http.use()');
  }

  /** Handles upgrades (WebSocket) for a path: `{ req, socket, head, url, params }`. */
  upgrade(path, handler) {
    const route = { path, handler, ...compilePath(path) };
    return this._register(this.upgrades, route, byPrecedence, `http.upgrade(${path})`);
  }

  /**
   * Accepts WebSockets on a path: `handler({ ws, req, url, params })`.
   * Connections the handler keeps are its own to close when it unloads.
   */
  websocket(path, handler) {
    return this.upgrade(path, ({ req, socket, head, url, params, wss }) => {
      (wss || this.wss).handleUpgrade(req, socket, head, (ws) => {
        req[UPGRADED_SOCKET] = ws;
        Promise.resolve()
          .then(() => handler({ ws, req, url, params }))
          .catch((error) => {
            this.ctx.logger.error(error);
            try {
              if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
                ws.close(1011, 'Internal error');
              }
            } catch { /* already closed */ }
          });
      });
    });
  }

  /**
   * Sees every upgrade before the upgrade routes, in `order`. A hook returns
   * true when it took the socket; it may throw an HttpError to refuse it.
   */
  useUpgrade(hook, { order = 0 } = {}) {
    return this._register(this.upgradeHooks, { hook, order }, byOrder, 'http.useUpgrade()');
  }

  _register(list, item, compare, label) {
    item.seq = ++this._seq;
    return this.ctx.effect(() => {
      list.push(item);
      list.sort(compare);
      return () => remove(list, item);
    }, label);
  }

  _staticCompressionCache(req, res, next) {
    if (req.method !== 'GET' || req.headers.range) return next();
    if (this.localServer && req.socket?.server === this.localServer) return next();
    const pathname = req.path || '/';
    if (!isStaticAssetPath(pathname)) return next();
    const encoding = pickAcceptedEncoding(req.headers['accept-encoding']);
    if (!encoding) return next();

    const origWriteHead = res.writeHead.bind(res);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const cache = this._staticCache;

    let decided = false;
    let passthrough = false;
    let ending = false;
    let hitEntry = null;
    let cacheKey = null;
    let bufferedBytes = 0;
    const chunks = [];

    const restore = () => {
      res.writeHead = origWriteHead;
      res.write = origWrite;
      res.end = origEnd;
    };

    const switchToPassthrough = () => {
      passthrough = true;
      restore();
      for (const part of chunks) origWrite(part);
      chunks.length = 0;
      bufferedBytes = 0;
    };

    const decide = () => {
      if (decided) return;
      decided = true;
      if (res.statusCode !== 200 || res.getHeader('Content-Encoding')) {
        switchToPassthrough();
        return;
      }
      const etag = res.getHeader('ETag');
      const lastModified = res.getHeader('Last-Modified');
      const versionTag = etag ? String(etag) : (lastModified ? String(lastModified) : '');
      if (!versionTag || !compression.filter(req, res)) {
        switchToPassthrough();
        return;
      }
      const declaredLen = Number(res.getHeader('Content-Length'));
      if (Number.isFinite(declaredLen) && (declaredLen < STATIC_COMPRESS_THRESHOLD || declaredLen > STATIC_CACHE_MAX_ENTRY_BYTES)) {
        switchToPassthrough();
        return;
      }
      cacheKey = `${encoding}\0${pathname}\0${versionTag}`;
      hitEntry = cache.get(cacheKey);
    };

    req._staticCompressionHandled = true;

    res.writeHead = (statusCode, statusMessage, headers) => {
      if (ending) return res;
      res.statusCode = statusCode;
      let hdrs = headers;
      if (statusMessage && typeof statusMessage === 'object') {
        hdrs = statusMessage;
      }
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          if (v !== undefined) res.setHeader(k, v);
        }
      }
      decide();
      if (passthrough) {
        return typeof statusMessage === 'string'
          ? origWriteHead(statusCode, statusMessage)
          : origWriteHead(statusCode);
      }
      return res;
    };

    res.write = (chunk, enc, cb) => {
      if (ending) return false;
      decide();
      if (passthrough) return origWrite(chunk, enc, cb);
      const callback = typeof enc === 'function' ? enc : cb;
      if (hitEntry) {
        if (callback) callback();
        return true;
      }
      if (chunk !== undefined && chunk !== null) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8');
        bufferedBytes += buf.length;
        if (bufferedBytes > STATIC_CACHE_MAX_ENTRY_BYTES) {
          switchToPassthrough();
          return origWrite(buf, callback);
        }
        chunks.push(buf);
      }
      if (callback) callback();
      return true;
    };

    res.end = (chunk, enc, cb) => {
      if (ending) return res;
      const callback = typeof chunk === 'function' ? chunk : (typeof enc === 'function' ? enc : cb);
      const dataChunk = typeof chunk === 'function' ? undefined : chunk;
      const dataEnc = typeof enc === 'string' ? enc : 'utf8';

      decide();
      if (passthrough) {
        ending = true;
        return origEnd(chunk, enc, cb);
      }

      ending = true;
      res._staticCompressionEnding = true;
      restore();
      if (hitEntry) {
        res.removeHeader('Content-Length');
        res.setHeader('Content-Encoding', encoding);
        appendVary(res, 'Accept-Encoding');
        res.setHeader('Content-Length', hitEntry.body.length);
        return origEnd(hitEntry.body, callback);
      }

      if (dataChunk !== undefined && dataChunk !== null) {
        const buf = Buffer.isBuffer(dataChunk) ? dataChunk : Buffer.from(dataChunk, dataEnc);
        chunks.push(buf);
        bufferedBytes += buf.length;
      }

      const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bufferedBytes);
      chunks.length = 0;

      if (raw.length < STATIC_COMPRESS_THRESHOLD || raw.length > STATIC_CACHE_MAX_ENTRY_BYTES) {
        return origEnd(raw, callback);
      }

      const compressPromise = encoding === 'br'
        ? brotliCompressAsync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
        : gzipAsync(raw);

      compressPromise.then((compressed) => {
        if (res.writableEnded || res.destroyed) return;
        cache.set(cacheKey, compressed);
        res.removeHeader('Content-Length');
        res.setHeader('Content-Encoding', encoding);
        appendVary(res, 'Accept-Encoding');
        res.setHeader('Content-Length', compressed.length);
        origEnd(compressed, callback);
      }, () => {
        if (res.writableEnded || res.destroyed) return;
        origEnd(raw, callback);
      });
      return res;
    };

    next();
    return undefined;
  }

  _runMiddlewares(req, res, done, select) {
    const queue = this.middlewares.filter(select);
    let index = 0;
    const next = (error) => {
      if (error) return done(error);
      if (res.writableEnded) return undefined;
      const item = queue[index++];
      if (!item) return done();
      try {
        const result = item.middleware(req, res, next);
        if (result && typeof result.then === 'function') result.then(undefined, next);
      } catch (thrown) {
        next(thrown);
      }
      return undefined;
    };
    next();
  }

  async _dispatch(req, res, done) {
    try {
      // req.url, not originalUrl: the /n/local/ relay rewrites it in place.
      const url = new URL(req.url || '/', 'http://localhost');
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      let allowed = false;
      for (const route of [...this.routes]) {
        if (route.kind === 'mount') {
          if (!matchPath(route.scope, url.pathname)) continue;
          const passed = await new Promise((resolve, reject) => {
            const cleanup = () => {
              res.off('finish', onEnd);
              res.off('close', onEnd);
            };
            const onEnd = () => {
              cleanup();
              resolve(false);
            };
            res.once('finish', onEnd);
            res.once('close', onEnd);
            route.router(req, res, (error) => {
              cleanup();
              if (error) reject(error);
              else resolve(true);
            });
          });
          if (!passed || res.headersSent) return;
          continue;
        }
        const params = matchPath(route, url.pathname);
        if (!params) continue;
        if (route.method !== method) {
          allowed = true;
          continue;
        }
        const result = await route.handler({ req, res, url, params, body: () => readJson(req) });
        if (res.headersSent || res.writableEnded || res._staticCompressionEnding) return;
        if (result === undefined) {
          res.writeHead(204);
          res.end();
        } else {
          sendJson(res, 200, result);
        }
        return;
      }
      if (allowed) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
      done();
    } catch (error) {
      this._fail(res, error);
    }
  }

  _fail(res, error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof HttpError) {
      sendError(res, error);
      return;
    }
    // Body-parser and other http-errors carry a client status.
    const status = Number(error?.status || error?.statusCode);
    if (status >= 400 && status < 500 && error?.expose !== false) {
      sendError(res, new HttpError(status, 'BAD_REQUEST', error.message || 'Bad request'));
      return;
    }
    this.ctx.logger.error(error);
    sendError(res, new HttpError(500, 'INTERNAL', 'Internal error'));
  }

  async _upgrade(req, socket, head, { local = false } = {}) {
    const refuse = (status, text) => {
      if (socket.writable) socket.end(`HTTP/1.1 ${status} ${text}\r\n\r\n`);
      socket.destroy();
    };
    const pathIssue = inspectRequestPath(req.url);
    if (pathIssue === 'malformed') {
      refuse(400, 'Bad Request');
      return;
    }
    if (pathIssue === 'traversal') {
      refuse(404, 'Not Found');
      return;
    }
    const targetWss = local && this.localWss ? this.localWss : this.wss;
    try {
      for (const { hook } of [...this.upgradeHooks]) {
        const seen = new URL(req.url || '/', 'http://localhost');
        if (await hook({ req, socket, head, url: seen, wss: targetWss })) return;
        if (socket.destroyed) return;
      }
      // A hook may have rewritten req.url (the /n/local/ relay does).
      const url = new URL(req.url || '/', 'http://localhost');
      for (const route of [...this.upgrades]) {
        const params = matchPath(route, url.pathname);
        if (!params) continue;
        await route.handler({ req, socket, head, url, params, wss: targetWss });
        return;
      }
      refuse(404, 'Not Found');
    } catch (error) {
      if (error instanceof HttpError) {
        refuse(error.status, error.message);
        return;
      }
      this.ctx.logger.error(error);
      refuse(500, 'Internal Server Error');
    }
  }
}

export function parseRedirectHost(rawHost) {
  const value = String(rawHost || '').trim();
  if (!value || /[\r\n\s/@\\]/.test(value)) return '';
  try {
    return new URL(`http://${value}`).hostname;
  } catch {
    return '';
  }
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}
