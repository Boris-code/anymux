import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { apply } from '../../plugins/control-terminal/index.js';
import { AgentEventService } from '../../lib/agent-events.js';

function setup(extraCtx = {}) {
  const app = express(), cleanups = [], capabilities = new Map();
  const calls = [], sockets = new Map(), emitted = [];
  const ctx = {
    launch: { configDir: '/unused-control-test' },
    tmux: { run: async args => { calls.push(args); return ''; } },
    workspace: { getWorkspace: async () => ({ instanceId: '1:2', complete: true, sessions: [] }) },
    http: { websocket: (path, handler) => sockets.set(path, handler), mount: (prefix, router) => app.use(prefix, express.json(), router) },
    node: { setCapability: (name, probe) => { capabilities.set(name, probe); return () => capabilities.delete(name); } },
    emit: (event, payload) => emitted.push({ event, payload }),
    effect: effect => { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); },
    inject: (names, callback) => { if (names.every(name => ctx[name])) callback(ctx); },
    provide: (name, service) => { ctx[name] = service; },
    ...extraCtx,
  };
  apply(ctx);
  return { app, calls, ctx, sockets, capabilities, emitted, dispose: () => cleanups.reverse().forEach(fn => fn()) };
}
describe('control terminal plugin HTTP boundary', () => {
  it('advertises native snapshot unavailability and never creates anything on a cross-origin write or unsupported target', async () => {
    const { app, capabilities, calls, dispose } = setup();
    try {
      const capability = await request(app).get('/api/workbench/capability').expect(200);
      expect(capability.body.data).toMatchObject({ available: false, protocol: 1, reason: 'native_snapshot_required' });
      const blocked = await request(app).post('/api/workbench/panes').set('Origin', 'https://other.example').send({}).expect(403);
      expect(blocked.body.error.code).toBe('FORBIDDEN_ORIGIN');
      await request(app).post('/api/workbench/panes').send({ instanceId: '1:2', sessionId: '$1', requestId: 'request-1234', cols: 80, rows: 24 }).expect(409);
      expect(calls.every(call => call[0] === 'display-message')).toBe(true);
      expect(capabilities.has('controlTerminal')).toBe(true);
    } finally { dispose(); }
    expect(capabilities.has('controlTerminal')).toBe(false);
  });
  it('lists an empty but complete workspace without synthesizing sessions', async () => {
    const { app, calls, dispose } = setup();
    try {
      const response = await request(app).get('/api/workbench/panes').expect(200);
      expect(response.body.data).toEqual({ instanceId: '1:2', complete: true, panes: [] });
      expect(calls).toEqual([]);
    } finally { dispose(); }
  });
  it('gates window creation and disposes control pool on plugin removal', async () => {
    const { app, ctx, sockets, capabilities, dispose } = setup();
    const rawDispose = vi.spyOn(ctx.controlTerminals.pool, 'dispose');
    try {
      expect([...sockets.keys()]).toEqual(['/ws/pane-stream/*', '/ws/window-stream/*']);
      const winCap = await request(app).get('/api/workbench/window-capability').expect(200);
      expect(winCap.body.data).toMatchObject({ available: false, protocol: 1, binary: true });
      expect(capabilities.has('windowStream')).toBe(true);
      await request(app).post('/api/workbench/windows').set('Origin', 'https://other.example').send({}).expect(403);
      await request(app).post('/api/workbench/windows').send({ instanceId: '1:2', sessionId: '$1', requestId: 'request-5678', cols: 80, rows: 24 }).expect(409);
    } finally { dispose(); }
    expect(capabilities.size).toBe(0);
    expect(rawDispose).toHaveBeenCalledOnce();
  });

  it('debounces transient OSC 7501 auth notifications and only notifies when auth persists past 1.5s', async () => {
    vi.useFakeTimers();
    const now = () => Date.now();
    const added = [];
    const markReadByPane = vi.fn();
    const agentEvents = new AgentEventService({
      notificationStore: { add: (n) => { added.push(n); return n; }, markReadByPane },
      now,
    });
    const { ctx, dispose } = setup({ agentEvents });
    try {
      // Transient startup auth followed by idle 200ms later -> 0 persistent notifications
      ctx.controlTerminals.pool._emitProgramStatus({
        source: 'osc7501',
        origin: 'terminal',
        agent: 'antigravity',
        event: 'waiting_attention',
        state: 'waiting_attention',
        blockKind: 'auth',
        reason: 'Sign in required',
        paneId: '%51',
      });
      expect(added).toHaveLength(0);
      expect(agentEvents.getPaneState('%51')).toMatchObject({ status: 'permission', blockKind: 'auth', lastMessage: '' });

      vi.advanceTimersByTime(200);
      ctx.controlTerminals.pool._emitProgramStatus({
        source: 'osc7501',
        origin: 'terminal',
        agent: 'antigravity',
        event: 'session_start',
        state: 'session_started',
        paneId: '%51',
      });
      expect(agentEvents.getPaneState('%51')).toMatchObject({ status: 'idle', blockKind: '', reason: '', lastMessage: '' });

      vi.advanceTimersByTime(2_000);
      expect(added).toHaveLength(0);

      // Persistent unauthenticated auth (> 1.5s, even with heartbeat re-emission) -> 1 persistent notification
      ctx.controlTerminals.pool._emitProgramStatus({
        source: 'osc7501',
        origin: 'terminal',
        agent: 'antigravity',
        event: 'waiting_attention',
        state: 'waiting_attention',
        blockKind: 'auth',
        reason: 'Sign in required',
        paneId: '%52',
      });
      vi.advanceTimersByTime(500);
      ctx.controlTerminals.pool._emitProgramStatus({
        source: 'osc7501',
        origin: 'terminal',
        agent: 'antigravity',
        event: 'waiting_attention',
        state: 'waiting_attention',
        blockKind: 'auth',
        reason: 'Sign in required',
        paneId: '%52',
      });
      expect(added).toHaveLength(0);

      vi.advanceTimersByTime(1_100);
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ paneId: '%52', state: 'waiting_attention', reason: 'Sign in required' });
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it('wires pane keystrokes to fast waiting dismissal and double-Escape interrupt settlement', () => {
    vi.useFakeTimers();
    const agentEvents = new AgentEventService({ now: () => Date.now() });
    const { ctx, emitted, dispose } = setup({ agentEvents });
    try {
      agentEvents.ingest({
        agent: 'claude',
        event: 'PreToolUse',
        paneId: '%61',
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: 'Ship?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
      });
      ctx.controlTerminals.pool._emitPaneInput('%61', Buffer.from('1', 'utf8'));
      expect(agentEvents.getPaneState('%61').status).toBe('working');
      expect(emitted.some((e) => e.event === 'status/agent-state' && e.payload.paneId === '%61' && e.payload.status === 'working')).toBe(true);

      // opencode double Escape settles to interrupted after 500ms settle window
      agentEvents.ingest({ agent: 'opencode', event: 'UserPromptSubmit', paneId: '%62', prompt: 'Build' });
      ctx.controlTerminals.pool._emitPaneInput('%62', Buffer.from('\x1b', 'utf8'));
      vi.advanceTimersByTime(300);
      expect(agentEvents.getPaneState('%62').status).toBe('working');
      ctx.controlTerminals.pool._emitPaneInput('%62', Buffer.from('\x1b', 'utf8'));
      vi.advanceTimersByTime(550);
      expect(agentEvents.getPaneState('%62')).toMatchObject({ status: 'interrupted', interrupted: true });
      expect(emitted.some((e) => e.event === 'status/agent-state' && e.payload.paneId === '%62' && e.payload.status === 'interrupted')).toBe(true);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });
});
