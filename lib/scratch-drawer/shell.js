import {
  HOME_CWD,
  INTERNAL_SESSION_NAME,
  INTERNAL_SESSION_OPTION,
  commandName,
  tmuxLiteral,
  validatePaneId,
} from '../tmux.js';
import { AppError, ErrorCode } from '../servers/errors.js';

export const SCRATCH_WINDOW_NAME = '_scratch';
export const MAX_COMMAND_BYTES = 8192;
export const MIN_CAPTURE_LINES = 1;
export const MAX_CAPTURE_LINES = 100;
export const DEFAULT_CAPTURE_LINES = 20;

const FIELD_SEP = '=:=';
const LIST_FORMAT = `#{session_id}${FIELD_SEP}#{window_id}${FIELD_SEP}#{pane_id}${FIELD_SEP}#{window_name}${FIELD_SEP}#{pane_current_command}${FIELD_SEP}#{pane_in_mode}${FIELD_SEP}#{pane_current_path}`;
const CREATE_FORMAT = `#{session_id}${FIELD_SEP}#{window_id}${FIELD_SEP}#{pane_id}${FIELD_SEP}#{pane_current_path}`;

const IDLE_SHELLS = new Set([
  'zsh',
  'bash',
  'fish',
  'sh',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'nu',
  'nushell',
  'pwsh',
  'powershell',
  'cmd',
]);

const TMUX_ABSENT_RE = /can't find session|session not found|can't find window|window not found|no server running|no sessions|error connecting[^\n]*No such file/i;
const TMUX_PANE_ABSENT_RE = /can't find pane|pane not found|no such pane|no server running|no sessions/i;
const TMUX_DUPLICATE_SESSION_RE = /duplicate session/i;

function validationError(message) {
  return new AppError(ErrorCode.VALIDATION_ERROR, message);
}

function busyError(message) {
  const err = new AppError(ErrorCode.TERMINAL_BUSY, message, {
    status: 409,
    retryable: true,
    action: 'retry',
  });
  err.code = 'SCRATCH_SHELL_BUSY';
  return err;
}

function requirePaneId(id, label = 'paneId') {
  if (typeof id !== 'string' || !validatePaneId(id)) {
    throw validationError(`Invalid ${label}`);
  }
  return id;
}

function optionalPaneId(id, label = 'cwdPaneId') {
  if (id === undefined || id === null || id === '') return '';
  return requirePaneId(id, label);
}

function validateCommand(command) {
  if (typeof command !== 'string' || !command.trim()) {
    throw validationError('Command must be a non-empty string');
  }
  if (command.includes('\0')) {
    throw validationError('Command must not contain NUL bytes');
  }
  if (Buffer.byteLength(command, 'utf8') > MAX_COMMAND_BYTES) {
    throw validationError(`Command exceeds ${MAX_COMMAND_BYTES} byte limit`);
  }
}

function validateCaptureLines(lines) {
  if (lines === undefined || lines === null || lines === '') {
    return DEFAULT_CAPTURE_LINES;
  }
  const num = Number(lines);
  if (!Number.isFinite(num)) {
    throw validationError('lines must be a finite number');
  }
  return Math.max(MIN_CAPTURE_LINES, Math.min(MAX_CAPTURE_LINES, Math.trunc(num)));
}

function splitTmuxLine(line) {
  const sep = line.includes(FIELD_SEP) ? FIELD_SEP : '\t';
  return { sep, parts: line.split(sep) };
}

function parseScratchList(output) {
  const entries = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const { sep, parts } = splitTmuxLine(line);
    if (parts.length < 7) continue;
    const [sessionId, windowId, paneId, windowName, command, inMode, ...cwdParts] = parts;
    entries.push({
      sessionId,
      windowId,
      paneId,
      windowName,
      command,
      inMode,
      cwd: cwdParts.join(sep),
    });
  }
  return entries;
}

function parseCreatedPane(output, fallbackSessionId = '') {
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const { sep, parts } = splitTmuxLine(line);
    if (parts.length >= 4 || parts[0]?.startsWith('$')) {
      const [sessionId, windowId, paneId, ...cwdParts] = parts;
      return {
        sessionId: sessionId || fallbackSessionId,
        windowId: windowId || '',
        paneId: paneId || '',
        cwd: cwdParts.join(sep),
      };
    }
    if (parts.length >= 3 && parts[0]?.startsWith('@')) {
      const [windowId, paneId, ...cwdParts] = parts;
      return {
        sessionId: fallbackSessionId,
        windowId,
        paneId,
        cwd: cwdParts.join(sep),
      };
    }
  }
  return { sessionId: fallbackSessionId, windowId: '', paneId: '', cwd: '' };
}

function isIdleShell(rawCommand) {
  const normalized = commandName(rawCommand).replace(/^-/, '').toLowerCase();
  return IDLE_SHELLS.has(normalized);
}

/**
 * Safely quotes an arbitrary path or argument for POSIX single-quoted shell usage.
 */
export function shellSingleQuote(value) {
  const text = String(value ?? '');
  if (text.includes('\0')) {
    throw validationError('Path must not contain NUL bytes');
  }
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/**
 * Strips ANSI/VT escape sequences and normalizes CRLF line endings.
 */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[PX^_][\s\S]*?\x1b\\/g, '')
    .replace(/[\x1b\x9b]\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '');
}

/**
 * Creates the Node-side service managing the lazy `_anymux-internal/_scratch` shell.
 */
export function createScratchShellService({ tmux, runTmux = tmux?.run } = {}) {
  let inFlightEnsure = null;
  let inFlightReset = null;

  async function execTmux(args) {
    if (typeof runTmux !== 'function') {
      throw new AppError(ErrorCode.INTERNAL, 'tmux runner is unavailable');
    }
    return runTmux === tmux?.run ? tmux.run(args) : runTmux(args);
  }

  async function sendPaneKeys(paneId, text) {
    if (typeof tmux?.sendKeys === 'function') {
      await tmux.sendKeys(paneId, text);
      return;
    }
    await execTmux(['send-keys', '-t', paneId, text, 'Enter']);
  }

  async function getInstanceId() {
    if (typeof tmux?.getServerInstance !== 'function') return null;
    return tmux.getServerInstance();
  }

  async function readPaneCwd(paneId) {
    try {
      const out = await execTmux(['display-message', '-p', '-t', paneId, '#{pane_current_path}']);
      return String(out || '').replace(/\r?\n$/, '');
    } catch {
      return '';
    }
  }

  async function listInternalPanes() {
    try {
      const stdout = await execTmux([
        'list-panes',
        '-s',
        '-t',
        `=${INTERNAL_SESSION_NAME}`,
        '-F',
        LIST_FORMAT,
      ]);
      return parseScratchList(stdout);
    } catch (err) {
      if (TMUX_ABSENT_RE.test(String(err?.stderr || err?.message || ''))) {
        return [];
      }
      throw err;
    }
  }

  async function tagInternalSession(sessionTarget) {
    const target = String(sessionTarget || '').trim() || `=${INTERNAL_SESSION_NAME}`;
    await execTmux(['set-option', '-t', target, INTERNAL_SESSION_OPTION, '1']).catch(() => {});
  }

  async function resolveInitialCwdArg(cwdPaneId) {
    if (!cwdPaneId) return HOME_CWD;
    const cwd = await readPaneCwd(cwdPaneId);
    return cwd ? tmuxLiteral(cwd) : HOME_CWD;
  }

  async function createScratchSession(cwdArg) {
    const stdout = await execTmux([
      'new-session',
      '-d',
      '-s',
      INTERNAL_SESSION_NAME,
      '-n',
      SCRATCH_WINDOW_NAME,
      '-c',
      cwdArg,
      '-P',
      '-F',
      CREATE_FORMAT,
    ]);
    const created = parseCreatedPane(stdout);
    if (!validatePaneId(created.paneId)) {
      throw new AppError(ErrorCode.INTERNAL, 'Failed to create scratch shell session');
    }
    await tagInternalSession(created.sessionId || `=${INTERNAL_SESSION_NAME}`);
    return created;
  }

  async function createScratchWindow(cwdArg, fallbackSessionId) {
    const stdout = await execTmux([
      'new-window',
      '-d',
      '-t',
      `=${INTERNAL_SESSION_NAME}:`,
      '-n',
      SCRATCH_WINDOW_NAME,
      '-c',
      cwdArg,
      '-P',
      '-F',
      CREATE_FORMAT,
    ]);
    const created = parseCreatedPane(stdout, fallbackSessionId);
    if (!validatePaneId(created.paneId)) {
      throw new AppError(ErrorCode.INTERNAL, 'Failed to create scratch shell window');
    }
    await tagInternalSession(created.sessionId || fallbackSessionId || `=${INTERNAL_SESSION_NAME}`);
    return created;
  }

  async function ensureShellInternal(cwdPaneId) {
    const panes = await listInternalPanes();
    const existing = panes.find((entry) => entry.windowName === SCRATCH_WINDOW_NAME);
    if (existing) {
      const instanceId = await getInstanceId();
      return {
        instanceId,
        sessionId: existing.sessionId,
        windowId: existing.windowId,
        paneId: existing.paneId,
        cwd: existing.cwd,
      };
    }

    const cwdArg = await resolveInitialCwdArg(cwdPaneId);
    let created;
    if (panes.length > 0) {
      try {
        created = await createScratchWindow(cwdArg, panes[0]?.sessionId);
      } catch (err) {
        if (!TMUX_ABSENT_RE.test(String(err?.stderr || err?.message || ''))) throw err;
        created = await createScratchSession(cwdArg);
      }
    } else {
      try {
        created = await createScratchSession(cwdArg);
      } catch (err) {
        if (!TMUX_DUPLICATE_SESSION_RE.test(String(err?.stderr || err?.message || ''))) throw err;
        created = await createScratchWindow(cwdArg, '');
      }
    }

    const instanceId = await getInstanceId();
    return { instanceId, ...created };
  }

  async function ensureShell({ cwdPaneId } = {}) {
    const validCwdPaneId = optionalPaneId(cwdPaneId, 'cwdPaneId');
    while (inFlightReset) {
      await inFlightReset.catch(() => {});
    }
    if (inFlightEnsure) {
      return inFlightEnsure;
    }
    inFlightEnsure = (async () => {
      try {
        return await ensureShellInternal(validCwdPaneId);
      } finally {
        inFlightEnsure = null;
      }
    })();
    return inFlightEnsure;
  }

  async function inspectScratchPane(cwdPaneId) {
    while (inFlightReset || inFlightEnsure) {
      if (inFlightReset) await inFlightReset.catch(() => {});
      if (inFlightEnsure) await inFlightEnsure.catch(() => {});
    }
    let panes = await listInternalPanes();
    let scratch = panes.find((entry) => entry.windowName === SCRATCH_WINDOW_NAME);
    if (!scratch) {
      await ensureShell({ cwdPaneId });
      panes = await listInternalPanes();
      scratch = panes.find((entry) => entry.windowName === SCRATCH_WINDOW_NAME);
    }
    if (!scratch || !validatePaneId(scratch.paneId)) {
      throw new AppError(ErrorCode.PANE_NOT_FOUND, 'Scratch shell pane is unavailable');
    }
    return scratch;
  }

  async function syncIdlePaneCwd(scratch, targetPaneId) {
    const targetCwd = await readPaneCwd(targetPaneId);
    if (!targetCwd) {
      return { synced: false, cwd: scratch.cwd, reason: 'target_unavailable' };
    }
    if (targetCwd !== scratch.cwd) {
      await sendPaneKeys(scratch.paneId, `cd -- ${shellSingleQuote(targetCwd)}`);
    }
    return { synced: true, cwd: targetCwd };
  }

  async function syncCwd({ targetPaneId } = {}) {
    const validTarget = requirePaneId(targetPaneId, 'targetPaneId');
    const scratch = await inspectScratchPane(validTarget);
    if (scratch.inMode === '1') {
      return { synced: false, cwd: scratch.cwd, reason: 'copy_mode' };
    }
    if (!isIdleShell(scratch.command)) {
      return { synced: false, cwd: scratch.cwd, reason: 'busy' };
    }
    return syncIdlePaneCwd(scratch, validTarget);
  }

  async function runCommand({ command, cwdPaneId, followCwd = false } = {}) {
    validateCommand(command);
    const validCwdPaneId = optionalPaneId(cwdPaneId, 'cwdPaneId');
    const initialCwdPane = followCwd && validCwdPaneId ? validCwdPaneId : '';
    const scratch = await inspectScratchPane(initialCwdPane);

    if (scratch.inMode === '1') {
      throw busyError('Scratch shell is in copy mode');
    }
    if (!isIdleShell(scratch.command)) {
      throw busyError(`Scratch shell is busy running ${commandName(scratch.command) || scratch.command}`);
    }

    let cwd = scratch.cwd;
    let synced = false;
    if (followCwd && validCwdPaneId) {
      const syncResult = await syncIdlePaneCwd(scratch, validCwdPaneId);
      cwd = syncResult.cwd || cwd;
      synced = syncResult.synced;
    }

    await sendPaneKeys(scratch.paneId, command);
    return { executed: true, paneId: scratch.paneId, cwd, synced };
  }

  async function resetShell({ cwdPaneId } = {}) {
    const validCwdPaneId = optionalPaneId(cwdPaneId, 'cwdPaneId');
    while (inFlightEnsure) {
      await inFlightEnsure.catch(() => {});
    }
    if (inFlightReset) {
      return inFlightReset;
    }
    inFlightReset = (async () => {
      try {
        const panes = await listInternalPanes();
        const existing = panes.find((entry) => entry.windowName === SCRATCH_WINDOW_NAME);
        if (existing) {
          const killArgs = existing.windowId
            ? ['kill-window', '-t', existing.windowId]
            : ['kill-pane', '-t', existing.paneId];
          await execTmux(killArgs).catch((err) => {
            if (!TMUX_ABSENT_RE.test(String(err?.stderr || err?.message || ''))
              && !TMUX_PANE_ABSENT_RE.test(String(err?.stderr || err?.message || ''))) {
              throw err;
            }
          });
        }
        return await ensureShellInternal(validCwdPaneId);
      } finally {
        inFlightReset = null;
      }
    })();
    return inFlightReset;
  }

  async function capturePaneTail({ paneId, lines = DEFAULT_CAPTURE_LINES } = {}) {
    const validPaneId = requirePaneId(paneId, 'paneId');
    const clampedLines = validateCaptureLines(lines);

    let raw;
    try {
      raw = typeof tmux?.capturePane === 'function'
        ? await tmux.capturePane(validPaneId)
        : await execTmux(['capture-pane', '-t', validPaneId, '-p']);
    } catch (err) {
      if (TMUX_PANE_ABSENT_RE.test(String(err?.stderr || err?.message || ''))) {
        throw new AppError(ErrorCode.PANE_NOT_FOUND, `Pane ${validPaneId} not found`);
      }
      throw err;
    }

    const cleanedLines = stripAnsi(raw)
      .split('\n')
      .map((line) => line.replace(/\s+$/, ''));
    while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] === '') {
      cleanedLines.pop();
    }
    const text = cleanedLines.slice(-clampedLines).join('\n');
    return { paneId: validPaneId, lines: clampedLines, text };
  }

  return {
    ensureShell,
    syncCwd,
    runCommand,
    resetShell,
    capturePaneTail,
  };
}
