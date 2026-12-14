// `ctx.shares`: rendered previews shared as /s/:id snapshots (lib/share-store.js).
//
// /s/:id is public on purpose — recipients need no login — and only ever reads
// the snapshot store, never the file system. Snapshots inline their images, so
// /api/share takes bodies up to 16 MB (the store enforces its own cap).

import { join } from 'node:path';
import express from 'express';
import { ShareStore } from '../../lib/share-store.js';
import { createShareRouter } from '../../lib/api/share.js';

export const name = 'share';

export const inject = ['launch', 'http', 'timer'];

const SHARE_ID_RE = /^[A-Za-z0-9_-]{16,48}$/;
const SWEEP_MS = 10 * 60 * 1000;

function gone(res) {
  res.status(410).type('html').send(
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="color-scheme" content="dark light"><title>链接已失效</title>'
    + '<style>:root{color-scheme:dark light;--bg:#1a1b26;--surface:#24283b;--border:#3b4261;--text:#c0caf5;--muted:#8892b6;--shadow:0 18px 48px rgba(0,0,0,.34)}'
    + '@media(prefers-color-scheme:light){:root{--bg:#f4f1eb;--surface:#fcfaf6;--border:#d4cbbc;--text:#282522;--muted:#50473e;--shadow:0 12px 32px rgba(15,23,42,.08)}}'
    + '*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;'
    + 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif;'
    + 'background:var(--bg);color:var(--text)}'
    + 'main{width:100%;max-width:360px;padding:28px 24px;border-radius:14px;background:var(--surface);'
    + 'border:1px solid var(--border);box-shadow:var(--shadow);text-align:center}'
    + '.ico{width:40px;height:40px;margin:0 auto 14px;display:grid;place-items:center;border-radius:10px;'
    + 'border:1px solid var(--border);color:var(--muted)}'
    + 'h1{margin:0 0 8px;font-size:17px;font-weight:600;letter-spacing:-.01em}'
    + 'p{margin:0;font-size:13.5px;line-height:1.6;color:var(--muted)}</style></head>'
    + '<body><main><div class="ico" aria-hidden="true">'
    + '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>'
    + '<path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'
    + '<line x1="2" y1="2" x2="22" y2="22"/></svg></div>'
    + '<h1>链接已过期或不存在</h1>'
    + '<p>分享可能已被回收或已超过有效期。</p></main></body></html>',
  );
}

export async function apply(ctx) {
  const store = new ShareStore(join(ctx.launch.configDir, 'shares.json'));
  await store.load();

  ctx.http.mount('/api/share', createShareRouter(store, {
    externalProtocol: ctx.launch.tls ? 'https' : 'http',
    externalPort: () => ctx.http.port || ctx.launch.port,
  }), { json: { limit: '16mb' } });

  const viewer = express.Router();
  viewer.get('/:id', async (req, res) => {
    try {
      const { id } = req.params;
      if (!SHARE_ID_RE.test(id)) return gone(res);
      const snapshot = await store.get(id);
      if (!snapshot) return gone(res);
      res.set('Content-Security-Policy', 'sandbox allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox');
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Referrer-Policy', 'no-referrer');
      res.set('Cache-Control', 'no-store');
      res.type('html').send(snapshot.html);
    } catch {
      res.status(500).type('html').send('<h1>500</h1>');
    }
    return undefined;
  });
  ctx.http.mount('/s', viewer, { json: false });

  ctx.interval(() => {
    store.sweep().catch(() => {});
  }, SWEEP_MS);
  ctx.provide('shares', store);
}
