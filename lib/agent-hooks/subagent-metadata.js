// Antigravity subagent/swarm metadata resolution & human-readable tool detail extraction.

import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isAntigravityConversationUuid } from './lifecycle-rules.js';

const DEFAULT_POSITIVE_CACHE_TTL_MS = 15_000;
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 5_000;
const DEFAULT_MAX_CACHE_ENTRIES = 512;
const MAX_METADATA_FILE_BYTES = 512 * 1024;
const MAX_TOOL_DETAIL_LENGTH = 80;
const MAX_TASK_LENGTH = 100;

const SWARM_WORKER_ROLE_RE = /^swarm\s+worker\s*\(\s*([^)]+?)\s*\)$/i;
const GENERIC_SUBAGENT_ROLE_RE = /^(?:worker|subagent|swarm\s+worker)$/i;

const SHELL_TOOLS = new Set([
  'run_command',
  'bash',
  'terminal',
  'shell',
  'run_shell_command',
  'exec_command',
]);

const EDIT_TOOLS = new Set([
  'edit_file',
  'edit',
  'multi_replace_file_content',
  'replace_file_content',
  'multiedit',
  'notebookedit',
]);

const WRITE_TOOLS = new Set([
  'write_file',
  'write',
  'write_to_file',
]);

const READ_TOOLS = new Set([
  'read_file',
  'read',
  'view_file',
]);

const SEARCH_TOOLS = new Set([
  'grep',
  'rg',
  'grep_search',
  'search',
  'search_web',
  'glob',
  'find',
  'find_by_name',
]);

const SHELL_BOILERPLATE_SEGMENT_RE = /^(?:cd|pushd|export|unset|set|umask)\b/;

const SENSITIVE_ASSIGN_RE = /\b((?:[A-Za-z_][A-Za-z0-9_]*)?(?:TOKEN|SECRET|PASSWORD|PASSWD|_PWD|API_?KEY|ACCESS_?KEY|AUTH_?KEY|AUTH_?TOKEN|COOKIE|PRIVATE_?KEY|CREDENTIAL)[A-Za-z0-9_]*)=(?:'[^']*'|"[^"]*"|[^\s&;'"]+)/gi;
const SENSITIVE_QUERY_RE = /([?&](?:[a-z0-9_-]*[-_])?(?:token|api_?key|apikey|secret|password|passwd|auth|key)=)([^&\s'"]+)/gi;
const SENSITIVE_USER_FLAG_RE = /((?:^|\s)(?:-u|--user))(=|\s+)(?!['"]?[a-z][a-z0-9+.-]*:\/\/)(?:'[^'\r\n]*:[^'\r\n]*'|"[^"\r\n]*:[^"\r\n]*"|[^\s'"]*:[^\s'"]+)/g;
const SENSITIVE_FLAG_RE = /(--(?:[a-z0-9_-]*[-_])?(?:token|api[-_]?key|access[-_]?key|private[-_]?key|secret|password|passwd|auth|bearer|cookie))(=|\s+)(?:'[^']*'|"[^"]*"|\S+)/gi;
const SENSITIVE_AUTH_SCHEME_RE = /\b(Bearer|Basic|Token|ApiKey|Digest)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=:-]{4,}(?=$|[\s'"&;,)])/gi;
const SENSITIVE_HEADER_DQ_RE = /"(Authorization|X-API-Key|X-Auth-Token|Api-Key|Cookie)(?!\s*:\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest)\s+)?\[REDACTED\]")\s*:\s*[^"\r\n]+"/gi;
const SENSITIVE_HEADER_SQ_RE = /'(Authorization|X-API-Key|X-Auth-Token|Api-Key|Cookie)(?!\s*:\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest)\s+)?\[REDACTED\]')\s*:\s*[^'\r\n]+'/gi;
const SENSITIVE_HEADER_RE = /\b(Authorization|X-API-Key|X-Auth-Token|Api-Key|Cookie)(?!\s*:\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest)\s+)?\[REDACTED\](?=$|[\s'"]))\s*:\s*[^\s;'"]+(?:\s*;\s*[^\s;'"]+)*/gi;
const SENSITIVE_PREFIX_RE = /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g;
const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@'"]*:[^/\s@'"]+)@/gi;
const TEXT_CONVERSATION_UUID_RE = /"?(?:conversation_id|conversationId|subagent_conversation_id|subagentConversationId)"?\s*[:=]\s*"?([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})"?/i;

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function truncateSingleLine(text, max) {
  if (typeof text !== 'string') return '';
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= max) return collapsed;
  return collapsed.slice(0, max - 1) + '…';
}

function tryParseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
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

export function extractAntigravitySwarmWorkerName(role) {
  if (typeof role !== 'string') return '';
  const trimmed = role.trim();
  if (!trimmed) return '';
  const match = SWARM_WORKER_ROLE_RE.exec(trimmed);
  return match ? match[1].trim() : '';
}

function resolveDefaultBrainDir() {
  const fromEnv = typeof process.env.ANYMUX_ANTIGRAVITY_BRAIN_DIR === 'string'
    ? process.env.ANYMUX_ANTIGRAVITY_BRAIN_DIR.trim()
    : '';
  if (fromEnv) return fromEnv;
  return join(homedir(), '.gemini', 'antigravity-cli', 'brain');
}

function findSwarmMemberByConversationId(membersDoc, childId) {
  if (!membersDoc || typeof membersDoc !== 'object') return null;
  const target = childId.toLowerCase();
  const container = membersDoc.members && typeof membersDoc.members === 'object'
    ? membersDoc.members
    : membersDoc;

  if (Array.isArray(container)) {
    for (const item of container) {
      if (!item || typeof item !== 'object') continue;
      const cid = firstNonEmptyString(item.conversation_id, item.conversationId);
      if (cid && cid.toLowerCase() === target) {
        const name = firstNonEmptyString(item.name, item.memberName);
        if (name) {
          return { name, role: firstNonEmptyString(item.role) };
        }
      }
    }
    return null;
  }

  for (const [memberName, info] of Object.entries(container)) {
    if (!info || typeof info !== 'object' || Array.isArray(info)) continue;
    const cid = firstNonEmptyString(info.conversation_id, info.conversationId);
    if (cid && cid.toLowerCase() === target) {
      const cleanName = memberName.trim();
      if (cleanName) {
        return { name: cleanName, role: firstNonEmptyString(info.role) };
      }
    }
  }
  return null;
}

function extractPlanTask(planDoc, name) {
  if (!planDoc || typeof planDoc !== 'object' || !name) return '';
  const tasks = planDoc.tasks;
  if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) return '';
  if (!Object.hasOwn(tasks, name)) return '';
  const rawTask = tasks[name];
  if (typeof rawTask === 'string') {
    return truncateSingleLine(rawTask, MAX_TASK_LENGTH);
  }
  if (rawTask && typeof rawTask === 'object') {
    const text = firstNonEmptyString(rawTask.title, rawTask.description, rawTask.summary, rawTask.line);
    return truncateSingleLine(text, MAX_TASK_LENGTH);
  }
  return '';
}

export function createAntigravitySubagentResolver({
  brainDir = '',
  now = () => Date.now(),
  positiveCacheTtlMs = DEFAULT_POSITIVE_CACHE_TTL_MS,
  negativeCacheTtlMs = DEFAULT_NEGATIVE_CACHE_TTL_MS,
  maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES,
} = {}) {
  const explicitBrainDir = typeof brainDir === 'string' ? brainDir.trim() : '';
  const resultCache = new Map();
  const fileCache = new Map();

  function readJsonFileCached(filePath) {
    let st;
    try {
      st = lstatSync(filePath);
    } catch {
      fileCache.delete(filePath);
      return null;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_METADATA_FILE_BYTES) {
      fileCache.delete(filePath);
      return null;
    }

    const cached = fileCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size) {
      fileCache.delete(filePath);
      fileCache.set(filePath, cached);
      return cached.data;
    }

    let raw;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch {
      fileCache.delete(filePath);
      return null;
    }

    let data = null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        data = parsed;
      }
    } catch {
      data = null;
    }
    setBounded(fileCache, filePath, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, data }, maxCacheEntries);
    return data;
  }

  function resolve(rootConversationId, childConversationId) {
    const rootId = typeof rootConversationId === 'string' ? rootConversationId.trim() : '';
    const childId = typeof childConversationId === 'string' ? childConversationId.trim() : '';
    if (!isAntigravityConversationUuid(rootId) || !isAntigravityConversationUuid(childId)) {
      return null;
    }
    if (rootId.toLowerCase() === childId.toLowerCase()) {
      return null;
    }

    const activeBrainDir = explicitBrainDir || resolveDefaultBrainDir();
    if (!activeBrainDir) return null;

    const currentNow = now();
    const cacheKey = `${activeBrainDir}\0${rootId}\0${childId}`;
    const cached = resultCache.get(cacheKey);
    if (cached && currentNow < cached.expiresAt) {
      resultCache.delete(cacheKey);
      resultCache.set(cacheKey, cached);
      return cached.value ? { ...cached.value } : null;
    }

    const sysGenDir = join(activeBrainDir, rootId, '.system_generated');
    const subagentPath = join(sysGenDir, 'subagents', `${childId}.json`);
    const membersPath = join(sysGenDir, 'swarm', 'members.json');
    const planPath = join(sysGenDir, 'swarm', 'plan.json');

    let name = '';
    let role = '';

    // 1. subagents/<childId>.json
    const subagentDoc = readJsonFileCached(subagentPath);
    const descriptor = subagentDoc?.subagentDescriptor && typeof subagentDoc.subagentDescriptor === 'object'
      ? subagentDoc.subagentDescriptor
      : null;
    if (descriptor) {
      const rawRole = firstNonEmptyString(descriptor.role);
      const rawTypeName = firstNonEmptyString(descriptor.typeName);
      const workerName = extractAntigravitySwarmWorkerName(rawRole);
      if (workerName) {
        name = workerName;
        role = 'worker';
      } else if (rawRole) {
        if (!GENERIC_SUBAGENT_ROLE_RE.test(rawRole)) {
          name = rawRole;
        }
        role = rawTypeName || rawRole;
      } else if (rawTypeName) {
        role = rawTypeName;
      }
    }

    // 2. swarm/members.json (takes priority over default role name)
    const membersDoc = readJsonFileCached(membersPath);
    const memberHit = findSwarmMemberByConversationId(membersDoc, childId);
    if (memberHit) {
      name = memberHit.name;
      role = memberHit.role || role || 'worker';
    }

    // 3. swarm/plan.json
    let task = '';
    if (name) {
      const planDoc = readJsonFileCached(planPath);
      task = extractPlanTask(planDoc, name);
    }

    if (!name && !role && !task) {
      if (negativeCacheTtlMs > 0) {
        setBounded(resultCache, cacheKey, { value: null, expiresAt: currentNow + negativeCacheTtlMs }, maxCacheEntries);
      }
      return null;
    }

    const resolved = {
      name: truncateSingleLine(name, MAX_TOOL_DETAIL_LENGTH),
      role: truncateSingleLine(role, MAX_TOOL_DETAIL_LENGTH),
      task,
    };
    if (positiveCacheTtlMs > 0) {
      setBounded(resultCache, cacheKey, { value: resolved, expiresAt: currentNow + positiveCacheTtlMs }, maxCacheEntries);
    }
    return { ...resolved };
  }

  function clear() {
    resultCache.clear();
    fileCache.clear();
  }

  return { resolve, clear };
}

function redactSensitiveText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(URL_CREDENTIALS_RE, '$1[REDACTED]@')
    .replace(SENSITIVE_USER_FLAG_RE, '$1$2[REDACTED]')
    .replace(SENSITIVE_FLAG_RE, '$1$2[REDACTED]')
    .replace(SENSITIVE_AUTH_SCHEME_RE, '$1 [REDACTED]')
    .replace(SENSITIVE_HEADER_DQ_RE, '"$1: [REDACTED]"')
    .replace(SENSITIVE_HEADER_SQ_RE, "'$1: [REDACTED]'")
    .replace(SENSITIVE_HEADER_RE, '$1: [REDACTED]')
    .replace(SENSITIVE_ASSIGN_RE, '$1=[REDACTED]')
    .replace(SENSITIVE_QUERY_RE, '$1[REDACTED]')
    .replace(SENSITIVE_PREFIX_RE, '[REDACTED]');
}

function splitShellSegments(commandLine) {
  const normalized = String(commandLine || '')
    .replace(/\\\r?\n/g, ' ')
    .replace(/\r?\n+/g, ' ; ');
  const segments = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < normalized.length) {
        i += 1;
        cur += normalized[i];
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '\\' && i + 1 < normalized.length) {
      cur += ch + normalized[i + 1];
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';') {
      const trimmed = cur.trim();
      if (trimmed) segments.push(trimmed);
      cur = '';
      continue;
    }
    if ((ch === '&' && normalized[i + 1] === '&') || (ch === '|' && normalized[i + 1] === '|')) {
      const trimmed = cur.trim();
      if (trimmed) segments.push(trimmed);
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      const trimmed = cur.trim();
      if (trimmed) segments.push(trimmed);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const last = cur.trim();
  if (last) segments.push(last);
  return segments;
}

function tokenizeSegment(segment) {
  const tokens = [];
  let i = 0;
  const len = segment.length;
  while (i < len) {
    while (i < len && /\s/.test(segment[i])) i += 1;
    if (i >= len) break;
    const start = i;
    let quote = '';
    while (i < len) {
      const ch = segment[i];
      if (quote) {
        if (ch === '\\' && quote === '"' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = '';
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        quote = ch;
        i += 1;
        continue;
      }
      i += 1;
    }
    tokens.push({ start, value: segment.slice(start, i) });
  }
  return tokens;
}

function stripLeadingEnvAndAssignments(segment) {
  const tokens = tokenizeSegment(segment);
  if (tokens.length === 0) return '';
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i].value;
    if (tok === 'env') {
      let j = i + 1;
      while (j < tokens.length) {
        const arg = tokens[j].value;
        if (arg === '--') {
          j += 1;
          break;
        }
        if (arg === '-u' || arg === '-C' || arg === '-S' || arg === '--unset' || arg === '--chdir') {
          j += 2;
          continue;
        }
        if (/^-(?:i|0|v|u.+|C.+)$/.test(arg) || /^--(?:ignore-environment|null|unset=.+|chdir=.+)$/.test(arg)) {
          j += 1;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          j += 1;
          continue;
        }
        break;
      }
      if (j < tokens.length) {
        i = j;
        continue;
      }
      break;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) && i + 1 < tokens.length) {
      i += 1;
      continue;
    }
    break;
  }
  return segment.slice(tokens[i].start).trim();
}

function simplifyCommandLine(rawCmd) {
  const segments = splitShellSegments(rawCmd);
  if (segments.length === 0) return '';
  let idx = 0;
  while (idx < segments.length - 1 && SHELL_BOILERPLATE_SEGMENT_RE.test(segments[idx])) {
    idx += 1;
  }
  const primary = stripLeadingEnvAndAssignments(segments[idx]);
  if (!primary) return '';
  return redactSensitiveText(primary);
}

function extractPathBasename(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const cleaned = rawPath.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

export function summarizeToolDetail(toolName, toolInput) {
  const normTool = String(toolName || '').trim().toLowerCase();
  if (!normTool) return '';

  if (normTool === 'post_message') return '看板汇报';
  if (normTool === 'send_message') return '发消息';

  const inputObj = tryParseJsonObject(toolInput) || {};
  const explicitSummary = firstNonEmptyString(inputObj.toolSummary, inputObj.tool_summary, inputObj.description);

  if (SHELL_TOOLS.has(normTool)) {
    if (explicitSummary) {
      return truncateSingleLine(redactSensitiveText(explicitSummary), MAX_TOOL_DETAIL_LENGTH);
    }
    const rawCmd = firstNonEmptyString(inputObj.CommandLine, inputObj.command, inputObj.cmd);
    if (!rawCmd) return '';
    const shortCmd = simplifyCommandLine(rawCmd);
    if (!shortCmd) return '';
    return truncateSingleLine(`执行 ${shortCmd}`, MAX_TOOL_DETAIL_LENGTH);
  }

  if (EDIT_TOOLS.has(normTool) || WRITE_TOOLS.has(normTool) || READ_TOOLS.has(normTool)) {
    const rawPath = firstNonEmptyString(
      inputObj.Path,
      inputObj.file_path,
      inputObj.filePath,
      inputObj.TargetFile,
      inputObj.AbsolutePath,
      inputObj.path,
      inputObj.FilePath,
      inputObj.target_file,
      inputObj.absolute_path,
    );
    const base = extractPathBasename(rawPath);
    if (base) {
      const verb = EDIT_TOOLS.has(normTool) ? '编辑' : (WRITE_TOOLS.has(normTool) ? '写入' : '读取');
      return truncateSingleLine(`${verb} ${base}`, MAX_TOOL_DETAIL_LENGTH);
    }
    return explicitSummary ? truncateSingleLine(redactSensitiveText(explicitSummary), MAX_TOOL_DETAIL_LENGTH) : '';
  }

  if (SEARCH_TOOLS.has(normTool)) {
    const rawQuery = firstNonEmptyString(
      inputObj.query,
      inputObj.Query,
      inputObj.pattern,
      inputObj.Pattern,
      inputObj.search_query,
      inputObj.SearchQuery,
    );
    if (rawQuery) {
      return truncateSingleLine(`检索 ${redactSensitiveText(rawQuery)}`, MAX_TOOL_DETAIL_LENGTH);
    }
    return explicitSummary ? truncateSingleLine(redactSensitiveText(explicitSummary), MAX_TOOL_DETAIL_LENGTH) : '';
  }

  if (normTool === 'swarm') {
    const action = firstNonEmptyString(inputObj.action).toLowerCase();
    const targetName = firstNonEmptyString(inputObj.name);
    if (action === 'add' && targetName) {
      return truncateSingleLine(`派发 ${targetName}`, MAX_TOOL_DETAIL_LENGTH);
    }
    if (action === 'kill' && targetName) {
      return truncateSingleLine(`结束 ${targetName}`, MAX_TOOL_DETAIL_LENGTH);
    }
    return explicitSummary ? truncateSingleLine(redactSensitiveText(explicitSummary), MAX_TOOL_DETAIL_LENGTH) : '';
  }

  if (normTool === 'invoke_subagent') {
    const rawRole = firstNonEmptyString(inputObj.Role, inputObj.role, inputObj.name);
    if (rawRole) {
      const workerName = extractAntigravitySwarmWorkerName(rawRole);
      return truncateSingleLine(`派发 ${workerName || rawRole}`, MAX_TOOL_DETAIL_LENGTH);
    }
    return explicitSummary ? truncateSingleLine(redactSensitiveText(explicitSummary), MAX_TOOL_DETAIL_LENGTH) : '';
  }

  return explicitSummary ? truncateSingleLine(redactSensitiveText(explicitSummary), MAX_TOOL_DETAIL_LENGTH) : '';
}

function extractConversationIdFromObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  const direct = firstNonEmptyString(
    obj.conversation_id,
    obj.conversationId,
    obj.subagent_conversation_id,
    obj.subagentConversationId,
    obj.child_conversation_id,
    obj.childConversationId,
  );
  if (direct) return direct;
  for (const nestedKey of ['result', 'data', 'member', 'subagent', 'worker']) {
    const nested = obj[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const found = firstNonEmptyString(nested.conversation_id, nested.conversationId);
      if (found) return found;
    }
  }
  return '';
}

function extractConversationIdFromResponse(toolResponse) {
  if (!toolResponse) return '';
  if (typeof toolResponse === 'string') {
    const parsed = tryParseJsonObject(toolResponse);
    if (parsed) {
      const fromObj = extractConversationIdFromObject(parsed);
      if (fromObj) return fromObj;
    }
    const match = TEXT_CONVERSATION_UUID_RE.exec(toolResponse);
    return match ? match[1] : '';
  }
  if (typeof toolResponse !== 'object') return '';

  const direct = extractConversationIdFromObject(toolResponse);
  if (direct) return direct;

  const textCandidates = [];
  for (const key of ['text_result_for_llm', 'textResultForLlm', 'output', 'text', 'message']) {
    if (typeof toolResponse[key] === 'string' && toolResponse[key].trim()) {
      textCandidates.push(toolResponse[key]);
    }
  }
  if (Array.isArray(toolResponse.content)) {
    for (const part of toolResponse.content) {
      if (part && typeof part === 'object' && typeof part.text === 'string' && part.text.trim()) {
        textCandidates.push(part.text);
      }
    }
  }
  for (const candidate of textCandidates) {
    const parsed = tryParseJsonObject(candidate);
    if (parsed) {
      const fromObj = extractConversationIdFromObject(parsed);
      if (fromObj) return fromObj;
    }
    const match = TEXT_CONVERSATION_UUID_RE.exec(candidate);
    if (match) return match[1];
  }
  return '';
}

function isErrorToolResponse(toolResponse) {
  if (!toolResponse) return false;
  if (typeof toolResponse === 'string') {
    const parsed = tryParseJsonObject(toolResponse);
    return Boolean(parsed && (parsed.is_error === true || parsed.isError === true));
  }
  if (typeof toolResponse !== 'object' || Array.isArray(toolResponse)) return false;
  if (toolResponse.is_error === true || toolResponse.isError === true) return true;
  for (const key of ['result', 'data', 'text_result_for_llm', 'textResultForLlm', 'output', 'text', 'message']) {
    const candidate = toolResponse[key];
    if (!candidate) continue;
    const parsed = tryParseJsonObject(candidate);
    if (parsed && (parsed.is_error === true || parsed.isError === true)) return true;
  }
  return false;
}

export function extractSpawnedSubagent(toolName, toolInput, toolResponse) {
  const normTool = String(toolName || '').trim().toLowerCase();
  if (normTool !== 'swarm' && normTool !== 'invoke_subagent') return null;
  if (isErrorToolResponse(toolResponse)) return null;

  const inputObj = tryParseJsonObject(toolInput);
  if (!inputObj) return null;

  if (normTool === 'swarm') {
    if (firstNonEmptyString(inputObj.action).toLowerCase() !== 'add') return null;
  }

  const id = extractConversationIdFromResponse(toolResponse);
  if (!id) return null;

  if (normTool === 'swarm') {
    const name = truncateSingleLine(firstNonEmptyString(inputObj.name), MAX_TOOL_DETAIL_LENGTH);
    const task = truncateSingleLine(firstNonEmptyString(inputObj.brief, inputObj.Prompt, inputObj.prompt), MAX_TASK_LENGTH);
    const role = truncateSingleLine(firstNonEmptyString(inputObj.Role, inputObj.role) || (name ? 'worker' : ''), MAX_TOOL_DETAIL_LENGTH);
    if (!name && !task && !role) return null;
    return { id, name, role, task };
  }

  const rawRole = firstNonEmptyString(inputObj.Role, inputObj.role);
  const workerName = extractAntigravitySwarmWorkerName(rawRole);
  const name = truncateSingleLine(workerName || firstNonEmptyString(inputObj.name, rawRole), MAX_TOOL_DETAIL_LENGTH);
  const role = truncateSingleLine(
    workerName ? 'worker' : firstNonEmptyString(inputObj.typeName, inputObj.type, rawRole),
    MAX_TOOL_DETAIL_LENGTH,
  );
  const task = truncateSingleLine(firstNonEmptyString(inputObj.Prompt, inputObj.prompt, inputObj.brief, inputObj.task), MAX_TASK_LENGTH);
  if (!name && !role && !task) return null;
  return { id, name, role, task };
}
