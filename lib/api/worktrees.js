import { Router } from 'express';
import { basename as nativeBasename, dirname as nativeDirname, join as nativeJoin, posix } from 'node:path';
import { IS_WINDOWS } from '../msys.js';
import { SENSITIVE_PATTERNS, fromNativeInput, pathKey } from './files.js';
import { AppError, ErrorCode, handle } from '../servers/errors.js';
import { requireSameOrigin } from './same-origin.js';
import { generateWorktreeSlug } from '../worktrees/naming.js';
import {
  checkRemoveWorktree,
  createWorktree,
  listWorktrees,
  removeWorktree,
} from '../worktrees/service.js';

const SESSION_ID_RE = /^\$\d+$/;

async function resolveAllowedPath(pathGuard, inputPath, paneId) {
  const result = await pathGuard.resolve(inputPath || '.', paneId || undefined);
  if (result.error) throw new AppError(ErrorCode.VALIDATION_ERROR, result.error, { status: result.status || 400 });
  return result.nativePath;
}

async function resolveNewTargetDir(pathGuard, rawTargetDir) {
  if (typeof rawTargetDir !== 'string' || !rawTargetDir.trim() || /[\0\r\n]/.test(rawTargetDir)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid targetDir');
  }
  const normalized = fromNativeInput(rawTargetDir.trim());
  const existing = await pathGuard.resolve(normalized);
  if (!existing.error) return existing.nativePath;
  if (existing.status !== 404) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, existing.error, { status: existing.status || 400 });
  }
  const pathApi = IS_WINDOWS ? posix : { dirname: nativeDirname, basename: nativeBasename };
  const parent = pathApi.dirname(normalized);
  const leaf = pathApi.basename(normalized);
  if (!parent || !leaf || leaf === '.' || leaf === '..' || leaf.includes('/') || leaf.includes('\\')) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid targetDir');
  }
  const parentRes = await pathGuard.resolve(parent);
  if (parentRes.error) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, parentRes.error, { status: parentRes.status || 400 });
  }
  if (!parentRes.stat?.isDirectory()) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Target parent is not a directory');
  }
  const candidatePosix = pathKey(`${parentRes.realPath.replace(/\/+$/, '')}/${leaf}`);
  if (SENSITIVE_PATTERNS.some((p) => p.test(candidatePosix))) {
    throw new AppError(ErrorCode.FORBIDDEN, 'Access denied', { status: 403 });
  }
  return nativeJoin(parentRes.nativePath, leaf);
}

export function createWorktreesRouter({ pathGuard, tmux, workspace, configDir = null }) {
  const router = Router();

  router.get('/', handle(async (req) => {
    const repoPath = await resolveAllowedPath(pathGuard, req.query.path, req.query.paneId);
    return listWorktrees({
      repoPath,
      workspace,
      includeLifecycle: req.query.lifecycle !== 'false',
    });
  }));

  router.get('/slug', handle(async (req) => ({
    slug: generateWorktreeSlug(String(req.query.seed || '')),
  })));

  router.post('/', requireSameOrigin, handle(async (req, res) => {
    const body = req.body || {};
    const repoPath = await resolveAllowedPath(pathGuard, body.path, body.paneId);
    const targetDir = body.targetDir ? await resolveNewTargetDir(pathGuard, body.targetDir) : null;
    let sessionId = null;
    if (body.sessionId != null && body.sessionId !== '') {
      if (typeof body.sessionId !== 'string' || !SESSION_ID_RE.test(body.sessionId)) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid sessionId');
      }
      sessionId = body.sessionId;
    }
    const created = await createWorktree({
      repoPath,
      branch: body.branch,
      name: body.name,
      autoName: body.autoName === true,
      baseRef: body.baseRef || null,
      createBranch: body.createBranch !== false,
      targetDir,
      sharedDirectories: body.sharedDirectories,
      openWindow: body.openWindow === true,
      sessionId,
      configDir,
      tmux,
      workspace,
    });
    res.status(201);
    return created;
  }));

  router.post('/check-remove', requireSameOrigin, handle(async (req) => {
    const body = req.body || {};
    const repoPath = await resolveAllowedPath(pathGuard, body.path, body.paneId);
    const worktreePath = await resolveAllowedPath(pathGuard, body.worktreePath);
    return checkRemoveWorktree({ repoPath, worktreePath, baseBranch: body.baseBranch || null, workspace });
  }));

  router.delete('/', requireSameOrigin, handle(async (req) => {
    const body = req.body && Object.keys(req.body).length ? req.body : req.query;
    const repoPath = await resolveAllowedPath(pathGuard, body.path, body.paneId);
    const worktreePath = await resolveAllowedPath(pathGuard, body.worktreePath);
    return removeWorktree({
      repoPath,
      worktreePath,
      force: body.force === true || body.force === 'true',
      deleteBranch: body.deleteBranch === true || body.deleteBranch === 'true',
      baseBranch: body.baseBranch || null,
      configDir,
      workspace,
    });
  }));

  return router;
}
