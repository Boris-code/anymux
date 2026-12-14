import { Router } from 'express';
import multer from 'multer';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { requireSameOrigin } from './same-origin.js';

const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20MB
const DEFAULT_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const DEFAULT_SWEEP_INTERVAL_MS = 30 * 60 * 1000; // 30m

export function sanitizeFilename(name) {
  const cleaned = name
    .replace(/[/\\]/g, '')
    .replace(/\.\./g, '')
    .replace(/[\x00-\x1f\x7f]/g, '');
  return cleaned || 'upload';
}

/**
 * The stored path as programs on this machine read it. Windows-native ones
 * (Claude Code, Codex) cannot open an MSYS path such as /tmp/x.png, and MSYS
 * shells accept C:/... too, so Windows gets the drive path with forward
 * slashes: pasted into either, it names the file and survives shell parsing.
 */
export function nativeFilePath(path, platform = process.platform) {
  return platform === 'win32' ? path.replace(/\\/g, '/') : path;
}

/**
 * @param {string} uploadDir native directory the files are written to
 * @param {{ displayPath?: (path: string) => string, ttlMs?: number, sweepIntervalMs?: number }} [options] maps the stored
 *   path to the one reported to the client (Windows reports MSYS paths)
 */
export function createUploadRouter(uploadDir, {
  displayPath = (path) => path,
  ttlMs = DEFAULT_UPLOAD_TTL_MS,
  sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
} = {}) {
  let lastSweepAt = 0;
  let sweeping = false;

  const sweepExpired = (keepFilename) => {
    if (!(ttlMs > 0) || sweeping) return;
    const now = Date.now();
    if (now - lastSweepAt < sweepIntervalMs) return;
    sweeping = true;
    lastSweepAt = now;
    const cutoff = now - ttlMs;
    void (async () => {
      try {
        const names = await readdir(uploadDir);
        for (const name of names) {
          if (name === keepFilename) continue;
          const filePath = join(uploadDir, name);
          try {
            const info = await stat(filePath);
            if (info.isFile() && info.mtimeMs < cutoff) {
              await unlink(filePath).catch(() => {});
            }
          } catch { /* disappeared or unreadable */ }
        }
      } catch { /* directory removed or unreadable */ } finally {
        sweeping = false;
      }
    })();
  };

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      // The panel runs for weeks: periodic tmp cleaners can remove the
      // directory after the router was created (macOS clears /tmp entries),
      // so re-create it asynchronously before each stored file.
      mkdir(uploadDir, { recursive: true })
        .then(() => cb(null, uploadDir), (err) => cb(err));
    },
    filename: (_req, file, cb) => {
      const timestamp = Date.now();
      const suffix = randomBytes(4).toString('hex');
      let safe = sanitizeFilename(file.originalname);
      // NTFS rejects these characters in file names.
      if (process.platform === 'win32') safe = safe.replace(/[<>:"|?*]/g, '_');
      cb(null, `${timestamp}_${suffix}_${safe}`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: MAX_FILE_SIZE },
  });

  const router = Router();

  router.post('/', requireSameOrigin, upload.single('file'), (req, res) => {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        data: null,
        error: 'No file provided',
      });
    }

    const stored = join(uploadDir, req.file.filename);
    sweepExpired(req.file.filename);
    res.json({
      success: true,
      // path: what a shell in a pane uses (MSYS on Windows).
      // nativePath: what a pasted image path must be for an agent to attach it.
      data: { path: displayPath(stored), nativePath: nativeFilePath(stored) },
      error: null,
    });
  });

  // Handle multer errors (file too large, etc.)
  router.use((err, _req, res, _next) => {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        success: false,
        data: null,
        error: 'File too large (max 20MB)',
      });
    }
    res.status(500).json({
      success: false,
      data: null,
      error: err.message,
    });
  });

  return router;
}
