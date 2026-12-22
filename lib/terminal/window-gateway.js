/** WebSocket gateway for multiplexed multi-pane binary window streams (`/ws/window-stream/:windowId`). */
import { AppError, ErrorCode } from '../servers/errors.js';
import { MAX_DIMENSION, MAX_HELD_INPUT_BYTES, MAX_INPUT_BYTES, outputFrameOptions } from './protocol.js';
import { validControlSize } from './control-pool.js';
import { parseWindowStreamTarget } from './window-protocol.js';

function decodeClientInput(message) {
  if (typeof message.data !== 'string') throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid terminal input');
  let input = message.data;
  if (message.encoding === 'base64') {
    if (input.length > 4 * Math.ceil(MAX_INPUT_BYTES / 3)
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid terminal input encoding');
    }
    input = Buffer.from(input, 'base64');
  } else if (message.encoding !== undefined) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Unsupported terminal input encoding');
  }
  if (Buffer.byteLength(input) > MAX_INPUT_BYTES) throw new AppError(ErrorCode.VALIDATION_ERROR, 'Terminal input exceeded its limit');
  return input;
}

export class WindowStreamGateway {
  constructor({ pool, parseTarget = parseWindowStreamTarget }) {
    this.pool = pool;
    this.parseTarget = parseTarget;
  }

  async handle(ws, pathname, query) {
    let lease = null, detached = false, earlyBytes = 0, pongTimer = null, ackEnabled = false, streamTarget = null;
    const early = [];
    const deflate = ws.extensions === undefined ? true : String(ws.extensions).includes('permessage-deflate');
    const frameOpts = (payload) => (deflate ? outputFrameOptions(payload) : { compress: false });

    const send = frame => {
      if (ws.readyState !== ws.OPEN) return;
      const maxBuffered = ackEnabled ? 8 * 1024 * 1024 : MAX_HELD_INPUT_BYTES;
      if (ws.bufferedAmount > maxBuffered) {
        ws.close(1013, 'window stream backpressure');
        throw new AppError(ErrorCode.CONNECTION_LIMIT, 'The terminal window is too slow');
      }
      if (Buffer.isBuffer(frame)) {
        ws.send(frame, { binary: true, ...frameOpts(frame) });
      } else {
        const data = JSON.stringify(frame);
        ws.send(data, frameOpts(data));
      }
    };

    const fail = error => {
      const safe = error instanceof AppError ? error : new AppError(ErrorCode.INTERNAL, 'Window stream failed');
      try { send({ type: 'error', code: safe.code, message: safe.message, retryable: safe.retryable }); } catch { /* closed on backpressure */ }
      if (ws.readyState === ws.OPEN) ws.close(safe.retryable ? 1011 : 1008, safe.code);
    };

    const dispatch = async raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (!message || !lease || detached) return;

      switch (message.type) {
        case 'input': {
          const input = decodeClientInput(message);
          let meta;
          if (Number.isInteger(message.seq) && message.seq >= 0) {
            meta = {
              clientId: streamTarget?.clientId || 'ws-client',
              seq: message.seq,
              onAck: (ack) => {
                try {
                  send({ type: 'input-ack', paneId: message.paneId, seq: message.seq, duplicate: Boolean(ack?.duplicate) });
                } catch { /* ignore send errors after close */ }
              },
            };
          }
          await lease.input(message.paneId, input, meta);
          break;
        }
        case 'resize-window':
          if (!validControlSize(message.cols, message.rows)) throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid terminal window grid');
          await lease.resizeWindow(message.cols, message.rows);
          break;
        case 'resize-pane-size': {
          const { cols, rows } = message;
          const hasCols = cols !== undefined;
          const hasRows = rows !== undefined;
          if ((!hasCols && !hasRows)
            || (hasCols && (!Number.isInteger(cols) || cols < 1 || cols > MAX_DIMENSION))
            || (hasRows && (!Number.isInteger(rows) || rows < 1 || rows > MAX_DIMENSION))) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane dimensions');
          }
          await lease.resizePaneSize(message.paneId, { cols, rows });
          break;
        }
        case 'resize-pane-batch': {
          const resizes = message.resizes;
          if (!Array.isArray(resizes) || resizes.length < 1 || resizes.length > 4) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane resize batch');
          }
          const clean = resizes.map((item) => {
            const cols = item?.cols;
            const rows = item?.rows;
            const hasCols = cols !== undefined;
            const hasRows = rows !== undefined;
            if ((!hasCols && !hasRows)
              || (hasCols && (!Number.isInteger(cols) || cols < 1 || cols > MAX_DIMENSION))
              || (hasRows && (!Number.isInteger(rows) || rows < 1 || rows > MAX_DIMENSION))) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane dimensions');
            }
            return { paneId: item.paneId, ...(hasCols ? { cols } : {}), ...(hasRows ? { rows } : {}) };
          });
          await lease.resizePaneBatch(clean);
          break;
        }
        case 'resize-splits': {
          const adjustments = message.adjustments;
          if (!Array.isArray(adjustments) || adjustments.length < 1 || adjustments.length > 8) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid split resize adjustments');
          }
          const clean = adjustments.map((item) => {
            const path = item?.path;
            const index = item?.index;
            const dir = item?.dir;
            const delta = item?.delta;
            if (!Array.isArray(path) || path.length > 16
              || path.some(seg => !Number.isInteger(seg) || seg < 0 || seg > 64)
              || !Number.isInteger(index) || index < 0 || index > 64
              || (dir !== 'row' && dir !== 'col')
              || !Number.isInteger(delta) || delta === 0 || Math.abs(delta) > MAX_DIMENSION) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid split resize adjustment');
            }
            return { path: [...path], index, dir, delta };
          });
          if (message.layoutSig !== undefined && message.layoutSig !== null
            && (typeof message.layoutSig !== 'string' || message.layoutSig.length > 2048)) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid layout signature');
          }
          const layoutSig = typeof message.layoutSig === 'string' ? message.layoutSig : null;
          await lease.resizeSplits(clean, { layoutSig });
          break;
        }
        case 'select-pane':
          await lease.selectPane(message.paneId);
          break;
        case 'zoom-pane':
          await lease.zoomPane(message.paneId, message.zoomed);
          break;
        case 'stage-switch': {
          if (typeof message.paneId !== 'string' || !/^%\d+$/.test(message.paneId)) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane identity');
          }
          let targetPaneId = null;
          if (message.targetPaneId !== undefined && message.targetPaneId !== null) {
            if (typeof message.targetPaneId !== 'string' || !/^%\d+$/.test(message.targetPaneId)) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid target pane identity');
            }
            targetPaneId = message.targetPaneId;
          }
          await lease.stageSwitch?.({ paneId: message.paneId, targetPaneId });
          break;
        }
        case 'stage-join': {
          if (typeof message.paneId !== 'string' || !/^%\d+$/.test(message.paneId)) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane identity');
          }
          let anchorPaneId = null;
          if (message.anchorPaneId !== undefined && message.anchorPaneId !== null) {
            if (typeof message.anchorPaneId !== 'string' || !/^%\d+$/.test(message.anchorPaneId)) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid anchor pane identity');
            }
            anchorPaneId = message.anchorPaneId;
          }
          const direction = message.direction === 'vertical' ? 'vertical' : 'horizontal';
          if (message.direction !== undefined && message.direction !== 'horizontal' && message.direction !== 'vertical') {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid stage join direction');
          }
          await lease.stageJoin?.({
            paneId: message.paneId,
            anchorPaneId,
            direction,
            before: message.before === true,
          });
          break;
        }
        case 'stage-park': {
          let paneId = null;
          if (message.paneId !== undefined && message.paneId !== null) {
            if (typeof message.paneId !== 'string' || !/^%\d+$/.test(message.paneId)) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane identity');
            }
            paneId = message.paneId;
          }
          let paneIds = null;
          if (message.paneIds !== undefined && message.paneIds !== null) {
            if (!Array.isArray(message.paneIds) || message.paneIds.length < 1 || message.paneIds.length > 32
              || message.paneIds.some(id => typeof id !== 'string' || !/^%\d+$/.test(id))) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid stage park pane list');
            }
            paneIds = message.paneIds;
          }
          if (!paneId && !paneIds) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Missing stage park pane target');
          }
          await lease.stagePark?.({ paneId, paneIds });
          break;
        }
        case 'evacuate-offstage': {
          let keepPaneIds = [];
          if (message.keepPaneIds !== undefined && message.keepPaneIds !== null) {
            if (!Array.isArray(message.keepPaneIds) || message.keepPaneIds.length > 32
              || message.keepPaneIds.some(id => typeof id !== 'string' || !/^%\d+$/.test(id))) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid keepPaneIds list');
            }
            keepPaneIds = message.keepPaneIds;
          }
          await lease.evacuateOffstage?.({ keepPaneIds });
          break;
        }
        case 'resize-backing-pane': {
          if (typeof message.paneId !== 'string' || !/^%\d+$/.test(message.paneId)) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane identity');
          }
          if (!validControlSize(message.cols, message.rows)) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid backing pane dimensions');
          }
          await lease.resizeBackingPane?.({ paneId: message.paneId, cols: message.cols, rows: message.rows });
          break;
        }
        case 'sync-stage-panes': {
          let panes = null;
          if (message.panes !== undefined && message.panes !== null) {
            if (!Array.isArray(message.panes) || message.panes.length < 2 || message.panes.length > 32) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid stage panes list');
            }
            const seen = new Set();
            panes = message.panes.map((item) => {
              const paneId = item?.paneId;
              const cols = item?.cols;
              const rows = item?.rows;
              if (typeof paneId !== 'string' || !/^%\d+$/.test(paneId) || seen.has(paneId)) {
                throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid stage pane target');
              }
              if (!Number.isInteger(cols) || cols < 2 || cols > MAX_DIMENSION
                || !Number.isInteger(rows) || rows < 2 || rows > MAX_DIMENSION) {
                throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid stage pane dimensions');
              }
              seen.add(paneId);
              return { paneId, cols, rows };
            });
          }
          let activePaneId = null;
          if (message.activePaneId !== undefined && message.activePaneId !== null) {
            if (typeof message.activePaneId !== 'string' || !/^%\d+$/.test(message.activePaneId)) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane identity');
            }
            activePaneId = message.activePaneId;
          }
          let restoreTile = null;
          if (message.restoreTile !== undefined && message.restoreTile !== null) {
            const cols = message.restoreTile?.cols;
            const rows = message.restoreTile?.rows;
            if (!Number.isInteger(cols) || cols < 2 || cols > MAX_DIMENSION
              || !Number.isInteger(rows) || rows < 2 || rows > MAX_DIMENSION) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid tile restore dimensions');
            }
            restoreTile = { cols, rows };
          }
          await lease.syncStagePanes?.({ panes, activePaneId, restoreTile });
          break;
        }
        case 'takeover': {
          let paneId;
          if (message.paneId !== undefined && message.paneId !== null) {
            if (typeof message.paneId !== 'string' || !/^%\d+$/.test(message.paneId)) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane identity');
            }
            paneId = message.paneId;
          }
          const claimSize = message.claimSize === true;
          if (!paneId && !claimSize) await lease.takeover();
          else await lease.takeover({ ...(paneId ? { paneId } : {}), ...(claimSize ? { claimSize: true } : {}) });
          break;
        }
        case 'release-takeover':
          await lease.releaseTakeover();
          break;
        case 'resync': {
          let historyLines;
          if (message.historyLines !== undefined) {
            if (!Number.isInteger(message.historyLines) || message.historyLines < 0 || message.historyLines > 10_000) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid resync history lines');
            }
            historyLines = message.historyLines;
          }
          await lease.resync?.({
            paneId: typeof message.paneId === 'string' ? message.paneId : null,
            forceSnapshot: message.forceSnapshot === true,
            ...(historyLines !== undefined ? { historyLines } : {}),
          });
          break;
        }
        case 'ack': {
          if (typeof message.paneId !== 'string' || !/^%\d+$/.test(message.paneId)
            || !Number.isInteger(message.bytes) || message.bytes < 1 || message.bytes > 16 * 1024 * 1024) {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid terminal output ack');
          }
          lease.ack?.(message.paneId, message.bytes);
          break;
        }
        case 'pane-focus': {
          let paneId = null;
          if (message.paneId !== undefined && message.paneId !== null) {
            if (typeof message.paneId !== 'string' || !/^%\d+$/.test(message.paneId)) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid pane identity');
            }
            paneId = message.paneId;
          }
          let visiblePaneIds = null;
          if (message.visiblePaneIds !== undefined && message.visiblePaneIds !== null) {
            if (!Array.isArray(message.visiblePaneIds) || message.visiblePaneIds.length > 32
              || message.visiblePaneIds.some(id => typeof id !== 'string' || !/^%\d+$/.test(id))) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid visible pane list');
            }
            visiblePaneIds = message.visiblePaneIds;
          }
          await lease.setPaneFocus?.({
            paneId,
            visiblePaneIds,
            ...(message.deferSnapshot === true ? { deferSnapshot: true } : {}),
          });
          break;
        }
        case 'visibility':
          if (typeof message.visible !== 'boolean') throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid terminal visibility');
          if (message.passive !== undefined && typeof message.passive !== 'boolean') {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid terminal activity state');
          }
          await lease.visibility(message.visible, {
            background: message.background === true,
            ...(message.passive !== undefined ? { passive: message.passive } : {}),
          });
          break;
        case 'activity':
          if (message.state !== 'active' && message.state !== 'passive') {
            throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid terminal activity state');
          }
          await lease.setActivity?.(message.state);
          break;
        case 'viewport-demand': {
          let mode = null;
          if (message.mode !== undefined && message.mode !== null) {
            if (!['tile', 'spatial', 'mobile'].includes(message.mode)) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid viewport demand mode');
            }
            mode = message.mode;
          }
          let panes = null;
          if (message.panes !== undefined && message.panes !== null) {
            if (!Array.isArray(message.panes) || message.panes.length < 1 || message.panes.length > 32) {
              throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid viewport demand panes');
            }
            const seen = new Set();
            panes = message.panes.map((item) => {
              const paneId = item?.paneId;
              const cols = item?.cols;
              const rows = item?.rows;
              if (typeof paneId !== 'string' || !/^%\d+$/.test(paneId) || seen.has(paneId)) {
                throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid viewport demand pane target');
              }
              if (!Number.isInteger(cols) || cols < 2 || cols > MAX_DIMENSION
                || !Number.isInteger(rows) || rows < 2 || rows > MAX_DIMENSION) {
                throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid viewport demand dimensions');
              }
              seen.add(paneId);
              return { paneId, cols, rows };
            });
          }
          await lease.setViewportDemand?.({ mode, panes });
          break;
        }
        default:
          break;
      }
    };

    const receive = raw => {
      if (detached) return;
      if (!lease) {
        earlyBytes += Buffer.byteLength(raw);
        if (earlyBytes > MAX_HELD_INPUT_BYTES || early.length >= 128) {
          fail(new AppError(ErrorCode.VALIDATION_ERROR, 'Too much input before the window snapshot'));
          return;
        }
        early.push(raw);
      } else {
        dispatch(raw).catch(fail);
      }
    };

    const detach = () => {
      if (detached) return;
      detached = true;
      clearInterval(ping);
      clearTimeout(pongTimer);
      early.length = 0;
      ws.off('message', receive);
      ws.off('pong', pong);
      lease?.close();
    };

    const pong = () => { clearTimeout(pongTimer); pongTimer = null; };
    const ping = setInterval(() => {
      if (ws.readyState !== ws.OPEN || pongTimer) return;
      pongTimer = setTimeout(() => {
        detach();
        ws.terminate?.();
      }, 10_000);
      pongTimer.unref?.();
      try { ws.ping?.(); } catch { detach(); ws.terminate?.(); }
    }, 15_000);
    ping.unref?.();
    ws.on('pong', pong);
    ws.on('message', receive);
    ws.once('close', detach);
    ws.on('error', detach);

    try {
      const target = this.parseTarget(pathname, query);
      streamTarget = target;
      ackEnabled = Boolean(target.ack);
      lease = await this.pool.subscribeWindow(target, send, {
        cancelled: () => detached || ws.readyState !== ws.OPEN,
        getBufferedAmount: () => ws.bufferedAmount,
        end: (code, reason) => { if (code instanceof Error) fail(code); else if (ws.readyState === ws.OPEN) ws.close(code, reason); },
      });
      if (detached || ws.readyState !== ws.OPEN) { lease?.close(); return null; }
      if (lease) for (const raw of early.splice(0)) await dispatch(raw);
      return lease;
    } catch (error) {
      fail(error);
      detach();
      return null;
    }
  }
}
