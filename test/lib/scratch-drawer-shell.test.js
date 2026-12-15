import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../lib/servers/errors.js';
import { createScratchShellService, shellSingleQuote, stripAnsi } from '../../lib/scratch-drawer/shell.js';

describe('ScratchShellService', () => {
  it('safely single-quotes hostile paths and strips ANSI escapes from captures', () => {
    expect(shellSingleQuote("/tmp/o'reilly $(rm -rf /) `id`;")).toBe("'/tmp/o'\\''reilly $(rm -rf /) `id`;'");
    expect(stripAnsi('\x1b[32m✓ passed\x1b[0m\r\n')).toBe('✓ passed\n');
    expect(stripAnsi('\x1b]8;;https://example.com\x07link\x1b]8;;\x07 \x1b[?2004hready\x1b[?2004l\r\n')).toBe('link ready\n');
  });

  it('creates _anymux-internal/_scratch lazily with single-flight deduplication and tags @anymux_internal=1', async () => {
    let panes = [];
    const calls = [];
    const runTmux = vi.fn(async (args) => {
      calls.push(args);
      if (args[0] === 'list-panes') return panes.join('\n');
      if (args[0] === 'new-session') {
        panes = ['$9\t@9\t%99\t_scratch\tzsh\t0\t/tmp'];
        return '$9\t@9\t%99\t/tmp';
      }
      return '';
    });
    const svc = createScratchShellService({
      tmux: { getServerInstance: async () => 'inst-1', sendKeys: vi.fn(), capturePane: vi.fn() },
      runTmux,
    });
    expect(calls).toHaveLength(0);

    const [a, b] = await Promise.all([svc.ensureShell(), svc.ensureShell()]);
    expect(a).toEqual({ instanceId: 'inst-1', sessionId: '$9', windowId: '@9', paneId: '%99', cwd: '/tmp' });
    expect(b).toEqual({ instanceId: 'inst-1', sessionId: '$9', windowId: '@9', paneId: '%99', cwd: '/tmp' });
    expect(calls.filter((c) => c[0] === 'new-session')).toHaveLength(1);
    expect(calls.some((c) => c[0] === 'set-option' && c.includes('@anymux_internal') && c.includes('1'))).toBe(true);
  });

  it('adds _scratch window inside existing _anymux-internal session without creating a duplicate session', async () => {
    let panes = ['$9=:=@1=:=%10=:=team-worker=:=node=:=0=:=/repo'];
    const calls = [];
    const runTmux = vi.fn(async (args) => {
      calls.push(args);
      if (args[0] === 'list-panes') return panes.join('\n');
      if (args[0] === 'display-message') return '/repo/sub';
      if (args[0] === 'new-window') {
        panes.push('$9=:=@12=:=%42=:=_scratch=:=bash=:=0=:=/repo/sub');
        return '$9=:=@12=:=%42=:=/repo/sub';
      }
      return '';
    });
    const svc = createScratchShellService({
      tmux: {
        run: runTmux,
        getServerInstance: async () => 'inst-2',
        sendKeys: vi.fn(),
        capturePane: vi.fn(),
      },
    });

    const res = await svc.ensureShell({ cwdPaneId: '%1' });
    expect(res).toEqual({
      instanceId: 'inst-2',
      sessionId: '$9',
      windowId: '@12',
      paneId: '%42',
      cwd: '/repo/sub',
    });
    expect(calls.filter((c) => c[0] === 'new-session')).toHaveLength(0);
    expect(calls.filter((c) => c[0] === 'new-window')).toHaveLength(1);
    expect(calls.some((c) => c[0] === 'set-option' && c.includes('@anymux_internal') && c.includes('1'))).toBe(true);
  });

  it('refuses runCommand with 409 SCRATCH_SHELL_BUSY when pane is running vim or in copy-mode, and orders cwd sync before sendKeys when idle', async () => {
    let state = { cmd: 'vim', inMode: '0', cwd: '/home' };
    const sent = [];
    const runTmux = vi.fn(async (args) => {
      if (args[0] === 'list-panes') return `$9\t@9\t%99\t_scratch\t${state.cmd}\t${state.inMode}\t${state.cwd}`;
      if (args[0] === 'display-message') return "/work/a'b";
      return '';
    });
    const tmux = {
      getServerInstance: async () => 'inst-1',
      sendKeys: vi.fn(async (paneId, cmd) => { sent.push([paneId, cmd]); }),
      capturePane: vi.fn(async () => 'line1\n\x1b[31mline2\x1b[0m\nline3\n'),
    };
    const svc = createScratchShellService({ tmux, runTmux });

    await expect(svc.runCommand({ command: 'git status' })).rejects.toMatchObject({ status: 409, code: 'SCRATCH_SHELL_BUSY' });
    expect(sent).toHaveLength(0);

    state = { cmd: 'zsh', inMode: '1', cwd: '/home' };
    await expect(svc.runCommand({ command: 'git status' })).rejects.toMatchObject({ status: 409, code: 'SCRATCH_SHELL_BUSY' });
    expect(sent).toHaveLength(0);

    state = { cmd: 'zsh', inMode: '0', cwd: '/home' };
    const res = await svc.runCommand({ command: 'git status', cwdPaneId: '%1', followCwd: true });
    expect(res.executed).toBe(true);
    expect(res.paneId).toBe('%99');
    expect(res.synced).toBe(true);
    expect(res.cwd).toBe("/work/a'b");
    expect(sent).toEqual([
      ['%99', "cd -- '/work/a'\\''b'"],
      ['%99', 'git status'],
    ]);

    const cap = await svc.capturePaneTail({ paneId: '%1', lines: 2 });
    expect(cap).toEqual({ paneId: '%1', lines: 2, text: 'line2\nline3' });
  });

  it('recognizes Windows .exe / login shell names as idle and refuses non-shell processes', async () => {
    let state = { cmd: 'C:\\msys64\\usr\\bin\\bash.exe', inMode: '0', cwd: '/home' };
    const sent = [];
    const svc = createScratchShellService({
      tmux: {
        getServerInstance: async () => 'inst-1',
        sendKeys: vi.fn(async (paneId, cmd) => { sent.push([paneId, cmd]); }),
        capturePane: vi.fn(),
        run: vi.fn(async (args) => {
          if (args[0] === 'list-panes') return `$9=:=@9=:=%99=:=_scratch=:=${state.cmd}=:=${state.inMode}=:=${state.cwd}`;
          return '';
        }),
      },
    });

    await expect(svc.runCommand({ command: 'pwd' })).resolves.toMatchObject({ executed: true, paneId: '%99' });
    expect(sent).toEqual([['%99', 'pwd']]);

    state = { cmd: '-zsh', inMode: '0', cwd: '/home' };
    await expect(svc.runCommand({ command: 'ls' })).resolves.toMatchObject({ executed: true, paneId: '%99' });

    state = { cmd: 'python3', inMode: '0', cwd: '/home' };
    const busyErr = await svc.runCommand({ command: 'ls' }).catch((e) => e);
    expect(busyErr).toBeInstanceOf(AppError);
    expect(busyErr).toMatchObject({ status: 409, code: 'SCRATCH_SHELL_BUSY' });
  });

  it('syncCwd reports busy/copy_mode/target_unavailable without sending keys and syncs when idle', async () => {
    let state = { cmd: 'tail', inMode: '0', cwd: '/tmp' };
    let targetCwd = '/Users/dev/proj';
    const sent = [];
    const svc = createScratchShellService({
      tmux: {
        getServerInstance: async () => 'inst-1',
        sendKeys: vi.fn(async (paneId, cmd) => { sent.push([paneId, cmd]); }),
        capturePane: vi.fn(),
        run: vi.fn(async (args) => {
          if (args[0] === 'list-panes') return `$9=:=@9=:=%99=:=_scratch=:=${state.cmd}=:=${state.inMode}=:=${state.cwd}`;
          if (args[0] === 'display-message') {
            if (targetCwd === null) throw new Error("can't find pane: %5");
            return targetCwd;
          }
          return '';
        }),
      },
    });

    await expect(svc.syncCwd({ targetPaneId: '%5' })).resolves.toEqual({ synced: false, cwd: '/tmp', reason: 'busy' });
    state = { cmd: 'zsh', inMode: '1', cwd: '/tmp' };
    await expect(svc.syncCwd({ targetPaneId: '%5' })).resolves.toEqual({ synced: false, cwd: '/tmp', reason: 'copy_mode' });
    state = { cmd: 'zsh', inMode: '0', cwd: '/tmp' };
    targetCwd = null;
    await expect(svc.syncCwd({ targetPaneId: '%5' })).resolves.toEqual({ synced: false, cwd: '/tmp', reason: 'target_unavailable' });
    expect(sent).toHaveLength(0);

    targetCwd = '/Users/dev/proj';
    await expect(svc.syncCwd({ targetPaneId: '%5' })).resolves.toEqual({ synced: true, cwd: '/Users/dev/proj' });
    expect(sent).toEqual([['%99', "cd -- '/Users/dev/proj'"]]);
  });

  it('resetShell kills existing _scratch window and creates a fresh _scratch window', async () => {
    let panes = ['$9=:=@9=:=%99=:=_scratch=:=vim=:=0=:=/old'];
    const calls = [];
    const svc = createScratchShellService({
      tmux: {
        getServerInstance: async () => 'inst-1',
        sendKeys: vi.fn(),
        capturePane: vi.fn(),
        run: vi.fn(async (args) => {
          calls.push(args);
          if (args[0] === 'list-panes') return panes.join('\n');
          if (args[0] === 'kill-window') {
            panes = [];
            return '';
          }
          if (args[0] === 'display-message') return '/fresh';
          if (args[0] === 'new-session') {
            panes = ['$10=:=@20=:=%200=:=_scratch=:=zsh=:=0=:=/fresh'];
            return '$10=:=@20=:=%200=:=/fresh';
          }
          return '';
        }),
      },
    });

    const fresh = await svc.resetShell({ cwdPaneId: '%3' });
    expect(fresh).toEqual({
      instanceId: 'inst-1',
      sessionId: '$10',
      windowId: '@20',
      paneId: '%200',
      cwd: '/fresh',
    });
    expect(calls.some((c) => c[0] === 'kill-window' && c.includes('@9'))).toBe(true);
    expect(calls.some((c) => c[0] === 'new-session')).toBe(true);
  });

  it('validates pane IDs, command bounds/NULs, and clamps capturePaneTail lines to 1..100', async () => {
    const svc = createScratchShellService({
      tmux: {
        getServerInstance: async () => 'inst-1',
        sendKeys: vi.fn(),
        capturePane: vi.fn(async () => Array.from({ length: 120 }, (_, i) => `row-${i + 1}`).join('\n')),
        run: vi.fn(async () => '$9\t@9\t%99\t_scratch\tzsh\t0\t/tmp'),
      },
    });

    await expect(svc.ensureShell({ cwdPaneId: 'bad' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(svc.syncCwd({ targetPaneId: '123' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(svc.runCommand({ command: '' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(svc.runCommand({ command: '   ' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(svc.runCommand({ command: 'echo\x00hi' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(svc.runCommand({ command: 'a'.repeat(8193) })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(svc.runCommand({ command: 'pwd', cwdPaneId: 'invalid' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(svc.capturePaneTail({ paneId: 'bad' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(svc.capturePaneTail({ paneId: '%1', lines: 'nope' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

    const minCap = await svc.capturePaneTail({ paneId: '%1', lines: 0 });
    expect(minCap.lines).toBe(1);
    expect(minCap.text).toBe('row-120');

    const maxCap = await svc.capturePaneTail({ paneId: '%1', lines: 500 });
    expect(maxCap.lines).toBe(100);
    expect(maxCap.text.split('\n')).toHaveLength(100);
    expect(maxCap.text.startsWith('row-21\n')).toBe(true);
  });
});
