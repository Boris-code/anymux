import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { replaceFile } from '../atomic-file.js';
import { AppError, ErrorCode } from '../servers/errors.js';

export const SCRATCH_STATE_VERSION = 1;
export const MAX_CLIP_BYTES = 32 * 1024;
export const MAX_UNPINNED_CLIPS = 30;
export const MAX_WINDOW_NOTES = 60;
export const MAX_SNIPPETS = 200;
export const MAX_RECENT_WORDS = 12;
export const MAX_PROMPTS = 200;
export const MAX_NOTE_BYTES = 256 * 1024;

const CONTROL_RE = /[\x00-\x1f\x7f]/;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const VALID_TABS = new Set(['scratchpad', 'lookup', 'shell', 'clips']);
const VALID_SCOPES = new Set(['window', 'global', 'prompts']);

const STARTER_SNIPPETS = [
  {
    id: 'starter-ports',
    title: '查看端口占用',
    text: 'lsof -nP -iTCP:{{port}} -sTCP:LISTEN',
    tags: ['network', 'debug'],
    useCount: 0,
    pinned: false,
  },
  {
    id: 'starter-git-log',
    title: 'Git 最近提交摘要',
    text: 'git log --oneline -n {{count}} --graph --decorate',
    tags: ['git'],
    useCount: 0,
    pinned: false,
  },
  {
    id: 'starter-disk-top',
    title: '查找大文件 (Top 10)',
    text: 'du -ah {{dir}} 2>/dev/null | sort -rh | head -n 10',
    tags: ['disk', 'shell'],
    useCount: 0,
    pinned: false,
  },
  {
    id: 'starter-agent-review',
    title: 'Agent 代码审阅 Prompt',
    text: '请检查当前工作区改动：1) 边界条件与错误处理 2) 潜在并发/竞态 3) 测试覆盖缺口，先给结论再列文件行号。',
    tags: ['prompt', 'review'],
    useCount: 0,
    pinned: false,
  },
];

function validationError(message) {
  return new AppError(ErrorCode.VALIDATION_ERROR, message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normalizeId(value, maxLen = 128) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_RE.test(trimmed)) return '';
  return trimmed;
}

function normalizeTextLine(value, maxLen = 256) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function normalizeWindowIndex(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 ? num : String(value).slice(0, 32);
}

function normalizeTimestamp(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function assertTextWithinBytes(text, maxBytes, label) {
  if (typeof text !== 'string') {
    throw validationError(`${label} must be a string`);
  }
  if (text.includes('\x00')) {
    throw validationError(`${label} must not contain NUL bytes`);
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw validationError(`${label} exceeds ${Math.round(maxBytes / 1024)} KiB limit`);
  }
}

export function windowNoteKey(serverId = 'local', instanceId = '', windowId = '') {
  const sid = normalizeTextLine(String(serverId || 'local'), 128) || 'local';
  const inst = normalizeTextLine(String(instanceId || ''), 128);
  const wid = normalizeTextLine(String(windowId || ''), 64);
  return `${sid}::${inst}::${wid}`;
}

function defaultPrefs() {
  return {
    activeTab: 'scratchpad',
    scope: 'window',
    height: 340,
    translucent: false,
    pinned: false,
    followCwd: true,
  };
}

function seedStarterSnippets(now) {
  return STARTER_SNIPPETS.map((s) => ({
    ...s,
    tags: [...s.tags],
    createdAt: now,
    updatedAt: now,
  }));
}

function emptyState(now = 0) {
  return {
    version: SCRATCH_STATE_VERSION,
    revision: 0,
    prefs: defaultPrefs(),
    globalNote: { text: '', updatedAt: 0 },
    windowNotes: {},
    promptQueue: [],
    snippets: seedStarterSnippets(now),
    clipRing: [],
    recentWords: [],
  };
}

function sanitizePrefs(raw, base = defaultPrefs()) {
  if (!isPlainObject(raw)) return base;
  const next = { ...base };
  if (VALID_TABS.has(raw.activeTab)) next.activeTab = raw.activeTab;
  if (VALID_SCOPES.has(raw.scope)) next.scope = raw.scope;
  if (raw.height !== undefined) {
    const h = Number(raw.height);
    if (!Number.isFinite(h)) throw validationError('Invalid prefs.height');
    next.height = Math.max(200, Math.min(2000, Math.round(h)));
  }
  if (raw.translucent !== undefined) next.translucent = Boolean(raw.translucent);
  if (raw.pinned !== undefined) next.pinned = Boolean(raw.pinned);
  if (raw.followCwd !== undefined) next.followCwd = Boolean(raw.followCwd);
  return next;
}

function normalizePromptItem(raw, now, existing = null) {
  if (!isPlainObject(raw)) throw validationError('Invalid prompt item');
  const id = normalizeId(raw.id) || existing?.id || `pr_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const text = raw.text !== undefined ? raw.text : (existing?.text ?? '');
  assertTextWithinBytes(text, MAX_CLIP_BYTES, 'Prompt item text');
  return {
    id,
    text,
    sent: raw.sent !== undefined ? Boolean(raw.sent) : (raw.done !== undefined ? Boolean(raw.done) : Boolean(existing?.sent)),
    createdAt: existing ? existing.createdAt : normalizeTimestamp(raw.createdAt, now),
    updatedAt: normalizeTimestamp(raw.updatedAt, now),
  };
}

function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const tag of raw) {
    if (typeof tag !== 'string') continue;
    const clean = normalizeTextLine(tag, 32);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeSnippetItem(raw, now, existing = null) {
  if (!isPlainObject(raw)) throw validationError('Invalid snippet item');
  const id = normalizeId(raw.id) || existing?.id || `sn_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const rawTitle = raw.title !== undefined ? raw.title : (existing?.title ?? '');
  if (typeof rawTitle !== 'string') throw validationError('Snippet title must be a string');
  const title = normalizeTextLine(rawTitle, 200);
  const rawText = raw.text ?? raw.body ?? raw.command ?? existing?.text ?? '';
  assertTextWithinBytes(rawText, MAX_CLIP_BYTES, 'Snippet text');
  const tags = raw.tags !== undefined ? normalizeTags(raw.tags) : (existing ? [...existing.tags] : []);
  const rawUseCount = raw.useCount !== undefined ? Number(raw.useCount) : (existing?.useCount ?? 0);
  const useCount = Number.isInteger(rawUseCount) && rawUseCount >= 0 ? rawUseCount : (existing?.useCount ?? 0);
  return {
    id,
    title,
    text: rawText,
    tags,
    useCount,
    pinned: raw.pinned !== undefined ? Boolean(raw.pinned) : Boolean(existing?.pinned),
    createdAt: existing ? existing.createdAt : normalizeTimestamp(raw.createdAt, now),
    updatedAt: normalizeTimestamp(raw.updatedAt, now),
  };
}

function normalizeClipItem(raw, now, existing = null) {
  if (!isPlainObject(raw)) throw validationError('Invalid clip item');
  const id = normalizeId(raw.id) || existing?.id || `cl_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const text = raw.text !== undefined ? raw.text : (existing?.text ?? '');
  assertTextWithinBytes(text, MAX_CLIP_BYTES, 'Clip item');
  const rawFrom = raw.from !== undefined ? raw.from : (existing?.from ?? 'local');
  if (typeof rawFrom !== 'string') throw validationError('Clip item from must be a string');
  const from = normalizeTextLine(rawFrom, 128) || 'local';
  const rawPaneId = raw.paneId !== undefined ? raw.paneId : (existing?.paneId ?? null);
  const paneId = typeof rawPaneId === 'string' && /^%\d+$/.test(rawPaneId) ? rawPaneId : null;
  return {
    id,
    text,
    from,
    paneId,
    pinned: raw.pinned !== undefined ? Boolean(raw.pinned) : Boolean(existing?.pinned),
    createdAt: existing ? existing.createdAt : normalizeTimestamp(raw.createdAt, now),
    updatedAt: normalizeTimestamp(raw.updatedAt, now),
  };
}

function normalizeRecentWords(words) {
  if (!Array.isArray(words)) throw validationError('recentWords must be an array');
  const out = [];
  const seen = new Set();
  for (const w of words) {
    if (typeof w !== 'string') continue;
    const clean = normalizeTextLine(w, 80);
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
    if (out.length >= MAX_RECENT_WORDS) break;
  }
  return out;
}

function enforceClipCap(list) {
  const unpinned = [];
  for (let i = 0; i < list.length; i += 1) {
    if (!list[i].pinned) {
      unpinned.push({ index: i, updatedAt: list[i].updatedAt || 0 });
    }
  }
  if (unpinned.length <= MAX_UNPINNED_CLIPS) return list;
  // Evict oldest updatedAt first; on equal timestamps, evict entries further toward the tail.
  unpinned.sort((a, b) => (a.updatedAt - b.updatedAt) || (b.index - a.index));
  const drop = new Set(unpinned.slice(0, unpinned.length - MAX_UNPINNED_CLIPS).map((e) => e.index));
  return list.filter((_, idx) => !drop.has(idx));
}

function enforceListCap(list, max) {
  if (list.length <= max) return list;
  const ranked = list.map((item, index) => ({ index, updatedAt: item.updatedAt || 0, pinned: Boolean(item.pinned) }));
  // Keep pinned items when possible; evict oldest unpinned first.
  ranked.sort((a, b) => (Number(a.pinned) - Number(b.pinned)) || (a.updatedAt - b.updatedAt) || (a.index - b.index));
  const drop = new Set(ranked.slice(0, list.length - max).map((e) => e.index));
  return list.filter((_, idx) => !drop.has(idx));
}

function enforceWindowNotesCap(windowNotes, protectedKey = null) {
  const keys = Object.keys(windowNotes);
  if (keys.length <= MAX_WINDOW_NOTES) return;
  const ranked = keys
    .filter((k) => k !== protectedKey)
    .map((key, index) => ({ key, index, updatedAt: windowNotes[key]?.updatedAt || 0 }));
  ranked.sort((a, b) => (a.updatedAt - b.updatedAt) || (a.index - b.index));
  const excess = keys.length - MAX_WINDOW_NOTES;
  for (let i = 0; i < excess && i < ranked.length; i += 1) {
    delete windowNotes[ranked[i].key];
  }
}

function applyItemOps(list, ops, { normalize, prependNew = false, now }) {
  if (!Array.isArray(ops)) throw validationError('Item ops must be an array');
  let next = [...list];
  let changed = false;

  for (const op of ops) {
    if (!isPlainObject(op) || typeof op.op !== 'string') {
      throw validationError('Invalid item op');
    }
    if (op.op === 'upsert') {
      const rawItem = isPlainObject(op.item) ? op.item : null;
      if (!rawItem) throw validationError('Upsert op requires item object');
      const targetId = normalizeId(rawItem.id);
      const existingIdx = targetId ? next.findIndex((item) => item.id === targetId) : -1;
      const existing = existingIdx >= 0 ? next[existingIdx] : null;
      const normalized = normalize(rawItem, now, existing);
      if (existingIdx >= 0) {
        if (JSON.stringify(next[existingIdx]) !== JSON.stringify(normalized)) {
          next[existingIdx] = normalized;
          changed = true;
        }
      } else {
        if (typeof op.index === 'number' && Number.isInteger(op.index) && op.index >= 0 && op.index <= next.length) {
          next.splice(op.index, 0, normalized);
        } else if (prependNew) {
          next.unshift(normalized);
        } else {
          next.push(normalized);
        }
        changed = true;
      }
    } else if (op.op === 'delete' || op.op === 'remove') {
      const id = normalizeId(op.id);
      if (!id) throw validationError('Delete op requires valid id');
      const before = next.length;
      next = next.filter((item) => item.id !== id);
      if (next.length !== before) changed = true;
    } else if (op.op === 'reorder') {
      const ids = Array.isArray(op.ids) ? op.ids : (Array.isArray(op.order) ? op.order : null);
      if (!ids) throw validationError('Reorder op requires ids array');
      const rank = new Map();
      ids.forEach((id, idx) => {
        const clean = normalizeId(id);
        if (clean && !rank.has(clean)) rank.set(clean, idx);
      });
      const reordered = next
        .map((item, idx) => ({ item, at: rank.has(item.id) ? rank.get(item.id) : ids.length + idx }))
        .sort((a, b) => a.at - b.at)
        .map((entry) => entry.item);
      if (JSON.stringify(reordered.map((i) => i.id)) !== JSON.stringify(next.map((i) => i.id))) {
        next = reordered;
        changed = true;
      }
    } else {
      throw validationError(`Unsupported op: ${op.op}`);
    }
  }

  return { list: next, changed };
}

function sanitizeLoadedWindowNote(raw, now) {
  if (!isPlainObject(raw)) return null;
  const serverId = normalizeTextLine(String(raw.serverId || 'local'), 128) || 'local';
  const instanceId = normalizeTextLine(String(raw.instanceId || ''), 128);
  const windowId = normalizeId(raw.windowId, 64);
  if (!windowId || typeof raw.text !== 'string') return null;
  try {
    assertTextWithinBytes(raw.text, MAX_NOTE_BYTES, 'Window note');
  } catch {
    return null;
  }
  const key = windowNoteKey(serverId, instanceId, windowId);
  return {
    key,
    note: {
      serverId,
      instanceId,
      windowId,
      sessionName: normalizeTextLine(raw.sessionName || '', 128),
      windowIndex: normalizeWindowIndex(raw.windowIndex),
      windowName: normalizeTextLine(raw.windowName || '', 128),
      text: raw.text,
      updatedAt: normalizeTimestamp(raw.updatedAt, now),
    },
  };
}

function sanitizeLoadedState(parsed, now) {
  const next = emptyState(now);
  next.snippets = []; // Preserve persisted snippets list (even if empty) on valid state
  next.revision = Number.isInteger(parsed.revision) && parsed.revision >= 0 ? parsed.revision : 0;
  try {
    next.prefs = sanitizePrefs(parsed.prefs, defaultPrefs());
  } catch {
    next.prefs = defaultPrefs();
  }
  if (isPlainObject(parsed.globalNote) && typeof parsed.globalNote.text === 'string') {
    try {
      assertTextWithinBytes(parsed.globalNote.text, MAX_NOTE_BYTES, 'Global note');
      next.globalNote = {
        text: parsed.globalNote.text,
        updatedAt: normalizeTimestamp(parsed.globalNote.updatedAt, 0),
      };
    } catch { /* keep default empty globalNote */ }
  }
  if (isPlainObject(parsed.windowNotes)) {
    for (const rawNote of Object.values(parsed.windowNotes)) {
      const sanitized = sanitizeLoadedWindowNote(rawNote, now);
      if (sanitized) next.windowNotes[sanitized.key] = sanitized.note;
    }
    enforceWindowNotesCap(next.windowNotes);
  }
  if (Array.isArray(parsed.promptQueue)) {
    const seen = new Set();
    for (const raw of parsed.promptQueue) {
      try {
        const item = normalizePromptItem(raw, now);
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        next.promptQueue.push(item);
      } catch { /* drop malformed */ }
    }
    next.promptQueue = enforceListCap(next.promptQueue, MAX_PROMPTS);
  }
  if (Array.isArray(parsed.snippets)) {
    const seen = new Set();
    for (const raw of parsed.snippets) {
      try {
        const item = normalizeSnippetItem(raw, now);
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        next.snippets.push(item);
      } catch { /* drop malformed */ }
    }
    next.snippets = enforceListCap(next.snippets, MAX_SNIPPETS);
  } else {
    next.snippets = seedStarterSnippets(now);
  }
  if (Array.isArray(parsed.clipRing)) {
    const seen = new Set();
    for (const raw of parsed.clipRing) {
      try {
        const item = normalizeClipItem(raw, now);
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        next.clipRing.push(item);
      } catch { /* drop malformed */ }
    }
    next.clipRing = enforceClipCap(next.clipRing);
  }
  if (Array.isArray(parsed.recentWords)) {
    try {
      next.recentWords = normalizeRecentWords(parsed.recentWords);
    } catch {
      next.recentWords = [];
    }
  }
  return next;
}

/**
 * Hub-side atomic JSON persistence for Scratch Drawer state.
 */
export class ScratchDrawerStore {
  constructor(filePath, { now = () => Date.now() } = {}) {
    this.filePath = filePath;
    this._now = now;
    this._state = emptyState(this._now());
    this._queue = Promise.resolve();
    this._writeSeq = 0;
    this._loaded = false;
  }

  async load() {
    const now = this._now();
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed) && parsed.version === SCRATCH_STATE_VERSION) {
        this._state = sanitizeLoadedState(parsed, now);
      } else {
        this._state = emptyState(now);
      }
    } catch {
      // Missing file (ENOENT) or corrupt JSON starts fresh rather than crashing startup.
      this._state = emptyState(now);
    }
    this._loaded = true;
    return this.getSnapshot();
  }

  getSnapshot() {
    return clone(this._state);
  }

  applyPatch(patch) {
    if (!isPlainObject(patch)) {
      return Promise.reject(validationError('Patch must be a plain object'));
    }
    return this._enqueue(async () => {
      const result = this._applyPatchUnsafe(patch);
      if (result.changed) await this._writeUnsafe();
      return result;
    });
  }

  _applyPatchUnsafe(patch) {
    const now = this._now();
    const next = clone(this._state);
    let changed = false;

    if (patch.prefs !== undefined) {
      const updatedPrefs = sanitizePrefs(patch.prefs, next.prefs);
      if (JSON.stringify(updatedPrefs) !== JSON.stringify(next.prefs)) {
        next.prefs = updatedPrefs;
        changed = true;
      }
    }

    if (patch.globalNote !== undefined) {
      const rawText = typeof patch.globalNote === 'string'
        ? patch.globalNote
        : (isPlainObject(patch.globalNote) ? patch.globalNote.text : undefined);
      assertTextWithinBytes(rawText, MAX_NOTE_BYTES, 'globalNote.text');
      if (rawText !== next.globalNote.text) {
        next.globalNote = { text: rawText, updatedAt: now };
        changed = true;
      }
    }

    if (patch.windowNote !== undefined) {
      if (!isPlainObject(patch.windowNote)) throw validationError('windowNote must be an object');
      const serverId = normalizeTextLine(String(patch.windowNote.serverId || 'local'), 128) || 'local';
      const instanceId = normalizeTextLine(String(patch.windowNote.instanceId || ''), 128);
      const windowId = normalizeId(patch.windowNote.windowId, 64);
      if (!windowId) throw validationError('windowNote.windowId is required');
      const key = windowNoteKey(serverId, instanceId, windowId);
      if (patch.windowNote.delete === true) {
        if (next.windowNotes[key]) {
          delete next.windowNotes[key];
          changed = true;
        }
      } else {
        const text = patch.windowNote.text ?? '';
        assertTextWithinBytes(text, MAX_NOTE_BYTES, 'windowNote.text');
        const prev = next.windowNotes[key];
        const entry = {
          serverId,
          instanceId,
          windowId,
          sessionName: patch.windowNote.sessionName !== undefined
            ? normalizeTextLine(String(patch.windowNote.sessionName || ''), 128)
            : (prev?.sessionName || ''),
          windowIndex: patch.windowNote.windowIndex !== undefined
            ? normalizeWindowIndex(patch.windowNote.windowIndex)
            : (prev?.windowIndex ?? null),
          windowName: patch.windowNote.windowName !== undefined
            ? normalizeTextLine(String(patch.windowNote.windowName || ''), 128)
            : (prev?.windowName || ''),
          text,
          updatedAt: normalizeTimestamp(patch.windowNote.updatedAt, now),
        };
        const same = prev
          && prev.text === entry.text
          && prev.sessionName === entry.sessionName
          && prev.windowIndex === entry.windowIndex
          && prev.windowName === entry.windowName;
        if (!same) {
          delete next.windowNotes[key];
          next.windowNotes[key] = entry;
          enforceWindowNotesCap(next.windowNotes, key);
          changed = true;
        }
      }
    }

    if (patch.recentWords !== undefined) {
      const normalized = normalizeRecentWords(patch.recentWords);
      if (JSON.stringify(normalized) !== JSON.stringify(next.recentWords)) {
        next.recentWords = normalized;
        changed = true;
      }
    }

    if (patch.promptOps !== undefined) {
      const res = applyItemOps(next.promptQueue, patch.promptOps, {
        normalize: normalizePromptItem,
        prependNew: false,
        now,
      });
      if (res.changed) {
        next.promptQueue = enforceListCap(res.list, MAX_PROMPTS);
        changed = true;
      }
    }

    if (patch.snippetOps !== undefined) {
      const res = applyItemOps(next.snippets, patch.snippetOps, {
        normalize: normalizeSnippetItem,
        prependNew: false,
        now,
      });
      if (res.changed) {
        next.snippets = enforceListCap(res.list, MAX_SNIPPETS);
        changed = true;
      }
    }

    if (patch.clipOps !== undefined) {
      const res = applyItemOps(next.clipRing, patch.clipOps, {
        normalize: normalizeClipItem,
        prependNew: true,
        now,
      });
      if (res.changed) {
        next.clipRing = enforceClipCap(res.list);
        changed = true;
      }
    }

    if (changed) {
      next.revision += 1;
      this._state = next;
    }

    return {
      revision: this._state.revision,
      state: this.getSnapshot(),
      changed,
    };
  }

  resolveWindowNote({ serverId = 'local', instanceId = '', windowId = '', sessionName = '', windowName = '', windowIndex = null } = {}) {
    const sid = normalizeTextLine(String(serverId || 'local'), 128) || 'local';
    const inst = normalizeTextLine(String(instanceId || ''), 128);
    const wid = normalizeId(windowId, 64);
    if (wid) {
      const exactKey = windowNoteKey(sid, inst, wid);
      if (this._state.windowNotes[exactKey]) {
        return { key: exactKey, note: clone(this._state.windowNotes[exactKey]) };
      }
    }
    const sName = normalizeTextLine(String(sessionName || ''), 128);
    const wName = normalizeTextLine(String(windowName || ''), 128);
    if (!sName || !wName) return null;

    let best = null;
    for (const [key, note] of Object.entries(this._state.windowNotes)) {
      if (note.serverId !== sid) continue;
      if (note.sessionName !== sName || note.windowName !== wName) continue;
      if (!best) {
        best = { key, note };
        continue;
      }
      const sameIdx = windowIndex != null && note.windowIndex != null && String(note.windowIndex) === String(windowIndex);
      const bestSameIdx = windowIndex != null && best.note.windowIndex != null && String(best.note.windowIndex) === String(windowIndex);
      if (sameIdx && !bestSameIdx) {
        best = { key, note };
      } else if (sameIdx === bestSameIdx && (note.updatedAt || 0) >= (best.note.updatedAt || 0)) {
        best = { key, note };
      }
    }
    return best ? { key: best.key, note: clone(best.note) } : null;
  }

  migrateRestoredWindows(serverId = 'local', newInstanceId = '', mappings = []) {
    const sid = normalizeTextLine(String(serverId || 'local'), 128) || 'local';
    const nextInst = normalizeTextLine(String(newInstanceId || ''), 128);
    if (!nextInst || !Array.isArray(mappings) || mappings.length === 0) {
      return Promise.resolve({ migrated: 0, revision: this._state.revision });
    }
    return this._enqueue(async () => {
      const now = this._now();
      const consumedKeys = new Set();
      let migrated = 0;

      const findCandidate = (predicate) => {
        let best = null;
        for (const [key, note] of Object.entries(this._state.windowNotes)) {
          if (consumedKeys.has(key)) continue;
          if (note.serverId !== sid || note.instanceId === nextInst) continue;
          if (!predicate(note)) continue;
          if (!best || (note.updatedAt || 0) >= (best.note.updatedAt || 0)) {
            best = { key, note };
          }
        }
        return best;
      };

      for (const map of mappings) {
        if (!isPlainObject(map)) continue;
        const newWinId = normalizeId(map.newWindowId, 64);
        if (!newWinId) continue;

        const srcWinId = normalizeId(map.origWindowId || map.oldWindowId, 64);
        const sName = normalizeTextLine(String(map.sessionName || ''), 128);
        const wName = normalizeTextLine(String(map.windowName || ''), 128);
        const wIdx = normalizeWindowIndex(map.windowIndex);

        let match = null;
        if (srcWinId) {
          match = findCandidate((note) => note.windowId === srcWinId && (!sName || !note.sessionName || note.sessionName === sName))
            || findCandidate((note) => note.windowId === srcWinId);
        }
        if (!match && sName && wIdx !== null) {
          match = findCandidate((note) => note.sessionName === sName && note.windowIndex !== null && String(note.windowIndex) === String(wIdx));
        }
        if (!match && sName && wName) {
          match = findCandidate((note) => note.sessionName === sName && note.windowName === wName);
        }
        if (!match) continue;

        consumedKeys.add(match.key);
        const destKey = windowNoteKey(sid, nextInst, newWinId);
        const existingDest = this._state.windowNotes[destKey];
        if (!existingDest || (!existingDest.text && match.note.text)) {
          delete this._state.windowNotes[destKey];
          this._state.windowNotes[destKey] = {
            serverId: sid,
            instanceId: nextInst,
            windowId: newWinId,
            sessionName: normalizeTextLine(String(map.restoredSessionName || map.sessionName || match.note.sessionName || ''), 128),
            windowIndex: wIdx !== null ? wIdx : match.note.windowIndex,
            windowName: wName || match.note.windowName,
            text: match.note.text,
            updatedAt: now,
          };
          delete this._state.windowNotes[match.key];
          migrated += 1;
        }
      }

      if (migrated > 0) {
        enforceWindowNotesCap(this._state.windowNotes);
        this._state.revision += 1;
        await this._writeUnsafe();
      }

      return { migrated, revision: this._state.revision };
    });
  }

  _enqueue(fn) {
    const next = this._queue.then(fn, fn);
    this._queue = next.catch(() => {});
    return next;
  }

  async _writeUnsafe() {
    await mkdir(dirname(this.filePath), { recursive: true, mode: DIR_MODE });
    const tmp = `${this.filePath}.${process.pid}.${++this._writeSeq}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(this._state), { mode: FILE_MODE });
      await replaceFile(tmp, this.filePath);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }
}
