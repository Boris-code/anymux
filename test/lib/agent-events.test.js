import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import http from 'node:http';
import { AgentEventService, PERSIST_DEBOUNCE_MS, agentEventDedupeKey, createAgentEventService, extractTmuxServerPid, normalizeAgentEvent } from '../../lib/agent-events.js';
import { createAgentEventsRouter } from '../../lib/api/agent-events.js';
import { apply as applyAgentEventsPlugin, createTmuxEventValidator, pruneSessionPaneMap } from '../../plugins/agent-events/index.js';

function makeStore() {
  return {
    notifications: [],
    add(entry) {
      const notification = { id: String(this.notifications.length + 1), ...entry };
      this.notifications.unshift(notification);
      return notification;
    },
  };
}

async function startApp(agentEvents, onNotifications) {
  const app = express();
  app.use(express.json());
  app.use('/api/agent-events', createAgentEventsRouter(agentEvents, { onNotifications }));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method, agent: false, headers: { 'content-type': 'application/json' } },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null });
          } catch (err) { reject(err); }
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

describe('agent event normalization', () => {
  it('maps qoder stop hook input to an agent-stopped event', () => {
    const event = normalizeAgentEvent({
      agent: 'qoder',
      hook_event_name: 'Stop',
      session_id: 's1',
      cwd: '/repo',
    });

    expect(event).toMatchObject({
      source: 'qoder',
      event: 'Stop',
      state: 'agent_stopped',
      sessionId: 's1',
      cwd: '/repo',
    });
  });

  it('normalizes bounded progress and block kind aliases', () => {
    expect(normalizeAgentEvent({
      agent: 'codex',
      event: 'PreToolUse',
      reason: 'Running a command',
      progress: '18.6',
      block_kind: 'tool',
    })).toMatchObject({
      reason: 'Running a command',
      progress: 19,
      blockKind: 'tool',
    });
    expect(normalizeAgentEvent({ agent: 'codex', event: 'PreToolUse', progress: 0 }).progress).toBe(0);
    expect(normalizeAgentEvent({ agent: 'codex', event: 'PreToolUse', progress: null }).progress).toBeNull();
    expect(normalizeAgentEvent({ agent: 'codex', event: 'PreToolUse', progress: '' }).progress).toBeNull();
    expect(normalizeAgentEvent({ agent: 'codex', event: 'PreToolUse', progress: false }).progress).toBeNull();
    expect(normalizeAgentEvent({ agent: 'codex', event: 'PreToolUse', progress: 101 }).progress).toBeNull();
    expect(normalizeAgentEvent({ agent: 'codex', event: 'PreToolUse' }).progress).toBeNull();
  });

  it('dedupes stop hook and tmux bell for the same window', () => {
    let now = 1_000;
    const store = makeStore();
    const service = new AgentEventService({ notificationStore: store, now: () => now });

    const first = service.ingest({
      agent: 'qoder',
      event: 'Stop',
      session: 'main',
      windowIndex: 1,
      windowId: '@7',
    });
    const second = service.ingest({
      source: 'tmux',
      event: 'bell',
      session: 'main',
      windowIndex: 1,
      windowId: '@7',
    });

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(store.notifications).toHaveLength(1);

    now += 10_001;
    const third = service.ingest({
      source: 'tmux',
      event: 'bell',
      session: 'main',
      windowIndex: 1,
      windowId: '@7',
    });
    expect(third.duplicate).toBe(false);
    expect(store.notifications).toHaveLength(2);
  });

  it('uses state and location in dedupe keys rather than source', () => {
    expect(agentEventDedupeKey(normalizeAgentEvent({ agent: 'qoder', event: 'Stop', windowId: '@1' })))
      .toBe(agentEventDedupeKey(normalizeAgentEvent({ source: 'tmux', event: 'bell', windowId: '@1' })));
  });

  it('suppresses lower-priority process exit after session end at the same location', () => {
    const store = makeStore();
    const service = new AgentEventService({ notificationStore: store });

    const ended = service.ingest({ agent: 'qoder', event: 'SessionEnd', paneId: '%1' });
    const exited = service.ingest({ source: 'pty', event: 'process_exit', paneId: '%1' });

    expect(ended.duplicate).toBe(false);
    expect(exited.duplicate).toBe(true);
    expect(store.notifications).toHaveLength(1);
    expect(store.notifications[0].state).toBe('session_ended');
  });

  it('tracks realtime working lifecycle hooks, subagents, model, prompt, and auto-acknowledges pane notices', () => {
    const markReadByPane = vi.fn(() => 1);
    const store = { ...makeStore(), markReadByPane };
    const service = new AgentEventService({ notificationStore: store, now: () => 5000 });

    const start = service.ingest({
      agent: 'claude-code',
      event: 'UserPromptSubmit',
      paneId: '%9',
      windowId: '@3',
      model: 'claude-opus-4-5',
      prompt: 'Add sidebar icons',
    });
    expect(start.duplicate).toBe(false);
    expect(start.notification).toBeNull();
    expect(store.notifications).toHaveLength(0);
    expect(markReadByPane).toHaveBeenCalledWith('%9');

    service.ingest({ agent: 'claude', event: 'SubagentStart', paneId: '%9', agent_id: 'sub-1' });
    service.ingest({ agent: 'claude', event: 'SubagentStart', paneId: '%9', agent_id: 'sub-2' });
    expect(service.getPaneState('%9')).toMatchObject({
      agentType: 'claude',
      status: 'working',
      model: 'claude-opus-4-5',
      prompt: 'Add sidebar icons',
      subagentCount: 2,
    });

    service.ingest({ agent: 'claude', event: 'SubagentStop', paneId: '%9', agent_id: 'sub-1' });
    expect(service.getPaneState('%9').subagentCount).toBe(1);
    expect(service.getPaneState('%9').status).toBe('working');

    // Lead Stop while sub-2 is still running keeps pane working and defers completion notification
    const stopHeld = service.ingest({
      agent: 'claude',
      event: 'Stop',
      paneId: '%9',
      windowId: '@3',
      last_assistant_message: 'Completed icons',
    });
    expect(stopHeld.heldByChildWork).toBe(true);
    expect(stopHeld.notification).toBeNull();
    expect(service.getPaneState('%9')).toMatchObject({
      status: 'working',
      mainStatus: 'done',
      heldByChildWork: true,
      model: 'claude-opus-4-5',
      prompt: 'Add sidebar icons',
      lastMessage: 'Completed icons',
      subagentCount: 1,
    });

    // Final SubagentStop settles the held lead turn into done and flushes the deferred completion notice
    const finalStop = service.ingest({
      agent: 'claude',
      event: 'SubagentStop',
      paneId: '%9',
      windowId: '@3',
      agent_id: 'sub-2',
    });
    expect(finalStop.notification).not.toBeNull();
    expect(service.getPaneState('%9')).toMatchObject({
      status: 'done',
      mainStatus: 'done',
      heldByChildWork: false,
      model: 'claude-opus-4-5',
      prompt: 'Add sidebar icons',
      lastMessage: 'Completed icons',
      subagentCount: 0,
    });
  });

  it('serializes reason, progress, and block kind and clears stale signals on clean transitions', () => {
    const service = new AgentEventService({ now: () => 5000 });
    service.ingest({
      agent: 'codex',
      event: 'Notification',
      paneId: '%14',
      reason: 'Waiting for approval',
      progress: 37.4,
      block_kind: 'permission',
      asyncAttention: true,
    });
    expect(service.getPaneState('%14')).toMatchObject({
      status: 'permission',
      reason: 'Waiting for approval',
      progress: 37,
      blockKind: 'permission',
    });

    // Background activity keeps an asynchronous permission and its details intact.
    service.ingest({ agent: 'codex', event: 'PreToolUse', paneId: '%14', tool_name: 'Bash', reason: 'bg tool', progress: 99, blockKind: 'tool' });
    expect(service.getPaneState('%14')).toMatchObject({
      status: 'permission',
      reason: 'Waiting for approval',
      progress: 37,
      blockKind: 'permission',
    });

    // A user turn clears the queued attention and its stale details.
    service.ingest({ agent: 'codex', event: 'UserPromptSubmit', paneId: '%14' });
    expect(service.getPaneState('%14')).toMatchObject({
      status: 'working',
      reason: '',
      progress: null,
      blockKind: '',
    });

    service.ingest({
      agent: 'codex',
      event: 'PreToolUse',
      paneId: '%15',
      reason: 'Current operation',
      progress: 22,
      blockKind: 'tool',
    });
    expect(service.getPaneState('%15')).toMatchObject({
      status: 'working',
      reason: 'Current operation',
      progress: 22,
      blockKind: 'tool',
    });
  });

  it('maps SessionStart to idle without notification and normalizes Antigravity camelCase payloads', () => {
    const store = makeStore();
    const service = new AgentEventService({ notificationStore: store, now: () => 8000 });

    const started = service.ingest({
      agent: 'dsh',
      event: 'SessionStart',
      paneId: '%1',
      windowId: '@0',
    });
    expect(started.notification).toBeNull();
    expect(service.getPaneState('%1').status).toBe('idle');

    const preInv = service.ingest({
      agent: 'antigravity',
      event: 'PreInvocation',
      paneId: '%2',
      windowId: '@0',
      modelName: 'auto',
      lastUserInput: 'Fix Windows status badge',
    });
    expect(preInv.notification).toBeNull();
    expect(service.getPaneState('%2')).toMatchObject({
      agentType: 'antigravity',
      status: 'working',
      model: '',
      prompt: 'Fix Windows status badge',
    });

    const canceled = service.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%2',
      windowId: '@0',
      terminationReason: 'USER_CANCELED',
    });
    expect(canceled.event.interrupted).toBe(true);
    expect(service.getPaneState('%2').status).toBe('interrupted');

    const failed = service.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%3',
      windowId: '@0',
      terminationReason: 'ERROR',
      error: 'RPC failure',
    });
    expect(failed.notification).not.toBeNull();
    expect(failed.notification.reason).toBe('RPC failure');
    expect(service.getPaneState('%3')).toMatchObject({
      status: 'failed',
      lastMessage: 'RPC failure',
    });
  });

  it('normalizes conversationId, conversation_id, and thread_id into pane sessionId and clears on SessionEnd', () => {
    const service = new AgentEventService();
    const a = normalizeAgentEvent({ agent: 'antigravity', event: 'PreInvocation', conversationId: 'conv-123' });
    const b = normalizeAgentEvent({ agent: 'codex', event: 'SessionStart', thread_id: 'thr-456' });
    expect(a.sessionId).toBe('conv-123');
    expect(b.sessionId).toBe('thr-456');

    service.ingest({
      agent: 'antigravity',
      event: 'SessionStart',
      paneId: '%8',
      conversationId: 'conv-123',
    });
    expect(service.getPaneState('%8').sessionId).toBe('conv-123');

    service.ingest({
      agent: 'antigravity',
      event: 'SessionEnd',
      paneId: '%8',
    });
    expect(service.getPaneState('%8').sessionId).toBe('');
  });

  it('tracks tmuxServerPid, isolates state across server PIDs, supports resetForServer and pruneMissingPanes', () => {
    let now = 10_000;
    const service = new AgentEventService({ now: () => now });

    service.ingest({
      agent: 'antigravity',
      event: 'PreInvocation',
      paneId: '%11',
      tmux: '/private/tmp/tmux-501/default,1000,0',
      prompt: 'old server prompt',
      model: 'gemini-4-neon',
    });
    expect(service.getPaneState('%11')).toMatchObject({
      tmuxServerPid: '1000',
      prompt: 'old server prompt',
      model: 'gemini-4-neon',
    });

    // Incoming hook from a new tmux server resets per-pane history rather than inheriting old prompt/model
    now = 25_000;
    service.ingest({
      agent: 'codex',
      event: 'SessionStart',
      paneId: '%11',
      tmuxServerPid: '2000',
    });
    expect(service.getPaneState('%11')).toMatchObject({
      tmuxServerPid: '2000',
      agentType: 'codex',
      status: 'idle',
      prompt: '',
      model: '',
    });

    // Add an unstamped hook predating server start and an old-server hook on %12, plus a fresh hook on %13
    now = 19_000;
    service.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%12', tmuxServerPid: '1000' });
    now = 31_000;
    service.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%13', tmuxServerPid: '2000' });
    service.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%14' }); // missing tmuxServerPid

    // Strict reset for server 2000 (startedAtMs=24_000): %11 and %13 stay; %12 (old pid & timestamp) and %14 (unverified pid) drop
    const removed = service.resetForServer({ serverPid: '2000', startedAtMs: 24_000, strict: true });
    expect(removed).toBe(2);
    expect(service.getPaneState('%11')).not.toBeNull();
    expect(service.getPaneState('%13')).not.toBeNull();
    expect(service.getPaneState('%12')).toBeNull();
    expect(service.getPaneState('%14')).toBeNull();

    // pruneMissingPanes only removes panes missing from livePaneIds whose updatedAt < beforeTimestamp
    const pruned = service.pruneMissingPanes(new Set(['%11']), { beforeTimestamp: 35_000 });
    expect(pruned).toBe(1);
    expect(service.getPaneState('%13')).toBeNull();
    expect(service.getPaneState('%11')).not.toBeNull();
  });
});

describe('agent events API', () => {
  it('stores and broadcasts a waiting-attention event once', async () => {
    const store = makeStore();
    const broadcast = vi.fn();
    const agentEvents = new AgentEventService({ notificationStore: store });
    const { server, port } = await startApp(agentEvents, broadcast);

    try {
      const first = await request(port, 'POST', '/api/agent-events', {
        agent: 'qoder',
        event: 'PermissionRequest',
        session: 'main',
        windowIndex: 0,
        reason: 'Bash needs approval',
      });
      const second = await request(port, 'POST', '/api/agent-events', {
        agent: 'qoder',
        event: 'Notification',
        session: 'main',
        windowIndex: 0,
        reason: 'Bash needs approval',
      });

      expect(first.status).toBe(200);
      expect(first.body.data.duplicate).toBe(false);
      expect(second.body.data.duplicate).toBe(true);
      expect(store.notifications).toHaveLength(1);
      expect(store.notifications[0]).toMatchObject({
        type: 'agent-event',
        state: 'waiting_attention',
        source: 'qoder',
        session: 'main',
        windowIndex: 0,
        reason: 'Bash needs approval',
      });
      expect(broadcast).toHaveBeenCalledTimes(1);
    } finally {
      server.closeIdleConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('extracts tmuxServerPid, rejects foreign tmux server hooks at HTTP ingress, and stamps live serverInstance', async () => {
    expect(extractTmuxServerPid({ tmux: '/tmp/tmux-501/default,18130,3' })).toBe('18130');
    expect(extractTmuxServerPid({ tmuxServerPid: '9001' })).toBe('9001');
    expect(normalizeAgentEvent({ agent: 'codex', event: 'Stop', serverInstance: '18130:1795755662' }).serverInstance).toBe('18130:1795755662');

    let now = 1_000_000;
    let liveInstance = '18130:1795755662';
    const getServerInstance = vi.fn(async () => liveInstance);
    const validator = createTmuxEventValidator({
      getTmux: () => ({ getServerInstance }),
      now: () => now,
      cacheTtlMs: 2000,
    });

    // Reject foreign tmux server hook after refreshing/checking server instance
    expect(await validator.validate({ tmuxServerPid: '99999' })).toEqual({
      ignore: true,
      reason: 'tmux_server_mismatch',
    });

    // Matching PID hits cache within TTL and stamps live serverInstance
    expect(await validator.validate({ tmuxServerPid: '18130' })).toEqual({
      ignore: false,
      patch: { serverInstance: '18130:1795755662' },
    });
    expect(getServerInstance).toHaveBeenCalledTimes(1);

    // Tmux server restarts -> new PID triggers cache refresh and accepts new instance
    liveInstance = '22222:1795756000';
    expect(await validator.validate({ tmuxServerPid: '22222' })).toEqual({
      ignore: false,
      patch: { serverInstance: '22222:1795756000' },
    });

    // When tmux is down, hooks carrying tmuxServerPid are rejected
    liveInstance = null;
    now += 3000;
    expect(await validator.validate({ tmuxServerPid: '22222' })).toEqual({
      ignore: true,
      reason: 'tmux_server_mismatch',
    });

    // Router end-to-end: ignored event skips ingest/notifications/onEvent; accepted event receives serverInstance patch
    const store = makeStore();
    const onNotifications = vi.fn();
    const onEvent = vi.fn();
    const agentEvents = new AgentEventService({ notificationStore: store });
    const app = express();
    app.use(express.json());
    const liveValidator = createTmuxEventValidator({
      getTmux: () => ({ getServerInstance: async () => '18130:1795755662' }),
    });
    app.use('/api/agent-events', createAgentEventsRouter(agentEvents, {
      onNotifications,
      onEvent,
      validateEvent: (body) => liveValidator.validate(body),
    }));
    const { server, port } = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve({ server: s, port: s.address().port }));
    });
    try {
      const rejected = await request(port, 'POST', '/api/agent-events', {
        agent: 'antigravity',
        event: 'Stop',
        paneId: '%11',
        tmuxServerPid: '11111',
      });
      expect(rejected.status).toBe(200);
      expect(rejected.body.data).toMatchObject({ ignored: true, reason: 'tmux_server_mismatch' });
      expect(agentEvents.getPaneState('%11')).toBeNull();
      expect(store.notifications).toHaveLength(0);
      expect(onNotifications).not.toHaveBeenCalled();
      expect(onEvent).not.toHaveBeenCalled();

      const accepted = await request(port, 'POST', '/api/agent-events', {
        agent: 'antigravity',
        event: 'Stop',
        paneId: '%9',
        tmuxServerPid: '18130',
        prompt: '继续',
      });
      expect(accepted.status).toBe(200);
      expect(accepted.body.data.event.serverInstance).toBe('18130:1795755662');
      expect(agentEvents.getPaneState('%9').serverInstance).toBe('18130:1795755662');
      expect(store.notifications[0].serverInstance).toBe('18130:1795755662');
      expect(onNotifications).toHaveBeenCalledTimes(1);
      expect(onEvent).toHaveBeenCalledTimes(1);
    } finally {
      server.closeIdleConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('extracts Codex request_user_input_async question title and preserves permission across async tool hooks', () => {
    let now = 10_000;
    const markReadByPane = vi.fn();
    const store = { ...makeStore(), markReadByPane };
    const service = new AgentEventService({ notificationStore: store, now: () => now });

    const pre = service.ingest({
      agent: 'codex',
      hook_event_name: 'PreToolUse',
      tool_name: 'request_user_input_async',
      tool_input: {
        questions: [{
          title: '三个 worktree 的 Git 元数据都指向共享仓库，能否授权更新？',
        }],
      },
      paneId: '%118',
      windowId: '@38',
    });
    expect(pre.ignored).toBeFalsy();
    expect(pre.event.state).toBe('waiting_attention');
    expect(pre.event.reason).toBe('三个 worktree 的 Git 元数据都指向共享仓库，能否授权更新？');
    expect(pre.notification).toMatchObject({
      state: 'waiting_attention',
      paneId: '%118',
      reason: '三个 worktree 的 Git 元数据都指向共享仓库，能否授权更新？',
    });
    expect(service.getPaneState('%118')).toMatchObject({
      status: 'permission',
      asyncAttention: true,
    });

    // Immediate non-error PostToolUse for request_user_input_async must be ignored (no 7ms wipe-out)
    now += 7;
    const postAsync = service.ingest({
      agent: 'codex',
      hook_event_name: 'PostToolUse',
      tool_name: 'request_user_input_async',
      paneId: '%118',
    });
    expect(postAsync.ignored).toBe(true);
    expect(service.getPaneState('%118').status).toBe('permission');
    expect(markReadByPane).not.toHaveBeenCalled();

    // Background PreToolUse/PostToolUse keeps async permission active until user answers
    now += 2000;
    service.ingest({
      agent: 'codex',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      paneId: '%118',
    });
    expect(service.getPaneState('%118')).toMatchObject({
      status: 'permission',
      asyncAttention: true,
    });
    expect(markReadByPane).not.toHaveBeenCalled();

    // Explicit clearAsyncAttention clears permission and marks pane notifications read
    now += 6000;
    expect(service.clearAsyncAttention('%118', 'working')).toBe(true);
    expect(service.getPaneState('%118')).toMatchObject({
      status: 'working',
      asyncAttention: false,
    });
    expect(markReadByPane).toHaveBeenCalledWith('%118');

    // Also verify UserPromptSubmit clears asyncAttention directly
    service.ingest({
      agent: 'codex',
      hook_event_name: 'PreToolUse',
      tool_name: 'request_user_input_async',
      tool_input: { questions: [{ title: 'Confirm?' }] },
      paneId: '%118',
    });
    expect(service.getPaneState('%118').asyncAttention).toBe(true);
    service.ingest({
      agent: 'codex',
      hook_event_name: 'UserPromptSubmit',
      paneId: '%118',
    });
    expect(service.getPaneState('%118')).toMatchObject({
      status: 'working',
      asyncAttention: false,
    });
  });

  it('coalesces concurrent validator cache misses via single-flight and prunes/caps sessionPaneMap', async () => {
    let release;
    const getServerInstance = vi.fn(() => new Promise((resolve) => {
      release = () => resolve('18130:1795755662');
    }));
    const validator = createTmuxEventValidator({
      getTmux: () => ({ getServerInstance }),
      cacheTtlMs: 2000,
    });

    const p1 = validator.validate({ tmuxServerPid: '18130' });
    const p2 = validator.validate({ tmuxServerPid: '18130' });
    const p3 = validator.validate({ tmuxServerPid: '99999' });
    await vi.waitFor(() => expect(getServerInstance).toHaveBeenCalledTimes(1));
    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(getServerInstance).toHaveBeenCalledTimes(1);
    expect(r1).toEqual({ ignore: false, patch: { serverInstance: '18130:1795755662' } });
    expect(r2).toEqual({ ignore: false, patch: { serverInstance: '18130:1795755662' } });
    expect(r3).toEqual({ ignore: true, reason: 'tmux_server_mismatch' });

    const map = new Map([
      ['s1', '%1'],
      ['s2', '%2'],
      ['s3', '%3'],
      ['s4', '%4'],
    ]);
    pruneSessionPaneMap(map, [{ paneId: '%2' }, { paneId: '%3' }, { paneId: '%4' }], 2);
    expect([...map.entries()]).toEqual([['s3', '%3'], ['s4', '%4']]);
  });

  it('captures Antigravity ask_question / ask_permission toolCall.args, fullyIdle=false, lowercase error, and subagent sidechains', () => {
    const store = makeStore();
    const service = new AgentEventService({ notificationStore: store, now: () => 20_000 });

    service.ingest({
      agent: 'antigravity',
      event: 'PreInvocation',
      paneId: '%66',
      conversationId: 'conv-main',
      lastUserInput: 'Fix agent question capture',
    });

    const ask = service.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%66',
      conversationId: 'conv-main',
      toolCall: {
        name: 'ask_question',
        args: { questions: [{ question: 'Prefer option A or B?' }] },
      },
    });
    expect(ask.event.state).toBe('waiting_attention');
    expect(ask.event.interactiveKind).toBe('question');
    expect(ask.event.reason).toBe('Prefer option A or B?');
    expect(service.getPaneState('%66')).toMatchObject({
      status: 'permission',
      interactiveKind: 'question',
      toolName: 'ask_question',
      interactivePrompt: JSON.stringify({ questions: [{ question: 'Prefer option A or B?' }] }),
    });

    // PostToolUse clears interactivePrompt and interactiveKind immediately even when toolName is present
    service.ingest({
      agent: 'antigravity',
      event: 'PostToolUse',
      paneId: '%66',
      conversationId: 'conv-main',
      toolCall: { name: 'ask_question', args: {} },
    });
    expect(service.getPaneState('%66')).toMatchObject({
      status: 'working',
      interactivePrompt: '',
      interactiveKind: '',
    });

    // ask_permission promotes to interactiveKind=approval
    const perm = service.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%66',
      conversationId: 'conv-main',
      toolCall: { name: 'ask_permission', args: { command: 'rm -rf dist' } },
    });
    expect(perm.event.interactiveKind).toBe('approval');
    expect(service.getPaneState('%66')).toMatchObject({
      status: 'permission',
      interactiveKind: 'approval',
      reason: 'rm -rf dist',
    });

    // Subagent sidechain (different conversationId, no user input) updates subagentCount without retiring parent
    const subStart = service.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%66',
      conversationId: 'conv-sub-1',
      toolCall: { name: 'read_file', args: { Path: '/tmp/a' } },
    });
    expect(subStart.ignored).toBe(true);
    expect(service.getPaneState('%66').subagentCount).toBe(1);

    const subStop = service.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%66',
      conversationId: 'conv-sub-1',
    });
    expect(subStop.ignored).toBe(true);
    expect(service.getPaneState('%66').status).toBe('permission');
    expect(service.getPaneState('%66').subagentCount).toBe(0);

    // Stop with fullyIdle=false keeps parent working instead of reporting premature done
    service.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%66',
      conversationId: 'conv-main',
      fullyIdle: false,
    });
    expect(service.getPaneState('%66').status).toBe('working');

    // Lowercase terminationReason='error' maps Stop to failed
    service.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%66',
      conversationId: 'conv-main',
      terminationReason: 'error',
    });
    expect(service.getPaneState('%66').status).toBe('failed');
  });

  it('prevents Antigravity subagent SessionStart, forked-worker user input, and restart-time child hooks from hijacking mainConversationId', () => {
    const service = new AgentEventService({ now: () => 50_000 });

    service.ingest({
      agent: 'antigravity',
      event: 'PreInvocation',
      paneId: '%9',
      conversationId: 'conv-main',
      lastUserInput: 'Run team review',
    });

    // Subagent SessionStart without user input (even before parent file is visible) must NOT hijack mainConversationId
    const subStart = service.ingest({
      agent: 'antigravity',
      event: 'SessionStart',
      paneId: '%9',
      conversationId: 'conv-sub-1',
    });
    expect(subStart.ignored).toBe(true);
    expect(service.getPaneState('%9').sessionId).toBe('conv-main');
    expect(service.getPaneState('%9').mainConversationId).toBe('conv-main');

    // Forked child worker carrying inherited lastUserInput is still ignored when parent/root identifies it as a child
    const forkedChild = service.ingest({
      agent: 'antigravity',
      event: 'PreInvocation',
      paneId: '%9',
      conversationId: 'conv-sub-fork',
      parentConversationId: 'conv-main',
      rootConversationId: 'conv-main',
      lastUserInput: 'Run team review',
    });
    expect(forkedChild.ignored).toBe(true);
    expect(service.getPaneState('%9').sessionId).toBe('conv-main');
    expect(service.getPaneState('%9').subagentCount).toBe(2);

    // Child SessionEnd must not clear parent sessionId or mainConversationId
    const subEnd = service.ingest({
      agent: 'antigravity',
      event: 'SessionEnd',
      paneId: '%9',
      conversationId: 'conv-sub-1',
    });
    expect(subEnd.ignored).toBe(true);
    expect(service.getPaneState('%9').sessionId).toBe('conv-main');
    expect(service.getPaneState('%9').mainConversationId).toBe('conv-main');
    expect(service.getPaneState('%9').subagentCount).toBe(1);

    // Legitimate switch to a new root conversation with user input updates mainConversationId and clears stale subagents
    service.ingest({
      agent: 'antigravity',
      event: 'PreInvocation',
      paneId: '%9',
      conversationId: 'conv-next',
      lastUserInput: 'Start a separate task',
    });
    expect(service.getPaneState('%9').sessionId).toBe('conv-next');
    expect(service.getPaneState('%9').mainConversationId).toBe('conv-next');
    expect(service.getPaneState('%9').subagentCount).toBe(0);

    // Fresh pane after panel restart: known child hook must NOT create pane state bound to child
    const freshService = new AgentEventService({ now: () => 60_000 });
    const afterRestartChild = freshService.ingest({
      agent: 'antigravity',
      event: 'SessionStart',
      paneId: '%9',
      conversationId: 'conv-sub-1',
      parentConversationId: 'conv-main',
      rootConversationId: 'conv-main',
    });
    expect(afterRestartChild.ignored).toBe(true);
    expect(freshService.getPaneState('%9')).toBeNull();
  });

  it('agent-events plugin skips binding/emitting ignored Antigravity subagents and hydrates tmux root binding across restarts', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'anymux-ag-plugin-'));
    const configDir = mkdtempSync(join(tmpdir(), 'anymux-ag-cfg-'));
    const subDir = join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'conv-main', '.system_generated', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'conv-sub.json'), JSON.stringify({ conversationId: 'conv-sub' }));

    const paneOpts = { '%9': { '@anymux_agent_type': 'antigravity', '@anymux_agent_session': 'conv-main' } };
    const setOptionCalls = [];
    const emitted = [];
    const listeners = new Map();
    let mountedRouter = null;

    const fakeTmux = {
      getServerInstance: async () => '64933:1797491532',
      run: vi.fn(async (args) => {
        if (args[0] === 'display-message' && args[3] === '%9') {
          const o = paneOpts['%9'] || {};
          return `${o['@anymux_agent_type'] || ''}\t${o['@anymux_agent_session'] || ''}\n`;
        }
        if (args[0] === 'set-option') {
          setOptionCalls.push(args);
          let cur = [];
          for (const tok of [...args, ';']) {
            if (tok === ';') {
              if (cur[0] === 'set-option' && cur[1] === '-p' && cur[2] === '-t') {
                paneOpts[cur[3]] = paneOpts[cur[3]] || {};
                paneOpts[cur[3]][cur[4]] = cur[5];
              }
              cur = [];
            } else cur.push(tok);
          }
          return '';
        }
        return '';
      }),
    };

    // Pre-populate spool with a child hook and verify replay skips binding and status/agent-state
    writeFileSync(
      join(configDir, 'agent-hook-spool.jsonl'),
      JSON.stringify({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%9',
        tmuxServerPid: '64933',
        conversationId: 'conv-sub',
      }) + '\n',
    );

    const ctx = {
      http: { mount: (_path, router) => { mountedRouter = router; } },
      inject: (deps, fn) => {
        if (deps.includes('tmux')) fn({ tmux: fakeTmux, effect: () => {} });
        if (deps.includes('status')) {
          fn({
            status: {
              getLivePaneDescriptors: () => [{ paneId: '%9', agentType: 'antigravity', sessionName: 'DataAnt', windowId: '@0', windowIndex: 1, path: '/repo' }],
            },
            effect: () => {},
          });
        }
        if (deps.includes('launch')) fn({ launch: { configDir }, effect: () => {} });
      },
      on: (name, fn) => listeners.set(name, fn),
      emit: (name, payload) => emitted.push({ name, payload }),
      provide: () => {},
    };

    applyAgentEventsPlugin(ctx, { home: tmpHome });
    const app = express();
    app.use(express.json());
    app.use('/api/agent-events', mountedRouter);
    const { server, port } = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve({ server: s, port: s.address().port }));
    });

    try {
      // Wait for startup spool drain
      await new Promise((r) => setTimeout(r, 80));
      expect(paneOpts['%9']['@anymux_agent_session']).toBe('conv-main');
      expect(setOptionCalls).toHaveLength(0);
      expect(emitted.filter((e) => e.name === 'status/agent-state')).toHaveLength(0);

      // Subagent SessionStart + PreToolUse + Stop (including one without disk file via hydrated tmux root binding)
      for (const body of [
        { agent: 'antigravity', event: 'SessionStart', paneId: '%9', tmuxServerPid: '64933', conversationId: 'conv-sub' },
        { agent: 'antigravity', event: 'PreToolUse', paneId: '%9', tmuxServerPid: '64933', conversationId: 'conv-sub', lastUserInput: 'inherited' },
        { agent: 'antigravity', event: 'Stop', paneId: '%9', tmuxServerPid: '64933', conversationId: 'conv-sub' },
        { agent: 'antigravity', event: 'PreToolUse', paneId: '%9', tmuxServerPid: '64933', conversationId: 'conv-unindexed-sub' },
      ]) {
        const res = await request(port, 'POST', '/api/agent-events', body);
        expect(res.status).toBe(200);
      }
      expect(paneOpts['%9']['@anymux_agent_session']).toBe('conv-main');
      expect(setOptionCalls).toHaveLength(0);
      expect(emitted.filter((e) => e.name === 'status/agent-state')).toHaveLength(0);

      // Spoofed knownMainConversationId in HTTP body must not let an unindexed sidechain hijack %9
      await request(port, 'POST', '/api/agent-events', {
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%9',
        tmuxServerPid: '64933',
        conversationId: 'conv-spoof',
        knownMainConversationId: 'conv-spoof',
      });
      expect(paneOpts['%9']['@anymux_agent_session']).toBe('conv-main');

      // New root conversation with explicit user input updates tmux binding
      await request(port, 'POST', '/api/agent-events', {
        agent: 'antigravity',
        event: 'PreInvocation',
        paneId: '%9',
        tmuxServerPid: '64933',
        conversationId: 'conv-root-2',
        lastUserInput: 'New root thread',
      });
      await vi.waitFor(() => expect(paneOpts['%9']['@anymux_agent_session']).toBe('conv-root-2'));
      expect(emitted.some((e) => e.name === 'status/agent-state' && e.payload.sessionId === 'conv-root-2')).toBe(true);
    } finally {
      server.closeIdleConnections?.();
      await new Promise((resolve) => server.close(resolve));
      rmSync(tmpHome, { recursive: true, force: true });
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('strips internal termination enums, avoids polluting lastMessage with auth/reason text, and clears stale fields on recovery or new turn', () => {
    const store = makeStore();
    const service = new AgentEventService({ notificationStore: store, now: () => 80_000 });

    service.ingest({
      agent: 'antigravity',
      event: 'waiting_attention',
      blockKind: 'auth',
      reason: 'Sign in required',
      paneId: '%50',
    });
    expect(service.getPaneState('%50')).toMatchObject({
      status: 'permission',
      blockKind: 'auth',
      reason: 'Sign in required',
      lastMessage: '',
    });

    // Stale permission recovery clears reason, blockKind, and lastMessage
    service.clearStalePermission('%50', 'idle');
    expect(service.getPaneState('%50')).toMatchObject({
      status: 'idle',
      blockKind: '',
      reason: '',
      lastMessage: '',
    });

    // Stop with internal terminationReason NO_TOOL_CALL does not leak into reason or lastMessage
    service.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%50',
      terminationReason: 'NO_TOOL_CALL',
      last_assistant_message: 'Completed patch',
    });
    expect(service.getPaneState('%50')).toMatchObject({
      status: 'done',
      reason: '',
      lastMessage: 'Completed patch',
    });

    // Starting a new user turn clears previous turn's lastMessage
    service.ingest({
      agent: 'antigravity',
      event: 'PreInvocation',
      paneId: '%50',
      lastUserInput: 'Next task',
    });
    expect(service.getPaneState('%50')).toMatchObject({
      status: 'working',
      prompt: 'Next task',
      reason: '',
      blockKind: '',
      lastMessage: '',
    });
  });

  it('folds Claude background_tasks into monitoring/working, filters ambient artifact monitors, and honors owed wakeup grace', () => {
    let now = 100_000;
    const store = makeStore();
    const service = new AgentEventService({ notificationStore: store, now: () => now });

    service.ingest({ agent: 'claude', event: 'UserPromptSubmit', paneId: '%31', prompt: 'Run background build' });
    // Stop with running shell + ambient artifact monitor noise -> folds to monitoring (not done)
    const heldMon = service.ingest({
      agent: 'claude',
      event: 'Stop',
      paneId: '%31',
      background_tasks: [
        { id: 'm1', type: 'monitor', status: 'running', description: 'live updates for artifact abc' },
        { id: 'sh-1', type: 'shell', status: 'running', command: 'npm run watch' },
      ],
    });
    expect(heldMon.heldByChildWork).toBe(true);
    expect(heldMon.notification).toBeNull();
    expect(service.getPaneState('%31')).toMatchObject({
      status: 'monitoring',
      mainStatus: 'done',
      heldByChildWork: true,
      workingMode: 'monitoring',
      backgroundCommands: ['npm run watch'],
    });

    // SubagentStop where Claude still lists the agent as running holds briefly for owed <task-notification>
    service.ingest({ agent: 'claude', event: 'SubagentStart', paneId: '%31', agent_id: 'bg-a1' });
    const subEnded = service.ingest({
      agent: 'claude',
      event: 'SubagentStop',
      paneId: '%31',
      agent_id: 'bg-a1',
      background_tasks: [{ id: 'bg-a1', type: 'subagent', status: 'running' }],
    });
    expect(subEnded.notification).toBeNull();
    expect(service.getPaneState('%31').status).toBe('working');

    // Once background_tasks is empty on next Stop after wakeup -> settles cleanly to done
    now += 3_000;
    const done = service.ingest({
      agent: 'claude',
      event: 'Stop',
      paneId: '%31',
      background_tasks: [],
      last_assistant_message: 'Watch finished',
    });
    expect(done.notification).not.toBeNull();
    expect(service.getPaneState('%31')).toMatchObject({
      status: 'done',
      workingMode: '',
      heldByChildWork: false,
      backgroundCommands: [],
    });
  });

  it('protects concurrent Antigravity feedback tools, keeps swarm_wait open, tracks background run_command monitoring, and sets helpersIdleAt', () => {
    let now = 200_000;
    const service = new AgentEventService({ now: () => now });

    service.ingest({ agent: 'antigravity', event: 'PreInvocation', paneId: '%71', conversationId: 'root-1', lastUserInput: 'Deploy' });
    service.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%71',
      conversationId: 'root-1',
      stepIdx: 4,
      toolCall: { id: 'call-q', name: 'ask_question', args: { questions: [{ question: 'Target env?' }] } },
    });
    service.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%71',
      conversationId: 'root-1',
      stepIdx: 4,
      toolCall: { id: 'call-p', name: 'ask_permission', args: { command: 'ls' } },
    });
    // Unrelated concurrent PostToolUse must NOT overwrite open ask_question, and ask_question outranks ask_permission
    service.ingest({
      agent: 'antigravity',
      event: 'PostToolUse',
      paneId: '%71',
      conversationId: 'root-1',
      stepIdx: 4,
      toolCall: { id: 'call-r', name: 'read_file', args: {} },
    });
    expect(service.getPaneState('%71')).toMatchObject({
      status: 'permission',
      toolName: 'ask_question',
      interactiveKind: 'question',
      reason: 'Target env?',
    });

    // Closing both feedback tools resumes working
    service.ingest({ agent: 'antigravity', event: 'PostToolUse', paneId: '%71', conversationId: 'root-1', stepIdx: 4, toolCall: { id: 'call-q', name: 'ask_question' } });
    expect(service.getPaneState('%71')).toMatchObject({ status: 'permission', toolName: 'ask_permission' });
    service.ingest({ agent: 'antigravity', event: 'PostToolUse', paneId: '%71', conversationId: 'root-1', stepIdx: 4, toolCall: { id: 'call-p', name: 'ask_permission' } });
    expect(service.getPaneState('%71').status).toBe('working');

    // Background run_command + Stop(fullyIdle=false) -> folds to monitoring
    service.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%71',
      conversationId: 'root-1',
      stepIdx: 5,
      toolCall: { id: 'cmd-1', name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } },
    });
    service.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%71',
      conversationId: 'root-1',
      fullyIdle: false,
    });
    expect(service.getPaneState('%71')).toMatchObject({
      status: 'monitoring',
      mainStatus: 'done',
      heldByChildWork: true,
      workingMode: 'monitoring',
      backgroundCommands: ['npm run dev'],
    });

    // swarm_wait holds working even when Stop reports fullyIdle=true, and child Stop records helpersIdleAt
    service.ingest({ agent: 'antigravity', event: 'PostToolUse', paneId: '%71', conversationId: 'root-1', stepIdx: 5, toolCall: { id: 'cmd-1', name: 'run_command' } });
    service.ingest({ agent: 'antigravity', event: 'PreToolUse', paneId: '%71', conversationId: 'root-1', stepIdx: 6, toolCall: { name: 'invoke_subagent', args: {} } });
    service.ingest({ agent: 'antigravity', event: 'PreToolUse', paneId: '%71', conversationId: 'child-1', toolCall: { name: 'read_file', args: {} } });
    service.ingest({ agent: 'antigravity', event: 'PreToolUse', paneId: '%71', conversationId: 'root-1', stepIdx: 6, toolCall: { name: 'swarm_wait', args: {} } });
    service.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%71', conversationId: 'root-1', fullyIdle: true });
    expect(service.getPaneState('%71')).toMatchObject({ status: 'working', heldByChildWork: true, subagentCount: 1 });

    // Once unparked via PreInvocation -> Stop(fullyIdle=false) and last child stops -> helpersIdleAt recorded
    now += 1_000;
    service.ingest({ agent: 'antigravity', event: 'PreInvocation', paneId: '%71', conversationId: 'root-1', lastUserInput: 'Wait for worker' });
    service.ingest({ agent: 'antigravity', event: 'PreToolUse', paneId: '%71', conversationId: 'root-1', toolCall: { name: 'invoke_subagent', args: {} } });
    service.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%71', conversationId: 'root-1', fullyIdle: false });
    now += 500;
    service.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%71', conversationId: 'child-1' });
    expect(service.getPaneState('%71')).toMatchObject({ status: 'working', subagentCount: 0, helpersIdleAt: now });

    // Antigravity schedule timer survives immediate PostToolUse + Stop and folds into monitoring until next turn wakes
    service.ingest({ agent: 'antigravity', event: 'PreInvocation', paneId: '%72', conversationId: 'root-sched', lastUserInput: 'Wait 25m' });
    service.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%72',
      conversationId: 'root-sched',
      stepIdx: 10,
      toolCall: { id: 'sched-1', name: 'schedule', args: { DurationSeconds: 1500, Prompt: 'Submit exam' } },
    });
    service.ingest({
      agent: 'antigravity',
      event: 'PostToolUse',
      paneId: '%72',
      conversationId: 'root-sched',
      stepIdx: 10,
      toolCall: { id: 'sched-1', name: 'schedule' },
    });
    service.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%72',
      conversationId: 'root-sched',
      fullyIdle: true,
    });
    expect(service.getPaneState('%72')).toMatchObject({
      status: 'monitoring',
      mainStatus: 'done',
      heldByChildWork: true,
      workingMode: 'monitoring',
      backgroundCommands: ['25m timer'],
    });
    service.ingest({ agent: 'antigravity', event: 'PreInvocation', paneId: '%72', conversationId: 'root-sched', lastUserInput: 'Timer fired' });
    service.ingest({ agent: 'antigravity', event: 'Stop', paneId: '%72', conversationId: 'root-sched', fullyIdle: true });
    expect(service.getPaneState('%72')).toMatchObject({ status: 'done', workingMode: '', backgroundCommands: [] });

    // Antigravity terminal Stop (fullyIdle=true, not swarm_wait) clears sleeping swarm workers and settles to done
    service.ingest({ agent: 'antigravity', event: 'PreInvocation', paneId: '%73', conversationId: 'root-swarm', lastUserInput: 'Finish swarm' });
    service.ingest({ agent: 'antigravity', event: 'PreToolUse', paneId: '%73', conversationId: 'root-swarm', toolCall: { name: 'swarm', args: { action: 'add' } } });
    service.ingest({ agent: 'antigravity', event: 'PreToolUse', paneId: '%73', conversationId: 'worker-designer', toolCall: { name: 'read_file', args: {} } });
    expect(service.getPaneState('%73').subagentCount).toBe(1);
    const swarmDone = service.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%73',
      conversationId: 'root-swarm',
      fullyIdle: true,
    });
    expect(swarmDone.heldByChildWork).toBeUndefined();
    expect(service.getPaneState('%73')).toMatchObject({
      status: 'done',
      mainStatus: 'done',
      heldByChildWork: false,
      subagentCount: 0,
    });
  });

  it('dismisses single-select questions and clean Claude permissions on keystroke, and evaluates agent-aware interrupt gestures', () => {
    let now = 300_000;
    const markReadByPane = vi.fn();
    const service = new AgentEventService({ notificationStore: { add: vi.fn(), markReadByPane }, now: () => now });

    // Single-select question: passive report ignored, out-of-range digit ignored, valid option digit resumes immediately
    service.ingest({
      agent: 'claude',
      event: 'PreToolUse',
      paneId: '%81',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Pick DB', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] },
    });
    expect(service.handleTerminalInput('%81', '\x1b[I').changed).toBe(false);
    expect(service.handleTerminalInput('%81', '3').changed).toBe(false); // Type something row
    const answered = service.handleTerminalInput('%81', '1');
    expect(answered.changed).toBe(true);
    expect(service.getPaneState('%81')).toMatchObject({ status: 'working', interactivePrompt: '', interactiveKind: '' });
    expect(markReadByPane).toHaveBeenCalledWith('%81');

    // Multi-select question: digit toggles instead of submitting
    service.ingest({
      agent: 'claude',
      event: 'PreToolUse',
      paneId: '%81',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Pick features', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }] },
    });
    expect(service.handleTerminalInput('%81', '1').changed).toBe(false);
    expect(service.getPaneState('%81').status).toBe('permission');

    // Claude permission dialog: first key '1' approves immediately, but arrow key dirties it so later Enter does not assume Yes
    service.ingest({ agent: 'claude', event: 'PermissionRequest', paneId: '%82', tool_name: 'Bash', reason: 'Run tests' });
    expect(service.handleTerminalInput('%82', '\x1b[B').changed).toBe(false);
    expect(service.handleTerminalInput('%82', '\r').changed).toBe(false);
    expect(service.getPaneState('%82').status).toBe('permission');

    service.ingest({ agent: 'claude', event: 'PermissionRequest', paneId: '%83', tool_name: 'Bash', reason: 'Run tests' });
    expect(service.handleTerminalInput('%83', '1').changed).toBe(true);
    expect(service.getPaneState('%83').status).toBe('working');

    // Interrupt intent: codex ignores Ctrl+C; opencode needs double Escape; confirmPendingInterrupt settles to interrupted
    service.ingest({ agent: 'codex', event: 'UserPromptSubmit', paneId: '%84', prompt: 'Refactor' });
    expect(service.handleTerminalInput('%84', '\x03').interruptArmed).toBeUndefined();

    service.ingest({ agent: 'opencode', event: 'UserPromptSubmit', paneId: '%85', prompt: 'Refactor' });
    const esc1 = service.handleTerminalInput('%85', '\x1b');
    expect(esc1.interruptArmed).toBeUndefined();
    now += 400;
    const esc2 = service.handleTerminalInput('%85', '\x1b');
    expect(esc2.interruptArmed).toBe(true);
    now += 600;
    const settled = service.confirmPendingInterrupt('%85', esc2.baselineUpdatedAt);
    expect(settled.changed).toBe(true);
    expect(service.getPaneState('%85')).toMatchObject({ status: 'interrupted', interrupted: true });
  });

  it('persists and restores rich pane states (prompt, lastMessage, subagents, monitoring, openFeedbackTools) across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anymux-agent-events-persist-'));
    const filePath = join(dir, 'agent-states.json');
    try {
      let now = 1_700_000_000_000;
      const svc1 = new AgentEventService({ now: () => now, filePath, persistDebounceMs: 0 });
      svc1.ingest({
        agent: 'claude',
        event: 'UserPromptSubmit',
        paneId: '%12',
        tmuxServerPid: '501',
        serverInstance: '501:1699999000',
        model: 'claude-opus-4-6',
        prompt: 'Keep card data across restarts',
      });
      svc1.ingest({
        agent: 'claude',
        event: 'Stop',
        paneId: '%12',
        tmuxServerPid: '501',
        serverInstance: '501:1699999000',
        last_assistant_message: 'Watcher active',
        background_tasks: [{ id: 'sh-1', type: 'shell', status: 'running', command: 'npm run dev' }],
      });
      svc1.ingest({
        agent: 'antigravity',
        event: 'PreInvocation',
        paneId: '%13',
        tmuxServerPid: '501',
        serverInstance: '501:1699999000',
        conversationId: 'root-13',
        lastUserInput: 'Check deploy',
      });
      svc1.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%13',
        tmuxServerPid: '501',
        serverInstance: '501:1699999000',
        conversationId: 'root-13',
        stepIdx: 2,
        toolCall: { id: 'q-1', name: 'ask_question', args: { questions: [{ question: 'Proceed?' }] } },
      });
      expect(svc1.flush()).toBe(true);

      // Fresh service loads everything back cleanly (Maps & Sets reconstructed)
      const svc2 = new AgentEventService({ now: () => now + 5_000, filePath });
      expect(svc2.getPaneState('%12')).toMatchObject({
        status: 'monitoring',
        mainStatus: 'done',
        heldByChildWork: true,
        workingMode: 'monitoring',
        prompt: 'Keep card data across restarts',
        lastMessage: 'Watcher active',
        model: 'claude-opus-4-6',
        backgroundCommands: ['npm run dev'],
      });
      expect(svc2.getPaneState('%13')).toMatchObject({
        status: 'permission',
        interactiveKind: 'question',
        reason: 'Proceed?',
        prompt: 'Check deploy',
        mainConversationId: 'root-13',
      });

      // Reset for a different tmux server clears persisted entries cleanly
      expect(svc2.resetForServer({ serverPid: '999', startedAtMs: now + 10_000, strict: true })).toBe(2);
      svc2.flush();
      const svc3 = new AgentEventService({ now: () => now + 12_000, filePath });
      expect(svc3.getPaneStates()).toEqual({});

      // Corrupt JSON on disk fails gracefully without throwing
      writeFileSync(filePath, '{not-valid-json', 'utf8');
      const svc4 = new AgentEventService({ now: () => now + 13_000, filePath });
      expect(svc4.getPaneStates()).toEqual({});

      // Legacy persisted agy entry stuck with sleeping swarm worker after terminal agent_stop heals to done on load
      writeFileSync(filePath, JSON.stringify({
        version: 1,
        savedAt: now + 14_000,
        panes: {
          '%46': {
            paneId: '%46',
            agentType: 'antigravity',
            source: 'antigravity',
            origin: 'hook',
            state: 'agent_running',
            status: 'working',
            mainStatus: 'done',
            heldByChildWork: true,
            event: 'agent_stop',
            swarmWaitParked: false,
            subagents: [['worker-1', { state: 'working', updatedAt: now + 10_000 }]],
            updatedAt: now + 14_000,
          },
        },
      }), 'utf8');
      const svc5 = new AgentEventService({ now: () => now + 15_000, filePath });
      expect(svc5.getPaneState('%46')).toMatchObject({
        status: 'done',
        mainStatus: 'done',
        heldByChildWork: false,
        subagentCount: 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips redundant persistence on unchanged sidechain tool bumps, clears decayed exited done, and reuses cached serverInstance', async () => {
    expect(PERSIST_DEBOUNCE_MS).toBe(2_000);
    let now = 5_000_000;
    const svc = new AgentEventService({ now: () => now });
    const scheduleSpy = vi.spyOn(svc._store, 'schedule');

    // Main conversation starts working
    svc.ingest({
      agent: 'antigravity',
      event: 'PreInvocation',
      paneId: '%27',
      conversationId: 'root-27',
      lastUserInput: 'Work',
    });
    expect(scheduleSpy).toHaveBeenCalledTimes(1);

    // First sidechain subagent event adds subagent -> persists
    now += 1_000;
    const sub1 = svc.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%27',
      conversationId: 'child-1',
      parentConversationId: 'root-27',
      toolName: 'read_file',
    });
    expect(sub1.ignored).toBe(true);
    expect(scheduleSpy).toHaveBeenCalledTimes(2);

    // Repeated sidechain tool calls for the same working subagent only bump updatedAt -> NO persist churn
    now += 1_000;
    svc.ingest({
      agent: 'antigravity',
      event: 'PostToolUse',
      paneId: '%27',
      conversationId: 'child-1',
      parentConversationId: 'root-27',
      toolName: 'read_file',
    });
    now += 1_000;
    svc.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%27',
      conversationId: 'child-1',
      parentConversationId: 'root-27',
      toolName: 'grep_search',
    });
    expect(scheduleSpy).toHaveBeenCalledTimes(2);

    // Subagent finishes -> real state transition -> persists
    now += 1_000;
    svc.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%27',
      conversationId: 'child-1',
      parentConversationId: 'root-27',
    });
    expect(scheduleSpy).toHaveBeenCalledTimes(3);

    // Main finishes -> clearDecayedExitedDone ignores unacked/fresh, clears once acked and past DONE_FRESH_MS
    now += 1_000;
    const doneAt = now;
    svc.ingest({
      agent: 'antigravity',
      event: 'Stop',
      paneId: '%27',
      conversationId: 'root-27',
    });
    expect(svc.clearDecayedExitedDone('%27', { ackedAt: doneAt + 500, now: doneAt + 60_000 })).toBe(false);
    expect(svc.clearDecayedExitedDone('%27', { ackedAt: doneAt - 1, now: doneAt + 40 * 60_000 })).toBe(false);
    expect(svc.clearDecayedExitedDone('%27', { ackedAt: doneAt + 500, now: doneAt + 40 * 60_000 })).toBe(true);
    expect(svc.getPaneState('%27')).toBeNull();

    // createTmuxEventValidator reuses StatusMonitor cached serverInstance without spawning tmux
    const getServerInstance = vi.fn(async () => '64933:1700000000');
    const validator = createTmuxEventValidator({
      getTmux: () => ({ getServerInstance }),
      getCachedServerInstance: () => '64933:1700000000',
    });
    const ok = await validator.validate({ tmuxServerPid: '64933' });
    expect(ok).toEqual({ ignore: false, patch: { serverInstance: '64933:1700000000' } });
    expect(getServerInstance).not.toHaveBeenCalled();

    // PID mismatch still verifies against live tmux
    const mismatch = await validator.validate({ tmuxServerPid: '99999' });
    expect(mismatch).toEqual({ ignore: true, reason: 'tmux_server_mismatch' });
    expect(getServerInstance).toHaveBeenCalledTimes(1);
  });

  it('debounces Antigravity PreToolUse(ask_permission) for 350ms to prevent [AUTO] flashes while delivering ask_question immediately', () => {
    vi.useFakeTimers();
    try {
      let now = 6_000_000;
      const store = makeStore();
      const service = new AgentEventService({ notificationStore: store, now: () => now });
      const deferred = [];
      service.onDeferredEvent((payload) => deferred.push(payload));

      // 1. Auto-approved within 350ms via PostToolUse -> zero notifications, restores working
      service.ingest({ agent: 'antigravity', event: 'PreInvocation', paneId: '%91', conversationId: 'conv-auto', lastUserInput: 'Run tests' });
      const permFast = service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%91',
        conversationId: 'conv-auto',
        stepIdx: 1,
        toolCall: { id: 'p-1', name: 'ask_permission', args: { command: 'npm test' } },
      });
      expect(permFast.debounced).toBe(true);
      expect(permFast.notification).toBeNull();
      expect(store.notifications).toHaveLength(0);
      expect(service.getPaneState('%91').pendingApprovalDebounce).toBe(true);

      now += 100;
      vi.advanceTimersByTime(100);
      service.ingest({
        agent: 'antigravity',
        event: 'PostToolUse',
        paneId: '%91',
        conversationId: 'conv-auto',
        stepIdx: 1,
        toolCall: { id: 'p-1', name: 'ask_permission' },
      });
      now += 500;
      vi.advanceTimersByTime(500);
      expect(store.notifications).toHaveLength(0);
      expect(deferred).toHaveLength(0);
      expect(service.getPaneState('%91')).toMatchObject({ status: 'working', pendingApprovalDebounce: false });

      // 2. Cancelled within 350ms by explicit agent_running -> cancels notification & restores working
      service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%91',
        conversationId: 'conv-auto',
        stepIdx: 2,
        toolCall: { id: 'p-2', name: 'ask_permission', args: { command: 'git status' } },
      });
      now += 120;
      vi.advanceTimersByTime(120);
      service.ingest({ agent: 'antigravity', event: 'agent_running', paneId: '%91', conversationId: 'conv-auto' });
      now += 500;
      vi.advanceTimersByTime(500);
      expect(store.notifications).toHaveLength(0);
      expect(service.getPaneState('%91')).toMatchObject({ status: 'working', pendingApprovalDebounce: false });

      // 3. Real manual permission wait (>350ms) -> commits notification and emits deferred event
      service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%91',
        conversationId: 'conv-auto',
        stepIdx: 3,
        toolCall: { id: 'p-3', name: 'ask_permission', args: { command: 'rm -rf build' } },
      });
      expect(store.notifications).toHaveLength(0);
      now += 350;
      vi.advanceTimersByTime(350);
      expect(store.notifications).toHaveLength(1);
      expect(store.notifications[0]).toMatchObject({ state: 'waiting_attention', paneId: '%91', reason: 'rm -rf build' });
      expect(deferred).toHaveLength(1);
      expect(service.getPaneState('%91')).toMatchObject({
        status: 'permission',
        interactiveKind: 'approval',
        pendingApprovalDebounce: false,
      });

      // 4. ask_question is NEVER debounced and fires immediately
      const askNow = service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%92',
        conversationId: 'conv-ask',
        stepIdx: 1,
        toolCall: { id: 'q-1', name: 'ask_question', args: { questions: [{ question: 'Pick strategy?' }] } },
      });
      expect(askNow.debounced).toBeUndefined();
      expect(askNow.notification).not.toBeNull();
      expect(store.notifications).toHaveLength(2);
      expect(service.getPaneState('%92')).toMatchObject({
        status: 'permission',
        interactiveKind: 'question',
        pendingApprovalDebounce: false,
      });
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles Antigravity silent tui_conversation switches (/resume, /clear) cleanly', () => {
    let now = 7_000_000;
    const store = makeStore();
    const service = new AgentEventService({ notificationStore: store, now: () => now });
    const oldUuid = '11111111-2222-3333-4444-555555555555';
    const newUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    service.ingest({
      agent: 'antigravity',
      event: 'PreInvocation',
      paneId: '%95',
      conversationId: oldUuid,
      lastUserInput: 'Previous task prompt',
    });
    service.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%95',
      conversationId: 'sub-worker-1',
      parentConversationId: oldUuid,
      toolCall: { name: 'read_file' },
    });
    service.ingest({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%95',
      conversationId: oldUuid,
      toolCall: { id: 'q-old', name: 'ask_question', args: { questions: [{ question: 'Old question?' }] } },
    });
    expect(service.getPaneState('%95')).toMatchObject({
      sessionId: oldUuid,
      status: 'permission',
      subagentCount: 1,
      prompt: 'Previous task prompt',
    });

    // Same UUID or non-idle or invalid UUID are ignored
    expect(service.ingest({ agent: 'antigravity', event: 'tui_conversation', paneId: '%95', conversation_id: oldUuid, agent_state: 'idle' }).ignored).toBe(true);
    expect(service.ingest({ agent: 'antigravity', event: 'tui_conversation', paneId: '%95', conversation_id: newUuid, agent_state: 'working' }).ignored).toBe(true);
    expect(service.ingest({ agent: 'antigravity', event: 'tui_conversation', paneId: '%95', conversation_id: 'invalid-id', agent_state: 'idle' }).ignored).toBe(true);
    expect(service.getPaneState('%95').sessionId).toBe(oldUuid);

    // New valid UUID on idle switches sessionId, clears subagents/openFeedbackTools/prompt, and settles to clean idle boundary
    now += 1000;
    const switched = service.ingest({
      agent: 'antigravity',
      event: 'tui_conversation',
      paneId: '%95',
      conversation_id: newUuid,
      agent_state: 'idle',
    });
    expect(switched.ignored).toBeFalsy();
    expect(switched.notification).toBeNull();
    expect(service.getPaneState('%95')).toMatchObject({
      sessionId: newUuid,
      mainConversationId: newUuid,
      status: 'idle',
      state: 'session_started',
      sessionBoundary: true,
      subagentCount: 0,
      subagents: [],
      prompt: '',
      interactivePrompt: '',
      interactiveKind: '',
      lastMessage: '',
    });
  });

  it('closes Claude PostCompact (manual vs auto) and MCP Elicitation/ElicitationResult stateBeforeWait loops', () => {
    let now = 8_000_000;
    const markReadByPane = vi.fn();
    const store = { ...makeStore(), markReadByPane };
    const service = new AgentEventService({ notificationStore: store, now: () => now });

    // 1. Auto PostCompact is ignored mid-turn; manual PostCompact settles to done (and folds surviving subagents)
    service.ingest({ agent: 'claude', event: 'UserPromptSubmit', paneId: '%96', prompt: 'Refactor core' });
    const autoCompact = service.ingest({ agent: 'claude', event: 'PostCompact', trigger: 'auto', paneId: '%96' });
    expect(autoCompact.ignored).toBe(true);
    expect(service.getPaneState('%96').status).toBe('working');

    service.ingest({ agent: 'claude', event: 'SubagentStart', paneId: '%96', agent_id: 'sub-c1', agent_name: 'reviewer', description: 'Check diff' });
    const manualWithChild = service.ingest({ agent: 'claude', event: 'PostCompact', trigger: 'manual', paneId: '%96' });
    expect(manualWithChild.ignored).toBeFalsy();
    expect(manualWithChild.notification).toBeNull();
    expect(service.getPaneState('%96')).toMatchObject({
      status: 'working',
      mainStatus: 'done',
      heldByChildWork: true,
      subagentCount: 1,
    });
    expect(service.getPaneState('%96').subagents[0]).toMatchObject({
      id: 'sub-c1',
      name: 'reviewer',
      label: 'Check diff',
      status: 'working',
      startedAt: now,
    });

    // Manual PostCompact with no children settles cleanly to agent_stopped / done without completion toast
    service.ingest({ agent: 'claude', event: 'SubagentStop', paneId: '%96', agent_id: 'sub-c1' });
    service.ingest({ agent: 'claude', event: 'UserPromptSubmit', paneId: '%96', prompt: '/compact' });
    const manualDone = service.ingest({ agent: 'claude', event: 'PostCompact', trigger: 'manual', paneId: '%96' });
    expect(manualDone.event.state).toBe('agent_stopped');
    expect(manualDone.notification).toBeNull();
    expect(service.getPaneState('%96')).toMatchObject({
      status: 'done',
      state: 'agent_stopped',
      mainStatus: 'done',
      heldByChildWork: false,
      sessionBoundary: true,
    });

    // 2. MCP Elicitation during an idle/done turn restores exact stateBeforeWait on ElicitationResult
    service.ingest({
      agent: 'claude',
      event: 'Stop',
      paneId: '%97',
      last_assistant_message: 'Ready for review',
    });
    expect(service.getPaneState('%97')).toMatchObject({ status: 'done', lastMessage: 'Ready for review' });

    now += 1000;
    const elicit = service.ingest({
      agent: 'claude',
      event: 'Elicitation',
      paneId: '%97',
      message: 'Provide staging token',
    });
    expect(elicit.event.state).toBe('waiting_attention');
    expect(elicit.event.interactiveKind).toBe('question');
    expect(elicit.notification).not.toBeNull();
    expect(service.getPaneState('%97')).toMatchObject({
      status: 'permission',
      interactiveKind: 'question',
      reason: 'Provide staging token',
      stateStartedAt: now,
    });

    const noticeCountBeforeResult = store.notifications.length;
    now += 1000;
    const elicitDone = service.ingest({
      agent: 'claude',
      event: 'ElicitationResult',
      paneId: '%97',
    });
    expect(elicitDone.event.state).toBe('agent_stopped');
    expect(elicitDone.notification).toBeNull();
    expect(store.notifications).toHaveLength(noticeCountBeforeResult);
    expect(markReadByPane).toHaveBeenCalledWith('%97');
    expect(service.getPaneState('%97')).toMatchObject({
      status: 'done',
      state: 'agent_stopped',
      lastMessage: 'Ready for review',
      interactiveKind: '',
      interactivePrompt: '',
      stateStartedAt: now,
    });

    // 3. Elicitation on a fresh pane (no prior state) defaults ElicitationResult restore to agent_running / working
    service.ingest({ agent: 'claude', event: 'Elicitation', paneId: '%98', message: 'Select workspace' });
    expect(service.getPaneState('%98')).toMatchObject({ status: 'permission', interactiveKind: 'question' });
    const freshRestore = service.ingest({ agent: 'claude', event: 'ElicitationResult', paneId: '%98' });
    expect(freshRestore.event.state).toBe('agent_running');
    expect(service.getPaneState('%98')).toMatchObject({ status: 'working', state: 'agent_running', interactiveKind: '' });
  });

  it('resolves Antigravity child name/role/task from brain metadata, tracks live toolDetail, and clears stale toolDetail on tool switch', () => {
    const brainDir = mkdtempSync(join(tmpdir(), 'anymux-ag-meta-'));
    const rootUuid = '1796007f-0445-4ef3-8c34-bcf28d92cc38';
    const childUuid = 'dfec22e6-1866-44d6-b39e-a76cc8ec5297';
    try {
      const sysGen = join(brainDir, rootUuid, '.system_generated');
      mkdirSync(join(sysGen, 'subagents'), { recursive: true });
      mkdirSync(join(sysGen, 'swarm'), { recursive: true });
      writeFileSync(join(sysGen, 'subagents', `${childUuid}.json`), JSON.stringify({
        conversationId: childUuid,
        subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (layout-fixer)' },
      }), 'utf8');
      writeFileSync(join(sysGen, 'swarm', 'members.json'), JSON.stringify({
        members: { 'layout-fixer': { conversation_id: childUuid, role: 'worker' } },
      }), 'utf8');
      writeFileSync(join(sysGen, 'swarm', 'plan.json'), JSON.stringify({
        tasks: { 'layout-fixer': 'Fix sidebar alignment and spacing' },
      }), 'utf8');

      let now = 9_000_000;
      const service = createAgentEventService({ antigravityBrainDir: brainDir, now: () => now });
      service.ingest({
        agent: 'antigravity',
        event: 'PreInvocation',
        paneId: '%40',
        conversationId: rootUuid,
        lastUserInput: 'Fix layout',
      });

      // Child PreToolUse(edit_file) resolves name/role/task from disk and formats toolDetail
      now += 1_000;
      service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%40',
        conversationId: childUuid,
        parentConversationId: rootUuid,
        toolCall: { name: 'edit_file', args: { Path: '/repo/plugins/ui/workbench.css' } },
      });
      expect(service.getPaneState('%40').subagents[0]).toMatchObject({
        id: childUuid,
        name: 'layout-fixer',
        role: 'worker',
        task: 'Fix sidebar alignment and spacing',
        toolName: 'edit_file',
        toolDetail: '编辑 workbench.css',
      });

      // Child PreInvocation without toolName keeps existing toolDetail
      now += 1_000;
      service.ingest({
        agent: 'antigravity',
        event: 'PreInvocation',
        paneId: '%40',
        conversationId: childUuid,
        parentConversationId: rootUuid,
      });
      expect(service.getPaneState('%40').subagents[0]).toMatchObject({
        name: 'layout-fixer',
        toolName: 'edit_file',
        toolDetail: '编辑 workbench.css',
      });

      // Switching to run_command with toolSummary replaces toolDetail
      now += 1_000;
      service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%40',
        conversationId: childUuid,
        parentConversationId: rootUuid,
        toolCall: { name: 'run_command', args: { toolSummary: '构建并验证 UI', CommandLine: 'pnpm build' } },
      });
      expect(service.getPaneState('%40').subagents[0]).toMatchObject({
        toolName: 'run_command',
        toolDetail: '构建并验证 UI',
      });

      // Switching to a tool with empty toolDetail clears the stale toolDetail immediately
      now += 1_000;
      service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%40',
        conversationId: childUuid,
        parentConversationId: rootUuid,
        toolCall: { name: 'read_board', args: {} },
      });
      const afterSwitch = service.getPaneState('%40').subagents[0];
      expect(afterSwitch.toolName).toBe('read_board');
      expect(afterSwitch.toolDetail).toBeUndefined();
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it('registers spawnedSubagent metadata from PostToolUse without disk reads, backfills existing children, and records task/toolDetail on SubagentStart', () => {
    const emptyBrainDir = mkdtempSync(join(tmpdir(), 'anymux-ag-empty-brain-'));
    const rootUuid = '11111111-2222-3333-4444-555555555555';
    const child1Uuid = 'aaaaaaaa-1111-2222-3333-444444444444';
    const child2Uuid = 'bbbbbbbb-1111-2222-3333-444444444444';
    try {
      let now = 9_500_000;
      const service = new AgentEventService({ antigravityBrainDir: emptyBrainDir, now: () => now });
      service.ingest({
        agent: 'antigravity',
        event: 'PreInvocation',
        paneId: '%41',
        conversationId: rootUuid,
        lastUserInput: 'Coordinate workers',
      });

      // Case 1: Parent PostToolUse(swarm add) arrives BEFORE child hook -> child immediately gets name/role/task
      service.ingest({
        agent: 'antigravity',
        event: 'PostToolUse',
        paneId: '%41',
        conversationId: rootUuid,
        toolCall: {
          name: 'swarm',
          args: { action: 'add', name: 'subagent-display', brief: 'Upgrade Live Strip subagent rows' },
        },
        tool_response: { conversation_id: child1Uuid },
      });
      now += 500;
      service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%41',
        conversationId: child1Uuid,
        parentConversationId: rootUuid,
        toolCall: { name: 'read_file', args: { Path: '/repo/plugins/workbench/client/stage-view.js' } },
      });
      expect(service.getPaneState('%41').subagents.find((s) => s.id === child1Uuid)).toMatchObject({
        id: child1Uuid,
        name: 'subagent-display',
        role: 'worker',
        task: 'Upgrade Live Strip subagent rows',
        toolName: 'read_file',
        toolDetail: '读取 stage-view.js',
      });

      // Case 2: Child hook arrives BEFORE parent PostToolUse(invoke_subagent) -> parent PostToolUse backfills live subagent
      now += 500;
      service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%41',
        conversationId: child2Uuid,
        parentConversationId: rootUuid,
        toolCall: { name: 'grep_search', args: { Query: 'formatChildRows' } },
      });
      expect(service.getPaneState('%41').subagents.find((s) => s.id === child2Uuid)).toMatchObject({
        id: child2Uuid,
        toolDetail: '检索 formatChildRows',
      });
      expect(service.getPaneState('%41').subagents.find((s) => s.id === child2Uuid).name).toBeUndefined();

      now += 500;
      service.ingest({
        agent: 'antigravity',
        event: 'PostToolUse',
        paneId: '%41',
        conversationId: rootUuid,
        toolCall: {
          name: 'invoke_subagent',
          args: { Role: 'Code Auditor', Prompt: 'Check persistence compatibility' },
        },
        toolResponse: { conversationId: child2Uuid },
      });
      expect(service.getPaneState('%41').subagents.find((s) => s.id === child2Uuid)).toMatchObject({
        id: child2Uuid,
        name: 'Code Auditor',
        role: 'Code Auditor',
        task: 'Check persistence compatibility',
        toolDetail: '检索 formatChildRows',
      });

      // Case 3: SubagentStart records task and toolDetail directly
      service.ingest({
        agent: 'claude',
        event: 'SubagentStart',
        paneId: '%42',
        agent_id: 'sub-claude-1',
        agent_name: 'tester',
        task: 'Run regression suite',
        tool_name: 'Bash',
        tool_input: { description: 'Unit test execution' },
      });
      expect(service.getPaneState('%42').subagents[0]).toMatchObject({
        id: 'sub-claude-1',
        name: 'tester',
        task: 'Run regression suite',
        toolName: 'Bash',
        toolDetail: 'Unit test execution',
      });

      // Case 4: Error PostToolUse payloads (raw.error, toolCall.isError, tool_response.isError / JSON string) must NOT register metadata
      const errChild1 = 'cccccccc-1111-2222-3333-444444444444';
      const errChild2 = 'dddddddd-1111-2222-3333-444444444444';
      const errChild3 = 'eeeeeeee-1111-2222-3333-444444444444';
      service.ingest({
        agent: 'antigravity',
        event: 'PostToolUse',
        paneId: '%41',
        conversationId: rootUuid,
        error: 'quota exceeded',
        toolCall: { name: 'swarm', args: { action: 'add', name: 'err-worker-1', brief: 'Fail 1' } },
        tool_response: { conversation_id: errChild1 },
      });
      service.ingest({
        agent: 'antigravity',
        event: 'PostToolUse',
        paneId: '%41',
        conversationId: rootUuid,
        toolCall: { name: 'swarm', isError: true, args: { action: 'add', name: 'err-worker-2', brief: 'Fail 2' } },
        tool_response: { conversation_id: errChild2 },
      });
      service.ingest({
        agent: 'antigravity',
        event: 'PostToolUse',
        paneId: '%41',
        conversationId: rootUuid,
        toolCall: { name: 'swarm', args: { action: 'add', name: 'err-worker-3', brief: 'Fail 3' } },
        tool_response: JSON.stringify({ is_error: true, conversation_id: errChild3 }),
      });
      expect(service._paneStates.get('%41').subagentMetaById.has(errChild1)).toBe(false);
      expect(service._paneStates.get('%41').subagentMetaById.has(errChild2)).toBe(false);
      expect(service._paneStates.get('%41').subagentMetaById.has(errChild3)).toBe(false);

      // Case 5: subagentMetaById is bounded to 64 entries per pane
      for (let i = 0; i < 70; i += 1) {
        service.ingest({
          agent: 'antigravity',
          event: 'PostToolUse',
          paneId: '%41',
          conversationId: rootUuid,
          toolCall: { name: 'swarm', args: { action: 'add', name: `worker-${i}`, brief: `Task ${i}` } },
          tool_response: { conversation_id: `child-cap-${i}` },
        });
      }
      expect(service._paneStates.get('%41').subagentMetaById.size).toBe(64);
    } finally {
      rmSync(emptyBrainDir, { recursive: true, force: true });
    }
  });

  it('persists subagent name/role/label/task/toolName/toolDetail and restores legacy 3-tuple format with Antigravity metadata backfill', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anymux-subagent-persist-'));
    const brainDir = join(dir, 'brain');
    const filePath = join(dir, 'agent-states.json');
    const rootUuid = '1796007f-0445-4ef3-8c34-bcf28d92cc38';
    const childUuid = 'dfec22e6-1866-44d6-b39e-a76cc8ec5297';
    try {
      const sysGen = join(brainDir, rootUuid, '.system_generated');
      mkdirSync(join(sysGen, 'swarm'), { recursive: true });
      writeFileSync(join(sysGen, 'swarm', 'members.json'), JSON.stringify({
        members: { 'layout-fixer': { conversation_id: childUuid, role: 'worker' } },
      }), 'utf8');
      writeFileSync(join(sysGen, 'swarm', 'plan.json'), JSON.stringify({
        tasks: { 'layout-fixer': 'Align stage card borders' },
      }), 'utf8');

      const now = 1_750_000_000_000;
      const svc1 = new AgentEventService({ now: () => now, filePath, persistDebounceMs: 0, antigravityBrainDir: brainDir });
      svc1.ingest({
        agent: 'antigravity',
        event: 'PreInvocation',
        paneId: '%60',
        conversationId: rootUuid,
        lastUserInput: 'Fix stage cards',
      });
      svc1.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%60',
        conversationId: childUuid,
        parentConversationId: rootUuid,
        subagentLabel: 'CSS pass',
        toolCall: { name: 'edit_file', args: { Path: '/repo/stage.css' } },
      });
      expect(svc1.flush()).toBe(true);

      // Reload rich format with an empty brainDir -> all fields restored directly from agent-states.json
      const emptyBrain = join(dir, 'empty-brain');
      const svc2 = new AgentEventService({ now: () => now + 2_000, filePath, antigravityBrainDir: emptyBrain });
      expect(svc2.getPaneState('%60').subagents[0]).toMatchObject({
        id: childUuid,
        name: 'layout-fixer',
        role: 'worker',
        label: 'CSS pass',
        task: 'Align stage card borders',
        toolName: 'edit_file',
        toolDetail: '编辑 stage.css',
      });

      // Legacy 3-tuple format [id, state, agentType] restores and backfills Antigravity metadata when mainConversationId exists
      writeFileSync(filePath, JSON.stringify({
        version: 1,
        savedAt: now + 3_000,
        panes: {
          '%61': {
            paneId: '%61',
            agentType: 'antigravity',
            source: 'antigravity',
            origin: 'hook',
            state: 'agent_running',
            status: 'working',
            mainStatus: 'working',
            event: 'PreToolUse',
            mainConversationId: rootUuid,
            subagents: [[childUuid, 'working', 'antigravity']],
            updatedAt: now + 3_000,
          },
        },
      }), 'utf8');

      const svc3 = new AgentEventService({ now: () => now + 4_000, filePath, antigravityBrainDir: brainDir });
      expect(svc3.getPaneState('%61')).toMatchObject({
        status: 'working',
        subagentCount: 1,
      });
      expect(svc3.getPaneState('%61').subagents[0]).toMatchObject({
        id: childUuid,
        state: 'working',
        agentType: 'antigravity',
        name: 'layout-fixer',
        role: 'worker',
        task: 'Align stage card borders',
      });

      // Legacy 3-tuple record when mainConversationId is absent falls back to UUID sessionId for metadata enrichment
      writeFileSync(filePath, JSON.stringify({
        version: 1,
        savedAt: now + 5_000,
        panes: {
          '%62': {
            paneId: '%62',
            agentType: 'antigravity',
            source: 'antigravity',
            origin: 'hook',
            state: 'agent_running',
            status: 'working',
            mainStatus: 'working',
            event: 'PreToolUse',
            sessionId: rootUuid,
            subagents: [[childUuid, 'working', 'antigravity']],
            updatedAt: now + 5_000,
          },
        },
      }), 'utf8');

      const svc4 = new AgentEventService({ now: () => now + 6_000, filePath, antigravityBrainDir: brainDir });
      expect(svc4.getPaneState('%62')).toMatchObject({
        status: 'working',
        subagentCount: 1,
      });
      expect(svc4.getPaneState('%62').subagents[0]).toMatchObject({
        id: childUuid,
        state: 'working',
        agentType: 'antigravity',
        name: 'layout-fixer',
        role: 'worker',
        task: 'Align stage card borders',
      });

      // Live sidechain PreToolUse resolves metadata via knownMainConversationId even when prevPane.mainConversationId is unset
      svc4.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%62',
        conversationId: childUuid,
        knownMainConversationId: rootUuid,
        toolCall: { name: 'edit_file', args: { Path: '/repo/workbench.css' } },
      });
      expect(svc4.getPaneState('%62').subagents[0]).toMatchObject({
        id: childUuid,
        name: 'layout-fixer',
        role: 'worker',
        task: 'Align stage card borders',
        toolName: 'edit_file',
        toolDetail: '编辑 workbench.css',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
