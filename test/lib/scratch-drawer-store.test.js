import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ScratchDrawerStore,
  windowNoteKey,
  MAX_CLIP_BYTES,
  MAX_UNPINNED_CLIPS,
  MAX_WINDOW_NOTES,
  MAX_SNIPPETS,
  MAX_RECENT_WORDS,
} from '../../lib/scratch-drawer/store.js';

describe('ScratchDrawerStore', () => {
  let dir, file;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anymux-sd-store-'));
    file = join(dir, 'scratch-drawer.json');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('recovers cleanly from corrupt JSON on disk and persists atomic updates', async () => {
    await writeFile(file, '{corrupt json', 'utf8');
    const store = new ScratchDrawerStore(file);
    const snap = await store.load();
    expect(snap.version).toBe(1);
    expect(snap.revision).toBe(0);
    expect(snap.snippets.length).toBeGreaterThan(0); // starter snippets seeded on empty state

    const res = await store.applyPatch({ globalNote: { text: 'hello' } });
    expect(res.revision).toBe(1);
    const reloaded = new ScratchDrawerStore(file);
    await reloaded.load();
    expect(reloaded.getSnapshot().globalNote.text).toBe('hello');
  });

  it('merges concurrent item-level ops on clipRing/snippets/promptQueue without clobbering and enforces LRU caps', async () => {
    const store = new ScratchDrawerStore(file);
    await store.load();
    await store.applyPatch({ clipOps: [{ op: 'upsert', item: { id: 'c1', text: 'one', from: 'local', pinned: true } }] });
    await store.applyPatch({ clipOps: [{ op: 'upsert', item: { id: 'c2', text: 'two', from: 'gpu-1', pinned: false } }] });
    expect(store.getSnapshot().clipRing.map((c) => c.id)).toEqual(['c2', 'c1']);

    // Exceed 30 unpinned clips: pinned item c1 survives, oldest unpinned evicted
    const bulk = Array.from({ length: 35 }, (_, i) => ({
      op: 'upsert',
      item: { id: `u${i}`, text: `t${i}`, from: 'local', pinned: false, updatedAt: 1000 + i },
    }));
    await store.applyPatch({ clipOps: bulk });
    const clips = store.getSnapshot().clipRing;
    expect(clips.some((c) => c.id === 'c1')).toBe(true);
    expect(clips.filter((c) => !c.pinned)).toHaveLength(30);

    // Concurrent item-level ops on promptQueue and snippets serialize without clobbering
    await Promise.all([
      store.applyPatch({ promptOps: [{ op: 'upsert', item: { id: 'p1', text: 'first prompt' } }] }),
      store.applyPatch({ promptOps: [{ op: 'upsert', item: { id: 'p2', text: 'second prompt', sent: true } }] }),
      store.applyPatch({ snippetOps: [{ op: 'upsert', item: { id: 's1', title: 'Ports', text: 'lsof -i :{{port}}' } }] }),
    ]);
    const snap = store.getSnapshot();
    expect(snap.promptQueue.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(snap.snippets.some((s) => s.id === 's1')).toBe(true);

    // Reorder and delete ops
    await store.applyPatch({
      promptOps: [{ op: 'reorder', ids: ['p2', 'p1'] }],
      snippetOps: [{ op: 'delete', id: 's1' }],
    });
    expect(store.getSnapshot().promptQueue.map((p) => p.id)).toEqual(['p2', 'p1']);
    expect(store.getSnapshot().snippets.some((s) => s.id === 's1')).toBe(false);
  });

  it('migrates local windowNotes on session-protection/restored and lazily remaps remote notes by sessionName+windowName', async () => {
    const store = new ScratchDrawerStore(file);
    await store.load();
    await store.applyPatch({
      windowNote: { serverId: 'local', instanceId: 'old-1', windowId: '@1', sessionName: 'work', windowIndex: 0, windowName: 'api', text: 'draft-a' },
    });
    const migrated = await store.migrateRestoredWindows('local', 'new-2', [{ oldWindowId: '@1', newWindowId: '@9', sessionName: 'work', windowName: 'api' }]);
    expect(migrated.migrated).toBe(1);
    expect(store.resolveWindowNote({ serverId: 'local', instanceId: 'new-2', windowId: '@9' })?.note.text).toBe('draft-a');

    // Also supports origWindowId and (sessionName, windowIndex) fallback from session-protection/restored
    await store.applyPatch({
      windowNote: { serverId: 'local', instanceId: 'new-2', windowId: '@10', sessionName: 'ops', windowIndex: 2, windowName: 'logs', text: 'draft-b' },
    });
    const migrated2 = await store.migrateRestoredWindows('local', 'new-3', [
      { origWindowId: '@9', newWindowId: '@19', sessionName: 'work', windowIndex: 0, windowName: 'api' },
      { newWindowId: '@20', sessionName: 'ops', windowIndex: 2, windowName: 'renamed' },
    ]);
    expect(migrated2.migrated).toBe(2);
    expect(store.resolveWindowNote({ serverId: 'local', instanceId: 'new-3', windowId: '@19' })?.note.text).toBe('draft-a');
    expect(store.resolveWindowNote({ serverId: 'local', instanceId: 'new-3', windowId: '@20' })?.note.text).toBe('draft-b');

    await store.applyPatch({
      windowNote: { serverId: 'gpu-1', instanceId: 'r-old', windowId: '@2', sessionName: 'train', windowIndex: 1, windowName: 'logs', text: 'remote-draft' },
    });
    const fallback = store.resolveWindowNote({ serverId: 'gpu-1', instanceId: 'r-new', windowId: '@8', sessionName: 'train', windowName: 'logs' });
    expect(fallback?.note.text).toBe('remote-draft');
    expect(windowNoteKey('gpu-1', 'r-old', '@2')).toBe(fallback?.key);
  });

  it('rejects oversized clip items (> 32 KiB) and caps windowNotes at 60 and snippets at 200', async () => {
    expect(MAX_CLIP_BYTES).toBe(32 * 1024);
    expect(MAX_UNPINNED_CLIPS).toBe(30);
    expect(MAX_WINDOW_NOTES).toBe(60);
    expect(MAX_SNIPPETS).toBe(200);
    expect(MAX_RECENT_WORDS).toBe(12);

    const store = new ScratchDrawerStore(file);
    await store.load();
    await expect(store.applyPatch({
      clipOps: [{ op: 'upsert', item: { id: 'big', text: 'x'.repeat(33 * 1024), from: 'local' } }],
    })).rejects.toThrow(/32/);

    // Cap windowNotes at 60 (evicting oldest updatedAt)
    for (let i = 0; i < 65; i += 1) {
      await store.applyPatch({
        windowNote: {
          serverId: 'local',
          instanceId: 'inst-1',
          windowId: `@${i}`,
          sessionName: 's',
          windowName: `w${i}`,
          text: `note-${i}`,
          updatedAt: 5000 + i,
        },
      });
    }
    const notesAfter = store.getSnapshot().windowNotes;
    expect(Object.keys(notesAfter)).toHaveLength(60);
    expect(notesAfter[windowNoteKey('local', 'inst-1', '@0')]).toBeUndefined();
    expect(notesAfter[windowNoteKey('local', 'inst-1', '@64')]?.text).toBe('note-64');

    // Cap snippets at 200 and recentWords at 12
    const manySnippets = Array.from({ length: 210 }, (_, i) => ({
      op: 'upsert',
      item: { id: `sn-${i}`, title: `S${i}`, text: `echo ${i}`, updatedAt: 2000 + i },
    }));
    const manyWords = Array.from({ length: 20 }, (_, i) => `word${i}`);
    await store.applyPatch({ snippetOps: manySnippets, recentWords: manyWords });
    const snap = store.getSnapshot();
    expect(snap.snippets).toHaveLength(200);
    expect(snap.recentWords).toHaveLength(12);
  });
});
