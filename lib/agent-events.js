import { DONE_FRESH_MS, normalizeAgentType } from './agent-status.js';
import { normalizeProviderHookInput, shouldIgnoreHookPayload } from './agent-hooks/provider-rules.js';
import {
  CLAUDE_OWED_WAKEUP_GRACE_MS,
  classifyChildWorkLiveness,
  classifyInterruptInputIntent,
  evaluateInterruptIntent,
  foldLeadWithChildWork,
  isAntigravityFeedbackTool,
  isAntigravitySubagentTool,
  isAntigravitySwarmWaitTool,
  isClaudePermissionApprovalInput,
  isPassiveTerminalReport,
  isQuestionAnsweredSubmitInput,
  isTerminalLeadStatus,
  parseClaudeBackgroundTasks,
  pickActiveFeedbackTool,
} from './agent-hooks/lifecycle-rules.js';
import { shouldProgramStatusYieldToHook } from './terminal/program-status.js';
import { createRuntimeStateFile } from './runtime-state-file.js';

const AGENT_STATE_STORE_VERSION = 1;
export const PERSIST_DEBOUNCE_MS = 2_000;
const PERSIST_MAX_PANES = 512;
const PERSIST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_DEDUPE_MS = 10_000;
const DEDUPE_WINDOWS = Object.freeze({
  agent_stopped: 10_000,
  waiting_attention: 120_000,
  session_ended: 30_000,
  process_exited: 30_000,
  failed: 30_000,
});

const EVENT_STATE = Object.freeze({
  // Session initialization (present, idle until prompt/tool runs)
  SessionStart: 'session_started',
  session_start: 'session_started',
  status_clear: 'session_started',
  idle: 'session_started',

  // Active working / realtime lifecycle hooks (update sidebar immediately, no persistent notice)
  UserPromptSubmit: 'agent_running',
  user_prompt_submit: 'agent_running',
  PreInvocation: 'agent_running',
  pre_invocation: 'agent_running',
  PostInvocation: 'agent_running',
  post_invocation: 'agent_running',
  BeforeAgent: 'agent_running',
  BeforeTool: 'agent_running',
  AfterTool: 'agent_running',
  PreToolUse: 'agent_running',
  pre_tool_use: 'agent_running',
  PostToolUse: 'agent_running',
  post_tool_use: 'agent_running',
  PostToolUseFailure: 'agent_running',
  post_tool_use_failure: 'agent_running',
  ElicitationResult: 'agent_running',
  elicitation_result: 'agent_running',
  SubagentStart: 'agent_running',
  subagent_start: 'agent_running',
  agent_running: 'agent_running',
  working: 'agent_running',
  running: 'agent_running',
  SubagentStop: 'subagent_stopped',
  subagent_stop: 'subagent_stopped',
  TeammateIdle: 'subagent_stopped',
  teammate_idle: 'subagent_stopped',
  osc_child_update: 'subagent_updated',

  // Persistent / attention-worthy events
  Stop: 'agent_stopped',
  AfterAgent: 'agent_stopped',
  agent_stop: 'agent_stopped',
  agent_stopped: 'agent_stopped',
  command_complete: 'agent_stopped',
  bell: 'agent_stopped',
  SessionEnd: 'session_ended',
  session_end: 'session_ended',
  session_ended: 'session_ended',
  PermissionRequest: 'waiting_attention',
  permission_wait: 'waiting_attention',
  waiting_attention: 'waiting_attention',
  Notification: 'waiting_attention',
  notification: 'waiting_attention',
  Elicitation: 'waiting_attention',
  elicitation: 'waiting_attention',
  StopFailure: 'failed',
  stop_failure: 'failed',
  failed: 'failed',
  process_exit: 'process_exited',
  process_exited: 'process_exited',
});

const STATE_PRIORITY = Object.freeze({
  session_ended: 50,
  failed: 40,
  waiting_attention: 30,
  agent_stopped: 20,
  process_exited: 10,
  agent_running: 5,
  session_started: 0,
  subagent_stopped: 0,
  subagent_updated: 0,
});

const USER_TURN_EVENTS = new Set([
  'userpromptsubmit',
  'user_prompt_submit',
  'preinvocation',
  'pre_invocation',
  'beforeagent',
  'elicitationresult',
  'elicitation_result',
]);

export const NOTIFY_STATES = new Set([
  'waiting_attention',
  'failed',
  'agent_stopped',
  'session_ended',
  'process_exited',
]);

const INTERNAL_TERMINATION_REASON_RE = /^(?:NO_TOOL_CALL|END_TURN|STOP_SEQUENCE|STOP|NORMAL|COMPLETED|SUCCESS|NONE)$/i;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function truncateText(text, max) {
  if (!text) return '';
  const collapsed = String(text).replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return collapsed.slice(0, max - 1) + '…';
}

function parseTmuxServerPid(tmuxEnv) {
  const parts = String(tmuxEnv || '').split(',');
  if (parts.length < 3) return '';
  const pid = parts[parts.length - 2].trim();
  return /^\d+$/.test(pid) ? pid : '';
}

export function extractTmuxServerPid(input) {
  const raw = asObject(input);
  const tmuxInfo = asObject(raw.tmux || raw.pane || raw.window);
  const rawServerPid = firstString(raw.tmuxServerPid, raw.tmux_server_pid, tmuxInfo.serverPid, tmuxInfo.server_pid);
  if (/^\d+$/.test(rawServerPid)) return rawServerPid;
  if (typeof raw.tmux === 'string') return parseTmuxServerPid(raw.tmux);
  return '';
}

function parseWindowIndex(value) {
  if (Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value);
  return null;
}

function isServerChanged(existing, event) {
  return Boolean(
    existing
    && (
      (existing.tmuxServerPid && event.tmuxServerPid && existing.tmuxServerPid !== event.tmuxServerPid)
      || (existing.serverInstance && event.serverInstance && existing.serverInstance !== event.serverInstance)
    ),
  );
}

export function normalizeAgentEvent(input) {
  const raw = normalizeProviderHookInput(asObject(input));
  const tmuxInfo = asObject(raw.tmux || raw.pane || raw.window);
  const hookEventName = firstString(raw.hook_event_name, raw.hookEventName);
  const event = firstString(raw.event, hookEventName, raw.type);
  const baseState = EVENT_STATE[event] || EVENT_STATE[hookEventName] || EVENT_STATE[firstString(raw.state)] || 'waiting_attention';
  const source = firstString(raw.agent, raw.source, raw.cli, 'agent');
  const agentType = normalizeAgentType(source) || '';
  const session = firstString(raw.session, raw.tmux_session, raw.tmuxSession, tmuxInfo.session, tmuxInfo.tmux_session);
  const windowId = firstString(raw.windowId, raw.window_id, tmuxInfo.windowId, tmuxInfo.window_id);
  const windowIndex = parseWindowIndex(raw.windowIndex ?? raw.window_index ?? tmuxInfo.windowIndex ?? tmuxInfo.window_index);
  const paneId = firstString(raw.paneId, raw.pane_id, tmuxInfo.paneId, tmuxInfo.pane_id);
  const tmuxServerPid = extractTmuxServerPid(raw);
  const rawServerInstance = firstString(raw.serverInstance, raw.server_instance, tmuxInfo.serverInstance, tmuxInfo.server_instance);
  const serverInstance = /^\d+:\d+$/.test(rawServerInstance) ? rawServerInstance : '';
  const sessionId = firstString(
    raw.session_id,
    raw.sessionId,
    raw.conversation_id,
    raw.conversationId,
    raw.thread_id,
    raw.threadId,
  );
  const parentConversationId = firstString(
    raw.parentConversationId,
    raw.parent_conversation_id,
  );
  const rootConversationId = firstString(
    raw.rootConversationId,
    raw.root_conversation_id,
    raw.mainConversationId,
    raw.main_conversation_id,
  );
  const cwd = firstString(raw.cwd);
  const tty = firstString(raw.tty, raw.TTY);
  const command = firstString(raw.prevCommand, raw.command, raw.tool_name, raw.toolCall?.name, raw.toolCall?.toolName, raw.name);
  const terminationReason = firstString(raw.terminationReason, raw.termination_reason);
  const cleanTerminationReason = INTERNAL_TERMINATION_REASON_RE.test(terminationReason) ? '' : terminationReason;
  const errorText = firstString(raw.error);
  const rawReason = firstString(raw.reason, raw.stopReason, errorText, cleanTerminationReason, raw.message, raw.closeReason);
  const reason = INTERNAL_TERMINATION_REASON_RE.test(rawReason) ? '' : rawReason;
  const hasProgress = raw.progress !== null
    && raw.progress !== undefined
    && typeof raw.progress !== 'boolean'
    && !(typeof raw.progress === 'string' && raw.progress.trim() === '');
  const rawProgress = hasProgress ? Number(raw.progress) : NaN;
  const progress = Number.isFinite(rawProgress) && rawProgress >= 0 && rawProgress <= 100
    ? Math.round(rawProgress)
    : null;
  const blockKind = firstString(raw.blockKind, raw.block_kind);
  const rawModel = firstString(raw.model, raw.model_id, raw.modelId, raw.modelName);
  const model = rawModel.toLowerCase() === 'auto' ? '' : rawModel;
  const rawUserPrompt = firstString(raw.prompt, raw.user_prompt, raw.userPrompt, raw.lastUserInput);
  const prompt = truncateText(firstString(rawUserPrompt, raw.title), 160);
  const toolName = firstString(raw.tool_name, raw.toolName, raw.toolCall?.name, raw.toolCall?.toolName, raw.toolCall?.tool_name);
  const toolCallId = firstString(raw.toolCallId, raw.toolUseId, raw.tool_use_id, raw.callId, raw.call_id, raw.toolCall?.id, raw.toolCall?.callId);
  const rawStepIdx = raw.stepIdx ?? raw.step_idx;
  const stepIdx = typeof rawStepIdx === 'number' && Number.isFinite(rawStepIdx) ? rawStepIdx : null;
  const agentId = firstString(raw.agent_id, raw.agentId, raw.subagent_id);
  const teammateName = firstString(raw.teammate_name, raw.teammateName);
  const stopStillBusy = Boolean(raw.stopStillBusy || raw.fullyIdle === false || raw.fully_idle === false);
  const backgroundTasks = raw.backgroundTasks && typeof raw.backgroundTasks === 'object'
    ? raw.backgroundTasks
    : parseClaudeBackgroundTasks(raw);
  const backgroundCommandLabel = firstString(raw.backgroundCommandLabel);
  const isError = Boolean(raw.is_error || raw.isError || errorText);
  const oscChildren = Array.isArray(raw.oscChildren) ? raw.oscChildren : null;
  const rawProgramWorkingSince = Number(raw.programWorkingSince);
  const programWorkingSince = Number.isFinite(rawProgramWorkingSince) && rawProgramWorkingSince > 0
    ? rawProgramWorkingSince
    : null;
  const interrupted = Boolean(
    raw.interrupted
    || raw.stop_reason === 'interrupted'
    || raw.reason === 'interrupted'
    || /^USER_CANCELED|USER_CANCELLED$/i.test(terminationReason),
  );
  const state = baseState === 'agent_stopped' && (/^error$/i.test(terminationReason) || Boolean(errorText))
    ? 'failed'
    : baseState;
  const explicitLastMessage = firstString(raw.last_assistant_message, raw.lastMessage);
  const fallbackLastMessage = state === 'failed'
    ? firstString(errorText, raw.message)
    : (state === 'agent_stopped' ? firstString(raw.message) : '');
  const cleanFallbackLastMessage = INTERNAL_TERMINATION_REASON_RE.test(fallbackLastMessage) ? '' : fallbackLastMessage;
  const lastMessage = truncateText(explicitLastMessage || cleanFallbackLastMessage, 240);

  return {
    source,
    origin: firstString(raw.origin) || 'hook',
    agentType,
    event: event || state,
    state,
    session,
    windowId,
    windowIndex,
    windowName: firstString(raw.windowName, raw.window_name, tmuxInfo.windowName, tmuxInfo.window_name),
    paneId,
    tmuxServerPid,
    serverInstance,
    sessionId,
    parentConversationId,
    rootConversationId,
    cwd,
    tty,
    command,
    reason,
    progress,
    blockKind,
    model,
    prompt,
    hasUserInput: Boolean(rawUserPrompt),
    interactivePrompt: firstString(raw.interactivePrompt),
    interactiveKind: firstString(raw.interactiveKind),
    toolName,
    toolCallId,
    stepIdx,
    lastMessage,
    agentId,
    teammateName,
    stopStillBusy,
    backgroundTasks,
    backgroundCommandLabel,
    isError,
    oscChildren,
    programWorkingSince,
    interrupted,
    hookEventName,
    notificationType: firstString(raw.notificationType),
    asyncAttention: Boolean(raw.asyncAttention),
    priority: STATE_PRIORITY[state] || 0,
    timestamp: Date.now(),
  };
}

export function agentEventLocationKey(event) {
  return event.paneId || event.windowId || (
    event.session && event.windowIndex !== null ? `${event.session}:${event.windowIndex}` : ''
  ) || event.sessionId || event.tty || event.cwd || 'unknown';
}

export function agentEventDedupeKey(event) {
  return `${event.state}:${agentEventLocationKey(event)}`;
}

function listLiveSubagents(entry) {
  const out = [];
  if (entry.subagents instanceof Map) {
    for (const [id, child] of entry.subagents.entries()) {
      if (child && child.state !== 'idle' && child.state !== 'done') {
        out.push({ id, state: child.state || 'working', ...(child.agentType ? { agentType: child.agentType } : {}) });
      }
    }
  }
  if (entry.oscChildren instanceof Map) {
    for (const [id, child] of entry.oscChildren.entries()) {
      if (child && child.state !== 'idle' && child.state !== 'done') {
        out.push({ id, state: child.state || 'working', source: 'osc7501' });
      }
    }
  }
  return out;
}

function feedbackCallKey(event) {
  if (event.toolCallId) return `${event.sessionId || ''}:id:${event.toolCallId}`;
  if (event.stepIdx !== null && event.stepIdx !== undefined) return `${event.sessionId || ''}:step:${event.stepIdx}:${event.toolName}`;
  return `${event.sessionId || ''}:tool:${event.toolName}`;
}

function statusToState(status) {
  if (status === 'permission') return 'waiting_attention';
  if (status === 'working') return 'agent_running';
  if (status === 'monitoring') return 'monitoring';
  if (status === 'failed') return 'failed';
  if (status === 'done' || status === 'interrupted') return 'agent_stopped';
  if (status === 'session_ended') return 'session_ended';
  return 'session_started';
}

function serializePaneState(entry) {
  if (!entry) return null;
  const subagents = listLiveSubagents(entry);
  return {
    paneId: entry.paneId,
    tmuxServerPid: entry.tmuxServerPid || '',
    serverInstance: entry.serverInstance || '',
    agentType: entry.agentType,
    source: entry.source,
    origin: entry.origin || 'hook',
    state: entry.state,
    status: entry.status,
    mainStatus: entry.mainStatus || entry.status,
    heldByChildWork: Boolean(entry.heldByChildWork),
    workingMode: entry.workingMode || '',
    helpersIdleAt: entry.helpersIdleAt || 0,
    event: entry.event,
    reason: entry.reason || '',
    progress: Number.isFinite(entry.progress) ? entry.progress : null,
    blockKind: entry.blockKind || '',
    model: entry.model,
    prompt: entry.prompt,
    interactivePrompt: entry.interactivePrompt || '',
    interactiveKind: entry.interactiveKind || '',
    toolName: entry.toolName,
    lastMessage: entry.lastMessage,
    subagentCount: subagents.length,
    subagents,
    backgroundCommands: Array.isArray(entry.backgroundCommands) ? [...entry.backgroundCommands] : [],
    interrupted: entry.interrupted,
    asyncAttention: Boolean(entry.asyncAttention),
    asyncAttentionAt: entry.asyncAttentionAt || 0,
    session: entry.session,
    sessionId: entry.sessionId || '',
    mainConversationId: entry.mainConversationId || '',
    windowId: entry.windowId,
    windowIndex: entry.windowIndex,
    cwd: entry.cwd,
    updatedAt: entry.updatedAt,
  };
}

function serializePersistedEntry(entry) {
  return {
    paneId: entry.paneId,
    tmuxServerPid: entry.tmuxServerPid || '',
    serverInstance: entry.serverInstance || '',
    agentType: entry.agentType || '',
    source: entry.source || '',
    origin: entry.origin || 'hook',
    state: entry.state || '',
    status: entry.status || 'idle',
    mainStatus: entry.mainStatus || entry.status || 'idle',
    mainOutcome: entry.mainOutcome || '',
    heldByChildWork: Boolean(entry.heldByChildWork),
    workingMode: entry.workingMode || '',
    event: entry.event || '',
    reason: entry.reason || '',
    progress: Number.isFinite(entry.progress) ? entry.progress : null,
    blockKind: entry.blockKind || '',
    model: entry.model || '',
    prompt: entry.prompt || '',
    interactivePrompt: entry.interactivePrompt || '',
    interactiveKind: entry.interactiveKind || '',
    mainConversationId: entry.mainConversationId || '',
    toolName: entry.toolName || '',
    lastMessage: entry.lastMessage || '',
    subagents: entry.subagents instanceof Map ? [...entry.subagents.entries()] : [],
    oscChildren: entry.oscChildren instanceof Map ? [...entry.oscChildren.entries()] : [],
    backgroundTasks: entry.backgroundTasks instanceof Set ? [...entry.backgroundTasks] : [],
    backgroundCommands: Array.isArray(entry.backgroundCommands) ? entry.backgroundCommands.slice(0, 3) : [],
    openFeedbackTools: entry.openFeedbackTools instanceof Map ? [...entry.openFeedbackTools.entries()] : [],
    swarmWaitParked: Boolean(entry.swarmWaitParked),
    swarmWaitParkedChildren: entry.swarmWaitParkedChildren instanceof Set ? [...entry.swarmWaitParkedChildren] : [],
    agySubagentParent: entry.agySubagentParent || '',
    helpersIdleAt: Number(entry.helpersIdleAt || 0) || 0,
    interrupted: Boolean(entry.interrupted),
    asyncAttention: Boolean(entry.asyncAttention),
    asyncAttentionAt: Number(entry.asyncAttentionAt || 0) || 0,
    session: entry.session || '',
    sessionId: entry.sessionId || '',
    windowId: entry.windowId || '',
    windowIndex: entry.windowIndex ?? null,
    cwd: entry.cwd || '',
    updatedAt: Number(entry.updatedAt || 0) || 0,
  };
}

function persistedEntrySemanticKey(entry) {
  if (!entry) return '';
  const serialized = serializePersistedEntry(entry);
  serialized.updatedAt = 0;
  serialized.subagents = serialized.subagents.map(([id, info]) => [id, info?.state || 'working', info?.agentType || '']);
  serialized.oscChildren = serialized.oscChildren.map(([id, info]) => [id, info?.state || 'working']);
  return JSON.stringify(serialized);
}

function deserializePersistedEntry(raw, now) {
  if (!raw || typeof raw !== 'object' || typeof raw.paneId !== 'string' || !raw.paneId.trim()) return null;
  const updatedAt = Number(raw.updatedAt || 0);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0 || (now - updatedAt) > PERSIST_MAX_AGE_MS) return null;
  const subagents = new Map();
  if (Array.isArray(raw.subagents)) {
    for (const pair of raw.subagents) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0] && pair[1] && typeof pair[1] === 'object') {
        subagents.set(pair[0], {
          state: String(pair[1].state || 'working'),
          ...(pair[1].agentType ? { agentType: String(pair[1].agentType) } : {}),
          updatedAt: Number(pair[1].updatedAt || updatedAt) || updatedAt,
        });
      }
    }
  }
  const oscChildren = new Map();
  if (Array.isArray(raw.oscChildren)) {
    for (const pair of raw.oscChildren) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0] && pair[1] && typeof pair[1] === 'object') {
        oscChildren.set(pair[0], {
          state: String(pair[1].state || 'working'),
          updatedAt: Number(pair[1].updatedAt || updatedAt) || updatedAt,
        });
      }
    }
  }
  const backgroundTasks = new Set();
  if (Array.isArray(raw.backgroundTasks)) {
    for (const id of raw.backgroundTasks) {
      if (typeof id === 'string' && id) backgroundTasks.add(id);
    }
  }
  const openFeedbackTools = new Map();
  if (Array.isArray(raw.openFeedbackTools)) {
    for (const pair of raw.openFeedbackTools) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0] && pair[1] && typeof pair[1] === 'object') {
        openFeedbackTools.set(pair[0], {
          toolName: String(pair[1].toolName || ''),
          stepIdx: pair[1].stepIdx ?? null,
          interactivePrompt: String(pair[1].interactivePrompt || ''),
          interactiveKind: String(pair[1].interactiveKind || ''),
          reason: String(pair[1].reason || ''),
        });
      }
    }
  }
  const swarmWaitParkedChildren = new Set();
  if (Array.isArray(raw.swarmWaitParkedChildren)) {
    for (const id of raw.swarmWaitParkedChildren) {
      if (typeof id === 'string' && id) swarmWaitParkedChildren.add(id);
    }
  }
  const progressNum = raw.progress === null || raw.progress === undefined ? NaN : Number(raw.progress);
  return {
    paneId: raw.paneId.trim(),
    tmuxServerPid: String(raw.tmuxServerPid || ''),
    serverInstance: String(raw.serverInstance || ''),
    agentType: String(raw.agentType || ''),
    source: String(raw.source || ''),
    origin: String(raw.origin || 'hook'),
    state: String(raw.state || ''),
    status: String(raw.status || 'idle'),
    mainStatus: String(raw.mainStatus || raw.status || 'idle'),
    mainOutcome: String(raw.mainOutcome || ''),
    heldByChildWork: Boolean(raw.heldByChildWork),
    workingMode: String(raw.workingMode || ''),
    event: String(raw.event || ''),
    reason: String(raw.reason || ''),
    progress: Number.isFinite(progressNum) && progressNum >= 0 && progressNum <= 100 ? Math.round(progressNum) : null,
    blockKind: String(raw.blockKind || ''),
    model: String(raw.model || ''),
    prompt: String(raw.prompt || ''),
    interactivePrompt: String(raw.interactivePrompt || ''),
    interactiveKind: String(raw.interactiveKind || ''),
    mainConversationId: String(raw.mainConversationId || ''),
    toolName: String(raw.toolName || ''),
    lastMessage: String(raw.lastMessage || ''),
    subagents,
    oscChildren,
    backgroundTasks,
    backgroundCommands: Array.isArray(raw.backgroundCommands) ? raw.backgroundCommands.filter((v) => typeof v === 'string').slice(0, 3) : [],
    owedSubagentWakeups: new Map(),
    openFeedbackTools,
    swarmWaitParked: Boolean(raw.swarmWaitParked),
    swarmWaitParkedChildren,
    agySubagentParent: String(raw.agySubagentParent || ''),
    helpersIdleAt: Number(raw.helpersIdleAt || 0) || 0,
    permissionInputClean: false,
    lastEscapeAt: 0,
    interruptIntentAt: 0,
    pendingTurnDoneNotification: false,
    interrupted: Boolean(raw.interrupted),
    asyncAttention: Boolean(raw.asyncAttention),
    asyncAttentionAt: Number(raw.asyncAttentionAt || 0) || 0,
    session: String(raw.session || ''),
    sessionId: String(raw.sessionId || ''),
    windowId: String(raw.windowId || ''),
    windowIndex: parseWindowIndex(raw.windowIndex),
    cwd: String(raw.cwd || ''),
    updatedAt,
  };
}

export class AgentEventService {
  constructor({ notificationStore = null, now = () => Date.now(), filePath = null, persistDebounceMs = PERSIST_DEBOUNCE_MS } = {}) {
    this.notificationStore = notificationStore;
    this._now = now;
    this._seen = new Map();
    this._seenLocations = new Map();
    this._paneStates = new Map();
    this._store = createRuntimeStateFile({
      filePath,
      debounceMs: persistDebounceMs,
      serialize: () => this._serializeStorePayload(),
    });
    if (filePath) {
      this._loadFromStore();
    }
  }

  attachStoreFile(filePath) {
    this._store.setPath(filePath);
    if (filePath) {
      this._loadFromStore();
    }
  }

  flush() {
    return this._store.flush();
  }

  _schedulePersist() {
    this._store.schedule();
  }

  _serializeStorePayload() {
    const entries = [...this._paneStates.values()]
      .sort((a, b) => (Number(b.updatedAt || 0) - Number(a.updatedAt || 0)))
      .slice(0, PERSIST_MAX_PANES);
    const panes = {};
    for (const entry of entries) {
      panes[entry.paneId] = serializePersistedEntry(entry);
    }
    return {
      version: AGENT_STATE_STORE_VERSION,
      savedAt: this._now(),
      panes,
    };
  }

  _loadFromStore() {
    const data = this._store.load();
    if (!data || data.version !== AGENT_STATE_STORE_VERSION || !data.panes || typeof data.panes !== 'object') {
      return 0;
    }
    const now = this._now();
    let loaded = 0;
    let dirtyHeal = false;
    for (const [paneId, raw] of Object.entries(data.panes)) {
      const entry = deserializePersistedEntry({ ...raw, paneId: raw?.paneId || paneId }, now);
      if (!entry) continue;
      const existing = this._paneStates.get(entry.paneId);
      if (!existing || (existing.updatedAt || 0) < entry.updatedAt) {
        // Heal persisted agy rows written before terminal Stop cleared sleeping swarm workers.
        const evLower = String(entry.event || '').toLowerCase();
        if (
          entry.agentType === 'antigravity'
          && entry.mainStatus === 'done'
          && !entry.swarmWaitParked
          && (evLower === 'stop' || evLower === 'agent_stop' || evLower === 'agent_stopped')
          && entry.subagents.size > 0
        ) {
          entry.subagents.clear();
          entry.swarmWaitParkedChildren.clear();
          entry.agySubagentParent = '';
          entry.helpersIdleAt = 0;
          dirtyHeal = true;
        }
        this._foldPaneEntry(entry, now);
        this._paneStates.set(entry.paneId, entry);
        loaded += 1;
      }
    }
    if (dirtyHeal) this._schedulePersist();
    return loaded;
  }

  ingest(input, { notify = true, isReplay = false, recordDedupe = true } = {}) {
    if (shouldIgnoreHookPayload(input)) {
      return { event: null, ignored: true, duplicate: false, notification: null };
    }
    const event = normalizeAgentEvent(input);
    const now = this._now();
    event.timestamp = typeof input?.receivedAt === 'number' && isReplay ? input.receivedAt : now;

    if (
      event.paneId
      && (event.origin === 'terminal' || event.source === 'osc7501' || event.source === 'osc133' || event.source === 'bel')
      && shouldProgramStatusYieldToHook(this._paneStates.get(event.paneId), event, now)
    ) {
      return { event, yielded: true, duplicate: false, notification: null };
    }

    const existingPane = event.paneId ? this._paneStates.get(event.paneId) : null;
    const prevPane = (existingPane && !isServerChanged(existingPane, event)) ? existingPane : null;
    const eventNameLower = String(event.event || '').toLowerCase();
    const isAgy = event.agentType === 'antigravity' || String(event.source || '').toLowerCase() === 'antigravity';
    const knownMainId = prevPane?.mainConversationId
      || firstString(input?.knownMainConversationId, input?.paneMainConversationId);
    const isChildConversation = Boolean(
      event.sessionId
      && (
        (event.rootConversationId && event.rootConversationId !== event.sessionId)
        || (event.parentConversationId && event.parentConversationId !== event.sessionId)
      ),
    );
    const isSidechainConversation = Boolean(
      knownMainId
      && event.sessionId
      && event.sessionId !== knownMainId
      && !event.hasUserInput,
    );
    if (isAgy && (isChildConversation || isSidechainConversation)) {
      if (prevPane) {
        const beforeKey = persistedEntrySemanticKey(prevPane);
        if (!prevPane.mainConversationId && isChildConversation) {
          const rootId = event.rootConversationId || event.parentConversationId;
          if (rootId) prevPane.mainConversationId = rootId;
        }
        const childTool = event.toolName;
        if (eventNameLower === 'preinvocation' || eventNameLower === 'pre_invocation') {
          prevPane.swarmWaitParkedChildren.delete(event.sessionId);
        } else if (isAntigravitySwarmWaitTool(childTool)) {
          if (eventNameLower === 'pretooluse' || eventNameLower === 'pre_tool_use') {
            prevPane.swarmWaitParkedChildren.add(event.sessionId);
          } else if (eventNameLower === 'posttooluse' || eventNameLower === 'post_tool_use') {
            if (event.isError) prevPane.swarmWaitParkedChildren.delete(event.sessionId);
            else prevPane.swarmWaitParkedChildren.add(event.sessionId);
          }
        }
        const isChildTerminal = (event.state === 'agent_stopped' && !event.stopStillBusy)
          || event.state === 'session_ended'
          || event.state === 'failed';
        if (isChildTerminal) {
          prevPane.subagents.delete(event.sessionId);
          const childParked = prevPane.swarmWaitParkedChildren.delete(event.sessionId)
            && event.state !== 'failed'
            && !event.interrupted;
          if (
            !childParked
            && !prevPane.swarmWaitParked
            && prevPane.subagents.size === 0
            && prevPane.backgroundTasks.size === 0
          ) {
            prevPane.helpersIdleAt = now;
          } else {
            prevPane.helpersIdleAt = 0;
          }
        } else if (event.sessionId) {
          const childState = event.state === 'waiting_attention' ? 'waiting' : 'working';
          prevPane.subagents.set(event.sessionId, { state: childState, updatedAt: now });
          prevPane.helpersIdleAt = 0;
        }
        // Keep agy helper-held main turn open across the brief parent-wake window when Stop(fullyIdle=false) was recorded.
        if (prevPane.heldByChildWork && prevPane.mainStatus === 'done' && prevPane.helpersIdleAt > 0 && prevPane.agySubagentParent) {
          prevPane.status = 'working';
          prevPane.state = 'agent_running';
        } else {
          this._foldPaneEntry(prevPane, now);
        }
        prevPane.updatedAt = now;
        if (persistedEntrySemanticKey(prevPane) !== beforeKey) {
          this._schedulePersist();
        }
      }
      return { event, ignored: true, duplicate: false, notification: null };
    }
    const keepAsyncAttention = Boolean(
      prevPane?.asyncAttention
      && prevPane.status === 'permission'
      && event.state === 'agent_running'
      && !USER_TURN_EVENTS.has(eventNameLower),
    );

    // If a recent explicit terminal interrupt preceded an unflagged Stop, mark it interrupted.
    if (
      event.state === 'agent_stopped'
      && !event.interrupted
      && !event.stopStillBusy
      && prevPane?.interruptIntentAt > 0
      && now - prevPane.interruptIntentAt <= 3_000
    ) {
      event.interrupted = true;
    }

    const prevStatusBeforeUpdate = prevPane?.status || '';
    const wasHeldByChild = Boolean(prevPane?.heldByChildWork);
    if (event.paneId) {
      this._updatePaneState(event, now, knownMainId);
    }

    const updatedPane = event.paneId ? this._paneStates.get(event.paneId) : null;
    if (
      event.paneId
      && this.notificationStore?.markReadByPane
      && (
        (updatedPane?.status === 'working' && !keepAsyncAttention && !event.stopStillBusy)
        || (event.state === 'session_started' && prevStatusBeforeUpdate === 'permission')
      )
    ) {
      this.notificationStore.markReadByPane(event.paneId);
    }

    const replayMode = Boolean(isReplay || input?.isReplay);
    const effectiveNotify = Boolean(notify && !replayMode);

    // Suppress premature completion notifications while surviving child work still holds the pane open.
    if (
      updatedPane
      && event.state === 'agent_stopped'
      && updatedPane.heldByChildWork
      && (updatedPane.status === 'working' || updatedPane.status === 'monitoring')
    ) {
      if (effectiveNotify && updatedPane.mainStatus === 'done') {
        updatedPane.pendingTurnDoneNotification = true;
      }
      return { event, duplicate: false, notification: null, heldByChildWork: true };
    }

    // When the final child settles a previously held main turn into done, emit the deferred completion notice.
    let notifyEvent = event;
    if (
      updatedPane
      && !NOTIFY_STATES.has(event.state)
      && wasHeldByChild
      && !updatedPane.heldByChildWork
      && updatedPane.status === 'done'
      && updatedPane.pendingTurnDoneNotification
    ) {
      updatedPane.pendingTurnDoneNotification = false;
      notifyEvent = {
        ...event,
        event: 'agent_stop',
        state: 'agent_stopped',
        priority: STATE_PRIORITY.agent_stopped,
        reason: updatedPane.reason || updatedPane.lastMessage,
        lastMessage: updatedPane.lastMessage,
      };
    }

    if (!NOTIFY_STATES.has(notifyEvent.state)) {
      return { event: notifyEvent, duplicate: false, notification: null };
    }

    if (!effectiveNotify && recordDedupe === false) {
      return { event: notifyEvent, duplicate: false, notification: null };
    }

    const key = agentEventDedupeKey(notifyEvent);
    const locationKey = agentEventLocationKey(notifyEvent);
    const ttl = DEDUPE_WINDOWS[notifyEvent.state] || DEFAULT_DEDUPE_MS;
    this._prune(now);

    const previous = this._seen.get(key);
    if (previous && now - previous.timestamp < ttl) {
      previous.timestamp = now;
      previous.sources.add(notifyEvent.source);
      previous.priority = Math.max(previous.priority, notifyEvent.priority);
      this._seenLocations.set(locationKey, previous);
      return { event: notifyEvent, duplicate: true, notification: null };
    }

    const previousLocation = this._seenLocations.get(locationKey);
    if (previousLocation && now - previousLocation.timestamp < ttl && previousLocation.priority >= notifyEvent.priority) {
      previousLocation.timestamp = now;
      previousLocation.sources.add(notifyEvent.source);
      return { event: notifyEvent, duplicate: true, notification: null };
    }

    const seen = { timestamp: now, sources: new Set([notifyEvent.source]), priority: notifyEvent.priority };
    this._seen.set(key, seen);
    this._seenLocations.set(locationKey, seen);

    let notification = null;
    if (effectiveNotify && this.notificationStore) {
      notification = this.notificationStore.add({
        type: notifyEvent.notificationType || 'agent-event',
        state: notifyEvent.state,
        source: notifyEvent.source,
        event: notifyEvent.event,
        session: notifyEvent.session || notifyEvent.sessionId || notifyEvent.cwd || notifyEvent.source,
        windowIndex: notifyEvent.windowIndex ?? '',
        windowId: notifyEvent.windowId,
        windowName: notifyEvent.windowName,
        prevCommand: notifyEvent.command,
        paneId: notifyEvent.paneId,
        serverInstance: notifyEvent.serverInstance,
        reason: notifyEvent.reason || notifyEvent.lastMessage,
      });
    }

    return { event: notifyEvent, duplicate: false, notification };
  }

  getPaneState(paneId) {
    if (!paneId) return null;
    return serializePaneState(this._paneStates.get(paneId));
  }

  getPaneStates() {
    const result = {};
    for (const [paneId, entry] of this._paneStates.entries()) {
      result[paneId] = serializePaneState(entry);
    }
    return result;
  }

  clearPaneState(paneId) {
    if (!paneId) return false;
    const removed = this._paneStates.delete(paneId);
    if (removed) this._schedulePersist();
    return removed;
  }

  /**
   * Clear an exited-shell `done` hook entry once acknowledged and decayed past `doneFreshMs`
   * so stale finished rows do not remain resident in agent-states.json or re-trigger fusion.
   */
  clearDecayedExitedDone(paneId, { ackedAt = 0, now = this._now(), doneFreshMs = DONE_FRESH_MS } = {}) {
    if (!paneId) return false;
    const entry = this._paneStates.get(paneId);
    if (!entry || entry.status !== 'done' || entry.heldByChildWork) return false;
    const updatedAt = Number(entry.updatedAt || 0);
    const ackedTs = Number(ackedAt || 0);
    if (updatedAt <= 0 || ackedTs < updatedAt) return false;
    if ((now - updatedAt) <= doneFreshMs) return false;
    this._paneStates.delete(paneId);
    this._schedulePersist();
    return true;
  }

  _clearAttentionEntry(paneId, nextStatus = 'idle', { requireAsync = false } = {}) {
    if (!paneId) return false;
    const entry = this._paneStates.get(paneId);
    if (!entry) return false;
    if (requireAsync ? !entry.asyncAttention : entry.status !== 'permission') return false;
    const prevReason = entry.reason;
    entry.asyncAttention = false;
    entry.asyncAttentionAt = 0;
    entry.permissionInputClean = false;
    entry.openFeedbackTools?.clear?.();
    entry.mainStatus = nextStatus === 'working' ? 'working' : 'idle';
    entry.status = entry.mainStatus;
    entry.state = nextStatus === 'working' ? 'agent_running' : 'session_started';
    entry.interactivePrompt = '';
    entry.interactiveKind = '';
    entry.reason = '';
    entry.blockKind = '';
    if (entry.status === 'idle' || (prevReason && entry.lastMessage === prevReason)) {
      entry.lastMessage = '';
    }
    entry.updatedAt = this._now();
    this._foldPaneEntry(entry, entry.updatedAt);
    this._schedulePersist();
    this.notificationStore?.markReadByPane?.(paneId);
    return true;
  }

  clearAsyncAttention(paneId, nextStatus = 'working') {
    return this._clearAttentionEntry(paneId, nextStatus === 'idle' ? 'idle' : 'working', { requireAsync: true });
  }

  clearStalePermission(paneId, nextStatus = 'idle') {
    return this._clearAttentionEntry(paneId, nextStatus === 'working' ? 'working' : 'idle', { requireAsync: false });
  }

  /**
   * Process raw user keystrokes sent to a pane PTY for fast waiting-dismissal and agent-aware interrupt inference.
   */
  handleTerminalInput(paneId, rawInput) {
    if (!paneId) return { changed: false, event: null };
    const data = Buffer.isBuffer(rawInput) ? rawInput.toString('utf8') : String(rawInput ?? '');
    if (!data || isPassiveTerminalReport(data)) return { changed: false, event: null };
    const entry = this._paneStates.get(paneId);
    if (!entry) return { changed: false, event: null };
    const now = this._now();

    if (entry.status === 'permission') {
      const isQuestion = entry.interactiveKind === 'question'
        || (Boolean(entry.interactivePrompt) && entry.interactivePrompt.trim().startsWith('{') && entry.interactivePrompt.includes('"questions"'));
      const isClaudePerm = entry.agentType === 'claude'
        && !isQuestion
        && entry.blockKind !== 'auth'
        && entry.permissionInputClean === true;
      const shouldResume = (isQuestion && isQuestionAnsweredSubmitInput(data, entry.interactivePrompt))
        || (isClaudePerm && isClaudePermissionApprovalInput(data));
      if (shouldResume) {
        entry.asyncAttention = false;
        entry.asyncAttentionAt = 0;
        entry.permissionInputClean = false;
        entry.openFeedbackTools?.clear?.();
        entry.mainStatus = 'working';
        entry.interactivePrompt = '';
        entry.interactiveKind = '';
        entry.reason = '';
        entry.blockKind = '';
        entry.updatedAt = now;
        this._foldPaneEntry(entry, now);
        this._schedulePersist();
        this.notificationStore?.markReadByPane?.(paneId);
        return {
          changed: true,
          event: {
            paneId,
            agentType: entry.agentType,
            source: entry.source,
            origin: entry.origin,
            event: 'terminal_input_resume',
            state: entry.state,
            status: entry.status,
            timestamp: now,
          },
        };
      }
      // Any navigation/other keystroke dirties the permission dialog so a later Enter cannot assume Yes.
      entry.permissionInputClean = false;
    }

    if (entry.status === 'working' || entry.status === 'permission') {
      const intent = classifyInterruptInputIntent(data);
      if (intent) {
        const verdict = evaluateInterruptIntent({
          agentType: entry.agentType,
          intent,
          prevEscapeAt: entry.lastEscapeAt || 0,
          now,
        });
        if (intent === 'plain-escape') {
          entry.lastEscapeAt = now;
        }
        if (verdict.action === 'interrupt') {
          entry.interruptIntentAt = now;
          return {
            changed: false,
            event: null,
            interruptArmed: true,
            settleMs: verdict.settleMs,
            baselineUpdatedAt: entry.updatedAt,
          };
        }
      }
    }

    return { changed: false, event: null };
  }

  /**
   * Settle an armed interrupt intent after AGENT_INTERRUPT_SETTLE_MS if no fresh activity arrived.
   */
  confirmPendingInterrupt(paneId, baselineUpdatedAt) {
    if (!paneId) return { changed: false, event: null };
    const entry = this._paneStates.get(paneId);
    if (!entry || !entry.interruptIntentAt) return { changed: false, event: null };
    if (entry.status !== 'working' || (baselineUpdatedAt && entry.updatedAt !== baselineUpdatedAt)) {
      return { changed: false, event: null };
    }
    const now = this._now();
    entry.interruptIntentAt = 0;
    entry.mainStatus = 'interrupted';
    entry.mainOutcome = 'cancellation';
    entry.interrupted = true;
    entry.reason = entry.reason || 'Interrupted by user';
    entry.updatedAt = now;
    this._foldPaneEntry(entry, now);
    this._schedulePersist();
    return {
      changed: true,
      event: {
        paneId,
        agentType: entry.agentType,
        source: entry.source,
        origin: entry.origin,
        event: 'agent_interrupted',
        state: entry.state,
        status: entry.status,
        interrupted: true,
        reason: entry.reason,
        timestamp: now,
      },
    };
  }

  _foldPaneEntry(entry, now = this._now()) {
    if (!entry) return;
    if (entry.owedSubagentWakeups instanceof Map && entry.owedSubagentWakeups.size > 0) {
      for (const [id, expiresAt] of entry.owedSubagentWakeups.entries()) {
        if (expiresAt <= now) entry.owedSubagentWakeups.delete(id);
      }
    }
    let hasWaitingChild = false;
    let hasLiveAgent = false;
    for (const child of listLiveSubagents(entry)) {
      if (child.state === 'waiting') hasWaitingChild = true;
      else hasLiveAgent = true;
    }
    if (entry.owedSubagentWakeups instanceof Map && entry.owedSubagentWakeups.size > 0) {
      hasLiveAgent = true;
    }
    const isAgy = entry.agentType === 'antigravity' || String(entry.source || '').toLowerCase() === 'antigravity';
    if (isAgy && entry.swarmWaitParked) {
      hasLiveAgent = true;
    }
    const hasLiveNonAgent = Boolean(entry.backgroundTasks instanceof Set && entry.backgroundTasks.size > 0);
    const liveness = classifyChildWorkLiveness({ hasWaitingChild, hasLiveAgent, hasLiveNonAgent });
    const folded = foldLeadWithChildWork({
      leadStatus: entry.mainStatus || 'idle',
      childWorkLiveness: liveness,
    });
    entry.status = folded.status;
    entry.heldByChildWork = folded.heldByChildWork;
    entry.workingMode = folded.workingMode;
    entry.state = statusToState(entry.status);
  }

  resetPaneStates() {
    this._paneStates.clear();
    this._seen.clear();
    this._seenLocations.clear();
    this._schedulePersist();
  }

  resetForServer({ serverPid = '', startedAtMs = 0, strict = false } = {}) {
    if (strict) {
      this._seen.clear();
      this._seenLocations.clear();
    }
    const pidStr = typeof serverPid === 'string' ? serverPid.trim() : String(serverPid || '').trim();
    const hasStartedAt = Number.isFinite(startedAtMs) && startedAtMs > 0;
    let removed = 0;
    for (const [paneId, entry] of this._paneStates.entries()) {
      const wrongPid = Boolean(pidStr && entry.tmuxServerPid && entry.tmuxServerPid !== pidStr);
      const predatesServer = Boolean(hasStartedAt && (entry.updatedAt || 0) < startedAtMs - 2000);
      const strictMismatch = Boolean(strict && (!pidStr || entry.tmuxServerPid !== pidStr));
      if (wrongPid || predatesServer || strictMismatch) {
        this._paneStates.delete(paneId);
        removed += 1;
      }
    }
    if (removed > 0) this._schedulePersist();
    return removed;
  }

  pruneMissingPanes(livePaneIds, { beforeTimestamp = Infinity } = {}) {
    if (!(livePaneIds instanceof Set)) return 0;
    let removed = 0;
    for (const [paneId, entry] of this._paneStates.entries()) {
      if (!livePaneIds.has(paneId) && (entry.updatedAt || 0) < beforeTimestamp) {
        this._paneStates.delete(paneId);
        removed += 1;
      }
    }
    if (removed > 0) this._schedulePersist();
    return removed;
  }

  pruneStaleStates(maxAgeMs = 3_600_000) {
    const now = this._now();
    let removed = 0;
    for (const [paneId, entry] of this._paneStates.entries()) {
      if (now - entry.updatedAt > maxAgeMs) {
        this._paneStates.delete(paneId);
        removed += 1;
      }
    }
    if (removed > 0) this._schedulePersist();
  }

  _updatePaneState(event, now, knownMainId = '') {
    const paneId = event.paneId;
    const existing = this._paneStates.get(paneId);
    const serverChanged = isServerChanged(existing, event);
    const beforeKey = (existing && !serverChanged) ? persistedEntrySemanticKey(existing) : null;
    const prev = (existing && !serverChanged) ? existing : {
      paneId,
      tmuxServerPid: '',
      serverInstance: '',
      agentType: '',
      source: '',
      origin: event.origin || 'hook',
      state: '',
      status: 'idle',
      mainStatus: 'idle',
      mainOutcome: '',
      heldByChildWork: false,
      workingMode: '',
      event: '',
      reason: '',
      progress: null,
      blockKind: '',
      model: '',
      prompt: '',
      interactivePrompt: '',
      interactiveKind: '',
      mainConversationId: '',
      toolName: '',
      lastMessage: '',
      subagents: new Map(),
      oscChildren: new Map(),
      backgroundTasks: new Set(),
      backgroundCommands: [],
      owedSubagentWakeups: new Map(),
      openFeedbackTools: new Map(),
      swarmWaitParked: false,
      swarmWaitParkedChildren: new Set(),
      agySubagentParent: '',
      helpersIdleAt: 0,
      permissionInputClean: false,
      lastEscapeAt: 0,
      interruptIntentAt: 0,
      pendingTurnDoneNotification: false,
      interrupted: false,
      asyncAttention: false,
      asyncAttentionAt: 0,
      session: '',
      sessionId: '',
      windowId: '',
      windowIndex: null,
      cwd: '',
      updatedAt: now,
    };

    const eventNameLower = String(event.event || '').toLowerCase();
    const isAgy = event.agentType === 'antigravity'
      || prev.agentType === 'antigravity'
      || String(event.source || '').toLowerCase() === 'antigravity';
    const isSubagentStart = eventNameLower === 'subagentstart' || eventNameLower === 'subagent_start';
    const isSubagentStop = eventNameLower === 'subagentstop' || eventNameLower === 'subagent_stop';
    const isTeammateIdle = eventNameLower === 'teammateidle' || eventNameLower === 'teammate_idle';
    const isOscChildUpdate = event.state === 'subagent_updated' || eventNameLower === 'osc_child_update';
    const isPreTool = eventNameLower === 'pretooluse' || eventNameLower === 'pre_tool_use' || eventNameLower === 'beforetool';
    const isPostTool = eventNameLower === 'posttooluse' || eventNameLower === 'post_tool_use' || eventNameLower === 'aftertool'
      || eventNameLower === 'posttoolusefailure' || eventNameLower === 'post_tool_use_failure';
    const isUserTurnEvent = USER_TURN_EVENTS.has(eventNameLower);
    const isPromptSubmit = eventNameLower === 'userpromptsubmit'
      || eventNameLower === 'user_prompt_submit'
      || eventNameLower === 'preinvocation'
      || eventNameLower === 'pre_invocation'
      || eventNameLower === 'beforeagent';
    const keepAsyncAttention = Boolean(
      prev.asyncAttention
      && prev.status === 'permission'
      && event.state === 'agent_running'
      && !isUserTurnEvent,
    );

    // Sync OSC 7501 child records when carried on terminal events
    if (Array.isArray(event.oscChildren)) {
      prev.oscChildren.clear();
      for (const child of event.oscChildren) {
        if (!child?.id) continue;
        prev.oscChildren.set(child.id, { state: child.state || 'working', updatedAt: now });
      }
    }

    // Apply Claude background_tasks / session_crons inventory when present on Stop / SubagentStop
    const bgInv = event.backgroundTasks;
    if (bgInv && bgInv.present) {
      const runningSet = new Set(bgInv.runningAgentIds);
      const endedSet = new Set(bgInv.endedAgentIds);
      for (const id of runningSet) {
        if (!prev.subagents.has(id)) {
          prev.subagents.set(id, { state: 'working', updatedAt: now });
        }
      }
      for (const id of endedSet) {
        prev.subagents.delete(id);
      }
      // Reconcile non-agent background tasks (shells / crons)
      prev.backgroundTasks.clear();
      if (bgInv.hasRunningNonAgentTask) {
        const ids = bgInv.runningNonAgentIds.length ? bgInv.runningNonAgentIds : ['claude-bg-task'];
        for (const id of ids) prev.backgroundTasks.add(id);
      }
      prev.backgroundCommands = bgInv.runningNonAgentCommands.slice(0, 3);
    } else if (bgInv && bgInv.hasRunningNonAgentTask) {
      for (const id of bgInv.runningNonAgentIds) prev.backgroundTasks.add(id);
    }

    // Antigravity root tracking: subagent tools, swarm_wait, background run_command, and concurrent openFeedbackTools
    if (isAgy && !isOscChildUpdate) {
      if ((isPreTool || isPostTool) && isAntigravitySubagentTool(event.toolName) && (event.sessionId || prev.mainConversationId)) {
        prev.agySubagentParent = event.sessionId || prev.mainConversationId;
      }
      if (isAntigravitySwarmWaitTool(event.toolName)) {
        if (isPreTool) prev.swarmWaitParked = true;
        else if (isPostTool) prev.swarmWaitParked = !event.isError;
      }
      if (isPromptSubmit) {
        prev.swarmWaitParked = false;
        prev.helpersIdleAt = 0;
        prev.openFeedbackTools.clear();
        for (const taskKey of Array.from(prev.backgroundTasks)) {
          if (taskKey.startsWith('agy-schedule:')) prev.backgroundTasks.delete(taskKey);
        }
        if (prev.backgroundTasks.size === 0) prev.backgroundCommands = [];
      } else if (!(event.stopStillBusy || prev.swarmWaitParked)) {
        prev.helpersIdleAt = 0;
      }
      const agyLowerTool = String(event.toolName || '').toLowerCase();
      if (agyLowerTool === 'run_command' && (isPreTool || isPostTool)) {
        const cmdKey = `agy-cmd:${event.toolCallId || (event.stepIdx !== null ? event.stepIdx : 'default')}`;
        if (isPreTool) {
          prev.backgroundTasks.add(cmdKey);
          if (event.backgroundCommandLabel && !prev.backgroundCommands.includes(event.backgroundCommandLabel)) {
            prev.backgroundCommands = [event.backgroundCommandLabel, ...prev.backgroundCommands].slice(0, 3);
          }
        } else {
          prev.backgroundTasks.delete(cmdKey);
          if (prev.backgroundTasks.size === 0) prev.backgroundCommands = [];
        }
      } else if (agyLowerTool === 'schedule' && (isPreTool || isPostTool)) {
        // schedule returns immediately as a background task; only an error PostToolUse clears it.
        const schedKey = `agy-schedule:${event.toolCallId || (event.stepIdx !== null ? event.stepIdx : 'default')}`;
        if (isPreTool || !event.isError) {
          const alreadyTracked = prev.backgroundTasks.has(schedKey);
          prev.backgroundTasks.add(schedKey);
          const schedLabel = event.backgroundCommandLabel || 'scheduled timer';
          const isFallbackOnTracked = alreadyTracked && schedLabel === 'scheduled timer';
          if (!isFallbackOnTracked && !prev.backgroundCommands.includes(schedLabel)) {
            prev.backgroundCommands = [schedLabel, ...prev.backgroundCommands].slice(0, 3);
          }
        } else {
          prev.backgroundTasks.delete(schedKey);
          if (prev.backgroundTasks.size === 0) prev.backgroundCommands = [];
        }
      }
      if (isPreTool && event.stepIdx !== null) {
        for (const [k, v] of prev.openFeedbackTools.entries()) {
          if (v.stepIdx !== null && v.stepIdx < event.stepIdx) {
            prev.openFeedbackTools.delete(k);
          }
        }
      }
      if (isAntigravityFeedbackTool(event.toolName)) {
        const fKey = feedbackCallKey(event);
        if (isPreTool || event.state === 'waiting_attention') {
          prev.openFeedbackTools.delete(fKey);
          prev.openFeedbackTools.set(fKey, {
            toolName: event.toolName,
            stepIdx: event.stepIdx,
            interactivePrompt: event.interactivePrompt || '',
            interactiveKind: event.interactiveKind || (String(event.toolName).toLowerCase() === 'ask_question' ? 'question' : 'approval'),
            reason: event.reason || '',
          });
        } else if (isPostTool) {
          if (!prev.openFeedbackTools.delete(fKey)) {
            for (const [k, v] of prev.openFeedbackTools.entries()) {
              if (String(v.toolName || '').toLowerCase() === String(event.toolName || '').toLowerCase()) {
                prev.openFeedbackTools.delete(k);
                break;
              }
            }
          }
        }
      }
    }

    const prevStatusBefore = prev.status;
    if (isPromptSubmit) {
      prev.pendingTurnDoneNotification = false;
      prev.interruptIntentAt = 0;
      prev.lastEscapeAt = 0;
    }

    if (isOscChildUpdate) {
      // Child-only OSC 7501 update keeps lead mainStatus untouched and only re-folds.
      if (!prev.mainStatus) prev.mainStatus = 'idle';
    } else if (isSubagentStart) {
      const id = event.agentId || `sub-${now}-${prev.subagents.size + 1}`;
      prev.subagents.set(id, { state: 'working', agentType: event.agentType || '', updatedAt: now });
      prev.owedSubagentWakeups.delete(id);
      if (prev.mainStatus === 'idle' || !prev.mainStatus) {
        prev.mainStatus = 'working';
      }
    } else if (isSubagentStop || isTeammateIdle) {
      const targetId = isTeammateIdle ? event.teammateName : event.agentId;
      if (targetId) {
        prev.subagents.delete(targetId);
        // When Claude emits SubagentStop while background_tasks still lists this agent as running,
        // hold briefly until the <task-notification> wakes the lead (~100ms).
        if (isSubagentStop && bgInv?.present && bgInv.runningAgentIds.includes(targetId)) {
          prev.subagents.delete(targetId);
          prev.owedSubagentWakeups.set(targetId, now + CLAUDE_OWED_WAKEUP_GRACE_MS);
        }
      } else if (prev.subagents.size > 0) {
        const first = prev.subagents.keys().next().value;
        prev.subagents.delete(first);
      }
      if (!prev.mainStatus || prev.mainStatus === 'idle') {
        prev.mainStatus = 'working';
      }
    } else if (keepAsyncAttention) {
      // Background tool calls continue while async user input remains queued; keep permission state.
      prev.mainStatus = 'permission';
      prev.asyncAttention = true;
    } else if (event.stopStillBusy && isAgy) {
      // Antigravity Stop(fullyIdle=false): lead ended its turn while helpers or background commands still run.
      prev.openFeedbackTools.clear();
      const hasHelpers = prev.subagents.size > 0 || Boolean(prev.agySubagentParent) || prev.swarmWaitParked;
      if (hasHelpers) {
        prev.mainStatus = 'done';
        prev.mainOutcome = 'success';
      } else if (prev.backgroundTasks.size > 0) {
        prev.mainStatus = 'done';
        prev.mainOutcome = 'success';
      } else {
        prev.mainStatus = 'working';
      }
    } else {
      if (event.state === 'agent_running') {
        prev.mainStatus = 'working';
        prev.mainOutcome = '';
      } else if (event.state === 'session_started') {
        prev.mainStatus = 'idle';
        prev.mainOutcome = '';
      } else if (event.state === 'waiting_attention') {
        prev.mainStatus = 'permission';
        prev.permissionInputClean = true;
      } else if (event.state === 'failed') {
        prev.mainStatus = 'failed';
        prev.mainOutcome = 'failure';
      } else if (event.state === 'agent_stopped') {
        prev.mainStatus = event.interrupted ? 'interrupted' : 'done';
        prev.mainOutcome = event.interrupted ? 'cancellation' : 'success';
      } else if (event.state === 'session_ended' || event.state === 'process_exited') {
        prev.mainStatus = 'session_ended';
        prev.mainOutcome = '';
        prev.subagents.clear();
        prev.oscChildren.clear();
        prev.backgroundTasks.clear();
        prev.backgroundCommands = [];
        prev.owedSubagentWakeups.clear();
        prev.openFeedbackTools.clear();
        prev.swarmWaitParked = false;
        prev.swarmWaitParkedChildren.clear();
        prev.agySubagentParent = '';
        prev.helpersIdleAt = 0;
        prev.pendingTurnDoneNotification = false;
      }

      if (event.state === 'waiting_attention' && event.asyncAttention) {
        prev.asyncAttention = true;
        prev.asyncAttentionAt = now;
      } else if (
        isUserTurnEvent
        || event.state === 'session_started'
        || event.state === 'agent_stopped'
        || event.state === 'failed'
        || event.state === 'session_ended'
        || event.state === 'process_exited'
      ) {
        prev.asyncAttention = false;
        prev.asyncAttentionAt = 0;
      }

      if (event.state === 'session_started') {
        prev.subagents.clear();
        prev.oscChildren.clear();
        prev.backgroundTasks.clear();
        prev.backgroundCommands = [];
        prev.owedSubagentWakeups.clear();
        prev.openFeedbackTools.clear();
        prev.swarmWaitParked = false;
        prev.swarmWaitParkedChildren.clear();
        prev.agySubagentParent = '';
        prev.helpersIdleAt = 0;
        prev.pendingTurnDoneNotification = false;
        prev.permissionInputClean = false;
      } else if (event.state === 'agent_stopped' || event.state === 'failed') {
        prev.openFeedbackTools.clear();
        prev.permissionInputClean = false;
        prev.interruptIntentAt = 0;
        // Claude/Codex Stop never retires surviving subagents, but Antigravity's non-busy,
        // non-swarm_wait Stop (fullyIdle=true) is explicitly terminal for its helpers/swarm workers.
        if (isAgy && (!prev.swarmWaitParked || event.interrupted || event.state === 'failed')) {
          prev.subagents.clear();
          prev.swarmWaitParkedChildren.clear();
          prev.agySubagentParent = '';
          prev.helpersIdleAt = 0;
          prev.swarmWaitParked = false;
          const keepSchedules = event.state === 'agent_stopped' && !event.interrupted;
          for (const taskKey of Array.from(prev.backgroundTasks)) {
            if (!keepSchedules || !taskKey.startsWith('agy-schedule:')) {
              prev.backgroundTasks.delete(taskKey);
            }
          }
          if (prev.backgroundTasks.size === 0) prev.backgroundCommands = [];
        }
      }
    }

    // Re-assert open concurrent Antigravity feedback tool (ask_question > ask_permission) over unrelated tool churn.
    const activeFeedback = isAgy && !isTerminalLeadStatus(prev.mainStatus) && prev.mainStatus !== 'idle' && prev.mainStatus !== 'session_ended'
      ? pickActiveFeedbackTool(prev.openFeedbackTools)
      : null;
    if (activeFeedback) {
      prev.mainStatus = 'permission';
      prev.toolName = activeFeedback.toolName;
      prev.interactivePrompt = activeFeedback.interactivePrompt;
      prev.interactiveKind = activeFeedback.interactiveKind;
      if (activeFeedback.reason) prev.reason = activeFeedback.reason;
    }

    if (event.agentType) prev.agentType = event.agentType;
    if (event.source && event.source !== 'agent') prev.source = event.source;
    else if (!prev.source && event.source) prev.source = event.source;

    // Fold lead status with surviving subagents and background tasks.
    if (event.stopStillBusy && isAgy && prev.mainStatus === 'done' && (prev.subagents.size > 0 || prev.agySubagentParent || prev.swarmWaitParked)) {
      prev.status = 'working';
      prev.state = 'agent_running';
      prev.heldByChildWork = true;
      prev.workingMode = '';
    } else {
      this._foldPaneEntry(prev, now);
    }

    const keepFeedbackAttention = Boolean(activeFeedback);
    if (!keepAsyncAttention && !keepFeedbackAttention) {
      if (!isOscChildUpdate) prev.origin = event.origin || 'hook';
      if (event.state === 'session_started') {
        prev.reason = '';
        prev.progress = null;
        prev.blockKind = '';
        prev.toolName = '';
        prev.lastMessage = '';
      } else if (event.state === 'agent_running' && !event.stopStillBusy) {
        if (!event.reason) prev.reason = '';
        if (event.progress == null) prev.progress = null;
        if (!event.blockKind) prev.blockKind = '';
        if ((isPromptSubmit || prevStatusBefore !== 'working') && !event.lastMessage) {
          prev.lastMessage = '';
        }
        if (isPromptSubmit) prev.owedSubagentWakeups.clear();
      } else if (event.state === 'waiting_attention') {
        prev.blockKind = event.blockKind || '';
        if (!event.reason) prev.reason = '';
        if (event.blockKind === 'auth' && !event.lastMessage) {
          prev.lastMessage = '';
        }
      } else if (!isSubagentStart && !isSubagentStop && !isTeammateIdle && !isOscChildUpdate) {
        if (!event.blockKind) prev.blockKind = '';
      }
      if (event.reason && !isOscChildUpdate) prev.reason = event.reason;
      if (event.progress != null && !isOscChildUpdate) prev.progress = event.progress;
      if (event.blockKind && !isOscChildUpdate) prev.blockKind = event.blockKind;
    }

    prev.event = (keepAsyncAttention || keepFeedbackAttention) ? prev.event : event.event;
    if (event.model) prev.model = event.model;
    if (isPromptSubmit && event.prompt) prev.prompt = event.prompt;
    else if (event.prompt && !prev.prompt) prev.prompt = event.prompt;
    if (
      isAgy
      && event.sessionId
      && (
        eventNameLower === 'sessionstart'
        || eventNameLower === 'session_start'
        || eventNameLower === 'preinvocation'
        || eventNameLower === 'pre_invocation'
        || event.hasUserInput
        || isAntigravitySubagentTool(event.toolName)
        || (knownMainId && event.sessionId === knownMainId)
      )
    ) {
      if (prev.mainConversationId && prev.mainConversationId !== event.sessionId) {
        prev.subagents.clear();
        prev.backgroundTasks.clear();
        prev.backgroundCommands = [];
        prev.openFeedbackTools.clear();
        prev.swarmWaitParked = false;
        prev.swarmWaitParkedChildren.clear();
        prev.agySubagentParent = '';
        prev.helpersIdleAt = 0;
      }
      prev.mainConversationId = event.sessionId;
    }
    if (!keepFeedbackAttention) {
      if (event.state === 'waiting_attention') {
        if (event.interactiveKind) prev.interactiveKind = event.interactiveKind;
        if (event.interactivePrompt) prev.interactivePrompt = event.interactivePrompt;
      } else if (!keepAsyncAttention && !isSubagentStart && !isSubagentStop && !isTeammateIdle && !isOscChildUpdate) {
        prev.interactivePrompt = '';
        prev.interactiveKind = '';
      }
      if (event.toolName && !isOscChildUpdate) prev.toolName = event.toolName;
    }
    if (event.lastMessage && !isOscChildUpdate) prev.lastMessage = event.lastMessage;
    prev.interrupted = Boolean(prev.status === 'interrupted' || (event.state === 'agent_stopped' && event.interrupted));
    if (event.session) prev.session = event.session;
    if (event.state === 'session_ended' || event.state === 'process_exited') {
      prev.sessionId = '';
      prev.mainConversationId = '';
    } else if (event.sessionId) {
      prev.sessionId = event.sessionId;
    }
    if (event.windowId) prev.windowId = event.windowId;
    if (event.windowIndex !== null && event.windowIndex !== undefined) prev.windowIndex = event.windowIndex;
    if (event.cwd) prev.cwd = event.cwd;
    if (event.tmuxServerPid) prev.tmuxServerPid = event.tmuxServerPid;
    if (event.serverInstance) prev.serverInstance = event.serverInstance;
    prev.updatedAt = now;

    this._paneStates.set(paneId, prev);
    if (beforeKey === null || persistedEntrySemanticKey(prev) !== beforeKey) {
      this._schedulePersist();
    }
  }

  _prune(now) {
    const maxTtl = Math.max(...Object.values(DEDUPE_WINDOWS), DEFAULT_DEDUPE_MS);
    for (const [key, value] of this._seen.entries()) {
      if (now - value.timestamp > maxTtl) this._seen.delete(key);
    }
    for (const [key, value] of this._seenLocations.entries()) {
      if (now - value.timestamp > maxTtl) this._seenLocations.delete(key);
    }
  }
}
