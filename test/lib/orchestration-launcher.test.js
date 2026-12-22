import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { OrchestrationService } from '../../lib/orchestration/service.js';
import { WorkerOrchestrator, buildAgentLaunchCommand } from '../../lib/orchestration/launcher.js';
import { ErrorCode } from '../../lib/servers/errors.js';
import { apply as applyOrchestrationPlugin, createOrchestrationRouter } from '../../plugins/orchestration/index.js';

const svcs = [];
afterEach(() => {
  for (const s of svcs.splice(0)) s.close();
});

function makeMockTmux() {
  let paneSeq = 20;
  let winSeq = 50;
  let sessSeq = 90;
  const calls = [];
  const tmux = {
    calls,
    async run(args) {
      calls.push(args);
      if (args[0] === 'new-session') {
        const sessId = `$${sessSeq += 1}`;
        const winId = `@${winSeq += 1}`;
        const paneId = `%${paneSeq += 1}`;
        return `${sessId}|${winId}|${paneId}\n`;
      }
      if (args[0] === 'new-window') {
        const winId = `@${winSeq += 1}`;
        const paneId = `%${paneSeq += 1}`;
        return `${winId}|${paneId}\n`;
      }
      if (args[0] === 'split-window') {
        return `%${paneSeq += 1}\n`;
      }
      if (args[0] === 'display-message') {
        return '/repo\n';
      }
      return '';
    },
    setPaneLabel: vi.fn(async () => {}),
    sendKeys: vi.fn(async (paneId, cmd) => { calls.push(['send-keys', paneId, cmd]); }),
    joinPane: vi.fn(async (src, dst, opts) => { calls.push(['join-pane', src, dst, opts]); }),
    breakPane: vi.fn(async (paneId, opts) => {
      const winId = `@${winSeq += 1}`;
      calls.push(['break-pane', paneId, winId, opts]);
      return { windowId: winId, paneId };
    }),
    capturePane: vi.fn(async () => 'line1\nline2\nREADY>\n'),
    killPane: vi.fn(async (paneId) => { calls.push(['kill-pane', paneId]); }),
    renameWindowById: vi.fn(async () => {}),
    getPaneAddress: vi.fn(async (paneId) => ({ paneId, sessionId: '$1', windowId: '@1' })),
  };
  return tmux;
}

describe('WorkerOrchestrator & HTTP Worker API', () => {
  it('builds safe agent launch commands and rejects invalid model identifiers', () => {
    expect(buildAgentLaunchCommand({
      agentType: 'codex',
      model: 'gpt-5.3-codex',
      env: { ANYMUX_DISPATCH_ID: 'disp_1' },
    })).toBe("ANYMUX_DISPATCH_ID='disp_1' codex --model gpt-5.3-codex");

    expect(buildAgentLaunchCommand({ agentType: 'shell', env: { ANYMUX_DISPATCH_ID: 'd1' } }))
      .toBe("export ANYMUX_DISPATCH_ID='d1'");

    expect(() => buildAgentLaunchCommand({ agentType: 'codex', model: 'bad;rm -rf' })).toThrow(/Invalid model/i);
  });

  it('starts background workers, supports multi-open right stack & bottom row join/break, approve, checkpoint, stop, and waitForPane', async () => {
    const svc = new OrchestrationService({ dbPath: ':memory:' });
    svcs.push(svc);
    const tmux = makeMockTmux();
    const tree = {
      sessions: [{
        id: '$1',
        name: 'work',
        windows: [{
          id: '@1',
          name: 'dev',
          panes: [{ id: '%10', cwd: '/repo', geometry: { x: 0, y: 0, width: 160, height: 48 } }],
        }],
      }],
    };
    const workspace = {
      invalidate: vi.fn(),
      getWorkspace: async () => tree,
    };
    let mockPaneState = { status: 'working', state: 'agent_running' };
    const awakeLease = {
      keys: new Set(),
      acquire: vi.fn((k) => awakeLease.keys.add(k)),
      release: vi.fn((k) => awakeLease.keys.delete(k)),
      status: () => ({ active: awakeLease.keys.size > 0, holdingKeys: [...awakeLease.keys], supported: true, pid: 123 }),
    };

    const events = [];
    const launcher = new WorkerOrchestrator({
      service: svc,
      tmux,
      workspace,
      getPaneState: () => mockPaneState,
      awakeLease,
      onEvent: (ev) => events.push(ev),
    });

    const w1 = await launcher.startWorker({
      parentPaneId: '%10',
      name: 'ui-review',
      agentType: 'codex',
      prompt: 'Audit CSS clipping',
      placeMode: 'background',
    });
    expect(w1.dispatch.place_mode).toBe('background');
    expect(w1.initialMessage.to_addr).toBe(`pane:${w1.dispatch.pane_id}`);
    expect(awakeLease.acquire).toHaveBeenCalledWith(`dispatch:${w1.dispatch.id}`);

    const w2 = await launcher.startWorker({
      parentPaneId: '%10',
      name: 'test-runner',
      agentType: 'claude',
      placeMode: 'background',
    });

    // Multi-open right: 1st right joins horizontally to %10; add w1 to @1 geometry, then 2nd right stacks vertically under w1
    await launcher.joinWorker(w1.dispatch.id, { direction: 'right' });
    expect(tmux.joinPane).toHaveBeenLastCalledWith(w1.dispatch.pane_id, '%10', { direction: 'horizontal', detached: true, size: '42%' });
    tree.sessions[0].windows[0].panes.push({ id: w1.dispatch.pane_id, cwd: '/repo', geometry: { x: 93, y: 0, width: 67, height: 48 } });

    await launcher.joinWorker(w2.dispatch.id, { direction: 'right' });
    expect(tmux.joinPane).toHaveBeenLastCalledWith(w2.dispatch.pane_id, w1.dispatch.pane_id, { direction: 'vertical', detached: true });

    // Multi-open bottom stacking test on w3 & w4
    const w3 = await launcher.startWorker({ parentPaneId: '%10', name: 'b1', agentType: 'shell', placeMode: 'background' });
    const w4 = await launcher.startWorker({ parentPaneId: '%10', name: 'b2', agentType: 'shell', placeMode: 'background' });
    await launcher.joinWorker(w3.dispatch.id, { direction: 'bottom' });
    expect(tmux.joinPane).toHaveBeenLastCalledWith(w3.dispatch.pane_id, '%10', { direction: 'vertical', detached: true, size: '36%' });
    tree.sessions[0].windows[0].panes.push({ id: w3.dispatch.pane_id, cwd: '/repo', geometry: { x: 0, y: 31, width: 80, height: 17 } });

    await launcher.joinWorker(w4.dispatch.id, { direction: 'bottom' });
    expect(tmux.joinPane).toHaveBeenLastCalledWith(w4.dispatch.pane_id, w3.dispatch.pane_id, { direction: 'horizontal', detached: true });

    // Break w1 back to background
    const broken = await launcher.breakWorker(w1.dispatch.id);
    expect(broken.dispatch.place_mode).toBe('background');

    // Approve, read, checkpoint, stop via HTTP routes
    const app = express();
    app.use(express.json());
    app.use('/api/orchestration', createOrchestrationRouter(() => svc, {
      getLauncher: () => launcher,
      getAwakeLease: () => awakeLease,
      getPaneStatuses: () => ({}),
    }));

    const cpRes = await request(app).post('/api/orchestration/checkpoint').send({
      paneId: w1.dispatch.pane_id,
      status: 'done',
      comment: '2 narrow bugs fixed',
    }).expect(200);
    expect(cpRes.body.data.dispatch.checkpoint_status).toBe('done');

    const approveRes = await request(app).post(`/api/orchestration/workers/${w1.dispatch.id}/approve`).send({ allow: true }).expect(200);
    expect(approveRes.body.data.allowed).toBe(true);

    const readRes = await request(app).get(`/api/orchestration/workers/${w1.dispatch.id}/read?lines=2`).expect(200);
    expect(readRes.body.data.content).toContain('READY>');

    const waitPromise = request(app).post(`/api/orchestration/panes/${encodeURIComponent(w1.dispatch.pane_id)}/wait`).send({ target: 'idle', timeoutMs: 2000 });
    setTimeout(() => {
      mockPaneState = { status: 'done', state: 'agent_stopped' };
      launcher.observePaneState(w1.dispatch.pane_id, mockPaneState);
    }, 30);
    const waitRes = await waitPromise;
    expect(waitRes.status).toBe(200);
    expect(waitRes.body.data.matched).toBe(true);

    const stopRes = await request(app).post(`/api/orchestration/workers/${w1.dispatch.id}/stop`).send({}).expect(200);
    expect(stopRes.body.data.dispatch.state).toBe('stopped');
    expect(awakeLease.release).toHaveBeenCalledWith(`dispatch:${w1.dispatch.id}`);

    const powerRes = await request(app).get('/api/orchestration/power').expect(200);
    expect(powerRes.body.data.active).toBe(true);
    expect(events.length).toBeGreaterThan(0);

    // Sleep w2 (capturing @anymux_agent_type/@anymux_agent_session) -> incoming mail wakes & resumes it!
    const origRun = tmux.run;
    tmux.run = async (args) => {
      if (args[0] === 'display-message' && String(args.at(-1)).includes('@anymux_agent_session')) {
        return 'claude|sess_claude_99\n';
      }
      return origRun(args);
    };

    const sleepRes = await request(app).post(`/api/orchestration/workers/${w2.dispatch.id}/sleep`).send({}).expect(200);
    expect(sleepRes.body.data.dispatch.state).toBe('sleeping');
    expect(sleepRes.body.data.sessionId).toBe('sess_claude_99');

    tree.sessions[0].windows[0].panes.push({ id: w2.dispatch.pane_id, cwd: '/repo', geometry: { x: 80, y: 0, width: 80, height: 48 } });
    tmux.sendKeys.mockClear();

    await request(app)
      .post('/api/orchestration/mail/send')
      .send({ to: w2.dispatch.pane_id, from: '%10', body: 'Wake up and check findings' })
      .expect(201);

    expect(svc.getDispatch(w2.dispatch.id).state).toBe('running');
    expect(tmux.sendKeys).toHaveBeenCalledWith(
      w2.dispatch.pane_id,
      expect.stringContaining('claude --resume sess_claude_99'),
    );

    // Escalate worker attention/failure to coordinator mailbox & dispatch unread_attention
    const attnEvents = [];
    let fakeNow = 100_000;
    const escalLauncher = new WorkerOrchestrator({
      service: svc,
      tmux,
      workspace: { getWorkspace: async () => tree, invalidate: vi.fn() },
      notifier: { notifyMessageArrived: vi.fn() },
      onEvent: (ev) => attnEvents.push(ev),
      now: () => fakeNow,
    });

    escalLauncher.observePaneState(w2.dispatch.pane_id, {
      paneId: w2.dispatch.pane_id,
      state: 'waiting_attention',
      reason: 'Need confirmation on shared git metadata',
    });

    const updatedW2 = svc.getDispatch(w2.dispatch.id);
    expect(updatedW2.unread_attention).toBe(1);
    expect(updatedW2.checkpoint_text).toBe('Need confirmation on shared git metadata');
    expect(attnEvents.some((e) => e.type === 'team-updated' && e.action === 'attention')).toBe(true);

    const parentInbox = svc.mailbox.listInbox({ addr: 'pane:%10', includeRead: true });
    const attentionMsg = parentInbox.find((m) => m.type === 'attention' && m.from_addr === `pane:${w2.dispatch.pane_id}`);
    expect(attentionMsg).toBeTruthy();
    expect(attentionMsg.priority).toBe('high');
    expect(attentionMsg.body).toContain('Need confirmation on shared git metadata');
    expect(escalLauncher.notifier.notifyMessageArrived).toHaveBeenCalledWith('pane:%10', 'attention', { replyTo: '' });

    // Repeat within 60s is deduped (does not spam coordinator inbox)
    fakeNow += 5_000;
    escalLauncher.observePaneState(w2.dispatch.pane_id, {
      paneId: w2.dispatch.pane_id,
      state: 'waiting_attention',
      reason: 'Need confirmation on shared git metadata',
    });
    expect(svc.mailbox.listInbox({ addr: 'pane:%10', includeRead: true }).filter((m) => m.type === 'attention')).toHaveLength(1);

    // Resuming working without asyncAttention clears unread_attention
    escalLauncher.observePaneState(w2.dispatch.pane_id, {
      paneId: w2.dispatch.pane_id,
      state: 'agent_running',
    });
    expect(svc.getDispatch(w2.dispatch.id).unread_attention).toBe(0);
  });

  it('spawns and breaks background workers into hidden _anymux-internal session and reaps finished/orphan panes safely', async () => {
    let fakeNow = 1_000_000;
    const svc = new OrchestrationService({ dbPath: ':memory:', now: () => fakeNow });
    svcs.push(svc);
    const tmux = makeMockTmux();
    tmux.capturePane = vi.fn(async (paneId) => `output for ${paneId}\nfinal summary line\nREADY>\n`);

    const tree = {
      sessions: [
        {
          id: '$1',
          name: 'DataAnt',
          windows: [
            {
              id: '@1',
              name: 'Windows',
              panes: [{ id: '%10', cwd: '/repo', command: 'agy', geometry: { x: 0, y: 0, width: 160, height: 48 } }],
            },
            {
              id: '@90',
              name: 'team-run_legacy',
              panes: [{ id: '%901', cwd: '/repo', command: 'fish', geometry: { x: 0, y: 0, width: 120, height: 30 } }],
            },
          ],
        },
        {
          id: '$99',
          name: '_anymux-internal',
          internal: true,
          windows: [
            {
              id: '@91',
              name: 'team-run_active',
              panes: [
                { id: '%201', cwd: '/repo', command: 'fish', geometry: { x: 0, y: 0, width: 120, height: 30 } },
                { id: '%202', cwd: '/repo', command: 'codex', geometry: { x: 0, y: 31, width: 120, height: 30 } },
                { id: '%203', cwd: '/repo', command: 'fish', geometry: { x: 0, y: 62, width: 120, height: 30 } },
                { id: '%204', cwd: '/repo', command: 'fish', geometry: { x: 0, y: 93, width: 120, height: 30 } },
                { id: '%205', cwd: '/repo', command: 'fish', geometry: { x: 0, y: 124, width: 120, height: 30 } },
              ],
            },
          ],
        },
      ],
    };

    const statuses = {
      '%201': { status: 'done', state: 'done', updatedAt: fakeNow },
      '%202': { status: 'working', state: 'agent_running', updatedAt: fakeNow },
      '%203': { status: 'done', state: 'done', updatedAt: fakeNow },
      '%204': { status: 'done', state: 'done', updatedAt: fakeNow },
      '%205': { status: 'done', state: 'done', updatedAt: fakeNow },
      '%206': { status: 'done', state: 'done', updatedAt: fakeNow },
    };

    const workspace = { invalidate: vi.fn(), getWorkspace: async () => tree };
    const launcher = new WorkerOrchestrator({
      service: svc,
      tmux,
      workspace,
      getPaneStatuses: () => statuses,
      now: () => fakeNow,
      stoppedTtlMs: 10_000,
      doneTtlMs: 30_000,
    });

    // 1) Spawning a background worker targets `_anymux-internal` (and tags @anymux_internal=1), never DataAnt
    const spawned = await launcher.startWorker({
      parentPaneId: '%10',
      name: 'bg-check',
      agentType: 'shell',
      placeMode: 'background',
    });
    expect(tmux.calls.some((c) => c[0] === 'new-window' && c.includes('$99:'))).toBe(true);
    expect(tmux.calls.some((c) => c[0] === 'set-option' && c.includes('@anymux_internal') && c.includes('1'))).toBe(true);
    tree.sessions[1].windows[0].panes.push({
      id: spawned.dispatch.pane_id,
      cwd: '/repo',
      command: 'fish',
      geometry: { x: 0, y: 155, width: 120, height: 30 },
    });
    statuses[spawned.dispatch.pane_id] = { status: 'working', state: 'agent_running', updatedAt: fakeNow };

    // Also test breaking a split worker into `_anymux-internal` even when internal session does not exist yet
    const soloTree = {
      sessions: [{
        id: '$1',
        name: 'DataAnt',
        windows: [{
          id: '@1',
          name: 'Windows',
          panes: [
            { id: '%10', cwd: '/repo', geometry: { x: 0, y: 0, width: 80, height: 48 } },
            { id: '%77', cwd: '/repo', geometry: { x: 80, y: 0, width: 80, height: 48 } },
          ],
        }],
      }],
    };
    const soloLauncher = new WorkerOrchestrator({
      service: svc,
      tmux,
      workspace: { invalidate: vi.fn(), getWorkspace: async () => soloTree },
      now: () => fakeNow,
    });
    const dSplit = svc.createDispatch({
      name: 'joined-split',
      parentPaneId: '%10',
      paneId: '%77',
      placeMode: 'split-right',
      state: 'running',
    });
    await soloLauncher.breakWorker(dSplit.id);
    expect(tmux.calls.some((c) => c[0] === 'new-session' && c.includes('_anymux-internal') && c.includes('_seed'))).toBe(true);
    expect(tmux.breakPane).toHaveBeenCalledWith('%77', expect.objectContaining({ windowName: expect.stringContaining('team-') }));

    // 2) Set up dispatches for all reap scenarios + run status convergence
    const run = svc.createRun({
      title: 'Team run',
      tasks: [{ id: 't1', title: 'Task 1', agentType: 'codex' }],
    });

    // a) Done worker inside _anymux-internal (in run) -> idle past doneTtlMs -> auto-stopped + pane killed + fallback checkpoint captured
    const dDone = svc.createDispatch({
      runId: run.run.id,
      name: 'done-idle',
      parentPaneId: '%10',
      paneId: '%201',
      placeMode: 'background',
      state: 'running',
      checkpointStatus: 'done',
    });
    // b) Working worker inside _anymux-internal -> MUST NOT be killed
    const dWorking = svc.createDispatch({
      name: 'still-working',
      parentPaneId: '%10',
      paneId: '%202',
      placeMode: 'background',
      state: 'running',
    });
    // c) Keep-open worker -> MUST NOT be killed
    const dKeepOpen = svc.createDispatch({
      name: 'daemon-worker',
      parentPaneId: '%10',
      paneId: '%203',
      placeMode: 'background',
      keepOpen: true,
      state: 'running',
      checkpointStatus: 'done',
    });
    // d) Stopped (--keep-pane) inside _anymux-internal -> killed after stoppedTtlMs
    const dStoppedKeep = svc.createDispatch({
      runId: run.run.id,
      name: 'kept-stopped',
      parentPaneId: '%10',
      paneId: '%204',
      placeMode: 'background',
      state: 'stopped',
      checkpointText: 'Already summarized',
    });
    svc.updateDispatch(dStoppedKeep.id, { settledAt: fakeNow });
    // e) Orphan worker whose parent %999 no longer exists -> killed without waiting full doneTtlMs
    const dOrphan = svc.createDispatch({
      name: 'orphan-worker',
      parentPaneId: '%999',
      paneId: '%205',
      placeMode: 'background',
      state: 'running',
      checkpointStatus: 'done',
    });
    // f) Legacy stopped team-* window pane -> cleaned up
    const dLegacy = svc.createDispatch({
      runId: run.run.id,
      name: 'legacy-pane',
      parentPaneId: '%10',
      paneId: '%901',
      placeMode: 'background',
      state: 'stopped',
    });
    svc.updateDispatch(dLegacy.id, { settledAt: fakeNow });
    // g) Done worker joined into user's visible DataAnt/Windows window -> MUST NOT be killed
    tree.sessions[0].windows[0].panes.push({ id: '%206', cwd: '/repo', command: 'fish', geometry: { x: 80, y: 0, width: 80, height: 48 } });
    const dVisibleSplit = svc.createDispatch({
      name: 'visible-split',
      parentPaneId: '%10',
      paneId: '%206',
      placeMode: 'split-right',
      state: 'running',
      checkpointStatus: 'done',
    });
    // h) Vanished pane -> settled automatically
    const dMissing = svc.createDispatch({
      name: 'missing-pane',
      parentPaneId: '%10',
      paneId: '%888',
      placeMode: 'background',
      state: 'running',
    });

    // Advance clock 35s (> doneTtlMs 30s and > stoppedTtlMs 10s, > orphan 15s grace)
    fakeNow += 35_000;
    tmux.killPane.mockClear();

    const res = await launcher.reapWorkers({ nowMs: fakeNow });
    expect(res.settled).toContain(dMissing.id);
    expect(res.reaped).toEqual(expect.arrayContaining([dDone.id, dStoppedKeep.id, dOrphan.id, dLegacy.id]));
    expect(res.reaped).not.toContain(dWorking.id);
    expect(res.reaped).not.toContain(dKeepOpen.id);
    expect(res.reaped).not.toContain(dVisibleSplit.id);

    expect(tmux.killPane).toHaveBeenCalledWith('%201');
    expect(tmux.killPane).toHaveBeenCalledWith('%204');
    expect(tmux.killPane).toHaveBeenCalledWith('%205');
    expect(tmux.killPane).toHaveBeenCalledWith('%901');
    expect(tmux.killPane).not.toHaveBeenCalledWith('%202');
    expect(tmux.killPane).not.toHaveBeenCalledWith('%203');
    expect(tmux.killPane).not.toHaveBeenCalledWith('%206');

    expect(svc.getDispatch(dDone.id).state).toBe('stopped');
    expect(svc.getDispatch(dDone.id).checkpoint_text).toContain('final summary line');
    expect(svc.getRun(run.run.id).run.status).toBe('completed');
    expect(svc.getDispatch(spawned.dispatch.id).state).toBe('running');
  });

  it('uses ErrorCode.INTERNAL on invalid tmux pane output, cancels waitForPane on abort/dispose without overlapping checks, prunes settled maps, and tears down inject hooks', async () => {
    const svc = new OrchestrationService({ dbPath: ':memory:' });
    svcs.push(svc);

    const badTmux = makeMockTmux();
    badTmux.run = async () => 'not-a-pane-id';
    const failLauncher = new WorkerOrchestrator({ service: svc, tmux: badTmux });
    await expect(failLauncher.startWorker({ parentPaneId: '%10', placeMode: 'split-right' }))
      .rejects.toMatchObject({ code: ErrorCode.INTERNAL });

    // Non-overlapping checkNow + AbortSignal cancellation + dispose() cancellation
    let inFlightChecks = 0;
    let maxConcurrentChecks = 0;
    const slowWorkspace = {
      getWorkspace: async () => {
        inFlightChecks += 1;
        maxConcurrentChecks = Math.max(maxConcurrentChecks, inFlightChecks);
        await new Promise((r) => setTimeout(r, 30));
        inFlightChecks -= 1;
        return { sessions: [{ id: '$1', name: 'w', windows: [{ id: '@1', name: 'd', panes: [{ id: '%33' }] }] }] };
      },
      invalidate: vi.fn(),
    };
    const launcher = new WorkerOrchestrator({
      service: svc,
      tmux: makeMockTmux(),
      workspace: slowWorkspace,
      getPaneState: () => ({ status: 'working', state: 'agent_running' }),
    });

    const ac = new AbortController();
    const waitAbortPromise = launcher.waitForPane({
      paneId: '%33',
      target: 'exit',
      timeoutMs: 10_000,
      pollIntervalMs: 25,
      signal: ac.signal,
    });
    // Trigger rapid state notifications while async check is in flight
    launcher.observePaneState('%33', { state: 'agent_running' });
    launcher.observePaneState('%33', { state: 'agent_running' });
    await new Promise((r) => setTimeout(r, 60));
    ac.abort();
    const aborted = await waitAbortPromise;
    expect(aborted.matched).toBe(false);
    expect(aborted.aborted).toBe(true);
    expect(maxConcurrentChecks).toBe(1);

    // Settled entries pruned on stopWorker
    const d = svc.createDispatch({ name: 'prune-me', parentPaneId: '%10', paneId: '%44', state: 'running' });
    launcher._resumeSessions.set(d.id, { agentType: 'claude', sessionId: 's1' });
    launcher._attentionNotifiedByDispatch.set(d.id, { state: 'permission', reason: 'hi', at: Date.now() });
    await launcher.stopWorker(d.id, { killPane: false });
    expect(launcher._resumeSessions.has(d.id)).toBe(false);
    expect(launcher._attentionNotifiedByDispatch.has(d.id)).toBe(false);

    // dispose() cancels active waiters immediately
    const waitDisposePromise = launcher.waitForPane({ paneId: '%33', target: 'idle', timeoutMs: 30_000 });
    await new Promise((r) => setTimeout(r, 10));
    launcher.dispose();
    const disposedRes = await waitDisposePromise;
    expect(disposedRes.matched).toBe(false);
    expect(disposedRes.aborted).toBe(true);
    expect(launcher._activeWaitCancels.size).toBe(0);

    // Verify plugins/orchestration/index.js registers teardown effects for all 6 ctx.inject hooks
    const effectLabels = [];
    const teardowns = [];
    const fakeCtx = {
      launch: { configDir: ':memory:' },
      http: { mount: vi.fn() },
      provide: vi.fn(),
      on: vi.fn(),
      emit: vi.fn(),
      effect: vi.fn((fn, label) => { effectLabels.push(label); }),
      inject: vi.fn((deps, cb) => {
        if (deps[0] === 'ui') return;
        const inner = {
          [deps[0]]: { tag: deps[0] },
          effect: vi.fn((fn, label) => {
            effectLabels.push(label);
            const cleanup = fn();
            if (typeof cleanup === 'function') teardowns.push(cleanup);
          }),
        };
        cb(inner);
      }),
    };
    applyOrchestrationPlugin(fakeCtx);
    expect(effectLabels).toEqual(expect.arrayContaining([
      'orchestration.tmux',
      'orchestration.workspace',
      'orchestration.dock',
      'orchestration.agentEvents',
      'orchestration.status',
      'orchestration.hubLinks',
    ]));
    expect(teardowns).toHaveLength(6);
    for (const cleanup of teardowns) expect(() => cleanup()).not.toThrow();
  });

  it('approveWorker uses agent-specific interactive keys by default while preserving explicit key compatibility', async () => {
    const svc = new OrchestrationService({ dbPath: ':memory:' });
    svcs.push(svc);
    const tmux = makeMockTmux();
    const paneStates = {
      '%301': {
        agentType: 'claude',
        status: 'permission',
        interactivePrompt: JSON.stringify({
          questions: [{
            question: 'Choose strategy',
            multiSelect: false,
            options: [{ label: 'Safe' }, { label: 'Fast' }],
          }],
        }),
      },
      '%302': { agentType: 'antigravity', status: 'permission' },
      '%303': { agentType: 'omp', status: 'permission', interactivePrompt: JSON.stringify({ questions: [{ question: 'Q', options: [{ label: 'A' }] }] }) },
      '%304': { agentType: 'gemini', status: 'permission' },
    };

    const launcher = new WorkerOrchestrator({
      service: svc,
      tmux,
      getPaneState: (paneId) => paneStates[paneId] || null,
    });

    const dClaude = svc.createDispatch({ name: 'cl', parentPaneId: '%10', paneId: '%301', agentType: 'claude', state: 'running', unreadAttention: true });
    const dAgy = svc.createDispatch({ name: 'ag', parentPaneId: '%10', paneId: '%302', agentType: 'antigravity', state: 'running', unreadAttention: true });
    const dOmp = svc.createDispatch({ name: 'om', parentPaneId: '%10', paneId: '%303', agentType: 'omp', state: 'running', unreadAttention: true });
    const dGem = svc.createDispatch({ name: 'gm', parentPaneId: '%10', paneId: '%304', agentType: 'gemini', state: 'running', unreadAttention: true });

    // Claude allow -> '1', deny -> Escape
    tmux.calls.length = 0;
    const clAllow = await launcher.approveWorker(dClaude.id, { allow: true });
    expect(clAllow.key).toBe('1');
    expect(tmux.calls).toEqual([['send-keys', '-t', '%301', '-l', '--', '1']]);

    tmux.calls.length = 0;
    const clDeny = await launcher.approveWorker(dClaude.id, { allow: false });
    expect(clDeny.key).toBe('Escape');
    expect(tmux.calls).toEqual([['send-keys', '-t', '%301', 'Escape']]);

    // Claude question selection -> sends option digit
    tmux.calls.length = 0;
    const clQ = await launcher.approveWorker(dClaude.id, { kind: 'question', selections: [{ indices: [1] }] });
    expect(clQ.kind).toBe('question');
    expect(tmux.calls).toEqual([['send-keys', '-t', '%301', '-l', '--', '2']]);

    // Antigravity allow -> Enter, deny -> Escape
    tmux.calls.length = 0;
    const agyAllow = await launcher.approveWorker(dAgy.id, { allow: true });
    expect(agyAllow.key).toBe('Enter');
    expect(tmux.calls).toEqual([['send-keys', '-t', '%302', 'Enter']]);

    tmux.calls.length = 0;
    await launcher.approveWorker(dAgy.id, { allow: false });
    expect(tmux.calls).toEqual([['send-keys', '-t', '%302', 'Escape']]);

    // Generic / fallback agent allow -> 'y' + Enter, deny -> 'n' + Enter
    tmux.calls.length = 0;
    await launcher.approveWorker(dGem.id, { allow: true });
    expect(tmux.calls).toEqual([
      ['send-keys', '-t', '%304', '-l', '--', 'y'],
      ['send-keys', '-t', '%304', 'Enter'],
    ]);

    // omp question rejects with 422
    await expect(launcher.approveWorker(dOmp.id, { kind: 'question', selections: [{ indices: [0] }] }))
      .rejects.toMatchObject({ status: 422 });

    // Explicit key keeps exact backward compatibility
    tmux.calls.length = 0;
    tmux.sendKeys.mockClear();
    const explicit = await launcher.approveWorker(dClaude.id, { allow: true, key: '2' });
    expect(explicit.key).toBe('2');
    expect(tmux.sendKeys).toHaveBeenCalledWith('%301', '2');
  });
});
