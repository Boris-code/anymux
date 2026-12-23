// Spatial Stage View Engine: 5 stage modes, 3-tier Spatial Zoom, and 60fps WAAPI FLIP transitions.

import {
  actionVerbFor,
  buildPaneCardModel,
  cleanTerminalLines,
  parseInteractivePromptMeta,
  resolveWorkerSummary,
} from './stage-card-model.js';
import { collectStagePaneIds, computeDropZone, serializeStageGroup } from './stage-group.js';

export const STAGE_MODES = [
  ['tile', '平铺', '1'],
  ['cockpit', '驾驶舱', '2'],
  ['deck', '纵深卡', '3'],
  ['ribbon', '卷轴', '4'],
  ['workplane', '画布', '5'],
];

export const STAGE_MODE_LABELS = {
  tile: '平铺',
  cockpit: '驾驶舱',
  deck: '纵深卡',
  ribbon: '卷轴',
  workplane: '画布',
};

export const STAGE_MODE_ICONS = {
  tile: '<svg class="wb-mode-thumb" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M13.5 4.5v15M13.5 12H21"/></svg>',
  cockpit: '<svg class="wb-mode-thumb" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="12" height="15" rx="2.5"/><path d="M19.5 6v4.5M19.5 13.5V18"/></svg>',
  deck: '<svg class="wb-mode-thumb" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.5 4.5h9M5.25 7.5h13.5"/><rect x="3" y="10.5" width="18" height="9" rx="2.2"/></svg>',
  ribbon: '<svg class="wb-mode-thumb" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7.5" y="4.5" width="9" height="15" rx="2.2"/><path d="M3.75 7.5v9M20.25 7.5v9"/></svg>',
  workplane: '<svg class="wb-mode-thumb" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="7.5" height="6" rx="1.6"/><rect x="13.5" y="4.5" width="7.5" height="6" rx="1.6"/><rect x="8.25" y="13.5" width="7.5" height="6" rx="1.6"/><path d="M10.5 7.5h3M12 7.5v6"/></svg>',
};

export const STAGE_PRESET_ICONS = {
  'main-vertical': '<svg class="vp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="15" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/><rect x="18" y="1" width="9" height="7" rx="1.5"/><rect x="18" y="10" width="9" height="7" rx="1.5"/></svg>',
  tiled: '<svg class="vp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="12" height="7" rx="1.5" fill="currentColor" fill-opacity="0.18"/><rect x="15" y="1" width="12" height="7" rx="1.5"/><rect x="1" y="10" width="12" height="7" rx="1.5"/><rect x="15" y="10" width="12" height="7" rx="1.5"/></svg>',
  'even-horizontal': '<svg class="vp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="6" height="16" rx="1.5"/><rect x="9" y="1" width="10" height="16" rx="1.5" fill="currentColor" fill-opacity="0.18"/><rect x="21" y="1" width="6" height="16" rx="1.5"/></svg>',
  'main-horizontal': '<svg class="vp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="26" height="9.5" rx="1.8" fill="currentColor" fill-opacity="0.18"/><rect x="1" y="12.5" width="12" height="4.5" rx="1.2"/><rect x="15" y="12.5" width="12" height="4.5" rx="1.2"/></svg>',
  right: '<svg class="vp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="17" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/><rect x="20" y="1" width="7" height="16" rx="1.5"/></svg>',
  left: '<svg class="vp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="7" height="16" rx="1.5"/><rect x="10" y="1" width="17" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/></svg>',
  both: '<svg class="vp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="5" height="16" rx="1.2"/><rect x="8" y="1" width="12" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/><rect x="22" y="1" width="5" height="16" rx="1.2"/></svg>',
  edge: '<svg class="vp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="22" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/><path d="M26 2v14" stroke-width="2"/></svg>',
  spine: '<svg class="vp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="5" y="1" width="18" height="8" rx="1.5"/><rect x="3" y="4" width="22" height="8" rx="1.5" fill="var(--workspace-panel, #1e202c)"/><rect x="1" y="7" width="26" height="10" rx="1.8" fill="var(--workspace-panel, #1e202c)"/><rect x="1" y="7" width="26" height="10" rx="1.8" fill="currentColor" fill-opacity="0.18"/></svg>',
};

function stageIcon(contents) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + contents + '</svg>';
}

export const STAGE_ACTION_ICONS = {
  addPane: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  splitRight: stageIcon('<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M12 4.5v15"/>'),
  splitBottom: stageIcon('<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M3 12h18"/>'),
  unstage: stageIcon('<path d="M11 20H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6M13 14l8 7m-6 0h6v-6"/>'),
  dissolve: stageIcon('<path d="M16 4h4v4M20 4l-6 6M8 20H4v-4M4 20l6-6M15 15l5 5M4 4l5 5"/>'),
  close: stageIcon('<path d="M18 6 6 18M6 6l12 12"/>'),
  externalUrl: stageIcon('<path d="M14 3h7v7m0-7-9 9m8 1v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h6"/>'),
  defaultPane: stageIcon('<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/>'),
};

const STAGE_PANE_MIME = 'application/x-anymux-stage-pane';
const STAGE_PANE_PREFIX = 'stage-pane:';
const STATUS_RANK = {
  needs_you: 0,
  failed: 1,
  error: 1,
  working: 2,
  running: 2,
  monitoring: 3,
  unconfirmed: 4,
  interrupted: 5,
  done: 6,
  completed: 6,
  idle: 7,
};
const TIMED_STAGE_STATUSES = new Set(['working', 'needs_you', 'failed', 'monitoring', 'unconfirmed', 'interrupted', 'done']);
const ACTIVE_CHILD_STAGE_STATUSES = new Set(['working', 'monitoring', 'needs_you']);
const STAGE_SPINNER_PERIOD_MS = 850;
const STAGE_SAFE_MENU_KEY_RE = /^(?:\x1b\[[AB])*\r$/;
const STAGE_RECOMMENDED_RE = /\s*(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\[\s*recommended\s*\]|\[\s*推荐\s*\])\s*$/i;
const STAGE_TIMER_SVG = '<svg class="seam-wing-child-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8.5" r="5"/><path d="M8 5.8v2.9l2 1.2M6.2 2h3.6"/></svg>';
const STAGE_CMD_SVG = '<svg class="seam-wing-child-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 5.5 3 2.5-3 2.5M9 10.5h3"/></svg>';
const STAGE_STAR_SVG = '<svg class="seam-wing-star" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1.6l1.95 4.02 4.43.62-3.22 3.1.78 4.41L8 11.64 4.06 13.75l.78-4.41-3.22-3.1 4.43-.62L8 1.6z"/></svg>';

function formatStageDurationCompact(ms, roundMode = 'round') {
  const val = Math.max(0, Number(ms) || 0);
  if (val < 60_000) return `${Math.max(1, Math.floor(val / 1000))}s`;
  if (val < 3_600_000) {
    const m = roundMode === 'floor' ? Math.max(1, Math.floor(val / 60_000)) : Math.max(1, Math.round(val / 60_000));
    return `${m}m`;
  }
  const totalMins = Math.floor(val / 60_000);
  const h = Math.floor(totalMins / 60);
  const rem = totalMins % 60;
  return rem > 0 && h < 10 ? `${h}h${rem}m` : `${h}h`;
}

function parseStageTimerMs(text) {
  if (typeof text !== 'string') return 0;
  const m = text.match(/(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|小时|m|min|mins|minute|minutes|分钟|分|s|sec|secs|second|seconds|秒)\b.*?(?:timer|countdown|remind|倒计时|定时)/i)
    || text.match(/(?:timer|countdown|remind|sleep|倒计时|定时)\s*[:：\-]?\s*(\d+(?:\.\d+)?)\s*(h|m|s|min|sec|小时|分钟|分|秒)?/i);
  if (!m) return 0;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const unit = String(m[2] || 's').toLowerCase();
  if (unit === 'h' || unit === 'hr' || unit === 'hrs' || unit === 'hour' || unit === 'hours' || unit === '小时') return Math.round(num * 3_600_000);
  if (unit === 'm' || unit === 'min' || unit === 'mins' || unit === 'minute' || unit === 'minutes' || unit === '分钟' || unit === '分') return Math.round(num * 60_000);
  return Math.round(num * 1000);
}

const STAGE_OPAQUE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAGE_OPAQUE_HEX_RE = /^(?:(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,15}|[0-9a-f]{16,40})$/i;
const STAGE_OPAQUE_SYNTHETIC_ID_RE = /^(?:sub-\d+-\d+|(?:sub|subagent|agent|task|worker|call|toolu)[-_](?:(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,15}|[0-9a-f]{16,40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+-\d+))$/i;
const STAGE_SWARM_WORKER_WRAPPER_RE = /^swarm\s+worker\s*[(\uFF08]\s*(.+?)\s*[)\uFF09]$/i;
const STAGE_GENERIC_SUBAGENT_ROLE_RE = /^(?:worker|subagent|swarm\s+worker)$/i;
const STAGE_SUBAGENT_TOOL_VERBS = {
  edit: '编辑',
  edit_file: '编辑',
  replace_file_content: '编辑',
  multi_replace_file_content: '编辑',
  write: '写入',
  write_file: '写入',
  write_to_file: '写入',
  bash: '执行',
  run_command: '执行',
  terminal: '执行',
  read: '读取',
  read_file: '读取',
  view_file: '读取',
  search: '检索',
  grep: '检索',
  grep_search: '检索',
  rg: '检索',
  find: '检索',
  find_by_name: '检索',
  glob: '检索',
  search_web: '检索',
  run_workflow: '工作流',
  swarm: '协调团队',
  post_message: '汇报',
  send_message: '汇报',
  invoke_subagent: '派发子任务',
};
const STAGE_AGENT_DISPLAY_LABELS = {
  claude: 'Claude',
  'claude-code': 'Claude',
  codex: 'Codex',
  'codex-cli': 'Codex',
  antigravity: 'Antigravity',
  agy: 'Antigravity',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  qoder: 'Qoder CLI',
  aider: 'Aider',
  kimi: 'Kimi',
  'qwen-code': 'Qwen Code',
  qwen: 'Qwen Code',
};

function isOpaqueStageSubagentId(text) {
  if (typeof text !== 'string') return false;
  const s = text.trim();
  if (!s) return false;
  return STAGE_OPAQUE_UUID_RE.test(s) || STAGE_OPAQUE_HEX_RE.test(s) || STAGE_OPAQUE_SYNTHETIC_ID_RE.test(s);
}

function cleanStageSubagentName(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  const wrapped = s.match(STAGE_SWARM_WORKER_WRAPPER_RE);
  if (wrapped) s = wrapped[1].trim();
  if (!s || isOpaqueStageSubagentId(s)) return '';
  return s;
}

function formatStageSubagentToolVerb(toolName) {
  if (typeof toolName !== 'string') return '';
  const clean = toolName.trim();
  if (!clean) return '';
  const norm = clean.toLowerCase().replace(/[\s-]+/g, '_');
  if (STAGE_SUBAGENT_TOOL_VERBS[norm]) return STAGE_SUBAGENT_TOOL_VERBS[norm];
  if (norm.startsWith('browser_') || norm === 'browser') return '浏览器';
  return clean;
}

function normalizeStageAgentKey(raw) {
  if (typeof raw !== 'string') return '';
  const norm = raw.trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (norm === 'agy' || norm === 'antigravity-cli') return 'antigravity';
  if (norm === 'claude-code' || norm === 'claudecode') return 'claude';
  if (norm === 'codex-cli' || norm === 'openai-codex') return 'codex';
  if (norm === 'gemini-cli') return 'gemini';
  return norm;
}

function resolveStageChildRows(win, model, maxRows = 2) {
  if (!model || typeof model !== 'object') return { rows: [], overflow: 0, total: 0 };
  if (typeof win?.AgentIcons?.formatChildRows === 'function') {
    return win.AgentIcons.formatChildRows(model, { maxRows });
  }
  const now = Date.now();
  const parentAgentNorm = normalizeStageAgentKey(model.agentType || '');
  const rows = [];
  const unnamedRows = [];
  for (const sub of (Array.isArray(model.subagents) ? model.subagents : [])) {
    if (!sub) continue;
    if (typeof sub === 'string') {
      const trimmed = sub.trim();
      if (!trimmed) continue;
      const cleanName = cleanStageSubagentName(trimmed);
      const strRow = { kind: 'subagent', status: 'working', name: cleanName, detail: '', timeText: '', expiresAt: 0 };
      if (!cleanName) unnamedRows.push(strRow);
      rows.push(strRow);
      continue;
    }
    if (typeof sub !== 'object') continue;
    const rawSt = String(sub.status || sub.state || 'working').trim().toLowerCase();
    if (rawSt === 'done' || rawSt === 'idle' || rawSt === 'ended' || rawSt === 'stopped' || rawSt === 'completed' || rawSt === 'agent_stopped') continue;
    const subStatus = normalizeStageStatus(rawSt);
    let name = cleanStageSubagentName(sub.name);
    if (!name) {
      const cleanedRole = cleanStageSubagentName(sub.role);
      if (cleanedRole && !STAGE_GENERIC_SUBAGENT_ROLE_RE.test(cleanedRole)) {
        name = cleanedRole;
      }
    }
    if (!name && typeof sub.label === 'string') {
      const rawLabel = sub.label.trim();
      if (rawLabel && !rawLabel.includes('\n') && !rawLabel.includes('\r')) {
        const cleanedLabel = cleanStageSubagentName(rawLabel);
        if (cleanedLabel && cleanedLabel.length <= 24) {
          name = cleanedLabel;
        }
      }
    }
    if (!name && typeof sub.agentType === 'string') {
      const rawSubAgent = sub.agentType.trim();
      const subAgentNorm = normalizeStageAgentKey(rawSubAgent);
      if (rawSubAgent && !isOpaqueStageSubagentId(rawSubAgent) && !STAGE_GENERIC_SUBAGENT_ROLE_RE.test(rawSubAgent) && subAgentNorm !== parentAgentNorm) {
        name = STAGE_AGENT_DISPLAY_LABELS[subAgentNorm] || rawSubAgent;
      }
    }
    let detail = '';
    const detailCandidates = [sub.toolDetail, sub.prompt, sub.lastMessage, sub.task, sub.label];
    for (const cand of detailCandidates) {
      if (typeof cand !== 'string') continue;
      const firstLine = cand.trim().split(/\r?\n/)[0]?.trim() || '';
      if (firstLine && !isOpaqueStageSubagentId(firstLine) && (!name || (firstLine !== name && cleanStageSubagentName(firstLine) !== name))) {
        detail = firstLine;
        break;
      }
    }
    if (!detail) {
      const toolVerb = formatStageSubagentToolVerb(sub.toolName);
      if (toolVerb && toolVerb !== name) detail = toolVerb;
    }
    if (!detail) {
      if (subStatus === 'needs_you') detail = '需确认';
      else if (subStatus === 'failed') detail = '异常';
      else if (subStatus === 'monitoring') detail = '监控中';
      else if (subStatus === 'unconfirmed') detail = '待确认';
    }
    const started = Number(sub.startedAt || 0) || 0;
    const timeText = started > 0 && now >= started + 1000 ? formatStageDurationCompact(now - started, 'floor') : '';
    const subRow = { kind: 'subagent', status: subStatus, name, detail, timeText, expiresAt: 0 };
    if (!name) unnamedRows.push(subRow);
    rows.push(subRow);
  }
  const anchorFallback = Number(model.stateStartedAt || model.startedAt || model.updatedAt || 0) || 0;
  for (const bg of (Array.isArray(model.backgroundCommands) ? model.backgroundCommands : [])) {
    if (!bg) continue;
    const label = typeof bg === 'string' ? bg.trim() : String(bg.label || bg.name || bg.command || bg.cmd || '').trim();
    if (!label) continue;
    const dur = (typeof bg === 'object' ? Number(bg.durationMs || 0) : 0) || parseStageTimerMs(label);
    const exp = typeof bg === 'object' ? Number(bg.expiresAt || 0) : 0;
    const anchor = (typeof bg === 'object' ? Number(bg.startedAt || bg.updatedAt || 0) : 0) || anchorFallback;
    const isTimer = exp > 0 || dur > 0 || /\b(?:timer|cron|countdown)\b|倒计时/i.test(label);
    let timeText = '';
    let detail = '';
    let expiresAt = exp;
    if (exp > 0) {
      timeText = exp > now ? `剩余 ${formatStageDurationCompact(exp - now)}` : '即将触发';
    } else if (dur > 0 && anchor > 0) {
      expiresAt = anchor + dur;
      timeText = expiresAt > now ? `剩余 ${formatStageDurationCompact(expiresAt - now)}` : '已到期';
    } else if (anchor > 0 && now > anchor + 1000) {
      timeText = `运行 ${formatStageDurationCompact(now - anchor, 'floor')}`;
    } else {
      detail = '后台运行';
    }
    rows.push({ kind: isTimer ? 'timer' : 'command', status: 'monitoring', name: label, detail, timeText, expiresAt });
  }
  const childRank = { needs_you: 0, permission: 0, failed: 1, working: 2, monitoring: 3, unconfirmed: 4 };
  rows.sort((a, b) => {
    const ra = childRank[a.status] ?? 5;
    const rb = childRank[b.status] ?? 5;
    if (ra !== rb) return ra - rb;
    if (a.kind !== b.kind) {
      if (a.kind === 'subagent') return -1;
      if (b.kind === 'subagent') return 1;
    }
    return 0;
  });
  if (unnamedRows.length > 0) {
    let unnamedIdx = 0;
    for (const item of rows) {
      if (item.kind === 'subagent' && !item.name) {
        unnamedIdx += 1;
        item.name = unnamedRows.length > 1 ? `子代理 ${unnamedIdx}` : '子代理';
        if (item.detail === item.name) item.detail = '';
      }
    }
  }
  return {
    rows: rows.slice(0, maxRows),
    overflow: Math.max(0, rows.length - maxRows),
    total: rows.length,
  };
}

function parseStageInteractivePrompt(win, rawPrompt, meta = {}) {
  if (typeof win?.AgentIcons?.parseInteractivePrompt === 'function') {
    return win.AgentIcons.parseInteractivePrompt(rawPrompt, meta);
  }
  if (!rawPrompt || typeof rawPrompt !== 'string') return null;
  const trimmed = rawPrompt.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const requiresTerminal = Boolean(parsed.requiresTerminal || String(meta.agentType || '').toLowerCase() === 'omp');
  if (Array.isArray(parsed.questions) && parsed.questions.length > 0) {
    const questions = parsed.questions.map((q) => {
      const qText = String(q?.question || q?.title || q?.prompt || q?.label || '').trim();
      const rawOpts = Array.isArray(q?.options) ? q.options : [];
      const options = rawOpts.map((opt, idx) => {
        const rawLabel = typeof opt === 'string' ? opt.trim() : String(opt?.label || opt?.title || opt?.text || '').trim();
        if (!rawLabel) return null;
        const recommended = Boolean((typeof opt === 'object' && (opt?.recommended || opt?.isRecommended)) || STAGE_RECOMMENDED_RE.test(rawLabel) || /^★/.test(rawLabel));
        const label = rawLabel.replace(/^★\s*/, '').replace(STAGE_RECOMMENDED_RE, '').trim() || rawLabel;
        return { index: idx, label, description: typeof opt === 'object' ? String(opt?.description || '').trim() : '', recommended };
      }).filter(Boolean);
      return qText ? { question: qText, multiSelect: Boolean(q?.multiSelect || q?.multi || q?.isMultiSelect), allowOther: q?.allowOther !== false, options } : null;
    }).filter(Boolean);
    if (questions.length) {
      return { kind: 'question', replyKind: 'question', structured: true, questions, summary: questions[0].question, requiresTerminal };
    }
  }
  if (typeof parsed.question === 'string' && parsed.question.trim()) {
    const rawOpts = Array.isArray(parsed.options) ? parsed.options : [];
    const options = rawOpts.map((opt, idx) => {
      const rawLabel = typeof opt === 'string' ? opt.trim() : String(opt?.label || opt?.title || opt?.text || '').trim();
      if (!rawLabel) return null;
      const recommended = Boolean((typeof opt === 'object' && (opt?.recommended || opt?.isRecommended)) || STAGE_RECOMMENDED_RE.test(rawLabel) || /^★/.test(rawLabel));
      const label = rawLabel.replace(/^★\s*/, '').replace(STAGE_RECOMMENDED_RE, '').trim() || rawLabel;
      return { index: idx, label, description: typeof opt === 'object' ? String(opt?.description || '').trim() : '', recommended };
    }).filter(Boolean);
    const qText = parsed.question.trim();
    return {
      kind: 'question',
      replyKind: 'question',
      structured: true,
      questions: [{ question: qText, multiSelect: Boolean(parsed.multiSelect || parsed.multi || parsed.isMultiSelect), allowOther: parsed.allowOther !== false, options }],
      summary: qText,
      requiresTerminal,
    };
  }
  if (parsed.approval && typeof parsed.approval === 'object') {
    return {
      kind: 'approval', replyKind: 'approval', structured: true,
      tool: String(parsed.approval.tool || meta.toolName || '').trim(),
      summary: String(parsed.approval.summary || '').trim(),
      requiresTerminal,
    };
  }
  if (parsed.folderTrust && typeof parsed.folderTrust === 'object') {
    const ft = parsed.folderTrust;
    const escBack = ft.escBack === true;
    let trustSend = null;
    if (Object.hasOwn(ft, 'trustSend') && ft.trustSend != null) {
      if (typeof ft.trustSend !== 'string' || !STAGE_SAFE_MENU_KEY_RE.test(ft.trustSend)) return null;
      trustSend = ft.trustSend;
    }
    const choices = [
      ...(trustSend ? [{ label: '信任目录', send: trustSend, primary: true, danger: false }] : []),
      { label: escBack ? '返回' : '退出', send: '\x1b', primary: false, danger: !escBack },
    ];
    return { kind: 'trust', replyKind: 'trust', structured: true, trustSend, escBack, choices, requiresTerminal: false };
  }
  if (parsed.startupMenu && typeof parsed.startupMenu === 'object' && Array.isArray(parsed.startupMenu.choices)) {
    const choices = [];
    for (const ch of parsed.startupMenu.choices.slice(0, 9)) {
      const label = typeof ch?.label === 'string' ? ch.label.trim() : '';
      const send = ch?.send;
      if (!label || typeof send !== 'string' || (send !== '\x1b' && !STAGE_SAFE_MENU_KEY_RE.test(send))) return null;
      choices.push({ label, send, primary: choices.length === 0 && send !== '\x1b', danger: send === '\x1b' });
    }
    return { kind: 'menu', replyKind: 'menu', structured: true, choices, requiresTerminal: choices.length === 0 };
  }
  if (parsed.interactive && typeof parsed.interactive === 'object') {
    const isPlan = /plan/i.test(String(parsed.interactive.tool || meta.toolName || ''));
    return { kind: isPlan ? 'plan' : 'approval', replyKind: 'approval', structured: true, isPlan, requiresTerminal };
  }
  return null;
}

function dispatchStageInteractiveReply(win, serverId, payload) {
  const sid = serverId || win?.Api?.activeServerId?.() || 'local';
  if (typeof win?.AgentStatus?.sendInteractiveReply === 'function') {
    return win.AgentStatus.sendInteractiveReply(sid, payload);
  }
  const workspace = win?.AppShell?.workspace?.(sid);
  const snap = win?.AgentStatus?.getSnapshot?.(sid);
  const body = { ...payload };
  if (!body.serverInstance) {
    const inst = snap?.serverInstance || workspace?.instanceId || '';
    if (inst) body.serverInstance = inst;
  }
  const cleanBody = {};
  for (const [k, v] of Object.entries(body)) {
    if (v !== undefined && v !== null && v !== '') cleanBody[k] = v;
  }
  const url = typeof win?.Api?.nodeUrl === 'function'
    ? win.Api.nodeUrl(sid, '/api/agent-events/interactive-reply')
    : '/api/agent-events/interactive-reply';
  const headers = {
    'Content-Type': 'application/json',
    ...(typeof win?.Auth?.headers === 'function' ? win.Auth.headers() : {}),
  };
  if (typeof win?.fetch !== 'function') {
    return Promise.resolve({ ok: false, status: 0, code: 'no_fetch', error: '无法发送请求' });
  }
  return win.fetch(url, { method: 'POST', headers, body: JSON.stringify(cleanBody) })
    .then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.ok !== false && data?.success !== false) {
        return { ok: true, status: res.status || 200, data };
      }
      const errMsg = data?.error || '';
      if (res.status === 409) {
        win?.AppShell?.toast?.(errMsg || '该提示已过期或已处理，已刷新状态');
        win?.AgentStatus?.fetch?.(sid);
        return { ok: false, status: 409, code: data?.code || 'stale_prompt', error: errMsg };
      }
      if (res.status === 422) {
        const msg = errMsg
          ? (errMsg.includes('跳转') ? errMsg : `${errMsg}，请点击「跳转终端」`)
          : '该 Agent 需在终端中直接回答，请点击「跳转终端」';
        win?.AppShell?.toast?.(msg);
        win?.AgentStatus?.fetch?.(sid);
        return { ok: false, status: 422, code: data?.code || 'terminal_required', error: errMsg, requiresTerminal: true };
      }
      win?.AppShell?.toast?.(errMsg || '发送回复失败，请重试');
      return { ok: false, status: res.status || 500, code: data?.code || 'error', error: errMsg };
    })
    .catch((err) => {
      const msg = err?.message ? `发送失败：${err.message}` : '发送失败';
      win?.AppShell?.toast?.(msg);
      return { ok: false, status: 0, code: 'network_error', error: msg };
    });
}

function openStageHoverDetailCard(win, anchorEl, { serverId = '', paneId = '' } = {}) {
  if (!paneId || typeof win?.AppShell?.showAgentHoverCard !== 'function') return false;
  const anchor = anchorEl?.closest?.('.seam-wing-card, .seam-deck-back, .seam-wp-sheet') || anchorEl;
  if (!anchor) return false;
  try {
    return Boolean(win.AppShell.showAgentHoverCard(anchor, {
      serverId: serverId || anchor.dataset?.serverId || '',
      paneId,
    }));
  } catch {
    return false;
  }
}

function createStageChildStrip(doc, win, model, maxRows = 2, opts = {}) {
  const formatted = resolveStageChildRows(win, model, maxRows);
  if (!formatted?.rows?.length) return null;
  const box = doc.createElement('div');
  box.className = 'seam-wing-children';
  box.setAttribute('role', 'list');
  box.setAttribute('aria-label', '子任务与后台任务');
  for (const row of formatted.rows) {
    const item = doc.createElement('div');
    item.className = `seam-wing-child is-kind-${row.kind} is-${row.status || 'working'}`;
    item.setAttribute('role', 'listitem');
    item.title = [row.name, row.detail, row.timeText].filter(Boolean).join(' · ');
    const ico = doc.createElement('span');
    ico.className = row.kind === 'timer'
      ? 'seam-wing-child-ico is-timer'
      : (row.kind === 'command' ? 'seam-wing-child-ico is-cmd' : `seam-wing-child-ico is-dot is-${row.status || 'working'}`);
    ico.setAttribute('aria-hidden', 'true');
    if (row.kind === 'timer') ico.innerHTML = STAGE_TIMER_SVG;
    else if (row.kind === 'command') ico.innerHTML = STAGE_CMD_SVG;
    const name = doc.createElement('span');
    name.className = 'seam-wing-child-name';
    name.textContent = row.name;
    item.append(ico, name);
    if (row.detail) {
      const detail = doc.createElement('span');
      detail.className = 'seam-wing-child-detail';
      detail.textContent = '· ' + row.detail;
      item.append(detail);
    }
    if (row.timeText) {
      const time = doc.createElement('span');
      time.className = 'seam-wing-child-time agent-child-time';
      if (row.expiresAt > 0) time.dataset.expiresAt = String(row.expiresAt);
      time.textContent = row.timeText;
      item.append(time);
    }
    box.append(item);
  }
  if (formatted.overflow > 0) {
    const paneId = opts.paneId || model?.paneId || '';
    const serverId = opts.serverId || model?.serverId || '';
    const canOpenHover = Boolean(paneId);
    const more = doc.createElement(canOpenHover ? 'button' : 'span');
    more.className = 'seam-wing-child-more' + (canOpenHover ? ' is-interactive' : '');
    more.textContent = `+${formatted.overflow}`;
    if (canOpenHover) {
      more.type = 'button';
      more.title = '查看全部子任务';
      more.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openStageHoverDetailCard(win, opts.anchorCard || box, { serverId, paneId });
      });
    }
    box.append(more);
  }
  return box;
}

function appendPaneInteractiveActions(doc, parent, {
  paneId,
  serverId = '',
  interactivePrompt = '',
  interactiveKind = '',
  agentType = '',
  toolName = '',
  reason = '',
  asyncAttention = false,
  updatedAt = 0,
  stateStartedAt = 0,
  anchorCard = null,
  onJump = null,
} = {}) {
  if (!paneId) return null;
  const win = doc.defaultView;
  const hoverAnchor = anchorCard || parent?.closest?.('.seam-wing-card, .seam-deck-back, .seam-wp-sheet') || parent;
  const parsed = parseStageInteractivePrompt(win, interactivePrompt, {
    agentType,
    toolName,
    interactiveKind,
    reason,
    asyncAttention,
  });
  const actions = doc.createElement('div');
  actions.className = 'seam-wing-actions is-interactive';
  actions.addEventListener('click', (event) => event.stopPropagation());

  let busy = false;
  const setDisabled = (flag) => {
    busy = flag;
    actions.querySelectorAll('button').forEach((b) => { b.disabled = flag; });
  };
  const showJumpFallback = () => {
    if (actions.querySelector('.seam-wing-jump-btn') || typeof onJump !== 'function') return;
    const jump = doc.createElement('button');
    jump.type = 'button';
    jump.className = 'am-btn is-primary seam-wing-jump-btn';
    jump.textContent = '跳转终端';
    jump.addEventListener('click', (ev) => {
      ev.stopPropagation();
      onJump();
    });
    actions.append(jump);
  };
  const openHoverOrJump = () => {
    if (!openStageHoverDetailCard(win, hoverAnchor, { serverId, paneId })) {
      onJump?.();
    }
  };
  const send = (extra) => {
    if (busy) return;
    setDisabled(true);
    dispatchStageInteractiveReply(win, serverId, {
      paneId,
      baselineUpdatedAt: updatedAt || undefined,
      baselineStateStartedAt: stateStartedAt || undefined,
      ...extra,
    }).then((res) => {
      if (!actions.isConnected) return;
      if (res?.ok) return;
      setDisabled(false);
      if (res?.requiresTerminal) showJumpFallback();
    });
  };

  if (parsed?.requiresTerminal) {
    showJumpFallback();
    if (actions.childNodes.length) parent.append(actions);
    return actions;
  }

  if (parsed?.kind === 'question' && Array.isArray(parsed.questions) && parsed.questions.length > 0) {
    actions.classList.add('is-question-choices');
    const draft = { step: 0, selections: [] };
    const renderStep = () => {
      actions.replaceChildren();
      const total = parsed.questions.length;
      const step = Math.max(0, Math.min(draft.step, total - 1));
      const q = parsed.questions[step];
      const sel = draft.selections[step] || (draft.selections[step] = { indices: [] });
      if (total > 1) {
        const metaRow = doc.createElement('div');
        metaRow.className = 'seam-wing-q-step';
        metaRow.textContent = `${step + 1}/${total} ${q.question}`;
        actions.append(metaRow);
      }
      const visibleOpts = (q.options || []).slice(0, 3);
      const overflowOpts = Math.max(0, (q.options || []).length - visibleOpts.length);
      visibleOpts.forEach((opt) => {
        const picked = sel.indices.includes(opt.index);
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'am-btn seam-wing-opt'
          + (opt.recommended ? ' is-recommended' : '')
          + (picked ? ' is-primary' : '');
        btn.dataset.optIndex = String(opt.index);
        if (opt.recommended) {
          const star = doc.createElement('span');
          star.className = 'seam-wing-star-wrap';
          star.innerHTML = STAGE_STAR_SVG;
          btn.append(star);
        }
        const lbl = doc.createElement('span');
        lbl.className = 'seam-wing-opt-label';
        lbl.textContent = opt.label;
        btn.append(lbl);
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (busy) return;
          if (q.multiSelect) {
            const idx = sel.indices.indexOf(opt.index);
            if (idx >= 0) sel.indices.splice(idx, 1);
            else sel.indices.push(opt.index);
            sel.indices.sort((a, b) => a - b);
            renderStep();
            return;
          }
          draft.selections[step] = { indices: [opt.index] };
          if (step < total - 1) {
            draft.step = step + 1;
            renderStep();
            return;
          }
          const selections = parsed.questions.map((_q, qi) => ({
            indices: Array.isArray(draft.selections[qi]?.indices) ? draft.selections[qi].indices : [],
          }));
          send({ kind: 'question', selections });
        });
        actions.append(btn);
      });
      const showConfirm = Boolean(q.multiSelect);
      const showMore = overflowOpts > 0;
      const showCustom = q.allowOther !== false;
      if (showConfirm || showMore || showCustom) {
        const footer = doc.createElement('div');
        footer.className = 'seam-wing-opt-footer';
        if (showConfirm) {
          const confirmBtn = doc.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'am-btn is-primary seam-wing-multi-submit';
          confirmBtn.textContent = step < total - 1 ? '下一步' : '确认';
          confirmBtn.disabled = sel.indices.length === 0;
          confirmBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (busy || sel.indices.length === 0) return;
            if (step < total - 1) {
              draft.step = step + 1;
              renderStep();
              return;
            }
            const selections = parsed.questions.map((_q, qi) => ({
              indices: Array.isArray(draft.selections[qi]?.indices) ? draft.selections[qi].indices : [],
            }));
            send({ kind: 'question', selections });
          });
          footer.append(confirmBtn);
        }
        if (showMore) {
          const moreBtn = doc.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'am-btn seam-wing-opt-more';
          moreBtn.textContent = `+${overflowOpts}`;
          moreBtn.title = '查看全部选项';
          moreBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            openHoverOrJump();
          });
          footer.append(moreBtn);
        }
        if (showCustom) {
          const customBtn = doc.createElement('button');
          customBtn.type = 'button';
          customBtn.className = 'am-btn seam-wing-opt-custom';
          customBtn.textContent = '自定义';
          customBtn.title = '查看详情并输入自定义回复';
          customBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            openHoverOrJump();
          });
          footer.append(customBtn);
        }
        actions.append(footer);
      }
    };
    renderStep();
    parent.append(actions);
    return actions;
  }

  if ((parsed?.kind === 'trust' || parsed?.kind === 'menu') && Array.isArray(parsed.choices) && parsed.choices.length > 0) {
    parsed.choices.slice(0, 3).forEach((ch) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'am-btn' + (ch.primary ? ' is-primary' : '') + (ch.danger ? ' is-deny' : '');
      btn.dataset.choiceSend = ch.send;
      btn.textContent = ch.label;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        send({ kind: parsed.replyKind || parsed.kind, choiceSend: ch.send });
      });
      actions.append(btn);
    });
    parent.append(actions);
    return actions;
  }

  const allowBtn = doc.createElement('button');
  allowBtn.type = 'button';
  allowBtn.className = 'am-btn is-primary';
  allowBtn.dataset.decision = 'allow';
  allowBtn.textContent = '允许';
  allowBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    send({ kind: 'approval', decision: 'allow' });
  });
  const denyBtn = doc.createElement('button');
  denyBtn.type = 'button';
  denyBtn.className = 'am-btn is-deny';
  denyBtn.dataset.decision = 'deny';
  denyBtn.textContent = '拒绝';
  denyBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    send({ kind: 'approval', decision: 'deny' });
  });
  actions.append(allowBtn, denyBtn);
  parent.append(actions);
  return actions;
}

export function normalizeStageStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (
    s === 'needs_you' || s === 'needs-you' || s === 'permission'
    || s === 'waiting' || s === 'waiting_attention' || s === 'attention'
    || s === 'approval' || s === 'question' || s === 'plan'
  ) return 'needs_you';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'working' || s === 'running' || s === 'busy' || s === 'agent_running' || s === 'starting') return 'working';
  if (s === 'monitoring') return 'monitoring';
  if (s === 'unconfirmed') return 'unconfirmed';
  if (s === 'interrupted' || s === 'cancelled' || s === 'canceled' || s === 'aborted') return 'interrupted';
  if (s === 'done' || s === 'completed' || s === 'agent_stopped') return 'done';
  return 'idle';
}

export function resolvePaneStatus(global, serverId, paneId, fallbackMeta = null) {
  const info = global?.AgentStatus?.getPane?.(serverId, paneId)
    || (fallbackMeta ? global?.AgentIcons?.detectFromPane?.(fallbackMeta) : null);
  return normalizeStageStatus(info?.status);
}

export function sortBackgroundEntries(entries, getStatus) {
  return [...entries].sort((a, b) => {
    const sa = STATUS_RANK[normalizeStageStatus(getStatus(a))] ?? STATUS_RANK.idle;
    const sb = STATUS_RANK[normalizeStageStatus(getStatus(b))] ?? STATUS_RANK.idle;
    if (sa !== sb) return sa - sb;
    const ia = Number.isInteger(a.meta?.index) ? a.meta.index : 0;
    const ib = Number.isInteger(b.meta?.index) ? b.meta.index : 0;
    return ia - ib;
  });
}

export function extractPaneTail(entry, maxLines = 3) {
  const lines = [];
  const buf = entry?.term?.buffer?.active;
  if (buf && typeof buf.getLine === 'function' && Number.isInteger(buf.length)) {
    for (let i = Math.max(0, buf.length - 40); i < buf.length; i += 1) {
      lines.push(buf.getLine(i)?.translateToString?.(true));
    }
  }
  const cleaned = cleanTerminalLines(lines, maxLines);
  if (cleaned.length) return cleaned.join('\n');
  const { title, command, cwd } = entry?.meta || {};
  return cleanTerminalLines([title === command ? null : title, command, cwd], maxLines).join('\n');
}

export function paneDisplayLabel(entry) {
  return String(entry?.titleEl?.textContent || entry?.meta?.title || entry?.meta?.command || entry?.paneId || '终端');
}

export function captureFlipRects(root, { reducedMotion = false } = {}) {
  const map = new Map();
  if (!root || reducedMotion) return map;
  root.querySelectorAll('[data-flip-id]').forEach((el) => {
    const r = el.getBoundingClientRect?.();
    if (r && r.width > 0 && r.height > 0) {
      const role = el.dataset.flipRole || '';
      const flipId = el.dataset.flipId;
      const rectInfo = {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        role,
      };
      if (role) map.set(role + ':' + flipId, rectInfo);
      if (!map.has(flipId) || (role !== 'wing' && map.get(flipId).role === 'wing')) {
        map.set(flipId, rectInfo);
      }
    }
  });
  root.querySelectorAll('.seam-wing-group-wrap[data-flip-role], .seam-deck-back[data-flip-role]').forEach((card) => {
    const r = card.getBoundingClientRect?.();
    if (!r || r.width <= 0 || r.height <= 0) return;
    const role = card.dataset.flipRole || '';
    const rectInfo = {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      role,
    };
    card.querySelectorAll('[data-pane-id]').forEach((member) => {
      const pid = member.dataset.paneId;
      if (!pid) return;
      const flipKey = 'seam-pane-' + pid;
      if (role && !map.has(role + ':' + flipKey)) {
        map.set(role + ':' + flipKey, rectInfo);
      }
      if (!map.has(flipKey) || (role !== 'wing' && map.get(flipKey).role === 'wing')) {
        map.set(flipKey, rectInfo);
      }
    });
  });
  return map;
}

export function flushStageGhosts(root) {
  if (!root) return;
  root.querySelectorAll?.('.seam-stage-ghost').forEach((g) => {
    g.getAnimations?.().forEach((a) => {
      a._anymuxSuperseded = true;
      a.cancel();
    });
    if (typeof g._flushGhost === 'function') g._flushGhost();
    else g.remove();
  });
}

export function flushActiveFlipAnimations(root, { keepTransitioning = false } = {}) {
  if (!root) return;
  if (typeof root._flipResumeCancel === 'function') {
    const cancelResume = root._flipResumeCancel;
    root._flipResumeCancel = null;
    cancelResume();
  }
  if (!keepTransitioning) {
    root.classList?.remove('is-stage-transitioning');
  }
  root.querySelectorAll?.('[data-flip-id], .seam-split.is-stage-entering').forEach((el) => {
    el.getAnimations?.().forEach((a) => {
      a._anymuxSuperseded = true;
      a.cancel();
    });
    if (el.classList?.contains('is-stage-entering')) {
      el.classList.remove('is-stage-entering');
      if (Object.hasOwn(el, '_flipPrevZ')) {
        el.style.zIndex = el._flipPrevZ ?? '';
        delete el._flipPrevZ;
      } else if (el.style.zIndex === '30' || el.style.zIndex === '40') {
        el.style.zIndex = '';
      }
    }
  });
}

export function captureOutgoingStageGhost(root, { reducedMotion = false, nativeMode = false, nativeTransitions = false, getPaneLines = null, preserveRealStage = false } = {}) {
  if (!root || reducedMotion || (nativeMode && !nativeTransitions)) return null;
  const stageEl = root.querySelector?.('.seam-cockpit-stage, .seam-deck-front');
  if (!stageEl) return null;
  const r = stageEl.getBoundingClientRect?.();
  if (!r || r.width <= 0 || r.height <= 0) return null;
  const realStageNodes = (!nativeMode && preserveRealStage)
    ? [...stageEl.children].filter((c) => !c.classList?.contains('seam-stage-ghost'))
    : [];
  const stagePanes = [...stageEl.querySelectorAll('.seam-pane[data-pane-id]')].filter((e) => !e.closest?.('.seam-stage-ghost'));
  const stagePaneIds = stagePanes.map((e) => e.dataset.paneId).filter(Boolean);
  if (!stagePaneIds.length) return null;

  const stagePaneRects = new Map();
  for (const paneEl of stagePanes) {
    const pid = paneEl.dataset.paneId;
    if (!pid) continue;
    const pr = paneEl.getBoundingClientRect?.();
    const ph = paneEl.querySelector?.('.seam-native-terminal');
    const phr = ph?.getBoundingClientRect?.();
    if (pr && pr.width > 0 && pr.height > 0) {
      stagePaneRects.set(pid, {
        left: pr.left,
        top: pr.top,
        width: pr.width,
        height: pr.height,
        placeholderRect: phr && phr.width > 0 && phr.height > 0
          ? { left: phr.left, top: phr.top, width: phr.width, height: phr.height }
          : null,
      });
    }
  }

  const doc = root.ownerDocument;
  const primaryPane = stagePanes.find((e) => e.classList?.contains('is-active')) || stagePanes[0];
  const primaryPaneId = primaryPane?.dataset?.paneId || stagePaneIds[0];
  const ghostEl = doc.createElement('div');
  ghostEl.className = 'seam-stage-ghost' + (nativeMode && nativeTransitions ? ' is-native-chrome' : '');
  ghostEl.setAttribute('aria-hidden', 'true');
  let fallbackBuilt = false;
  const buildFallbackGhost = () => {
    if (fallbackBuilt) return;
    fallbackBuilt = true;
    const ghostPane = doc.createElement('div');
    ghostPane.className = 'seam-stage-ghost-pane';
    const rail = primaryPane?.querySelector?.('.seam-rail');
    if (rail) {
      const clonedRail = rail.cloneNode(true);
      clonedRail.removeAttribute?.('id');
      clonedRail.querySelectorAll?.('[id]').forEach((node) => node.removeAttribute('id'));
      ghostPane.append(clonedRail);
    }
    if (!nativeMode && typeof getPaneLines === 'function') {
      const text = getPaneLines(primaryPaneId, 40);
      if (text) {
        const pre = doc.createElement('pre');
        pre.className = 'seam-stage-ghost-body';
        pre.textContent = text;
        ghostPane.append(pre);
      }
    }
    ghostEl.append(ghostPane);
  };
  const willPreserveRealStage = !nativeMode && preserveRealStage && realStageNodes.length > 0;
  if (!willPreserveRealStage) {
    buildFallbackGhost();
  }

  return {
    ghostEl,
    mode: stageEl.classList.contains('seam-deck-front') ? 'deck' : 'cockpit',
    stagePaneIds,
    primaryPaneId,
    rect: { left: r.left, top: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 },
    stagePaneRects,
    realStageNodes,
    buildFallbackGhost,
  };
}

function clampVal(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

const STAGE_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';

function isWebKitEngine(win) {
  if (!win) return false;
  if (win.webkit?.messageHandlers) return true;
  const ua = String(win.navigator?.userAgent || '');
  return /AppleWebKit\//i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Android/i.test(ua);
}

function resolveStageRoleVector(root, stageEl, prev, next, { nativeMode = false } = {}) {
  const isDeckStage = Boolean(stageEl?.classList?.contains('seam-deck-front'));
  const cxDiff = prev
    ? (prev.left + prev.width / 2) - (next.left + next.width / 2)
    : (root.querySelector?.('.seam-cockpit-layout.wing-left') ? -560 : 560);
  const cyDiff = prev
    ? (prev.top + prev.height / 2) - (next.top + next.height / 2)
    : 64;

  if (prev?.role === 'wing' || (!prev && stageEl?.classList?.contains('seam-cockpit-stage'))) {
    return {
      tx: nativeMode ? clampVal(cxDiff * 0.34, -220, 220) : clampVal(cxDiff * 0.24, -180, 180),
      ty: nativeMode ? clampVal(cyDiff * 0.42, -160, 160) : clampVal(cyDiff * 0.18, -72, 72),
      scale: nativeMode ? 0.86 : 0.93,
      opacity: nativeMode ? 0.15 : 0.55,
      tilt: 0,
      duration: nativeMode ? 340 : 240,
      kind: 'wing',
    };
  }
  if (prev?.role === 'deck-back' || (!prev && isDeckStage)) {
    return {
      tx: 0,
      ty: prev ? clampVal(prev.top - next.top, -100, -48) : -72,
      scale: 0.92,
      opacity: 0.55,
      tilt: 0,
      duration: nativeMode ? 340 : 240,
      kind: 'deck-back',
    };
  }
  if (prev?.role === 'sheet') {
    return {
      tx: clampVal(cxDiff * 0.35, -130, 130),
      ty: clampVal(cyDiff * 0.35, -90, 90),
      scale: 0.86,
      opacity: 0.55,
      tilt: 0,
      duration: 220,
      kind: 'sheet',
    };
  }
  return {
    tx: clampVal(cxDiff * 0.25, -80, 80),
    ty: clampVal(cyDiff * 0.25, -50, 50),
    scale: 0.94,
    opacity: 0.4,
    tilt: 0,
    duration: 200,
    kind: 'other',
  };
}

function resolveOutgoingStageVector(root, stageEl, outgoingGhost, { nativeMode = false } = {}) {
  const isDeck = outgoingGhost.mode === 'deck' || Boolean(stageEl?.classList?.contains('seam-deck-front'));
  if (isDeck) {
    return { tx: 0, ty: -72, scale: 0.92, opacity: 0, tilt: 0, duration: nativeMode ? 300 : 200, isDeck: true };
  }
  const destEl = outgoingGhost.primaryPaneId
    ? (root.querySelector?.('.seam-cockpit-wing [data-flip-id="seam-pane-' + outgoingGhost.primaryPaneId + '"], .seam-cockpit-wing [data-pane-id="' + outgoingGhost.primaryPaneId + '"], .seam-deck-back[data-flip-id="seam-pane-' + outgoingGhost.primaryPaneId + '"]')
      || [...(root.querySelectorAll?.('[data-flip-id="seam-pane-' + outgoingGhost.primaryPaneId + '"]') || [])].find((n) => !n.closest?.('.seam-stage-ghost')))
    : null;
  const dr = destEl?.getBoundingClientRect?.();
  const sr = outgoingGhost.rect;
  const dirX = dr && dr.width > 0
    ? (Math.sign((dr.left + dr.width / 2) - sr.cx) || 1)
    : (root.querySelector?.('.seam-cockpit-layout.wing-left') ? -1 : 1);
  const dirY = dr && dr.height > 0
    ? clampVal(((dr.top + dr.height / 2) - sr.cy) * 0.28, -72, 72)
    : 0;
  return {
    tx: dirX * (nativeMode ? 130 : 120),
    ty: dirY,
    scale: nativeMode ? 0.88 : 0.94,
    opacity: 0,
    tilt: 0,
    duration: nativeMode ? 300 : 200,
    isDeck: false,
  };
}

export function computeNativeStageTransition(root, beforeMap, { reducedMotion = false, nativeTransitions = false, outgoingGhost = null } = {}) {
  if (!root || reducedMotion || !nativeTransitions || !beforeMap || !beforeMap.size) return null;
  const stageEl = root.querySelector?.('.seam-cockpit-stage, .seam-deck-front');
  if (!stageEl) return null;
  const stageRect = stageEl.getBoundingClientRect?.();
  if (!stageRect || stageRect.width <= 0 || stageRect.height <= 0) return null;

  const prevStageIds = new Set(outgoingGhost?.stagePaneIds || []);
  const stagePanes = [...stageEl.querySelectorAll('.seam-pane[data-pane-id]')];
  const nextStageIds = new Set(stagePanes.map((e) => e.dataset.paneId).filter(Boolean));
  const incoming = [];
  for (const el of stagePanes) {
    const paneId = el.dataset.paneId;
    const role = el.dataset.flipRole || '';
    if (!paneId) continue;
    const next = el.getBoundingClientRect?.();
    if (!next || next.width <= 0 || next.height <= 0) continue;
    const prev = beforeMap.get(el.dataset.flipId || ('seam-pane-' + paneId));
    const enteredStage = outgoingGhost ? !prevStageIds.has(paneId) : Boolean(prev && prev.role !== role);
    if (!enteredStage && (!prev || prev.role === role)) continue;
    const vec = resolveStageRoleVector(root, stageEl, prev, next, { nativeMode: true });
    const ph = el.querySelector?.('.seam-native-terminal')?.getBoundingClientRect?.();
    const box = ph && ph.width > 0 && ph.height > 0 ? ph : next;
    incoming.push({
      paneId,
      dx: vec.tx,
      dy: vec.ty,
      scale: vec.scale,
      opacity: vec.opacity,
      pivotX: (next.left + next.width / 2) - box.left,
      pivotY: (next.top + next.height / 2) - box.top,
    });
  }

  const outgoing = [];
  if (outgoingGhost && nextStageIds.size > 0) {
    const outVec = resolveOutgoingStageVector(root, stageEl, outgoingGhost, { nativeMode: true });
    for (const paneId of outgoingGhost.stagePaneIds) {
      if (nextStageIds.has(paneId)) continue;
      const paneInfo = outgoingGhost.stagePaneRects?.get?.(paneId);
      const base = paneInfo || outgoingGhost.rect;
      const ph = paneInfo?.placeholderRect || base;
      outgoing.push({
        paneId,
        dx: outVec.tx,
        dy: outVec.ty,
        scale: outVec.scale,
        opacity: outVec.opacity,
        pivotX: (base.left + base.width / 2) - ph.left,
        pivotY: (base.top + base.height / 2) - ph.top,
      });
    }
  }

  if (!incoming.length && !outgoing.length) return null;
  return {
    durationMs: 340,
    stageClip: { x: stageRect.left, y: stageRect.top, width: stageRect.width, height: stageRect.height },
    incoming,
    outgoing,
  };
}

export function playFlip(root, beforeMap, { reducedMotion = false, activePaneId = null, nativeMode = false, nativeTransitions = false, outgoingGhost = null, onDone = null, onOutgoingDone = null } = {}) {
  if (!root) {
    onOutgoingDone?.();
    onDone?.();
    return;
  }
  const flipGen = (root._flipGen = (root._flipGen || 0) + 1);
  if (typeof root._flipResumeCancel === 'function') {
    const cancelResume = root._flipResumeCancel;
    root._flipResumeCancel = null;
    cancelResume();
  }
  flushStageGhosts(root);
  if (!beforeMap || !beforeMap.size || reducedMotion) {
    root.classList?.remove('is-stage-transitioning');
    onOutgoingDone?.();
    onDone?.();
    return;
  }
  const win = root.ownerDocument?.defaultView;
  const skipNativeDom = nativeMode && !nativeTransitions;
  // WebKit stamps WAAPI startTime before finishing the initial WebGL layer commit (20-40ms on 6K),
  // swallowing the steepest 50-75% of STAGE_EASING so the pane appears to flash/snap in.
  // Hold the batch at currentTime=0 for two rAFs on WebKit stage swaps so the clock starts after commit.
  const holdForWebKitCommit = Boolean(
    !skipNativeDom
    && outgoingGhost
    && isWebKitEngine(win)
    && !win?.document?.hidden
    && typeof win?.requestAnimationFrame === 'function',
  );
  const heldAnims = holdForWebKitCommit ? [] : null;
  let pendingAnims = 0;
  let doneCalled = false;
  let outgoingHandled = false;
  const finishOne = () => {
    pendingAnims -= 1;
    if (pendingAnims <= 0 && !doneCalled) {
      doneCalled = true;
      if (root._flipGen === flipGen) {
        if (typeof root._flipResumeCancel === 'function') {
          const cancelResume = root._flipResumeCancel;
          root._flipResumeCancel = null;
          cancelResume();
        }
        root.classList?.remove('is-stage-transitioning');
        onDone?.();
      }
    }
  };
  const trackAnim = (anim, extraCleanup = null) => {
    if (!anim) {
      extraCleanup?.();
      return;
    }
    pendingAnims += 1;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (!anim._anymuxSuperseded && root._flipGen === flipGen) {
        extraCleanup?.();
      }
      finishOne();
    };
    anim.onfinish = settle;
    anim.oncancel = settle;
    if (heldAnims && typeof anim.pause === 'function' && typeof anim.play === 'function') {
      try {
        anim.pause();
        heldAnims.push(anim);
      } catch { /* ignore */ }
    }
  };

  const stageEl = root.querySelector?.('.seam-cockpit-stage, .seam-deck-front');
  const hasGhostPlan = Boolean(!skipNativeDom && outgoingGhost?.ghostEl && stageEl);
  let ghostNewStageIds = null;
  let ghostDisjoint = false;
  let ghostStageSplit = null;
  if (hasGhostPlan) {
    ghostNewStageIds = [...stageEl.querySelectorAll('.seam-pane[data-pane-id]')]
      .filter((e) => !e.closest?.('.seam-stage-ghost'))
      .map((e) => e.dataset.paneId)
      .filter(Boolean);
    if (ghostNewStageIds.length && ghostNewStageIds.join(',') !== outgoingGhost.stagePaneIds.join(',')) {
      ghostDisjoint = outgoingGhost.stagePaneIds.every((id) => !ghostNewStageIds.includes(id));
      ghostStageSplit = (ghostDisjoint && ghostNewStageIds.length > 1)
        ? [...stageEl.children].find((c) => !c.classList?.contains('seam-stage-ghost') && c.classList?.contains('seam-split'))
        : null;
    } else {
      ghostNewStageIds = null;
    }
  }
  const animatedStageSplit = (ghostStageSplit && typeof ghostStageSplit.animate === 'function') ? ghostStageSplit : null;

  const candidates = [];
  root.querySelectorAll('[data-flip-id]').forEach((el) => {
    if (el.closest?.('.seam-stage-ghost')) return;
    if (animatedStageSplit && animatedStageSplit.contains(el)) return;
    if (typeof el.animate !== 'function') return;
    const role = el.dataset.flipRole || '';
    if (skipNativeDom && (role === 'main' || role === 'stage' || role === 'tile' || role === 'ribbon' || el.querySelector?.('.seam-native-terminal'))) {
      return;
    }
    candidates.push({ el, role });
  });

  // Batch animation cancellations before any geometry reads so layout invalidates once.
  if (animatedStageSplit) {
    animatedStageSplit.getAnimations?.().forEach((a) => {
      a._anymuxSuperseded = true;
      a.cancel();
    });
  }
  for (const item of candidates) {
    item.el.getAnimations?.().forEach((a) => {
      a._anymuxSuperseded = true;
      a.cancel();
    });
  }

  // Pass 1 (read-only): measure stage split and every target rect before mutating DOM or prepending ghostEl.
  const preMeasuredSplitRect = animatedStageSplit ? animatedStageSplit.getBoundingClientRect?.() : null;
  let stageSplitPrevHit = null;
  if (animatedStageSplit && ghostNewStageIds) {
    for (const pid of ghostNewStageIds) {
      const hit = beforeMap.get('seam-pane-' + pid);
      if (hit) { stageSplitPrevHit = hit; break; }
    }
  }
  const measurements = [];
  for (const { el, role } of candidates) {
    const next = el.getBoundingClientRect?.();
    if (!next || next.width <= 0 || next.height <= 0) continue;
    const prev = (role === 'wing' && beforeMap.get('wing:' + el.dataset.flipId))
      || beforeMap.get(el.dataset.flipId);
    const computedStyle = win?.getComputedStyle?.(el);
    const computedT = computedStyle?.transform;
    const computedOrigin = computedStyle?.transformOrigin || 'center center';
    const hasEndT = Boolean(computedT && computedT !== 'none');
    measurements.push({ el, role, next, prev, computedT, computedOrigin, hasEndT, prevZ: el.style.zIndex });
  }

  if (ghostNewStageIds) {
    const ghostEl = outgoingGhost.ghostEl;
    const useRealStage = !nativeMode && ghostDisjoint && Array.isArray(outgoingGhost.realStageNodes) && outgoingGhost.realStageNodes.length > 0;
    const outVec = resolveOutgoingStageVector(root, stageEl, outgoingGhost, { nativeMode });
    if (useRealStage) {
      ghostEl.classList.add('is-real-stage');
      ghostEl.setAttribute('inert', '');
      ghostEl.replaceChildren(...outgoingGhost.realStageNodes);
      ghostEl.querySelectorAll?.('.seam-pane').forEach((p) => p.classList.add('is-stage-exiting'));
    } else {
      outgoingGhost.buildFallbackGhost?.();
    }
    stageEl.prepend(ghostEl);
    let ghostCleaned = false;
    const cleanupGhost = () => {
      if (ghostCleaned) return;
      ghostCleaned = true;
      if (useRealStage) {
        ghostEl.querySelectorAll?.('.seam-pane').forEach((p) => p.classList.remove('is-stage-exiting'));
        ghostEl.replaceChildren();
      }
      ghostEl.remove();
      onOutgoingDone?.();
    };
    ghostEl._flushGhost = cleanupGhost;
    outgoingHandled = true;
    const endTransform = outVec.tilt
      ? `perspective(1200px) translate3d(${outVec.tx.toFixed(1)}px, ${outVec.ty.toFixed(1)}px, 0) scale(${outVec.scale}) rotateY(${outVec.tilt}deg)`
      : `translate3d(${outVec.tx.toFixed(1)}px, ${outVec.ty.toFixed(1)}px, 0) scale(${outVec.scale})`;
    const startTransform = outVec.tilt
      ? 'perspective(1200px) translate3d(0px, 0px, 0) scale(1) rotateY(0deg)'
      : 'translate3d(0px, 0px, 0) scale(1)';
    const keyframes = [
      { opacity: 0.96, transform: startTransform },
      { opacity: outVec.opacity, transform: endTransform },
    ];
    if (typeof ghostEl.animate === 'function') {
      const anim = ghostEl.animate(keyframes, { duration: outVec.duration, easing: STAGE_EASING, fill: 'forwards' });
      trackAnim(anim, cleanupGhost);
    } else {
      cleanupGhost();
    }

    if (animatedStageSplit) {
      const nextRect = preMeasuredSplitRect;
      if (nextRect && nextRect.width > 0 && nextRect.height > 0) {
        const vec = resolveStageRoleVector(root, stageEl, stageSplitPrevHit, nextRect, { nativeMode });
        const prevZ = animatedStageSplit.style.zIndex;
        animatedStageSplit._flipPrevZ = prevZ;
        animatedStageSplit.style.zIndex = '30';
        animatedStageSplit.classList.add('is-stage-entering');
        const startT = `translate3d(${vec.tx.toFixed(1)}px, ${vec.ty.toFixed(1)}px, 0) scale(${vec.scale})`;
        const anim = animatedStageSplit.animate(
          [
            { opacity: vec.opacity, transform: startT },
            { opacity: 1, transform: 'translate3d(0px, 0px, 0) scale(1)' },
          ],
          { duration: vec.duration, easing: STAGE_EASING },
        );
        trackAnim(anim, () => {
          animatedStageSplit.classList.remove('is-stage-entering');
          animatedStageSplit.style.zIndex = prevZ;
          delete animatedStageSplit._flipPrevZ;
        });
      }
    }
  }
  if (!outgoingHandled) {
    onOutgoingDone?.();
  }

  // Pass 2 (write-only): mutate styles/classes and launch WAAPI animations without forcing reflows.
  for (const { el, role, next, prev, computedT, computedOrigin, hasEndT, prevZ } of measurements) {
    if (!prev) {
      if ((role === 'main' || role === 'stage') && outgoingGhost) {
        const vec = resolveStageRoleVector(root, stageEl, null, next, { nativeMode });
        el._flipPrevZ = prevZ;
        el.style.zIndex = '30';
        el.classList.add('is-stage-entering');
        const startTransform = vec.tilt
          ? `perspective(1200px) translate3d(${vec.tx.toFixed(1)}px, ${vec.ty.toFixed(1)}px, 0) scale(${vec.scale}) rotateY(${vec.tilt}deg)`
          : `translate3d(${vec.tx.toFixed(1)}px, ${vec.ty.toFixed(1)}px, 0) scale(${vec.scale})`;
        const endTransform = vec.tilt
          ? 'perspective(1200px) translate3d(0px, 0px, 0) scale(1) rotateY(0deg)'
          : 'translate3d(0px, 0px, 0) scale(1)';
        const anim = el.animate(
          [
            { opacity: vec.opacity, transform: startTransform },
            { opacity: 1, transform: endTransform },
          ],
          { duration: vec.duration, easing: STAGE_EASING },
        );
        trackAnim(anim, () => {
          el.classList.remove('is-stage-entering');
          el.style.zIndex = prevZ;
          delete el._flipPrevZ;
        });
        continue;
      }
      const anim = el.animate(
        [
          { opacity: 0, transform: (hasEndT ? computedT + ' ' : '') + 'scale(0.95) translateY(10px)' },
          { opacity: 1, transform: hasEndT ? computedT : 'none' },
        ],
        { duration: 180, easing: STAGE_EASING },
      );
      trackAnim(anim);
      continue;
    }

    if (prev.role !== role) {
      const cxDiff = (prev.left + prev.width / 2) - (next.left + next.width / 2);
      const cyDiff = (prev.top + prev.height / 2) - (next.top + next.height / 2);
      if (role === 'main' || role === 'stage') {
        el._flipPrevZ = prevZ;
        el.style.zIndex = '30';
        el.classList.add('is-stage-entering');
        const vec = resolveStageRoleVector(root, stageEl, prev, next, { nativeMode });
        const startTransform = vec.tilt
          ? `perspective(1200px) translate3d(${vec.tx.toFixed(1)}px, ${vec.ty.toFixed(1)}px, 0) scale(${vec.scale}) rotateY(${vec.tilt}deg)`
          : `translate3d(${vec.tx.toFixed(1)}px, ${vec.ty.toFixed(1)}px, 0) scale(${vec.scale})`;
        const endTransform = vec.tilt
          ? 'perspective(1200px) translate3d(0px, 0px, 0) scale(1) rotateY(0deg)'
          : 'translate3d(0px, 0px, 0) scale(1)';
        const anim = el.animate(
          [
            { opacity: vec.opacity, transform: startTransform },
            { opacity: 1, transform: endTransform },
          ],
          { duration: vec.duration, easing: STAGE_EASING },
        );
        trackAnim(anim, () => {
          el.classList.remove('is-stage-entering');
          el.style.zIndex = prevZ;
          delete el._flipPrevZ;
        });
      } else if (role === 'wing') {
        const tx = clampVal(cxDiff * 0.22, -120, 120);
        const ty = clampVal(cyDiff * 0.18, -56, 56);
        const anim = el.animate(
          [
            { opacity: 0.5, transform: `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0)` },
            { opacity: 1, transform: hasEndT ? computedT : 'none' },
          ],
          { duration: 220, easing: STAGE_EASING },
        );
        trackAnim(anim);
      } else if (role === 'deck-back') {
        const ty = clampVal(prev.top - next.top, 28, 86);
        const anim = el.animate(
          [
            { opacity: 0.28, transform: `translate3d(0px, ${ty.toFixed(1)}px, 0) scale(1.06)` },
            { opacity: 1, transform: hasEndT ? computedT : 'none' },
          ],
          { duration: 220, easing: STAGE_EASING },
        );
        trackAnim(anim);
      } else {
        const tx = clampVal(cxDiff * 0.28, -110, 110);
        const ty = clampVal(cyDiff * 0.28, -80, 80);
        const startScale = role === 'sheet' ? 1.08 : 0.96;
        const anim = el.animate(
          [
            { opacity: 0.5, transform: `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${startScale})` },
            { opacity: 1, transform: hasEndT ? computedT : 'none' },
          ],
          { duration: 220, easing: STAGE_EASING },
        );
        trackAnim(anim);
      }
      continue;
    }

    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    const sx = clampVal(prev.width / Math.max(1, next.width), 0.2, 4);
    const sy = clampVal(prev.height / Math.max(1, next.height), 0.2, 4);
    if (Math.abs(dx) < 1.5 && Math.abs(dy) < 1.5 && Math.abs(sx - 1) < 0.015 && Math.abs(sy - 1) < 0.015) continue;

    const isPromoted = role === 'main' || role === 'stage' || (activePaneId && el.dataset.paneId === activePaneId);
    if (isPromoted) {
      el._flipPrevZ = prevZ;
      el.style.zIndex = '40';
    }

    let keyframes;
    if (!hasEndT) {
      keyframes = [
        { transformOrigin: '0 0', transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`, opacity: 1 },
        { transformOrigin: '0 0', transform: 'translate(0px, 0px) scale(1, 1)', opacity: 1 },
      ];
    } else {
      const cx = (prev.left + prev.width / 2) - (next.left + next.width / 2);
      const cy = (prev.top + prev.height / 2) - (next.top + next.height / 2);
      keyframes = [
        { transformOrigin: computedOrigin, transform: `translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0) ${computedT}`, opacity: 1 },
        { transformOrigin: computedOrigin, transform: computedT, opacity: 1 },
      ];
    }

    const anim = el.animate(keyframes, { duration: 220, easing: STAGE_EASING });
    trackAnim(anim, () => {
      if (isPromoted) {
        el.style.zIndex = prevZ;
        delete el._flipPrevZ;
      }
    });
  }

  if (pendingAnims > 0) {
    root.classList?.add('is-stage-transitioning');
    if (heldAnims?.length) {
      let raf1 = null;
      let raf2 = null;
      let fallbackTimer = null;
      let released = false;
      const cancelPending = () => {
        if (raf1 != null) { win.cancelAnimationFrame?.(raf1); raf1 = null; }
        if (raf2 != null) { win.cancelAnimationFrame?.(raf2); raf2 = null; }
        if (fallbackTimer != null) { win.clearTimeout?.(fallbackTimer); fallbackTimer = null; }
      };
      const release = () => {
        if (released) return;
        released = true;
        cancelPending();
        if (root._flipResumeCancel === cancelPending) root._flipResumeCancel = null;
        if (doneCalled || root._flipGen !== flipGen) return;
        for (const anim of heldAnims) {
          if (anim._anymuxSuperseded || anim.playState !== 'paused') continue;
          try { anim.play(); } catch { /* ignore */ }
        }
      };
      root._flipResumeCancel = cancelPending;
      raf1 = win.requestAnimationFrame(() => {
        raf1 = null;
        if (released || doneCalled || root._flipGen !== flipGen) return;
        raf2 = win.requestAnimationFrame(() => {
          raf2 = null;
          release();
        });
      });
      if (typeof win.setTimeout === 'function') {
        fallbackTimer = win.setTimeout(release, 120);
      }
    }
  } else if (!doneCalled) {
    doneCalled = true;
    root.classList?.remove('is-stage-transitioning');
    if (root._flipGen === flipGen) onDone?.();
  }
}

function isQuestionInteractiveKind(kind) {
  return kind === 'question' || kind === 'plan';
}

function stageStatusGlyphSpec(status, { interactiveKind = '', unread = false, staleDone = false } = {}) {
  const isQuestion = status === 'needs_you' && isQuestionInteractiveKind(interactiveKind);
  if (isQuestion) {
    return {
      title: interactiveKind === 'plan' ? '等待审批方案' : '等待回答',
      html: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="6" fill="currentColor" fill-opacity="0.22"/>'
        + '<path d="M6.45 6.25a1.65 1.65 0 1 1 2.42 1.45c-.62.35-.87.68-.87 1.3v.25M8 11.45h.01" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>',
    };
  }
  if (status === 'needs_you') {
    return {
      title: '等待确认',
      html: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="6" fill="currentColor" fill-opacity="0.22"/>'
        + '<path d="M8 4.4v4M8 10.9h.01" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
    };
  }
  if (status === 'failed') {
    return {
      title: '异常失败',
      html: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="6" fill="currentColor" fill-opacity="0.22"/>'
        + '<path d="M5.7 5.7 10.3 10.3M10.3 5.7 5.7 10.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
    };
  }
  if (status === 'working') {
    return {
      title: '正在执行',
      spinner: true,
      html: '<span class="seam-stage-spinner"><svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.8"/>'
        + '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="14 22"/></svg></span>',
    };
  }
  if (status === 'monitoring') {
    return {
      title: '后台监控',
      html: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-opacity="0.34" stroke-width="1.35"/>'
        + '<circle cx="8" cy="8" r="2.7" fill="currentColor"/></svg>',
    };
  }
  if (status === 'unconfirmed') {
    return {
      title: '待确认状态',
      html: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="5.3" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.8 2.2"/></svg>',
    };
  }
  if (status === 'interrupted') {
    return {
      title: '已中断',
      html: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.4"/>'
        + '<rect x="5.8" y="5.8" width="4.4" height="4.4" rx="0.8" fill="currentColor"/></svg>',
    };
  }
  if (status === 'done' && !staleDone) {
    return {
      title: unread ? '已完成（未读）' : '已完成',
      html: unread
        ? '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
          + '<circle cx="8" cy="8" r="5.5" fill="currentColor" fill-opacity="0.24" stroke="currentColor" stroke-width="1.35"/>'
          + '<path d="m5.5 8.1 1.7 1.7 3.4-3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        : '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
          + '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.25"/>'
          + '<path d="m5.5 8.1 1.7 1.7 3.4-3.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    };
  }
  return null;
}

function updateStatusDot(dot, status, { interactiveKind = '', unread = false, staleDone = false } = {}) {
  const norm = normalizeStageStatus(status);
  const isQuestion = norm === 'needs_you' && isQuestionInteractiveKind(interactiveKind);
  const glyph = stageStatusGlyphSpec(norm, { interactiveKind, unread, staleDone });
  dot.className = 'seam-stage-dot ' + norm
    + (isQuestion ? ' is-question' : '')
    + (glyph ? ' has-glyph' : '')
    + (norm === 'done' ? (unread ? ' is-unread' : (staleDone ? ' is-stale' : ' is-read')) : '')
    + (norm === 'interrupted' && unread ? ' is-unread' : '');
  dot.setAttribute('aria-hidden', 'true');
  if (glyph) {
    dot.title = glyph.title;
    const glyphKey = `${norm}:${isQuestion ? 1 : 0}:${unread ? 1 : 0}:${staleDone ? 1 : 0}`;
    if (dot.dataset.glyphKey !== glyphKey) {
      dot.dataset.glyphKey = glyphKey;
      dot.innerHTML = glyph.html;
      if (glyph.spinner) {
        const win = dot.ownerDocument?.defaultView;
        const now = typeof win?.performance?.now === 'function' ? win.performance.now() : Date.now();
        const spinner = dot.querySelector('.seam-stage-spinner');
        if (spinner) spinner.style.animationDelay = '-' + Math.round(now % STAGE_SPINNER_PERIOD_MS) + 'ms';
      }
    }
  } else {
    dot.removeAttribute('title');
    if (dot.dataset.glyphKey) {
      delete dot.dataset.glyphKey;
      dot.innerHTML = '';
    }
  }
  return dot;
}

function createStatusDot(doc, status, opts = {}) {
  return updateStatusDot(doc.createElement('span'), status, opts);
}

function createPaneIcon(doc, iconSvg) {
  const icon = doc.createElement('span');
  icon.className = 'seam-wing-ico';
  icon.innerHTML = iconSvg || STAGE_ACTION_ICONS.defaultPane;
  return icon;
}

function createStageAction(doc, action, label, icon, onClick, className = '') {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'seam-stage-action' + className;
  button.dataset.wingAction = action;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = icon;
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick();
  });
  return button;
}

function createAddPaneButton(doc, className, mode, onAddPane, getPosition) {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = className;
  button.dataset.stageAction = 'add-pane';
  button.dataset.stageAddMode = mode;
  button.title = '新建窗格';
  button.setAttribute('aria-label', button.title);
  button.innerHTML = STAGE_ACTION_ICONS.addPane;
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    onAddPane({ mode, ...(getPosition ? { pos: getPosition() } : {}) });
  });
  return button;
}

function createStageSeparator(doc, className) {
  const separator = doc.createElement('span');
  separator.className = className;
  separator.setAttribute('aria-hidden', 'true');
  return separator;
}

function getFocusedAddButton(root) {
  const button = root.ownerDocument.activeElement;
  return root.contains(button) && button.dataset.stageAction === 'add-pane' ? button : null;
}

function restoreAddButtonFocus(root, button) {
  if (button && !button.isConnected) {
    root.querySelector('.' + button.classList[0])?.focus({ preventScroll: true });
  }
}

function captureWingFocus(view) {
  const { layout, stage } = view;
  const active = layout?.ownerDocument?.activeElement;
  if (!active || !layout.contains(active) || (stage && stage.contains(active))) return null;
  if (active.dataset?.stageAction === 'add-pane') {
    return { el: active, kind: 'add-pane', className: active.classList?.[0] || '' };
  }
  if (active.classList?.contains('seam-edge-seg')) {
    return {
      el: active,
      kind: 'edge-seg',
      workerId: active.dataset.workerId || '',
      groupId: active.dataset.groupId || '',
      paneId: active.dataset.paneId || '',
    };
  }
  const card = active.closest?.('.seam-wing-card');
  if (!card || !layout.contains(card) || (stage && stage.contains(card))) return null;
  const memberRow = active.closest?.('.seam-group-member-row') || null;
  const snapshot = {
    el: active,
    kind: 'wing-card',
    groupId: card.dataset.groupId || '',
    workerId: card.dataset.workerId || '',
    paneId: card.dataset.paneId || '',
    isTeam: card.classList.contains('is-team'),
    target: 'card',
    wingAction: '',
    memberKey: '',
    memberPaneId: '',
    memberWorkerId: '',
    btnIndex: -1,
    btnText: '',
  };
  if (memberRow && card.contains(memberRow)) {
    snapshot.memberKey = memberRow.dataset.memberKey || '';
    snapshot.memberPaneId = memberRow.dataset.paneId || '';
    snapshot.memberWorkerId = memberRow.dataset.workerId || '';
    if (active === memberRow) {
      snapshot.target = 'member-row';
    } else if (active.dataset?.wingAction) {
      snapshot.target = 'member-action';
      snapshot.wingAction = active.dataset.wingAction;
    } else if (active.matches?.('button')) {
      const btns = Array.from(memberRow.querySelectorAll('button'));
      snapshot.target = 'member-btn';
      snapshot.btnIndex = btns.indexOf(active);
      snapshot.btnText = active.textContent || '';
    }
  } else if (active !== card) {
    if (active.dataset?.wingAction) {
      snapshot.target = 'card-action';
      snapshot.wingAction = active.dataset.wingAction;
    } else if (active.matches?.('button')) {
      const btns = Array.from(card.querySelectorAll('.seam-wing-actions button'));
      const idx = btns.indexOf(active);
      if (idx >= 0) {
        snapshot.target = 'worker-action';
        snapshot.btnIndex = idx;
        snapshot.btnText = active.textContent || '';
      }
    }
  }
  return snapshot;
}

function restoreWingFocus(view, snapshot) {
  if (!snapshot || (snapshot.el?.isConnected && view.layout.ownerDocument?.activeElement === snapshot.el)) return false;
  const { layout, stage } = view;
  const isFocusableTarget = (el) => Boolean(el && !(stage && stage.contains(el)) && !el.closest?.('[inert]'));
  if (snapshot.kind === 'add-pane') {
    const addButtons = Array.from(layout.querySelectorAll('[data-stage-action="add-pane"]')).filter(isFocusableTarget);
    const next = (snapshot.className && addButtons.find((el) => el.classList.contains(snapshot.className)))
      || addButtons[0]
      || null;
    if (!next) return false;
    next.focus?.({ preventScroll: true });
    return true;
  }
  if (snapshot.kind === 'edge-seg') {
    const segs = Array.from(view.strip?.querySelectorAll?.('.seam-edge-seg') || []).filter(isFocusableTarget);
    const next = (snapshot.workerId && segs.find((el) => el.dataset.workerId === snapshot.workerId))
      || (snapshot.groupId && segs.find((el) => el.dataset.groupId === snapshot.groupId))
      || (snapshot.paneId && segs.find((el) => el.dataset.paneId === snapshot.paneId))
      || null;
    if (!next) return false;
    next.focus?.({ preventScroll: true });
    return true;
  }
  if (snapshot.kind !== 'wing-card') return false;
  const cards = Array.from(layout.querySelectorAll('.seam-wing-card')).filter(isFocusableTarget);
  let nextCard = null;
  if (snapshot.groupId) {
    nextCard = cards.find((c) => c.dataset.groupId === snapshot.groupId) || null;
  }
  if (!nextCard && snapshot.workerId) {
    nextCard = cards.find((c) => c.dataset.workerId === snapshot.workerId) || null;
  }
  if (!nextCard && snapshot.paneId) {
    nextCard = cards.find((c) => c.dataset.paneId === snapshot.paneId && c.classList.contains('is-team') === snapshot.isTeam)
      || cards.find((c) => c.dataset.paneId === snapshot.paneId)
      || null;
  }
  if (!nextCard) return false;
  let targetEl = nextCard;
  if (snapshot.target === 'member-row' || snapshot.target === 'member-action' || snapshot.target === 'member-btn') {
    const rows = Array.from(nextCard.querySelectorAll('.seam-group-member-row'));
    const nextRow = (snapshot.memberKey && rows.find((r) => r.dataset.memberKey === snapshot.memberKey))
      || (snapshot.memberPaneId && rows.find((r) => r.dataset.paneId === snapshot.memberPaneId))
      || (snapshot.memberWorkerId && rows.find((r) => r.dataset.workerId === snapshot.memberWorkerId))
      || null;
    if (nextRow) {
      targetEl = nextRow;
      if (snapshot.target === 'member-action' && snapshot.wingAction) {
        const btn = Array.from(nextRow.querySelectorAll('button[data-wing-action]'))
          .find((b) => b.dataset.wingAction === snapshot.wingAction);
        if (btn) targetEl = btn;
      } else if (snapshot.target === 'member-btn') {
        const btns = Array.from(nextRow.querySelectorAll('button'));
        const btn = (snapshot.btnText && btns.find((b) => b.textContent === snapshot.btnText && !b.dataset.wingAction))
          || (snapshot.btnIndex >= 0 ? btns[snapshot.btnIndex] : null);
        if (btn) targetEl = btn;
      }
    }
  } else if (snapshot.target === 'card-action' && snapshot.wingAction) {
    const btn = Array.from(nextCard.querySelectorAll('button[data-wing-action]'))
      .find((b) => !b.closest('.seam-group-member-row') && b.dataset.wingAction === snapshot.wingAction);
    if (btn) targetEl = btn;
  } else if (snapshot.target === 'worker-action') {
    const btns = Array.from(nextCard.querySelectorAll('.seam-wing-actions button'));
    const btn = (snapshot.btnText && btns.find((b) => b.textContent === snapshot.btnText))
      || (snapshot.btnIndex >= 0 ? btns[snapshot.btnIndex] : null);
    if (btn) targetEl = btn;
  }
  targetEl.focus?.({ preventScroll: true });
  return true;
}

function createSplitActions(doc, onSplit, placeMode, onClose = null) {
  const splits = doc.createElement('span');
  splits.className = 'seam-wing-splits';
  if (typeof onSplit === 'function') {
    splits.append(
      createStageAction(doc, 'split-right', '向右拉入分屏', STAGE_ACTION_ICONS.splitRight,
        () => onSplit('right'), placeMode === 'split-right' ? ' is-active' : ''),
      createStageAction(doc, 'split-bottom', '向下拉入分屏', STAGE_ACTION_ICONS.splitBottom,
        () => onSplit('bottom'), placeMode === 'split-bottom' ? ' is-active' : ''),
    );
  }
  if (typeof onClose === 'function') {
    splits.append(createStageAction(doc, 'close', '关闭窗格', STAGE_ACTION_ICONS.close, onClose, ' is-close'));
  }
  return splits;
}

function bindPaneCardSelection(card, paneId, onSelect, onSplitIn) {
  card.setAttribute('role', 'button');
  card.tabIndex = 0;
  card.addEventListener('keydown', (event) => {
    if (event.target !== card || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect?.(paneId);
  });
  card.addEventListener('click', (event) => {
    if (event.target.closest('button')) return;
    event.stopPropagation();
    if (onSplitIn && event.altKey) onSplitIn(paneId, 'right');
    else if (onSplitIn && event.shiftKey) onSplitIn(paneId, 'bottom');
    else onSelect?.(paneId);
  });
}

function buildPaneDragPayload(paneId, extra = null) {
  const rawIds = Array.isArray(extra?.paneIds) && extra.paneIds.length ? extra.paneIds : (paneId ? [paneId] : []);
  const paneIds = [];
  const seen = new Set();
  for (const id of rawIds) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    paneIds.push(id);
  }
  const primaryPaneId = (typeof paneId === 'string' && paneId && (seen.has(paneId) || !paneIds.length))
    ? paneId
    : (paneIds[0] || '');
  if (primaryPaneId && !seen.has(primaryPaneId)) paneIds.unshift(primaryPaneId);
  const serializedGroup = paneIds.length >= 2 && extra?.stageGroup
    ? serializeStageGroup(extra.stageGroup)
    : null;
  const isGroup = paneIds.length >= 2 && Boolean(serializedGroup);
  return {
    kind: 'stage-pane',
    serverId: extra?.serverId ?? null,
    sessionId: extra?.sessionId ?? null,
    windowId: extra?.windowId ?? null,
    paneId: primaryPaneId,
    paneIds,
    groupId: isGroup ? (extra?.groupId || null) : null,
    stageGroup: isGroup ? serializedGroup : null,
    sourcePaneCount: Number.isInteger(extra?.sourcePaneCount) ? extra.sourcePaneCount : Math.max(1, paneIds.length),
  };
}

function collectRealGroupPaneIds(groupModel, explicitStageGroup = null, explicitPaneIds = null) {
  if (Array.isArray(explicitPaneIds) && explicitPaneIds.length) {
    return [...new Set(explicitPaneIds.filter((id) => typeof id === 'string' && id))];
  }
  if (explicitStageGroup) {
    const fromTree = [...collectStagePaneIds(explicitStageGroup)].filter((id) => typeof id === 'string' && id);
    if (fromTree.length) return fromTree;
  }
  const list = Array.isArray(groupModel?.members) && groupModel.members.length
    ? groupModel.members
    : (Array.isArray(groupModel?.visibleMembers) ? groupModel.visibleMembers : []);
  const seen = new Set();
  const ids = [];
  for (const member of list) {
    if (!member || typeof member.paneId !== 'string' || !member.paneId) continue;
    if (member.kind === 'subagent' && !member.isJoined) continue;
    if (seen.has(member.paneId)) continue;
    seen.add(member.paneId);
    ids.push(member.paneId);
  }
  if (!ids.length && typeof groupModel?.primaryPaneId === 'string' && groupModel.primaryPaneId) {
    ids.push(groupModel.primaryPaneId);
  }
  return ids;
}

function enablePaneDrag(card, paneId, { getPayload = null, onMicroClick = null } = {}) {
  card.draggable = true;
  let press = null;
  if (typeof onMicroClick === 'function') {
    card.addEventListener('pointerdown', (event) => {
      if ((event.button !== undefined && event.button !== 0) || event.target?.closest?.('button')) {
        press = null;
        return;
      }
      press = {
        x: Number(event.clientX) || 0,
        y: Number(event.clientY) || 0,
        time: Date.now(),
        altKey: Boolean(event.altKey),
        shiftKey: Boolean(event.shiftKey),
        memberRow: event.target?.closest?.('.seam-group-member-row') || null,
      };
    });
    card.addEventListener('click', () => { press = null; }, true);
  }
  card.addEventListener('dragstart', (event) => {
    if (event.target?.closest?.('button')) {
      event.preventDefault();
      return;
    }
    const win = card.ownerDocument?.defaultView;
    const extra = typeof getPayload === 'function' ? getPayload() : getPayload;
    const payload = buildPaneDragPayload(paneId, extra);
    if (win) win.__anymuxPaneDrag = payload;
    card.ownerDocument?.body?.classList?.add('is-dragging-pane');
    const { dataTransfer } = event;
    if (!dataTransfer) return;
    dataTransfer.effectAllowed = 'move';
    dataTransfer.setData('text/plain', STAGE_PANE_PREFIX + payload.paneId);
    try {
      dataTransfer.setData(STAGE_PANE_MIME, JSON.stringify(payload));
    } catch {
      // The plain-text payload remains available when custom types are restricted.
    }
  });
  card.addEventListener('dragend', (event) => {
    const win = card.ownerDocument?.defaultView;
    if (win && win.__anymuxPaneDrag?.kind === 'stage-pane') {
      win.__anymuxPaneDrag = null;
    }
    card.ownerDocument?.body?.classList?.remove('is-dragging-pane');
    if (typeof onMicroClick !== 'function') return;
    const p = press;
    press = null;
    if (!p) return;
    if (event.dataTransfer && event.dataTransfer.dropEffect && event.dataTransfer.dropEffect !== 'none') return;
    if (Date.now() - p.time > 450) return;
    const cx = event.clientX;
    const cy = event.clientY;
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || (cx === 0 && cy === 0)) return;
    if (Math.hypot(cx - p.x, cy - p.y) <= 12) {
      onMicroClick(p);
    }
  });
}

function createPerfChip(doc, paneId, { groupIds = null, clickable = Boolean(paneId) } = {}) {
  const el = doc.createElement(clickable ? 'button' : 'span');
  if (clickable) el.type = 'button';
  el.className = 'seam-perf-chip';
  if (groupIds) el.dataset.perfGroup = groupIds;
  else if (paneId) el.dataset.perfPane = paneId;
  el.dataset.perfVariant = 'chip';
  if (clickable) {
    el.dataset.perfClickable = '1';
    el.setAttribute('aria-haspopup', 'dialog');
    el.setAttribute('aria-expanded', 'false');
  }
  el.hidden = true;
  return el;
}

function createCardMetaRow(doc, { model, status, paneId }) {
  const metaItems = model.metaItems || [];
  const telemetryAt = model.updatedAt || model.startedAt;
  const showTime = Boolean(telemetryAt && TIMED_STAGE_STATUSES.has(status));
  const hasMetaOther = Boolean(metaItems.length || model.contextLevel || showTime);
  const meta = doc.createElement('div');
  meta.className = 'seam-wing-meta' + (hasMetaOther ? '' : ' is-perf-only');
  const left = doc.createElement('span');
  left.className = 'seam-wing-meta-left';
  left.textContent = metaItems.join(' · ');
  const right = doc.createElement('span');
  right.className = 'seam-wing-meta-right';
  if (paneId) right.append(createPerfChip(doc, paneId));
  if (model.contextLevel) {
    const chip = doc.createElement('span');
    chip.className = 'seam-ctx-chip is-' + model.contextLevel;
    chip.textContent = Math.round(model.contextPct) + '%';
    right.append(chip);
  }
  if (showTime) {
    const time = doc.createElement('span');
    time.className = 'seam-wing-time';
    time.dataset.ts = String(telemetryAt);
    time.textContent = stageRelativeTime(telemetryAt);
    right.append(time);
  }
  meta.append(left, right);
  return { meta, hasMetaOther };
}

function collectGroupMemberPaneIds(groupModel) {
  const list = groupModel?.members?.length
    ? groupModel.members
    : (Array.isArray(groupModel?.visibleMembers) ? groupModel.visibleMembers : []);
  const seen = new Set();
  const ids = [];
  for (const member of list) {
    const pid = member?.paneId;
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    ids.push(pid);
  }
  return ids;
}

export function createWingCard(doc, entry, { status, cardModel, onSelect, onSplitIn, onOpenUrl, onClosePane, enableDrag = false, isActive = false, getDragPayload = null } = {}) {
  const model = cardModel || buildPaneCardModel(entry, { status });
  status = normalizeStageStatus(status ?? model.status);
  const interactiveKind = status === 'needs_you' ? (model.interactiveKind || '') : '';
  const isQuestion = status === 'needs_you' && isQuestionInteractiveKind(interactiveKind);
  const card = doc.createElement('div');
  card.className = 'seam-wing-card'
    + (isActive ? ' is-active' : '')
    + (model.compact ? ' is-compact' : '')
    + (status === 'needs_you' ? ' is-needs-you' : '')
    + (isQuestion ? ' is-question' : '')
    + ((status === 'done' || status === 'interrupted') ? (model.unread ? ' is-unread' : ' is-read') : '')
    + (model.staleDone ? ' is-stale-done' : '');
  card.dataset.paneId = entry.paneId;
  if (model.serverId) card.dataset.serverId = model.serverId;
  card.dataset.status = status;
  if (interactiveKind) card.dataset.interactiveKind = interactiveKind;
  card.dataset.flipId = 'seam-pane-' + entry.paneId;
  card.dataset.flipRole = 'wing';
  card.setAttribute('aria-label', model.title);
  if (isActive) card.setAttribute('aria-current', 'true');

  const head = doc.createElement('div');
  head.className = 'seam-wing-head';
  const idx = doc.createElement('span');
  idx.className = 'seam-wing-num';
  idx.textContent = '#' + (model.index + 1);
  const title = doc.createElement('span');
  title.className = 'seam-wing-title';
  title.textContent = model.title;
  head.append(
    createStatusDot(doc, status, { interactiveKind, unread: model.unread, staleDone: model.staleDone }),
    createPaneIcon(doc, model.iconSvg),
    idx,
    title,
  );
  if (model.openUrl && onOpenUrl) {
    head.append(createStageAction(doc, 'open-url', '打开链接', STAGE_ACTION_ICONS.externalUrl,
      () => onOpenUrl(model.openUrl), ' seam-wing-url-btn'));
  }
  const effectiveSplitIn = isActive ? null : onSplitIn;
  if (effectiveSplitIn || onClosePane) {
    head.append(createSplitActions(
      doc,
      effectiveSplitIn ? (dir) => effectiveSplitIn(entry.paneId, dir) : null,
      null,
      onClosePane ? () => onClosePane(entry.paneId) : null,
    ));
  }

  const metaItems = model.metaItems || [];
  const hasProgress = Number.isFinite(model.progress);
  card.append(head);
  if (model.compact && metaItems.length) {
    const badge = doc.createElement('span');
    badge.className = 'seam-wing-compact-meta seam-wing-tail-text';
    badge.textContent = metaItems[0];
    head.append(badge);
  }
  const telemetryAt = model.updatedAt || model.startedAt;
  const showTime = Boolean(telemetryAt && TIMED_STAGE_STATUSES.has(status));
  if (model.compact) {
    const hasCompactOther = Boolean(model.contextLevel || showTime);
    const compactMeta = doc.createElement('span');
    compactMeta.className = 'seam-wing-compact-telemetry' + (hasCompactOther ? '' : ' is-perf-only');
    if (entry.paneId) compactMeta.append(createPerfChip(doc, entry.paneId));
    if (model.contextLevel) {
      const chip = doc.createElement('span');
      chip.className = 'seam-ctx-chip is-' + model.contextLevel;
      chip.textContent = Math.round(model.contextPct) + '%';
      compactMeta.append(chip);
    }
    if (showTime) {
      const time = doc.createElement('span');
      time.className = 'seam-wing-time';
      time.dataset.ts = String(telemetryAt);
      time.textContent = stageRelativeTime(telemetryAt);
      compactMeta.append(time);
    }
    head.append(compactMeta);
  }
  if (!model.compact) {
    const hasSummaryBody = Boolean(model.actionVerb || model.primaryText || hasProgress);
    const { meta, hasMetaOther } = createCardMetaRow(doc, { model, status, paneId: entry.paneId });
    const summary = doc.createElement('div');
    summary.className = 'seam-wing-summary is-' + (model.primaryTone || 'default')
      + (!hasSummaryBody && !hasMetaOther ? ' is-perf-only' : '');
    if (model.actionVerb) {
      const verb = doc.createElement('span');
      verb.className = 'seam-wing-verb';
      verb.textContent = model.actionVerb;
      summary.append(verb);
    }
    if (model.primaryText) {
      const text = doc.createElement('span');
      text.className = 'seam-wing-tail-text';
      text.textContent = model.primaryText;
      summary.append(text);
    }
    if (hasProgress) {
      const progress = doc.createElement('progress');
      progress.className = 'seam-wing-progress';
      progress.max = 100;
      progress.value = model.progress;
      progress.setAttribute('aria-label', '进度');
      summary.append(progress);
    }
    summary.append(meta);
    card.append(summary);
  }
  if (ACTIVE_CHILD_STAGE_STATUSES.has(status)) {
    const childStrip = createStageChildStrip(doc, doc.defaultView, model, 2, { anchorCard: card });
    if (childStrip) card.append(childStrip);
  }
  if (status === 'needs_you' && entry.paneId) {
    appendPaneInteractiveActions(doc, card, {
      paneId: entry.paneId,
      serverId: model.serverId || '',
      interactivePrompt: model.interactivePrompt || '',
      interactiveKind,
      agentType: model.agentType || '',
      toolName: model.toolName || '',
      reason: model.primaryText || '',
      asyncAttention: Boolean(model.asyncAttention),
      updatedAt: model.updatedAt || 0,
      stateStartedAt: model.stateStartedAt || 0,
      anchorCard: card,
      onJump: onSelect ? () => onSelect(entry.paneId) : null,
    });
  }
  bindPaneCardSelection(card, entry.paneId, onSelect, effectiveSplitIn);
  if (enableDrag) {
    enablePaneDrag(card, entry.paneId, {
      getPayload: getDragPayload,
      onMicroClick: (p) => {
        if (effectiveSplitIn && p.altKey) effectiveSplitIn(entry.paneId, 'right');
        else if (effectiveSplitIn && p.shiftKey) effectiveSplitIn(entry.paneId, 'bottom');
        else onSelect?.(entry.paneId);
      },
    });
  }
  return card;
}

function stageRelativeTime(timestamp) {
  const age = Math.max(0, Date.now() - Number(timestamp));
  if (age < 60_000) return '刚刚';
  if (age < 3_600_000) return `${Math.floor(age / 60_000)} 分钟`;
  if (age < 86_400_000) return `${Math.floor(age / 3_600_000)} 小时`;
  return `${Math.floor(age / 86_400_000)} 天`;
}

function teamWorkerStatus(doc, worker) {
  const modelFn = doc.defaultView?.AnymuxTeamModel?.normalizeWorkerStatus;
  if (typeof modelFn === 'function') return normalizeStageStatus(modelFn(worker));
  if (worker?.unread_attention) return 'needs_you';
  const raw = String(worker?.agentStatus?.status || worker?.agentStatus?.state || worker?.state || '').toLowerCase();
  if (raw === 'permission' || raw === 'waiting_attention' || raw === 'needs_you' || raw === 'attention' || raw === 'question' || raw === 'plan') return 'needs_you';
  if (raw === 'failed' || raw === 'error') return 'failed';
  if (raw === 'monitoring') return 'monitoring';
  if (raw === 'unconfirmed') return 'unconfirmed';
  if (raw === 'interrupted' || raw === 'cancelled' || raw === 'canceled' || raw === 'aborted') return 'interrupted';
  if (raw === 'working' || raw === 'agent_running' || raw === 'running' || raw === 'starting') return 'working';
  if (raw === 'done' || raw === 'agent_stopped' || raw === 'completed' || worker?.checkpoint_status === 'done') return 'done';
  return 'idle';
}

function shortWorktreeBadge(wtPath) {
  if (!wtPath) return '当前';
  const parts = String(wtPath).replace(/\/+$/, '').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '工作树';
}

function findWorkerGate(worker, gates) {
  return gates.find((g) => g && g.status === 'pending' && (g.dispatch_id === worker.id || (worker.pane_id && g.pane_id === worker.pane_id)));
}

function resolveWorkerIconSvg(win, worker) {
  const icons = win?.AgentIcons ?? globalThis.AgentIcons;
  const kind = worker?.agentStatus?.appKind
    || worker?.agentStatus?.agentType
    || worker?.agent_type
    || '';
  if (!kind || !icons) return '';
  return icons.appIcon?.(kind, `stage-${worker?.pane_id || worker?.id || 'worker'}`) || icons.get?.(kind) || '';
}

function workerSummary(worker, gate, status = null) {
  return resolveWorkerSummary(worker, gate, { status, maxLines: 2, joiner: '\n' });
}

function resolveWorkerVisualMeta(win, worker, matchedGate, status) {
  const needsAttention = status === 'needs_you' || Boolean(matchedGate);
  const effectiveStatus = needsAttention ? 'needs_you' : status;
  const info = worker?.agentStatus || {};
  const interactiveMeta = effectiveStatus === 'needs_you' && !matchedGate
    ? parseInteractivePromptMeta(info, info.status || worker?.state)
    : { kind: matchedGate ? 'approval' : '', verb: matchedGate ? '待确认' : '', summary: '' };
  const interactiveKind = effectiveStatus === 'needs_you'
    ? (matchedGate ? 'approval' : (interactiveMeta.kind || String(info.interactiveKind || '')))
    : '';
  const isQuestion = effectiveStatus === 'needs_you' && isQuestionInteractiveKind(interactiveKind);
  const actionVerb = effectiveStatus === 'needs_you'
    ? (matchedGate ? '待确认' : interactiveMeta.verb)
    : actionVerbFor(info, effectiveStatus);
  let primaryTone = 'default';
  if (effectiveStatus === 'needs_you') primaryTone = isQuestion ? 'question' : 'attention';
  else if (effectiveStatus === 'failed') primaryTone = 'danger';
  else if (effectiveStatus === 'monitoring') primaryTone = 'monitoring';
  else if (effectiveStatus === 'unconfirmed') primaryTone = 'attention';
  else if (effectiveStatus === 'interrupted') primaryTone = 'muted';
  else if (effectiveStatus === 'done') primaryTone = 'success';

  const icons = win?.AgentIcons ?? globalThis.AgentIcons;
  const rawModel = info.shortModel
    || icons?.formatShortModel?.(info.model)
    || (typeof info.model === 'string' ? info.model.split(/[\\/]/).filter(Boolean).at(-1) || '' : '');
  const subCount = info.subagentCount > 0 ? `+${info.subagentCount}` : '';
  const metaItems = [rawModel, subCount].filter(Boolean);
  const rawCtx = info.contextPct;
  const normCtx = rawCtx == null ? null : Number(String(rawCtx).replace(/%$/, ''));
  const contextPct = Number.isFinite(normCtx) && normCtx >= 0 && normCtx <= 100 ? normCtx : null;
  const contextLevel = contextPct != null ? (contextPct >= 85 ? 'danger' : (contextPct >= 70 ? 'warn' : null)) : null;
  const updatedAt = Number(info.updatedAt ?? worker?.updated_at ?? 0) || null;
  const startedAt = Number(info.startedAt ?? worker?.started_at ?? 0) || null;
  const stateStartedAt = Number(info.stateStartedAt ?? 0) || null;
  const subagents = Array.isArray(info.subagents) ? info.subagents : [];
  const backgroundCommands = Array.isArray(info.backgroundCommands) ? info.backgroundCommands : [];
  const summary = workerSummary(worker, matchedGate, effectiveStatus);
  const iconSvg = resolveWorkerIconSvg(win, worker);

  return {
    needsAttention,
    effectiveStatus,
    interactiveKind,
    isQuestion,
    actionVerb,
    primaryTone,
    summary,
    iconSvg,
    metaModel: {
      paneId: worker?.pane_id || '',
      serverId: String(worker?.server_id || ''),
      agentType: String(info.agentType || worker?.agent_type || '').trim(),
      metaItems,
      contextPct,
      contextLevel,
      updatedAt,
      startedAt,
      stateStartedAt,
      subagents,
      backgroundCommands,
      status: effectiveStatus,
    },
  };
}

function createTeamSplitActions(doc, worker, targetPaneId, onTeamAction) {
  const splits = createSplitActions(doc, (direction) => onTeamAction?.('join', { worker, direction, targetPaneId }), worker.place_mode);
  if (worker.place_mode === 'split-right' || worker.place_mode === 'split-bottom') {
    splits.append(createStageAction(doc, 'break', '收回到后台', STAGE_ACTION_ICONS.unstage,
      () => onTeamAction?.('break', { worker })));
  }
  return splits;
}

function appendWorkerActions(doc, parent, worker, matchedGate, status, onTeamAction, { anchorCard = null, onJump = null } = {}) {
  if (!matchedGate && status !== 'needs_you') return null;
  if (!matchedGate && worker?.pane_id && worker?.agentStatus?.interactivePrompt) {
    const parsed = parseStageInteractivePrompt(doc.defaultView, worker.agentStatus.interactivePrompt, {
      agentType: worker.agentStatus.agentType || worker.agent_type || '',
      toolName: worker.agentStatus.toolName || '',
      interactiveKind: worker.agentStatus.interactiveKind || '',
      reason: worker.agentStatus.reason || '',
      asyncAttention: Boolean(worker.agentStatus.asyncAttention),
    });
    if (parsed) {
      return appendPaneInteractiveActions(doc, parent, {
        paneId: worker.pane_id,
        serverId: worker.server_id || '',
        interactivePrompt: worker.agentStatus.interactivePrompt,
        interactiveKind: worker.agentStatus.interactiveKind || '',
        agentType: worker.agentStatus.agentType || worker.agent_type || '',
        toolName: worker.agentStatus.toolName || '',
        reason: worker.agentStatus.reason || '',
        asyncAttention: Boolean(worker.agentStatus.asyncAttention),
        updatedAt: worker.agentStatus.updatedAt || 0,
        stateStartedAt: worker.agentStatus.stateStartedAt || 0,
        anchorCard,
        onJump: onJump || (() => onTeamAction?.('join', { worker, direction: 'right' })),
      });
    }
  }
  const actions = doc.createElement('div');
  actions.className = 'seam-wing-actions';
  const choices = matchedGate?.options;
  const options = matchedGate
    ? (Array.isArray(choices) && choices.length ? choices.slice(0, 2) : ['确认'])
    : ['允许', '拒绝'];
  options.forEach((option, index) => {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'am-btn' + (index === 0 ? ' is-primary' : (!matchedGate && index === 1 ? ' is-deny' : ''));
    button.textContent = String(option);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      if (matchedGate) onTeamAction?.('resolve-gate', { gate: matchedGate, choice: String(option) });
      else onTeamAction?.('approve', { worker, allow: index === 0 });
    });
    actions.append(button);
  });
  parent.append(actions);
  return actions;
}

function createTeamWingCard(doc, worker, { gates = [], onTeamAction, targetPaneId } = {}) {
  const status = teamWorkerStatus(doc, worker);
  const matchedGate = findWorkerGate(worker, gates);
  const {
    needsAttention,
    effectiveStatus,
    interactiveKind,
    isQuestion,
    actionVerb,
    primaryTone,
    summary,
    iconSvg,
    metaModel,
  } = resolveWorkerVisualMeta(doc.defaultView, worker, matchedGate, status);
  const isSplit = worker.place_mode === 'split-right' || worker.place_mode === 'split-bottom';

  const card = doc.createElement('div');
  card.className = 'seam-wing-card is-team'
    + (needsAttention ? ' is-needs-you' : '')
    + (isQuestion ? ' is-question' : '')
    + (isSplit ? ' is-split' : '');
  card.dataset.workerId = worker.id;
  if (worker.pane_id) card.dataset.paneId = worker.pane_id;
  if (worker.server_id) card.dataset.serverId = worker.server_id;
  card.dataset.status = effectiveStatus;
  if (interactiveKind) card.dataset.interactiveKind = interactiveKind;
  card.tabIndex = 0;
  card.setAttribute('aria-label', worker.name || worker.id);

  const head = doc.createElement('div');
  head.className = 'seam-wing-head';
  const title = doc.createElement('span');
  title.className = 'seam-wing-title';
  title.textContent = worker.name || worker.id;
  const wt = doc.createElement('span');
  wt.className = 'seam-wing-num seam-wing-worktree';
  wt.textContent = shortWorktreeBadge(worker.worktree_path);
  wt.title = [worker.worktree_path, worker.branch].filter(Boolean).join(' · ');

  head.append(
    createStatusDot(doc, effectiveStatus, { interactiveKind, unread: Boolean(worker?.agentStatus?.unread) }),
    createPaneIcon(doc, iconSvg),
    title,
    wt,
    createTeamSplitActions(doc, worker, targetPaneId, onTeamAction),
  );

  card.append(head);
  const { meta, hasMetaOther } = createCardMetaRow(doc, { model: metaModel, status: effectiveStatus, paneId: worker.pane_id || '' });
  const hasSummaryBody = Boolean(actionVerb || summary);
  const hasMetaRow = Boolean(worker.pane_id || hasMetaOther);
  if (hasSummaryBody || hasMetaRow) {
    const summaryEl = doc.createElement('div');
    summaryEl.className = 'seam-wing-summary is-' + primaryTone
      + (!hasSummaryBody && !hasMetaOther ? ' is-perf-only' : '');
    if (actionVerb) {
      const verb = doc.createElement('span');
      verb.className = 'seam-wing-verb';
      verb.textContent = actionVerb;
      summaryEl.append(verb);
    }
    if (summary) {
      const text = doc.createElement('span');
      text.className = 'seam-wing-tail-text';
      text.textContent = summary;
      summaryEl.append(text);
    }
    if (hasMetaRow) {
      summaryEl.append(meta);
    }
    card.append(summaryEl);
  }
  if (ACTIVE_CHILD_STAGE_STATUSES.has(effectiveStatus)) {
    const childStrip = createStageChildStrip(doc, doc.defaultView, metaModel, 2, { anchorCard: card });
    if (childStrip) card.append(childStrip);
  }
  appendWorkerActions(doc, card, worker, matchedGate, status, onTeamAction, { anchorCard: card });

  return card;
}

export function dedupeBackgroundEntriesForTeam(bgEntries, teamWorkers = []) {
  const workerPaneIds = new Set(teamWorkers.map((worker) => worker?.pane_id).filter(Boolean));
  return bgEntries.filter((entry) => !workerPaneIds.has(entry.paneId));
}

function resolveCardTeam({ doc, activeEntry, teamWorkers, pendingGates, onTeamAction }) {
  const dock = doc.defaultView?.AnymuxTeamDock;
  const snapshot = dock?.getSnapshotForPane?.(activeEntry.paneId);
  return {
    workers: (Array.isArray(teamWorkers) ? teamWorkers : (snapshot?.workers || [])).filter(Boolean),
    gates: Array.isArray(pendingGates) ? pendingGates : (snapshot?.gates || []),
    onTeamAction: onTeamAction || ((action, payload) => dock?.performAction?.(action, payload)),
  };
}

function bindGroupCardSelection(card, groupModel, { onSelectGroup, onSelect, onSplitIn } = {}) {
  const triggerSelect = () => {
    if (typeof onSelectGroup === 'function') onSelectGroup(groupModel.groupId);
    else if (groupModel.primaryPaneId) onSelect?.(groupModel.primaryPaneId);
  };
  card.setAttribute('role', 'button');
  card.tabIndex = 0;
  card.addEventListener('keydown', (event) => {
    if (event.target !== card || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    event.stopPropagation();
    triggerSelect();
  });
  card.addEventListener('click', (event) => {
    if (event.target.closest('button, .seam-group-member-row')) return;
    event.stopPropagation();
    if (groupModel.isImplicit && onSplitIn && groupModel.primaryPaneId) {
      if (event.altKey) {
        onSplitIn(groupModel.primaryPaneId, 'right');
        return;
      }
      if (event.shiftKey) {
        onSplitIn(groupModel.primaryPaneId, 'bottom');
        return;
      }
    }
    triggerSelect();
  });
}

export function createGroupMinimapSvg(doc, groupModel) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'seam-group-minimap');
  svg.setAttribute('viewBox', '0 0 24 16');
  svg.setAttribute('aria-hidden', 'true');
  const rects = Array.isArray(groupModel?.minimapRects) ? groupModel.minimapRects : [];
  for (const r of rects) {
    const rect = doc.createElementNS(ns, 'rect');
    const cellStatus = r.isQuestion ? 'question' : (r.status || 'idle');
    rect.setAttribute('class', 'seam-minimap-cell is-' + cellStatus);
    rect.setAttribute('x', Number(r.x || 0).toFixed(2));
    rect.setAttribute('y', Number(r.y || 0).toFixed(2));
    rect.setAttribute('width', Number(r.width || 2).toFixed(2));
    rect.setAttribute('height', Number(r.height || 2).toFixed(2));
    rect.setAttribute('rx', '2');
    svg.append(rect);
  }
  if (rects.length === 1 && groupModel?.hasBackgroundSubagents) {
    const dot = doc.createElementNS(ns, 'circle');
    const dotStatus = groupModel?.hasQuestion ? 'question' : (groupModel.status || 'idle');
    dot.setAttribute('class', 'seam-minimap-team-dot is-' + dotStatus);
    dot.setAttribute('cx', '19.5');
    dot.setAttribute('cy', '11.5');
    dot.setAttribute('r', '2.4');
    svg.append(dot);
  }
  return svg;
}

function selectGroupAttentionMember(groupModel) {
  if (!groupModel?.hasNeedsYou) return null;
  const members = Array.isArray(groupModel.members) && groupModel.members.length
    ? groupModel.members
    : (Array.isArray(groupModel.visibleMembers) ? groupModel.visibleMembers : []);
  const gateWorker = members.find((m) => m && m.matchedGate && m.worker);
  if (gateWorker) return gateWorker;
  const promptMember = members.find((m) => (
    m && (m.status === 'needs_you' || m.needsAttention)
    && (m.interactivePrompt || m.worker?.agentStatus?.interactivePrompt)
    && (m.paneId || m.worker)
  ));
  if (promptMember) return promptMember;
  const anyNeedsYou = members.find((m) => (
    m && (m.status === 'needs_you' || m.needsAttention) && (m.paneId || m.worker)
  ));
  return anyNeedsYou || groupModel.primaryAttentionMember || null;
}

function appendGroupAttentionActions(doc, parent, groupModel, attnTarget, {
  onTeamAction = null,
  onSelectGroup = null,
  onSelectGroupMember = null,
  onSelect = null,
  anchorCard = null,
} = {}) {
  if (!attnTarget) return null;
  const jumpToMember = () => {
    if (typeof onSelectGroupMember === 'function') onSelectGroupMember(groupModel.groupId, attnTarget);
    else if (typeof onSelectGroup === 'function') onSelectGroup(groupModel.groupId);
    else if (attnTarget.paneId) onSelect?.(attnTarget.paneId);
    else if (attnTarget.worker) onTeamAction?.('join', { worker: attnTarget.worker, direction: 'right' });
  };
  const container = doc.createElement('div');
  container.className = 'seam-wing-attn-block';
  const memberCount = Number.isInteger(groupModel?.memberCount)
    ? groupModel.memberCount
    : (groupModel?.members?.length || groupModel?.visibleMembers?.length || 0);
  if (memberCount >= 2 && attnTarget.title) {
    const owner = doc.createElement('div');
    owner.className = 'seam-wing-attn-owner';
    owner.textContent = attnTarget.title;
    owner.title = attnTarget.title;
    container.append(owner);
  }
  let actionsEl = null;
  if (attnTarget.matchedGate && attnTarget.worker) {
    actionsEl = appendWorkerActions(doc, container, attnTarget.worker, attnTarget.matchedGate, attnTarget.status, onTeamAction, {
      anchorCard,
      onJump: jumpToMember,
    });
  } else if (attnTarget.worker) {
    const workerPrompt = attnTarget.interactivePrompt || attnTarget.worker.agentStatus?.interactivePrompt || '';
    if (attnTarget.paneId && workerPrompt) {
      const parsed = parseStageInteractivePrompt(doc.defaultView, workerPrompt, {
        agentType: attnTarget.agentType || attnTarget.worker.agentStatus?.agentType || attnTarget.worker.agent_type || '',
        toolName: attnTarget.toolName || attnTarget.worker.agentStatus?.toolName || '',
        interactiveKind: attnTarget.interactiveKind || attnTarget.worker.agentStatus?.interactiveKind || '',
        reason: attnTarget.excerpt || attnTarget.worker.agentStatus?.reason || '',
        asyncAttention: Boolean(attnTarget.asyncAttention ?? attnTarget.worker.agentStatus?.asyncAttention),
      });
      if (parsed) {
        actionsEl = appendPaneInteractiveActions(doc, container, {
          paneId: attnTarget.paneId,
          serverId: attnTarget.serverId || attnTarget.worker.server_id || '',
          interactivePrompt: workerPrompt,
          interactiveKind: attnTarget.interactiveKind || attnTarget.worker.agentStatus?.interactiveKind || '',
          agentType: attnTarget.agentType || attnTarget.worker.agentStatus?.agentType || attnTarget.worker.agent_type || '',
          toolName: attnTarget.toolName || attnTarget.worker.agentStatus?.toolName || '',
          reason: attnTarget.excerpt || attnTarget.worker.agentStatus?.reason || '',
          asyncAttention: Boolean(attnTarget.asyncAttention ?? attnTarget.worker.agentStatus?.asyncAttention),
          updatedAt: attnTarget.updatedAt || attnTarget.worker.agentStatus?.updatedAt || 0,
          stateStartedAt: attnTarget.stateStartedAt || attnTarget.worker.agentStatus?.stateStartedAt || 0,
          anchorCard,
          onJump: jumpToMember,
        });
      }
    }
    if (!actionsEl) {
      actionsEl = appendWorkerActions(doc, container, attnTarget.worker, null, attnTarget.status || 'needs_you', onTeamAction, {
        anchorCard,
        onJump: jumpToMember,
      });
    }
  } else if (attnTarget.paneId) {
    actionsEl = appendPaneInteractiveActions(doc, container, {
      paneId: attnTarget.paneId,
      serverId: attnTarget.serverId || '',
      interactivePrompt: attnTarget.interactivePrompt || '',
      interactiveKind: attnTarget.interactiveKind || '',
      agentType: attnTarget.agentType || '',
      toolName: attnTarget.toolName || '',
      reason: attnTarget.excerpt || '',
      asyncAttention: Boolean(attnTarget.asyncAttention),
      updatedAt: attnTarget.updatedAt || 0,
      stateStartedAt: attnTarget.stateStartedAt || 0,
      anchorCard,
      onJump: jumpToMember,
    });
  }
  if (!actionsEl) return null;
  parent.append(container);
  return container;
}

export function createGroupWingCard(doc, groupModel, {
  onSelect,
  onSelectGroup,
  onSelectGroupMember,
  onDissolveGroup,
  onSplitIn,
  onClosePane,
  onTeamAction,
  enableDrag = false,
  isActive = false,
  activePaneId = null,
  stageGroup = null,
  paneIds = null,
  dragGroupId = null,
  getDragPayload = null,
} = {}) {
  const wrap = doc.createElement('div');
  wrap.className = 'seam-wing-group-wrap' + (isActive ? ' is-active' : '');
  wrap.dataset.groupId = groupModel.groupId;
  wrap.dataset.status = groupModel.status;
  wrap.dataset.flipId = groupModel.isImplicit && groupModel.primaryPaneId
    ? ('seam-pane-' + groupModel.primaryPaneId)
    : ('seam-group-' + groupModel.groupId);
  wrap.dataset.flipRole = 'wing';
  if (groupModel.isImplicit && groupModel.primaryPaneId) {
    wrap.dataset.paneId = groupModel.primaryPaneId;
  }

  const groupIsQuestion = Boolean(groupModel.hasQuestion || (groupModel.status === 'needs_you' && isQuestionInteractiveKind(groupModel.interactiveKind)));
  const card = doc.createElement('div');
  card.className = 'seam-wing-card is-pane-group'
    + (isActive ? ' is-active' : '')
    + (groupModel.isImplicit ? ' is-implicit-group' : '')
    + (groupModel.hasTeam ? ' is-team' : '')
    + (groupModel.hasNeedsYou ? ' is-needs-you' : '')
    + (groupIsQuestion ? ' is-question' : '')
    + (groupModel.status === 'done' ? (groupModel.hasUnreadDone ? ' is-unread' : ' is-read') : '')
    + (groupModel.status === 'interrupted' ? (groupModel.hasUnreadInterrupted ? ' is-unread' : ' is-read') : '')
    + (groupModel.staleDone ? ' is-stale-done' : '');
  card.dataset.groupId = groupModel.groupId;
  card.dataset.status = groupModel.status;
  if (groupModel.interactiveKind) card.dataset.interactiveKind = groupModel.interactiveKind;
  if (groupModel.isImplicit && groupModel.primaryPaneId) {
    card.dataset.paneId = groupModel.primaryPaneId;
  }
  const groupServerId = (groupModel.members || groupModel.visibleMembers || []).find((m) => m?.serverId)?.serverId || '';
  if (groupServerId) card.dataset.serverId = groupServerId;
  card.setAttribute('aria-label', groupModel.title);
  if (isActive) card.setAttribute('aria-current', 'true');

  const head = doc.createElement('div');
  head.className = 'seam-wing-head';
  const title = doc.createElement('span');
  title.className = 'seam-wing-title';
  title.textContent = groupModel.title;
  head.append(createGroupMinimapSvg(doc, groupModel), title);

  if (groupModel.canDissolve && onDissolveGroup) {
    const splits = doc.createElement('span');
    splits.className = 'seam-wing-splits';
    splits.append(createStageAction(doc, 'dissolve', '解散窗格组', STAGE_ACTION_ICONS.dissolve,
      () => onDissolveGroup(groupModel.groupId), ' is-dissolve'));
    head.append(splits);
  } else if (groupModel.isImplicit && groupModel.primaryPaneId && (onSplitIn || onClosePane)) {
    head.append(createSplitActions(
      doc,
      onSplitIn ? (dir) => onSplitIn(groupModel.primaryPaneId, dir) : null,
      null,
      onClosePane ? () => onClosePane(groupModel.primaryPaneId) : null,
    ));
  }

  const count = doc.createElement('span');
  count.className = 'seam-group-count';
  count.textContent = String(groupModel.memberCount);
  head.append(count);
  const groupPaneIds = collectGroupMemberPaneIds(groupModel);
  if (groupPaneIds.length > 0) {
    const groupPerf = doc.createElement('span');
    groupPerf.className = 'seam-group-perf';
    groupPerf.dataset.perfGroup = groupPaneIds.join(',');
    groupPerf.dataset.perfVariant = 'group-pill';
    groupPerf.hidden = true;
    head.append(groupPerf);
  }
  card.append(head);

  const attnTarget = selectGroupAttentionMember(groupModel);
  const membersBox = doc.createElement('div');
  membersBox.className = 'seam-group-members';
  for (const member of (groupModel.visibleMembers || [])) {
    const isActiveMember = Boolean(isActive && activePaneId && member.paneId === activePaneId);
    const memberIsQuestion = Boolean(member.isQuestion || (member.status === 'needs_you' && isQuestionInteractiveKind(member.interactiveKind)));
    const row = doc.createElement('div');
    row.className = 'seam-group-member-row'
      + (isActiveMember ? ' is-active' : '')
      + (member.isSubagent && !member.unparented ? ' is-subagent' : '')
      + (member.status === 'needs_you' || member.needsAttention ? ' is-needs-you' : '')
      + (memberIsQuestion ? ' is-question' : '')
      + (member.status === 'failed' ? ' is-failed' : '')
      + (member.openUrl ? ' is-url' : '');
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.dataset.memberKey = member.key;
    if (member.paneId) row.dataset.paneId = member.paneId;
    if (member.serverId) row.dataset.serverId = member.serverId;
    if (member.worker?.id) row.dataset.workerId = member.worker.id;
    if (isActiveMember) row.setAttribute('aria-current', 'true');

    const triggerMember = () => {
      if (typeof onSelectGroupMember === 'function') onSelectGroupMember(groupModel.groupId, member);
      else if (typeof onSelectGroup === 'function') onSelectGroup(groupModel.groupId);
      else if (member.paneId) onSelect?.(member.paneId);
    };
    row.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      event.stopPropagation();
      triggerMember();
    });
    row.addEventListener('keydown', (event) => {
      if (event.target !== row || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      event.stopPropagation();
      triggerMember();
    });

    if (member.isSubagent && !member.unparented) {
      const branch = doc.createElement('span');
      branch.className = 'seam-member-branch';
      branch.setAttribute('aria-hidden', 'true');
      row.append(branch);
    }
    const nameEl = doc.createElement('span');
    nameEl.className = 'seam-member-name';
    nameEl.textContent = member.title;
    const excerptEl = doc.createElement('span');
    excerptEl.className = 'seam-member-excerpt';
    excerptEl.textContent = member.excerpt || '';
    row.append(
      createStatusDot(doc, member.status, {
        interactiveKind: member.interactiveKind,
        unread: member.unread,
        staleDone: member.staleDone,
      }),
      nameEl,
      excerptEl,
    );
    if (member.paneId) {
      const memberPerf = doc.createElement('span');
      memberPerf.className = 'seam-member-perf';
      memberPerf.dataset.perfPane = member.paneId;
      memberPerf.dataset.perfVariant = 'inline';
      memberPerf.hidden = true;
      row.append(memberPerf);
    }

    const isPrimaryAttnTarget = Boolean(
      attnTarget && (member === attnTarget || (member.key && attnTarget.key && member.key === attnTarget.key)),
    );
    if (member.needsAttention && member.worker && !isPrimaryAttnTarget && (member.matchedGate || !memberIsQuestion)) {
      const choiceLabel = member.matchedGate ? String(member.matchedGate.options?.[0] || '确认') : '允许';
      const actBtn = doc.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'am-btn is-primary';
      actBtn.textContent = choiceLabel;
      actBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (member.matchedGate) onTeamAction?.('resolve-gate', { gate: member.matchedGate, choice: choiceLabel });
        else onTeamAction?.('approve', { worker: member.worker, allow: true });
      });
      row.append(actBtn);
    }
    if (!groupModel.isImplicit && onClosePane && member.kind === 'pane' && member.paneId) {
      const closeBtn = createStageAction(
        doc,
        'close',
        '关闭窗格',
        STAGE_ACTION_ICONS.close,
        () => onClosePane(member.paneId),
        ' is-close seam-member-close',
      );
      closeBtn.dataset.paneId = member.paneId;
      row.append(closeBtn);
    }
    membersBox.append(row);
    if (
      ACTIVE_CHILD_STAGE_STATUSES.has(member.status)
      && ((Array.isArray(member.subagents) && member.subagents.length > 0)
        || (Array.isArray(member.backgroundCommands) && member.backgroundCommands.length > 0))
    ) {
      const memberChildStrip = createStageChildStrip(doc, doc.defaultView, member, 2, { anchorCard: card });
      if (memberChildStrip) {
        memberChildStrip.classList.add('is-group-member-children');
        if (member.isSubagent && !member.unparented) {
          memberChildStrip.classList.add('is-subagent-children');
        }
        membersBox.append(memberChildStrip);
      }
    }
  }
  if (groupModel.overflowCount > 0) {
    const more = doc.createElement('div');
    more.className = 'seam-group-member-more';
    more.textContent = '+' + groupModel.overflowCount;
    membersBox.append(more);
  }
  card.append(membersBox);

  if (groupModel.hasNeedsYou && attnTarget) {
    appendGroupAttentionActions(doc, card, groupModel, attnTarget, {
      onTeamAction,
      onSelectGroup,
      onSelectGroupMember,
      onSelect,
      anchorCard: card,
    });
  }

  bindGroupCardSelection(card, groupModel, { onSelectGroup, onSelect, onSplitIn: isActive ? null : onSplitIn });
  const realPaneIds = collectRealGroupPaneIds(groupModel, stageGroup, paneIds);
  const dragPrimaryPaneId = (groupModel.primaryPaneId && realPaneIds.includes(groupModel.primaryPaneId))
    ? groupModel.primaryPaneId
    : (realPaneIds[0] || '');
  if (enableDrag && dragPrimaryPaneId) {
    const isMultiPaneGroup = !groupModel.isImplicit && realPaneIds.length >= 2;
    const serializedGroup = isMultiPaneGroup && stageGroup ? serializeStageGroup(stageGroup) : null;
    const resolvedGroupId = isMultiPaneGroup ? (dragGroupId ?? groupModel.groupId ?? null) : null;
    const effectiveSplitIn = groupModel.isImplicit && !isActive ? onSplitIn : null;
    enablePaneDrag(card, dragPrimaryPaneId, {
      getPayload: () => {
        const base = typeof getDragPayload === 'function' ? getDragPayload() : getDragPayload;
        return {
          ...(base || {}),
          paneId: dragPrimaryPaneId,
          paneIds: realPaneIds,
          groupId: resolvedGroupId,
          stageGroup: serializedGroup,
        };
      },
      onMicroClick: (p) => {
        if (p.memberRow && p.memberRow.isConnected) {
          p.memberRow.click();
          return;
        }
        if (effectiveSplitIn && p.altKey) effectiveSplitIn(dragPrimaryPaneId, 'right');
        else if (effectiveSplitIn && p.shiftKey) effectiveSplitIn(dragPrimaryPaneId, 'bottom');
        else if (typeof onSelectGroup === 'function') onSelectGroup(groupModel.groupId);
        else onSelect?.(dragPrimaryPaneId);
      },
    });
  }
  wrap.append(card);
  return wrap;
}

function resolveWingItems(options, team) {
  if (Array.isArray(options.wingItems)) return options.wingItems;
  return dedupeBackgroundEntriesForTeam(options.bgEntries || [], team.workers).map((entry) => ({
    kind: 'pane',
    orderKey: 'pane:' + entry.paneId,
    minIndex: entry.meta?.index ?? 0,
    entry,
    cardModel: options.getCardModel?.(entry),
  }));
}

const wingCardCache = new WeakMap();
const wingAddSlotCache = new WeakMap();

function syncChildrenInPlace(container, desired) {
  const desiredSet = new Set(desired);
  for (const child of [...container.children]) {
    if (!desiredSet.has(child)) child.remove();
  }
  let cursor = container.firstElementChild;
  for (const want of desired) {
    if (cursor === want) {
      cursor = cursor.nextElementSibling;
    } else {
      container.insertBefore(want, cursor);
    }
  }
}

function buildWingCardSignature(entry, { model, status, isActive, enableDrag, hasOpenUrl, hasSplitIn, hasClosePane }) {
  const normStatus = normalizeStageStatus(status);
  const telemetryAt = model.updatedAt || model.startedAt;
  const showTime = Boolean(telemetryAt && TIMED_STAGE_STATUSES.has(normStatus));
  const subSig = Array.isArray(model.subagents)
    ? model.subagents.map((s) => (typeof s === 'string'
      ? s
      : [
        s?.id || s?.agentId || '',
        s?.name || '',
        s?.role || '',
        s?.label || '',
        s?.agentType || '',
        s?.status || s?.state || '',
        s?.toolDetail || '',
        s?.prompt || '',
        s?.lastMessage || '',
        s?.task || '',
        s?.toolName || '',
        s?.startedAt || 0,
      ]))
    : [];
  const bgSig = Array.isArray(model.backgroundCommands)
    ? model.backgroundCommands.map((b) => (typeof b === 'string'
      ? b
      : [b?.id || '', b?.label || b?.name || b?.command || '', b?.status || '', b?.startedAt || 0, b?.durationMs || 0, b?.expiresAt || 0]))
    : [];
  const needsYouTimestamps = normStatus === 'needs_you'
    ? [model.updatedAt || 0, model.stateStartedAt || 0, model.agentType || '', model.toolName || '', model.asyncAttention ? 1 : 0]
    : null;
  return JSON.stringify([
    entry.paneId || '',
    model.serverId || '',
    model.agentType || '',
    normStatus || '',
    model.interactiveKind || '',
    model.interactivePrompt || '',
    needsYouTimestamps,
    isActive ? 1 : 0,
    enableDrag ? 1 : 0,
    hasOpenUrl ? 1 : 0,
    hasSplitIn ? 1 : 0,
    hasClosePane ? 1 : 0,
    model.compact ? 1 : 0,
    model.unread ? 1 : 0,
    model.staleDone ? 1 : 0,
    model.index ?? 0,
    model.title || '',
    model.iconSvg || '',
    model.openUrl || '',
    model.metaItems || [],
    subSig,
    bgSig,
    Number.isFinite(model.progress) ? model.progress : null,
    model.contextLevel || '',
    model.contextLevel ? Math.round(model.contextPct) : null,
    model.actionVerb || '',
    model.primaryText || '',
    model.primaryTone || '',
    showTime ? stageRelativeTime(telemetryAt) : '',
  ]);
}

function buildWingItemNodes(container, items, options) {
  const { doc, getStatus, getCardModel, onSelect, onSelectGroup, onSelectGroupMember, onDissolveGroup, onSplitIn, onOpenUrl, onClosePane, onDropOnStage, onTeamAction, dragContext = null } = options;
  const canDrag = dragContext ? (dragContext.canMovePane !== false) : Boolean(onDropOnStage);
  let cache = wingCardCache.get(container);
  if (!cache) {
    cache = new Map();
    wingCardCache.set(container, cache);
  }
  const usedKeys = new Set();
  const nodes = [];
  items.forEach((item) => {
    const isActive = Boolean(item.isActive);
    if (item.kind === 'group' && item.groupModel) {
      nodes.push(createGroupWingCard(doc, item.groupModel, {
        onSelect,
        onSelectGroup,
        onSelectGroupMember,
        onDissolveGroup: item.canDissolveActive === false ? null : onDissolveGroup,
        onSplitIn,
        onClosePane,
        onTeamAction,
        enableDrag: canDrag,
        isActive,
        activePaneId: item.activePaneId || null,
        stageGroup: item.stageGroup || null,
        paneIds: item.paneIds || null,
        dragGroupId: item.dragGroupId !== undefined ? item.dragGroupId : item.groupModel.groupId,
        getDragPayload: () => dragContext,
      }));
      return;
    }
    const entry = item.entry || item;
    const rawStatus = getStatus?.(entry);
    const cardModel = item.cardModel || getCardModel?.(entry);
    const model = cardModel || buildPaneCardModel(entry, { status: rawStatus });
    const status = rawStatus ?? model.status;
    const enableDrag = canDrag;
    const key = entry.paneId ? `pane:${entry.paneId}` : null;
    const sig = key && !usedKeys.has(key)
      ? buildWingCardSignature(entry, {
        model,
        status,
        isActive,
        enableDrag,
        hasOpenUrl: Boolean(onOpenUrl),
        hasSplitIn: Boolean(onSplitIn),
        hasClosePane: Boolean(onClosePane),
      })
      : null;
    const cached = sig ? cache.get(key) : null;
    if (cached && cached.sig === sig && cached.el.ownerDocument === doc) {
      cached.handlers.onSelect = onSelect;
      cached.handlers.onSplitIn = onSplitIn;
      cached.handlers.onOpenUrl = onOpenUrl;
      cached.handlers.onClosePane = onClosePane;
      cached.handlers.dragContext = dragContext;
      usedKeys.add(key);
      nodes.push(cached.el);
      return;
    }
    const handlers = { onSelect, onSplitIn, onOpenUrl, onClosePane, dragContext };
    const card = createWingCard(doc, entry, {
      status,
      cardModel: model,
      onSelect: onSelect ? (pid) => handlers.onSelect?.(pid) : null,
      onSplitIn: onSplitIn ? (pid, dir) => handlers.onSplitIn?.(pid, dir) : null,
      onOpenUrl: onOpenUrl ? (url) => handlers.onOpenUrl?.(url) : null,
      onClosePane: onClosePane ? (pid) => handlers.onClosePane?.(pid) : null,
      enableDrag,
      isActive,
      getDragPayload: () => handlers.dragContext,
    });
    if (sig) {
      cache.set(key, { el: card, sig, handlers });
      usedKeys.add(key);
    }
    nodes.push(card);
  });
  for (const key of [...cache.keys()]) {
    if (!usedKeys.has(key)) cache.delete(key);
  }
  return nodes;
}

function renderWingItems(container, items, options) {
  const nodes = buildWingItemNodes(container, items, options);
  syncChildrenInPlace(container, nodes);
}

function appendWingContents(wing, items, { workers, gates, onTeamAction }, options) {
  const { doc, activeEntry, onAddPane } = options;
  if (!workers.length) {
    const nodes = buildWingItemNodes(wing, items, { ...options, onTeamAction });
    if (onAddPane) {
      let cachedAdd = wingAddSlotCache.get(wing);
      if (!cachedAdd || cachedAdd.el.ownerDocument !== doc) {
        const handlers = { onAddPane };
        cachedAdd = {
          el: createAddPaneButton(doc, 'seam-wing-add-slot', 'standalone', (detail) => handlers.onAddPane?.(detail)),
          handlers,
        };
        wingAddSlotCache.set(wing, cachedAdd);
      } else {
        cachedAdd.handlers.onAddPane = onAddPane;
      }
      nodes.push(cachedAdd.el);
    } else {
      wingAddSlotCache.delete(wing);
    }
    syncChildrenInPlace(wing, nodes);
    return;
  }
  wingCardCache.delete(wing);
  wingAddSlotCache.delete(wing);
  wing.replaceChildren();
  const teamGroup = doc.createElement('div');
  teamGroup.className = 'seam-wing-group is-team-group';
  workers.forEach((worker) => teamGroup.append(createTeamWingCard(doc, worker, {
    gates, onTeamAction, targetPaneId: activeEntry.paneId,
  })));
  wing.append(teamGroup);

  let paneGroup = wing;
  if (items.length) {
    const rule = doc.createElement('div');
    rule.className = 'seam-wing-gap-rule';
    rule.setAttribute('aria-hidden', 'true');
    paneGroup = doc.createElement('div');
    paneGroup.className = 'seam-wing-group is-pane-group';
    wing.append(rule, paneGroup);
    renderWingItems(paneGroup, items, { ...options, onTeamAction });
  }
  if (onAddPane) paneGroup.append(createAddPaneButton(doc, 'seam-wing-add-slot', 'standalone', onAddPane));
}

const cockpitViews = new WeakMap();
const deckViews = new WeakMap();
const ribbonViews = new WeakMap();
const workplaneDrags = new WeakMap();

export function cancelWorkplaneDrag(host) {
  const cleanup = workplaneDrags.get(host);
  if (typeof cleanup === 'function') {
    workplaneDrags.delete(host);
    cleanup();
  }
}

function mountStageContent(stage, { activeEntry, stageNode, renderStageNode }) {
  const active = activeEntry.el;
  active.dataset.flipId = 'seam-pane-' + activeEntry.paneId;
  active.dataset.flipRole = 'main';
  const content = stageNode && renderStageNode?.(stageNode);
  if (content) {
    stage.append(content);
  } else {
    active.style.flex = '1 1 auto';
    stage.append(active);
  }
}

function stageDragPayload(transfer, win = null) {
  const liveDrag = win?.__anymuxPaneDrag?.kind === 'stage-pane' && typeof win.__anymuxPaneDrag.paneId === 'string'
    ? win.__anymuxPaneDrag
    : null;
  if (transfer) {
    try {
      const data = JSON.parse(transfer.getData(STAGE_PANE_MIME) || 'null');
      if (data?.kind === 'stage-pane' && typeof data.paneId === 'string') {
        if (liveDrag && liveDrag.paneId === data.paneId) {
          return { ...liveDrag, ...data };
        }
        return data;
      }
    } catch {
      // Fall back to the plain text payload if the custom data is unreadable.
    }
    const text = transfer.getData('text/plain');
    if (text?.startsWith(STAGE_PANE_PREFIX)) {
      const paneId = text.slice(STAGE_PANE_PREFIX.length);
      if (liveDrag && liveDrag.paneId === paneId) return liveDrag;
      return { kind: 'stage-pane', paneId };
    }
  }
  return liveDrag;
}

function stageDragPaneId(transfer) {
  return stageDragPayload(transfer)?.paneId || '';
}

function isForeignStageDrag(payload, dragContext) {
  if (!payload || !dragContext) return false;
  if (payload.serverId && dragContext.serverId && payload.serverId !== dragContext.serverId) return true;
  if (payload.windowId && dragContext.windowId && payload.windowId !== dragContext.windowId) return true;
  return false;
}

function bindStageDrop(stage, view) {
  let overlay = null;
  const clear = () => {
    overlay?.remove();
    overlay = null;
  };
  const targetAt = (event) => {
    const { activeEntry, stageNode } = view.options;
    const pane = event.target.closest?.('.seam-pane[data-pane-id]');
    const target = pane && stage.contains(pane) ? pane : stage;
    const rect = target.getBoundingClientRect();
    const railHeight = target.querySelector('.seam-rail')?.getBoundingClientRect().height || 0;
    const sideRatio = stage.classList.contains('seam-cockpit-stage') && stageNode?.type !== 'split' ? 1 / 3 : 0.2;
    const zone = computeDropZone(rect, event.clientX, event.clientY, { railHeight, sideRatio });
    return { rect, railHeight, sideRatio, zone, targetPaneId: target.dataset.paneId || activeEntry.paneId };
  };
  stage.addEventListener('dragover', (event) => {
    const transfer = event.dataTransfer;
    const win = stage.ownerDocument?.defaultView;
    const dragContext = view.options.dragContext || null;
    const liveDrag = win?.__anymuxPaneDrag?.kind === 'stage-pane' ? win.__anymuxPaneDrag : null;
    const dragInfo = liveDrag || stageDragPayload(transfer, null);
    if (!view.options.onDropOnStage || !transfer ||
        (!Array.from(transfer.types || []).includes(STAGE_PANE_MIME) && !stageDragPaneId(transfer) && !liveDrag)) {
      clear();
      return;
    }
    if (isForeignStageDrag(dragInfo, dragContext)) {
      clear();
      return;
    }
    if (Array.isArray(dragInfo?.paneIds) && dragInfo.paneIds.length >= 2) {
      clear();
      return;
    }
    const { rect, railHeight, sideRatio, zone, targetPaneId } = targetAt(event);
    if (!zone || (dragInfo?.paneId && dragInfo.paneId === targetPaneId)) {
      clear();
      return;
    }
    event.preventDefault();
    transfer.dropEffect = 'move';
    if (!overlay) {
      overlay = stage.ownerDocument.createElement('div');
      overlay.className = 'seam-stage-drop-overlay';
      overlay.setAttribute('aria-hidden', 'true');
    }
    if (overlay.parentNode !== stage) stage.append(overlay);
    const stageRect = stage.getBoundingClientRect();
    overlay.dataset.zone = zone;
    overlay.style.setProperty('--seam-drop-side', (sideRatio * 100) + '%');
    Object.assign(overlay.style, {
      left: (rect.left - stageRect.left) + 'px',
      top: (rect.top - stageRect.top + railHeight) + 'px',
      width: rect.width + 'px',
      height: (rect.height - railHeight) + 'px',
    });
  });
  stage.addEventListener('dragleave', (event) => {
    if (!event.relatedTarget || !stage.contains(event.relatedTarget)) clear();
  });
  (view.layout || view.stage).addEventListener('dragend', clear);
  stage.addEventListener('drop', (event) => {
    clear();
    const { onDropOnStage, dragContext = null } = view.options;
    if (!onDropOnStage || !event.dataTransfer) return;
    const payload = stageDragPayload(event.dataTransfer, stage.ownerDocument?.defaultView);
    if (!payload || isForeignStageDrag(payload, dragContext)) return;
    if (Array.isArray(payload.paneIds) && payload.paneIds.length >= 2) return;
    const paneId = payload.paneId || '';
    const { zone, targetPaneId } = targetAt(event);
    if (!paneId || !zone || paneId === targetPaneId) return;
    event.preventDefault();
    event.stopPropagation();
    // The source pane is inserted relative to the target pane.
    onDropOnStage(paneId, targetPaneId, zone);
  });
}

function bindWingHover(wing, view) {
  wing.addEventListener('pointerenter', () => {
    view.hovered = wing;
    view.options.onHoverFreezeChange?.(true);
  });
  wing.addEventListener('pointerleave', () => {
    if (view.hovered !== wing) return;
    view.hovered = null;
    view.options.onHoverFreezeChange?.(false);
  });
}

function updateEdgeControls(view, items, team, preRead = null) {
  const { doc, edgeOpen, onSelect, onSelectGroup, getStatus, onAddPane } = view.options;
  let { zone, strip, drawer } = view;
  if (!drawer) {
    zone = doc.createElement('div');
    zone.className = 'seam-edge-hover-zone';
    strip = doc.createElement('div');
    strip.className = 'seam-edge-strip';
    strip.setAttribute('aria-label', '后台窗格');
    drawer = doc.createElement('aside');
    drawer.className = 'seam-edge-drawer' + (edgeOpen ? ' is-open' : '');
    drawer.setAttribute('aria-label', '后台窗格');
    drawer.toggleAttribute('inert', !edgeOpen);

    const win = doc.defaultView;
    let hideTimer;
    const cancelClose = () => win?.clearTimeout(hideTimer);
    const openDrawer = () => {
      cancelClose();
      drawer.classList.add('is-open');
      drawer.removeAttribute('inert');
      view.options.onEdgeOpenChange?.(true);
    };
    const closeDrawer = () => {
      cancelClose();
      hideTimer = win?.setTimeout(() => {
        if (!drawer.isConnected) return;
        drawer.classList.remove('is-open');
        drawer.setAttribute('inert', '');
        view.options.onEdgeOpenChange?.(false);
      }, 200);
    };
    zone.addEventListener('mouseenter', openDrawer);
    strip.addEventListener('mouseenter', openDrawer);
    drawer.addEventListener('mouseenter', cancelClose);
    zone.addEventListener('mouseleave', closeDrawer);
    strip.addEventListener('mouseleave', closeDrawer);
    drawer.addEventListener('mouseleave', closeDrawer);
    strip.addEventListener('focusin', openDrawer);
    bindWingHover(drawer, view);
    view.layout.append(zone, strip, drawer);
    Object.assign(view, { zone, strip, drawer, openDrawer });
  }

  const addSegment = (label, status, onClick, { isQuestion = false } = {}) => {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'seam-edge-seg ' + normalizeStageStatus(status) + (isQuestion ? ' is-question' : '');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      onClick();
    });
    strip.append(button);
    return button;
  };
  strip.replaceChildren();
  team.workers.forEach((worker) => {
    const status = findWorkerGate(worker, team.gates) ? 'needs_you' : teamWorkerStatus(doc, worker);
    const isQuestion = status === 'needs_you' && isQuestionInteractiveKind(worker?.agentStatus?.interactiveKind);
    const seg = addSegment(worker.name || worker.id, status, () => {
      view.openDrawer();
      const card = Array.from(drawer.querySelectorAll('[data-worker-id]'))
        .find((element) => element.dataset.workerId === String(worker.id));
      card?.querySelector('button')?.focus();
    }, { isQuestion });
    seg.dataset.workerId = worker.id;
    if (worker.pane_id) {
      seg.dataset.perfVariant = 'edge';
      seg.dataset.perfPane = worker.pane_id;
    }
  });
  items.forEach((item) => {
    if (item.kind === 'group' && item.groupModel) {
      const gm = item.groupModel;
      const seg = addSegment(gm.title, gm.status, () => {
        if (typeof onSelectGroup === 'function') onSelectGroup(gm.groupId);
        else if (gm.primaryPaneId) onSelect?.(gm.primaryPaneId);
      }, { isQuestion: Boolean(gm.hasQuestion) });
      seg.dataset.groupId = gm.groupId;
      if (gm.isImplicit && gm.primaryPaneId) seg.dataset.paneId = gm.primaryPaneId;
      const groupPaneIds = collectGroupMemberPaneIds(gm);
      if (groupPaneIds.length > 0) {
        seg.dataset.perfVariant = 'edge';
        seg.dataset.perfGroup = groupPaneIds.join(',');
      }
      if (item.isActive) {
        seg.classList.add('is-active');
        seg.setAttribute('aria-current', 'true');
      }
      return;
    }
    const entry = item.entry || item;
    const cardModel = item.cardModel || view.options.getCardModel?.(entry);
    const segStatus = getStatus?.(entry) || cardModel?.status || 'idle';
    const isQuestion = normalizeStageStatus(segStatus) === 'needs_you' && isQuestionInteractiveKind(cardModel?.interactiveKind);
    const seg = addSegment(paneDisplayLabel(entry), segStatus, () => onSelect?.(entry.paneId), { isQuestion });
    seg.dataset.paneId = entry.paneId;
    if (entry.paneId) {
      seg.dataset.perfVariant = 'edge';
      seg.dataset.perfPane = entry.paneId;
    }
    if (item.isActive) {
      seg.classList.add('is-active');
      seg.setAttribute('aria-current', 'true');
    }
  });
  if (onAddPane) strip.append(createAddPaneButton(doc, 'seam-edge-add', 'standalone', onAddPane));
  const preScroll = preRead?.drawerScrollTop;
  const prevDrawerScrollTop = Number.isFinite(preScroll) ? preScroll : (drawer.scrollTop || 0);
  appendWingContents(drawer, items, team, view.options);
  if (prevDrawerScrollTop > 0) drawer.scrollTop = prevDrawerScrollTop;
}

export function renderCockpitView(options) {
  const { doc, host } = options;
  cancelWorkplaneDrag(host);
  const existing = cockpitViews.get(host);
  if (existing && existing.layout.parentNode === host) {
    const skipWingFlip = Boolean(options._skipWingFlip);
    // Read scrollTop (and wing FLIP metrics when needed) before mutating stage DOM to avoid forced reflow.
    const preRead = {
      leftScrollTop: existing.leftWing ? (existing.leftWing.scrollTop || 0) : 0,
      rightScrollTop: existing.rightWing ? (existing.rightWing.scrollTop || 0) : 0,
      drawerScrollTop: existing.drawer ? (existing.drawer.scrollTop || 0) : 0,
      leftCards: (!skipWingFlip && existing.leftWing) ? captureWingCards(existing.leftWing) : null,
      rightCards: (!skipWingFlip && existing.rightWing) ? captureWingCards(existing.rightWing) : null,
    };
    existing.options = { ...options };
    existing.stage.replaceChildren();
    mountStageContent(existing.stage, options);
    refreshWingContainer(host, { _skipWingFlip: skipWingFlip, _preRead: preRead });
    return;
  }
  const layout = doc.createElement('div');
  const stage = doc.createElement('div');
  stage.className = 'seam-cockpit-stage';
  mountStageContent(stage, options);

  const view = { layout, stage, options: { ...options } };
  bindStageDrop(stage, view);
  layout.append(stage);
  host.replaceChildren(layout);
  cockpitViews.set(host, view);
  refreshWingContainer(host, { _skipWingFlip: Boolean(options._skipWingFlip) });
}

function captureWingCards(wing) {
  const order = [];
  const positions = new Map();
  wing?.querySelectorAll?.('[data-flip-id][data-flip-role="wing"]').forEach((el) => {
    const flipId = el.dataset.flipId;
    if (!flipId) return;
    order.push(flipId);
    const offsetTop = Number(el.offsetTop);
    const style = wing.ownerDocument?.defaultView?.getComputedStyle?.(el);
    positions.set(flipId, {
      offsetTop: Number.isFinite(offsetTop) ? offsetTop : 0,
      transform: style?.transform && style.transform !== 'none' ? style.transform : '',
      transformOrigin: style?.transformOrigin || 'center center',
    });
  });
  return { order, positions };
}

function animateWingCards({ wing, before, hadWing, hovered }, opts = {}) {
  const win = wing?.ownerDocument?.defaultView;
  if (!wing || opts._skipWingFlip || hovered
      || win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
  const cards = [...wing.querySelectorAll('[data-flip-id][data-flip-role="wing"]')];
  if (!hadWing) {
    // Pass 1 (read-only): batch computed style reads before launching WAAPI animations.
    const targets = [];
    for (const el of cards.slice(0, 6)) {
      if (typeof el.animate !== 'function') continue;
      const style = win?.getComputedStyle?.(el);
      const baseT = style?.transform && style.transform !== 'none' ? style.transform : '';
      targets.push({ el, suffix: baseT ? ' ' + baseT : '', endT: baseT || 'none', origin: style?.transformOrigin || 'center center' });
    }
    // Pass 2 (write-only): launch staggered entrance animations without interleaved reflows.
    targets.forEach(({ el, suffix, endT, origin }, index) => {
      el.animate([
        { opacity: 0, transform: `translateY(6px)${suffix}`, transformOrigin: origin },
        { opacity: 1, transform: endT, transformOrigin: origin },
      ], { duration: 180, delay: index * 18, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    });
    return;
  }
  const prevOrder = before?.order || [];
  const nextOrder = cards.map((el) => el.dataset.flipId).filter(Boolean);
  if (nextOrder.length === prevOrder.length && nextOrder.every((id, idx) => id === prevOrder[idx])) {
    return;
  }
  const positions = before?.positions;
  if (!positions || !positions.size) return;
  // Pass 1 (read-only): measure layout offsetTop and computed transform for reordered cards.
  const moves = [];
  for (const el of cards) {
    const prior = positions.get(el.dataset.flipId);
    if (!prior || typeof el.animate !== 'function') continue;
    const nextTop = Number(el.offsetTop);
    const delta = prior.offsetTop - nextTop;
    if (!Number.isFinite(delta) || Math.abs(delta) < 2 || Math.abs(delta) > 480) continue;
    const style = win?.getComputedStyle?.(el);
    const baseT = style?.transform && style.transform !== 'none' ? style.transform : '';
    moves.push({
      el,
      delta,
      suffix: baseT ? ' ' + baseT : '',
      endT: baseT || 'none',
      origin: style?.transformOrigin || prior.transformOrigin,
    });
  }
  // Pass 2 (write-only): launch Y-axis FLIP animations.
  for (const { el, delta, suffix, endT, origin } of moves) {
    el.animate([
      { transform: `translateY(${delta.toFixed(1)}px)${suffix}`, transformOrigin: origin },
      { transform: endT, transformOrigin: origin },
    ], { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  }
}

export function refreshWingContainer(host, opts = {}) {
  const view = cockpitViews.get(host);
  if (!view || view.layout.parentNode !== host) return false;
  const { layout, stage } = view;
  const focusedWing = captureWingFocus(view);
  const { _skipWingFlip = false, _preRead = null, ...persistOpts } = opts;
  Object.assign(view.options, persistOpts);
  const animOpts = { _skipWingFlip: Boolean(_skipWingFlip) };
  const { doc, cockpitLayout, onAddPane } = view.options;
  const team = resolveCardTeam(view.options);
  const items = resolveWingItems(view.options, team);
  const hasCards = items.length + team.workers.length > 0;
  const edge = cockpitLayout === 'edge' && (hasCards || Boolean(onAddPane));
  const both = cockpitLayout === 'both' && items.length > 0 && items.length + team.workers.length >= 2;
  const preRead = _preRead || {
    leftScrollTop: (both && view.leftWing) ? (view.leftWing.scrollTop || 0) : 0,
    rightScrollTop: (!edge && hasCards && view.rightWing) ? (view.rightWing.scrollTop || 0) : 0,
    drawerScrollTop: (edge && view.drawer) ? (view.drawer.scrollTop || 0) : 0,
    leftCards: (both && !_skipWingFlip && view.leftWing) ? captureWingCards(view.leftWing) : null,
    rightCards: (!edge && hasCards && !_skipWingFlip && view.rightWing) ? captureWingCards(view.rightWing) : null,
  };
  const nextLayoutClass = edge ? 'seam-edge-stage' : 'seam-cockpit-layout' + (cockpitLayout === 'left' ? ' wing-left' : '');
  if (layout.className !== nextLayoutClass) layout.className = nextLayoutClass;

  const remove = (key) => {
    const element = view[key];
    if (!element) return;
    if (view.hovered === element) {
      view.hovered = null;
      view.options.onHoverFreezeChange?.(false);
    }
    element.remove();
    view[key] = null;
  };
  if (!edge) ['zone', 'strip', 'drawer'].forEach(remove);
  if (!both) remove('leftWing');
  if (edge || !hasCards) remove('rightWing');
  if (hasCards || edge || !onAddPane) remove('addRail');
  if (edge) {
    updateEdgeControls(view, items, team, preRead);
    if (Object.hasOwn(opts, 'edgeOpen')) {
      view.drawer.classList.toggle('is-open', Boolean(opts.edgeOpen));
      view.drawer.toggleAttribute('inert', !opts.edgeOpen);
    }
    restoreWingFocus(view, focusedWing);
    doc.defaultView?.PerfTelemetry?.schedulePatch?.(host);
    return true;
  }
  if (!hasCards) {
    if (onAddPane && !view.addRail) {
      view.addRail = createAddPaneButton(doc, 'seam-wing-add-rail', 'standalone', (detail) => view.options.onAddPane?.(detail));
      layout.append(view.addRail);
    }
    restoreWingFocus(view, focusedWing);
    doc.defaultView?.PerfTelemetry?.schedulePatch?.(host);
    return true;
  }

  const getWing = (key, classNames, before) => {
    const hadWing = Boolean(view[key]);
    if (!view[key]) {
      const wing = doc.createElement('aside');
      wing.setAttribute('aria-label', '后台窗格');
      bindWingHover(wing, view);
      layout.insertBefore(wing, before);
      view[key] = wing;
    }
    const wing = view[key];
    const isLeft = key === 'leftWing';
    const prevScrollTop = hadWing ? (isLeft ? preRead.leftScrollTop : preRead.rightScrollTop) : 0;
    const previousCards = (hadWing && !_skipWingFlip) ? (isLeft ? preRead.leftCards : preRead.rightCards) : null;
    const nextClass = 'seam-cockpit-wing' + classNames;
    if (wing.className !== nextClass) wing.className = nextClass;
    return { wing, before: previousCards, hadWing, prevScrollTop };
  };
  const leftCount = both ? Math.ceil(items.length / 2) : 0;
  if (both) {
    const left = getWing('leftWing', ' is-compact wing-side-left', stage);
    renderWingItems(left.wing, items.slice(0, leftCount), { ...view.options, onTeamAction: team.onTeamAction });
    if (left.prevScrollTop > 0) left.wing.scrollTop = left.prevScrollTop;
    animateWingCards({ ...left, hovered: Boolean(view.hovered) }, animOpts);
  }
  const right = getWing('rightWing', both ? ' is-compact' : '', null);
  appendWingContents(right.wing, items.slice(leftCount), team, view.options);
  if (right.prevScrollTop > 0) right.wing.scrollTop = right.prevScrollTop;
  animateWingCards({ ...right, hovered: Boolean(view.hovered) }, animOpts);
  restoreWingFocus(view, focusedWing);
  doc.defaultView?.PerfTelemetry?.schedulePatch?.(host);
  return true;
}

export function renderDeckView(options) {
  const { doc, host } = options;
  cancelWorkplaneDrag(host);
  const existing = deckViews.get(host);
  if (existing && existing.stage.parentNode === host) {
    existing.options = { ...options };
    existing.front.replaceChildren();
    mountStageContent(existing.front, options);
    refreshDeckBackCards(host);
    return;
  }
  const stage = doc.createElement('div');
  stage.className = 'seam-deck-stage';
  const front = doc.createElement('div');
  front.className = 'seam-deck-front';
  mountStageContent(front, options);
  const view = { stage, front, options: { ...options } };
  bindStageDrop(front, view);
  const isBackCard = (target) => Boolean(target?.closest?.('.seam-deck-back'));
  stage.addEventListener('pointerover', (event) => {
    if (isBackCard(event.target) && !isBackCard(event.relatedTarget)) {
      view.hovered = true;
      view.options.onHoverFreezeChange?.(true);
    }
  });
  stage.addEventListener('pointerout', (event) => {
    if (isBackCard(event.target) && !isBackCard(event.relatedTarget)) {
      view.hovered = false;
      view.options.onHoverFreezeChange?.(false);
    }
  });
  stage.append(front);
  host.replaceChildren(stage);
  deckViews.set(host, view);
  refreshDeckBackCards(host);
}

export function refreshDeckBackCards(host, opts = {}) {
  const view = deckViews.get(host);
  if (!view || view.stage.parentNode !== host) return false;
  const { stage, front } = view;
  const focusedAdd = getFocusedAddButton(stage);
  Object.assign(view.options, opts);
  const {
    doc,
    activeEntry,
    bgEntries,
    viewportWidth,
    getStatus,
    getCardModel,
    onSelect,
    onSelectGroup,
    onDissolveGroup,
    onAddPane,
    onSplitIn,
    onOpenUrl,
    onClosePane,
    onDropOnStage,
    dragContext = null,
  } = view.options;
  const canDrag = dragContext ? (dragContext.canMovePane !== false) : Boolean(onDropOnStage);
  const team = resolveCardTeam(view.options);
  const paneEntries = new Map((bgEntries || []).map((entry) => [entry.paneId, entry]));
  const items = resolveWingItems(view.options, team);
  const visibleBack = [
    ...team.workers.map((worker) => ({ kind: 'worker', worker, entry: paneEntries.get(worker.pane_id) })),
    ...items.map((item) => (item.kind === 'group' ? item : { kind: 'pane', entry: item.entry || item })),
  ].slice(0, 5).reverse();
  const narrow = viewportWidth > 0 && viewportWidth < 760;
  const stepY = narrow ? 34 : 38;
  const stepX = narrow ? 12 : 18;
  const capOffset = onAddPane ? 28 : 0;
  const cards = doc.createDocumentFragment();
  if (onAddPane) cards.append(createAddPaneButton(doc, 'seam-deck-add-cap', 'standalone', onAddPane));

  visibleBack.forEach((backItem, i) => {
    const depth = visibleBack.length - i;
    const card = doc.createElement('div');
    Object.assign(card.style, {
      top: (capOffset + i * stepY) + 'px',
      left: (depth * stepX) + 'px',
      right: (depth * stepX) + 'px',
      bottom: (depth * 8) + 'px',
      zIndex: String(i + 1),
    });
    card.style.setProperty('--deck-depth', String(depth));

    if (backItem.kind === 'group' && backItem.groupModel) {
      const gm = backItem.groupModel;
      const attnMember = selectGroupAttentionMember(gm);
      const groupIsQuestion = Boolean(gm.hasQuestion || (gm.status === 'needs_you' && isQuestionInteractiveKind(gm.interactiveKind)));
      const groupServerId = (gm.members || gm.visibleMembers || []).find((m) => m?.serverId)?.serverId || '';
      card.className = 'seam-deck-back is-pane-group'
        + (gm.isImplicit ? ' is-implicit-group' : '')
        + (gm.hasTeam ? ' is-team' : '')
        + (gm.hasNeedsYou ? ' is-needs-you' : '')
        + (groupIsQuestion ? ' is-question' : '')
        + (gm.status === 'done' ? (gm.hasUnreadDone ? ' is-unread' : ' is-read') : '')
        + (gm.status === 'interrupted' ? (gm.hasUnreadInterrupted ? ' is-unread' : ' is-read') : '')
        + (gm.staleDone ? ' is-stale-done' : '');
      card.dataset.groupId = gm.groupId;
      card.dataset.status = gm.status;
      if (gm.interactiveKind) card.dataset.interactiveKind = gm.interactiveKind;
      if (groupServerId) card.dataset.serverId = groupServerId;
      card.dataset.flipId = gm.isImplicit && gm.primaryPaneId
        ? ('seam-pane-' + gm.primaryPaneId)
        : ('seam-group-' + gm.groupId);
      card.dataset.flipRole = 'deck-back';
      if (gm.isImplicit && gm.primaryPaneId) {
        card.dataset.paneId = gm.primaryPaneId;
      }
      const realPaneIds = collectRealGroupPaneIds(gm, backItem.stageGroup || null, backItem.paneIds || null);
      const dragPrimaryPaneId = (gm.primaryPaneId && realPaneIds.includes(gm.primaryPaneId))
        ? gm.primaryPaneId
        : (realPaneIds[0] || '');
      if (canDrag && dragPrimaryPaneId) {
        const isMultiPaneGroup = !gm.isImplicit && realPaneIds.length >= 2;
        const serializedGroup = isMultiPaneGroup && backItem.stageGroup ? serializeStageGroup(backItem.stageGroup) : null;
        const resolvedGroupId = isMultiPaneGroup ? (backItem.dragGroupId ?? gm.groupId ?? null) : null;
        enablePaneDrag(card, dragPrimaryPaneId, {
          getPayload: () => ({
            ...(view.options.dragContext || {}),
            paneId: dragPrimaryPaneId,
            paneIds: realPaneIds,
            groupId: resolvedGroupId,
            stageGroup: serializedGroup,
          }),
          onMicroClick: (p) => {
            if (gm.isImplicit && onSplitIn && p.altKey) onSplitIn(dragPrimaryPaneId, 'right');
            else if (gm.isImplicit && onSplitIn && p.shiftKey) onSplitIn(dragPrimaryPaneId, 'bottom');
            else if (typeof onSelectGroup === 'function') onSelectGroup(gm.groupId);
            else onSelect?.(dragPrimaryPaneId);
          },
        });
      }
      card.setAttribute('aria-label', gm.title);
      bindGroupCardSelection(card, gm, { onSelectGroup, onSelect, onSplitIn: gm.isImplicit ? onSplitIn : null });

      const row = doc.createElement('div');
      row.className = 'seam-deck-spine';
      const title = doc.createElement('strong');
      title.textContent = gm.title;
      const tail = doc.createElement('span');
      tail.className = 'seam-deck-tail';
      tail.textContent = gm.spineSnippet;
      const count = doc.createElement('span');
      count.className = 'seam-group-count';
      count.textContent = String(gm.memberCount);
      row.append(createGroupMinimapSvg(doc, gm), title, tail, count);
      const groupPaneIds = collectGroupMemberPaneIds(gm);
      if (groupPaneIds.length > 0) {
        row.append(createPerfChip(doc, null, { groupIds: groupPaneIds.join(','), clickable: false }));
      }
      if (gm.canDissolve && onDissolveGroup) {
        const splits = doc.createElement('span');
        splits.className = 'seam-wing-splits';
        splits.append(createStageAction(doc, 'dissolve', '解散窗格组', STAGE_ACTION_ICONS.dissolve,
          () => onDissolveGroup(gm.groupId), ' is-dissolve'));
        row.append(splits);
      } else if (gm.isImplicit && gm.primaryPaneId && (onSplitIn || onClosePane)) {
        row.append(createSplitActions(
          doc,
          onSplitIn ? (direction) => onSplitIn(gm.primaryPaneId, direction) : null,
          null,
          onClosePane ? () => onClosePane(gm.primaryPaneId) : null,
        ));
      }

      const body = doc.createElement('div');
      body.className = 'seam-deck-body';
      if (gm.spineSnippet) {
        const text = doc.createElement('span');
        text.className = 'seam-deck-summary';
        text.textContent = gm.spineSnippet;
        body.append(text);
      }
      if (gm.hasNeedsYou && attnMember) {
        appendGroupAttentionActions(doc, body, gm, attnMember, {
          onTeamAction: team.onTeamAction,
          onSelectGroup,
          onSelect,
          anchorCard: card,
        });
      }
      card.append(row, body);
      cards.append(card);
      return;
    }

    const { entry, worker } = backItem;
    const paneId = worker?.pane_id || entry?.paneId;
    const gate = worker && findWorkerGate(worker, team.gates);
    const entryStatus = entry && getStatus?.(entry);
    const model = entry && (getCardModel?.(entry) || buildPaneCardModel(entry, { status: entryStatus }));
    const status = normalizeStageStatus(worker ? teamWorkerStatus(doc, worker) : (entryStatus ?? model.status));
    const workerMeta = worker ? resolveWorkerVisualMeta(doc.defaultView, worker, gate, status) : null;
    const needsAttention = worker ? workerMeta.needsAttention : status === 'needs_you';
    const effectiveStatus = worker ? workerMeta.effectiveStatus : status;
    const interactiveKind = effectiveStatus === 'needs_you'
      ? (worker ? workerMeta.interactiveKind : (model?.interactiveKind || ''))
      : '';
    const isQuestion = effectiveStatus === 'needs_you' && isQuestionInteractiveKind(interactiveKind);
    const label = worker ? worker.name || worker.id : model.title;
    const actionVerb = worker ? workerMeta.actionVerb : (model?.actionVerb || '');
    const summary = (worker ? workerMeta.summary : '') || model?.primaryText || '';
    const snippet = worker ? summary.replace(/\s+/g, ' ') || shortWorktreeBadge(worker.worktree_path) : model.spineSnippet;
    const backServerId = worker ? String(worker.server_id || '') : (model?.serverId || '');
    card.className = 'seam-deck-back'
      + (needsAttention ? ' is-needs-you' : '')
      + (isQuestion ? ' is-question' : '')
      + (!worker && (effectiveStatus === 'done' || effectiveStatus === 'interrupted') ? (model?.unread ? ' is-unread' : ' is-read') : '')
      + (!worker && model?.staleDone ? ' is-stale-done' : '');
    card.dataset.status = effectiveStatus;
    if (interactiveKind) card.dataset.interactiveKind = interactiveKind;
    if (backServerId) card.dataset.serverId = backServerId;
    if (worker) card.dataset.workerId = worker.id;
    if (paneId) {
      card.dataset.paneId = paneId;
      card.dataset.flipId = 'seam-pane-' + paneId;
      card.dataset.flipRole = 'deck-back';
      card.setAttribute('aria-label', label);
      bindPaneCardSelection(card, paneId, onSelect, worker ? null : onSplitIn);
      if (!worker && canDrag) {
        enablePaneDrag(card, paneId, {
          getPayload: () => view.options.dragContext,
          onMicroClick: (p) => {
            if (onSplitIn && p.altKey) onSplitIn(paneId, 'right');
            else if (onSplitIn && p.shiftKey) onSplitIn(paneId, 'bottom');
            else onSelect?.(paneId);
          },
        });
      }
    }

    const row = doc.createElement('div');
    row.className = 'seam-deck-spine';
    const title = doc.createElement('strong');
    title.textContent = model ? '#' + (model.index + 1) + ' ' + label : label;
    const tail = doc.createElement('span');
    tail.className = 'seam-deck-tail';
    tail.textContent = snippet;
    row.append(
      createStatusDot(doc, effectiveStatus, {
        interactiveKind,
        unread: worker ? Boolean(worker?.agentStatus?.unread) : Boolean(model?.unread),
        staleDone: Boolean(!worker && model?.staleDone),
      }),
      createPaneIcon(doc, worker ? (workerMeta.iconSvg || model?.iconSvg) : model?.iconSvg),
      title,
      tail,
    );
    if (paneId) {
      row.append(createPerfChip(doc, paneId));
    }
    if (model?.openUrl && onOpenUrl) {
      row.append(createStageAction(doc, 'open-url', '打开链接', STAGE_ACTION_ICONS.externalUrl,
        () => onOpenUrl(model.openUrl), ' seam-wing-url-btn'));
    }
    if (worker) {
      row.append(createTeamSplitActions(doc, worker, activeEntry.paneId, team.onTeamAction));
    } else if (paneId && (onSplitIn || onClosePane)) {
      row.append(createSplitActions(
        doc,
        onSplitIn ? (direction) => onSplitIn(paneId, direction) : null,
        null,
        onClosePane ? () => onClosePane(paneId) : null,
      ));
    }

    const body = doc.createElement('div');
    body.className = 'seam-deck-body';
    if (actionVerb) {
      const verb = doc.createElement('span');
      verb.className = 'seam-wing-verb';
      verb.textContent = actionVerb;
      body.append(verb);
    }
    if (summary) {
      const text = doc.createElement('span');
      text.className = 'seam-deck-summary';
      text.textContent = summary;
      body.append(text);
    }
    if (ACTIVE_CHILD_STAGE_STATUSES.has(effectiveStatus)) {
      const childSource = worker ? workerMeta.metaModel : model;
      const childStrip = createStageChildStrip(doc, doc.defaultView, childSource, 2, { anchorCard: card });
      if (childStrip) body.append(childStrip);
    }
    if (worker) {
      appendWorkerActions(doc, body, worker, gate, status, team.onTeamAction, { anchorCard: card });
    } else if (effectiveStatus === 'needs_you' && paneId) {
      appendPaneInteractiveActions(doc, body, {
        paneId,
        serverId: model?.serverId || '',
        interactivePrompt: model?.interactivePrompt || '',
        interactiveKind,
        agentType: model?.agentType || '',
        toolName: model?.toolName || '',
        reason: model?.primaryText || '',
        asyncAttention: Boolean(model?.asyncAttention),
        updatedAt: model?.updatedAt || 0,
        stateStartedAt: model?.stateStartedAt || 0,
        anchorCard: card,
        onJump: onSelect ? () => onSelect(paneId) : null,
      });
    }
    card.append(row, body);
    cards.append(card);
  });

  Array.from(stage.children).forEach((child) => {
    if (child.matches('.seam-deck-back, .seam-deck-add-cap')) child.remove();
  });
  if (!visibleBack.length && view.hovered) {
    view.hovered = false;
    view.options.onHoverFreezeChange?.(false);
  }
  stage.insertBefore(cards, front);
  stage.style.setProperty('--seam-deck-step', stepY + 'px');
  front.style.top = (capOffset + visibleBack.length * stepY) + 'px';
  restoreAddButtonFocus(stage, focusedAdd);
  doc.defaultView?.PerfTelemetry?.schedulePatch?.(host);
  return true;
}

export function focusRibbonPane(host, activePaneId, { smooth = true } = {}) {
  const view = ribbonViews.get(host);
  if (!view || view.wrap.parentNode !== host) return false;
  const { track, miniPanes, cols, miniItems, updatePerspective, options } = view;
  options.activePaneId = activePaneId;
  const entryMap = new Map((options.entries || []).map((e) => [e.paneId, e]));
  miniItems.forEach(({ paneId, item, dot }) => {
    item.classList.toggle('is-active', paneId === activePaneId);
    const entry = entryMap.get(paneId);
    if (entry && typeof options.getStatus === 'function') {
      const meta = options.getStatusMeta?.(entry) || {};
      updateStatusDot(dot, options.getStatus(entry), meta);
    }
  });
  const reducedMotion = Boolean(track.ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  const targetCol = cols.find((c) => c.dataset.paneId === activePaneId);
  if (targetCol && track.clientWidth > 0) {
    const targetLeft = Math.max(0, targetCol.offsetLeft - (track.clientWidth - targetCol.offsetWidth) / 2);
    if (smooth && typeof track.scrollTo === 'function') {
      track.scrollTo({ left: targetLeft, behavior: reducedMotion ? 'auto' : 'smooth' });
    } else {
      track.scrollLeft = targetLeft;
    }
  }
  const activeMini = miniPanes.querySelector('.seam-ribbon-mini-item.is-active');
  if (activeMini && miniPanes.scrollWidth > miniPanes.clientWidth) {
    const left = activeMini.getBoundingClientRect().left - miniPanes.getBoundingClientRect().left
      - (miniPanes.clientWidth - activeMini.offsetWidth) / 2;
    if (smooth && typeof miniPanes.scrollTo === 'function') {
      miniPanes.scrollTo({ left: Math.max(0, miniPanes.scrollLeft + left), behavior: reducedMotion ? 'auto' : 'smooth' });
    } else {
      miniPanes.scrollLeft += left;
    }
  }
  updatePerspective();
  return true;
}

export function focusWorkplanePane(host, activePaneId) {
  const wp = host?.querySelector?.('.seam-workplane-viewport');
  if (!wp) return false;
  wp.querySelectorAll('.seam-wp-sheet[data-pane-id]').forEach((sheet) => {
    sheet.classList.toggle('is-active', sheet.dataset.paneId === activePaneId);
  });
  return true;
}

export function renderRibbonView({ doc, host, entries, activePaneId, ribbonWidthPct, nativeMode, getStatus, getStatusMeta = null, onSelect, onAddPane }) {
  cancelWorkplaneDrag(host);
  const paneKey = entries.map((e) => e.paneId).join(',');
  const hasAdd = Boolean(onAddPane);
  const existing = ribbonViews.get(host);
  if (existing && existing.wrap.parentNode === host && existing.paneKey === paneKey
    && existing.ribbonWidthPct === ribbonWidthPct && existing.hasAdd === hasAdd
    && entries.every((e, i) => existing.cols[i]?.contains(e.el))) {
    existing.options = { doc, host, entries, activePaneId, ribbonWidthPct, nativeMode, getStatus, getStatusMeta, onSelect, onAddPane };
    focusRibbonPane(host, activePaneId, { smooth: true });
    doc.defaultView?.PerfTelemetry?.schedulePatch?.(host);
    return;
  }

  const wrap = doc.createElement('div');
  wrap.className = 'seam-ribbon-wrap';
  const track = doc.createElement('div');
  track.className = 'seam-ribbon-track';
  const cols = [];

  entries.forEach((entry) => {
    const col = doc.createElement('div');
    col.className = 'seam-ribbon-col';
    col.style.width = ribbonWidthPct + '%';
    col.dataset.paneId = entry.paneId;
    col.dataset.flipId = 'seam-pane-' + entry.paneId;
    col.dataset.flipRole = 'ribbon';
    delete entry.el.dataset.flipId;
    entry.el.style.flex = '1 1 auto';
    col.append(entry.el);
    track.append(col);
    cols.push(col);
  });

  const minimap = doc.createElement('div');
  minimap.className = 'seam-ribbon-minimap';
  const miniPanes = onAddPane ? doc.createElement('div') : minimap;
  if (onAddPane) {
    miniPanes.className = 'seam-ribbon-mini-panes';
    minimap.append(miniPanes);
  }
  const miniItems = [];
  entries.forEach((entry) => {
    const item = doc.createElement('button');
    item.type = 'button';
    item.className = 'seam-ribbon-mini-item' + (entry.paneId === activePaneId ? ' is-active' : '');
    item.dataset.paneId = entry.paneId;
    const dot = createStatusDot(doc, getStatus(entry), getStatusMeta?.(entry) || {});
    const label = doc.createElement('span');
    label.textContent = '#' + ((entry.meta?.index ?? 0) + 1) + ' ' + paneDisplayLabel(entry);
    const perf = doc.createElement('span');
    perf.className = 'seam-ribbon-mini-perf';
    perf.dataset.perfPane = entry.paneId;
    perf.dataset.perfVariant = 'inline';
    perf.dataset.perfSingle = '1';
    perf.hidden = true;
    item.append(dot, label, perf);
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      const latest = ribbonViews.get(host)?.options?.onSelect || onSelect;
      latest?.(entry.paneId);
      if (ribbonViews.get(host)?.options?.activePaneId !== entry.paneId) {
        focusRibbonPane(host, entry.paneId, { smooth: true });
      }
    });
    miniPanes.append(item);
    miniItems.push({ paneId: entry.paneId, item, dot, label });
  });
  if (onAddPane) {
    const addCol = createAddPaneButton(doc, 'seam-ribbon-col seam-ribbon-add-col', 'ribbon', onAddPane);
    cols.push(addCol);
    track.append(addCol);
    minimap.append(
      createStageSeparator(doc, 'seam-ribbon-mini-sep'),
      createAddPaneButton(doc, 'seam-ribbon-mini-item seam-ribbon-mini-add', 'ribbon', onAddPane),
    );
  }

  const updatePerspective = () => {
    const tr = track.getBoundingClientRect?.();
    if (!tr || !tr.width) return;
    const centerX = tr.left + tr.width / 2;
    const denom = Math.max(240, tr.width * 0.55);
    // Pass 1 (read-only): batch all column geometry reads into a flat array before mutating styles.
    const norms = new Array(cols.length);
    for (let i = 0; i < cols.length; i += 1) {
      const r = cols[i].getBoundingClientRect?.();
      norms[i] = r ? Math.max(-1.4, Math.min(1.4, ((r.left + r.width / 2) - centerX) / denom)) : NaN;
    }
    // Pass 2 (write-only): apply perspective transforms and opacity without forcing synchronous layouts.
    const isNative = Boolean(ribbonViews.get(host)?.options?.nativeMode ?? nativeMode);
    for (let i = 0; i < cols.length; i += 1) {
      const norm = norms[i];
      if (!Number.isFinite(norm)) continue;
      const col = cols[i];
      const absNorm = Math.abs(norm);
      if (absNorm < 0.16) {
        col.style.transform = 'none';
        col.style.opacity = '1';
      } else if (isNative) {
        col.style.transform = 'none';
        col.style.opacity = String(Math.max(0.68, 1 - absNorm * 0.2).toFixed(2));
      } else {
        col.style.transform = `rotateY(${(-norm * 13).toFixed(2)}deg) scale(${Math.max(0.88, 1 - absNorm * 0.08).toFixed(3)})`;
        col.style.opacity = String(Math.max(0.64, 1 - absNorm * 0.25).toFixed(2));
      }
    }
  };

  let scrollRaf = null;
  let scrollIdleTimer = null;
  track.addEventListener('scroll', () => {
    track.classList.add('is-scrolling');
    if (scrollIdleTimer != null) doc.defaultView?.clearTimeout?.(scrollIdleTimer);
    if (typeof doc.defaultView?.setTimeout === 'function') {
      scrollIdleTimer = doc.defaultView.setTimeout(() => {
        scrollIdleTimer = null;
        track.classList.remove('is-scrolling');
      }, 140);
    } else {
      track.classList.remove('is-scrolling');
    }
    if (scrollRaf != null) return;
    const raf = doc.defaultView?.requestAnimationFrame;
    if (typeof raf === 'function') {
      scrollRaf = raf(() => {
        scrollRaf = null;
        if (wrap.parentNode !== host) return;
        updatePerspective();
      });
    } else {
      updatePerspective();
    }
  });
  wrap.append(track, minimap);
  host.replaceChildren(wrap);
  ribbonViews.set(host, {
    wrap,
    track,
    minimap,
    miniPanes,
    cols,
    miniItems,
    paneKey,
    ribbonWidthPct,
    hasAdd,
    updatePerspective,
    options: { doc, host, entries, activePaneId, ribbonWidthPct, nativeMode, getStatus, getStatusMeta, onSelect, onAddPane },
  });
  focusRibbonPane(host, activePaneId, { smooth: false });
  doc.defaultView?.PerfTelemetry?.schedulePatch?.(host);
}

function bezierEdgeD(fromPos, toPos, toW = 300, fromW = 340, fromH = 232, toH = 164) {
  const x1 = Math.round(fromPos.x + fromW);
  const y1 = Math.round(fromPos.y + fromH / 2);
  const x2 = Math.round(toPos.x);
  const y2 = Math.round(toPos.y + toH / 2);
  const dx = Math.max(48, Math.round(Math.abs(x2 - x1) * 0.45));
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function workplanePanePosition(x, y, { panX, panY, zoom }) {
  return {
    x: Math.max(20, Math.round((x - panX) / zoom - 170)),
    y: Math.max(20, Math.round((y - panY) / zoom - 116)),
  };
}

export function computeWorkplaneCenterPos(viewport, state) {
  const pos = workplanePanePosition((viewport.clientWidth || 1000) / 2, (viewport.clientHeight || 700) / 2, state);
  const existing = [...state.positions.values()];
  for (let i = 0; i < 24 && existing.some(({ x, y }) => Math.abs(pos.x - x) < 24 && Math.abs(pos.y - y) < 24); i++) {
    pos.x += 28;
    pos.y += 28;
  }
  return pos;
}

export function renderWorkplaneView({ doc, host, entries, activePaneId, workplaneState, getStatus, getCardModel = null, gitInfo = null, ports = null, onZoomPane, onZoomChange, onReset, teamWorkers = null, pendingGates = null, onTeamAction = null, onAddPane = null, onClosePane = null }) {
  cancelWorkplaneDrag(host);
  const dockSnap = doc.defaultView?.AnymuxTeamDock?.getSnapshot?.();
  const entryPaneIds = new Set(entries.map((e) => e.paneId));
  const resolvedWorkers = (Array.isArray(teamWorkers) ? teamWorkers : (dockSnap?.workers || []))
    .filter((w) => w && !w.settled_at && w.state !== 'stopped' && w.parent_pane_id && entryPaneIds.has(w.parent_pane_id));
  const resolvedGates = Array.isArray(pendingGates) ? pendingGates : (dockSnap?.gates || []);
  const teamActionHandler = onTeamAction || ((action, payload) => doc.defaultView?.AnymuxTeamDock?.performAction?.(action, payload));

  const wp = doc.createElement('div');
  wp.className = 'seam-workplane-viewport';
  wp.dataset.stageOverview = '1';
  const canvas = doc.createElement('div');
  canvas.className = 'seam-workplane-canvas';
  const applyT = () => {
    canvas.style.transform = `translate(${workplaneState.panX}px, ${workplaneState.panY}px) scale(${workplaneState.zoom})`;
  };
  applyT();

  const edgeBindings = [];
  const updateEdges = () => {
    for (const b of edgeBindings) {
      b.path.setAttribute('d', bezierEdgeD(b.fromPos, b.toPos, 340, 340, 232, b.toHeight));
    }
  };

  let svgEl = null;
  if (resolvedWorkers.length > 0) {
    svgEl = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svgEl.setAttribute('class', 'seam-wp-edges');
    svgEl.setAttribute('width', '2200');
    svgEl.setAttribute('height', '1400');
    svgEl.setAttribute('viewBox', '0 0 2200 1400');
    svgEl.setAttribute('aria-hidden', 'true');
    canvas.append(svgEl);
  }

  const win = doc.defaultView;
  const startDrag = (target, handleMove, onEnd = null) => {
    cancelWorkplaneDrag(host);
    if (!win) return;
    const wasConnected = Boolean(target?.isConnected);
    let active = true;
    let rafId = null;
    let dirty = false;
    let flushPending = null;
    const flushFrame = () => {
      rafId = null;
      if (!active || !dirty || !isTargetAlive()) return;
      dirty = false;
      flushPending?.();
    };
    const scheduleFlush = (fn) => {
      flushPending = fn;
      dirty = true;
      if (typeof win.requestAnimationFrame !== 'function') {
        flushFrame();
        return;
      }
      if (rafId === null) rafId = win.requestAnimationFrame(flushFrame);
    };
    const isTargetAlive = () => (
      wp.parentNode === host
      && (!target || (wp.contains(target) && (!wasConnected || target.isConnected)))
    );
    const cleanup = () => {
      if (!active) return;
      active = false;
      if (rafId !== null && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafId);
      }
      rafId = null;
      dirty = false;
      win.removeEventListener?.('mousemove', onMove);
      win.removeEventListener?.('mouseup', cleanup);
      win.removeEventListener?.('pointerup', cleanup);
      win.removeEventListener?.('pointercancel', cleanup);
      win.removeEventListener?.('blur', cleanup);
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
      if (workplaneDrags.get(host) === cleanup) {
        workplaneDrags.delete(host);
      }
      onEnd?.();
      doc.body?.classList?.remove('is-workplane-dragging');
      doc.defaultView?.PerfTelemetry?.schedulePatch?.(host);
    };
    const onVisibilityChange = () => {
      if (doc.hidden) cleanup();
    };
    const onMove = (ev) => {
      if (!active) return;
      if (!isTargetAlive()) {
        cleanup();
        return;
      }
      handleMove(ev, scheduleFlush);
    };
    workplaneDrags.set(host, cleanup);
    doc.body?.classList?.add('is-workplane-dragging');
    win.addEventListener?.('mousemove', onMove);
    win.addEventListener?.('mouseup', cleanup);
    win.addEventListener?.('pointerup', cleanup);
    win.addEventListener?.('pointercancel', cleanup);
    win.addEventListener?.('blur', cleanup);
    doc.addEventListener?.('visibilitychange', onVisibilityChange);
  };
  entries.forEach((entry, i) => {
    if (!workplaneState.positions.has(entry.paneId)) {
      workplaneState.positions.set(entry.paneId, { x: 56 + (i % 3) * 380, y: 52 + Math.floor(i / 3) * 276 });
    }
    const pos = workplaneState.positions.get(entry.paneId);
    const status = normalizeStageStatus(getStatus(entry));
    const paneGitInfo = typeof gitInfo === 'function' ? gitInfo(entry.paneId) : gitInfo;
    const model = getCardModel?.(entry) || buildPaneCardModel(entry, { status, gitInfo: paneGitInfo, ports });
    const interactiveKind = status === 'needs_you' ? (model.interactiveKind || '') : '';
    const isQuestion = status === 'needs_you' && isQuestionInteractiveKind(interactiveKind);
    const sheet = doc.createElement('div');
    sheet.className = 'seam-wp-sheet' + (entry.paneId === activePaneId ? ' is-active' : '')
      + (status === 'needs_you' ? ' is-needs-you' : '')
      + (isQuestion ? ' is-question' : '')
      + ((status === 'done' || status === 'interrupted') ? (model.unread ? ' is-unread' : ' is-read') : '')
      + (model.staleDone ? ' is-stale-done' : '');
    sheet.dataset.paneId = entry.paneId;
    if (model.serverId) sheet.dataset.serverId = model.serverId;
    sheet.dataset.status = status;
    if (interactiveKind) sheet.dataset.interactiveKind = interactiveKind;
    sheet.dataset.flipId = 'seam-pane-' + entry.paneId;
    sheet.dataset.flipRole = 'sheet';
    sheet.setAttribute('role', 'button');
    sheet.tabIndex = 0;
    sheet.setAttribute('aria-label', '#' + ((entry.meta?.index ?? i) + 1) + ' ' + paneDisplayLabel(entry));
    sheet.style.left = pos.x + 'px';
    sheet.style.top = pos.y + 'px';

    const head = doc.createElement('div');
    head.className = 'seam-wp-head';
    const dot = createStatusDot(doc, status, { interactiveKind, unread: model.unread, staleDone: model.staleDone });
    const title = doc.createElement('strong');
    title.textContent = '#' + ((entry.meta?.index ?? i) + 1) + ' ' + paneDisplayLabel(entry);
    const focusBtn = doc.createElement('button');
    focusBtn.type = 'button';
    focusBtn.className = 'pane-btn seam-wp-focus';
    focusBtn.title = '聚焦';
    focusBtn.setAttribute('aria-label', '聚焦 ' + paneDisplayLabel(entry));
    focusBtn.innerHTML = '<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/></svg>';
    focusBtn.addEventListener('click', (e) => { e.stopPropagation(); onZoomPane(entry.paneId); });
    head.append(dot, title, focusBtn);
    if (onClosePane) {
      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'pane-btn seam-wp-close is-close';
      closeBtn.dataset.wingAction = 'close';
      closeBtn.title = '关闭窗格';
      closeBtn.setAttribute('aria-label', '关闭 ' + paneDisplayLabel(entry));
      closeBtn.innerHTML = '<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
      closeBtn.addEventListener('click', (e) => { e.stopPropagation(); onClosePane(entry.paneId); });
      head.append(closeBtn);
    }

    const tail = doc.createElement('div');
    tail.className = 'seam-wp-tail';
    if (model.actionVerb) {
      const verb = doc.createElement('span');
      verb.className = 'seam-wing-verb';
      verb.textContent = model.actionVerb;
      tail.append(verb);
    }
    if (model.primaryText) {
      const text = doc.createElement('span');
      text.className = 'seam-wing-tail-text';
      text.textContent = model.primaryText;
      tail.append(text);
    }
    if (ACTIVE_CHILD_STAGE_STATUSES.has(status)) {
      const childStrip = createStageChildStrip(doc, win, model, 2, { anchorCard: sheet });
      if (childStrip) tail.append(childStrip);
    }
    if (status === 'needs_you' && entry.paneId) {
      appendPaneInteractiveActions(doc, tail, {
        paneId: entry.paneId,
        serverId: model.serverId || '',
        interactivePrompt: model.interactivePrompt || '',
        interactiveKind,
        agentType: model.agentType || '',
        toolName: model.toolName || '',
        reason: model.primaryText || '',
        asyncAttention: Boolean(model.asyncAttention),
        updatedAt: model.updatedAt || 0,
        stateStartedAt: model.stateStartedAt || 0,
        anchorCard: sheet,
        onJump: onZoomPane ? () => onZoomPane(entry.paneId) : null,
      });
    }
    const { meta } = createCardMetaRow(doc, { model, status, paneId: entry.paneId });
    tail.append(meta);

    sheet.append(head, tail);
    sheet.addEventListener('keydown', (e) => {
      if (e.target !== sheet || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      e.stopPropagation();
      onZoomPane(entry.paneId);
    });
    sheet.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      e.stopPropagation();
      onZoomPane(entry.paneId);
    });
    sheet.addEventListener('mousedown', (e) => {
      if ((e.button !== undefined && e.button !== 0) || e.target.closest('button')) return;
      e.stopPropagation();
      const sx = e.clientX, sy = e.clientY, ox = pos.x, oy = pos.y;
      startDrag(sheet, (ev, scheduleFlush) => {
        pos.x = Math.round(ox + (ev.clientX - sx) / workplaneState.zoom);
        pos.y = Math.round(oy + (ev.clientY - sy) / workplaneState.zoom);
        scheduleFlush(() => {
          sheet.style.transform = `translate3d(${pos.x - ox}px, ${pos.y - oy}px, 0)`;
          updateEdges();
        });
      }, () => {
        sheet.style.transform = '';
        sheet.style.left = pos.x + 'px';
        sheet.style.top = pos.y + 'px';
        updateEdges();
      });
    });
    canvas.append(sheet);
  });

  if (resolvedWorkers.length > 0 && svgEl) {
    const workersByParent = new Map();
    resolvedWorkers.forEach((w) => {
      const list = workersByParent.get(w.parent_pane_id) || [];
      list.push(w);
      workersByParent.set(w.parent_pane_id, list);
    });

    workersByParent.forEach((list, parentPaneId) => {
      const parentPos = workplaneState.positions.get(parentPaneId);
      if (!parentPos) return;
      list.forEach((w, idx) => {
        const key = 'worker:' + w.id;
        let toPos = w.pane_id && entryPaneIds.has(w.pane_id) ? workplaneState.positions.get(w.pane_id) : null;
        let toHeight = 232;

        if (!toPos) {
          toHeight = 164;
          if (!workplaneState.positions.has(key)) {
            workplaneState.positions.set(key, { x: parentPos.x + 410, y: parentPos.y + idx * 186 });
          }
          toPos = workplaneState.positions.get(key);

          const st = teamWorkerStatus(doc, w);
          const matchedGate = findWorkerGate(w, resolvedGates);
          const {
            needsAttention,
            effectiveStatus,
            interactiveKind: workerInteractiveKind,
            isQuestion: workerIsQuestion,
            actionVerb: workerVerb,
            summary: workerSummaryText,
            iconSvg: workerIconSvg,
            metaModel: workerMetaModel,
          } = resolveWorkerVisualMeta(win, w, matchedGate, st);

          const wSheet = doc.createElement('div');
          wSheet.className = 'seam-wp-sheet is-team-worker'
            + (needsAttention ? ' is-needs-you' : '')
            + (workerIsQuestion ? ' is-question' : '');
          wSheet.dataset.workerId = w.id;
          if (w.pane_id) wSheet.dataset.paneId = w.pane_id;
          if (w.server_id) wSheet.dataset.serverId = w.server_id;
          wSheet.dataset.status = effectiveStatus;
          if (workerInteractiveKind) wSheet.dataset.interactiveKind = workerInteractiveKind;
          wSheet.tabIndex = 0;
          wSheet.setAttribute('aria-label', (w.name || w.id) + ' · ' + shortWorktreeBadge(w.worktree_path));
          wSheet.style.left = toPos.x + 'px';
          wSheet.style.top = toPos.y + 'px';

          const wHead = doc.createElement('div');
          wHead.className = 'seam-wp-head';
          const wDot = createStatusDot(doc, effectiveStatus, {
            interactiveKind: workerInteractiveKind,
            unread: Boolean(w?.agentStatus?.unread),
          });
          const wTitle = doc.createElement('strong');
          wTitle.textContent = (w.name || w.id) + ' · ' + shortWorktreeBadge(w.worktree_path);
          wHead.append(wDot, createPaneIcon(doc, workerIconSvg), wTitle);

          const wTail = doc.createElement('div');
          wTail.className = 'seam-wp-tail';
          if (workerVerb) {
            const verb = doc.createElement('span');
            verb.className = 'seam-wing-verb';
            verb.textContent = workerVerb;
            wTail.append(verb);
          }
          if (workerSummaryText) {
            const text = doc.createElement('span');
            text.className = 'seam-wing-tail-text';
            text.textContent = workerSummaryText;
            wTail.append(text);
          }
          if (ACTIVE_CHILD_STAGE_STATUSES.has(effectiveStatus)) {
            const childStrip = createStageChildStrip(doc, win, workerMetaModel, 2, { anchorCard: wSheet });
            if (childStrip) wTail.append(childStrip);
          }
          appendWorkerActions(doc, wTail, w, matchedGate, st, teamActionHandler, { anchorCard: wSheet });
          const { meta: wMeta, hasMetaOther: wHasMetaOther } = createCardMetaRow(doc, {
            model: workerMetaModel,
            status: effectiveStatus,
            paneId: w.pane_id || '',
          });
          if (w.pane_id || wHasMetaOther) {
            wTail.append(wMeta);
          }

          wSheet.append(wHead, wTail);

          wSheet.addEventListener('mousedown', (e) => {
            if ((e.button !== undefined && e.button !== 0) || e.target.closest('button')) return;
            e.stopPropagation();
            const sx = e.clientX, sy = e.clientY, ox = toPos.x, oy = toPos.y;
            startDrag(wSheet, (ev, scheduleFlush) => {
              toPos.x = Math.round(ox + (ev.clientX - sx) / workplaneState.zoom);
              toPos.y = Math.round(oy + (ev.clientY - sy) / workplaneState.zoom);
              scheduleFlush(() => {
                wSheet.style.transform = `translate3d(${toPos.x - ox}px, ${toPos.y - oy}px, 0)`;
                updateEdges();
              });
            }, () => {
              wSheet.style.transform = '';
              wSheet.style.left = toPos.x + 'px';
              wSheet.style.top = toPos.y + 'px';
              updateEdges();
            });
          });

          canvas.append(wSheet);
        }

        const st = teamWorkerStatus(doc, w);
        const matchedGate = findWorkerGate(w, resolvedGates);
        const isAttention = st === 'needs_you' || Boolean(matchedGate);
        const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('class', 'seam-wp-edge ' + (isAttention ? 'is-attention' : 'is-lineage'));
        path.dataset.workerId = w.id;
        svgEl.append(path);
        edgeBindings.push({ path, fromPos: parentPos, toPos, toHeight });
      });
    });
    updateEdges();
  }

  wp.addEventListener('mousedown', (e) => {
    if ((e.button !== undefined && e.button !== 0)
      || e.target.closest('.seam-wp-sheet') || e.target.closest('.seam-wp-zoom-controls')) return;
    const sx = e.clientX, sy = e.clientY, px = workplaneState.panX, py = workplaneState.panY;
    startDrag(canvas, (ev, scheduleFlush) => {
      workplaneState.panX = px + (ev.clientX - sx);
      workplaneState.panY = py + (ev.clientY - sy);
      scheduleFlush(applyT);
    }, applyT);
  });

  const ctrls = doc.createElement('div');
  ctrls.className = 'seam-wp-zoom-controls';
  if (onAddPane) {
    ctrls.append(
      createAddPaneButton(doc, 'seam-wp-pill icon-only is-add', 'workplane', onAddPane, () => computeWorkplaneCenterPos(wp, workplaneState)),
      createStageSeparator(doc, 'seam-wp-pill-sep'),
    );
    wp.addEventListener('dblclick', (event) => {
      if (event.target.closest('.seam-wp-sheet, .seam-wp-zoom-controls')) return;
      const { left, top } = wp.getBoundingClientRect?.() || { left: 0, top: 0 };
      const pos = workplanePanePosition(event.clientX - left, event.clientY - top, workplaneState);
      onAddPane({ mode: 'workplane', pos });
    });
  }
  [0.75, 1, 1.25].forEach((z) => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'seam-wp-pill' + (workplaneState.zoom === z ? ' is-active' : '');
    b.textContent = Math.round(z * 100) + '%';
    b.addEventListener('click', (e) => { e.stopPropagation(); onZoomChange(z); });
    ctrls.append(b);
  });
  const resetBtn = doc.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'seam-wp-pill icon-only';
  resetBtn.title = '重置视角';
  resetBtn.setAttribute('aria-label', '重置视角');
  resetBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>';
  resetBtn.addEventListener('click', (e) => { e.stopPropagation(); onReset(); });
  ctrls.append(resetBtn);

  wp.append(canvas, ctrls);
  host.replaceChildren(wp);
  doc.defaultView?.PerfTelemetry?.schedulePatch?.(host);
}

export function createRatioBubble(doc) {
  const bubble = doc.createElement('div');
  bubble.className = 'seam-ratio-bubble';
  bubble.style.left = '0px';
  bubble.style.top = '0px';
  doc.body?.appendChild(bubble);
  const win = doc.defaultView;
  let rafId = null;
  let pendingX = 0;
  let pendingY = 0;
  const applyPos = () => {
    rafId = null;
    bubble.style.transform = `translate3d(${pendingX}px, ${pendingY}px, 0)`;
  };
  return {
    update(clientX, clientY, leftRatio) {
      const pctA = Math.max(1, Math.min(99, Math.round(leftRatio * 100)));
      bubble.textContent = pctA + '% | ' + (100 - pctA) + '%';
      pendingX = Math.round(clientX + 14);
      pendingY = Math.round(clientY - 26);
      if (typeof win?.requestAnimationFrame === 'function') {
        if (rafId === null) rafId = win.requestAnimationFrame(applyPos);
      } else {
        applyPos();
      }
    },
    remove() {
      if (rafId !== null && typeof win?.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafId);
      }
      rafId = null;
      bubble.remove();
    },
  };
}
