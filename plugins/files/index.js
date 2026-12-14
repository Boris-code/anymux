// Files on this machine: browse and preview (/api/files), and `ctx.fileAccess`,
// the roots every file route is confined to and the guard that checks a path
// against them. The plugins that act on files (git, sqlite, notebook, open)
// use that guard; uploads are their own plugin.
//
// The roots are the home directories and /tmp; on Windows the MSYS2 homes,
// since panes run MSYS2 shells and report MSYS paths.

import { homedir } from 'node:os';
import { IS_WINDOWS, msysHomeRoots } from '../../lib/msys.js';
import { createFilesRouter, createPathGuard } from '../../lib/api/files.js';
import {
  createHtmlPreviewApiRouter,
  createHtmlPreviewStore,
  createHtmlPreviewViewerRouter,
} from '../../lib/api/html-preview.js';

export const name = 'files';

export const inject = ['http'];

/** @param {{ roots?: string[] }} [config] */
export function apply(ctx, config) {
  // The upload directory moved to its own plugin; ignoring the old key silently
  // would put uploads somewhere other than where the patch says.
  if (config?.uploadDir !== undefined) {
    ctx.logger.warn('"uploadDir" is no longer read here: set it as the upload plugin\'s "dir" (- id: upload, config: { dir: ... })');
  }
  const roots = config?.roots ??(IS_WINDOWS ? [...msysHomeRoots(), '/tmp'] : [homedir(), '/tmp']);
  ctx.http.mount('/api/files', createFilesRouter(roots), { json: { limit: '3mb' } });
  if (!ctx.get?.('launch')?.nodeOnly) {
    const htmlPreviewStore = createHtmlPreviewStore();
    const getRemoteContext = () => {
      const registry = ctx.get?.('serverRegistry');
      const links = ctx.get?.('hubLinks');
      return registry && links ? { registry, links } : null;
    };
    ctx.http.mount('/api/preview-sites', createHtmlPreviewApiRouter({
      store: htmlPreviewStore,
      allowedRoots: roots,
      getRemoteContext,
    }));
    ctx.http.mount('/p', createHtmlPreviewViewerRouter({
      store: htmlPreviewStore,
      allowedRoots: roots,
      getRemoteContext,
    }), { json: false });
    ctx.effect?.(() => {
      const timer = setInterval(() => { htmlPreviewStore.sweep(); }, 5 * 60 * 1000);
      timer.unref?.();
      return () => clearInterval(timer);
    }, 'files.htmlPreviewSweep');
  }
  ctx.provide('fileAccess', Object.freeze({ roots: Object.freeze([...roots]), pathGuard: createPathGuard(roots) }));
  // The front end, where there are pages at all.
  ctx.inject(['ui'], (ctx) => ctx.ui.contribute(new URL('./client/page.json', import.meta.url)));
}
