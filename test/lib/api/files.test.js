import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { createFilesRouter } from '../../../lib/api/files.js';
import { getArchiveType } from '../../../lib/api/archive.js';

const tempDirs = [];
const openServers = [];

async function listenLocal(app) {
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  openServers.push(srv);
  return srv;
}

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((srv) => new Promise((resolve) => srv.close(resolve))));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('files info API', () => {
  it('returns size and mtimeMs for lightweight preview change detection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anymux-files-'));
    tempDirs.push(root);
    const file = join(root, 'live.md');
    await writeFile(file, '# live\n');
    const expected = await stat(file);

    const expressApp = express();
    expressApp.use(express.json());
    expressApp.use('/api/files', createFilesRouter([root]));
    const app = await listenLocal(expressApp);
    const res = await request(app).get('/api/files/info').query({ path: file });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.size).toBe(expected.size);
    expect(res.body.data.mtimeMs).toBeCloseTo(expected.mtimeMs, 0);
  });

  it('allows HTML previews up to 12MB via /info and /raw while keeping text edits and non-HTML files capped at 2MB', async () => {
    const root = await mkdtemp(join(tmpdir(), 'anymux-html-limit-'));
    tempDirs.push(root);
    const largeHtml = join(root, 'report.html');
    const largeHtm = join(root, 'page.htm');
    const oversizedHtml = join(root, 'huge.html');
    const largeTxt = join(root, 'notes.txt');

    const htmlBody = '<!doctype html><html><body>' + 'a'.repeat(3.5 * 1024 * 1024) + '</body></html>';
    await writeFile(largeHtml, htmlBody);
    await writeFile(largeHtm, htmlBody);
    await writeFile(oversizedHtml, 'x');
    await truncate(oversizedHtml, 13 * 1024 * 1024);
    await writeFile(largeTxt, 'x');
    await truncate(largeTxt, 2.5 * 1024 * 1024);

    const expressApp = express();
    expressApp.use(express.json({ limit: '16mb' }));
    expressApp.use('/api/files', createFilesRouter([root]));
    const app = await listenLocal(expressApp);

    for (const filePath of [largeHtml, largeHtm]) {
      const info = await request(app).get('/api/files/info').query({ path: filePath });
      expect(info.status).toBe(200);
      expect(info.body.data).toMatchObject({ isHtml: true, isText: true, mimeType: 'text/plain', language: 'html' });

      const raw = await request(app).get('/api/files/raw').query({ path: filePath });
      expect(raw.status).toBe(200);
      expect(raw.headers['content-type']).toContain('text/plain');
      expect(raw.text).toBe(htmlBody);
    }

    const hugeInfo = await request(app).get('/api/files/info').query({ path: oversizedHtml });
    expect(hugeInfo.status).toBe(413);
    expect(hugeInfo.body.error).toContain('max 12MB');

    const txtInfo = await request(app).get('/api/files/info').query({ path: largeTxt });
    expect(txtInfo.status).toBe(413);
    expect(txtInfo.body.error).toContain('max 2MB');

    const rev = await stat(largeHtml);
    const save = await request(app).put('/api/files/content').send({
      path: largeHtml,
      content: htmlBody,
      expectedMtimeMs: rev.mtimeMs,
      expectedSize: rev.size,
    });
    expect(save.status).toBe(413);
  });
});

describe('files exists API', () => {
  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'anymux-exists-'));
    tempDirs.push(root);
    await writeFile(join(root, 'a.txt'), 'a');
    await writeFile(join(root, '.env'), 'SECRET=1');
    const expressApp = express();
    expressApp.use('/api/files', createFilesRouter([root]));
    const app = await listenLocal(expressApp);
    // Repeated `path` parameters, as the page sends them.
    const ask = (...paths) => request(app).get('/api/files/exists?' + new URLSearchParams(paths.map((path) => ['path', path])));
    return { root, ask };
  }

  it('answers for every path in the order asked, files and directories alike', async () => {
    const { root, ask } = await setup();
    const res = await ask(join(root, 'a.txt'), join(root, 'missing.txt'), root);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { exists: [true, false, true] }, error: null });
    expect((await ask(join(root, 'a.txt'))).body.data.exists).toEqual([true]);
  });

  it('reads a path outside the roots or behind a sensitive pattern as missing', async () => {
    const { root, ask } = await setup();
    const outside = await mkdtemp(join(tmpdir(), 'anymux-exists-outside-'));
    tempDirs.push(outside);
    await writeFile(join(outside, 'b.txt'), 'b');
    const res = await ask(join(outside, 'b.txt'), join(root, '.env'), join(root, 'a.txt'));
    expect(res.body.data.exists).toEqual([false, false, true]);
  });

  it('refuses a request without paths or with too many', async () => {
    const { root, ask } = await setup();
    expect((await ask()).status).toBe(400);
    expect((await ask(...Array(17).fill(join(root, 'a.txt')))).status).toBe(400);
  });
});

describe('video streaming API', () => {
  async function setup(filename = 'clip.mp4') {
    const root = await mkdtemp(join(tmpdir(), 'anymux-video-'));
    tempDirs.push(root);
    const file = join(root, filename);
    await writeFile(file, '0123456789');
    const expressApp = express();
    expressApp.use('/api/files', createFilesRouter([root]));
    const app = await listenLocal(expressApp);
    return { root, file, app };
  }

  it.each([
    ['mp4', 'video/mp4'], ['M4V', 'video/mp4'], ['webm', 'video/webm'],
    ['ogv', 'video/ogg'], ['ogg', 'video/ogg'], ['mov', 'video/quicktime'],
  ])('recognizes .%s as binary video with the correct MIME type', async (extension, mimeType) => {
    const { app, file } = await setup('clip.' + extension);
    const info = await request(app).get('/api/files/info').query({ path: file });
    expect(info.status).toBe(200);
    expect(info.body.data).toMatchObject({ isVideo: true, isText: false, mimeType });
    expect((await request(app).get('/api/files/content').query({ path: file })).status).toBe(400);
    const raw = await request(app).head('/api/files/raw').query({ path: file });
    expect(raw.status).toBe(200);
    expect(raw.headers['content-type']).toBe(mimeType);
    expect(raw.headers['content-length']).toBe('10');
    expect(raw.headers['accept-ranges']).toBe('bytes');
  });

  it('previews videos larger than the text size limit without buffering them', async () => {
    const { app, file } = await setup();
    await truncate(file, 32 * 1024 * 1024);
    const info = await request(app).get('/api/files/info').query({ path: file });
    expect(info.status).toBe(200);
    expect(info.body.data.size).toBe(32 * 1024 * 1024);
    const raw = await request(app).get('/api/files/raw').query({ path: file }).set('Range', 'bytes=0-9');
    expect(raw.status).toBe(206);
    expect(raw.headers['content-range']).toBe('bytes 0-9/33554432');
    expect(raw.body.toString()).toBe('0123456789');
  });

  it.each([
    ['bytes=2-5', '2345', 'bytes 2-5/10'],
    ['bytes=7-', '789', 'bytes 7-9/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'],
    ['bytes=8-99', '89', 'bytes 8-9/10'],
  ])('serves a seek request %s', async (range, body, contentRange) => {
    const { app, file } = await setup();
    const res = await request(app).get('/api/files/raw').query({ path: file }).set('Range', range);
    expect(res.status).toBe(206);
    expect(res.headers['content-range']).toBe(contentRange);
    expect(Number(res.headers['content-length'])).toBe(body.length);
    expect(res.body.toString()).toBe(body);
  });

  it('handles full downloads, unsatisfiable ranges and empty files', async () => {
    const { app, file } = await setup();
    const full = await request(app).get('/api/files/raw').query({ path: file, download: 1 });
    expect(full.status).toBe(200);
    expect(full.body.toString()).toBe('0123456789');
    expect(full.headers['content-disposition']).toContain('attachment;');
    const invalid = await request(app).get('/api/files/raw').query({ path: file }).set('Range', 'bytes=10-');
    expect(invalid.status).toBe(416);
    expect(invalid.headers['content-range']).toBe('bytes */10');
    expect(invalid.body.success).toBe(false);
    await truncate(file, 0);
    const empty = await request(app).get('/api/files/raw').query({ path: file });
    expect(empty.status).toBe(200);
    expect(empty.headers['content-length']).toBe('0');
  });

  it('keeps validated hidden paths accessible and blocks sensitive files and escaping symlinks', async () => {
    const { app, root } = await setup('.clip.mp4');
    expect((await request(app).get('/api/files/raw').query({ path: join(root, '.clip.mp4') })).status).toBe(200);
    const secret = join(root, 'secret.key');
    await writeFile(secret, 'secret');
    expect((await request(app).get('/api/files/raw').query({ path: secret }).set('Range', 'bytes=0-1')).status).toBe(403);
    const outside = await mkdtemp(join(tmpdir(), 'anymux-video-outside-'));
    tempDirs.push(outside);
    await writeFile(join(outside, 'clip.mp4'), 'outside');
    const escape = join(root, 'escape.mp4');
    await symlink(join(outside, 'clip.mp4'), escape);
    expect((await request(app).get('/api/files/raw').query({ path: escape }).set('Range', 'bytes=0-1')).status).toBe(403);
    const svg = join(root, 'image.svg');
    await writeFile(svg, '<svg/>');
    const image = await request(app).get('/api/files/raw').query({ path: svg });
    expect(image.headers['content-type']).toContain('image/svg+xml');
    expect(image.headers['content-security-policy']).toBe('sandbox');
  });
});

describe('Markdown task API', () => {
  async function setup(content, filename = 'tasks.md') {
    const root = await mkdtemp(join(tmpdir(), 'anymux-tasks-'));
    tempDirs.push(root);
    const file = join(root, filename);
    await writeFile(file, content);
    const expressApp = express();
    expressApp.use(express.json());
    expressApp.use('/api/files', createFilesRouter([root]));
    const app = await listenLocal(expressApp);
    return { root, file, app };
  }

  async function taskRequest(app, file, line, expectedLine, checked) {
    const revision = await stat(file);
    return request(app)
      .patch('/api/files/markdown-task')
      .send({
        path: file,
        line,
        checked,
        expectedLine,
        expectedMtimeMs: revision.mtimeMs,
        expectedSize: revision.size,
      });
  }

  it('changes only one task marker byte and preserves CRLF content', async () => {
    const content = '---\r\ntitle: Tasks\r\n---\r\n- [ ] first\r\n  - [X] nested\r\n1. [ ] ordered\r\n';
    const { app, file } = await setup(content);

    const res = await taskRequest(app, file, 4, '  - [X] nested', false);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { line: 4, checked: false } });
    const updated = await readFile(file, 'utf8');
    expect(updated).toBe('---\r\ntitle: Tasks\r\n---\r\n- [ ] first\r\n  - [ ] nested\r\n1. [ ] ordered\r\n');
  });

  it('rejects stale revisions and non-task lines without changing the file', async () => {
    const { app, file } = await setup('- [ ] first\nplain text\n');
    const revision = await stat(file);
    await writeFile(file, '- [ ] changed elsewhere\nplain text\n');

    const stale = await request(app)
      .patch('/api/files/markdown-task')
      .send({
        path: file,
        line: 0,
        checked: true,
        expectedLine: '- [ ] first',
        expectedMtimeMs: revision.mtimeMs,
        expectedSize: revision.size,
      });
    expect(stale.status).toBe(409);
    expect(await readFile(file, 'utf8')).toBe('- [ ] changed elsewhere\nplain text\n');

    const current = await stat(file);
    const invalid = await request(app)
      .patch('/api/files/markdown-task')
      .send({
        path: file,
        line: 1,
        checked: true,
        expectedLine: 'plain text',
        expectedMtimeMs: current.mtimeMs,
        expectedSize: current.size,
      });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toBe('not_markdown_task');
  });

  it('rejects non-Markdown files and symlinks that resolve outside the allowed root', async () => {
    const { root, app } = await setup('plain\n', 'plain.txt');
    const plain = join(root, 'plain.txt');
    const plainRevision = await stat(plain);
    const nonMarkdown = await request(app)
      .patch('/api/files/markdown-task')
      .send({
        path: plain,
        line: 0,
        checked: true,
        expectedLine: 'plain',
        expectedMtimeMs: plainRevision.mtimeMs,
        expectedSize: plainRevision.size,
      });
    expect(nonMarkdown.status).toBe(400);
    expect(nonMarkdown.body.error).toBe('not_markdown');

    const outside = await mkdtemp(join(tmpdir(), 'anymux-outside-'));
    tempDirs.push(outside);
    const outsideFile = join(outside, 'outside.md');
    await writeFile(outsideFile, '- [ ] outside\n');
    const escape = join(root, 'escape.md');
    await symlink(outsideFile, escape);

    expect((await request(app).get('/api/files/info').query({ path: escape })).status).toBe(403);
    expect((await request(app).get('/api/files/content').query({ path: escape })).status).toBe(403);
    const rejectedWrite = await request(app)
      .patch('/api/files/markdown-task')
      .send({
        path: escape,
        line: 0,
        checked: true,
        expectedLine: '- [ ] outside',
        expectedMtimeMs: 0,
        expectedSize: 0,
      });
    expect(rejectedWrite.status).toBe(403);
  });
});

function writeZipBuffer(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data || '', 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, name]));
    offset += local.length + name.length + data.length;
  }
  const cdBuffer = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuffer, eocd]);
}

function writeTarBuffer(entries) {
  const blocks = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 'utf8');
    header.write('0000644 ', 100, 'latin1');
    const size = entry.isDir ? 0 : Buffer.byteLength(entry.data || '', 'utf8');
    header.write(size.toString(8).padStart(11, '0') + ' ', 124, 'latin1');
    header.write('00000000000 ', 136, 'latin1');
    header.write('        ', 148, 'latin1');
    header.write(entry.isDir ? '5' : '0', 156, 'latin1');
    header.write('ustar', 257, 'latin1');
    header.write('00', 263, 'latin1');
    blocks.push(header);
    if (!entry.isDir && size > 0) {
      const data = Buffer.from(entry.data, 'utf8');
      const padded = Buffer.alloc(Math.ceil(size / 512) * 512);
      data.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

describe('files archive API', () => {
  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'anymux-arch-'));
    tempDirs.push(root);
    const expressApp = express();
    expressApp.use(express.json());
    expressApp.use('/api/files', createFilesRouter([root]));
    const app = await listenLocal(expressApp);
    return { root, app };
  }

  it('detects common archive extensions', () => {
    expect(getArchiveType('/x/a.zip')).toBe('zip');
    expect(getArchiveType('/x/a.tar')).toBe('tar');
    expect(getArchiveType('/x/a.tgz')).toBe('targz');
    expect(getArchiveType('/x/a.tar.gz')).toBe('targz');
    expect(getArchiveType('/x/a.tar.xz')).toBe('tarxz');
    expect(getArchiveType('/x/a.rar')).toBe('unsupported');
    expect(getArchiveType('/x/a.txt')).toBeNull();
  });

  it('lists zip entries', async () => {
    const { root, app } = await setup();
    const file = join(root, 'a.zip');
    await writeFile(file, writeZipBuffer([
      { name: 'nested/', data: '' },
      { name: 'nested/b.md', data: 'hello' },
      { name: 'a.txt', data: 'world!' },
    ]));

    const res = await request(app).get('/api/files/archive').query({ path: file });
    expect(res.status).toBe(200);
    expect(res.body.data.archiveType).toBe('zip');
    const names = res.body.data.entries.map((e) => e.name);
    expect(names).toContain('a.txt');
    expect(names).toContain('nested/b.md');
    const txt = res.body.data.entries.find((e) => e.name === 'a.txt');
    expect(txt.size).toBe(6);
  });

  it('rejects negative octal sizes in malformed tar headers without looping', async () => {
    const { root, app } = await setup();
    const header = Buffer.alloc(512);
    header.write('evil.txt', 0, 'utf8');
    header.write('0000644 ', 100, 'latin1');
    header.write('-0000001000', 124, 'latin1'); // -512 in signed octal would stall offset forever
    header.write('00000000000 ', 136, 'latin1');
    header.write('0', 156, 'latin1');
    header.write('ustar', 257, 'latin1');
    const file = join(root, 'malformed.tar');
    await writeFile(file, Buffer.concat([header, Buffer.alloc(1024)]));

    const res = await request(app).get('/api/files/archive').query({ path: file });
    expect(res.status).toBe(200);
    expect(res.body.data.archiveType).toBe('tar');
    expect(res.body.data.entries[0]?.size).toBe(0);
  });

  it('lists tar and tar.gz entries', async () => {
    const { root, app } = await setup();
    const entries = [
      { name: 'dir/', isDir: true },
      { name: 'dir/c.txt', data: 'data' },
    ];
    const tar = join(root, 'a.tar');
    await writeFile(tar, writeTarBuffer(entries));
    const tgz = join(root, 'a.tgz');
    await writeFile(tgz, gzipSync(writeTarBuffer(entries)));

    for (const path of [tar, tgz]) {
      const res = await request(app).get('/api/files/archive').query({ path });
      expect(res.status).toBe(200);
      const names = res.body.data.entries.map((e) => e.name);
      expect(names).toContain('dir/c.txt');
    }
  });

  it('rejects non-archive paths', async () => {
    const { root, app } = await setup();
    const file = join(root, 'plain.txt');
    await writeFile(file, 'not an archive');
    const res = await request(app).get('/api/files/archive').query({ path: file });
    expect(res.status).toBe(400);
  });

  it('marks archives as non-text in /info', async () => {
    const { root, app } = await setup();
    const file = join(root, 'a.zip');
    await writeFile(file, writeZipBuffer([{ name: 'a.txt', data: 'x' }]));
    const res = await request(app).get('/api/files/info').query({ path: file });
    expect(res.status).toBe(200);
    expect(res.body.data.isArchive).toBe(true);
    expect(res.body.data.isText).toBe(false);
  });
});

describe('file save atomic write & same-origin guard', () => {
  it('saves >100KB text files atomically without leaving temp files and rejects cross-origin writes', async () => {
    const { readdir } = await import('node:fs/promises');
    const root = await mkdtemp(join(tmpdir(), 'anymux-save-atomic-'));
    tempDirs.push(root);
    const file = join(root, 'large.md');
    await writeFile(file, '# Initial\n- [ ] task\n', { mode: 0o640 });
    const rev = await stat(file);

    const expressApp = express();
    expressApp.use(express.json({ limit: '3mb' }));
    expressApp.use('/api/files', createFilesRouter([root]));
    const srv = await new Promise((resolve) => {
      const s = expressApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const crossPut = await request(srv)
        .put('/api/files/content')
        .set('Host', 'panel.test')
        .set('Origin', 'https://evil.test')
        .send({ path: file, content: 'x', expectedMtimeMs: rev.mtimeMs, expectedSize: rev.size });
      expect(crossPut.status).toBe(403);

      const crossPatch = await request(srv)
        .patch('/api/files/markdown-task')
        .set('Host', 'panel.test')
        .set('Origin', 'https://evil.test')
        .send({ path: file, line: 1, checked: true, expectedLine: '- [ ] task', expectedMtimeMs: rev.mtimeMs, expectedSize: rev.size });
      expect(crossPatch.status).toBe(403);

      const bigBody = '# Big Doc\n' + 'x'.repeat(220 * 1024) + '\n';
      const save = await request(srv)
        .put('/api/files/content')
        .send({ path: file, content: bigBody, expectedMtimeMs: rev.mtimeMs, expectedSize: rev.size });
      expect(save.status).toBe(200);
      expect(await readFile(file, 'utf8')).toBe(bigBody);
      expect(await readdir(root)).toEqual(['large.md']);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
