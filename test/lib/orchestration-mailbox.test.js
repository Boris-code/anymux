import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { OrchestrationService } from '../../lib/orchestration/service.js';
import { formatPointerLine } from '../../lib/orchestration/mailbox/format.js';
import { MailboxNotifier } from '../../lib/orchestration/mailbox/notifier.js';
import { MailboxPointerDelivery } from '../../lib/orchestration/mailbox/pointer-delivery.js';
import { isRelayable } from '../../lib/hub/proxy.js';
import { normalizeAddress, parseServerAddress, resolveRecipients } from '../../lib/orchestration/mailbox/router.js';
import { isPointerHeldInPrompt } from '../../lib/orchestration/mailbox/submit-verify.js';
import { createOrchestrationRouter } from '../../plugins/orchestration/index.js';

const svcs = [];
const cleanups = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const s of svcs.splice(0)) s.close();
});

function createSvc() {
  let clock = 1_000_000;
  const svc = new OrchestrationService({ dbPath: ':memory:', now: () => ++clock });
  svcs.push(svc);
  return svc;
}

describe('Orchestration Bidirectional Mailbox & Pointer Delivery', () => {
  it('normalizes addresses and expands @all/@idle/@agent and dispatch names without echoing sender', () => {
    expect(normalizeAddress('%94')).toBe('pane:%94');
    expect(normalizeAddress('dispatch:d_1')).toBe('dispatch:d_1');
    expect(() => normalizeAddress('   ')).toThrow(/Invalid mailbox address/);

    const dispatches = [
      { id: 'd_db', name: 'db-mig', pane_id: '%104', agent_type: 'codex', state: 'working', settled_at: null },
      { id: 'd_mail', name: 'mailbox', pane_id: '%105', agent_type: 'claude', state: 'idle', settled_at: null },
      { id: 'd_old', name: 'old', pane_id: '%106', agent_type: 'codex', state: 'stopped', settled_at: 1234 },
    ];
    const paneStatuses = {
      '%104': { status: 'working' },
      '%105': { status: 'done' },
    };

    expect(resolveRecipients({ to: '@all', fromAddr: 'pane:%94', dispatches, paneStatuses }))
      .toEqual(['pane:%104', 'pane:%105']);
    expect(resolveRecipients({ to: '@idle', fromAddr: 'pane:%94', dispatches, paneStatuses }))
      .toEqual(['pane:%105']);
    expect(resolveRecipients({ to: '@codex', fromAddr: 'pane:%94', dispatches, paneStatuses }))
      .toEqual(['pane:%104']);
    expect(resolveRecipients({ to: 'db-mig', fromAddr: 'pane:%94', dispatches, paneStatuses }))
      .toEqual(['pane:%104']);
    // Exclude sender itself from @all
    expect(resolveRecipients({ to: '@all', fromAddr: 'pane:%104', dispatches, paneStatuses }))
      .toEqual(['pane:%105']);
  });

  it('completes A -> B -> A send, check, reply cycle and resolves questions & gates', () => {
    const svc = createSvc();

    const q = svc.mailbox.askQuestion({
      fromAddr: 'pane:%94',
      toAddr: 'pane:%105',
      question: 'Use pointer pull or inline?',
      options: ['pointer', 'inline'],
    });
    expect(svc.mailbox.listQuestions({ status: 'pending' })).toHaveLength(1);

    const checkB = svc.mailbox.checkInbox({ addr: 'pane:%105' });
    expect(checkB.messages).toHaveLength(1);
    expect(checkB.batchId).toMatch(/^batch_/);
    expect(checkB.formatted).toContain(`anymux mail reply --id ${q.message.id} --pane %105`);

    const replyRes = svc.mailbox.replyMessage({
      messageId: q.message.id,
      fromAddr: 'pane:%105',
      body: 'Use pointer pull.',
    });
    expect(replyRes.message.to_addr).toBe('pane:%94');
    expect(replyRes.message.reply_to).toBe(q.message.id);
    expect(replyRes.answeredQuestion.status).toBe('answered');
    expect(replyRes.answeredQuestion.answer_body).toBe('Use pointer pull.');

    const checkA = svc.mailbox.checkInbox({ addr: 'pane:%94' });
    expect(checkA.messages).toHaveLength(1);
    expect(checkA.messages[0].body).toBe('Use pointer pull.');

    const gate = svc.mailbox.createGate({
      paneId: '%105',
      title: 'Mailbox overflow policy',
      question: 'Fallback for >16KB payloads?',
      options: ['Pointer pull', 'Chunked paste'],
    });
    expect(gate.status).toBe('pending');
    const resolved = svc.mailbox.resolveGate({ gateId: gate.id, chosenOption: 'Pointer pull', rationale: 'Cleaner' });
    expect(resolved.status).toBe('resolved');
    expect(resolved.chosen_option).toBe('Pointer pull');
  });

  it('enforces state gating: delivers to idle pane, parks waiting_attention, defers mid-delay permission, and resubmits held prompt', async () => {
    const svc = createSvc();
    let paneState = { state: 'waiting_attention', status: 'permission' };
    const writes = [];
    const enters = [];
    let captureCount = 0;

    const pointer = formatPointerLine({ count: 1, mailboxAddr: 'pane:%104' });
    expect(pointer).not.toContain('\n');

    const delivery = new MailboxPointerDelivery({
      store: svc.mailbox,
      getPaneState: () => paneState,
      writePointer: async (paneId, text) => { writes.push({ paneId, text }); },
      sendEnter: async (paneId) => { enters.push(paneId); },
      capturePane: async () => {
        captureCount += 1;
        // First capture shows pointer still sitting in TUI prompt; second shows submitted
        return captureCount === 1
          ? `some output\n> ${pointer}\n──────\n● READY [AUTO]`
          : 'some output\n--- Anymux Messages (1) ---\n';
      },
      enterDelayMs: 15,
      verifyDelayMs: 10,
    });
    cleanups.push(() => delivery.dispose());

    const msg1 = svc.mailbox.sendMessage({ fromAddr: 'pane:%94', toAddr: 'pane:%104', body: 'Run check' });

    // Blocked while permission prompt is open
    const parkedResult = await delivery.deliverForAddress('pane:%104');
    expect(parkedResult).toBe(false);
    expect(writes).toHaveLength(0);
    expect(enters).toHaveLength(0);

    // Transition back to agent_stopped -> redrives parked delivery and resubmits held prompt once
    paneState = { state: 'agent_stopped', status: 'done' };
    delivery.observePaneState('%104', paneState);
    await new Promise((r) => setTimeout(r, 80));

    expect(writes).toHaveLength(1);
    expect(writes[0].text).toContain('anymux mail check --pane %104');
    // 1 initial Enter + 1 held-prompt resubmit Enter = 2
    expect(enters).toHaveLength(2);
    expect(svc.mailbox.getMessage(msg1.id).pointer_stage).toBe('settled');

    // Now test mid-delay transition into waiting_attention: never press Enter on a permission prompt!
    const msg2 = svc.mailbox.sendMessage({ fromAddr: 'pane:%94', toAddr: 'pane:%104', body: 'Second task' });
    let slowPaneState = { state: 'agent_stopped', status: 'done' };
    const slowWrites = [];
    const slowEnters = [];
    const slowDelivery = new MailboxPointerDelivery({
      store: svc.mailbox,
      getPaneState: () => slowPaneState,
      writePointer: async (paneId, text) => {
        slowWrites.push({ paneId, text });
        // Immediately after pasting pointer, agent pops a permission prompt
        slowPaneState = { state: 'waiting_attention', status: 'permission' };
        slowDelivery.observePaneState('%104', slowPaneState);
      },
      sendEnter: async (paneId) => { slowEnters.push(paneId); },
      capturePane: async () => '',
      enterDelayMs: 15,
      verifyDelayMs: 5,
    });
    cleanups.push(() => slowDelivery.dispose());

    await slowDelivery.deliverForAddress('pane:%104');
    await new Promise((r) => setTimeout(r, 40));
    expect(slowWrites).toHaveLength(1);
    expect(slowEnters).toHaveLength(0); // Deferred! Never clicked Enter on permission dialog

    // When permission clears -> deferred Enter fires now
    slowPaneState = { state: 'agent_stopped', status: 'done' };
    slowDelivery.observePaneState('%104', slowPaneState);
    await new Promise((r) => setTimeout(r, 40));
    expect(slowEnters).toHaveLength(1);
    expect(svc.mailbox.getMessage(msg2.id).pointer_stage).toBe('settled');
  });

  it('rolls back pre-Enter reservation on PANE_IN_MODE and detects held prompts accurately', async () => {
    const svc = createSvc();
    const delivery = new MailboxPointerDelivery({
      store: svc.mailbox,
      getPaneState: () => ({ state: 'idle', status: 'done' }),
      writePointer: async () => {
        throw Object.assign(new Error('copy mode'), { code: 'PANE_IN_MODE' });
      },
      enterDelayMs: 10,
      verifyDelayMs: 5,
    });
    cleanups.push(() => delivery.dispose());

    const msg = svc.mailbox.sendMessage({ fromAddr: 'pane:%94', toAddr: 'pane:%104', body: 'Hi' });
    const ok = await delivery.deliverForAddress('pane:%104');
    expect(ok).toBe(false);
    expect(svc.mailbox.getMessage(msg.id).pointer_stage).toBeNull();

    const pointer = formatPointerLine({ count: 1, mailboxAddr: 'pane:%104' });
    expect(isPointerHeldInPrompt(`> ${pointer}\n─────\n◆ WORK [AUTO]`, pointer)).toBe(true);
    expect(isPointerHeldInPrompt(`> You have 1 unread message. Run \`anymux\nmail check --pane %104\`.\n─────\n● READY [AUTO]`, pointer)).toBe(true);
    expect(isPointerHeldInPrompt(`> ${pointer}\n--- Anymux Messages (1) ---\n`, pointer)).toBe(false);
  });

  it('resolves blocking MailboxNotifier waiter without firing PTY pointer write', async () => {
    const svc = createSvc();
    const writes = [];
    let notifier;
    const pointerDelivery = new MailboxPointerDelivery({
      store: svc.mailbox,
      getPaneState: () => ({ state: 'idle', status: 'done' }),
      getWaiters: (addr) => notifier.getWaiters(addr),
      writePointer: async (p, t) => writes.push({ p, t }),
      enterDelayMs: 10,
      verifyDelayMs: 5,
    });
    notifier = new MailboxNotifier({ store: svc.mailbox, pointerDelivery });
    cleanups.push(() => {
      notifier.dispose();
      pointerDelivery.dispose();
    });

    const waiterPromise = notifier.waitForMessages({ addr: 'pane:%94', types: ['reply'], replyTo: 'msg_target', timeoutMs: 2000 });
    svc.mailbox.sendMessage({ fromAddr: 'pane:%105', toAddr: 'pane:%94', type: 'reply', replyTo: 'msg_target', body: 'Matched answer' });
    notifier.notifyMessageArrived('pane:%94', 'reply', { replyTo: 'msg_target' });

    const res = await waiterPromise;
    expect(res.timedOut).toBe(false);
    expect(res.messages).toHaveLength(1);
    expect(res.messages[0].body).toBe('Matched answer');
    expect(writes).toHaveLength(0);
  });

  it('serves /mail/* and /gates/* routes over HTTP and blocks sender spoofing', async () => {
    const svc = createSvc();
    const events = [];
    const writes = [];
    let notifier;
    const delivery = new MailboxPointerDelivery({
      store: svc.mailbox,
      getPaneState: () => ({ state: 'idle', status: 'done' }),
      getWaiters: (addr) => notifier.getWaiters(addr),
      writePointer: async (paneId, text) => writes.push({ paneId, text }),
      sendEnter: async () => {},
      capturePane: async () => '',
      enterDelayMs: 10,
      verifyDelayMs: 5,
    });
    notifier = new MailboxNotifier({
      store: svc.mailbox,
      pointerDelivery: delivery,
      onEvent: (ev) => events.push(ev),
    });
    cleanups.push(() => {
      notifier.dispose();
      delivery.dispose();
    });

    const app = express();
    app.use(express.json());
    app.use('/api/orchestration', createOrchestrationRouter(() => svc, {
      getNotifier: () => notifier,
      onEvent: (ev) => events.push(ev),
    }));

    // Spoofing another pane when env TMUX_PANE=%10 must fail 403
    const spoof = await request(app)
      .post('/api/orchestration/mail/send')
      .send({ to: '%20', from: '%99', body: 'spoof', sourceContext: { paneId: '%10', paneSource: 'env' } });
    expect(spoof.status).toBe(403);

    // Send A -> B
    const sendRes = await request(app)
      .post('/api/orchestration/mail/send')
      .send({ to: '%20', body: 'Please review patch', sourceContext: { paneId: '%10', paneSource: 'env' } });
    expect(sendRes.status).toBe(201);
    const msgId = sendRes.body.data.messages[0].id;

    // Wait a tick for PTY pointer write
    await new Promise((r) => setTimeout(r, 30));
    expect(writes.some((w) => w.paneId === '%20' && w.text.includes('anymux mail check --pane %20'))).toBe(true);

    // Check B inbox
    const checkB = await request(app)
      .post('/api/orchestration/mail/check')
      .send({ addr: '%20' });
    expect(checkB.status).toBe(200);
    expect(checkB.body.data.messages).toHaveLength(1);

    // Reply B -> A
    const replyRes = await request(app)
      .post('/api/orchestration/mail/reply')
      .send({ id: msgId, body: 'LGTM with 1 minor note', sourceContext: { paneId: '%20', paneSource: 'env' } });
    expect(replyRes.status).toBe(201);
    expect(replyRes.body.data.message.to_addr).toBe('pane:%10');

    await new Promise((r) => setTimeout(r, 30));
    expect(writes.some((w) => w.paneId === '%10' && w.text.includes('anymux mail check --pane %10'))).toBe(true);

    // Gate create + resolve wakes worker pane
    const gateCreate = await request(app)
      .post('/api/orchestration/gates')
      .send({ paneId: '%20', title: 'Deploy?', question: 'Run migration?', options: ['Allow', 'Deny'] });
    expect(gateCreate.status).toBe(201);
    const gateId = gateCreate.body.data.gate.id;

    const gateResolve = await request(app)
      .post(`/api/orchestration/gates/${gateId}/resolve`)
      .send({ choice: 'Allow', rationale: 'Verified offline' });
    expect(gateResolve.status).toBe(200);
    expect(gateResolve.body.data.gate.status).toBe('resolved');
    expect(gateResolve.body.data.wakeMessage.to_addr).toBe('pane:%20');
    expect(events.some((e) => e.type === 'gate-resolved')).toBe(true);
  });

  it('parses server:<id>/pane:%N addresses and relays cross-node mail over Hub links', async () => {
    expect(parseServerAddress('server:gpu-01/pane:%22')).toEqual({ serverId: 'gpu-01', localAddr: 'pane:%22' });
    expect(parseServerAddress('pane:%22')).toBeNull();
    expect(isRelayable('/api/orchestration/mail/send')).toBe(true);
    expect(isRelayable('/api/context')).toBe(true);

    const svc = createSvc();
    const relayCalls = [];
    const app = express();
    app.use(express.json());
    app.use('/api/orchestration', createOrchestrationRouter(() => svc, {
      relayMail: async (serverId, path, payload) => {
        relayCalls.push({ serverId, path, payload });
        return { count: 1, messages: [{ id: 'msg_remote_1', to_addr: payload.to, from_addr: payload.from }] };
      },
    }));

    const res = await request(app)
      .post('/api/orchestration/mail/send')
      .send({ to: 'server:gpu-01/pane:%22', body: 'Run remote benchmark', sourceContext: { paneId: '%94', paneSource: 'env' } })
      .expect(201);

    expect(relayCalls).toHaveLength(1);
    expect(relayCalls[0]).toMatchObject({
      serverId: 'gpu-01',
      path: '/api/orchestration/mail/send',
      payload: { to: 'pane:%22', from: 'server:local/pane:%94', body: 'Run remote benchmark' },
    });
    expect(res.body.data.relayed).toHaveLength(1);
    expect(res.body.data.messages[0].id).toBe('msg_remote_1');
  });

  it('caps MailboxNotifier waitForMessages timeout at 60s and aborts waiters cleanly on AbortSignal', async () => {
    const svc = createSvc();
    const notifier = new MailboxNotifier({ store: svc.mailbox });
    cleanups.push(() => notifier.dispose());

    const ac = new AbortController();
    const waitPromise = notifier.waitForMessages({
      addr: 'pane:%94',
      timeoutMs: 999_999_999,
      signal: ac.signal,
    });
    expect(notifier.getWaiters('pane:%94')?.size).toBe(1);
    ac.abort();
    const aborted = await waitPromise;
    expect(aborted.aborted).toBe(true);
    expect(aborted.timedOut).toBe(false);
    expect(notifier.getWaiters('pane:%94')).toBeUndefined();

    // Verify timeoutMs is capped at 60s using fake timers
    vi.useFakeTimers();
    try {
      const cappedPromise = notifier.waitForMessages({
        addr: 'pane:%95',
        timeoutMs: 10 * 60 * 1000,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const res = await cappedPromise;
      expect(res.timedOut).toBe(true);
      expect(notifier.getWaiters('pane:%95')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves deliverForAddress wait promise when observePaneState blocks or dispose cancels pending enterTimer', async () => {
    const svc = createSvc();
    let enterCalls = 0;
    const delivery = new MailboxPointerDelivery({
      store: svc.mailbox,
      getPaneState: () => ({ state: 'idle', status: 'done' }),
      writePointer: async () => {},
      sendEnter: async () => { enterCalls += 1; },
      capturePane: async () => '',
      enterDelayMs: 5000,
      verifyDelayMs: 5,
    });
    cleanups.push(() => delivery.dispose());

    svc.mailbox.sendMessage({ fromAddr: 'pane:%94', toAddr: 'pane:%201', body: 'Wait resolve on busy' });
    const p1 = delivery.deliverForAddress('pane:%201');
    // Allow writePointer microtask to settle and arm enterTimer
    await new Promise((r) => setTimeout(r, 15));
    delivery.observePaneState('%201', 'working');
    const res1 = await Promise.race([
      p1.then((v) => ({ resolved: true, value: v })),
      new Promise((r) => setTimeout(() => r({ resolved: false }), 250)),
    ]);
    expect(res1).toEqual({ resolved: true, value: true });
    expect(enterCalls).toBe(0);

    // Also verify dispose() resolves a pending enterTimer wait immediately
    svc.mailbox.sendMessage({ fromAddr: 'pane:%94', toAddr: 'pane:%202', body: 'Wait resolve on dispose' });
    const p2 = delivery.deliverForAddress('pane:%202');
    await new Promise((r) => setTimeout(r, 15));
    delivery.dispose();
    const res2 = await Promise.race([
      p2.then((v) => ({ resolved: true, value: v })),
      new Promise((r) => setTimeout(() => r({ resolved: false }), 250)),
    ]);
    expect(res2).toEqual({ resolved: true, value: true });
    expect(enterCalls).toBe(0);
  });

  it('exits cleanly without unhandled rejection when disposed mid-verifyAndResubmit', async () => {
    const svc = createSvc();
    let releaseCapture;
    const captureStarted = new Promise((resolve) => {
      releaseCapture = resolve;
    });
    let resolveCapture;
    let sendEnterAfterDispose = 0;
    let disposed = false;
    const delivery = new MailboxPointerDelivery({
      store: svc.mailbox,
      getPaneState: () => ({ state: 'idle', status: 'done' }),
      writePointer: async () => {},
      sendEnter: async () => {
        if (disposed) sendEnterAfterDispose += 1;
      },
      capturePane: async () => {
        releaseCapture();
        return new Promise((r) => { resolveCapture = r; });
      },
      enterDelayMs: 5,
      verifyDelayMs: 5,
    });
    cleanups.push(() => delivery.dispose());

    svc.mailbox.sendMessage({ fromAddr: 'pane:%94', toAddr: 'pane:%203', body: 'Dispose mid verify' });
    const p = delivery.deliverForAddress('pane:%203');
    await captureStarted;
    disposed = true;
    delivery.dispose();
    resolveCapture('anymux mail check --pane %203');
    await expect(p).resolves.toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(sendEnterAfterDispose).toBe(0);
  });
});
