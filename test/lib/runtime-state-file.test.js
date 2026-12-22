import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeStateFile, readJsonStateSync, writeJsonState } from '../../lib/runtime-state-file.js';

describe('runtime-state-file async persistence and content-equality skip', () => {
  it('writes asynchronously on schedule(), skips unchanged payloads (ignoring savedAt), and keeps sync flush() authoritative', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anymux-runtime-state-'));
    try {
      const filePath = join(dir, 'state.json');
      let state = { version: 1, savedAt: 1000, panes: { '%1': { status: 'done' } } };
      let serializeCalls = 0;

      const store = createRuntimeStateFile({
        filePath,
        debounceMs: 15,
        serialize: () => {
          serializeCalls += 1;
          return { ...state, savedAt: 1000 + serializeCalls * 100 };
        },
      });

      // Scheduled write persists asynchronously
      store.schedule();
      await new Promise((r) => setTimeout(r, 40));
      await store.whenIdle();
      const firstRead = readJsonStateSync(filePath);
      expect(firstRead.panes).toEqual({ '%1': { status: 'done' } });
      const firstStat = statSync(filePath);

      // Scheduling again with identical semantic payload (only savedAt changes) must NOT touch disk
      await new Promise((r) => setTimeout(r, 20));
      store.schedule();
      await new Promise((r) => setTimeout(r, 40));
      await store.whenIdle();
      const secondStat = statSync(filePath);
      expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);
      expect(secondStat.ino).toBe(firstStat.ino);

      // Mutating semantic payload triggers a real async atomic rename write
      state = { version: 1, savedAt: 2000, panes: { '%1': { status: 'working' } } };
      store.schedule();
      await new Promise((r) => setTimeout(r, 40));
      await store.whenIdle();
      expect(readJsonStateSync(filePath).panes).toEqual({ '%1': { status: 'working' } });

      // Sync flush() writes immediately and supersedes pending schedule
      state = { version: 1, savedAt: 3000, panes: { '%1': { status: 'idle' } } };
      store.schedule();
      expect(store.flush()).toBe(true);
      expect(JSON.parse(readFileSync(filePath, 'utf8')).panes).toEqual({ '%1': { status: 'idle' } });

      // Reloading into a new store seeds lastSavedSig so unchanged flush() skips disk rewrite
      const store2 = createRuntimeStateFile({
        filePath,
        debounceMs: 15,
        serialize: () => ({ ...state, savedAt: 9999 }),
      });
      expect(store2.load().panes).toEqual({ '%1': { status: 'idle' } });
      const beforeNoop = statSync(filePath);
      expect(store2.flush()).toBe(true);
      expect(statSync(filePath).ino).toBe(beforeNoop.ino);

      // Direct writeJsonState honors shouldCommit guard
      const aborted = await writeJsonState(filePath, { version: 1, panes: {} }, { shouldCommit: () => false });
      expect(aborted).toBe(false);
      expect(readJsonStateSync(filePath).panes).toEqual({ '%1': { status: 'idle' } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
