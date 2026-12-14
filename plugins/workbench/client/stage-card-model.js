import { parseTilePayload } from './tile-registry.js';
import { collectStagePaneIds, computeStageLayoutRects, countStagePanes } from './stage-group.js';

export const DONE_FRESH_MS = 30 * 60 * 1000;

const SCAN_LINES = 40;
const EXCERPT_WIDTH = 140;
const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'nu', 'nushell', 'pwsh', 'powershell', 'cmd', 'login']);
const STATUS_ALIASES = {
  'needs-you': 'needs_you', permission: 'needs_you', waiting: 'needs_you', approval: 'needs_you',
  error: 'failed', running: 'working', busy: 'working', completed: 'done',
};
const STATUS_RANK = { needs_you: 0, failed: 1, working: 2, done: 3, idle: 4 };
const TUI_FOOTER = /\b(?:WORK|READY)\s+\[(?:AUTO|MANUAL|PLAN)\]|^\s*[◆●•]\s*(?:WORK|READY)\b|Orchestrator\s*\(|\?\s*for\s+shortcuts|esc\s+to\s+interrupt|shift\+tab|bypass\s+permissions|^\s*ctrl\+|\bctrl\+[a-z]\b.*\bctrl\+[a-z]\b|^\s*context:\s*\d+(?:\.\d+)?%|^\s*ctx\b[\s█▓░▒·]*\d+(?:\.\d+)?%|·\s*Orchestrator\s*·|\b5h\s+\d+%\s*·|\besc\s+to\s+cancel\b|\bPress\s+up\s+to\s+edit(?:\s+queued\s+messages)?\b|\b\d+(?:\.\d+)?%\s*context\s+left\b|\btab\s+to\s+queue\b|\baccept\s+edits\s+on\b|\bplan\s+mode\s+on\b|\bauto-compact\b|^\s*❯\s*Try\s+"|^(?:ctx?|ready|work|wk|bg|art|[RW])$/i;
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
  }
  const result = [];
  for (let index = lines.length - 1; index >= first && result.length < maxLines; index -= 1) {
    const rawLine = lines[index];
    if (typeof rawLine !== 'string') continue;
    const overwrite = rawLine.split('\r').filter(Boolean).at(-1) ?? '';
    const line = stripAnsi(overwrite).trim().replace(/^[│┃║]\s*|\s*[│┃║]$/g, '');
    if (!line || TUI_FOOTER.test(line)) continue;
    const excerpt = line.replace(LEADING_DECORATION, '').replace(/^[）)】\].,;:。，；：、\s]+/, '').trim();
    if (!excerpt || TUI_FOOTER.test(excerpt) || BARE_PROMPT.test(excerpt)) continue;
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

function actionVerbFor(info, status) {
  if (status === 'needs_you') {
    return typeof info?.interactivePrompt === 'string' && info.interactivePrompt.trim()
      ? info.interactivePrompt.trim() : '待确认';
  }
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
  const status = normalizeStatus(ctx.status ?? info?.status ?? meta.status);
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
  const subagents = info?.subagentCount > 0 ? `+${info.subagentCount}` : '';
  const summary = ctx.serverSummary;
  const summaryLines = cleanLines(summary?.text ?? summary?.lines ?? summary, SCAN_LINES);
  const summaryText = excerptText(summaryLines.slice(-2)).join('\n');
  const rawTerminal = terminalRawLines(entry);
  const terminal = cleanLines(rawTerminal, SCAN_LINES);
  const terminalText = excerptText(terminal.slice(-2)).join('\n');
  const lastMessage = cleanTerminalLines(info?.lastMessage, SCAN_LINES).join('\n');
  const prompt = cleanTerminalLines(info?.prompt, SCAN_LINES).join('\n');
  const isAgent = Boolean(info?.agentType || meta.agentType || icons?.isAgentKind?.(kind));
  const agentMeta = [shortModel, subagents, branch || shortCwd];
  const actionVerb = actionVerbFor(info, status);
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
    primaryTone = 'attention';
    primaryText = lastMessage || prompt || summaryText || terminalText;
    metaItems = agentMeta;
  } else if (status === 'failed') {
    scenario = 'agent_failed';
    primaryTone = 'danger';
    const reason = cleanTerminalLines(info?.reason, SCAN_LINES);
    const error = [...summaryLines, ...terminal, ...reason, ...lastMessage.split('\n')].find((line) => ERROR_LINE.test(line));
    primaryText = error ? excerptText([error])[0] : reason.join('\n') || lastMessage || (summary?.kindHint === 'error' ? summaryText : '');
    metaItems = [shortModel, branch || shortCwd];
  } else if (status === 'working') {
    scenario = 'agent_working';
    const checkpoint = cleanTerminalLines(ctx.teamWorker?.checkpoint_text, SCAN_LINES).join('\n');
    const activity = checkpoint || lastMessage || prompt || summaryText || terminalText;
    compact = !activity && !shortModel;
    primaryText = activity || (compact ? '' : shortCwd);
    if (Number.isFinite(info?.progress) && info.progress >= 0 && info.progress <= 100) progress = info.progress;
    metaItems = agentMeta;
  } else if (status === 'done') {
    scenario = 'agent_done';
    staleDone = Boolean(info?.updatedAt && (ctx.now ?? Date.now()) - info.updatedAt > DONE_FRESH_MS);
    primaryText = lastMessage || summaryText || terminalText;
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
    actionVerb, primaryText, primaryTone, progress, metaItems, metaLeft: [...metaItems], metaRight,
    contextPct, contextLevel, updatedAt, startedAt, spineSnippet, openUrl,
  };
}

function defaultWorkerStatus(worker) {
  if (!worker || typeof worker !== 'object') return 'idle';
  if (worker.unread_attention) return 'needs_you';
  const raw = String(worker.agentStatus?.status || worker.agentStatus?.state || worker.state || '').toLowerCase();
  if (raw === 'waiting_attention' || raw === 'needs_you' || raw === 'needs-you' || raw === 'attention') return 'needs_you';
  if (raw === 'failed' || raw === 'error' || worker.checkpoint_status === 'failed') return 'failed';
  if (worker.checkpoint_status === 'blocked') return 'needs_you';
  if (raw === 'agent_running' || raw === 'starting' || raw === 'monitoring') return 'working';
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

function workerMemberExcerpt(worker, gate) {
  const raw = gate?.question || cleanTerminalLines(worker.checkpoint_text || worker.agentStatus?.prompt || worker.agentStatus?.lastMessage, 1).join(' ');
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
} = {}) {
  const leafPaneIds = [...collectStagePaneIds(root)];
  const rootSet = new Set(leafPaneIds);
  const emittedWorkerIds = new Set();
  const members = [];

  const buildSubagentMember = (worker, parentPaneId, { isJoined, unparented }) => {
    const resolved = typeof resolveWorkerStatus === 'function' ? resolveWorkerStatus(worker) : null;
    const baseStatus = resolved ? normalizeStatus(resolved) : defaultWorkerStatus(worker);
    const matchedGate = findWorkerPendingGate(worker, gates);
    const needsAttention = baseStatus === 'needs_you' || Boolean(matchedGate);
    const status = needsAttention ? 'needs_you' : baseStatus;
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
      status,
      needsAttention,
      matchedGate,
      excerpt: workerMemberExcerpt(worker, matchedGate),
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
    members.push({
      key: 'pane:' + pid,
      kind: 'pane',
      paneId: pid,
      index,
      title: '#' + (index + 1) + ' ' + paneTitle,
      shortTitle: paneTitle,
      iconSvg: model?.iconSvg || '',
      status: model?.status || 'idle',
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
  for (const m of members) {
    if (m.paneId) memberStatusMap.set(m.paneId, m.status);
  }
  const minimapRects = computeStageLayoutRects(root).map((r) => ({
    ...r,
    status: memberStatusMap.get(r.paneId) || 'idle',
  }));
  const { visibleMembers, overflowCount } = selectVisibleMembers(members, 4);
  const highestMember = members.slice().sort((a, b) => (STATUS_RANK[a.status] ?? 4) - (STATUS_RANK[b.status] ?? 4))[0];
  const primaryAttentionMember = members.find((m) => m.needsAttention && m.worker) || null;
  const hasBackgroundSubagents = members.some((m) => m.isSubagent && !m.isJoined);
  const hasTeam = members.some((m) => m.isSubagent);
  const canDissolve = !isImplicit && countStagePanes(root) >= 2;
  const spineSnippet = highestMember?.excerpt || members.find((m) => m.excerpt)?.excerpt || '';

  return {
    groupId,
    isImplicit,
    orderKey: isImplicit ? ('team:' + primaryPaneId) : ('group:' + groupId),
    primaryPaneId,
    minIndex,
    status,
    hasNeedsYou: status === 'needs_you',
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

export function createStableOrderController({ settleMs = 3000 } = {}) {
  let frozen = false;
  let visible = [];
  let pending = [];
  let pendingSince = 0;

  return {
    freeze() { frozen = true; pending = []; },
    unfreeze() { frozen = false; },
    isFrozen() { return frozen; },
    reset() { frozen = false; visible = []; pending = []; pendingSince = 0; },
    sort(entries, getStatus, now = Date.now()) {
      const current = new Map(entries.map((entry) => [paneIdOf(entry) ?? entry, entry]));
      const remaining = visible.filter((id) => current.has(id));
      const known = new Set(remaining);
      if (frozen) {
        visible = remaining.concat([...current.keys()].filter((id) => !known.has(id)));
      } else {
        const ranked = [...current].map(([id, entry]) => ({
          id, rank: STATUS_RANK[normalizeStatus(getStatus(entry))], index: entryOrderIndex(entry),
        })).sort((a, b) => a.rank - b.rank || a.index - b.index);
        const urgent = ranked.filter(({ rank }) => rank < STATUS_RANK.working).map(({ id }) => id);
        const candidate = ranked.filter(({ rank }) => rank >= STATUS_RANK.working).map(({ id }) => id);
        const regular = new Set(candidate);
        const held = remaining.filter((id) => regular.has(id)).concat(candidate.filter((id) => !known.has(id)));
        if (sameOrder(held, candidate)) {
          pending = [];
        } else if (!sameOrder(pending, candidate)) {
          pending = candidate;
          pendingSince = now;
        }
        visible = urgent.concat(pending.length && now - pendingSince < settleMs ? held : candidate);
      }
      return visible.map((id) => current.get(id));
    },
  };
}
