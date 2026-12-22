import { describe, it, expect, vi } from 'vitest';

import { createTmuxApi, sessionTarget, validateSessionId, PANE_BORDER_FORMAT } from '../../lib/tmux.js';
import { tmuxLayoutChecksum } from '../../lib/terminal/tmux-layout.js';

/** Records every argv the API sends and replays canned stdout. */
function fakeExecutor(responses = {}) {
  const calls = [];
  const executor = {
    id: 'fake',
    transport: 'ssh',
    exec: vi.fn(async (command, args) => {
      calls.push({ command, args });
      const key = args[0];
      const handler = responses[key];
      if (typeof handler === 'function') return handler(args);
      if (typeof handler === 'string') return { stdout: handler, stderr: '' };
      return { stdout: '', stderr: '' };
    }),
  };
  return { executor, calls };
}

const SEP = '=:=';

describe('createTmuxApi', () => {
  it('reads a tmux lifetime identity without caching it across restarts', async () => {
    let instance = '1873:1700000000';
    const { executor, calls } = fakeExecutor({
      'display-message': () => ({ stdout: instance + '\n' }),
    });
    const api = createTmuxApi(executor);
    expect(await api.getServerInstance()).toBe(instance);
    instance = '1873:1700000100'; // even a reused PID belongs to a new lifetime
    expect(await api.getServerInstance()).toBe(instance);
    expect(calls[0].args).toEqual(['display-message', '-p', '#{pid}:#{start_time}']);
  });

  it('handles an absent or empty server without starting one', async () => {
    for (const stderr of ['no server running', 'no sessions', 'error connecting to /tmp/tmux/default (No such file or directory)']) {
      const fail = () => { throw Object.assign(new Error(stderr), { stderr }); };
      const { executor, calls } = fakeExecutor({ 'display-message': fail, 'list-sessions': fail });
      const api = createTmuxApi(executor);
      expect(await api.getServerInstance()).toBeNull();
      expect(await api.listSessions()).toEqual([]);
      expect(calls.map(({ args }) => args[0])).toEqual(['display-message', 'list-sessions']);
    }
    const { executor } = fakeExecutor({ 'display-message': 'invalid' });
    await expect(createTmuxApi(executor).getServerInstance()).rejects.toThrow('Invalid tmux server instance');
  });

  it('rejects an executor without exec()', () => {
    expect(() => createTmuxApi(null)).toThrow(/requires an executor/);
    expect(() => createTmuxApi({})).toThrow(/requires an executor/);
  });

  it('updates only the owned pane title options and resolves markers through the terminal palette', async () => {
    const { executor, calls } = fakeExecutor();
    await createTmuxApi(executor).ensurePaneBorderConfig();
    expect(calls.map(({ args }) => args)).toEqual([
      ['set-option', '-g', 'pane-border-status', 'top'],
      ['set-option', '-g', 'pane-border-format', PANE_BORDER_FORMAT],
    ]);
    expect(PANE_BORDER_FORMAT).toContain('#[fg=colour4]▸#[default]#[bold]');
    expect(PANE_BORDER_FORMAT).toContain('#[fg=colour8]·#[default]');
    expect(PANE_BORDER_FORMAT).toContain('#{@pane_label}');
    expect(PANE_BORDER_FORMAT).toContain(':pane_current_command}');
    expect(PANE_BORDER_FORMAT).not.toContain('reverse');
    expect(PANE_BORDER_FORMAT).not.toMatch(/#[0-9a-f]{6}/i);
  });

  it('sets FORCE_HYPERLINK for new panes in one command that leaves a chosen value alone', async () => {
    const { executor, calls } = fakeExecutor();
    await createTmuxApi(executor).ensureHyperlinkEnvironment();
    // tmux decides: nothing is read first, so nothing can change in between.
    expect(calls.map(({ args }) => args)).toEqual([
      ['if-shell', '-F', '#{!=:#{FORCE_HYPERLINK},}', '', 'set-environment -g FORCE_HYPERLINK 1'],
    ]);
  });

  it('asks list-sessions for the stable session id', async () => {
    const { executor, calls } = fakeExecutor({
      'list-sessions': ['$1', 'main', '2', '1', '1700000000'].join(SEP),
    });
    const api = createTmuxApi(executor);

    const sessions = await api.listSessions();

    expect(calls[0].command).toBe('tmux');
    expect(calls[0].args[2]).toContain('#{session_id}');
    expect(sessions).toEqual([
      { id: '$1', name: 'main', windows: 2, attached: true, lastActivity: '1700000000' },
    ]);
  });

  it('treats "no server running" as an empty session list', async () => {
    const { executor } = fakeExecutor({
      'list-sessions': () => {
        const err = new Error('exit 1');
        err.stderr = 'no server running on /tmp/tmux-501/default';
        throw err;
      },
    });

    await expect(createTmuxApi(executor).listSessions()).resolves.toEqual([]);
  });

  it('propagates failures that are not a missing tmux server', async () => {
    const { executor } = fakeExecutor({
      'list-sessions': () => {
        const err = new Error('permission denied');
        err.stderr = 'error connecting to /tmp/tmux-0/default (Permission denied)';
        throw err;
      },
    });

    await expect(createTmuxApi(executor).listSessions()).rejects.toThrow(/permission denied/);
  });

  it('accepts a stable session id as a target', async () => {
    const { executor, calls } = fakeExecutor();
    const api = createTmuxApi(executor);

    await api.listWindows('$3');
    await api.listPanes('$3', '0');

    expect(calls[0].args).toEqual(expect.arrayContaining(['-t', '$3']));
    expect(calls[1].args).toEqual(expect.arrayContaining(['-t', '$3:0']));
  });

  it('still accepts session names and rejects invalid ones', async () => {
    const { executor, calls } = fakeExecutor();
    const api = createTmuxApi(executor);

    await api.listWindows('my-session');
    expect(calls[0].args).toEqual(expect.arrayContaining(['-t', 'my-session']));

    await expect(api.listWindows('bad;name')).rejects.toThrow(/Invalid session name/);
    await expect(api.listPanes('main', 'notanindex')).rejects.toThrow(/Invalid window index/);
  });

  it('never passes a shell string — argv stays an array', async () => {
    const { executor, calls } = fakeExecutor();
    await createTmuxApi(executor).killPane('%12');

    expect(Array.isArray(calls[0].args)).toBe(true);
    expect(calls[0].args).toEqual(['kill-pane', '-t', '%12']);
  });

  it('validates pane ids before sending keys', async () => {
    const { executor } = fakeExecutor();
    const api = createTmuxApi(executor);

    await expect(api.sendKeys('%1; rm -rf /', 'ls')).rejects.toThrow(/Invalid pane ID/);
    await expect(api.killPane('$(id)')).rejects.toThrow(/Invalid pane ID/);
  });

  it('returns stable ids from creation helpers', async () => {
    const { executor, calls } = fakeExecutor({
      'new-session': '$9\n',
      'new-window': '@21\n',
      'split-window': '%33\n',
    });
    const api = createTmuxApi(executor);

    expect(await api.createSessionReturningId('work')).toBe('$9');
    expect(await api.createWindowReturningId('$9', 'logs')).toBe('@21');
    expect(await api.splitPaneReturningId('%1', 'horizontal')).toBe('%33');

    expect(calls[0].args).toEqual(expect.arrayContaining(['-F', '#{session_id}']));
    expect(calls[1].args).toEqual(expect.arrayContaining(['-F', '#{window_id}']));
    expect(calls.at(-1).args).toEqual(expect.arrayContaining(['-F', '#{pane_id}']));
  });

  it('starts new sessions and windows at home, not in the panel directory', async () => {
    const { executor, calls } = fakeExecutor({ 'new-session': '$9\n', 'new-window': '@21\n' });
    const api = createTmuxApi(executor);

    await api.createSession('work');
    await api.createSessionReturningId('work');
    await api.createWindow('$9', 'logs');
    await api.createWindowReturningId('$9');

    for (const { args } of calls) expect(args[args.indexOf('-c') + 1]).toBe('#{HOME}');
    expect(calls.every(({ args }) => args.includes('-c'))).toBe(true);
  });

  it('starts a split in the directory of the pane being split', async () => {
    const { executor, calls } = fakeExecutor({
      'display-message': '/home/me/a#b\n',
      'split-window': '%33\n',
    });
    const api = createTmuxApi(executor);

    expect(await api.splitPaneReturningId('%12', 'vertical')).toBe('%33');
    await api.splitPane('%12', 'horizontal');

    // The target pane, not the session's active pane that '#{pane_current_path}' would read.
    expect(calls[0].args).toEqual(['display-message', '-p', '-t', '%12', '#{pane_current_path}']);
    expect(calls[1].args).toEqual(['split-window', '-v', '-t', '%12', '-c', '/home/me/a##b', '-P', '-F', '#{pane_id}']);
    expect(calls[3].args).toEqual(['split-window', '-h', '-t', '%12', '-c', '/home/me/a##b']);
  });

  it('starts a split at home when the pane path cannot be read', async () => {
    for (const reply of [() => { throw new Error('timeout'); }, '\n']) {
      const { executor, calls } = fakeExecutor({ 'display-message': reply, 'split-window': '%33\n' });
      await createTmuxApi(executor).splitPaneReturningId('%12', 'vertical');
      expect(calls[1].args).toEqual(expect.arrayContaining(['-c', '#{HOME}']));
    }
  });

  it('parses the tmux version and tolerates prerelease builds', async () => {
    const cases = [
      ['tmux 3.5a\n', '3.5a'],
      ['tmux next-3.6\n', '3.6'],
      ['tmux 3.4\n', '3.4'],
    ];
    for (const [stdout, expected] of cases) {
      const { executor } = fakeExecutor({ '-V': stdout });
      expect(await createTmuxApi(executor).version()).toBe(expected);
    }
  });

  it('returns null when the version output is unrecognizable', async () => {
    const { executor } = fakeExecutor({ '-V': 'command not found\n' });
    expect(await createTmuxApi(executor).version()).toBeNull();
  });

  it('keeps two executors fully independent', async () => {
    const a = fakeExecutor({ 'list-sessions': ['$1', 'alpha', '1', '1', '1'].join(SEP) });
    const b = fakeExecutor({ 'list-sessions': ['$1', 'beta', '1', '1', '1'].join(SEP) });

    const [first, second] = await Promise.all([
      createTmuxApi(a.executor).listSessions(),
      createTmuxApi(b.executor).listSessions(),
    ]);

    // Same tmux ids on different hosts must not collapse into one another.
    expect(first[0].name).toBe('alpha');
    expect(second[0].name).toBe('beta');
    expect(a.executor.exec).toHaveBeenCalledTimes(1);
    expect(b.executor.exec).toHaveBeenCalledTimes(1);
  });

  it('honors a custom tmux binary from the executor', async () => {
    const { executor, calls } = fakeExecutor();
    executor.tmuxBin = '/opt/homebrew/bin/tmux';

    await createTmuxApi(executor).listSessions();

    expect(calls[0].command).toBe('/opt/homebrew/bin/tmux');
  });

  it('targets a session id without the exact-match prefix when moving windows', async () => {
    const { executor, calls } = fakeExecutor();
    const api = createTmuxApi(executor);

    await api.moveWindowById('@4', '$2');
    await api.moveWindowById('@4', 'other');
    await api.moveWindowById('@4', '$2', { detached: true });
    await api.moveWindowById('@4', 'other', { detached: true });

    expect(calls[0].args).toEqual(['move-window', '-s', '@4', '-t', '$2:']);
    expect(calls[1].args).toEqual(['move-window', '-s', '@4', '-t', '=other:']);
    expect(calls[2].args).toEqual(['move-window', '-d', '-s', '@4', '-t', '$2:']);
    expect(calls[3].args).toEqual(['move-window', '-d', '-s', '@4', '-t', '=other:']);
  });

  it('unzooms, inspects windows by stable id, and resolves canonical session ids', async () => {
    const { executor, calls } = fakeExecutor({
      'list-panes': [
        ['$2', `work${SEP}name`, '@8', '1', '%10', '0'].join(SEP),
        ['$2', `work${SEP}name`, '@8', '1', '%11', '1'].join(SEP),
      ].join('\n') + '\n',
      'list-windows': ['$2', 'work'].join(SEP) + '\n',
    });
    const api = createTmuxApi(executor);

    await api.unzoomWindowById('@8');
    expect(calls[0].args).toEqual(['if-shell', '-F', '-t', '@8', '#{window_zoomed_flag}', 'resize-pane -Z -t @8', '']);

    const info = await api.inspectWindowById('@8');
    expect(info).toEqual({
      sessionId: '$2',
      windowId: '@8',
      zoomed: true,
      activePaneId: '%11',
      paneCount: 2,
      panes: [
        { id: '%10', active: false },
        { id: '%11', active: true },
      ],
    });

    expect(await api.resolveSessionId('$2')).toBe('$2');
    expect(calls.at(-1).args).toEqual(['list-windows', '-t', '$2', '-F', `#{session_id}${SEP}#{session_name}`]);

    expect(await api.resolveSessionId('work')).toBe('$2');
    expect(calls.at(-1).args).toEqual(['list-windows', '-t', '=work', '-F', `#{session_id}${SEP}#{session_name}`]);

    await expect(api.unzoomWindowById('bad')).rejects.toThrow(/Invalid window ID/);
    await expect(api.inspectWindowById('bad')).rejects.toThrow(/Invalid window ID/);
    await expect(api.resolveSessionId('bad:name')).rejects.toThrow(/Invalid session name/);
  });

  describe('split space recovery', () => {
    const noSpaceErr = () => Object.assign(new Error('no space'), { stderr: 'no space for a new pane' });
    const withChecksum = (body) => `${tmuxLayoutChecksum(body)},${body}`;

    it('restores @anymux_saved_tile_layout first when split-window fails with no space', async () => {
      const savedLayout = withChecksum('120x40,0,0{60x40,0,0,0,59x40,61,0,1}');
      const savedJson = JSON.stringify({
        layoutString: savedLayout,
        windowCols: 120,
        windowRows: 40,
        paneIds: ['%0', '%1'],
      });
      let splitAttempt = 0;
      const calls = [];
      const executor = {
        exec: vi.fn(async (_bin, args) => {
          calls.push(args);
          if (args[0] === 'display-message' && args.includes('#{pane_current_path}')) {
            return { stdout: '/repo\n', stderr: '' };
          }
          if (args[0] === 'display-message' && args.includes(';')) {
            return {
              stdout: [
                ['W', '@0', '148', '63', '', savedJson].join(SEP),
                ['P', '%0'].join(SEP),
                ['P', '%1'].join(SEP),
              ].join('\n') + '\n',
              stderr: '',
            };
          }
          if (args[0] === 'split-window') {
            splitAttempt++;
            if (splitAttempt === 1) throw noSpaceErr();
            return { stdout: '%2\n', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        }),
      };
      const api = createTmuxApi(executor);
      expect(await api.splitPaneReturningId('%0', 'horizontal')).toBe('%2');
      const selectCall = calls.find((a) => a[0] === 'select-layout');
      expect(selectCall).toBeTruthy();
      expect(selectCall[1]).toBe('-t');
      expect(selectCall[2]).toBe('@0');
      expect(selectCall[3]).toContain('148x63,0,0{');
      expect(selectCall).toContain('@anymux_saved_tile_layout');
      expect(calls.some((a) => a[0] === 'select-layout' && a.includes('-E'))).toBe(false);
    });

    it('spreads via select-layout -E when no saved tile layout exists, and falls back to tiled when -E is not enough', async () => {
      // Case 1: -E succeeds and enables splitRichPane retry
      let splitAttempts1 = 0;
      const calls1 = [];
      const exec1 = {
        exec: vi.fn(async (_bin, args) => {
          calls1.push(args);
          if (args[0] === 'display-message' && args.includes(';')) {
            return { stdout: `${['W', '@0', '148', '63', '', ''].join(SEP)}\nP${SEP}%0\nP${SEP}%1\n`, stderr: '' };
          }
          if (args[0] === 'split-window') {
            splitAttempts1++;
            if (splitAttempts1 === 1) throw noSpaceErr();
            return { stdout: '%9\n', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        }),
      };
      expect(await createTmuxApi(exec1).splitRichPane('%0', { direction: 'horizontal', kind: 'browser' })).toBe('%9');
      expect(calls1.some((a) => a[0] === 'select-layout' && a[1] === '-E' && a[2] === '-t' && a[3] === '%0')).toBe(true);
      expect(calls1.some((a) => a[0] === 'select-layout' && a.includes('tiled'))).toBe(false);

      // Case 2: -E still lacks space -> falls back to tiled and clears stale saved option if present
      let splitAttempts2 = 0;
      const calls2 = [];
      const exec2 = {
        exec: vi.fn(async (_bin, args) => {
          calls2.push(args);
          if (args[0] === 'display-message' && args.includes('#{pane_current_path}')) {
            return { stdout: '/repo\n', stderr: '' };
          }
          if (args[0] === 'display-message' && args.includes(';')) {
            return { stdout: `${['W', '@0', '148', '63', '', ''].join(SEP)}\nP${SEP}%0\nP${SEP}%1\n`, stderr: '' };
          }
          if (args[0] === 'split-window') {
            splitAttempts2++;
            if (splitAttempts2 <= 2) throw noSpaceErr();
            return { stdout: '%10\n', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        }),
      };
      expect(await createTmuxApi(exec2).splitPaneReturningId('%0', 'horizontal')).toBe('%10');
      expect(calls2.some((a) => a[0] === 'select-layout' && a[1] === '-E')).toBe(true);
      expect(calls2.some((a) => a[0] === 'select-layout' && a[2] === '@0' && a[3] === 'tiled')).toBe(true);
    });

    it('propagates no space when all recovery rungs fail and does not trigger recovery on non-no-space errors', async () => {
      const callsUnrecoverable = [];
      const execUnrecoverable = {
        exec: vi.fn(async (_bin, args) => {
          callsUnrecoverable.push(args);
          if (args[0] === 'display-message' && args.includes('#{pane_current_path}')) return { stdout: '/repo\n', stderr: '' };
          if (args[0] === 'display-message' && args.includes(';')) return { stdout: `${['W', '@0', '2', '2', '', ''].join(SEP)}\nP${SEP}%0\n`, stderr: '' };
          if (args[0] === 'split-window') throw noSpaceErr();
          return { stdout: '', stderr: '' };
        }),
      };
      await expect(createTmuxApi(execUnrecoverable).splitPaneReturningId('%0', 'horizontal')).rejects.toThrow(/no space/);
      expect(callsUnrecoverable.some((a) => a[0] === 'select-layout' && a.includes('tiled'))).toBe(true);

      const callsMissing = [];
      const execMissing = {
        exec: vi.fn(async (_bin, args) => {
          callsMissing.push(args);
          if (args[0] === 'display-message') throw Object.assign(new Error("can't find pane: %99"), { stderr: "can't find pane: %99" });
          if (args[0] === 'split-window') throw Object.assign(new Error("can't find pane: %99"), { stderr: "can't find pane: %99" });
          return { stdout: '', stderr: '' };
        }),
      };
      await expect(createTmuxApi(execMissing).splitPaneReturningId('%99', 'horizontal')).rejects.toThrow(/can't find pane/);
      expect(callsMissing.some((a) => a[0] === 'select-layout')).toBe(false);
    });

    it('reuses space recovery for joinPane when target window has no space for new pane', async () => {
      let joinAttempts = 0;
      const calls = [];
      const executor = {
        exec: vi.fn(async (_bin, args) => {
          calls.push(args);
          if (args[0] === 'display-message' && args.includes(';')) {
            return { stdout: `${['W', '@5', '120', '40', '', ''].join(SEP)}\nP${SEP}%10\nP${SEP}%11\n`, stderr: '' };
          }
          if (args[0] === 'join-pane') {
            joinAttempts += 1;
            if (joinAttempts === 1) throw Object.assign(new Error('no space'), { stderr: 'no space for new pane' });
            return { stdout: '', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        }),
      };
      const api = createTmuxApi(executor);
      await api.joinPane('%20', '%10', { direction: 'horizontal', detached: true });
      expect(joinAttempts).toBe(2);
      expect(calls.some((a) => a[0] === 'select-layout' && a[1] === '-E' && a[2] === '-t' && a[3] === '%10')).toBe(true);
      expect(calls.filter((a) => a[0] === 'join-pane')).toEqual([
        ['join-pane', '-h', '-d', '-s', '%20', '-t', '%10'],
        ['join-pane', '-h', '-d', '-s', '%20', '-t', '%10'],
      ]);
    });
  });
});

describe('sessionTarget', () => {
  it('passes stable ids through untouched', () => {
    expect(sessionTarget('$12')).toBe('$12');
    expect(validateSessionId('$12')).toBe(true);
    expect(validateSessionId('@12')).toBe(false);
    expect(validateSessionId('12')).toBe(false);
  });

  it('rejects names that would not survive tmux validation', () => {
    expect(() => sessionTarget('a:b')).toThrow(/Invalid session name/);
    expect(() => sessionTarget('')).toThrow(/Invalid session name/);
  });
});
