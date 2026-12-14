import express from 'express';
import { join } from 'node:path';
import { AppError, ErrorCode, handle } from '../../lib/servers/errors.js';
import { requireSameOrigin } from '../../lib/api/same-origin.js';
import { scanPorts } from '../../lib/ports.js';
import { buildPaneContext, buildWhereAmI } from '../../lib/context/spatial-layout.js';
import { AwakeLeaseManager } from '../../lib/power/awake-lease.js';
import { OrchestrationService } from '../../lib/orchestration/service.js';
import { WorkerOrchestrator } from '../../lib/orchestration/launcher.js';
import { MailboxPointerDelivery } from '../../lib/orchestration/mailbox/pointer-delivery.js';
import { MailboxNotifier } from '../../lib/orchestration/mailbox/notifier.js';
import {
  buildAliasAddressesForPane,
  extractLocalPaneId,
  normalizeAddress,
  parseServerAddress,
  resolveRecipients,
} from '../../lib/orchestration/mailbox/router.js';

export const name = 'orchestration';

export const inject = ['http', 'launch'];

function resolveCallerAddress(svc, body = {}) {
  const sourceCtx = body?.sourceContext && typeof body.sourceContext === 'object' ? body.sourceContext : {};
  const sourcePane = typeof sourceCtx.paneId === 'string' ? sourceCtx.paneId.trim() : '';
  const explicitFrom = typeof body?.from === 'string' ? body.from.trim() : '';

  if (explicitFrom) {
    const normExplicit = normalizeAddress(explicitFrom);
    if (sourcePane && sourceCtx.paneSource === 'env') {
      const owned = new Set(buildAliasAddressesForPane(sourcePane, svc.db));
      if (!owned.has(normExplicit)) {
        const err = new AppError(
          ErrorCode.PERMISSION_DENIED || 'FORBIDDEN',
          `Caller pane ${sourcePane} cannot spoof sender ${normExplicit}`,
        );
        err.status = 403;
        throw err;
      }
    }
    return normExplicit;
  }

  if (sourcePane) {
    return normalizeAddress(sourcePane);
  }

  throw new AppError(ErrorCode.VALIDATION_ERROR, 'Sender address (from or sourceContext.paneId) is required');
}

export function createContextRouter({
  getWorkspace,
  getService = () => null,
  getPaneStatuses = () => ({}),
  getDockSnapshot = () => null,
  getPortsForPanes = async () => new Map(),
  getServerId = () => 'local',
} = {}) {
  const router = express.Router();

  async function resolveContext(req, { includePorts = false } = {}) {
    const wsProvider = typeof getWorkspace === 'function' ? getWorkspace() : null;
    if (!wsProvider || typeof wsProvider.getWorkspace !== 'function') {
      const err = new AppError(ErrorCode.WORKSPACE_UNAVAILABLE || 'SERVICE_UNAVAILABLE', 'Workspace service unavailable');
      err.status = 503;
      throw err;
    }
    const workspace = await wsProvider.getWorkspace();
    const paneId = typeof req.query.pane === 'string' && req.query.pane.trim() ? req.query.pane.trim() : null;
    const svc = typeof getService === 'function' ? getService() : null;
    const dispatches = svc ? svc.listDispatches({ includeSettled: false }) : [];
    const gates = svc ? svc.mailbox.listGates({ status: 'pending' }) : [];
    const dockSnapshot = typeof getDockSnapshot === 'function' ? getDockSnapshot() : null;
    const agentStatuses = getPaneStatuses();
    const serverId = typeof getServerId === 'function' ? getServerId() : 'local';

    const ctxObj = buildPaneContext({
      workspace,
      paneId,
      agentStatuses,
      dispatches,
      gates,
      dockSnapshot,
      serverId,
    });

    if (includePorts && typeof getPortsForPanes === 'function') {
      const portsByPane = await getPortsForPanes(ctxObj.window.panes).catch(() => new Map());
      const portsObj = {};
      for (const p of ctxObj.window.panes) {
        const list = portsByPane instanceof Map ? portsByPane.get(p.id) : portsByPane?.[p.id];
        if (Array.isArray(list) && list.length) portsObj[p.id] = list;
      }
      ctxObj.ports = portsObj;
      ctxObj.self.ports = portsObj[ctxObj.self.paneId] || [];
    }

    return ctxObj;
  }

  router.get('/', handle(async (req) => {
    const includePorts = req.query.includePorts === '1' || req.query.includePorts === 'true';
    return resolveContext(req, { includePorts });
  }));

  router.get('/whereami', handle(async (req) => {
    const ctxObj = await resolveContext(req, { includePorts: false });
    return buildWhereAmI(ctxObj);
  }));

  return router;
}

export function createOrchestrationRouter(getService, options = {}) {
  const router = express.Router();
  const getNotifier = typeof options.getNotifier === 'function' ? options.getNotifier : () => null;
  const getLauncher = typeof options.getLauncher === 'function' ? options.getLauncher : () => null;
  const getAwakeLease = typeof options.getAwakeLease === 'function' ? options.getAwakeLease : () => null;
  const getPaneStatuses = typeof options.getPaneStatuses === 'function' ? options.getPaneStatuses : () => ({});
  const relayMail = typeof options.relayMail === 'function' ? options.relayMail : null;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};

  function requireLauncher() {
    const launcher = getLauncher();
    if (!launcher) {
      const err = new AppError(ErrorCode.WORKSPACE_UNAVAILABLE || 'SERVICE_UNAVAILABLE', 'Worker orchestrator unavailable');
      err.status = 503;
      throw err;
    }
    return launcher;
  }

  function createDisconnectSignal(res) {
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);
    return {
      signal: controller.signal,
      cleanup: () => res.off('close', onClose),
    };
  }

  router.get('/runs', handle(() => ({ runs: getService().listRuns() })));

  router.post('/runs', requireSameOrigin, handle((req, res) => {
    res.status(201);
    return getService().createRun(req.body || {});
  }));

  router.get('/runs/:id', handle((req) => getService().getRun(req.params.id)));

  router.get('/runs/:id/ready', handle((req) => ({
    tasks: getService().readyTasks(req.params.id),
  })));

  router.post('/tasks/:id/lease', requireSameOrigin, handle((req) => ({
    lease: getService().acquireLease(req.params.id, req.body || {}),
  })));

  router.post('/tasks/:id/heartbeat', requireSameOrigin, handle((req) => ({
    lease: getService().heartbeatLease(req.params.id, req.body?.holderId, req.body?.ttlMs),
  })));

  router.post('/tasks/:id/complete', requireSameOrigin, handle((req) => getService().completeTask(req.params.id, req.body || {})));

  /* --- Mailbox Endpoints --- */

  router.post('/mail/send', requireSameOrigin, handle(async (req, res) => {
    const svc = getService();
    const body = req.body || {};
    const fromAddr = resolveCallerAddress(svc, body);
    const dispatches = svc.listDispatches({ includeSettled: false });
    const recipients = resolveRecipients({
      to: body.to,
      fromAddr,
      dispatches,
      paneStatuses: getPaneStatuses(),
    });
    if (!recipients.length) {
      throw new AppError(ErrorCode.NOT_FOUND, `No active recipients matched "${body.to}"`);
    }

    const notifier = getNotifier();
    const launcher = getLauncher();
    const messages = [];
    const relayed = [];
    for (const toAddr of recipients) {
      const remote = parseServerAddress(toAddr);
      if (remote && remote.serverId !== 'local') {
        if (!relayMail) {
          const err = new AppError(ErrorCode.UNSUPPORTED, `Cross-node mail relay unavailable for server "${remote.serverId}"`);
          err.status = 503;
          throw err;
        }
        const remoteFrom = fromAddr.startsWith('server:') ? fromAddr : `server:local/${fromAddr}`;
        const remoteRes = await relayMail(remote.serverId, '/api/orchestration/mail/send', {
          to: remote.localAddr,
          from: remoteFrom,
          type: body.type || 'status',
          priority: body.priority || 'normal',
          subject: body.subject || '',
          body: body.body || '',
          payload: body.payload ?? null,
          runId: body.runId || '',
          threadId: body.threadId || '',
          replyTo: body.replyTo || '',
        });
        relayed.push({ serverId: remote.serverId, to_addr: toAddr, result: remoteRes });
        if (Array.isArray(remoteRes?.messages)) messages.push(...remoteRes.messages);
        continue;
      }

      if (body.autoResume !== false && launcher) {
        const localPane = extractLocalPaneId(toAddr);
        const sleepingTarget = dispatches.find((d) => d.state === 'sleeping' && (
          (localPane && d.pane_id === localPane) || (`dispatch:${d.id}` === toAddr)
        ));
        if (sleepingTarget) {
          await launcher.resumeWorker(sleepingTarget.id).catch(() => {});
        }
      }

      const msg = svc.mailbox.sendMessage({
        fromAddr,
        toAddr,
        type: body.type || 'status',
        priority: body.priority || 'normal',
        subject: body.subject || '',
        body: body.body || '',
        payload: body.payload ?? null,
        runId: body.runId || '',
        threadId: body.threadId || '',
        replyTo: body.replyTo || '',
      });
      messages.push(msg);
      notifier?.notifyMessageArrived(msg.to_addr, msg.type, { replyTo: msg.reply_to });
    }

    res.status(201);
    return {
      messages,
      count: messages.length,
      ...(relayed.length ? { relayed } : {}),
    };
  }));

  router.post('/mail/reply', requireSameOrigin, handle((req, res) => {
    const svc = getService();
    const body = req.body || {};
    const fromAddr = resolveCallerAddress(svc, body);
    const messageId = body.id || body.messageId;
    if (!messageId) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Message id (--id) is required');
    }
    const result = svc.mailbox.replyMessage({
      messageId,
      fromAddr,
      body: body.body || '',
      subject: body.subject || '',
      payload: body.payload ?? null,
    });
    getNotifier()?.notifyMessageArrived(result.message.to_addr, result.message.type, {
      replyTo: result.message.reply_to,
    });
    res.status(201);
    return result;
  }));

  router.post('/mail/ask', requireSameOrigin, handle(async (req, res) => {
    const svc = getService();
    const body = req.body || {};
    const fromAddr = resolveCallerAddress(svc, body);
    const dispatches = svc.listDispatches({ includeSettled: false });
    const recipients = resolveRecipients({
      to: body.to,
      fromAddr,
      dispatches,
      paneStatuses: getPaneStatuses(),
    });
    if (recipients.length !== 1) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, `mail ask requires a single recipient (matched ${recipients.length})`);
    }
    const asked = svc.mailbox.askQuestion({
      fromAddr,
      toAddr: recipients[0],
      question: body.question || '',
      options: body.options || [],
      runId: body.runId || '',
      dispatchId: body.dispatchId || '',
      subject: body.subject || '',
      priority: body.priority || 'high',
    });

    const notifier = getNotifier();
    notifier?.notifyMessageArrived(asked.message.to_addr, asked.message.type, {
      replyTo: asked.message.reply_to,
    });

    res.status(201);
    if (body.wait && notifier) {
      const { signal, cleanup } = createDisconnectSignal(res);
      try {
        const replyBatch = await notifier.waitForMessages({
          addr: asked.message.from_addr,
          types: ['reply'],
          replyTo: asked.message.id,
          timeoutMs: body.timeoutMs,
          signal,
        });
        return { ...asked, replyBatch };
      } finally {
        cleanup();
      }
    }
    return asked;
  }));

  router.post('/mail/check', requireSameOrigin, handle(async (req, res) => {
    const svc = getService();
    const body = req.body || {};
    const rawAddr = body.addr || body.paneId || body.sourceContext?.paneId || '';
    if (!rawAddr) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Target mailbox (--pane or --addr) is required');
    }
    const addr = normalizeAddress(rawAddr);
    const paneId = extractLocalPaneId(addr);
    const aliasAddrs = paneId ? buildAliasAddressesForPane(paneId, svc.db) : [];
    const notifier = getNotifier();

    if (body.wait && notifier) {
      const { signal, cleanup } = createDisconnectSignal(res);
      try {
        return await notifier.waitForMessages({
          addr,
          aliasAddrs,
          types: body.types || [],
          unreadOnly: body.unreadOnly !== false,
          markRead: body.markRead !== false,
          timeoutMs: body.timeoutMs,
          ackBatchId: body.ackBatchId || null,
          signal,
        });
      } finally {
        cleanup();
      }
    }

    return svc.mailbox.checkInbox({
      addr,
      aliasAddrs,
      types: body.types || [],
      unreadOnly: body.unreadOnly !== false,
      markRead: body.markRead !== false,
      limit: body.limit || 20,
      ackBatchId: body.ackBatchId || null,
    });
  }));

  router.get('/mail/inbox', handle((req) => {
    const svc = getService();
    const rawAddr = req.query.addr || req.query.paneId || '';
    if (!rawAddr) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Query parameter addr or paneId is required');
    }
    const addr = normalizeAddress(String(rawAddr));
    const paneId = extractLocalPaneId(addr);
    const aliasAddrs = paneId ? buildAliasAddressesForPane(paneId, svc.db) : [];
    const messages = svc.mailbox.listInbox({
      addr,
      aliasAddrs,
      includeRead: req.query.includeRead !== 'false',
      limit: req.query.limit || 50,
    });
    return { addr, messages };
  }));

  /* --- Decision Gate Endpoints --- */

  router.post('/gates', requireSameOrigin, handle((req, res) => {
    const svc = getService();
    const body = req.body || {};
    const gate = svc.mailbox.createGate({
      runId: body.runId || '',
      taskId: body.taskId || '',
      dispatchId: body.dispatchId || '',
      paneId: body.paneId || body.sourceContext?.paneId || '',
      title: body.title || '',
      question: body.question || '',
      options: body.options || [],
    });
    onEvent({ type: 'gate-pending', gate });
    res.status(201);
    return { gate };
  }));

  router.get('/gates', handle((req) => {
    const svc = getService();
    const gates = svc.mailbox.listGates({
      status: String(req.query.status || ''),
      runId: String(req.query.runId || ''),
    });
    return { gates };
  }));

  router.post('/gates/:id/resolve', requireSameOrigin, handle((req) => {
    const svc = getService();
    const body = req.body || {};
    const chosenOption = body.chosenOption || body.choice || '';
    const gate = svc.mailbox.resolveGate({
      gateId: req.params.id,
      chosenOption,
      rationale: body.rationale || '',
      resolvedBy: body.resolvedBy || 'user',
    });

    let wakeMessage = null;
    const targetAddr = gate.pane_id
      ? normalizeAddress(gate.pane_id)
      : (gate.dispatch_id ? `dispatch:${gate.dispatch_id}` : '');
    if (targetAddr) {
      let fromAddr = targetAddr;
      if (gate.dispatch_id) {
        const d = svc.getDispatch(gate.dispatch_id);
        if (d?.parent_pane_id) fromAddr = normalizeAddress(d.parent_pane_id);
      } else if (gate.run_id) {
        fromAddr = `run:${gate.run_id}`;
      }
      wakeMessage = svc.mailbox.sendMessage({
        fromAddr,
        toAddr: targetAddr,
        type: 'gate',
        priority: 'high',
        subject: `Gate resolved: ${gate.title}`,
        body: `Decision gate ${gate.id} resolved with choice: ${gate.chosen_option}${gate.rationale ? `\nRationale: ${gate.rationale}` : ''}`,
        payload: { gateId: gate.id, chosenOption: gate.chosen_option, rationale: gate.rationale },
        runId: gate.run_id || '',
      });
      getNotifier()?.notifyMessageArrived(wakeMessage.to_addr, 'gate', { replyTo: wakeMessage.reply_to });
    }

    onEvent({ type: 'gate-resolved', gate });
    return { gate, wakeMessage };
  }));

  /* --- Worker Orchestration & Lifecycle Endpoints --- */

  router.post('/workers/start', requireSameOrigin, handle(async (req, res) => {
    const body = req.body || {};
    const parentPaneId = body.parentPaneId || body.sourceContext?.paneId || '';
    const result = await requireLauncher().startWorker({ ...body, parentPaneId });
    res.status(201);
    return result;
  }));

  router.get('/workers', handle((req) => {
    const svc = getService();
    const statuses = getPaneStatuses();
    const workers = svc.listDispatches({
      runId: String(req.query.runId || ''),
      parentPaneId: String(req.query.parentPaneId || ''),
      state: String(req.query.state || ''),
      includeSettled: req.query.includeSettled === 'true' || req.query.includeSettled === '1',
    }).map((w) => ({
      ...w,
      agentStatus: w.pane_id ? (statuses?.[w.pane_id] || null) : null,
    }));
    return { workers };
  }));

  router.get('/workers/:id', handle((req) => {
    const svc = getService();
    const worker = svc.getDispatch(req.params.id);
    if (!worker) throw new AppError(ErrorCode.NOT_FOUND, `Worker ${req.params.id} not found`);
    const statuses = getPaneStatuses();
    return {
      worker: {
        ...worker,
        agentStatus: worker.pane_id ? (statuses?.[worker.pane_id] || null) : null,
      },
    };
  }));

  router.get('/workers/:id/read', handle(async (req) => requireLauncher().readWorker(req.params.id, {
    lines: req.query.lines ? Number(req.query.lines) : 80,
  })));

  router.patch('/workers/:id', requireSameOrigin, handle((req) => {
    const svc = getService();
    const body = req.body || {};
    const updated = svc.updateDispatch(req.params.id, {
      ...(body.checkpointText !== undefined ? { checkpointText: body.checkpointText } : {}),
      ...(body.checkpointStatus !== undefined ? { checkpointStatus: body.checkpointStatus } : {}),
      ...(body.keepOpen !== undefined ? { keepOpen: body.keepOpen } : {}),
      ...(body.unreadAttention !== undefined ? { unreadAttention: body.unreadAttention } : {}),
      ...(body.state !== undefined ? { state: body.state } : {}),
    });
    onEvent({ type: 'team-updated', action: 'updated', dispatch: updated });
    return { worker: updated };
  }));

  router.post('/workers/:id/stop', requireSameOrigin, handle(async (req) => requireLauncher().stopWorker(req.params.id, {
    killPane: req.body?.killPane !== false,
  })));

  router.post('/workers/:id/sleep', requireSameOrigin, handle(async (req) => requireLauncher().sleepWorker(req.params.id)));

  router.post('/workers/:id/resume', requireSameOrigin, handle(async (req) => requireLauncher().resumeWorker(req.params.id, {
    sessionId: req.body?.sessionId || null,
  })));

  router.post('/workers/:id/join', requireSameOrigin, handle(async (req) => {
    const body = req.body || {};
    return requireLauncher().joinWorker(req.params.id, {
      targetPaneId: body.targetPaneId || body.sourceContext?.paneId || null,
      direction: body.direction || 'right',
      size: body.size ?? null,
    });
  }));

  router.post('/workers/:id/break', requireSameOrigin, handle(async (req) => requireLauncher().breakWorker(req.params.id)));

  router.post('/workers/:id/approve', requireSameOrigin, handle(async (req) => {
    const body = req.body || {};
    return requireLauncher().approveWorker(req.params.id, {
      allow: body.allow !== false,
      key: body.key ?? null,
    });
  }));

  router.post('/checkpoint', requireSameOrigin, handle((req) => {
    const body = req.body || {};
    return requireLauncher().updateCheckpoint({
      paneId: body.paneId || body.sourceContext?.paneId || '',
      dispatchId: body.dispatchId || '',
      status: body.status || '',
      comment: body.comment || '',
      unreadAttention: body.unreadAttention,
    });
  }));

  router.post('/panes/:paneId/wait', requireSameOrigin, handle(async (req, res) => {
    const body = req.body || {};
    const { signal, cleanup } = createDisconnectSignal(res);
    try {
      return await requireLauncher().waitForPane({
        paneId: req.params.paneId,
        target: body.target || body.for || 'idle',
        timeoutMs: body.timeoutMs,
        pollIntervalMs: body.pollIntervalMs,
        signal,
      });
    } finally {
      cleanup();
    }
  }));

  router.get('/power', handle(() => {
    const lease = getAwakeLease();
    return lease ? lease.status() : { active: false, holdingKeys: [], supported: false, pid: null };
  }));

  return router;
}

export function apply(ctx) {
  let service = null;
  let pointerDelivery = null;
  let notifier = null;
  let launcher = null;
  let awakeLease = null;
  let tmuxApi = null;
  let workspaceSvc = null;
  let dockSvc = null;
  let agentEventsSvc = null;
  let statusSvc = null;
  let hubLinksSvc = null;

  ctx.inject(['tmux'], (innerCtx) => {
    tmuxApi = innerCtx.tmux;
    if (launcher) launcher.tmux = tmuxApi;
    innerCtx.effect(() => () => {
      if (tmuxApi === innerCtx.tmux) {
        tmuxApi = null;
        if (launcher && launcher.tmux === innerCtx.tmux) launcher.tmux = null;
      }
    }, 'orchestration.tmux');
  });
  ctx.inject(['workspace'], (innerCtx) => {
    workspaceSvc = innerCtx.workspace;
    if (launcher) launcher.workspace = workspaceSvc;
    innerCtx.effect(() => () => {
      if (workspaceSvc === innerCtx.workspace) {
        workspaceSvc = null;
        if (launcher && launcher.workspace === innerCtx.workspace) launcher.workspace = null;
      }
    }, 'orchestration.workspace');
  });
  ctx.inject(['dock'], (innerCtx) => {
    dockSvc = innerCtx.dock;
    innerCtx.effect(() => () => {
      if (dockSvc === innerCtx.dock) dockSvc = null;
    }, 'orchestration.dock');
  });
  ctx.inject(['agentEvents'], (innerCtx) => {
    agentEventsSvc = innerCtx.agentEvents;
    innerCtx.effect(() => () => {
      if (agentEventsSvc === innerCtx.agentEvents) agentEventsSvc = null;
    }, 'orchestration.agentEvents');
  });
  ctx.inject(['status'], (innerCtx) => {
    statusSvc = innerCtx.status;
    innerCtx.effect(() => () => {
      if (statusSvc === innerCtx.status) statusSvc = null;
    }, 'orchestration.status');
  });
  ctx.inject(['hubLinks'], (innerCtx) => {
    hubLinksSvc = innerCtx.hubLinks;
    innerCtx.effect(() => () => {
      if (hubLinksSvc === innerCtx.hubLinks) hubLinksSvc = null;
    }, 'orchestration.hubLinks');
  });

  ctx.on?.('status/agent-state', (ev) => {
    if (ev?.paneId) {
      pointerDelivery?.observePaneState(ev.paneId, ev);
      launcher?.observePaneState(ev.paneId, ev);
    }
  });

  ctx.effect(() => {
    service = new OrchestrationService({ dbPath: join(ctx.launch.configDir, 'orchestration.sqlite') });
    awakeLease = new AwakeLeaseManager({
      enabled: process.env.ANYMUX_AWAKE_LEASE !== '0',
    });
    const getPaneState = (paneId) => {
      const fromEvents = agentEventsSvc?.getPaneState?.(paneId);
      if (fromEvents) return fromEvents;
      const snap = statusSvc?.getAgentStatus?.();
      return snap?.panes?.[paneId] || null;
    };
    pointerDelivery = new MailboxPointerDelivery({
      store: service.mailbox,
      getPaneState,
      getWaiters: (addr) => notifier?.getWaiters(addr),
      writePointer: async (paneId, line) => {
        if (!tmuxApi?.prefillText) throw new Error('tmux.prefillText unavailable');
        await tmuxApi.prefillText(paneId, line);
      },
      sendEnter: async (paneId) => {
        if (tmuxApi?.sendEnter) await tmuxApi.sendEnter(paneId);
        else if (tmuxApi?.run) await tmuxApi.run(['send-keys', '-t', paneId, 'Enter']);
      },
      capturePane: async (paneId) => (tmuxApi?.capturePane ? tmuxApi.capturePane(paneId) : ''),
    });
    notifier = new MailboxNotifier({
      store: service.mailbox,
      pointerDelivery,
      onEvent: (ev) => ctx.emit?.('status/event', ev),
    });
    launcher = new WorkerOrchestrator({
      service,
      tmux: tmuxApi,
      workspace: workspaceSvc,
      getPaneStatuses: () => statusSvc?.getAgentStatus?.()?.panes || {},
      getPaneState,
      notifier,
      pointerDelivery,
      awakeLease,
      configDir: ctx.launch.configDir,
      onEvent: (ev) => ctx.emit?.('status/event', ev),
    });
    launcher.startReaper();

    return () => {
      launcher?.dispose();
      notifier?.dispose();
      pointerDelivery?.dispose();
      awakeLease?.dispose();
      service?.close();
      launcher = null;
      awakeLease = null;
      notifier = null;
      pointerDelivery = null;
      service = null;
    };
  }, 'orchestration.db');

  ctx.http.mount('/api/orchestration', createOrchestrationRouter(() => service, {
    getNotifier: () => notifier,
    getLauncher: () => launcher,
    getAwakeLease: () => awakeLease,
    getPaneStatuses: () => statusSvc?.getAgentStatus?.()?.panes || {},
    relayMail: async (serverId, path, payload) => {
      if (!hubLinksSvc) {
        const err = new AppError(ErrorCode.UNSUPPORTED, 'Cross-node mail relay requires Hub links');
        err.status = 503;
        throw err;
      }
      return hubLinksSvc.link(serverId).requestJson('POST', path, payload);
    },
    onEvent: (ev) => ctx.emit?.('status/event', ev),
  }));
  ctx.http.mount('/api/context', createContextRouter({
    getWorkspace: () => workspaceSvc,
    getService: () => service,
    getPaneStatuses: () => statusSvc?.getAgentStatus?.()?.panes || {},
    getDockSnapshot: () => dockSvc?.getSnapshot?.() || null,
    getPortsForPanes: async (panes) => {
      if (!tmuxApi?.run) return new Map();
      const out = await tmuxApi.run(['list-panes', '-a', '-F', '#{pane_id}:#{pane_pid}']).catch(() => '');
      const ids = new Set((panes || []).map((p) => p.id));
      const pidMap = new Map();
      for (const line of String(out || '').split('\n')) {
        const [pidPane, rawPid] = line.trim().split(':');
        const num = Number(rawPid);
        if (ids.has(pidPane) && Number.isFinite(num) && num > 0) pidMap.set(pidPane, num);
      }
      return pidMap.size ? scanPorts(pidMap) : new Map();
    },
  }));
  ctx.provide('orchestration', {
    getService: () => service,
    getNotifier: () => notifier,
    getPointerDelivery: () => pointerDelivery,
    getLauncher: () => launcher,
    getAwakeLease: () => awakeLease,
  });
  ctx.inject(['ui'], (innerCtx) => innerCtx.ui.contribute(new URL('./client/page.json', import.meta.url)));
}
