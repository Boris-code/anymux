import { DONE_FRESH_MS, normalizeAgentType } from './agent-status.js';
import { normalizeProviderHookInput, shouldIgnoreHookPayload } from './agent-hooks/provider-rules.js';
import {
  ANTIGRAVITY_ASK_PERMISSION_DEBOUNCE_MS,
  CLAUDE_OWED_WAKEUP_GRACE_MS,
  classifyChildWorkLiveness,
  classifyInterruptInputIntent,
  evaluateInterruptIntent,
  foldLeadWithChildWork,
  isAntigravityConversationUuid,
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
import { createAntigravitySubagentResolver, extractAntigravitySwarmWorkerName } from './agent-hooks/subagent-metadata.js';

const AGENT_STATE_STORE_VERSION = 1;
export const PERSIST_DEBOUNCE_MS = 2_000;
const PERSIST_MAX_PANES = 512;
const PERSIST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SUBAGENT_META_PER_PANE = 64;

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
  tui_conversation: 'session_started',
  TuiConversationChanged: 'session_started',
  tui_conversation_changed: 'session_started',
  status_clear: 'session_started',
  idle: 'session_started',
  PostCompact: 'post_compact',
  post_compact: 'post_compact',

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

function normalizeSubagentIdentity({ name = '', role = '' } = {}) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanRole = typeof role === 'string' ? role.trim() : '';
  const nameWorker = extractAntigravitySwarmWorkerName(cleanName);
  if (nameWorker) {
    return {
      name: nameWorker,
      role: cleanRole && !extractAntigravitySwarmWorkerName(cleanRole) ? cleanRole : 'worker',
    };
  }
  const roleWorker = extractAntigravitySwarmWorkerName(cleanRole);
  if (roleWorker) {
    return { name: cleanName || roleWorker, role: 'worker' };
  }
  return { name: cleanName, role: cleanRole };
}

function recordSubagentMeta(entry, spawned, maxEntries = MAX_SUBAGENT_META_PER_PANE) {
  if (!entry || !spawned?.id) return false;
  if (!(entry.subagentMetaById instanceof Map)) {
    entry.subagentMetaById = new Map();
  }
  const existing = entry.subagentMetaById.get(spawned.id) || {};
  const ident = normalizeSubagentIdentity({
    name: spawned.name || existing.name || '',
    role: spawned.role || existing.role || '',
  });
  const merged = {
    id: spawned.id,
    name: truncateText(ident.name, 80),
    role: truncateText(ident.role, 80),
    task: truncateText(spawned.task || existing.task || '', 100),
  };
  if (entry.subagentMetaById.has(spawned.id)) {
    entry.subagentMetaById.delete(spawned.id);
  }
  entry.subagentMetaById.set(spawned.id, merged);
  while (entry.subagentMetaById.size > maxEntries) {
    const oldest = entry.subagentMetaById.keys().next().value;
    if (oldest === undefined) break;
    entry.subagentMetaById.delete(oldest);
  }

  let updatedExistingChild = false;
  if (entry.subagents instanceof Map && entry.subagents.has(spawned.id)) {
    const child = entry.subagents.get(spawned.id);
    if (child && typeof child === 'object') {
      const nextChild = { ...child };
      if (!nextChild.name && merged.name) {
        nextChild.name = merged.name;
        updatedExistingChild = true;
      }
      if (!nextChild.role && merged.role) {
        nextChild.role = merged.role;
        updatedExistingChild = true;
      }
      if (!nextChild.task && merged.task) {
        nextChild.task = merged.task;
        updatedExistingChild = true;
      }
      if (updatedExistingChild) {
        entry.subagents.set(spawned.id, nextChild);
      }
    }
  }
  return updatedExistingChild;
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
  const toolDetail = truncateText(firstString(raw.toolDetail, raw.tool_detail), 80);
  const toolCallId = firstString(raw.toolCallId, raw.toolUseId, raw.tool_use_id, raw.callId, raw.call_id, raw.toolCall?.id, raw.toolCall?.callId);
  const rawStepIdx = raw.stepIdx ?? raw.step_idx;
  const stepIdx = typeof rawStepIdx === 'number' && Number.isFinite(rawStepIdx) ? rawStepIdx : null;
  const agentId = firstString(raw.agent_id, raw.agentId, raw.subagent_id);
  const teammateName = firstString(raw.teammate_name, raw.teammateName);
  const subagentName = firstString(raw.agent_name, raw.agentName, raw.subagent_name, teammateName);
  const subagentRole = firstString(raw.agent_role, raw.agentRole, raw.role, raw.agent_type);
  const subagentLabel = firstString(raw.subagent_label, raw.subagentLabel, raw.label, raw.description);
  const subagentTask = truncateText(firstString(raw.subagentTask, raw.subagent_task, raw.task), 100);
  const rawSpawned = asObject(raw.spawnedSubagent);
  const spawnedId = firstString(rawSpawned.id, rawSpawned.conversation_id, rawSpawned.conversationId);
  const spawnedSubagent = spawnedId
    ? {
        id: spawnedId,
        name: truncateText(firstString(rawSpawned.name), 80),
        role: truncateText(firstString(rawSpawned.role), 80),
        task: truncateText(firstString(rawSpawned.task), 100),
      }
    : null;
  const trigger = firstString(raw.trigger).toLowerCase();
  const agentState = firstString(raw.agent_state, raw.agentState).toLowerCase();
  const isTuiConversation = /^(?:tui_conversation|tuiconversationchanged|tui_conversation_changed)$/i.test(event);
  const isPostCompact = baseState === 'post_compact' || /^(?:postcompact|post_compact)$/i.test(event);
  const isManualPostCompact = isPostCompact && trigger === 'manual';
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
  const state = isManualPostCompact
    ? 'agent_stopped'
    : (baseState === 'agent_stopped' && (/^error$/i.test(terminationReason) || Boolean(errorText))
        ? 'failed'
        : baseState);
  const sessionBoundary = Boolean(raw.sessionBoundary || isTuiConversation || isManualPostCompact);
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
    toolDetail,
    toolCallId,
    stepIdx,
    lastMessage,
    agentId,
    teammateName,
    subagentName,
    subagentRole,
    subagentLabel,
    subagentTask,
    spawnedSubagent,
    trigger,
    agentState,
    sessionBoundary,
    debouncedApproval: Boolean(raw.debouncedApproval),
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
      const st = child?.state || child?.status || 'working';
      if (child && st !== 'idle' && st !== 'done') {
        out.push({
          id,
          state: st,
          status: st,
          ...(child.agentType ? { agentType: child.agentType } : {}),
          ...(child.name ? { name: child.name } : {}),
          ...(child.label ? { label: child.label } : {}),
          ...(child.role ? { role: child.role } : {}),
          ...(child.task ? { task: child.task } : {}),
          ...(child.prompt ? { prompt: child.prompt } : {}),
          ...(child.toolName ? { toolName: child.toolName } : {}),
          ...(child.toolDetail ? { toolDetail: child.toolDetail } : {}),
          ...(child.startedAt ? { startedAt: child.startedAt } : {}),
          ...(child.updatedAt ? { updatedAt: child.updatedAt } : {}),
        });
      }
    }
  }
  if (entry.oscChildren instanceof Map) {
    for (const [id, child] of entry.oscChildren.entries()) {
      const st = child?.state || child?.status || 'working';
      if (child && st !== 'idle' && st !== 'done') {
        out.push({
          id,
          state: st,
          status: st,
          ...(child.startedAt ? { startedAt: child.startedAt } : {}),
          ...(child.updatedAt ? { updatedAt: child.updatedAt } : {}),
          source: 'osc7501',
        });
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
    sessionBoundary: Boolean(entry.sessionBoundary),
    pendingApprovalDebounce: Boolean(entry.pendingApprovalDebounce),
    stateStartedAt: Number(entry.stateStartedAt || entry.updatedAt || 0) || 0,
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
    subagents: entry.subagents instanceof Map
      ? [...entry.subagents.entries()].map(([id, child]) => [id, {
          state: String(child?.state || 'working'),
          ...(child?.agentType ? { agentType: String(child.agentType) } : {}),
          ...(child?.name ? { name: String(child.name) } : {}),
          ...(child?.label ? { label: String(child.label) } : {}),
          ...(child?.role ? { role: String(child.role) } : {}),
          ...(child?.task ? { task: String(child.task) } : {}),
          ...(child?.prompt ? { prompt: String(child.prompt) } : {}),
          ...(child?.toolName ? { toolName: String(child.toolName) } : {}),
          ...(child?.toolDetail ? { toolDetail: String(child.toolDetail) } : {}),
          startedAt: Number(child?.startedAt || child?.updatedAt || entry.updatedAt || 0) || 0,
          updatedAt: Number(child?.updatedAt || entry.updatedAt || 0) || 0,
        }])
      : [],
    oscChildren: entry.oscChildren instanceof Map ? [...entry.oscChildren.entries()] : [],
    backgroundTasks: entry.backgroundTasks instanceof Set ? [...entry.backgroundTasks] : [],
    backgroundCommands: Array.isArray(entry.backgroundCommands) ? entry.backgroundCommands.slice(0, 3) : [],
    openFeedbackTools: entry.openFeedbackTools instanceof Map ? [...entry.openFeedbackTools.entries()] : [],
    stateBeforeWait: entry.stateBeforeWait && typeof entry.stateBeforeWait === 'object' ? { ...entry.stateBeforeWait } : null,
    sessionBoundary: Boolean(entry.sessionBoundary),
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
    stateStartedAt: Number(entry.stateStartedAt || entry.updatedAt || 0) || 0,
    updatedAt: Number(entry.updatedAt || 0) || 0,
  };
}

function persistedEntrySemanticKey(entry) {
  if (!entry) return '';
  const serialized = serializePersistedEntry(entry);
  serialized.updatedAt = 0;
  serialized.stateStartedAt = 0;
  serialized.subagents = serialized.subagents.map(([id, info]) => [
    id,
    info?.state || 'working',
    info?.agentType || '',
    info?.name || '',
    info?.role || '',
    info?.task || '',
  ]);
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
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[0]) continue;
      if (pair[1] && typeof pair[1] === 'object' && !Array.isArray(pair[1])) {
        const subUpdatedAt = Number(pair[1].updatedAt || updatedAt) || updatedAt;
        subagents.set(pair[0], {
          state: String(pair[1].state || 'working'),
          ...(pair[1].agentType ? { agentType: String(pair[1].agentType) } : {}),
          ...(pair[1].name ? { name: String(pair[1].name) } : {}),
          ...(pair[1].label ? { label: String(pair[1].label) } : {}),
          ...(pair[1].role ? { role: String(pair[1].role) } : {}),
          ...(pair[1].task ? { task: truncateText(String(pair[1].task), 100) } : {}),
          ...(pair[1].prompt ? { prompt: String(pair[1].prompt) } : {}),
          ...(pair[1].toolName ? { toolName: String(pair[1].toolName) } : {}),
          ...(pair[1].toolDetail ? { toolDetail: truncateText(String(pair[1].toolDetail), 80) } : {}),
          startedAt: Number(pair[1].startedAt || subUpdatedAt) || subUpdatedAt,
          updatedAt: subUpdatedAt,
        });
      } else if (typeof pair[1] === 'string') {
        const legacyAgentType = typeof pair[2] === 'string' ? pair[2] : '';
        subagents.set(pair[0], {
          state: String(pair[1] || 'working'),
          ...(legacyAgentType ? { agentType: legacyAgentType } : {}),
          startedAt: updatedAt,
          updatedAt,
        });
      }
    }
  }
  const oscChildren = new Map();
  if (Array.isArray(raw.oscChildren)) {
    for (const pair of raw.oscChildren) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0] && pair[1] && typeof pair[1] === 'object') {
        const childUpdatedAt = Number(pair[1].updatedAt || updatedAt) || updatedAt;
        oscChildren.set(pair[0], {
          state: String(pair[1].state || 'working'),
          startedAt: Number(pair[1].startedAt || childUpdatedAt) || childUpdatedAt,
          updatedAt: childUpdatedAt,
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
  const stateBeforeWait = raw.stateBeforeWait && typeof raw.stateBeforeWait === 'object' && !Array.isArray(raw.stateBeforeWait)
    ? {
        mainStatus: String(raw.stateBeforeWait.mainStatus || 'working'),
        mainOutcome: String(raw.stateBeforeWait.mainOutcome || ''),
        interrupted: Boolean(raw.stateBeforeWait.interrupted),
        reason: String(raw.stateBeforeWait.reason || ''),
        lastMessage: String(raw.stateBeforeWait.lastMessage || ''),
      }
    : null;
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
    subagentMetaById: new Map(),
    oscChildren,
    backgroundTasks,
    backgroundCommands: Array.isArray(raw.backgroundCommands) ? raw.backgroundCommands.filter((v) => typeof v === 'string').slice(0, 3) : [],
    owedSubagentWakeups: new Map(),
    openFeedbackTools,
    stateBeforeWait,
    sessionBoundary: Boolean(raw.sessionBoundary),
    pendingApprovalDebounce: false,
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
    stateStartedAt: Number(raw.stateStartedAt || updatedAt) || updatedAt,
    updatedAt,
  };
}

export class AgentEventService {
  constructor({
    notificationStore = null,
    now = () => Date.now(),
    filePath = null,
    persistDebounceMs = PERSIST_DEBOUNCE_MS,
    askPermissionDebounceMs = ANTIGRAVITY_ASK_PERMISSION_DEBOUNCE_MS,
    antigravityBrainDir = '',
    subagentResolver = null,
  } = {}) {
    this.notificationStore = notificationStore;
    this._now = now;
    this._seen = new Map();
    this._seenLocations = new Map();
    this._paneStates = new Map();
    this._subagentResolver = subagentResolver || createAntigravitySubagentResolver({
      brainDir: antigravityBrainDir,
      now,
    });
    const debounceNum = Number(askPermissionDebounceMs);
    this._askPermissionDebounceMs = Number.isFinite(debounceNum) && debounceNum >= 0
      ? debounceNum
      : ANTIGRAVITY_ASK_PERMISSION_DEBOUNCE_MS;
    this._pendingApprovalDebounces = new Map();
    this._deferredListeners = new Set();
    this._store = createRuntimeStateFile({
      filePath,
      debounceMs: persistDebounceMs,
      serialize: () => this._serializeStorePayload(),
    });
    if (filePath) {
      this._loadFromStore();
    }
  }

  onDeferredEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    this._deferredListeners.add(listener);
    return () => {
      this._deferredListeners.delete(listener);
    };
  }

  _cancelApprovalDebounce(paneId) {
    if (!paneId) return false;
    const pending = this._pendingApprovalDebounces.get(paneId);
    if (pending) {
      clearTimeout(pending.timer);
      this._pendingApprovalDebounces.delete(paneId);
    }
    const entry = this._paneStates.get(paneId);
    if (entry && entry.pendingApprovalDebounce) {
      entry.pendingApprovalDebounce = false;
    }
    return Boolean(pending);
  }

  _clearAllApprovalDebounces() {
    for (const [paneId, pending] of this._pendingApprovalDebounces.entries()) {
      clearTimeout(pending.timer);
      const entry = this._paneStates.get(paneId);
      if (entry) entry.pendingApprovalDebounce = false;
    }
    this._pendingApprovalDebounces.clear();
  }

  dispose() {
    this._clearAllApprovalDebounces();
    this.flush();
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
        // Enrich restored Antigravity subagents (including legacy 3-tuple records) from local metadata.
        const isAgyEntry = entry.agentType === 'antigravity' || String(entry.source || '').toLowerCase() === 'antigravity';
        if (isAgyEntry && entry.subagents.size > 0) {
          const rootConversationId = entry.mainConversationId
            || entry.agySubagentParent
            || (isAntigravityConversationUuid(entry.sessionId) ? entry.sessionId : '');
          for (const [childId, child] of entry.subagents.entries()) {
            if (!child || typeof child !== 'object') continue;
            const ident = normalizeSubagentIdentity({ name: child.name, role: child.role });
            let name = ident.name;
            let role = ident.role;
            let task = child.task || '';
            if (rootConversationId && (!name || !role || !task)) {
              const resolved = this._subagentResolver.resolve(rootConversationId, childId);
              if (resolved) {
                if (!name && resolved.name) name = resolved.name;
                if (!role && resolved.role) role = resolved.role;
                if (!task && resolved.task) task = resolved.task;
              }
            }
            if (name !== (child.name || '') || role !== (child.role || '') || task !== (child.task || '')) {
              entry.subagents.set(childId, {
                ...child,
                ...(name ? { name } : {}),
                ...(role ? { role } : {}),
                ...(task ? { task } : {}),
              });
              dirtyHeal = true;
            }
          }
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
    const isTuiConversation = eventNameLower === 'tui_conversation'
      || eventNameLower === 'tuiconversationchanged'
      || eventNameLower === 'tui_conversation_changed';
    const isPostCompact = eventNameLower === 'postcompact' || eventNameLower === 'post_compact';
    const isElicitationResult = eventNameLower === 'elicitationresult' || eventNameLower === 'elicitation_result';

    // Auto/non-manual PostCompact stays mid-turn and must not alter active status.
    if (isPostCompact && event.trigger !== 'manual') {
      return { event, ignored: true, duplicate: false, notification: null };
    }

    // Silent Antigravity TUI conversation switch (/resume, /clear): require idle + valid UUID + changed id.
    if (isTuiConversation) {
      if (!isAntigravityConversationUuid(event.sessionId) || (event.agentState && event.agentState !== 'idle')) {
        return { event, ignored: true, duplicate: false, notification: null };
      }
      const currentSessionId = prevPane?.mainConversationId || prevPane?.sessionId || '';
      if (currentSessionId && currentSessionId === event.sessionId) {
        return { event, ignored: true, duplicate: false, notification: null };
      }
    }

    const isAgy = event.agentType === 'antigravity' || String(event.source || '').toLowerCase() === 'antigravity';
    const knownMainId = prevPane?.mainConversationId
      || firstString(input?.knownMainConversationId, input?.paneMainConversationId);
    const isChildConversation = Boolean(
      !isTuiConversation
      && event.sessionId
      && (
        (event.rootConversationId && event.rootConversationId !== event.sessionId)
        || (event.parentConversationId && event.parentConversationId !== event.sessionId)
      ),
    );
    const isSidechainConversation = Boolean(
      !isTuiConversation
      && knownMainId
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
        if (event.spawnedSubagent) {
          recordSubagentMeta(prevPane, event.spawnedSubagent);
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
          const existingChild = prevPane.subagents.get(event.sessionId) || {};
          const cachedMeta = prevPane.subagentMetaById?.get(event.sessionId) || null;
          const eventIdent = normalizeSubagentIdentity({ name: event.subagentName, role: event.subagentRole });
          const existingIdent = normalizeSubagentIdentity({ name: existingChild.name, role: existingChild.role });
          const metaIdent = normalizeSubagentIdentity({ name: cachedMeta?.name, role: cachedMeta?.role });
          let name = firstString(eventIdent.name, existingIdent.name, metaIdent.name);
          let role = firstString(eventIdent.role, existingIdent.role, metaIdent.role);
          let task = firstString(event.subagentTask, existingChild.task, cachedMeta?.task);
          const rootId = event.rootConversationId
            || prevPane.mainConversationId
            || event.parentConversationId
            || knownMainId
            || prevPane.agySubagentParent
            || (isAntigravityConversationUuid(prevPane.sessionId) ? prevPane.sessionId : '');
          if (rootId && (!name || !role || !task)) {
            const resolved = this._subagentResolver.resolve(rootId, event.sessionId);
            if (resolved) {
              if (!name && resolved.name) name = resolved.name;
              if (!role && resolved.role) role = resolved.role;
              if (!task && resolved.task) task = resolved.task;
            }
          }
          const label = firstString(event.subagentLabel, existingChild.label);
          const hookEventLower = String(event.hookEventName || '').toLowerCase();
          const isChildPreTool = eventNameLower === 'pretooluse'
            || eventNameLower === 'pre_tool_use'
            || eventNameLower === 'beforetool'
            || hookEventLower === 'pretooluse'
            || hookEventLower === 'pre_tool_use'
            || hookEventLower === 'beforetool';
          let nextToolDetail;
          if (isChildPreTool && event.toolName) {
            nextToolDetail = event.toolDetail || '';
          } else if (event.toolDetail) {
            nextToolDetail = event.toolDetail;
          } else if (event.toolName && existingChild.toolName && event.toolName !== existingChild.toolName) {
            nextToolDetail = '';
          } else {
            nextToolDetail = existingChild.toolDetail || '';
          }
          const nextChild = {
            ...existingChild,
            state: childState,
            startedAt: existingChild.startedAt || now,
            updatedAt: now,
          };
          if (name) nextChild.name = name;
          if (label) nextChild.label = label;
          if (role) nextChild.role = role;
          if (task) nextChild.task = task;
          if (event.prompt || existingChild.prompt) nextChild.prompt = event.prompt || existingChild.prompt;
          if (event.toolName || existingChild.toolName) nextChild.toolName = event.toolName || existingChild.toolName;
          if (nextToolDetail) nextChild.toolDetail = nextToolDetail;
          else delete nextChild.toolDetail;
          prevPane.subagents.set(event.sessionId, nextChild);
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
      && !isPostCompact
      && prevPane?.interruptIntentAt > 0
      && now - prevPane.interruptIntentAt <= 3_000
    ) {
      event.interrupted = true;
    }

    const prevStatusBeforeUpdate = prevPane?.status || '';
    const wasHeldByChild = Boolean(prevPane?.heldByChildWork);
    if (event.paneId) {
      this._updatePaneState(event, now, knownMainId, { isExistingPane: Boolean(prevPane) });
    }

    const updatedPane = event.paneId ? this._paneStates.get(event.paneId) : null;
    if (isElicitationResult && updatedPane) {
      event.state = updatedPane.state;
      event.priority = STATE_PRIORITY[event.state] || 0;
    }

    // Cancel any armed ask_permission debounce once the pane is no longer waiting on ask_permission.
    if (
      event.paneId
      && this._pendingApprovalDebounces.has(event.paneId)
      && (
        !updatedPane
        || updatedPane.status !== 'permission'
        || String(updatedPane.toolName || '').toLowerCase() !== 'ask_permission'
      )
    ) {
      this._cancelApprovalDebounce(event.paneId);
    }

    if (
      event.paneId
      && this.notificationStore?.markReadByPane
      && (
        (updatedPane?.status === 'working' && !keepAsyncAttention && !event.stopStillBusy)
        || (event.state === 'session_started' && prevStatusBeforeUpdate === 'permission')
        || (isElicitationResult && prevStatusBeforeUpdate === 'permission')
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
      if (effectiveNotify && updatedPane.mainStatus === 'done' && !event.sessionBoundary) {
        updatedPane.pendingTurnDoneNotification = true;
      }
      return { event, duplicate: false, notification: null, heldByChildWork: true };
    }

    // Session boundaries (manual PostCompact, silent TUI conversation switch) and ElicitationResult restore
    // never emit completion notifications.
    if (isElicitationResult || event.sessionBoundary) {
      return { event, duplicate: false, notification: null };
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

    // Debounce Antigravity PreToolUse(ask_permission) for 350ms to avoid flash notifications under [AUTO].
    // ask_question is never debounced and fires immediately.
    const shouldDebounceApproval = Boolean(
      event.debouncedApproval
      && !replayMode
      && event.paneId
      && this._askPermissionDebounceMs > 0
      && updatedPane
      && updatedPane.status === 'permission'
      && String(updatedPane.toolName || '').toLowerCase() === 'ask_permission',
    );
    if (shouldDebounceApproval) {
      const paneId = event.paneId;
      const prevPending = this._pendingApprovalDebounces.get(paneId);
      if (prevPending) {
        clearTimeout(prevPending.timer);
      }
      updatedPane.pendingApprovalDebounce = true;
      const pendingEvent = { ...notifyEvent };
      const timer = setTimeout(() => {
        this._pendingApprovalDebounces.delete(paneId);
        const liveEntry = this._paneStates.get(paneId);
        if (
          !liveEntry
          || !liveEntry.pendingApprovalDebounce
          || liveEntry.status !== 'permission'
          || String(liveEntry.toolName || '').toLowerCase() !== 'ask_permission'
        ) {
          return;
        }
        liveEntry.pendingApprovalDebounce = false;
        const fireNow = this._now();
        liveEntry.updatedAt = fireNow;
        liveEntry.stateStartedAt = fireNow;
        this._schedulePersist();
        const committed = this._commitNotification(
          { ...pendingEvent, timestamp: fireNow },
          fireNow,
          { effectiveNotify, recordDedupe },
        );
        for (const listener of this._deferredListeners) {
          try {
            listener(committed);
          } catch {
            // Listener failures must not break timer settlement.
          }
        }
      }, this._askPermissionDebounceMs);
      timer.unref?.();
      this._pendingApprovalDebounces.set(paneId, { timer, event: pendingEvent });
      return { event: notifyEvent, duplicate: false, notification: null, debounced: true };
    }

    return this._commitNotification(notifyEvent, now, { effectiveNotify, recordDedupe });
  }

  _commitNotification(notifyEvent, now, { effectiveNotify = true, recordDedupe = true } = {}) {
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
    this._cancelApprovalDebounce(paneId);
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
    this._cancelApprovalDebounce(paneId);
    const prevReason = entry.reason;
    entry.asyncAttention = false;
    entry.asyncAttentionAt = 0;
    entry.permissionInputClean = false;
    entry.stateBeforeWait = null;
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
    const now = this._now();
    entry.updatedAt = now;
    entry.stateStartedAt = now;
    this._foldPaneEntry(entry, now);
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
        this._cancelApprovalDebounce(paneId);
        entry.asyncAttention = false;
        entry.asyncAttentionAt = 0;
        entry.permissionInputClean = false;
        entry.stateBeforeWait = null;
        entry.openFeedbackTools?.clear?.();
        entry.mainStatus = 'working';
        entry.interactivePrompt = '';
        entry.interactiveKind = '';
        entry.reason = '';
        entry.blockKind = '';
        entry.updatedAt = now;
        entry.stateStartedAt = now;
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
    entry.stateStartedAt = now;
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
    this._clearAllApprovalDebounces();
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
        this._cancelApprovalDebounce(paneId);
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
        this._cancelApprovalDebounce(paneId);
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
        this._cancelApprovalDebounce(paneId);
        this._paneStates.delete(paneId);
        removed += 1;
      }
    }
    if (removed > 0) this._schedulePersist();
  }

  _updatePaneState(event, now, knownMainId = '', { isExistingPane = false } = {}) {
    const paneId = event.paneId;
    const existing = this._paneStates.get(paneId);
    const serverChanged = isServerChanged(existing, event);
    const hadPriorState = Boolean(isExistingPane && existing && !serverChanged);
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
      subagentMetaById: new Map(),
      oscChildren: new Map(),
      backgroundTasks: new Set(),
      backgroundCommands: [],
      owedSubagentWakeups: new Map(),
      openFeedbackTools: new Map(),
      stateBeforeWait: null,
      sessionBoundary: false,
      pendingApprovalDebounce: false,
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
      stateStartedAt: now,
      updatedAt: now,
    };

    const prevStatusForTiming = prev.status;
    const prevInteractivePromptForTiming = prev.interactivePrompt;
    const eventNameLower = String(event.event || '').toLowerCase();
    const isAgy = event.agentType === 'antigravity'
      || prev.agentType === 'antigravity'
      || String(event.source || '').toLowerCase() === 'antigravity';
    const isTuiConversation = eventNameLower === 'tui_conversation'
      || eventNameLower === 'tuiconversationchanged'
      || eventNameLower === 'tui_conversation_changed';
    const isManualPostCompact = (eventNameLower === 'postcompact' || eventNameLower === 'post_compact') && event.trigger === 'manual';
    const isElicitation = eventNameLower === 'elicitation';
    const isElicitationResult = eventNameLower === 'elicitationresult' || eventNameLower === 'elicitation_result';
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
        prev.oscChildren.set(child.id, { state: child.state || 'working', startedAt: child.startedAt || now, updatedAt: now });
      }
    }

    // Apply Claude background_tasks / session_crons inventory when present on Stop / SubagentStop
    const bgInv = event.backgroundTasks;
    if (bgInv && bgInv.present) {
      const runningSet = new Set(bgInv.runningAgentIds);
      const endedSet = new Set(bgInv.endedAgentIds);
      for (const id of runningSet) {
        if (!prev.subagents.has(id)) {
          prev.subagents.set(id, { state: 'working', startedAt: now, updatedAt: now });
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
    if (isAgy && !isOscChildUpdate && !isTuiConversation) {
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
      // Explicit agent_running / PostInvocation arriving during a debounced ask_permission window cancels the flash approval.
      if (
        prev.pendingApprovalDebounce
        && event.state === 'agent_running'
        && !isPreTool
        && !isPostTool
        && !isSubagentStart
        && !isSubagentStop
        && !isTeammateIdle
      ) {
        for (const [k, v] of prev.openFeedbackTools.entries()) {
          if (String(v?.toolName || '').toLowerCase() === 'ask_permission') {
            prev.openFeedbackTools.delete(k);
          }
        }
        this._cancelApprovalDebounce(paneId);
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
      prev.stateBeforeWait = null;
    }

    if (isTuiConversation) {
      // Silent Antigravity /resume or /clear boundary: switch sessionId and wipe prior turn artifacts cleanly.
      this._cancelApprovalDebounce(paneId);
      prev.mainStatus = 'idle';
      prev.mainOutcome = '';
      prev.subagents.clear();
      prev.subagentMetaById?.clear?.();
      prev.oscChildren.clear();
      prev.backgroundTasks.clear();
      prev.backgroundCommands = [];
      prev.owedSubagentWakeups.clear();
      prev.openFeedbackTools.clear();
      prev.stateBeforeWait = null;
      prev.swarmWaitParked = false;
      prev.swarmWaitParkedChildren.clear();
      prev.agySubagentParent = '';
      prev.helpersIdleAt = 0;
      prev.pendingTurnDoneNotification = false;
      prev.permissionInputClean = false;
      prev.asyncAttention = false;
      prev.asyncAttentionAt = 0;
      prev.prompt = '';
      prev.lastMessage = '';
      prev.reason = '';
      prev.toolName = '';
      prev.interactivePrompt = '';
      prev.interactiveKind = '';
      prev.blockKind = '';
      prev.progress = null;
      prev.interrupted = false;
      prev.sessionBoundary = true;
      prev.sessionId = event.sessionId;
      prev.mainConversationId = event.sessionId;
    } else if (isElicitation) {
      // Save displaced main status before switching to waiting_attention so ElicitationResult restores accurately.
      if (prev.mainStatus !== 'permission' || !prev.stateBeforeWait) {
        prev.stateBeforeWait = hadPriorState
          ? {
              mainStatus: prev.mainStatus || 'working',
              mainOutcome: prev.mainOutcome || '',
              interrupted: Boolean(prev.interrupted),
              reason: prev.reason || '',
              lastMessage: prev.lastMessage || '',
            }
          : {
              mainStatus: 'working',
              mainOutcome: '',
              interrupted: false,
              reason: '',
              lastMessage: '',
            };
      }
      prev.mainStatus = 'permission';
      prev.permissionInputClean = true;
      prev.interactiveKind = event.interactiveKind || 'question';
      prev.sessionBoundary = false;
    } else if (isElicitationResult) {
      const saved = prev.stateBeforeWait;
      prev.stateBeforeWait = null;
      prev.permissionInputClean = false;
      prev.asyncAttention = false;
      prev.asyncAttentionAt = 0;
      prev.interactivePrompt = '';
      prev.interactiveKind = '';
      prev.blockKind = '';
      prev.sessionBoundary = false;
      if (saved && saved.mainStatus && saved.mainStatus !== 'permission' && saved.mainStatus !== 'session_ended') {
        prev.mainStatus = saved.mainStatus;
        prev.mainOutcome = saved.mainOutcome || '';
        prev.interrupted = Boolean(saved.interrupted);
        prev.reason = isTerminalLeadStatus(saved.mainStatus) ? (saved.reason || '') : '';
        if (saved.lastMessage) prev.lastMessage = saved.lastMessage;
      } else {
        prev.mainStatus = 'working';
        prev.mainOutcome = '';
        prev.interrupted = false;
        prev.reason = '';
      }
    } else if (isManualPostCompact) {
      // Manual /compact settles the lead cleanly to done while folding surviving child subagents/background tasks.
      prev.mainStatus = 'done';
      prev.mainOutcome = 'success';
      prev.openFeedbackTools.clear();
      prev.permissionInputClean = false;
      prev.interruptIntentAt = 0;
      prev.stateBeforeWait = null;
      prev.asyncAttention = false;
      prev.asyncAttentionAt = 0;
      prev.sessionBoundary = true;
    } else if (isOscChildUpdate) {
      // Child-only OSC 7501 update keeps lead mainStatus untouched and only re-folds.
      if (!prev.mainStatus) prev.mainStatus = 'idle';
    } else if (isSubagentStart) {
      const id = event.agentId || `sub-${now}-${prev.subagents.size + 1}`;
      const existingChild = prev.subagents.get(id) || {};
      const cachedMeta = prev.subagentMetaById?.get(id) || null;
      const eventIdent = normalizeSubagentIdentity({ name: event.subagentName, role: event.subagentRole });
      const existingIdent = normalizeSubagentIdentity({ name: existingChild.name, role: existingChild.role });
      const metaIdent = normalizeSubagentIdentity({ name: cachedMeta?.name, role: cachedMeta?.role });
      let name = firstString(eventIdent.name, existingIdent.name, metaIdent.name);
      let role = firstString(eventIdent.role, existingIdent.role, metaIdent.role);
      let task = firstString(event.subagentTask, existingChild.task, cachedMeta?.task);
      const rootId = event.rootConversationId
        || prev.mainConversationId
        || event.parentConversationId
        || knownMainId
        || prev.agySubagentParent
        || (isAntigravityConversationUuid(event.sessionId) ? event.sessionId : '')
        || (isAntigravityConversationUuid(prev.sessionId) ? prev.sessionId : '');
      if (isAgy && rootId && (!name || !role || !task)) {
        const resolved = this._subagentResolver.resolve(rootId, id);
        if (resolved) {
          if (!name && resolved.name) name = resolved.name;
          if (!role && resolved.role) role = resolved.role;
          if (!task && resolved.task) task = resolved.task;
        }
      }
      const nextToolDetail = firstString(event.toolDetail, existingChild.toolDetail);
      const nextChild = {
        ...existingChild,
        state: 'working',
        agentType: event.agentType || existingChild.agentType || '',
        ...(name ? { name } : {}),
        ...(event.subagentLabel || existingChild.label ? { label: event.subagentLabel || existingChild.label } : {}),
        ...(role ? { role } : {}),
        ...(task ? { task } : {}),
        ...(event.prompt || existingChild.prompt ? { prompt: event.prompt || existingChild.prompt } : {}),
        ...(event.toolName || existingChild.toolName ? { toolName: event.toolName || existingChild.toolName } : {}),
        ...(nextToolDetail ? { toolDetail: nextToolDetail } : {}),
        startedAt: existingChild.startedAt || now,
        updatedAt: now,
      };
      prev.subagents.set(id, nextChild);
      prev.owedSubagentWakeups.delete(id);
      prev.sessionBoundary = false;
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
      prev.sessionBoundary = false;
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
      prev.sessionBoundary = false;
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
        prev.subagentMetaById?.clear?.();
        prev.oscChildren.clear();
        prev.backgroundTasks.clear();
        prev.backgroundCommands = [];
        prev.owedSubagentWakeups.clear();
        prev.openFeedbackTools.clear();
        prev.stateBeforeWait = null;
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
        prev.subagentMetaById?.clear?.();
        prev.oscChildren.clear();
        prev.backgroundTasks.clear();
        prev.backgroundCommands = [];
        prev.owedSubagentWakeups.clear();
        prev.openFeedbackTools.clear();
        prev.stateBeforeWait = null;
        prev.swarmWaitParked = false;
        prev.swarmWaitParkedChildren.clear();
        prev.agySubagentParent = '';
        prev.helpersIdleAt = 0;
        prev.pendingTurnDoneNotification = false;
        prev.permissionInputClean = false;
      } else if (event.state === 'agent_stopped' || event.state === 'failed') {
        prev.openFeedbackTools.clear();
        prev.stateBeforeWait = null;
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
      if (!isTuiConversation && !isElicitationResult) {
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
    }

    prev.event = (keepAsyncAttention || keepFeedbackAttention) ? prev.event : event.event;
    if (event.model) prev.model = event.model;
    if (!isTuiConversation) {
      if (isPromptSubmit && event.prompt) prev.prompt = event.prompt;
      else if (event.prompt && !prev.prompt) prev.prompt = event.prompt;
    }
    if (
      isAgy
      && !isTuiConversation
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
        prev.subagentMetaById?.clear?.();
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
    if (event.spawnedSubagent) {
      recordSubagentMeta(prev, event.spawnedSubagent);
    }
    if (!keepFeedbackAttention && !isTuiConversation && !isElicitationResult) {
      if (event.state === 'waiting_attention') {
        if (event.interactiveKind) prev.interactiveKind = event.interactiveKind;
        if (event.interactivePrompt) prev.interactivePrompt = event.interactivePrompt;
      } else if (!keepAsyncAttention && !isSubagentStart && !isSubagentStop && !isTeammateIdle && !isOscChildUpdate) {
        prev.interactivePrompt = '';
        prev.interactiveKind = '';
      }
      if (event.toolName && !isOscChildUpdate) prev.toolName = event.toolName;
    }
    if (!isTuiConversation && event.lastMessage && !isOscChildUpdate) prev.lastMessage = event.lastMessage;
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
    if (
      !hadPriorState
      || prev.status !== prevStatusForTiming
      || (prev.status === 'permission' && prev.interactivePrompt && prev.interactivePrompt !== prevInteractivePromptForTiming)
    ) {
      prev.stateStartedAt = now;
    }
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

export function createAgentEventService(options = {}) {
  return new AgentEventService(options);
}
