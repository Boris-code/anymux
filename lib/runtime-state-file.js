// Atomic, debounced JSON state persistence for runtime caches that should survive
// panel service restarts while remaining safely bound to the active tmux server.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

function payloadSignature(data) {
  if (data && typeof data === 'object' && !Array.isArray(data) && Object.prototype.hasOwnProperty.call(data, 'savedAt')) {
    const { savedAt: _ignored, ...rest } = data;
    return JSON.stringify(rest);
  }
  return JSON.stringify(data);
}

export function readJsonStateSync(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeJsonStateSync(filePath, data) {
  if (!filePath || typeof filePath !== 'string') return false;
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: DIR_MODE });
    writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: FILE_MODE });
    renameSync(tmp, filePath);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    return false;
  }
}

export async function writeJsonState(filePath, data, { shouldCommit = null } = {}) {
  if (!filePath || typeof filePath !== 'string') return false;
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await mkdir(dirname(filePath), { recursive: true, mode: DIR_MODE });
    await writeFile(tmp, JSON.stringify(data), { encoding: 'utf8', mode: FILE_MODE });
    if (typeof shouldCommit === 'function' && !shouldCommit()) {
      await unlink(tmp).catch(() => {});
      return false;
    }
    await rename(tmp, filePath);
    return true;
  } catch {
    await unlink(tmp).catch(() => {});
    return false;
  }
}

export function createRuntimeStateFile({ filePath = null, debounceMs = 500, serialize } = {}) {
  let targetPath = typeof filePath === 'string' && filePath.trim() ? filePath.trim() : null;
  let timer = null;
  let dirty = false;
  let lastSavedSig = null;
  let writeGen = 0;
  let writeQueue = Promise.resolve();

  const persistAsync = () => {
    if (!targetPath || typeof serialize !== 'function') return Promise.resolve(false);
    const pathForWrite = targetPath;
    const gen = writeGen;
    dirty = false;

    let payload;
    let sig;
    try {
      payload = serialize();
      if (payload === null || payload === undefined) return Promise.resolve(false);
      sig = payloadSignature(payload);
    } catch {
      return Promise.resolve(false);
    }

    if (sig === lastSavedSig) {
      return Promise.resolve(false);
    }

    const nextWrite = writeQueue.then(async () => {
      if (gen !== writeGen || pathForWrite !== targetPath) return false;
      if (sig === lastSavedSig) return false;
      const ok = await writeJsonState(pathForWrite, payload, {
        shouldCommit: () => gen === writeGen && pathForWrite === targetPath,
      });
      if (ok && gen === writeGen && pathForWrite === targetPath) {
        lastSavedSig = sig;
      }
      return ok;
    }, () => false);
    writeQueue = nextWrite.catch(() => {});
    return nextWrite;
  };

  const persistNowSync = () => {
    if (!targetPath || typeof serialize !== 'function') return false;
    dirty = false;
    writeGen += 1;
    try {
      const payload = serialize();
      if (payload === null || payload === undefined) return false;
      const sig = payloadSignature(payload);
      if (sig === lastSavedSig) return true;
      const ok = writeJsonStateSync(targetPath, payload);
      if (ok) lastSavedSig = sig;
      return ok;
    } catch {
      return false;
    }
  };

  return {
    getPath() {
      return targetPath;
    },
    setPath(nextPath) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      targetPath = typeof nextPath === 'string' && nextPath.trim() ? nextPath.trim() : null;
      dirty = false;
      lastSavedSig = null;
      writeGen += 1;
    },
    load() {
      const parsed = readJsonStateSync(targetPath);
      if (parsed) {
        try {
          lastSavedSig = payloadSignature(parsed);
        } catch {
          lastSavedSig = null;
        }
      } else {
        lastSavedSig = null;
      }
      return parsed;
    },
    schedule() {
      if (!targetPath) return;
      dirty = true;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (dirty) void persistAsync();
      }, debounceMs);
      timer.unref?.();
    },
    flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!dirty && !targetPath) return false;
      return persistNowSync();
    },
    whenIdle() {
      return writeQueue;
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      dirty = false;
      writeGen += 1;
    },
  };
}
