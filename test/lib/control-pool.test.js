import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect } from 'vitest';
import { ControlPool } from '../../lib/terminal/control-pool.js';
import { tmuxLayoutChecksum } from '../../lib/terminal/tmux-layout.js';

class Control extends EventEmitter {
  constructor() { super(); this.commands = []; this.child = { pid: 999 }; }
  async command(text, { onResult } = {}) {
    this.commands.push(text);
    if (text.includes('#{history_size}')) return Buffer.from('99:100|$1|@2|%3|900|0');
    if (text.includes('#{client_pid}')) { const bytes = Buffer.from('99:100|$1|441'); onResult?.(bytes); return bytes; }
    const snapshot = Buffer.from(JSON.stringify({ version: 1, instanceId: '99:100', windowId: '@2', paneId: '%3', cols: 80, rows: 24, dataBase64: Buffer.from('\x1bcSCREEN').toString('base64') }));
    onResult?.(snapshot);
    return snapshot;
  }
  async transaction(commands) { this.commands.push(...commands); return [Buffer.from('99:100|$1|@2|%3|900|0'), Buffer.from('H397\nH398\nH399'), Buffer.from('99:100|$1|@2|%3|900|0')]; }
  dispose() { this.disposed = true; }
}
function fixture() {
  const controls = [];
  const tmux = { run: async argv => {
    if (argv[0] === 'list-panes') return '99:100|$1|@2|%3|80|24|1|0|80|25\n';
    if (argv[0] === 'display-message') return '1';
    if (argv[0] === 'list-clients') return '';
    throw new Error('unexpected command');
  } };
  const pool = new ControlPool({ tmux, workspace: { resolvePane: async () => ({ paneId: '%3', sessionId: '$1', windowId: '@2' }) }, createControl: () => { const item = new Control(); controls.push(item); return item; } });
  const target = { instanceId: '99:100', sessionId: '$1', windowId: '@2', paneId: '%3' };
  return { pool, controls, target, tmux };
}

describe('shared pane streams', () => {
  it('subscribes two views through one control process, fences snapshots before live bytes, and only unsubscribes on close', async () => {
    const { pool, controls, target } = fixture();
    const a = [], b = [];
    const first = await pool.subscribe(target, frame => a.push(frame));
    const second = await pool.subscribe(target, frame => b.push(frame));
    expect(controls).toHaveLength(1);
    controls[0].emit('output', '%3', Buffer.from('中'));
    expect(a.at(-1)).toMatchObject({ type: 'output', encoding: 'base64' });
    expect(Buffer.from(a.at(-1).data, 'base64').toString()).toBe('中');
    expect(b[0].type).toBe('ready');
    expect(b[1]).toMatchObject({ type: 'snapshot', seq: 0 });
    first.close();
    expect(controls[0].commands.some(command => /kill-|detach-client/.test(command))).toBe(false);
    expect(controls[0].disposed).not.toBe(true);
    second.close();
    pool.dispose();
    expect(controls[0].disposed).toBe(true);
  });

  it('suspends hidden views, resnapshots on visibility, and denies input from a view that does not own the lease', async () => {
    const { pool, controls, target } = fixture();
    const frames = [];
    const first = await pool.subscribe(target, frame => frames.push(frame));
    const second = await pool.subscribe(target, () => {});
    expect(await first.input('not focused')).toBe(false);
    await first.visibility(false);
    const count = frames.length;
    controls[0].emit('output', '%3', Buffer.from('hidden'));
    expect(frames).toHaveLength(count);
    await first.visibility(true);
    expect(frames.at(-1).type).toBe('snapshot');
    expect(await first.input('a')).toBe(true);
    expect(controls[0].commands.at(-1)).toBe('send-keys -H -t %3 61');
    second.close(); first.close(); pool.dispose();
  });

  it('fails every view closed if a native resnapshot cannot be decoded instead of silently crossing a broken fence', async () => {
    const { pool, controls, target } = fixture();
    const frames = []; let ended = false;
    await pool.subscribe(target, frame => frames.push(frame), { end: () => { ended = true; } });
    controls[0].command = async (command, { onResult } = {}) => { onResult?.(Buffer.from('unsupported')); };
    await expect(pool.subscribe(target, () => {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(ended).toBe(true);
    expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'UNSUPPORTED' });
    pool.dispose();
  });

  it('identifies owned clients by tmux peer pid rather than an MSYS wrapper native Windows pid', async () => {
    const { pool, target, tmux } = fixture();
    const run = tmux.run;
    tmux.run = async args => args[0] === 'list-clients' ? '$1|441\n' : run(args);
    const frames = [];
    const lease = await pool.subscribe(target, frame => frames.push(frame));
    expect(frames.find(frame => frame.type === 'ready').resizeAllowed).toBe(true);
    lease.close(); pool.dispose();
  });

  it('checks the actual control connection server lifetime when the server restarts between resolution and attach', async () => {
    const { pool, controls, target } = fixture();
    pool.createControl = () => {
      const control = new Control(); controls.push(control);
      const command = control.command.bind(control);
      control.command = async (text, options = {}) => {
        if (text.includes('#{client_pid}')) { const bytes = Buffer.from('100:200|$1|441'); options.onResult?.(bytes); return bytes; }
        return command(text, options);
      };
      return control;
    };
    await expect(pool.subscribe(target, () => {})).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' });
    expect(controls[0].disposed).toBe(true);
    expect(controls[0].commands.some(command => command.startsWith('capture-pane'))).toBe(false);
    pool.dispose();
  });

  it('preserves high-bit X10 mouse input bytes without converting them through UTF-8', async () => {
    const { pool, target, controls } = fixture();
    const lease = await pool.subscribe(target, () => {});
    await lease.input(Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0xff, 0x80]));
    expect(controls[0].commands.at(-1)).toBe('send-keys -H -t %3 1b 5b 4d 20 ff 80');
    lease.close(); pool.dispose();
  });

  it('rejects linked windows before opening a control lease', async () => {
    const { pool, controls, target, tmux } = fixture();
    const run = tmux.run;
    tmux.run = async args => args[0] === 'list-panes' ? '99:100|$1|@2|%3|80|24|1|1|80|25\n' : run(args);
    await expect(pool.subscribe(target, () => {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(controls).toHaveLength(0);
    pool.dispose();
  });

  it('reads a bounded plain-text history page through the verified control connection', async () => {
    const { pool, target, controls } = fixture();
    expect(await pool.history(target, { before: 400, limit: 3 })).toEqual({
      ...target, lines: ['H397', 'H398', 'H399'], total: 900, before: 400, nextBefore: 397,
    });
    expect(controls[0].commands).toContain('capture-pane -p -t %3 -S -503 -E -501');
    await expect(pool.history(target, { limit: 501 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    pool.dispose();
  });

  it('rejects a stale instance before opening a client or sending input', async () => {
    const { pool, controls, target } = fixture();
    await expect(pool.subscribe({ ...target, instanceId: '88:99' }, () => {})).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' });
    expect(controls).toHaveLength(0);
    pool.dispose();
  });

  it('hex encodes input, does not replay it, and gives the latest visible subscriber sole resize ownership', async () => {
    const { pool, controls, target } = fixture();
    const first = await pool.subscribe(target, () => {});
    const second = await pool.subscribe(target, () => {});
    await second.input('a\n;kill-server');
    expect(controls[0].commands.at(-1)).toBe('send-keys -H -t %3 61 0a 3b 6b 69 6c 6c 2d 73 65 72 76 65 72');
    const before = controls[0].commands.length;
    expect(await first.resize(100, 30)).toBe(false);
    expect(controls[0].commands).toHaveLength(before);
    expect(await second.resize(100, 30)).toBe(true);
    expect(controls[0].commands).toContain('resize-window -t @2 -x 100 -y 31');
    expect(controls[0].commands.at(-1)).toBe('capture-pane -Q -p -t %3');
    const afterResize = controls[0].commands.length;
    await second.resize(100, 30);
    expect(controls[0].commands).toHaveLength(afterResize); // unattainable grids cannot clear/redraw forever
    pool.dispose();
  });

  it('captures hidden panes with -J and re-emits pane-summary when contextPct changes', async () => {
    const SEP = '=:=';
    const layoutBody = '160x48,0,0{80x48,0,0,3,79x48,81,0,4}';
    const layout = `${tmuxLayoutChecksum(layoutBody)},${layoutBody}`;
    const listOutput = [
      ['P', '99:100', '$1', '@2', '0', '160', '48', '0', layout, '%3', '0', '0', '0', '80', '48', '1', 'zsh', 'left'].join(SEP),
      ['P', '99:100', '$1', '@2', '0', '160', '48', '0', layout, '%4', '1', '81', '0', '79', '48', '0', 'codex', 'right'].join(SEP),
      ['D', '%3', '/repo/a'].join(SEP),
      ['D', '%4', '/repo/b'].join(SEP),
    ].join('\n') + '\n';

    let hiddenScreen = 'Running tests\n28% context left';
    const controls = [];
    const pool = new ControlPool({
      tmux: {
        run: async argv => {
          if (argv[0] === 'list-panes') return listOutput;
          if (argv[0] === 'display-message') return '2|1|1';
          if (argv[0] === 'list-clients') return '$1|441\n';
          throw new Error(`unexpected: ${argv.join(' ')}`);
        },
      },
      workspace: { invalidate() {} },
      paneSummaryIntervalMs: 60_000,
      createControl: () => {
        const ctrl = new (class extends EventEmitter {
          constructor() { super(); this.commands = []; this.child = { pid: 991 }; }
          async command(text, { onResult } = {}) {
            this.commands.push(text);
            if (text.includes('#{client_pid}')) {
              const b = Buffer.from('99:100|$1|441');
              onResult?.(b);
              return b;
            }
            if (text.startsWith('capture-pane -p -J -t %4')) {
              return [Buffer.from(hiddenScreen)];
            }
            if (text.includes('capture-pane -Q -p -t ')) {
              const snap = Buffer.from(JSON.stringify({
                version: 1,
                instanceId: '99:100',
                windowId: '@2',
                paneId: '%3',
                cols: 80,
                rows: 48,
                dataBase64: Buffer.from('\x1bc').toString('base64'),
              }));
              onResult?.(snap);
              return snap;
            }
            return Buffer.alloc(0);
          }
          dispose() { this.disposed = true; }
        })();
        controls.push(ctrl);
        return ctrl;
      },
    });

    const frames = [];
    const lease = await pool.subscribeWindow(
      { instanceId: '99:100', sessionId: '$1', windowId: '@2', visiblePaneIds: ['%3'] },
      frame => frames.push(frame),
    );
    const entry = [...pool.entries.values()][0];
    const ws = entry.windowSources.get('@2');

    await pool._pollBackgroundPaneSummaries(entry, ws);
    expect(controls[0].commands).toContain('capture-pane -p -J -t %4 -S -25');
    const summaryFrames = () => frames.filter(f => f && f.type === 'pane-summary');
    expect(summaryFrames()).toHaveLength(1);
    expect(summaryFrames()[0].summaries['%4']).toMatchObject({
      text: 'Running tests',
      kindHint: 'output',
      url: null,
      contextPct: 72,
    });

    // Identical screen does not re-emit
    await pool._pollBackgroundPaneSummaries(entry, ws);
    expect(summaryFrames()).toHaveLength(1);

    // Changing only contextPct triggers a fresh pane-summary update
    hiddenScreen = 'Running tests\n20% context left';
    await pool._pollBackgroundPaneSummaries(entry, ws);
    expect(summaryFrames()).toHaveLength(2);
    expect(summaryFrames()[1].summaries['%4']).toMatchObject({
      text: 'Running tests',
      contextPct: 80,
    });

    // Squeezed background pane (<30 cols) suppresses broken wrapped text while preserving prior readable excerpt & contextPct
    ws.state.panes.find(p => p.id === '%4').width = 17;
    hiddenScreen = '  7.md 并完成\n  同步（synced\n  ）。\n─────────────────\n● READY [AUTO] ╱\nctx █▓······ 22.1';
    await pool._pollBackgroundPaneSummaries(entry, ws);
    // Signature unchanged (clean prior text + contextPct preserved), so no garbage update is emitted
    expect(summaryFrames()).toHaveLength(2);
    expect(ws.lastPaneSummaries.get('%4')).toMatchObject({
      text: 'Running tests',
      kindHint: 'output',
      contextPct: 80,
    });

    // A squeezed pane with NO prior readable summary stays empty (never emits '同步（synced')
    ws.lastPaneSummaries.delete('%4');
    for (const sub of ws.subscribers) sub.summarySent.delete('%4');
    await pool._pollBackgroundPaneSummaries(entry, ws);
    expect(summaryFrames()).toHaveLength(3);
    expect(summaryFrames()[2].summaries['%4']).toMatchObject({
      text: '',
      kindHint: 'empty',
      contextPct: null,
    });

    lease.close();
    pool.dispose();
  });

  it('persists readable pane summaries across ControlPool restarts, replays them on subscribe, and resets on tmux instance change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anymux-summary-persist-'));
    const summaryStorePath = join(dir, 'pane-summaries.json');
    const SEP = '=:=';
    const makePool = ({ instanceId = '99:100', pane4Width = 79, screen = 'Server listening on :3000\nReady' } = {}) => {
      const layoutBody = `160x48,0,0{80x48,0,0,3,${pane4Width}x48,81,0,4}`;
      const layout = `${tmuxLayoutChecksum(layoutBody)},${layoutBody}`;
      const listOutput = [
        ['P', instanceId, '$1', '@2', '0', '160', '48', '0', layout, '%3', '0', '0', '0', '80', '48', '1', 'zsh', 'left'].join(SEP),
        ['P', instanceId, '$1', '@2', '0', '160', '48', '0', layout, '%4', '1', '81', '0', String(pane4Width), '48', '0', 'node', 'right'].join(SEP),
        ['D', '%3', '/repo/a'].join(SEP),
        ['D', '%4', '/repo/b'].join(SEP),
      ].join('\n') + '\n';
      return new ControlPool({
        summaryStorePath,
        summaryPersistDebounceMs: 0,
        paneSummaryIntervalMs: 60_000,
        tmux: {
          run: async argv => {
            if (argv[0] === 'list-panes') return listOutput;
            if (argv[0] === 'display-message') return '2|1|1';
            if (argv[0] === 'list-clients') return '$1|441\n';
            throw new Error(`unexpected: ${argv.join(' ')}`);
          },
        },
        workspace: { invalidate() {} },
        createControl: () => new (class extends EventEmitter {
          constructor() { super(); this.child = { pid: 991 }; }
          async command(text, { onResult } = {}) {
            if (text.includes('#{client_pid}')) {
              const b = Buffer.from(`${instanceId}|$1|441`);
              onResult?.(b);
              return b;
            }
            if (text.startsWith('capture-pane -p -J -t %4')) return [Buffer.from(screen)];
            if (text.includes('capture-pane -Q -p -t ')) {
              const snap = Buffer.from(JSON.stringify({
                version: 1, instanceId, windowId: '@2', paneId: '%3',
                cols: 80, rows: 48, dataBase64: Buffer.from('\x1bc').toString('base64'),
              }));
              onResult?.(snap);
              return snap;
            }
            return Buffer.alloc(0);
          }
          dispose() {}
        })(),
      });
    };

    try {
      // First run: wide hidden pane produces a readable summary and flushes to disk on dispose
      const pool1 = makePool({ instanceId: '99:100', pane4Width: 79, screen: 'Listening on :3000\nCompiled ok' });
      const lease1 = await pool1.subscribeWindow(
        { instanceId: '99:100', sessionId: '$1', windowId: '@2', visiblePaneIds: ['%3'] },
        () => {},
      );
      const entry1 = [...pool1.entries.values()][0];
      await pool1._pollBackgroundPaneSummaries(entry1, entry1.windowSources.get('@2'));
      lease1.close();
      pool1.dispose();

      // Second run (same tmux instance, even though %4 is now squeezed to 17 cols):
      // immediately replays persisted summary on subscribe AND preserves it across squeezed polls
      const pool2 = makePool({ instanceId: '99:100', pane4Width: 17, screen: '● READ\n同步（synced' });
      const frames2 = [];
      const lease2 = await pool2.subscribeWindow(
        { instanceId: '99:100', sessionId: '$1', windowId: '@2', visiblePaneIds: ['%3'] },
        frame => frames2.push(frame),
      );
      const replayed = frames2.filter(f => f && f.type === 'pane-summary');
      expect(replayed).toHaveLength(1);
      expect(replayed[0].summaries['%4']).toMatchObject({
        text: 'Listening on :3000\nCompiled ok',
        kindHint: 'server',
        url: 'http://localhost:3000',
      });
      const entry2 = [...pool2.entries.values()][0];
      await pool2._pollBackgroundPaneSummaries(entry2, entry2.windowSources.get('@2'));
      expect(entry2.windowSources.get('@2').lastPaneSummaries.get('%4')).toMatchObject({
        text: 'Listening on :3000\nCompiled ok',
        url: 'http://localhost:3000',
      });
      lease2.close();
      pool2.dispose();

      // Third run (different tmux instanceId): stale summaries are discarded
      const pool3 = makePool({ instanceId: '101:200', pane4Width: 17, screen: '● READ' });
      const frames3 = [];
      const lease3 = await pool3.subscribeWindow(
        { instanceId: '101:200', sessionId: '$1', windowId: '@2', visiblePaneIds: ['%3'] },
        frame => frames3.push(frame),
      );
      expect(frames3.filter(f => f && f.type === 'pane-summary')).toHaveLength(0);
      lease3.close();
      pool3.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
