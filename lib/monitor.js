import * as tmux from './tmux.js';
import { scanPorts } from './ports.js';
import { loadProcessSnapshot, toAgentProcessMap } from './process-snapshot.js';
import { populateLinuxCmdlines } from './proc-stats.js';
import {
  scanProcessTable,
  buildProcessChildrenMap,
  resolvePaneAgentFromProcesses,
  matchAgentFromCommand,
  detectAgentFromTitle,
  detectAgentFromScreen,
  fusePaneAgentStatus,
  buildAgentStatusSnapshot,
  normalizeDirPath,
} from './agent-status.js';
import { isStartupDialogKind } from './agent-hooks/lifecycle-rules.js';
import { createRuntimeStateFile } from './runtime-state-file.js';

const MONITOR_CACHE_VERSION = 1;
const MONITOR_PERSIST_DEBOUNCE_MS = 1_000;
const MONITOR_PERSIST_MAX_PANES = 512;
const MONITOR_PERSIST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function parseServerInstance(instanceId) {
  const match = String(instanceId || '').trim().match(/^(\d+):(\d+)$/);
  if (!match) return null;
  return {
    instanceId: `${match[1]}:${match[2]}`,
    pid: match[1],
    startedAtMs: Number(match[2]) * 1000,
  };
}

const PORT_CACHE_TTL_MS = 10_000;
const PERF_HIDDEN_THROTTLE_MS = 10_000;
const MAX_WS_BUFFERED_BYTES = 256 * 1024;
const MAX_PANE_TREE_HYDRATE_PIDS = 2048;
const ACTIVE_STATES_BEFORE_DONE = new Set(['working', 'permission', 'monitoring']);

/** Bounded BFS collecting live pane root PIDs and their descendant PIDs from a ProcessSnapshot. */
function collectPaneTreePids(sessions, snapshot, maxPids = MAX_PANE_TREE_HYDRATE_PIDS) {
  if (!snapshot || !(snapshot.byPid instanceof Map)) return [];
  let childrenMap = snapshot.children instanceof Map ? snapshot.children : null;
  if (!childrenMap) {
    childrenMap = new Map();
    for (const proc of snapshot.byPid.values()) {
      if (!proc || proc.ppid <= 0 || proc.pid === proc.ppid) continue;
      let list = childrenMap.get(proc.ppid);
      if (!list) {
        list = [];
        childrenMap.set(proc.ppid, list);
      }
      list.push(proc.pid);
    }
  }
  const seen = new Set();
  const queue = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    for (const pc of (session?._paneCommands || [])) {
      const rootPid = Number(pc?.pid);
      if (Number.isInteger(rootPid) && rootPid > 0 && snapshot.byPid.has(rootPid) && !seen.has(rootPid)) {
        seen.add(rootPid);
        queue.push(rootPid);
        if (seen.size >= maxPids) return Array.from(seen);
      }
    }
  }
  let head = 0;
  while (head < queue.length && seen.size < maxPids) {
    const pid = queue[head++];
    const kids = childrenMap.get(pid);
    if (!kids) continue;
    for (const childPid of kids) {
      if (seen.size >= maxPids) break;
      if (!seen.has(childPid) && snapshot.byPid.has(childPid)) {
        seen.add(childPid);
        queue.push(childPid);
      }
    }
  }
  return Array.from(seen);
}

function pickSemanticMap(entries) {
  const out = Object.create(null);
  if (!entries || typeof entries !== 'object') return out;
  for (const key of Object.keys(entries)) {
    const e = entries[key];
    if (!e) continue;
    out[key] = {
      status: e.status || '',
      agentType: e.agentType || '',
      appKind: e.appKind || '',
      label: e.label || '',
      prompt: e.prompt || '',
      lastMessage: e.lastMessage || '',
      toolName: e.toolName || '',
      reason: e.reason || '',
      blockKind: e.blockKind || '',
      workingMode: e.workingMode || '',
      heldByChildWork: Boolean(e.heldByChildWork),
      backgroundCommands: Array.isArray(e.backgroundCommands) ? e.backgroundCommands : [],
      staleSince: Number(e.staleSince || 0),
      interactivePrompt: e.interactivePrompt || '',
      interactiveKind: e.interactiveKind || '',
      progress: Number.isFinite(e.progress) ? e.progress : null,
      contextPct: Number.isFinite(e.contextPct) ? e.contextPct : null,
      shortModel: e.shortModel || '',
      subagentCount: Number(e.subagentCount || 0),
      subagents: Array.isArray(e.subagents)
        ? e.subagents.map((s) => ({
            id: s?.id || '',
            state: s?.state || s?.status || '',
            name: s?.name || '',
            label: s?.label || '',
            role: s?.role || '',
            agentType: s?.agentType || '',
            task: s?.task || '',
            prompt: s?.prompt || '',
            toolName: s?.toolName || '',
            toolDetail: s?.toolDetail || '',
          }))
        : [],
      unread: Boolean(e.unread),
      agentCount: Number(e.agentCount || 0),
      command: e.command || '',
      sessionName: e.sessionName || '',
      windowId: e.windowId || '',
    };
  }
  return out;
}

function stableSnapshotSignature(snapshot) {
  return JSON.stringify({
    hasAgents: Boolean(snapshot.hasAgents),
    serverInstance: snapshot.serverInstance || '',
    panes: pickSemanticMap(snapshot.panes),
    windows: pickSemanticMap(snapshot.windows),
    sessions: pickSemanticMap(snapshot.sessions),
  });
}

export class StatusMonitor {
  /**
   * @param {{ notificationStore?: import('./notifications.js').NotificationStore, agentEvents?: import('./agent-events.js').AgentEventService, scanProcesses?: Function }} [options]
   */
  constructor(options = {}) {
    this.subscribers = new Set();
    this.previousState = null;
    this.interval = null;
    this._portCache = new Map(); // paneId → { pid, ports, timestamp }
    this._lastPortScanAt = 0;
    this._lastScreenCaptureState = new Map(); // paneId → { outputOffset, activity, pid, command, hookUpdatedAt, capturedAt, screenText }
    this._lastPaneCmds = new Map(); // paneId → cmd (for pane-cmd broadcasts)
    this._notificationStore = null;
    this._unsubscribeNotificationStore = null;
    this._agentEvents = null;
    this._unsubscribeAgentEvents = null;
    this._hasCustomScanProcesses = typeof options.scanProcesses === 'function';
    this._scanProcesses = options.scanProcesses || scanProcessTable;
    this._loadProcessSnapshotOverride = typeof options.loadProcessSnapshot === 'function'
      ? options.loadProcessSnapshot
      : null;
    this._populateCmdlinesOverride = typeof options.populateCmdlines === 'function'
      ? options.populateCmdlines
      : null;
    this._perfTelemetry = options.perfTelemetry || null;
    this._perfSubs = new Map(); // ws -> { active: boolean, hidden: boolean }
    this._lastPerfTickAt = null;
    this._hasCustomScanPorts = typeof options.scanPorts === 'function';
    this._scanPorts = this._hasCustomScanPorts ? options.scanPorts : scanPorts;
    let captureFn = options.capturePaneTails || null;
    if (!captureFn) {
      try {
        captureFn = typeof tmux.capturePaneTails === 'function' ? tmux.capturePaneTails : null;
      } catch {
        captureFn = null;
      }
    }
    this._capturePaneTails = captureFn;
    let snapshotFn = options.snapshotServerState || null;
    if (!snapshotFn) {
      try {
        snapshotFn = typeof tmux.snapshotServerState === 'function' ? tmux.snapshotServerState : null;
      } catch {
        snapshotFn = null;
      }
    }
    this._snapshotServerState = snapshotFn;
    this._borderConfigEnsured = false;
    /** serverId -> latest health status, replayed to new subscribers. */
    this._serverStatuses = new Map();
    this._polling = null;
    this._generation = 0;

    // Agent lifecycle & fused sidebar status
    this._paneAgentStatuses = new Map(); // paneId -> fused status object
    this._paneMeta = new Map(); // paneId -> { sessionId, sessionName, windowId, windowIndex, windowName, command, title, pid, path, seenAt }
    this._lastSessions = [];
    this._ackedAtByPane = new Map(); // paneId -> timestamp
    this._agentSnapshot = { hasAgents: false, serverInstance: '', updatedAt: 0, panes: {}, windows: {}, sessions: {} };
    this._lastAgentSignature = null;
    this._lastAgentStatusSerialized = null;
    this._hadAgentStatus = false;
    this._serverInstance = null;
    this._serverPid = '';
    this._serverStartedAtMs = 0;
    this._onServerRestart = typeof options.onServerRestart === 'function' ? options.onServerRestart : null;
    this._onServerInstance = typeof options.onServerInstance === 'function' ? options.onServerInstance : null;
    this._onAgentState = typeof options.onAgentState === 'function' ? options.onAgentState : null;
    this._stateStore = createRuntimeStateFile({
      filePath: typeof options.statePath === 'string' ? options.statePath : null,
      debounceMs: Number.isFinite(Number(options.persistDebounceMs)) && Number(options.persistDebounceMs) >= 0
        ? Number(options.persistDebounceMs)
        : MONITOR_PERSIST_DEBOUNCE_MS,
      serialize: () => this._serializePersistedState(),
    });
    if (options.statePath) {
      this._loadPersistedState();
    }
    if (options.notificationStore) {
      this._attachNotificationStore(options.notificationStore);
    }
    if (options.agentEvents) {
      this.useAgentEvents(options.agentEvents);
    }
  }

  flush() {
    return this._stateStore.flush();
  }

  _scheduleStatePersist() {
    this._stateStore.schedule();
  }

  _serializePersistedState() {
    const panesEntries = [...this._paneAgentStatuses.entries()]
      .sort(([, a], [, b]) => Number(b?.updatedAt || 0) - Number(a?.updatedAt || 0))
      .slice(0, MONITOR_PERSIST_MAX_PANES);
    const panes = {};
    for (const [paneId, status] of panesEntries) {
      if (paneId && status && typeof status === 'object') {
        panes[paneId] = { ...status };
      }
    }
    const ackedAtByPane = {};
    for (const [paneId, ts] of this._ackedAtByPane.entries()) {
      if (paneId && Number.isFinite(ts) && ts > 0) ackedAtByPane[paneId] = ts;
    }
    const paneMeta = {};
    for (const [paneId, meta] of this._paneMeta.entries()) {
      if (!paneId || !meta || typeof meta !== 'object') continue;
      paneMeta[paneId] = {
        sessionId: meta.sessionId || '',
        sessionName: meta.sessionName || '',
        windowId: meta.windowId || '',
        windowIndex: meta.windowIndex ?? 0,
        windowName: meta.windowName || '',
        command: meta.command || '',
        title: meta.title || '',
        label: meta.label || '',
        pid: Number(meta.pid || 0) || 0,
        path: meta.path || '',
        seenAt: Number(meta.seenAt || 0) || 0,
      };
    }
    return {
      version: MONITOR_CACHE_VERSION,
      savedAt: Date.now(),
      serverInstance: this._serverInstance || '',
      panes,
      ackedAtByPane,
      paneMeta,
    };
  }

  _loadPersistedState() {
    const data = this._stateStore.load();
    if (!data || data.version !== MONITOR_CACHE_VERSION) return false;
    const parsedInstance = parseServerInstance(data.serverInstance);
    if (!parsedInstance) return false;
    const now = Date.now();
    if (Number.isFinite(Number(data.savedAt)) && (now - Number(data.savedAt)) > MONITOR_PERSIST_MAX_AGE_MS) {
      return false;
    }
    this._serverInstance = parsedInstance.instanceId;
    this._serverPid = parsedInstance.pid;
    this._serverStartedAtMs = parsedInstance.startedAtMs;

    if (data.paneMeta && typeof data.paneMeta === 'object') {
      for (const [paneId, raw] of Object.entries(data.paneMeta)) {
        if (!paneId || !raw || typeof raw !== 'object') continue;
        const seenAt = Number(raw.seenAt || 0);
        if (seenAt > 0 && (now - seenAt) > MONITOR_PERSIST_MAX_AGE_MS) continue;
        this._paneMeta.set(paneId, {
          sessionId: String(raw.sessionId || ''),
          sessionName: String(raw.sessionName || ''),
          windowId: String(raw.windowId || ''),
          windowIndex: raw.windowIndex ?? 0,
          windowName: String(raw.windowName || ''),
          command: String(raw.command || ''),
          title: String(raw.title || ''),
          label: String(raw.label || ''),
          pid: Number(raw.pid || 0) || 0,
          path: String(raw.path || ''),
          seenAt: seenAt || now,
        });
      }
    }

    if (data.ackedAtByPane && typeof data.ackedAtByPane === 'object') {
      for (const [paneId, ts] of Object.entries(data.ackedAtByPane)) {
        const num = Number(ts);
        if (paneId && Number.isFinite(num) && num > 0 && (now - num) <= MONITOR_PERSIST_MAX_AGE_MS) {
          this._ackedAtByPane.set(paneId, num);
        }
      }
    }

    if (data.panes && typeof data.panes === 'object') {
      for (const [paneId, raw] of Object.entries(data.panes)) {
        if (!paneId || !raw || typeof raw !== 'object' || !raw.status) continue;
        const updatedAt = Number(raw.updatedAt || 0);
        if (updatedAt > 0 && (now - updatedAt) > MONITOR_PERSIST_MAX_AGE_MS) continue;
        this._paneAgentStatuses.set(paneId, {
          ...raw,
          paneId: String(raw.paneId || paneId),
        });
      }
    }

    if (this._paneAgentStatuses.size > 0) {
      this._publishAgentSnapshot(this._sessionsForSnapshot(), Number(data.savedAt || now) || now, {
        broadcast: false,
        persist: false,
      });
    }
    return true;
  }

  _attachNotificationStore(store) {
    this._detachNotificationStore();
    this._notificationStore = store || null;
    if (store && typeof store.onChange === 'function') {
      this._unsubscribeNotificationStore = store.onChange((change) => {
        this.broadcastNotificationChange(change);
      });
    }
  }

  _detachNotificationStore() {
    if (this._unsubscribeNotificationStore) {
      try {
        this._unsubscribeNotificationStore();
      } catch {
        // Ignore unsubscribe failures during teardown.
      }
      this._unsubscribeNotificationStore = null;
    }
    this._notificationStore = null;
  }

  _clearPaneNotifications(paneId, {
    onlyBlocking = false,
    excludeBlocking = false,
    states = null,
    reason = 'pane-resolved',
    legacyMarkRead = false,
  } = {}) {
    if (!paneId || !this._notificationStore) return [];
    const target = String(paneId);
    if (typeof this._notificationStore.removeByPane === 'function') {
      return this._notificationStore.removeByPane(target, {
        onlyBlocking,
        excludeBlocking,
        states,
        reason,
      });
    }
    if (
      (legacyMarkRead || (!onlyBlocking && !states))
      && typeof this._notificationStore.markReadByPane === 'function'
    ) {
      this._notificationStore.markReadByPane(target);
    }
    return [];
  }

  /**
   * Notices go to this store from now on; the returned
   * function stops that (both may come and go while the monitor runs).
   */
  useNotificationStore(store) {
    this._attachNotificationStore(store);
    if (this._serverInstance && typeof store?.invalidateForServer === 'function') {
      store.invalidateForServer(this._serverInstance);
    }
    if (this._paneMeta.size > 0 && typeof store?.pruneForLiveState === 'function') {
      const livePaneIds = new Set(this._paneMeta.keys());
      const liveWindowIds = new Set();
      const liveSessions = new Set();
      for (const meta of this._paneMeta.values()) {
        if (meta?.windowId) liveWindowIds.add(meta.windowId);
        if (meta?.sessionName) liveSessions.add(meta.sessionName);
      }
      store.pruneForLiveState({
        livePaneIds,
        liveWindowIds,
        liveSessions,
        paneStatuses: this._paneAgentStatuses,
        serverInstance: this._serverInstance || '',
      });
    }
    return () => {
      if (this._notificationStore === store) {
        this._detachNotificationStore();
      }
    };
  }

  /** Agent hook events decide pane state from now on; the returned function stops that. */
  useAgentEvents(agentEvents) {
    if (this._unsubscribeAgentEvents) {
      this._unsubscribeAgentEvents();
      this._unsubscribeAgentEvents = null;
    }
    this._agentEvents = agentEvents || null;
    if (agentEvents && typeof agentEvents.onDeferredEvent === 'function') {
      this._unsubscribeAgentEvents = agentEvents.onDeferredEvent((committed) => {
        if (committed?.event) {
          this.handleAgentEvent(committed.event);
        }
        if (committed?.notification) {
          this.broadcastNotifications([committed.notification]);
        }
      });
    }
    return () => {
      if (this._agentEvents === agentEvents) {
        if (this._unsubscribeAgentEvents) {
          this._unsubscribeAgentEvents();
          this._unsubscribeAgentEvents = null;
        }
        this._agentEvents = null;
      }
    };
  }

  /** Attach shared PerfTelemetryService for demand-gated /ws/status telemetry pushes. */
  usePerfTelemetry(service) {
    this._perfTelemetry = service || null;
    this._lastPerfTickAt = null;
    return () => {
      if (this._perfTelemetry === service) {
        this._perfTelemetry = null;
        this._lastPerfTickAt = null;
      }
    };
  }

  /** Update per-socket telemetry subscription demand (`active`, `hidden`). */
  setPerfSubscription(ws, { active, hidden } = {}) {
    if (!ws) return;
    const prev = this._perfSubs.get(ws);
    const nextActive = active !== false;
    const wasInactive = Boolean(prev && prev.active === false);
    this._perfSubs.set(ws, {
      active: nextActive,
      hidden: Boolean(hidden),
    });
    if (nextActive && wasInactive && this._perfTelemetry) {
      this._lastPerfTickAt = null;
      const latest = this._perfTelemetry.getLatestSerialized?.();
      if (latest && this.subscribers.has(ws)) {
        this._send(ws, latest);
      }
      if (this.interval && this.subscribers.has(ws)) {
        void this.poll();
      }
    }
  }

  start(intervalMs) {
    if (this.interval) {
      this.stop();
    }
    this.poll();
    this.interval = setInterval(() => this.poll(), intervalMs);
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    // A round still running must not report after this.
    this._generation += 1;
    this._polling = null;
    this.flush();
  }

  subscribe(ws) {
    this.subscribers.add(ws);
    if (!this._perfSubs.has(ws)) {
      this._perfSubs.set(ws, { active: true, hidden: false });
    }
    if (this.previousState) {
      this._send(ws, this.previousState);
    }
    // Server status is edge-triggered, so replay the latest per server or a new
    // tab would show nothing until something changes.
    for (const status of this._serverStatuses.values()) {
      this._send(ws, JSON.stringify({ type: 'server-status', serverId: status.serverId, data: status }));
    }
    if (this._hadAgentStatus && this._lastAgentStatusSerialized) {
      this._send(ws, this._lastAgentStatusSerialized);
    }
    const perfSub = this._perfSubs.get(ws);
    if (perfSub?.active !== false && this._perfTelemetry) {
      const latestPerf = this._perfTelemetry.getLatestSerialized?.();
      if (latestPerf) {
        this._send(ws, latestPerf);
      }
    }
  }

  unsubscribe(ws) {
    this.subscribers.delete(ws);
    this._perfSubs.delete(ws);
  }

  /** Health result for one server. */
  broadcastServerStatus(status) {
    if (!status || !status.serverId) return;
    this._serverStatuses.set(status.serverId, status);
    this._broadcast(JSON.stringify({ type: 'server-status', serverId: status.serverId, data: status }));
  }

  /** Drops cached health status for a deleted server so new tabs do not replay it. */
  forgetServer(serverId) {
    if (!serverId) return;
    this._serverStatuses.delete(serverId);
  }

  broadcastNotifications(notifications) {
    if (!Array.isArray(notifications) || notifications.length === 0) return;
    this._broadcast(JSON.stringify({ type: 'notifications', data: notifications }));
  }

  broadcastNotificationChange(change) {
    if (!change || typeof change !== 'object') return;
    if (change.action === 'remove') {
      const ids = Array.isArray(change.ids) ? change.ids.filter(Boolean) : [];
      const paneIds = Array.isArray(change.paneIds) ? change.paneIds.filter(Boolean) : [];
      const windowIds = Array.isArray(change.windowIds) ? change.windowIds.filter(Boolean) : [];
      if (ids.length === 0 && paneIds.length === 0 && windowIds.length === 0) return;
      this._broadcast(JSON.stringify({
        type: 'notifications',
        data: {
          action: 'remove',
          ids,
          ...(paneIds.length ? { paneIds } : {}),
          ...(windowIds.length ? { windowIds } : {}),
          ...(change.reason ? { reason: change.reason } : {}),
        },
      }));
      return;
    }
    if (change.action === 'read') {
      const ids = Array.isArray(change.ids) ? change.ids.filter(Boolean) : [];
      if (ids.length === 0) return;
      this._broadcast(JSON.stringify({
        type: 'notifications',
        data: { action: 'read', ids },
      }));
      return;
    }
    if (change.action === 'clear') {
      this._broadcast(JSON.stringify({
        type: 'notifications',
        data: {
          action: 'clear',
          ...(change.reason ? { reason: change.reason } : {}),
        },
      }));
    }
  }

  /** A request from a pane (e.g. `anymux open`) for the browsers watching this machine. */
  broadcastEvent(event) {
    if (!event || typeof event.type !== 'string') return;
    this._broadcast(JSON.stringify(event));
  }

  /** One server's workspace tree changed; clients refetch by revision. */
  broadcastWorkspaceChanged(revision) {
    this._broadcast(JSON.stringify({ type: 'workspace-changed', revision }));
  }

  getAgentStatus() {
    return this._agentSnapshot;
  }

  getServerInstance() {
    return this._serverInstance || null;
  }

  getLivePaneDescriptors() {
    const list = [];
    for (const [paneId, meta] of this._paneMeta.entries()) {
      const hookState = this._agentEvents?.getPaneState?.(paneId) || null;
      list.push({
        paneId,
        sessionId: meta.sessionId || '',
        sessionName: meta.sessionName || '',
        windowId: meta.windowId || '',
        windowIndex: meta.windowIndex ?? '',
        windowName: meta.windowName || '',
        command: meta.command || '',
        title: meta.title || '',
        path: meta.path || '',
        agentType: meta.agentType || '',
        processCommandLine: meta.processCommandLine || '',
        sessionAgentId: hookState?.sessionId || '',
      });
    }
    return list;
  }

  _resetServerBoundState({ serverPid = '', startedAtMs = 0, strict = true, prevInstance = null, nextInstance = null } = {}) {
    this._paneAgentStatuses.clear();
    this._paneMeta.clear();
    this._ackedAtByPane.clear();
    this._lastPaneCmds.clear();
    this._portCache.clear();
    this._lastPortScanAt = 0;
    this._lastScreenCaptureState.clear();
    this._borderConfigEnsured = false;
    this._lastPerfTickAt = null;
    this._scheduleStatePersist();

    if (this._perfTelemetry && typeof this._perfTelemetry.reset === 'function') {
      const resetPayload = this._perfTelemetry.reset(nextInstance || '');
      if (resetPayload?.serialized) {
        this._broadcastPerf(resetPayload.serialized);
      }
    }

    if (this._agentEvents) {
      if (typeof this._agentEvents.resetForServer === 'function') {
        this._agentEvents.resetForServer({ serverPid, startedAtMs, strict });
      } else if (typeof this._agentEvents.resetPaneStates === 'function') {
        this._agentEvents.resetPaneStates();
      }
    }

    if (this._notificationStore) {
      if (nextInstance && typeof this._notificationStore.invalidateForServer === 'function') {
        this._notificationStore.invalidateForServer(nextInstance);
      } else if (!nextInstance && typeof this._notificationStore.removeAllPaneBound === 'function') {
        this._notificationStore.removeAllPaneBound({ reason: 'sessions-closed' });
      }
    }

    if (this._onServerRestart) {
      try {
        this._onServerRestart({ prevInstance, nextInstance });
      } catch {
        // Ignore restart listener failures.
      }
    }
  }

  /** Fast-path update triggered immediately when an Agent Hook arrives over HTTP. */
  handleAgentEvent(ev) {
    if (!ev || !ev.paneId || ev._fromMonitor) return;
    if (ev.tmuxServerPid && this._serverPid && String(ev.tmuxServerPid) !== this._serverPid) {
      void this.poll();
      return;
    }
    const now = Date.now();
    const paneId = ev.paneId;
    const meta = this._paneMeta.get(paneId) || {
      sessionId: ev.session || ev.sessionId || '',
      sessionName: ev.session || '',
      windowId: ev.windowId || '',
      windowIndex: ev.windowIndex ?? 0,
      windowName: ev.windowName || '',
      command: ev.command || '',
      title: '',
      path: '',
    };

    if (!this._paneMeta.has(paneId) && meta.windowId) {
      this._paneMeta.set(paneId, meta);
    }

    const hookState = this._agentEvents?.getPaneState?.(paneId) || {
      ...ev,
      updatedAt: ev.timestamp || now,
    };
    const prevStatus = this._paneAgentStatuses.get(paneId) || null;
    if (hookState?.pendingApprovalDebounce && prevStatus?.status === 'working') {
      return;
    }
    const processMatch = prevStatus?.agentType
      ? { agentType: prevStatus.agentType, command: prevStatus.command || meta.command || '' }
      : null;

    if (ev.state === 'agent_running' && hookState?.status !== 'permission') {
      this._ackedAtByPane.delete(paneId);
    }

    const ackedAt = this._ackedAtByPane.get(paneId) || 0;
    const fused = fusePaneAgentStatus({
      pane: {
        id: paneId,
        command: meta.command || ev.command || '',
        title: meta.title || '',
        path: meta.path || '',
        windowId: meta.windowId || '',
      },
      hookState,
      processMatch,
      prevStatus,
      ackedAt,
      now,
    });

    if (fused) {
      if (fused.status === 'done' && (this._ackedAtByPane.get(paneId) || 0) >= (fused.updatedAt || 0)) {
        fused.unread = false;
      }
      this._paneAgentStatuses.set(paneId, fused);
    } else {
      this._paneAgentStatuses.delete(paneId);
    }

    // Auto-clear handled/superseded notifications on state transitions.
    if (fused?.status === 'working' || (!fused && ev.state === 'agent_running')) {
      this._ackedAtByPane.delete(paneId);
      this._clearPaneNotifications(paneId, { reason: 'working' });
    } else if (prevStatus?.status === 'permission' && fused?.status !== 'permission') {
      this._clearPaneNotifications(paneId, { onlyBlocking: true, reason: 'permission-resolved' });
    } else if (ev.state === 'session_started') {
      this._clearPaneNotifications(paneId, { reason: 'session-started' });
    } else if (prevStatus?.status === 'failed' && fused?.status === 'idle') {
      this._clearPaneNotifications(paneId, { states: ['failed'], reason: 'failure-resolved' });
    } else if (ev.state === 'session_ended' || ev.state === 'process_exited') {
      this._clearPaneNotifications(paneId, { onlyBlocking: true, reason: 'session-ended' });
    }

    this._publishAgentSnapshot(this._sessionsForSnapshot(), now);
  }

  _sessionsForSnapshot() {
    if (this._lastSessions.length > 0) return this._lastSessions;
    const bySession = new Map();
    for (const [paneId, meta] of this._paneMeta.entries()) {
      if (!meta.windowId) continue;
      const sessKey = meta.sessionId || meta.sessionName || 'default';
      let sess = bySession.get(sessKey);
      if (!sess) {
        sess = { id: sessKey, name: meta.sessionName || sessKey, windows: [] };
        bySession.set(sessKey, sess);
      }
      let win = sess.windows.find((w) => w.id === meta.windowId);
      if (!win) {
        win = { id: meta.windowId, index: meta.windowIndex ?? 0, name: meta.windowName || '', panes: [] };
        sess.windows.push(win);
      }
      win.panes.push({ id: paneId, command: meta.command || '' });
    }
    return [...bySession.values()];
  }

  /** Acknowledge finished / unread indicators (and optionally attention alerts) for a pane, window, or session. */
  acknowledgePane({ paneId, windowId, sessionId, includeAttention = false } = {}) {
    const now = Date.now();
    let changed = false;
    const targetPaneIds = new Set();
    const activeBlockingPaneIds = new Set();

    const hasSpecificTarget = Boolean(paneId || windowId);
    if (paneId) targetPaneIds.add(String(paneId));

    for (const [id, meta] of this._paneMeta.entries()) {
      const matchesPane = Boolean(paneId && id === paneId);
      const matchesWindow = Boolean(windowId && meta?.windowId === windowId);
      const matchesSession = !hasSpecificTarget && Boolean(sessionId && (meta?.sessionId === sessionId || meta?.sessionName === sessionId));
      if (matchesPane || matchesWindow || matchesSession) {
        targetPaneIds.add(id);
      }
    }

    for (const [id, entry] of this._paneAgentStatuses.entries()) {
      const meta = this._paneMeta.get(id);
      const matchesPane = Boolean(paneId && id === paneId);
      const matchesWindow = Boolean(windowId && meta?.windowId === windowId);
      const matchesSession = !hasSpecificTarget && Boolean(sessionId && (meta?.sessionId === sessionId || meta?.sessionName === sessionId));
      if (!matchesPane && !matchesWindow && !matchesSession) continue;
      targetPaneIds.add(id);

      if (entry.status === 'done' && entry.unread) {
        entry.unread = false;
        this._ackedAtByPane.set(id, now);
        changed = true;
      } else if (includeAttention && (entry.status === 'permission' || entry.status === 'failed')) {
        entry.unread = false;
        entry.dismissed = true;
        entry.status = 'idle';
        this._ackedAtByPane.set(id, now);
        this._agentEvents?.clearPaneState?.(id);
        changed = true;
      }

      if (!includeAttention && entry.status === 'permission' && !entry.dismissed) {
        activeBlockingPaneIds.add(id);
      }
    }

    if (this._notificationStore) {
      if (typeof this._notificationStore.removeByPanes === 'function') {
        const fullClearPanes = [];
        const nonBlockingOnlyPanes = [];
        for (const id of targetPaneIds) {
          if (activeBlockingPaneIds.has(id)) nonBlockingOnlyPanes.push(id);
          else fullClearPanes.push(id);
        }
        const reason = includeAttention ? 'attention-dismissed' : 'acknowledged';
        if (fullClearPanes.length > 0) {
          this._notificationStore.removeByPanes(fullClearPanes, { reason });
        }
        if (nonBlockingOnlyPanes.length > 0) {
          this._notificationStore.removeByPanes(nonBlockingOnlyPanes, {
            excludeBlocking: true,
            reason,
          });
        }
        if (windowId && typeof this._notificationStore.removeByWindow === 'function') {
          this._notificationStore.removeByWindow(
            { windowId: String(windowId) },
            {
              excludeBlocking: !includeAttention,
              keepBlockingPaneIds: includeAttention ? null : activeBlockingPaneIds,
              reason,
            },
          );
        } else if (!hasSpecificTarget && sessionId && typeof this._notificationStore.removeBySession === 'function') {
          let sessionName = '';
          for (const meta of this._paneMeta.values()) {
            if (meta?.sessionId === sessionId || meta?.sessionName === sessionId) {
              sessionName = meta.sessionName || '';
              break;
            }
          }
          this._notificationStore.removeBySession(sessionName || String(sessionId), {
            excludeBlocking: !includeAttention,
            keepBlockingPaneIds: includeAttention ? null : activeBlockingPaneIds,
            reason,
          });
        }
      } else if (typeof this._notificationStore.markReadByPane === 'function' && paneId) {
        this._notificationStore.markReadByPane(String(paneId));
      }
    }

    if (changed) {
      this._publishAgentSnapshot(this._sessionsForSnapshot(), now);
      this._scheduleStatePersist();
    }
    return changed;
  }

  /** A slow round does not pile up behind the interval: the next tick joins it. */
  poll() {
    if (this._polling) return this._polling;
    const running = this._poll().finally(() => {
      if (this._polling === running) this._polling = null;
    });
    this._polling = running;
    return running;
  }

  async _poll() {
    const generation = this._generation;
    const pollStartedAt = Date.now();
    try {
      const batched = this._snapshotServerState ? await this._snapshotServerState() : null;
      const canUseBatch = Boolean(
        batched
        && Array.isArray(batched.sessions)
        && batched.sessions.every((session) => session.id),
      );
      const serverInstance = canUseBatch ? (batched.serverInstance || null) : null;
      const sessions = canUseBatch ? batched.sessions : await tmux.listSessions();
      if (generation !== this._generation) return;

      if (serverInstance) {
        const parsed = parseServerInstance(serverInstance);
        if (parsed) {
          const prevServerInstance = this._serverInstance;
          if (prevServerInstance && prevServerInstance !== serverInstance) {
            this._resetServerBoundState({
              serverPid: parsed.pid,
              startedAtMs: parsed.startedAtMs,
              strict: true,
              prevInstance: prevServerInstance,
              nextInstance: serverInstance,
            });
          } else {
            this._agentEvents?.resetForServer?.({
              serverPid: parsed.pid,
              startedAtMs: parsed.startedAtMs,
              strict: false,
            });
          }
          this._serverInstance = serverInstance;
          this._serverPid = parsed.pid;
          this._serverStartedAtMs = parsed.startedAtMs;
          if (prevServerInstance !== serverInstance && this._onServerInstance) {
            try {
              this._onServerInstance(serverInstance);
            } catch {
              // Ignore server instance listener failures.
            }
          }
        }
      } else if (sessions.length === 0) {
        if (this._serverInstance || this._paneMeta.size > 0 || this._paneAgentStatuses.size > 0) {
          this._resetServerBoundState({
            strict: true,
            prevInstance: this._serverInstance,
            nextInstance: null,
          });
        }
        this._serverInstance = null;
        this._serverPid = '';
        this._serverStartedAtMs = 0;
      }

      // Re-apply the global pane-border config once whenever a tmux server
      // (re)appears — options are runtime-only and reset on tmux restart.
      if (sessions.length > 0) {
        if (!this._borderConfigEnsured) {
          this._borderConfigEnsured = true;
          // On a transient failure, re-arm so the next poll retries.
          tmux.ensurePaneBorderConfig().catch(() => { this._borderConfigEnsured = false; });
          // The same moment for the environment new panes start from. On its
          // own and without a retry: pane labels do not depend on it.
          tmux.ensureHyperlinkEnvironment().catch(() => {});
        }
      } else {
        this._borderConfigEnsured = false;
      }

      const rawSessions = await Promise.all(
        sessions.map(async (session) => {
          const windows = canUseBatch
            ? (batched.windowsBySession.get(session.id) || [])
            : await tmux.listWindows(session.name);
          let paneCommands = [];
          if (canUseBatch) {
            paneCommands = batched.paneCommandsBySession.get(session.id) || [];
          } else {
            try {
              paneCommands = await tmux.listPaneCommands(session.name);
            } catch {
              // Ignore — pane command fetch failure should not abort status
            }
          }
          return { session, windows, paneCommands };
        }),
      );
      if (generation !== this._generation) return;

      // Scan host process tree first so port scanning can reuse the computed process tree
      // without spawning a duplicate `ps -eo pid=,ppid=`.
      const hasAnyPid = rawSessions.some(({ paneCommands }) => paneCommands.some((pc) => pc.pid > 0));
      let processMap = new Map();
      let sharedProcessSnapshot = null;
      let snapshotAttempted = false;
      if (hasAnyPid) {
        if (!this._hasCustomScanProcesses && this._perfTelemetry) {
          snapshotAttempted = true;
          try {
            sharedProcessSnapshot = await this._fetchSharedProcessSnapshot();
            if (sharedProcessSnapshot && sharedProcessSnapshot.available && sharedProcessSnapshot.byPid instanceof Map) {
              const sessionsForHydrate = rawSessions.map(({ session, paneCommands }) => ({
                ...session,
                _paneCommands: paneCommands,
              }));
              await this._hydratePaneTreeCmdlines(sharedProcessSnapshot, sessionsForHydrate);
              if (generation !== this._generation) return;
              processMap = toAgentProcessMap(sharedProcessSnapshot);
            }
          } catch {
            sharedProcessSnapshot = null;
            processMap = new Map();
          }
        } else {
          try {
            processMap = await this._scanProcesses();
          } catch {
            processMap = new Map();
          }
        }
      }
      if (generation !== this._generation) return;
      const childrenByPpid = buildProcessChildrenMap(processMap);
      const reusableChildrenByPid = sharedProcessSnapshot?.children instanceof Map && sharedProcessSnapshot.children.size > 0
        ? sharedProcessSnapshot.children
        : (childrenByPpid.size > 0 ? childrenByPpid : null);

      // Gate port scanning on a single server-wide timer (plus new/changed pane PIDs)
      // and refresh every live pane from that single scan to prevent TTL phase-desync.
      const allLivePanePids = new Map();
      let hasNewOrChangedPanePid = false;
      const portScanNow = Date.now();
      for (const { paneCommands } of rawSessions) {
        for (const pc of paneCommands) {
          if (!(pc.pid > 0)) continue;
          allLivePanePids.set(pc.paneId, pc.pid);
          const cached = this._portCache.get(pc.paneId);
          if (!cached || cached.pid !== pc.pid) {
            hasNewOrChangedPanePid = true;
          }
        }
      }
      const portScanExpired = this._lastPortScanAt === 0 || (portScanNow - this._lastPortScanAt) >= PORT_CACHE_TTL_MS;
      if (allLivePanePids.size > 0 && (portScanExpired || hasNewOrChangedPanePid)) {
        let newPortMap = new Map();
        try {
          newPortMap = reusableChildrenByPid
            ? await this._scanPorts(allLivePanePids, { childrenByPid: reusableChildrenByPid })
            : await this._scanPorts(allLivePanePids);
        } catch {
          // Port scan failure should not abort status
        }
        if (generation !== this._generation) return;
        this._lastPortScanAt = portScanNow;
        for (const [paneId, pid] of allLivePanePids) {
          const ports = newPortMap instanceof Map ? (newPortMap.get(paneId) || []) : [];
          this._portCache.set(paneId, { pid, ports, timestamp: portScanNow });
        }
      }

      // Project same-session single-pane `@anymux_parked=1` backing windows onto their
      // live logical host window so status, agent badges, hooks, and perf telemetry all
      // see a single unified window membership.
      const paneRuntimeInfo = new Map(); // paneId -> { physicalWindowId, windowActivity, isSinglePaneWindow }
      const sessionsWithWindows = rawSessions.map(({ session, windows, paneCommands }) => {
        const physicalPanesByWindow = new Map();
        for (const w of windows) {
          const physPanes = paneCommands.filter((pc) => (pc.windowId && w.id ? pc.windowId === w.id : pc.windowIndex === w.index));
          physicalPanesByWindow.set(w.id || `idx:${w.index}`, physPanes);
        }

        const liveHostsById = new Map();
        for (const w of windows) {
          if (!w.parked && w.id) liveHostsById.set(w.id, w);
        }

        const parkedByHostId = new Map();
        const foldedWindowIds = new Set();
        for (const w of windows) {
          if (!w.parked || !w.id) continue;
          const physPanes = physicalPanesByWindow.get(w.id) || [];
          if (physPanes.length !== 1) continue; // Self-heal if manually split in native tmux
          const solePc = physPanes[0];
          const hostId = solePc.hostWindowId;
          if (!hostId || hostId === w.id || !liveHostsById.has(hostId)) continue;
          foldedWindowIds.add(w.id);
          let list = parkedByHostId.get(hostId);
          if (!list) {
            list = [];
            parkedByHostId.set(hostId, list);
          }
          list.push({ win: w, pc: solePc });
        }

        const windowsWithPanes = [];
        for (const w of windows) {
          if (w.id && foldedWindowIds.has(w.id)) continue;
          const physPanes = physicalPanesByWindow.get(w.id || `idx:${w.index}`) || [];
          const isSinglePhysPane = physPanes.length === 1;
          const hostPaneEntries = physPanes.map((pc, idx) => {
            const cached = this._portCache.get(pc.paneId);
            const ports = cached ? cached.ports : [];
            paneRuntimeInfo.set(pc.paneId, {
              physicalWindowId: w.id || '',
              windowActivity: Number(w.activity || 0),
              isSinglePaneWindow: isSinglePhysPane,
            });
            return {
              order: Number.isInteger(pc.logicalOrder) ? pc.logicalOrder : null,
              seq: idx,
              pane: { id: pc.paneId, command: pc.command, path: pc.path, ports },
            };
          });

          const folded = w.id ? (parkedByHostId.get(w.id) || []) : [];
          for (let i = 0; i < folded.length; i += 1) {
            const { win: parkedWin, pc } = folded[i];
            const cached = this._portCache.get(pc.paneId);
            const ports = cached ? cached.ports : [];
            paneRuntimeInfo.set(pc.paneId, {
              physicalWindowId: parkedWin.id || '',
              windowActivity: Number(parkedWin.activity || 0),
              isSinglePaneWindow: true,
            });
            hostPaneEntries.push({
              order: Number.isInteger(pc.logicalOrder) ? pc.logicalOrder : null,
              seq: hostPaneEntries.length + i,
              pane: {
                id: pc.paneId,
                command: pc.command,
                path: pc.path,
                ports,
                parked: true,
                physicalWindowId: parkedWin.id,
              },
            });
          }

          if (folded.length > 0) {
            hostPaneEntries.sort((a, b) => {
              const ao = a.order ?? Number.MAX_SAFE_INTEGER;
              const bo = b.order ?? Number.MAX_SAFE_INTEGER;
              return ao !== bo ? ao - bo : a.seq - b.seq;
            });
          }
          windowsWithPanes.push({ ...w, panes: hostPaneEntries.map((e) => e.pane) });
        }

        const logicalWindowCount = foldedWindowIds.size > 0
          ? Math.max(0, (Number(session.windows) || windows.length) - foldedWindowIds.size)
          : session.windows;
        return {
          ...session,
          windows: logicalWindowCount,
          windowDetails: windowsWithPanes,
          _paneCommands: paneCommands,
        };
      });
      if (generation !== this._generation) return;

      const totalSessions = sessionsWithWindows.length;
      const totalWindows = sessionsWithWindows.reduce(
        (sum, s) => sum + s.windows,
        0,
      );

      // Prune _portCache and _lastScreenCaptureState entries for panes that no longer exist
      const livePaneIds = new Set(
        sessionsWithWindows.flatMap((s) => (s._paneCommands || []).map((pc) => pc.paneId)),
      );
      for (const cachedId of this._portCache.keys()) {
        if (!livePaneIds.has(cachedId)) {
          this._portCache.delete(cachedId);
        }
      }
      for (const cachedId of this._lastScreenCaptureState.keys()) {
        if (!livePaneIds.has(cachedId)) {
          this._lastScreenCaptureState.delete(cachedId);
        }
      }

      // Broadcast pane-cmd on any foreground process change
      const currentPaneCmds = new Map();
      for (const session of sessionsWithWindows) {
        for (const pc of (session._paneCommands || [])) {
          currentPaneCmds.set(pc.paneId, pc.command);
        }
      }
      const hasBaseline = this._lastPaneCmds.size > 0;
      if (hasBaseline) {
        for (const [paneId, cmd] of currentPaneCmds) {
          if (this._lastPaneCmds.get(paneId) !== cmd) {
            this._broadcast(JSON.stringify({ type: 'pane-cmd', paneId, cmd }));
          }
        }
        for (const paneId of this._lastPaneCmds.keys()) {
          if (!currentPaneCmds.has(paneId)) this._lastPaneCmds.delete(paneId);
        }
      }
      this._lastPaneCmds = currentPaneCmds;

      const pollNow = Date.now();
      const addedNotifications = [];
      const nextFusedPanes = new Map();
      const snapshotSessions = [];
      const pendingPanes = [];
      const screenCandidateIds = [];
      const cachedScreenByPane = new Map();

      for (const session of sessionsWithWindows) {
        const paneCommands = session._paneCommands || [];
        const pcByPane = new Map(paneCommands.map((pc) => [pc.paneId, pc]));

        for (const w of session.windowDetails) {
          for (const pane of w.panes) {
            const pc = pcByPane.get(pane.id) || { paneId: pane.id, command: pane.command, path: pane.path, pid: 0, title: '' };
            const paneLabel = pc.label || pane.label || '';
            const prevMeta = this._paneMeta.get(pane.id) || null;
            const runtimeInfo = paneRuntimeInfo.get(pane.id) || {
              physicalWindowId: w.id || '',
              windowActivity: Number(w.activity || 0),
              isSinglePaneWindow: w.panes.length === 1,
            };
            const meta = {
              sessionId: session.id || session.name,
              sessionName: session.name,
              windowId: w.id,
              windowIndex: w.index,
              windowName: w.name || '',
              command: pc.command || '',
              title: pc.title || '',
              label: paneLabel,
              pid: pc.pid || 0,
              path: pc.path || '',
              seenAt: pollNow,
            };
            this._paneMeta.set(pane.id, meta);

            const processMatch = pc.pid > 0 ? resolvePaneAgentFromProcesses(pc.pid, processMap, childrenByPpid) : null;
            meta.agentType = processMatch?.agentType || matchAgentFromCommand(pc.command) || '';
            meta.processCommandLine = processMatch?.commandLine || '';
            const hasLiveProcess = Boolean(meta.agentType);
            let hookState = this._agentEvents?.getPaneState?.(pane.id) || null;
            let prevStatus = this._paneAgentStatuses.get(pane.id) || null;

            const pidChanged = Boolean(prevMeta?.pid > 0 && pc.pid > 0 && prevMeta.pid !== pc.pid);
            if (pidChanged) {
              prevStatus = null;
              this._ackedAtByPane.delete(pane.id);
              this._lastScreenCaptureState.delete(pane.id);
              this._clearPaneNotifications(pane.id, { reason: 'pane-respawned' });
              if (hookState && (hookState.updatedAt || 0) <= (prevMeta.seenAt || 0)) {
                this._agentEvents?.clearPaneState?.(pane.id);
                hookState = null;
              }
            }

            if (hookState) {
              const wrongServerPid = Boolean(hookState.tmuxServerPid && this._serverPid && hookState.tmuxServerPid !== this._serverPid);
              const predatesServer = Boolean(
                this._serverStartedAtMs > 0
                && (hookState.updatedAt || 0) > 0
                && hookState.updatedAt < this._serverStartedAtMs - 2000,
              );
              const crossWindowOrCwd = !hasLiveProcess && (
                (hookState.windowId && w.id && hookState.windowId !== w.id)
                || (hookState.cwd && pc.path && normalizeDirPath(hookState.cwd) !== normalizeDirPath(pc.path))
              );
              if (wrongServerPid || predatesServer || crossWindowOrCwd) {
                this._agentEvents?.clearPaneState?.(pane.id);
                hookState = null;
              }
            }

            const hintAgent = processMatch?.agentType || matchAgentFromCommand(pc.command) || hookState?.agentType || prevStatus?.agentType || '';
            const outputOffset = (typeof pc.outputOffset === 'string' && /^\d+$/.test(pc.outputOffset))
              ? pc.outputOffset
              : (Number.isInteger(pc.outputOffset) && pc.outputOffset >= 0 ? String(pc.outputOffset) : null);
            if (hasLiveProcess) {
              const cachedCapture = this._lastScreenCaptureState.get(pane.id);
              const hookUpdatedAt = Number(hookState?.updatedAt || 0);
              const sameExactOffset = Boolean(
                cachedCapture
                && outputOffset !== null
                && cachedCapture.outputOffset === outputOffset
                && cachedCapture.pid === (pc.pid || 0)
                && cachedCapture.command === (pc.command || ''),
              );
              const isQuietState = Boolean(prevStatus && (prevStatus.status === 'idle' || prevStatus.status === 'done'));
              const sameQuietWindowActivity = Boolean(
                cachedCapture
                && outputOffset === null
                && cachedCapture.outputOffset === null
                && runtimeInfo.isSinglePaneWindow
                && isQuietState
                && runtimeInfo.windowActivity > 1_000_000_000
                && cachedCapture.activity === runtimeInfo.windowActivity
                && cachedCapture.pid === (pc.pid || 0)
                && cachedCapture.command === (pc.command || '')
                && cachedCapture.hookUpdatedAt === hookUpdatedAt
                && (pollNow - cachedCapture.capturedAt) >= 2_500,
              );
              if (sameExactOffset || sameQuietWindowActivity) {
                cachedScreenByPane.set(pane.id, cachedCapture.screenText || '');
              } else {
                screenCandidateIds.push(pane.id);
              }
            }
            pendingPanes.push({
              pane,
              pc,
              paneLabel,
              meta,
              processMatch,
              hasLiveProcess,
              hookState,
              prevStatus,
              hintAgent,
              windowId: w.id,
              outputOffset,
              windowActivity: runtimeInfo.windowActivity,
            });
          }
        }

        snapshotSessions.push({
          id: session.id || session.name,
          name: session.name,
          windows: session.windowDetails,
        });
      }

      let screenTailMap = new Map();
      if (screenCandidateIds.length > 0 && this._capturePaneTails) {
        try {
          const captured = await this._capturePaneTails(screenCandidateIds);
          if (captured instanceof Map) screenTailMap = captured;
        } catch {
          screenTailMap = new Map();
        }
        if (generation !== this._generation) return;
      }

      for (const { pane, pc, paneLabel, meta, processMatch, hasLiveProcess, hookState: initialHookState, prevStatus, hintAgent, windowId, outputOffset, windowActivity } of pendingPanes) {
        let hookState = initialHookState;
        const reusedScreen = cachedScreenByPane.has(pane.id);
        const screenText = reusedScreen ? (cachedScreenByPane.get(pane.id) || '') : (screenTailMap.get(pane.id) || '');
        if (hasLiveProcess && !reusedScreen && this._capturePaneTails) {
          this._lastScreenCaptureState.set(pane.id, {
            outputOffset,
            activity: windowActivity,
            pid: pc.pid || 0,
            command: pc.command || '',
            hookUpdatedAt: Number(hookState?.updatedAt || 0),
            capturedAt: pollNow,
            screenText,
          });
        }
        const screenMatch = screenText ? detectAgentFromScreen(screenText, hintAgent) : null;
        if (hookState?.asyncAttention && hookState.status === 'permission' && screenText) {
          const titleCheck = detectAgentFromTitle(pc.title || '', hintAgent);
          const asyncAt = hookState.asyncAttentionAt || hookState.updatedAt || 0;
          if ((pollNow - asyncAt) > 5_000 && titleCheck?.status !== 'permission' && screenMatch?.status !== 'permission') {
            const nextStatus = screenMatch?.status === 'working' ? 'working' : 'idle';
            if (this._agentEvents?.clearAsyncAttention?.(pane.id, nextStatus)) {
              hookState = this._agentEvents.getPaneState(pane.id) || null;
            }
          }
        }

        const ackedAt = this._ackedAtByPane.get(pane.id) || 0;
        const fused = fusePaneAgentStatus({
          pane: { id: pane.id, command: pc.command, title: pc.title || '', label: paneLabel, path: pc.path || '', windowId },
          hookState,
          processMatch,
          screenMatch,
          prevStatus,
          ackedAt,
          now: pollNow,
        });

        if (!fused && hookState?.status === 'done' && !hasLiveProcess) {
          this._agentEvents?.clearDecayedExitedDone?.(pane.id, { ackedAt, now: pollNow });
        }

        const clearedScreenStartupDialog = Boolean(
          hookState?.origin === 'screen'
          && hookState?.status === 'permission'
          && isStartupDialogKind(hookState.interactiveKind)
          && fused?.status !== 'permission',
        );
        if (
          clearedScreenStartupDialog
          || (hookState?.status === 'permission' && fused?.status === 'idle' && fused.source === 'screen')
        ) {
          const nextStatus = fused?.status === 'working' ? 'working' : 'idle';
          this._agentEvents?.clearStalePermission?.(pane.id, nextStatus);
          this._clearPaneNotifications(pane.id, {
            onlyBlocking: true,
            reason: 'permission-resolved',
            legacyMarkRead: true,
          });
          if (this._onAgentState) {
            try {
              this._onAgentState({
                paneId: pane.id,
                state: nextStatus === 'working' ? 'agent_running' : 'session_started',
                status: nextStatus,
                agentType: fused?.agentType || hookState.agentType,
                source: fused?.agentType || hookState.agentType,
                _fromMonitor: true,
              });
            } catch {
              // Ignore monitor event listener errors.
            }
          }
        } else if (
          hookState?.origin === 'screen'
          && fused?.source === 'screen'
          && fused?.status === 'permission'
          && isStartupDialogKind(fused.interactiveKind)
          && fused.interactivePrompt
          && fused.interactivePrompt !== hookState.interactivePrompt
        ) {
          this._agentEvents?.ingest?.({
            source: fused.agentType,
            agent: fused.agentType,
            origin: 'screen',
            event: 'permission_wait',
            state: 'waiting_attention',
            session: meta.sessionName,
            windowIndex: meta.windowIndex,
            windowId: meta.windowId,
            windowName: meta.windowName,
            paneId: fused.paneId,
            serverInstance: this._serverInstance || '',
            prevCommand: fused.command,
            reason: fused.reason || '',
            interactiveKind: fused.interactiveKind,
            interactivePrompt: fused.interactivePrompt,
          }, { notify: false, recordDedupe: false });
        }

        if (fused) {
          if (fused.status === 'working' && prevStatus?.status !== 'working') {
            this._clearPaneNotifications(pane.id, { reason: 'working' });
          } else if (prevStatus?.status === 'permission' && fused.status !== 'permission') {
            this._clearPaneNotifications(pane.id, { onlyBlocking: true, reason: 'permission-resolved' });
          } else if (prevStatus?.status === 'failed' && fused.status !== 'failed') {
            this._clearPaneNotifications(pane.id, { states: ['failed'], reason: 'failure-resolved' });
          }
          if (fused.status === 'done' && (this._ackedAtByPane.get(pane.id) || 0) >= (fused.updatedAt || 0)) {
            fused.unread = false;
          }
          if (fused.source !== 'hook' && fused.agentType) {
            const notice = this._maybeRecordAgentNotification(fused, prevStatus, meta);
            if (notice) addedNotifications.push(notice);
          }
          nextFusedPanes.set(pane.id, fused);
        } else if (prevStatus?.status === 'permission') {
          this._clearPaneNotifications(pane.id, { onlyBlocking: true, reason: 'permission-resolved' });
        }
      }

      let prunedMetaOrAck = false;
      for (const paneId of this._paneMeta.keys()) {
        if (!livePaneIds.has(paneId)) {
          this._paneMeta.delete(paneId);
          prunedMetaOrAck = true;
        }
      }
      for (const paneId of this._ackedAtByPane.keys()) {
        if (!livePaneIds.has(paneId)) {
          this._ackedAtByPane.delete(paneId);
          prunedMetaOrAck = true;
        }
      }
      this._agentEvents?.pruneMissingPanes?.(livePaneIds, { beforeTimestamp: pollStartedAt - 1000 });
      this._paneAgentStatuses = nextFusedPanes;
      this._lastSessions = snapshotSessions;
      if (prunedMetaOrAck) this._scheduleStatePersist();

      if (typeof this._notificationStore?.pruneForLiveState === 'function') {
        const liveWindowIds = new Set();
        for (const { windows } of rawSessions) {
          for (const w of windows) {
            if (w?.id) liveWindowIds.add(w.id);
          }
        }
        const liveSessions = new Set(sessionsWithWindows.map((s) => s.name).filter(Boolean));
        const addedIds = new Set(addedNotifications.map((n) => n?.id).filter(Boolean));
        this._notificationStore.pruneForLiveState({
          livePaneIds,
          liveWindowIds,
          liveSessions,
          paneStatuses: nextFusedPanes,
          serverInstance: this._serverInstance || '',
          beforeTimestamp: pollStartedAt,
          excludeIds: addedIds,
        });
      }

      this.broadcastNotifications(addedNotifications);

      // Strip internal _paneCommands before broadcasting status
      const sessionsForPayload = sessionsWithWindows.map(({ _paneCommands: _, ...rest }) => rest);
      const statusMessage = {
        type: 'status',
        data: { sessions: sessionsForPayload, totalSessions, totalWindows },
      };
      const serialized = JSON.stringify(statusMessage);
      if (serialized !== this.previousState) {
        this.previousState = serialized;
        this._broadcast(serialized);
      }

      this._publishAgentSnapshot(snapshotSessions, pollNow);

      if (this._perfTelemetry) {
        const { anyActive, anyVisible } = this._getPerfDemand();
        if (anyActive) {
          const perfNow = Date.now();
          const throttled = !anyVisible
            && this._lastPerfTickAt !== null
            && (perfNow - this._lastPerfTickAt) < PERF_HIDDEN_THROTTLE_MS;
          if (!throttled) {
            this._lastPerfTickAt = perfNow;
            try {
              const perfResult = await this._perfTelemetry.updateFromMonitor({
                sessions: sessionsWithWindows,
                processSnapshot: sharedProcessSnapshot,
                snapshotAttempted,
                serverInstance: this._serverInstance || '',
                serverPid: this._serverPid || '',
                now: perfNow,
              });
              if (generation === this._generation && perfResult?.changed && perfResult.serialized) {
                this._broadcastPerf(perfResult.serialized);
              }
            } catch {
              // Telemetry errors must not interrupt StatusMonitor status/agent updates.
            }
          }
        }
      }
    } catch (err) {
      if (generation !== this._generation) return;
      const errorMessage = {
        type: 'error',
        data: { message: err.message },
      };
      this._broadcast(JSON.stringify(errorMessage));
    }
  }

  _maybeRecordAgentNotification(fused, prevStatus, meta) {
    if (!this._notificationStore && !this._agentEvents) return null;
    let state = null;
    let event = null;
    if (fused.status === 'permission' && prevStatus?.status !== 'permission') {
      state = 'waiting_attention';
      event = 'permission_wait';
    } else if (fused.status === 'failed' && prevStatus?.status !== 'failed') {
      state = 'failed';
      event = 'stop_failure';
    } else if (fused.status === 'done' && prevStatus && ACTIVE_STATES_BEFORE_DONE.has(prevStatus.status)) {
      state = 'agent_stopped';
      event = 'agent_stop';
    }
    if (!state) return null;

    const reason = (fused.status === 'permission' ? fused.reason : '')
      || fused.lastMessage
      || fused.reason
      || fused.prompt
      || (fused.label !== fused.command ? fused.label : '');
    if (this._agentEvents) {
      const result = this._agentEvents.ingest({
        source: fused.agentType,
        agent: fused.agentType,
        origin: fused.source === 'screen' ? 'screen' : (fused.source || 'monitor'),
        event,
        state,
        session: meta.sessionName,
        windowIndex: meta.windowIndex,
        windowId: meta.windowId,
        windowName: meta.windowName,
        paneId: fused.paneId,
        serverInstance: this._serverInstance || '',
        prevCommand: fused.command,
        reason,
        ...(fused.interactiveKind ? { interactiveKind: fused.interactiveKind } : {}),
        ...(fused.interactivePrompt ? { interactivePrompt: fused.interactivePrompt } : {}),
      }, { notify: true });
      if (result?.event && !result.duplicate && this._onAgentState) {
        try {
          this._onAgentState({ ...result.event, _fromMonitor: true });
        } catch {
          // Ignore monitor event listener errors.
        }
      }
      return result.notification;
    }

    const notification = this._notificationStore.add({
      type: 'agent-event',
      state,
      source: fused.agentType,
      event,
      session: meta.sessionName,
      windowIndex: meta.windowIndex,
      windowId: meta.windowId,
      windowName: meta.windowName,
      prevCommand: fused.command,
      paneId: fused.paneId,
      serverInstance: this._serverInstance || '',
      reason,
    });
    if (this._onAgentState) {
      try {
        this._onAgentState({
          paneId: fused.paneId,
          state,
          event,
          agentType: fused.agentType,
          source: fused.agentType,
          reason,
          _fromMonitor: true,
        });
      } catch {
        // Ignore monitor event listener errors.
      }
    }
    return notification;
  }

  _publishAgentSnapshot(sessions, now, { broadcast = true, persist = true } = {}) {
    const snapshot = buildAgentStatusSnapshot({
      sessions,
      fusedPanes: this._paneAgentStatuses,
      serverInstance: this._serverInstance || '',
      updatedAt: now,
    });
    this._agentSnapshot = snapshot;

    const sig = stableSnapshotSignature(snapshot);
    if (snapshot.hasAgents) {
      if (sig !== this._lastAgentSignature) {
        this._lastAgentSignature = sig;
        const msg = JSON.stringify({ type: 'agent-status', data: snapshot });
        this._lastAgentStatusSerialized = msg;
        this._hadAgentStatus = true;
        if (broadcast) this._broadcast(msg);
        if (persist) this._scheduleStatePersist();
      }
    } else if (this._hadAgentStatus) {
      this._hadAgentStatus = false;
      this._lastAgentSignature = null;
      this._lastAgentStatusSerialized = null;
      if (broadcast) this._broadcast(JSON.stringify({ type: 'agent-status', data: snapshot }));
      if (persist) this._scheduleStatePersist();
    }
  }

  async _fetchSharedProcessSnapshot() {
    if (this._loadProcessSnapshotOverride) {
      return this._loadProcessSnapshotOverride();
    }
    if (typeof this._perfTelemetry?.loadSnapshot === 'function') {
      return this._perfTelemetry.loadSnapshot();
    }
    return loadProcessSnapshot();
  }

  async _hydratePaneTreeCmdlines(snapshot, sessions) {
    const hydrateFn = this._populateCmdlinesOverride
      || (typeof this._perfTelemetry?.populateCmdlines === 'function'
        ? (snap, pids) => this._perfTelemetry.populateCmdlines(snap, pids)
        : (process.platform === 'linux' ? populateLinuxCmdlines : null));
    if (!hydrateFn) return;

    const candidatePids = collectPaneTreePids(sessions, snapshot);
    const missing = candidatePids.filter((pid) => {
      const proc = snapshot.byPid.get(pid);
      return Boolean(proc && !proc.cmdline);
    });
    if (missing.length === 0) return;

    try {
      await hydrateFn(snapshot, missing);
    } catch {
      // Keep agent detection running with comm fallback if /proc cmdline hydration fails.
    }
  }

  _getPerfDemand() {
    let anyActive = false;
    let anyVisible = false;
    for (const ws of this.subscribers) {
      if (ws.readyState > 1) {
        this.subscribers.delete(ws);
        this._perfSubs.delete(ws);
        continue;
      }
      const sub = this._perfSubs.get(ws);
      if (!sub || sub.active !== false) {
        anyActive = true;
        if (!sub?.hidden) {
          anyVisible = true;
        }
      }
    }
    return { anyActive, anyVisible };
  }

  _broadcastPerf(serialized) {
    if (!serialized) return;
    for (const ws of this.subscribers) {
      if (ws.readyState > 1) {
        this.subscribers.delete(ws);
        this._perfSubs.delete(ws);
        continue;
      }
      const sub = this._perfSubs.get(ws);
      if (sub && sub.active === false) continue;
      this._send(ws, serialized);
    }
  }

  _send(ws, serialized) {
    if (ws.readyState !== 1) return;
    if (typeof ws.bufferedAmount === 'number' && ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      return;
    }
    ws.send(serialized);
  }

  _broadcast(serialized) {
    for (const ws of this.subscribers) {
      if (ws.readyState > 1) {
        // CLOSING or CLOSED — remove stale subscriber
        this.subscribers.delete(ws);
        this._perfSubs.delete(ws);
        continue;
      }
      this._send(ws, serialized);
    }
  }
}
