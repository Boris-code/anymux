import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { defaultScanner } from '../agent-usage/incremental-scanner.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES_PER_PROVIDER = 300;
const SCAN_FILE_CONCURRENCY = 16;
const PROVIDERS = ['claude', 'codex', 'gemini', 'opencode'];

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function defaultDirs(overrides = {}) {
  const home = homedir();
  const hasSandboxOverride = Boolean(overrides.claudeDir || overrides.codexDir || overrides.geminiDir);
  return {
    claudeDir: overrides.claudeDir || join(home, '.claude', 'projects'),
    codexDir: overrides.codexDir || join(home, '.codex', 'sessions'),
    geminiDir: overrides.geminiDir || join(home, '.gemini', 'tmp'),
    opencodeDir: overrides.opencodeDir || (hasSandboxOverride ? '' : join(home, '.local', 'share', 'opencode', 'storage', 'session')),
  };
}

async function collectFiles(rootDir, matcher) {
  const found = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && matcher(entry.name, full)) {
        try {
          const st = await stat(full);
          if (st.size <= MAX_FILE_BYTES) {
            found.push({ path: full, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {
          /* ignore inaccessible entry */
        }
      }
    }
  }
  await walk(rootDir);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, MAX_FILES_PER_PROVIDER);
}

function extractText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item.text === 'string' && (!item.type || item.type === 'text' || item.type === 'input_text' || item.type === 'output_text')) {
        parts.push(item.text);
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

function summarizeTitle(text, fallback = '未命名会话') {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > 96 ? clean.slice(0, 96) + '…' : clean;
}

async function parseClaudeFile(fileInfo, includeTurns = false) {
  const scanned = await defaultScanner.scanClaude(fileInfo.path, {
    includeTurns,
    fileInfo,
    sizeLimit: MAX_FILE_BYTES,
  });
  if (!scanned) return null;
  const sessionId = scanned.session_id || basename(fileInfo.path, '.jsonl');
  const createdAt = scanned.createdAtMs ?? fileInfo.mtimeMs;
  const updatedAt = scanned.updatedAtMs ?? fileInfo.mtimeMs;
  const turnCount = includeTurns
    ? scanned.turns.length
    : ((scanned.user_message_count || 0) + (scanned.assistant_message_count || 0));

  return {
    session: {
      provider: 'claude',
      id: sessionId,
      title: scanned.first_prompt || basename(fileInfo.path, '.jsonl'),
      cwd: scanned.project_path || '',
      gitBranch: scanned.gitBranch || '',
      model: scanned.model || '',
      inputTokens: scanned.input_tokens || 0,
      outputTokens: scanned.output_tokens || 0,
      turnCount,
      createdAt,
      updatedAt,
      resumeCommand: `claude --resume ${sessionId}`,
      filePath: fileInfo.path,
    },
    turns: includeTurns ? scanned.turns : [],
  };
}

async function parseCodexFile(fileInfo, includeTurns = false) {
  const scanned = await defaultScanner.scanCodex(fileInfo.path, {
    includeTurns,
    fileInfo,
    sizeLimit: MAX_FILE_BYTES,
  });
  if (!scanned) return null;
  const sessionId = scanned.session_id || basename(fileInfo.path, '.jsonl');
  return {
    session: {
      provider: 'codex',
      id: sessionId,
      title: scanned.title || sessionId,
      cwd: scanned.project_path || '',
      gitBranch: scanned.gitBranch || '',
      model: scanned.model || '',
      inputTokens: scanned.vaultInputTokens || 0,
      outputTokens: scanned.vaultOutputTokens || 0,
      turnCount: includeTurns ? scanned.conversationTurns.length : (scanned.messageCount || 0),
      createdAt: scanned.createdAtMs ?? fileInfo.mtimeMs,
      updatedAt: scanned.updatedAtMs ?? fileInfo.mtimeMs,
      resumeCommand: `codex resume ${sessionId}`,
      filePath: fileInfo.path,
    },
    turns: includeTurns ? scanned.conversationTurns : [],
  };
}

function buildGeminiSessionFromDoc(doc, filePath, mtimeMs, includeTurns = false) {
  const sessionId = String(doc.sessionId || basename(filePath, '.json'));
  const cwd = String(doc.cwd || doc.projectPath || '');
  let model = String(doc.model || '');
  let title = '';
  let inputTokens = 0;
  let outputTokens = 0;
  const createdAt = doc.startTime ? (Date.parse(doc.startTime) || mtimeMs) : mtimeMs;
  const updatedAt = doc.lastUpdated ? (Date.parse(doc.lastUpdated) || mtimeMs) : mtimeMs;
  const turns = [];
  const messages = Array.isArray(doc.messages) ? doc.messages : [];

  for (const msg of messages) {
    if (msg.model) model = String(msg.model);
    if (msg.tokens) {
      inputTokens += Number(msg.tokens.input || msg.tokens.input_tokens || 0);
      outputTokens += Number(msg.tokens.output || msg.tokens.output_tokens || 0);
    }
    const role = msg.type === 'user' || msg.role === 'user' ? 'user'
      : (msg.type === 'gemini' || msg.type === 'model' || msg.role === 'assistant' ? 'assistant' : null);
    if (role) {
      const text = extractText(msg.content ?? msg.text);
      if (text) {
        if (role === 'user' && !title) title = summarizeTitle(text);
        if (includeTurns) turns.push({ role, text, timestamp: msg.timestamp ? (Date.parse(msg.timestamp) || updatedAt) : updatedAt });
      }
    }
  }

  return {
    session: {
      provider: 'gemini',
      id: sessionId,
      title: title || sessionId,
      cwd,
      gitBranch: '',
      model,
      inputTokens,
      outputTokens,
      turnCount: messages.length,
      createdAt,
      updatedAt,
      resumeCommand: `gemini --resume ${sessionId}`,
      filePath,
    },
    turns,
  };
}

async function parseGeminiFile(fileInfo, includeTurns = false) {
  if (!includeTurns) {
    return defaultScanner.scanJson(
      fileInfo.path,
      (doc, filePath, mtimeMs) => buildGeminiSessionFromDoc(doc, filePath, mtimeMs, false),
      { fileInfo, sizeLimit: MAX_FILE_BYTES },
    );
  }
  let doc;
  try {
    doc = JSON.parse(await readFile(fileInfo.path, 'utf8'));
  } catch {
    return null;
  }
  return buildGeminiSessionFromDoc(doc, fileInfo.path, fileInfo.mtimeMs, true);
}

function buildOpencodeSessionFromDoc(doc, filePath, mtimeMs, includeTurns = false) {
  const sessionId = String(doc.id || doc.sessionId || basename(filePath, '.json'));
  const cwd = String(doc.directory || doc.cwd || doc.projectPath || '');
  const model = String(doc.model || doc.modelID || '');
  const createdAt = Number(doc.time?.created || doc.createdAt || mtimeMs);
  const updatedAt = Number(doc.time?.updated || doc.updatedAt || mtimeMs);
  const turns = [];
  const messages = Array.isArray(doc.messages) ? doc.messages : [];
  let title = summarizeTitle(doc.title || '');
  let inputTokens = Number(doc.tokens?.input || 0);
  let outputTokens = Number(doc.tokens?.output || 0);

  for (const msg of messages) {
    if (msg?.tokens) {
      inputTokens += Number(msg.tokens.input || 0);
      outputTokens += Number(msg.tokens.output || 0);
    }
    const role = msg?.role === 'user' ? 'user' : (msg?.role === 'assistant' ? 'assistant' : null);
    if (role) {
      const text = extractText(msg.content ?? msg.text ?? msg.parts);
      if (text) {
        if (role === 'user' && !title) title = summarizeTitle(text);
        if (includeTurns) turns.push({ role, text, timestamp: Number(msg.timestamp || updatedAt) });
      }
    }
  }

  return {
    session: {
      provider: 'opencode',
      id: sessionId,
      title: title || sessionId,
      cwd,
      gitBranch: String(doc.branch || doc.gitBranch || ''),
      model,
      inputTokens,
      outputTokens,
      turnCount: messages.length,
      createdAt,
      updatedAt,
      resumeCommand: `opencode --session ${sessionId}`,
      filePath,
    },
    turns,
  };
}

async function parseOpencodeFile(fileInfo, includeTurns = false) {
  if (!includeTurns) {
    return defaultScanner.scanJson(
      fileInfo.path,
      (doc, filePath, mtimeMs) => buildOpencodeSessionFromDoc(doc, filePath, mtimeMs, false),
      { fileInfo, sizeLimit: MAX_FILE_BYTES },
    );
  }
  let doc;
  try {
    doc = JSON.parse(await readFile(fileInfo.path, 'utf8'));
  } catch {
    return null;
  }
  return buildOpencodeSessionFromDoc(doc, fileInfo.path, fileInfo.mtimeMs, true);
}

export async function parseSessionFile(provider, filePath, { includeTurns = false, maxTurns = null } = {}) {
  if (!PROVIDERS.includes(provider) || !filePath) return null;
  let fileInfo;
  if (typeof filePath === 'object' && filePath.path) {
    fileInfo = filePath;
  } else {
    let st;
    try {
      st = await stat(filePath);
    } catch {
      return null;
    }
    if (st.size > MAX_FILE_BYTES) return null;
    fileInfo = { path: filePath, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
  }
  let parsed = null;
  if (provider === 'claude') parsed = await parseClaudeFile(fileInfo, includeTurns);
  else if (provider === 'codex') parsed = await parseCodexFile(fileInfo, includeTurns);
  else if (provider === 'gemini') parsed = await parseGeminiFile(fileInfo, includeTurns);
  else if (provider === 'opencode') parsed = await parseOpencodeFile(fileInfo, includeTurns);
  if (!parsed) return null;
  if (includeTurns && maxTurns != null) {
    const cap = Math.max(1, Math.min(500, Number(maxTurns) || 100));
    return {
      session: parsed.session,
      turns: parsed.turns.slice(-cap),
    };
  }
  return parsed;
}

async function scanProvider(provider, dirs, { includeTurns = false } = {}) {
  let files = [];
  if (provider === 'claude') {
    files = await collectFiles(dirs.claudeDir, (name) => name.endsWith('.jsonl'));
  } else if (provider === 'codex') {
    files = await collectFiles(dirs.codexDir, (name) => name.endsWith('.jsonl'));
  } else if (provider === 'gemini') {
    files = await collectFiles(dirs.geminiDir, (name, full) => name.startsWith('session-') && name.endsWith('.json') && /[/\\]chats[/\\]/.test(full));
  } else if (provider === 'opencode' && dirs.opencodeDir) {
    files = await collectFiles(dirs.opencodeDir, (name) => name.endsWith('.json'));
  } else {
    return [];
  }
  const results = await mapWithConcurrency(files, SCAN_FILE_CONCURRENCY, (f) => (
    parseSessionFile(provider, f, { includeTurns }).catch(() => null)
  ));
  return results.filter(Boolean);
}

export async function scanSessions({ provider = '', q = '', cwd = '', limit = 50, ...dirOverrides } = {}) {
  const dirs = defaultDirs(dirOverrides);
  const targets = provider && PROVIDERS.includes(provider) ? [provider] : PROVIDERS;
  const parsed = (await Promise.all(targets.map((p) => scanProvider(p, dirs)))).flat().map((item) => item.session);

  const query = String(q || '').trim().toLowerCase();
  const cwdFilter = String(cwd || '').trim();
  const filtered = parsed.filter((s) => {
    if (cwdFilter && s.cwd && !s.cwd.startsWith(cwdFilter)) return false;
    if (!query) return true;
    return [s.id, s.title, s.cwd, s.gitBranch, s.model, s.provider].some((v) => String(v || '').toLowerCase().includes(query));
  });

  filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  const max = Math.max(1, Math.min(200, Number(limit) || 50));
  return filtered.slice(0, max);
}

export async function readSessionTranscript(provider, sessionId, { maxTurns = 100, filePath = '', vaultDb = null, ...dirOverrides } = {}) {
  if (!PROVIDERS.includes(provider) || !sessionId) return null;
  let knownPath = typeof filePath === 'string' ? filePath : '';
  if (!knownPath && vaultDb?.db) {
    try {
      const row = vaultDb.db.prepare('SELECT source_path FROM sessions WHERE key = ?').get(`${provider}:${sessionId}`);
      if (row?.source_path) knownPath = row.source_path;
    } catch { /* fallback to directory scan */ }
  }
  if (knownPath) {
    const direct = await parseSessionFile(provider, knownPath, { includeTurns: true, maxTurns }).catch(() => null);
    if (direct && direct.session.id === sessionId) return direct;
  }
  const dirs = defaultDirs(dirOverrides);
  const parsed = await scanProvider(provider, dirs, { includeTurns: false });
  const match = parsed.find((item) => item.session.id === sessionId);
  if (!match?.session?.filePath) return null;
  return parseSessionFile(provider, match.session.filePath, { includeTurns: true, maxTurns }).catch(() => null);
}

export async function summarizeVault(dirOverrides = {}) {
  const dirs = defaultDirs(dirOverrides);
  const all = (await Promise.all(PROVIDERS.map((p) => scanProvider(p, dirs)))).flat().map((item) => item.session);
  const byProvider = {
    claude: { sessions: 0, inputTokens: 0, outputTokens: 0 },
    codex: { sessions: 0, inputTokens: 0, outputTokens: 0 },
    gemini: { sessions: 0, inputTokens: 0, outputTokens: 0 },
    opencode: { sessions: 0, inputTokens: 0, outputTokens: 0 },
  };
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  for (const s of all) {
    const bucket = byProvider[s.provider];
    if (!bucket) continue;
    bucket.sessions += 1;
    bucket.inputTokens += s.inputTokens || 0;
    bucket.outputTokens += s.outputTokens || 0;
    totalInputTokens += s.inputTokens || 0;
    totalOutputTokens += s.outputTokens || 0;
  }

  return {
    totalSessions: all.length,
    totalInputTokens,
    totalOutputTokens,
    byProvider,
  };
}
