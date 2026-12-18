import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createAntigravityConversationResolver,
  inferAntigravityAppDataDir,
} from '../../lib/agent-hooks/antigravity-conversations.js';

const tempDirs = [];

function tempDir(prefix = 'anymux-agy-conv-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSubagentFile(appDataDir, parentId, childId) {
  const dir = join(appDataDir, 'brain', parentId, '.system_generated', 'subagents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${childId}.json`), JSON.stringify({ conversationId: childId }));
}

function writeSummariesDb(appDataDir, rows) {
  mkdirSync(appDataDir, { recursive: true });
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL DEFAULT ''
      );
    `);
    const insert = db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, parent_conversation_id) VALUES (?, ?)',
    );
    for (const [id, parentId] of rows) insert.run(id, parentId);
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('antigravity conversation root resolver', () => {
  it('infers appDataDir from transcriptPath / artifactDirectoryPath and falls back to home', () => {
    expect(inferAntigravityAppDataDir({
      transcriptPath: '/Users/me/.gemini/antigravity-cli/brain/c1/.system_generated/logs/transcript.jsonl',
    })).toBe('/Users/me/.gemini/antigravity-cli');
    expect(inferAntigravityAppDataDir({
      artifactDirectoryPath: 'C:\\Users\\me\\.gemini\\antigravity\\brain\\c1',
    })).toBe('C:\\Users\\me\\.gemini\\antigravity');
    expect(inferAntigravityAppDataDir({ home: '/Users/me' }))
      .toBe(join('/Users/me', '.gemini', 'antigravity-cli'));
  });

  it('resolves child conversations via knownParentIds, conversation_summaries.db, and brain subagents fallback', async () => {
    const home = tempDir();
    const appDataDir = join(home, '.gemini', 'antigravity-cli');
    writeSubagentFile(appDataDir, 'root-a', 'child-known');
    writeSubagentFile(appDataDir, 'root-b', 'child-scan-only');
    writeSummariesDb(appDataDir, [
      ['root-a', ''],
      ['root-c', ''],
      ['child-db-only', 'root-c'],
      ['child-scan-only', ''],
    ]);

    const resolver = createAntigravityConversationResolver({ home });

    expect(await resolver.resolve('child-known', { knownParentIds: ['root-a'] })).toEqual({
      conversationId: 'child-known',
      parentConversationId: 'root-a',
      rootConversationId: 'root-a',
      isChild: true,
    });
    expect(await resolver.resolve('child-db-only')).toEqual({
      conversationId: 'child-db-only',
      parentConversationId: 'root-c',
      rootConversationId: 'root-c',
      isChild: true,
    });
    expect(await resolver.resolve('child-scan-only')).toEqual({
      conversationId: 'child-scan-only',
      parentConversationId: 'root-b',
      rootConversationId: 'root-b',
      isChild: true,
    });
    expect(await resolver.resolve('root-a')).toEqual({
      conversationId: 'root-a',
      parentConversationId: '',
      rootConversationId: 'root-a',
      isChild: false,
    });
  });

  it('walks multi-level ancestry, guards against cycles, and rejects path traversal IDs', async () => {
    const home = tempDir();
    const appDataDir = join(home, '.gemini', 'antigravity-cli');
    writeSummariesDb(appDataDir, [
      ['root', ''],
      ['mid', 'root'],
      ['leaf', 'mid'],
      ['cyc-a', 'cyc-b'],
      ['cyc-b', 'cyc-a'],
    ]);

    const resolver = createAntigravityConversationResolver({ home });
    expect(await resolver.resolve('leaf')).toEqual({
      conversationId: 'leaf',
      parentConversationId: 'mid',
      rootConversationId: 'root',
      isChild: true,
    });
    const cyc = await resolver.resolve('cyc-a');
    expect(cyc.conversationId).toBe('cyc-a');
    expect(cyc.parentConversationId).toBe('cyc-b');
    expect(await resolver.resolve('../escape')).toEqual({
      conversationId: '../escape',
      parentConversationId: '',
      rootConversationId: '../escape',
      isChild: false,
    });
  });

  it('checks knownParentIds and skipRootCache even while a negative root cache entry is warm', async () => {
    let now = 1_000;
    const home = tempDir();
    const appDataDir = join(home, '.gemini', 'antigravity-cli');
    const resolver = createAntigravityConversationResolver({ home, now: () => now, rootCacheTtlMs: 30_000 });

    expect((await resolver.resolve('late-child')).isChild).toBe(false);
    writeSubagentFile(appDataDir, 'root-late', 'late-child');

    // Without hint or bypass, warm negative cache still holds
    expect((await resolver.resolve('late-child')).isChild).toBe(false);
    // With knownParentIds, O(1) check catches it immediately
    expect(await resolver.resolve('late-child', { knownParentIds: ['root-late'] })).toMatchObject({
      rootConversationId: 'root-late',
      isChild: true,
    });

    // skipRootCache also bypasses warm negative cache
    expect((await resolver.resolve('late-child-2')).isChild).toBe(false);
    writeSubagentFile(appDataDir, 'root-late', 'late-child-2');
    expect(await resolver.resolve('late-child-2', { skipRootCache: true })).toMatchObject({
      rootConversationId: 'root-late',
      isChild: true,
    });

    // Expiry refreshes negative cache
    expect((await resolver.resolve('late-child-3')).isChild).toBe(false);
    writeSubagentFile(appDataDir, 'root-late', 'late-child-3');
    now += 31_000;
    expect(await resolver.resolve('late-child-3')).toMatchObject({
      rootConversationId: 'root-late',
      isChild: true,
    });
  });
});
