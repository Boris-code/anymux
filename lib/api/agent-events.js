import { Router } from 'express';
import { requireSameOrigin } from './same-origin.js';
import {
  DEFAULT_STEP_DELAY_MS,
  ENTER_KEY,
  ESCAPE_KEY,
  buildQuestionAnswerKeys,
  parseInteractivePromptCard,
  requiresTerminalForQuestion,
  resolveApprovalKeys,
  sendPacedKeysToPane,
  validateSafeMenuKey,
} from '../agent-hooks/interactive-reply.js';

const PANE_ID_RE = /^%\d+$/;
const ALLOWED_INTERACTIVE_KINDS = new Set(['approval', 'question', 'trust', 'menu']);

function isWaitingPaneState(stateObj) {
  if (!stateObj || typeof stateObj !== 'object') return false;
  const status = String(stateObj.status || '').toLowerCase();
  const state = String(stateObj.state || '').toLowerCase();
  return status === 'permission' || state === 'waiting_attention';
}

function sendError(res, status, code, error) {
  res.status(status).json({
    success: false,
    ok: false,
    code,
    error,
  });
}

function resolveWaitingState(hookState, monitorState) {
  const hookWaiting = isWaitingPaneState(hookState);
  const monitorWaiting = isWaitingPaneState(monitorState);
  if (hookWaiting) {
    return {
      waiting: true,
      effective: {
        ...(monitorState && typeof monitorState === 'object' ? monitorState : {}),
        ...hookState,
        interactivePrompt: hookState.interactivePrompt || monitorState?.interactivePrompt || '',
        interactiveKind: hookState.interactiveKind || monitorState?.interactiveKind || '',
        toolName: hookState.toolName || monitorState?.toolName || '',
        reason: hookState.reason || monitorState?.reason || '',
        agentType: hookState.agentType || monitorState?.agentType || hookState.source || '',
      },
      hookWaiting,
      monitorWaiting,
    };
  }
  if (!hookState && monitorWaiting) {
    return {
      waiting: true,
      effective: { ...monitorState },
      hookWaiting,
      monitorWaiting,
    };
  }
  if (
    hookState
    && monitorWaiting
    && monitorState.source === 'screen'
    && Number(monitorState.updatedAt || 0) >= Number(hookState.updatedAt || 0)
  ) {
    return {
      waiting: true,
      effective: { ...monitorState },
      hookWaiting,
      monitorWaiting,
    };
  }
  return { waiting: false, effective: null, hookWaiting, monitorWaiting };
}

export function createAgentEventsRouter(
  agentEvents,
  {
    onNotifications = null,
    onEvent = null,
    validateEvent = null,
    getTmux = null,
    tmux = null,
    getServerInstance = null,
    getPaneStatus = null,
    onInteractiveReply = null,
    stepDelayMs = DEFAULT_STEP_DELAY_MS,
  } = {},
) {
  const router = Router();

  router.post('/', async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ success: false, data: null, error: 'JSON object body required' });
      return;
    }

    let payload = body;
    if (typeof validateEvent === 'function') {
      try {
        const check = await validateEvent(body);
        if (check?.ignore) {
          res.json({
            success: true,
            data: {
              ignored: true,
              reason: check.reason || 'ignored',
              duplicate: false,
              event: null,
              notification: null,
            },
            error: null,
          });
          return;
        }
        if (check?.patch && typeof check.patch === 'object') {
          payload = { ...body, ...check.patch };
        }
      } catch {
        // Validation errors must not fail hook delivery silently inside client CLIs.
      }
    }

    const result = agentEvents.ingest(payload);
    if (result.notification && typeof onNotifications === 'function') {
      onNotifications([result.notification]);
    }
    if (typeof onEvent === 'function') {
      try { Promise.resolve(onEvent(result, payload)).catch(() => {}); } catch { /* background hook */ }
    }
    res.json({
      success: true,
      data: {
        duplicate: result.duplicate,
        event: result.event,
        notification: result.notification,
      },
      error: null,
    });
  });

  router.post('/interactive-reply', requireSameOrigin, async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendError(res, 400, 'invalid_body', 'JSON object body required');
      return;
    }

    const {
      paneId,
      serverInstance,
      baselineUpdatedAt,
      baselineStateStartedAt,
      kind,
      decision,
      selections,
      choiceSend,
      text,
    } = body;

    if (typeof paneId !== 'string' || !PANE_ID_RE.test(paneId)) {
      sendError(res, 400, 'invalid_pane', '无效的窗格 ID');
      return;
    }

    const normalizedKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
    if (!ALLOWED_INTERACTIVE_KINDS.has(normalizedKind)) {
      sendError(res, 400, 'invalid_kind', '不支持的交互类型');
      return;
    }

    if (
      (normalizedKind === 'trust' || normalizedKind === 'menu')
      && choiceSend !== undefined
      && choiceSend !== null
      && choiceSend !== ''
      && !validateSafeMenuKey(choiceSend)
    ) {
      sendError(res, 400, 'unsafe_key', '不允许的按键序列');
      return;
    }

    const resolvedTmux = typeof getTmux === 'function' ? getTmux() : tmux;
    let liveServerInstance = null;
    if (typeof getServerInstance === 'function') {
      liveServerInstance = await Promise.resolve(getServerInstance()).catch(() => null);
    } else if (resolvedTmux && typeof resolvedTmux.getServerInstance === 'function') {
      liveServerInstance = await Promise.resolve(resolvedTmux.getServerInstance()).catch(() => null);
    }

    const reqServerInstance = typeof serverInstance === 'string' ? serverInstance.trim() : '';
    if (reqServerInstance && (!liveServerInstance || liveServerInstance !== reqServerInstance)) {
      sendError(res, 409, 'stale_instance', '原窗格已随 tmux 重启失效，已阻止写入');
      return;
    }

    const hookState = typeof agentEvents?.getPaneState === 'function' ? (agentEvents.getPaneState(paneId) || null) : null;
    const monitorState = typeof getPaneStatus === 'function' ? (getPaneStatus(paneId) || null) : null;
    const { waiting, effective, hookWaiting, monitorWaiting } = resolveWaitingState(hookState, monitorState);

    if (!waiting || !effective) {
      sendError(res, 409, 'stale_prompt', '该提示已过期或已处理，已阻止写入');
      return;
    }

    const hasBaselineStateStartedAt = baselineStateStartedAt !== undefined
      && baselineStateStartedAt !== null
      && baselineStateStartedAt !== ''
      && baselineStateStartedAt !== 0;
    const hasBaselineUpdatedAt = baselineUpdatedAt !== undefined
      && baselineUpdatedAt !== null
      && baselineUpdatedAt !== ''
      && baselineUpdatedAt !== 0;

    const knownStarted = [];
    if (hookWaiting && Number.isFinite(Number(hookState?.stateStartedAt)) && Number(hookState.stateStartedAt) > 0) {
      knownStarted.push(Number(hookState.stateStartedAt));
    }
    if (monitorWaiting && Number.isFinite(Number(monitorState?.stateStartedAt)) && Number(monitorState.stateStartedAt) > 0) {
      knownStarted.push(Number(monitorState.stateStartedAt));
    }

    let verifiedByStateStartedAt = false;
    if (hasBaselineStateStartedAt) {
      const baseStart = Number(baselineStateStartedAt);
      if (!Number.isFinite(baseStart) || baseStart < 0) {
        sendError(res, 409, 'stale_prompt', '该提示已过期或已处理，已阻止写入');
        return;
      }
      if (baseStart > 0 && knownStarted.length > 0) {
        if (!knownStarted.includes(baseStart)) {
          sendError(res, 409, 'stale_prompt', '该提示已过期或已处理，已阻止写入');
          return;
        }
        verifiedByStateStartedAt = true;
      }
    }

    if (!verifiedByStateStartedAt && hasBaselineUpdatedAt) {
      const baseUpd = Number(baselineUpdatedAt);
      const knownUpdated = [];
      if (hookWaiting && Number.isFinite(Number(hookState?.updatedAt)) && Number(hookState.updatedAt) > 0) {
        knownUpdated.push(Number(hookState.updatedAt));
      }
      if (monitorWaiting && Number.isFinite(Number(monitorState?.updatedAt)) && Number(monitorState.updatedAt) > 0) {
        knownUpdated.push(Number(monitorState.updatedAt));
      }
      if (!Number.isFinite(baseUpd) || baseUpd < 0 || (baseUpd > 0 && knownUpdated.length > 0 && !knownUpdated.includes(baseUpd))) {
        sendError(res, 409, 'stale_prompt', '该提示已过期或已处理，已阻止写入');
        return;
      }
    }

    const agentType = effective.agentType || effective.source || '';
    const interactivePrompt = effective.interactivePrompt || '';
    const interactiveKind = effective.interactiveKind || '';
    const toolName = effective.toolName || '';
    const reason = effective.reason || '';
    const asyncAttention = Boolean(effective.asyncAttention || hookState?.asyncAttention || monitorState?.asyncAttention);
    const card = parseInteractivePromptCard(interactivePrompt, {
      agentType,
      toolName,
      interactiveKind,
      reason,
    });

    let keyGroups = null;

    if (normalizedKind === 'approval') {
      const normDecision = typeof decision === 'string' ? decision.trim().toLowerCase() : '';
      if (normDecision !== 'allow' && normDecision !== 'deny') {
        sendError(res, 400, 'invalid_decision', 'decision 必须为 allow 或 deny');
        return;
      }
      keyGroups = resolveApprovalKeys(agentType, normDecision);
    } else if (normalizedKind === 'trust') {
      if (typeof choiceSend === 'string' && choiceSend.length > 0) {
        keyGroups = [{ raw: choiceSend }];
      } else {
        const normDecision = typeof decision === 'string' && decision.trim()
          ? decision.trim().toLowerCase()
          : 'allow';
        if (normDecision !== 'allow' && normDecision !== 'deny') {
          sendError(res, 400, 'invalid_decision', 'decision 必须为 allow 或 deny');
          return;
        }
        if (normDecision === 'deny') {
          keyGroups = [{ raw: ESCAPE_KEY }];
        } else if (card?.kind === 'trust' && card.folderTrust) {
          if (!card.folderTrust.trustSend) {
            sendError(res, 422, 'terminal_required', '该 Agent 需在终端中直接回答');
            return;
          }
          keyGroups = [{ raw: card.folderTrust.trustSend }];
        } else {
          keyGroups = [{ raw: ENTER_KEY }];
        }
      }
    } else if (normalizedKind === 'menu') {
      if (typeof choiceSend === 'string' && choiceSend.length > 0) {
        keyGroups = [{ raw: choiceSend }];
      } else if (typeof decision === 'string' && decision.trim().toLowerCase() === 'deny') {
        keyGroups = [{ raw: ESCAPE_KEY }];
      } else {
        sendError(res, 400, 'missing_choice', '缺少安全菜单按键 choiceSend');
        return;
      }
    } else if (normalizedKind === 'question') {
      if (requiresTerminalForQuestion(agentType)) {
        sendError(res, 422, 'terminal_required', '该 Agent 需在终端中直接回答');
        return;
      }
      const normDecision = typeof decision === 'string' ? decision.trim().toLowerCase() : '';
      const cleanText = typeof text === 'string' ? text.trim() : '';
      if (normDecision === 'deny') {
        keyGroups = [{ raw: ESCAPE_KEY }];
      } else if (Array.isArray(selections) && selections.length > 0) {
        const built = buildQuestionAnswerKeys({
          agentType,
          interactivePrompt,
          selections,
          asyncAttention,
        });
        if (built.requiresTerminal) {
          sendError(res, 422, 'terminal_required', '该 Agent 需在终端中直接回答');
          return;
        }
        if (built.keys.length > 0) {
          keyGroups = built.keys;
        } else if (cleanText) {
          keyGroups = [{ text: cleanText }, { raw: ENTER_KEY }];
        } else {
          const fallbackOther = selections
            .map((sel) => (typeof sel?.other === 'string' ? sel.other.trim() : ''))
            .filter(Boolean)
            .join('\n');
          if (fallbackOther) {
            keyGroups = [{ text: fallbackOther }, { raw: ENTER_KEY }];
          } else {
            sendError(res, 400, 'empty_answer', '请先选择或输入回答内容');
            return;
          }
        }
      } else if (cleanText) {
        if (card?.kind === 'question' && card.questions.length > 0) {
          const built = buildQuestionAnswerKeys({
            agentType,
            interactivePrompt,
            selections: [{ indices: [], other: cleanText }],
            asyncAttention,
          });
          if (built.requiresTerminal) {
            sendError(res, 422, 'terminal_required', '该 Agent 需在终端中直接回答');
            return;
          }
          keyGroups = built.keys.length > 0 ? built.keys : [{ text: cleanText }, { raw: ENTER_KEY }];
        } else {
          keyGroups = [{ text: cleanText }, { raw: ENTER_KEY }];
        }
      } else {
        sendError(res, 400, 'empty_answer', '请先选择或输入回答内容');
        return;
      }
    }

    if (!resolvedTmux || typeof resolvedTmux.run !== 'function') {
      sendError(res, 503, 'tmux_unavailable', 'tmux 服务不可用');
      return;
    }

    try {
      await sendPacedKeysToPane(resolvedTmux, paneId, keyGroups, { stepDelayMs });
    } catch (error) {
      const msg = String(error?.stderr || error?.message || '');
      if (/can't find pane|no server running/i.test(msg)) {
        sendError(res, 404, 'pane_not_found', '目标窗格已不存在');
        return;
      }
      if (error?.code === 'PANE_IN_MODE') {
        sendError(res, 409, 'pane_in_mode', '窗格正处于复制模式（滚动查看历史），先按 q 退出再试');
        return;
      }
      if (/exceeds/i.test(msg)) {
        sendError(res, 400, 'invalid_payload', msg);
        return;
      }
      sendError(res, 500, 'send_failed', msg || '发送按键失败');
      return;
    }

    const now = Date.now();
    let optimisticEvent = null;
    const clearedExisting = typeof agentEvents?.clearStalePermission === 'function'
      ? agentEvents.clearStalePermission(paneId, 'working')
      : false;

    if (clearedExisting) {
      const updated = agentEvents.getPaneState?.(paneId);
      optimisticEvent = {
        paneId,
        agentType: updated?.agentType || agentType || '',
        source: updated?.source || agentType || 'agent',
        origin: updated?.origin || 'hook',
        event: 'interactive_reply',
        state: 'agent_running',
        status: 'working',
        session: updated?.session || effective.session || effective.sessionName || '',
        windowId: updated?.windowId || effective.windowId || '',
        ...(liveServerInstance ? { serverInstance: liveServerInstance } : {}),
        timestamp: now,
      };
    } else if (typeof agentEvents?.ingest === 'function') {
      const ingested = agentEvents.ingest({
        paneId,
        agent: agentType || 'agent',
        source: agentType || 'agent',
        event: 'agent_running',
        state: 'agent_running',
        session: effective.session || effective.sessionName || '',
        windowId: effective.windowId || '',
        ...(liveServerInstance ? { serverInstance: liveServerInstance } : {}),
      }, { notify: false });
      optimisticEvent = ingested?.event || null;
    } else if (typeof agentEvents?.recordEvent === 'function') {
      agentEvents.recordEvent({
        paneId,
        agent: agentType || 'agent',
        event: 'agent_running',
        state: 'agent_running',
      });
    } else if (typeof agentEvents?.recordTerminalInput === 'function') {
      agentEvents.recordTerminalInput(paneId, keyGroups);
    }

    agentEvents?.notificationStore?.markReadByPane?.(paneId);

    if (!optimisticEvent) {
      optimisticEvent = {
        paneId,
        agentType: agentType || '',
        source: agentType || 'agent',
        event: 'interactive_reply',
        state: 'agent_running',
        status: 'working',
        session: effective.session || effective.sessionName || '',
        windowId: effective.windowId || '',
        ...(liveServerInstance ? { serverInstance: liveServerInstance } : {}),
        timestamp: now,
      };
    }

    if (typeof onInteractiveReply === 'function') {
      try {
        Promise.resolve(onInteractiveReply(optimisticEvent, { paneId, kind: normalizedKind, keyGroups })).catch(() => {});
      } catch {
        /* ignore listener errors */
      }
    }

    res.json({
      success: true,
      ok: true,
      paneId,
      kind: normalizedKind,
      optimisticStatus: 'working',
    });
  });

  return router;
}
