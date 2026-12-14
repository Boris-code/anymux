import { Router } from 'express';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { requireSameOrigin } from './same-origin.js';
import { parseStatus, runGit } from './git.js';
import { classifyDoc } from '../agent-docs/profiles.js';
import { pathSpace } from '../agent-docs/project.js';

// `anymux open <file|url>` from a pane: asks every browser watching this machine
// to preview the file (or show the page in the browser block). Also runs a
// notebook through Jupyter for the notebook block.
//
// `--dock` (placement 'dock') asks for the side panel instead of a modal: the
// page saves it in the validated source window, without taking focus (see
// files-commands.js). `activate: false` adds the tab behind the
// current one, `replaces` swaps the tab of a draft that moved into the project,
// `fragment` is a Markdown heading to scroll to.

const NOTEBOOK_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_JUPYTER_STDERR_BYTES = 64 * 1024;
const TOKEN_RE = /^[a-z0-9][\w.-]{0,39}$/i;

function fail(res, status, error) {
  res.status(status).json({ success: false, data: null, error });
}

/** The dock fields of an open request, checked; an `error` when one is malformed. */
function dockOptions(body, path) {
  const { placement, activate, replaces, fragment, kind, owner } = body;
  if (placement != null && placement !== 'dock' && placement !== 'modal') return { error: 'invalid_placement' };
  if (activate != null && typeof activate !== 'boolean') return { error: 'invalid_activate' };
  if (kind != null && (typeof kind !== 'string' || !TOKEN_RE.test(kind))) return { error: 'invalid_kind' };
  if (owner != null && (typeof owner !== 'string' || !TOKEN_RE.test(owner))) return { error: 'invalid_owner' };
  if (fragment != null && (typeof fragment !== 'string' || fragment.length > 200 || /[\x00-\x1f\x7f]/.test(fragment))) {
    return { error: 'invalid_fragment' };
  }
  let replaced = null;
  if (replaces != null) {
    if (typeof replaces !== 'string' || replaces.length > 4096 || /[\x00-\x1f]/.test(replaces)) return { error: 'invalid_replaces' };
    // The CLI sends it absolute; a relative path would resolve against the panel's cwd.
    const absolute = pathSpace.toApi(replaces);
    if (!absolute.startsWith('/')) return { error: 'invalid_replaces' };
    replaced = pathSpace.resolve(absolute);
  }
  const profile = classifyDoc(path);
  const options = {};
  if (placement === 'dock') {
    options.placement = 'dock';
    options.activate = activate ?? (profile ? profile.open !== 'background' : true);
  }
  if (replaced && replaced !== path) options.replaces = replaced;
  if (fragment) options.fragment = fragment;
  if (kind || profile) options.kind = kind || profile.kind;
  if (owner || profile) options.owner = owner || profile.owner;
  return { options };
}

export function createOpenRouter({ pathGuard, broadcast, resolveSource, recordDockArrival = null, runGitFn = runGit }) {
  const router = Router();

  // The CLI calls this with the node token from the pairing file, so there is
  // no browser Origin to check.
  router.post('/', async (req, res) => {
    try {
      const body = req.body || {};
      const { path, url, paneId } = body;
      if (paneId != null && (typeof paneId !== 'string' || !/^%\d+$/.test(paneId))) return fail(res, 400, 'invalid_pane');
      if (typeof url === 'string' && url) {
        if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 4096) return fail(res, 400, 'invalid_url');
        broadcast({ type: 'open-url', url, paneId: paneId || null });
        return res.json({ success: true, data: { url }, error: null });
      }
      const target = await pathGuard.resolve(path, paneId);
      if (target.error) return fail(res, target.status, target.error);
      const dock = dockOptions(body, target.linkPath);
      if (dock.error) return fail(res, 400, dock.error);
      if (dock.options.placement === 'dock' && !resolveSource) return fail(res, 503, 'preview_source_unavailable');
      const source = dock.options.placement === 'dock' ? await resolveSource(body) : { paneId: paneId || null };
      let persistence = {};
      if (dock.options.placement === 'dock' && typeof recordDockArrival === 'function') {
        const recorded = await recordDockArrival({ path: target.linkPath, ...source, ...dock.options }).catch(() => null);
        if (recorded) {
          persistence = {
            dockRevision: recorded.revision,
            noticeId: recorded.notice?.id || null,
            serverPersisted: true,
          };
        }
      }
      const eventPayload = { type: 'open-file', path: target.linkPath, ...source, ...dock.options, ...persistence };
      broadcast(eventPayload);
      return res.json({ success: true, data: { path: target.linkPath, ...source, ...dock.options, ...persistence }, error: null });
    } catch (error) {
      return fail(res, error.status || 500, error.message);
    }
  });

  router.post('/changed', async (req, res) => {
    try {
      const body = req.body || {};
      const mode = body.mode === 'edit' ? 'edit' : 'diff';
      if (body.mode != null && body.mode !== 'diff' && body.mode !== 'edit') {
        return fail(res, 400, 'invalid_mode');
      }
      const paneId = body.paneId || body.sourceContext?.paneId || null;
      if (paneId != null && (typeof paneId !== 'string' || !/^%\d+$/.test(paneId))) {
        return fail(res, 400, 'invalid_pane');
      }
      const rawDir = typeof body.repo === 'string' && body.repo.trim()
        ? body.repo.trim()
        : (typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : '');
      if (!rawDir) return fail(res, 400, 'missing_repo_or_cwd');

      const repoResolved = await pathGuard.resolve(rawDir, paneId);
      if (repoResolved.error) return fail(res, repoResolved.status, repoResolved.error);

      const repoRoot = String(await runGitFn(repoResolved.nativePath, ['rev-parse', '--show-toplevel'])).trim();
      if (!repoRoot) return fail(res, 400, 'not_a_git_repo');
      const rawStatus = await runGitFn(repoRoot, ['status', '--porcelain=v1', '-z']);
      const status = parseStatus(rawStatus);
      const changed = (status.files || [])
        .filter((f) => f && f.path && f.index !== 'D' && f.worktree !== 'D')
        .slice(0, 12);

      const source = resolveSource ? await resolveSource(body) : { paneId: paneId || null };
      const opened = [];

      for (let i = 0; i < changed.length; i += 1) {
        const entry = changed[i];
        const fileCheck = await pathGuard.resolve(join(repoRoot, entry.path), paneId);
        if (fileCheck.error) continue;
        const dockOpts = {
          placement: 'dock',
          activate: i === 0,
          ...(mode === 'diff' ? { kind: 'diff' } : {}),
        };
        let persistence = {};
        if (typeof recordDockArrival === 'function') {
          const recorded = await recordDockArrival({ path: fileCheck.linkPath, ...source, ...dockOpts }).catch(() => null);
          if (recorded) {
            persistence = {
              dockRevision: recorded.revision,
              noticeId: recorded.notice?.id || null,
              serverPersisted: true,
            };
          }
        }
        broadcast({ type: 'open-file', path: fileCheck.linkPath, ...source, ...dockOpts, ...persistence });
        opened.push({ path: fileCheck.linkPath, relPath: entry.path, ...dockOpts, ...persistence });
      }

      if (mode === 'diff' && opened.length > 0) {
        const rootCheck = await pathGuard.resolve(repoRoot, paneId);
        const linkRoot = rootCheck.error ? repoRoot : rootCheck.linkPath;
        broadcast({
          type: 'open-git',
          path: linkRoot,
          commit: 'WORKTREE',
          dirtyCount: opened.length,
          ...source,
          activate: false,
        });
      }

      return res.json({
        success: true,
        data: { repoRoot, mode, count: opened.length, opened },
        error: null,
      });
    } catch (error) {
      return fail(res, error.status || 500, error.message);
    }
  });

  return router;
}

export function createNotebookRouter({ pathGuard, run = runJupyter }) {
  const router = Router();
  router.use(requireSameOrigin);

  router.post('/execute', async (req, res) => {
    try {
      const target = await pathGuard.resolve((req.body || {}).path);
      if (target.error) return fail(res, target.status, target.error);
      if (!target.stat.isFile() || !/\.ipynb$/i.test(target.linkPath)) return fail(res, 400, 'not_a_notebook');
      const result = await run(target.nativePath);
      if (!result.ok) return fail(res, result.status || 400, result.error);
      return res.json({ success: true, data: { path: target.linkPath }, error: null });
    } catch (error) {
      return fail(res, 500, error.message);
    }
  });

  return router;
}

export function runJupyter(file) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('jupyter', ['nbconvert', '--to', 'notebook', '--execute', '--inplace', file], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        env: process.env,
      });
    } catch {
      resolve({ ok: false, status: 501, error: 'jupyter_not_installed' });
      return;
    }
    let settled = false;
    let errText = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, NOTEBOOK_TIMEOUT_MS);
    timer.unref?.();
    child.stderr?.on('data', (chunk) => {
      errText += chunk.toString('utf8');
      if (errText.length > MAX_JUPYTER_STDERR_BYTES) {
        errText = errText.slice(-MAX_JUPYTER_STDERR_BYTES);
      }
    });
    child.on('error', (error) => {
      finish({ ok: false, status: error.code === 'ENOENT' ? 501 : 500, error: error.code === 'ENOENT' ? 'jupyter_not_installed' : error.message });
    });
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true });
      else {
        const text = errText.trim().split('\n').slice(-12).join('\n');
        finish({ ok: false, status: 400, error: text || `jupyter exited with ${code}` });
      }
    });
  });
}
