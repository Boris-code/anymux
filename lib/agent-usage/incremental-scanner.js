// Unified incremental JSONL & cached session scanner shared across
// claude-usage, codex-usage, and session-vault.
// - Tracks { ino, size, mtimeMs, parsedBytes, state } per file path
// - Reads only appended bytes [parsedBytes, size) on matching inode & growth
// - Deduplicates Claude streaming chunks by message.id (max per token field)
// - Falls back cleanly when fsPromises.stat is absent under unit-test mocks

import { createReadStream } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { basename } from 'node:path';

const DEFAULT_MAX_FILES = 500;

function extractText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item.text === 'string'
        && (!item.type || item.type === 'text' || item.type === 'input_text' || item.type === 'output_text')) {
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

function textFromCodexContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => part?.text || part?.input_text?.text || '').join('').trim();
}

function createClaudeAccumulator(filePath, includeTurns = false) {
  return {
    filePath,
    hasTurns: Boolean(includeTurns),
    sessionId: basename(filePath, '.jsonl'),
    projectPath: '',
    gitBranch: '',
    version: '',
    title: '',
    first: Infinity,
    last: 0,
    lineSeq: 0,
    messages: new Map(),
    tools: new Set(),
    toolCounts: {},
    turns: includeTurns ? [] : null,
  };
}

function consumeClaudeRecord(acc, record) {
  if (!record || typeof record !== 'object') return;
  const msg = record.message || record;
  const role = record.type === 'user' || msg.role === 'user' ? 'user'
    : (record.type === 'assistant' || msg.role === 'assistant' ? 'assistant' : null);
  if (!role) return;

  if (record.sessionId || record.session_id) {
    acc.sessionId = String(record.sessionId || record.session_id);
  }
  if (record.cwd) acc.projectPath = String(record.cwd);
  if (record.gitBranch && !acc.gitBranch) acc.gitBranch = String(record.gitBranch);
  if (record.version && !acc.version) acc.version = String(record.version);

  const timestamp = Date.parse(record.timestamp || '');
  if (Number.isFinite(timestamp)) {
    acc.first = Math.min(acc.first, timestamp);
    acc.last = Math.max(acc.last, timestamp);
  }

  const messageObj = record.message || {};
  const id = messageObj.id || record.uuid || `line-${acc.lineSeq++}`;
  const prev = acc.messages.get(id) || {
    type: role,
    model: messageObj.model || msg.model || '',
    usage: {},
  };
  if (messageObj.model || msg.model) prev.model = String(messageObj.model || msg.model);

  const usageSrc = messageObj.usage || msg.usage || {};
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    prev.usage[key] = Math.max(prev.usage[key] || 0, Number(usageSrc[key]) || 0);
  }
  acc.messages.set(id, prev);

  for (const content of Array.isArray(messageObj.content) ? messageObj.content : []) {
    if (content?.type !== 'tool_use' || !content.name) continue;
    const toolId = content.id || `${id}:${content.name}`;
    if (acc.tools.has(toolId)) continue;
    acc.tools.add(toolId);
    acc.toolCounts[content.name] = (acc.toolCounts[content.name] || 0) + 1;
  }

  const text = extractText(msg.content ?? record.content);
  if (text) {
    if (role === 'user' && !acc.title) acc.title = summarizeTitle(text, '');
    if (acc.hasTurns && acc.turns) {
      acc.turns.push({
        role,
        text,
        timestamp: Number.isFinite(timestamp) ? timestamp : (acc.last || null),
      });
    }
  }
}

export function finalizeClaudeAccumulator(acc, filePath, mtimeMs = null) {
  const modelUsage = {};
  let model = '';
  let userCount = 0;
  let assistantCount = 0;

  for (const message of acc.messages.values()) {
    if (message.type === 'user') userCount += 1;
    else if (message.type === 'assistant') assistantCount += 1;
    if (message.type !== 'assistant' || !message.model || message.model === '<synthetic>') continue;
    model = message.model;
    const usage = modelUsage[message.model] ||= {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    };
    usage.inputTokens += message.usage.input_tokens || 0;
    usage.outputTokens += message.usage.output_tokens || 0;
    usage.cacheReadInputTokens += message.usage.cache_read_input_tokens || 0;
    usage.cacheCreationInputTokens += message.usage.cache_creation_input_tokens || 0;
  }

  const inputTokens = Object.values(modelUsage).reduce(
    (sum, u) => sum + u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens,
    0,
  );
  const outputTokens = Object.values(modelUsage).reduce((sum, u) => sum + u.outputTokens, 0);
  const startMs = Number.isFinite(acc.first) ? acc.first : (mtimeMs ?? null);
  const updatedMs = acc.last ? acc.last : (mtimeMs ?? null);

  return {
    session_id: acc.sessionId,
    project_path: acc.projectPath || undefined,
    gitBranch: acc.gitBranch || '',
    version: acc.version || '',
    first_prompt: acc.title || '',
    tool_counts: { ...acc.toolCounts },
    modelUsage,
    user_message_count: userCount,
    assistant_message_count: assistantCount,
    model: model || undefined,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(Number.isFinite(acc.first) ? { start_time: new Date(acc.first).toISOString() } : {}),
    ...(acc.last ? { updated_at: new Date(acc.last).toISOString() } : {}),
    createdAtMs: startMs,
    updatedAtMs: updatedMs,
    filePath,
    turns: acc.turns ? acc.turns.slice() : [],
  };
}

function createCodexAccumulator(filePath, includeTurns = false) {
  return {
    filePath,
    hasTurns: Boolean(includeTurns),
    sessionId: '',
    projectPath: '',
    gitBranch: '',
    cliVersion: '',
    source: '',
    model: '',
    firstPrompt: '',
    title: '',
    startTime: '',
    updatedAt: '',
    createdAtMs: null,
    updatedAtMs: null,
    turns: 0,
    messageCount: 0,
    toolCounts: {},
    tokenUsage: {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    },
    vaultInputTokens: 0,
    vaultOutputTokens: 0,
    latestRateLimits: null,
    latestRateLimitTs: '',
    conversationTurns: includeTurns ? [] : null,
  };
}

function consumeCodexRecord(acc, rec) {
  if (!rec || typeof rec !== 'object') return;
  const ts = rec.timestamp || '';
  if (ts) {
    if (!acc.startTime || ts < acc.startTime) acc.startTime = ts;
    if (!acc.updatedAt || ts > acc.updatedAt) acc.updatedAt = ts;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) {
      if (acc.createdAtMs === null || ms < acc.createdAtMs) acc.createdAtMs = ms;
      if (acc.updatedAtMs === null || ms > acc.updatedAtMs) acc.updatedAtMs = ms;
    }
  }

  const payload = rec.payload || {};
  if (rec.type === 'session_meta') {
    if (payload.id) acc.sessionId = String(payload.id);
    if (payload.cwd) acc.projectPath = String(payload.cwd);
    if (payload.git?.branch) acc.gitBranch = String(payload.git.branch);
    if (payload.cli_version) acc.cliVersion = String(payload.cli_version);
    if (payload.source) acc.source = String(payload.source);
    if (payload.model) acc.model = String(payload.model);
    return;
  }

  if (rec.type === 'turn_context') {
    if (payload.cwd) acc.projectPath = String(payload.cwd);
    if (payload.model) acc.model = String(payload.model);
    if (payload.turn_id && !acc.sessionId) acc.sessionId = String(payload.turn_id);
    return;
  }

  if (rec.type === 'response_item') {
    if (payload.type === 'message') {
      const role = payload.role === 'user' ? 'user' : (payload.role === 'assistant' ? 'assistant' : null);
      if (role === 'user' && !acc.firstPrompt) {
        acc.firstPrompt = textFromCodexContent(payload.content).slice(0, 240);
      }
      if (role) {
        const extracted = extractText(payload.content);
        if (extracted) {
          acc.messageCount += 1;
          if (role === 'user' && !acc.title) acc.title = summarizeTitle(extracted, '');
          if (acc.hasTurns && acc.conversationTurns) {
            const ms = ts ? Date.parse(ts) : NaN;
            acc.conversationTurns.push({
              role,
              text: extracted,
              timestamp: Number.isFinite(ms) ? ms : acc.updatedAtMs,
            });
          }
        }
      }
    }
    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      const name = payload.name || 'tool';
      acc.toolCounts[name] = (acc.toolCounts[name] || 0) + 1;
    }
    return;
  }

  if (rec.type === 'event_msg' && payload.type === 'token_count') {
    if (payload.rate_limits) {
      acc.latestRateLimits = payload.rate_limits;
      acc.latestRateLimitTs = ts;
    }
    const total = payload.info?.total_token_usage;
    if (total) {
      acc.turns += 1;
      acc.tokenUsage = {
        inputTokens: total.input_tokens || 0,
        outputTokens: total.output_tokens || 0,
        cachedInputTokens: total.cached_input_tokens || 0,
        reasoningTokens: total.reasoning_output_tokens || 0,
        totalTokens: total.total_tokens || 0,
      };
      acc.vaultInputTokens = Math.max(
        acc.vaultInputTokens,
        Number(total.input_tokens || 0) + Number(total.cached_input_tokens || 0),
      );
      acc.vaultOutputTokens = Math.max(acc.vaultOutputTokens, Number(total.output_tokens || 0));
    }
  }
}

export function finalizeCodexAccumulator(acc, filePath, mtimeMs = null) {
  let sessionId = acc.sessionId;
  if (!sessionId) {
    const match = filePath.match(/rollout-[^-]+-[^-]+-[^-]+-(.+)\.jsonl$/);
    sessionId = match ? match[1] : filePath;
  }
  const durationMinutes = (acc.startTime && acc.updatedAt)
    ? Math.max(0, Math.round((new Date(acc.updatedAt) - new Date(acc.startTime)) / 60000))
    : 0;
  return {
    session_id: sessionId,
    file: filePath,
    project_path: acc.projectPath || '',
    gitBranch: acc.gitBranch || '',
    start_time: acc.startTime || '',
    updated_at: acc.updatedAt || '',
    duration_minutes: durationMinutes,
    first_prompt: acc.firstPrompt || '',
    title: acc.title || sessionId,
    model: acc.model || '',
    cli_version: acc.cliVersion || '',
    source: acc.source || '',
    tokenUsage: { ...acc.tokenUsage },
    vaultInputTokens: acc.vaultInputTokens,
    vaultOutputTokens: acc.vaultOutputTokens,
    turns: acc.turns,
    messageCount: acc.messageCount,
    tool_counts: { ...acc.toolCounts },
    latestRateLimits: acc.latestRateLimits,
    latestRateLimitTs: acc.latestRateLimitTs,
    createdAtMs: acc.createdAtMs ?? mtimeMs ?? Date.now(),
    updatedAtMs: acc.updatedAtMs ?? mtimeMs ?? Date.now(),
    conversationTurns: acc.conversationTurns ? acc.conversationTurns.slice() : [],
  };
}

async function readByteSlice(filePath, start, endExclusive) {
  if (endExclusive <= start) return Buffer.alloc(0);
  return new Promise((resolve, reject) => {
    const chunks = [];
    const stream = createReadStream(filePath, { start, end: endExclusive - 1 });
    stream.on('data', (chunk) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function consumeBufferLines(buf, onRecord) {
  if (!buf || buf.length === 0) return 0;
  const endsWithNewline = buf[buf.length - 1] === 0x0a;
  const lastNewlineIdx = buf.lastIndexOf(0x0a);

  let parseLimit = buf.length;
  let parsedBytes = buf.length;

  if (!endsWithNewline) {
    // Check whether the trailing segment after the last newline is a complete JSON object.
    // If incomplete (mid-write), stop at the last newline so the next scan retries cleanly.
    const tailStart = lastNewlineIdx >= 0 ? lastNewlineIdx + 1 : 0;
    const tailText = buf.subarray(tailStart).toString('utf8').trim();
    if (tailText) {
      try {
        JSON.parse(tailText);
      } catch {
        parseLimit = lastNewlineIdx >= 0 ? lastNewlineIdx + 1 : 0;
        parsedBytes = parseLimit;
      }
    }
  }

  if (parseLimit > 0) {
    const text = buf.subarray(0, parseLimit).toString('utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let record;
      try {
        record = JSON.parse(trimmed);
      } catch {
        continue;
      }
      onRecord(record);
    }
  }

  return parsedBytes;
}

export function createIncrementalJsonlScanner({
  maxFiles = DEFAULT_MAX_FILES,
  maxFileBytes = Infinity,
} = {}) {
  const jsonlCache = new Map();
  const jsonCache = new Map();

  function evictIfNeeded(map) {
    while (map.size > maxFiles) {
      let oldestKey = null;
      let oldestMtime = Infinity;
      for (const [k, v] of map.entries()) {
        if ((v.mtimeMs || 0) < oldestMtime) {
          oldestMtime = v.mtimeMs || 0;
          oldestKey = k;
        }
      }
      if (oldestKey === null) break;
      map.delete(oldestKey);
    }
  }

  async function tryStat(filePath) {
    try {
      const statFn = fsPromises && typeof fsPromises.stat === 'function' ? fsPromises.stat : null;
      if (!statFn) return { supported: false, stat: null };
      const st = await statFn(filePath);
      if (!st || !Number.isFinite(st.size)) return { supported: false, stat: null };
      return { supported: true, stat: st };
    } catch (err) {
      if (err && err.code === 'ENOENT') throw err;
      return { supported: false, stat: null };
    }
  }

  async function scanJsonl(filePath, {
    kind,
    includeTurns = false,
    sizeLimit = maxFileBytes,
    fileInfo = null,
  }) {
    const createAcc = kind === 'claude' ? createClaudeAccumulator : createCodexAccumulator;
    const consumeRecord = kind === 'claude' ? consumeClaudeRecord : consumeCodexRecord;
    const finalizeAcc = kind === 'claude' ? finalizeClaudeAccumulator : finalizeCodexAccumulator;

    let st = fileInfo && Number.isFinite(fileInfo.size) ? fileInfo : null;
    if (!st) {
      const statResult = await tryStat(filePath);
      if (statResult.supported) {
        st = statResult.stat;
      } else {
        // Partial-mock fallback when node:fs/promises lacks stat (e.g. unit tests).
        const raw = await fsPromises.readFile(filePath, 'utf8');
        const acc = createAcc(filePath, includeTurns);
        for (const line of String(raw || '').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            consumeRecord(acc, JSON.parse(trimmed));
          } catch { /* skip malformed */ }
        }
        return finalizeAcc(acc, filePath, null);
      }
    }

    if (Number.isFinite(sizeLimit) && st.size > sizeLimit) {
      return null;
    }

    const cacheKey = `${kind}:${filePath}`;
    const ino = Number.isFinite(st.ino) ? st.ino : null;
    const cached = jsonlCache.get(cacheKey);
    const sameInode = cached && (ino === null || cached.ino === ino);
    const turnsCompatible = !includeTurns || cached?.acc?.hasTurns;

    if (sameInode && turnsCompatible && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached.result;
    }

    let acc;
    let startOffset = 0;

    if (sameInode && turnsCompatible && st.size >= cached.parsedBytes) {
      acc = cached.acc;
      startOffset = cached.parsedBytes;
    } else {
      acc = createAcc(filePath, includeTurns);
      startOffset = 0;
    }

    let parsedBytes = startOffset;
    if (st.size > startOffset) {
      const buf = await readByteSlice(filePath, startOffset, st.size);
      parsedBytes = startOffset + consumeBufferLines(buf, (rec) => consumeRecord(acc, rec));
    }

    const result = finalizeAcc(acc, filePath, st.mtimeMs);
    jsonlCache.set(cacheKey, {
      ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      parsedBytes,
      acc,
      result,
    });
    evictIfNeeded(jsonlCache);
    return result;
  }

  async function scanJson(filePath, parserFn, { fileInfo = null, sizeLimit = maxFileBytes } = {}) {
    let st = fileInfo && Number.isFinite(fileInfo.size) ? fileInfo : null;
    if (!st) {
      const statResult = await tryStat(filePath);
      if (statResult.supported) st = statResult.stat;
    }
    if (st && Number.isFinite(sizeLimit) && st.size > sizeLimit) {
      return null;
    }
    if (st) {
      const cached = jsonCache.get(filePath);
      const ino = Number.isFinite(st.ino) ? st.ino : null;
      if (cached && (ino === null || cached.ino === ino) && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
        return cached.result;
      }
    }

    const raw = await fsPromises.readFile(filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const result = parserFn(parsed, filePath, st?.mtimeMs ?? Date.now());
    if (st && result) {
      jsonCache.set(filePath, {
        ino: Number.isFinite(st.ino) ? st.ino : null,
        size: st.size,
        mtimeMs: st.mtimeMs,
        result,
      });
      evictIfNeeded(jsonCache);
    }
    return result;
  }

  return {
    scanClaude(filePath, options = {}) {
      return scanJsonl(filePath, { ...options, kind: 'claude' });
    },
    scanCodex(filePath, options = {}) {
      return scanJsonl(filePath, { ...options, kind: 'codex' });
    },
    scanJson,
    clear() {
      jsonlCache.clear();
      jsonCache.clear();
    },
    stats() {
      return { jsonlEntries: jsonlCache.size, jsonEntries: jsonCache.size };
    },
  };
}

export const defaultScanner = createIncrementalJsonlScanner();

export function scanClaudeJsonlFile(filePath, options = {}) {
  return defaultScanner.scanClaude(filePath, options);
}

export function scanCodexJsonlFile(filePath, options = {}) {
  return defaultScanner.scanCodex(filePath, options);
}

export function clearScannerCaches() {
  defaultScanner.clear();
}
