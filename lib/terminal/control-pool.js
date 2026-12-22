/** Shared, server-instance scoped control clients. They never detach legacy clients. */
import { ControlProcess } from './control-process.js';
import { tmuxEnv, tmuxServerArgs } from '../tmux-server.js';
import {
  HOST_WINDOW_OPTION,
  LOGICAL_ORDER_OPTION,
  PARKED_WINDOW_OPTION,
  buildHostPaneDiedHookCommand,
  parkedWindowName,
  parseLogicalOrder,
  validateWindowId,
} from '../tmux.js';
import { AppError, ErrorCode } from '../servers/errors.js';
import { MAX_DIMENSION, MAX_INPUT_BYTES } from './protocol.js';
import {
  applySplitResizes,
  buildStageTmuxLayout,
  collectTreeLeafPaneIds,
  extractLayoutRatios,
  layoutTopologySignature,
  parseLayoutRatios,
  parseSavedTileLayout,
  parseTmuxLayout,
  scaleTmuxLayout,
} from './tmux-layout.js';
import {
  createBinaryOutputBatcher,
  compactNativeSnapshot,
  encodeOutputFrame,
  encodeSnapshotFrame,
  encodeSnapshotChunkFrames,
  parsePaneNum,
} from './window-protocol.js';
import { WindowFlowController } from './window-flow.js';
import { INITIAL_SYNC_LATCH, SYNC_END_BUFFER, scanSynchronizedOutput } from './synchronized-output.js';
import { OutputDeltaRing } from './output-ring.js';
import { InputAckLedger } from './input-ledger.js';
import { cleanPaneExcerpt, MIN_READABLE_SUMMARY_COLS } from './pane-summary.js';
import { createRuntimeStateFile } from '../runtime-state-file.js';

const PANE_SUMMARY_STORE_VERSION = 1;
const PANE_SUMMARY_PERSIST_DEBOUNCE_MS = 1_000;
const PANE_SUMMARY_MAX_PANES = 512;
const PANE_SUMMARY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
import {
  PROGRAM_STATUS_QUERY_REPLY,
  createProgramStatusScanner,
  createProgramStatusTracker,
} from './program-status.js';

const MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024;
const MAX_LAYOUT_HOLD_BYTES = 2 * 1024 * 1024;
const MAX_QUEUED_INPUT_BYTES = 16 * MAX_INPUT_BYTES;
const MAX_SUBSCRIBERS = 5;
const FIELD_SEP = '=:=';
const INPUT_CHUNK_BYTES = 4096;
const INPUT_PIPELINE_DEPTH = 8;
const PAUSE_RECOVER_DELAY_MS = 150;
const CAPABILITY_CACHE_MS = 5_000;
const PANE_SUMMARY_FIRST_DELAY_MS = 120;
const CLEAR_SCROLLBACK_SEQ = Buffer.from('\x1b[3J');
const CLEAR_SCREEN_HOME_SEQ = Buffer.from('\x1b[2J\x1b[H');
function collectTreeLeafSizes(node, map = new Map()) {
  if (!node) return map;
  if (node.type === 'pane') {
    if (node.paneId) map.set(node.paneId, { width: node.width, height: node.height });
    return map;
  }
  for (const child of node.children || []) collectTreeLeafSizes(child, map);
  return map;
}

const RIS_SEQ = Buffer.from('\x1bc');
const ALT_ENTER_1049_SEQ = Buffer.from('\x1b[?1049h');
const ALT_ENTER_47_SEQ = Buffer.from('\x1b[?47h');
const ALT_ENTER_1047_SEQ = Buffer.from('\x1b[?1047h');
const ALT_EXIT_1049_SEQ = Buffer.from('\x1b[?1049l');
const ALT_EXIT_47_SEQ = Buffer.from('\x1b[?47l');
const ALT_EXIT_1047_SEQ = Buffer.from('\x1b[?1047l');
const fail = (code, message) => new AppError(ErrorCode[code], message);
const isStalePaneCmdError = error => Boolean(
  error instanceof AppError
  && (error.code === ErrorCode.PANE_NOT_FOUND
    || (error.code === ErrorCode.INTERNAL && error.message === 'tmux control command failed'))
);
const wantsPaneSummaries = sub => sub.visible && !sub.closed && !sub.background && sub.visiblePaneIds?.size > 0;

const HEX_BYTES = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

function encodeHexBytes(buf) {
  const parts = new Array(buf.length);
  for (let i = 0; i < buf.length; i++) parts[i] = HEX_BYTES[buf[i]];
  return parts.join(' ');
}

const B64_CHAR = new Uint8Array(128);
for (let c = 65; c <= 90; c++) B64_CHAR[c] = 1;
for (let c = 97; c <= 122; c++) B64_CHAR[c] = 1;
for (let c = 48; c <= 57; c++) B64_CHAR[c] = 1;
B64_CHAR[43] = 1;
B64_CHAR[47] = 1;

function isValidBase64(value) {
  const len = value.length;
  if (len === 0) return true;
  if ((len & 3) !== 0) return false;
  let end = len;
  if (value.charCodeAt(end - 1) === 61) {
    end--;
    if (end > 0 && value.charCodeAt(end - 1) === 61) end--;
  }
  for (let i = 0; i < end; i++) {
    const code = value.charCodeAt(i);
    if (code >= 128 || !B64_CHAR[code]) return false;
  }
  return true;
}

export function validateControlTarget(target) {
  if (!target || !/^\d+:\d+$/.test(target.instanceId) || !/^\$\d+$/.test(target.sessionId)
    || !/^@\d+$/.test(target.windowId) || !/^%\d+$/.test(target.paneId)) throw fail('VALIDATION_ERROR', 'Invalid pane identity');
  return target;
}
export function validateWindowTarget(target) {
  if (!target || !/^\d+:\d+$/.test(target.instanceId) || !/^\$\d+$/.test(target.sessionId)
    || !/^@\d+$/.test(target.windowId)) throw fail('VALIDATION_ERROR', 'Invalid window identity');
  return target;
}
export function validControlSize(cols, rows) {
  return Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0 && cols <= MAX_DIMENSION && rows <= MAX_DIMENSION;
}

function splitTaggedFields(line, count, textIndex) {
  const parts = line.split(FIELD_SEP);
  if (parts.length <= count) return parts;
  const trailing = count - textIndex - 1;
  return [
    ...parts.slice(0, textIndex),
    parts.slice(textIndex, parts.length - trailing).join(FIELD_SEP),
    ...parts.slice(parts.length - trailing),
  ];
}

export function decodeSnapshot(value) {
  let snapshot;
  try { snapshot = JSON.parse(value.toString('utf8')); } catch { throw fail('UNSUPPORTED', 'A native pane snapshot is required'); }
  snapshot.dataBase64 ??= snapshot.data;
  if (snapshot.version !== 1 || !validControlSize(snapshot.cols, snapshot.rows) || typeof snapshot.dataBase64 !== 'string'
    || snapshot.dataBase64.length > MAX_SNAPSHOT_BYTES || !isValidBase64(snapshot.dataBase64)) {
    throw fail('UNSUPPORTED', 'Unsupported native pane snapshot');
  }
  return snapshot;
}

function quoteControlArg(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function sortControlLogicalPanes(panes) {
  const hasOrderOrParked = panes.some(p => p.parked || Number.isInteger(p.logicalOrder));
  if (!hasOrderOrParked) return [...panes].sort((a, b) => a.index - b.index);
  return [...panes].sort((a, b) => {
    const oa = Number.isInteger(a.logicalOrder) ? a.logicalOrder : null;
    const ob = Number.isInteger(b.logicalOrder) ? b.logicalOrder : null;
    if (oa !== null && ob !== null && oa !== ob) return oa - ob;
    if (oa !== null && ob === null) return -1;
    if (oa === null && ob !== null) return 1;
    if (Boolean(a.parked) !== Boolean(b.parked)) return a.parked ? 1 : -1;
    return (a.index ?? 0) - (b.index ?? 0);
  });
}

function layoutFramePayload(state) {
  return {
    type: 'layout',
    windowId: state.windowId,
    windowCols: state.windowCols,
    windowRows: state.windowRows,
    zoomed: state.zoomed,
    activePaneId: state.activePaneId,
    layoutString: state.layoutString,
    tree: state.tree,
    stagePaneIds: Array.isArray(state.stagePaneIds)
      ? state.stagePaneIds
      : state.panes.filter(p => !p.parked).map(p => p.id),
    panes: state.panes,
  };
}

function trimExtraHistoryLines(extraBytes, maxExtraLines) {
  if (!extraBytes || !extraBytes.length || maxExtraLines <= 0) return null;
  let remaining = maxExtraLines;
  let pos = extraBytes.length;
  while (remaining > 0 && pos > 0) {
    const prevNl = extraBytes.lastIndexOf(0x0a, pos - 1);
    remaining--;
    if (prevNl === -1) return extraBytes;
    if (remaining === 0) return extraBytes.subarray(prevNl + 1);
    pos = prevNl;
  }
  return extraBytes;
}

export class ControlPool {
  constructor(options = {}) {
    const {
      tmux,
      workspace,
      createControl = opts => new ControlProcess(opts),
      snapshotCommand = paneId => `capture-pane -Q -p -t ${paneId}`,
      idleMs = 30_000,
      maxSessions = 32,
      args = tmuxServerArgs(),
      env = tmuxEnv(),
      getOwnedClientPids = () => [],
      pauseAfterSec = 5,
      outputBatchMs = 2,
      backgroundOutputBatchMs = 24,
      backgroundMuteDelayMs = 500,
      paneSummaryIntervalMs = 2000,
      initialSnapshotHistoryLines = 2000,
      zoomSnapshotHistoryLines = Math.min(250, initialSnapshotHistoryLines),
      resizeSnapshotHistoryLines = 1000,
      snapshotByteBudget = 512 * 1024,
      deepHistoryByteBudget = 2 * 1024 * 1024,
      dedicatedInputChannel,
      resizeSnapshotOnChange = false,
      resizeBurstWindowMs = 1500,
      resizeBurstCoalesceBytes = 512 * 1024,
      clearBurstCoalesceBytes = 512 * 1024,
      scrollbackClearCoalesceBytes = 512 * 1024,
      coalesceQuietMs = 50,
      coalesceMaxMs = 200,
      zoomSettleIdleMs = 25,
      zoomSettleSyncEndMs = 8,
      zoomSettleShellWaitMs = 45,
      zoomSettleTuiWaitMs = 110,
      zoomSettleMaxMs = 180,
      capabilityCacheMs = CAPABILITY_CACHE_MS,
      summaryStorePath = null,
      summaryPersistDebounceMs = PANE_SUMMARY_PERSIST_DEBOUNCE_MS,
    } = options;
    this.tmux = tmux;
    this.workspace = workspace;
    this.createControl = createControl;
    this.snapshotCommand = snapshotCommand;
    this._hasCustomSnapshotCommand = options.snapshotCommand !== undefined;
    this.dedicatedInputChannel = dedicatedInputChannel ?? (options.createControl === undefined);
    this.idleMs = idleMs;
    this.maxSessions = maxSessions;
    this.serverArgs = [...args];
    this.env = { ...env };
    this.getOwnedClientPids = getOwnedClientPids;
    this.pauseAfterSec = pauseAfterSec;
    this.outputBatchMs = outputBatchMs;
    this.backgroundOutputBatchMs = backgroundOutputBatchMs;
    this.backgroundMuteDelayMs = backgroundMuteDelayMs;
    this.paneSummaryIntervalMs = paneSummaryIntervalMs;
    this.initialSnapshotHistoryLines = initialSnapshotHistoryLines;
    this.zoomSnapshotHistoryLines = zoomSnapshotHistoryLines;
    this.resizeSnapshotHistoryLines = resizeSnapshotHistoryLines;
    this.resizeSnapshotOnChange = Boolean(resizeSnapshotOnChange);
    this.snapshotByteBudget = snapshotByteBudget;
    this.deepHistoryByteBudget = deepHistoryByteBudget;
    this.resizeBurstWindowMs = resizeBurstWindowMs;
    this.resizeBurstCoalesceBytes = resizeBurstCoalesceBytes;
    this.clearBurstCoalesceBytes = clearBurstCoalesceBytes;
    this.scrollbackClearCoalesceBytes = scrollbackClearCoalesceBytes;
    this.coalesceQuietMs = coalesceQuietMs;
    this.coalesceMaxMs = coalesceMaxMs;
    this.zoomSettleIdleMs = zoomSettleIdleMs;
    this.zoomSettleSyncEndMs = zoomSettleSyncEndMs;
    this.zoomSettleShellWaitMs = zoomSettleShellWaitMs;
    this.zoomSettleTuiWaitMs = zoomSettleTuiWaitMs;
    this.zoomSettleMaxMs = zoomSettleMaxMs;
    this.capabilityCacheMs = capabilityCacheMs;
    this.socketIdentity = JSON.stringify(this.serverArgs);
    this.entries = new Map();
    this.order = 0;
    this.closed = false;
    this._capCache = null;
    this._capInFlight = null;
    this._programStatusListeners = new Set();
    this._paneInputListeners = new Set();
    this._persistedSummaryInstanceId = '';
    this._persistedSummaries = new Map(); // paneId -> { text, kindHint, url, contextPct, sig, updatedAt }
    this._summaryStore = createRuntimeStateFile({
      filePath: typeof summaryStorePath === 'string' ? summaryStorePath : null,
      debounceMs: Number.isFinite(Number(summaryPersistDebounceMs)) && Number(summaryPersistDebounceMs) >= 0
        ? Number(summaryPersistDebounceMs)
        : PANE_SUMMARY_PERSIST_DEBOUNCE_MS,
      serialize: () => this._serializePersistedSummaries(),
    });
    if (summaryStorePath) {
      this._loadPersistedSummaries();
    }
  }

  _serializePersistedSummaries() {
    const entries = [...this._persistedSummaries.entries()]
      .sort(([, a], [, b]) => Number(b?.updatedAt || 0) - Number(a?.updatedAt || 0))
      .slice(0, PANE_SUMMARY_MAX_PANES);
    const panes = {};
    for (const [paneId, item] of entries) {
      if (!paneId || !item) continue;
      panes[paneId] = {
        text: item.text || '',
        kindHint: item.kindHint || 'output',
        url: item.url || null,
        contextPct: Number.isFinite(item.contextPct) ? item.contextPct : null,
        updatedAt: Number(item.updatedAt || 0) || 0,
      };
    }
    return {
      version: PANE_SUMMARY_STORE_VERSION,
      savedAt: Date.now(),
      instanceId: this._persistedSummaryInstanceId || '',
      panes,
    };
  }

  _loadPersistedSummaries() {
    const data = this._summaryStore.load();
    if (!data || data.version !== PANE_SUMMARY_STORE_VERSION || !data.panes || typeof data.panes !== 'object') {
      return false;
    }
    const now = Date.now();
    if (Number.isFinite(Number(data.savedAt)) && (now - Number(data.savedAt)) > PANE_SUMMARY_MAX_AGE_MS) {
      return false;
    }
    this._persistedSummaryInstanceId = typeof data.instanceId === 'string' ? data.instanceId.trim() : '';
    for (const [paneId, raw] of Object.entries(data.panes)) {
      if (!paneId || !raw || typeof raw !== 'object') continue;
      const updatedAt = Number(raw.updatedAt || 0);
      if (updatedAt > 0 && (now - updatedAt) > PANE_SUMMARY_MAX_AGE_MS) continue;
      const text = typeof raw.text === 'string' ? raw.text.slice(0, 512) : '';
      const kindHint = typeof raw.kindHint === 'string' && raw.kindHint ? raw.kindHint : (text ? 'output' : 'empty');
      const url = typeof raw.url === 'string' && raw.url ? raw.url.slice(0, 512) : null;
      const contextPct = raw.contextPct === null || raw.contextPct === undefined ? null
        : (Number.isFinite(Number(raw.contextPct)) ? Number(raw.contextPct) : null);
      if (!text && !url && contextPct === null) continue;
      const sig = `${text}\0${kindHint}\0${url || ''}\0${contextPct ?? ''}`;
      this._persistedSummaries.set(paneId, {
        text,
        kindHint,
        url,
        contextPct,
        sig,
        updatedAt: updatedAt || now,
      });
    }
    return true;
  }

  _syncPersistedSummaryInstance(instanceId) {
    if (!instanceId) return;
    if (this._persistedSummaryInstanceId && this._persistedSummaryInstanceId !== instanceId) {
      this._persistedSummaries.clear();
      this._persistedSummaryInstanceId = instanceId;
      this._summaryStore.schedule();
      return;
    }
    if (!this._persistedSummaryInstanceId) {
      this._persistedSummaryInstanceId = instanceId;
    }
  }

  _recordPersistedSummary(instanceId, paneId, item) {
    if (!paneId || !item) return;
    if (instanceId) this._syncPersistedSummaryInstance(instanceId);
    const hasContent = Boolean(item.text || item.url || Number.isFinite(item.contextPct));
    const prev = this._persistedSummaries.get(paneId);
    if (!hasContent) {
      if (prev) {
        this._persistedSummaries.delete(paneId);
        this._summaryStore.schedule();
      }
      return;
    }
    if (prev && prev.sig === item.sig) return;
    this._persistedSummaries.set(paneId, {
      text: item.text || '',
      kindHint: item.kindHint || 'output',
      url: item.url || null,
      contextPct: Number.isFinite(item.contextPct) ? item.contextPct : null,
      sig: item.sig,
      updatedAt: item.updatedAt || Date.now(),
    });
    this._summaryStore.schedule();
  }

  _forgetPersistedSummary(paneId) {
    if (paneId && this._persistedSummaries.delete(paneId)) {
      this._summaryStore.schedule();
    }
  }

  _replayCachedSummaries(ws, subscriber) {
    if (!ws || !subscriber || !wantsPaneSummaries(subscriber) || !ws.lastPaneSummaries?.size) return;
    const summaries = {};
    let count = 0;
    for (const [paneId, item] of ws.lastPaneSummaries.entries()) {
      if (!item || subscriber.visiblePaneIds.has(paneId)) continue;
      if (!item.text && !item.url && !Number.isFinite(item.contextPct)) continue;
      if (subscriber.summarySent.get(paneId) === item.sig) continue;
      subscriber.summarySent.set(paneId, item.sig);
      summaries[paneId] = {
        text: item.text || '',
        kindHint: item.kindHint || 'output',
        url: item.url || null,
        contextPct: Number.isFinite(item.contextPct) ? item.contextPct : null,
        updatedAt: item.updatedAt || Date.now(),
      };
      count += 1;
    }
    if (count > 0) {
      this._sendWindowFrame(subscriber, { type: 'pane-summary', summaries });
    }
  }

  onProgramStatus(listener) {
    if (typeof listener !== 'function') return () => {};
    this._programStatusListeners.add(listener);
    return () => {
      this._programStatusListeners.delete(listener);
    };
  }

  onPaneInput(listener) {
    if (typeof listener !== 'function') return () => {};
    this._paneInputListeners.add(listener);
    return () => {
      this._paneInputListeners.delete(listener);
    };
  }

  _emitPaneInput(paneId, data) {
    if (!paneId || !data || !this._paneInputListeners.size) return;
    for (const listener of this._paneInputListeners) {
      try { listener({ paneId, data }); } catch { /* listener errors must not break PTY input */ }
    }
  }

  _emitProgramStatus(payload) {
    if (!payload || !this._programStatusListeners.size) return;
    for (const listener of this._programStatusListeners) {
      try { listener(payload); } catch { /* listener errors must not break PTY output */ }
    }
  }

  _scanLiveProgramStatus(entry, paneId, bytes) {
    if (!this._programStatusListeners.size || !bytes?.byteLength) return;
    let scanner = entry.programScanners.get(paneId);
    if (!scanner) {
      scanner = {
        stream: createProgramStatusScanner(),
        tracker: createProgramStatusTracker(),
      };
      entry.programScanners.set(paneId, scanner);
    }
    const events = scanner.stream.scan(bytes);
    for (const ev of events) {
      if (ev.type === 'query') {
        if (entry.control && !entry.closed) {
          const replyBuf = Buffer.from(PROGRAM_STATUS_QUERY_REPLY, 'utf8');
          entry.control.command(`send-keys -H -t ${paneId} ${encodeHexBytes(replyBuf)}`).catch(() => {});
        }
        continue;
      }
      if (ev.type === 'report') {
        const projected = scanner.tracker.project(ev.report, {
          paneId,
          serverInstance: entry.instanceId,
        });
        if (projected) this._emitProgramStatus(projected);
        continue;
      }
      if (ev.type === 'command-finished') {
        this._emitProgramStatus({
          source: 'osc133',
          origin: 'terminal',
          agent: 'shell',
          event: 'command_complete',
          state: ev.exitCode && ev.exitCode !== 0 ? 'failed' : 'agent_stopped',
          paneId,
          serverInstance: entry.instanceId,
          exitCode: ev.exitCode,
        });
        continue;
      }
      if (ev.type === 'bel') {
        this._emitProgramStatus({
          source: 'bel',
          origin: 'terminal',
          agent: 'terminal',
          event: 'bell',
          state: 'agent_stopped',
          paneId,
          serverInstance: entry.instanceId,
        });
      }
    }
  }

  _cacheCapability(snapshotAvailable, richAvailable, { snapshotVersion = null, binaryOutput = false } = {}) {
    if (!snapshotAvailable || this.closed || !(this.capabilityCacheMs > 0)) return;
    this._capCache = {
      value: {
        snapshotAvailable: true,
        snapshotVersion: snapshotVersion ?? 1,
        richAvailable: Boolean(richAvailable),
        binaryOutput: Boolean(binaryOutput),
        reason: null,
      },
      expiresAt: Date.now() + this.capabilityCacheMs,
    };
  }

  async _probeCapabilities() {
    if (this.closed) return { snapshotAvailable: false, snapshotVersion: null, richAvailable: false, binaryOutput: false, reason: 'tmux_unavailable' };
    if (this._capCache && Date.now() < this._capCache.expiresAt) return this._capCache.value;
    if (this._capInFlight) return this._capInFlight;
    const probe = (async () => {
      try {
        const raw = String(await this.tmux.run(['display-message', '-p', '#{pane_snapshot_version}|#{rich_pane_version}|#{control_binary_output}'])).trim();
        let snapshotVersion = null;
        let snapshotAvailable = false;
        let richAvailable = false;
        let binaryOutput = false;
        if (raw.includes('|')) {
          const [snapRaw, richRaw, binRaw] = raw.split('|');
          const snapVer = Number(snapRaw);
          snapshotAvailable = Number.isInteger(snapVer) && snapVer >= 1;
          snapshotVersion = snapshotAvailable ? snapVer : null;
          richAvailable = richRaw === '1';
          binaryOutput = binRaw === '1';
        } else {
          const snapVer = Number(raw);
          snapshotAvailable = Number.isInteger(snapVer) && snapVer >= 1;
          snapshotVersion = snapshotAvailable ? snapVer : null;
          richAvailable = snapshotAvailable;
        }
        const value = {
          snapshotAvailable: snapshotAvailable && !this.closed,
          snapshotVersion: this.closed ? null : snapshotVersion,
          richAvailable: richAvailable && !this.closed,
          binaryOutput: binaryOutput && !this.closed,
          reason: snapshotAvailable ? null : 'native_snapshot_required',
        };
        this._cacheCapability(value.snapshotAvailable, value.richAvailable, value);
        return value;
      } catch {
        return { snapshotAvailable: false, snapshotVersion: null, richAvailable: false, binaryOutput: false, reason: 'tmux_unavailable' };
      } finally {
        if (this._capInFlight === probe) this._capInFlight = null;
      }
    })();
    this._capInFlight = probe;
    return probe;
  }

  async capability() {
    const cap = await this._probeCapabilities();
    const available = cap.snapshotAvailable && !this.closed;
    return {
      available,
      protocol: 1,
      snapshotVersion: available ? (cap.snapshotVersion ?? 1) : null,
      ...(available ? {} : { reason: cap.reason || 'tmux_unavailable' }),
    };
  }

  async richPaneCapability() {
    const cap = await this._probeCapabilities();
    const available = cap.richAvailable && !this.closed;
    return { available, version: available ? 1 : null };
  }

  async windowStreamCapability() {
    const cap = await this._probeCapabilities();
    const available = cap.snapshotAvailable && !this.closed;
    return {
      available,
      protocol: 1,
      snapshotVersion: available ? (cap.snapshotVersion ?? 1) : null,
      ...(available ? {} : { reason: cap.reason || 'tmux_unavailable' }),
      binary: true,
      richPane: Boolean(available && cap.richAvailable),
      ...(available && cap.binaryOutput ? { binaryOutput: true } : {}),
    };
  }

  async resolve(target) {
    validateControlTarget(target);
    const resolved = await this.workspace.resolvePane(target.paneId);
    if (resolved.windowId !== target.windowId) throw fail('PANE_NOT_FOUND', 'The pane moved to a different window');
    // One invocation binds the tree and server lifetime. The explicit session/window
    // target also supports windows linked into more than one session.
    const output = String(await this.tmux.run(['list-panes', '-t', `${target.sessionId}:${target.windowId}`, '-F',
      '#{pid}:#{start_time}|#{session_id}|#{window_id}|#{pane_id}|#{pane_width}|#{pane_height}|#{window_panes}|#{window_linked}|#{window_width}|#{window_height}']));
    const row = output.trim().split('\n').map(line => line.split('|')).find(fields => fields[3] === target.paneId);
    if (!row || row[1] !== target.sessionId || row[2] !== target.windowId) throw fail('PANE_NOT_FOUND', 'The pane no longer belongs to this session');
    if (row[0] !== target.instanceId) throw fail('WORKSPACE_UNAVAILABLE', 'The tmux server changed; refresh the workspace');
    if (row[7] !== '0') throw fail('UNSUPPORTED', 'Linked tmux windows use the compatible terminal view');
    const cols = Number(row[4]), rows = Number(row[5]);
    if (!validControlSize(cols, rows)) throw fail('WORKSPACE_UNAVAILABLE', 'The pane grid is unavailable');
    const windowCols = Number(row[8]), windowRows = Number(row[9]);
    if (!Number.isInteger(windowCols) || !Number.isInteger(windowRows) || windowCols < cols || windowRows < rows) throw fail('WORKSPACE_UNAVAILABLE', 'The window grid is unavailable');
    return { ...target, cols, rows, windowCols, windowRows, singlePane: row[6] === '1' };
  }

  _findReadyEntry(target) {
    if (this.closed || !target?.instanceId || !target?.sessionId) return null;
    const key = `${this.socketIdentity}|${target.instanceId}|${target.sessionId}`;
    const entry = this.entries.get(key);
    if (!entry || entry.closed || !entry.readyResolved || !entry.control?.supportsQueryCommands) return null;
    return entry;
  }

  _parseWindowQueryOutput(target, output) {
    const cwdByPane = new Map();
    const richByPane = new Map();
    const parkMetaByPane = new Map();
    const rows = [];
    const clientLines = [];
    let layoutRatiosRaw = '';
    let savedTileLayoutRaw = '';
    let sawClientsDone = false;
    let cap = null;
    let sawOutputOffset = false;
    for (const line of output.split('\n')) {
      if (!line) continue;
      if (line === 'L_DONE') {
        sawClientsDone = true;
        continue;
      }
      if (line.startsWith(`C${FIELD_SEP}`)) {
        const parts = line.slice(1 + FIELD_SEP.length).split(FIELD_SEP);
        if (parts.length >= 2) {
          const snapVer = Number(parts[0].trim());
          const richVer = parts[1].trim();
          const binVer = parts.length >= 3 ? parts[2].trim() : '';
          const snapshotAvailable = Number.isInteger(snapVer) && snapVer >= 1 && !this.closed;
          const snapshotVersion = snapshotAvailable ? snapVer : null;
          const richAvailable = richVer === '1' && !this.closed;
          const binaryOutput = binVer === '1' && !this.closed;
          cap = {
            snapshotAvailable,
            snapshotVersion,
            richAvailable,
            binaryOutput,
            reason: snapshotAvailable ? null : 'native_snapshot_required',
          };
          this._cacheCapability(snapshotAvailable, richAvailable, cap);
        }
        continue;
      }
      if (line.startsWith(`L${FIELD_SEP}`)) {
        clientLines.push(line.slice(1 + FIELD_SEP.length));
        continue;
      }
      if (line.startsWith(`D${FIELD_SEP}`)) {
        const rest = line.slice(1 + FIELD_SEP.length);
        const cut = rest.indexOf(FIELD_SEP);
        if (cut !== -1) cwdByPane.set(rest.slice(0, cut), rest.slice(cut + FIELD_SEP.length));
        continue;
      }
      if (line.startsWith(`R${FIELD_SEP}`)) {
        const rest = line.slice(1 + FIELD_SEP.length);
        const cut = rest.indexOf(FIELD_SEP);
        if (cut !== -1) {
          layoutRatiosRaw = rest.slice(0, cut);
          savedTileLayoutRaw = rest.slice(cut + FIELD_SEP.length);
        } else {
          layoutRatiosRaw = rest;
        }
        continue;
      }
      if (line.startsWith(`S${FIELD_SEP}`)) {
        savedTileLayoutRaw = line.slice(1 + FIELD_SEP.length);
        continue;
      }
      if (line.startsWith(`K${FIELD_SEP}`)) {
        const rest = line.slice(1 + FIELD_SEP.length);
        const cut = rest.indexOf(FIELD_SEP);
        if (cut !== -1) {
          const id = rest.slice(0, cut);
          const body = rest.slice(cut + FIELD_SEP.length);
          const kCut = body.indexOf(FIELD_SEP);
          if (kCut !== -1) {
            const kind = body.slice(0, kCut);
            const payload = body.slice(kCut + FIELD_SEP.length);
            richByPane.set(id, { kind: kind || 'terminal', payload: kind && kind !== 'terminal' ? payload : '' });
          }
        }
        continue;
      }
      if (line.startsWith(`O${FIELD_SEP}`)) {
        const parts = line.slice(1 + FIELD_SEP.length).split(FIELD_SEP);
        if (parts.length >= 4) {
          const id = parts[0];
          const parkedFlag = parts[1] === '1';
          const hostWindowId = validateWindowId(parts[2]) ? parts[2] : null;
          const logicalOrder = parseLogicalOrder(parts[3]);
          const windowActivity = parts.length >= 5 && /^\d+$/.test(parts[4] || '') ? Number(parts[4]) : null;
          const outputOffset = parts.length >= 6 && /^\d+$/.test(parts[5] || '') ? parts[5] : null;
          const dead = parts.length >= 7 && parts[6] === '1';
          if (outputOffset !== null) sawOutputOffset = true;
          parkMetaByPane.set(id, {
            parkedFlag,
            hostWindowId,
            logicalOrder,
            windowActivity,
            outputOffset,
            dead,
          });
        }
        continue;
      }
      const fields = splitTaggedFields(line.startsWith(`P${FIELD_SEP}`) ? line.slice(1 + FIELD_SEP.length) : line, 17, 15);
      if (fields.length >= 17) rows.push(fields);
    }

    const sessionRows = rows.filter(fields => fields[1] === target.sessionId);
    const matching = sessionRows.filter(fields => fields[2] === target.windowId);
    if (!matching.length) throw fail('WINDOW_NOT_FOUND', 'The window no longer belongs to this session');
    const first = matching[0];
    if (first[0] !== target.instanceId) throw fail('WORKSPACE_UNAVAILABLE', 'The tmux server changed; refresh the workspace');
    if (first[3] !== '0') throw fail('UNSUPPORTED', 'Linked tmux windows use the compatible terminal view');
    const windowCols = Number(first[4]), windowRows = Number(first[5]);
    if (!validControlSize(windowCols, windowRows)) throw fail('WORKSPACE_UNAVAILABLE', 'The window grid is unavailable');
    const zoomed = first[6] === '1';
    const layoutString = first[7] || '';

    const panesPerWindow = new Map();
    for (const fields of sessionRows) {
      panesPerWindow.set(fields[2], (panesPerWindow.get(fields[2]) || 0) + 1);
    }

    const buildPane = (fields, isParked) => {
      const width = Number(fields[12]), height = Number(fields[13]);
      const x = Number(fields[10]), y = Number(fields[11]), rawIndex = Number(fields[9]);
      if (!validControlSize(width, height) || !Number.isInteger(x) || x < 0 || !Number.isInteger(y) || y < 0) {
        throw fail('WORKSPACE_UNAVAILABLE', 'The pane grid is unavailable');
      }
      const id = fields[8];
      const rich = richByPane.get(id);
      const oMeta = parkMetaByPane.get(id);
      const logicalOrder = oMeta?.logicalOrder ?? null;
      return {
        id,
        index: logicalOrder !== null ? logicalOrder : (Number.isInteger(rawIndex) ? rawIndex : 0),
        ...(logicalOrder !== null ? { logicalOrder } : {}),
        x,
        y,
        width,
        height,
        active: !isParked && fields[14] === '1',
        command: fields[15] || '',
        label: fields[16] || '',
        cwd: cwdByPane.get(id) || '',
        kind: rich?.kind || 'terminal',
        payload: rich?.payload || '',
        parked: isParked,
        physicalWindowId: fields[2],
        ...(oMeta?.windowActivity != null ? { windowActivity: oMeta.windowActivity } : {}),
        ...(oMeta?.outputOffset != null ? { outputOffset: oMeta.outputOffset } : {}),
        ...(oMeta?.dead ? { dead: true } : {}),
      };
    };

    const stagePanes = matching.map(fields => buildPane(fields, false));
    const parkedPanes = [];
    const backingWindowIds = new Set();
    for (const fields of sessionRows) {
      const winId = fields[2];
      if (winId === target.windowId) continue;
      if (fields[0] !== target.instanceId) continue;
      if (panesPerWindow.get(winId) !== 1) continue;
      const oMeta = parkMetaByPane.get(fields[8]);
      if (!oMeta?.parkedFlag || oMeta.hostWindowId !== target.windowId) continue;
      backingWindowIds.add(winId);
      parkedPanes.push(buildPane(fields, true));
    }

    const panes = sortControlLogicalPanes([...stagePanes, ...parkedPanes]);
    const stagePaneIds = stagePanes.sort((a, b) => a.index - b.index).map(p => p.id);
    const activePaneId = (stagePanes.find(pane => pane.active) || stagePanes[0]).id;
    return {
      resolved: {
        instanceId: target.instanceId,
        sessionId: target.sessionId,
        windowId: target.windowId,
        windowCols,
        windowRows,
        zoomed,
        layoutString,
        tree: parseTmuxLayout(layoutString),
        layoutRatios: parseLayoutRatios(layoutRatiosRaw),
        savedTileLayout: parseSavedTileLayout(savedTileLayoutRaw),
        activePaneId,
        stagePaneIds,
        backingWindowIds,
        panes,
      },
      cap,
      sawOutputOffset,
      clientsOutput: sawClientsDone ? clientLines.join('\n') : null,
    };
  }

  async _resolveWindowDetails(target, { entry = null, includeClients = false, includeCapability = false } = {}) {
    validateWindowTarget(target);
    const paneFmt = [
      'P',
      '#{pid}:#{start_time}', '#{session_id}', '#{window_id}', '#{window_linked}',
      '#{window_width}', '#{window_height}', '#{window_zoomed_flag}', '#{window_layout}',
      '#{pane_id}', '#{pane_index}', '#{pane_left}', '#{pane_top}', '#{pane_width}', '#{pane_height}',
      '#{pane_active}', '#{pane_current_command}', '#{@pane_label}',
    ].join(FIELD_SEP);
    const cwdFmt = ['D', '#{pane_id}', '#{pane_current_path}'].join(FIELD_SEP);
    const kindFmt = ['K', '#{pane_id}', '#{@pane_kind}', '#{@pane_payload}'].join(FIELD_SEP);
    const parkFmt = [
      'O', '#{pane_id}', `#{${PARKED_WINDOW_OPTION}}`, `#{${HOST_WINDOW_OPTION}}`,
      `#{${LOGICAL_ORDER_OPTION}}`, '#{window_activity}', '#{pane_output_offset}', '#{pane_dead}',
    ].join(FIELD_SEP);
    const winTarget = `${target.sessionId}:${target.windowId}`;
    const sessTarget = target.sessionId;

    const ctrlEntry = entry || this._findReadyEntry(target);
    if (ctrlEntry && !ctrlEntry.closed && ctrlEntry.control?.supportsQueryCommands) {
      const cmds = [
        `list-panes -s -t ${sessTarget} -F '${paneFmt}'`,
        `list-panes -s -t ${sessTarget} -F '${cwdFmt}'`,
        `list-panes -s -t ${sessTarget} -F '${kindFmt}'`,
        `list-panes -s -t ${sessTarget} -F '${parkFmt}'`,
        `display-message -p -t ${winTarget} 'R${FIELD_SEP}#{@anymux_layout_ratios}${FIELD_SEP}#{@anymux_saved_tile_layout}'`,
      ];
      if (includeClients) cmds.push(`list-clients -F 'L${FIELD_SEP}#{session_id}|#{window_id}|#{client_pid}'`);
      try {
        const blocks = await ctrlEntry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
        const joined = blocks.map(b => b.toString('utf8')).join('\n') + (includeClients ? '\nL_DONE\n' : '');
        const parsed = this._parseWindowQueryOutput(target, joined);
        if (parsed.sawOutputOffset) ctrlEntry.paneOutputOffsetAvailable = true;
        return parsed;
      } catch (error) {
        if (error instanceof AppError && ['WINDOW_NOT_FOUND', 'WORKSPACE_UNAVAILABLE', 'UNSUPPORTED', 'PANE_NOT_FOUND'].includes(error.code)) {
          throw error;
        }
      }
    }

    const argv = [
      'list-panes', '-s', '-t', sessTarget, '-F', paneFmt,
      ';',
      'list-panes', '-s', '-t', sessTarget, '-F', cwdFmt,
      ';',
      'list-panes', '-s', '-t', sessTarget, '-F', kindFmt,
      ';',
      'list-panes', '-s', '-t', sessTarget, '-F', parkFmt,
      ';',
      'display-message', '-p', '-t', winTarget, `R${FIELD_SEP}#{@anymux_layout_ratios}${FIELD_SEP}#{@anymux_saved_tile_layout}`,
    ];
    if (includeCapability) {
      argv.push(';', 'display-message', '-p', `C${FIELD_SEP}#{pane_snapshot_version}${FIELD_SEP}#{rich_pane_version}${FIELD_SEP}#{control_binary_output}`);
    }
    if (includeClients) {
      argv.push(';', 'list-clients', '-F', `L${FIELD_SEP}#{session_id}|#{window_id}|#{client_pid}`, ';', 'display-message', '-p', 'L_DONE');
    }

    let output;
    try {
      output = String(await this.tmux.run(argv));
    } catch (error) {
      if (error instanceof AppError) throw error;
      const stderr = String(error?.stderr || error?.message || '');
      if (/can'?t find (?:session|window|pane)|no such|session not found|no sessions|no current target|no server running/i.test(stderr)) {
        throw fail('WINDOW_NOT_FOUND', 'The window no longer exists; refresh the workspace');
      }
      throw error;
    }
    return this._parseWindowQueryOutput(target, output);
  }

  async resolveWindow(target, options = undefined) {
    const { resolved } = await this._resolveWindowDetails(target, options);
    return resolved;
  }

  async _entry(target) {
    if (this.closed) throw fail('WORKSPACE_UNAVAILABLE', 'The terminal service is stopping');
    const key = `${this.socketIdentity}|${target.instanceId}|${target.sessionId}`;
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= this.maxSessions) {
        let oldestIdle = null;
        for (const candidate of this.entries.values()) {
          if (candidate.readyResolved && candidate.sources.size === 0 && candidate.windowSources.size === 0 && !candidate.closed) {
            if (!oldestIdle || (candidate.idleSince ?? 0) < (oldestIdle.idleSince ?? 0)) {
              oldestIdle = candidate;
            }
          }
        }
        if (oldestIdle) {
          clearTimeout(oldestIdle.timer);
          oldestIdle.timer = null;
          oldestIdle.closed = true;
          this.entries.delete(oldestIdle.key);
          oldestIdle.control.dispose();
          oldestIdle.inputControl?.dispose();
        } else {
          throw fail('CONNECTION_LIMIT', 'Too many active terminal sessions');
        }
      }
      const control = this.createControl({ sessionId: target.sessionId, args: this.serverArgs, env: this.env });
      entry = {
        key,
        instanceId: target.instanceId,
        sessionId: target.sessionId,
        control,
        inputControl: null,
        inputControlReady: false,
        inputControlPromise: null,
        snapshotVersion: 1,
        binaryOutput: false,
        binaryOutputEnabled: false,
        paneOutputOffsetAvailable: false,
        sources: new Map(),
        windowSources: new Map(),
        backingWindowToHost: new Map(),
        closedWindows: new Set(),
        programScanners: new Map(),
        timer: null,
        idleSince: null,
        closed: false,
        pauseAfterEnabled: false,
        readyResolved: false,
      };
      this.entries.set(key, entry);
      control.on('output', (paneId, bytes) => {
        this._scanLiveProgramStatus(entry, paneId, bytes);
        const source = entry.sources.get(paneId);
        if (source?.synced) this._broadcast(source, { type: 'output', encoding: 'base64', data: bytes.toString('base64') });
        for (const ws of entry.windowSources.values()) {
          if (ws.paneStates.has(paneId)) this._handleWindowPaneOutput(entry, ws, paneId, bytes);
        }
      });
      control.on('pause', paneId => {
        for (const ws of entry.windowSources.values()) {
          if (ws.paneStates.has(paneId)) this._schedulePauseRecovery(entry, ws, paneId);
        }
      });
      control.on('closed', () => {
        entry.closed = true;
        entry.programScanners.clear();
        this._capCache = null;
        clearTimeout(entry.timer);
        if (entry.inputControl) {
          try { entry.inputControl.dispose(); } catch {}
          entry.inputControl = null;
          entry.inputControlReady = false;
          entry.inputControlPromise = null;
        }
        this.entries.delete(key);
        for (const source of entry.sources.values()) {
          for (const subscriber of [...source.subscribers]) {
            this._send(subscriber, { type: 'error', code: 'WORKSPACE_UNAVAILABLE', message: 'The pane stream ended; reconnect to resynchronize', retryable: true });
            subscriber.end?.(1011, 'stream ended');
            subscriber.closed = true;
          }
        }
        entry.sources.clear();
        let invalidated = false;
        for (const ws of entry.windowSources.values()) {
          const windowClosed = Boolean(entry.closedWindows?.has(ws.state.windowId));
          this._disposeWindowSource(ws, entry);
          for (const subscriber of [...ws.subscribers]) {
            if (windowClosed) {
              this._sendWindowFrame(subscriber, { type: 'window-exit', windowId: ws.state.windowId, reason: 'window_closed' });
              subscriber.end?.(1000, 'window closed');
            } else {
              this._sendWindowFrame(subscriber, { type: 'error', code: 'WORKSPACE_UNAVAILABLE', message: 'The window stream ended; reconnect to resynchronize', retryable: true });
              subscriber.end?.(1011, 'stream ended');
            }
            subscriber.closed = true;
          }
          ws.subscribers.clear();
          if (windowClosed && !invalidated) {
            invalidated = true;
            this.workspace.invalidate?.();
          }
        }
        entry.windowSources.clear();
      });
      control.on('notification', text => {
        const closedWinMatch = /^%(?:window-close|unlinked-window-close)\s+(@\d+)\b/.exec(text);
        if (closedWinMatch) {
          const winId = closedWinMatch[1];
          if (entry.windowSources.has(winId)) {
            entry.closedWindows.add(winId);
          } else if (entry.backingWindowToHost?.has(winId)) {
            const hostId = entry.backingWindowToHost.get(winId);
            const hostWs = entry.windowSources.get(hostId);
            if (hostWs) {
              if (hostWs.layoutHoldDepth > 0) hostWs.deferredReconcile = true;
              else this._reconcileWindow(entry, hostWs);
            }
            return;
          }
        }
        if (/^%(?:window-close|unlinked-window-close|window-add|unlinked-window-add|layout-change|window-pane-changed|session-changed|sessions-changed)\b/.test(text)) {
          this._reconcile(entry);
          const winMatch = /^%(?:layout-change|window-pane-changed)\s+(@\d+)\b/.exec(text);
          if (winMatch) {
            const rawWinId = winMatch[1];
            const mappedHostId = entry.backingWindowToHost?.get(rawWinId);
            const targetWs = entry.windowSources.get(rawWinId) || (mappedHostId ? entry.windowSources.get(mappedHostId) : null);
            if (targetWs) {
              if (targetWs.layoutHoldDepth > 0) targetWs.deferredReconcile = true;
              else this._reconcileWindow(entry, targetWs);
            }
          } else {
            this._reconcileWindows(entry);
          }
        } else if (/^%(?:client-session-changed|client-detached)\b/.test(text)) {
          this._reconcileClients(entry);
        }
      });
      entry.ready = control.command("display-message -p '#{pid}:#{start_time}|#{session_id}|#{client_pid}'", {
        onResult: bytes => {
          const [instanceId, sessionId, pid] = bytes.toString().trim().split('|');
          if (instanceId !== target.instanceId || sessionId !== target.sessionId) throw fail('WORKSPACE_UNAVAILABLE', 'The control connection belongs to another server lifetime or session');
          if (!/^\d+$/.test(pid)) throw fail('INTERNAL', 'The control client identity is unavailable');
          control.clientPid = pid; // MSYS uses a POSIX pid, not child_process.pid.
        },
      }).then(() => { entry.readyResolved = true; }).catch(error => { this.entries.delete(key); control.dispose(); throw error; });
    }
    await entry.ready;
    clearTimeout(entry.timer);
    entry.timer = null;
    entry.idleSince = null;
    return entry;
  }

  async _ensureInputControl(entry) {
    if (!this.dedicatedInputChannel || !entry || entry.closed || this.closed) return null;
    if (entry.inputControlReady && entry.inputControl && !entry.inputControl.closed) return entry.inputControl;
    if (entry.inputControlPromise) return entry.inputControlPromise;
    const inputCtrl = this.createControl({
      sessionId: entry.sessionId,
      args: this.serverArgs,
      env: this.env,
      flags: 'no-output,ignore-size',
    });
    entry.inputControl = inputCtrl;
    inputCtrl.on('closed', () => {
      if (entry.inputControl === inputCtrl) {
        entry.inputControl = null;
        entry.inputControlReady = false;
        entry.inputControlPromise = null;
      }
    });
    entry.inputControlPromise = inputCtrl.command("display-message -p '#{pid}:#{start_time}|#{session_id}|#{client_pid}'", {
      onResult: bytes => {
        const [instanceId, sessionId, pid] = bytes.toString().trim().split('|');
        if (instanceId !== entry.instanceId || sessionId !== entry.sessionId) {
          throw fail('WORKSPACE_UNAVAILABLE', 'The control connection belongs to another server lifetime or session');
        }
        if (!/^\d+$/.test(pid)) throw fail('INTERNAL', 'The control client identity is unavailable');
        inputCtrl.clientPid = pid;
      },
    }).then(() => {
      if (entry.closed || this.closed || inputCtrl.closed) {
        try { inputCtrl.dispose(); } catch {}
        return null;
      }
      entry.inputControlReady = true;
      return inputCtrl;
    }).catch(() => {
      if (entry.inputControl === inputCtrl) {
        entry.inputControl = null;
        entry.inputControlReady = false;
        entry.inputControlPromise = null;
      }
      try { inputCtrl.dispose(); } catch {}
      return null;
    });
    return entry.inputControlPromise;
  }

  _newPaneState() {
    return {
      snapshotting: null,
      pauseTimer: null,
      recentResizeUntil: 0,
      burstWindowStart: 0,
      burstBytes: 0,
      burstHasClear: false,
      burstHasScrollbackClear: false,
      coalescing: false,
      coalesceIdleTimer: null,
      coalesceMaxTimer: null,
      expandedHistoryLines: 0,
      deferredUnmuteTimer: null,
      zoomSettle: null,
      isAltScreen: false,
      syncLatch: INITIAL_SYNC_LATCH,
    };
  }

  _isPlainShellCommand(command) {
    const base = String(command || '').trim().split('/').pop() || '';
    return /^(?:z?sh|ba?sh|fish|dash|ash|ksh|tcsh|csh|nu|pwsh)$/i.test(base);
  }

  _finishZoomSettle(paneState) {
    const settle = paneState?.zoomSettle;
    if (!settle) return;
    clearTimeout(settle.initialTimer);
    clearTimeout(settle.idleTimer);
    clearTimeout(settle.maxTimer);
    paneState.zoomSettle = null;
    settle.resolve();
  }

  _cancelAllZoomSettles(ws) {
    if (!ws?.paneStates) return;
    for (const ps of ws.paneStates.values()) {
      this._finishZoomSettle(ps);
    }
  }

  _armResizeBurstWindow(ws, paneIds = null) {
    const until = Date.now() + this.resizeBurstWindowMs;
    const targets = paneIds || ws.paneStates.keys();
    for (const paneId of targets) {
      const ps = ws.paneStates.get(paneId);
      if (!ps) continue;
      ps.recentResizeUntil = until;
      ps.burstWindowStart = 0;
      ps.burstBytes = 0;
      ps.burstHasClear = false;
      ps.burstHasScrollbackClear = false;
    }
  }

  _clearPaneStateTimers(paneState) {
    if (!paneState) return;
    clearTimeout(paneState.pauseTimer);
    clearTimeout(paneState.coalesceIdleTimer);
    clearTimeout(paneState.coalesceMaxTimer);
    clearTimeout(paneState.deferredUnmuteTimer);
    paneState.pauseTimer = null;
    paneState.coalesceIdleTimer = null;
    paneState.coalesceMaxTimer = null;
    paneState.deferredUnmuteTimer = null;
    this._finishZoomSettle(paneState);
  }

  _observeZoomSettleOutput(paneState, bytes) {
    const settle = paneState?.zoomSettle;
    if (!settle) return;
    settle.sawOutput = true;
    clearTimeout(settle.initialTimer);
    settle.initialTimer = null;
    const wasSync = Boolean(settle.syncLatch.active);
    settle.syncLatch = scanSynchronizedOutput(bytes, settle.syncLatch.markerTail, wasSync);
    clearTimeout(settle.idleTimer);
    settle.idleTimer = null;
    if (settle.syncLatch.active) return;
    const delay = (wasSync && !settle.syncLatch.active) ? this.zoomSettleSyncEndMs : this.zoomSettleIdleMs;
    settle.idleTimer = setTimeout(() => this._finishZoomSettle(paneState), delay);
    settle.idleTimer.unref?.();
  }

  async _waitForZoomRedrawSettle(entry, ws, paneId, { isTui = true, isSuperseded = () => false } = {}) {
    const paneState = ws.paneStates.get(paneId);
    if (!paneState || entry.closed || this.closed) return;
    if (isSuperseded()) return;
    await entry.control.command(`refresh-client -A '${paneId}:on'`).catch(() => {});
    if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId) || ws.paneStates.get(paneId) !== paneState) {
      return;
    }
    if (isSuperseded()) {
      if (ws.mutedPanes?.has(paneId)) {
        entry.control.command(`refresh-client -A '${paneId}:off'`).catch(() => {});
      }
      return;
    }
    await new Promise((resolve) => {
      const settle = {
        resolve,
        sawOutput: false,
        syncLatch: INITIAL_SYNC_LATCH,
        initialTimer: null,
        idleTimer: null,
        maxTimer: null,
      };
      paneState.zoomSettle = settle;
      const initialWait = Math.min(this.zoomSettleMaxMs, isTui ? this.zoomSettleTuiWaitMs : this.zoomSettleShellWaitMs);
      settle.initialTimer = setTimeout(() => this._finishZoomSettle(paneState), initialWait);
      settle.initialTimer.unref?.();
      settle.maxTimer = setTimeout(() => this._finishZoomSettle(paneState), this.zoomSettleMaxMs);
      settle.maxTimer.unref?.();
    });
    if (isSuperseded() && ws.mutedPanes?.has(paneId) && !entry.closed && !this.closed) {
      entry.control.command(`refresh-client -A '${paneId}:off'`).catch(() => {});
    }
  }

  _scheduleDeferredUnmuteSnapshot(entry, ws, paneId, delayMs = 200) {
    const paneState = ws.paneStates.get(paneId);
    if (!paneState || entry.closed || this.closed || ws.mutedPanes?.has(paneId)) return;
    if (paneState.deferredUnmuteTimer) {
      clearTimeout(paneState.deferredUnmuteTimer);
      paneState.deferredUnmuteTimer = null;
    }
    paneState.deferredUnmuteTimer = setTimeout(() => {
      paneState.deferredUnmuteTimer = null;
      if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return;
      if (ws.mutedPanes?.has(paneId)) return;
      const needsSync = [...ws.subscribers].some(sub => (
        sub.visible && !sub.closed
        && (!sub.visiblePaneIds || sub.visiblePaneIds.has(paneId))
        && !sub.syncedPanes.has(paneId)
      ));
      if (!needsSync) return;
      const keepLines = Math.max(this.zoomSnapshotHistoryLines, paneState.expandedHistoryLines || 0);
      this._snapshotWindowPane(entry, ws, paneId, {
        maxHistoryLines: keepLines,
        onlyUnsynced: true,
      }).catch(() => {});
    }, delayMs);
    paneState.deferredUnmuteTimer.unref?.();
  }

  _handleWindowPaneOutput(entry, ws, paneId, bytes) {
    const paneState = ws.paneStates.get(paneId);
    if (!paneState || entry.closed || this.closed) return;
    const hasEsc = bytes.indexOf(0x1b) !== -1;
    if (hasEsc) {
      if (bytes.includes(ALT_ENTER_1049_SEQ) || bytes.includes(ALT_ENTER_47_SEQ) || bytes.includes(ALT_ENTER_1047_SEQ)) {
        paneState.isAltScreen = true;
      } else if (bytes.includes(ALT_EXIT_1049_SEQ) || bytes.includes(ALT_EXIT_47_SEQ) || bytes.includes(ALT_EXIT_1047_SEQ)) {
        paneState.isAltScreen = false;
      }
    }
    if (paneState.zoomSettle) {
      this._observeZoomSettleOutput(paneState, bytes);
      return;
    }
    if (paneState.coalescing) {
      clearTimeout(paneState.coalesceIdleTimer);
      paneState.coalesceIdleTimer = setTimeout(() => {
        this._finishPaneBurstCoalesce(entry, ws, paneId);
      }, this.coalesceQuietMs);
      paneState.coalesceIdleTimer.unref?.();
      return;
    }

    const now = Date.now();
    if (!paneState.burstWindowStart || now - paneState.burstWindowStart >= 120) {
      paneState.burstWindowStart = now;
      paneState.burstBytes = 0;
      paneState.burstHasClear = false;
      paneState.burstHasScrollbackClear = false;
    }
    paneState.burstBytes += bytes.length;

    if (hasEsc) {
      const hasClearScrollback = bytes.includes(CLEAR_SCROLLBACK_SEQ) || bytes.includes(RIS_SEQ);
      const hasClearScreen = hasClearScrollback || bytes.includes(CLEAR_SCREEN_HOME_SEQ);
      if (hasClearScreen) paneState.burstHasClear = true;
      if (hasClearScrollback) paneState.burstHasScrollbackClear = true;
    }

    const inResizeWindow = paneState.recentResizeUntil > now;
    const shouldCoalesce = (inResizeWindow && paneState.burstBytes >= this.resizeBurstCoalesceBytes)
      || (paneState.burstHasScrollbackClear && paneState.burstBytes >= this.scrollbackClearCoalesceBytes)
      || (paneState.burstHasClear && paneState.burstBytes >= this.clearBurstCoalesceBytes);
    if (shouldCoalesce) {
      this._beginPaneBurstCoalesce(entry, ws, paneId);
      return;
    }

    if (ws.layoutHoldDepth > 0 && ws.layoutHeldOutputs) {
      if ((ws.layoutHeldBytes || 0) + bytes.length <= MAX_LAYOUT_HOLD_BYTES) {
        let chunks = ws.layoutHeldOutputs.get(paneId);
        if (!chunks) {
          chunks = [];
          ws.layoutHeldOutputs.set(paneId, chunks);
        }
        chunks.push(bytes);
        ws.layoutHeldBytes = (ws.layoutHeldBytes || 0) + bytes.length;
        return;
      }
      this._flushLayoutHeldOutputs(ws);
    }

    ws.batcher.push(paneId, bytes);
  }

  _beginLayoutOutputHold(ws) {
    if (!ws) return;
    ws.layoutHoldDepth = (ws.layoutHoldDepth || 0) + 1;
  }

  _flushLayoutHeldOutputs(ws) {
    if (!ws?.layoutHeldOutputs?.size) {
      if (ws) ws.layoutHeldBytes = 0;
      return;
    }
    const pending = [...ws.layoutHeldOutputs.entries()];
    ws.layoutHeldOutputs.clear();
    ws.layoutHeldBytes = 0;
    for (const [paneId, chunks] of pending) {
      const paneState = ws.paneStates?.get(paneId);
      if (!paneState || paneState.coalescing) continue;
      const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      if (combined.length) ws.batcher.push(paneId, combined);
    }
  }

  _endLayoutOutputHold(ws, entry = null) {
    if (!ws?.layoutHoldDepth) return;
    ws.layoutHoldDepth -= 1;
    if (ws.layoutHoldDepth === 0) {
      this._flushLayoutHeldOutputs(ws);
      if (ws.deferredReconcile && entry && !entry.closed && !this.closed && entry.windowSources.has(ws.state.windowId)) {
        ws.deferredReconcile = false;
        this._reconcileWindow(entry, ws).catch(() => {});
      }
    }
  }

  _beginPaneBurstCoalesce(entry, ws, paneId) {
    const paneState = ws.paneStates.get(paneId);
    if (!paneState || paneState.coalescing) return;
    paneState.coalescing = true;
    paneState.burstWindowStart = 0;
    paneState.burstBytes = 0;
    paneState.burstHasClear = false;
    paneState.burstHasScrollbackClear = false;
    ws.batcher.discard(paneId);
    if (paneState.syncLatch?.active) {
      paneState.syncLatch = INITIAL_SYNC_LATCH;
      this._broadcastWindowOutput(ws, paneId, SYNC_END_BUFFER);
    }
    for (const sub of ws.subscribers) sub.syncedPanes.delete(paneId);
    clearTimeout(paneState.coalesceIdleTimer);
    clearTimeout(paneState.coalesceMaxTimer);
    paneState.coalesceIdleTimer = setTimeout(() => {
      this._finishPaneBurstCoalesce(entry, ws, paneId);
    }, this.coalesceQuietMs);
    paneState.coalesceIdleTimer.unref?.();
    paneState.coalesceMaxTimer = setTimeout(() => {
      this._finishPaneBurstCoalesce(entry, ws, paneId);
    }, this.coalesceMaxMs);
    paneState.coalesceMaxTimer.unref?.();
  }

  _finishPaneBurstCoalesce(entry, ws, paneId) {
    const paneState = ws.paneStates.get(paneId);
    if (!paneState || !paneState.coalescing) return;
    clearTimeout(paneState.coalesceIdleTimer);
    clearTimeout(paneState.coalesceMaxTimer);
    paneState.coalesceIdleTimer = null;
    paneState.coalesceMaxTimer = null;
    paneState.coalescing = false;
    if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return;
    if (![...ws.subscribers].some(sub => sub.visible && !sub.closed)) return;
    const triggerSnapshot = () => {
      if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId) || !ws.paneStates.has(paneId)) return;
      if (![...ws.subscribers].some(sub => sub.visible && !sub.closed)) return;
      const keepLines = Math.max(this.resizeSnapshotHistoryLines, paneState.expandedHistoryLines || 0);
      this._snapshotWindowPane(entry, ws, paneId, { maxHistoryLines: keepLines }).catch(() => {});
    };
    if (paneState.snapshotting) {
      paneState.snapshotting.then(triggerSnapshot, triggerSnapshot);
      return;
    }
    triggerSnapshot();
  }

  _disposeWindowSource(ws, entry = null) {
    this._stopBackgroundSummaryTimers(ws);
    ws.lastPaneSummaries.clear();
    ws.pendingZoomRequest = null;
    ws.zoomDrainPromise = null;
    ws.effectiveActivePaneId = null;
    ws.effectiveZoomed = null;
    ws.layoutHoldDepth = 0;
    ws.layoutHeldOutputs?.clear?.();
    ws.layoutHeldBytes = 0;
    ws.batcher.dispose();
    if (entry && !entry.closed && !this.closed && ws.state?.panes) {
      for (const pane of ws.state.panes) {
        if ((!pane.kind || pane.kind === 'terminal') && !ws.mutedPanes?.has(pane.id)) {
          ws.mutedPanes?.add(pane.id);
          entry.control.command(`refresh-client -A '${pane.id}:off'`).catch(() => {});
        }
      }
    }
    for (const sub of ws.subscribers || []) {
      this._clearBackgroundMuteTimer(sub);
      sub.flow?.dispose?.();
    }
    for (const paneState of ws.paneStates.values()) {
      this._clearPaneStateTimers(paneState);
    }
    ws.paneStates.clear();
    ws.paneRings?.clear();
    ws.inputLedger?.clients?.clear();
    ws.mutedPanes?.clear();
    ws.paneOwners?.clear();
    ws.sizeOwnerOverride = null;
    if (entry?.programScanners && ws.state?.panes) {
      for (const pane of ws.state.panes) {
        if (!entry.sources?.has(pane.id)) entry.programScanners.delete(pane.id);
      }
    }
    ws.sizeOwnerPaneId = null;
    ws.multiClientStageActive = false;
    ws.multiClientLayoutPromise = null;
    ws.multiClientLayoutAgain = false;
    if (ws.inputQueues) {
      for (const queue of ws.inputQueues.values()) {
        queue.chunks.length = 0;
        queue.queuedBytes = 0;
        for (const waiter of queue.waiters.splice(0)) waiter.resolve(false);
      }
      ws.inputQueues.clear();
    }
  }

  _resolveInputControl(entry) {
    if (!this.dedicatedInputChannel || !entry || entry.closed || this.closed) return null;
    if (entry.inputControlReady && entry.inputControl && !entry.inputControl.closed) {
      return entry.inputControl;
    }
    return this._ensureInputControl(entry);
  }

  async _sendWindowInputChunks(entry, ws, subscriber, paneId, buf) {
    try {
      const dedicatedOrPromise = this._resolveInputControl(entry);
      const dedicated = dedicatedOrPromise && typeof dedicatedOrPromise.then === 'function'
        ? await dedicatedOrPromise
        : dedicatedOrPromise;
      for (let offset = 0; offset < buf.length; offset += INPUT_CHUNK_BYTES) {
        if (subscriber.closed || entry.closed) return false;
        const slice = buf.subarray(offset, offset + INPUT_CHUNK_BYTES);
        const ctrl = (dedicated && !dedicated.closed) ? dedicated : entry.control;
        await ctrl.command(`send-keys -H -t ${paneId} ${encodeHexBytes(slice)}`);
      }
      this._emitPaneInput(paneId, buf);
      return true;
    } catch (error) {
      if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
        this._reconcileWindow(entry, ws).catch(() => {});
        return false;
      }
      throw error;
    }
  }

  _kickWindowInputQueue(entry, ws, paneId, queue) {
    queue.pipelineControl = null;
    if (!queue.chunks.length) return;
    queue.inflight = 1;
    void (async () => {
      try {
        while (queue.chunks.length) {
          const rawChunks = queue.chunks.splice(0);
          const rawWaiters = queue.waiters.splice(0);
          queue.queuedBytes = 0;
          if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) {
            for (const waiter of rawWaiters) waiter.resolve(false);
            continue;
          }
          const chunks = [];
          const waiters = [];
          for (let i = 0; i < rawWaiters.length; i++) {
            const waiter = rawWaiters[i];
            if (waiter.subscriber?.closed) {
              waiter.resolve(false);
              continue;
            }
            if (rawChunks[i]) chunks.push(rawChunks[i]);
            waiters.push(waiter);
          }
          if (!chunks.length) continue;
          const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          let ok = true;
          try {
            const dedicatedOrPromise = this._resolveInputControl(entry);
            const dedicated = dedicatedOrPromise && typeof dedicatedOrPromise.then === 'function'
              ? await dedicatedOrPromise
              : dedicatedOrPromise;
            for (let offset = 0; offset < combined.length; offset += INPUT_CHUNK_BYTES) {
              if (entry.closed || this.closed) {
                ok = false;
                break;
              }
              const slice = combined.subarray(offset, offset + INPUT_CHUNK_BYTES);
              const ctrl = (dedicated && !dedicated.closed) ? dedicated : entry.control;
              await ctrl.command(`send-keys -H -t ${paneId} ${encodeHexBytes(slice)}`);
            }
            if (ok) this._emitPaneInput(paneId, combined);
          } catch (error) {
            if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
              this._reconcileWindow(entry, ws).catch(() => {});
              for (const waiter of waiters) waiter.resolve(false);
              continue;
            }
            for (const waiter of waiters) waiter.reject(error);
            continue;
          }
          for (const waiter of waiters) waiter.resolve(waiter.subscriber?.closed ? false : ok);
        }
      } finally {
        queue.inflight = 0;
      }
    })();
  }

  _send(subscriber, frame) {
    if (subscriber.closed) return;
    try {
      subscriber.send(frame.type === 'output' || frame.type === 'snapshot' ? { ...frame, seq: ++subscriber.seq } : frame);
    } catch {
      subscriber.close?.();
      subscriber.end?.(1013, 'slow subscriber');
    }
  }

  _sendWindowFrame(subscriber, frame) {
    if (subscriber.closed) return;
    if (frame && typeof frame === 'object' && frame.type === 'layout') {
      subscriber.layoutSent = true;
    }
    try {
      subscriber.send(frame);
    } catch {
      subscriber.close?.();
      subscriber.end?.(1013, 'slow subscriber');
    }
  }

  _broadcast(source, frame) {
    for (const subscriber of source.subscribers) {
      if (!subscriber.visible || subscriber.closed || (frame.type === 'output' && !subscriber.synced)) continue;
      if (frame.type === 'snapshot') subscriber.synced = true;
      this._send(subscriber, frame);
    }
  }

  _broadcastWindowOutput(ws, paneId, bytes) {
    let paneNum;
    try { paneNum = parsePaneNum(paneId); } catch { return; }
    const paneState = ws.paneStates.get(paneId);
    if (paneState) {
      const scan = scanSynchronizedOutput(bytes, paneState.syncLatch?.markerTail || '', Boolean(paneState.syncLatch?.active));
      paneState.syncLatch = { markerTail: scan.markerTail, active: scan.active };
    }
    ws.paneRings?.get(paneId)?.push(bytes);
    for (const subscriber of [...ws.subscribers]) {
      if (!subscriber.visible || subscriber.backgroundMuted || subscriber.closed || !subscriber.syncedPanes.has(paneId)) continue;
      if (subscriber.visiblePaneIds && !subscriber.visiblePaneIds.has(paneId)) continue;
      const nextSeq = (((subscriber.paneSeqs.get(paneId) ?? 0) + 1) >>> 0);
      subscriber.paneSeqs.set(paneId, nextSeq);
      const frame = encodeOutputFrame(paneNum, nextSeq, bytes);
      if (subscriber.flow) subscriber.flow.enqueueOutput(paneId, frame, bytes.length, bytes);
      else this._sendWindowFrame(subscriber, frame);
    }
  }

  _broadcastWindowControl(ws, frame) {
    for (const subscriber of [...ws.subscribers]) {
      if (subscriber.closed) continue;
      this._sendWindowFrame(subscriber, frame);
    }
  }

  _announce(source, foreign) {
    for (const subscriber of source.subscribers) {
      const resizeAllowed = source.target.singlePane && !foreign && this._owner(source) === subscriber;
      const key = `${source.target.cols}:${source.target.rows}:${resizeAllowed}`;
      if (subscriber.announcement === key) continue;
      subscriber.announcement = key;
      this._send(subscriber, { type: 'ready', protocol: 1, ...source.target, resizeAllowed });
    }
  }

  _isActiveForeground(item) {
    return Boolean(item && item.visible && !item.closed && !item.background && !item.passive);
  }

  _windowOwnerCandidates(ws) {
    const visible = [...ws.subscribers].filter(item => item.visible && !item.closed);
    const foreground = visible.filter(item => !item.background);
    const active = foreground.filter(item => !item.passive);
    return active.length ? active : (foreground.length ? foreground : visible);
  }

  _claimedPaneIds(ws, subscriber) {
    if (!subscriber || subscriber.closed || !subscriber.visible || subscriber.background) return [];
    const liveIds = new Set(ws.state.panes.map(p => p.id));
    const focusedLive = subscriber.focusedPaneId && liveIds.has(subscriber.focusedPaneId)
      ? subscriber.focusedPaneId
      : null;
    if (subscriber.viewportMode === 'spatial' && Array.isArray(subscriber.viewportDemands) && subscriber.viewportDemands.length) {
      const ids = [...new Set(subscriber.viewportDemands.map(d => d?.paneId).filter(id => liveIds.has(id)))];
      if (ids.length && (!focusedLive || ids.includes(focusedLive))) return ids;
    }
    if (subscriber.visiblePaneIds && subscriber.visiblePaneIds.size > 0) {
      const ids = [...subscriber.visiblePaneIds].filter(id => liveIds.has(id));
      if (ids.length && (!focusedLive || ids.includes(focusedLive))) return ids;
    }
    if (focusedLive) return [focusedLive];
    const fallback = ws.state.activePaneId && liveIds.has(ws.state.activePaneId)
      ? ws.state.activePaneId
      : ws.state.panes[0]?.id;
    return fallback ? [fallback] : [];
  }

  _paneOwnersSignature(ws) {
    if (!ws.paneOwners?.size) return '';
    return [...ws.paneOwners.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([paneId, sub]) => `${paneId}:${sub.order}`)
      .join(',');
  }

  _subscriberClaimedPaneCount(ws, subscriber) {
    if (!ws.paneOwners?.size) return 0;
    let count = 0;
    for (const holder of ws.paneOwners.values()) {
      if (holder === subscriber) count += 1;
    }
    return count;
  }

  _reconcilePaneOwners(ws) {
    if (!ws.paneOwners) ws.paneOwners = new Map();
    const liveIds = new Set(ws.state.panes.map(p => p.id));
    const candidates = this._windowOwnerCandidates(ws);
    const candidateSet = new Set(candidates);
    if (ws.windowTakeoverOwner && (!ws.subscribers.has(ws.windowTakeoverOwner) || !candidateSet.has(ws.windowTakeoverOwner))) {
      ws.windowTakeoverOwner = null;
    }
    if (ws.sizeOwnerPaneId && !liveIds.has(ws.sizeOwnerPaneId)) {
      ws.sizeOwnerOverride = null;
      ws.sizeOwnerPaneId = null;
    }
    const desiredBySub = new Map();
    for (const sub of candidates) {
      desiredBySub.set(sub, new Set(this._claimedPaneIds(ws, sub)));
    }

    // 1. Prune deleted panes, inactive holders, or panes a holder navigated away from.
    for (const [paneId, holder] of [...ws.paneOwners.entries()]) {
      if (!liveIds.has(paneId) || !candidateSet.has(holder)) {
        ws.paneOwners.delete(paneId);
        continue;
      }
      if (ws.windowTakeoverOwner === holder) continue;
      if (ws.sizeOwnerOverride === holder && ws.sizeOwnerPaneId === paneId) continue;
      const desired = desiredBySub.get(holder);
      if (desired && !desired.has(paneId)) {
        ws.paneOwners.delete(paneId);
      }
    }

    // If an active subscriber holds explicit full-window takeover, keep newly added panes covered too.
    if (ws.windowTakeoverOwner && candidateSet.has(ws.windowTakeoverOwner)) {
      for (const pane of ws.state.panes) {
        if (!ws.paneOwners.has(pane.id)) {
          ws.paneOwners.set(pane.id, ws.windowTakeoverOwner);
        }
      }
      return;
    }

    // 2. Option A: Free panes are claimed automatically (earliest active subscriber wins ties),
    // while panes actively held by another subscriber are never auto-stolen.
    const ordered = [...candidates].sort((a, b) => a.order - b.order);
    for (const sub of ordered) {
      const desired = desiredBySub.get(sub);
      if (!desired) continue;
      for (const paneId of desired) {
        if (!ws.paneOwners.has(paneId)) {
          ws.paneOwners.set(paneId, sub);
        }
      }
    }
  }

  _windowOwner(ws) {
    const candidates = this._windowOwnerCandidates(ws);
    if (!candidates.length) return null;
    if (ws.sizeOwnerOverride && candidates.includes(ws.sizeOwnerOverride)) {
      return ws.sizeOwnerOverride;
    }
    if (ws.windowTakeoverOwner && candidates.includes(ws.windowTakeoverOwner)) {
      return ws.windowTakeoverOwner;
    }
    const holders = candidates.filter(sub => this._subscriberClaimedPaneCount(ws, sub) > 0);
    const pool = holders.length ? holders : candidates;
    if (ws.state.panes.length > 1) {
      const tileHolders = pool.filter(item => item.viewportMode === 'tile');
      if (tileHolders.length) return tileHolders.sort((a, b) => b.order - a.order)[0];
      const desktops = pool.filter(item => item.device !== 'mobile');
      if (desktops.length) return desktops.sort((a, b) => a.order - b.order)[0];
    }
    return pool.sort((a, b) => a.order - b.order)[0];
  }

  _hasPeerForegroundSubscriber(ws, subscriber) {
    for (const item of ws.subscribers) {
      if (item !== subscriber && item.visible && !item.closed && !item.background) return true;
    }
    return false;
  }

  _foregroundSubscriberCount(ws) {
    let count = 0;
    for (const item of ws.subscribers) {
      if (item.visible && !item.closed && !item.background) count += 1;
    }
    return count;
  }

  _paneOwner(ws, paneId) {
    const candidates = this._windowOwnerCandidates(ws);
    const explicit = ws.paneOwners?.get(paneId);
    if (explicit && ws.subscribers.has(explicit) && candidates.includes(explicit)) {
      return explicit;
    }
    return null;
  }

  _canSubscriberUsePane(ws, subscriber, paneId) {
    if (!subscriber || subscriber.closed || !subscriber.visible || subscriber.background) return false;
    const candidates = this._windowOwnerCandidates(ws);
    if (!candidates.includes(subscriber)) return false;
    const holder = this._paneOwner(ws, paneId);
    return !holder || holder === subscriber;
  }

  _activeInteractiveSubscribers(ws) {
    const active = [...ws.subscribers].filter(item => this._isActiveForeground(item));
    if (active.length <= 1) return active;
    const holders = active.filter(sub => this._subscriberClaimedPaneCount(ws, sub) > 0);
    return holders.length ? holders : active;
  }

  _hasPeerActiveInteractive(ws, subscriber) {
    return this._activeInteractiveSubscribers(ws).some(item => item !== subscriber);
  }

  _releaseSubscriberPaneOwners(ws, subscriber, exceptPaneId = null) {
    if (!ws.paneOwners) return;
    if (ws.windowTakeoverOwner === subscriber && !exceptPaneId) {
      ws.windowTakeoverOwner = null;
    }
    for (const [id, owner] of ws.paneOwners.entries()) {
      if (owner === subscriber && id !== exceptPaneId) ws.paneOwners.delete(id);
    }
  }

  _syncTakeoverState(ws, owner, foreignPids) {
    if (ws.windowTakeoverOwner && (!ws.subscribers.has(ws.windowTakeoverOwner) || !this._isActiveForeground(ws.windowTakeoverOwner))) {
      ws.windowTakeoverOwner = null;
    }
    if (ws.sizeOwnerOverride && (!ws.subscribers.has(ws.sizeOwnerOverride) || !this._isActiveForeground(ws.sizeOwnerOverride))) {
      ws.sizeOwnerOverride = null;
      ws.sizeOwnerPaneId = null;
    }
    if (ws.sizeOwnerPaneId && ws.paneOwners?.get(ws.sizeOwnerPaneId) !== ws.sizeOwnerOverride) {
      ws.sizeOwnerOverride = null;
      ws.sizeOwnerPaneId = null;
    }
    if (!ws.takeoverSubscriber) return;
    if (ws.takeoverSubscriber !== owner || ws.takeoverSubscriber.closed || !ws.takeoverSubscriber.visible || foreignPids.size === 0) {
      ws.takeoverSubscriber = null;
      ws.takeoverForeignPids = null;
      return;
    }
    for (const pid of foreignPids) {
      if (!ws.takeoverForeignPids?.has(pid)) {
        ws.takeoverSubscriber = null;
        ws.takeoverForeignPids = null;
        return;
      }
    }
  }

  _computeWindowLease(ws, subscriber, owner, foreignPids) {
    const candidates = this._windowOwnerCandidates(ws);
    const inCandidates = candidates.includes(subscriber);
    const isWindowOwner = Boolean(owner === subscriber && subscriber.visible && !subscriber.closed);
    const paneLeases = {};
    let anyPaneAllowed = false;
    for (const pane of ws.state.panes) {
      const holder = this._paneOwner(ws, pane.id);
      const isPaneOwner = Boolean(inCandidates && (!holder || holder === subscriber));
      if (isPaneOwner) anyPaneAllowed = true;
      paneLeases[pane.id] = {
        owner: isPaneOwner,
        inputAllowed: isPaneOwner,
        claimed: Boolean(holder),
        ...(!isPaneOwner && holder ? { driverDevice: holder.device || 'desktop' } : {}),
        ...(!isPaneOwner && !holder && owner ? { driverDevice: owner.device || 'desktop' } : {}),
      };
    }
    let sizeLease = 'observer';
    if (isWindowOwner) {
      sizeLease = (foreignPids.size === 0 || ws.takeoverSubscriber === subscriber) ? 'owner' : 'follow-foreign';
    } else if (anyPaneAllowed) {
      sizeLease = 'follow-peer';
    }
    return {
      sizeLease,
      inputAllowed: anyPaneAllowed,
      paneLeases,
      sizeOverridden: Boolean(ws.sizeOwnerOverride && ws.sizeOwnerOverride === subscriber),
    };
  }

  _announceWindow(ws, foreignPids) {
    this._reconcilePaneOwners(ws);
    const owner = this._windowOwner(ws);
    this._syncTakeoverState(ws, owner, foreignPids);
    const foreignClient = foreignPids.size > 0;
    for (const subscriber of [...ws.subscribers]) {
      const { sizeLease, inputAllowed, paneLeases, sizeOverridden } = this._computeWindowLease(ws, subscriber, owner, foreignPids);
      const soloClient = !this._hasPeerActiveInteractive(ws, subscriber) && !foreignClient;
      const leaseSig = ws.state.panes.map(pane => `${pane.id}:${paneLeases[pane.id]?.inputAllowed ? 1 : 0}:${paneLeases[pane.id]?.claimed ? 1 : 0}:${paneLeases[pane.id]?.driverDevice || ''}`).join(',');
      const key = `${ws.state.windowCols}:${ws.state.windowRows}:${ws.state.zoomed}:${sizeLease}:${inputAllowed}:${foreignClient}:${soloClient ? 1 : 0}:${sizeOverridden ? 1 : 0}:${leaseSig}`;
      if (subscriber.announcement === key) continue;
      subscriber.announcement = key;
      this._sendWindowFrame(subscriber, {
        type: 'ready',
        protocol: 1,
        instanceId: ws.state.instanceId,
        sessionId: ws.state.sessionId,
        windowId: ws.state.windowId,
        windowCols: ws.state.windowCols,
        windowRows: ws.state.windowRows,
        zoomed: ws.state.zoomed,
        sizeLease,
        inputAllowed,
        foreignClient,
        soloClient,
        paneLeases,
        inputAck: true,
        resizeSplits: true,
        stageLayout: true,
        parkedStage: true,
        multiClientLayout: true,
        paneLevelLease: true,
        ...(sizeOverridden ? { sizeOverridden: true } : {}),
      });
    }
  }

  async _snapshot(entry, source) {
    if (source.snapshotting) return source.snapshotting;
    source.synced = false;
    const task = entry.control.command(this.snapshotCommand(source.target.paneId), {
      onResult: bytes => {
        const snapshot = decodeSnapshot(bytes);
        if (snapshot.paneId !== source.target.paneId || snapshot.instanceId !== source.target.instanceId || snapshot.windowId !== source.target.windowId) throw fail('PANE_NOT_FOUND', 'The snapshot belongs to another pane');
        source.target.cols = snapshot.cols;
        source.target.rows = snapshot.rows;
        source.synced = true;
        // Native capture cuts this pane's queued raw output at the same callback
        // that serializes its state. Resynchronize every subscriber at that fence.
        this._broadcast(source, { type: 'snapshot', encoding: 'base64', data: snapshot.dataBase64, cols: snapshot.cols, rows: snapshot.rows, historyLines: snapshot.historyLines, historyTotal: snapshot.historyTotal });
      },
    });
    source.snapshotting = task;
    try { await task; }
    catch (error) {
      source.synced = false;
      for (const subscriber of [...source.subscribers]) {
        this._send(subscriber, { type: 'error', code: error.code || 'INTERNAL', message: 'The pane could not be resynchronized', retryable: error.retryable === true });
        subscriber.end?.(error.retryable ? 1011 : 1008, 'snapshot failed');
        subscriber.close();
      }
      throw error;
    } finally { if (source.snapshotting === task) source.snapshotting = null; }
  }

  _syncPaneMutes(entry, ws, { deferSnapshot = false } = {}) {
    if (!entry || entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return;
    if (!ws.mutedPanes) ws.mutedPanes = new Set();
    const nonRichIds = new Set(ws.state.panes.filter(p => !p.kind || p.kind === 'terminal').map(p => p.id));
    const desiredActive = new Set();
    for (const sub of ws.subscribers) {
      if (sub.closed || !sub.visible || sub.backgroundMuted) continue;
      if (sub.visiblePaneIds && sub.visiblePaneIds.size > 0) {
        for (const id of sub.visiblePaneIds) {
          if (nonRichIds.has(id)) desiredActive.add(id);
        }
      } else {
        for (const id of nonRichIds) desiredActive.add(id);
      }
    }
    for (const id of nonRichIds) {
      if (!desiredActive.has(id)) {
        if (!ws.mutedPanes.has(id)) {
          ws.mutedPanes.add(id);
          const paneState = ws.paneStates.get(id);
          if (paneState?.deferredUnmuteTimer) {
            clearTimeout(paneState.deferredUnmuteTimer);
            paneState.deferredUnmuteTimer = null;
          }
          ws.batcher.discard(id);
          for (const sub of ws.subscribers) {
            sub.syncedPanes.delete(id);
            sub.flow?.resetPane(id);
          }
          entry.control.command(`refresh-client -A '${id}:off'`).catch(() => {});
        }
      } else if (ws.mutedPanes.has(id)) {
        ws.mutedPanes.delete(id);
        const paneState = ws.paneStates.get(id);
        if (deferSnapshot) {
          this._scheduleDeferredUnmuteSnapshot(entry, ws, id);
        } else {
          const keepLines = Math.max(this.zoomSnapshotHistoryLines, paneState?.expandedHistoryLines || 0);
          this._snapshotWindowPane(entry, ws, id, { maxHistoryLines: keepLines }).catch(() => {});
        }
      }
    }
  }

  _hiddenTerminalPaneIds(ws) {
    const subs = [...ws.subscribers].filter(wantsPaneSummaries);
    return ws.state.panes
      .filter(pane => (!pane.kind || pane.kind === 'terminal') && subs.some(sub => !sub.visiblePaneIds.has(pane.id)))
      .map(pane => pane.id);
  }

  _clearBackgroundMuteTimer(subscriber) {
    if (subscriber?.backgroundMuteTimer) {
      clearTimeout(subscriber.backgroundMuteTimer);
      subscriber.backgroundMuteTimer = null;
    }
  }

  _stopBackgroundSummaryTimers(ws) {
    clearInterval(ws.summaryTimer);
    clearTimeout(ws.summaryFirstTimer);
    ws.summaryTimer = null;
    ws.summaryFirstTimer = null;
  }

  _syncBackgroundSummaryTimer(entry, ws, { scheduleImmediate = false } = {}) {
    if (entry.closed || this.closed || entry.windowSources.get(ws.state.windowId) !== ws
      || !(this.paneSummaryIntervalMs > 0) || !this._hiddenTerminalPaneIds(ws).length) {
      this._stopBackgroundSummaryTimers(ws);
      return;
    }
    const poll = () => this._pollBackgroundPaneSummaries(entry, ws).catch(() => {});
    if (!ws.summaryTimer) {
      ws.summaryTimer = setInterval(poll, this.paneSummaryIntervalMs);
      ws.summaryTimer.unref?.();
    }
    if (scheduleImmediate && !ws.summaryFirstTimer) {
      ws.summaryFirstTimer = setTimeout(() => {
        ws.summaryFirstTimer = null;
        poll();
      }, PANE_SUMMARY_FIRST_DELAY_MS);
      ws.summaryFirstTimer.unref?.();
    }
  }

  async _pollBackgroundPaneSummaries(entry, ws) {
    if (entry.closed || this.closed || entry.windowSources.get(ws.state.windowId) !== ws
      || ws.summaryInFlight || ws.layoutHoldDepth > 0) return;
    const hiddenSubs = [...ws.subscribers].filter(wantsPaneSummaries);
    const paneIds = this._hiddenTerminalPaneIds(ws);
    if (!paneIds.length) {
      this._syncBackgroundSummaryTimer(entry, ws);
      return;
    }

    ws.summaryInFlight = true;
    try {
      if (!entry.control?.command) return;
      let targetPaneIds = paneIds;
      const activityTokens = new Map();
      const canCheckActivity = Boolean(
        ws.lastPaneSummaries.size > 0
        && entry.control.supportsQueryCommands
        && (entry.paneOutputOffsetAvailable || ws.state.panes.some(p => p.parked)),
      );
      if (canCheckActivity) {
        try {
          const probeRaw = await entry.control.command(
            `list-panes -s -t ${ws.state.sessionId} -F 'O${FIELD_SEP}#{pane_id}${FIELD_SEP}#{pane_output_offset}${FIELD_SEP}#{window_activity}${FIELD_SEP}#{window_panes}'`,
          );
          for (const line of String(probeRaw || '').split('\n')) {
            if (!line.startsWith(`O${FIELD_SEP}`)) continue;
            const parts = line.slice(1 + FIELD_SEP.length).split(FIELD_SEP);
            if (parts.length < 4) continue;
            const [pid, offRaw, actRaw, wpCountRaw] = parts;
            if (/^\d+$/.test(offRaw || '')) {
              entry.paneOutputOffsetAvailable = true;
              activityTokens.set(pid, `off:${offRaw}`);
            } else if (wpCountRaw === '1' && /^\d+$/.test(actRaw || '')) {
              activityTokens.set(pid, `act:${actRaw}`);
            }
          }
        } catch { /* fall back to full capture */ }
        if (activityTokens.size > 0) {
          targetPaneIds = paneIds.filter((id) => {
            if (!ws.lastPaneSummaries.has(id)) return true;
            const token = activityTokens.get(id);
            if (!token) return true;
            const ps = ws.paneStates.get(id);
            return !ps || ps.lastSummaryActivityToken !== token;
          });
          if (!targetPaneIds.length) return;
        }
      }

      const cmds = targetPaneIds.map(id => `capture-pane -p -J -t ${id} -S -25`);
      const results = await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
      if (entry.closed || this.closed || entry.windowSources.get(ws.state.windowId) !== ws || ws.layoutHoldDepth > 0) return;

      const buffers = Array.isArray(results) ? results : [results];
      const hiddenPaneIds = new Set(this._hiddenTerminalPaneIds(ws));
      const paneWidthById = new Map(ws.state.panes.map(pane => [pane.id, Number(pane.width || 0)]));
      const perSubUpdates = new Map();
      const updatedAt = Date.now();
      for (const [i, paneId] of targetPaneIds.entries()) {
        const raw = buffers[i];
        if (raw == null || !hiddenPaneIds.has(paneId)) continue;
        const token = activityTokens.get(paneId);
        if (token) {
          const ps = ws.paneStates.get(paneId);
          if (ps) ps.lastSummaryActivityToken = token;
        }
        const paneWidth = paneWidthById.get(paneId) || 0;
        const isSqueezed = paneWidth > 0 && paneWidth < MIN_READABLE_SUMMARY_COLS;
        const prevSummary = ws.lastPaneSummaries.get(paneId);
        const parsed = cleanPaneExcerpt(raw.toString('utf8'), {
          maxLines: 2,
          paneWidth: paneWidth > 0 ? paneWidth : null,
        });
        const keepPrevReadable = isSqueezed && Boolean(prevSummary && (prevSummary.text || prevSummary.url));
        const text = keepPrevReadable ? (prevSummary.text || '') : parsed.text;
        const kindHint = keepPrevReadable ? (prevSummary.kindHint || 'output') : parsed.kindHint;
        const url = keepPrevReadable ? (prevSummary.url || null) : parsed.url;
        const contextPct = parsed.contextPct ?? (isSqueezed ? (prevSummary?.contextPct ?? null) : null);
        const summaryUpdatedAt = keepPrevReadable && parsed.contextPct == null ? (prevSummary.updatedAt || updatedAt) : updatedAt;
        const sig = `${text}\0${kindHint}\0${url || ''}\0${contextPct ?? ''}`;
        const summaryEntry = { ...parsed, text, kindHint, url, contextPct, sig, updatedAt: summaryUpdatedAt };
        ws.lastPaneSummaries.set(paneId, summaryEntry);
        this._recordPersistedSummary(ws.state.instanceId, paneId, summaryEntry);
        for (const sub of hiddenSubs) {
          if (!wantsPaneSummaries(sub) || sub.visiblePaneIds.has(paneId) || sub.summarySent.get(paneId) === sig) continue;
          sub.summarySent.set(paneId, sig);
          if (!perSubUpdates.has(sub)) perSubUpdates.set(sub, {});
          perSubUpdates.get(sub)[paneId] = { text, kindHint, url, contextPct, updatedAt: summaryUpdatedAt };
        }
      }
      for (const [sub, summaries] of perSubUpdates) {
        this._sendWindowFrame(sub, { type: 'pane-summary', summaries });
      }
    } catch {
      // A stale pane or a busy control client can be retried on the next tick.
    } finally {
      ws.summaryInFlight = false;
    }
  }

  _recoverOverflowPane(entry, ws, paneId) {
    if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId) || !ws.paneStates.has(paneId)) return;
    if (ws.mutedPanes?.has(paneId)) return;
    const paneState = ws.paneStates.get(paneId);
    const keepLines = Math.max(this.resizeSnapshotHistoryLines, paneState?.expandedHistoryLines || 0);
    this._snapshotWindowPane(entry, ws, paneId, { maxHistoryLines: keepLines }).catch(() => {});
  }

  _applyWindowPaneSnapshot(ws, paneId, snapBytes, { maxHistoryLines = this.initialSnapshotHistoryLines, extraHistoryBytes = null, wantedHistory = maxHistoryLines, byteBudget = 0, onlyUnsynced = false } = {}) {
    const snapshot = decodeSnapshot(snapBytes);
    const pane = ws.state.panes.find(item => item.id === paneId);
    const expectedWindowId = pane?.physicalWindowId || ws.state.windowId;
    if (snapshot.paneId !== paneId || snapshot.instanceId !== ws.state.instanceId || snapshot.windowId !== expectedWindowId) {
      throw fail('PANE_NOT_FOUND', 'The snapshot belongs to another pane');
    }
    if (pane) { pane.width = snapshot.cols; pane.height = snapshot.rows; }
    if (onlyUnsynced) ws.batcher.flush(paneId);
    else ws.batcher.discard(paneId);
    const paneNum = parsePaneNum(paneId);
    const rawData = Buffer.from(snapshot.dataBase64, 'base64');
    const paneState = ws.paneStates.get(paneId);
    if (paneState) {
      paneState.isAltScreen = rawData.includes(ALT_ENTER_1049_SEQ);
      paneState.syncLatch = INITIAL_SYNC_LATCH;
    }
    let clippedExtra = null;
    if (extraHistoryBytes?.length && (snapshot.historyTotal ?? 0) > 250 && (snapshot.historyLines ?? 0) === 250) {
      const wantExtra = Math.min(wantedHistory, snapshot.historyTotal) - 250;
      clippedExtra = trimExtraHistoryLines(extraHistoryBytes, wantExtra);
    }
    const compacted = compactNativeSnapshot(rawData, {
      rows: snapshot.rows,
      maxHistoryLines,
      extraHistoryBytes: clippedExtra,
      maxBytes: byteBudget,
    });
    const data = compacted.data;
    const historyLines = compacted.historyLines ?? snapshot.historyLines ?? 0;
    const historyTotal = Math.max(snapshot.historyTotal ?? 0, compacted.historyTotal ?? 0);
    const isCoalescing = Boolean(paneState?.coalescing);
    for (const subscriber of [...ws.subscribers]) {
      if (!subscriber.visible || subscriber.backgroundMuted || subscriber.closed) continue;
      if (subscriber.visiblePaneIds && !subscriber.visiblePaneIds.has(paneId)) continue;
      if (onlyUnsynced && subscriber.syncedPanes.has(paneId)) continue;
      subscriber.flow?.resetPane(paneId);
      const prevSeq = subscriber.paneSeqs.get(paneId);
      const nextSeq = prevSeq === undefined ? 0 : ((prevSeq + 1) >>> 0);
      if (!isCoalescing) subscriber.syncedPanes.add(paneId);
      subscriber.paneSeqs.set(paneId, nextSeq);
      if (subscriber.ackEnabled) {
        const frames = encodeSnapshotChunkFrames({
          paneNum,
          seq: nextSeq,
          cols: snapshot.cols,
          rows: snapshot.rows,
          historyLines,
          historyTotal,
          data,
        });
        for (const frame of frames) this._sendWindowFrame(subscriber, frame);
      } else {
        this._sendWindowFrame(subscriber, encodeSnapshotFrame({
          paneNum,
          seq: nextSeq,
          cols: snapshot.cols,
          rows: snapshot.rows,
          historyLines,
          historyTotal,
          data,
        }));
      }
    }
  }

  async _snapshotWindowPane(entry, ws, paneId, options = {}) {
    const paneState = ws.paneStates.get(paneId);
    if (!paneState || ws.mutedPanes?.has(paneId)) return;
    if (paneState.deferredUnmuteTimer) {
      clearTimeout(paneState.deferredUnmuteTimer);
      paneState.deferredUnmuteTimer = null;
    }
    const onlyUnsynced = options.onlyUnsynced === true;
    const wantedHistory = Math.max(
      options.maxHistoryLines ?? this.initialSnapshotHistoryLines,
      paneState.expandedHistoryLines || 0,
    );
    const byteBudget = options.byteBudget ?? (
      wantedHistory > this.initialSnapshotHistoryLines ? this.deepHistoryByteBudget : this.snapshotByteBudget
    );
    if (paneState.snapshotting) {
      if (wantedHistory > (paneState.inFlightHistoryLines || 0) || (paneState.inFlightOnlyUnsynced && !onlyUnsynced)) {
        const prevOnlyUnsynced = paneState.pendingSnapshot ? paneState.pendingSnapshot.onlyUnsynced : true;
        paneState.pendingSnapshot = {
          maxHistoryLines: Math.max(wantedHistory, paneState.pendingSnapshot?.maxHistoryLines || 0),
          byteBudget: Math.max(byteBudget, paneState.pendingSnapshot?.byteBudget || 0),
          onlyUnsynced: Boolean(prevOnlyUnsynced && onlyUnsynced),
        };
      }
      return paneState.snapshotting;
    }
    if (!onlyUnsynced) {
      for (const subscriber of ws.subscribers) subscriber.syncedPanes.delete(paneId);
    }
    const useNativeV2 = !this._hasCustomSnapshotCommand && (entry.snapshotVersion || 1) >= 2 && wantedHistory > 250;
    const useV1Splice = !this._hasCustomSnapshotCommand && !useNativeV2 && wantedHistory > 250;
    const cmd = useNativeV2
      ? `capture-pane -Q -p -t ${paneId} -S -${wantedHistory}`
      : (useV1Splice
        ? `capture-pane -e -p -t ${paneId} -S -${wantedHistory} -E -251 ; ${this.snapshotCommand(paneId)}`
        : this.snapshotCommand(paneId));
    paneState.inFlightHistoryLines = wantedHistory;
    paneState.inFlightOnlyUnsynced = onlyUnsynced;
    const task = entry.control.command(cmd, {
      ...(useV1Splice ? { blocks: 2, collect: true } : {}),
      onResult: result => {
        const extraHistoryBytes = useV1Splice && Array.isArray(result) ? result[0] : null;
        const snapBytes = Array.isArray(result) ? result[1] : result;
        this._applyWindowPaneSnapshot(ws, paneId, snapBytes, {
          maxHistoryLines: wantedHistory,
          extraHistoryBytes,
          wantedHistory,
          byteBudget,
          onlyUnsynced,
        });
      },
    });
    paneState.snapshotting = task;
    try { await task; }
    catch (error) {
      if (!ws.paneStates.has(paneId)) return;
      if (!entry.closed && !this.closed && entry.windowSources.has(ws.state.windowId) && isStalePaneCmdError(error)) {
        this._reconcileWindow(entry, ws).catch(() => {});
        return;
      }
      for (const subscriber of [...ws.subscribers]) {
        this._sendWindowFrame(subscriber, { type: 'error', code: error.code || 'INTERNAL', message: 'The window pane could not be resynchronized', retryable: error.retryable === true });
        subscriber.end?.(error.retryable ? 1011 : 1008, 'snapshot failed');
        subscriber.close();
      }
      throw error;
    } finally {
      if (paneState.snapshotting === task) {
        paneState.snapshotting = null;
        paneState.inFlightHistoryLines = 0;
        paneState.inFlightOnlyUnsynced = false;
        const nextReq = paneState.pendingSnapshot;
        paneState.pendingSnapshot = null;
        if (nextReq && !entry.closed && !this.closed && entry.windowSources.has(ws.state.windowId)) {
          this._snapshotWindowPane(entry, ws, paneId, nextReq).catch(() => {});
        }
      }
    }
  }

  async _snapshotWindowPanes(entry, ws, paneIds, options = {}) {
    const ordered = [];
    const seen = new Set();
    if (ws.state.activePaneId && paneIds.includes(ws.state.activePaneId)) {
      ordered.push(ws.state.activePaneId);
      seen.add(ws.state.activePaneId);
    }
    for (const id of paneIds) {
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    await Promise.all(ordered.map(id => this._snapshotWindowPane(entry, ws, id, options)));
  }

  _schedulePauseRecovery(entry, ws, paneId) {
    const paneState = ws.paneStates.get(paneId);
    if (!paneState || paneState.pauseTimer || entry.closed || ws.mutedPanes?.has(paneId)) return;
    paneState.pauseTimer = setTimeout(async () => {
      paneState.pauseTimer = null;
      if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId) || !ws.paneStates.has(paneId)) return;
      if (ws.mutedPanes?.has(paneId) || ![...ws.subscribers].some(sub => sub.visible && !sub.closed)) return;
      const keepLines = Math.max(this.resizeSnapshotHistoryLines, paneState.expandedHistoryLines || 0);
      try {
        await entry.control.command(`refresh-client -A ${paneId}:continue ; ${this.snapshotCommand(paneId)}`, {
          blocks: 2,
          collect: true,
          onResult: results => this._applyWindowPaneSnapshot(ws, paneId, results[1], {
            maxHistoryLines: keepLines,
            byteBudget: this.snapshotByteBudget,
          }),
        });
      } catch {
        // Closed or pane vanished; reconcile handles teardown.
      }
    }, PAUSE_RECOVER_DELAY_MS);
    paneState.pauseTimer.unref?.();
  }

  async subscribe(requested, send, { cancelled = () => false, end = null } = {}) {
    const target = await this.resolve(requested);
    if (cancelled()) return null;
    if (!(await this.capability()).available) throw fail('UNSUPPORTED', 'This tmux build does not support native pane snapshots');
    if (cancelled()) return null;
    const entry = await this._entry(target);
    if (cancelled()) { this._idle(entry); return null; }
    let source = entry.sources.get(target.paneId);
    if (!source) {
      source = { target, subscribers: new Set(), synced: false, snapshotting: null };
      entry.sources.set(target.paneId, source);
    } else source.target = target;
    if (source.subscribers.size >= MAX_SUBSCRIBERS) throw fail('CONNECTION_LIMIT', 'Too many views of this pane');
    const subscriber = { send, end, seq: -1, visible: true, order: ++this.order, closed: false, synced: false };
    subscriber.close = () => {
      if (subscriber.closed) return;
      subscriber.closed = true;
      source.subscribers.delete(subscriber);
      if (source.subscribers.size === 0) {
        entry.sources.delete(target.paneId);
        let inWindow = false;
        for (const ws of entry.windowSources.values()) {
          if (ws.paneStates.has(target.paneId)) { inWindow = true; break; }
        }
        if (!inWindow) entry.programScanners?.delete(target.paneId);
      }
      else this._foreignClient(target.sessionId).then(foreign => this._announce(source, foreign)).catch(() => {});
      this._idle(entry);
    };
    const lease = {
      close: subscriber.close,
      input: async data => {
        if (subscriber.closed || !subscriber.synced || !source.synced || !subscriber.visible || this._owner(source) !== subscriber) return false;
        if ((typeof data !== 'string' && !Buffer.isBuffer(data)) || Buffer.byteLength(data) > MAX_INPUT_BYTES) throw fail('VALIDATION_ERROR', 'Terminal input exceeded its limit');
        if (!data.length) return true;
        // This pipe remains bound to the verified server lifetime. Pane ids are
        // never reused within it, so a keystroke needs no subprocess/round trip.
        if (subscriber.closed || entry.closed) return false;
        const buf = Buffer.from(data, 'utf8');
        const hex = encodeHexBytes(buf);
        await entry.control.command(`send-keys -H -t ${target.paneId} ${hex}`);
        this._emitPaneInput(target.paneId, buf);
        return true;
      },
      resize: async (cols, rows) => {
        if (subscriber.closed || !validControlSize(cols, rows) || this._owner(source) !== subscriber) return false;
        const requestKey = () => `${cols}:${rows}|${source.target.cols}:${source.target.rows}:${source.target.windowCols}:${source.target.windowRows}`;
        if (subscriber.lastResize === requestKey()) return true;
        const current = await this.resolve(target);
        const foreign = await this._foreignClient(target.sessionId);
        source.target = current;
        if (!current.singlePane || foreign || this._owner(source) !== subscriber || subscriber.closed) {
          this._announce(source, foreign);
          await this._snapshot(entry, source);
          return false;
        }
        if (current.cols === cols && current.rows === rows) { subscriber.lastResize = requestKey(); return true; }
        // pane-border-status top/bottom reserves a row inside the window. A
        // requested pane grid is not the window grid; confusing them continually
        // resizes to an impossible size and causes a reset/snapshot feedback loop.
        const windowCols = cols + current.windowCols - current.cols;
        const windowRows = rows + current.windowRows - current.rows;
        await entry.control.command(`resize-window -t ${target.windowId} -x ${windowCols} -y ${windowRows}`);
        source.target = await this.resolve(target);
        // SIGWINCH can redraw a running TUI. The following native capture fences
        // those bytes and announces the resulting remote grid to every view.
        await this._snapshot(entry, source);
        subscriber.lastResize = requestKey();
        this.workspace.invalidate?.();
        return true;
      },
      visibility: async visible => {
        if (subscriber.closed || typeof visible !== 'boolean') return;
        const wasVisible = subscriber.visible;
        subscriber.visible = visible;
        if (!visible) subscriber.synced = false;
        if (visible) {
          subscriber.order = ++this.order;
          this._announce(source, await this._foreignClient(target.sessionId));
          if (!wasVisible) await this._snapshot(entry, source);
        } else this._announce(source, await this._foreignClient(target.sessionId));
      },
    };
    source.subscribers.add(subscriber);
    try {
      const foreign = await this._foreignClient(target.sessionId);
      if (cancelled()) { subscriber.close(); return null; }
      this._announce(source, foreign);
      await this._snapshot(entry, source);
      if (cancelled()) { subscriber.close(); return null; }
      return lease;
    } catch (error) { subscriber.close(); throw error; }
  }

  async subscribeWindow(requested, send, { cancelled = () => false, end = null, getBufferedAmount = null } = {}) {
    validateWindowTarget(requested);
    const warmEntry = this._findReadyEntry(requested);
    const { resolved, cap, clientsOutput } = await this._resolveWindowDetails(requested, {
      entry: warmEntry,
      includeClients: true,
      includeCapability: !warmEntry,
    });
    if (cancelled()) return null;
    const probedCap = cap || await this._probeCapabilities();
    if (cancelled()) return null;
    if (!probedCap.snapshotAvailable) throw fail('UNSUPPORTED', 'This tmux build does not support native pane snapshots');
    const entry = warmEntry && !warmEntry.closed ? warmEntry : await this._entry(resolved);
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    entry.idleSince = null;
    if (cancelled()) { this._idle(entry); return null; }
    entry.snapshotVersion = probedCap.snapshotVersion ?? entry.snapshotVersion ?? 1;
    entry.binaryOutput = Boolean(probedCap.binaryOutput || entry.binaryOutput);
    const clientFlags = [];
    if (!entry.pauseAfterEnabled && this.pauseAfterSec > 0) {
      entry.pauseAfterEnabled = true;
      clientFlags.push(`pause-after=${this.pauseAfterSec}`);
    }
    if (entry.binaryOutput && !entry.binaryOutputEnabled) {
      entry.binaryOutputEnabled = true;
      clientFlags.push('binary-output');
    }
    if (clientFlags.length) {
      entry.control.command(`refresh-client -f ${clientFlags.join(',')}`).catch(() => {});
    }

    let ws = entry.windowSources.get(resolved.windowId);
    if (!ws) {
      const initialSavedTile = resolved.panes.length > 1 ? (resolved.savedTileLayout || null) : null;
      this._syncPersistedSummaryInstance(resolved.instanceId);
      const hydratedSummaries = new Map();
      for (const pane of resolved.panes) {
        if (pane.kind && pane.kind !== 'terminal') continue;
        const cached = this._persistedSummaries.get(pane.id);
        if (cached) hydratedSummaries.set(pane.id, { ...cached });
      }
      ws = {
        state: resolved,
        subscribers: new Set(),
        takeoverSubscriber: null,
        takeoverForeignPids: null,
        windowTakeoverOwner: null,
        sizeOwnerOverride: null,
        sizeOwnerPaneId: null,
        paneOwners: new Map(),
        paneStates: new Map(resolved.panes.map(pane => [pane.id, this._newPaneState()])),
        paneRings: new Map(resolved.panes.map(pane => [pane.id, new OutputDeltaRing()])),
        inputLedger: new InputAckLedger(),
        layoutIntent: resolved.tree?.type === 'split'
          ? (resolved.layoutRatios?.sig === layoutTopologySignature(resolved.tree)
            ? resolved.layoutRatios
            : extractLayoutRatios(resolved.tree))
          : null,
        intentDirty: false,
        stageLayoutActive: Boolean(initialSavedTile),
        savedTileLayout: initialSavedTile,
        multiClientStageActive: false,
        multiClientLayoutPromise: null,
        multiClientLayoutAgain: false,
        mutedPanes: new Set(),
        lastPaneSummaries: hydratedSummaries,
        summaryTimer: null,
        summaryFirstTimer: null,
        summaryInFlight: false,
        inputQueues: new Map(),
        layoutHoldDepth: 0,
        layoutHeldOutputs: new Map(),
        layoutHeldBytes: 0,
        batcher: null,
      };
      ws.batcher = createBinaryOutputBatcher((paneId, bytes) => this._broadcastWindowOutput(ws, paneId, bytes), {
        burstMs: this.outputBatchMs,
        getBurstMs: paneId => {
          if (this.outputBatchMs <= 0) return 0;
          for (const sub of ws.subscribers) {
            if (sub.visible && !sub.closed && !sub.background && sub.focusedPaneId === paneId) {
              return this.outputBatchMs;
            }
          }
          return this.backgroundOutputBatchMs;
        },
      });
      entry.windowSources.set(resolved.windowId, ws);
    } else {
      ws.state = resolved;
      for (const pane of resolved.panes) {
        if (!ws.paneStates.has(pane.id)) ws.paneStates.set(pane.id, this._newPaneState());
        if (ws.paneRings && !ws.paneRings.has(pane.id)) ws.paneRings.set(pane.id, new OutputDeltaRing());
      }
    }

    if (ws.subscribers.size >= MAX_SUBSCRIBERS) throw fail('CONNECTION_LIMIT', 'Too many views of this window');

    const initialFocusedPaneId = (requested.paneId && resolved.panes.some(pane => pane.id === requested.paneId))
      ? requested.paneId
      : resolved.activePaneId;
    let initialVisiblePaneIds = null;
    if (requested.visiblePanesMode === 'active') {
      if (initialFocusedPaneId) initialVisiblePaneIds = new Set([initialFocusedPaneId]);
    } else if (Array.isArray(requested.visiblePaneIds) && requested.visiblePaneIds.length) {
      const validIds = requested.visiblePaneIds.filter(id => resolved.panes.some(pane => pane.id === id));
      if (validIds.length) initialVisiblePaneIds = new Set(validIds);
      else if (initialFocusedPaneId) initialVisiblePaneIds = new Set([initialFocusedPaneId]);
    }
    const subscriber = {
      send,
      end,
      device: requested.device === 'mobile' ? 'mobile' : 'desktop',
      focusedPaneId: initialFocusedPaneId,
      visiblePaneIds: initialVisiblePaneIds,
      viewportDemands: null,
      viewportMode: null,
      ackEnabled: Boolean(requested.ack),
      flow: null,
      visible: true,
      background: false,
      backgroundMuted: false,
      backgroundMuteTimer: null,
      passive: Boolean(requested.passive),
      order: ++this.order,
      closed: false,
      syncedPanes: new Set(),
      paneSeqs: new Map(),
      summarySent: new Map(),
      clientIds: new Set(),
      announcement: null,
      layoutSent: false,
    };
    if (subscriber.ackEnabled) {
      subscriber.flow = new WindowFlowController({
        sendFrame: frame => this._sendWindowFrame(subscriber, frame),
        getBufferedAmount: getBufferedAmount || (() => 0),
        isAltScreen: paneId => Boolean(ws.paneStates.get(paneId)?.isAltScreen),
        onOverflow: paneId => this._recoverOverflowPane(entry, ws, paneId),
        onDroppedSyncClose: (paneId) => {
          if (subscriber.closed || !subscriber.visible) return;
          try {
            const paneNum = parsePaneNum(paneId);
            const nextSeq = (((subscriber.paneSeqs.get(paneId) ?? 0) + 1) >>> 0);
            subscriber.paneSeqs.set(paneId, nextSeq);
            this._sendWindowFrame(subscriber, encodeOutputFrame(paneNum, nextSeq, SYNC_END_BUFFER));
          } catch { /* ignore */ }
        },
      });
    }

    const validatePaneId = paneId => {
      if (!/^%\d+$/.test(String(paneId || ''))) {
        throw fail('VALIDATION_ERROR', 'Invalid pane identity');
      }
      return paneId;
    };
    const hasWindowPane = paneId => ws.state.panes.some(pane => pane.id === paneId);

    const assertInputAllowed = () => !subscriber.closed && !entry.closed && subscriber.visible && !subscriber.background && this._windowOwner(ws) === subscriber;
    const assertPaneInputAllowed = paneId => !entry.closed && this._canSubscriberUsePane(ws, subscriber, paneId);

    subscriber.close = () => {
      if (subscriber.closed) return;
      subscriber.closed = true;
      this._clearBackgroundMuteTimer(subscriber);
      subscriber.backgroundMuted = false;
      subscriber.flow?.dispose();
      subscriber.summarySent.clear();
      subscriber.viewportDemands = null;
      ws.subscribers.delete(subscriber);
      this._releaseSubscriberPaneOwners(ws, subscriber);
      if (ws.sizeOwnerOverride === subscriber) {
        ws.sizeOwnerOverride = null;
        ws.sizeOwnerPaneId = null;
      }
      if (ws.inputLedger && subscriber.clientIds?.size) {
        for (const clientId of subscriber.clientIds) ws.inputLedger.clearClient(clientId);
        subscriber.clientIds.clear();
      }
      if (ws.inputQueues) {
        for (const queue of ws.inputQueues.values()) {
          for (let i = queue.waiters.length - 1; i >= 0; i--) {
            if (queue.waiters[i].subscriber === subscriber) {
              const [removedChunk] = queue.chunks.splice(i, 1);
              if (removedChunk) queue.queuedBytes = Math.max(0, (queue.queuedBytes || 0) - removedChunk.length);
              queue.waiters[i].resolve(false);
              queue.waiters.splice(i, 1);
            }
          }
        }
      }
      if (ws.takeoverSubscriber === subscriber) {
        ws.takeoverSubscriber = null;
        ws.takeoverForeignPids = null;
      }
      if (ws.subscribers.size === 0) {
        this._disposeWindowSource(ws, entry);
        entry.windowSources.delete(resolved.windowId);
      } else {
        this._syncPaneMutes(entry, ws);
        this._syncBackgroundSummaryTimer(entry, ws);
        this._foreignClientPids(resolved.sessionId, entry).then(async foreignPids => {
          this._announceWindow(ws, foreignPids);
          await this._reconcileMultiClientLayout(entry, ws, foreignPids);
        }).catch(() => {});
      }
      this._idle(entry);
    };

    const lease = {
      close: subscriber.close,
      replaySince: (paneId, seq) => ws.paneRings?.get(paneId)?.since(seq) ?? { ok: false, chunks: [] },
      input: async (paneId, data, meta = null) => {
        validatePaneId(paneId);
        if (!hasWindowPane(paneId) || !assertPaneInputAllowed(paneId)) return false;
        if (typeof data !== 'string' && !Buffer.isBuffer(data)) throw fail('VALIDATION_ERROR', 'Terminal input exceeded its limit');
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        if (buf.length > MAX_INPUT_BYTES) throw fail('VALIDATION_ERROR', 'Terminal input exceeded its limit');
        if (!buf.length) return true;
        if (this._paneOwner(ws, paneId) !== subscriber) {
          const beforeSig = this._paneOwnersSignature(ws);
          subscriber.focusedPaneId = paneId;
          ws.paneOwners.set(paneId, subscriber);
          this._reconcilePaneOwners(ws);
          if (ws.subscribers.size > 1 && this._paneOwnersSignature(ws) !== beforeSig) {
            this._foreignClientPids(ws.state.sessionId, entry).then(async foreignPids => {
              if (!entry.closed && !this.closed && entry.windowSources.has(ws.state.windowId)) {
                this._announceWindow(ws, foreignPids);
                await this._reconcileMultiClientLayout(entry, ws, foreignPids);
              }
            }).catch(() => {});
          }
        }
        if (meta?.clientId && Number.isInteger(meta?.seq) && ws.inputLedger) {
          const cleanClient = typeof meta.clientId === 'string' ? meta.clientId.trim() : '';
          if (cleanClient) subscriber.clientIds.add(cleanClient);
          const check = ws.inputLedger.checkAndRecord(meta.clientId, paneId, meta.seq);
          if (check.duplicate) {
            meta.onAck?.({ duplicate: true, ackSeq: check.ackSeq });
            return true;
          }
        }
        let queue = ws.inputQueues.get(paneId);
        if (!queue) {
          queue = { inflight: 0, pipelineControl: null, chunks: [], waiters: [], queuedBytes: 0 };
          ws.inputQueues.set(paneId, queue);
        }
        // A ready dedicated pipe writes synchronously and matches replies FIFO.
        // Keep typing behind earlier writes, without waiting for each tmux reply.
        // Treat pastes, reconnects and any queued work as ordering barriers.
        const pipe = buf.length <= 64 && this.dedicatedInputChannel && entry.inputControlReady
          && entry.inputControl && !entry.inputControl.closed && (entry.inputControl.pending?.length ?? 0) < 32
          ? entry.inputControl : null;
        if (!queue.inflight || (pipe && pipe === queue.pipelineControl
            && !queue.chunks.length && queue.inflight < INPUT_PIPELINE_DEPTH)) {
          queue.inflight++;
          queue.pipelineControl = pipe;
          try {
            const ok = await this._sendWindowInputChunks(entry, ws, subscriber, paneId, buf);
            if (ok) meta?.onAck?.({ duplicate: false, ackSeq: meta?.seq ?? null });
            return ok;
          } finally {
            if (--queue.inflight === 0) this._kickWindowInputQueue(entry, ws, paneId, queue);
          }
        }
        if ((queue.queuedBytes || 0) + buf.length > MAX_QUEUED_INPUT_BYTES) {
          throw fail('TERMINAL_BUSY', 'Terminal input queue is full');
        }
        return new Promise((resolve, reject) => {
          queue.chunks.push(buf);
          queue.queuedBytes = (queue.queuedBytes || 0) + buf.length;
          queue.waiters.push({
            subscriber,
            resolve: (ok) => {
              if (ok) meta?.onAck?.({ duplicate: false, ackSeq: meta?.seq ?? null });
              resolve(ok);
            },
            reject,
          });
        });
      },
      resizeWindow: async (cols, rows) => {
        if (!validControlSize(cols, rows)) throw fail('VALIDATION_ERROR', 'Invalid window size');
        if (subscriber.closed || !subscriber.visible || subscriber.background) return false;
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry, ws.state.windowId);
        const owner = this._windowOwner(ws);
        this._syncTakeoverState(ws, owner, foreignPids);
        const { sizeLease } = this._computeWindowLease(ws, subscriber, owner, foreignPids);
        if (sizeLease !== 'owner') {
          this._announceWindow(ws, foreignPids);
          return false;
        }
        if (ws.multiClientStageActive && this._activeInteractiveSubscribers(ws).length > 1 && subscriber.viewportMode !== 'tile') {
          return false;
        }
        const canRestoreStage = ws.stageLayoutActive && !ws.state.zoomed;
        if (ws.state.windowCols === cols && ws.state.windowRows === rows && !canRestoreStage) return true;
        // Window coordinates are 1:1 with tmux's window layout root; never add border offsets.
        const cmds = [`resize-window -t ${ws.state.windowId} -x ${cols} -y ${rows}`];
        let restoredFromStage = false;
        if (canRestoreStage) {
          const restoreCmd = this._buildStageRestoreLayoutCmd(ws, cols, rows);
          ws.stageLayoutActive = false;
          ws.multiClientStageActive = false;
          ws.savedTileLayout = null;
          this._persistSavedTileLayout(entry, ws.state.windowId, null);
          restoredFromStage = true;
          if (restoreCmd) cmds.push(restoreCmd);
        } else if (!ws.state.zoomed && ws.state.tree?.type === 'split') {
          const paneMinById = this._paneMinMap(ws.state);
          const scaled = scaleTmuxLayout(ws.state.tree, cols, rows, ws.layoutIntent, { paneMinById });
          if (scaled) {
            cmds.push(`select-layout -t ${ws.state.windowId} '${scaled}'`);
          }
        }
        if (restoredFromStage) ws.intentDirty = false;
        this._armResizeBurstWindow(ws);
        this._beginLayoutOutputHold(ws);
        try {
          if (cmds.length === 1) {
            await entry.control.command(cmds[0]);
          } else {
            const runAtomic = async () => {
              if (typeof entry.control.transaction === 'function') await entry.control.transaction(cmds);
              else await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
            };
            await runAtomic().catch(async () => {
              await entry.control.command(cmds[0]);
            });
          }
          await this._reconcileWindow(entry, ws);
        } finally {
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      },
      resizePaneSize: async (paneId, { cols, rows } = {}) => {
        return lease.resizePaneBatch([{ paneId, ...(cols !== undefined ? { cols } : {}), ...(rows !== undefined ? { rows } : {}) }]);
      },
      resizePaneBatch: async (resizes) => {
        if (!Array.isArray(resizes) || resizes.length < 1 || resizes.length > 4) {
          throw fail('VALIDATION_ERROR', 'Invalid pane resize batch');
        }
        const paneById = new Map(ws.state.panes.map(p => [p.id, p]));
        const cmds = resizes.map((item) => {
          const paneId = item?.paneId;
          const { cols, rows } = item || {};
          validatePaneId(paneId);
          const hasCols = cols !== undefined;
          const hasRows = rows !== undefined;
          if ((!hasCols && !hasRows) || (hasCols && (!Number.isInteger(cols) || cols < 1 || cols > MAX_DIMENSION))
            || (hasRows && (!Number.isInteger(rows) || rows < 1 || rows > MAX_DIMENSION))) {
            throw fail('VALIDATION_ERROR', 'Invalid pane dimensions');
          }
          const paneMeta = paneById.get(paneId);
          // A parked pane is the sole pane of its backing window, where `resize-pane` is a no-op.
          if (paneMeta?.parked && paneMeta.physicalWindowId) {
            const args = [`resize-window -t ${paneMeta.physicalWindowId}`];
            if (hasCols) args.push(`-x ${cols}`);
            if (hasRows) args.push(`-y ${rows}`);
            return args.join(' ');
          }
          const args = [`resize-pane -t ${paneId}`];
          if (hasCols) args.push(`-x ${cols}`);
          if (hasRows) args.push(`-y ${rows}`);
          return args.join(' ');
        });
        if (resizes.some(item => !hasWindowPane(item.paneId))) return false;
        if (subscriber.closed || !subscriber.visible) return false;
        const allParked = resizes.every(item => paneById.get(item.paneId)?.parked === true);
        const foreignPids = await this._foreignClientPids(
          ws.state.sessionId,
          entry,
          allParked ? paneById.get(resizes[0].paneId)?.physicalWindowId : ws.state.windowId,
        );
        const owner = this._windowOwner(ws);
        this._syncTakeoverState(ws, owner, foreignPids);
        const { sizeLease } = this._computeWindowLease(ws, subscriber, owner, foreignPids);
        if (!allParked && sizeLease !== 'owner') {
          this._announceWindow(ws, foreignPids);
          this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          return false;
        }
        if (allParked && (foreignPids.size > 0 || !resizes.every(item => this._canSubscriberUsePane(ws, subscriber, item.paneId)))) {
          return false;
        }
        const prevLayoutString = ws.state.layoutString;
        this._armResizeBurstWindow(ws, resizes.map(item => item.paneId));
        this._beginLayoutOutputHold(ws);
        ws.intentDirty = true;
        try {
          if (cmds.length === 1) await entry.control.command(cmds[0]);
          else if (typeof entry.control.transaction === 'function') await entry.control.transaction(cmds);
          else await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
          await this._reconcileWindow(entry, ws);
          if (ws.state.layoutString === prevLayoutString) {
            this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          }
        } catch (error) {
          if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
            this._reconcileWindow(entry, ws).catch(() => {});
            return false;
          }
          throw error;
        } finally {
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      },
      resizeSplits: async (adjustments, { layoutSig = null } = {}) => {
        if (!Array.isArray(adjustments) || adjustments.length < 1 || adjustments.length > 8) {
          throw fail('VALIDATION_ERROR', 'Invalid split resize adjustments');
        }
        const clean = adjustments.map((item) => {
          if (!item || typeof item !== 'object') throw fail('VALIDATION_ERROR', 'Invalid split resize adjustment');
          const { path, index, dir, delta } = item;
          if (!Array.isArray(path) || path.length > 16 || path.some(seg => !Number.isInteger(seg) || seg < 0 || seg > 64)) {
            throw fail('VALIDATION_ERROR', 'Invalid split resize path');
          }
          if (!Number.isInteger(index) || index < 0 || index > 64) {
            throw fail('VALIDATION_ERROR', 'Invalid split resize index');
          }
          if (dir !== 'row' && dir !== 'col') {
            throw fail('VALIDATION_ERROR', 'Invalid split resize direction');
          }
          if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > MAX_DIMENSION) {
            throw fail('VALIDATION_ERROR', 'Invalid split resize delta');
          }
          return { path: [...path], index, dir, delta };
        });
        if (subscriber.closed || !subscriber.visible) return false;
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
        const owner = this._windowOwner(ws);
        this._syncTakeoverState(ws, owner, foreignPids);
        const { sizeLease } = this._computeWindowLease(ws, subscriber, owner, foreignPids);
        if (sizeLease !== 'owner') {
          this._announceWindow(ws, foreignPids);
          this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          return false;
        }
        if (ws.state.zoomed || ws.state.tree?.type !== 'split') {
          this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          return false;
        }
        if (layoutSig && layoutTopologySignature(ws.state.tree) !== layoutSig) {
          this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          return false;
        }
        // Guard tmux select-layout's sequential layout_assign against pane order mismatch.
        const treeLeafIds = collectTreeLeafPaneIds(ws.state.tree);
        const paneOrderIds = ws.state.panes.map(p => p.id);
        if (treeLeafIds.length !== paneOrderIds.length || treeLeafIds.some((id, idx) => id !== paneOrderIds[idx])) {
          this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          return false;
        }
        const result = applySplitResizes(ws.state.tree, clean, {
          paneMinById: this._dragPaneMinMap(ws.state),
          savedRatios: ws.layoutIntent,
        });
        if (!result) {
          this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          return false;
        }
        if (!result.changed) {
          this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          return true;
        }
        const beforeSizes = collectTreeLeafSizes(ws.state.tree);
        const afterSizes = collectTreeLeafSizes(result.tree);
        const affectedPaneIds = [];
        for (const [paneId, after] of afterSizes.entries()) {
          const before = beforeSizes.get(paneId);
          if (!before || before.width !== after.width || before.height !== after.height) {
            affectedPaneIds.push(paneId);
          }
        }
        const prevLayoutString = ws.state.layoutString;
        this._armResizeBurstWindow(ws, affectedPaneIds);
        this._beginLayoutOutputHold(ws);
        ws.intentDirty = true;
        ws.pendingLayoutIntent = result.layoutIntent;
        try {
          await entry.control.command(`select-layout -t ${ws.state.windowId} '${result.layoutString}'`);
          await this._reconcileWindow(entry, ws);
          if (ws.state.layoutString === prevLayoutString) {
            this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          }
        } catch (error) {
          ws.intentDirty = false;
          if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
            this._reconcileWindow(entry, ws).catch(() => {});
            return false;
          }
          throw error;
        } finally {
          ws.pendingLayoutIntent = null;
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      },
      selectPane: async paneId => {
        validatePaneId(paneId);
        if (!hasWindowPane(paneId)) return false;
        if (subscriber.closed || !subscriber.visible || subscriber.background) return false;
        subscriber.focusedPaneId = paneId;
        if (subscriber.passive) {
          subscriber.passive = false;
          subscriber.order = ++this.order;
        }
        if (ws.sizeOwnerOverride === subscriber && ws.sizeOwnerPaneId && this._canSubscriberUsePane(ws, subscriber, paneId)) {
          ws.sizeOwnerPaneId = paneId;
        }
        this._reconcilePaneOwners(ws);
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
        this._announceWindow(ws, foreignPids);
        const hasOtherActiveForeground = [...ws.subscribers].some(
          item => item !== subscriber && this._isActiveForeground(item),
        );
        if (hasOtherActiveForeground && ws.state.panes.length > 1) {
          await this._reconcileMultiClientLayout(entry, ws, foreignPids);
          return true;
        }
        if (!this._canSubscriberUsePane(ws, subscriber, paneId)) {
          return false;
        }
        if (ws.state.activePaneId !== paneId) {
          try {
            await entry.control.command(`select-pane -t ${paneId}`);
          } catch (error) {
            if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
              this._reconcileWindow(entry, ws).catch(() => {});
              return false;
            }
            throw error;
          }
          ws.state = {
            ...ws.state,
            activePaneId: paneId,
            panes: ws.state.panes.map(pane => ({ ...pane, active: pane.id === paneId })),
          };
          this._broadcastWindowControl(ws, layoutFramePayload(ws.state));
          this.workspace.invalidate?.();
        }
        return true;
      },
      zoomPane: async (paneId, zoomed) => {
        validatePaneId(paneId);
        if (zoomed !== undefined && typeof zoomed !== 'boolean') throw fail('VALIDATION_ERROR', 'Invalid zoom target');
        if (!hasWindowPane(paneId) || !assertInputAllowed()) return false;
        const targetMeta = ws.state.panes.find(p => p.id === paneId);
        const hasParkedPanes = ws.state.panes.some(p => p.parked);
        if ((zoomed === true || (zoomed === undefined && !ws.state.zoomed)) && (hasParkedPanes || targetMeta?.parked)) {
          return lease.stageSwitch({ paneId });
        }
        const targetZoom = zoomed === undefined
          ? !(ws.pendingZoomRequest?.targetZoom ?? ws.effectiveZoomed ?? ws.state.zoomed)
          : zoomed;
        if (targetZoom && ws.state.panes.length > 1) {
          const activePeers = this._activeInteractiveSubscribers(ws);
          const singlePaneOverride = ws.sizeOwnerOverride === subscriber && ws.sizeOwnerPaneId === paneId;
          const allSamePane = activePeers.every(peer => peer.focusedPaneId === paneId && peer.viewportMode !== 'tile');
          if (activePeers.length > 1 && !singlePaneOverride && !allSamePane) return false;
        }
        if (targetZoom) {
          ws.multiClientStageActive = false;
          subscriber.focusedPaneId = paneId;
          if (subscriber.visiblePaneIds && subscriber.visiblePaneIds.size <= 1) {
            subscriber.visiblePaneIds = new Set([paneId]);
            subscriber.summarySent.delete(paneId);
            this._syncBackgroundSummaryTimer(entry, ws, { scheduleImmediate: true });
          }
          const targetState = ws.paneStates.get(paneId);
          if (targetState?.deferredUnmuteTimer) {
            clearTimeout(targetState.deferredUnmuteTimer);
            targetState.deferredUnmuteTimer = null;
          }
        }
        ws.pendingZoomRequest = { paneId, targetZoom, subscriber };
        this._cancelAllZoomSettles(ws);
        if (ws.zoomDrainPromise) {
          return ws.zoomDrainPromise;
        }
        let drainRunning = true;
        const drainZoomQueue = async () => {
          let effectiveActive = ws.state.activePaneId;
          let effectiveZoomed = ws.state.zoomed;
          let tmuxDirty = false;
          let lastResult = true;
          this._beginLayoutOutputHold(ws);
          try {
            while (ws.pendingZoomRequest && !entry.closed && !this.closed && entry.windowSources.has(ws.state.windowId)) {
              const req = ws.pendingZoomRequest;
              ws.pendingZoomRequest = null;
              const { paneId: reqPaneId, targetZoom: reqZoom, subscriber: reqSub } = req;
              const oldTargetPane = ws.state.panes.find(p => p.id === reqPaneId) || null;
              if (!oldTargetPane) continue;
              ws.effectiveActivePaneId = effectiveActive;
              ws.effectiveZoomed = effectiveZoomed;
              const unsyncedVisible = !reqZoom
                ? ws.state.panes
                  .filter(p => (!p.kind || p.kind === 'terminal')
                    && (!reqSub.visiblePaneIds || reqSub.visiblePaneIds.has(p.id))
                    && !ws.mutedPanes?.has(p.id)
                    && !reqSub.syncedPanes.has(p.id))
                  .map(p => p.id)
                : [];
              const targetIsTerminal = !oldTargetPane.kind || oldTargetPane.kind === 'terminal';
              const willExpandZoomPane = Boolean(
                reqZoom
                && targetIsTerminal
                && ws.state.panes.length > 1
                && this.zoomSettleMaxMs > 0
                && (tmuxDirty || oldTargetPane.width !== ws.state.windowCols || oldTargetPane.height < ws.state.windowRows - 2)
              );
              const shouldRestoreStageOnUnzoom = !reqZoom && ws.stageLayoutActive && !ws.multiClientStageActive && ws.state.panes.length > 1;
              const needsTmuxOp = effectiveZoomed !== reqZoom || (reqZoom && effectiveActive !== reqPaneId) || shouldRestoreStageOnUnzoom;
              if (needsTmuxOp) {
                if (reqZoom) {
                  const targetState = ws.paneStates.get(reqPaneId);
                  if (targetState?.deferredUnmuteTimer) {
                    clearTimeout(targetState.deferredUnmuteTimer);
                    targetState.deferredUnmuteTimer = null;
                  }
                }
                try {
                  const changedPane = effectiveActive !== reqPaneId;
                  if (changedPane) {
                    await entry.control.command(`select-pane -t ${reqPaneId}`);
                    effectiveActive = reqPaneId;
                    effectiveZoomed = false;
                    tmuxDirty = true;
                    ws.effectiveActivePaneId = effectiveActive;
                    ws.effectiveZoomed = effectiveZoomed;
                  }
                  this._armResizeBurstWindow(ws);
                  if (effectiveZoomed !== reqZoom) {
                    await entry.control.command(`resize-pane -Z -t ${reqPaneId}`);
                    effectiveZoomed = !effectiveZoomed;
                    tmuxDirty = true;
                    ws.effectiveZoomed = effectiveZoomed;
                  }
                  if (!reqZoom && !effectiveZoomed && ws.stageLayoutActive && !ws.multiClientStageActive && !ws.pendingZoomRequest && ws.state.panes.length > 1) {
                    const restoreCmd = this._buildStageRestoreLayoutCmd(ws, ws.state.windowCols, ws.state.windowRows);
                    ws.stageLayoutActive = false;
                    ws.multiClientStageActive = false;
                    ws.savedTileLayout = null;
                    this._persistSavedTileLayout(entry, ws.state.windowId, null);
                    if (restoreCmd) {
                      await entry.control.command(restoreCmd);
                      tmuxDirty = true;
                    }
                  }
                  if (ws.pendingZoomRequest) continue;
                  if (willExpandZoomPane && !entry.closed && !this.closed) {
                    const targetState = ws.paneStates.get(reqPaneId);
                    const isTui = Boolean(targetState?.isAltScreen || (oldTargetPane.command && !this._isPlainShellCommand(oldTargetPane.command)));
                    await this._waitForZoomRedrawSettle(entry, ws, reqPaneId, {
                      isTui,
                      isSuperseded: () => Boolean(ws.pendingZoomRequest),
                    });
                    ws.layoutHeldOutputs?.delete(reqPaneId);
                  }
                  if (ws.pendingZoomRequest) continue;
                  await this._reconcileWindow(entry, ws, {
                    ...(reqZoom ? { forceSnapshotPaneId: reqPaneId, forceSnapshotHistoryLines: this.zoomSnapshotHistoryLines } : {}),
                    ...(!reqZoom && unsyncedVisible.length ? { forceSnapshotPaneIds: unsyncedVisible } : {}),
                  });
                  effectiveActive = ws.state.activePaneId;
                  effectiveZoomed = ws.state.zoomed;
                  tmuxDirty = false;
                  this.workspace.invalidate?.();
                  lastResult = true;
                } catch (error) {
                  if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
                    this._reconcileWindow(entry, ws).catch(() => {});
                    effectiveActive = ws.state.activePaneId;
                    effectiveZoomed = ws.state.zoomed;
                    tmuxDirty = false;
                    lastResult = false;
                    continue;
                  }
                  throw error;
                }
              } else if (tmuxDirty && !ws.pendingZoomRequest) {
                await this._reconcileWindow(entry, ws, {
                  ...(reqZoom ? { forceSnapshotPaneId: reqPaneId, forceSnapshotHistoryLines: this.zoomSnapshotHistoryLines } : {}),
                  ...(!reqZoom && unsyncedVisible.length ? { forceSnapshotPaneIds: unsyncedVisible } : {}),
                });
                effectiveActive = ws.state.activePaneId;
                effectiveZoomed = ws.state.zoomed;
                tmuxDirty = false;
                this.workspace.invalidate?.();
                lastResult = true;
              } else if (reqZoom && targetIsTerminal && reqSub.visible && !ws.mutedPanes?.has(reqPaneId) && !reqSub.syncedPanes.has(reqPaneId)) {
                this._snapshotWindowPane(entry, ws, reqPaneId, {
                  maxHistoryLines: this.zoomSnapshotHistoryLines,
                  onlyUnsynced: true,
                }).catch(() => {});
              } else if (unsyncedVisible.length && reqSub.visible) {
                this._snapshotWindowPanes(entry, ws, unsyncedVisible, {
                  maxHistoryLines: this.initialSnapshotHistoryLines,
                  onlyUnsynced: true,
                }).catch(() => {});
              }
            }
            return lastResult;
          } finally {
            drainRunning = false;
            ws.zoomDrainPromise = null;
            ws.effectiveActivePaneId = null;
            ws.effectiveZoomed = null;
            this._endLayoutOutputHold(ws, entry);
          }
        };
        const promise = drainZoomQueue();
        if (drainRunning) ws.zoomDrainPromise = promise;
        return promise;
      },
      syncStagePanes: async ({ panes = null, activePaneId = null, restoreTile = null } = {}) => {
        if (subscriber.closed || !subscriber.visible || subscriber.background) return false;
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
        const owner = this._windowOwner(ws);
        this._syncTakeoverState(ws, owner, foreignPids);
        const { sizeLease } = this._computeWindowLease(ws, subscriber, owner, foreignPids);
        if (sizeLease !== 'owner') {
          this._announceWindow(ws, foreignPids);
          return false;
        }
        if (foreignPids.size > 0 || this._activeInteractiveSubscribers(ws).length > 1) return false;
        if (panes === null) {
          return this._restoreStageLayout(entry, ws, restoreTile);
        }
        if (!Array.isArray(panes) || ws.state.panes.length < 2) return false;
        const paneById = new Map(ws.state.panes.map(p => [p.id, p]));
        const liveTargets = panes.filter(t => t && paneById.has(t.paneId));
        if (liveTargets.length < 2) return false;

        const unsyncedTargetIds = liveTargets
          .map(t => t.paneId)
          .filter(id => !ws.mutedPanes?.has(id) && !subscriber.syncedPanes.has(id));
        const allExact = !ws.state.zoomed
          && liveTargets.every((t) => {
            const cur = paneById.get(t.paneId);
            return cur && cur.width === t.cols && cur.height === t.rows;
          })
          && (!activePaneId || !paneById.has(activePaneId) || ws.state.activePaneId === activePaneId);
        if (allExact) {
          if (unsyncedTargetIds.length && subscriber.visible) {
            this._snapshotWindowPanes(entry, ws, unsyncedTargetIds, {
              maxHistoryLines: this.initialSnapshotHistoryLines,
              onlyUnsynced: true,
            }).catch(() => {});
          }
          return true;
        }

        const insets = this._detectWindowBorderInsets(ws.state);
        const built = buildStageTmuxLayout(ws.state.panes, liveTargets, {
          ...insets,
          maxDimension: MAX_DIMENSION,
        });
        if (!built) return false;

        this._saveTileLayoutIfNeeded(entry, ws);
        ws.multiClientStageActive = false;

        const changedStagedPaneIds = liveTargets
          .filter((t) => {
            const cur = paneById.get(t.paneId);
            return !cur || cur.width !== t.cols || cur.height !== t.rows || ws.state.zoomed;
          })
          .map(t => t.paneId);

        const cmds = [];
        if (ws.state.zoomed) {
          const zoomTarget = ws.state.activePaneId || ws.state.panes[0]?.id;
          if (zoomTarget) cmds.push(`resize-pane -Z -t ${zoomTarget}`);
        }
        if (activePaneId && paneById.has(activePaneId) && ws.state.activePaneId !== activePaneId) {
          cmds.push(`select-pane -t ${activePaneId}`);
        }
        cmds.push(`resize-window -t ${ws.state.windowId} -x ${built.windowCols} -y ${built.windowRows}`);
        cmds.push(`select-layout -t ${ws.state.windowId} '${built.layoutString}'`);

        this._armResizeBurstWindow(ws, ws.state.panes.map(p => p.id));
        this._beginLayoutOutputHold(ws);
        try {
          if (typeof entry.control.transaction === 'function') await entry.control.transaction(cmds);
          else await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
          await this._reconcileWindow(entry, ws, {
            forceSnapshotPaneIds: [...new Set([...changedStagedPaneIds, ...unsyncedTargetIds])],
          });
        } catch (error) {
          if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
            this._reconcileWindow(entry, ws).catch(() => {});
            return false;
          }
          throw error;
        } finally {
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      },
      stageSwitch: async ({ paneId, targetPaneId = null } = {}) => {
        validatePaneId(paneId);
        if (targetPaneId !== null && targetPaneId !== undefined) validatePaneId(targetPaneId);
        if (!hasWindowPane(paneId) || !assertInputAllowed()) return false;
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry, ws.state.windowId);
        const owner = this._windowOwner(ws);
        this._syncTakeoverState(ws, owner, foreignPids);
        const { sizeLease } = this._computeWindowLease(ws, subscriber, owner, foreignPids);
        if (sizeLease !== 'owner' && !this._canSubscriberUsePane(ws, subscriber, paneId)) {
          this._announceWindow(ws, foreignPids);
          return false;
        }
        const activePeers = this._activeInteractiveSubscribers(ws);
        const singlePaneOverride = ws.sizeOwnerOverride === subscriber && ws.sizeOwnerPaneId === paneId;
        const allSamePane = activePeers.every(peer => peer.focusedPaneId === paneId && peer.viewportMode !== 'tile');
        if (activePeers.length > 1 && !singlePaneOverride && !allSamePane) {
          subscriber.focusedPaneId = paneId;
          if (subscriber.visiblePaneIds && subscriber.visiblePaneIds.size <= 1) {
            subscriber.visiblePaneIds = new Set([paneId]);
          }
          this._reconcilePaneOwners(ws);
          this._syncPaneMutes(entry, ws);
          this._announceWindow(ws, foreignPids);
          await this._reconcileMultiClientLayout(entry, ws, foreignPids);
          return true;
        }
        subscriber.focusedPaneId = paneId;
        if (!targetPaneId && subscriber.visiblePaneIds && subscriber.visiblePaneIds.size <= 1) {
          subscriber.visiblePaneIds = new Set([paneId]);
          subscriber.summarySent.delete(paneId);
          this._syncBackgroundSummaryTimer(entry, ws, { scheduleImmediate: true });
        }
        const incoming = ws.state.panes.find(p => p.id === paneId);
        if (!incoming) return false;
        const onStage = ws.state.panes.filter(p => !p.parked);

        this._beginLayoutOutputHold(ws);
        try {
          await this._ensureLogicalOrderTagged(entry, ws);
          if (targetPaneId && targetPaneId !== paneId) {
            const slot = onStage.find(p => p.id === targetPaneId);
            if (!slot || !incoming.parked || !incoming.physicalWindowId) return false;
            const cmds = [];
            if (incoming.width !== slot.width || incoming.height !== slot.height) {
              cmds.push(`resize-window -t ${incoming.physicalWindowId} -x ${slot.width} -y ${slot.height}`);
            }
            cmds.push(`swap-pane -d -s ${paneId} -t ${targetPaneId}`);
            cmds.push(`rename-window -t ${incoming.physicalWindowId} ${quoteControlArg(parkedWindowName(slot.label || slot.command || 'pane'))}`);
            await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
          } else if (onStage.length === 1) {
            const outgoing = onStage[0];
            if (outgoing.id === paneId) {
              if (ws.state.zoomed) {
                await entry.control.command(`resize-pane -Z -t ${paneId}`);
              }
            } else if (incoming.parked && incoming.physicalWindowId) {
              const cmds = [];
              if (ws.state.zoomed) cmds.push(`resize-pane -Z -t ${outgoing.id}`);
              const insets = this._detectWindowBorderInsets(ws.state);
              const targetWinCols = ws.state.windowCols;
              const targetWinRows = ws.state.windowRows;
              const expectedPaneRows = Math.max(2, targetWinRows - (insets.borderTop + insets.borderBottom));
              if (incoming.width !== targetWinCols || incoming.height !== expectedPaneRows) {
                cmds.push(`resize-window -t ${incoming.physicalWindowId} -x ${targetWinCols} -y ${targetWinRows}`);
              }
              cmds.push(`swap-pane -d -s ${paneId} -t ${outgoing.id}`);
              cmds.push(`rename-window -t ${incoming.physicalWindowId} ${quoteControlArg(parkedWindowName(outgoing.label || outgoing.command || 'pane'))}`);
              await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
            }
          } else if (onStage.length > 1) {
            const keepStage = onStage.find(p => p.id === paneId) || onStage[0];
            const toPark = onStage.filter(p => p.id !== keepStage.id);
            if (toPark.length > 0) {
              await this._breakPanesToParkedControl(entry, ws, toPark);
            }
            if (keepStage.id !== paneId && incoming.parked && incoming.physicalWindowId) {
              const cmds = [];
              const targetWinCols = ws.state.windowCols;
              const targetWinRows = ws.state.windowRows;
              if (incoming.width !== targetWinCols || incoming.height !== targetWinRows) {
                cmds.push(`resize-window -t ${incoming.physicalWindowId} -x ${targetWinCols} -y ${targetWinRows}`);
              }
              cmds.push(`swap-pane -d -s ${paneId} -t ${keepStage.id}`);
              cmds.push(`rename-window -t ${incoming.physicalWindowId} ${quoteControlArg(parkedWindowName(keepStage.label || keepStage.command || 'pane'))}`);
              await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
            }
          }
          await this._reconcileWindow(entry, ws, {
            forceSnapshotPaneId: paneId,
            forceSnapshotHistoryLines: this.zoomSnapshotHistoryLines,
          });
          await this._syncHostProtectionControl(entry, ws);
        } catch (error) {
          if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
            this._reconcileWindow(entry, ws).catch(() => {});
            return false;
          }
          throw error;
        } finally {
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      },
      stageJoin: async ({ paneId, anchorPaneId = null, direction = 'horizontal', before = false } = {}) => {
        validatePaneId(paneId);
        if (anchorPaneId !== null && anchorPaneId !== undefined) validatePaneId(anchorPaneId);
        if (!hasWindowPane(paneId) || !assertInputAllowed()) return false;
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry, ws.state.windowId);
        const owner = this._windowOwner(ws);
        this._syncTakeoverState(ws, owner, foreignPids);
        const { sizeLease } = this._computeWindowLease(ws, subscriber, owner, foreignPids);
        if (sizeLease !== 'owner') {
          this._announceWindow(ws, foreignPids);
          return false;
        }
        const incoming = ws.state.panes.find(p => p.id === paneId);
        if (!incoming || !incoming.parked) return false;
        const onStage = ws.state.panes.filter(p => !p.parked);
        const anchor = (anchorPaneId && onStage.find(p => p.id === anchorPaneId))
          || onStage.find(p => p.active)
          || onStage[0];
        if (!anchor) return false;

        this._armResizeBurstWindow(ws, [paneId, anchor.id]);
        this._beginLayoutOutputHold(ws);
        try {
          await this._ensureLogicalOrderTagged(entry, ws);
          const cmds = [];
          if (ws.state.zoomed) cmds.push(`resize-pane -Z -t ${anchor.id}`);
          const dirFlag = direction === 'vertical' ? '-v' : '-h';
          cmds.push(`join-pane -d ${dirFlag}${before ? ' -b' : ''} -s ${paneId} -t ${anchor.id}`);
          await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
          await this._reconcileWindow(entry, ws, {
            forceSnapshotPaneIds: [paneId, anchor.id],
          });
          await this._syncHostProtectionControl(entry, ws);
        } catch (error) {
          if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
            this._reconcileWindow(entry, ws).catch(() => {});
            return false;
          }
          throw error;
        } finally {
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      },
      stagePark: async ({ paneId = null, paneIds = null } = {}) => {
        if (!assertInputAllowed()) return false;
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry, ws.state.windowId);
        const owner = this._windowOwner(ws);
        this._syncTakeoverState(ws, owner, foreignPids);
        const { sizeLease } = this._computeWindowLease(ws, subscriber, owner, foreignPids);
        if (sizeLease !== 'owner') {
          this._announceWindow(ws, foreignPids);
          return false;
        }
        const rawIds = Array.isArray(paneIds) ? paneIds : (paneId ? [paneId] : []);
        const wantSet = new Set(rawIds.filter(id => hasWindowPane(id)));
        const onStage = ws.state.panes.filter(p => !p.parked);
        if (onStage.length <= 1) return false;
        const toPark = onStage.filter(p => wantSet.has(p.id));
        if (!toPark.length) return false;
        if (toPark.length >= onStage.length) toPark.pop();
        if (!toPark.length) return false;

        this._armResizeBurstWindow(ws, onStage.map(p => p.id));
        this._beginLayoutOutputHold(ws);
        try {
          await this._ensureLogicalOrderTagged(entry, ws);
          await this._breakPanesToParkedControl(entry, ws, toPark);
          await this._reconcileWindow(entry, ws);
          await this._syncHostProtectionControl(entry, ws);
        } catch (error) {
          if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
            this._reconcileWindow(entry, ws).catch(() => {});
            return false;
          }
          throw error;
        } finally {
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      },
      evacuateOffstage: async ({ keepPaneIds = [] } = {}) => {
        if (subscriber.closed || !subscriber.visible || subscriber.background) return false;
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry, ws.state.windowId);
        const owner = this._windowOwner(ws);
        this._syncTakeoverState(ws, owner, foreignPids);
        const { sizeLease } = this._computeWindowLease(ws, subscriber, owner, foreignPids);
        if (sizeLease !== 'owner') {
          this._announceWindow(ws, foreignPids);
          return false;
        }
        const onStage = ws.state.panes.filter(p => !p.parked);
        if (onStage.length <= 1) return true;
        const keepSet = new Set((Array.isArray(keepPaneIds) ? keepPaneIds : []).filter(id => onStage.some(p => p.id === id)));
        if (keepSet.size === 0) {
          const active = onStage.find(p => p.id === ws.state.activePaneId) || onStage[0];
          if (active) keepSet.add(active.id);
        }
        const toPark = onStage.filter(p => !keepSet.has(p.id));
        if (!toPark.length) return true;

        this._beginLayoutOutputHold(ws);
        try {
          await this._ensureLogicalOrderTagged(entry, ws);
          await this._breakPanesToParkedControl(entry, ws, toPark);
          await this._reconcileWindow(entry, ws, {
            forceSnapshotPaneIds: [...keepSet],
          });
          await this._syncHostProtectionControl(entry, ws);
        } catch (error) {
          if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
            this._reconcileWindow(entry, ws).catch(() => {});
            return false;
          }
          throw error;
        } finally {
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      },
      resizeBackingPane: async ({ paneId, cols, rows } = {}) => {
        validatePaneId(paneId);
        if (!validControlSize(cols, rows)) throw fail('VALIDATION_ERROR', 'Invalid backing pane size');
        if (!hasWindowPane(paneId) || subscriber.closed || !subscriber.visible || subscriber.background) return false;
        const pane = ws.state.panes.find(p => p.id === paneId);
        if (!pane) return false;
        if (!pane.parked) {
          const onStage = ws.state.panes.filter(p => !p.parked);
          if (onStage.length === 1 && onStage[0].id === paneId) {
            return lease.resizeWindow(cols, rows);
          }
          return false;
        }
        if (!pane.physicalWindowId) return false;
        if (!this._canSubscriberUsePane(ws, subscriber, paneId)) return false;
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry, pane.physicalWindowId);
        if (foreignPids.size > 0) return false;
        if (pane.width === cols && pane.height === rows) return true;
        this._armResizeBurstWindow(ws, [paneId]);
        this._beginLayoutOutputHold(ws);
        try {
          await entry.control.command(`resize-window -t ${pane.physicalWindowId} -x ${cols} -y ${rows}`);
          await this._reconcileWindow(entry, ws, { forceSnapshotPaneId: paneId });
        } catch (error) {
          if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
            this._reconcileWindow(entry, ws).catch(() => {});
            return false;
          }
          throw error;
        } finally {
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      },
      takeover: async ({ paneId = null, claimSize = false } = {}) => {
        if (subscriber.closed || !subscriber.visible || subscriber.background) return false;
        if (paneId != null) {
          validatePaneId(paneId);
          if (!hasWindowPane(paneId)) return false;
        }
        subscriber.passive = false;
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
        if (paneId != null) {
          if (ws.windowTakeoverOwner && ws.windowTakeoverOwner !== subscriber) {
            if (ws.sizeOwnerOverride === ws.windowTakeoverOwner && !ws.sizeOwnerPaneId) {
              ws.sizeOwnerOverride = null;
            }
            ws.windowTakeoverOwner = null;
          }
          subscriber.focusedPaneId = paneId;
          ws.paneOwners.set(paneId, subscriber);
          this._reconcilePaneOwners(ws);
          if (claimSize) {
            subscriber.order = ++this.order;
            ws.sizeOwnerOverride = null;
            ws.sizeOwnerPaneId = null;
            if (this._windowOwner(ws) !== subscriber) {
              ws.sizeOwnerOverride = subscriber;
              ws.sizeOwnerPaneId = paneId;
            }
            if (foreignPids.size > 0) {
              ws.takeoverSubscriber = subscriber;
              ws.takeoverForeignPids = new Set(foreignPids);
            }
          }
          this._announceWindow(ws, foreignPids);
          await this._reconcileMultiClientLayout(entry, ws, foreignPids);
          return true;
        }
        ws.paneOwners.clear();
        ws.windowTakeoverOwner = subscriber;
        for (const pane of ws.state.panes) {
          ws.paneOwners.set(pane.id, subscriber);
        }
        ws.sizeOwnerOverride = null;
        ws.sizeOwnerPaneId = null;
        subscriber.order = ++this.order;
        if (foreignPids.size > 0) {
          ws.takeoverSubscriber = subscriber;
          ws.takeoverForeignPids = new Set(foreignPids);
        } else if (ws.takeoverSubscriber && ws.takeoverSubscriber !== subscriber) {
          ws.takeoverSubscriber = null;
          ws.takeoverForeignPids = null;
        }
        this._announceWindow(ws, foreignPids);
        await this._reconcileMultiClientLayout(entry, ws, foreignPids);
        return true;
      },
      releaseTakeover: async () => {
        if (subscriber.closed) return false;
        let changed = false;
        if (ws.takeoverSubscriber === subscriber) {
          ws.takeoverSubscriber = null;
          ws.takeoverForeignPids = null;
          changed = true;
        }
        if (ws.sizeOwnerOverride === subscriber) {
          ws.sizeOwnerOverride = null;
          ws.sizeOwnerPaneId = null;
          changed = true;
        }
        if (ws.windowTakeoverOwner === subscriber) {
          ws.windowTakeoverOwner = null;
          this._releaseSubscriberPaneOwners(ws, subscriber);
          changed = true;
        }
        if (changed) {
          this._reconcilePaneOwners(ws);
          const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
          this._announceWindow(ws, foreignPids);
          await this._reconcileMultiClientLayout(entry, ws, foreignPids);
        }
        return true;
      },
      setActivity: async (state) => {
        if (subscriber.closed || (state !== 'active' && state !== 'passive')) return false;
        const nextPassive = state === 'passive';
        if (subscriber.passive === nextPassive) return true;
        subscriber.passive = nextPassive;
        if (nextPassive) {
          this._releaseSubscriberPaneOwners(ws, subscriber);
          subscriber.viewportDemands = null;
          if (ws.sizeOwnerOverride === subscriber) {
            ws.sizeOwnerOverride = null;
            ws.sizeOwnerPaneId = null;
          }
          if (ws.takeoverSubscriber === subscriber) {
            ws.takeoverSubscriber = null;
            ws.takeoverForeignPids = null;
          }
        } else if (subscriber.visible && !subscriber.background) {
          subscriber.order = ++this.order;
        }
        this._reconcilePaneOwners(ws);
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
        this._announceWindow(ws, foreignPids);
        await this._reconcileMultiClientLayout(entry, ws, foreignPids);
        return true;
      },
      setViewportDemand: async ({ mode = null, panes = null } = {}) => {
        if (subscriber.closed) return false;
        const beforeSig = this._paneOwnersSignature(ws);
        subscriber.viewportMode = mode;
        subscriber.viewportDemands = Array.isArray(panes)
          ? panes
            .filter(item => item && hasWindowPane(item.paneId))
            .map(item => ({ paneId: item.paneId, cols: item.cols, rows: item.rows }))
          : null;
        let mutated = false;
        if (this._isActiveForeground(subscriber) && ws.state.panes.length > 1) {
          this._reconcilePaneOwners(ws);
          const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
          if (this._paneOwnersSignature(ws) !== beforeSig) {
            this._announceWindow(ws, foreignPids);
          }
          mutated = Boolean(await this._reconcileMultiClientLayout(entry, ws, foreignPids));
        }
        if (!mutated && !ws.zoomDrainPromise && !ws.pendingZoomRequest && subscriber.visible && Array.isArray(subscriber.viewportDemands) && subscriber.viewportDemands.length) {
          const unsyncedDemands = subscriber.viewportDemands
            .map(d => d.paneId)
            .filter((id) => {
              const pane = ws.state.panes.find(p => p.id === id);
              if (!pane || (pane.kind && pane.kind !== 'terminal')) return false;
              if (ws.mutedPanes?.has(id) || subscriber.syncedPanes.has(id)) return false;
              return !ws.paneStates.get(id)?.snapshotting;
            });
          if (unsyncedDemands.length) {
            this._snapshotWindowPanes(entry, ws, unsyncedDemands, {
              maxHistoryLines: subscriber.visiblePaneIds ? this.zoomSnapshotHistoryLines : this.initialSnapshotHistoryLines,
              onlyUnsynced: true,
            }).catch(() => {});
          }
        }
        return true;
      },
      resync: async ({ paneId = null, forceSnapshot = false, historyLines } = {}) => {
        if (subscriber.closed) return false;
        if (paneId != null) {
          validatePaneId(paneId);
          if (!hasWindowPane(paneId)) {
            await this._reconcileWindow(entry, ws);
            return false;
          }
        }
        if (historyLines !== undefined) {
          if (!Number.isInteger(historyLines) || historyLines < 0 || historyLines > 10_000) {
            throw fail('VALIDATION_ERROR', 'Invalid resync history lines');
          }
          if (paneId) {
            const paneState = ws.paneStates.get(paneId);
            if (paneState) {
              paneState.expandedHistoryLines = Math.max(paneState.expandedHistoryLines || 0, historyLines);
            }
            if (ws.mutedPanes?.has(paneId)) ws.mutedPanes.delete(paneId);
            await this._snapshotWindowPane(entry, ws, paneId, {
              maxHistoryLines: paneState?.expandedHistoryLines ?? historyLines,
              byteBudget: this.deepHistoryByteBudget,
            });
            return true;
          }
        }
        await this._reconcileWindow(entry, ws, {
          forceSnapshotPaneId: forceSnapshot && paneId ? paneId : null,
        });
        return true;
      },
      ack: (paneId, bytes) => {
        if (subscriber.closed) return 0;
        return subscriber.flow?.ack(paneId, bytes) ?? 0;
      },
      setPaneFocus: async ({ paneId = null, visiblePaneIds = null, deferSnapshot = false } = {}) => {
        if (subscriber.closed) return false;
        const beforeSig = this._paneOwnersSignature(ws);
        if (paneId != null) {
          validatePaneId(paneId);
          subscriber.focusedPaneId = hasWindowPane(paneId) ? paneId : (ws.state.activePaneId || null);
        }
        if (visiblePaneIds === null) {
          subscriber.visiblePaneIds = null;
        } else if (Array.isArray(visiblePaneIds)) {
          const validIds = visiblePaneIds.filter(id => ws.state.panes.some(p => p.id === id));
          subscriber.visiblePaneIds = validIds.length ? new Set(validIds) : null;
        }
        if (this._isActiveForeground(subscriber) && ws.state.panes.length > 1) {
          this._reconcilePaneOwners(ws);
          if (ws.subscribers.size > 1 && this._paneOwnersSignature(ws) !== beforeSig) {
            const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
            this._announceWindow(ws, foreignPids);
            await this._reconcileMultiClientLayout(entry, ws, foreignPids);
          }
        }
        if (subscriber.visiblePaneIds) {
          for (const pane of ws.state.panes) {
            if (subscriber.visiblePaneIds.has(pane.id)) {
              subscriber.summarySent.delete(pane.id);
            } else {
              subscriber.syncedPanes.delete(pane.id);
              subscriber.flow?.resetPane(pane.id);
            }
          }
        } else {
          subscriber.summarySent.clear();
        }
        const unmutedBySync = new Set();
        if (ws.mutedPanes?.size) {
          for (const pane of ws.state.panes) {
            if (pane.kind && pane.kind !== 'terminal') continue;
            if (subscriber.visiblePaneIds && !subscriber.visiblePaneIds.has(pane.id)) continue;
            if (ws.mutedPanes.has(pane.id)) unmutedBySync.add(pane.id);
          }
        }
        this._syncPaneMutes(entry, ws, { deferSnapshot });
        this._replayCachedSummaries(ws, subscriber);
        this._syncBackgroundSummaryTimer(entry, ws, { scheduleImmediate: true });
        if (subscriber.visible) {
          const needSnapshot = [];
          for (const pane of ws.state.panes) {
            if (pane.kind && pane.kind !== 'terminal') continue;
            if (subscriber.visiblePaneIds && !subscriber.visiblePaneIds.has(pane.id)) continue;
            if (ws.mutedPanes?.has(pane.id) || unmutedBySync.has(pane.id)) continue;
            if (!subscriber.syncedPanes.has(pane.id)) needSnapshot.push(pane.id);
          }
          if (needSnapshot.length) {
            if (deferSnapshot) {
              for (const id of needSnapshot) this._scheduleDeferredUnmuteSnapshot(entry, ws, id);
            } else {
              this._snapshotWindowPanes(entry, ws, needSnapshot, {
                maxHistoryLines: subscriber.visiblePaneIds ? this.zoomSnapshotHistoryLines : this.initialSnapshotHistoryLines,
                onlyUnsynced: true,
              }).catch(() => {});
            }
          }
        }
        return true;
      },
      visibility: async (visible, { background = false, passive } = {}) => {
        if (subscriber.closed || typeof visible !== 'boolean') return;
        const wasVisible = subscriber.visible;
        const wasBackground = subscriber.background;
        const wasBackgroundMuted = Boolean(subscriber.backgroundMuted);
        this._clearBackgroundMuteTimer(subscriber);
        subscriber.backgroundMuted = false;
        subscriber.visible = visible;
        subscriber.background = visible ? Boolean(background) : false;
        if (passive !== undefined) {
          subscriber.passive = Boolean(passive);
        } else if (!visible || subscriber.background) {
          subscriber.passive = false;
        }
        if (!visible) {
          subscriber.layoutSent = false;
          subscriber.syncedPanes.clear();
          subscriber.summarySent.clear();
          subscriber.viewportDemands = null;
          subscriber.flow?.dispose();
          if (subscriber.ackEnabled) {
            subscriber.flow = new WindowFlowController({
              sendFrame: frame => this._sendWindowFrame(subscriber, frame),
              getBufferedAmount: getBufferedAmount || (() => 0),
              isAltScreen: paneId => Boolean(ws.paneStates.get(paneId)?.isAltScreen),
              onOverflow: paneId => this._recoverOverflowPane(entry, ws, paneId),
              onDroppedSyncClose: (paneId) => {
                if (subscriber.closed || !subscriber.visible) return;
                try {
                  const paneNum = parsePaneNum(paneId);
                  const nextSeq = (((subscriber.paneSeqs.get(paneId) ?? 0) + 1) >>> 0);
                  subscriber.paneSeqs.set(paneId, nextSeq);
                  this._sendWindowFrame(subscriber, encodeOutputFrame(paneNum, nextSeq, SYNC_END_BUFFER));
                } catch { /* ignore */ }
              },
            });
          }
          this._releaseSubscriberPaneOwners(ws, subscriber);
          if (ws.sizeOwnerOverride === subscriber) {
            ws.sizeOwnerOverride = null;
            ws.sizeOwnerPaneId = null;
          }
          if (ws.takeoverSubscriber === subscriber) {
            ws.takeoverSubscriber = null;
            ws.takeoverForeignPids = null;
          }
          this._syncPaneMutes(entry, ws);
          this._syncBackgroundSummaryTimer(entry, ws);
          const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
          this._announceWindow(ws, foreignPids);
          await this._reconcileMultiClientLayout(entry, ws, foreignPids);
          return;
        }
        if (subscriber.background || subscriber.passive) {
          this._releaseSubscriberPaneOwners(ws, subscriber);
          subscriber.viewportDemands = null;
          if (ws.sizeOwnerOverride === subscriber) {
            ws.sizeOwnerOverride = null;
            ws.sizeOwnerPaneId = null;
          }
          if (ws.takeoverSubscriber === subscriber) {
            ws.takeoverSubscriber = null;
            ws.takeoverForeignPids = null;
          }
          if (subscriber.background && Number.isFinite(this.backgroundMuteDelayMs) && this.backgroundMuteDelayMs >= 0) {
            subscriber.backgroundMuteTimer = setTimeout(() => {
              subscriber.backgroundMuteTimer = null;
              if (subscriber.closed || !subscriber.visible || !subscriber.background || entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return;
              subscriber.backgroundMuted = true;
              subscriber.syncedPanes.clear();
              for (const pane of ws.state.panes) subscriber.flow?.resetPane(pane.id);
              this._syncPaneMutes(entry, ws);
            }, this.backgroundMuteDelayMs);
            subscriber.backgroundMuteTimer.unref?.();
          }
        } else {
          subscriber.order = ++this.order;
        }
        this._reconcilePaneOwners(ws);
        this._syncPaneMutes(entry, ws);
        this._syncBackgroundSummaryTimer(entry, ws, { scheduleImmediate: !wasVisible || wasBackground });
        const foreignPids = await this._foreignClientPids(ws.state.sessionId, entry);
        this._announceWindow(ws, foreignPids);
        if (!subscriber.background && !subscriber.passive && ws.state.panes.length > 1) {
          await this._reconcileMultiClientLayout(entry, ws, foreignPids);
          if (subscriber.closed || !subscriber.visible) return;
        }
        if (!wasVisible || (!subscriber.background && wasBackgroundMuted)) {
          if ((!wasVisible || !subscriber.layoutSent) && !subscriber.layoutSent) {
            this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
          }
          this._replayCachedSummaries(ws, subscriber);
          const termIds = [];
          for (const pane of ws.state.panes) {
            if (subscriber.closed) break;
            if (subscriber.visiblePaneIds && !subscriber.visiblePaneIds.has(pane.id)) continue;
            if (pane.kind && pane.kind !== 'terminal') subscriber.syncedPanes.add(pane.id);
            else if (!subscriber.syncedPanes.has(pane.id)) termIds.push(pane.id);
          }
          if (!subscriber.closed && termIds.length) {
            await this._snapshotWindowPanes(entry, ws, termIds, {
              maxHistoryLines: (wasVisible && wasBackgroundMuted) ? this.zoomSnapshotHistoryLines : this.initialSnapshotHistoryLines,
              onlyUnsynced: ws.subscribers.size > 1,
            });
          }
        }
      },
    };

    ws.subscribers.add(subscriber);
    this._syncBackingWindowMap(entry, ws);
    this._reconcilePaneOwners(ws);
    try {
      const foreignPids = clientsOutput !== null
        ? this._parseForeignClientPids(resolved.sessionId, clientsOutput, resolved.windowId)
        : await this._foreignClientPids(resolved.sessionId, entry, resolved.windowId);
      if (cancelled()) { subscriber.close(); return null; }
      this._announceWindow(ws, foreignPids);
      if (resolved.panes.some(p => p.parked)) {
        this._syncHostProtectionControl(entry, ws).catch(() => {});
      }
      if (!subscriber.passive && ws.state.panes.length > 1) {
        await this._reconcileMultiClientLayout(entry, ws, foreignPids);
        if (cancelled()) { subscriber.close(); return null; }
      }
      this._syncPaneMutes(entry, ws);
      this._syncBackgroundSummaryTimer(entry, ws, { scheduleImmediate: Boolean(subscriber.visiblePaneIds) });
      if (!subscriber.layoutSent) {
        this._sendWindowFrame(subscriber, layoutFramePayload(ws.state));
      }
      this._replayCachedSummaries(ws, subscriber);
      const termIds = [];
      for (const pane of ws.state.panes) {
        if (cancelled()) { subscriber.close(); return null; }
        if (subscriber.visiblePaneIds && !subscriber.visiblePaneIds.has(pane.id)) continue;
        if (pane.kind && pane.kind !== 'terminal') subscriber.syncedPanes.add(pane.id);
        else if (!subscriber.syncedPanes.has(pane.id)) termIds.push(pane.id);
      }
      if (!cancelled() && termIds.length) {
        await this._snapshotWindowPanes(entry, ws, termIds, {
          maxHistoryLines: this.initialSnapshotHistoryLines,
          onlyUnsynced: ws.subscribers.size > 1,
        });
      }
      if (cancelled()) { subscriber.close(); return null; }
      // Start the input handshake while the client renders its first snapshot.
      if (this.dedicatedInputChannel && this._isActiveForeground(subscriber)
        && termIds.some(id => subscriber.syncedPanes.has(id) && assertPaneInputAllowed(id))) {
        this._ensureInputControl(entry).catch(() => {});
      }
      return lease;
    } catch (error) {
      subscriber.close();
      throw error;
    }
  }

  async _unzoomForMultiClient(entry, ws) {
    if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return false;
    if (!ws.state.zoomed || ws.state.panes.length <= 1 || this._activeInteractiveSubscribers(ws).length <= 1) return false;
    if (ws.unzoomingForMultiClient) return ws.unzoomingForMultiClient;
    const task = (async () => {
      this._beginLayoutOutputHold(ws);
      try {
        const current = await this.resolveWindow(ws.state, { entry });
        if (!current.zoomed || current.panes.length <= 1 || this._activeInteractiveSubscribers(ws).length <= 1) return false;
        const targetPane = current.activePaneId || current.panes[0]?.id;
        if (!targetPane) return false;
        this._armResizeBurstWindow(ws);
        await entry.control.command(`resize-pane -Z -t ${targetPane}`);
        await this._reconcileWindow(entry, ws);
        return true;
      } catch (error) {
        if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
          this._reconcileWindow(entry, ws).catch(() => {});
        }
        return false;
      } finally {
        this._endLayoutOutputHold(ws, entry);
      }
    })();
    ws.unzoomingForMultiClient = task;
    try {
      return await task;
    } finally {
      if (ws.unzoomingForMultiClient === task) ws.unzoomingForMultiClient = null;
    }
  }

  _saveTileLayoutIfNeeded(entry, ws) {
    if (ws.stageLayoutActive || !ws.state?.layoutString || ws.state.panes.length < 2) return;
    ws.savedTileLayout = {
      layoutString: ws.state.layoutString,
      windowCols: ws.state.windowCols,
      windowRows: ws.state.windowRows,
      paneIds: ws.state.panes.map(p => p.id),
    };
    ws.stageLayoutActive = true;
    this._persistSavedTileLayout(entry, ws.state.windowId, ws.savedTileLayout);
  }

  _persistSavedTileLayout(entry, windowId, saved) {
    if (!entry?.control || entry.closed || !windowId) return;
    if (!saved) {
      entry.control.command(`set-window-option -q -u -t ${windowId} @anymux_saved_tile_layout`).catch(() => {});
      return;
    }
    const json = JSON.stringify(saved);
    if (!json || json.includes("'")) return;
    entry.control.command(`set-window-option -q -t ${windowId} @anymux_saved_tile_layout '${json}'`).catch(() => {});
  }

  async _reconcileMultiClientLayout(entry, ws, foreignPids = null) {
    if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return false;
    if (ws.state.panes.length <= 1) return false;
    if (ws.multiClientLayoutPromise) {
      ws.multiClientLayoutAgain = true;
      this._cancelAllZoomSettles(ws);
      return ws.multiClientLayoutPromise;
    }
    const runPass = async () => {
      if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return false;
      if (ws.state.panes.length <= 1) return false;
      const activeForeign = foreignPids || await this._foreignClientPids(ws.state.sessionId, entry);
      if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return false;
      if (activeForeign.size > 0 && !ws.takeoverSubscriber) return false;

      const activePeers = this._activeInteractiveSubscribers(ws);
      if (activePeers.length <= 1) {
        if (ws.multiClientStageActive) {
          ws.multiClientStageActive = false;
          const sole = activePeers[0];
          if (sole && sole.viewportMode === 'tile' && ws.stageLayoutActive) {
            await this._restoreStageLayout(entry, ws);
          }
        }
        return false;
      }

      const paneById = new Map(ws.state.panes.map(p => [p.id, p]));
      const hasTilePeer = activePeers.some(sub => sub.viewportMode === 'tile');
      const hasSinglePaneSizeOverride = Boolean(
        ws.sizeOwnerOverride && ws.sizeOwnerPaneId && paneById.has(ws.sizeOwnerPaneId),
      );

      const peerPaneSets = activePeers.map(sub => {
        if (Array.isArray(sub.viewportDemands) && sub.viewportDemands.length) {
          return sub.viewportDemands.map(d => d.paneId).filter(id => paneById.has(id));
        }
        if (sub.visiblePaneIds && sub.visiblePaneIds.size > 0) {
          return [...sub.visiblePaneIds].filter(id => paneById.has(id));
        }
        if (sub.focusedPaneId && paneById.has(sub.focusedPaneId)) {
          return [sub.focusedPaneId];
        }
        return ws.state.activePaneId && paneById.has(ws.state.activePaneId) ? [ws.state.activePaneId] : [];
      });
      const unionPaneIds = new Set(peerPaneSets.flat());

      // Case 1: Active tile peer drives the layout (no single-pane size override).
      if (hasTilePeer && !hasSinglePaneSizeOverride) {
        let mutated = false;
        if (ws.stageLayoutActive) {
          mutated = (await this._restoreStageLayout(entry, ws)) || mutated;
        }
        if (ws.state.zoomed) {
          mutated = (await this._unzoomForMultiClient(entry, ws)) || mutated;
        }
        return mutated;
      }

      // Case 2: All active peers view the exact same single pane -> keep zoomed instead of crushing into narrow tiles.
      if (unionPaneIds.size === 1) {
        if (ws.multiClientStageActive) {
          ws.multiClientStageActive = false;
        }
        return false;
      }

      // Case 3: Active peers own different panes -> synthesize exact multi-client stage layout
      // using each pane's own paneOwner demand exclusively.
      const activePeerSet = new Set(activePeers);
      const mergedTargets = new Map();
      for (const [paneId, holder] of ws.paneOwners.entries()) {
        if (!paneById.has(paneId) || !activePeerSet.has(holder)) continue;
        if (hasSinglePaneSizeOverride && holder !== ws.sizeOwnerOverride && holder.viewportMode === 'tile') continue;
        const demand = Array.isArray(holder.viewportDemands)
          ? holder.viewportDemands.find(item => item && item.paneId === paneId)
          : null;
        if (demand) {
          mergedTargets.set(paneId, { paneId, cols: demand.cols, rows: demand.rows });
        }
      }

      const targets = [...mergedTargets.values()];
      // C2 fast path: if any demanded pane is parked in its own full-size backing window,
      // resize each parked backing window directly without touching `@0` or invoking 2000-col buildStageTmuxLayout!
      const parkedTargets = targets.filter(t => paneById.get(t.paneId)?.parked === true);
      const stageTargets = targets.filter(t => paneById.get(t.paneId)?.parked !== true);
      if (parkedTargets.length > 0 && stageTargets.length <= 1) {
        const resizeCmds = [];
        const changedIds = [];
        for (const t of parkedTargets) {
          const cur = paneById.get(t.paneId);
          if (!cur?.physicalWindowId) continue;
          if (cur.width !== t.cols || cur.height !== t.rows) {
            resizeCmds.push(`resize-window -t ${cur.physicalWindowId} -x ${t.cols} -y ${t.rows}`);
            changedIds.push(t.paneId);
          }
        }
        if (stageTargets.length === 1) {
          const st = stageTargets[0];
          const cur = paneById.get(st.paneId);
          const onStageCount = ws.state.panes.filter(p => !p.parked).length;
          if (onStageCount === 1 && cur && (ws.state.windowCols !== st.cols || ws.state.windowRows !== st.rows)) {
            resizeCmds.push(`resize-window -t ${ws.state.windowId} -x ${st.cols} -y ${st.rows}`);
            changedIds.push(st.paneId);
          }
        }
        if (!resizeCmds.length) return false;
        this._armResizeBurstWindow(ws, changedIds);
        this._beginLayoutOutputHold(ws);
        try {
          if (resizeCmds.length === 1) await entry.control.command(resizeCmds[0]);
          else await entry.control.command(resizeCmds.join(' ; '), { blocks: resizeCmds.length, collect: true });
          await this._reconcileWindow(entry, ws, { forceSnapshotPaneIds: changedIds });
        } catch (error) {
          if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
            this._reconcileWindow(entry, ws).catch(() => {});
            return false;
          }
          throw error;
        } finally {
          this._endLayoutOutputHold(ws, entry);
        }
        this.workspace.invalidate?.();
        return true;
      }

      const canSynthesize = targets.length >= 2 || (hasSinglePaneSizeOverride && targets.length === 1);
      if (canSynthesize) {
        const allExact = !ws.state.zoomed && targets.every((t) => {
          const cur = paneById.get(t.paneId);
          return cur && cur.width === t.cols && cur.height === t.rows;
        });
        if (allExact) {
          ws.multiClientStageActive = true;
          return false;
        }
        const insets = this._detectWindowBorderInsets(ws.state);
        const built = buildStageTmuxLayout(ws.state.panes, targets, {
          ...insets,
          maxDimension: MAX_DIMENSION,
          allowSingle: targets.length === 1,
        });
        if (built) {
          this._saveTileLayoutIfNeeded(entry, ws);
          ws.multiClientStageActive = true;
          const changedTargets = targets.filter((t) => {
            const cur = paneById.get(t.paneId);
            return !cur || cur.width !== t.cols || cur.height !== t.rows || ws.state.zoomed;
          });
          const changedIds = changedTargets.map(t => t.paneId);
          const unsyncedTargetIds = targets
            .map(t => t.paneId)
            .filter((id) => {
              const cur = paneById.get(id);
              if (!cur || (cur.kind && cur.kind !== 'terminal')) return false;
              if (ws.mutedPanes?.has(id)) return false;
              return activePeers.some(sub => sub.visible && (!sub.visiblePaneIds || sub.visiblePaneIds.has(id)) && !sub.syncedPanes.has(id));
            });
          const snapshotIds = [...new Set([...changedIds, ...unsyncedTargetIds])];
          for (const id of snapshotIds) {
            const paneState = ws.paneStates.get(id);
            if (paneState?.deferredUnmuteTimer) {
              clearTimeout(paneState.deferredUnmuteTimer);
              paneState.deferredUnmuteTimer = null;
            }
          }
          const settleIds = this.zoomSettleMaxMs > 0
            ? changedTargets
              .filter((t) => {
                const cur = paneById.get(t.paneId);
                const isTerminal = !cur?.kind || cur.kind === 'terminal';
                return isTerminal && !ws.mutedPanes?.has(t.paneId) && (!cur || cur.width !== t.cols || cur.height !== t.rows);
              })
              .map(t => t.paneId)
            : [];
          const cmds = [];
          if (ws.state.zoomed) {
            const zoomTarget = ws.state.activePaneId || ws.state.panes[0]?.id;
            if (zoomTarget) cmds.push(`resize-pane -Z -t ${zoomTarget}`);
          }
          cmds.push(`resize-window -t ${ws.state.windowId} -x ${built.windowCols} -y ${built.windowRows}`);
          cmds.push(`select-layout -t ${ws.state.windowId} '${built.layoutString}'`);
          this._armResizeBurstWindow(ws, ws.state.panes.map(p => p.id));
          this._beginLayoutOutputHold(ws);
          try {
            if (typeof entry.control.transaction === 'function') await entry.control.transaction(cmds);
            else await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
            if (settleIds.length && !ws.multiClientLayoutAgain && !ws.pendingZoomRequest && !entry.closed && !this.closed) {
              await Promise.all(settleIds.map((paneId) => {
                const cur = paneById.get(paneId);
                const paneState = ws.paneStates.get(paneId);
                const isTui = Boolean(paneState?.isAltScreen || (cur?.command && !this._isPlainShellCommand(cur.command)));
                return this._waitForZoomRedrawSettle(entry, ws, paneId, {
                  isTui,
                  isSuperseded: () => Boolean(ws.multiClientLayoutAgain || ws.pendingZoomRequest),
                });
              }));
              for (const paneId of settleIds) ws.layoutHeldOutputs?.delete(paneId);
            }
            if (ws.multiClientLayoutAgain || ws.pendingZoomRequest) return true;
            await this._reconcileWindow(entry, ws, { forceSnapshotPaneIds: snapshotIds });
          } catch (error) {
            if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
              this._reconcileWindow(entry, ws).catch(() => {});
              return false;
            }
            throw error;
          } finally {
            this._endLayoutOutputHold(ws, entry);
          }
          this.workspace.invalidate?.();
          return true;
        }
      }

      // Fallback: active peers watch different panes without viewport demands yet -> unzoom so neither is trapped.
      let mutated = false;
      if (ws.stageLayoutActive && !ws.multiClientStageActive) {
        mutated = (await this._restoreStageLayout(entry, ws)) || mutated;
      }
      if (ws.state.zoomed) {
        mutated = (await this._unzoomForMultiClient(entry, ws)) || mutated;
      }
      return mutated;
    };

    const task = (async () => {
      let last = false;
      try {
        do {
          ws.multiClientLayoutAgain = false;
          last = await runPass();
        } while (ws.multiClientLayoutAgain && !entry.closed && !this.closed && entry.windowSources.has(ws.state.windowId));
        return last;
      } finally {
        ws.multiClientLayoutPromise = null;
      }
    })();
    ws.multiClientLayoutPromise = task;
    return task;
  }

  _owner(source) {
    return [...source.subscribers].filter(item => item.visible && !item.closed).sort((a, b) => b.order - a.order)[0];
  }

  _syncBackingWindowMap(entry, ws) {
    if (!entry?.backingWindowToHost || !ws?.state?.windowId) return;
    const hostId = ws.state.windowId;
    for (const [backingId, ownerHostId] of [...entry.backingWindowToHost.entries()]) {
      if (ownerHostId === hostId) entry.backingWindowToHost.delete(backingId);
    }
    if (entry.windowSources.has(hostId) && ws.state.backingWindowIds) {
      for (const backingId of ws.state.backingWindowIds) {
        entry.backingWindowToHost.set(backingId, hostId);
      }
    }
  }

  async _ensureLogicalOrderTagged(entry, ws) {
    if (!entry?.control || entry.closed || !ws?.state?.panes?.length) return;
    const hostId = ws.state.windowId;
    const cmds = [];
    for (let i = 0; i < ws.state.panes.length; i += 1) {
      const p = ws.state.panes[i];
      if (Number.isInteger(p.logicalOrder)) continue;
      const order = Number.isInteger(p.index) ? p.index : (i + 1);
      cmds.push(`set-option -p -q -t ${p.id} ${HOST_WINDOW_OPTION} ${hostId}`);
      cmds.push(`set-option -p -q -t ${p.id} ${LOGICAL_ORDER_OPTION} ${order}`);
    }
    if (!cmds.length) return;
    await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true }).catch(() => {});
  }

  async _breakPanesToParkedControl(entry, ws, panesToPark) {
    if (!entry?.control || entry.closed || !Array.isArray(panesToPark) || !panesToPark.length) return [];
    const hostId = ws.state.windowId;
    const sessionId = ws.state.sessionId;
    const breakCmds = panesToPark.map((p) => (
      `break-pane -d -P -F '#{window_id}${FIELD_SEP}#{pane_id}' -s ${p.id} -t ${sessionId}: -n ${quoteControlArg(parkedWindowName(p.label || p.command || 'pane'))}`
    ));
    const blocks = await entry.control.command(breakCmds.join(' ; '), { blocks: breakCmds.length, collect: true });
    const rawText = Array.isArray(blocks) ? blocks.map(b => b.toString('utf8')).join('\n') : String(blocks || '');
    const parked = [];
    const tagCmds = [];
    for (const line of rawText.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [winId, pid] = trimmed.split(FIELD_SEP);
      if (!validateWindowId(winId) || !/^%\d+$/.test(pid || '')) continue;
      parked.push({ windowId: winId, paneId: pid });
      tagCmds.push(`set-option -w -q -t ${winId} automatic-rename off`);
      tagCmds.push(`set-option -w -q -t ${winId} ${PARKED_WINDOW_OPTION} 1`);
      tagCmds.push(`set-option -p -q -t ${pid} ${HOST_WINDOW_OPTION} ${hostId}`);
    }
    if (tagCmds.length) {
      await entry.control.command(tagCmds.join(' ; '), { blocks: tagCmds.length, collect: true }).catch(() => {});
    }
    return parked;
  }

  async _syncHostProtectionControl(entry, ws) {
    if (!entry?.control || entry.closed || this.closed || !ws?.state?.windowId) return;
    const hostId = ws.state.windowId;
    const onStage = ws.state.panes.filter(p => !p.parked);
    const parked = ws.state.panes.filter(p => p.parked);
    const stagePaneId = onStage.length === 1 ? onStage[0].id : (onStage.find(p => p.active)?.id || onStage[0]?.id || '');
    const failoverPaneId = parked[0]?.id || '';
    const sig = parked.length > 0 && stagePaneId && failoverPaneId && stagePaneId !== failoverPaneId
      ? `on:${hostId}:${stagePaneId}:${failoverPaneId}`
      : `off:${hostId}`;
    const prevSig = ws.lastProtectionSig || '';
    if (prevSig === sig) return;
    ws.lastProtectionSig = sig;
    if (sig.startsWith('off:')) {
      if (!prevSig) return;
      await entry.control.command(
        `set-option -w -q -u -t ${hostId} remain-on-exit ; set-hook -w -u -t ${hostId} pane-died`,
        { blocks: 2, collect: true },
      ).catch(() => {});
      return;
    }
    const hookCmd = buildHostPaneDiedHookCommand(hostId, stagePaneId, failoverPaneId);
    await entry.control.command(
      `set-option -w -q -t ${hostId} remain-on-exit on ; set-hook -w -t ${hostId} pane-died ${quoteControlArg(hookCmd)}`,
      { blocks: 2, collect: true },
    ).catch(() => {});
  }

  _parseForeignClientPids(sessionId, clientsText, windowId = null) {
    const owned = new Set(
      [...this.entries.values()]
        .flatMap(entry => [
          entry.control.clientPid || entry.control.child?.pid,
          entry.inputControl?.clientPid || entry.inputControl?.child?.pid,
        ])
        .filter(Boolean)
        .map(String),
    );
    for (const pid of this.getOwnedClientPids?.() || []) {
      if (pid) owned.add(String(pid));
    }
    const foreignPids = new Set();
    for (const line of String(clientsText || '').trim().split('\n')) {
      if (!line) continue;
      const parts = line.split('|');
      if (parts.length >= 3) {
        const [session, clientWinId, pid] = parts;
        if (session === sessionId && (!windowId || clientWinId === windowId) && pid && !owned.has(pid)) {
          foreignPids.add(pid);
        }
      } else {
        const [session, pid] = parts;
        if (session === sessionId && pid && !owned.has(pid)) foreignPids.add(pid);
      }
    }
    return foreignPids;
  }

  async _foreignClientPids(sessionId, entry = null, windowId = null) {
    let ctrlEntry = entry;
    if (!ctrlEntry || ctrlEntry.closed || !ctrlEntry.readyResolved || !ctrlEntry.control?.supportsQueryCommands) {
      ctrlEntry = null;
      for (const item of this.entries.values()) {
        if (item.sessionId === sessionId && !item.closed && item.readyResolved && item.control?.supportsQueryCommands) {
          ctrlEntry = item;
          break;
        }
      }
    }
    if (ctrlEntry?.inputControlPromise) {
      await ctrlEntry.inputControlPromise.catch(() => null);
    }
    if (ctrlEntry) {
      try {
        const bytes = await ctrlEntry.control.command("list-clients -F '#{session_id}|#{window_id}|#{client_pid}'");
        return this._parseForeignClientPids(sessionId, bytes.toString('utf8'), windowId);
      } catch {
        // Fall back to tmux.run if the control pipe cannot answer.
      }
    }
    const clients = String(await this.tmux.run(['list-clients', '-F', '#{session_id}|#{window_id}|#{client_pid}']));
    return this._parseForeignClientPids(sessionId, clients, windowId);
  }

  async _foreignClient(sessionId) {
    return (await this._foreignClientPids(sessionId)).size > 0;
  }

  async _reconcileClients(entry) {
    if (entry.closed || this.closed || !entry.windowSources.size) return;
    try {
      let clientsText = '';
      if (entry.readyResolved && entry.control?.supportsQueryCommands) {
        try {
          clientsText = (await entry.control.command("list-clients -F '#{session_id}|#{window_id}|#{client_pid}'")).toString('utf8');
        } catch {
          clientsText = String(await this.tmux.run(['list-clients', '-F', '#{session_id}|#{window_id}|#{client_pid}']));
        }
      } else {
        clientsText = String(await this.tmux.run(['list-clients', '-F', '#{session_id}|#{window_id}|#{client_pid}']));
      }
      for (const ws of entry.windowSources.values()) {
        const foreignPids = this._parseForeignClientPids(entry.sessionId, clientsText, ws.state.windowId);
        this._announceWindow(ws, foreignPids);
      }
    } catch {
      // Best-effort instant lease notification; transient read failures recover on next event.
    }
  }

  async _reconcileWindows(entry) {
    if (entry.closed || this.closed || !entry.windowSources.size) return;
    const tasks = [];
    for (const ws of [...entry.windowSources.values()]) {
      if (ws.layoutHoldDepth > 0) {
        ws.deferredReconcile = true;
        continue;
      }
      tasks.push(this._reconcileWindow(entry, ws));
    }
    if (tasks.length) await Promise.allSettled(tasks);
  }

  _paneMinMap(state) {
    const map = new Map();
    if (!state?.tree || !Array.isArray(state.panes)) return map;
    const byId = new Map(state.panes.map(p => [p.id, p]));
    const walk = (node) => {
      if (!node) return;
      if (node.type === 'pane') {
        const pane = byId.get(node.paneId);
        if (pane) {
          const bw = Math.max(0, Math.min(2, (node.width || pane.width) - pane.width));
          const bh = Math.max(0, Math.min(2, (node.height || pane.height) - pane.height));
          if (bw || bh) map.set(node.paneId, { w: 1 + bw, h: 1 + bh });
        }
        return;
      }
      for (const c of node.children || []) walk(c);
    };
    walk(state.tree);
    return map;
  }

  _dragPaneMinMap(state) {
    const map = new Map();
    if (!state?.tree || !Array.isArray(state.panes)) return map;
    const byId = new Map(state.panes.map(p => [p.id, p]));
    const walk = (node) => {
      if (!node) return;
      if (node.type === 'pane') {
        const pane = byId.get(node.paneId);
        if (pane) {
          const bw = Math.max(0, Math.min(2, (node.width || pane.width) - pane.width));
          const bh = Math.max(0, Math.min(2, (node.height || pane.height) - pane.height));
          map.set(node.paneId, {
            w: Math.min(2, Math.max(1, pane.width || 2)) + bw,
            h: Math.min(2, Math.max(1, pane.height || 2)) + bh,
          });
        }
        return;
      }
      for (const c of node.children || []) walk(c);
    };
    walk(state.tree);
    return map;
  }

  _detectWindowBorderInsets(state) {
    if (!state?.panes?.length) return { borderTop: 0, borderBottom: 0 };
    if (state.zoomed || state.panes.length === 1 || !state.tree) {
      const active = state.panes.find(p => p.id === state.activePaneId) || state.panes[0];
      const borderTop = Math.max(0, Math.min(2, Number(active.y) || 0));
      const borderBottom = Math.max(0, Math.min(2, (state.windowRows || active.height) - (active.height || 0) - borderTop));
      return { borderTop, borderBottom };
    }
    const byId = new Map(state.panes.map(p => [p.id, p]));
    let borderTop = 0;
    let borderBottom = 0;
    const walk = (node) => {
      if (!node) return;
      if (node.type === 'pane') {
        const pane = byId.get(node.paneId);
        if (!pane) return;
        if (node.y === 0) {
          borderTop = Math.max(borderTop, Math.min(2, Math.max(0, pane.y || 0)));
        }
        if (node.y + node.height === state.windowRows) {
          borderBottom = Math.max(borderBottom, Math.min(2, Math.max(0, (node.y + node.height) - ((pane.y || 0) + pane.height))));
        }
        return;
      }
      for (const c of node.children || []) walk(c);
    };
    walk(state.tree);
    return { borderTop, borderBottom };
  }

  /** Builds the select-layout command to restore the pre-stage tile layout (or tiled fallback). */
  _buildStageRestoreLayoutCmd(ws, cols, rows) {
    if (ws.state.panes.length <= 1) return null;
    const saved = ws.savedTileLayout;
    const paneOrder = ws.state.panes.map(p => p.id);
    const samePanes = Boolean(saved && Array.isArray(saved.paneIds)
      && saved.paneIds.length === paneOrder.length
      && saved.paneIds.every((id, idx) => id === paneOrder[idx]));
    const savedTree = samePanes ? parseTmuxLayout(saved.layoutString) : null;
    if (savedTree?.type === 'split') {
      const paneMinById = this._paneMinMap(ws.state);
      const scaled = scaleTmuxLayout(savedTree, cols, rows, ws.layoutIntent, { paneMinById });
      if (scaled) return `select-layout -t ${ws.state.windowId} '${scaled}'`;
    }
    return `select-layout -t ${ws.state.windowId} tiled`;
  }

  async _restoreStageLayout(entry, ws, restoreTile = null) {
    if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return false;
    if (!ws.stageLayoutActive) return false;
    const saved = ws.savedTileLayout;
    const targetCols = Number.isInteger(restoreTile?.cols) ? restoreTile.cols : (saved?.windowCols || ws.state.windowCols);
    const targetRows = Number.isInteger(restoreTile?.rows) ? restoreTile.rows : (saved?.windowRows || ws.state.windowRows);
    const paneOrder = ws.state.panes.map(p => p.id);
    const restoreCmd = this._buildStageRestoreLayoutCmd(ws, targetCols, targetRows);
    ws.stageLayoutActive = false;
    ws.multiClientStageActive = false;
    ws.savedTileLayout = null;
    this._persistSavedTileLayout(entry, ws.state.windowId, null);
    if (!restoreCmd) return false;

    const cmds = [];
    if (ws.state.zoomed) {
      const zoomTarget = ws.state.activePaneId || ws.state.panes[0]?.id;
      if (zoomTarget) cmds.push(`resize-pane -Z -t ${zoomTarget}`);
    }
    cmds.push(`resize-window -t ${ws.state.windowId} -x ${targetCols} -y ${targetRows}`);
    cmds.push(restoreCmd);

    this._armResizeBurstWindow(ws, paneOrder);
    this._beginLayoutOutputHold(ws);
    try {
      if (typeof entry.control.transaction === 'function') await entry.control.transaction(cmds);
      else await entry.control.command(cmds.join(' ; '), { blocks: cmds.length, collect: true });
      await this._reconcileWindow(entry, ws);
    } catch (error) {
      if (isStalePaneCmdError(error) && !entry.closed && !this.closed) {
        this._reconcileWindow(entry, ws).catch(() => {});
        return false;
      }
      throw error;
    } finally {
      this._endLayoutOutputHold(ws, entry);
    }
    this.workspace.invalidate?.();
    return true;
  }

  _persistWindowLayoutIntent(entry, windowId, intent) {
    if (!entry?.control || entry.closed || !windowId || !intent?.sig || !intent?.node) return;
    const json = JSON.stringify(intent);
    if (!json || json.includes("'")) return;
    entry.control.command(`set-window-option -q -t ${windowId} @anymux_layout_ratios '${json}'`).catch(() => {});
  }

  async _reconcileWindow(entry, ws, { forceSnapshotPaneId = null, forceSnapshotPaneIds = null, forceSnapshotHistoryLines = null } = {}) {
    if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return;
    if (forceSnapshotPaneId) {
      ws.pendingForceSnapshots = ws.pendingForceSnapshots || new Set();
      ws.pendingForceSnapshots.add(forceSnapshotPaneId);
      ws.pendingForceSnapshotHistory = ws.pendingForceSnapshotHistory || new Map();
      const wantLines = Number.isInteger(forceSnapshotHistoryLines) && forceSnapshotHistoryLines > 0
        ? forceSnapshotHistoryLines
        : this.initialSnapshotHistoryLines;
      ws.pendingForceSnapshotHistory.set(
        forceSnapshotPaneId,
        Math.max(ws.pendingForceSnapshotHistory.get(forceSnapshotPaneId) || 0, wantLines),
      );
    }
    if (Array.isArray(forceSnapshotPaneIds)) {
      ws.pendingForceSnapshots = ws.pendingForceSnapshots || new Set();
      ws.pendingForceSnapshotHistory = ws.pendingForceSnapshotHistory || new Map();
      for (const pid of forceSnapshotPaneIds) {
        if (pid) {
          ws.pendingForceSnapshots.add(pid);
          ws.pendingForceSnapshotHistory.set(
            pid,
            Math.max(ws.pendingForceSnapshotHistory.get(pid) || 0, this.initialSnapshotHistoryLines),
          );
        }
      }
    }
    if (ws.reconcilingPromise) {
      ws.reconcileAgain = true;
      while (ws.reconcilingPromise) await ws.reconcilingPromise;
      return;
    }

    const runPass = async () => {
      ws.deferredReconcile = false;
      const forcedSet = new Set(ws.pendingForceSnapshots || []);
      const forcedHistory = new Map(ws.pendingForceSnapshotHistory || []);
      ws.pendingForceSnapshots?.clear();
      ws.pendingForceSnapshotHistory?.clear();
      try {
        const prev = ws.state;
        const { resolved: next, clientsOutput } = await this._resolveWindowDetails(prev, { entry, includeClients: true });
        const prevById = new Map(prev.panes.map(pane => [pane.id, pane]));
        const nextById = new Map(next.panes.map(pane => [pane.id, pane]));

        const removed = [];
        for (const pane of prev.panes) {
          if (!nextById.has(pane.id)) removed.push(pane.id);
        }
        const added = [];
        for (const pane of next.panes) {
          if (!prevById.has(pane.id)) added.push(pane.id);
        }
        const initialSnapshotPanes = [];
        const zoomSnapshotPanes = [];
        const resizeSnapshotPanes = [];
        const resizedPaneIds = [];
        const visibleSubs = [...ws.subscribers].filter(sub => sub.visible && !sub.backgroundMuted && !sub.closed);
        let richChanged = false;
        for (const pane of next.panes) {
          const old = prevById.get(pane.id);
          const isRich = Boolean(pane.kind && pane.kind !== 'terminal');
          if (!old || old.kind !== pane.kind || old.payload !== pane.payload) richChanged = true;
          if (!isRich) {
            if (!old || old.kind !== pane.kind) {
              initialSnapshotPanes.push(pane.id);
            } else if (forcedSet.has(pane.id) || prev.zoomed !== next.zoomed) {
              const forcedLines = forcedHistory.get(pane.id);
              if (forcedLines && forcedLines < this.initialSnapshotHistoryLines) {
                zoomSnapshotPanes.push(pane.id);
              } else {
                initialSnapshotPanes.push(pane.id);
              }
            } else if (old.width !== pane.width || old.height !== pane.height) {
              resizedPaneIds.push(pane.id);
              const hasUnsyncedSub = visibleSubs.some(sub => !sub.syncedPanes.has(pane.id));
              if (this.resizeSnapshotOnChange || hasUnsyncedSub) {
                resizeSnapshotPanes.push(pane.id);
              }
            }
          }
          if (isRich) {
            ws.batcher.discard(pane.id);
            ws.lastPaneSummaries.delete(pane.id);
            this._forgetPersistedSummary(pane.id);
            for (const sub of ws.subscribers) {
              sub.summarySent.delete(pane.id);
              if (sub.visible && !sub.backgroundMuted && !sub.closed) sub.syncedPanes.add(pane.id);
            }
          }
        }

        const layoutChanged = removed.length > 0
          || initialSnapshotPanes.length > 0
          || zoomSnapshotPanes.length > 0
          || resizeSnapshotPanes.length > 0
          || resizedPaneIds.length > 0
          || richChanged
          || next.panes.some(p => {
            const old = prevById.get(p.id);
            return !old || Boolean(old.parked) !== Boolean(p.parked) || old.physicalWindowId !== p.physicalWindowId;
          })
          || prev.windowCols !== next.windowCols
          || prev.windowRows !== next.windowRows
          || prev.zoomed !== next.zoomed
          || prev.activePaneId !== next.activePaneId
          || prev.layoutString !== next.layoutString;

        ws.state = next;
        this._syncBackingWindowMap(entry, ws);

        // Self-healing fallback: if sole on-stage pane died under remain-on-exit
        // while parked siblings exist (e.g. if the cached failover pane had vanished),
        // swap in the next live parked sibling and remove the dead pane immediately.
        const onStageNext = next.panes.filter(p => !p.parked);
        const parkedNext = next.panes.filter(p => p.parked);
        if (onStageNext.length === 1 && onStageNext[0].dead && parkedNext.length > 0 && !ws.healingDeadStage) {
          const deadPane = onStageNext[0];
          const liveFailover = parkedNext.find(p => !p.dead);
          if (liveFailover && liveFailover.physicalWindowId) {
            ws.healingDeadStage = true;
            try {
              const healCmds = [];
              if (liveFailover.width !== next.windowCols || liveFailover.height !== next.windowRows) {
                healCmds.push(`resize-window -t ${liveFailover.physicalWindowId} -x ${next.windowCols} -y ${next.windowRows}`);
              }
              healCmds.push(`swap-pane -d -s ${liveFailover.id} -t ${deadPane.id}`);
              healCmds.push(`kill-pane -t ${deadPane.id}`);
              await entry.control.command(healCmds.join(' ; '), { blocks: healCmds.length, collect: true });
              ws.reconcileAgain = true;
              return;
            } catch { /* retry next reconcile */ }
            finally {
              ws.healingDeadStage = false;
            }
          }
        }

        if (onStageNext.length <= 1) {
          if (ws.stageLayoutActive) this._persistSavedTileLayout(entry, next.windowId, null);
          ws.stageLayoutActive = false;
          ws.multiClientStageActive = false;
          ws.savedTileLayout = null;
        }
        if (parkedNext.length > 0 || ws.lastProtectionSig?.startsWith('on:')) {
          this._syncHostProtectionControl(entry, ws).catch(() => {});
        }
        if (ws.sizeOwnerPaneId && removed.includes(ws.sizeOwnerPaneId)) {
          ws.sizeOwnerPaneId = null;
          ws.sizeOwnerOverride = null;
        }

        if (ws.stageLayoutActive) {
          ws.intentDirty = false;
          ws.pendingLayoutIntent = null;
        } else if (next.tree?.type !== 'split') {
          ws.layoutIntent = null;
          ws.intentDirty = false;
        } else {
          const nextSig = layoutTopologySignature(next.tree);
          const topologyChanged = !ws.layoutIntent || ws.layoutIntent.sig !== nextSig;
          const explicitResizeAtSameWindowSize = prev.windowCols === next.windowCols
            && prev.windowRows === next.windowRows
            && prev.layoutString !== next.layoutString;
          if (ws.intentDirty || topologyChanged || explicitResizeAtSameWindowSize) {
            ws.layoutIntent = (ws.pendingLayoutIntent && ws.pendingLayoutIntent.sig === nextSig)
              ? ws.pendingLayoutIntent
              : extractLayoutRatios(next.tree);
            ws.pendingLayoutIntent = null;
            ws.intentDirty = false;
            this._persistWindowLayoutIntent(entry, next.windowId, ws.layoutIntent);
          }
        }

        for (const paneId of removed) {
          ws.batcher.flush(paneId);
          ws.layoutHeldOutputs?.delete(paneId);
          ws.mutedPanes?.delete(paneId);
          ws.lastPaneSummaries.delete(paneId);
          this._forgetPersistedSummary(paneId);
          ws.paneRings?.delete(paneId);
          if (!entry.sources.has(paneId)) entry.programScanners?.delete(paneId);
          const inputQueue = ws.inputQueues?.get(paneId);
          if (inputQueue) {
            inputQueue.chunks.length = 0;
            inputQueue.queuedBytes = 0;
            for (const waiter of inputQueue.waiters.splice(0)) waiter.resolve(false);
            ws.inputQueues.delete(paneId);
          }
          if (ws.inputLedger?.clients) {
            for (const panes of ws.inputLedger.clients.values()) panes.delete(paneId);
          }
          this._clearPaneStateTimers(ws.paneStates.get(paneId));
          ws.paneStates.delete(paneId);
          ws.paneOwners?.delete(paneId);
          for (const sub of ws.subscribers) {
            sub.syncedPanes.delete(paneId);
            sub.paneSeqs.delete(paneId);
            sub.summarySent.delete(paneId);
            if (sub.visiblePaneIds) {
              sub.visiblePaneIds.delete(paneId);
              if (sub.visiblePaneIds.size === 0) sub.visiblePaneIds = null;
            }
            sub.flow?.removePane(paneId);
            if (sub.focusedPaneId === paneId) sub.focusedPaneId = next.activePaneId;
          }
        }

        for (const pane of next.panes) {
          if (!ws.paneStates.has(pane.id)) ws.paneStates.set(pane.id, this._newPaneState());
        }
        this._reconcilePaneOwners(ws);
        this._syncPaneMutes(entry, ws);
        this._syncBackgroundSummaryTimer(entry, ws);

        if (layoutChanged) {
          const foreignPids = clientsOutput !== null
            ? this._parseForeignClientPids(next.sessionId, clientsOutput, next.windowId)
            : await this._foreignClientPids(next.sessionId, entry, next.windowId);
          if (entry.closed || this.closed || !entry.windowSources.has(ws.state.windowId)) return;
          for (const paneId of removed) {
            this._broadcastWindowControl(ws, { type: 'pane-exit', paneId, reason: 'pane_closed' });
          }
          this._broadcastWindowControl(ws, layoutFramePayload(next));
          this._announceWindow(ws, foreignPids);
        }
        if (removed.length > 0 || added.length > 0) {
          this.workspace.invalidate?.();
        }

        if (resizedPaneIds.length) {
          this._armResizeBurstWindow(ws, resizedPaneIds);
        }
        this._flushLayoutHeldOutputs(ws);

        const snapshotJobs = [];
        const activeInitPanes = initialSnapshotPanes.filter(id => !ws.mutedPanes?.has(id));
        if (activeInitPanes.length) {
          snapshotJobs.push(this._snapshotWindowPanes(entry, ws, activeInitPanes, { maxHistoryLines: this.initialSnapshotHistoryLines }));
        }
        const activeZoomPanes = zoomSnapshotPanes.filter(id => !ws.mutedPanes?.has(id));
        if (activeZoomPanes.length) {
          snapshotJobs.push(this._snapshotWindowPanes(entry, ws, activeZoomPanes, { maxHistoryLines: this.zoomSnapshotHistoryLines }));
        }
        if (resizeSnapshotPanes.length) {
          const pendingResizePanes = resizeSnapshotPanes.filter(id => !ws.paneStates.get(id)?.coalescing && !ws.mutedPanes?.has(id));
          if (pendingResizePanes.length) {
            snapshotJobs.push(this._snapshotWindowPanes(entry, ws, pendingResizePanes, { maxHistoryLines: this.resizeSnapshotHistoryLines }));
          }
        }
        if (snapshotJobs.length) await Promise.all(snapshotJobs);
      } catch (error) {
        if (error.code === 'UNSUPPORTED') {
          this._disposeWindowSource(ws, entry);
          entry.windowSources.delete(ws.state.windowId);
          for (const subscriber of [...ws.subscribers]) {
            this._sendWindowFrame(subscriber, { type: 'error', code: error.code, message: error.message, retryable: false });
            subscriber.end?.(1008, 'linked window');
            subscriber.close();
          }
        } else if (['PANE_NOT_FOUND', 'WINDOW_NOT_FOUND', 'SESSION_NOT_FOUND'].includes(error.code)) {
          ws.batcher.flushAll();
          this._disposeWindowSource(ws, entry);
          entry.windowSources.delete(ws.state.windowId);
          for (const subscriber of [...ws.subscribers]) {
            this._sendWindowFrame(subscriber, { type: 'window-exit', windowId: ws.state.windowId, reason: 'window_closed' });
            subscriber.end?.(1000, 'window closed');
            subscriber.close();
          }
          this.workspace.invalidate?.();
        }
      }
    };

    ws.reconcilingPromise = (async () => {
      try {
        do {
          ws.reconcileAgain = false;
          await runPass();
        } while (ws.reconcileAgain && !entry.closed && !this.closed && entry.windowSources.has(ws.state.windowId));
      } finally {
        ws.reconcilingPromise = null;
      }
    })();
    return ws.reconcilingPromise;
  }

  async _reconcile(entry) {
    if (entry.closed || this.closed) return;
    if (entry.reconciling) { entry.reconcileAgain = true; return; }
    entry.reconciling = true;
    try {
      for (const source of [...entry.sources.values()]) {
        try {
          const current = await this.resolve(source.target);
          const changed = current.cols !== source.target.cols || current.rows !== source.target.rows || current.singlePane !== source.target.singlePane;
          source.target = current;
          if (changed) {
            this._announce(source, await this._foreignClient(current.sessionId));
            await this._snapshot(entry, source);
          }
        } catch (error) {
          if (error.code === 'UNSUPPORTED') {
            for (const subscriber of [...source.subscribers]) {
              this._send(subscriber, { type: 'error', code: error.code, message: error.message, retryable: false });
              subscriber.end?.(1008, 'linked window');
              subscriber.close();
            }
            continue;
          }
          if (!['PANE_NOT_FOUND', 'WINDOW_NOT_FOUND', 'SESSION_NOT_FOUND'].includes(error.code)) continue;
          for (const subscriber of [...source.subscribers]) {
            this._send(subscriber, { type: 'exit', reason: 'pane_closed' });
            subscriber.end?.(1000, 'pane closed');
            subscriber.close();
          }
        }
      }
    } finally {
      entry.reconciling = false;
      if (entry.reconcileAgain) { entry.reconcileAgain = false; this._reconcile(entry).catch(() => {}); }
    }
  }

  /** A read-only page in the currently retained tmux history, oldest first. */
  async history(requested, { before, limit = 500 } = {}) {
    if ((before !== undefined && (!Number.isSafeInteger(before) || before < 0 || before > 0x7fffffff))
      || !Number.isInteger(limit) || limit < 1 || limit > 500) throw fail('VALIDATION_ERROR', 'Invalid terminal history range');
    const target = await this.resolve(requested);
    if (!(await this.capability()).available) throw fail('UNSUPPORTED', 'Native pane streams are required for scoped history');
    const entry = await this._entry(target);
    const metadata = `display-message -p -t ${target.paneId} '#{pid}:#{start_time}|#{session_id}|#{window_id}|#{pane_id}|#{history_size}|#{window_linked}'`;
    const parse = bytes => {
      const [instanceId, sessionId, windowId, paneId, total, linked] = bytes.toString().trim().split('|');
      if (instanceId !== target.instanceId || sessionId !== target.sessionId || windowId !== target.windowId || paneId !== target.paneId) throw fail('WORKSPACE_UNAVAILABLE', 'The history target changed; refresh the workspace');
      if (linked !== '0') throw fail('UNSUPPORTED', 'Linked tmux windows use the compatible terminal view');
      if (!/^\d+$/.test(total) || Number(total) > 0x7fffffff) throw fail('WORKSPACE_UNAVAILABLE', 'The terminal history range is unavailable');
      return Number(total);
    };
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const total = parse(await entry.control.command(metadata));
        const end = Math.min(before ?? total, total);
        const start = Math.max(0, end - limit);
        const capture = `capture-pane -p -t ${target.paneId} -S ${start - total} -E ${end - 1 - total}`;
        // One line is one command queue group. These synchronous commands do not
        // yield; metadata on both sides also rejects a history-changing user hook.
        const results = await entry.control.transaction(end > start ? [metadata, capture, metadata] : [metadata, metadata]);
        if (parse(results[0]) === total && parse(results.at(-1)) === total) {
          return { ...requested, lines: end > start ? results[1].toString('utf8').split('\n') : [], total, before: end, nextBefore: start === 0 ? null : start };
        }
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 60));
      }
      throw fail('TERMINAL_BUSY', 'Terminal history changed while reading; retry this page');
    } finally { this._idle(entry); }
  }

  _idle(entry) {
    if (entry.sources.size || entry.windowSources.size || entry.closed || entry.timer) return;
    entry.idleSince = Date.now();
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (entry.sources.size === 0 && entry.windowSources.size === 0) {
        this.entries.delete(entry.key);
        entry.control.dispose();
        entry.inputControl?.dispose();
      }
    }, this.idleMs);
    entry.timer.unref?.();
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this._summaryStore.flush();
    this._capCache = null;
    for (const entry of [...this.entries.values()]) {
      clearTimeout(entry.timer);
      for (const ws of entry.windowSources.values()) this._disposeWindowSource(ws, entry);
      entry.windowSources.clear();
      entry.control.dispose();
      entry.inputControl?.dispose();
    }
    this.entries.clear();
  }
}
