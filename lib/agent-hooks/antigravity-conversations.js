/**
 * Resolves an Antigravity (agy) child/subagent conversation ID back to its
 * root conversation ID using Antigravity's local metadata.
 *
 * Antigravity fires lifecycle hooks (including SessionStart) inside subagent
 * conversations with the child's own conversationId and no parent field in the
 * stdin payload. Parent links live in:
 *   1. `<appDataDir>/brain/<parent>/.system_generated/subagents/<child>.json`
 *   2. `<appDataDir>/conversation_summaries.db` (`parent_conversation_id`)
 */

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadBuiltinSqlite } from '../sqlite-json.js';

const MAX_ANCESTOR_DEPTH = 16;
const DEFAULT_ROOT_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_CACHE_ENTRIES = 2048;
const SQLITE_TIMEOUT_MS = 200;
const BRAIN_PATH_RE = /^(.+)[\\/]brain[\\/][^\\/]+(?:[\\/]|$)/;

function isSafeSegment(value) {
  return typeof value === 'string'
    && value.length > 0
    && value !== '.'
    && value !== '..'
    && !/[\\/\0]/.test(value);
}

function setBounded(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function inferAntigravityAppDataDir({
  appDataDir = '',
  transcriptPath = '',
  artifactDirectoryPath = '',
  home = null,
} = {}) {
  const explicit = typeof appDataDir === 'string' ? appDataDir.trim() : '';
  if (explicit) return explicit;
  for (const candidate of [transcriptPath, artifactDirectoryPath]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const match = BRAIN_PATH_RE.exec(candidate.trim());
    if (match?.[1]) return match[1];
  }
  return join(home || homedir(), '.gemini', 'antigravity-cli');
}

function hasSubagentFile(baseDir, parentId, childId) {
  return existsSync(join(baseDir, 'brain', parentId, '.system_generated', 'subagents', `${childId}.json`));
}

async function scanParentInBrain(baseDir, childId) {
  const brainDir = join(baseDir, 'brain');
  let entries;
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
    return '';
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === childId || !isSafeSegment(entry.name)) continue;
    if (hasSubagentFile(baseDir, entry.name, childId)) return entry.name;
  }
  return '';
}

export function createAntigravityConversationResolver({
  home = null,
  sqlite = undefined,
  now = () => Date.now(),
  rootCacheTtlMs = DEFAULT_ROOT_CACHE_TTL_MS,
  maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES,
} = {}) {
  const parentCache = new Map();
  const rootCache = new Map();

  async function lookupParentInDb(baseDir, childId) {
    const dbPath = join(baseDir, 'conversation_summaries.db');
    if (!existsSync(dbPath)) return '';
    const sqliteModule = sqlite === undefined ? await loadBuiltinSqlite() : sqlite;
    if (!sqliteModule?.DatabaseSync) return '';
    let db;
    try {
      db = new sqliteModule.DatabaseSync(dbPath, { readOnly: true, timeout: SQLITE_TIMEOUT_MS });
      const row = db
        .prepare('SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
        .get(childId);
      const parentId = typeof row?.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '';
      return isSafeSegment(parentId) && parentId !== childId ? parentId : '';
    } catch {
      return '';
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  async function resolveParent(childId, baseDir, knownParentIds, skipRootCache) {
    if (!isSafeSegment(childId)) return '';
    const cacheKey = `${baseDir}\0${childId}`;
    const cachedParent = parentCache.get(cacheKey);
    if (cachedParent) return cachedParent;

    // O(1) probe against known candidate parents before consulting the negative cache.
    if (Array.isArray(knownParentIds) && knownParentIds.length > 0) {
      const checked = new Set();
      for (const candidate of knownParentIds) {
        const parentId = typeof candidate === 'string' ? candidate.trim() : '';
        if (!parentId || parentId === childId || checked.has(parentId) || !isSafeSegment(parentId)) continue;
        checked.add(parentId);
        if (hasSubagentFile(baseDir, parentId, childId)) {
          rootCache.delete(cacheKey);
          setBounded(parentCache, cacheKey, parentId, maxCacheEntries);
          return parentId;
        }
      }
    }

    if (!skipRootCache && rootCacheTtlMs > 0) {
      const expiresAt = rootCache.get(cacheKey);
      if (expiresAt !== undefined && now() < expiresAt) return '';
    }

    const fromDb = await lookupParentInDb(baseDir, childId);
    if (fromDb) {
      rootCache.delete(cacheKey);
      setBounded(parentCache, cacheKey, fromDb, maxCacheEntries);
      return fromDb;
    }

    const fromBrain = await scanParentInBrain(baseDir, childId);
    if (fromBrain) {
      rootCache.delete(cacheKey);
      setBounded(parentCache, cacheKey, fromBrain, maxCacheEntries);
      return fromBrain;
    }

    if (!skipRootCache && rootCacheTtlMs > 0) {
      setBounded(rootCache, cacheKey, now() + rootCacheTtlMs, maxCacheEntries);
    }
    return '';
  }

  async function resolve(conversationId, {
    appDataDir = '',
    transcriptPath = '',
    artifactDirectoryPath = '',
    home: callHome = null,
    knownParentIds = [],
    skipRootCache = false,
  } = {}) {
    const raw = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!raw || !isSafeSegment(raw)) {
      return { conversationId: raw, parentConversationId: '', rootConversationId: raw, isChild: false };
    }
    const baseDir = inferAntigravityAppDataDir({
      appDataDir,
      transcriptPath,
      artifactDirectoryPath,
      home: callHome || home,
    });
    const visited = new Set([raw]);
    let current = raw;
    let firstParent = '';
    while (visited.size <= MAX_ANCESTOR_DEPTH) {
      const parent = await resolveParent(current, baseDir, knownParentIds, skipRootCache);
      if (!parent || visited.has(parent)) break;
      if (!firstParent) firstParent = parent;
      visited.add(parent);
      current = parent;
    }
    return {
      conversationId: raw,
      parentConversationId: firstParent,
      rootConversationId: current,
      isChild: current !== raw,
    };
  }

  return { resolve };
}
