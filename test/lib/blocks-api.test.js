import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtemp, writeFile, readFile, rm, stat, realpath, symlink, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFilesRouter, createPathGuard } from '../../lib/api/files.js';
import {
  createGitRouter, parseStatus, parseLineChanges, parseLog, fallbackCommitMessage, parseCommitFiles, blobSpec,
  parseConflictBlocks, applyConflictResolutions,
} from '../../lib/api/git.js';
import { createSqliteRouter, quoteIdent } from '../../lib/api/sqlite.js';
import { createOpenRouter, createNotebookRouter } from '../../lib/api/open.js';
import { IS_WINDOWS, toPosixPath } from '../../lib/msys.js';
import { resolvePreviewSource } from '../../lib/preview-source.js';

// Paths in the API are the ones panes show: MSYS paths on Windows.
const apiPath = (native) => (IS_WINDOWS ? toPosixPath(native) : native);

let dir;
let app;
let server;
let events;
let gitEvents;

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'anymux-blocks-')));
  const roots = [apiPath(dir)];
  const pathGuard = createPathGuard(roots);
  events = [];
  gitEvents = [];
  const sourceDeps = {
    workspace: { getWorkspace: async () => ({ instanceId: '1:1', complete: true,
      sessions: [{ id: '$1', windows: [{ id: '@1', panes: [{ id: '%2' }] }] }] }) },
    tmux: { getServerInstance: async () => '1:1', listPaneCommands: async () => [{ paneId: '%2', path: apiPath(dir) }] },
  };
  const resolveSource = source => resolvePreviewSource(sourceDeps, source);
  const expressApp = express();
  expressApp.use(express.json());
  expressApp.use('/api/files', createFilesRouter(roots));
  expressApp.use('/api/git', createGitRouter({ pathGuard, resolveSource, generateMessage: async () => null, broadcast: (event) => gitEvents.push(event) }));
  expressApp.use('/api/sqlite', createSqliteRouter({ pathGuard }));
  expressApp.use('/api/notebook', createNotebookRouter({ pathGuard, run: async () => ({ ok: true }) }));
  expressApp.use('/api/open', createOpenRouter({ pathGuard, resolveSource, broadcast: (event) => events.push(event) }));
  // Bind explicitly to 127.0.0.1 once so supertest does not call listen(0) on
  // wildcard :: per request (on macOS, :: can collide with IPv4-only 127.0.0.1 listeners).
  server = await new Promise((resolve) => {
    const s = expressApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  app = server;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

describe('git parsers', () => {
  it('parses porcelain status with branch tracking, renames and untracked files', () => {
    const out = '## main...origin/main [ahead 2, behind 1]\0M  a.js\0 M b.js\0R  new.js\0old.js\0?? c.txt\0';
    const status = parseStatus(out);
    expect(status).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 });
    expect(status.files.map((f) => [f.path, f.staged, f.unstaged])).toEqual([
      ['a.js', true, false], ['b.js', false, true], ['new.js', true, false], ['c.txt', false, true],
    ]);
    expect(status.files[2].from).toBe('old.js');
    expect(status.files[3].untracked).toBe(true);
  });

  it('turns -U0 hunks into added, modified and deleted line ranges', () => {
    const diff = '@@ -0,0 +1,2 @@\n+a\n+b\n@@ -5 +7 @@\n-x\n+y\n@@ -9,2 +10,0 @@\n-p\n-q\n';
    expect(parseLineChanges(diff)).toEqual([
      { type: 'added', start: 1, end: 2 },
      { type: 'modified', start: 7, end: 7 },
      { type: 'deleted', start: 10, end: 10 },
    ]);
  });

  it('splits graph prefixes from commit records', () => {
    const rows = parseLog('* \x1fabc\x1fab\x1fMe\x1f2 days ago\x1fHEAD -> main, tag: v1\x1fsubject\n|\\\n');
    expect(rows[0].graph).toBe('* ');
    expect(rows[0].commit).toMatchObject({ short: 'ab', refs: ['HEAD -> main', 'tag: v1'], subject: 'subject' });
    expect(rows[1]).toEqual({ graph: '|\\', commit: null });
  });

  it('keeps every parent of a merge and distinguishes roots from older records', () => {
    const record = (hash, parents) => `* \x1f${hash}\x1f${hash}\x1fMe\x1fnow\x1f\x1fsubject\x1f${parents}`;
    const rows = parseLog(record('merge', 'one two three') + '\n' + record('root', ''));
    expect(rows.map((r) => r.commit.parents)).toEqual([['one', 'two', 'three'], []]);
  });

  it('pairs a commit\'s file statuses with their line counts', () => {
    const names = 'M\0a.js\0R087\0old name.md\0new name.md\0A\0logo.png\0';
    const stats = '3\t1\ta.js\0' + '2\t2\t\0old name.md\0new name.md\0' + '-\t-\tlogo.png\0';
    expect(parseCommitFiles(names, stats)).toEqual([
      { path: 'a.js', from: null, status: 'M', added: 3, removed: 1, binary: false },
      { path: 'new name.md', from: 'old name.md', status: 'R', added: 2, removed: 2, binary: false },
      { path: 'logo.png', from: null, status: 'A', added: 0, removed: 0, binary: true },
    ]);
    expect(parseCommitFiles('', '')).toEqual([]);
  });

  it('names a file in the index, HEAD or a commit, and nothing else', () => {
    expect(blobSpec('INDEX', 'docs/a b.md')).toBe(':docs/a b.md');
    expect(blobSpec('HEAD^', 'a.md')).toBe('HEAD^:a.md');
    expect(blobSpec('abc1234', 'a.md')).toBe('abc1234:a.md');
    for (const [rev, file] of [['HEAD', ''], ['HEAD', '../x'], ['HEAD', 'a/../../x'], ['HEAD', '/x'], ['HEAD', 'a\nb'], ['HEAD~1', 'a'], ['main', 'a'], ['', 'a']]) {
      expect(() => blobSpec(rev, file), `${rev} ${file}`).toThrow();
    }
  });

  it('summarises staged files when no agent writes the message', () => {
    expect(fallbackCommitMessage('A\tsrc/a.js\nA\tsrc/b.js\n')).toBe('chore: add a.js, b.js');
    expect(fallbackCommitMessage('M\ta\nD\tb\nM\tc\nM\td\n')).toBe('chore: update a, b, c and 1 more');
  });

  it('parses and resolves conflict blocks across ours, theirs and both strategies', () => {
    const raw = 'top\n<<<<<<< HEAD\nours line\n=======\ntheirs line\n>>>>>>> feat\nmid\n<<<<<<< HEAD\na\n||||||| base\nb\n=======\nc\n>>>>>>> feat\nend\n';
    const parsed = parseConflictBlocks(raw);
    expect(parsed.hasConflicts).toBe(true);
    expect(parsed.blocks).toHaveLength(2);
    expect(parsed.blocks[0]).toMatchObject({ oursLabel: 'HEAD', theirsLabel: 'feat', ours: 'ours line', theirs: 'theirs line' });
    expect(parsed.blocks[1].base).toBe('b');

    const partial = applyConflictResolutions(raw, { 0: 'both' });
    expect(partial.remaining).toBe(1);
    expect(partial.content).toContain('ours line\ntheirs line');
    expect(partial.content).toContain('<<<<<<< HEAD');

    const full = applyConflictResolutions(partial.content, { 0: 'theirs' });
    expect(full.remaining).toBe(0);
    expect(full.content).toBe('top\nours line\ntheirs line\nmid\nc\nend\n');
  });
});

describe('git block API', () => {
  let repo;
  beforeAll(async () => {
    repo = join(dir, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@e', ...args]);
    await writeFile(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'T']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 't@e']);
  });

  it('opens an immutable commit preview from a guarded repository without changing Git state', async () => {
    const path = apiPath(repo);
    const hash = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const res = await request(app).post('/api/git/open').send({ path: path + '/a.txt', paneId: '%2', commit: hash.slice(0, 8) });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ path, commit: hash });
    expect(gitEvents.at(-1)).toEqual({ type: 'open-git', path, paneId: '%2', windowId: '@1', instanceId: '1:1', commit: hash, activate: true });
    expect(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
    expect(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(hash);
    for (const commit of ['--all', 'main', 'HEAD~1', '00000000']) {
      const count = gitEvents.length;
      const bad = await request(app).post('/api/git/open').send({ path, paneId: '%2', commit });
      expect(bad.status).toBe(400);
      expect(gitEvents).toHaveLength(count);
    }
    expect((await request(app).post('/api/git/open').send({ path, paneId: 'oops', commit: hash })).status).toBe(400);
    expect((await request(app).post('/api/git/open').send({ path: '/not-allowed', paneId: '%2', commit: hash })).status).toBeGreaterThanOrEqual(400);
    const count = gitEvents.length;
    expect((await request(app).post('/api/git/open').send({ path, paneId: '%0', commit: hash })).status).toBe(409);
    expect(gitEvents).toHaveLength(count);
    const recovered = await request(app).post('/api/git/open').send({ path, paneId: '%0', cwd: apiPath(dir), commit: hash });
    expect(recovered.status).toBe(200);
    expect(gitEvents.at(-1)).toMatchObject({ paneId: null, windowId: '@1', instanceId: '1:1', commit: hash });
  });

  it('registers a background commit without mutating Git and rejects non-boolean activation', async () => {
    const path = apiPath(repo);
    const hash = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const res = await request(app).post('/api/git/open').send({ path, paneId: '%2', commit: 'HEAD', activate: false });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ commit: hash, activate: false });
    expect(gitEvents.at(-1)).toMatchObject({ type: 'open-git', commit: hash, activate: false });
    const count = gitEvents.length;
    for (const activate of ['false', 0, null]) {
      expect((await request(app).post('/api/git/open').send({ path, paneId: '%2', activate })).status).toBe(400);
    }
    expect(gitEvents).toHaveLength(count);
    expect(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
    expect(execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(hash);
  });

  it('can anchor history at a requested commit beyond the normal history limit', async () => {
    const path = apiPath(repo);
    const hash = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-q', '-m', 'newer']);
    try {
      const res = await request(app).get('/api/git/log').query({ path, limit: 1, commit: hash });
      expect(res.body.data.rows.find((r) => r.commit).commit.hash).toBe(hash);
      expect((await request(app).get('/api/git/log').query({ path, commit: '--all' })).status).toBe(400);
    } finally {
      execFileSync('git', ['-C', repo, 'reset', '--soft', hash]);
    }
  });

  it('stages selected lines through a patch, commits and undoes the commit', async () => {
    const path = apiPath(repo);
    await writeFile(join(repo, 'a.txt'), 'one\nTWO\nthree\nfour\n');
    let res = await request(app).get('/api/git/status').query({ path });
    expect(res.body.data.files).toMatchObject([{ path: 'a.txt', staged: false, unstaged: true }]);
    expect(res.body.data.head).toMatchObject({ subject: 'first' });
    expect(res.body.data.head.fullHash).toMatch(/^[0-9a-f]{40}$/);
    expect(Array.isArray(res.body.data.remotes)).toBe(true);

    res = await request(app).get('/api/git/diff').query({ path, file: 'a.txt' });
    const diff = res.body.data.diff;
    // Stage only the added "four" line: keep its '+', turn the other change into context.
    const lines = diff.split('\n');
    const at = lines.findIndex((l) => l.startsWith('@@'));
    const body = lines.slice(at + 1).filter(Boolean).map((l) => {
      if (l === '+four') return l;
      if (l.startsWith('+')) return null;
      if (l.startsWith('-')) return ' ' + l.slice(1);
      return l;
    }).filter((l) => l !== null);
    const patch = lines.slice(0, at + 1).join('\n') + '\n' + body.join('\n') + '\n';
    res = await request(app).post('/api/git/apply').send({ path, patch, cached: true });
    expect(res.body.success).toBe(true);
    const staged = execFileSync('git', ['-C', repo, 'diff', '--cached'], { encoding: 'utf8' });
    expect(staged).toContain('+four');
    expect(staged).not.toContain('+TWO');

    res = await request(app).post('/api/git/commit-message').send({ path });
    expect(res.body.data).toEqual({ message: 'chore: update a.txt', source: 'summary' });

    res = await request(app).post('/api/git/commit').send({ path, message: 'add four' });
    expect(res.body.data.subject).toBe('add four');

    res = await request(app).get('/api/git/log').query({ path });
    expect(res.body.data.rows.filter((r) => r.commit).map((r) => r.commit.subject)).toEqual(['add four', 'first']);
    const commits = res.body.data.rows.filter((r) => r.commit).map((r) => r.commit);
    expect(commits[0].parents).toEqual([commits[1].hash]);
    expect(commits[1].parents).toEqual([]);

    res = await request(app).get('/api/git/line-changes').query({ path: path + '/a.txt' });
    expect(res.body.data.changes).toEqual([{ type: 'modified', start: 2, end: 2 }]);

    res = await request(app).post('/api/git/undo-commit').send({ path });
    expect(res.body.data.message).toBe('add four');
    res = await request(app).get('/api/git/status').query({ path });
    expect(res.body.data.files[0]).toMatchObject({ path: 'a.txt', staged: true, unstaged: true });
  });

  describe('a commit\'s files and their versions', () => {
    const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    let history;
    let path;
    beforeAll(async () => {
      history = join(dir, 'history');
      path = apiPath(history);
      execFileSync('git', ['init', '-q', '-b', 'main', history]);
      const git = (...args) => execFileSync('git', ['-C', history, '-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { encoding: 'utf8' });
      await writeFile(join(history, 'notes.md'), '# One\n\n- [ ] task\n');
      await writeFile(join(history, 'old name.txt'), 'kept\nas it was\nhere\n');
      await writeFile(join(history, 'gone.txt'), 'bye\n');
      git('add', '.');
      git('commit', '-q', '-m', 'first');
      await writeFile(join(history, 'notes.md'), '# Two\n\n- [x] task\n');
      await writeFile(join(history, 'logo.png'), PNG);
      git('mv', 'old name.txt', 'new name.txt');
      git('rm', '-q', 'gone.txt');
      git('add', '.');
      git('commit', '-q', '-m', 'second');
      // A merge brings in a file from a branch.
      git('checkout', '-q', '-b', 'side', 'HEAD~1');
      await writeFile(join(history, 'side.txt'), 'from the side\n');
      git('add', '.');
      git('commit', '-q', '-m', 'side');
      git('checkout', '-q', 'main');
      git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
      await writeFile(join(history, 'notes.md'), '# Three\n');
      git('add', 'notes.md');
    });
    const hashOf = (subject) => execFileSync('git', ['-C', history, 'log', '--all', '--format=%H %s'], { encoding: 'utf8' })
      .split('\n').find((line) => line.endsWith(' ' + subject)).split(' ')[0];

    it('lists the files a commit changed, with renames, deletions and binary files', async () => {
      const res = await request(app).get('/api/git/show').query({ path, commit: hashOf('second') });
      const byPath = Object.fromEntries(res.body.data.files.map((f) => [f.path, f]));
      expect(byPath['notes.md']).toMatchObject({ status: 'M', added: 2, removed: 2, binary: false });
      expect(byPath['logo.png']).toMatchObject({ status: 'A', binary: true });
      expect(byPath['gone.txt']).toMatchObject({ status: 'D', added: 0, removed: 1 });
      expect(byPath['new name.txt']).toMatchObject({ status: 'R', from: 'old name.txt', added: 0, removed: 0 });
      expect(res.body.data.diff).toContain('diff --git a/notes.md b/notes.md');
    });

    it('shows a merge against its first parent, with its files', async () => {
      const res = await request(app).get('/api/git/show').query({ path, commit: hashOf('merge side') });
      expect(res.body.data.files).toEqual([{ path: 'side.txt', from: null, status: 'A', added: 1, removed: 0, binary: false }]);
      expect(res.body.data.diff).toContain('+from the side');
    });

    it('reads a text file as a commit, its parent and the index have it', async () => {
      const second = hashOf('second');
      let res = await request(app).get('/api/git/file').query({ path, rev: second, file: 'notes.md' });
      expect(res.body.data).toMatchObject({ isMarkdown: true, isText: true, content: '# Two\n\n- [x] task\n', tooLarge: false });
      res = await request(app).get('/api/git/file').query({ path, rev: second + '^', file: 'notes.md' });
      expect(res.body.data.content).toBe('# One\n\n- [ ] task\n');
      res = await request(app).get('/api/git/file').query({ path, rev: 'INDEX', file: 'notes.md' });
      expect(res.body.data.content).toBe('# Three\n');
      res = await request(app).get('/api/git/file').query({ path, rev: 'HEAD', file: 'new name.txt' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.content).toBe('kept\nas it was\nhere\n');
    });

    it('describes a binary file without its content, and serves its bytes as they were', async () => {
      const second = hashOf('second');
      let res = await request(app).get('/api/git/file').query({ path, rev: second, file: 'logo.png' });
      expect(res.body.data).toMatchObject({ isImage: true, isText: false, size: PNG.length });
      expect(res.body.data.content).toBeUndefined();
      res = await request(app).get('/api/git/raw').query({ path, rev: second, file: 'logo.png' })
        .buffer(true).parse((r, done) => { const parts = []; r.on('data', (c) => parts.push(c)); r.on('end', () => done(null, Buffer.concat(parts))); });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(Buffer.compare(res.body, PNG)).toBe(0);
    });

    it('leaves a large commit\'s diff out, to be asked for file by file', async () => {
      const git = (...args) => execFileSync('git', ['-C', history, '-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { encoding: 'utf8' });
      const big = Array.from({ length: 9000 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n') + '\n';
      await writeFile(join(history, 'big.txt'), big);
      await writeFile(join(history, 'small.txt'), 'small\n');
      git('add', 'big.txt', 'small.txt');
      // Only these: notes.md stays staged for the other tests.
      git('commit', '-q', '-m', 'large one', '--', 'big.txt', 'small.txt');
      const large = hashOf('large one');

      let res = await request(app).get('/api/git/show').query({ path, commit: large });
      expect(res.body.data.diffOmitted).toBe(true);
      expect(res.body.data.diff).not.toContain('diff --git');
      expect(res.body.data.diff).toContain('large one');
      expect(res.body.data.files.map((f) => [f.path, f.added])).toEqual([['big.txt', 9000], ['small.txt', 1]]);

      res = await request(app).get('/api/git/show-file').query({ path, commit: large, file: 'small.txt' });
      expect(res.body.data.diff).toContain('diff --git a/small.txt b/small.txt');
      expect(res.body.data.diff).toContain('+small');
      expect(res.body.data.diff).not.toContain('big.txt');
    });

    it('gives one file of a commit, a renamed one under both its names', async () => {
      const second = hashOf('second');
      const res = await request(app).get('/api/git/show-file').query({ path, commit: second, file: 'new name.txt', from: 'old name.txt' });
      expect(res.body.data.diff).toContain('rename from old name.txt');
      expect(res.body.data.diff).toContain('rename to new name.txt');
      expect(res.body.data.diff).not.toContain('notes.md');
      for (const query of [{ file: '../x' }, { file: 'a', from: '/etc/passwd' }, { file: '' }, { commit: 'HEAD', file: 'a' }]) {
        const bad = await request(app).get('/api/git/show-file').query({ path, commit: second, ...query });
        expect(bad.status, JSON.stringify(query)).toBe(400);
      }
    });

    it('says when that version has no such file, and refuses anything but a version and a path in it', async () => {
      const second = hashOf('second');
      let res = await request(app).get('/api/git/file').query({ path, rev: second + '^', file: 'logo.png' });
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('not_in_revision');
      for (const [rev, file] of [['HEAD', '../outside.txt'], ['HEAD', '/etc/passwd'], ['main', 'notes.md'], ['HEAD~2', 'notes.md'], ['--output=x', 'notes.md']]) {
        res = await request(app).get('/api/git/file').query({ path, rev, file });
        expect(res.status, `${rev} ${file}`).toBe(400);
      }
      res = await request(app).get('/api/git/raw').query({ path, rev: 'HEAD', file: '../outside.txt' });
      expect(res.status).toBe(400);
    });
  });

  it('rejects paths outside the allowed roots and non-repositories', async () => {
    let res = await request(app).get('/api/git/status').query({ path: IS_WINDOWS ? '/c/Windows' : '/etc' });
    expect(res.status).toBe(403);
    res = await request(app).get('/api/git/status').query({ path: apiPath(dir) });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('not_a_git_repository');
  });

  describe('extended history filtering, compare, stash, branches, tags and conflict workflows', () => {
    let work;
    let workPath;
    beforeAll(async () => {
      work = join(dir, 'workflow-repo');
      workPath = apiPath(work);
      execFileSync('git', ['init', '-q', '-b', 'main', work]);
      execFileSync('git', ['-C', work, 'config', 'user.name', 'T']);
      execFileSync('git', ['-C', work, 'config', 'user.email', 't@e']);
      const git = (...args) => execFileSync('git', ['-C', work, '-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { encoding: 'utf8' });
      await writeFile(join(work, 'app.txt'), 'v1\nline2\n');
      git('add', '.');
      git('commit', '-q', '-m', 'init v1');
      await writeFile(join(work, 'app.txt'), 'v2\nline2\n');
      git('add', '.');
      git('commit', '-q', '-m', 'main v2');

      // Create an origin/releases/* ref pointing to an isolated release-only commit.
      git('checkout', '-q', '--orphan', 'tmp-rel');
      git('rm', '-rf', '-q', '.');
      await writeFile(join(work, 'rel.txt'), 'release artifact\n');
      git('add', '.');
      git('commit', '-q', '-m', 'ci release bump');
      const relHash = git('rev-parse', 'HEAD').trim();
      git('update-ref', 'refs/remotes/origin/releases/20260101', relHash);
      git('checkout', '-q', 'main');
      git('branch', '-D', '-q', 'tmp-rel');
    });

    it('filters releases/* branches, supports search/topo-order/first-parent log, and compares ranges', async () => {
      let res = await request(app).get('/api/git/log').query({ path: workPath, order: 'topo', excludeReleases: '1' });
      expect(res.status).toBe(200);
      expect(res.body.data.rows.filter((r) => r.commit).map((r) => r.commit.subject)).toEqual(['main v2', 'init v1']);

      res = await request(app).get('/api/git/log').query({ path: workPath, excludeReleases: '0', search: 'ci release' });
      expect(res.body.data.rows.filter((r) => r.commit).map((r) => r.commit.subject)).toEqual(['ci release bump']);

      const commits = execFileSync('git', ['-C', work, 'log', '--format=%H'], { encoding: 'utf8' }).trim().split('\n');
      res = await request(app).get('/api/git/compare').query({ path: workPath, base: commits[1], head: commits[0] });
      expect(res.status).toBe(200);
      expect(res.body.data.files.map((f) => f.path)).toEqual(['app.txt']);
      expect(res.body.data.diff).toContain('+v2');

      const cf = await request(app).get('/api/git/compare-file').query({ path: workPath, base: commits[1], head: commits[0], file: 'app.txt' });
      expect(cf.body.data.diff).toContain('-v1');
      expect((await request(app).get('/api/git/compare').query({ path: workPath, base: '--all', head: 'HEAD' })).status).toBe(400);
    });

    it('handles merge conflicts cleanly: detect, read conflict blocks, resolve, continue and abort', async () => {
      const git = (...args) => execFileSync('git', ['-C', work, '-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { encoding: 'utf8' });
      git('checkout', '-q', '-b', 'conflict-feat', 'HEAD~1');
      await writeFile(join(work, 'app.txt'), 'feat version\nline2\n');
      git('add', 'app.txt');
      git('commit', '-q', '-m', 'feat change');
      git('checkout', '-q', 'main');

      let res = await request(app).post('/api/git/merge').send({ path: workPath, source: 'conflict-feat', strategy: 'no-ff' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'conflict', conflicts: ['app.txt'] });

      res = await request(app).get('/api/git/status').query({ path: workPath });
      expect(res.body.data.mergeState).toMatchObject({ kind: 'merge' });
      expect(res.body.data.files[0]).toMatchObject({ path: 'app.txt', conflicted: true });

      res = await request(app).get('/api/git/conflicts').query({ path: workPath, file: 'app.txt' });
      expect(res.body.data.hasConflicts).toBe(true);
      expect(res.body.data.blocks[0]).toMatchObject({ ours: 'v2', theirs: 'feat version' });

      // Test abort path
      res = await request(app).post('/api/git/operation').send({ path: workPath, action: 'abort' });
      expect(res.body.data).toMatchObject({ status: 'aborted', kind: 'merge' });
      expect(await readFile(join(work, 'app.txt'), 'utf8')).toBe('v2\nline2\n');

      // Re-trigger and resolve with 'theirs' then continue
      await request(app).post('/api/git/merge').send({ path: workPath, source: 'conflict-feat', strategy: 'no-ff' });
      res = await request(app).post('/api/git/resolve-conflict').send({ path: workPath, file: 'app.txt', choices: { 0: 'theirs' } });
      expect(res.body.data).toEqual({ file: 'app.txt', remaining: 0, resolved: true });
      res = await request(app).post('/api/git/operation').send({ path: workPath, action: 'continue' });
      expect(res.body.data).toMatchObject({ status: 'ok', kind: 'merge' });
      expect(await readFile(join(work, 'app.txt'), 'utf8')).toBe('feat version\nline2\n');

      expect((await request(app).get('/api/git/conflicts').query({ path: workPath, file: '../etc/passwd' })).status).toBe(400);
      git('branch', '-D', '-q', 'conflict-feat');
    });

    it('blocks untracked diff traversal, sensitive files, and symlink read/overwrite on conflicts endpoints', async () => {
      const outsideFile = join(dir, 'outside-secret.txt');
      await writeFile(outsideFile, '<<<<<<< HEAD\nsecret-ours\n=======\nsecret-theirs\n>>>>>>> incoming\n');

      // 1. GET /api/git/diff?untracked=1 must reject traversal and absolute paths outside repo
      for (const badFile of ['../outside-secret.txt', '/etc/passwd']) {
        const res = await request(app).get('/api/git/diff').query({ path: workPath, untracked: '1', file: badFile });
        expect(res.status, badFile).toBe(400);
      }

      // 2. GET /api/git/diff?untracked=1 must reject sensitive filenames inside the repo
      await writeFile(join(work, '.env'), 'API_KEY=supersecret\n');
      try {
        const envRes = await request(app).get('/api/git/diff').query({ path: workPath, untracked: '1', file: '.env' });
        expect(envRes.status).toBe(403);
      } finally {
        await rm(join(work, '.env'), { force: true });
      }

      // 3. Symlink file and symlinked parent dir escaping repo must be rejected by diff, conflicts, and resolve-conflict
      const symFile = join(work, 'escape-link.txt');
      const outsideSub = join(dir, 'outside-sub');
      await mkdir(outsideSub, { recursive: true });
      const outsideNested = join(outsideSub, 'target.txt');
      await writeFile(outsideNested, '<<<<<<< HEAD\nkeep\n=======\noverwrite\n>>>>>>> other\n');
      const symDir = join(work, 'escape-dir');
      try {
        await symlink(outsideFile, symFile);
        await symlink(outsideSub, symDir);

        expect((await request(app).get('/api/git/diff').query({ path: workPath, untracked: '1', file: 'escape-link.txt' })).status).toBe(403);
        expect((await request(app).get('/api/git/diff').query({ path: workPath, untracked: '1', file: 'escape-dir/target.txt' })).status).toBe(403);
        expect((await request(app).get('/api/git/conflicts').query({ path: workPath, file: 'escape-link.txt' })).status).toBe(403);
        expect((await request(app).get('/api/git/conflicts').query({ path: workPath, file: 'escape-dir/target.txt' })).status).toBe(403);

        const resolveSym = await request(app)
          .post('/api/git/resolve-conflict')
          .send({ path: workPath, file: 'escape-link.txt', choices: { 0: 'theirs' } });
        expect(resolveSym.status).toBe(403);
        const resolveSymDir = await request(app)
          .post('/api/git/resolve-conflict')
          .send({ path: workPath, file: 'escape-dir/target.txt', choices: { 0: 'theirs' } });
        expect(resolveSymDir.status).toBe(403);

        // External target files remain completely untouched
        expect(await readFile(outsideFile, 'utf8')).toContain('secret-ours');
        expect(await readFile(outsideNested, 'utf8')).toContain('keep');
      } finally {
        await rm(symFile, { force: true });
        await rm(symDir, { force: true });
      }

      // 4. Legitimate untracked file inside repo still diffs cleanly
      const goodUntracked = join(work, 'fresh-untracked.txt');
      await writeFile(goodUntracked, 'hello untracked\n');
      try {
        const okRes = await request(app).get('/api/git/diff').query({ path: workPath, untracked: '1', file: 'fresh-untracked.txt' });
        expect(okRes.status).toBe(200);
        expect(okRes.body.data.diff).toContain('+hello untracked');
      } finally {
        await rm(goodUntracked, { force: true });
      }
    });

    it('manages tags, stashes, cherry-pick, revert, reset and branch rename/delete', async () => {
      await writeFile(join(work, 'temp.txt'), 'wip stash\n');
      let res = await request(app).post('/api/git/stash').send({ path: workPath, action: 'push', message: 'my-wip', includeUntracked: true });
      expect(res.body.data.status).toBe('ok');

      res = await request(app).get('/api/git/status').query({ path: workPath });
      expect(res.body.data.stashCount).toBe(1);

      res = await request(app).get('/api/git/stashes').query({ path: workPath });
      expect(res.body.data.stashes[0].message).toContain('my-wip');

      res = await request(app).get('/api/git/stash-show').query({ path: workPath, ref: 'stash@{0}' });
      expect(res.status).toBe(200);
      expect((await request(app).get('/api/git/stash-show').query({ path: workPath, ref: 'HEAD' })).status).toBe(400);

      res = await request(app).post('/api/git/stash').send({ path: workPath, action: 'pop', ref: 'stash@{0}' });
      expect(res.body.data.status).toBe('ok');
      expect(await readFile(join(work, 'temp.txt'), 'utf8')).toBe('wip stash\n');
      await request(app).post('/api/git/discard').send({ path: workPath, files: ['temp.txt'], untracked: ['temp.txt'] });

      res = await request(app).post('/api/git/tag').send({ path: workPath, name: 'v1.0.0', commit: 'HEAD' });
      expect(res.body.data.tag).toBe('v1.0.0');
      res = await request(app).post('/api/git/tag').send({ path: workPath, name: 'v1.0.0', delete: true });
      expect(res.body.data.deleted).toBe('v1.0.0');

      const headBefore = execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      await writeFile(join(work, 'revert-me.txt'), 'bad\n');
      execFileSync('git', ['-C', work, '-c', 'user.name=T', '-c', 'user.email=t@e', 'add', 'revert-me.txt']);
      execFileSync('git', ['-C', work, '-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'to revert']);
      const revTarget = execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      res = await request(app).post('/api/git/revert').send({ path: workPath, commit: revTarget });
      expect(res.body.data.status).toBe('ok');
      res = await request(app).post('/api/git/reset').send({ path: workPath, commit: headBefore, mode: 'hard' });
      expect(res.body.data).toMatchObject({ status: 'ok', commit: headBefore, mode: 'hard' });

      await request(app).post('/api/git/checkout').send({ path: workPath, branch: 'side-tmp', create: true });
      res = await request(app).post('/api/git/branch-rename').send({ path: workPath, oldName: 'side-tmp', newName: 'side-renamed' });
      expect(res.body.data).toEqual({ oldName: 'side-tmp', newName: 'side-renamed' });
      await request(app).post('/api/git/checkout').send({ path: workPath, branch: 'main' });
      res = await request(app).post('/api/git/branch-delete').send({ path: workPath, branch: 'side-renamed' });
      expect(res.body.data.deleted).toBe('side-renamed');
    });

    it('reports up_to_date for ancestor merges/rebases without writing ORIG_HEAD, and distinguishes real/squash merges', async () => {
      const mRepo = join(dir, 'merge-up-to-date');
      const mPath = apiPath(mRepo);
      execFileSync('git', ['init', '-q', '-b', 'main', mRepo]);
      const git = (...args) => execFileSync('git', ['-C', mRepo, '-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { encoding: 'utf8' });
      await writeFile(join(mRepo, 'base.txt'), 'v1\n');
      git('add', 'base.txt');
      git('commit', '-q', '-m', 'base');
      const baseCommit = git('rev-parse', 'HEAD').trim();

      git('checkout', '-q', '-b', 'side');
      await writeFile(join(mRepo, 'side.txt'), 'from side\n');
      git('add', 'side.txt');
      git('commit', '-q', '-m', 'side commit');

      git('checkout', '-q', '-b', 'squash-side', baseCommit);
      await writeFile(join(mRepo, 'sq.txt'), 'from squash\n');
      git('add', 'sq.txt');
      git('commit', '-q', '-m', 'squash commit');

      git('checkout', '-q', 'main');
      await writeFile(join(mRepo, 'main.txt'), 'on main\n');
      git('add', 'main.txt');
      git('commit', '-q', '-m', 'main ahead');
      const headBefore = git('rev-parse', 'HEAD').trim();
      const origHeadPath = join(mRepo, '.git', 'ORIG_HEAD');
      await rm(origHeadPath, { force: true });

      // Merging an ancestor commit or HEAD itself returns up_to_date without touching ORIG_HEAD or HEAD
      let res = await request(app).post('/api/git/merge').send({ path: mPath, source: baseCommit, strategy: 'no-ff' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'up_to_date', alreadyUpToDate: true, sameCommit: false, head: headBefore, sourceCommit: baseCommit });
      expect(await stat(origHeadPath).then(() => true, () => false)).toBe(false);

      res = await request(app).post('/api/git/merge').send({ path: mPath, source: headBefore, strategy: 'no-ff' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'up_to_date', alreadyUpToDate: true, sameCommit: true, head: headBefore });
      expect(await stat(origHeadPath).then(() => true, () => false)).toBe(false);

      // Rebasing onto an already-contained commit returns up_to_date
      res = await request(app).post('/api/git/rebase').send({ path: mPath, onto: baseCommit });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'up_to_date', alreadyUpToDate: true, head: headBefore });

      // Merging a non-ancestor branch creates a new merge commit
      res = await request(app).post('/api/git/merge').send({ path: mPath, source: 'side', strategy: 'no-ff' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'ok', previousHead: headBefore, strategy: 'no-ff' });
      expect(res.body.data.head).toBeTruthy();
      expect(res.body.data.head).not.toBe(headBefore);

      // Squash-merging a branch with changes reports squashed + hasChanges
      res = await request(app).post('/api/git/merge').send({ path: mPath, source: 'squash-side', strategy: 'squash' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'ok', squashed: true, hasChanges: true, strategy: 'squash' });
    });
  });
});

describe('sqlite block API', () => {
  let db;
  beforeAll(async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const native = join(dir, 'app.db');
    const handle = new DatabaseSync(native);
    handle.exec('CREATE TABLE "my ""users""" (id INTEGER PRIMARY KEY, name TEXT, score REAL, avatar BLOB);'
      + "INSERT INTO \"my \"\"users\"\"\" (name, score, avatar) VALUES ('ann', 1.5, x'0102'), ('bob', 2, NULL);");
    handle.close();
    db = apiPath(native);
  });

  it('quotes identifiers', () => {
    expect(quoteIdent('a"b')).toBe('"a""b"');
  });

  it('lists tables, pages rows, edits cells and runs queries', async () => {
    let res = await request(app).get('/api/sqlite/schema').query({ path: db });
    expect(res.body.data.tables).toMatchObject([{ name: 'my "users"', rows: 2, editable: true }]);

    res = await request(app).get('/api/sqlite/rows').query({ path: db, table: 'my "users"', order: 'name', dir: 'desc' });
    expect(res.body.data.rows.map((r) => r.name)).toEqual(['bob', 'ann']);
    expect(res.body.data.rows[1].avatar).toEqual({ $blob: 2 });
    const bob = res.body.data.rows[0];

    res = await request(app).patch('/api/sqlite/cell').send({ path: db, table: 'my "users"', rowid: bob.__rowid__, column: 'name', value: 'rob' });
    expect(res.body.success).toBe(true);

    res = await request(app).post('/api/sqlite/query').send({ path: db, sql: 'SELECT name FROM "my ""users""" ORDER BY id' });
    expect(res.body.data.rows).toEqual([{ name: 'ann' }, { name: 'rob' }]);

    res = await request(app).post('/api/sqlite/query').send({ path: db, sql: 'DELETE FROM "my ""users"""' });
    expect(res.body.success).toBe(false);

    res = await request(app).post('/api/sqlite/query').send({ path: db, sql: 'DELETE FROM "my ""users""" WHERE name = \'ann\'', write: true });
    expect(res.body.data.changes).toBe(1);

    res = await request(app).patch('/api/sqlite/cell').send({ path: db, table: 'sqlite_master', rowid: 1, column: 'name', value: 'x' });
    expect(res.status).toBe(404);
  });

  it('reports SQLite files as non-text', async () => {
    const res = await request(app).get('/api/files/info').query({ path: db });
    expect(res.body.data).toMatchObject({ isSqlite: true, isText: false });
  });
});

describe('file save', () => {
  it('writes only when the file is unchanged since it was loaded', async () => {
    const native = join(dir, 'note.md');
    await writeFile(native, '# hi\n');
    const path = apiPath(native);
    const info = await stat(native);
    let res = await request(app).put('/api/files/content').send({ path, content: '# hello\n', expectedMtimeMs: info.mtimeMs, expectedSize: info.size });
    expect(res.body.success).toBe(true);
    expect(await readFile(native, 'utf8')).toBe('# hello\n');

    res = await request(app).put('/api/files/content').send({ path, content: 'stale', expectedMtimeMs: info.mtimeMs, expectedSize: info.size });
    expect(res.status).toBe(409);
    expect(await readFile(native, 'utf8')).toBe('# hello\n');
  });
});

describe('anymux open and notebooks', () => {
  it('rejects a stale dock source and recovers only when cwd identifies its live window', async () => {
    const native = join(dir, 'recovered.html');
    await writeFile(native, '<h1>recovered</h1>');
    const count = events.length;
    const body = { path: apiPath(native), placement: 'dock', paneId: '%0' };
    const rejected = await request(app).post('/api/open').send(body);
    expect(rejected.status).toBe(409);
    expect(rejected.body.error).toContain('--pane');
    expect(events).toHaveLength(count);
    const recovered = await request(app).post('/api/open').send({ ...body, cwd: apiPath(dir) });
    expect(recovered.status).toBe(200);
    expect(events.at(-1)).toMatchObject({ path: apiPath(native), paneId: null, windowId: '@1', instanceId: '1:1' });
    events.splice(count);
  });

  it('broadcasts files and urls to the browsers', async () => {
    const native = join(dir, 'open.txt');
    await writeFile(native, 'x');
    let res = await request(app).post('/api/open').send({ path: apiPath(native) });
    expect(res.body.success).toBe(true);
    res = await request(app).post('/api/open').send({ url: 'http://localhost:3000/a' });
    expect(res.body.success).toBe(true);
    res = await request(app).post('/api/open').send({ url: 'javascript:alert(1)' });
    expect(res.status).toBe(400);
    expect(events).toEqual([
      { type: 'open-file', path: apiPath(native), paneId: null },
      { type: 'open-url', url: 'http://localhost:3000/a', paneId: null },
    ]);
  });

  it('runs only .ipynb files', async () => {
    const nb = join(dir, 'a.ipynb');
    await writeFile(nb, '{}');
    let res = await request(app).post('/api/notebook/execute').send({ path: apiPath(nb) });
    expect(res.body.success).toBe(true);
    res = await request(app).post('/api/notebook/execute').send({ path: apiPath(join(dir, 'open.txt')) });
    expect(res.status).toBe(400);
  });
});
