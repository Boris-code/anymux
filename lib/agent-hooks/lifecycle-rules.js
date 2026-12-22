// Shared lifecycle rules for lead/child status folding, background task parsing,
// Antigravity concurrent feedback/swarm tracking, and terminal keystroke intent inference.

export const AGENT_STATUS_STALE_AFTER_MS = 30 * 60 * 1000;
export const ANTIGRAVITY_PARENT_WAKE_GRACE_MS = 2_000;
export const ANTIGRAVITY_ASK_PERMISSION_DEBOUNCE_MS = 350;
export const AGENT_INTERRUPT_SETTLE_MS = 500;
export const DOUBLE_ESCAPE_WINDOW_MS = 3_000;
export const CLAUDE_OWED_WAKEUP_GRACE_MS = 2_000;

export const ANTIGRAVITY_CONVERSATION_UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function isAntigravityConversationUuid(value) {
  return typeof value === 'string' && ANTIGRAVITY_CONVERSATION_UUID_RE.test(value.trim());
}

export function isStartupDialogKind(kind) {
  return kind === 'trust' || kind === 'menu';
}

const CLAUDE_TERMINAL_BG_STATUSES = new Set([
  'idle', 'done', 'success', 'succeeded', 'complete', 'completed', 'finished',
  'failed', 'error', 'terminated', 'exited', 'aborted', 'expired', 'skipped',
  'crashed', 'killed', 'cancelled', 'canceled', 'timed_out',
]);

const CLAUDE_AMBIENT_MONITOR_PREFIXES = [
  'live updates for artifact ',
  'presence on artifact ',
];

const ANTIGRAVITY_SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'send_message',
  'manage_subagents',
  'swarm',
  'swarm_wait',
  'post_message',
  'read_board',
  'run_workflow',
]);

const QUESTION_ENTER_INPUTS = new Set(['\r', '\n', '\r\n', '\x1b[13u', '\x1b[13;1u']);
const QUESTION_DIGIT_INPUTS = new Set('123456789');

// Terminal-generated passive reports (Focus, CPR, DA, OSC, DCS) are never user keystrokes.
// eslint-disable-next-line no-control-regex
const PASSIVE_TERMINAL_REPORT_RE = /^(?:\x1b\[[IO]|\x1b\[\d+;\d+R|\x1b\[\??[\d;]*c|\x1b\][\s\S]*(?:\x07|\x1b\\)|\x1bP[\s\S]*\x1b\\)$/;

const ESCAPE_NAVIGATES_AGENTS = new Set(['claude', 'codex', 'omp', 'pi', 'prime-agent']);
const DOUBLE_ESCAPE_AGENTS = new Set(['opencode', 'opencode2', 'copilot']);

export function isTerminalLeadStatus(status) {
  return status === 'done' || status === 'failed' || status === 'interrupted';
}

/**
 * Rank surviving child work: human-waiting > live subagent (working) > background shell/cron (monitoring) > null.
 */
export function classifyChildWorkLiveness({
  hasWaitingChild = false,
  hasLiveAgent = false,
  hasLiveNonAgent = false,
} = {}) {
  if (hasWaitingChild) return 'waiting';
  if (hasLiveAgent) return 'working';
  if (hasLiveNonAgent) return 'monitoring';
  return null;
}

/**
 * Fold lead agent status with surviving child work.
 * Lead verdicts never retire surviving subagents or background shells; only child exit or session death does.
 */
export function foldLeadWithChildWork({ leadStatus = 'idle', childWorkLiveness = null } = {}) {
  if (leadStatus === 'permission') {
    return { status: 'permission', heldByChildWork: false, workingMode: '' };
  }
  if (childWorkLiveness === 'waiting') {
    return {
      status: 'permission',
      heldByChildWork: isTerminalLeadStatus(leadStatus),
      workingMode: '',
    };
  }
  if (!isTerminalLeadStatus(leadStatus)) {
    return { status: leadStatus || 'idle', heldByChildWork: false, workingMode: '' };
  }
  if (childWorkLiveness === 'working') {
    return { status: 'working', heldByChildWork: true, workingMode: '' };
  }
  if (childWorkLiveness === 'monitoring') {
    return { status: 'monitoring', heldByChildWork: true, workingMode: 'monitoring' };
  }
  return { status: leadStatus, heldByChildWork: false, workingMode: '' };
}

function isClaudeAgentTaskType(taskType) {
  return taskType === 'agent'
    || taskType === 'subagent'
    || taskType === 'teammate'
    || taskType.includes('agent');
}

function isClaudeAmbientArtifactMonitor(taskType, description) {
  return taskType === 'monitor'
    && typeof description === 'string'
    && CLAUDE_AMBIENT_MONITOR_PREFIXES.some((prefix) => description.startsWith(prefix));
}

/**
 * Parse Claude Stop/SubagentStop `background_tasks` and `session_crons` inventories.
 * Absent/malformed `background_tasks` returns `present: false` so callers retain existing rosters.
 */
export function parseClaudeBackgroundTasks(raw) {
  const empty = {
    present: false,
    runningAgentIds: [],
    endedAgentIds: [],
    teammateIds: [],
    hasRunningNonAgentTask: false,
    runningNonAgentIds: [],
    runningNonAgentCommands: [],
  };
  if (!raw || typeof raw !== 'object') return empty;
  const crons = Array.isArray(raw.session_crons) ? raw.session_crons : (Array.isArray(raw.sessionCrons) ? raw.sessionCrons : null);
  const hasActiveCrons = Boolean(crons && crons.some((c) => {
    if (!c || typeof c !== 'object') return Boolean(c);
    const st = String(c.status || '').trim().toLowerCase();
    return !st || !CLAUDE_TERMINAL_BG_STATUSES.has(st);
  }));
  const list = Array.isArray(raw.background_tasks)
    ? raw.background_tasks
    : (Array.isArray(raw.backgroundTasks) ? raw.backgroundTasks : null);

  if (!list) {
    if (hasActiveCrons) {
      return { ...empty, hasRunningNonAgentTask: true, runningNonAgentIds: ['session-cron'] };
    }
    return empty;
  }

  const runningAgentIds = [];
  const endedAgentIds = [];
  const teammateIds = [];
  const runningNonAgentIds = [];
  const runningNonAgentCommands = [];
  let hasRunningNonAgentTask = hasActiveCrons;
  if (hasActiveCrons) runningNonAgentIds.push('session-cron');

  for (const item of list) {
    if (!item || typeof item !== 'object') {
      hasRunningNonAgentTask = true;
      continue;
    }
    const taskType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
    const taskStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
    const isTerminal = taskStatus.length > 0 && CLAUDE_TERMINAL_BG_STATUSES.has(taskStatus);
    if (!taskType) {
      if (!isTerminal) hasRunningNonAgentTask = true;
      continue;
    }
    if (isClaudeAmbientArtifactMonitor(taskType, item.description)) {
      continue;
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (isClaudeAgentTaskType(taskType)) {
      if (!id) continue;
      if (taskType === 'teammate') teammateIds.push(id);
      if (isTerminal) endedAgentIds.push(id);
      else runningAgentIds.push(id);
    } else if (!isTerminal) {
      hasRunningNonAgentTask = true;
      if (id) runningNonAgentIds.push(id);
      const label = [item.command, item.description]
        .find((v) => typeof v === 'string' && v.trim().length > 0);
      if (label) runningNonAgentCommands.push(label.trim().slice(0, 120));
    }
  }

  return {
    present: true,
    runningAgentIds,
    endedAgentIds,
    teammateIds,
    hasRunningNonAgentTask,
    runningNonAgentIds,
    runningNonAgentCommands,
  };
}

export function isAntigravityFeedbackTool(toolName) {
  const norm = String(toolName || '').trim().toLowerCase();
  return norm === 'ask_question' || norm === 'ask_permission';
}

export function isAntigravitySwarmWaitTool(toolName) {
  return String(toolName || '').trim().toLowerCase() === 'swarm_wait';
}

export function isAntigravitySubagentTool(toolName) {
  return ANTIGRAVITY_SUBAGENT_TOOLS.has(String(toolName || '').trim().toLowerCase());
}

/**
 * Prefer an open `ask_question` over `ask_permission` so auto-approved permissions cannot hide a question.
 */
export function pickActiveFeedbackTool(openMap) {
  if (!openMap || openMap.size === 0) return null;
  let chosen = null;
  for (const entry of openMap.values()) {
    if (!entry) continue;
    if (String(entry.toolName || '').toLowerCase() === 'ask_question' || String(chosen?.toolName || '').toLowerCase() !== 'ask_question') {
      chosen = entry;
    }
  }
  return chosen;
}

export function isPassiveTerminalReport(data) {
  if (typeof data !== 'string' || !data) return false;
  return data.charCodeAt(0) === 0x1b && PASSIVE_TERMINAL_REPORT_RE.test(data);
}

export function isClaudePermissionApprovalInput(data) {
  return data === '1' || QUESTION_ENTER_INPUTS.has(data);
}

function readSingleSelectOptionCount(interactivePrompt) {
  if (!interactivePrompt || typeof interactivePrompt !== 'string') return null;
  try {
    const parsed = JSON.parse(interactivePrompt);
    if (!Array.isArray(parsed?.questions) || parsed.questions.length !== 1) return -1;
    const [question] = parsed.questions;
    if (!question || question.multiSelect === true || !Array.isArray(question.options)) return -1;
    const hasPreview = question.options.some((opt) => opt && typeof opt === 'object' && typeof opt.preview === 'string' && opt.preview.trim().length > 0);
    return hasPreview ? 0 : question.options.length;
  } catch {
    return -1;
  }
}

/**
 * True only when a single keystroke is enough to finish the whole interactive question prompt.
 */
export function isQuestionAnsweredSubmitInput(data, interactivePrompt) {
  if (typeof data !== 'string' || (!QUESTION_ENTER_INPUTS.has(data) && !QUESTION_DIGIT_INPUTS.has(data))) {
    return false;
  }
  const optionCount = readSingleSelectOptionCount(interactivePrompt);
  if (optionCount === -1) return false;
  if (QUESTION_ENTER_INPUTS.has(data)) return true;
  if (optionCount === null) return false;
  return Number(data) <= optionCount;
}

export function classifyInterruptInputIntent(data) {
  if (data === '\x1b') return 'plain-escape';
  if (data === '\x03') return 'ctrl-c';
  return null;
}

/**
 * Evaluate whether a terminal interrupt keystroke should be ignored, deferred, require a second Escape,
 * or arm an interrupt settlement timer.
 */
export function evaluateInterruptIntent({ agentType = '', intent = null, prevEscapeAt = 0, now = Date.now() } = {}) {
  if (!intent) return { action: 'ignore' };
  const agent = String(agentType || '').trim().toLowerCase();
  if (agent === 'grok') return { action: 'ignore' };
  if (intent === 'ctrl-c' && (agent === 'codex' || agent === 'droid')) {
    return { action: 'ignore' };
  }
  if (intent === 'plain-escape' && DOUBLE_ESCAPE_AGENTS.has(agent)) {
    if (prevEscapeAt > 0 && now - prevEscapeAt <= DOUBLE_ESCAPE_WINDOW_MS) {
      return { action: 'interrupt', settleMs: AGENT_INTERRUPT_SETTLE_MS };
    }
    return { action: 'need_second_escape' };
  }
  if (intent === 'plain-escape' && ESCAPE_NAVIGATES_AGENTS.has(agent)) {
    return { action: 'defer' };
  }
  return { action: 'interrupt', settleMs: AGENT_INTERRUPT_SETTLE_MS };
}

export function formatNoUpdateLabel(deltaMs) {
  const num = Number(deltaMs);
  if (!Number.isFinite(num) || num < 0) return '长时间无更新';
  const minutes = Math.max(1, Math.floor(num / 60_000));
  if (minutes < 60) return `${minutes}分钟无更新`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}小时无更新`;
  return `${Math.floor(hours / 24)}天无更新`;
}
