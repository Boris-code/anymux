import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentEventService } from '../../lib/agent-events.js';
import { NotificationStore } from '../../lib/notifications.js';
import { StatusMonitor } from '../../lib/monitor.js';
import { PerfTelemetryService } from '../../lib/perf-telemetry.js';

// Mock tmux module
vi.mock('../../lib/tmux.js', () => ({
  listSessions: vi.fn(),
  listWindows: vi.fn(),
  listPaneCommands: vi.fn(),
  ensurePaneBorderConfig: vi.fn(() => Promise.resolve()),
  ensureHyperlinkEnvironment: vi.fn(() => Promise.resolve()),
}));

// Import mocked module
const tmux = await import('../../lib/tmux.js');

function createMockWs(readyState = 1) {
  return {
    readyState,
    send: vi.fn(),
  };
}

describe('StatusMonitor', () => {
  let monitor;

  beforeEach(() => {
    vi.useFakeTimers();
    monitor = new StatusMonitor();
    tmux.listSessions.mockReset();
    tmux.listWindows.mockReset();
    tmux.listPaneCommands.mockReset();
    tmux.ensurePaneBorderConfig.mockClear();
    tmux.ensureHyperlinkEnvironment.mockReset();
    tmux.ensureHyperlinkEnvironment.mockResolvedValue(undefined);
  });

  afterEach(() => {
    monitor.stop();
    vi.useRealTimers();
  });

  describe('subscribe / unsubscribe', () => {
    it('adds a WebSocket client to subscribers', () => {
      const ws = createMockWs();
      monitor.subscribe(ws);
      expect(monitor.subscribers.has(ws)).toBe(true);
    });

    it('removes a WebSocket client from subscribers', () => {
      const ws = createMockWs();
      monitor.subscribe(ws);
      monitor.unsubscribe(ws);
      expect(monitor.subscribers.has(ws)).toBe(false);
    });

    it('sends cached state immediately on subscribe if available', () => {
      const ws = createMockWs();
      const cachedState = JSON.stringify({ type: 'status', data: {} });
      monitor.previousState = cachedState;
      monitor.subscribe(ws);
      expect(ws.send).toHaveBeenCalledWith(cachedState);
    });

    it('does not send anything on subscribe if no previous state', () => {
      const ws = createMockWs();
      monitor.subscribe(ws);
      expect(ws.send).not.toHaveBeenCalled();
    });

    it('does not send to closed WebSocket on subscribe', () => {
      const ws = createMockWs(3); // CLOSED
      monitor.previousState = '{}';
      monitor.subscribe(ws);
      expect(ws.send).not.toHaveBeenCalled();
    });
  });

  describe('poll under a slow tmux', () => {
    const SESSION = { name: 'main', windows: 1, attached: true, lastActivity: '12345' };

    function slowRound() {
      let finish;
      tmux.listSessions.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
      tmux.listWindows.mockResolvedValue([]);
      tmux.listPaneCommands.mockResolvedValue([]);
      return (sessions = [SESSION]) => finish(sessions);
    }

    it('does not start a round while the last one is still running', async () => {
      const finish = slowRound();
      monitor.start(3000);
      await vi.advanceTimersByTimeAsync(30000);
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);

      finish();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(3000);
      expect(tmux.listSessions).toHaveBeenCalledTimes(2);
    });

    it('lets callers wait for the round already running', async () => {
      const finish = slowRound();
      const first = monitor.poll();
      const second = monitor.poll();
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);
      finish();
      await Promise.all([first, second]);
    });

    it('keeps polling after a round fails', async () => {
      tmux.listSessions.mockRejectedValueOnce(new Error('tmux gone')).mockResolvedValue([]);
      tmux.listWindows.mockResolvedValue([]);
      tmux.listPaneCommands.mockResolvedValue([]);
      await monitor.poll();
      await monitor.poll();
      expect(tmux.listSessions).toHaveBeenCalledTimes(2);
    });

    it('reports nothing from a round that outlives stop()', async () => {
      const finish = slowRound();
      const ws = createMockWs();
      monitor.subscribe(ws);
      const running = monitor.poll();
      monitor.stop();
      finish();
      await running;
      expect(ws.send).not.toHaveBeenCalled();
      expect(monitor.previousState).toBeNull();
    });

    it('reports no failure from a round that outlives stop() either', async () => {
      let fail;
      tmux.listSessions.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
      const ws = createMockWs();
      monitor.subscribe(ws);
      const running = monitor.poll();
      monitor.stop();
      fail(new Error('tmux gone'));
      await running;
      expect(ws.send).not.toHaveBeenCalled();
    });

    it('can start again at once after stop(), with the old round still running', async () => {
      const finish = slowRound();
      const old = monitor.poll();
      monitor.stop();
      tmux.listSessions.mockResolvedValue([]);
      await monitor.poll();
      expect(tmux.listSessions).toHaveBeenCalledTimes(2);
      finish();
      await old;
    });
  });

  describe('poll', () => {
    it('fetches sessions and windows and broadcasts to subscribers', async () => {
      tmux.listSessions.mockResolvedValue([
        { name: 'main', windows: 2, attached: true, lastActivity: '12345' },
      ]);
      tmux.listWindows.mockResolvedValue([
        { id: '@1', index: 0, name: 'bash', active: true, width: 80, height: 24, bell: false, activity: 1700000000 },
        { id: '@2', index: 1, name: 'vim', active: false, width: 80, height: 24, bell: false, activity: 1700000000 },
      ]);
      tmux.listPaneCommands.mockResolvedValue([]);

      const ws = createMockWs();
      monitor.subscribe(ws);

      await monitor.poll();

      expect(tmux.listSessions).toHaveBeenCalled();
      expect(tmux.listWindows).toHaveBeenCalledWith('main');
      expect(ws.send).toHaveBeenCalledTimes(1);

      const message = JSON.parse(ws.send.mock.calls[0][0]);
      expect(message.type).toBe('status');
      expect(message.data.totalSessions).toBe(1);
      expect(message.data.totalWindows).toBe(2);
      expect(message.data.sessions[0].name).toBe('main');
      expect(message.data.sessions[0].windowDetails).toHaveLength(2);
    });

    it('includes pane details (id, command, path) per window in status payload', async () => {
      tmux.listSessions.mockResolvedValue([
        { name: 'main', windows: 1, attached: true, lastActivity: '12345' },
      ]);
      tmux.listWindows.mockResolvedValue([
        { id: '@1', index: 0, name: 'bash', active: true, width: 80, height: 24, bell: false, activity: 1700000000 },
      ]);
      tmux.listPaneCommands.mockResolvedValue([
        { windowIndex: 0, paneId: '%1', command: 'vim', path: '/home/user/project', pid: 1234 },
        { windowIndex: 0, paneId: '%2', command: 'bash', path: '/home/user', pid: 1235 },
      ]);

      const ws = createMockWs();
      monitor.subscribe(ws);

      await monitor.poll();

      const message = JSON.parse(ws.send.mock.calls[0][0]);
      const windowDetails = message.data.sessions[0].windowDetails;
      expect(windowDetails).toHaveLength(1);
      expect(windowDetails[0].panes).toEqual([
        { id: '%1', command: 'vim', path: '/home/user/project', ports: [] },
        { id: '%2', command: 'bash', path: '/home/user', ports: [] },
      ]);
    });

    it('does not expose internal _paneCommands in status payload', async () => {
      tmux.listSessions.mockResolvedValue([
        { name: 'main', windows: 1, attached: true, lastActivity: '12345' },
      ]);
      tmux.listWindows.mockResolvedValue([
        { id: '@1', index: 0, name: 'bash', active: true, width: 80, height: 24, bell: false, activity: 1700000000 },
      ]);
      tmux.listPaneCommands.mockResolvedValue([
        { windowIndex: 0, paneId: '%1', command: 'vim', path: '/home/user', pid: 1234 },
      ]);

      const ws = createMockWs();
      monitor.subscribe(ws);
      await monitor.poll();

      const message = JSON.parse(ws.send.mock.calls[0][0]);
      expect(message.data.sessions[0]._paneCommands).toBeUndefined();
    });

    it('does not broadcast when state has not changed', async () => {
      tmux.listSessions.mockResolvedValue([
        { name: 'main', windows: 1, attached: false, lastActivity: '0' },
      ]);
      tmux.listWindows.mockResolvedValue([
        { id: '@1', index: 0, name: 'bash', active: true, width: 80, height: 24, bell: false, activity: 1700000000 },
      ]);
      tmux.listPaneCommands.mockResolvedValue([]);

      const ws = createMockWs();
      monitor.subscribe(ws);

      await monitor.poll();
      await monitor.poll();

      // Only one send (from first poll — second is skipped due to no change)
      expect(ws.send).toHaveBeenCalledTimes(1);
    });

    it('broadcasts error message when tmux call fails', async () => {
      tmux.listSessions.mockRejectedValue(new Error('tmux not found'));

      const ws = createMockWs();
      monitor.subscribe(ws);

      await monitor.poll();

      expect(ws.send).toHaveBeenCalledTimes(1);
      const message = JSON.parse(ws.send.mock.calls[0][0]);
      expect(message.type).toBe('error');
      expect(message.data.message).toBe('tmux not found');
    });

    it('skips sending to closed WebSocket clients', async () => {
      tmux.listSessions.mockResolvedValue([]);
      tmux.listWindows.mockResolvedValue([]);
      tmux.listPaneCommands.mockResolvedValue([]);

      const openWs = createMockWs(1);
      const closedWs = createMockWs(3);
      monitor.subscribe(openWs);
      monitor.subscribe(closedWs);

      await monitor.poll();

      expect(openWs.send).toHaveBeenCalledTimes(1);
      expect(closedWs.send).not.toHaveBeenCalled();
    });
  });

  describe('start / stop', () => {
    it('starts periodic polling', async () => {
      tmux.listSessions.mockResolvedValue([]);
      tmux.listWindows.mockResolvedValue([]);
      tmux.listPaneCommands.mockResolvedValue([]);

      monitor.start(1000);

      // Immediate poll on start
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(tmux.listSessions).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1000);
      expect(tmux.listSessions).toHaveBeenCalledTimes(3);
    });

    it('stops periodic polling', async () => {
      tmux.listSessions.mockResolvedValue([]);
      tmux.listWindows.mockResolvedValue([]);
      tmux.listPaneCommands.mockResolvedValue([]);

      monitor.start(1000);
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);

      monitor.stop();

      await vi.advanceTimersByTimeAsync(3000);
      // No additional calls after stop
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);
    });

    it('restarts cleanly when start is called twice', async () => {
      tmux.listSessions.mockResolvedValue([]);
      tmux.listWindows.mockResolvedValue([]);
      tmux.listPaneCommands.mockResolvedValue([]);

      monitor.start(1000);
      monitor.start(2000);

      expect(tmux.listSessions).toHaveBeenCalledTimes(2); // Two immediate polls

      await vi.advanceTimersByTimeAsync(2000);
      // Should use the second interval (2000ms), so one more poll
      expect(tmux.listSessions).toHaveBeenCalledTimes(3);
    });

    it('stop is safe to call when not started', () => {
      expect(() => monitor.stop()).not.toThrow();
    });
  });

  describe('agent status & zero-config notifications', () => {
    const SESSION = [
      { name: 'main', windows: 1, attached: true, lastActivity: '12345' },
    ];

    function windowsWith(bell = false) {
      return [{ id: '@1', index: 0, name: 'dev', active: true, width: 80, height: 24, bell, activity: 1700000000 }];
    }

    function recordingStore() {
      return {
        notifications: [],
        markReadByPane: vi.fn(() => 0),
        add(entry) {
          const n = { id: String(this.notifications.length + 1), ...entry };
          this.notifications.push(n);
          return n;
        },
      };
    }

    async function pollWith(windows, paneCommands, session = SESSION) {
      tmux.listSessions.mockResolvedValue(session);
      tmux.listWindows.mockResolvedValue(windows);
      tmux.listPaneCommands.mockResolvedValue(paneCommands);
      await monitor.poll();
    }

    const sent = (ws, type) => ws.send.mock.calls.map((c) => JSON.parse(c[0])).filter((m) => m.type === type);

    it('removes ordinary command-completion and bell notifications (no noise on node->zsh or bell)', async () => {
      const store = recordingStore();
      monitor = new StatusMonitor({ notificationStore: store, scanProcesses: async () => new Map() });
      const ws = createMockWs();
      monitor.subscribe(ws);

      await pollWith(windowsWith(false), [{ windowIndex: 0, paneId: '%0', command: 'node', pid: 100 }]);
      ws.send.mockClear();
      await pollWith(windowsWith(true), [{ windowIndex: 0, paneId: '%0', command: 'zsh', pid: 100 }]);

      expect(store.notifications).toHaveLength(0);
      expect(sent(ws, 'notifications')).toHaveLength(0);
      expect(sent(ws, 'agent-status')).toHaveLength(0);
    });

    it('detects agents via process tree and title, broadcasts agent-status, and emits zero-config notifications on finish', async () => {
      const store = recordingStore();
      const agentEvents = new AgentEventService({ notificationStore: store });
      let procStdout = '  200 100 S+ claude --resume abc';
      const scanProcesses = vi.fn(async () => {
        const { parseProcessTable } = await import('../../lib/agent-status.js');
        return parseProcessTable(procStdout);
      });
      monitor = new StatusMonitor({ notificationStore: store, agentEvents, scanProcesses });
      const ws = createMockWs();
      monitor.subscribe(ws);

      // Poll 1: claude child under zsh with Braille spinner title -> working
      await pollWith(windowsWith(false), [{ windowIndex: 0, paneId: '%0', command: 'zsh', pid: 100, title: '⠋ Refactoring store' }]);
      const agentMsgs1 = sent(ws, 'agent-status');
      expect(agentMsgs1).toHaveLength(1);
      expect(agentMsgs1[0].data.panes['%0']).toMatchObject({
        agentType: 'claude',
        status: 'working',
        label: 'Refactoring store',
      });
      expect(agentMsgs1[0].data.windows['@1']).toMatchObject({ status: 'working', agentCount: 1 });
      expect(store.notifications).toHaveLength(0);

      // Poll 2: identical state -> no redundant agent-status broadcast
      ws.send.mockClear();
      await pollWith(windowsWith(false), [{ windowIndex: 0, paneId: '%0', command: 'zsh', pid: 100, title: '⠋ Refactoring store' }]);
      expect(sent(ws, 'agent-status')).toHaveLength(0);

      // Poll 3: spinner disappears while claude remains -> transitions to done + emits deduplicated notification
      procStdout = '  200 100 S+ claude --resume abc';
      await pollWith(windowsWith(false), [{ windowIndex: 0, paneId: '%0', command: 'zsh', pid: 100, title: 'Claude Code' }]);
      expect(sent(ws, 'agent-status')[0].data.panes['%0']).toMatchObject({ status: 'done', unread: true });
      expect(store.notifications).toHaveLength(1);
      expect(store.notifications[0]).toMatchObject({ source: 'claude', state: 'agent_stopped', paneId: '%0' });
      expect(sent(ws, 'notifications')).toHaveLength(1);
    });

    it('emits immediate agent-status updates on hook events and supports acknowledgePane', async () => {
      const store = recordingStore();
      const agentEvents = new AgentEventService({ notificationStore: store });
      monitor = new StatusMonitor({ notificationStore: store, agentEvents, scanProcesses: async () => new Map() });
      const ws = createMockWs();
      monitor.subscribe(ws);

      const res = agentEvents.ingest({
        agent: 'codex',
        event: 'UserPromptSubmit',
        session: 'main',
        windowIndex: 0,
        windowId: '@1',
        paneId: '%5',
        model: 'gpt-5.3-codex',
        prompt: 'Write integration tests',
      });
      monitor.handleAgentEvent(res.event);

      const msgs = sent(ws, 'agent-status');
      expect(msgs).toHaveLength(1);
      expect(msgs[0].data.panes['%5']).toMatchObject({
        agentType: 'codex',
        status: 'working',
        shortModel: 'gpt-5.3',
        prompt: 'Write integration tests',
      });

      const stop = agentEvents.ingest({ agent: 'codex', event: 'Stop', session: 'main', windowIndex: 0, windowId: '@1', paneId: '%5' });
      monitor.handleAgentEvent(stop.event);
      expect(monitor.getAgentStatus().panes['%5']).toMatchObject({ status: 'done', unread: true });

      ws.send.mockClear();
      const changed = monitor.acknowledgePane({ paneId: '%5' });
      expect(changed).toBe(true);
      expect(monitor.getAgentStatus().panes['%5'].unread).toBe(false);
      expect(store.markReadByPane).toHaveBeenCalledWith('%5');
      expect(sent(ws, 'agent-status')).toHaveLength(1);
    });

    it('scopes acknowledgePane to target pane/window without clearing sibling windows in the same session', async () => {
      const store = recordingStore();
      const agentEvents = new AgentEventService({ notificationStore: store });
      monitor = new StatusMonitor({ notificationStore: store, agentEvents, scanProcesses: async () => new Map() });

      const stop1 = agentEvents.ingest({ agent: 'codex', event: 'Stop', session: 'main', windowIndex: 0, windowId: '@1', paneId: '%1' });
      const stop2 = agentEvents.ingest({ agent: 'claude', event: 'Stop', session: 'main', windowIndex: 1, windowId: '@2', paneId: '%2' });
      monitor.handleAgentEvent(stop1.event);
      monitor.handleAgentEvent(stop2.event);
      expect(monitor.getAgentStatus().panes['%1'].unread).toBe(true);
      expect(monitor.getAgentStatus().panes['%2'].unread).toBe(true);

      // Even if sessionId is passed alongside paneId/windowId, sibling window @2 stays unread
      expect(monitor.acknowledgePane({ paneId: '%1', windowId: '@1', sessionId: 'main' })).toBe(true);
      expect(monitor.getAgentStatus().panes['%1'].unread).toBe(false);
      expect(monitor.getAgentStatus().panes['%2'].unread).toBe(true);

      // Passing sessionId alone without paneId/windowId still acknowledges remaining panes in that session
      expect(monitor.acknowledgePane({ sessionId: 'main' })).toBe(true);
      expect(monitor.getAgentStatus().panes['%2'].unread).toBe(false);
    });

    it('detects non-spinning agents (agy) via capturePaneTails, propagates pane label, and notifies on idle transition', async () => {
      const store = recordingStore();
      const agentEvents = new AgentEventService({ notificationStore: store });
      let screenText = '⣽ Working...\n>\nesc to cancel · Orchestrator · Gemini 4 Neon · xhigh';
      const capturePaneTails = vi.fn(async (ids) => new Map(ids.map((id) => [id, screenText])));
      monitor = new StatusMonitor({
        notificationStore: store,
        agentEvents,
        scanProcesses: async () => new Map(),
        capturePaneTails,
      });
      const ws = createMockWs();
      monitor.subscribe(ws);

      await pollWith(windowsWith(false), [
        { windowIndex: 0, paneId: '%2', command: 'agy', pid: 500, title: 'agy ~/w/d/windows', label: '自更新' },
      ]);
      expect(capturePaneTails).toHaveBeenCalledWith(['%2']);
      const msgs1 = sent(ws, 'agent-status');
      expect(msgs1[0].data.panes['%2']).toMatchObject({
        agentType: 'antigravity',
        status: 'working',
        label: '自更新',
        model: 'Gemini 4 Neon',
      });

      screenText = 'Summary complete\n>\n? for shortcuts · Orchestrator · Gemini 4 Neon · xhigh';
      ws.send.mockClear();
      await pollWith(windowsWith(false), [
        { windowIndex: 0, paneId: '%2', command: 'agy', pid: 500, title: 'agy ~/w/d/windows', label: '自更新' },
      ]);
      expect(sent(ws, 'agent-status')[0].data.panes['%2']).toMatchObject({ status: 'done', unread: true, label: '自更新' });
      expect(store.notifications).toHaveLength(1);
      expect(store.notifications[0]).toMatchObject({ source: 'antigravity', state: 'agent_stopped', paneId: '%2' });
    });

    it('purges stale pane hooks, statuses, and triggers onServerRestart when tmux serverInstance changes', async () => {
      let now = 1_700_000_100_000;
      vi.setSystemTime(now);
      const store = recordingStore();
      const agentEvents = new AgentEventService({ notificationStore: store, now: () => now });
      const onServerRestart = vi.fn();
      const onServerInstance = vi.fn();
      const snapshotServerState = vi.fn();
      monitor = new StatusMonitor({
        notificationStore: store,
        agentEvents,
        scanProcesses: async () => new Map(),
        snapshotServerState,
        onServerRestart,
        onServerInstance,
      });

      const snapServer = (instance, windows, panes) => ({
        serverInstance: instance,
        sessions: [{ id: '$1', name: 'work', windows: windows.length, attached: true, lastActivity: '1' }],
        windowsBySession: new Map([['$1', windows]]),
        paneCommandsBySession: new Map([['$1', panes]]),
      });

      // Server 1000: %11 & %12 are agy panes (working and done)
      snapshotServerState.mockResolvedValue(snapServer(
        '1000:1700000000',
        [{ id: '@5', index: 0, name: 'tmux panel', active: true, width: 80, height: 24, bell: false, activity: 1 }],
        [
          { windowIndex: 0, paneId: '%11', command: 'agy', path: '/repo/panel', pid: 1011, title: 'agy' },
          { windowIndex: 0, paneId: '%12', command: 'agy', path: '/repo/panel', pid: 1012, title: 'agy' },
        ],
      ));
      agentEvents.ingest({ agent: 'antigravity', event: 'PreInvocation', paneId: '%11', tmuxServerPid: '1000', prompt: '要' });
      agentEvents.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%12', tmuxServerPid: '1000', prompt: '再看一下现在的情况' });

      await monitor.poll();
      expect(onServerInstance).toHaveBeenCalledWith('1000:1700000000');
      expect(monitor.getAgentStatus().serverInstance).toBe('1000:1700000000');
      expect(monitor.getAgentStatus().panes['%11']).toMatchObject({ status: 'working', label: '要' });
      expect(monitor.getAgentStatus().panes['%12']).toMatchObject({ status: 'done', label: '再看一下现在的情况' });

      // Tmux server restarts (PID 2000 at t=1_700_000_500s): %11 and %12 are reassigned to fish in window dsh
      now = 1_700_000_505_000;
      vi.setSystemTime(now);
      store.notifications = [];
      snapshotServerState.mockResolvedValue(snapServer(
        '2000:1700000500',
        [{ id: '@6', index: 1, name: 'dsh', active: true, width: 80, height: 24, bell: false, activity: 2 }],
        [
          { windowIndex: 1, paneId: '%11', command: 'fish', path: '/Users/me', pid: 2011, title: '~' },
          { windowIndex: 1, paneId: '%12', command: 'fish', path: '/Users/me', pid: 2012, title: '~' },
        ],
      ));

      await monitor.poll();
      expect(onServerInstance).toHaveBeenLastCalledWith('2000:1700000500');
      expect(onServerRestart).toHaveBeenCalledWith({
        prevInstance: '1000:1700000000',
        nextInstance: '2000:1700000500',
      });
      expect(tmux.ensurePaneBorderConfig).toHaveBeenCalledTimes(2);
      expect(monitor.getAgentStatus().serverInstance).toBe('2000:1700000500');
      expect(monitor.getAgentStatus().panes).toEqual({});
      expect(monitor.getAgentStatus().hasAgents).toBe(false);
      expect(agentEvents.getPaneState('%11')).toBeNull();
      expect(agentEvents.getPaneState('%12')).toBeNull();
      expect(store.notifications).toHaveLength(0);
    });

    it('clears closed panes, clears respawned pane pid changes, and ignores hooks from old tmuxServerPid', async () => {
      let now = 1_700_000_100_000;
      vi.setSystemTime(now);
      const agentEvents = new AgentEventService({ now: () => now });
      const snapshotServerState = vi.fn();
      monitor = new StatusMonitor({
        agentEvents,
        scanProcesses: async () => new Map(),
        snapshotServerState,
      });

      const snapServer = (instance, panes) => ({
        serverInstance: instance,
        sessions: [{ id: '$1', name: 'work', windows: 1, attached: true, lastActivity: '1' }],
        windowsBySession: new Map([['$1', [{ id: '@5', index: 0, name: 'panel', active: true, width: 80, height: 24, bell: false, activity: 1 }]]]),
        paneCommandsBySession: new Map([['$1', panes]]),
      });

      snapshotServerState.mockResolvedValue(snapServer('2000:1700000000', [
        { windowIndex: 0, paneId: '%5', command: 'agy', path: '/repo', pid: 500, title: 'agy' },
        { windowIndex: 0, paneId: '%6', command: 'agy', path: '/repo', pid: 600, title: 'agy' },
      ]));
      agentEvents.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%5', tmuxServerPid: '2000', prompt: 'first' });
      agentEvents.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%6', tmuxServerPid: '2000', prompt: 'closing' });
      await monitor.poll();
      expect(monitor.getAgentStatus().panes['%5']).toBeDefined();
      expect(monitor.getAgentStatus().panes['%6']).toBeDefined();

      // Hook arriving with stale tmuxServerPid 1000 is ignored in fast path
      monitor.handleAgentEvent({
        paneId: '%5',
        agentType: 'antigravity',
        state: 'agent_running',
        tmuxServerPid: '1000',
        prompt: 'stale pid event',
      });
      await monitor.poll();
      expect(monitor.getAgentStatus().panes['%5'].prompt).toBe('first');

      // %5 respawns with new pid 999 as fish, and %6 closes
      now += 5000;
      vi.setSystemTime(now);
      snapshotServerState.mockResolvedValue(snapServer('2000:1700000000', [
        { windowIndex: 0, paneId: '%5', command: 'fish', path: '/repo', pid: 999, title: '~' },
      ]));
      await monitor.poll();
      expect(monitor.getAgentStatus().panes['%5']).toBeUndefined();
      expect(agentEvents.getPaneState('%5')).toBeNull();
      expect(agentEvents.getPaneState('%6')).toBeNull();
    });

    it('invalidates late-attached notificationStore immediately when serverInstance is already known', async () => {
      const snapshotServerState = vi.fn().mockResolvedValue({
        serverInstance: '3000:1700000800',
        sessions: [{ id: '$1', name: 'work', windows: 1, attached: true, lastActivity: '1' }],
        windowsBySession: new Map([['$1', [{ id: '@1', index: 0, name: 'sh', active: true, width: 80, height: 24, bell: false, activity: 1 }]]]),
        paneCommandsBySession: new Map([['$1', [{ windowIndex: 0, paneId: '%1', command: 'fish', path: '/', pid: 3001 }]]]),
      });
      monitor = new StatusMonitor({ scanProcesses: async () => new Map(), snapshotServerState });
      await monitor.poll();

      const lateStore = { ...recordingStore(), invalidateForServer: vi.fn(() => 2) };
      monitor.useNotificationStore(lateStore);
      expect(lateStore.invalidateForServer).toHaveBeenCalledWith('3000:1700000800');
    });

    it('suppresses redundant agent-status broadcasts when hooks only bump updatedAt without visible change', async () => {
      let now = 1_700_000_100_000;
      vi.setSystemTime(now);
      const agentEvents = new AgentEventService({ now: () => now });
      const snapshotServerState = vi.fn().mockResolvedValue({
        serverInstance: '4000:1700000000',
        sessions: [{ id: '$1', name: 'work', windows: 1, attached: true, lastActivity: '1' }],
        windowsBySession: new Map([['$1', [{ id: '@1', index: 0, name: 'dev', active: true, width: 80, height: 24, bell: false, activity: 1 }]]]),
        paneCommandsBySession: new Map([['$1', [{ windowIndex: 0, paneId: '%1', command: 'claude', path: '/repo', pid: 4001 }]]]),
      });
      monitor = new StatusMonitor({ agentEvents, scanProcesses: async () => new Map(), snapshotServerState });
      const ws = createMockWs();
      monitor.subscribe(ws);

      const ev1 = agentEvents.ingest({
        agent: 'claude',
        event: 'PreToolUse',
        paneId: '%1',
        windowId: '@1',
        tmuxServerPid: '4000',
        prompt: 'Optimize spinner',
        model: 'claude-opus-4-5',
      });
      monitor.handleAgentEvent(ev1.event);
      await monitor.poll();
      ws.send.mockClear();

      // Rapid PostToolUse 250ms later only changes updatedAt; semantic snapshot is identical
      now += 250;
      vi.setSystemTime(now);
      const ev2 = agentEvents.ingest({
        agent: 'claude',
        event: 'PostToolUse',
        paneId: '%1',
        windowId: '@1',
        tmuxServerPid: '4000',
      });
      monitor.handleAgentEvent(ev2.event);
      await monitor.poll();

      expect(sent(ws, 'agent-status')).toHaveLength(0);
    });

    it('does not broadcast when plain shell stays idle', async () => {
      monitor = new StatusMonitor({ scanProcesses: async () => new Map() });
      const ws = createMockWs();
      monitor.subscribe(ws);

      await pollWith(windowsWith(false), [{ windowIndex: 0, paneId: '%0', command: 'zsh', pid: 100 }]);
      ws.send.mockClear();
      await pollWith(windowsWith(false), [{ windowIndex: 0, paneId: '%0', command: 'zsh', pid: 100 }]);

      expect(ws.send).not.toHaveBeenCalled();
    });

    it('isolates pane command errors per session', async () => {
      const ws = createMockWs();
      monitor.subscribe(ws);

      const twoSessions = [
        { name: 'good', windows: 1, attached: true, lastActivity: '1' },
        { name: 'bad', windows: 1, attached: true, lastActivity: '2' },
      ];

      tmux.listSessions.mockResolvedValue(twoSessions);
      tmux.listWindows.mockResolvedValue(windowsWith(false));
      tmux.listPaneCommands.mockImplementation((session) => {
        if (session === 'bad') return Promise.reject(new Error('fail'));
        return Promise.resolve(paneCommandsWith('zsh'));
      });

      await monitor.poll();

      expect(ws.send).toHaveBeenCalledTimes(1);
      const msg = JSON.parse(ws.send.mock.calls[0][0]);
      expect(msg.type).toBe('status');
      // The broadcast still happens (not an error)
      expect(msg.data.sessions).toHaveLength(2);
    });
  });

  describe('pane-cmd broadcasts', () => {
    it('broadcasts pane-cmd when pane command changes', async () => {
      tmux.listSessions.mockResolvedValue([{ name: 'main', windows: 1 }]);
      tmux.listWindows.mockResolvedValue([{ id: '@1', index: 0, name: 'bash', active: true, bell: false, activity: 1700000000 }]);
      tmux.listPaneCommands.mockResolvedValue([
        { windowIndex: 0, paneId: '%0', command: 'bash', path: '/', pid: 111 },
      ]);

      const ws = createMockWs();
      monitor.subscribe(ws);

      // First poll — establishes baseline
      await monitor.poll();

      // Change the pane command from bash to claude
      tmux.listPaneCommands.mockResolvedValue([
        { windowIndex: 0, paneId: '%0', command: 'claude', path: '/', pid: 222 },
      ]);

      // Second poll — should detect change
      await monitor.poll();

      const paneCmdMsgs = ws.send.mock.calls
        .map(c => JSON.parse(c[0]))
        .filter(m => m.type === 'pane-cmd');
      expect(paneCmdMsgs.length).toBe(1);
      expect(paneCmdMsgs[0].paneId).toBe('%0');
      expect(paneCmdMsgs[0].cmd).toBe('claude');
    });

    it('does not broadcast when command stays the same', async () => {
      tmux.listSessions.mockResolvedValue([{ name: 'main', windows: 1 }]);
      tmux.listWindows.mockResolvedValue([{ id: '@1', index: 0, name: 'bash', active: true, bell: false, activity: 1700000000 }]);
      tmux.listPaneCommands.mockResolvedValue([
        { windowIndex: 0, paneId: '%0', command: 'bash', path: '/', pid: 111 },
      ]);

      const ws = createMockWs();
      monitor.subscribe(ws);

      await monitor.poll();
      ws.send.mockClear();

      // Same command on second poll
      await monitor.poll();

      const paneCmdMsgs = ws.send.mock.calls
        .map(c => JSON.parse(c[0]))
        .filter(m => m.type === 'pane-cmd');
      expect(paneCmdMsgs.length).toBe(0);
    });
  });

  describe('pane-border config ensure', () => {
    it('ensures once while sessions persist, re-arms after empty', async () => {
      const sess = [{ name: 'main', windows: 1, attached: true, lastActivity: '0' }];
      tmux.listSessions.mockResolvedValue(sess);
      tmux.listWindows.mockResolvedValue([]);
      tmux.listPaneCommands.mockResolvedValue([]);

      await monitor.poll();
      await monitor.poll();
      expect(tmux.ensurePaneBorderConfig).toHaveBeenCalledTimes(1);

      tmux.listSessions.mockResolvedValue([]);
      await monitor.poll();
      tmux.listSessions.mockResolvedValue(sess);
      await monitor.poll();
      expect(tmux.ensurePaneBorderConfig).toHaveBeenCalledTimes(2);
    });

    it('retries on the next poll when a previous ensure failed', async () => {
      const sess = [{ name: 'main', windows: 1, attached: true, lastActivity: '0' }];
      tmux.listSessions.mockResolvedValue(sess);
      tmux.listWindows.mockResolvedValue([]);
      tmux.listPaneCommands.mockResolvedValue([]);
      tmux.ensurePaneBorderConfig
        .mockRejectedValueOnce(new Error('transient'))
        .mockResolvedValue(undefined);

      await monitor.poll();         // attempt 1 fails -> flag must reset
      await Promise.resolve();      // let the rejection's .catch run
      await monitor.poll();         // attempt 2 (retry)
      expect(tmux.ensurePaneBorderConfig).toHaveBeenCalledTimes(2);
    });

    it('sets the hyperlink environment at the same moments, and a refusal costs nothing else', async () => {
      const sess = [{ name: 'main', windows: 1, attached: true, lastActivity: '0' }];
      tmux.listSessions.mockResolvedValue(sess);
      tmux.listWindows.mockResolvedValue([]);
      tmux.listPaneCommands.mockResolvedValue([]);
      tmux.ensureHyperlinkEnvironment.mockRejectedValueOnce(new Error('old tmux'));
      const ws = createMockWs();
      monitor.subscribe(ws);

      await monitor.poll();
      await Promise.resolve();
      await monitor.poll();
      // Once per server, like the border; its failure is not the border's to retry.
      expect(tmux.ensureHyperlinkEnvironment).toHaveBeenCalledTimes(1);
      expect(tmux.ensurePaneBorderConfig).toHaveBeenCalledTimes(1);
      expect(JSON.parse(ws.send.mock.calls[0][0]).type).toBe('status');

      tmux.listSessions.mockResolvedValue([]);
      await monitor.poll();
      tmux.listSessions.mockResolvedValue(sess);
      await monitor.poll();
      expect(tmux.ensureHyperlinkEnvironment).toHaveBeenCalledTimes(2);
    });
  });

  describe('passive permission detection & asyncAttention screen clear', () => {
    it('emits onAgentState once without feedback loop and clears asyncAttention when screen clears', async () => {
      let nowMs = 1_700_000_100_000;
      vi.setSystemTime(nowMs);
      const onAgentState = vi.fn();
      const eventsSvc = new AgentEventService({ now: () => nowMs });
      const notifications = [];
      const notificationStore = {
        add(entry) {
          const item = { id: `n_${notifications.length + 1}`, ...entry };
          notifications.push(item);
          return item;
        },
        markReadByPane: vi.fn(),
        invalidateForServer: vi.fn(),
      };
      eventsSvc.notificationStore = notificationStore;

      let currentScreen = '• Working\n\n• Queued follow-up inputs\n  ? 1 question\n    ⇧← to answer\n› Ask Codex';
      let currentTitle = '[ . ] Action Required | reimage';

      const m = new StatusMonitor({
        agentEvents: eventsSvc,
        notificationStore,
        onAgentState,
        scanProcesses: async () => new Map([
          [501, { pid: 501, ppid: 500, stat: 'S+', foreground: true, command: 'codex -C /repo/reimage', basename: 'codex' }],
        ]),
        capturePaneTails: async () => new Map([['%118', currentScreen]]),
        snapshotServerState: async () => ({
          serverInstance: '100:1700000000',
          sessions: [{
            id: '$0',
            name: 'DataAnt',
            windows: 1,
            attached: true,
            lastActivity: '1',
          }],
          windowsBySession: new Map([['$0', [{
            id: '@38',
            index: 3,
            name: 'codex-reimage',
            active: true,
            width: 337,
            height: 74,
            bell: false,
            activity: 1,
          }]]]),
          paneCommandsBySession: new Map([['$0', [{
            windowIndex: 3,
            paneId: '%118',
            command: 'codex',
            title: currentTitle,
            path: '/Users/me',
            pid: 500,
          }]]]),
        }),
      });

      // Seed prior working status on %118, then screen/title transitions to Action Required
      eventsSvc.ingest({ agent: 'codex', event: 'PreToolUse', tool_name: 'Bash', paneId: '%118', windowId: '@38' });
      let firstTitle = 'Implement Windows VM reimage';
      let savedTitle = currentTitle;
      currentTitle = firstTitle;
      const savedScreen = currentScreen;
      currentScreen = '• Working (10s • esc to interrupt)\n› Ask Codex';
      await m.poll();

      // Now title/screen show Action Required + queued question; hook event was missed or stale working
      currentTitle = savedTitle;
      currentScreen = savedScreen;
      await m.poll();
      expect(m.getAgentStatus().panes['%118']).toMatchObject({ status: 'permission', agentType: 'codex' });
      expect(notifications.some((n) => n.state === 'waiting_attention' && n.paneId === '%118')).toBe(true);
      expect(onAgentState).toHaveBeenCalledTimes(1);
      const emitted = onAgentState.mock.calls[0][0];
      expect(emitted).toMatchObject({ paneId: '%118', state: 'waiting_attention', _fromMonitor: true });

      // Calling handleAgentEvent with _fromMonitor is a no-op (prevents loop)
      m.handleAgentEvent(emitted);
      expect(onAgentState).toHaveBeenCalledTimes(1);

      // Expose live pane descriptor with processCommandLine
      expect(m.getLivePaneDescriptors()).toEqual([
        expect.objectContaining({
          paneId: '%118',
          sessionName: 'DataAnt',
          windowName: 'codex-reimage',
          agentType: 'codex',
          processCommandLine: 'codex -C /repo/reimage',
        }),
      ]);

      // Async question ingested cleanly, then user answers -> screen clears after >5s
      eventsSvc.ingest({
        agent: 'codex',
        hook_event_name: 'PreToolUse',
        tool_name: 'request_user_input_async',
        tool_input: { questions: [{ title: 'Confirm reimage?' }] },
        paneId: '%118',
        windowId: '@38',
      });
      expect(eventsSvc.getPaneState('%118').asyncAttention).toBe(true);

      nowMs += 6000;
      vi.setSystemTime(nowMs);
      currentTitle = 'Implement Windows VM reimage';
      currentScreen = '• Working (12m 15s • esc to interrupt)\n› Ask Codex to do anything';
      await m.poll();
      expect(eventsSvc.getPaneState('%118').asyncAttention).toBe(false);
      expect(m.getAgentStatus().panes['%118'].status).toBe('working');
      expect(notificationStore.markReadByPane).toHaveBeenCalledWith('%118');
      m.stop();
    });

    it('recovers stale Sign in required permission on agy pane when READY footer is visible', async () => {
      let nowMs = 1_700_000_200_000;
      vi.setSystemTime(nowMs);
      const onAgentState = vi.fn();
      const eventsSvc = new AgentEventService({ now: () => nowMs });
      const notificationStore = {
        add: vi.fn((entry) => ({ id: 'n_1', ...entry })),
        markReadByPane: vi.fn(),
        invalidateForServer: vi.fn(),
      };
      eventsSvc.notificationStore = notificationStore;

      eventsSvc.ingest({
        agent: 'antigravity',
        event: 'waiting_attention',
        reason: 'Sign in required',
        paneId: '%126',
        windowId: '@0',
      });
      expect(eventsSvc.getPaneState('%126').status).toBe('permission');

      // 20s later, live agy pane shows READY footer (no sign-in prompt)
      nowMs += 20_000;
      vi.setSystemTime(nowMs);

      const m = new StatusMonitor({
        agentEvents: eventsSvc,
        notificationStore,
        onAgentState,
        scanProcesses: async () => new Map([
          [601, { pid: 601, ppid: 600, stat: 'S+', foreground: true, command: 'agy ~/w/d/windows', basename: 'agy' }],
        ]),
        capturePaneTails: async () => new Map([
          ['%126', 'Summary ready.\n>\n● READY [AUTO] ╱ Orchestrator (Neon) ╱ windows'],
        ]),
        snapshotServerState: async () => ({
          serverInstance: '100:1700000000',
          sessions: [{ id: '$0', name: 'DataAnt', windows: 1, attached: true, lastActivity: '1' }],
          windowsBySession: new Map([['$0', [{ id: '@0', index: 0, name: 'Windows', active: true, width: 120, height: 40, bell: false, activity: 1 }]]]),
          paneCommandsBySession: new Map([['$0', [{ windowIndex: 0, paneId: '%126', command: 'agy', title: 'agy ~/w/d/windows', path: '/Users/me', pid: 600 }]]]),
        }),
      });

      await m.poll();
      expect(m.getAgentStatus().panes['%126']).toMatchObject({ status: 'idle', unread: false, source: 'screen' });
      expect(eventsSvc.getPaneState('%126').status).toBe('idle');
      expect(notificationStore.markReadByPane).toHaveBeenCalledWith('%126');
      expect(onAgentState).toHaveBeenCalledWith(expect.objectContaining({
        paneId: '%126',
        status: 'idle',
        state: 'session_started',
        _fromMonitor: true,
      }));
      m.stop();
    });

    it('broadcasts agent-status when semantic fields (toolName, reason, interactivePrompt, progress, contextPct, lastMessage) change', async () => {
      let nowMs = 1_700_000_300_000;
      vi.setSystemTime(nowMs);
      const eventsSvc = new AgentEventService({ now: () => nowMs });
      let currentScreen = '• Working (10s • esc to interrupt)\n28% context left';
      const m = new StatusMonitor({
        agentEvents: eventsSvc,
        scanProcesses: async () => new Map([
          [701, { pid: 701, ppid: 700, stat: 'S+', foreground: true, command: 'codex', basename: 'codex' }],
        ]),
        capturePaneTails: async () => new Map([['%50', currentScreen]]),
        snapshotServerState: async () => ({
          serverInstance: '100:1700000000',
          sessions: [{ id: '$0', name: 'main', windows: 1, attached: true, lastActivity: '1' }],
          windowsBySession: new Map([['$0', [{ id: '@5', index: 0, name: 'codex', active: true, width: 120, height: 40, bell: false, activity: 1 }]]]),
          paneCommandsBySession: new Map([['$0', [{ windowIndex: 0, paneId: '%50', command: 'codex', title: 'codex', path: '/repo', pid: 700 }]]]),
        }),
      });
      const ws = createMockWs();
      m.subscribe(ws);

      eventsSvc.ingest({
        agent: 'codex',
        event: 'PreToolUse',
        paneId: '%50',
        windowId: '@5',
        tool_name: 'Read',
        progress: 10,
      });
      await m.poll();
      const agentMsgs = () => ws.send.mock.calls.map((c) => JSON.parse(c[0])).filter((msg) => msg.type === 'agent-status');
      expect(agentMsgs()).toHaveLength(1);
      expect(agentMsgs()[0].data.panes['%50']).toMatchObject({
        toolName: 'Read',
        progress: 10,
        contextPct: 72,
      });

      // Same status ('working') and prompt, only toolName & progress & contextPct change
      ws.send.mockClear();
      nowMs += 1_000;
      eventsSvc.ingest({
        agent: 'codex',
        event: 'PreToolUse',
        paneId: '%50',
        windowId: '@5',
        tool_name: 'Bash',
        progress: 55,
      });
      currentScreen = '• Working (11s • esc to interrupt)\n20% context left';
      await m.poll();
      expect(agentMsgs()).toHaveLength(1);
      expect(agentMsgs()[0].data.panes['%50']).toMatchObject({
        toolName: 'Bash',
        progress: 55,
        contextPct: 80,
      });

      // Transition to permission and update interactivePrompt / reason / lastMessage
      ws.send.mockClear();
      nowMs += 1_000;
      eventsSvc.ingest({
        agent: 'codex',
        event: 'PermissionRequest',
        paneId: '%50',
        windowId: '@5',
        reason: 'Approve Bash',
        interactivePrompt: 'Allow npm test?',
        last_assistant_message: 'Need permission to run tests',
      });
      await m.poll();
      expect(agentMsgs()).toHaveLength(1);
      expect(agentMsgs()[0].data.panes['%50']).toMatchObject({
        status: 'permission',
        reason: 'Approve Bash',
        interactivePrompt: 'Allow npm test?',
        lastMessage: 'Need permission to run tests',
      });
      m.stop();
    });

    it('batches stale panePids across all sessions into a single scanPorts call per poll and drops frames under WS backpressure', async () => {
      const scanPorts = vi.fn(async (pidMap) => {
        const out = new Map();
        for (const [paneId] of pidMap) out.set(paneId, [3000]);
        return out;
      });
      const m = new StatusMonitor({
        scanProcesses: async () => new Map(),
        scanPorts,
      });

      tmux.listSessions.mockResolvedValue([
        { name: 'sess-a', windows: 1, attached: true, lastActivity: '1' },
        { name: 'sess-b', windows: 1, attached: false, lastActivity: '2' },
        { name: 'sess-c', windows: 1, attached: false, lastActivity: '3' },
      ]);
      tmux.listWindows.mockImplementation(async (sess) => [
        { id: `@${sess}`, index: 0, name: 'dev', active: true, width: 80, height: 24, bell: false, activity: 1 },
      ]);
      tmux.listPaneCommands.mockImplementation(async (sess) => [
        { windowIndex: 0, paneId: `%${sess}`, command: 'node', path: '/', pid: sess === 'sess-a' ? 101 : sess === 'sess-b' ? 102 : 103 },
      ]);

      const healthyWs = { readyState: 1, bufferedAmount: 1024, send: vi.fn() };
      const congestedWs = { readyState: 1, bufferedAmount: 512 * 1024, send: vi.fn() };
      m.subscribe(healthyWs);
      m.subscribe(congestedWs);

      await m.poll();

      expect(scanPorts).toHaveBeenCalledTimes(1);
      const passedMap = scanPorts.mock.calls[0][0];
      expect(passedMap.size).toBe(3);
      expect(passedMap.get('%sess-a')).toBe(101);
      expect(passedMap.get('%sess-b')).toBe(102);
      expect(passedMap.get('%sess-c')).toBe(103);
      expect(healthyWs.send).toHaveBeenCalledTimes(1);
      expect(congestedWs.send).not.toHaveBeenCalled();

      m.stop();
    });

    it('forgetServer removes deleted server status so new subscribers do not receive stale replays', () => {
      const m = new StatusMonitor();
      m.broadcastServerStatus({ serverId: 'temp-box', state: 'online' });
      m.broadcastServerStatus({ serverId: 'keep-box', state: 'online' });
      m.forgetServer('temp-box');

      const ws = createMockWs();
      m.subscribe(ws);
      const replayed = ws.send.mock.calls.map(([msg]) => JSON.parse(msg));
      expect(replayed.map((m2) => m2.serverId)).toEqual(['keep-box']);
    });
  });

  describe('perf-telemetry integration & demand-gating', () => {
    const MB = 1024 * 1024;

    function makeSnap(procs, { sampledAt = Date.now(), cpuCount = 8, available = true, stale = false } = {}) {
      const byPid = new Map();
      const children = new Map();
      for (const p of procs) {
        byPid.set(p.pid, p);
        if (p.ppid > 0 && p.ppid !== p.pid) {
          const list = children.get(p.ppid) || [];
          list.push(p.pid);
          children.set(p.ppid, list);
        }
      }
      return { available, stale, sampledAt, cpuCount, byPid, children };
    }

    function makeServerSnapshot(serverInstance = '100:1700000000', paneId = '%1', windowId = '@1', pid = 100) {
      return {
        serverInstance,
        sessions: [{ id: '$0', name: 'main', windows: 1, attached: true, lastActivity: '1' }],
        windowsBySession: new Map([
          ['$0', [{ id: windowId, index: 0, name: 'dev', active: true, width: 120, height: 40, bell: false, activity: 1 }]],
        ]),
        paneCommandsBySession: new Map([
          ['$0', [{ windowIndex: 0, paneId, command: 'zsh', title: 'zsh', path: '/repo', pid, tty: '/dev/ttys001' }]],
        ]),
      };
    }

    it('shares a single loadSnapshot across agent detection and PerfTelemetryService and replays cached telemetry on subscribe', async () => {
      const nowMs = 1_700_000_000_000;
      vi.setSystemTime(nowMs);

      const loadSnapshot = vi.fn(async () => makeSnap([
        {
          pid: 100, ppid: 50, pgid: 100, sid: 100, ttyDev: '16/1',
          stat: 'S', foreground: false, cpuPercent: 1.0, cputimeSec: 1, rssKb: 10 * 1024,
          swapKb: 0, ioBps: 0, comm: 'zsh', cmdline: 'zsh', basename: 'zsh', startKey: 'zsh:1',
        },
        {
          pid: 101, ppid: 100, pgid: 101, sid: 100, ttyDev: '16/1',
          stat: 'S+', foreground: true, cpuPercent: 32.0, cputimeSec: 5, rssKb: 512 * 1024,
          swapKb: 0, ioBps: 0, comm: 'codex', cmdline: 'codex --full-auto', basename: 'codex', startKey: 'codex:1',
        },
      ], { sampledAt: nowMs }));

      const telemetry = new PerfTelemetryService({
        loadSnapshot,
        readMemory: async () => ({ total: 16384 * MB, used: 8192 * MB }),
        sampleCpu: () => 25.0,
        now: () => Date.now(),
        platform: 'darwin',
      });

      const m = new StatusMonitor({
        snapshotServerState: async () => makeServerSnapshot(),
      });
      const detach = m.usePerfTelemetry(telemetry);

      const ws = createMockWs();
      m.subscribe(ws);
      await m.poll();

      expect(loadSnapshot).toHaveBeenCalledTimes(1);
      expect(m.getAgentStatus().panes['%1']?.agentType).toBe('codex');

      const frames = ws.send.mock.calls.map(([raw]) => JSON.parse(raw));
      const perfFrames = frames.filter((f) => f.type === 'perf-telemetry');
      expect(perfFrames).toHaveLength(1);
      expect(perfFrames[0].data.panes['%1']).toMatchObject({
        cpu: 33.0,
        memMB: 522,
        procs: 2,
      });

      // Late subscriber immediately receives cached perf-telemetry replay
      const ws2 = createMockWs();
      m.subscribe(ws2);
      const replayed = ws2.send.mock.calls.map(([raw]) => JSON.parse(raw));
      expect(replayed.some((f) => f.type === 'perf-telemetry')).toBe(true);

      detach();
      m.stop();
    });

    it('gates telemetry updates by subscriber demand (active: false skips, hidden: true throttles >= 10s)', async () => {
      let nowMs = 1_700_000_000_000;
      vi.setSystemTime(nowMs);
      let cpu = 10;

      const loadSnapshot = vi.fn(async () => makeSnap([
        {
          pid: 100, ppid: 50, pgid: 100, sid: 100, ttyDev: '16/1',
          stat: 'S', foreground: false, cpuPercent: cpu, cputimeSec: 1, rssKb: 64 * 1024,
          swapKb: 0, ioBps: 0, comm: 'zsh', cmdline: 'zsh', basename: 'zsh', startKey: 'zsh:1',
        },
      ], { sampledAt: nowMs }));

      const telemetry = new PerfTelemetryService({
        loadSnapshot,
        readMemory: async () => ({ total: 16384 * MB, used: 4096 * MB }),
        sampleCpu: () => cpu,
        now: () => Date.now(),
        platform: 'darwin',
      });
      const updateSpy = vi.spyOn(telemetry, 'updateFromMonitor');

      const m = new StatusMonitor({
        snapshotServerState: async () => makeServerSnapshot(),
      });
      m.usePerfTelemetry(telemetry);

      const ws = createMockWs();
      m.subscribe(ws);
      m.setPerfSubscription(ws, { active: false, hidden: false });

      await m.poll();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(ws.send.mock.calls.map(([r]) => JSON.parse(r)).filter((f) => f.type === 'perf-telemetry')).toHaveLength(0);

      // Switch to active + hidden -> runs first tick immediately, then throttles < 10_000 ms
      ws.send.mockClear();
      m.setPerfSubscription(ws, { active: true, hidden: true });
      await m.poll();
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(ws.send.mock.calls.map(([r]) => JSON.parse(r)).filter((f) => f.type === 'perf-telemetry')).toHaveLength(1);

      ws.send.mockClear();
      nowMs += 5_000;
      vi.setSystemTime(nowMs);
      cpu = 40;
      await m.poll();
      expect(updateSpy).toHaveBeenCalledTimes(1); // skipped during < 10_000 ms hidden throttle
      expect(ws.send.mock.calls.map(([r]) => JSON.parse(r)).filter((f) => f.type === 'perf-telemetry')).toHaveLength(0);

      nowMs += 5_000; // 10_000 ms elapsed since last hidden tick
      vi.setSystemTime(nowMs);
      await m.poll();
      expect(updateSpy).toHaveBeenCalledTimes(2);
      expect(ws.send.mock.calls.map(([r]) => JSON.parse(r)).filter((f) => f.type === 'perf-telemetry')).toHaveLength(1);

      m.stop();
    });

    it('replays cached perf-telemetry and resets throttle immediately when perf-sub transitions active: false -> true', async () => {
      const nowMs = 1_700_000_000_000;
      vi.setSystemTime(nowMs);
      const loadSnapshot = vi.fn(async () => makeSnap([
        {
          pid: 100, ppid: 50, pgid: 100, sid: 100, ttyDev: '16/1',
          stat: 'S', foreground: false, cpuPercent: 18, cputimeSec: 2, rssKb: 256 * 1024,
          swapKb: 0, ioBps: 0, comm: 'zsh', cmdline: 'zsh', basename: 'zsh', startKey: 'zsh:100',
        },
      ], { sampledAt: nowMs }));
      const telemetry = new PerfTelemetryService({
        loadSnapshot,
        readMemory: async () => ({ total: 16384 * MB, used: 4096 * MB }),
        sampleCpu: () => 22,
        now: () => Date.now(),
        platform: 'darwin',
      });
      const m = new StatusMonitor({ snapshotServerState: async () => makeServerSnapshot() });
      m.usePerfTelemetry(telemetry);

      const ws = createMockWs();
      m.subscribe(ws);
      await m.poll();
      ws.send.mockClear();

      // Initial active: true announcement does not duplicate subscribe replay
      m.setPerfSubscription(ws, { active: true, hidden: false });
      expect(ws.send).not.toHaveBeenCalled();

      // Disable while hidden throttle timestamp is set
      m.setPerfSubscription(ws, { active: false, hidden: true });
      m._lastPerfTickAt = nowMs;
      expect(ws.send).not.toHaveBeenCalled();

      // Re-enable replays cached snapshot immediately and clears throttle timestamp
      m.setPerfSubscription(ws, { active: true, hidden: false });
      const replayed = ws.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter((f) => f.type === 'perf-telemetry');
      expect(replayed).toHaveLength(1);
      expect(replayed[0].data.host.cpu).toBe(22);
      expect(m._lastPerfTickAt).toBeNull();

      m.stop();
    });

    it('keeps broadcasting status & agent-status when shared snapshot fails and resets/broadcasts empty frame on tmux restart (Review Focus #5)', async () => {
      let nowMs = 1_700_000_000_000;
      vi.setSystemTime(nowMs);
      let failScan = false;
      let serverInstance = '100:1700000000';
      let paneId = '%1';
      let windowId = '@1';
      let pid = 100;

      const loadSnapshot = vi.fn(async () => {
        if (failScan) throw new Error('ps timed out');
        return makeSnap([
          {
            pid, ppid: 50, pgid: pid, sid: pid, ttyDev: '16/1',
            stat: 'S', foreground: false, cpuPercent: 15, cputimeSec: 2, rssKb: 100 * 1024,
            swapKb: 0, ioBps: 0, comm: 'zsh', cmdline: 'zsh', basename: 'zsh', startKey: `zsh:${pid}`,
          },
        ], { sampledAt: nowMs });
      });

      const telemetry = new PerfTelemetryService({
        loadSnapshot,
        readMemory: async () => ({ total: 16384 * MB, used: 8192 * MB }),
        sampleCpu: () => 22,
        now: () => Date.now(),
        platform: 'darwin',
      });
      const resetSpy = vi.spyOn(telemetry, 'reset');

      const m = new StatusMonitor({
        snapshotServerState: async () => ({
          serverInstance,
          sessions: [{ id: '$0', name: 'main', windows: 1, attached: true, lastActivity: '1' }],
          windowsBySession: new Map([
            ['$0', [{ id: windowId, index: 0, name: 'dev', active: true, width: 120, height: 40, bell: false, activity: 1 }]],
          ]),
          paneCommandsBySession: new Map([
            ['$0', [{ windowIndex: 0, paneId, command: 'codex', title: 'codex', path: '/repo', pid, tty: '/dev/ttys001' }]],
          ]),
        }),
      });
      m.usePerfTelemetry(telemetry);

      const ws = createMockWs();
      m.subscribe(ws);

      // Initial healthy poll
      await m.poll();
      const firstValidPerf = telemetry.getLatestFrame();
      expect(firstValidPerf.panes['%1']).toBeDefined();

      // Now shared snapshot throws while tmux continues running -> status and agent-status still broadcast
      ws.send.mockClear();
      failScan = true;
      nowMs += 2_000;
      vi.setSystemTime(nowMs);
      await m.poll();

      const afterFailMsgs = ws.send.mock.calls.map(([r]) => JSON.parse(r));
      expect(afterFailMsgs.some((msg) => msg.type === 'error')).toBe(false);
      expect(telemetry.getLatestFrame()).toEqual(firstValidPerf);

      // Trigger an agent-status change while snapshot still fails -> agent-status broadcasts normally
      m.handleAgentEvent({
        paneId: '%1',
        state: 'agent_running',
        agent: 'codex',
        windowId: '@1',
        tmuxServerPid: '100',
      });
      expect(ws.send.mock.calls.map(([r]) => JSON.parse(r)).some((msg) => msg.type === 'agent-status')).toBe(true);

      // Now tmux restarts with a new serverInstance and pane -> reset(nextInstance) runs and empty reset frame broadcasts
      ws.send.mockClear();
      failScan = false;
      serverInstance = '200:1700001000';
      paneId = '%9';
      windowId = '@9';
      pid = 900;
      nowMs += 2_000;
      vi.setSystemTime(nowMs);
      await m.poll();

      expect(resetSpy).toHaveBeenCalledWith('200:1700001000');
      const restartPerfFrames = ws.send.mock.calls
        .map(([r]) => JSON.parse(r))
        .filter((msg) => msg.type === 'perf-telemetry');
      expect(restartPerfFrames.length).toBeGreaterThanOrEqual(2);
      expect(restartPerfFrames[0].data).toMatchObject({
        serverInstance: '200:1700001000',
        host: null,
        windows: {},
        panes: {},
      });
      const finalPerf = restartPerfFrames.at(-1).data;
      expect(finalPerf.serverInstance).toBe('200:1700001000');
      expect(finalPerf.panes['%1']).toBeUndefined();
      expect(finalPerf.panes['%9']).toBeDefined();

      m.stop();
    });

    it('hydrates Linux pane-tree cmdlines before resolvePaneAgentFromProcesses so runtime-wrapped agents are detected', async () => {
      const nowMs = 1_700_000_000_000;
      vi.setSystemTime(nowMs);

      const loadSnapshot = vi.fn(async () => makeSnap([
        {
          pid: 100, ppid: 50, pgid: 100, sid: 100, ttyDev: 34817,
          stat: 'S', foreground: false, cpuPercent: 0.5, cputimeSec: 1, rssKb: 8 * 1024,
          swapKb: 0, ioBps: 0, comm: 'bash', cmdline: '', basename: 'bash', startKey: '1000',
        },
        {
          pid: 101, ppid: 100, pgid: 101, sid: 100, ttyDev: 34817,
          stat: 'S+', foreground: true, cpuPercent: 18.0, cputimeSec: 9, rssKb: 256 * 1024,
          swapKb: 0, ioBps: 0, comm: 'node', cmdline: '', basename: 'node', startKey: '1001',
        },
        {
          // External non-pane process should NOT be hydrated during pane-tree agent resolution
          pid: 999, ppid: 1, pgid: 999, sid: 999, ttyDev: 0,
          stat: 'S', foreground: false, cpuPercent: 2.0, cputimeSec: 3, rssKb: 64 * 1024,
          swapKb: 0, ioBps: 0, comm: 'node', cmdline: '', basename: 'node', startKey: '9999',
        },
      ], { sampledAt: nowMs }));

      const hydratedBatches = [];
      const populateCmdlines = vi.fn(async (snap, pids) => {
        hydratedBatches.push([...pids]);
        for (const pid of pids) {
          const proc = snap.byPid.get(pid);
          if (!proc) continue;
          if (pid === 100) {
            proc.cmdline = 'bash -l';
            proc.basename = 'bash';
          } else if (pid === 101) {
            proc.cmdline = 'node /usr/local/bin/claude';
            proc.basename = 'node';
          }
        }
      });

      const telemetry = new PerfTelemetryService({
        loadSnapshot,
        populateCmdlines,
        readMemory: async () => ({ total: 16384 * MB, used: 4096 * MB }),
        sampleCpu: () => 25,
        now: () => Date.now(),
        platform: 'linux',
      });

      const m = new StatusMonitor({
        snapshotServerState: async () => ({
          serverInstance: '50:1700000000',
          sessions: [{ id: '$0', name: 'main', windows: 1, attached: true, lastActivity: '1' }],
          windowsBySession: new Map([
            ['$0', [{ id: '@1', index: 0, name: 'dev', active: true, width: 120, height: 40, bell: false, activity: 1 }]],
          ]),
          paneCommandsBySession: new Map([
            ['$0', [{ windowIndex: 0, paneId: '%1', command: 'node', title: 'bash', path: '/repo', pid: 100, tty: '/dev/pts/1' }]],
          ]),
        }),
      });
      const detach = m.usePerfTelemetry(telemetry);

      const ws = createMockWs();
      m.subscribe(ws);
      await m.poll();

      expect(populateCmdlines).toHaveBeenCalledTimes(1);
      expect(hydratedBatches[0].sort((a, b) => a - b)).toEqual([100, 101]);
      expect(hydratedBatches[0]).not.toContain(999);
      expect(m.getAgentStatus().panes['%1']?.agentType).toBe('claude');
      expect(m._paneMeta.get('%1')?.processCommandLine).toBe('node /usr/local/bin/claude');

      detach();
      m.stop();
    });

    it('suppresses [AUTO] ask_permission flash broadcasts within 350ms and broadcasts deferred approval + notification after 350ms', async () => {
      let nowMs = 1_700_001_000_000;
      vi.setSystemTime(nowMs);
      const notifications = [];
      const notificationStore = {
        add: vi.fn((entry) => {
          const item = { id: `n_${notifications.length + 1}`, ...entry };
          notifications.push(item);
          return item;
        }),
        markReadByPane: vi.fn(),
        invalidateForServer: vi.fn(),
      };
      const eventsSvc = new AgentEventService({ notificationStore, now: () => nowMs });
      const m = new StatusMonitor({
        agentEvents: eventsSvc,
        notificationStore,
        scanProcesses: async () => new Map(),
      });
      const ws = createMockWs();
      m.subscribe(ws);

      const preInv = eventsSvc.ingest({
        agent: 'antigravity',
        event: 'PreInvocation',
        paneId: '%66',
        windowId: '@6',
        conversationId: 'conv-66',
        lastUserInput: 'Check repo',
      });
      m.handleAgentEvent(preInv.event);
      ws.send.mockClear();

      // 1. Auto-approved ask_permission (<350ms) never broadcasts permission or notification
      const fastPerm = eventsSvc.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%66',
        windowId: '@6',
        conversationId: 'conv-66',
        stepIdx: 1,
        toolCall: { id: 'auto-1', name: 'ask_permission', args: { command: 'ls' } },
      });
      m.handleAgentEvent(fastPerm.event);
      expect(m.getAgentStatus().panes['%66'].status).toBe('working');
      expect(ws.send.mock.calls.map((c) => JSON.parse(c[0])).filter((msg) => msg.type === 'agent-status')).toHaveLength(0);

      nowMs += 80;
      vi.setSystemTime(nowMs);
      await vi.advanceTimersByTimeAsync(80);
      const fastPost = eventsSvc.ingest({
        agent: 'antigravity',
        event: 'PostToolUse',
        paneId: '%66',
        windowId: '@6',
        conversationId: 'conv-66',
        stepIdx: 1,
        toolCall: { id: 'auto-1', name: 'ask_permission' },
      });
      m.handleAgentEvent(fastPost.event);
      nowMs += 500;
      vi.setSystemTime(nowMs);
      await vi.advanceTimersByTimeAsync(500);
      expect(notifications).toHaveLength(0);
      expect(m.getAgentStatus().panes['%66'].status).toBe('working');

      // 2. Unanswered ask_permission (>350ms) broadcasts permission + notification once 350ms elapses
      ws.send.mockClear();
      const slowPerm = eventsSvc.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%66',
        windowId: '@6',
        conversationId: 'conv-66',
        stepIdx: 2,
        toolCall: { id: 'manual-1', name: 'ask_permission', args: { command: 'git push' } },
      });
      m.handleAgentEvent(slowPerm.event);
      expect(m.getAgentStatus().panes['%66'].status).toBe('working');
      expect(notifications).toHaveLength(0);

      nowMs += 350;
      vi.setSystemTime(nowMs);
      await vi.advanceTimersByTimeAsync(350);
      expect(m.getAgentStatus().panes['%66']).toMatchObject({
        status: 'permission',
        interactiveKind: 'approval',
        reason: 'git push',
      });
      expect(notifications).toHaveLength(1);
      const sentFrames = ws.send.mock.calls.map((c) => JSON.parse(c[0]));
      expect(sentFrames.some((f) => f.type === 'agent-status' && f.data.panes['%66']?.status === 'permission')).toBe(true);
      expect(sentFrames.some((f) => f.type === 'notifications' && f.data[0]?.reason === 'git push')).toBe(true);

      eventsSvc.dispose();
      m.stop();
    });

    it('detects startup folder-trust screen on Claude pane, syncs cursor moves, and auto-clears on dismissal or hook takeover', async () => {
      let nowMs = 1_700_002_000_000;
      vi.setSystemTime(nowMs);
      const notifications = [];
      const notificationStore = {
        add: vi.fn((entry) => {
          const item = { id: `n_${notifications.length + 1}`, ...entry };
          notifications.push(item);
          return item;
        }),
        markReadByPane: vi.fn(),
        invalidateForServer: vi.fn(),
      };
      const eventsSvc = new AgentEventService({ notificationStore, now: () => nowMs });
      let currentScreen = [
        'Do you trust the files in this folder?',
        '/repo/app',
        '❯ 1. Yes, proceed',
        '  2. No, exit',
        'Enter to confirm · Esc to cancel',
      ].join('\n');

      const m = new StatusMonitor({
        agentEvents: eventsSvc,
        notificationStore,
        scanProcesses: async () => new Map([
          [801, { pid: 801, ppid: 800, stat: 'S+', foreground: true, command: 'claude', basename: 'claude' }],
        ]),
        capturePaneTails: async () => new Map([['%80', currentScreen]]),
        snapshotServerState: async () => ({
          serverInstance: '100:1700000000',
          sessions: [{ id: '$0', name: 'main', windows: 1, attached: true, lastActivity: '1' }],
          windowsBySession: new Map([['$0', [{ id: '@8', index: 0, name: 'claude', active: true, width: 120, height: 40, bell: false, activity: 1 }]]]),
          paneCommandsBySession: new Map([['$0', [{ windowIndex: 0, paneId: '%80', command: 'claude', title: 'claude', path: '/repo/app', pid: 800 }]]]),
        }),
      });

      // Poll 1: detects startup folderTrust before any hook
      await m.poll();
      expect(m.getAgentStatus().panes['%80']).toMatchObject({
        status: 'permission',
        source: 'screen',
        interactiveKind: 'trust',
        interactivePrompt: JSON.stringify({ folderTrust: { trustSend: '\r', escBack: false } }),
      });
      expect(eventsSvc.getPaneState('%80')).toMatchObject({
        origin: 'screen',
        status: 'permission',
        interactiveKind: 'trust',
        interactivePrompt: JSON.stringify({ folderTrust: { trustSend: '\r', escBack: false } }),
      });
      expect(notifications).toHaveLength(1);

      // Poll 2: cursor moves down to option 2 -> updates trustSend without duplicate notification
      nowMs += 1_000;
      vi.setSystemTime(nowMs);
      currentScreen = [
        'Do you trust the files in this folder?',
        '/repo/app',
        '  1. Yes, proceed',
        '❯ 2. No, exit',
        'Enter to confirm · Esc to cancel',
      ].join('\n');
      await m.poll();
      expect(m.getAgentStatus().panes['%80'].interactivePrompt).toBe(
        JSON.stringify({ folderTrust: { trustSend: '\x1b[A\r', escBack: false } }),
      );
      expect(eventsSvc.getPaneState('%80').interactivePrompt).toBe(
        JSON.stringify({ folderTrust: { trustSend: '\x1b[A\r', escBack: false } }),
      );
      expect(notifications).toHaveLength(1);

      // Poll 3: dialog disappears -> auto-clears to idle (not done) and marks notification read
      nowMs += 1_000;
      vi.setSystemTime(nowMs);
      currentScreen = 'Claude Code v2.1\n❯ ';
      await m.poll();
      expect(m.getAgentStatus().panes['%80']).toMatchObject({
        status: 'idle',
        interactiveKind: '',
        interactivePrompt: '',
      });
      expect(eventsSvc.getPaneState('%80').status).toBe('idle');
      expect(notificationStore.markReadByPane).toHaveBeenCalledWith('%80');
      expect(notifications).toHaveLength(1);

      // Poll 4: subagent metadata updates broadcast in agent-status semantic diff
      const ws = createMockWs();
      m.subscribe(ws);
      ws.send.mockClear();
      eventsSvc.ingest({ agent: 'claude', event: 'UserPromptSubmit', paneId: '%80', windowId: '@8', prompt: 'Review PR' });
      eventsSvc.ingest({ agent: 'claude', event: 'SubagentStart', paneId: '%80', windowId: '@8', agent_id: 'sub-1', agent_name: 'ui-review', description: 'Check layout' });
      await m.poll();
      const subMsgs = ws.send.mock.calls.map((c) => JSON.parse(c[0])).filter((msg) => msg.type === 'agent-status');
      expect(subMsgs).toHaveLength(1);
      expect(subMsgs[0].data.panes['%80'].subagents).toEqual([
        expect.objectContaining({ id: 'sub-1', name: 'ui-review', label: 'Check layout', status: 'working' }),
      ]);

      m.stop();
    });
  });

  describe('disk state persistence across service restarts', () => {
    it('restores fused card status, contextPct, startedAt, and acked unread state across restarts for the same tmux server, and resets cleanly when tmux restarts', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'anymux-monitor-persist-'));
      const statePath = join(dir, 'agent-status-cache.json');
      const agentStatePath = join(dir, 'agent-states.json');
      try {
        let serverInstance = '777:1700000000';
        let panePid = 4200;
        let screenText = '● READY [AUTO]\nctx ██ 74%';
        const makeSnapshot = () => ({
          serverInstance,
          sessions: [{ id: '$1', name: 'work', windows: 1, attached: true, lastActivity: '1' }],
          windowsBySession: new Map([
            ['$1', [{ id: '@1', index: 0, name: 'dev', active: true, width: 120, height: 40, bell: false, activity: 1 }]],
          ]),
          paneCommandsBySession: new Map([
            ['$1', [
              { windowIndex: 0, paneId: '%11', command: 'agy', title: 'agy', label: '任务卡', path: '/repo', pid: panePid, tty: '/dev/ttys001' },
            ]],
          ]),
        });
        const scanProcesses = async () => new Map([
          [panePid, { pid: panePid, ppid: 1, stat: 'S+', command: 'agy' }],
        ]);
        const capturePaneTails = async () => new Map([['%11', screenText]]);

        const events1 = new AgentEventService({ filePath: agentStatePath, persistDebounceMs: 0 });
        const monitor1 = new StatusMonitor({
          statePath,
          persistDebounceMs: 0,
          agentEvents: events1,
          snapshotServerState: async () => makeSnapshot(),
          scanProcesses,
          capturePaneTails,
        });

        events1.ingest({
          agent: 'antigravity',
          event: 'PreInvocation',
          paneId: '%11',
          windowId: '@1',
          tmuxServerPid: '777',
          serverInstance,
          model: 'gemini-4-neon-xhigh',
          lastUserInput: '重构持久化缓存',
        });
        await monitor1.poll();
        events1.ingest({
          agent: 'antigravity',
          event: 'Stop',
          paneId: '%11',
          windowId: '@1',
          tmuxServerPid: '777',
          serverInstance,
          last_assistant_message: '已完成落盘与验证',
        });
        await monitor1.poll();
        monitor1.acknowledgePane({ paneId: '%11' });

        const beforeRestart = monitor1.getAgentStatus().panes['%11'];
        expect(beforeRestart).toMatchObject({
          status: 'done',
          prompt: '重构持久化缓存',
          lastMessage: '已完成落盘与验证',
          shortModel: 'gemini-4',
          contextPct: 74,
          unread: false,
        });

        // Graceful shutdown flushes both stores to disk
        monitor1.stop();
        events1.flush();

        // Simulate service restart while tmux stays alive (even when pane screen is now squeezed without %)
        screenText = '● READ\nctx ██';
        const addedNotices = [];
        const events2 = new AgentEventService({
          filePath: agentStatePath,
          notificationStore: { add: (n) => { addedNotices.push(n); return n; }, markReadByPane: vi.fn() },
        });
        const monitor2 = new StatusMonitor({
          statePath,
          agentEvents: events2,
          snapshotServerState: async () => makeSnapshot(),
          scanProcesses,
          capturePaneTails,
        });

        // Immediately available BEFORE poll #1 finishes
        expect(monitor2.getAgentStatus().panes['%11']).toMatchObject({
          status: 'done',
          prompt: '重构持久化缓存',
          lastMessage: '已完成落盘与验证',
          contextPct: 74,
          unread: false,
        });

        // Survives live poll with zero unread resurrection and zero duplicate notifications
        await monitor2.poll();
        expect(monitor2.getAgentStatus().panes['%11']).toMatchObject({
          status: 'done',
          prompt: '重构持久化缓存',
          lastMessage: '已完成落盘与验证',
          shortModel: 'gemini-4',
          contextPct: 74,
          unread: false,
        });
        expect(addedNotices).toHaveLength(0);

        // If tmux server itself restarts with a new serverInstance, stale cached state is wiped cleanly
        serverInstance = '888:1700009999';
        panePid = 9900;
        await monitor2.poll();
        expect(monitor2.getAgentStatus().panes['%11']).toMatchObject({
          status: 'idle',
          prompt: '',
          lastMessage: '',
          contextPct: null,
        });
        monitor2.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('notification auto-clear & real-time WS removal sync', () => {
    function makeMonitorHarness({ nowRef }) {
      const dir = mkdtempSync(join(tmpdir(), 'anymux-monitor-autoclear-'));
      const store = new NotificationStore(join(dir, 'notifications.json'));
      const agentEvents = new AgentEventService({ notificationStore: store, now: () => nowRef.now });
      let currentSessions = [{ id: '$1', name: 'work', windows: 1, attached: true, lastActivity: '1' }];
      let currentWindows = new Map([
        ['$1', [{ id: '@1', index: 0, name: 'dev', active: true, width: 120, height: 40, bell: false, activity: 1 }]],
      ]);
      let currentPanes = new Map([
        ['$1', [
          { windowIndex: 0, paneId: '%5', command: 'claude', title: 'claude', path: '/repo', pid: 500 },
          { windowIndex: 0, paneId: '%6', command: 'codex', title: 'codex', path: '/repo', pid: 600 },
        ]],
      ]);
      let currentServerInstance = '500:1700000000';
      const m = new StatusMonitor({
        notificationStore: store,
        agentEvents,
        scanProcesses: async () => new Map([
          [501, { pid: 501, ppid: 500, stat: 'S+', foreground: true, command: 'claude', basename: 'claude' }],
          [601, { pid: 601, ppid: 600, stat: 'S+', foreground: true, command: 'codex', basename: 'codex' }],
        ]),
        snapshotServerState: async () => ({
          serverInstance: currentServerInstance,
          sessions: currentSessions,
          windowsBySession: currentWindows,
          paneCommandsBySession: currentPanes,
        }),
      });
      const ws = createMockWs();
      m.subscribe(ws);
      const notifMsgs = () => ws.send.mock.calls.map(([r]) => JSON.parse(r)).filter((msg) => msg.type === 'notifications');
      return {
        dir,
        store,
        agentEvents,
        m,
        ws,
        notifMsgs,
        setTopology({ serverInstance, sessions, windows, panes }) {
          if (serverInstance !== undefined) currentServerInstance = serverInstance;
          if (sessions !== undefined) currentSessions = sessions;
          if (windows !== undefined) currentWindows = windows;
          if (panes !== undefined) currentPanes = panes;
        },
        cleanup() {
          m.stop();
          store.stopReaper();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it('removes blocking notices and broadcasts WS remove when permission resolves via terminal input, hooks, or next working turn', async () => {
      const nowRef = { now: 1_700_000_100_000 };
      vi.setSystemTime(nowRef.now);
      const h = makeMonitorHarness({ nowRef });
      try {
        await h.m.poll();
        h.ws.send.mockClear();

        // 1. PermissionRequest creates a blocking notification on %5
        const perm = h.agentEvents.ingest({
          agent: 'claude',
          event: 'PermissionRequest',
          tool_name: 'Bash',
          reason: 'Allow git status?',
          session: 'work',
          windowIndex: 0,
          windowId: '@1',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
        });
        h.m.handleAgentEvent(perm.event);
        expect(h.store.getAll()).toHaveLength(1);
        const permNoticeId = perm.notification.id;

        // Direct terminal approval ('\r') clears permission -> deletes notice & broadcasts WS remove
        h.ws.send.mockClear();
        const inputRes = h.agentEvents.handleTerminalInput('%5', '\r');
        expect(inputRes.changed).toBe(true);
        h.m.handleAgentEvent(inputRes.event);
        expect(h.store.getAll()).toHaveLength(0);
        expect(h.notifMsgs()).toContainEqual({
          type: 'notifications',
          data: expect.objectContaining({
            action: 'remove',
            ids: [permNoticeId],
            paneIds: ['%5'],
          }),
        });

        // 2. Permission resolved to idle via SessionStart (or external clear) removes blocking notice & broadcasts WS remove
        nowRef.now += 130_000;
        vi.setSystemTime(nowRef.now);
        const perm2 = h.agentEvents.ingest({
          agent: 'claude',
          event: 'PermissionRequest',
          tool_name: 'ExitPlanMode',
          interactiveKind: 'plan',
          reason: 'Approve plan?',
          session: 'work',
          windowIndex: 0,
          windowId: '@1',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
        });
        h.m.handleAgentEvent(perm2.event);
        expect(h.store.getAll().map((n) => n.id)).toEqual([perm2.notification.id]);

        h.ws.send.mockClear();
        nowRef.now += 1000;
        vi.setSystemTime(nowRef.now);
        const cleared = h.agentEvents.ingest({
          agent: 'claude',
          event: 'SessionStart',
          session: 'work',
          windowIndex: 0,
          windowId: '@1',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
        });
        h.m.handleAgentEvent(cleared.event);
        expect(h.store.getAll()).toHaveLength(0);
        expect(h.notifMsgs()).toContainEqual({
          type: 'notifications',
          data: expect.objectContaining({
            action: 'remove',
            ids: [perm2.notification.id],
            paneIds: ['%5'],
          }),
        });

        // 3. Turn finishes -> done notice created; starting a new working turn clears prior done notice
        nowRef.now += 15_000;
        vi.setSystemTime(nowRef.now);
        const done = h.agentEvents.ingest({
          agent: 'claude',
          event: 'Stop',
          session: 'work',
          windowIndex: 0,
          windowId: '@1',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
          last_assistant_message: 'All done',
        });
        h.m.handleAgentEvent(done.event);
        expect(h.store.getAll()).toHaveLength(1);
        const doneNoticeId = done.notification.id;

        h.ws.send.mockClear();
        nowRef.now += 2000;
        vi.setSystemTime(nowRef.now);
        const nextTurn = h.agentEvents.ingest({
          agent: 'claude',
          event: 'UserPromptSubmit',
          session: 'work',
          windowIndex: 0,
          windowId: '@1',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
          prompt: 'Next task',
        });
        h.m.handleAgentEvent(nextTurn.event);
        expect(h.store.getAll()).toHaveLength(0);
        expect(h.notifMsgs()).toContainEqual({
          type: 'notifications',
          data: expect.objectContaining({
            action: 'remove',
            ids: [doneNoticeId],
            paneIds: ['%5'],
          }),
        });
      } finally {
        h.cleanup();
      }
    });

    it('clears pane notifications on pane PID respawn and self-heals stale loaded notices on late store attachment', async () => {
      const nowRef = { now: 1_700_000_400_000 };
      vi.setSystemTime(nowRef.now);
      const h = makeMonitorHarness({ nowRef });
      try {
        await h.m.poll();
        const n5 = h.agentEvents.ingest({
          agent: 'claude', event: 'Stop', session: 'work', windowIndex: 0, windowId: '@1', paneId: '%5',
          tmuxServerPid: '500', serverInstance: '500:1700000000',
        }).notification;
        h.m.handleAgentEvent({ paneId: '%5', state: 'agent_stopped', agent: 'claude', windowId: '@1', tmuxServerPid: '500' });
        expect(h.store.getAll().map((n) => n.id)).toEqual([n5.id]);

        // Respawn %5 with a new PID -> clears %5's notice and broadcasts removal
        h.ws.send.mockClear();
        nowRef.now += 1000;
        vi.setSystemTime(nowRef.now);
        h.setTopology({
          panes: new Map([
            ['$1', [
              { windowIndex: 0, paneId: '%5', command: 'zsh', title: 'zsh', path: '/repo', pid: 9999 },
              { windowIndex: 0, paneId: '%6', command: 'codex', title: 'codex', path: '/repo', pid: 600 },
            ]],
          ]),
        });
        await h.m.poll();
        expect(h.store.getAll()).toHaveLength(0);
        expect(h.notifMsgs()).toContainEqual({
          type: 'notifications',
          data: expect.objectContaining({ action: 'remove', ids: [n5.id], paneIds: ['%5'] }),
        });

        // Late-attached NotificationStore with a closed-pane stale notice is reconciled immediately
        const dir2 = mkdtempSync(join(tmpdir(), 'anymux-monitor-late-'));
        try {
          const lateStore = new NotificationStore(join(dir2, 'notifications.json'));
          lateStore.add({
            type: 'agent-event', state: 'waiting_attention', paneId: '%888', windowId: '@88',
            session: 'gone', windowIndex: 0, serverInstance: '500:1700000000', timestamp: nowRef.now - 5000,
          });
          const liveNotice = lateStore.add({
            type: 'agent-event', state: 'agent_stopped', paneId: '%6', windowId: '@1',
            session: 'work', windowIndex: 0, serverInstance: '500:1700000000', timestamp: nowRef.now - 5000,
          });
          const detach = h.m.useNotificationStore(lateStore);
          expect(lateStore.getAll().map((n) => n.id)).toEqual([liveNotice.id]);
          detach();
          lateStore.stopReaper();
        } finally {
          rmSync(dir2, { recursive: true, force: true });
        }
      } finally {
        h.cleanup();
      }
    });

    it('clears completed/failed notices on acknowledgePane while preserving active permission prompts unless includeAttention is true', async () => {
      const nowRef = { now: 1_700_000_200_000 };
      vi.setSystemTime(nowRef.now);
      const h = makeMonitorHarness({ nowRef });
      try {
        await h.m.poll();

        const blockEv = h.agentEvents.ingest({
          agent: 'claude',
          event: 'PermissionRequest',
          tool_name: 'AskUserQuestion',
          interactiveKind: 'question',
          reason: 'Pick env?',
          session: 'work',
          windowIndex: 0,
          windowId: '@1',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
        });
        h.m.handleAgentEvent(blockEv.event);

        const doneEv = h.agentEvents.ingest({
          agent: 'codex',
          event: 'Stop',
          session: 'work',
          windowIndex: 0,
          windowId: '@1',
          paneId: '%6',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
          last_assistant_message: 'Finished build',
        });
        h.m.handleAgentEvent(doneEv.event);
        expect(h.store.getAll()).toHaveLength(2);

        // Window ack (includeAttention=false): removes %6's done notice, preserves %5's active question prompt
        h.ws.send.mockClear();
        h.m.acknowledgePane({ windowId: '@1', includeAttention: false });
        expect(h.store.getAll().map((n) => n.id)).toEqual([blockEv.notification.id]);
        expect(h.notifMsgs()).toContainEqual({
          type: 'notifications',
          data: expect.objectContaining({
            action: 'remove',
            ids: [doneEv.notification.id],
          }),
        });

        // Explicit attention dismiss (includeAttention=true) removes %5's blocking prompt and broadcasts removal
        h.ws.send.mockClear();
        h.m.acknowledgePane({ paneId: '%5', includeAttention: true });
        expect(h.store.getAll()).toHaveLength(0);
        expect(h.notifMsgs()).toContainEqual({
          type: 'notifications',
          data: expect.objectContaining({
            action: 'remove',
            ids: [blockEv.notification.id],
          }),
        });
      } finally {
        h.cleanup();
      }
    });

    it('auto-prunes notices when panes, windows, or the last tmux session close while retaining standalone automation notices', async () => {
      const nowRef = { now: 1_700_000_300_000 };
      vi.setSystemTime(nowRef.now);
      const h = makeMonitorHarness({ nowRef });
      try {
        await h.m.poll();

        const n5 = h.agentEvents.ingest({
          agent: 'claude', event: 'Stop', session: 'work', windowIndex: 0, windowId: '@1', paneId: '%5',
          tmuxServerPid: '500', serverInstance: '500:1700000000',
        }).notification;
        const n6 = h.agentEvents.ingest({
          agent: 'codex', event: 'PermissionRequest', session: 'work', windowIndex: 0, windowId: '@1', paneId: '%6',
          tmuxServerPid: '500', serverInstance: '500:1700000000',
        }).notification;
        const autoNotice = h.store.add({
          type: 'agent-event', source: 'automation', state: 'agent_stopped', windowName: 'nightly', reason: 'ok',
        });

        // Close %6 -> %6's notice is pruned and broadcast on next poll; %5 and automation stay
        h.ws.send.mockClear();
        nowRef.now += 1000;
        vi.setSystemTime(nowRef.now);
        h.setTopology({
          panes: new Map([
            ['$1', [{ windowIndex: 0, paneId: '%5', command: 'claude', title: 'claude', path: '/repo', pid: 500 }]],
          ]),
        });
        await h.m.poll();
        expect(h.store.getAll().map((n) => n.id)).toEqual([autoNotice.id, n5.id]);
        expect(h.notifMsgs()).toContainEqual({
          type: 'notifications',
          data: expect.objectContaining({ action: 'remove', ids: [n6.id] }),
        });

        // Close the final session -> %5 is pruned and broadcast, standalone automation stays
        h.ws.send.mockClear();
        nowRef.now += 1000;
        vi.setSystemTime(nowRef.now);
        h.setTopology({
          serverInstance: null,
          sessions: [],
          windows: new Map(),
          panes: new Map(),
        });
        await h.m.poll();
        expect(h.store.getAll().map((n) => n.id)).toEqual([autoNotice.id]);
        expect(h.notifMsgs()).toContainEqual({
          type: 'notifications',
          data: expect.objectContaining({ action: 'remove', ids: [n5.id] }),
        });
      } finally {
        h.cleanup();
      }
    });

    it('broadcasts agent-status snapshots when a subagent updates toolDetail under the same toolName or backfills task', async () => {
      const nowRef = { now: 1_700_000_500_000 };
      vi.setSystemTime(nowRef.now);
      const h = makeMonitorHarness({ nowRef });
      const rootUuid = '1796007f-0445-4ef3-8c34-bcf28d92cc38';
      const childUuid = 'dfec22e6-1866-44d6-b39e-a76cc8ec5297';
      try {
        h.setTopology({
          panes: new Map([
            ['$1', [{ windowIndex: 0, paneId: '%5', command: 'agy', title: 'agy', path: '/repo', pid: 500 }]],
          ]),
        });
        h.agentEvents.ingest({
          agent: 'antigravity',
          event: 'PreInvocation',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
          conversationId: rootUuid,
          lastUserInput: 'Fix layout',
        });
        h.agentEvents.ingest({
          agent: 'antigravity',
          event: 'PreToolUse',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
          conversationId: childUuid,
          parentConversationId: rootUuid,
          toolCall: { name: 'edit_file', args: { Path: '/repo/a.css' } },
        });
        await h.m.poll();

        const agentStatusMsgs = () => h.ws.send.mock.calls
          .map(([raw]) => JSON.parse(raw))
          .filter((msg) => msg.type === 'agent-status');
        expect(agentStatusMsgs().at(-1)?.data?.panes?.['%5']?.subagents?.[0]).toMatchObject({
          id: childUuid,
          toolName: 'edit_file',
          toolDetail: '编辑 a.css',
        });

        // Same toolName ('edit_file'), different toolDetail ('编辑 workbench.css') -> MUST trigger a fresh WS broadcast
        h.ws.send.mockClear();
        nowRef.now += 1_000;
        vi.setSystemTime(nowRef.now);
        h.agentEvents.ingest({
          agent: 'antigravity',
          event: 'PreToolUse',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
          conversationId: childUuid,
          parentConversationId: rootUuid,
          toolCall: { name: 'edit_file', args: { Path: '/repo/workbench.css' } },
        });
        await h.m.poll();
        const afterDetailChange = agentStatusMsgs();
        expect(afterDetailChange).toHaveLength(1);
        expect(afterDetailChange[0].data.panes['%5'].subagents[0]).toMatchObject({
          id: childUuid,
          toolName: 'edit_file',
          toolDetail: '编辑 workbench.css',
        });

        // Backfilling task via PostToolUse(swarm add) without changing toolName/toolDetail -> MUST trigger a fresh WS broadcast
        h.ws.send.mockClear();
        nowRef.now += 1_000;
        vi.setSystemTime(nowRef.now);
        h.agentEvents.ingest({
          agent: 'antigravity',
          event: 'PostToolUse',
          paneId: '%5',
          tmuxServerPid: '500',
          serverInstance: '500:1700000000',
          conversationId: rootUuid,
          toolCall: { name: 'swarm', args: { action: 'add', name: 'layout-fixer', brief: 'Align stage card borders' } },
          tool_response: { conversation_id: childUuid },
        });
        await h.m.poll();
        const afterTaskBackfill = agentStatusMsgs();
        expect(afterTaskBackfill).toHaveLength(1);
        expect(afterTaskBackfill[0].data.panes['%5'].subagents[0]).toMatchObject({
          id: childUuid,
          name: 'layout-fixer',
          role: 'worker',
          task: 'Align stage card borders',
          toolName: 'edit_file',
          toolDetail: '编辑 workbench.css',
        });
      } finally {
        h.cleanup();
      }
    });
  });
});
