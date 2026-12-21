// Atomic, debounced JSON state persistence for runtime caches that should survive
// panel service restarts while remaining safely bound to the active tmux server.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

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

export function createRuntimeStateFile({ filePath = null, debounceMs = 500, serialize } = {}) {
  let targetPath = typeof filePath === 'string' && filePath.trim() ? filePath.trim() : null;
  let timer = null;
  let dirty = false;

  const persistNow = () => {
    if (!targetPath || typeof serialize !== 'function') return false;
    dirty = false;
    try {
      const payload = serialize();
      if (payload === null || payload === undefined) return false;
      return writeJsonStateSync(targetPath, payload);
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
    },
    load() {
      return readJsonStateSync(targetPath);
    },
    schedule() {
      if (!targetPath) return;
      dirty = true;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (dirty) persistNow();
      }, debounceMs);
      timer.unref?.();
    },
    flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!dirty && !targetPath) return false;
      return persistNow();
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      dirty = false;
    },
  };
}
