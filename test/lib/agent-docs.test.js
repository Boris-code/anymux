import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, mkdir, writeFile, readFile, realpath, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execFileAsync = promisify(execFile);
import express from 'express';
import request from 'supertest';
import { listen } from './api-helpers.js';
import { classifyDoc } from '../../lib/agent-docs/profiles.js';
import { docSlug, splitDocName, draftLocation, findProjectRoot, pathSpace } from '../../lib/agent-docs/project.js';
import { parseProposal } from '../../lib/agent-docs/doc-info.js';
import { DocWatcher } from '../../lib/agent-docs/watcher.js';
import { SCAN_MS as AGENT_DOCS_SCAN_MS } from '../../plugins/agent-docs/index.js';
import { createAgentDocsRouter } from '../../lib/api/agent-docs.js';
import { createOpenRouter } from '../../lib/api/open.js';
import { createPathGuard } from '../../lib/api/files.js';
import { splitFragment } from '../../bin/anymux.mjs';

const cleanup = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

/** A temporary directory, in the panel's path form (MSYS on Windows). */
async function temp() {
  const native = await realpath(await mkdtemp(join(tmpdir(), 'agent-docs-')));
  cleanup.push(() => rm(native, { recursive: true, force: true }));
  return { native, api: pathSpace.toApi(native) };
}

async function repo(root, name = 'project') {
  const native = join(root.native, name);
  await mkdir(join(native, '.git', 'info'), { recursive: true });
  await mkdir(join(native, 'src'), { recursive: true });
  return { native, api: pathSpace.toApi(native) };
}

async function git(cwd, args) {
  await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
}

async function realGitRepo(root, name = 'git-project') {
  const native = join(root.native, name);
  await mkdir(native, { recursive: true });
  await git(native, ['init', '-b', 'main']);
  await git(native, ['config', 'core.logAllRefUpdates', 'true']);
  await writeFile(join(native, 'README.md'), '# init\n');
  await git(native, ['add', 'README.md']);
  await git(native, ['commit', '-m', 'init']);
  return { native, api: pathSpace.toApi(native) };
}

describe('agent document profiles', () => {
  it('knows Anymux drafts and the superpowers directories, and nothing else', () => {
    expect(classifyDoc('/w/p/.anymux/docs/plan.md')).toMatchObject({ kind: 'draft', owner: 'anymux', open: 'activate' });
    expect(classifyDoc('/w/p/.anymux/docs/report.html')).toMatchObject({ kind: 'draft' });
    expect(classifyDoc('/w/p/docs/superpowers/specs/2026-11-16-x-design.md')).toMatchObject({ kind: 'spec', owner: 'superpowers' });
    expect(classifyDoc('/w/p/docs/superpowers/plans/2026-11-16-x.md')).toMatchObject({ kind: 'plan' });
    expect(classifyDoc('/w/p/.superpowers/sdd/x/progress.md')).toMatchObject({ kind: 'progress', open: 'background' });
    expect(classifyDoc('C:\\w\\p\\.anymux\\docs\\plan.md')).toMatchObject({ kind: 'draft' });
    expect(classifyDoc('/w/p/docs/plan.md')).toBeNull();
    expect(classifyDoc('/w/p/.anymux/docs/sub/plan.md')).toBeNull();
    expect(classifyDoc('/w/p/.anymux/docs/data.json')).toBeNull();
  });
});

describe('draft names and places', () => {
  it('keeps names in any script and drops what a path cannot hold', () => {
    expect(docSlug('文档 分窗 设计')).toBe('文档-分窗-设计');
    expect(docSlug('../../etc/passwd')).toBe('etc-passwd');
    expect(docSlug('  ')).toBeNull();
    expect(splitDocName('plan.md')).toEqual({ slug: 'plan', ext: 'md' });
    expect(splitDocName('report', 'html')).toEqual({ slug: 'report', ext: 'html' });
    expect(() => splitDocName('x', 'exe')).toThrow();
    expect(() => splitDocName('///')).toThrow();
  });

  it('puts a draft in the project and keeps it out of git through info/exclude, once', async () => {
    const root = await temp();
    const project = await repo(root);
    const first = await draftLocation({ cwd: join(project.native, 'src'), name: '分窗设计', roots: [root.api] });
    expect(first).toMatchObject({ path: project.api + '/.anymux/docs/分窗设计.md', inProject: true, excluded: true, exists: false });
    expect(first.nativePath).toBe(pathSpace.toFs(first.path));
    await mkdir(join(project.native, '.anymux', 'docs'), { recursive: true });
    const second = await draftLocation({ cwd: project.api, name: 'other.html', roots: [root.api] });
    expect(second.path).toBe(project.api + '/.anymux/docs/other.html');
    const exclude = await readFile(join(project.native, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.match(/^\/\.anymux\/$/gm)).toHaveLength(1);
  });

  it('finds the shared exclude file of a linked worktree', async () => {
    const root = await temp();
    const main = await repo(root, 'main');
    const gitDir = join(main.native, '.git', 'worktrees', 'wt');
    await mkdir(gitDir, { recursive: true });
    await writeFile(join(gitDir, 'commondir'), '../..\n');
    const worktree = join(root.native, 'wt');
    await mkdir(worktree);
    await writeFile(join(worktree, '.git'), 'gitdir: ' + gitDir.replace(/\\/g, '/') + '\n');
    const found = await findProjectRoot(worktree);
    expect(found).toMatchObject({ root: pathSpace.toApi(worktree), isFile: true });
    const result = await draftLocation({ cwd: worktree, name: 'x', roots: [root.api] });
    expect(result.excluded).toBe(true);
    expect(await readFile(join(main.native, '.git', 'info', 'exclude'), 'utf8')).toContain('/.anymux/');
  });

  it('falls back to the app data directory outside a project, and refuses places the preview cannot read', async () => {
    const root = await temp();
    const loose = join(root.native, 'notes');
    await mkdir(loose);
    const dataDir = join(root.native, 'data');
    const result = await draftLocation({ cwd: loose, name: 'x', roots: [root.api], dataDir });
    expect(result).toMatchObject({ path: pathSpace.toApi(dataDir) + '/docs/notes/x.md', inProject: false, project: null });
    const elsewhere = await temp();
    await expect(draftLocation({ cwd: loose, name: 'x', roots: [elsewhere.api], dataDir }))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(draftLocation({ cwd: '', name: 'x', roots: [root.api] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('anymux open path#heading', () => {
  it('splits off a heading only when the file exists and the whole name does not', () => {
    const files = new Set(['plan.md', 'odd#name.md']);
    const exists = (path) => files.has(path);
    expect(splitFragment('plan.md#下一步', exists)).toEqual({ target: 'plan.md', fragment: '下一步' });
    expect(splitFragment('odd#name.md', exists)).toEqual({ target: 'odd#name.md', fragment: null });
    expect(splitFragment('missing.md#x', exists)).toEqual({ target: 'missing.md#x', fragment: null });
    expect(splitFragment('plan.md#', exists)).toEqual({ target: 'plan.md#', fragment: null });
  });
});

describe('placement proposals', () => {
  it('reads the anymux block of the front matter and nothing else', () => {
    const doc = '---\ntitle: 设计\nanymux:\n  status: proposed\n  target: docs/x-design.md\n  reason: 同类都在 docs/\n'
      + '  alternatives: [docs/design/x.md, "docs/y.md"]\n  also: CLAUDE.md 加链接\n---\n# 设计\n';
    expect(parseProposal(doc)).toEqual({ status: 'proposed', target: 'docs/x-design.md', reason: '同类都在 docs/',
      alternatives: ['docs/design/x.md', 'docs/y.md'], also: 'CLAUDE.md 加链接' });
    expect(parseProposal('# no front matter')).toBeNull();
    expect(parseProposal('---\ntitle: x\n---\n')).toBeNull();
    expect(parseProposal('---\nanymux:\n  status: whatever\n---\n').status).toBe('draft');
    expect(parseProposal('---\nanymux: [\n---\n')).toBeNull();
  });
});

describe('document watcher', () => {
  it('announces documents that appear after the first look, once, to the panes in that project', async () => {
    const root = await temp();
    const project = await repo(root);
    await mkdir(join(project.native, '.anymux', 'docs'), { recursive: true });
    await writeFile(join(project.native, '.anymux', 'docs', 'old.md'), '# old');
    const events = [];
    const panes = [
      { paneId: '%1', windowId: '@1', path: project.api + '/src' },
      { paneId: '%2', windowId: '@1', path: project.api },
      { paneId: '%3', windowId: '@2', path: root.api },
    ];
    const watcher = new DocWatcher({ listPanes: async () => panes, roots: [root.api], emit: (event) => events.push(event) });
    await watcher.tick();
    expect(events).toEqual([]);

    await writeFile(join(project.native, '.anymux', 'docs', 'new.md'), '# new');
    await mkdir(join(project.native, 'docs', 'superpowers', 'plans'), { recursive: true });
    await writeFile(join(project.native, 'docs', 'superpowers', 'plans', '2026-11-16-x.md'), '# plan');
    await mkdir(join(project.native, '.superpowers', 'sdd', 'x'), { recursive: true });
    await writeFile(join(project.native, '.superpowers', 'sdd', 'x', 'progress.md'), '- [ ] 1');
    await writeFile(join(project.native, 'docs', 'superpowers', 'plans', 'notes.txt'), 'not a document');
    await watcher.tick();
    expect(events).toHaveLength(3);
    expect(events).toEqual(expect.arrayContaining([
      { type: 'open-file', path: project.api + '/.anymux/docs/new.md', paneId: null, paneIds: ['%1', '%2'],
        placement: 'dock', activate: true, origin: 'agent-doc', kind: 'draft', owner: 'anymux' },
      expect.objectContaining({ path: project.api + '/docs/superpowers/plans/2026-11-16-x.md', kind: 'plan', activate: true }),
      expect.objectContaining({ path: project.api + '/.superpowers/sdd/x/progress.md', kind: 'progress', activate: false }),
    ]));

    await writeFile(join(project.native, '.anymux', 'docs', 'new.md'), '# changed');
    await watcher.tick();
    expect(events).toHaveLength(3);
    watcher.dispose();
    await watcher.tick();
    expect(events).toHaveLength(3);
  });

  it('does not watch projects outside the preview roots, and survives tmux being gone', async () => {
    const root = await temp();
    const project = await repo(root);
    const other = await temp();
    const events = [];
    let fail = true;
    const watcher = new DocWatcher({
      listPanes: async () => { if (fail) throw new Error('no server running'); return [{ paneId: '%1', windowId: '@1', path: project.api }]; },
      roots: [other.api], emit: (event) => events.push(event), paneRefreshMs: 0,
    });
    await watcher.tick();
    fail = false;
    await watcher.tick();
    await mkdir(join(project.native, '.anymux', 'docs'), { recursive: true });
    await writeFile(join(project.native, '.anymux', 'docs', 'x.md'), '# x');
    await watcher.tick();
    expect(events).toEqual([]);
    expect(watcher.projects.size).toBe(0);
  });

  it('does not re-announce previously seen files across git branch switches or transient listPanes failures', async () => {
    const root = await temp();
    const project = await repo(root);
    const docsDir = join(project.native, '.anymux', 'docs');
    await mkdir(docsDir, { recursive: true });
    const branchDoc = join(docsDir, 'branch-plan.md');
    await writeFile(branchDoc, '# branch plan');

    const events = [];
    let failPanes = false;
    const watcher = new DocWatcher({
      listPanes: async () => {
        if (failPanes) throw new Error('tmux busy');
        return [{ paneId: '%1', windowId: '@1', path: project.api }];
      },
      roots: [root.api],
      emit: (event) => events.push(event),
      paneRefreshMs: 0,
    });

    // Initial scan records branch-plan.md without announcing.
    await watcher.tick();
    expect(events).toEqual([]);

    // Branch switch removes branch-plan.md.
    await rm(branchDoc);
    await watcher.tick();
    expect(events).toEqual([]);

    // Transient tmux failure must not wipe watched projects / seen history.
    failPanes = true;
    await watcher.tick();
    expect(watcher.projects.size).toBe(1);

    // Branch switch restores branch-plan.md -> must NOT re-announce.
    failPanes = false;
    await writeFile(branchDoc, '# branch plan');
    await watcher.tick();
    expect(events).toEqual([]);

    // Brand-new doc still announces once.
    await writeFile(join(docsDir, 'fresh.md'), '# fresh');
    await watcher.tick();
    expect(events).toHaveLength(1);
    expect(events[0].path).toBe(project.api + '/.anymux/docs/fresh.md');

    // Disposing mid-scan suppresses late announcements.
    let releaseScan;
    const origScan = watcher._scan.bind(watcher);
    watcher._scan = async (projectRoot) => {
      await new Promise((resolve) => { releaseScan = resolve; });
      return origScan(projectRoot);
    };
    await writeFile(join(docsDir, 'after-dispose.md'), '# late');
    const pendingTick = watcher.tick();
    await vi.waitFor(() => expect(releaseScan).toBeTypeOf('function'));
    watcher.dispose();
    releaseScan();
    await pendingTick;
    expect(events).toHaveLength(1);
  });

  it('does not announce unseen historical docs checked out by git branch switch, packed refs, or merge', async () => {
    const root = await temp();
    const project = await realGitRepo(root);

    // Branch "release" has multiple historical superpowers docs.
    await git(project.native, ['checkout', '-b', 'release']);
    await mkdir(join(project.native, 'docs', 'superpowers', 'specs'), { recursive: true });
    await mkdir(join(project.native, 'docs', 'superpowers', 'plans'), { recursive: true });
    await writeFile(join(project.native, 'docs', 'superpowers', 'specs', '2026-11-21-a-design.md'), '# A');
    await writeFile(join(project.native, 'docs', 'superpowers', 'plans', '2026-11-21-a.md'), '# Plan A');
    await writeFile(join(project.native, 'docs', 'superpowers', 'plans', '2026-11-22-b.md'), '# Plan B');
    await git(project.native, ['add', 'docs']);
    await git(project.native, ['commit', '-m', 'docs: add historical specs and plans']);

    // Branch "single" has just ONE historical doc (must still be suppressed on switch/merge).
    await git(project.native, ['checkout', 'main']);
    await git(project.native, ['checkout', '-b', 'single']);
    await mkdir(join(project.native, 'docs', 'superpowers', 'specs'), { recursive: true });
    await writeFile(join(project.native, 'docs', 'superpowers', 'specs', '2026-11-25-single-design.md'), '# Single');
    await git(project.native, ['add', 'docs']);
    await git(project.native, ['commit', '-m', 'docs: single historical spec']);

    // Branch "merged-only" has an unseen doc that is never checked out directly before merging.
    await git(project.native, ['checkout', 'main']);
    await git(project.native, ['checkout', '-b', 'merged-only']);
    await mkdir(join(project.native, 'docs', 'superpowers', 'specs'), { recursive: true });
    await writeFile(join(project.native, 'docs', 'superpowers', 'specs', '2026-11-26-merged-design.md'), '# Merged');
    await git(project.native, ['add', 'docs']);
    await git(project.native, ['commit', '-m', 'docs: unseen merged spec']);

    // Branch "ff-only" has another unseen doc merged via fast-forward (same ref, SHA moves via merge/pull).
    await git(project.native, ['checkout', 'main']);
    await git(project.native, ['checkout', '-b', 'ff-only']);
    await mkdir(join(project.native, 'docs', 'superpowers', 'plans'), { recursive: true });
    await writeFile(join(project.native, 'docs', 'superpowers', 'plans', '2026-11-27-ff-plan.md'), '# FF Plan');
    await git(project.native, ['add', 'docs']);
    await git(project.native, ['commit', '-m', 'docs: unseen ff plan']);

    // Pack refs so branches live in packed-refs like a freshly cloned/gc'd repo.
    await git(project.native, ['checkout', 'main']);
    await git(project.native, ['pack-refs', '--all']);

    const events = [];
    const watcher = new DocWatcher({
      listPanes: async () => [{ paneId: '%1', windowId: '@1', path: project.api }],
      roots: [root.api],
      emit: (event) => events.push(event),
      paneRefreshMs: 0,
    });

    // Initial scan on main (0 superpowers docs).
    await watcher.tick();
    expect(events).toEqual([]);

    // Switch to release (3 unseen docs appear) -> must NOT announce any of them.
    await git(project.native, ['switch', 'release']);
    await watcher.tick();
    expect(events).toEqual([]);

    // Switch to single (1 unseen doc appears via packed ref) -> must NOT announce.
    await git(project.native, ['switch', 'single']);
    await watcher.tick();
    expect(events).toEqual([]);

    // Switch back to main, fast-forward merge "ff-only", then --no-ff merge "merged-only" -> must NOT announce either unseen doc.
    await git(project.native, ['switch', 'main']);
    await watcher.tick();
    await git(project.native, ['merge', '--ff-only', 'ff-only']);
    await watcher.tick();
    expect(events).toEqual([]);
    await git(project.native, ['merge', '--no-ff', 'merged-only', '-m', 'merge merged-only']);
    await watcher.tick();
    expect(events).toEqual([]);

    // After settling on main, a genuinely new doc written by an agent IS announced once.
    await writeFile(join(project.native, 'docs', 'superpowers', 'specs', '2026-12-15-live-design.md'), '# Live');
    await watcher.tick();
    expect(events).toHaveLength(1);
    expect(events[0].path).toBe(project.api + '/docs/superpowers/specs/2026-12-15-live-design.md');
  });

  it('still announces docs written on a newly created branch at the same commit or committed in the same tick', async () => {
    const root = await temp();
    const project = await realGitRepo(root);
    const events = [];
    const watcher = new DocWatcher({
      listPanes: async () => [{ paneId: '%1', windowId: '@1', path: project.api }],
      roots: [root.api],
      emit: (event) => events.push(event),
      paneRefreshMs: 0,
    });

    await watcher.tick();
    expect(events).toEqual([]);

    // New branch at the same HEAD commit + writing a brand-new spec -> announces.
    await git(project.native, ['switch', '-c', 'feat/new-work']);
    await mkdir(join(project.native, 'docs', 'superpowers', 'specs'), { recursive: true });
    await writeFile(join(project.native, 'docs', 'superpowers', 'specs', '2026-12-15-same-sha-design.md'), '# Same SHA');
    await watcher.tick();
    expect(events).toHaveLength(1);
    expect(events[0].path).toBe(project.api + '/docs/superpowers/specs/2026-12-15-same-sha-design.md');

    // Agent writes a plan and immediately commits it within the same poll tick -> still announces.
    await mkdir(join(project.native, 'docs', 'superpowers', 'plans'), { recursive: true });
    await writeFile(join(project.native, 'docs', 'superpowers', 'plans', '2026-12-15-committed-plan.md'), '# Plan');
    await git(project.native, ['add', 'docs']);
    await git(project.native, ['commit', '-m', 'docs: add implementation plan']);
    await watcher.tick();
    expect(events).toHaveLength(2);
    expect(events[1].path).toBe(project.api + '/docs/superpowers/plans/2026-12-15-committed-plan.md');
  });

  it('suppresses branch-switch docs in linked git worktrees and detects worktree HEAD changes', async () => {
    const root = await temp();
    const main = await realGitRepo(root, 'main');
    await git(main.native, ['checkout', '-b', 'wt-docs']);
    await mkdir(join(main.native, 'docs', 'superpowers', 'specs'), { recursive: true });
    await writeFile(join(main.native, 'docs', 'superpowers', 'specs', '2026-11-30-wt-design.md'), '# WT');
    await git(main.native, ['add', 'docs']);
    await git(main.native, ['commit', '-m', 'docs: wt spec']);
    await git(main.native, ['checkout', 'main']);

    const wtNative = join(root.native, 'wt-1');
    await git(main.native, ['worktree', 'add', '-b', 'wt-empty', wtNative, 'main']);
    const wtApi = pathSpace.toApi(wtNative);

    const events = [];
    const watcher = new DocWatcher({
      listPanes: async () => [{ paneId: '%2', windowId: '@1', path: wtApi }],
      roots: [root.api],
      emit: (event) => events.push(event),
      paneRefreshMs: 0,
    });

    await watcher.tick();
    expect(events).toEqual([]);

    // Switch the linked worktree onto wt-docs -> historical spec must NOT open.
    await git(wtNative, ['switch', 'wt-docs']);
    await watcher.tick();
    expect(events).toEqual([]);

    // New doc written in the linked worktree still opens.
    await writeFile(join(wtNative, 'docs', 'superpowers', 'specs', '2026-12-15-wt-new-design.md'), '# New WT');
    await watcher.tick();
    expect(events).toHaveLength(1);
    expect(events[0].path).toBe(wtApi + '/docs/superpowers/specs/2026-12-15-wt-new-design.md');
  });

  it('suppresses bulk bursts without HEAD changes and defers while a fresh git index.lock is held', async () => {
    const root = await temp();
    const project = await realGitRepo(root);
    const plansDir = join(project.native, 'docs', 'superpowers', 'plans');
    await mkdir(plansDir, { recursive: true });

    let now = 1_700_000_000_000;
    const events = [];
    const watcher = new DocWatcher({
      listPanes: async () => [{ paneId: '%1', windowId: '@1', path: project.api }],
      roots: [root.api],
      emit: (event) => events.push(event),
      now: () => now,
      paneRefreshMs: 0,
    });

    await watcher.tick();
    expect(events).toEqual([]);

    // Bulk drop of 6 files without changing HEAD (e.g. git checkout -- docs/, stash pop, tar extract) -> suppressed.
    for (let i = 1; i <= 6; i += 1) {
      await writeFile(join(plansDir, `2026-11-${String(i).padStart(2, '0')}-bulk.md`), `# Bulk ${i}`);
    }
    await watcher.tick();
    expect(events).toEqual([]);

    // Active (fresh) git index.lock defers announcement until lock clears.
    const lockPath = join(project.native, '.git', 'index.lock');
    await writeFile(lockPath, '');
    await utimes(lockPath, now / 1000, now / 1000);
    await writeFile(join(plansDir, '2026-12-15-during-lock.md'), '# During lock');
    await watcher.tick();
    expect(events).toEqual([]);

    // Stale lock (> 60s old) does not permanently freeze watching.
    now += 120_000;
    await watcher.tick();
    expect(events).toHaveLength(1);
    expect(events[0].path).toBe(project.api + '/docs/superpowers/plans/2026-12-15-during-lock.md');
    await rm(lockPath, { force: true });
  });
});

describe('agent documents API', () => {
  async function bindApp(app) {
    const { server } = await listen(app);
    cleanup.push(() => new Promise((resolve) => server.close(resolve)));
    return server;
  }

  async function setup() {
    const root = await temp();
    const project = await repo(root);
    const typed = [];
    const typeText = vi.fn(async (paneId, text) => {
      if (paneId === '%9') throw Object.assign(new Error('failed'), { stderr: "can't find pane: %9" });
      if (paneId === '%8') throw Object.assign(new Error('The pane is in copy mode'), { code: 'PANE_IN_MODE' });
      typed.push([paneId, text]);
    });
    const events = [];
    let liveInstance = '18130:1795755662';
    const app = express();
    app.use(express.json());
    const pathGuard = createPathGuard([root.api]);
    app.use('/api/agent-docs', createAgentDocsRouter({
      pathGuard,
      roots: [root.api],
      typeText,
      getServerInstance: async () => liveInstance,
    }));
    app.use('/api/open', createOpenRouter({ pathGuard, broadcast: (event) => events.push(event),
      resolveSource: async body => ({ paneId: body.paneId || null, windowId: '@1', instanceId: '1:1' }) }));
    const server = await bindApp(app);
    return { root, project, app: server, typed, events, setInstance: (v) => { liveInstance = v; } };
  }

  it('gives the CLI a draft path and the page the document kind and proposal', async () => {
    const { project, app } = await setup();
    let res = await request(app).post('/api/agent-docs/draft').send({ cwd: project.native, name: '方案' });
    expect(res.body.data).toMatchObject({ path: project.api + '/.anymux/docs/方案.md', inProject: true });
    await writeFile(res.body.data.nativePath, '---\nanymux:\n  status: proposed\n  target: docs/x.md\n---\n# 方案\n');
    res = await request(app).get('/api/agent-docs/info').query({ path: project.api + '/.anymux/docs/方案.md' });
    expect(res.body.data.doc).toMatchObject({ kind: 'draft', label: '草稿', proposal: { status: 'proposed', target: 'docs/x.md' } });
    await writeFile(join(project.native, 'README.md'), '# r');
    res = await request(app).get('/api/agent-docs/info').query({ path: project.api + '/README.md' });
    expect(res.body.data.doc).toBeNull();
    res = await request(app).get('/api/agent-docs/info').query({ path: project.api + '/missing.md' });
    expect(res.status).toBe(404);
  });

  it('types one line into the pane, never Enter, and only for the page', async () => {
    const { app, typed } = await setup();
    let res = await request(app).post('/api/agent-docs/reply').send({ paneId: '%3', text: '关于 x.md：\n第二行' });
    expect(res.body.data).toMatchObject({ paneId: '%3' });
    expect(typed).toEqual([['%3', '关于 x.md： 第二行']]);
    res = await request(app).post('/api/agent-docs/reply').set('Origin', 'https://elsewhere.test').send({ paneId: '%3', text: 'x' });
    expect(res.status).toBe(403);
    for (const body of [{ paneId: '3', text: 'x' }, { paneId: '%3', text: '' }, { paneId: '%3', text: '-t evil' }, { paneId: '%3', text: 'x'.repeat(2001) }]) {
      expect((await request(app).post('/api/agent-docs/reply').send(body)).status).toBe(400);
    }
    res = await request(app).post('/api/agent-docs/reply').send({ paneId: '%9', text: 'x' });
    expect(res.body.error.code).toBe('PANE_NOT_FOUND');
    res = await request(app).post('/api/agent-docs/reply').send({ paneId: '%8', text: 'x' });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('复制模式');

    // Rejects stale serverInstance after tmux restart while allowing matching instance
    res = await request(app).post('/api/agent-docs/reply').send({
      paneId: '%3',
      text: 'match',
      serverInstance: '18130:1795755662',
    });
    expect(res.status).toBe(200);
    expect(typed).toHaveLength(2);

    res = await request(app).post('/api/agent-docs/reply').send({
      paneId: '%3',
      text: 'stale',
      serverInstance: '9999:1795750000',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PANE_NOT_FOUND');
    expect(res.body.error.message).toContain('重启');
    expect(typed).toHaveLength(2);
  });

  it('checks the pane is not in copy mode before typing, and types literally', async () => {
    const { createTmuxApi } = await import('../../lib/tmux.js');
    const calls = [];
    let inMode = '0';
    const tmux = createTmuxApi({ exec: async (_bin, args) => { calls.push(args); return { stdout: args[0] === 'display-message' ? inMode + '\n' : '' }; } });
    await tmux.typeText('%3', '关于 x.md：');
    expect(calls).toEqual([
      ['display-message', '-p', '-t', '%3', '#{pane_in_mode}'],
      ['send-keys', '-t', '%3', '-l', '关于 x.md：'],
    ]);
    inMode = '1';
    await expect(tmux.typeText('%3', 'x')).rejects.toMatchObject({ code: 'PANE_IN_MODE' });
    await expect(tmux.typeText('%3', 'a\nb')).rejects.toThrow();
    await expect(tmux.typeText('%3', '-t %1')).rejects.toThrow();
    expect(calls).toHaveLength(3);
  });

  it('prefills multi-line text via bracketed paste-buffer without Enter and sanitizes ESC', async () => {
    const { project, root } = await setup();
    const { createTmuxApi } = await import('../../lib/tmux.js');
    const recorded = [];
    const mockTmux = createTmuxApi({
      exec: async (_bin, args, opts = {}) => {
        recorded.push({ args, input: opts.input });
        if (args[0] === 'display-message') return { stdout: '0\n' };
        return { stdout: '' };
      },
    });
    await mockTmux.prefillText('%4', 'Line 1 \x1b[31mred\x1b[0m\nLine 2');
    expect(recorded).toHaveLength(3);
    expect(recorded[1].args[0]).toBe('load-buffer');
    expect(recorded[1].input).toBe('Line 1 \u241b[31mred\u241b[0m\nLine 2');
    expect(recorded[2].args.slice(0, 4)).toEqual(['paste-buffer', '-p', '-d', '-b']);
    expect(recorded.flatMap((c) => c.args)).not.toContain('Enter');

    const { createAgentDocsRouter } = await import('../../lib/api/agent-docs.js');
    const prefilled = [];
    const customApp = express();
    customApp.use(express.json());
    customApp.use('/api/agent-docs', createAgentDocsRouter({
      pathGuard: await createPathGuard(() => [root.api]),
      roots: () => [root.api],
      typeText: () => {},
      prefillText: async (paneId, text) => { prefilled.push([paneId, text]); },
      getServerInstance: async () => '18130:1795755662',
    }));
    const customServer = await bindApp(customApp);

    const okRes = await request(customServer).post('/api/agent-docs/prefill').send({
      paneId: '%4',
      text: 'Note line 1\nNote line 2 \x1b',
      serverInstance: '18130:1795755662',
    });
    expect(okRes.status).toBe(200);
    expect(prefilled).toEqual([['%4', 'Note line 1\nNote line 2 \u241b']]);

    const overRes = await request(customServer).post('/api/agent-docs/prefill').send({
      paneId: '%4',
      text: 'x'.repeat(16 * 1024 + 1),
    });
    expect(overRes.status).toBe(400);

    const staleRes = await request(customServer).post('/api/agent-docs/prefill').send({
      paneId: '%4',
      text: 'stale',
      serverInstance: '9999:1',
    });
    expect(staleRes.status).toBe(409);
    expect(project).toBeTruthy();
  });

  it('passes the dock options of anymux open through, filled in for known documents', async () => {
    const { project, app, events } = await setup();
    await mkdir(join(project.native, '.superpowers', 'sdd', 'x'), { recursive: true });
    await writeFile(join(project.native, '.superpowers', 'sdd', 'x', 'progress.md'), '-');
    await mkdir(join(project.native, 'docs'), { recursive: true });
    await writeFile(join(project.native, 'docs', 'design.md'), '# d');
    let res = await request(app).post('/api/open').send({ path: project.api + '/.superpowers/sdd/x/progress.md', placement: 'dock', paneId: '%1' });
    expect(res.body.success).toBe(true);
    res = await request(app).post('/api/open').send({ path: project.native + '/docs/design.md', placement: 'dock',
      replaces: project.native + '/.anymux/docs/design.md', fragment: '下一步', kind: 'design', owner: 'me' });
    expect(res.body.success).toBe(true);
    expect(events).toEqual([
      { type: 'open-file', path: project.api + '/.superpowers/sdd/x/progress.md', paneId: '%1', placement: 'dock', activate: false,
        kind: 'progress', owner: 'superpowers', windowId: '@1', instanceId: '1:1' },
      { type: 'open-file', path: project.api + '/docs/design.md', paneId: null, placement: 'dock', activate: true,
        replaces: project.api + '/.anymux/docs/design.md', fragment: '下一步', kind: 'design', owner: 'me', windowId: '@1', instanceId: '1:1' },
    ]);
    for (const extra of [{ placement: 'side' }, { activate: 'yes' }, { kind: 'a b' }, { fragment: 'x\ny' }, { replaces: 'relative/x.md' }]) {
      expect((await request(app).post('/api/open').send({ path: project.api + '/docs/design.md', ...extra })).status).toBe(400);
    }
    expect(events).toHaveLength(2);
  });

  it('uses 5000ms default scan interval and skips redundant readdir on unchanged idle directories via mtime cache', async () => {
    expect(AGENT_DOCS_SCAN_MS).toBe(5000);
    const root = await temp();
    const project = await repo(root);
    const docsDir = join(project.native, '.anymux', 'docs');
    await mkdir(docsDir, { recursive: true });
    await writeFile(join(docsDir, 'existing.md'), '# old\n');
    // Backdate mtime past the 1.5s safety window so idle mtime skip activates
    const pastSec = (Date.now() - 10_000) / 1000;
    await utimes(docsDir, pastSec, pastSec);

    const announced = [];
    const watcher = new DocWatcher({
      listPanes: async () => [{ paneId: '%1', windowId: '@1', path: project.api }],
      roots: [root.api],
      emit: (ev) => announced.push(ev),
    });
    const listSpy = vi.spyOn(watcher, '_list');

    await watcher.tick();
    expect(announced).toHaveLength(0);
    const initialCalls = listSpy.mock.calls.length;

    // Second tick on unchanged idle directory must skip _list(docsDir)
    await watcher.tick();
    expect(listSpy.mock.calls.length).toBe(initialCalls);

    // Writing a new document updates dir mtime and triggers immediate detection
    await writeFile(join(docsDir, 'new-plan.md'), '# new\n');
    await watcher.tick();
    expect(announced).toHaveLength(1);
    expect(announced[0].path).toBe(project.api + '/.anymux/docs/new-plan.md');
  });
});
