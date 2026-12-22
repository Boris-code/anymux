import { describe, it, expect } from 'vitest';
import {
  validateSessionName,
  validatePaneId,
  validateWindowIndex,
  validateWindowId,
  parseSessions,
  parseWindows,
  parsePanes,
  parsePaneCommands,
  parsePaneAddress,
  validatePaneLabel,
  setPaneLabel,
  commandName,
  windowName,
  PANE_BORDER_FORMAT,
} from '../../lib/tmux.js';

describe('process and window names on Windows', () => {
  // What MSYS2 tmux really reports for a native program, escaping included.
  const REPORTED = 'C:\\\\Users\\\\Administrator\\\\.local\\\\bin\\\\claude.exe';
  const SEP = '=:=';

  it('reduces a reported path to the program name', () => {
    expect(commandName(REPORTED)).toBe('claude');
    expect(commandName('C:\\Program Files\\Git\\bin\\bash.EXE')).toBe('bash');
    expect(commandName('/usr/bin/fish')).toBe('fish');
  });

  it('leaves plain command names alone', () => {
    for (const name of ['zsh', 'node', 'python3.12', 'vim']) expect(commandName(name)).toBe(name);
    expect(commandName('')).toBe('');
    expect(commandName(undefined)).toBe('');
  });

  it('simplifies a window auto-named after a path, never a name someone chose', () => {
    expect(windowName(REPORTED)).toBe('claude');
    for (const name of ['Anymux', '环境部署', 'a/b', 'build\\logs', 'http://x']) {
      expect(windowName(name)).toBe(name);
    }
  });

  it('applies to every parser that reads tmux', () => {
    expect(parsePanes(['%1', '0', '0', '80', '24', '1', REPORTED, '0', ''].join(SEP))[0].command).toBe('claude');
    expect(parsePaneCommands(['1', '%1', REPORTED, '/c/work', '42'].join(SEP))[0].command).toBe('claude');
    expect(parseWindows(['@1', '1', REPORTED, '1', '80', '24', '0', '0'].join(SEP))[0].name).toBe('claude');
    expect(parseWindows(['@1', '1', 'Anymux', '1', '80', '24', '0', '0'].join(SEP))[0].name).toBe('Anymux');
  });

  it('draws the same reduced name on tmux pane borders', () => {
    expect(PANE_BORDER_FORMAT).toContain('#{s|\\.exe$||:#{s|^.*[\\\\/]||:pane_current_command}}');
  });
});

describe('validateSessionName', () => {
  it('accepts valid ASCII names', () => {
    expect(validateSessionName('my-session')).toBe(true);
    expect(validateSessionName('a_b-c')).toBe(true);
    expect(validateSessionName('session1')).toBe(true);
    expect(validateSessionName('My Session')).toBe(true);
  });

  it('accepts valid Unicode names', () => {
    expect(validateSessionName('中文会话')).toBe(true);
    expect(validateSessionName('会话_test-1')).toBe(true);
  });

  it('rejects command injection attempts', () => {
    expect(validateSessionName('; rm -rf')).toBe(false);
    expect(validateSessionName('$(cmd)')).toBe(false);
    expect(validateSessionName('`whoami`')).toBe(false);
    expect(validateSessionName('a|b')).toBe(false);
    expect(validateSessionName('a&b')).toBe(false);
    expect(validateSessionName('a>b')).toBe(false);
  });

  it('rejects empty or whitespace-only names', () => {
    expect(validateSessionName('')).toBe(false);
    expect(validateSessionName('   ')).toBe(false);
  });

  it('rejects non-string inputs', () => {
    expect(validateSessionName(null)).toBe(false);
    expect(validateSessionName(undefined)).toBe(false);
    expect(validateSessionName(123)).toBe(false);
  });
});

describe('validatePaneId', () => {
  it('accepts valid pane IDs', () => {
    expect(validatePaneId('%0')).toBe(true);
    expect(validatePaneId('%123')).toBe(true);
    expect(validatePaneId('%9999')).toBe(true);
  });

  it('rejects invalid pane IDs', () => {
    expect(validatePaneId('0')).toBe(false);
    expect(validatePaneId('abc')).toBe(false);
    expect(validatePaneId('%')).toBe(false);
    expect(validatePaneId('%abc')).toBe(false);
    expect(validatePaneId('')).toBe(false);
    expect(validatePaneId(null)).toBe(false);
  });
});

describe('validatePaneLabel', () => {
  it('accepts normal short labels (incl. Unicode) and empty', () => {
    expect(validatePaneLabel('build')).toBe(true);
    expect(validatePaneLabel('构建服务')).toBe(true);
    expect(validatePaneLabel('')).toBe(true);
  });
  it('rejects control chars, newlines and the field separator', () => {
    expect(validatePaneLabel('a\x1fb')).toBe(false);
    expect(validatePaneLabel('a\nb')).toBe(false);
    expect(validatePaneLabel('a\x00b')).toBe(false);
    expect(validatePaneLabel('a=:=b')).toBe(false);
  });
  it('rejects over-long and non-string', () => {
    expect(validatePaneLabel('x'.repeat(33))).toBe(false);
    expect(validatePaneLabel(123)).toBe(false);
    expect(validatePaneLabel(null)).toBe(false);
  });
});

describe('setPaneLabel', () => {
  it('rejects invalid pane id', async () => {
    await expect(setPaneLabel('bad', 'x')).rejects.toThrow(/Invalid pane ID/);
  });
  it('rejects invalid label', async () => {
    await expect(setPaneLabel('%0', 'x'.repeat(40))).rejects.toThrow(/Invalid pane label/);
  });
});

describe('validateWindowIndex', () => {
  it('accepts valid window indices', () => {
    expect(validateWindowIndex('0')).toBe(true);
    expect(validateWindowIndex('1')).toBe(true);
    expect(validateWindowIndex('99')).toBe(true);
  });

  it('rejects invalid window indices', () => {
    expect(validateWindowIndex('-1')).toBe(false);
    expect(validateWindowIndex('abc')).toBe(false);
    expect(validateWindowIndex('')).toBe(false);
    expect(validateWindowIndex('1.5')).toBe(false);
    expect(validateWindowIndex(null)).toBe(false);
  });
});

describe('validateWindowId', () => {
  it('accepts valid window IDs', () => {
    expect(validateWindowId('@0')).toBe(true);
    expect(validateWindowId('@1')).toBe(true);
    expect(validateWindowId('@123')).toBe(true);
  });

  it('rejects invalid forms', () => {
    expect(validateWindowId('0')).toBe(false);
    expect(validateWindowId('%0')).toBe(false);
    expect(validateWindowId('@')).toBe(false);
    expect(validateWindowId('@abc')).toBe(false);
    expect(validateWindowId('@1@2')).toBe(false);
    expect(validateWindowId('')).toBe(false);
    expect(validateWindowId(null)).toBe(false);
    expect(validateWindowId(undefined)).toBe(false);
  });
});

describe('parseSessions', () => {
  const SEP = '=:=';

  it('parses 5 separated fields including the stable session id', () => {
    const output = [
      ['$0', 'main', '3', '1', '2025-03-20T10:00:00'].join(SEP),
      ['$4', 'dev', '1', '0', '2025-03-20T11:00:00'].join(SEP),
    ].join('\n');

    expect(parseSessions(output)).toEqual([
      { id: '$0', name: 'main', windows: 3, attached: true, lastActivity: '2025-03-20T10:00:00' },
      { id: '$4', name: 'dev', windows: 1, attached: false, lastActivity: '2025-03-20T11:00:00' },
    ]);
  });

  it('keeps the id and counters exact when the name contains the separator', () => {
    const line = ['$7', `a${SEP}b`, '2', '1', '2025-03-20T10:00:00'].join(SEP);
    expect(parseSessions(line)).toEqual([
      { id: '$7', name: `a${SEP}b`, windows: 2, attached: true, lastActivity: '2025-03-20T10:00:00' },
    ]);
  });

  it('still parses legacy pipe-delimited output with a null id', () => {
    const output = [
      'main|3|1|2025-03-20T10:00:00',
      'dev|1|0|2025-03-20T11:00:00',
    ].join('\n');

    expect(parseSessions(output)).toEqual([
      { id: null, name: 'main', windows: 3, attached: true, lastActivity: '2025-03-20T10:00:00' },
      { id: null, name: 'dev', windows: 1, attached: false, lastActivity: '2025-03-20T11:00:00' },
    ]);
  });

  it('returns empty array for empty input', () => {
    expect(parseSessions('')).toEqual([]);
  });

  it('parses optional internal= flag and recognizes _anymux-internal without breaking legacy shapes', () => {
    const output = [
      ['$0', 'main', '2', '1', '1700000000', 'internal='].join(SEP),
      ['$9', '_anymux-internal', '1', '0', '1700000010', 'internal=1'].join(SEP),
      ['$10', 'custom-internal', '1', '0', '1700000020', 'internal=1'].join(SEP),
    ].join('\n');

    expect(parseSessions(output)).toEqual([
      { id: '$0', name: 'main', windows: 2, attached: true, lastActivity: '1700000000' },
      { id: '$9', name: '_anymux-internal', windows: 1, attached: false, lastActivity: '1700000010', internal: true },
      { id: '$10', name: 'custom-internal', windows: 1, attached: false, lastActivity: '1700000020', internal: true },
    ]);

    const legacyInternal = ['$8', '_anymux-internal', '1', '0', '1700000000'].join(SEP);
    expect(parseSessions(legacyInternal)).toEqual([
      { id: '$8', name: '_anymux-internal', windows: 1, attached: false, lastActivity: '1700000000', internal: true },
    ]);
  });
});

describe('parseWindows', () => {
  const SEP = '=:=';

  it('parses 8 fields including id and activity', () => {
    const line = ['@5', '0', 'main', '1', '80', '24', '0', '1700000000'].join(SEP);
    expect(parseWindows(line)).toEqual([
      { id: '@5', index: 0, name: 'main', active: true, width: 80, height: 24, bell: false, activity: 1700000000 },
    ]);
  });

  it('parses multiple lines', () => {
    const out = [
      ['@1', '0', 'shell', '1', '80', '24', '0', '1700000000'].join(SEP),
      ['@2', '1', 'vim', '0', '80', '24', '1', '1700000100'].join(SEP),
    ].join('\n');
    const parsed = parseWindows(out);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].id).toBe('@1');
    expect(parsed[1].bell).toBe(true);
    expect(parsed[1].activity).toBe(1700000100);
  });

  it('keeps ids and numbers exact when the name contains the separator', () => {
    const line = ['@5', '1', `plan${SEP}b`, '1', '120', '40', '0', '1700000000'].join(SEP);
    expect(parseWindows(line)).toEqual([
      { id: '@5', index: 1, name: `plan${SEP}b`, active: true, width: 120, height: 40, bell: false, activity: 1700000000 },
    ]);
  });

  it('handles names containing pipe character', () => {
    const line = ['@9', '3', 'docs|notes', '0', '80', '24', '0', '0'].join(SEP);
    const parsed = parseWindows(line);
    expect(parsed[0].name).toBe('docs|notes');
  });

  it('parses 10-field windows carrying zoomed flag and layout without breaking legacy 8-field callers', () => {
    const line = ['@5', '0', 'main', '1', '160', '48', '0', '1700000000', '1', 'bb62,160x48,0,0,5'].join(SEP);
    expect(parseWindows(line)).toEqual([
      { id: '@5', index: 0, name: 'main', active: true, width: 160, height: 48, bell: false, activity: 1700000000, zoomed: true, layout: 'bb62,160x48,0,0,5' },
    ]);
  });

  it('returns empty array on empty input', () => {
    expect(parseWindows('')).toEqual([]);
    expect(parseWindows('   ')).toEqual([]);
  });
});

describe('parsePanes', () => {
  const SEP = '=:=';

  it('preserves the real pane index independently of the internal id', () => {
    const line = ['%600', '0', '0', '80', '24', '1', 'codex', '3', '任务'].join(SEP);
    expect(parsePanes(line)[0]).toMatchObject({ id: '%600', index: 3, command: 'codex', label: '任务' });
  });

  it('parses pane lines with the field separator and @pane_label', () => {
    const line = ['%0', '0', '0', '80', '24', '1', 'zsh', '0', '构建服务'].join(SEP);
    expect(parsePanes(line)).toEqual([
      { id: '%0', index: 0, x: 0, y: 0, width: 80, height: 24, active: true, command: 'zsh', label: '构建服务' },
    ]);
  });

  it('defaults label to empty string when @pane_label unset', () => {
    const line = ['%1', '0', '0', '80', '24', '0', 'vim', '1', ''].join(SEP);
    expect(parsePanes(line)[0].label).toBe('');
  });

  it('lets the command absorb a separator while id, geometry and label stay exact', () => {
    const line = ['%2', '3', '4', '80', '24', '1', `fi${SEP}sh`, '2', '主窗格'].join(SEP);
    expect(parsePanes(line)).toEqual([
      { id: '%2', index: 2, x: 3, y: 4, width: 80, height: 24, active: true, command: `fi${SEP}sh`, label: '主窗格' },
    ]);
  });

  it('parses trailing pid=#{pane_pid} while staying compatible with legacy 9-field lines', () => {
    const line = ['%3', '0', '0', '80', '24', '1', `fi${SEP}sh`, '1', '主窗格', 'pid=4242'].join(SEP);
    expect(parsePanes(line)).toEqual([
      { id: '%3', index: 1, x: 0, y: 0, width: 80, height: 24, active: true, command: `fi${SEP}sh`, label: '主窗格', pid: 4242 },
    ]);
    const emptyPid = ['%4', '0', '0', '80', '24', '0', 'bash', '2', '', 'pid='].join(SEP);
    expect(parsePanes(emptyPid)[0].pid).toBeNull();
  });

  it('returns empty array on empty input', () => {
    expect(parsePanes('')).toEqual([]);
  });
});

describe('parsePaneCommands', () => {
  const SEP = '=:=';

  it('parses pane command lines', () => {
    const line = ['0', '%1', 'vim', '/home/u', '1234'].join(SEP);
    expect(parsePaneCommands(line)).toEqual([
      { windowIndex: 0, paneId: '%1', command: 'vim', path: '/home/u', pid: 1234 },
    ]);
  });

  it('handles missing path and pid', () => {
    const line = ['0', '%1', 'zsh', '', ''].join(SEP);
    const parsed = parsePaneCommands(line);
    expect(parsed[0].path).toBe('');
    expect(parsed[0].pid).toBe(0);
  });

  it('lets the path absorb a separator while ids and pid stay exact', () => {
    const line = ['2', '%9', 'codex', `/tmp/a${SEP}b`, '4321'].join(SEP);
    expect(parsePaneCommands(line)).toEqual([
      { windowIndex: 2, paneId: '%9', command: 'codex', path: `/tmp/a${SEP}b`, pid: 4321 },
    ]);
  });

  it('merges title (T) and custom @pane_label (L) lines onto matching panes', () => {
    const out = [
      ['C', '0', '%3', 'agy', '/work', '700'].join(SEP),
      ['T', '%3', 'agy ~/work'].join(SEP),
      ['L', '%3', '自更新'].join(SEP),
      ['L', '%4', ''].join(SEP),
    ].join('\n');
    expect(parsePaneCommands(out)).toEqual([
      { windowIndex: 0, paneId: '%3', command: 'agy', path: '/work', pid: 700, title: 'agy ~/work', label: '自更新' },
    ]);
  });
});

describe('parsePaneAddress', () => {
  it('parses one stable pane address and falls back to the session name', () => {
    expect(parsePaneAddress(['%12', '$1', 'DataAnt', '@5', '2'].join('=:='))).toEqual({
      paneId: '%12', sessionId: '$1', sessionName: 'DataAnt', windowId: '@5', windowIndex: 2,
    });
    expect(parsePaneAddress(['%12', '', 'legacy', '@5', '2'].join('=:=')).sessionId).toBe('legacy');
    expect(parsePaneAddress('')).toBeNull();
  });
});

describe('by-id tmux helpers', () => {
  it('rejects bad windowId for renameWindowById', async () => {
    const { renameWindowById } = await import('../../lib/tmux.js');
    await expect(renameWindowById('bad', 'name')).rejects.toThrow(/Invalid window ID/);
  });

  it('rejects bad windowId for killWindowById', async () => {
    const { killWindowById } = await import('../../lib/tmux.js');
    await expect(killWindowById('bad')).rejects.toThrow(/Invalid window ID/);
  });

  it('rejects bad windowId or sessionName for moveWindowById', async () => {
    const { moveWindowById } = await import('../../lib/tmux.js');
    await expect(moveWindowById('bad', 'dst')).rejects.toThrow(/Invalid window ID/);
    await expect(moveWindowById('@1', '; rm')).rejects.toThrow(/Invalid session name/);
  });

  it('rejects invalid windowName for renameWindowById', async () => {
    const { renameWindowById } = await import('../../lib/tmux.js');
    await expect(renameWindowById('@1', 'bad:name')).rejects.toThrow(/Invalid window name/);
  });

  it('batches server state via snapshotServerState into a single tmux invocation', async () => {
    const { createTmuxApi } = await import('../../lib/tmux.js');
    const SEP = '=:=';
    const calls = [];
    const api = createTmuxApi({
      exec: async (_cmd, args) => {
        calls.push(args);
        const stdout = [
          ['I', '4242:1700000000'].join(SEP),
          ['S', '$1', 'main', '1', '1', '1700000000'].join(SEP),
          ['W', '$1', '@1', '0', 'work', '1', '120', '40', '0', '1700000001', '0', 'abcd,120x40,0,0,1'].join(SEP),
          ['C', '$1', '0', '%1', 'zsh', '/repo', '1234'].join(SEP),
          ['T', '%1', 'Title'].join(SEP),
        ].join('\n');
        return { stdout, stderr: '' };
      },
    });
    const snap = await api.snapshotServerState();
    expect(calls).toHaveLength(1);
    expect(snap.serverInstance).toBe('4242:1700000000');
    expect(snap.sessions).toEqual([
      { id: '$1', name: 'main', windows: 1, attached: true, lastActivity: '1700000000' },
    ]);
    expect(snap.windowsBySession.get('$1')).toEqual([
      { id: '@1', index: 0, name: 'work', active: true, width: 120, height: 40, bell: false, activity: 1700000001, zoomed: false, layout: 'abcd,120x40,0,0,1' },
    ]);
    expect(snap.paneCommandsBySession.get('$1')).toEqual([
      { windowIndex: 0, paneId: '%1', command: 'zsh', path: '/repo', pid: 1234, title: 'Title' },
    ]);
  });

  it('batches capturePaneTails into one tmux call and falls back per pane on partial error', async () => {
    const { createTmuxApi } = await import('../../lib/tmux.js');
    const calls = [];
    const api = createTmuxApi({
      exec: async (_cmd, args) => {
        calls.push(args);
        if (args.length > 5) {
          return {
            stdout: [
              '===ANYMUX_PANE_TAIL:%0===',
              'older line',
              'esc to cancel   ',
              '',
              '===ANYMUX_PANE_TAIL:%2===',
              'line 1',
              '? for shortcuts',
            ].join('\n'),
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      },
    });
    const tails = await api.capturePaneTails(['%0', '%2', 'bad-id', '%0'], { lines: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('===ANYMUX_PANE_TAIL:#{pane_id}===');
    expect(tails.get('%0')).toBe('esc to cancel');
    expect(tails.get('%2')).toBe('? for shortcuts');
    expect(tails.has('bad-id')).toBe(false);

    const apiFallback = createTmuxApi({
      exec: async (_cmd, args) => {
        if (args.length > 5) throw new Error("can't find pane: %9");
        if (args.includes('%2')) return { stdout: 'live line\n', stderr: '' };
        throw new Error("can't find pane");
      },
    });
    const recovered = await apiFallback.capturePaneTails(['%9', '%2']);
    expect(recovered.get('%2')).toBe('live line');
    expect(recovered.has('%9')).toBe(false);
  });

  it('sends Enter key and joins panes with validated arguments', async () => {
    const { createTmuxApi } = await import('../../lib/tmux.js');
    const calls = [];
    const api = createTmuxApi({
      exec: async (_cmd, args) => {
        calls.push(args);
        return { stdout: '', stderr: '' };
      },
    });

    await api.sendEnter('%12');
    expect(calls.at(-1).slice(-4)).toEqual(['send-keys', '-t', '%12', 'Enter']);
    await expect(api.sendEnter('bad')).rejects.toThrow(/Invalid pane ID/);

    await api.joinPane('%20', '%10', { direction: 'vertical', before: true, detached: true, size: '35%' });
    expect(calls.at(-1).slice(-9)).toEqual(['join-pane', '-v', '-d', '-b', '-l', '35%', '-s', '%20', '-t', '%10'].slice(-9));
    expect(calls.at(-1)).toContain('join-pane');
    expect(calls.at(-1)).toContain('-v');
    expect(calls.at(-1)).toContain('-b');
    expect(calls.at(-1)).toContain('35%');
    await expect(api.joinPane('%10', '%10')).rejects.toThrow(/cannot be the same/i);
    await expect(api.joinPane('%20', '%10', { size: ';rm -rf' })).rejects.toThrow(/Invalid pane join size/i);

    await api.breakPane('%21', { targetSession: '$9', windowName: 'team-run_1' });
    expect(calls.at(-1)).toEqual([
      'break-pane', '-d', '-P', '-F', '#{window_id}=:=#{pane_id}', '-s', '%21', '-t', '$9:', '-n', 'team-run_1',
    ]);
  });

  it('lists all live window IDs in a single list-windows -a call and returns empty set when no server runs', async () => {
    const { createTmuxApi } = await import('../../lib/tmux.js');
    const calls = [];
    const api = createTmuxApi({
      exec: async (_cmd, args) => {
        calls.push(args);
        return { stdout: '@1\n@2\n@5\n', stderr: '' };
      },
    });

    const ids = await api.listAllWindowIds();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(['list-windows', '-a', '-F', '#{window_id}']);
    expect([...ids]).toEqual(['@1', '@2', '@5']);

    const emptyApi = createTmuxApi({
      exec: async () => {
        const err = new Error('no server');
        err.stderr = 'no server running on /tmp/tmux-1000/default\n';
        throw err;
      },
    });
    expect([...(await emptyApi.listAllWindowIds())]).toEqual([]);
  });
});

describe('pane_tty parsing', () => {
  const SEP = '=:=';

  it('attaches tty from Y=:= lines onto matching panes and leaves legacy lines untouched', () => {
    const out = [
      ['C', '0', '%1', 'zsh', `/work/a${SEP}b`, '100'].join(SEP),
      ['T', '%1', 'zsh ~/work'].join(SEP),
      ['L', '%1', '主终端'].join(SEP),
      ['Y', '%1', '/dev/ttys012'].join(SEP),
      ['0', '%2', 'vim', '/tmp', '200'].join(SEP),
      ['Y', '%2', ''].join(SEP),
    ].join('\n');

    const parsed = parsePaneCommands(out);
    expect(parsed).toEqual([
      {
        windowIndex: 0,
        paneId: '%1',
        command: 'zsh',
        path: `/work/a${SEP}b`,
        pid: 100,
        title: 'zsh ~/work',
        label: '主终端',
        tty: '/dev/ttys012',
      },
      {
        windowIndex: 0,
        paneId: '%2',
        command: 'vim',
        path: '/tmp',
        pid: 200,
      },
    ]);
    expect('tty' in parsed[1]).toBe(false);
  });

  it('includes #{pane_tty} in snapshotServerState and populates pane tty', async () => {
    const { createTmuxApi } = await import('../../lib/tmux.js');
    const calls = [];
    const api = createTmuxApi({
      exec: async (_cmd, args) => {
        calls.push(args);
        const stdout = [
          ['I', '4242:1700000000'].join(SEP),
          ['S', '$1', 'main', '1', '1', '1700000000'].join(SEP),
          ['W', '$1', '@1', '0', 'work', '1', '120', '40', '0', '1700000001', '0', 'abcd,120x40,0,0,1'].join(SEP),
          ['C', '$1', '0', '%1', 'zsh', '/repo', '1234'].join(SEP),
          ['Y', '%1', '/dev/pts/3'].join(SEP),
        ].join('\n');
        return { stdout, stderr: '' };
      },
    });

    const snap = await api.snapshotServerState();
    expect(calls).toHaveLength(1);
    const formatArg = calls[0].find((arg) => typeof arg === 'string' && arg.startsWith(`C${SEP}`));
    expect(formatArg).toContain('#{pane_tty}');
    expect(snap.paneCommandsBySession.get('$1')[0].tty).toBe('/dev/pts/3');
  });

  it('includes #{pane_tty} in listPaneCommands and populates pane tty', async () => {
    const { createTmuxApi } = await import('../../lib/tmux.js');
    const calls = [];
    const api = createTmuxApi({
      exec: async (_cmd, args) => {
        calls.push(args);
        const stdout = [
          ['C', '0', '%5', 'node', '/repo', '5555'].join(SEP),
          ['Y', '%5', '/dev/ttys009'].join(SEP),
        ].join('\n');
        return { stdout, stderr: '' };
      },
    });

    const panes = await api.listPaneCommands('$1');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`Y${SEP}#{pane_id}${SEP}#{pane_tty}`);
    expect(panes).toEqual([
      { windowIndex: 0, paneId: '%5', command: 'node', path: '/repo', pid: 5555, tty: '/dev/ttys009' },
    ]);
  });
});
