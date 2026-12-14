import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const w = {};
new Function('window', readFileSync('plugins/git/client/js/git-graph-layout.js', 'utf8'))(w);
const GitGraphLayout = w.GitGraphLayout;

const c = (hash, parents, refs = []) => ({
  hash,
  short: hash.slice(0, 7),
  parents,
  refs,
  subject: 'Commit ' + hash,
  author: 'T',
  date: 'now',
});

function verifyRowContinuity(rows) {
  for (let i = 0; i < rows.length - 1; i++) {
    const bottoms = [...new Set(rows[i].edges.filter((e) => e.y2 === 100).map((e) => e.x2))].sort((a, b) => a - b);
    const tops = [...new Set(rows[i + 1].edges.filter((e) => e.y1 === 0).map((e) => e.x1))].sort((a, b) => a - b);
    expect(bottoms, `continuity at row ${i}->${i + 1}`).toEqual(tops);
  }
}

describe('GitGraphLayout', () => {
  it('compacts retired lanes without breaking row boundary continuity and frees unloaded boundary parents', () => {
    const commits = [
      c('tip', ['merge'], ['HEAD -> main']),
      c('merge', ['m1', 'sidetip']),
      c('sidetip', ['unloaded-parent'], ['origin/side']),
      c('m1', ['m2']),
      c('m2', [], []),
    ];
    const layout = GitGraphLayout.computeCompactGraph(commits);
    verifyRowContinuity(layout.rows);
    // `sidetip` points outside loaded commits -> stub boundary (y2=88) and does not drag a lane down to m1/m2
    const sideEdge = layout.rows[2].edges.find((e) => e.to === 'unloaded-parent');
    expect(sideEdge).toMatchObject({ boundary: true, y1: 50, y2: 88 });
    expect(layout.rows[3].column).toBe(0);
    expect(layout.rows[3].width).toBe(18);
    expect(layout.rows[0].color).toBe(0);
    expect(layout.rows[2].color).not.toBe(0);
  });

  it('folds linear chains >= 2 into expandable skeleton nodes in smartlog mode', () => {
    const commits = [
      c('head', ['l1'], ['HEAD -> main']),
      c('l1', ['l2']),
      c('l2', ['l3']),
      c('l3', ['base']),
      c('base', [], ['tag: v1']),
    ];
    const collapsed = GitGraphLayout.computeSmartlog(commits);
    expect(collapsed.items.map((i) => i.kind)).toEqual(['commit', 'collapsed', 'commit']);
    expect(collapsed.items[1]).toMatchObject({ count: 3, id: 'l1..l3' });
    expect(collapsed.rows[1].collapsed).toBe(true);
    verifyRowContinuity(collapsed.rows);

    const expanded = GitGraphLayout.computeSmartlog(commits, { expandedIds: new Set(['l1..l3']) });
    expect(expanded.items.every((i) => i.kind === 'commit')).toBe(true);
    expect(expanded.items).toHaveLength(5);
  });

  it('shows first-parent milestones and expands merged side commits inline', () => {
    const commits = [
      c('m2', ['m1', 'f2'], ['HEAD -> main']),
      c('f2', ['f1']),
      c('f1', ['m1']),
      c('m1', ['root']),
      c('root', []),
    ];
    const collapsed = GitGraphLayout.computeFirstParent(commits);
    expect(collapsed.items.map((i) => [i.kind, i.commit.hash, i.mergedCount])).toEqual([
      ['commit', 'm2', 2],
      ['commit', 'm1', 0],
      ['commit', 'root', 0],
    ]);

    const expanded = GitGraphLayout.computeFirstParent(commits, { expandedMerges: new Set(['m2']) });
    expect(expanded.items.map((i) => [i.kind, i.commit.hash])).toEqual([
      ['commit', 'm2'],
      ['subcommit', 'f2'],
      ['subcommit', 'f1'],
      ['commit', 'm1'],
      ['commit', 'root'],
    ]);
  });

  it('assigns fixed semantic lanes and collapses origin/releases/* into one lane', () => {
    const commits = [
      c('h1', ['h0'], ['HEAD -> main']),
      c('feat1', ['h0'], ['feat/ui']),
      c('rel1', ['h0'], ['origin/releases/20260101']),
      c('rel2', ['h0'], ['origin/releases/20260102']),
      c('h0', []),
    ];
    const lanes = GitGraphLayout.computeSemanticLanes(commits);
    expect(lanes.laneHeaders.map((h) => h.label)).toEqual(['main', 'feat/ui', 'releases/*']);
    expect(lanes.rows[0].column).toBe(0);
    expect(lanes.rows[1].column).toBe(1);
    expect(lanes.rows[2].column).toBe(2);
    expect(lanes.rows[3].column).toBe(2);
  });

  it('computes full lineage tracing and branch containment pills', () => {
    const commits = [
      c('tip', ['mid', 'side'], ['HEAD -> main', 'tag: v2']),
      c('side', ['base'], ['origin/releases/r1']),
      c('mid', ['base']),
      c('base', [], []),
    ];
    const lineage = GitGraphLayout.computeLineage(commits, 'mid');
    expect([...lineage.hashes].sort()).toEqual(['base', 'mid', 'tip']);
    expect([...lineage.ancestors].sort()).toEqual(['base', 'mid']);
    expect(lineage.isTracedEdge(['tip'], 'mid')).toBe(true);
    expect(lineage.isTracedEdge(['side'], 'base')).toBe(false);
    expect(lineage.isAncestorEdge(['mid'], 'base')).toBe(true);
    expect(lineage.isAncestorEdge(['tip'], 'mid')).toBe(false);
    expect(lineage.isAncestorEdge(['side'], 'base')).toBe(false);

    const contain = GitGraphLayout.computeContainment(commits, 'base');
    expect(contain.core).toEqual(['main']);
    expect(contain.releasesCount).toBe(1);
    expect(contain.tags).toEqual(['v2']);
  });

  it('summarizes co-located local/remote branches, absorbs <remote>/HEAD, and preserves detached HEAD', () => {
    const merged = GitGraphLayout.summarizeRefs(
      ['origin/master', 'HEAD -> master', 'origin/HEAD'],
      { remotes: ['origin'], upstream: 'origin/master' },
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      kind: 'local',
      name: 'master',
      isHead: true,
      isDetached: false,
      syncedRemotes: ['origin'],
      absorbedRemoteHeads: ['origin/HEAD'],
    });

    const detached = GitGraphLayout.summarizeRefs(
      ['origin/master', 'master', 'HEAD', 'origin/HEAD', 'tag: v1.0'],
      { remotes: ['origin'] },
    );
    expect(detached.map((e) => [e.kind, e.name, e.isHead, e.syncedRemotes])).toEqual([
      ['detached-head', 'HEAD', true, []],
      ['local', 'master', false, ['origin']],
      ['tag', 'v1.0', false, []],
    ]);
    expect(detached[1].absorbedRemoteHeads).toEqual(['origin/HEAD']);

    const slashBranch = GitGraphLayout.summarizeRefs(
      ['feat/ui', 'origin/feat/ui'],
      { remotes: ['origin'] },
    );
    expect(slashBranch).toHaveLength(1);
    expect(slashBranch[0]).toMatchObject({
      kind: 'local',
      name: 'feat/ui',
      syncedRemotes: ['origin'],
    });

    const localSlashOnly = GitGraphLayout.summarizeRefs(['feat/ui'], { remotes: ['origin'] });
    expect(localSlashOnly).toHaveLength(1);
    expect(localSlashOnly[0]).toMatchObject({ kind: 'local', name: 'feat/ui', syncedRemotes: [] });

    const remoteHeadOnly = GitGraphLayout.summarizeRefs(['origin/HEAD'], { remotes: ['origin'] });
    expect(remoteHeadOnly).toHaveLength(1);
    expect(remoteHeadOnly[0]).toMatchObject({ kind: 'remote', name: 'origin/HEAD', remote: 'origin', branch: 'HEAD' });
  });

  it('falls back to options.headHash for mainline coloring when refs lack HEAD', () => {
    const commits = [
      c('feature', ['main']),
      c('main', ['root']),
      c('root', []),
      c('unrelated', []),
    ];
    const layout = GitGraphLayout.computeGraph(commits, { mode: 'compact', headHash: 'main' });
    expect(layout.rows[0].color).not.toBe(0);
    expect(layout.rows[1].color).toBe(0);
    expect(layout.rows[2].color).toBe(0);
  });
});
