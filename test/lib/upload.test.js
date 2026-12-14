import { describe, it, expect } from 'vitest';
import { nativeFilePath, sanitizeFilename } from '../../lib/api/upload.js';

describe('nativeFilePath', () => {
  it('gives Windows programs a drive path an MSYS shell also accepts', () => {
    expect(nativeFilePath('C:\\msys64\\tmp\\anymux-uploads\\1_paste.png', 'win32'))
      .toBe('C:/msys64/tmp/anymux-uploads/1_paste.png');
  });

  it('leaves POSIX paths alone', () => {
    expect(nativeFilePath('/tmp/anymux-uploads/1_paste.png', 'linux')).toBe('/tmp/anymux-uploads/1_paste.png');
  });
});

describe('sanitizeFilename', () => {
  it('preserves normal filenames', () => {
    expect(sanitizeFilename('photo.png')).toBe('photo.png');
  });

  it('strips path separators', () => {
    expect(sanitizeFilename('../../../etc/passwd')).toBe('etcpasswd');
  });

  it('strips control characters', () => {
    expect(sanitizeFilename('file\x00name.txt')).toBe('filename.txt');
  });

  it('returns fallback for empty result', () => {
    expect(sanitizeFilename('///')).toBe('upload');
  });

  it('handles filenames with spaces', () => {
    expect(sanitizeFilename('my file.png')).toBe('my file.png');
  });

  it('strips backslashes (Windows paths)', () => {
    expect(sanitizeFilename('C:\\Users\\test\\photo.png')).toBe('C:Userstestphoto.png');
  });
});

describe('createUploadRouter', () => {
  it('reports the stored file through displayPath', async () => {
    const { default: express } = await import('express');
    const { default: request } = await import('supertest');
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createUploadRouter } = await import('../../lib/api/upload.js');

    const dir = mkdtempSync(join(tmpdir(), 'upload-test-'));
    try {
      const app = express();
      app.use('/api/upload', createUploadRouter(dir, { displayPath: (path) => `shown:${path}` }));
      const srv = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const res = await request(srv).post('/api/upload').attach('file', Buffer.from('hello'), 'a.txt');

        expect(res.status).toBe(200);
        expect(res.body.data.path).toMatch(/^shown:/);
        expect(readFileSync(res.body.data.path.slice('shown:'.length), 'utf8')).toBe('hello');
        // The path a pasted image is read from is the real file, not the shown one.
        expect(res.body.data.nativePath).toBe(nativeFilePath(res.body.data.path.slice('shown:'.length)));
        expect(readFileSync(res.body.data.nativePath, 'utf8')).toBe('hello');
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-creates a removed upload directory instead of failing the upload', async () => {
    const { default: express } = await import('express');
    const { default: request } = await import('supertest');
    const { mkdtempSync, rmSync, statSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createUploadRouter } = await import('../../lib/api/upload.js');

    const root = mkdtempSync(join(tmpdir(), 'upload-test-'));
    const dir = join(root, 'uploads');
    try {
      const app = express();
      app.use('/api/upload', createUploadRouter(dir));
      const srv = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        // A long-running panel: a periodic tmp cleaner removed the directory
        // after the router was created (macOS clears /tmp entries).
        rmSync(dir, { recursive: true, force: true });
        const res = await request(srv).post('/api/upload').attach('file', Buffer.from('png'), 'paste.png');

        expect(res.status).toBe(200);
        expect(statSync(res.body.data.nativePath).isFile()).toBe(true);
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects cross-origin uploads, generates unique names, and sweeps expired uploads', async () => {
    const { default: express } = await import('express');
    const { default: request } = await import('supertest');
    const { mkdtempSync, rmSync, writeFileSync, utimesSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createUploadRouter } = await import('../../lib/api/upload.js');

    const dir = mkdtempSync(join(tmpdir(), 'upload-hardening-'));
    const staleFile = join(dir, '1000_old.png');
    writeFileSync(staleFile, 'old');
    const oldDate = new Date(Date.now() - 10_000);
    utimesSync(staleFile, oldDate, oldDate);

    const expressApp = express();
    expressApp.use('/api/upload', createUploadRouter(dir, { ttlMs: 5000, sweepIntervalMs: 0 }));
    const srv = await new Promise((resolve) => {
      const s = expressApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const cross = await request(srv)
        .post('/api/upload')
        .set('Host', 'panel.test')
        .set('Origin', 'https://evil.test')
        .attach('file', Buffer.from('x'), 'a.png');
      expect(cross.status).toBe(403);

      const [r1, r2] = await Promise.all([
        request(srv).post('/api/upload').attach('file', Buffer.from('one'), 'same.png'),
        request(srv).post('/api/upload').attach('file', Buffer.from('two'), 'same.png'),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.body.data.nativePath).not.toBe(r2.body.data.nativePath);

      // Give background TTL sweep a brief tick to remove the expired file.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(existsSync(staleFile)).toBe(false);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
