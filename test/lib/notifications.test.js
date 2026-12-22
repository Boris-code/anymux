import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { NotificationStore, isBlockingNotification } from '../../lib/notifications.js';
import { createNotificationsRouter } from '../../lib/api/notifications.js';

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('NotificationStore serverInstance isolation', () => {
  it('stores serverInstance and invalidates prior-instance and pre-boot pane/agent notices on restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anymux-notif-'));
    tempDirs.push(dir);
    const store = new NotificationStore(join(dir, 'notifications.json'));

    const oldStamped = store.add({
      type: 'agent-event',
      state: 'waiting_attention',
      source: 'codex',
      session: 'work',
      windowIndex: 0,
      paneId: '%11',
      serverInstance: '1000:1795755000',
      reason: 'old instance',
    });

    const legacyPreBoot = store.add({
      type: 'agent-event',
      state: 'agent_stopped',
      source: 'antigravity',
      session: 'work',
      windowIndex: 1,
      paneId: '%12',
      reason: 'pre-boot without instanceId',
    });
    legacyPreBoot.timestamp = 1795755000 * 1000;

    const currentStamped = store.add({
      type: 'agent-event',
      state: 'waiting_attention',
      source: 'claude',
      session: 'work',
      windowIndex: 0,
      paneId: '%8',
      serverInstance: '2000:1795755662',
      reason: 'current instance',
    });

    const nonPaneNotice = store.add({
      type: 'system',
      session: 'work',
      windowIndex: 0,
      reason: 'non-pane notice',
    });
    nonPaneNotice.timestamp = 1795755000 * 1000;

    const changed = store.invalidateForServer('2000:1795755662');
    expect(changed).toBe(2);
    expect(oldStamped.stale).toBe(true);
    expect(oldStamped.read).toBe(true);
    expect(legacyPreBoot.stale).toBe(true);
    expect(legacyPreBoot.read).toBe(true);
    expect(currentStamped.stale).toBe(false);
    expect(currentStamped.read).toBe(false);
    expect(nonPaneNotice.stale).toBe(false);
    expect(nonPaneNotice.read).toBe(false);
  });

  it('flushes pending writes atomically in stopReaper and caps unread notifications at 500', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'anymux-notif-cap-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'notifications.json');
    const store = new NotificationStore(filePath);
    store.startReaper();

    for (let i = 0; i < 550; i += 1) {
      store.add({ session: 'work', windowIndex: 0, reason: `notice-${i}` });
    }
    expect(store.unreadCount()).toBe(500);
    expect(store.getAll()[0].reason).toBe('notice-549');

    store.stopReaper();
    const persisted = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(persisted).toHaveLength(500);
    expect(readdirSync(dir)).toEqual(['notifications.json']);
  });
});

describe('NotificationStore auto-clear, deduplication, and persistence self-healing', () => {
  function makeStore() {
    const dir = mkdtempSync(join(tmpdir(), 'anymux-notif-auto-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'notifications.json');
    return { dir, filePath, store: new NotificationStore(filePath) };
  }

  it('deduplicates/supersedes prior notices for the same paneId and emits removal changes', () => {
    const { store } = makeStore();
    const changes = [];
    const unsub = store.onChange((ch) => changes.push(ch));

    const first = store.add({
      type: 'agent-event',
      state: 'waiting_attention',
      event: 'PermissionRequest',
      interactiveKind: 'approval',
      source: 'claude',
      session: 'work',
      windowIndex: 0,
      windowId: '@1',
      paneId: '%5',
      reason: 'Allow bash?',
    });
    const otherPane = store.add({
      type: 'agent-event',
      state: 'agent_stopped',
      source: 'codex',
      session: 'work',
      windowIndex: 0,
      windowId: '@1',
      paneId: '%6',
      reason: 'Done',
    });

    // Adding a newer completion notice for %5 supersedes %5's older waiting_attention notice
    const second = store.add({
      type: 'agent-event',
      state: 'agent_stopped',
      source: 'claude',
      session: 'work',
      windowIndex: 0,
      windowId: '@1',
      paneId: '%5',
      reason: 'Completed',
    });

    expect(store.getAll().map((n) => n.id)).toEqual([second.id, otherPane.id]);
    expect(changes).toEqual([
      { action: 'remove', ids: [first.id], paneIds: ['%5'], reason: 'superseded' },
    ]);
    unsub();
  });

  it('classifies blocking notices (approval/question/plan/PermissionRequest/Elicitation) vs completion/failure', () => {
    expect(isBlockingNotification({ state: 'waiting_attention' })).toBe(true);
    expect(isBlockingNotification({ state: 'needs_you' })).toBe(true);
    expect(isBlockingNotification({ event: 'PermissionRequest' })).toBe(true);
    expect(isBlockingNotification({ event: 'Elicitation' })).toBe(true);
    expect(isBlockingNotification({ interactiveKind: 'question' })).toBe(true);
    expect(isBlockingNotification({ interactiveKind: 'plan' })).toBe(true);
    expect(isBlockingNotification({ state: 'agent_stopped' })).toBe(false);
    expect(isBlockingNotification({ state: 'failed', event: 'StopFailure' })).toBe(false);
  });

  it('supports targeted pane/window/session removal while preserving active blocking panes and standalone notices', () => {
    const { store } = makeStore();
    const changes = [];
    store.onChange((ch) => changes.push(ch));

    const blocked = store.add({
      type: 'agent-event',
      state: 'waiting_attention',
      interactiveKind: 'question',
      source: 'claude',
      session: 'work',
      windowIndex: 0,
      windowId: '@1',
      paneId: '%5',
      reason: 'Which branch?',
    });
    const finished = store.add({
      type: 'agent-event',
      state: 'agent_stopped',
      source: 'codex',
      session: 'work',
      windowIndex: 0,
      windowId: '@1',
      paneId: '%6',
      reason: 'Tests green',
    });
    const failed = store.add({
      type: 'agent-event',
      state: 'failed',
      source: 'codex',
      session: 'work',
      windowIndex: 1,
      windowId: '@2',
      paneId: '%7',
      reason: 'Exit 1',
    });
    const automation = store.add({
      type: 'agent-event',
      source: 'automation',
      state: 'agent_stopped',
      windowName: 'Nightly sync',
      reason: '定时任务执行完成',
    });

    // Window ack with keepBlockingPaneIds preserves %5 (active blocking) while removing %6
    const winRemoved = store.removeByWindow(
      { windowId: '@1' },
      { excludeBlocking: true, keepBlockingPaneIds: new Set(['%5']), reason: 'acknowledged' },
    );
    expect(winRemoved).toEqual([finished.id]);
    expect(store.getAll().map((n) => n.id)).toEqual([automation.id, failed.id, blocked.id]);

    // markReadByPane (used by AgentEventService on working/terminal input) deletes %5 and broadcasts remove
    const paneCleared = store.markReadByPane('%5');
    expect(paneCleared).toBe(1);
    expect(store.getAll().map((n) => n.id)).toEqual([automation.id, failed.id]);

    // removeAllPaneBound clears remaining pane-bound notices while keeping standalone automation notice
    const allRemoved = store.removeAllPaneBound({ reason: 'sessions-closed' });
    expect(allRemoved).toEqual([failed.id]);
    expect(store.getAll().map((n) => n.id)).toEqual([automation.id]);
    expect(changes.map((c) => c.action)).toEqual(['remove', 'remove', 'remove']);
  });

  it('prunes closed panes/windows, resolved blocking prompts, working/acked panes, and keeps fresh or standalone notices', () => {
    const { store } = makeStore();
    const now = Date.now();

    const closedPane = store.add({
      type: 'agent-event', state: 'agent_stopped', paneId: '%99', windowId: '@9', session: 'work', windowIndex: 9,
      timestamp: now - 5000,
    });
    const resolvedBlock = store.add({
      type: 'agent-event', state: 'waiting_attention', paneId: '%1', windowId: '@1', session: 'work', windowIndex: 0,
      timestamp: now - 5000,
    });
    const workingOldDone = store.add({
      type: 'agent-event', state: 'agent_stopped', paneId: '%2', windowId: '@1', session: 'work', windowIndex: 0,
      timestamp: now - 5000,
    });
    const ackedDone = store.add({
      type: 'agent-event', state: 'agent_stopped', paneId: '%3', windowId: '@1', session: 'work', windowIndex: 0,
      timestamp: now - 5000,
    });
    const activeBlock = store.add({
      type: 'agent-event', state: 'waiting_attention', paneId: '%4', windowId: '@1', session: 'work', windowIndex: 0,
      timestamp: now - 5000,
    });
    const unreadDone = store.add({
      type: 'agent-event', state: 'agent_stopped', paneId: '%5', windowId: '@1', session: 'work', windowIndex: 0,
      timestamp: now - 5000,
    });
    const midPollFresh = store.add({
      type: 'agent-event', state: 'waiting_attention', paneId: '%6', windowId: '@1', session: 'work', windowIndex: 0,
      timestamp: now + 50,
    });
    const automation = store.add({
      type: 'agent-event', source: 'automation', state: 'agent_stopped', windowName: 'cron', timestamp: now - 5000,
    });

    const pruned = store.pruneForLiveState({
      livePaneIds: new Set(['%1', '%2', '%3', '%4', '%5', '%6']),
      liveWindowIds: new Set(['@1']),
      liveSessions: new Set(['work']),
      paneStatuses: new Map([
        ['%1', { status: 'monitoring', unread: false }],
        ['%2', { status: 'working', unread: false }],
        ['%3', { status: 'done', unread: false }],
        ['%4', { status: 'permission', unread: true }],
        ['%5', { status: 'done', unread: true }],
        ['%6', { status: 'working', unread: false }],
      ]),
      beforeTimestamp: now,
    });

    expect(pruned.sort()).toEqual([closedPane.id, resolvedBlock.id, workingOldDone.id, ackedDone.id].sort());
    expect(store.getAll().map((n) => n.id)).toEqual([automation.id, midPollFresh.id, unreadDone.id, activeBlock.id]);
  });

  it('self-heals legacy persisted duplicates per paneId on load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anymux-notif-heal-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'notifications.json');
    const now = Date.now();
    writeFileSync(filePath, JSON.stringify([
      { id: 'newest', type: 'agent-event', state: 'agent_stopped', paneId: '%5', session: 'work', windowIndex: 0, timestamp: now, read: false, readAt: null },
      { id: 'older-1', type: 'agent-event', state: 'waiting_attention', paneId: '%5', session: 'work', windowIndex: 0, timestamp: now - 1000, read: false, readAt: null },
      { id: 'older-2', type: 'agent-event', state: 'agent_stopped', paneId: '%5', session: 'work', windowIndex: 0, timestamp: now - 2000, read: false, readAt: null },
      { id: 'other', type: 'agent-event', state: 'agent_stopped', paneId: '%6', session: 'work', windowIndex: 1, timestamp: now - 500, read: false, readAt: null },
    ]));

    const store = new NotificationStore(filePath);
    expect(store.getAll().map((n) => n.id)).toEqual(['newest', 'other']);
  });

  it('exposes /dismiss, DELETE /:id, and non-blocking /read-by-window via notifications router', async () => {
    const { store } = makeStore();
    const app = express();
    app.use(express.json());
    app.use('/api/notifications', createNotificationsRouter(store));

    const blocked = store.add({
      type: 'agent-event', state: 'waiting_attention', paneId: '%1', windowId: '@1', session: 'work', windowIndex: 0,
    });
    const done = store.add({
      type: 'agent-event', state: 'agent_stopped', paneId: '%2', windowId: '@1', session: 'work', windowIndex: 0,
    });
    const other = store.add({
      type: 'agent-event', state: 'failed', paneId: '%3', windowId: '@2', session: 'work', windowIndex: 1,
    });

    // read-by-window clears finished %2 while preserving active blocking %1
    const r1 = await request(app)
      .post('/api/notifications/read-by-window')
      .send({ session: 'work', windowIndex: 0, windowId: '@1' })
      .expect(200);
    expect(r1.body.data).toEqual({ count: 1, removedIds: [done.id] });
    expect(store.getAll().map((n) => n.id)).toEqual([other.id, blocked.id]);

    // dismiss removes targeted paneId/ids
    const r2 = await request(app)
      .post('/api/notifications/dismiss')
      .send({ paneId: '%1' })
      .expect(200);
    expect(r2.body.data).toEqual({ count: 1, removedIds: [blocked.id] });

    // DELETE /:id removes single notice and 404s on missing id
    await request(app).delete(`/api/notifications/${other.id}`).expect(200);
    expect(store.getAll()).toHaveLength(0);
    await request(app).delete(`/api/notifications/${other.id}`).expect(404);
  });
});
