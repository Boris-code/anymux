import { normalizeAgentType } from './agent-status.js';
import { normalizeProviderHookInput, shouldIgnoreHookPayload } from './agent-hooks/provider-rules.js';
import { shouldProgramStatusYieldToHook } from './terminal/program-status.js';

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
  const agentId = firstString(raw.agent_id, raw.agentId, raw.subagent_id);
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
    lastMessage,
    agentId,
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

function serializePaneState(entry) {
  if (!entry) return null;
  return {
    paneId: entry.paneId,
    tmuxServerPid: entry.tmuxServerPid || '',
    serverInstance: entry.serverInstance || '',
    agentType: entry.agentType,
    source: entry.source,
    origin: entry.origin || 'hook',
    state: entry.state,
    status: entry.status,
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
    subagentCount: entry.subagents.size,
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

export class AgentEventService {
  constructor({ notificationStore = null, now = () => Date.now() } = {}) {
    this.notificationStore = notificationStore;
    this._now = now;
    this._seen = new Map();
    this._seenLocations = new Map();
    this._paneStates = new Map();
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
        if (!prevPane.mainConversationId && isChildConversation) {
          const rootId = event.rootConversationId || event.parentConversationId;
          if (rootId) prevPane.mainConversationId = rootId;
        }
        if (event.state === 'agent_stopped' || event.state === 'session_ended' || event.state === 'failed') {
          prevPane.subagents.delete(event.sessionId);
        } else if (event.sessionId) {
          prevPane.subagents.add(event.sessionId);
        }
        prevPane.updatedAt = now;
      }
      return { event, ignored: true, duplicate: false, notification: null };
    }
    const keepAsyncAttention = Boolean(
      prevPane?.asyncAttention
      && prevPane.status === 'permission'
      && event.state === 'agent_running'
      && !USER_TURN_EVENTS.has(eventNameLower),
    );

    const prevStatusBeforeUpdate = prevPane?.status || '';
    if (event.paneId) {
      this._updatePaneState(event, now, knownMainId);
    }

    if (
      event.paneId
      && this.notificationStore?.markReadByPane
      && (
        (event.state === 'agent_running' && !keepAsyncAttention)
        || (event.state === 'session_started' && prevStatusBeforeUpdate === 'permission')
      )
    ) {
      this.notificationStore.markReadByPane(event.paneId);
    }

    if (!NOTIFY_STATES.has(event.state)) {
      return { event, duplicate: false, notification: null };
    }

    const replayMode = Boolean(isReplay || input?.isReplay);
    const effectiveNotify = Boolean(notify && !replayMode);
    if (!effectiveNotify && recordDedupe === false) {
      return { event, duplicate: false, notification: null };
    }

    const key = agentEventDedupeKey(event);
    const locationKey = agentEventLocationKey(event);
    const ttl = DEDUPE_WINDOWS[event.state] || DEFAULT_DEDUPE_MS;
    this._prune(now);

    const previous = this._seen.get(key);
    if (previous && now - previous.timestamp < ttl) {
      previous.timestamp = now;
      previous.sources.add(event.source);
      previous.priority = Math.max(previous.priority, event.priority);
      this._seenLocations.set(locationKey, previous);
      return { event, duplicate: true, notification: null };
    }

    const previousLocation = this._seenLocations.get(locationKey);
    if (previousLocation && now - previousLocation.timestamp < ttl && previousLocation.priority >= event.priority) {
      previousLocation.timestamp = now;
      previousLocation.sources.add(event.source);
      return { event, duplicate: true, notification: null };
    }

    const seen = { timestamp: now, sources: new Set([event.source]), priority: event.priority };
    this._seen.set(key, seen);
    this._seenLocations.set(locationKey, seen);

    let notification = null;
    if (effectiveNotify && this.notificationStore) {
      notification = this.notificationStore.add({
        type: event.notificationType || 'agent-event',
        state: event.state,
        source: event.source,
        event: event.event,
        session: event.session || event.sessionId || event.cwd || event.source,
        windowIndex: event.windowIndex ?? '',
        windowId: event.windowId,
        windowName: event.windowName,
        prevCommand: event.command,
        paneId: event.paneId,
        serverInstance: event.serverInstance,
        reason: event.reason || event.lastMessage,
      });
    }

    return { event, duplicate: false, notification };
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
    return this._paneStates.delete(paneId);
  }

  _clearAttentionEntry(paneId, nextStatus = 'idle', { requireAsync = false } = {}) {
    if (!paneId) return false;
    const entry = this._paneStates.get(paneId);
    if (!entry) return false;
    if (requireAsync ? !entry.asyncAttention : entry.status !== 'permission') return false;
    const prevReason = entry.reason;
    entry.asyncAttention = false;
    entry.asyncAttentionAt = 0;
    entry.status = nextStatus === 'working' ? 'working' : 'idle';
    entry.state = nextStatus === 'working' ? 'agent_running' : 'session_started';
    entry.interactivePrompt = '';
    entry.interactiveKind = '';
    entry.reason = '';
    entry.blockKind = '';
    if (entry.status === 'idle' || (prevReason && entry.lastMessage === prevReason)) {
      entry.lastMessage = '';
    }
    entry.updatedAt = this._now();
    this.notificationStore?.markReadByPane?.(paneId);
    return true;
  }

  clearAsyncAttention(paneId, nextStatus = 'working') {
    return this._clearAttentionEntry(paneId, nextStatus === 'idle' ? 'idle' : 'working', { requireAsync: true });
  }

  clearStalePermission(paneId, nextStatus = 'idle') {
    return this._clearAttentionEntry(paneId, nextStatus === 'working' ? 'working' : 'idle', { requireAsync: false });
  }

  resetPaneStates() {
    this._paneStates.clear();
    this._seen.clear();
    this._seenLocations.clear();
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
    return removed;
  }

  pruneStaleStates(maxAgeMs = 3_600_000) {
    const now = this._now();
    for (const [paneId, entry] of this._paneStates.entries()) {
      if (now - entry.updatedAt > maxAgeMs) {
        this._paneStates.delete(paneId);
      }
    }
  }

  _updatePaneState(event, now, knownMainId = '') {
    const paneId = event.paneId;
    const existing = this._paneStates.get(paneId);
    const serverChanged = isServerChanged(existing, event);
    const prev = (existing && !serverChanged) ? existing : {
      paneId,
      tmuxServerPid: '',
      serverInstance: '',
      agentType: '',
      source: '',
      origin: event.origin || 'hook',
      state: '',
      status: 'idle',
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
      subagents: new Set(),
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
    const isSubagentStart = eventNameLower === 'subagentstart' || eventNameLower === 'subagent_start';
    const isSubagentStop = eventNameLower === 'subagentstop' || eventNameLower === 'subagent_stop';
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

    const prevStatusBefore = prev.status;
    if (isSubagentStart) {
      prev.subagents.add(event.agentId || `sub-${now}-${prev.subagents.size + 1}`);
      if (!prev.asyncAttention || prev.status !== 'permission') {
        prev.state = 'agent_running';
        prev.status = 'working';
      }
    } else if (isSubagentStop) {
      if (event.agentId) {
        prev.subagents.delete(event.agentId);
      } else if (prev.subagents.size > 0) {
        const first = prev.subagents.values().next().value;
        prev.subagents.delete(first);
      }
      if (!prev.state || prev.state === 'subagent_stopped') {
        prev.state = 'agent_running';
        prev.status = 'working';
      }
    } else if (keepAsyncAttention) {
      // Background tool calls continue while async user input remains queued; keep permission state.
      prev.state = 'waiting_attention';
      prev.status = 'permission';
      prev.asyncAttention = true;
    } else {
      prev.state = event.state;
      if (event.state === 'agent_running') prev.status = 'working';
      else if (event.state === 'session_started') prev.status = 'idle';
      else if (event.state === 'waiting_attention') prev.status = 'permission';
      else if (event.state === 'failed') prev.status = 'failed';
      else if (event.state === 'agent_stopped') prev.status = event.interrupted ? 'interrupted' : 'done';
      else if (event.state === 'session_ended' || event.state === 'process_exited') {
        prev.status = 'session_ended';
        prev.subagents.clear();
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

      if (event.state === 'session_started' || event.state === 'agent_stopped' || event.state === 'failed') {
        prev.subagents.clear();
      }
    }

    if (!keepAsyncAttention) {
      prev.origin = event.origin || 'hook';
      if (event.state === 'session_started') {
        prev.reason = '';
        prev.progress = null;
        prev.blockKind = '';
        prev.toolName = '';
        prev.lastMessage = '';
      } else if (event.state === 'agent_running') {
        if (!event.reason) prev.reason = '';
        if (event.progress == null) prev.progress = null;
        if (!event.blockKind) prev.blockKind = '';
        if ((isPromptSubmit || prevStatusBefore !== 'working') && !event.lastMessage) {
          prev.lastMessage = '';
        }
      } else if (event.state === 'waiting_attention') {
        prev.blockKind = event.blockKind || '';
        if (!event.reason) prev.reason = '';
        if (event.blockKind === 'auth' && !event.lastMessage) {
          prev.lastMessage = '';
        }
      } else {
        if (!event.blockKind) prev.blockKind = '';
      }
      if (event.reason) prev.reason = event.reason;
      if (event.progress != null) prev.progress = event.progress;
      if (event.blockKind) prev.blockKind = event.blockKind;
    }

    if (event.agentType) prev.agentType = event.agentType;
    if (event.source && event.source !== 'agent') prev.source = event.source;
    else if (!prev.source && event.source) prev.source = event.source;
    prev.event = keepAsyncAttention ? prev.event : event.event;
    if (event.model) prev.model = event.model;
    if (isPromptSubmit && event.prompt) prev.prompt = event.prompt;
    else if (event.prompt && !prev.prompt) prev.prompt = event.prompt;
    if (
      (event.agentType === 'antigravity' || String(event.source || '').toLowerCase() === 'antigravity')
      && event.sessionId
      && (
        eventNameLower === 'sessionstart'
        || eventNameLower === 'session_start'
        || eventNameLower === 'preinvocation'
        || eventNameLower === 'pre_invocation'
        || event.hasUserInput
        || event.toolName === 'invoke_subagent'
        || event.toolName === 'send_message'
        || event.toolName === 'swarm'
        || event.toolName === 'run_workflow'
        || (knownMainId && event.sessionId === knownMainId)
      )
    ) {
      if (prev.mainConversationId && prev.mainConversationId !== event.sessionId) {
        prev.subagents.clear();
      }
      prev.mainConversationId = event.sessionId;
    }
    if (event.state === 'waiting_attention') {
      if (event.interactiveKind) prev.interactiveKind = event.interactiveKind;
      if (event.interactivePrompt) prev.interactivePrompt = event.interactivePrompt;
    } else if (!keepAsyncAttention) {
      prev.interactivePrompt = '';
      prev.interactiveKind = '';
    }
    if (event.toolName) prev.toolName = event.toolName;
    if (event.lastMessage) prev.lastMessage = event.lastMessage;
    prev.interrupted = Boolean(event.interrupted);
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
