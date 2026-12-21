// `ctx.ui`: the pages and their static files.
//
// The main page is composed, not written by hand: every plugin with a front
// end contributes its directory and its scripts and styles (`page.json`, see
// compose.js) through `ctx.ui.contribute(...)`, and the page is the ui
// plugin's template with those parts in one global order. A plugin that is
// not loaded contributes nothing; its scripts are not on the page.
//
// URLs stay what they always were (/js/…, /css/…, /fonts/…, /vendor/…): each
// plugin serves its client directory at "/", and the directories are tried
// in registration order. Pages are always revalidated; every local script,
// stylesheet and font URL in them is pinned to a content hash (?h=…) and
// cached for a year, so an edited file shows up on the next refresh without
// a restart. Mounted last (order 1000): every API is tried first.

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Service } from 'cordis';
import express from 'express';
import { REPO_ROOT } from '../../lib/paths.js';
import { resolveRelayPageUrl } from '../../lib/roaming-config.js';
import { AppearanceStore } from '../../lib/appearance.js';
import { createAppearanceRouter } from '../../lib/api/appearance.js';
import { composePage, readContribution } from './compose.js';
import { migrateLegacyRelayConfigOutOfRepo } from './relay-config.js';

export const name = 'ui';

const ASSET_REF_RE = /(\b(?:src|href)=")(\/(?:(?:js|css|vendor|fonts)\/[^"?#]+|app-icon\.png))(?:\?[^"#]*)?(")/g;
const HASHED_NAME_RE = /\.[0-9a-f]{10}\.[a-z0-9]+$/;
const IMMUTABLE = 'public, max-age=31536000, immutable';
const PAGE_RE = /^\/(?:[A-Za-z0-9_-]+\.html)?$/;

export const TEMPLATE = fileURLToPath(new URL('./client/index.html', import.meta.url));
export const OWN_CONTRIBUTION = fileURLToPath(new URL('./client/page.json', import.meta.url));
const DYNAMIC_ASSET_PATHS = new Set(['/js/relay-config.js']);

function toPath(file) {
  return file instanceof URL || String(file).startsWith('file:') ? fileURLToPath(file) : resolve(String(file));
}

export default class UiService extends Service {
  static inject = ['launch', 'http'];

  constructor(ctx) {
    super(ctx, 'ui');
    this._seq = 0;
    /** { dir, seq, handler } — tried in order */
    this.roots = [];
    /** { slot, order, seq, ...kind | render } */
    this.parts = [];
    /** absolute path → { mtimeMs, size, hash } */
    this.hashes = new Map();
    /** decoded urlPath → { file, root } */
    this._located = new Map();

    const launch = ctx.launch;
    if (!launch.managedRuntime) {
      try {
        const result = migrateLegacyRelayConfigOutOfRepo({
          repoRoot: REPO_ROOT,
          configDir: launch.configDir,
          settingsPath: launch.settingsPath || null,
          managedRuntime: false,
        });
        if (result.migrated || result.removedFiles.length > 0) {
          ctx.logger.info('migrated legacy relay-config.js out of repo into %s', launch.configDir);
        }
      } catch (error) {
        ctx.logger.warn('could not migrate legacy relay-config.js: %s', error.message);
      }
    }
    // Always serve relay-config.js dynamically from user configDir / settings.json
    // so settings changes apply immediately without restarting and personal URLs
    // never touch the repository tree.
    ctx.http.get('/js/relay-config.js', ({ res }) => {
      const relayPage = resolveRelayPageUrl({
        configDir: launch.configDir,
        settingsPath: launch.settingsPath || null,
        managedRuntime: Boolean(launch.managedRuntime),
      });
      res.type('application/javascript')
        .set('Cache-Control', 'no-store')
        .send(`window.PANEL_RELAY_PAGE = ${JSON.stringify(relayPage)};\n`);
    });

    this.contribute(OWN_CONTRIBUTION);
    this.appearance = new AppearanceStore(launch?.configDir || null);
    this.appearance.ready().catch((error) => {
      ctx.logger?.warn?.('could not load appearance config: %s', error.message);
    });
    ctx.http.mount('/api/appearance', createAppearanceRouter(this.appearance), { json: false });
    // The plugins this panel runs, rendered with each page, so the page calls
    // only the APIs that are there (PanelSlots.hasPlugin, slots.js).
    this.part('head', 0, () => {
      const loader = ctx.get('loader');
      const active = loader ? loader.activeIds() : [];
      return `<script>window.PANEL_PLUGINS = ${JSON.stringify(active).replace(/</g, '\\u003c')};</script>`;
    });

    const router = express.Router();
    router.get(PAGE_RE, (req, res, next) => {
      this._sendPage(req, res, next).catch(next);
    });
    router.use((req, res, next) => {
      this._sendStatic(req, res, next).catch(next);
    });
    ctx.http.mount('/', router, { json: false, order: 1000 });
  }

  /** Adds a plugin's page.json: its served directories and its page parts. */
  contribute(file) {
    const contribution = readContribution(toPath(file));
    return this.ctx.effect(() => {
      const removers = [
        ...contribution.serve.map((dir) => this._add(this.roots, { dir, handler: this._staticFor(dir) })),
        ...contribution.parts.map((part) => this._add(this.parts, { ...part })),
      ];
      return () => removers.forEach((remove) => remove());
    }, `ui.contribute(${basename(resolve(contribution.file, '..', '..'))})`);
  }

  /** Adds one part computed at render time, e.g. the import map. */
  part(slot, order, render) {
    const item = { slot, order, render: typeof render === 'function' ? render : () => render };
    return this.ctx.effect(() => this._add(this.parts, item), `ui.part(${slot}, ${order})`);
  }

  /** Serves one more directory at "/". */
  serve(dir) {
    const path = toPath(dir);
    return this.ctx.effect(() => this._add(this.roots, { dir: path, handler: this._staticFor(path) }), 'ui.serve()');
  }

  /** The composed main page, before content hashes are applied. */
  async composeIndex() {
    return composePage(await readFile(TEMPLATE, 'utf8'), this.parts);
  }

  /** A page with every local asset URL pinned to its current content hash. */
  async renderPage(name) {
    let html;
    if (name === 'index.html') {
      html = await this.composeIndex();
    } else {
      const urlPath = `/${name}`;
      let file = await this._locate(urlPath);
      if (!file) return null;
      try {
        html = await readFile(file, 'utf8');
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
        this._invalidateUrlPath(urlPath, file);
        file = await this._locate(urlPath, { bypassCache: true });
        if (!file) return null;
        html = await readFile(file, 'utf8');
      }
    }
    const refs = [...new Set([...html.matchAll(ASSET_REF_RE)].map((match) => match[2]))]
      .filter((ref) => !DYNAMIC_ASSET_PATHS.has(ref));
    const hashes = new Map(await Promise.all(refs.map(async (ref) => [ref, await this._hashOf(ref)])));
    return html.replace(ASSET_REF_RE, (whole, before, path, after) => {
      if (DYNAMIC_ASSET_PATHS.has(path)) return whole;
      const hash = hashes.get(path);
      if (!hash || HASHED_NAME_RE.test(path)) return whole;
      return `${before}${path}?h=${hash}${after}`;
    });
  }

  _add(list, item) {
    item.seq = ++this._seq;
    list.push(item);
    if (list === this.roots) this._located.clear();
    return () => {
      const index = list.indexOf(item);
      if (index >= 0) list.splice(index, 1);
      if (list === this.roots) this._located.clear();
    };
  }

  _setCacheHeaders(res, filePath, fileStat) {
    if (HASHED_NAME_RE.test(filePath)) {
      res.setHeader('Cache-Control', IMMUTABLE);
      return;
    }
    const qh = res.req?.query?.h;
    if (typeof qh === 'string') {
      const cached = this.hashes.get(filePath);
      const matches = Boolean(
        cached
        && cached.hash === qh
        && (!fileStat || (cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size)),
      );
      res.setHeader('Cache-Control', matches ? IMMUTABLE : 'no-cache');
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
  }

  _staticFor(dir) {
    return express.static(dir, {
      etag: true,
      lastModified: true,
      maxAge: 0,
      setHeaders: (res, filePath, fileStat) => this._setCacheHeaders(res, filePath, fileStat),
    });
  }

  _decodeUrlPath(urlPath) {
    let decoded;
    try {
      decoded = decodeURIComponent(urlPath);
    } catch {
      return null;
    }
    if (decoded.includes('\0') || decoded.split('/').some((part) => part.startsWith('.') && part !== '')) return null;
    return decoded;
  }

  _invalidateUrlPath(urlPath, file = null) {
    const decoded = this._decodeUrlPath(urlPath);
    if (decoded) this._located.delete(decoded);
    if (file) this.hashes.delete(file);
  }

  /** The first served `{ file, root }` a URL path names, cached until roots mutate or ENOENT. */
  async _locateEntry(urlPath, { bypassCache = false } = {}) {
    const decoded = this._decodeUrlPath(urlPath);
    if (!decoded) return null;
    if (!bypassCache) {
      const cached = this._located.get(decoded);
      if (cached && this.roots.includes(cached.root)) return cached;
      if (cached) this._located.delete(decoded);
    }
    for (const root of [...this.roots]) {
      const file = resolve(root.dir, `.${decoded}`);
      if (file !== root.dir && !file.startsWith(root.dir + sep)) continue;
      try {
        if ((await stat(file)).isFile()) {
          const entry = { file, root };
          this._located.set(decoded, entry);
          return entry;
        }
      } catch {
        // Not in this root.
      }
    }
    return null;
  }

  /** The first served file a URL path names, or null. */
  async _locate(urlPath, options) {
    const entry = await this._locateEntry(urlPath, options);
    return entry ? entry.file : null;
  }

  async _hashFile(file) {
    const info = await stat(file);
    if (!info.isFile()) return null;
    const cached = this.hashes.get(file);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.hash;
    const hash = createHash('sha256').update(await readFile(file)).digest('hex').slice(0, 12);
    this.hashes.set(file, { mtimeMs: info.mtimeMs, size: info.size, hash });
    return hash;
  }

  async _hashOf(urlPath) {
    const entry = await this._locateEntry(urlPath);
    if (!entry) return null;
    try {
      const hash = await this._hashFile(entry.file);
      if (hash) return hash;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    this._invalidateUrlPath(urlPath, entry.file);
    const retry = await this._locateEntry(urlPath, { bypassCache: true });
    if (!retry) return null;
    try {
      return await this._hashFile(retry.file);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async _sendPage(req, res, next) {
    const name = req.path === '/' ? 'index.html' : req.path.slice(1);
    const html = await this.renderPage(name);
    if (html === null) return next();
    res.set('Cache-Control', 'no-cache');
    // res.send adds an ETag and answers 304 when the page is unchanged.
    res.type('html').send(html);
    return undefined;
  }

  _scanRoots(req, res, next) {
    const roots = [...this.roots];
    let index = 0;
    const tryNext = (error) => {
      if (error) return next(error);
      const root = roots[index++];
      if (!root) return next();
      return root.handler(req, res, tryNext);
    };
    tryNext();
  }

  async _sendStatic(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const decoded = this._decodeUrlPath(req.path);
    if (!decoded) return next();
    // Ensure hash cache is current before express.static runs setHeaders synchronously for ?h= requests.
    if (typeof req.query?.h === 'string') {
      await this._hashOf(req.path);
    }
    const cached = this._located.get(decoded);
    if (cached && this.roots.includes(cached.root)) {
      cached.root.handler(req, res, (error) => {
        if (error) return next(error);
        this._located.delete(decoded);
        this.hashes.delete(cached.file);
        return this._scanRoots(req, res, next);
      });
      return undefined;
    }
    this._scanRoots(req, res, next);
    return undefined;
  }
}
