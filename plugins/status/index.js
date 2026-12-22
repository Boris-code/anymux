// `ctx.status`: the /ws/status socket every open page keeps (lib/monitor.js).
//
// It polls tmux for completion and activity, and relays what other plugins
// announce as events:
//   status/workspace-changed (revision)   a workspace mutation
//   status/server-status (status)         a server's health changed
//   status/notifications (notifications)       new notices from agent events
//   status/notifications-change (change)       notification removal/read/clear sync
//   status/event (event)                       anything else for open pages (`anymux open`)

import { join } from 'node:path';
import { Router } from 'express';
import { StatusMonitor } from '../../lib/monitor.js';

export const name = 'status';

export const inject = ['launch', 'http'];

function parseWsControlMessage(raw) {
  if (typeof raw === 'string') return JSON.parse(raw);
  if (Buffer.isBuffer(raw)) return JSON.parse(raw.toString('utf8'));
  if (Array.isArray(raw)) return JSON.parse(Buffer.concat(raw).toString('utf8'));
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    const buf = raw instanceof ArrayBuffer
      ? Buffer.from(raw)
      : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    return JSON.parse(buf.toString('utf8'));
  }
  return null;
}

export function apply(ctx) {
  // Notices and agent hook state are optional: the socket carries workspace
  // changes and server health with or without them.
  const monitor = new StatusMonitor({
    statePath: ctx.launch?.configDir ? join(ctx.launch.configDir, 'agent-status-cache.json') : null,
    onServerRestart: (info) => ctx.emit('status/tmux-restarted', info),
    onServerInstance: (instanceId) => ctx.emit('status/tmux-instance', instanceId),
    onAgentState: (ev) => ctx.emit('status/agent-state', ev),
  });
  ctx.inject(['notifications'], (ctx) => {
    ctx.effect(() => monitor.useNotificationStore(ctx.notifications), 'status.notifications');
  });
  ctx.inject(['agentEvents'], (ctx) => {
    ctx.effect(() => monitor.useAgentEvents(ctx.agentEvents), 'status.agent-events');
  });

  ctx.on('status/workspace-changed', (revision) => monitor.broadcastWorkspaceChanged(revision));
  ctx.on('status/server-status', (status) => monitor.broadcastServerStatus(status));
  ctx.on('status/notifications', (notifications) => monitor.broadcastNotifications(notifications));
  ctx.on('status/notifications-change', (change) => monitor.broadcastNotificationChange(change));
  ctx.on('status/event', (event) => monitor.broadcastEvent(event));
  ctx.on('status/agent-state', (ev) => monitor.handleAgentEvent(ev));

  const router = Router();
  router.get('/', (_req, res) => {
    res.json({ success: true, data: monitor.getAgentStatus(), error: null });
  });
  router.post('/ack', (req, res) => {
    monitor.acknowledgePane(req.body || {});
    res.json({ success: true, data: null, error: null });
  });
  ctx.http.mount('/api/agent-status', router);

  const sockets = new Set();
  ctx.http.websocket('/ws/status', ({ ws }) => {
    sockets.add(ws);
    monitor.subscribe(ws);
    ws.on('message', (raw) => {
      try {
        const msg = parseWsControlMessage(raw);
        if (msg && msg.type === 'perf-sub') {
          monitor.setPerfSubscription(ws, {
            active: msg.active !== false,
            hidden: Boolean(msg.hidden),
          });
        }
      } catch {
        // Ignore malformed or non-JSON control messages on /ws/status.
      }
    });
    ws.on('close', () => {
      sockets.delete(ws);
      monitor.unsubscribe(ws);
    });
  });

  ctx.effect(() => {
    monitor.start(ctx.launch.pollInterval);
    return () => {
      monitor.stop();
      for (const ws of sockets) ws.close(1001, 'Server shutting down');
    };
  }, 'status.monitor');

  ctx.provide('status', monitor);
}
