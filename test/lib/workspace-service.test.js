import { describe, it, expect, beforeEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { WorkspaceService } from '../../lib/workspace/service.js';
import { TMUX_ACTIONS, TmuxProvider } from '../../lib/workspace/tmux-provider.js';
import { createTmuxApi } from '../../lib/tmux.js';
import { ErrorCode } from '../../lib/servers/errors.js';
import {
  PRIVATE_TMUX_IDENTITY_FORMAT,
  cleanupPrivateTmux,
  parsePrivateTmuxIdentity,
} from '../helpers/private-tmux.js';

const execFileAsync = promisify(execFile);

const SEP = '=:=';

/** tmux executor returning a fixed one-session tree. */
function tmuxTreeExecutor() {
  return {
    exec: vi.fn(async (bin, args) => {
      const sub = args[0];
      if (sub === 'list-sessions') {
        return { stdout: ['$1', 'DataAnt', '1', '1', '1700000000'].join(SEP) + '\n', stderr: '' };
      }
      if (sub === 'list-windows') {
        return { stdout: ['@5', '0', 'logs', '1', '80', '24', '0', '1'].join(SEP) + '\n', stderr: '' };
      }
      if (sub === 'list-panes') {
        return { stdout: ['%12', '0', '0', '80', '24', '1', 'zsh', '3', ''].join(SEP) + '\n', stderr: '' };
      }
      if (sub === 'display-message') {
        if (args[2] === '#{pid}:#{start_time}') return { stdout: '1873:1700000000\n', stderr: '' };
        if (args[3] === '%99') {
          throw Object.assign(new Error("can't find pane: %99"), { stderr: "can't find pane: %99" });
        }
        return { stdout: ['%12', '$1', 'DataAnt', '@5', '0'].join(SEP) + '\n', stderr: '' };
      }
      if (sub === 'new-session') return { stdout: '$9\n', stderr: '' };
      if (sub === 'new-window') return { stdout: '@21\n', stderr: '' };
      if (sub === 'split-window') return { stdout: '%33\n', stderr: '' };
      return { stdout: '', stderr: '' };
    }),
  };
}

describe('WorkspaceService', () => {
  let workspace;
  let changes;

  beforeEach(() => {
    changes = [];
    workspace = new WorkspaceService({
      tmux: createTmuxApi(tmuxTreeExecutor()),
      onChange: (revision) => changes.push(revision),
    });
  });

  it('requires a tmux API', () => {
    expect(() => new WorkspaceService({})).toThrow(/tmux/);
  });

  it('returns this machine\'s tree with stable ids and tmux actions', async () => {
    const result = await workspace.getWorkspace();

    expect(result).toMatchObject({ provider: 'tmux', persistence: 'tmux', revision: 0,
      instanceId: '1873:1700000000', complete: true });
    // A machine's own API never names a server; the hub's /n/:serverId does.
    expect(result).not.toHaveProperty('serverId');
    expect(result.actions).toEqual(TMUX_ACTIONS);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ id: '$1', name: 'DataAnt' });
    expect(result.sessions[0].windows[0]).toMatchObject({ id: '@5', index: 0, name: 'logs' });
    expect(result.sessions[0].windows[0].panes[0]).toMatchObject({ id: '%12', index: 3, command: 'zsh' });
  });

  it('resolves a pane that exists and rejects one that does not', async () => {
    await expect(workspace.resolvePane('%12')).resolves.toMatchObject({
      provider: 'tmux',
      sessionId: '$1',
      windowId: '@5',
      paneId: '%12',
    });
    await expect(workspace.resolvePane('%99')).rejects.toMatchObject({ code: ErrorCode.PANE_NOT_FOUND });
    await expect(workspace.resolvePane('not-a-pane')).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('marks a partial window listing as unsafe for cache cleanup', async () => {
    workspace.provider.tmux.listWindows = async () => { throw new Error('temporary failure'); };
    const result = await workspace.getWorkspace();
    expect(result.complete).toBe(false);
    expect(result.sessions[0].windows).toEqual([]);
  });

  it('rejects a snapshot spanning a tmux restart', async () => {
    workspace.provider.tmux.getServerInstance = vi.fn()
      .mockResolvedValueOnce('1873:1700000000').mockResolvedValueOnce('1874:1700000010');
    await expect(workspace.getWorkspace()).rejects.toMatchObject({ code: ErrorCode.WORKSPACE_UNAVAILABLE });
  });

  it('reads one window by stable id without rebuilding the tree', async () => {
    await expect(workspace.getWindowPanes('@5')).resolves.toMatchObject({
      revision: 0,
      panes: [{ id: '%12', command: 'zsh' }],
    });
  });

  it('marks a window whose panes could not be read as incomplete, so nothing gets cleaned up', async () => {
    workspace.provider.tmux.listPanesByWindowId = async () => { throw new Error('temporary failure'); };
    const result = await workspace.getWorkspace();
    expect(result.complete).toBe(false);
    expect(result.sessions[0].windows[0]).toMatchObject({ id: '@5', panes: [], panesComplete: false });
  });

  it('does not mistake a window with no panes for a complete answer', async () => {
    workspace.provider.tmux.listPanesByWindowId = async () => [];
    expect((await workspace.getWorkspace()).complete).toBe(false);
  });

  it('bumps the revision exactly once per mutation', async () => {
    await workspace.createSession({ name: 'work' });
    expect(changes).toEqual([1]);

    await workspace.createWindow('$1', { name: 'logs' });
    expect(changes).toEqual([1, 2]);
    expect(workspace.revision).toBe(2);
  });

  it('does not bump when a mutation fails', async () => {
    await expect(workspace.splitPane('@5', { direction: 'diagonal' })).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
    expect(changes).toEqual([]);
    expect(workspace.revision).toBe(0);
  });
});

describe('WorkspaceService reading the tree in one tmux call', () => {
  const INSTANCE = '1873:1700000000';
  const line = (tag, ...fields) => [tag, ...fields].join(SEP);
  const session = (id, name, windows) => line('S', id, name, windows, '1', '1700000000');
  const windowLine = (sessionId, id, index, name) => line('W', sessionId, id, index, name, '1', '80', '24', '0', '1');
  const paneLine = (windowId, id) => line('P', windowId, id, '0', '0', '80', '24', '1', 'zsh', '3', '');

  /** Answers the chained read, and fails the test's way on anything piecemeal. */
  function batchExecutor(lines) {
    return {
      exec: vi.fn(async (bin, args) => {
        if (args[0] === 'display-message' && args.includes(';')) {
          return { stdout: [line('I', INSTANCE), ...lines].join('\n') + '\n', stderr: '' };
        }
        throw Object.assign(new Error('unexpected'), { stderr: 'unexpected' });
      }),
    };
  }

  const ONE = [session('$1', 'work', '2'), windowLine('$1', '@1', '0', 'a'), windowLine('$1', '@2', '1', 'b'), paneLine('@1', '%1'), paneLine('@2', '%2')];

  it('takes one tmux process for what used to take six', async () => {
    const executor = batchExecutor(ONE);
    const result = await new WorkspaceService({ tmux: createTmuxApi(executor) }).getWorkspace();

    expect(executor.exec).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ instanceId: INSTANCE, complete: true });
    expect(result.sessions[0].windows.map((w) => [w.id, w.panes.map((p) => p.id)])).toEqual([['@1', ['%1']], ['@2', ['%2']]]);
    expect(result.sessions[0]).toMatchObject({ id: '$1', name: 'work', windowCount: 2 });
  });

  it('keeps a linked window in both sessions, with its panes listed once', async () => {
    const executor = batchExecutor([
      session('$1', 'one', '1'), session('$2', 'two', '1'),
      windowLine('$1', '@1', '0', 'shared'), windowLine('$2', '@1', '3', 'shared'),
      // `list-panes -a` prints a linked window's panes once per session.
      paneLine('@1', '%1'), paneLine('@1', '%2'), paneLine('@1', '%1'), paneLine('@1', '%2'),
    ]);
    const result = await new WorkspaceService({ tmux: createTmuxApi(executor) }).getWorkspace();

    expect(result.complete).toBe(true);
    for (const entry of result.sessions) {
      expect(entry.windows).toHaveLength(1);
      expect(entry.windows[0].id).toBe('@1');
      expect(entry.windows[0].panes.map((p) => p.id)).toEqual(['%1', '%2']);
    }
    expect(result.sessions[0].windows[0].index).toBe(0);
    expect(result.sessions[1].windows[0].index).toBe(3);
  });

  it('counts a window linked twice into one session twice, as tmux does', async () => {
    const executor = batchExecutor([
      session('$1', 'one', '2'),
      windowLine('$1', '@1', '0', 'x'), windowLine('$1', '@1', '4', 'x'),
      paneLine('@1', '%1'), paneLine('@1', '%1'),
    ]);
    const result = await new WorkspaceService({ tmux: createTmuxApi(executor) }).getWorkspace();
    expect(result.complete).toBe(true);
    expect(result.sessions[0].windows).toHaveLength(2);
  });

  it('reports a session missing windows as incomplete', async () => {
    const executor = batchExecutor([session('$1', 'work', '2'), windowLine('$1', '@1', '0', 'a'), paneLine('@1', '%1')]);
    expect((await new WorkspaceService({ tmux: createTmuxApi(executor) }).getWorkspace()).complete).toBe(false);
  });

  it('reports a window without panes as incomplete', async () => {
    const executor = batchExecutor([session('$1', 'work', '1'), windowLine('$1', '@1', '0', 'a')]);
    const result = await new WorkspaceService({ tmux: createTmuxApi(executor) }).getWorkspace();
    expect(result.complete).toBe(false);
    expect(result.sessions[0].windows[0].panesComplete).toBe(false);
  });

  it('reads no server as an empty, complete workspace with no instance', async () => {
    const executor = {
      exec: vi.fn(async () => { throw Object.assign(new Error('x'), { stderr: 'no server running on /tmp/tmux-1/default' }); }),
    };
    const result = await new WorkspaceService({ tmux: createTmuxApi(executor) }).getWorkspace();
    expect(result).toMatchObject({ instanceId: null, complete: true, sessions: [] });
  });

  /** One tmux call fails; piece by piece it works, with one broken session. */
  function pieceByPiece({ failChain = 'boom' } = {}) {
    return {
      exec: vi.fn(async (bin, args) => {
        const sub = args[0];
        if (args.includes(';')) {
          if (failChain) throw Object.assign(new Error(failChain), { stderr: failChain });
          return { stdout: [line('I', INSTANCE), line('S', '', 'old', '1', '0', '1')].join('\n') + '\n', stderr: '' };
        }
        if (sub === 'display-message') return { stdout: `${INSTANCE}\n`, stderr: '' };
        if (sub === 'list-sessions') {
          return {
            stdout: [['$1', 'good', '1', '1', '1'], ['$2', 'bad', '1', '0', '1']].map((f) => f.join(SEP)).join('\n') + '\n',
            stderr: '',
          };
        }
        if (sub === 'list-windows') {
          if (args[2] === '$2') throw new Error('broken session');
          return { stdout: ['@1', '0', 'w', '1', '80', '24', '0', '1'].join(SEP) + '\n', stderr: '' };
        }
        if (sub === 'list-panes') return { stdout: ['%1', '0', '0', '80', '24', '1', 'zsh', '3', ''].join(SEP) + '\n', stderr: '' };
        return { stdout: '', stderr: '' };
      }),
    };
  }

  it('falls back to reading piece by piece, so one broken session does not cost the whole tree', async () => {
    const executor = pieceByPiece();
    const result = await new WorkspaceService({ tmux: createTmuxApi(executor) }).getWorkspace();
    expect(result.complete).toBe(false);
    expect(result.instanceId).toBe(INSTANCE);
    expect(result.sessions.map((s) => s.name)).toEqual(['good', 'bad']);
    expect(result.sessions[0].windows).toHaveLength(1);
    expect(result.sessions[1].windows).toEqual([]);
  });

  it('falls back for a tmux that reports no session ids', async () => {
    const executor = pieceByPiece({ failChain: null });
    const result = await new WorkspaceService({ tmux: createTmuxApi(executor) }).getWorkspace();
    expect(result.sessions.map((s) => s.name)).toEqual(['good', 'bad']);
  });

  it('still rejects a piecemeal read that spans a restart', async () => {
    const tmux = createTmuxApi(pieceByPiece());
    tmux.getServerInstance = vi.fn().mockResolvedValueOnce(INSTANCE).mockResolvedValueOnce('1874:1700000010');
    await expect(new WorkspaceService({ tmux }).getWorkspace()).rejects.toMatchObject({ code: ErrorCode.WORKSPACE_UNAVAILABLE });
  });

  it('shares one read between callers at the same moment', async () => {
    let finish;
    const executor = {
      exec: vi.fn(() => new Promise((resolve) => { finish = resolve; })),
    };
    const service = new WorkspaceService({ tmux: createTmuxApi(executor) });
    const a = service.getWorkspace();
    const b = service.getWorkspace();
    expect(executor.exec).toHaveBeenCalledOnce();
    finish({ stdout: [line('I', INSTANCE), ...ONE].join('\n') + '\n', stderr: '' });
    expect(await a).toBe(await b);
    // Only while it runs: a later call reads again.
    service.getWorkspace();
    expect(executor.exec).toHaveBeenCalledTimes(2);
  });

  it('never answers a caller after a change with a read from before it', async () => {
    const finishes = [];
    const executor = {
      exec: vi.fn((bin, args) => {
        if (args[0] === 'new-window') return Promise.resolve({ stdout: '@21\n', stderr: '' });
        return new Promise((resolve) => { finishes.push(resolve); });
      }),
    };
    const service = new WorkspaceService({ tmux: createTmuxApi(executor) });
    const before = service.getWorkspace();
    await service.createWindow('$1', { name: 'new' });
    const after = service.getWorkspace();
    expect(after).not.toBe(before);
    expect(finishes).toHaveLength(2);
    const answer = { stdout: [line('I', INSTANCE), ...ONE].join('\n') + '\n', stderr: '' };
    finishes.forEach((finish) => finish(answer));
    expect((await after).revision).toBe(1);
    await before;
  });

  it('forgets a failed read, so the next caller tries again', async () => {
    const executor = {
      exec: vi.fn(async () => { throw Object.assign(new Error('x'), { stderr: 'boom' }); }),
    };
    const service = new WorkspaceService({ tmux: createTmuxApi(executor) });
    await expect(service.getWorkspace()).rejects.toBeTruthy();
    await expect(service.getWorkspace()).rejects.toBeTruthy();
    expect(executor.exec.mock.calls.length).toBeGreaterThan(1);
  });

  it('exposes numeric pane pid from TREE_COMMANDS and validates all updatePane fields before mutating tmux', async () => {
    const calls = [];
    const executor = {
      exec: vi.fn(async (_bin, args) => {
        calls.push(args);
        if (args[0] === 'display-message' && args.includes('list-panes')) {
          return {
            stdout: [
              `I${SEP}1873:1700000000`,
              ['S', '$1', 'main', '1', '1', '1700000000', 'internal=0'].join(SEP),
              ['W', '$1', '@5', '0', 'dev', '1', '80', '24', '0', '1'].join(SEP),
              ['P', '@5', '%12', '0', '0', '80', '24', '1', 'node', '0', '', 'pid=9876'].join(SEP),
            ].join('\n') + '\n',
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      }),
    };
    const service = new WorkspaceService({ tmux: createTmuxApi(executor) });
    const ws = await service.getWorkspace();
    expect(ws.sessions[0].windows[0].panes[0].pid).toBe(9876);

    calls.length = 0;
    // Valid label paired with invalid active/kind must fail before calling setPaneLabel.
    await expect(service.updatePane('%12', { label: 'ok', active: 'yes' }))
      .rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(service.updatePane('%12', { label: 'ok', kind: 'INVALID KIND!' }))
      .rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    expect(calls).toHaveLength(0);
  });

  it('maps unrecoverable no-space split errors to a structured 409 BAD_REQUEST AppError', async () => {
    const executor = {
      exec: vi.fn(async (_bin, args) => {
        if (args[0] === 'split-window') {
          throw Object.assign(new Error('no space for a new pane'), { stderr: 'no space for a new pane' });
        }
        if (args[0] === 'display-message' && args.includes(';')) {
          return { stdout: `W${SEP}@5${SEP}2${SEP}2${SEP}${SEP}\nP${SEP}%12\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }),
    };
    const service = new WorkspaceService({ tmux: createTmuxApi(executor) });
    await expect(service.splitPane('@5', { paneId: '%12', direction: 'horizontal' })).rejects.toMatchObject({
      code: ErrorCode.BAD_REQUEST,
      status: 409,
      retryable: false,
      message: 'Not enough space in this window to split the pane',
    });
  });
});

describe('WorkspaceService.movePane', () => {
  const LAYOUT = 'abcd,120x40,0,0,1';
  const line = (tag, ...fields) => [tag, ...fields].join(SEP);
  const sLine = (id, name, wins = '1') => line('S', id, name, wins, '1', '1700000000', 'internal=0');
  const wLine = (sid, id, idx, name, { zoomed = '0', parked = '0' } = {}) => line(
    'W', sid, id, idx, name, '1', '120', '40', '0', '1700000001', zoomed, LAYOUT, `parked=${parked}`,
  );
  const pLine = (wid, id, { active = '1', idx = '0', cmd = 'zsh', label = '' } = {}) => line(
    'P', wid, id, '0', '0', '120', '40', active, cmd, idx, label, 'pid=100',
  );

  function makeService(treeLines, handlers = {}) {
    const calls = [];
    const changes = [];
    const executor = {
      exec: vi.fn(async (_bin, args) => {
        calls.push(args);
        if (args[0] === 'list-sessions' && args.includes(';')) {
          return { stdout: treeLines.join('\n') + '\n', stderr: '' };
        }
        const handler = handlers[args[0]];
        if (typeof handler === 'function') return handler(args);
        if (args[0] === 'break-pane') return { stdout: ['@99', args[args.indexOf('-s') + 1]].join(SEP) + '\n', stderr: '' };
        return { stdout: '', stderr: '' };
      }),
    };
    const service = new WorkspaceService({
      tmux: createTmuxApi(executor),
      onChange: (rev, meta) => changes.push({ rev, meta }),
    });
    return { service, calls, changes };
  }

  it('declares movePane in TMUX_ACTIONS', () => {
    expect(TMUX_ACTIONS.movePane).toBe(true);
  });

  it('validates input fields strictly before touching tmux', async () => {
    const { service, calls, changes } = makeService([
      sLine('$1', 'main', '2'),
      wLine('$1', '@1', '0', 'w1'),
      wLine('$1', '@2', '1', 'w2'),
      pLine('@1', '%1'),
      pLine('@2', '%2'),
    ]);

    for (const [paneId, body] of [
      ['bad-pane', { targetWindowId: '@2' }],
      ['%1', {}],
      ['%1', { targetWindowId: '@2', targetSessionId: '$1' }],
      ['%1', { targetWindowId: '@2', unknown: true }],
      ['%1', { targetWindowId: 'not-a-win' }],
      ['%1', { targetWindowId: '@2', direction: 'diagonal' }],
      ['%1', { targetWindowId: '@2', windowName: 'nope' }],
      ['%1', { targetSessionId: 'bad:name' }],
      ['%1', { targetSessionId: '$1', direction: 'horizontal' }],
      ['%1', { targetSessionId: '$1', windowName: 'bad:name' }],
      ['%1', { targetSessionId: '$1', windowName: '   ' }],
    ]) {
      await expect(service.movePane(paneId, body)).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    }
    expect(calls).toHaveLength(0);
    expect(changes).toEqual([]);
  });

  it('joins a single-pane source into a zoomed target window, unzooms first, and reports sourceWindowClosed', async () => {
    const { service, calls, changes } = makeService([
      sLine('$1', 'main', '2'),
      wLine('$1', '@1', '0', 'src'),
      wLine('$1', '@2', '1', 'dst', { zoomed: '1' }),
      pLine('@1', '%1', { active: '1' }),
      pLine('@2', '%2', { active: '0', idx: '0' }),
      pLine('@2', '%3', { active: '1', idx: '1' }),
    ]);

    const res = await service.movePane('%1', { targetWindowId: '@2' });
    expect(res).toEqual({
      paneId: '%1',
      sourceWindowId: '@1',
      sourceSessionId: '$1',
      sourceWindowClosed: true,
      targetSessionId: '$1',
      targetWindowId: '@2',
    });

    const unzoomIdx = calls.findIndex((a) => a[0] === 'if-shell' && a.includes('@2'));
    const joinIdx = calls.findIndex((a) => a[0] === 'join-pane');
    expect(unzoomIdx).toBeGreaterThan(-1);
    expect(joinIdx).toBeGreaterThan(unzoomIdx);
    // Default direction is horizontal and joins onto target window's active pane (%3).
    expect(calls[joinIdx]).toEqual(['join-pane', '-h', '-d', '-s', '%1', '-t', '%3']);
    expect(changes).toEqual([{ rev: 1, meta: { closedWindowId: '@1' } }]);
  });

  it('joins a pane from a multi-pane window vertically without unzooming an unzoomed target', async () => {
    const { service, calls, changes } = makeService([
      sLine('$1', 'main', '1'),
      sLine('$2', 'ops', '1'),
      wLine('$1', '@1', '0', 'src'),
      wLine('$2', '@5', '0', 'dst', { zoomed: '0' }),
      pLine('@1', '%1', { active: '1', idx: '0' }),
      pLine('@1', '%4', { active: '0', idx: '1' }),
      pLine('@5', '%5', { active: '1', idx: '0' }),
    ]);

    const res = await service.movePane('%1', { targetWindowId: '@5', direction: 'vertical' });
    expect(res).toEqual({
      paneId: '%1',
      sourceWindowId: '@1',
      sourceSessionId: '$1',
      sourceWindowClosed: false,
      targetSessionId: '$2',
      targetWindowId: '@5',
    });
    expect(calls.some((a) => a[0] === 'if-shell')).toBe(false);
    expect(calls.find((a) => a[0] === 'join-pane')).toEqual(['join-pane', '-v', '-d', '-s', '%1', '-t', '%5']);
    expect(changes).toEqual([{ rev: 1, meta: undefined }]);
  });

  it('recovers from no-space during join-pane and maps unrecoverable no-space to 409 BAD_REQUEST', async () => {
    let attempts = 0;
    const { service, calls } = makeService([
      sLine('$1', 'main', '2'),
      wLine('$1', '@1', '0', 'src'),
      wLine('$1', '@2', '1', 'dst', { zoomed: '0' }),
      pLine('@1', '%1'),
      pLine('@2', '%2'),
    ], {
      'display-message': () => ({ stdout: `W${SEP}@2${SEP}120${SEP}40${SEP}${SEP}\nP${SEP}%2\n`, stderr: '' }),
      'join-pane': () => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('no space'), { stderr: 'no space for new pane' });
        return { stdout: '', stderr: '' };
      },
    });

    await expect(service.movePane('%1', { targetWindowId: '@2' })).resolves.toMatchObject({
      paneId: '%1',
      targetWindowId: '@2',
      sourceWindowClosed: true,
    });
    expect(calls.some((a) => a[0] === 'select-layout' && a[1] === '-E')).toBe(true);

    const unrecoverable = makeService([
      sLine('$1', 'main', '2'),
      wLine('$1', '@1', '0', 'src'),
      wLine('$1', '@2', '1', 'dst', { zoomed: '0' }),
      pLine('@1', '%1'),
      pLine('@2', '%2'),
    ], {
      'display-message': () => ({ stdout: `W${SEP}@2${SEP}2${SEP}2${SEP}${SEP}\nP${SEP}%2\n`, stderr: '' }),
      'join-pane': () => { throw Object.assign(new Error('no space'), { stderr: 'no space for new pane' }); },
    });
    await expect(unrecoverable.service.movePane('%1', { targetWindowId: '@2' })).rejects.toMatchObject({
      code: ErrorCode.BAD_REQUEST,
      status: 409,
    });
    expect(unrecoverable.changes).toEqual([]);
  });

  it('rejects moving into same window, missing pane, missing window, or missing session', async () => {
    const { service, changes } = makeService([
      sLine('$1', 'main', '1'),
      wLine('$1', '@1', '0', 'src'),
      pLine('@1', '%1'),
    ]);

    await expect(service.movePane('%1', { targetWindowId: '@1' })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(service.movePane('%99', { targetWindowId: '@1' })).rejects.toMatchObject({ code: ErrorCode.PANE_NOT_FOUND });
    await expect(service.movePane('%1', { targetWindowId: '@99' })).rejects.toMatchObject({ code: ErrorCode.WINDOW_NOT_FOUND });
    await expect(service.movePane('%1', { targetSessionId: '$99' })).rejects.toMatchObject({ code: ErrorCode.SESSION_NOT_FOUND });
    await expect(service.movePane('%1', { targetSessionId: 'ghost' })).rejects.toMatchObject({ code: ErrorCode.SESSION_NOT_FOUND });
    expect(changes).toEqual([]);
  });

  it('rejects single-pane move to the same session (by id or name) and uses move-window -d for cross-session single-pane', async () => {
    const { service, calls, changes } = makeService([
      sLine('$1', 'main', '1'),
      sLine('$2', 'other', '1'),
      wLine('$1', '@1', '0', 'solo'),
      wLine('$2', '@2', '0', 'w2'),
      pLine('@1', '%1'),
      pLine('@2', '%2'),
    ]);

    await expect(service.movePane('%1', { targetSessionId: '$1' })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(service.movePane('%1', { targetSessionId: 'main' })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    expect(changes).toEqual([]);

    const moved = await service.movePane('%1', { targetSessionId: 'other', windowName: 'renamed' });
    expect(moved).toEqual({
      paneId: '%1',
      sourceWindowId: '@1',
      sourceSessionId: '$1',
      sourceWindowClosed: false,
      targetSessionId: '$2',
      targetWindowId: '@1',
    });
    expect(calls.find((a) => a[0] === 'move-window')).toEqual(['move-window', '-d', '-s', '@1', '-t', '$2:']);
    expect(calls.find((a) => a[0] === 'rename-window')).toEqual(['rename-window', '-t', '@1', 'renamed']);
    expect(changes).toEqual([{ rev: 1, meta: undefined }]);
  });

  it('uses break-pane when moving one pane from a multi-pane window to a target session', async () => {
    const { service, calls, changes } = makeService([
      sLine('$1', 'main', '1'),
      sLine('$2', 'other', '1'),
      wLine('$1', '@1', '0', 'multi'),
      wLine('$2', '@2', '0', 'w2'),
      pLine('@1', '%1', { active: '1', idx: '0' }),
      pLine('@1', '%4', { active: '0', idx: '1' }),
      pLine('@2', '%2'),
    ]);

    const res = await service.movePane('%1', { targetSessionId: 'other', windowName: 'split-out' });
    expect(res).toEqual({
      paneId: '%1',
      sourceWindowId: '@1',
      sourceSessionId: '$1',
      sourceWindowClosed: false,
      targetSessionId: '$2',
      targetWindowId: '@99',
    });
    expect(calls.find((a) => a[0] === 'break-pane')).toEqual([
      'break-pane', '-d', '-P', '-F', `#{window_id}${SEP}#{pane_id}`, '-s', '%1', '-t', '$2:', '-n', 'split-out',
    ]);
    expect(changes).toEqual([{ rev: 1, meta: undefined }]);
  });

  it('handles parked-stage panes safely when moving sole on-stage pane or parked sibling', async () => {
    const { service, calls } = makeService([
      sLine('$1', 'main', '3'),
      wLine('$1', '@0', '0', 'host', { zoomed: '0', parked: '0' }),
      wLine('$1', '@19', '1', '·bg', { zoomed: '0', parked: '1' }),
      wLine('$1', '@5', '2', 'dst', { zoomed: '0', parked: '0' }),
      pLine('@0', '%0', { active: '1', idx: '0' }),
      pLine('@19', '%7', { active: '1', idx: '0' }),
      pLine('@5', '%5', { active: '1', idx: '0' }),
      line('O', '%0', '@0', '0'),
      line('O', '%7', '@0', '1'),
    ]);

    // Moving sole on-stage pane %0 swaps failover %7 onto @0 first so @0 stays alive!
    const res = await service.movePane('%0', { targetWindowId: '@5' });
    expect(res).toEqual({
      paneId: '%0',
      sourceWindowId: '@0',
      sourceSessionId: '$1',
      sourceWindowClosed: false,
      targetSessionId: '$1',
      targetWindowId: '@5',
    });
    const swapIdx = calls.findIndex((a) => a.includes('swap-pane'));
    const joinIdx = calls.findIndex((a) => a[0] === 'join-pane');
    expect(swapIdx).toBeGreaterThan(-1);
    expect(joinIdx).toBeGreaterThan(swapIdx);
    expect(calls.some((a) => a.includes('@anymux_host_window') && a.includes('-u') && a.includes('%0'))).toBe(true);
  });

  it('falls back cleanly to targeted helpers when readTree is unavailable', async () => {
    const tmux = {
      getPaneAddress: vi.fn(async () => ({ paneId: '%1', sessionId: '$1', sessionName: 'main', windowId: '@1', windowIndex: 0 })),
      inspectWindowById: vi.fn(async (wid) => (wid === '@1'
        ? { sessionId: '$1', windowId: '@1', zoomed: false, activePaneId: '%1', paneCount: 1, panes: [{ id: '%1', active: true }] }
        : { sessionId: '$2', windowId: '@5', zoomed: true, activePaneId: '%5', paneCount: 1, panes: [{ id: '%5', active: true }] })),
      unzoomWindowById: vi.fn(async () => {}),
      joinPane: vi.fn(async () => {}),
      resolveSessionId: vi.fn(async () => '$2'),
      moveWindowById: vi.fn(async () => {}),
    };
    const provider = new TmuxProvider({ tmux });

    const joined = await provider.movePane('%1', { targetWindowId: '@5', direction: 'vertical' });
    expect(joined).toEqual({
      paneId: '%1',
      sourceWindowId: '@1',
      sourceSessionId: '$1',
      sourceWindowClosed: true,
      targetSessionId: '$2',
      targetWindowId: '@5',
    });
    expect(tmux.unzoomWindowById).toHaveBeenCalledWith('@5');
    expect(tmux.joinPane).toHaveBeenCalledWith('%1', '%5', { direction: 'vertical', detached: true });

    const moved = await provider.movePane('%1', { targetSessionId: 'ops' });
    expect(moved).toEqual({
      paneId: '%1',
      sourceWindowId: '@1',
      sourceSessionId: '$1',
      sourceWindowClosed: false,
      targetSessionId: '$2',
      targetWindowId: '@1',
    });
    expect(tmux.moveWindowById).toHaveBeenCalledWith('@1', '$2', { detached: true });
  });

  it('performs real cross-window and cross-session moves against an isolated private tmux server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anymux-move-test-'));
    const socket = join(dir, 'tmux.sock');
    const executor = {
      id: 'private-test',
      transport: 'local',
      tmuxBin: 'tmux',
      async exec(bin, args, options = {}) {
        return execFileAsync(bin, ['-S', socket, ...args], {
          timeout: options.timeout || 5000,
          maxBuffer: options.maxBuffer || 4 * 1024 * 1024,
        });
      },
    };
    const api = createTmuxApi(executor);
    const service = new WorkspaceService({ tmux: api });
    let identity = null;
    let primaryError = null;
    try {
      await api.run(['new-session', '-d', '-s', 'alpha']);
      const readIdentity = async () => parsePrivateTmuxIdentity(
        await api.run(['display-message', '-p', PRIVATE_TMUX_IDENTITY_FORMAT]),
        socket,
      );
      identity = await readIdentity();

      await api.run(['new-session', '-d', '-s', 'beta']);
      const ws0 = await service.getWorkspace();
      const sAlpha = ws0.sessions.find((s) => s.name === 'alpha');
      const sBeta = ws0.sessions.find((s) => s.name === 'beta');
      const wAlpha1 = sAlpha.windows[0];
      const pAlpha1 = wAlpha1.panes[0];
      const wBeta1 = sBeta.windows[0];
      const pBeta1 = wBeta1.panes[0];

      // 1) Same-session single-pane move to targetSessionId must fail with VALIDATION_ERROR.
      await expect(service.movePane(pAlpha1.id, { targetSessionId: sAlpha.name }))
        .rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });

      // 2) Add a second window in alpha, zoom beta's window (after splitting beta so it can zoom), then join alpha's 2nd window pane into zoomed beta window.
      const wAlpha2 = await service.createWindow(sAlpha.id, { name: 'mover' });
      const wAlpha2Panes = (await service.getWindowPanes(wAlpha2.id)).panes;
      const pMover = wAlpha2Panes[0].id;
      await service.splitPane(wBeta1.id, { direction: 'horizontal' });
      await service.zoomPane(pBeta1.id, { zoomed: true });

      const joined = await service.movePane(pMover, { targetWindowId: wBeta1.id, direction: 'vertical' });
      expect(joined).toEqual({
        paneId: pMover,
        sourceWindowId: wAlpha2.id,
        sourceSessionId: sAlpha.id,
        sourceWindowClosed: true,
        targetSessionId: sBeta.id,
        targetWindowId: wBeta1.id,
      });
      const betaPanesAfterJoin = (await service.getWindowPanes(wBeta1.id)).panes;
      expect(betaPanesAfterJoin.map((p) => p.id)).toContain(pMover);

      // 3) Break pMover back out from multi-pane beta window into alpha with custom windowName.
      const broken = await service.movePane(pMover, { targetSessionId: sAlpha.name, windowName: 'returned' });
      expect(broken).toMatchObject({
        paneId: pMover,
        sourceWindowId: wBeta1.id,
        sourceSessionId: sBeta.id,
        sourceWindowClosed: false,
        targetSessionId: sAlpha.id,
      });
      expect(broken.targetWindowId).toMatch(/^@\d+$/);
      expect(broken.targetWindowId).not.toBe(wBeta1.id);

      // 4) Single-pane cross-session move uses move-window -d preserving windowId & paneId, and applies windowName.
      const movedWin = await service.movePane(pMover, { targetSessionId: sBeta.id, windowName: 'shipped' });
      expect(movedWin).toEqual({
        paneId: pMover,
        sourceWindowId: broken.targetWindowId,
        sourceSessionId: sAlpha.id,
        sourceWindowClosed: false,
        targetSessionId: sBeta.id,
        targetWindowId: broken.targetWindowId,
      });
      const wsFinal = await service.getWorkspace();
      const shippedWin = wsFinal.sessions.find((s) => s.id === sBeta.id)?.windows.find((w) => w.id === broken.targetWindowId);
      expect(shippedWin).toBeTruthy();
      expect(shippedWin.name).toBe('shipped');
      expect(shippedWin.panes.map((p) => p.id)).toEqual([pMover]);
    } catch (err) {
      primaryError = err;
      throw err;
    } finally {
      if (identity) {
        await cleanupPrivateTmux({
          dir,
          socket,
          identity,
          readIdentity: async () => parsePrivateTmuxIdentity(
            await api.run(['display-message', '-p', PRIVATE_TMUX_IDENTITY_FORMAT]),
            socket,
          ),
          killServer: async () => { await api.run(['kill-server']); },
          primaryError,
        });
      }
    }
  });
});
