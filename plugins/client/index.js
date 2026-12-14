// `ctx.client`: the browser side of the Cordis kernel.
//
// The pages load the same kernel as the server. Which client plugins a page
// runs is decided here, not in the page: a server plugin that has a client
// part registers it with `ctx.client.entry(url)`, and the boot script loads
// whatever /client/manifest.json lists. Disposing the server plugin removes
// its entry.
//
// No bundler: the page carries an import map that pins every module URL to a
// hash of its content (`?h=…`), so modules are cached for a year and a changed
// file is a new URL. When the `ui` page composer is present, the import map
// and the boot script are part of every composed page.

import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Service } from 'cordis';
import { ROOT } from '../../kernel/profile.js';
import { HttpError } from '../http/index.js';

export const name = 'client';

const IMMUTABLE = 'public, max-age=31536000, immutable';
const WALK_TTL_MS = 2_000;
const MODULE_RE = /\.m?js$/;
const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** Bare specifiers client code may import, and the file each one is. */
const BARE = {
  cordis: '/client/vendor/cordis/index.js',
  cosmokit: '/client/vendor/cosmokit/index.mjs',
  '@cordisjs/plugin-timer': '/client/vendor/plugin-timer/index.js',
  '@anymux/client': '/client/lib/index.js',
  // The name before the rename; plugins written then still import it.
  '@twp/client': '/client/lib/index.js',
};

/** Services every page gets before any plugin entry. */
const CORE_ENTRIES = ['/client/core/api.js'];

const BOOT = '/client/boot.js';

function shortHash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 10);
}

function stripWeak(tag) {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

/** RFC 9110 §13.1.2 weak comparison over comma-separated If-None-Match values. */
export function etagMatches(header, etag) {
  if (!header || typeof header !== 'string') return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  const target = stripWeak(etag);
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i <= trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '"' && trimmed[i - 1] !== '\\') {
      inQuotes = !inQuotes;
    } else if ((ch === ',' || i === trimmed.length) && !inQuotes) {
      const candidate = trimmed.slice(start, i).trim();
      if (candidate && stripWeak(candidate) === target) return true;
      start = i + 1;
    }
  }
  return false;
}

async function walk(dir, prefix = '') {
  let items;
  try {
    items = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const item of items) {
    if (item.name.startsWith('.')) continue;
    if (item.isDirectory()) files.push(...await walk(join(dir, item.name), `${prefix}${item.name}/`));
    else if (item.isFile()) files.push(prefix + item.name);
  }
  return files;
}

export default class ClientService extends Service {
  static inject = ['http'];

  constructor(ctx) {
    super(ctx, 'client');
    /** url prefix → { dir, refs } */
    this.roots = new Map();
    /** { url, config } in registration order */
    this.entries = [];
    /** absolute path → { mtimeMs, size, hash } */
    this.hashes = new Map();
    /** root dir → { files, at } short-TTL walk cache */
    this._walkCache = new Map();

    // The kernel first: /client/vendor/… must not fall into the /client/ root.
    this._addRoot('/client/vendor/cordis/', join(ROOT, 'vendor', 'cordis', 'lib'));
    this._addRoot('/client/vendor/cosmokit/', join(ROOT, 'vendor', 'cosmokit', 'lib'));
    this._addRoot('/client/vendor/plugin-timer/', join(ROOT, 'vendor', 'plugin-timer', 'lib'));
    this._addRoot('/client/', join(ROOT, 'client'));

    // Public: it names modules that are public anyway, and the pages boot
    // before anyone has logged in.
    ctx.http.get('/client/manifest.json', () => this.manifest());
    for (const pattern of ['/client/*', '/@plugin/*']) {
      ctx.http.get(pattern, ({ req, res, url }) => this._sendFile(req, res, url));
    }

    // Composed pages carry the import map, inline manifest, modulepreload links, and boot script.
    ctx.inject(['ui'], (ctx) => {
      ctx.ui.part('head', 1, async () => {
        const importMap = await this.importMap();
        const manifest = this.manifest();
        const bootHref = importMap.imports[BOOT] || await this.hashedUrl(BOOT);
        const preloadSet = new Set();
        const addPreload = (href) => {
          if (href) preloadSet.add(href);
        };
        addPreload(bootHref);
        for (const specifier of ['cordis', 'cosmokit', '@cordisjs/plugin-timer']) {
          addPreload(importMap.imports[specifier]);
        }
        for (const entry of manifest.entries) {
          addPreload(importMap.imports[entry.url] || entry.url);
          const slash = entry.url.lastIndexOf('/');
          if (slash > 0) {
            const prefix = entry.url.slice(0, slash + 1);
            for (const rel of ['seam-window-session.js', 'stage-view.js']) {
              addPreload(importMap.imports[prefix + rel]);
            }
          }
        }
        const preloads = [...preloadSet].map((href) => `<link rel="modulepreload" href="${String(href).replace(/"/g, '&quot;')}">`).join('');
        return `<script type="importmap">${JSON.stringify(importMap).replace(/</g, '\\u003c')}</script>`
          + `<script>window.__ANYMUX_CLIENT_MANIFEST__=${JSON.stringify(manifest).replace(/</g, '\\u003c')};</script>`
          + preloads;
      });
      ctx.ui.part('body', 1000, async () => `<script type="module" src="${await this.hashedUrl(BOOT)}"></script>`);
    });
  }

  /**
   * Adds a client plugin for the calling server plugin. `file` is the module's
   * location on disk (usually `new URL('./client/index.js', import.meta.url)`);
   * its directory is served, so relative imports inside it work. The entry and
   * the directory go away with the calling plugin.
   */
  entry(file, config) {
    const path = file instanceof URL || String(file).startsWith('file:') ? fileURLToPath(file) : resolve(String(file));
    const dir = dirname(path);
    const prefix = `/@plugin/${shortHash(dir)}/`;
    const record = { url: prefix + basename(path), config: config ?? null };
    return this.ctx.effect(() => {
      this._addRoot(prefix, dir);
      this.entries.push(record);
      return () => {
        const index = this.entries.indexOf(record);
        if (index >= 0) this.entries.splice(index, 1);
        this._removeRoot(prefix);
      };
    }, `client.entry(${basename(dirname(dir))})`);
  }

  /** What a page loads: the core services, then each plugin entry. */
  manifest() {
    return { entries: [...CORE_ENTRIES.map((url) => ({ url, config: null })), ...this.entries] };
  }

  /** Maps each bare specifier and every module URL to its content-hashed URL. */
  async importMap() {
    const imports = {};
    const bareEntries = await Promise.all(
      Object.entries(BARE).map(async ([specifier, url]) => [specifier, url, await this._hashOf(url)]),
    );
    for (const [specifier, url, hash] of bareEntries) {
      if (hash) imports[specifier] = `${url}?h=${hash}`;
    }
    const rootSnapshots = [...this.roots.entries()];
    const walkedByRoot = await Promise.all(
      rootSnapshots.map(async ([prefix, root]) => ({
        prefix,
        dir: root.dir,
        files: await this._walkRoot(root.dir),
      })),
    );
    const moduleEntries = await Promise.all(
      walkedByRoot.flatMap(({ prefix, dir, files }) => files.map(async (file) => {
        const url = prefix + file;
        const hash = await this._hashOf(url);
        if (!hash) this._walkCache.delete(dir);
        return [url, hash];
      })),
    );
    for (const [url, hash] of moduleEntries) {
      if (hash) imports[url] = `${url}?h=${hash}`;
    }
    return { imports };
  }

  async _walkRoot(dir) {
    const now = Date.now();
    const cached = this._walkCache.get(dir);
    if (cached && now - cached.at < WALK_TTL_MS) return cached.files;
    const files = (await walk(dir)).filter((file) => MODULE_RE.test(file));
    this._walkCache.set(dir, { files, at: now });
    return files;
  }

  async hashedUrl(url) {
    const hash = await this._hashOf(url);
    return hash ? `${url}?h=${hash}` : url;
  }

  _addRoot(prefix, dir) {
    const root = this.roots.get(prefix);
    if (root) root.refs += 1;
    else this.roots.set(prefix, { dir, refs: 1 });
    this._walkCache.clear();
  }

  _removeRoot(prefix) {
    const root = this.roots.get(prefix);
    if (!root) return;
    root.refs -= 1;
    if (root.refs <= 0) this.roots.delete(prefix);
    this._walkCache.clear();
  }

  /** The file a URL path names, if it lies inside a served root. */
  _locate(pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (decoded.includes('\0')) return null;
    for (const [prefix, root] of this.roots) {
      if (!decoded.startsWith(prefix)) continue;
      const rest = decoded.slice(prefix.length);
      if (!rest || rest.split('/').some((part) => part.startsWith('.'))) return null;
      const file = resolve(root.dir, rest);
      if (file !== root.dir && !file.startsWith(root.dir + sep)) return null;
      return file;
    }
    return null;
  }

  async _hashOf(url) {
    const file = this._locate(url);
    if (!file) return null;
    let info;
    try {
      info = await stat(file);
    } catch {
      return null;
    }
    if (!info.isFile()) return null;
    const cached = this.hashes.get(file);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.hash;
    const hash = createHash('sha256').update(await readFile(file)).digest('hex').slice(0, 12);
    this.hashes.set(file, { mtimeMs: info.mtimeMs, size: info.size, hash });
    return hash;
  }

  async _sendFile(req, res, url) {
    const file = this._locate(url.pathname);
    const hash = file && await this._hashOf(url.pathname);
    if (!hash) throw new HttpError(404, 'NOT_FOUND', 'Not found');
    const etag = `"${hash}"`;
    res.setHeader('Cache-Control', url.searchParams.get('h') === hash ? IMMUTABLE : 'no-cache');
    res.setHeader('ETag', etag);
    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304);
      res.end();
      return;
    }
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': body.length,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
}
