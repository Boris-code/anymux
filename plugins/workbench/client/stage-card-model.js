import { parseTilePayload } from './tile-registry.js';
import { collectStagePaneIds, computeStageLayoutRects, countStagePanes } from './stage-group.js';

export const DONE_FRESH_MS = 30 * 60 * 1000;

const SCAN_LINES = 40;
const EXCERPT_WIDTH = 140;
const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'nu', 'nushell', 'pwsh', 'powershell', 'cmd', 'login']);
const STATUS_ALIASES = {
  'needs-you': 'needs_you',
  permission: 'needs_you',
  waiting: 'needs_you',
  waiting_attention: 'needs_you',
  attention: 'needs_you',
  approval: 'needs_you',
  question: 'needs_you',
  plan: 'needs_you',
  error: 'failed',
  running: 'working',
  busy: 'working',
  agent_running: 'working',
  starting: 'working',
  cancelled: 'interrupted',
  canceled: 'interrupted',
  aborted: 'interrupted',
  completed: 'done',
  agent_stopped: 'done',
};
const STATUS_RANK = {
  needs_you: 0,
  failed: 1,
  working: 2,
  monitoring: 3,
  unconfirmed: 4,
  interrupted: 5,
  done: 6,
  idle: 7,
};
const MIN_READABLE_SUMMARY_COLS = 30;
const TUI_FOOTER = /\b(?:WORK|READY)\s+\[(?:AUTO|MANUAL|PLAN)\]|Orchestrator\s*\(|\?\s*for\s+shortcuts|esc\s+to\s+interrupt|esc\s+to\s+dismiss\b|shift\+tab|bypass\s+permissions|^\s*ctrl\+|\bctrl\+[a-z]\b.*\bctrl\+[a-z]\b|^\s*context:\s*\d+(?:\.\d+)?%|^\s*ctx\b[\s█▓░▒·]*\d+(?:\.\d+)?%|^\s*ctx\s+[█▓░▒·]+(?:[\s\d.]*$|\s)|·\s*Orchestrator\s*·|\b5h\s+\d+%\s*·|\besc\s+to\s+cancel\b|\bPress\s+up\s+to\s+edit(?:\s+queued\s+messages)?\b|\b\d+(?:\.\d+)?%\s*context\s+left\b|\btab\s+to\s+queue\b|\baccept\s+edits\s+on\b|\bplan\s+mode\s+on\b|\bauto-compact\b|^\s*❯\s*Try\s+"|^\s*>\s*Au(?:\.{2,}|to\s+mode:)|^\s*(?:Antigravity\s+CLI\s+v?\d|└\s*Tip\b)|^(?:ctx?|ready|work|wk|bg|art|[RW])$/i;
const TRUNCATED_AGENT_STATUS_BAR = /^\s*[◆●•]\s*(?:WORK|WOR|WO|READY|READ|REA|RE)(?:\s*$|\s*\[(?:AUTO|MANUAL|PLAN)\b|\s*[╱/])/;
const WELCOME_BANNER = /^\s*(?:Antigravity\s+CLI\s+v?\d|Claude\s+Code\s+v?\d)/i;
const PURE_RULE_OR_SYMBOL = /^[\p{P}\p{S}\u2500-\u257f\s]+$/u;
const INTERNAL_ENUM_TEXT = /^(?:NO_TOOL_CALL|END_TURN|MAX_TOKENS|STOP_SEQUENCE|TOOL_USE|USER_CANCELLED?|STOP|COMPLETED|OK)$/;
const MAIL_WAKEUP_TEXT = /^You have \d+ unread messages?\.\s*Run\s+`?anymux\s+mail\s+check\b/i;
const TRANSIENT_AUTH_TEXT = /^sign\s+in\s+required$/i;
const TEMP_UPLOAD_PATH = /\/(?:tmp\/anymux-uploads|(?:private\/)?var\/folders\/\S*anymux-uploads)\/\S+/gi;
const LEADING_DECORATION = /^[\s\u2800-\u28ff◐◓◑◒◴◵◶◷◆●•·✓✔✅✗✘❌✳✶✻✽✦✧›>]+/u;
const BARE_PROMPT = /^[~\/\w.:\\\-()@\s]*[❯$%#]$/u;
const SERVER_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{1,5}(?![\d\w])(?:[/?#][^\s'"<>\])│]*)?/i;
const LISTENING_PORT = /\blistening on\s+(?:port\s+)?\s*:?\s*(\d{1,5})\b/i;
const ERROR_LINE = /\b(?:[\w]*error|failed|exception|traceback|panic|fatal)\b|\bexit(?:ed with)?\s+code\s+[1-9]/i;

function normalizeStatus(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  const status = Object.hasOwn(STATUS_ALIASES, value) ? STATUS_ALIASES[value] : value;
  return Object.hasOwn(STATUS_RANK, status) ? status : 'idle';
}

function stripAnsi(line) {
  return line.replace(/(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-Z\\-_])/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

function isTuiChromeLine(line) {
  return TUI_FOOTER.test(line) || TRUNCATED_AGENT_STATUS_BAR.test(line);
}

function isFreshWelcomeSplash(recentRaw) {
  if (!recentRaw.length) return false;
  let bannerIdx = -1;
  for (let i = recentRaw.length - 1; i >= 0; i -= 1) {
    if (WELCOME_BANNER.test(recentRaw[i])) {
      bannerIdx = i;
      break;
    }
  }
  if (bannerIdx < 0) return false;
  const tail = recentRaw.slice(bannerIdx + 1);
  const isChromeOrBare = (line) => {
    if (PURE_RULE_OR_SYMBOL.test(line) || isTuiChromeLine(line)) return true;
    const excerpt = line.replace(LEADING_DECORATION, '').trim();
    return !excerpt || BARE_PROMPT.test(excerpt) || isTuiChromeLine(excerpt);
  };
  const dismissIdx = tail.findIndex((line) => /^\s*esc\s+to\s+dismiss\b/i.test(line));
  if (dismissIdx >= 0) {
    return tail.slice(dismissIdx + 1).every(isChromeOrBare);
  }
  const dividerIdx = tail.findIndex((line) => /^[─━═]{4,}$/.test(line));
  if (dividerIdx >= 0 && dividerIdx <= 5) {
    return tail.slice(dividerIdx + 1).every(isChromeOrBare);
  }
  return tail.every(isChromeOrBare);
}

export function sanitizeCardText(raw, { status = 'idle' } = {}) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || MAIL_WAKEUP_TEXT.test(trimmed)) return '';
  if (INTERNAL_ENUM_TEXT.test(trimmed)) return '';
  if (status !== 'needs_you' && TRANSIENT_AUTH_TEXT.test(trimmed)) return '';
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.replace(TEMP_UPLOAD_PATH, ' ').replace(/[ \t]+/g, ' ').trim())
    .filter((line) => (
      Boolean(line)
      && !MAIL_WAKEUP_TEXT.test(line)
      && !INTERNAL_ENUM_TEXT.test(line)
      && (status === 'needs_you' || !TRANSIENT_AUTH_TEXT.test(line))
    ));
  return lines.join('\n');
}

function cleanLines(rawOrLines, maxLines) {
  const lines = typeof rawOrLines === 'string' ? rawOrLines.split(/\r?\n/) : rawOrLines;
  if (!Array.isArray(lines)) return [];
  const first = Math.max(0, lines.length - SCAN_LINES);
  const recentRaw = lines.slice(first).filter((l) => typeof l === 'string').map((l) => stripAnsi(l).trim()).filter(Boolean);
  if (recentRaw.length >= 4) {
    const widths = recentRaw.map((l) => [...l.replace(/\s+/gu, '')].length);
    if (widths.filter((w) => w <= 3).length / recentRaw.length >= 0.85 && Math.max(...widths) <= 4) {
      return [];
    }
    const nonRule = recentRaw.filter((l) => !PURE_RULE_OR_SYMBOL.test(l));
    if (nonRule.length >= 4) {
      const nonRuleWidths = nonRule.map((l) => [...l.replace(/\s+/gu, '')].length);
      if (nonRuleWidths.filter((w) => w <= 5).length / nonRule.length >= 0.85 && Math.max(...nonRuleWidths) <= 6) {
        return [];
      }
    }
  }
  if (isFreshWelcomeSplash(recentRaw)) return [];
  const result = [];
  for (let index = lines.length - 1; index >= first && result.length < maxLines; index -= 1) {
    const rawLine = lines[index];
    if (typeof rawLine !== 'string') continue;
    const overwrite = rawLine.split('\r').filter(Boolean).at(-1) ?? '';
    const line = stripAnsi(overwrite).trim().replace(/^[│┃║]\s*|\s*[│┃║]$/g, '');
    if (!line || isTuiChromeLine(line)) continue;
    const excerpt = line.replace(LEADING_DECORATION, '').replace(/^[）)】\].,;:。，；：、\s]+/, '').trim();
    if (!excerpt || isTuiChromeLine(excerpt) || BARE_PROMPT.test(excerpt)) continue;
    const characters = [...excerpt.replace(/\s/gu, '')];
    if (characters.length <= 2) continue;
    const symbols = characters.filter((char) => /[\p{P}\p{S}\u2800-\u28ff]/u.test(char)).length;
    if (symbols / characters.length >= 0.7) continue;
    result.push(excerpt);
  }
  return result.reverse();
}

function excerptText(lines) {
  return lines.map((line) => line.length > EXCERPT_WIDTH ? `${line.slice(0, EXCERPT_WIDTH - 1)}…` : line);
}

export function cleanTerminalLines(rawOrLines, maxLines = 2) {
  return excerptText(cleanLines(rawOrLines, Math.floor(maxLines)));
}

function terminalRawLines(entry) {
  const buffer = entry?.term?.buffer?.active;
  if (!Number.isInteger(buffer?.length) || typeof buffer.getLine !== 'function') return [];
  const lines = [];
  for (let index = Math.max(0, buffer.length - SCAN_LINES); index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    const text = line?.translateToString?.(true);
    if (typeof text !== 'string') continue;
    if (line?.isWrapped === true && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines;
}

function contextPercentage(rawLines) {
  const lines = typeof rawLines === 'string' ? rawLines.split(/\r?\n/) : rawLines;
  if (!Array.isArray(lines)) return null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = stripAnsi(String(lines[index] ?? ''));
    let match = line.match(/^\s*ctx\b[\s█▓░▒·]*(\d+(?:\.\d+)?)%/i)
      || line.match(/\bcontext\s*:\s*(\d+(?:\.\d+)?)\s*%/i);
    if (match) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && value >= 0 && value <= 100) return value;
    }
    match = line.match(/\b(\d+(?:\.\d+)?)%\s*context\s+left\b/i);
    if (match) {
      const value = 100 - Number(match[1]);
      if (Number.isFinite(value) && value >= 0 && value <= 100) return value;
    }
  }
  return null;
}

export function parseInteractivePromptMeta(info, rawStatusHint = '') {
  const hint = String(rawStatusHint || '').trim().toLowerCase();
  const kind = String(info?.interactiveKind || '').trim().toLowerCase()
    || (hint === 'question' || hint === 'plan' ? hint : '');
  const tool = String(info?.toolName || '').trim();
  const normTool = tool.replace(/[^a-z0-9]+/gi, '').toLowerCase();
  const raw = typeof info?.interactivePrompt === 'string' ? info.interactivePrompt.trim() : '';
  const cleanReason = sanitizeCardText(info?.reason, { status: 'needs_you' });

  if (raw && (raw[0] === '{' || raw[0] === '[')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.questions) && parsed.questions[0]) {
          const q = parsed.questions[0];
          const text = String(q.question || q.title || q.header || q.prompt || q.label || '').trim();
          return { kind: 'question', verb: '待回答', summary: text || cleanReason };
        }
        for (const key of ['question', 'title', 'prompt', 'message']) {
          if (typeof parsed[key] === 'string' && parsed[key].trim()) {
            return { kind: 'question', verb: '待回答', summary: parsed[key].trim() };
          }
        }
        if (parsed.folderTrust && typeof parsed.folderTrust === 'object') {
          const ftDesc = typeof parsed.folderTrust.description === 'string' ? parsed.folderTrust.description.trim() : '';
          return { kind: 'trust', verb: '信任目录', summary: ftDesc || '是否信任当前目录中的文件？' };
        }
        if (parsed.startupMenu && typeof parsed.startupMenu === 'object') {
          const smDesc = typeof parsed.startupMenu.description === 'string' ? parsed.startupMenu.description.trim() : '';
          const firstChoice = Array.isArray(parsed.startupMenu.choices) && parsed.startupMenu.choices[0]?.label
            ? String(parsed.startupMenu.choices[0].label).trim()
            : '';
          return { kind: 'menu', verb: '待选择', summary: (smDesc ? smDesc.split(/\r?\n/)[0].trim() : '') || firstChoice || cleanReason };
        }
        if (parsed.approval && typeof parsed.approval === 'object') {
          const apTool = String(parsed.approval.tool || tool).trim();
          const apSummary = (typeof parsed.approval.summary === 'string' && parsed.approval.summary.trim())
            || (typeof parsed.approval.command === 'string' && parsed.approval.command.trim())
            || '';
          const summary = apSummary && apSummary[0] !== '{'
            ? (apTool ? `${apTool}: ${apSummary}` : apSummary)
            : (apTool ? `允许 ${apTool}` : cleanReason);
          return { kind: 'approval', verb: '待确认', summary };
        }
        if (parsed.interactive && typeof parsed.interactive === 'object') {
          const intTool = String(parsed.interactive.tool || tool).trim();
          const isPlan = /planmode/i.test(intTool.replace(/[^a-z0-9]+/gi, ''));
          const intSummary = typeof parsed.interactive.summary === 'string' ? parsed.interactive.summary.trim() : '';
          return {
            kind: isPlan ? 'plan' : 'approval',
            verb: isPlan ? '待审方案' : '待确认',
            summary: (intSummary && intSummary[0] !== '{' ? intSummary : '') || cleanReason,
          };
        }
      }
    } catch { /* fall back cleanly */ }
    return { kind: kind || 'question', verb: kind === 'plan' ? '待审方案' : (kind === 'question' ? '待回答' : '待确认'), summary: cleanReason };
  }

  if (raw) {
    if (kind === 'question') return { kind: 'question', verb: '待回答', summary: raw };
    if (kind === 'plan') return { kind: 'plan', verb: '待审方案', summary: raw };
    return { kind: kind || 'approval', verb: raw, summary: '' };
  }

  const resolvedKind = kind
    || ((normTool === 'askuserquestion' || normTool === 'askquestion' || normTool === 'askuser' || normTool.includes('requestuserinput'))
      ? 'question'
      : ((normTool === 'exitplanmode' || normTool === 'enterplanmode' || normTool === 'planmode') ? 'plan' : ''));
  return {
    kind: resolvedKind,
    verb: resolvedKind === 'question' ? '待回答' : (resolvedKind === 'plan' ? '待审方案' : '待确认'),
    summary: cleanReason,
  };
}

export function actionVerbFor(info, status) {
  if (status === 'needs_you') {
    return parseInteractivePromptMeta(info).verb;
  }
  // Tool preview belongs strictly to live working; monitoring/unconfirmed/done must not show stale last tools.
  if (status !== 'working' || !info?.toolName) return '';
  const tool = String(info.toolName).trim();
  const normalized = tool.toLowerCase().replace(/[\s-]+/g, '_');
  const verbs = {
    edit: '编辑', edit_file: '编辑', write: '编辑', write_file: '编辑',
    bash: '执行', run_command: '执行', terminal: '执行',
    read: '读取', read_file: '读取',
    search: '检索', grep: '检索', rg: '检索', find: '检索',
  };
  return verbs[normalized] || tool;
}

function basename(path) {
  return typeof path === 'string' ? path.split(/[\\/]/).filter(Boolean).at(-1) ?? '' : '';
}

function httpUrl(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw.trim())) return '';
  try {
    const url = new URL(raw);
    return url.username || url.password ? '' : raw.trim();
  } catch {
    return '';
  }
}

function localPortUrl(raw) {
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? `http://localhost:${port}` : '';
}

function announcedUrl(line) {
  return httpUrl(line.match(SERVER_URL)?.[0]) || localPortUrl(line.match(LISTENING_PORT)?.[1]);
}

function portListUrl(ports, paneId) {
  const scoped = Array.isArray(ports) ? ports : ports?.get?.(paneId) ?? ports?.byPane?.[paneId]?.ports;
  if (!Array.isArray(scoped)) return '';
  for (const item of scoped) {
    if (item?.paneId && item.paneId !== paneId) continue;
    const url = httpUrl(item?.url ?? item) || localPortUrl(item?.port ?? item);
    if (url) return url;
  }
  return '';
}

function richCardText(kind, raw, title) {
  const payload = parseTilePayload(raw);
  if (kind === 'browser') {
    const url = httpUrl(payload.url);
    if (url) {
      const { host, pathname } = new URL(url);
      return host + (pathname === '/' ? '' : pathname);
    }
  } else if (kind === 'doc') {
    const [path, fragment] = String(payload.path ?? '').split('#', 2);
    return [basename(path), payload.section || fragment].filter(Boolean).join(' · ') || title;
  } else if (kind === 'diff') {
    const { stats } = payload;
    const changeCount = typeof stats === 'string' ? stats : [
      Number.isInteger(stats?.additions) ? `+${stats.additions}` : '',
      Number.isInteger(stats?.deletions) ? `−${stats.deletions}` : '',
    ].filter(Boolean).join(' ');
    return [payload.file || payload.filePath || payload.path || payload.repoPath || payload.repo,
      payload.commit?.slice?.(0, 8), changeCount].filter(Boolean).join(' · ') || title;
  }
  return payload.title || payload.path || title;
}

function paneIdOf(entry) {
  return entry?.orderKey ?? entry?.groupId ?? entry?.paneId ?? entry?.meta?.id ?? entry?.id ?? entry;
}

function entryOrderIndex(entry) {
  return Number.isInteger(entry?.minIndex) ? entry.minIndex : (entry?.meta?.index ?? entry?.index ?? 0);
}

export function buildPaneCardModel(entry, ctx = {}) {
  const meta = entry?.meta ?? {};
  const paneId = ctx.paneId ?? paneIdOf(entry) ?? '';
  const index = Number.isInteger(meta.index) ? meta.index : 0;
  const agentStatus = ctx.agentStatus ?? ctx.global?.AgentStatus ?? globalThis.AgentStatus;
  const icons = ctx.globalAgentIcons ?? ctx.global?.AgentIcons ?? globalThis.AgentIcons;
  const info = ctx.agentInfo ?? meta.agentInfo ?? agentStatus?.getPane?.(ctx.serverId, paneId) ?? icons?.detectFromPane?.(meta);
  const rawStatusInput = ctx.status ?? info?.status ?? meta.status;
  const status = normalizeStatus(rawStatusInput);
  const command = String(meta.command || info?.command || '').trim();
  const commandName = basename(command.split(/\s+/, 1)[0]).replace(/^-+|\.exe$/gi, '').toLowerCase();
  const isShell = !commandName || SHELLS.has(commandName);
  const isRich = Boolean(entry?.isRich || (meta.kind && meta.kind !== 'terminal'));
  const kind = isRich ? (meta.kind || entry?.kind) : info?.appKind || info?.agentType || meta.agentType
    || icons?.resolveKind?.(command) || (isShell ? 'shell' : commandName);
  const title = String(entry?.titleEl?.textContent?.trim() || meta.label || meta.title || info?.label || command || paneId);
  const iconSvg = icons?.appIcon?.(kind, `stage-${paneId}`) || icons?.get?.(kind) || '';
  const shortCwd = basename(meta.cwd || info?.cwd);
  const gitInfo = ctx.gitInfo;
  const repo = Array.isArray(gitInfo) ? gitInfo[0] : (Array.isArray(gitInfo?.repos) ? gitInfo.repos[0] : gitInfo);
  const branch = gitInfo?.branch || repo?.branch || meta.branch
    || entry?.el?.querySelector?.('.prg-branch')?.textContent?.trim()
    || entry?.el?.querySelector?.('.pane-rail-git-chip')?.textContent?.trim();
  const rawDirtyCount = gitInfo?.dirtyCount ?? repo?.dirtyCount ?? 0;
  const dirtyCount = Number.isFinite(Number(rawDirtyCount)) && Number(rawDirtyCount) > 0 ? Number(rawDirtyCount) : 0;
  const shortModel = info?.shortModel || icons?.formatShortModel?.(info?.model) || basename(info?.model);
  const subagentsList = Array.isArray(info?.subagents) ? info.subagents : [];
  const backgroundCommands = Array.isArray(info?.backgroundCommands) ? info.backgroundCommands : [];
  const subagents = info?.subagentCount > 0 ? `+${info.subagentCount}` : '';
  const interactivePrompt = typeof info?.interactivePrompt === 'string' ? info.interactivePrompt : '';
  const agentType = String(info?.agentType || meta.agentType || '').trim();
  const toolName = String(info?.toolName || '').trim();
  const asyncAttention = Boolean(info?.asyncAttention);
  const serverId = String(ctx.serverId || '');
  const summary = ctx.serverSummary;
  const summaryLines = cleanLines(summary?.text ?? summary?.lines ?? summary, SCAN_LINES);
  const summaryText = excerptText(summaryLines.slice(-2)).join('\n');
  const rawTerminal = terminalRawLines(entry);
  const termCols = Number(entry?.term?.cols || 0);
  const isSqueezedTerminal = termCols > 0 && termCols < MIN_READABLE_SUMMARY_COLS;
  const terminal = isSqueezedTerminal ? [] : cleanLines(rawTerminal, SCAN_LINES);
  const terminalText = excerptText(terminal.slice(-2)).join('\n');
  const lastMessage = cleanTerminalLines(sanitizeCardText(info?.lastMessage, { status }), SCAN_LINES).join('\n');
  const prompt = cleanTerminalLines(sanitizeCardText(info?.prompt, { status }), SCAN_LINES).join('\n');
  const isAgent = Boolean(info?.agentType || meta.agentType || icons?.isAgentKind?.(kind));
  const agentMeta = [shortModel, subagents, branch || shortCwd];
  const interactiveMeta = status === 'needs_you' ? parseInteractivePromptMeta(info, rawStatusInput) : { kind: '', verb: '', summary: '' };
  const isQuestionKind = interactiveMeta.kind === 'question' || interactiveMeta.kind === 'plan';
  const actionVerb = status === 'needs_you' ? interactiveMeta.verb : actionVerbFor(info, status);
  const rawContextPct = info?.contextPct ?? summary?.contextPct;
  const parsedContextPct = (rawContextPct != null
    ? rawContextPct
    : (contextPercentage(ctx.rawLines) ?? contextPercentage(summary?.text ?? summary?.lines ?? summary) ?? contextPercentage(rawTerminal)));
  const normalizedContextPct = parsedContextPct == null ? null : Number(String(parsedContextPct).replace(/%$/, ''));
  const contextPct = Number.isFinite(normalizedContextPct) && normalizedContextPct >= 0 && normalizedContextPct <= 100
    ? normalizedContextPct : null;
  const contextLevel = contextPct >= 85 ? 'danger' : (contextPct >= 70 ? 'warn' : null);
  const updatedAt = Number(info?.updatedAt ?? summary?.updatedAt ?? 0) || null;
  const startedAt = Number(info?.startedAt ?? 0) || null;
  const stateStartedAt = Number(info?.stateStartedAt ?? 0) || null;
  const hasChildRows = subagentsList.length > 0 || backgroundCommands.length > 0;
  const lastFocusedAt = Number(ctx.lastFocusedAt || 0) || 0;

  let scenario = 'shell_or_tool';
  let compact = false;
  let staleDone = false;
  let primaryText = '';
  let primaryTone = 'default';
  let progress = null;
  let metaItems = [shortCwd, branch];
  let openUrl = null;

  if (isRich) {
    scenario = 'rich';
    primaryTone = 'accent';
    primaryText = richCardText(kind, ctx.richPayload ?? meta.payload, title);
    metaItems = [];
  } else if (status === 'needs_you') {
    scenario = 'agent_needs_you';
    primaryTone = isQuestionKind ? 'question' : 'attention';
    primaryText = interactiveMeta.summary || lastMessage || prompt || summaryText || terminalText;
    metaItems = agentMeta;
  } else if (status === 'failed') {
    scenario = 'agent_failed';
    primaryTone = 'danger';
    const reason = cleanTerminalLines(sanitizeCardText(info?.reason, { status }), SCAN_LINES);
    const error = [...summaryLines, ...terminal, ...reason, ...lastMessage.split('\n')].find((line) => ERROR_LINE.test(line));
    primaryText = error ? excerptText([error])[0] : reason.join('\n') || lastMessage || (summary?.kindHint === 'error' ? summaryText : '') || terminalText;
    metaItems = [shortModel, branch || shortCwd];
  } else if (status === 'working') {
    scenario = 'agent_working';
    const checkpoint = cleanTerminalLines(sanitizeCardText(ctx.teamWorker?.checkpoint_text, { status }), SCAN_LINES).join('\n');
    const activity = checkpoint || prompt || lastMessage || summaryText || terminalText;
    if (Number.isFinite(info?.progress) && info.progress >= 0 && info.progress <= 100) progress = info.progress;
    compact = !activity && !actionVerb && progress === null && !hasChildRows;
    primaryText = activity;
    metaItems = agentMeta;
  } else if (status === 'monitoring') {
    scenario = 'agent_monitoring';
    primaryTone = 'monitoring';
    const checkpoint = cleanTerminalLines(sanitizeCardText(ctx.teamWorker?.checkpoint_text, { status }), SCAN_LINES).join('\n');
    const firstBg = backgroundCommands[0];
    const bgCmd = firstBg
      ? (typeof firstBg === 'string' ? firstBg.trim() : String(firstBg.label || firstBg.name || firstBg.command || firstBg.cmd || '').trim())
      : '';
    const activity = checkpoint || (bgCmd ? `后台监控: ${bgCmd}` : '') || lastMessage || '后台监控中';
    compact = false;
    primaryText = activity;
    metaItems = agentMeta;
  } else if (status === 'unconfirmed') {
    scenario = 'agent_unconfirmed';
    primaryTone = 'attention';
    const reason = cleanTerminalLines(sanitizeCardText(info?.reason, { status }), SCAN_LINES).join('\n');
    let noUpdateFallback = '';
    const observedAt = Number(info?.staleSince || info?.updatedAt || 0);
    if (!reason && observedAt > 0) {
      const mins = Math.max(1, Math.floor(Math.max(0, (ctx.now ?? Date.now()) - observedAt) / 60_000));
      noUpdateFallback = mins < 60 ? `${mins}分钟无更新` : `${Math.floor(mins / 60)}小时无更新`;
    }
    const activity = reason || noUpdateFallback || '待确认状态';
    compact = false;
    primaryText = activity;
    metaItems = agentMeta;
  } else if (status === 'interrupted') {
    scenario = 'agent_interrupted';
    primaryTone = 'muted';
    const reason = cleanTerminalLines(sanitizeCardText(info?.reason, { status }), SCAN_LINES).join('\n');
    primaryText = reason || lastMessage || summaryText || terminalText;
    compact = !primaryText;
    metaItems = [shortModel, branch || shortCwd];
  } else if (status === 'done') {
    scenario = 'agent_done';
    staleDone = Boolean(info?.updatedAt && (ctx.now ?? Date.now()) - info.updatedAt > DONE_FRESH_MS);
    primaryText = lastMessage || summaryText || terminalText || prompt;
    compact = !primaryText;
    if (!compact && !staleDone) primaryTone = 'success';
    metaItems = [shortModel, branch || shortCwd];
  } else if (isAgent) {
    scenario = 'agent_idle';
    primaryText = lastMessage || prompt || summaryText || terminalText;
    compact = !primaryText;
    metaItems = [shortModel, subagents, branch || shortCwd];
  } else {
    const output = [...(terminal.length ? terminal : summaryLines)].reverse();
    const detectedUrl = !isAgent && (httpUrl(summary?.url) || output.map(announcedUrl).find(Boolean)
      || portListUrl(ctx.ports ?? meta.ports, paneId));
    if (detectedUrl) {
      scenario = 'dev_server';
      primaryTone = 'accent';
      openUrl = detectedUrl;
      const { port } = new URL(detectedUrl);
      const lastOutput = output[0];
      primaryText = [detectedUrl, lastOutput && !announcedUrl(lastOutput) && !lastOutput.includes(detectedUrl)
        ? excerptText([lastOutput])[0] : ''].filter(Boolean).join('\n');
      metaItems = [command, port && `:${port}`, shortCwd];
    } else {
      primaryTone = summary?.kindHint === 'error' || output.some((line) => ERROR_LINE.test(line)) ? 'danger' : 'mono';
      primaryText = terminalText || summaryText;
      compact = !primaryText;
      if (!isShell) metaItems.unshift(command);
    }
  }

  if (ctx.windowContext?.sharedCwd && shortCwd === ctx.windowContext.sharedCwd) {
    metaItems = metaItems.filter((item) => item !== shortCwd);
  }
  if (ctx.windowContext?.sharedBranch && branch === ctx.windowContext.sharedBranch && !(dirtyCount > 0)) {
    metaItems = metaItems.filter((item) => item !== branch);
  }
  if (dirtyCount > 0) metaItems.push(`±${dirtyCount}`);
  metaItems = metaItems.filter(Boolean);
  const [spineSnippet] = excerptText([primaryText.replace(/\s+/g, ' ').trim() || metaItems.join(' · ') || shortCwd]);
  const metaRight = [
    ...(contextLevel ? [{ kind: 'context', value: contextPct, level: contextLevel }] : []),
    ...((updatedAt || startedAt) ? [{ kind: 'time', value: updatedAt || startedAt }] : []),
  ];
  return {
    paneId, index, title, status, scenario, compact, staleDone, unread: Boolean(info?.unread), iconSvg,
    actionVerb, interactiveKind: interactiveMeta.kind || info?.interactiveKind || '', interactivePrompt,
    agentType, toolName, asyncAttention, serverId,
    subagents: subagentsList, backgroundCommands,
    primaryText, primaryTone, progress, metaItems, metaLeft: [...metaItems], metaRight,
    contextPct, contextLevel, updatedAt, startedAt, stateStartedAt, lastFocusedAt, spineSnippet, openUrl,
  };
}

function defaultWorkerStatus(worker) {
  if (!worker || typeof worker !== 'object') return 'idle';
  if (worker.unread_attention) return 'needs_you';
  const raw = String(worker.agentStatus?.status || worker.agentStatus?.state || worker.state || '').toLowerCase();
  if (raw === 'waiting_attention' || raw === 'needs_you' || raw === 'needs-you' || raw === 'attention' || raw === 'permission' || raw === 'question' || raw === 'plan') return 'needs_you';
  if (raw === 'failed' || raw === 'error' || worker.checkpoint_status === 'failed') return 'failed';
  if (worker.checkpoint_status === 'blocked') return 'needs_you';
  if (raw === 'monitoring') return 'monitoring';
  if (raw === 'unconfirmed') return 'unconfirmed';
  if (raw === 'interrupted' || raw === 'cancelled' || raw === 'canceled' || raw === 'aborted') return 'interrupted';
  if (raw === 'agent_running' || raw === 'starting') return 'working';
  if (raw === 'agent_stopped' || worker.checkpoint_status === 'done') return 'done';
  return normalizeStatus(raw);
}

function findWorkerPendingGate(worker, gates) {
  if (!worker || !Array.isArray(gates)) return null;
  return gates.find((g) => g && g.status === 'pending' && (g.dispatch_id === worker.id || (worker.pane_id && g.pane_id === worker.pane_id))) || null;
}

function shortWorkerWorktree(wtPath) {
  if (!wtPath) return 'current';
  const parts = String(wtPath).replace(/\/+$/, '').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : 'worktree';
}

export function resolveWorkerSummary(worker, gate = null, { status = null, maxLines = 2, joiner = '\n' } = {}) {
  const resolvedStatus = status ? normalizeStatus(status) : defaultWorkerStatus(worker);
  const effectiveStatus = (resolvedStatus === 'needs_you' || Boolean(gate)) ? 'needs_you' : resolvedStatus;
  if (gate?.question) {
    const cleanGate = sanitizeCardText(String(gate.question), { status: 'needs_you' });
    return cleanGate || String(gate.question).trim();
  }
  if (effectiveStatus === 'needs_you' && worker?.agentStatus?.interactivePrompt) {
    const meta = parseInteractivePromptMeta(worker.agentStatus, worker.agentStatus?.status || worker.state);
    const decoded = sanitizeCardText(meta.summary, { status: effectiveStatus });
    if (decoded) return decoded;
  }
  const candidates = [
    worker?.checkpoint_text,
    worker?.agentStatus?.lastMessage,
    worker?.agentStatus?.prompt,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed[0] === '{' || trimmed[0] === '[') {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          const decodedFromRaw = parseInteractivePromptMeta(
            effectiveStatus === 'needs_you'
              ? { ...worker?.agentStatus, interactivePrompt: trimmed }
              : { ...worker?.agentStatus, interactivePrompt: trimmed, reason: '' },
            effectiveStatus === 'needs_you' ? 'needs_you' : '',
          );
          const decodedText = sanitizeCardText(decodedFromRaw.summary, { status: effectiveStatus });
          if (decodedText) return decodedText;
          continue;
        }
      } catch { /* non-JSON text starting with brace, fall through */ }
    }
    const cleaned = sanitizeCardText(trimmed, { status: effectiveStatus });
    if (!cleaned) continue;
    const lines = cleanTerminalLines(cleaned, maxLines);
    if (lines.length) return lines.join(joiner);
  }
  return '';
}

function workerMemberExcerpt(worker, gate, resolvedStatus = null) {
  const raw = resolveWorkerSummary(worker, gate, { status: resolvedStatus, maxLines: 1, joiner: ' ' });
  const wt = shortWorkerWorktree(worker.worktree_path);
  return [wt && (!raw || !raw.includes(wt)) ? wt : '', raw].filter(Boolean).join(' · ');
}

function selectVisibleMembers(members, limit = 4) {
  if (members.length <= limit) return { visibleMembers: members, overflowCount: 0 };
  const picked = new Set();
  members.forEach((m, index) => {
    if (picked.size < limit && (m.needsAttention || m.status === 'needs_you' || m.status === 'failed')) {
      picked.add(index);
    }
  });
  for (let i = 0; i < members.length && picked.size < limit; i += 1) {
    picked.add(i);
  }
  const visibleMembers = [...picked].sort((a, b) => a - b).map((index) => members[index]);
  return { visibleMembers, overflowCount: members.length - visibleMembers.length };
}

export function buildPaneGroupCardModel({
  groupId,
  root,
  isImplicit = false,
  entriesByPaneId = new Map(),
  cardModelsByPaneId = new Map(),
  workersByParent = new Map(),
  workersByPaneId = new Map(),
  gates = [],
  resolveWorkerStatus = null,
  paneLastFocusedAt = null,
  globalAgentIcons = null,
  global = null,
} = {}) {
  const leafPaneIds = [...collectStagePaneIds(root)];
  const rootSet = new Set(leafPaneIds);
  const emittedWorkerIds = new Set();
  const members = [];
  const icons = globalAgentIcons ?? global?.AgentIcons ?? globalThis.AgentIcons;

  const readLastFocusedAt = (pid) => {
    if (!pid || !paneLastFocusedAt) return 0;
    const raw = typeof paneLastFocusedAt.get === 'function' ? paneLastFocusedAt.get(pid) : paneLastFocusedAt[pid];
    return Number(raw || 0) || 0;
  };

  const buildSubagentMember = (worker, parentPaneId, { isJoined, unparented }) => {
    const resolved = typeof resolveWorkerStatus === 'function' ? resolveWorkerStatus(worker) : null;
    const baseStatus = resolved ? normalizeStatus(resolved) : defaultWorkerStatus(worker);
    const matchedGate = findWorkerPendingGate(worker, gates);
    const needsAttention = baseStatus === 'needs_you' || Boolean(matchedGate);
    const status = needsAttention ? 'needs_you' : baseStatus;
    const workerInteractiveMeta = status === 'needs_you' && !matchedGate
      ? parseInteractivePromptMeta(worker.agentStatus, worker.agentStatus?.status || worker.state)
      : { kind: matchedGate ? 'approval' : '', verb: '', summary: '' };
    const workerInteractiveKind = status === 'needs_you'
      ? (matchedGate ? 'approval' : (workerInteractiveMeta.kind || String(worker.agentStatus?.interactiveKind || '')))
      : '';
    const isQuestion = status === 'needs_you' && (workerInteractiveKind === 'question' || workerInteractiveKind === 'plan');
    const workerKind = worker.agentStatus?.appKind || worker.agentStatus?.agentType || worker.agent_type || '';
    const iconSvg = workerKind
      ? (icons?.appIcon?.(workerKind, `stage-${worker.pane_id || worker.id}`) || icons?.get?.(workerKind) || '')
      : '';
    return {
      key: 'worker:' + worker.id,
      kind: 'subagent',
      worker,
      paneId: worker.pane_id || '',
      parentPaneId: parentPaneId || '',
      isJoined,
      unparented,
      title: worker.name || worker.id,
      worktree: shortWorkerWorktree(worker.worktree_path),
      iconSvg,
      serverId: String(worker.server_id || ''),
      subagents: Array.isArray(worker.agentStatus?.subagents) ? worker.agentStatus.subagents : [],
      backgroundCommands: Array.isArray(worker.agentStatus?.backgroundCommands) ? worker.agentStatus.backgroundCommands : [],
      status,
      interactiveKind: workerInteractiveKind,
      interactivePrompt: String(worker.agentStatus?.interactivePrompt || ''),
      agentType: String(worker.agentStatus?.agentType || worker.agent_type || ''),
      toolName: String(worker.agentStatus?.toolName || ''),
      asyncAttention: Boolean(worker.agentStatus?.asyncAttention),
      isQuestion,
      unread: Boolean(worker.agentStatus?.unread ?? worker.unread),
      startedAt: Number(worker.agentStatus?.startedAt ?? worker.started_at ?? 0) || 0,
      updatedAt: Number(worker.agentStatus?.updatedAt ?? worker.updated_at ?? 0) || 0,
      stateStartedAt: Number(worker.agentStatus?.stateStartedAt ?? 0) || 0,
      needsAttention,
      matchedGate,
      excerpt: workerMemberExcerpt(worker, matchedGate, status),
      isSubagent: true,
    };
  };

  for (const pid of leafPaneIds) {
    const joinedWorker = workersByPaneId?.get?.(pid) || null;
    if (joinedWorker && joinedWorker.parent_pane_id && rootSet.has(joinedWorker.parent_pane_id)) {
      continue;
    }
    if (joinedWorker && !emittedWorkerIds.has(joinedWorker.id)) {
      emittedWorkerIds.add(joinedWorker.id);
      members.push(buildSubagentMember(joinedWorker, joinedWorker.parent_pane_id, { isJoined: true, unparented: true }));
      continue;
    }
    const entry = entriesByPaneId?.get?.(pid) || null;
    const model = cardModelsByPaneId?.get?.(pid) || (entry ? buildPaneCardModel(entry) : null);
    const index = Number.isInteger(model?.index) ? model.index : (Number.isInteger(entry?.meta?.index) ? entry.meta.index : 0);
    const paneTitle = model?.title || entry?.titleEl?.textContent?.trim() || entry?.meta?.title || pid;
    const memberStatus = model?.status || 'idle';
    const memberInteractiveKind = memberStatus === 'needs_you' ? (model?.interactiveKind || '') : '';
    const memberIsQuestion = memberStatus === 'needs_you' && (memberInteractiveKind === 'question' || memberInteractiveKind === 'plan');
    members.push({
      key: 'pane:' + pid,
      kind: 'pane',
      paneId: pid,
      index,
      title: '#' + (index + 1) + ' ' + paneTitle,
      shortTitle: paneTitle,
      iconSvg: model?.iconSvg || '',
      status: memberStatus,
      interactiveKind: memberInteractiveKind,
      interactivePrompt: model?.interactivePrompt || '',
      agentType: model?.agentType || '',
      toolName: model?.toolName || '',
      asyncAttention: Boolean(model?.asyncAttention),
      serverId: model?.serverId || '',
      subagents: Array.isArray(model?.subagents) ? model.subagents : [],
      backgroundCommands: Array.isArray(model?.backgroundCommands) ? model.backgroundCommands : [],
      isQuestion: memberIsQuestion,
      unread: Boolean(model?.unread),
      staleDone: Boolean(model?.staleDone),
      startedAt: Number(model?.startedAt || 0) || 0,
      updatedAt: Number(model?.updatedAt || 0) || 0,
      stateStartedAt: Number(model?.stateStartedAt || 0) || 0,
      excerpt: model?.spineSnippet || '',
      primaryTone: model?.primaryTone || 'default',
      openUrl: model?.openUrl || null,
      isSubagent: false,
    });

    const childWorkers = (workersByParent?.get?.(pid) || []).slice().sort((a, b) => {
      const aJoined = a?.pane_id && rootSet.has(a.pane_id) ? 0 : 1;
      const bJoined = b?.pane_id && rootSet.has(b.pane_id) ? 0 : 1;
      return aJoined - bJoined;
    });
    for (const worker of childWorkers) {
      if (!worker || emittedWorkerIds.has(worker.id)) continue;
      emittedWorkerIds.add(worker.id);
      const isJoined = Boolean(worker.pane_id && rootSet.has(worker.pane_id));
      members.push(buildSubagentMember(worker, pid, { isJoined, unparented: false }));
    }
  }

  let status = 'idle';
  let bestRank = STATUS_RANK.idle + 1;
  for (const m of members) {
    const rank = STATUS_RANK[m.status] ?? STATUS_RANK.idle;
    if (rank < bestRank) {
      bestRank = rank;
      status = m.status;
    }
  }

  let minIndex = Infinity;
  for (const pid of leafPaneIds) {
    const idx = entriesByPaneId?.get?.(pid)?.meta?.index;
    if (Number.isInteger(idx) && idx < minIndex) minIndex = idx;
  }
  if (!Number.isFinite(minIndex)) minIndex = 0;

  const paneMembers = members.filter((m) => m.kind === 'pane');
  const title = (paneMembers.length ? paneMembers : members).slice(0, 2).map((m) => m.title).join(' · ') || groupId;
  const primaryPaneId = leafPaneIds[0] || '';
  const memberStatusMap = new Map();
  const memberQuestionMap = new Map();
  for (const m of members) {
    if (m.paneId) {
      memberStatusMap.set(m.paneId, m.status);
      if (m.isQuestion) memberQuestionMap.set(m.paneId, true);
    }
  }
  const minimapRects = computeStageLayoutRects(root).map((r) => ({
    ...r,
    status: memberStatusMap.get(r.paneId) || 'idle',
    isQuestion: Boolean(memberQuestionMap.get(r.paneId)),
  }));
  const { visibleMembers, overflowCount } = selectVisibleMembers(members, 4);
  const highestMember = members.slice().sort((a, b) => (STATUS_RANK[a.status] ?? STATUS_RANK.idle) - (STATUS_RANK[b.status] ?? STATUS_RANK.idle))[0];
  const primaryAttentionMember = members.find((m) => m && m.matchedGate && m.worker)
    || members.find((m) => m && (m.status === 'needs_you' || m.needsAttention) && m.interactivePrompt && (m.paneId || m.worker))
    || members.find((m) => m && (m.status === 'needs_you' || m.needsAttention) && (m.paneId || m.worker))
    || null;
  const hasQuestion = status === 'needs_you' && members.some((m) => m.status === 'needs_you' && m.isQuestion);
  const interactiveKind = hasQuestion
    ? (members.find((m) => m.status === 'needs_you' && m.isQuestion)?.interactiveKind || 'question')
    : (status === 'needs_you' ? (members.find((m) => m.status === 'needs_you')?.interactiveKind || '') : '');
  const hasBackgroundSubagents = members.some((m) => m.isSubagent && !m.isJoined);
  const hasTeam = members.some((m) => m.isSubagent);
  const canDissolve = !isImplicit && countStagePanes(root) >= 2;
  const spineSnippet = highestMember?.excerpt || members.find((m) => m.excerpt)?.excerpt || '';
  const hasUnreadDone = members.some((m) => m.status === 'done' && m.unread === true);
  const hasUnreadInterrupted = members.some((m) => m.status === 'interrupted' && m.unread === true);
  const doneMembers = members.filter((m) => m.status === 'done');
  const staleDone = status === 'done' && !hasUnreadDone && doneMembers.length > 0 && doneMembers.every((m) => m.staleDone);
  const matchingUpdatedMembers = members.filter((m) => m.status === status && m.updatedAt > 0);
  const updatedPool = matchingUpdatedMembers.length ? matchingUpdatedMembers : members;
  const updatedAt = updatedPool.reduce((max, m) => Math.max(max, Number(m.updatedAt || 0) || 0), 0);
  const lastFocusedAt = leafPaneIds.reduce(
    (max, pid) => Math.max(max, readLastFocusedAt(pid), Number(cardModelsByPaneId?.get?.(pid)?.lastFocusedAt || 0) || 0),
    0,
  );

  return {
    groupId,
    isImplicit,
    orderKey: isImplicit ? ('team:' + primaryPaneId) : ('group:' + groupId),
    primaryPaneId,
    minIndex,
    status,
    hasNeedsYou: status === 'needs_you',
    hasQuestion,
    interactiveKind,
    hasUnreadDone,
    hasUnreadInterrupted,
    staleDone,
    updatedAt,
    lastFocusedAt,
    hasTeam,
    hasBackgroundSubagents,
    canDissolve,
    title,
    memberCount: members.length,
    members,
    visibleMembers,
    overflowCount,
    minimapRects,
    primaryAttentionMember,
    spineSnippet,
  };
}

function sameOrder(left, right) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function rankWingEntry(id, entry, getStatus, now) {
  const status = normalizeStatus(getStatus(entry));
  const meta = entry?.groupModel || entry?.cardModel || entry;
  const unread = Boolean(
    status === 'interrupted'
      ? (meta?.hasUnreadInterrupted ?? meta?.unread)
      : (meta?.hasUnreadDone ?? meta?.unread),
  );
  const updatedAt = Number(meta?.updatedAt || 0) || 0;
  const staleDone = Boolean(meta?.staleDone)
    || (status === 'done' && !unread && updatedAt > 0 && now - updatedAt > DONE_FRESH_MS);
  const lastFocusedAt = Number(entry?.lastFocusedAt ?? meta?.lastFocusedAt ?? 0) || 0;
  const index = entryOrderIndex(entry);
  let tier = 9;
  if (status === 'needs_you') tier = 0;
  else if (status === 'failed') tier = 1;
  else if (status === 'working') tier = 2;
  else if (status === 'monitoring') tier = 3;
  else if (status === 'unconfirmed') tier = 4;
  else if (status === 'done' && unread) tier = 5;
  else if (status === 'interrupted' && unread) tier = 6;
  else if (status === 'done' && !staleDone) tier = 7;
  else if (lastFocusedAt > 0) tier = 8;

  let primaryRecency = 0;
  if (tier === 2 || tier === 3 || tier === 8) primaryRecency = lastFocusedAt;
  else if (tier === 4 || tier === 5 || tier === 6) primaryRecency = updatedAt;
  else if (tier === 7) primaryRecency = Math.max(lastFocusedAt, updatedAt);
  else if (tier === 9) primaryRecency = updatedAt > 0 ? Math.floor(updatedAt / 60000) : 0;

  return { id, tier, updatedAt, lastFocusedAt, primaryRecency, index };
}

function compareRankedEntries(a, b) {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.tier === 0 || a.tier === 1 || a.tier === 4 || a.tier === 5 || a.tier === 6) {
    return (b.updatedAt - a.updatedAt) || (b.lastFocusedAt - a.lastFocusedAt) || (a.index - b.index);
  }
  return (b.primaryRecency - a.primaryRecency) || (a.index - b.index);
}

export function createStableOrderController({ settleMs = 3000 } = {}) {
  let frozen = false;
  let visible = [];
  let pending = [];
  let pendingSince = 0;

  return {
    freeze() { frozen = true; pending = []; pendingSince = 0; },
    unfreeze() { frozen = false; },
    isFrozen() { return frozen; },
    reset() { frozen = false; visible = []; pending = []; pendingSince = 0; },
    nextSettleIn(now = Date.now()) {
      if (frozen || !pending.length) return 0;
      return Math.max(0, settleMs - (now - pendingSince));
    },
    sort(entries, getStatus, now = Date.now(), { immediate = false } = {}) {
      const current = new Map(entries.map((entry) => [paneIdOf(entry) ?? entry, entry]));
      const remaining = visible.filter((id) => current.has(id));
      const known = new Set(remaining);
      if (immediate) {
        const ranked = [...current].map(([id, entry]) => rankWingEntry(id, entry, getStatus, now))
          .sort(compareRankedEntries);
        pending = [];
        pendingSince = 0;
        visible = ranked.map(({ id }) => id);
      } else if (frozen) {
        visible = remaining.concat([...current.keys()].filter((id) => !known.has(id)));
      } else {
        const ranked = [...current].map(([id, entry]) => rankWingEntry(id, entry, getStatus, now))
          .sort(compareRankedEntries);
        const urgent = ranked.filter(({ tier }) => tier < 2).map(({ id }) => id);
        const candidate = ranked.filter(({ tier }) => tier >= 2).map(({ id }) => id);
        const candidatePos = new Map(candidate.map((id, i) => [id, i]));
        const regular = new Set(candidate);
        const held = remaining.filter((id) => regular.has(id));
        for (const newId of candidate) {
          if (known.has(newId)) continue;
          const wantPos = candidatePos.get(newId) ?? held.length;
          let insertAt = held.findIndex((existingId) => (candidatePos.get(existingId) ?? Infinity) > wantPos);
          if (insertAt < 0) insertAt = held.length;
          held.splice(insertAt, 0, newId);
        }
        if (sameOrder(held, candidate)) {
          pending = [];
          pendingSince = 0;
        } else if (!sameOrder(pending, candidate)) {
          pending = candidate;
          pendingSince = now;
        }
        const settled = !pending.length || now - pendingSince >= settleMs;
        if (settled) {
          pending = [];
          pendingSince = 0;
        }
        visible = urgent.concat(settled ? candidate : held);
      }
      return visible.map((id) => current.get(id));
    },
  };
}
