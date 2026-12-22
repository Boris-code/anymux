import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import { ControlPool } from '../../lib/terminal/control-pool.js';
import { tmuxLayoutChecksum } from '../../lib/terminal/tmux-layout.js';
import { compactNativeSnapshot, decodeBinaryFrame } from '../../lib/terminal/window-protocol.js';

const SEP = '=:=';
const withChecksum = body => `${tmuxLayoutChecksum(body)},${body}`;

function makeWindowListOutput({ cols = 160, rows = 48, zoomed = false, activePaneId = '%3', panes = null, layoutBody = null } = {}) {
  const defaultBody = panes ? undefined : `${cols}x${rows},0,0{80x${rows},0,0,3,79x${rows},81,0,4}`;
  const defaultPanes = [
    { id: '%3', index: 0, x: 0, y: 0, width: 80, height: rows, command: 'zsh', label: 'left', cwd: '/repo/a' },
    { id: '%4', index: 1, x: 81, y: 0, width: 79, height: rows, command: 'claude', label: 'right', cwd: `/repo/with${SEP}sep` },
  ];
  const actualPanes = panes || defaultPanes;
  const body = layoutBody || defaultBody || (actualPanes.length === 1
    ? `${cols}x${rows},0,0,${actualPanes[0].id.slice(1)}`
    : `${cols}x${rows},0,0{${actualPanes.map(p => `${p.width}x${p.height},${p.x},${p.y},${p.id.slice(1)}`).join(',')}}`);
  const layout = withChecksum(body);
  const pLines = actualPanes.map(p => [
    'P', '99:100', '$1', '@2', '0', String(cols), String(rows), zoomed ? '1' : '0', layout,
    p.id, String(p.index), String(p.x), String(p.y), String(p.width), String(p.height),
    p.id === activePaneId ? '1' : '0', p.command, p.label,
  ].join(SEP));
  const dLines = actualPanes.map(p => ['D', p.id, p.cwd || ''].join(SEP));
  return [...pLines, ...dLines].join('\n') + '\n';
}

class FakeControl extends EventEmitter {
  constructor({ onSnapshot, dimsForPane, sessionId = '$1', windowIdForSession = () => '@2' } = {}) {
    super();
    this.commands = [];
    this.child = { pid: 999 };
    this.onSnapshot = onSnapshot;
    this.dimsForPane = dimsForPane;
    this.sessionId = sessionId;
    this.windowIdForSession = windowIdForSession;
  }
  async command(text, { onResult, blocks = 1, collect = false } = {}) {
    this.commands.push(text);
    if (text.includes('#{client_pid}')) {
      const bytes = Buffer.from(`99:100|${this.sessionId}|441`);
      onResult?.(bytes);
      return bytes;
    }
    if (text.startsWith('refresh-client -f ')) return Buffer.alloc(0);
    if (text.includes('capture-pane -Q -p -t ')) {
      const m = /capture-pane -Q -p -t (%\d+)/.exec(text);
      const paneId = m[1];
      this.onSnapshot?.(paneId, text);
      const dims = this.dimsForPane?.(paneId) || { cols: paneId === '%4' ? 79 : 80, rows: 48 };
      const snap = Buffer.from(JSON.stringify({
        version: 1,
        instanceId: '99:100',
        windowId: this.windowIdForSession(this.sessionId),
        paneId,
        cols: dims.cols,
        rows: dims.rows,
        historyLines: 10,
        historyTotal: 100,
        dataBase64: Buffer.from(`\x1bcSNAP-${paneId}`).toString('base64'),
      }));
      const value = collect ? [Buffer.alloc(0), snap].slice(0, blocks) : snap;
      onResult?.(value);
      return value;
    }
    return Buffer.alloc(0);
  }
  dispose() { this.disposed = true; }
}

function makeFixture({ clients = '', ownedPids = [], paneSummaryIntervalMs, backgroundMuteDelayMs, idleMs, maxSessions, windowIdForSession, dedicatedInputChannel } = {}) {
  const controls = [];
  let windowSpec = { cols: 160, rows: 48, zoomed: false, activePaneId: '%3' };
  let clientsOutput = clients;
  const dimsForPane = paneId => {
    const found = (windowSpec.panes || [{ id: '%3', width: 80, height: 48 }, { id: '%4', width: 79, height: 48 }]).find(p => p.id === paneId);
    return found ? { cols: found.width, rows: found.height } : { cols: 80, rows: 48 };
  };
  const tmux = {
    run: async argv => {
      if (argv[0] === 'list-panes') return makeWindowListOutput(windowSpec);
      if (argv[0] === 'display-message') return '1';
      if (argv[0] === 'list-clients') return clientsOutput;
      throw new Error(`unexpected command: ${argv.join(' ')}`);
    },
  };
  const invalidate = () => { tmux.invalidations = (tmux.invalidations || 0) + 1; };
  const pool = new ControlPool({
    tmux,
    workspace: { invalidate },
    getOwnedClientPids: () => ownedPids,
    dedicatedInputChannel,
    outputBatchMs: 0,
    paneSummaryIntervalMs,
    ...(backgroundMuteDelayMs !== undefined ? { backgroundMuteDelayMs } : {}),
    ...(idleMs !== undefined ? { idleMs } : {}),
    ...(maxSessions !== undefined ? { maxSessions } : {}),
    createControl: (opts = {}) => {
      const ctrl = new FakeControl({ dimsForPane, sessionId: opts.sessionId || '$1', windowIdForSession });
      controls.push(ctrl);
      return ctrl;
    },
  });
  const target = { instanceId: '99:100', sessionId: '$1', windowId: '@2' };
  return {
    pool,
    controls,
    target,
    tmux,
    setWindowSpec: next => { windowSpec = { ...windowSpec, ...next }; },
    setClients: next => { clientsOutput = next; },
  };
}

describe('ControlPool multi-pane window-stream', () => {
  it('delivers binary 0x02 snapshots, sequential binary 0x01 outputs, layout tree, and chunks >4KiB inputs', async () => {
    const { pool, controls, target } = makeFixture();
    const received = [];
    const lease = await pool.subscribeWindow(target, frame => received.push(Buffer.isBuffer(frame) ? decodeBinaryFrame(frame) : frame));

    expect(controls[0].commands).toContain('refresh-client -f pause-after=5');
    expect(received[0]).toMatchObject({ type: 'ready', sizeLease: 'owner', inputAllowed: true, resizeSplits: true, windowCols: 160, windowRows: 48 });
    expect(received[1]).toMatchObject({ type: 'layout', windowId: '@2', activePaneId: '%3' });
    expect(received[1].tree.type).toBe('split');
    expect(received[1].panes[1].cwd).toBe(`/repo/with${SEP}sep`);

    const snaps = received.filter(f => f.kind === 'snapshot');
    expect(snaps.map(s => [s.paneId, s.seq, s.data.toString()])).toEqual([
      ['%3', 0, '\x1bcSNAP-%3'],
      ['%4', 0, '\x1bcSNAP-%4'],
    ]);

    controls[0].emit('output', '%4', Buffer.from('live-a'));
    controls[0].emit('output', '%4', Buffer.from('live-b'));
    const outs = received.filter(f => f.kind === 'output');
    expect(outs.map(o => [o.paneId, o.seq, o.data.toString()])).toEqual([
      ['%4', 1, 'live-a'],
      ['%4', 2, 'live-b'],
    ]);

    // Large input (>4 KiB) splits into chunks cleanly
    const big = 'A'.repeat(5000);
    await lease.input('%4', big);
    const sendCmds = controls[0].commands.filter(c => c.startsWith('send-keys -H -t %4 '));
    expect(sendCmds).toHaveLength(2);
    expect(sendCmds[0].slice('send-keys -H -t %4 '.length).split(' ')).toHaveLength(4096);
    expect(sendCmds[1].slice('send-keys -H -t %4 '.length).split(' ')).toHaveLength(904);

    lease.close();
    pool.dispose();
  });

  it('enforces sizeLease follow-foreign, takeover, instant %client-session-changed revocation, and ignores owned native client PIDs', async () => {
    const { pool, controls, target, setClients } = makeFixture({
      clients: '$1|441\n$1|888\n$1|777\n',
      ownedPids: ['888'], // native-window client owned by this panel
    });
    const frames = [];
    const lease = await pool.subscribeWindow(target, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));

    expect(frames[0]).toMatchObject({ sizeLease: 'follow-foreign', inputAllowed: true, foreignClient: true });
    // input still works while follow-foreign!
    expect(await lease.input('%3', 'x')).toBe(true);
    // resize blocked while follow-foreign
    expect(await lease.resizeWindow(120, 40)).toBe(false);

    // Explicit takeover grants owner
    expect(await lease.takeover()).toBe(true);
    expect(frames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', foreignClient: true });
    expect(await lease.resizeWindow(120, 40)).toBe(true);
    expect(controls[0].commands.some(c => c.includes('resize-window -t @2 -x 120 -y 40'))).toBe(true);

    // A NEW unknown foreign PID connects -> %client-session-changed revokes takeover immediately
    setClients('$1|441\n$1|888\n$1|777\n$1|999\n');
    controls[0].emit('notification', '%client-session-changed $9 $1 work');
    await new Promise(r => setTimeout(r, 10));
    expect(frames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'follow-foreign', foreignClient: true });

    lease.close();
    pool.dispose();
  });

  it('emits layout without redundant resnapshot on synced %layout-change resize, scopes notifications, and recovers cleanly on %pause', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    const frames = [];
    const lease = await pool.subscribeWindow(target, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    const initialSnaps = frames.filter(f => f.kind === 'snapshot').length;

    await lease.selectPane('%4');
    expect(controls[0].commands).toContain('select-pane -t %4');
    expect(frames.filter(f => f.kind === 'snapshot')).toHaveLength(initialSnaps);
    expect(frames.filter(f => f.type === 'layout').at(-1).activePaneId).toBe('%4');

    // Synced pane resize emits layout update immediately without blocking behind capture-pane -Q!
    setWindowSpec({
      panes: [
        { id: '%3', index: 0, x: 0, y: 0, width: 90, height: 48, command: 'zsh', label: 'left', cwd: '/repo/a' },
        { id: '%4', index: 1, x: 91, y: 0, width: 79, height: 48, command: 'claude', label: 'right', cwd: '/repo/b' },
      ],
    });
    const snapsBeforeLayout = frames.filter(f => f.kind === 'snapshot').length;
    controls[0].emit('notification', '%layout-change @2 ...');
    await new Promise(r => setTimeout(r, 20));
    expect(frames.filter(f => f.kind === 'snapshot')).toHaveLength(snapsBeforeLayout);
    expect(frames.filter(f => f.type === 'layout').at(-1).panes[0].width).toBe(90);

    // Notification scoped to another window (@99) does not redundantly reconcile @2
    const layoutCountBeforeOther = frames.filter(f => f.type === 'layout').length;
    controls[0].emit('notification', '%layout-change @99 ...');
    await new Promise(r => setTimeout(r, 20));
    expect(frames.filter(f => f.type === 'layout')).toHaveLength(layoutCountBeforeOther);

    // %pause recovery executes continue + capture-pane -Q atomically
    controls[0].emit('pause', '%4');
    await new Promise(r => setTimeout(r, 200));
    expect(controls[0].commands).toContain('refresh-client -A %4:continue ; capture-pane -Q -p -t %4');
    expect(frames.filter(f => f.kind === 'snapshot').at(-1).paneId).toBe('%4');

    lease.close();
    pool.dispose();
  });

  it('keeps seq monotonic across resize layout updates and holds post-resize output until layout broadcasts', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    const frames = [];
    const lease = await pool.subscribeWindow(target, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));

    expect(frames.filter(f => f.kind === 'snapshot').map(s => [s.paneId, s.seq])).toEqual([
      ['%3', 0],
      ['%4', 0],
    ]);

    controls[0].emit('output', '%3', Buffer.from('a'));
    controls[0].emit('output', '%3', Buffer.from('b'));
    expect(frames.filter(f => f.kind === 'output' && f.paneId === '%3').map(o => o.seq)).toEqual([1, 2]);

    // Hold post-resize output while resize-pane runs so `layout` arrives strictly before `'c'`
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.startsWith('resize-pane -t %3 -x 70')) {
        controls[0].emit('output', '%3', Buffer.from('c'));
      }
      return origCmd(text, opts);
    };
    setWindowSpec({
      panes: [
        { id: '%3', index: 0, x: 0, y: 0, width: 70, height: 48, command: 'zsh', label: 'left', cwd: '/repo/a' },
        { id: '%4', index: 1, x: 71, y: 0, width: 99, height: 48, command: 'claude', label: 'right', cwd: '/repo/b' },
      ],
    });
    expect(await lease.resizePaneSize('%3', { cols: 70 })).toBe(true);
    expect(controls[0].commands).toContain('resize-pane -t %3 -x 70');

    const lastLayoutIdx = frames.findLastIndex(f => f.type === 'layout');
    const cOutputIdx = frames.findLastIndex(f => f.kind === 'output' && f.paneId === '%3' && f.data.toString() === 'c');
    expect(lastLayoutIdx).toBeGreaterThan(-1);
    expect(cOutputIdx).toBeGreaterThan(lastLayoutIdx);
    expect(frames[cOutputIdx].seq).toBe(3);

    // Atomic multi-pane resizePaneBatch executes a single tmux transaction and advances seq monotonically
    setWindowSpec({
      panes: [
        { id: '%3', index: 0, x: 0, y: 0, width: 75, height: 20, command: 'zsh', label: 'left', cwd: '/repo/a' },
        { id: '%4', index: 1, x: 76, y: 0, width: 94, height: 48, command: 'claude', label: 'right', cwd: '/repo/b' },
      ],
    });
    expect(await lease.resizePaneBatch([{ paneId: '%3', cols: 75 }, { paneId: '%4', rows: 20 }])).toBe(true);
    expect(controls[0].commands).toContain('resize-pane -t %3 -x 75 ; resize-pane -t %4 -y 20');
    controls[0].emit('output', '%3', Buffer.from('d'));
    expect(frames.filter(f => f.kind === 'output' && f.paneId === '%3').at(-1)).toMatchObject({ seq: 4 });

    // Explicit resync with forceSnapshot refreshes VT snapshot even without dimension changes (e.g. respawn-pane).
    const snapsBeforeResync = frames.filter(f => f.kind === 'snapshot' && f.paneId === '%3').length;
    expect(await lease.resync({ paneId: '%3', forceSnapshot: true })).toBe(true);
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%3')).toHaveLength(snapsBeforeResync + 1);
    controls[0].emit('output', '%3', Buffer.from('e'));
    expect(frames.filter(f => f.kind === 'output' && f.paneId === '%3').at(-1)).toMatchObject({ seq: 6 });

    lease.close();
    pool.dispose();
  });

  it('protects active pane claims under Option A, supports explicit full-window takeover() and releaseTakeover(), and hands over automatically on close', async () => {
    const { pool, target } = makeFixture();
    const firstFrames = [];
    const secondFrames = [];

    const first = await pool.subscribeWindow(target, f => firstFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    expect(firstFrames.find(f => f.type === 'ready')).toMatchObject({ sizeLease: 'owner', inputAllowed: true, paneLevelLease: true });

    // Second desktop joins on same pane %3 -> Option A keeps %3 with first; second sees %3 locked and %4 unclaimed (follow-peer).
    const second = await pool.subscribeWindow(target, f => secondFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    expect(firstFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', inputAllowed: true, soloClient: true });
    expect(secondFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({
      sizeLease: 'follow-peer',
      inputAllowed: true,
      paneLeases: {
        '%3': { owner: false, inputAllowed: false, claimed: true, driverDevice: 'desktop' },
        '%4': { owner: true, inputAllowed: true, claimed: false },
      },
    });
    expect(await first.input('%3', 'ls')).toBe(true);
    expect(await second.input('%3', 'ls')).toBe(false);

    // Explicit full-window takeover() claims all panes and demotes peer to observer.
    expect(await second.takeover()).toBe(true);
    expect(secondFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', inputAllowed: true });
    expect(firstFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'observer', inputAllowed: false });
    expect(await second.input('%3', 'ls')).toBe(true);
    expect(await first.input('%3', 'ls')).toBe(false);

    // First reclaims full window via takeover(), demoting second to observer.
    expect(await first.takeover()).toBe(true);
    expect(firstFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', inputAllowed: true });
    expect(secondFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'observer', inputAllowed: false });
    expect(await first.input('%3', 'ls')).toBe(true);
    expect(await second.input('%3', 'ls')).toBe(false);
    expect(await first.resizeWindow(140, 40)).toBe(true);

    // When first closes, second automatically claims %3 and becomes owner.
    first.close();
    await new Promise(r => setTimeout(r, 10));
    expect(secondFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', inputAllowed: true, soloClient: true });
    expect(await second.input('%3', 'ls')).toBe(true);

    second.close();
    pool.dispose();
  });

  it('compacts native snapshots along logical \\r\\n lines, strips default trailing spaces, and bounds resize snapshots to 80 history lines', async () => {
    const HDR = '\x1bc\x1b[?25l\x1b[?7h\x1b[?6l\x1b[4l';
    const PFX = '\x1b[0m\x0f\x1b(B\x1b)0';
    const SFX = '\x1b]8;;\x1b\\';
    const POST = '\x1b[3g';
    // H0 (complete), H1+H2 (soft-wrapped pair, NO \r\n between H1 & H2), H3 (complete), V0+V1 (visible rows=2).
    const raw = Buffer.from(
      HDR
      + `${PFX}H0     ${SFX}\r\n`
      + `${PFX}H1_WRAP   ${SFX}`
      + `${PFX}H2_CONT   ${SFX}\r\n`
      + `${PFX}H3\x1b[42m   ${SFX}\r\n`
      + `${PFX}V0     ${SFX}\r\n`
      + `${PFX}V1${SFX}`
      + POST,
    );
    // Asking for maxHistoryLines=2 from 4 history rows -> cutIdx=2 hits inside soft-wrapped H2_CONT, advances to H3 (historyLines=1).
    const bounded = compactNativeSnapshot(raw, { rows: 2, maxHistoryLines: 2 });
    const boundedText = bounded.data.toString('utf8');
    expect(bounded.historyTotal).toBe(4);
    expect(bounded.historyLines).toBe(1);
    expect(boundedText).not.toContain('H0');
    expect(boundedText).not.toContain('H2_CONT');
    expect(boundedText).toContain(`${PFX}H3\x1b[42m   ${SFX}\r\n`); // keeps colored trailing spaces
    expect(boundedText).toContain(`${PFX}V0${SFX}\r\n`); // strips default-bg trailing spaces
    expect(boundedText).toContain(`${PFX}V1${SFX}`);

    // Unbounded trailing-space strip preserves wrapped rows while trimming unwrapped rows.
    const full = compactNativeSnapshot(raw, { rows: 2, maxHistoryLines: 10 });
    expect(full.historyLines).toBe(4);
    expect(full.data.toString('utf8')).toContain(`${PFX}H1_WRAP   ${SFX}${PFX}H2_CONT${SFX}\r\n`);

    // Alt-screen snapshot preserves alt section and bounds normal history.
    const altRaw = Buffer.from(
      HDR
      + `${PFX}NH0   ${SFX}\r\n${PFX}NH1   ${SFX}\r\n${PFX}NV0   ${SFX}`
      + `\x1b[?1049h\x1b[H${PFX}ALT0   ${SFX}\r\n${PFX}ALT1${SFX}`
      + POST,
    );
    const altBounded = compactNativeSnapshot(altRaw, { rows: 1, maxHistoryLines: 1 });
    expect(altBounded.historyTotal).toBe(2);
    expect(altBounded.historyLines).toBe(1);
    expect(altBounded.data.toString('utf8')).toContain(`\x1b[?1049h\x1b[H${PFX}ALT0${SFX}\r\n${PFX}ALT1${SFX}`);

    // Non-native payloads pass through unchanged.
    const plain = Buffer.from('\x1bcPLAIN');
    expect(compactNativeSnapshot(plain, { rows: 24 })).toEqual({ data: plain, historyLines: null, historyTotal: null });

    // ControlPool snapshots active pane first and enforces resizeSnapshotHistoryLines (80) on resize.
    const bigSnap = Buffer.from(
      HDR + Array.from({ length: 120 }, (_, i) => `${PFX}L${i}     ${SFX}`).join('\r\n') + POST,
    );
    const snapOrder = [];
    let pane4Width = 79;
    let control;
    const pool = new ControlPool({
      tmux: {
        run: async argv => {
          if (argv[0] === 'list-panes') {
            return makeWindowListOutput({
              cols: 80 + 1 + pane4Width,
              rows: 10,
              activePaneId: '%4',
              panes: [
                { id: '%3', index: 0, x: 0, y: 0, width: 80, height: 10, command: 'zsh', label: 'left', cwd: '/repo/a' },
                { id: '%4', index: 1, x: 81, y: 0, width: pane4Width, height: 10, command: 'claude', label: 'right', cwd: '/repo/b' },
              ],
            });
          }
          if (argv[0] === 'display-message') return '1';
          if (argv[0] === 'list-clients') return '';
          throw new Error(`unexpected command: ${argv.join(' ')}`);
        },
      },
      workspace: { invalidate() {} },
      outputBatchMs: 0,
      pauseAfterSec: 5,
      initialSnapshotHistoryLines: 100,
      resizeSnapshotHistoryLines: 10,
      resizeSnapshotOnChange: true,
      createControl: () => {
        control = new (class extends EventEmitter {
          constructor() { super(); this.commands = []; this.child = { pid: 999 }; }
          async command(text, { onResult } = {}) {
            this.commands.push(text);
            if (text.includes('#{client_pid}')) { const b = Buffer.from('99:100|$1|441'); onResult?.(b); return b; }
            const resizeMatch = /resize-pane -t %4 -x (\d+)/.exec(text);
            if (resizeMatch) pane4Width = Number(resizeMatch[1]);
            if (text.includes('capture-pane -Q -p -t ')) {
              const paneId = /capture-pane -Q -p -t (%\d+)/.exec(text)[1];
              snapOrder.push(paneId);
              const snap = Buffer.from(JSON.stringify({
                version: 1, instanceId: '99:100', windowId: '@2', paneId,
                cols: paneId === '%4' ? pane4Width : 80,
                rows: 10,
                dataBase64: bigSnap.toString('base64'),
              }));
              onResult?.(snap);
              return snap;
            }
            return Buffer.alloc(0);
          }
          dispose() {}
        })();
        return control;
      },
    });
    const frames = [];
    const lease = await pool.subscribeWindow({ instanceId: '99:100', sessionId: '$1', windowId: '@2' }, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    expect(snapOrder[0]).toBe('%4'); // active pane snapshotted first
    const initSnap = frames.find(f => f.kind === 'snapshot' && f.paneId === '%4');
    expect(initSnap.historyLines).toBe(100);

    await lease.resizePaneBatch([{ paneId: '%4', cols: 70 }]);
    const resizedSnap = frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4').at(-1);
    expect(resizedSnap.historyLines).toBe(10);

    // Moderate post-resize TUI clear+redraw bursts (e.g. 60KB < 512KB) stream live immediately without coalescing into a snapshot,
    // while massive floods (>= 512KB) still trigger emergency burst coalescing.
    const outputsBeforeModerate = frames.filter(f => f.kind === 'output' && f.paneId === '%4').length;
    const snapsBeforeModerate = frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4').length;
    control.emit('output', '%4', Buffer.from('\x1b[2J\x1b[3J\x1b[H' + 'TUI_REDRAW\r\n'.repeat(4500)));
    expect(frames.filter(f => f.kind === 'output' && f.paneId === '%4')).toHaveLength(outputsBeforeModerate + 1);
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4')).toHaveLength(snapsBeforeModerate);

    const outputsBeforeBurst = frames.filter(f => f.kind === 'output' && f.paneId === '%4').length;
    control.emit('output', '%4', Buffer.from('\x1b[2J\x1b[3J\x1b[H' + 'TURN_REPLAY\r\n'.repeat(42000)));
    expect(frames.filter(f => f.kind === 'output' && f.paneId === '%4')).toHaveLength(outputsBeforeBurst);
    await new Promise(r => setTimeout(r, 150));
    const snapsAfterBurst = frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4');
    expect(snapsAfterBurst).toHaveLength(snapsBeforeModerate + 1);
    expect(snapsAfterBurst.at(-1).historyLines).toBe(10);

    // Normal small live output still streams immediately as binary 0x01 after burst settles.
    control.emit('output', '%4', Buffer.from('small-live-line\r\n'));
    await new Promise(r => setTimeout(r, 15));
    const tailOutputs = frames.filter(f => f.kind === 'output' && f.paneId === '%4');
    expect(tailOutputs.length).toBeGreaterThan(outputsBeforeBurst);
    expect(tailOutputs.at(-1).data.toString('utf8')).toBe('small-live-line\r\n');

    lease.close();
    pool.dispose();
  });

  it('caches positive capabilities across concurrent calls and supports fast base64 snapshot validation', async () => {
    let displayCalls = 0;
    const pool = new ControlPool({
      tmux: {
        run: async argv => {
          if (argv[0] === 'display-message') {
            displayCalls++;
            await new Promise(r => setTimeout(r, 10));
            return '1|1';
          }
          throw new Error(`unexpected: ${argv.join(' ')}`);
        },
      },
      workspace: {},
    });

    const [capA, capB, winCap] = await Promise.all([
      pool.capability(),
      pool.capability(),
      pool.windowStreamCapability(),
    ]);
    expect(displayCalls).toBe(1);
    expect(capA).toEqual({ available: true, protocol: 1, snapshotVersion: 1 });
    expect(capB).toEqual(capA);
    expect(winCap).toEqual({ available: true, protocol: 1, snapshotVersion: 1, binary: true, richPane: true });

    // Cached hit makes 0 additional tmux subprocess calls.
    expect(await pool.capability()).toEqual(capA);
    expect(displayCalls).toBe(1);

    const { decodeSnapshot } = await import('../../lib/terminal/control-pool.js');
    for (const raw of ['', 'YQ==', 'YWI=', 'YWJj', Buffer.from('\x1bcHELLO_WORLD!').toString('base64')]) {
      const parsed = decodeSnapshot(Buffer.from(JSON.stringify({
        version: 1, instanceId: '99:100', windowId: '@2', paneId: '%3', cols: 80, rows: 24, dataBase64: raw,
      })));
      expect(parsed.dataBase64).toBe(raw);
    }
    for (const bad of ['abc', 'ab=d', 'ab_d', '====']) {
      expect(() => decodeSnapshot(Buffer.from(JSON.stringify({
        version: 1, instanceId: '99:100', windowId: '@2', paneId: '%3', cols: 80, rows: 24, dataBase64: bad,
      })))).toThrow();
    }

    pool.dispose();
  });

  it('keeps background parked subscribers warm without stealing owner lease or re-snapshotting on foreground restore', async () => {
    const { pool, controls, target } = makeFixture();
    const firstFrames = [];
    const secondFrames = [];

    const first = await pool.subscribeWindow(target, f => firstFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    const snapsAfterFirst = controls[0].commands.filter(c => c.startsWith('capture-pane')).length;

    // Parking first subscriber sends visibility(true, { background: true }) — keeps streaming 0x01 without re-snapshot.
    await first.visibility(true, { background: true });
    expect(controls[0].commands.filter(c => c.startsWith('capture-pane')).length).toBe(snapsAfterFirst);

    // Second subscriber in another client becomes owner; first remains warm in background and keeps receiving 0x01.
    const second = await pool.subscribeWindow(target, f => secondFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    controls[0].emit('output', '%3', Buffer.from('warm-msg'));
    expect(firstFrames.filter(f => f.kind === 'output').at(-1)?.data.toString()).toBe('warm-msg');
    expect(secondFrames.filter(f => f.kind === 'output').at(-1)?.data.toString()).toBe('warm-msg');
    expect(await first.input('%3', 'no')).toBe(false);

    // Restoring first to foreground (visible=true, background=false) avoids capture-pane re-snapshot,
    // respects Option A (does not auto-steal active %3 from second), and can explicitly reclaim %3 via takeover({ paneId }).
    const snapsBeforeForeground = controls[0].commands.filter(c => c.startsWith('capture-pane')).length;
    await first.visibility(true, { background: false });
    expect(controls[0].commands.filter(c => c.startsWith('capture-pane')).length).toBe(snapsBeforeForeground);
    expect(await second.input('%3', 'ok')).toBe(true);
    expect(await first.input('%3', 'no')).toBe(false);
    await first.takeover({ paneId: '%3' });
    expect(await first.input('%3', 'ok')).toBe(true);
    expect(await second.input('%3', 'no')).toBe(false);

    first.close();
    second.close();
    pool.dispose();
  });

  it('polls summaries only for subscribers hiding panes and stops when they restore focus or close', async () => {
    vi.useFakeTimers();
    const { pool, controls, target } = makeFixture({ paneSummaryIntervalMs: 500 });
    try {
      const focusedFrames = [];
      const fullFrames = [];
      const focused = await pool.subscribeWindow(target, frame => focusedFrames.push(frame));
      const full = await pool.subscribeWindow(target, frame => fullFrames.push(frame));
      const control = controls[0];
      const command = control.command.bind(control);
      const captures = [];
      let output = Buffer.from('◆ WORK [AUTO]\nListening on :3000');
      control.command = async (line, options) => {
        if (line !== 'capture-pane -p -J -t %4 -S -25') return command(line, options);
        captures.push(options);
        return captures.length === 1 ? output : [output];
      };
      const summaries = frames => frames.filter(frame => frame.type === 'pane-summary');

      await focused.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'] });
      await vi.advanceTimersByTimeAsync(120);
      expect(captures).toEqual([{ blocks: 1, collect: true }]);
      expect(summaries(focusedFrames)).toEqual([{
        type: 'pane-summary',
        summaries: { '%4': { text: 'Listening on :3000', kindHint: 'server', url: 'http://localhost:3000', contextPct: null, updatedAt: Date.now() } },
      }]);
      expect(summaries(fullFrames)).toEqual([]);

      await vi.advanceTimersByTimeAsync(380);
      expect(captures).toHaveLength(2);
      expect(summaries(focusedFrames)).toHaveLength(1);

      output = Buffer.from('Build failed');
      await vi.advanceTimersByTimeAsync(500);
      expect(summaries(focusedFrames).at(-1)).toEqual({
        type: 'pane-summary',
        summaries: { '%4': { text: 'Build failed', kindHint: 'error', url: null, contextPct: null, updatedAt: Date.now() } },
      });

      await focused.setPaneFocus({ visiblePaneIds: null });
      await vi.advanceTimersByTimeAsync(1000);
      expect(captures).toHaveLength(3);

      await focused.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'] });
      await vi.advanceTimersByTimeAsync(120);
      expect(summaries(focusedFrames)).toHaveLength(3);
      focused.close();
      await vi.advanceTimersByTimeAsync(1000);
      expect(captures).toHaveLength(4);
      expect(summaries(fullFrames)).toEqual([]);
      full.close();
    } finally {
      pool.dispose();
      vi.useRealTimers();
    }
  });

  it('drops in-flight summaries when a subscriber moves to the background or closes', async () => {
    vi.useFakeTimers();
    const { pool, controls, target } = makeFixture({ paneSummaryIntervalMs: 500 });
    try {
      const frames = [];
      const lease = await pool.subscribeWindow(target, frame => frames.push(frame));
      const control = controls[0];
      const command = control.command.bind(control);
      const pending = [];
      control.command = async (line, options) => {
        if (line !== 'capture-pane -p -J -t %4 -S -25') return command(line, options);
        return new Promise(resolve => pending.push(resolve));
      };

      await lease.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'] });
      await vi.advanceTimersByTimeAsync(620);
      expect(pending).toHaveLength(1);

      await lease.visibility(true, { background: true });
      pending.shift()(Buffer.from('Old capture'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(pending).toHaveLength(0);
      expect(frames.some(frame => frame.type === 'pane-summary')).toBe(false);

      await lease.visibility(true);
      await vi.advanceTimersByTimeAsync(120);
      expect(pending).toHaveLength(1);
      lease.close();
      pending.shift()(Buffer.from('Capture after close'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(pending).toHaveLength(0);
      expect(frames.some(frame => frame.type === 'pane-summary')).toBe(false);
    } finally {
      pool.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps non-resize TUI clear-screen scrolling live across 120ms tumbling windows and coalesces concurrent input writes', async () => {
    vi.useFakeTimers();
    try {
      const { pool, controls, target } = makeFixture();
      const pendingSendKeys = [];
      const frames = [];
      const lease = await pool.subscribeWindow(target, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
      const origCommand = controls[0].command.bind(controls[0]);
      controls[0].command = async (line, opts) => {
        if (line.startsWith('send-keys -H ')) {
          controls[0].commands.push(line);
          return await new Promise((resolve, reject) => pendingSendKeys.push({ line, resolve, reject }));
        }
        return await origCommand(line, opts);
      };
      const snapsBeforeScroll = frames.filter(f => f.kind === 'snapshot').length;

      // Three ~55KB clear+redraw bursts spaced 130ms apart reset cleanly on tumbling 120ms window (<128KB threshold).
      for (let i = 0; i < 3; i++) {
        controls[0].emit('output', '%3', Buffer.from('\x1b[2J\x1b[H' + 'CODEX_ROW_\r\n'.repeat(4500)));
        await vi.advanceTimersByTimeAsync(130);
      }
      expect(frames.filter(f => f.kind === 'snapshot').length).toBe(snapsBeforeScroll);
      expect(frames.filter(f => f.kind === 'output').length).toBeGreaterThanOrEqual(3);

      // Concurrent lease.input calls while one send-keys -H is in flight coalesce into a single follow-up command.
      const p1 = lease.input('%3', 'A');
      const p2 = lease.input('%3', '\x1b[<65;5;5M');
      const p3 = lease.input('%3', '\x1b[<65;5;5M');
      expect(pendingSendKeys).toHaveLength(1);
      pendingSendKeys.shift().resolve('');
      await vi.advanceTimersByTimeAsync(0);
      expect(pendingSendKeys).toHaveLength(1);
      expect(pendingSendKeys[0].line).toBe(
        'send-keys -H -t %3 1b 5b 3c 36 35 3b 35 3b 35 4d 1b 5b 3c 36 35 3b 35 3b 35 4d',
      );
      pendingSendKeys.shift().resolve('');
      expect(await Promise.all([p1, p2, p3])).toEqual([true, true, true]);

      lease.close();
      pool.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('grants per-pane ownership when desktop and mobile share a multi-pane window, and supports per-pane takeover without window lockstep', async () => {
    const { pool, controls, target } = makeFixture();
    const desktopFrames = [];
    const mobileFrames = [];

    const desktop = await pool.subscribeWindow(
      { ...target, device: 'desktop' },
      f => desktopFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    expect(desktopFrames.find(f => f.type === 'ready')).toMatchObject({
      sizeLease: 'owner',
      inputAllowed: true,
      paneLeases: {
        '%3': { owner: true, inputAllowed: true },
        '%4': { owner: true, inputAllowed: true },
      },
    });

    // Mobile joins focusing %4 -> Mobile gets %4 ONLY (follow-peer), Desktop keeps %3 + owner sizeLease!
    const mobile = await pool.subscribeWindow(
      { ...target, device: 'mobile', paneId: '%4' },
      f => mobileFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    expect(mobileFrames.find(f => f.type === 'ready')).toMatchObject({
      sizeLease: 'follow-peer',
      inputAllowed: true,
      paneLeases: {
        '%3': { owner: false, inputAllowed: false, driverDevice: 'desktop' },
        '%4': { owner: true, inputAllowed: true },
      },
    });
    expect(desktopFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({
      sizeLease: 'owner',
      inputAllowed: true,
      paneLeases: {
        '%3': { owner: true, inputAllowed: true },
        '%4': { owner: false, inputAllowed: false, driverDevice: 'mobile' },
      },
    });

    // Desktop types freely in %3 while blocked only in %4; Mobile types in %4 while blocked in %3.
    expect(await desktop.input('%3', 'ls')).toBe(true);
    expect(await desktop.input('%4', 'no')).toBe(false);
    expect(await mobile.input('%4', 'ok')).toBe(true);
    expect(await mobile.input('%3', 'no')).toBe(false);
    expect(await desktop.resizeWindow(150, 44)).toBe(true);
    expect(await mobile.resizeWindow(50, 20)).toBe(false);

    // Switching active pane on Mobile to Desktop's active %3 releases %4 WITHOUT yanking tmux select-pane
    // and under Option A does NOT auto-steal %3 until Mobile explicitly calls takeover({ paneId: '%3' })!
    const selectCmdsBefore = controls[0].commands.filter(c => c.startsWith('select-pane')).length;
    await mobile.selectPane('%3');
    expect(controls[0].commands.filter(c => c.startsWith('select-pane')).length).toBe(selectCmdsBefore);
    expect(await desktop.input('%3', 'ok')).toBe(true);
    expect(await mobile.input('%3', 'no')).toBe(false);
    expect(await desktop.input('%4', 'ok')).toBe(true);

    // Explicit single-pane takeover transfers %3 to Mobile cleanly
    await mobile.takeover({ paneId: '%3' });
    expect(await mobile.input('%3', 'ok')).toBe(true);
    expect(await desktop.input('%3', 'no')).toBe(false);

    // Desktop reclaims %3 via single-pane takeover while letting everything converge cleanly
    await desktop.takeover({ paneId: '%3' });
    expect(await desktop.input('%3', 'ok')).toBe(true);
    expect(await mobile.input('%3', 'no')).toBe(false);

    // Mobile can reclaim size explicitly when desired, and releaseTakeover returns sizeLease to Desktop
    await mobile.takeover({ paneId: '%4', claimSize: true });
    expect(mobileFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', sizeOverridden: true });
    await mobile.releaseTakeover();
    expect(desktopFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner' });

    mobile.close();
    desktop.close();
    pool.dispose();
  });

  it('skips input warmup for passive, rich-only and read-only views', async () => {
    const { pool, controls, target, tmux } = makeFixture({ dedicatedInputChannel: true });
    const view = { ...target, visiblePanesMode: 'active' };
    const passive = await pool.subscribeWindow({ ...view, passive: true }, () => {});
    expect(controls).toHaveLength(1);
    passive.close();

    vi.spyOn(tmux, 'run').mockResolvedValueOnce(makeWindowListOutput() + ['K', '%3', 'browser', ''].join(SEP) + '\n');
    const rich = await pool.subscribeWindow(view, () => {});
    expect(controls).toHaveLength(1);
    rich.close();

    const owner = await pool.subscribeWindow(view, () => {});
    expect(controls).toHaveLength(2);
    controls[1].emit('closed');
    const observer = await pool.subscribeWindow(view, () => {});
    expect(await observer.input('%3', 'x')).toBe(false);
    expect(controls).toHaveLength(2);
    observer.close();
    owner.close();
    pool.dispose();
  });

  it('pipes keys in order on the warm input client and waits for tmux before acknowledging them', async () => {
    const { pool, controls, target } = makeFixture({ dedicatedInputChannel: true });
    const lease = await pool.subscribeWindow(target, () => {});
    try {
      await lease.input('%3', 'x');
      const pending = [];
      const acks = [];
      controls[1].command = line => new Promise(resolve => pending.push({ line, resolve }));
      const input = (key, seq) => lease.input('%3', key, {
        clientId: 'typing', seq, onAck: ack => acks.push(ack.ackSeq),
      });
      const sent = [...'abcdefghij'].map(input);
      expect(pending.map(p => p.line)).toEqual([...'abcdefgh'].map(key =>
        'send-keys -H -t %3 ' + Buffer.from(key).toString('hex')));
      expect(acks).toEqual([]);
      for (const command of pending) command.resolve('');
      await Promise.all(sent.slice(0, 8));
      expect(acks).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(pending).toHaveLength(9);
      expect(pending[8].line).toBe('send-keys -H -t %3 69 6a');
      pending[8].resolve('');
      expect(await Promise.all(sent)).toEqual(Array(10).fill(true));
      expect(acks.slice(8)).toEqual([8, 9]);
    } finally {
      lease.close();
      pool.dispose();
    }
  });

  it('keeps multi-command pastes contiguous even when more keys arrive', async () => {
    const { pool, controls, target } = makeFixture({ dedicatedInputChannel: true });
    const lease = await pool.subscribeWindow(target, () => {});
    try {
      await lease.input('%3', 'x');
      const gate = Promise.withResolvers();
      const lines = [];
      controls[1].command = line => { lines.push(line); return gate.promise; };
      const paste = lease.input('%3', 'p'.repeat(4097));
      const key = lease.input('%3', 'k');
      expect(lines).toHaveLength(1);
      gate.resolve('');
      expect(await Promise.all([paste, key])).toEqual([true, true]);
      expect(lines.slice(1)).toEqual(['send-keys -H -t %3 70', 'send-keys -H -t %3 6b']);
    } finally {
      lease.close();
      pool.dispose();
    }
  });

  it('shares the pending warmup with the first input and falls back if the session check fails', async () => {
    const { pool, controls, target } = makeFixture({ dedicatedInputChannel: true });
    const gate = Promise.withResolvers();
    const create = pool.createControl;
    pool.createControl = opts => {
      const ctrl = create(opts);
      if (opts.flags === 'no-output,ignore-size') {
        ctrl.sessionId = '$2';
        const command = ctrl.command.bind(ctrl);
        ctrl.command = (...args) => gate.promise.then(() => command(...args));
      }
      return ctrl;
    };
    const lease = await pool.subscribeWindow(target, () => {});
    expect(controls).toHaveLength(2);
    const firstInput = lease.input('%3', 'x');
    expect(controls[0].commands).not.toContain('send-keys -H -t %3 78');
    gate.resolve();
    expect(await firstInput).toBe(true);
    expect(controls).toHaveLength(2);
    expect(controls[1].disposed).toBe(true);
    expect(controls[1].commands).not.toContain('send-keys -H -t %3 78');
    expect(controls[0].commands).toContain('send-keys -H -t %3 78');
    lease.close();
    pool.dispose();
  });

  it('routes input over dedicated no-output client (excluded from foreign PIDs), mutes hidden panes via refresh-client -A, recovers ACK overflows, and retries TERMINAL_BUSY history', async () => {
    const controls = [];
    const tmuxRuns = [];
    let clientsList = '$1|441\n';
    let capReply = '2|1|1';
    let busyCount = 0;
    const pool = new ControlPool({
      tmux: {
        run: async argv => {
          tmuxRuns.push(argv);
          if (argv[0] === 'list-panes') {
            const fmtIdx = argv.indexOf('-F');
            if (fmtIdx !== -1 && String(argv[fmtIdx + 1] || '').includes('#{pid}:#{start_time}|')) {
              return '99:100|$1|@2|%3|80|48|2|0|160|48\n99:100|$1|@2|%4|79|48|2|0|160|48\n';
            }
            return makeWindowListOutput({ cols: 160, rows: 48, activePaneId: '%3' });
          }
          if (argv[0] === 'display-message') return capReply;
          if (argv[0] === 'list-clients') return clientsList;
          throw new Error(`unexpected: ${argv.join(' ')}`);
        },
      },
      workspace: { invalidate() {}, resolvePane: async paneId => ({ windowId: '@2', paneId }) },
      dedicatedInputChannel: true,
      outputBatchMs: 0,
      createControl: opts => {
        const isInput = opts.flags === 'no-output,ignore-size';
        if (isInput) clientsList = '$1|441\n$1|552\n';
        const ctrl = new (class extends EventEmitter {
          constructor() { super(); this.commands = []; this.flags = opts.flags; this.child = { pid: isInput ? 992 : 991 }; }
          async command(text, { onResult, blocks = 1, collect = false } = {}) {
            this.commands.push(text);
            if (text.includes('#{client_pid}')) {
              const b = Buffer.from(`99:100|$1|${isInput ? 552 : 441}`);
              onResult?.(b);
              return b;
            }
            if (text.includes('#{history_size}')) return Buffer.from(`99:100|$1|@2|%3|${busyCount >= 1 ? 605 : 600}|0`);
            if (text.includes('capture-pane -Q -p -t ')) {
              const paneId = /capture-pane -Q -p -t (%\d+)/.exec(text)[1];
              const snap = Buffer.from(JSON.stringify({
                version: 1, instanceId: '99:100', windowId: '@2', paneId, cols: 80, rows: 48,
                historyLines: 250, historyTotal: 600,
                dataBase64: Buffer.from(`\x1bc\x1b[?25l\x1b[?7h\x1b[?6l\x1b[4l\x1b[0m\x0f\x1b(B\x1b)0LINE\x1b]8;;\x1b\\\x1b[3g`).toString('base64'),
              }));
              const val = collect ? [Buffer.from('OLD1\nOLD2'), snap].slice(0, blocks) : snap;
              onResult?.(val);
              return val;
            }
            return Buffer.alloc(0);
          }
          async transaction(lines) {
            this.commands.push(lines.join(' ; '));
            busyCount++;
            if (busyCount === 1) {
              return [Buffer.from('99:100|$1|@2|%3|600|0'), Buffer.from('line1'), Buffer.from('99:100|$1|@2|%3|605|0')];
            }
            return [Buffer.from('99:100|$1|@2|%3|605|0'), Buffer.from('ok1\nok2'), Buffer.from('99:100|$1|@2|%3|605|0')];
          }
          dispose() { this.disposed = true; }
        })();
        controls.push(ctrl);
        return ctrl;
      },
    });

    const frames = [];
    const lease = await pool.subscribeWindow(
      { instanceId: '99:100', sessionId: '$1', windowId: '@2', ack: true },
      f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    const mainCtrl = controls[0];
    // v2 capability negotiates binary-output flag and native -Q -S -2000
    expect(mainCtrl.commands).toContain('refresh-client -f pause-after=5,binary-output');
    expect(mainCtrl.commands.some(c => c.includes('capture-pane -Q -p -t %3 -S -2000'))).toBe(true);
    expect(frames.find(f => f.type === 'ready').foreignClient).toBe(false);

    // The first input reuses the prewarmed client, whose PID (552) is treated as owned.
    expect(controls).toHaveLength(2);
    expect(controls[1].flags).toBe('no-output,ignore-size');
    expect(await lease.input('%3', 'hi')).toBe(true);
    expect(controls).toHaveLength(2);
    expect(controls[1].commands.some(c => c.startsWith('send-keys -H -t %3 '))).toBe(true);
    expect(mainCtrl.commands.some(c => c.startsWith('send-keys -H '))).toBe(false);
    expect(frames.filter(f => f.type === 'ready').every(f => f.foreignClient === false)).toBe(true);

    // Focusing single visible pane mutes hidden %4 via refresh-client -A '%4:off'; switching back unmutes via snapshot
    await lease.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'] });
    expect(mainCtrl.commands).toContain("refresh-client -A '%4:off'");
    const snapsBeforeUnmute = frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4').length;
    await lease.setPaneFocus({ paneId: '%4', visiblePaneIds: ['%4'] });
    expect(mainCtrl.commands).toContain("refresh-client -A '%3:off'");
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4').length).toBe(snapsBeforeUnmute + 1);

    // Deep resync expands historyLines
    const snapsBeforeDeep = frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4').length;
    expect(await lease.resync({ paneId: '%4', forceSnapshot: true, historyLines: 5000 })).toBe(true);
    expect(mainCtrl.commands.some(c => c.includes('capture-pane -Q -p -t %4 -S -5000'))).toBe(true);
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4').length).toBe(snapsBeforeDeep + 1);

    // ACK overflow on slow window triggers automatic recovery snapshot instead of disconnecting
    const snapsBeforeOverflow = frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4').length;
    mainCtrl.emit('output', '%4', Buffer.alloc(600 * 1024, 0x41));
    mainCtrl.emit('output', '%4', Buffer.alloc(300 * 1024, 0x42));
    await new Promise(r => setTimeout(r, 20));
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4').length).toBeGreaterThan(snapsBeforeOverflow);

    // history() automatically retries on transient TERMINAL_BUSY shift
    const hist = await pool.history({ instanceId: '99:100', sessionId: '$1', windowId: '@2', paneId: '%3' }, { limit: 10 });
    expect(hist.lines).toEqual(['ok1', 'ok2']);
    expect(busyCount).toBe(2);

    lease.close();
    pool.dispose();
  });

  it('scales asymmetric multi-pane layouts proportionally on resizeWindow and updates intent only on explicit pane resize', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    // 1:3 initial split (30 : 90 across 121 cols)
    setWindowSpec({
      cols: 121,
      rows: 40,
      panes: [
        { id: '%3', index: 0, x: 0, y: 0, width: 30, height: 40, command: 'zsh', label: 'left', cwd: '/a' },
        { id: '%4', index: 1, x: 31, y: 0, width: 90, height: 40, command: 'codex', label: 'right', cwd: '/b' },
      ],
    });
    const frames = [];
    const lease = await pool.subscribeWindow(target, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));

    // Shrink 121 -> 81 cols: issues resize-window + proportional select-layout (20:60) & persists @anymux_layout_ratios
    setWindowSpec({
      cols: 81,
      rows: 40,
      panes: [
        { id: '%3', index: 0, x: 0, y: 0, width: 20, height: 40, command: 'zsh', label: 'left', cwd: '/a' },
        { id: '%4', index: 1, x: 21, y: 0, width: 60, height: 40, command: 'codex', label: 'right', cwd: '/b' },
      ],
    });
    expect(await lease.resizeWindow(81, 40)).toBe(true);
    const shrinkCmd = controls[0].commands.find((c) => c.includes('resize-window -t @2 -x 81 -y 40'));
    expect(shrinkCmd).toBeTruthy();
    expect(shrinkCmd).toContain("select-layout -t @2 '");
    expect(shrinkCmd).toContain("81x40,0,0{20x40,0,0,3,60x40,21,0,4}'");

    // Now drag divider explicitly to 50:30 at 81 cols -> updates intent ratio to 5:3!
    setWindowSpec({
      cols: 81,
      rows: 40,
      panes: [
        { id: '%3', index: 0, x: 0, y: 0, width: 50, height: 40, command: 'zsh', label: 'left', cwd: '/a' },
        { id: '%4', index: 1, x: 51, y: 0, width: 30, height: 40, command: 'codex', label: 'right', cwd: '/b' },
      ],
    });
    expect(await lease.resizePaneBatch([{ paneId: '%3', cols: 50 }])).toBe(true);
    expect(controls[0].commands.some((c) => c.includes('@anymux_layout_ratios'))).toBe(true);

    // Re-expand 81 -> 161 cols: uses updated 5:3 intent => 100:60!
    await lease.resizeWindow(161, 40);
    const expandCmd = controls[0].commands.filter((c) => c.includes('resize-window -t @2 -x 161 -y 40')).at(-1);
    expect(expandCmd).toContain("select-layout -t @2 '");
    expect(expandCmd).toContain("161x40,0,0{100x40,0,0,3,60x40,101,0,4}'");

    lease.close();
    pool.dispose();
  });

  it('tolerates stale paneIds across all 7 lease methods, clears muted visiblePaneIds on pane removal, orders layout before ready, and maps window close + no-sessions cleanly', async () => {
    const { AppError, ErrorCode } = await import('../../lib/servers/errors.js');
    const { pool, controls, target, setWindowSpec, tmux } = makeFixture();
    const frames = [];
    const lease = await pool.subscribeWindow(target, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));

    // Invalid paneId format still throws VALIDATION_ERROR
    await expect(lease.input('bad', 'x')).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(lease.resizePaneBatch([{ paneId: 'bad', cols: 40 }])).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(lease.selectPane('bad')).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(lease.zoomPane('bad', true)).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(lease.takeover({ paneId: 'bad' })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(lease.resync({ paneId: 'bad' })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(lease.setPaneFocus({ paneId: 'bad' })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });

    // Simulate single-pane visible focus (zoomed/mobile) on %4 -> mutes %3
    await lease.setPaneFocus({ paneId: '%4', visiblePaneIds: ['%4'] });
    expect(controls[0].commands).toContain("refresh-client -A '%3:off'");

    // Kill %4 externally and trigger %layout-change reconciliation
    frames.length = 0;
    const invBefore = tmux.invalidations || 0;
    setWindowSpec({
      cols: 160,
      rows: 48,
      activePaneId: '%3',
      panes: [{ id: '%3', index: 0, x: 0, y: 0, width: 160, height: 48, command: 'zsh', label: 'left', cwd: '/repo/a' }],
    });
    controls[0].emit('notification', '%layout-change @2');
    await new Promise(r => setTimeout(r, 30));

    // Reconcile emits pane-exit -> layout -> ready (layout before ready!), invalidates workspace, and unmutes+snapshots %3
    const types = frames.map(f => f.type || f.kind);
    expect(types.indexOf('pane-exit')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('layout')).toBeGreaterThan(types.indexOf('pane-exit'));
    expect(types.indexOf('ready')).toBeGreaterThan(types.indexOf('layout'));
    expect(frames.some(f => f.kind === 'snapshot' && f.paneId === '%3')).toBe(true);
    expect(tmux.invalidations).toBeGreaterThan(invBefore);

    // All 7 lease methods tolerate stale valid paneId %4 without throwing PANE_NOT_FOUND
    expect(await lease.input('%4', 'ls\r')).toBe(false);
    expect(await lease.resizePaneBatch([{ paneId: '%4', cols: 50 }])).toBe(false);
    expect(await lease.selectPane('%4')).toBe(false);
    expect(await lease.zoomPane('%4', true)).toBe(false);
    expect(await lease.takeover({ paneId: '%4' })).toBe(false);
    expect(await lease.resync({ paneId: '%4' })).toBe(false);
    expect(await lease.setPaneFocus({ paneId: '%4', visiblePaneIds: null })).toBe(true);

    // send-keys failing with tmux control command failed on a just-killed pane resolves false & triggers reconcile instead of rejecting
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.startsWith('send-keys -H -t %3 ')) {
        throw new AppError(ErrorCode.INTERNAL, 'tmux control command failed');
      }
      return origCmd(text, opts);
    };
    expect(await lease.input('%3', 'hi')).toBe(false);

    // %window-close immediately followed by control closed (exit-empty off) emits window-exit (1000) instead of WORKSPACE_UNAVAILABLE (1011)
    const ended = [];
    const endFrames = [];
    const lease2 = await pool.subscribeWindow(
      target,
      f => endFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
      { end: (code, reason) => ended.push([code, reason]) },
    );
    endFrames.length = 0;
    controls[0].emit('notification', '%window-close @2');
    controls[0].emit('closed', new Error('Control session ended'));
    expect(endFrames.some(f => f.type === 'window-exit' && f.windowId === '@2' && f.reason === 'window_closed')).toBe(true);
    expect(endFrames.some(f => f.type === 'error')).toBe(false);
    expect(ended).toEqual([[1000, 'window closed']]);

    // _resolveWindowDetails maps "no sessions" to WINDOW_NOT_FOUND
    const origRun = tmux.run;
    tmux.run = async () => { throw Object.assign(new Error('no sessions'), { stderr: 'no sessions' }); };
    await expect(pool.resolveWindow(target)).rejects.toMatchObject({ code: ErrorCode.WINDOW_NOT_FOUND });
    tmux.run = origRun;

    lease.close();
    lease2.close();
    pool.dispose();
  });

  it('executes resizeSplits atomically via select-layout, preserves unadjusted child ratios in layoutIntent, and resyncs layout on reject/no-op', async () => {
    const { pool, controls, target, setWindowSpec, setClients } = makeFixture();
    const initialBody = '237x84,0,0{121x84,0,0[121x42,0,0{60x42,0,0,1,60x42,61,0,81},121x41,0,43{50x41,0,43,67,70x41,51,43,75}],115x84,122,0[115x42,122,0,45,115x41,122,43,72]}';
    const panes = [
      { id: '%1', index: 0, x: 0, y: 0, width: 60, height: 42, command: 'zsh', label: 'p1', cwd: '/a' },
      { id: '%81', index: 1, x: 61, y: 0, width: 60, height: 42, command: 'zsh', label: 'p2', cwd: '/a' },
      { id: '%67', index: 2, x: 0, y: 43, width: 50, height: 41, command: 'zsh', label: 'p3', cwd: '/a' },
      { id: '%75', index: 3, x: 51, y: 43, width: 70, height: 41, command: 'zsh', label: 'p4', cwd: '/a' },
      { id: '%45', index: 4, x: 122, y: 0, width: 115, height: 42, command: 'zsh', label: 'p5', cwd: '/a' },
      { id: '%72', index: 5, x: 122, y: 43, width: 115, height: 41, command: 'zsh', label: 'p6', cwd: '/a' },
    ];
    setWindowSpec({ cols: 237, rows: 84, activePaneId: '%1', panes, layoutBody: initialBody });
    const frames = [];
    const lease = await pool.subscribeWindow(target, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    expect(frames.find(f => f.type === 'ready')?.resizeSplits).toBe(true);

    // 1. Apply outer vertical divider resize (path: [], index: 0, dir: 'row', delta: -116 -> COL_LEFT=5)
    // Expect single select-layout command and layoutIntent preserving child ratios (ROW_BOT 50:70)
    const afterShrinkBody = '237x84,0,0{5x84,0,0[5x42,0,0{2x42,0,0,1,2x42,3,0,81},5x41,0,43{2x41,0,43,67,2x41,3,43,75}],231x84,6,0[231x42,6,0,45,231x41,6,43,72]}';
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.startsWith('select-layout -t @2 ')) {
        setWindowSpec({
          cols: 237,
          rows: 84,
          activePaneId: '%1',
          layoutBody: afterShrinkBody,
          panes: [
            { id: '%1', index: 0, x: 0, y: 0, width: 2, height: 42, command: 'zsh', label: 'p1', cwd: '/a' },
            { id: '%81', index: 1, x: 3, y: 0, width: 2, height: 42, command: 'zsh', label: 'p2', cwd: '/a' },
            { id: '%67', index: 2, x: 0, y: 43, width: 2, height: 41, command: 'zsh', label: 'p3', cwd: '/a' },
            { id: '%75', index: 3, x: 3, y: 43, width: 2, height: 41, command: 'zsh', label: 'p4', cwd: '/a' },
            { id: '%45', index: 4, x: 6, y: 0, width: 231, height: 42, command: 'zsh', label: 'p5', cwd: '/a' },
            { id: '%72', index: 5, x: 6, y: 43, width: 231, height: 41, command: 'zsh', label: 'p6', cwd: '/a' },
          ],
        });
      }
      return origCmd(text, opts);
    };
    expect(await lease.resizeSplits([{ path: [], index: 0, dir: 'row', delta: -116 }])).toBe(true);
    const selectCmd = controls[0].commands.find(c => c.startsWith("select-layout -t @2 '"));
    expect(selectCmd).toContain(afterShrinkBody);
    const ratioPersistCmd = controls[0].commands.filter(c => c.includes('@anymux_layout_ratios')).at(-1);
    expect(ratioPersistCmd).toContain('0.416667'); // 50/(50+70) preserved inside ROW_BOT instead of 0.5 from 2:2!

    // 2. Stale layoutSig is rejected and re-sends current layout frame
    frames.length = 0;
    expect(await lease.resizeSplits([{ path: [], index: 0, dir: 'row', delta: 5 }], { layoutSig: 'stale' })).toBe(false);
    expect(frames.at(-1)?.type).toBe('layout');

    // 3. Leaf order mismatch between layoutTree and panes guards against select-layout permutation
    setWindowSpec({
      cols: 237,
      rows: 84,
      activePaneId: '%1',
      layoutBody: afterShrinkBody,
      panes: [
        { id: '%81', index: 0, x: 3, y: 0, width: 2, height: 42, command: 'zsh', label: 'p2', cwd: '/a' },
        { id: '%1', index: 1, x: 0, y: 0, width: 2, height: 42, command: 'zsh', label: 'p1', cwd: '/a' },
        { id: '%67', index: 2, x: 0, y: 43, width: 2, height: 41, command: 'zsh', label: 'p3', cwd: '/a' },
        { id: '%75', index: 3, x: 3, y: 43, width: 2, height: 41, command: 'zsh', label: 'p4', cwd: '/a' },
        { id: '%45', index: 4, x: 6, y: 0, width: 231, height: 42, command: 'zsh', label: 'p5', cwd: '/a' },
        { id: '%72', index: 5, x: 6, y: 43, width: 231, height: 41, command: 'zsh', label: 'p6', cwd: '/a' },
      ],
    });
    controls[0].emit('notification', '%layout-change @2');
    await new Promise(r => setTimeout(r, 20));
    frames.length = 0;
    expect(await lease.resizeSplits([{ path: [], index: 0, dir: 'row', delta: 5 }])).toBe(false);
    expect(frames.at(-1)?.type).toBe('layout');

    // 4. Non-owner lease re-sends layout frame instead of dropping client preview
    setClients('$1|99999\n');
    controls[0].emit('notification', '%client-session-changed $1');
    await new Promise(r => setTimeout(r, 20));
    frames.length = 0;
    expect(await lease.resizeSplits([{ path: [], index: 0, dir: 'row', delta: 5 }])).toBe(false);
    expect(frames.some(f => f.type === 'layout')).toBe(true);

    lease.close();
    pool.dispose();
  });

  it('defers intermediate %layout-change notifications during zoomed pane switches and snapshots the newly focused pane cleanly', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    setWindowSpec({ cols: 160, rows: 48, zoomed: true, activePaneId: '%3' });
    const frames = [];
    const lease = await pool.subscribeWindow(target, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    await lease.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'] });
    frames.length = 0;

    // Simulate tmux control sequence inside zoomPane:
    // `select-pane -t %4` triggers an intermediate `%layout-change` where zoomed=0 before `resize-pane -Z -t %4` restores zoomed=1.
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text === 'select-pane -t %4') {
        setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: '%4' });
        controls[0].emit('notification', '%layout-change @2');
      } else if (text === 'resize-pane -Z -t %4') {
        setWindowSpec({ cols: 160, rows: 48, zoomed: true, activePaneId: '%4' });
        controls[0].emit('notification', '%layout-change @2');
      }
      return origCmd(text, opts);
    };

    expect(await lease.zoomPane('%4', true)).toBe(true);
    await new Promise(r => setTimeout(r, 20));

    const layouts = frames.filter(f => f.type === 'layout');
    expect(layouts.length).toBeGreaterThanOrEqual(1);
    expect(layouts.some(f => f.zoomed === false)).toBe(false);
    expect(layouts.at(-1)).toMatchObject({ type: 'layout', zoomed: true, activePaneId: '%4' });
    expect(frames.some(f => f.kind === 'snapshot' && f.paneId === '%4')).toBe(true);

    lease.close();
    pool.dispose();
  });

  it('tracks soloClient for active interactive peers, ignores read-only observers, auto-unzooms for multi-client different-pane join without yanking peer snapshots, and blocks concurrent zoomPane', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    setWindowSpec({ cols: 160, rows: 48, zoomed: true, activePaneId: '%3' });
    const framesA = [];
    const framesObs = [];
    const framesMobile = [];

    const clientA = await pool.subscribeWindow(target, f => framesA.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    expect(framesA.find(f => f.type === 'ready')).toMatchObject({ sizeLease: 'owner', soloClient: true, zoomed: true, multiClientLayout: true });
    await clientA.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'] });
    expect(controls[0].commands).toContain("refresh-client -A '%4:off'");

    // Intercept resize-pane -Z so tmux state flips to zoomed:false during multi-client unzoom
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.startsWith('resize-pane -Z')) {
        setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: '%3' });
      }
      return origCmd(text, opts);
    };
    framesA.length = 0;

    // Second desktop client peeking on same pane %3 does NOT steal %3, emit redundant lease churn, or force unzoom under Option A;
    // when clientA closes, clientObs automatically claims %3 and becomes owner + soloClient:true.
    const clientObs = await pool.subscribeWindow(target, f => framesObs.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    expect(framesA.filter(f => f.type === 'ready')).toHaveLength(0);
    expect(await clientA.input('%3', 'still-owner')).toBe(true);
    expect(framesObs.filter(f => f.type === 'ready').at(-1)).toMatchObject({
      sizeLease: 'follow-peer',
      soloClient: false,
      zoomed: true,
      paneLeases: {
        '%3': { owner: false, inputAllowed: false, claimed: true, driverDevice: 'desktop' },
        '%4': { owner: true, inputAllowed: true, claimed: false },
      },
    });
    clientA.close();
    await new Promise(r => setTimeout(r, 20));
    expect(framesObs.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', soloClient: true, zoomed: true });
    await clientObs.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'] });
    framesObs.length = 0;

    // Active mobile peer joins on a different pane (%4) -> announces soloClient:false and auto-unzooms tmux
    const clientMobile = await pool.subscribeWindow(
      { ...target, device: 'mobile', paneId: '%4', visiblePanesMode: 'active' },
      f => framesMobile.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    const readyObsOnJoin = framesObs.filter(f => f.type === 'ready');
    const layoutObsOnJoin = framesObs.filter(f => f.type === 'layout');
    expect(readyObsOnJoin[0]).toMatchObject({ soloClient: false, zoomed: true });
    expect(readyObsOnJoin.at(-1)).toMatchObject({ soloClient: false, zoomed: false });
    expect(layoutObsOnJoin.at(-1)).toMatchObject({ zoomed: false, activePaneId: '%3' });
    expect(framesMobile.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'follow-peer', inputAllowed: true, soloClient: false, zoomed: false });
    expect(framesMobile.some(f => f.kind === 'snapshot' && f.paneId === '%4')).toBe(true);

    // Concurrent multi-client zoomPane(..., true) across different panes is rejected by server
    const zoomCmdsBefore = controls[0].commands.filter(c => c.startsWith('resize-pane -Z')).length;
    expect(await clientObs.zoomPane('%4', true)).toBe(false);
    expect(controls[0].commands.filter(c => c.startsWith('resize-pane -Z')).length).toBe(zoomCmdsBefore);

    // Desktop expands from single-pane [%3] to all panes (visiblePaneIds: null):
    // Only unsynced %4 is snapshotted for Desktop without disrupting Mobile's synced stream!
    const snapsMobileCount = framesMobile.filter(f => f.kind === 'snapshot').length;
    framesObs.length = 0;
    await clientObs.setPaneFocus({ paneId: '%3', visiblePaneIds: null });
    await new Promise(r => setTimeout(r, 20));
    expect(framesObs.some(f => f.kind === 'snapshot' && f.paneId === '%4')).toBe(true);
    expect(framesObs.some(f => f.kind === 'snapshot' && f.paneId === '%3')).toBe(false);
    expect(framesMobile.filter(f => f.kind === 'snapshot')).toHaveLength(snapsMobileCount);

    // Mobile closes -> Desktop regains soloClient:true
    clientMobile.close();
    await new Promise(r => setTimeout(r, 20));
    expect(framesObs.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', soloClient: true });

    clientObs.close();
    pool.dispose();
  });

  it('resizes staged panes atomically via syncStagePanes, guards @anymux_layout_ratios, and restores saved tile layout', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    setWindowSpec({
      cols: 121,
      rows: 40,
      zoomed: true,
      activePaneId: '%3',
      panes: [
        { id: '%3', index: 0, x: 0, y: 0, width: 30, height: 40, command: 'zsh', label: 'left', cwd: '/a' },
        { id: '%4', index: 1, x: 31, y: 0, width: 90, height: 40, command: 'codex', label: 'right', cwd: '/b' },
      ],
    });
    const frames = [];
    const lease = await pool.subscribeWindow(target, f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    expect(frames.find(f => f.type === 'ready')?.stageLayout).toBe(true);

    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.includes('resize-pane -Z')) {
        setWindowSpec({ cols: 121, rows: 40, zoomed: false, activePaneId: '%3' });
      }
      if (text.includes('resize-window -t @2 -x 131 -y 58')) {
        setWindowSpec({
          cols: 131,
          rows: 58,
          zoomed: false,
          activePaneId: '%4',
          panes: [
            { id: '%3', index: 0, x: 0, y: 0, width: 65, height: 58, command: 'zsh', label: 'left', cwd: '/a' },
            { id: '%4', index: 1, x: 66, y: 0, width: 65, height: 58, command: 'codex', label: 'right', cwd: '/b' },
          ],
        });
      }
      if (text.includes('resize-window -t @2 -x 121 -y 40')) {
        setWindowSpec({
          cols: 121,
          rows: 40,
          zoomed: false,
          activePaneId: '%4',
          panes: [
            { id: '%3', index: 0, x: 0, y: 0, width: 30, height: 40, command: 'zsh', label: 'left', cwd: '/a' },
            { id: '%4', index: 1, x: 31, y: 0, width: 90, height: 40, command: 'codex', label: 'right', cwd: '/b' },
          ],
        });
      }
      return origCmd(text, opts);
    };

    const ratioWritesBefore = controls[0].commands.filter(c => c.includes('@anymux_layout_ratios')).length;
    expect(await lease.syncStagePanes({
      panes: [{ paneId: '%3', cols: 65, rows: 58 }, { paneId: '%4', cols: 65, rows: 58 }],
      activePaneId: '%4',
    })).toBe(true);
    const stageCmd = controls[0].commands.find(c => c.includes('resize-window -t @2 -x 131 -y 58'));
    expect(stageCmd).toContain('resize-pane -Z');
    expect(stageCmd).toContain('select-pane -t %4');
    expect(stageCmd).toContain("select-layout -t @2 '");
    // Stage override never overwrites tile @anymux_layout_ratios
    expect(controls[0].commands.filter(c => c.includes('@anymux_layout_ratios'))).toHaveLength(ratioWritesBefore);

    // Restoring with panes:null returns to saved 30:90 ratio
    expect(await lease.syncStagePanes({ panes: null, restoreTile: { cols: 121, rows: 40 } })).toBe(true);
    const restoreCmd = controls[0].commands.find(c => c.includes('resize-window -t @2 -x 121 -y 40'));
    expect(restoreCmd).toContain('121x40,0,0{30x40,0,0,3,90x40,31,0,4}');

    lease.close();
    pool.dispose();
  });

  it('snapshots only visiblePanes on subscribeWindow, defers pre-zoom unmute snapshot to avoid double-snapshot, and falls back after 200ms', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    setWindowSpec({ cols: 160, rows: 48, zoomed: true, activePaneId: '%3' });
    const frames = [];
    const lease = await pool.subscribeWindow(
      { ...target, visiblePanesMode: 'active' },
      f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    expect(frames.filter(f => f.kind === 'snapshot').map(f => f.paneId)).toEqual(['%3']);
    expect(controls[0].commands).toContain("refresh-client -A '%4:off'");

    // Case 1: setPaneFocus(deferSnapshot: true) followed by zoomPane -> single snapshot at zoomed size
    frames.length = 0;
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text === 'select-pane -t %4') setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: '%4' });
      else if (text === 'resize-pane -Z -t %4') setWindowSpec({ cols: 160, rows: 48, zoomed: true, activePaneId: '%4' });
      return origCmd(text, opts);
    };
    await lease.setPaneFocus({ paneId: '%4', visiblePaneIds: ['%4'], deferSnapshot: true });
    expect(frames.filter(f => f.kind === 'snapshot')).toHaveLength(0);
    await lease.zoomPane('%4', true);
    await new Promise(r => setTimeout(r, 230));
    const snapsFor4 = frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4');
    expect(snapsFor4).toHaveLength(1);

    // Case 2: setPaneFocus(deferSnapshot: true) without subsequent zoomPane -> fallback snapshots after ~200ms
    frames.length = 0;
    await lease.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'], deferSnapshot: true });
    expect(frames.filter(f => f.kind === 'snapshot')).toHaveLength(0);
    await new Promise(r => setTimeout(r, 230));
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%3')).toHaveLength(1);

    // Case 3: setPaneFocus(deferSnapshot: true) followed by syncStagePanes(allExact) immediately snapshots unsynced stage panes
    frames.length = 0;
    setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: '%3' });
    await lease.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3', '%4'], deferSnapshot: true });
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4')).toHaveLength(0);
    await lease.syncStagePanes({
      panes: [{ paneId: '%3', cols: 80, rows: 48 }, { paneId: '%4', cols: 79, rows: 48 }],
      activePaneId: '%3',
    });
    await new Promise(r => setTimeout(r, 15));
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4')).toHaveLength(1);

    lease.close();
    pool.dispose();
  });

  it('waits for DEC 2026 synchronized redraw settle on zoom-expand before snapshotting, and cancels superseded settles', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    setWindowSpec({ cols: 160, rows: 48, zoomed: true, activePaneId: '%3' });
    const frames = [];
    const lease = await pool.subscribeWindow(
      { ...target, visiblePanesMode: 'active' },
      f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    frames.length = 0;

    const snapPanes = [];
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text === 'select-pane -t %4') setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: '%4' });
      else if (text === 'resize-pane -Z -t %4') setWindowSpec({ cols: 160, rows: 48, zoomed: true, activePaneId: '%4' });
      else if (text === 'select-pane -t %3') setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: '%3' });
      else if (text === 'resize-pane -Z -t %3') setWindowSpec({ cols: 160, rows: 48, zoomed: true, activePaneId: '%3' });
      if (text.includes('capture-pane -Q -p -t ')) {
        const m = /capture-pane -Q -p -t (%\d+)/.exec(text);
        if (m) snapPanes.push(m[1]);
      }
      return origCmd(text, opts);
    };

    // Start zooming into %4 and stream DEC 2026 synchronized redraw start (\x1b[?2026h)
    const zoom4Promise = lease.zoomPane('%4', true);
    await new Promise(r => setTimeout(r, 20));
    expect(controls[0].commands).toContain("refresh-client -A '%4:on'");
    controls[0].emit('output', '%4', Buffer.from('\x1b[?2026hpartial-tui-redraw'));
    await new Promise(r => setTimeout(r, 40));
    // Must still be waiting for \x1b[?2026l before running capture-pane
    expect(snapPanes).toEqual([]);

    // Finish DEC 2026 synchronized redraw -> capture-pane runs right after syncEndMs
    controls[0].emit('output', '%4', Buffer.from('done\x1b[?2026l'));
    expect(await zoom4Promise).toBe(true);
    expect(snapPanes).toEqual(['%4']);
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4')).toHaveLength(1);

    // Case 2: Return to %3 first, then rapidly switch %4 -> %3 while %4 is waiting in settle
    await lease.zoomPane('%3', true);
    snapPanes.length = 0;
    frames.length = 0;
    const zoom4Stale = lease.zoomPane('%4', true);
    await new Promise(r => setTimeout(r, 15));
    const zoom3Wins = lease.zoomPane('%3', true);
    await new Promise(r => setTimeout(r, 15));
    controls[0].emit('output', '%3', Buffer.from('\x1b[?2026h%3-ok\x1b[?2026l'));
    await Promise.all([zoom4Stale, zoom3Wins]);
    expect(snapPanes).toEqual(['%3']);
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%4')).toHaveLength(0);
    expect(frames.filter(f => f.kind === 'snapshot' && f.paneId === '%3')).toHaveLength(1);

    lease.close();
    pool.dispose();
  });

  it('serializes rapid zoom transitions A -> B -> A without leaving tmux unzoomed, skipping A, or leaking mutes', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    let liveZoomed = true;
    let liveActive = '%3';
    setWindowSpec({ cols: 160, rows: 48, zoomed: true, activePaneId: '%3' });
    const frames = [];
    const lease = await pool.subscribeWindow(
      { ...target, visiblePanesMode: 'active' },
      f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    frames.length = 0;

    const origCmd = controls[0].command.bind(controls[0]);
    const zoomSeq = [];
    const panesFor = (activeId, zoomed) => [
      { id: '%3', index: 0, x: 0, y: 0, width: (zoomed && activeId === '%3') ? 160 : 80, height: 48, command: 'zsh', label: 'left', cwd: '/repo/a' },
      { id: '%4', index: 1, x: (zoomed && activeId === '%4') ? 0 : 81, y: 0, width: (zoomed && activeId === '%4') ? 160 : 79, height: 48, command: 'claude', label: 'right', cwd: '/repo/b' },
    ];
    controls[0].command = async (text, opts) => {
      if (text.startsWith('select-pane -t ')) {
        const id = text.slice('select-pane -t '.length);
        zoomSeq.push(`select:${id}`);
        await new Promise(r => setTimeout(r, 8));
        liveActive = id;
        liveZoomed = false;
        setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: id, panes: panesFor(id, false) });
      } else if (text.startsWith('resize-pane -Z -t ')) {
        const id = text.slice('resize-pane -Z -t '.length);
        zoomSeq.push(`zoom:${id}`);
        await new Promise(r => setTimeout(r, 8));
        liveZoomed = !liveZoomed;
        setWindowSpec({ cols: 160, rows: 48, zoomed: liveZoomed, activePaneId: id, panes: panesFor(id, liveZoomed) });
      }
      return origCmd(text, opts);
    };

    // Rapid A(%3) -> B(%4) -> back to A(%3) while %4 is settling
    const zoomB = lease.zoomPane('%4', true);
    await new Promise(r => setTimeout(r, 20));
    await lease.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'], deferSnapshot: true });
    const zoomA = lease.zoomPane('%3', true);
    await new Promise(r => setTimeout(r, 25));
    controls[0].emit('output', '%3', Buffer.from('\x1b[?2026h%3-final\x1b[?2026l'));
    await Promise.all([zoomB, zoomA]);

    expect(liveActive).toBe('%3');
    expect(liveZoomed).toBe(true);
    // Strict serialization: select:%4 -> zoom:%4 must complete before select:%3 -> zoom:%3 starts
    expect(zoomSeq).toEqual(['select:%4', 'zoom:%4', 'select:%3', 'zoom:%3']);
    // Superseded %4 stays muted and never leaks unmuted
    expect(controls[0].commands.at(-1) === "refresh-client -A '%4:on'").toBe(false);
    const snap3 = frames.filter(f => f.kind === 'snapshot' && f.paneId === '%3');
    expect(snap3.length).toBeGreaterThanOrEqual(1);
    expect(snap3.at(-1)).toMatchObject({ cols: 160, rows: 48 });

    lease.close();
    pool.dispose();
  });

  it('uses zoomSnapshotHistoryLines (250) on zoomPane switches while keeping -S -2000 on initial subscribe and preserving expanded history', async () => {
    const controls = [];
    let liveActive = '%3';
    let liveZoomed = true;
    const panesFor = (activeId, zoomed) => [
      { id: '%3', index: 0, x: 0, y: 0, width: (zoomed && activeId === '%3') ? 160 : 80, height: 48, command: 'zsh', label: 'left', cwd: '/repo/a' },
      { id: '%4', index: 1, x: (zoomed && activeId === '%4') ? 0 : 81, y: 0, width: (zoomed && activeId === '%4') ? 160 : 79, height: 48, command: 'claude', label: 'right', cwd: '/repo/b' },
    ];
    const pool = new ControlPool({
      tmux: {
        run: async argv => {
          if (argv[0] === 'list-panes') {
            return makeWindowListOutput({ cols: 160, rows: 48, zoomed: liveZoomed, activePaneId: liveActive, panes: panesFor(liveActive, liveZoomed) });
          }
          if (argv[0] === 'display-message') return '2|1|1';
          if (argv[0] === 'list-clients') return '$1|441\n';
          throw new Error(`unexpected: ${argv.join(' ')}`);
        },
      },
      workspace: { invalidate() {} },
      dedicatedInputChannel: false,
      outputBatchMs: 0,
      zoomSettleMaxMs: 0,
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
            if (text.startsWith('select-pane -t ')) {
              liveActive = text.slice('select-pane -t '.length);
              liveZoomed = false;
              return Buffer.alloc(0);
            }
            if (text.startsWith('resize-pane -Z -t ')) {
              liveActive = text.slice('resize-pane -Z -t '.length);
              liveZoomed = !liveZoomed;
              return Buffer.alloc(0);
            }
            if (text.includes('capture-pane -Q -p -t ')) {
              const paneId = /capture-pane -Q -p -t (%\d+)/.exec(text)[1];
              const snap = Buffer.from(JSON.stringify({
                version: 1, instanceId: '99:100', windowId: '@2', paneId, cols: 160, rows: 48,
                historyLines: 250, historyTotal: 600,
                dataBase64: Buffer.from(`\x1bcSNAP-${paneId}`).toString('base64'),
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
      { instanceId: '99:100', sessionId: '$1', windowId: '@2', visiblePanesMode: 'active' },
      f => frames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    const ctrl = controls[0];
    // Initial subscribe keeps -S -2000 for %3
    expect(ctrl.commands.some(c => c.includes('capture-pane -Q -p -t %3 -S -2000'))).toBe(true);

    // Zoom switching to %4 uses compact 250-line snapshot (no -S -2000)
    ctrl.commands.length = 0;
    await lease.setPaneFocus({ paneId: '%4', visiblePaneIds: ['%4'], deferSnapshot: true });
    expect(await lease.zoomPane('%4', true)).toBe(true);
    const snapCmds4 = ctrl.commands.filter(c => c.includes('capture-pane -Q -p -t %4'));
    expect(snapCmds4).toEqual(['capture-pane -Q -p -t %4']);

    // Expanding scrollback updates expandedHistoryLines and is preserved across later zoom switches
    expect(await lease.resync({ paneId: '%4', forceSnapshot: true, historyLines: 5000 })).toBe(true);
    expect(ctrl.commands.some(c => c.includes('capture-pane -Q -p -t %4 -S -5000'))).toBe(true);

    ctrl.commands.length = 0;
    await lease.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3'], deferSnapshot: true });
    expect(await lease.zoomPane('%3', true)).toBe(true);
    expect(ctrl.commands.filter(c => c.includes('capture-pane -Q -p -t %3'))).toEqual(['capture-pane -Q -p -t %3']);

    ctrl.commands.length = 0;
    await lease.setPaneFocus({ paneId: '%4', visiblePaneIds: ['%4'], deferSnapshot: true });
    expect(await lease.zoomPane('%4', true)).toBe(true);
    expect(ctrl.commands.some(c => c.includes('capture-pane -Q -p -t %4 -S -5000'))).toBe(true);

    lease.close();
    pool.dispose();
  });

  it('clears warm-entry idle timer on reuse, disposes after final disconnect, and evicts idle sessions before CONNECTION_LIMIT', async () => {
    vi.useFakeTimers();
    const { pool, controls, target } = makeFixture({
      idleMs: 100,
      maxSessions: 1,
      windowIdForSession: sid => (sid === '$2' ? '@5' : '@2'),
    });
    try {
      const lease1 = await pool.subscribeWindow(target, () => {});
      expect(pool.entries.size).toBe(1);
      lease1.close();
      expect(pool.entries.size).toBe(1);

      // Reuse warm entry before idleMs elapses: timer must be cleared so it does not leak.
      await vi.advanceTimersByTimeAsync(50);
      const lease2 = await pool.subscribeWindow(target, () => {});
      await vi.advanceTimersByTimeAsync(200);
      expect(controls[0].disposed).toBeFalsy();
      expect(pool.entries.size).toBe(1);

      // Closing final subscriber must still schedule idle disposal cleanly.
      lease2.close();
      await vi.advanceTimersByTimeAsync(110);
      expect(controls[0].disposed).toBe(true);
      expect(pool.entries.size).toBe(0);

      // At maxSessions=1, an idle entry must be evicted when another session arrives.
      const leaseA = await pool.subscribeWindow(target, () => {});
      leaseA.close();
      expect(pool.entries.size).toBe(1);
      const entryA = [...pool.entries.values()][0];
      expect(entryA.control.disposed).toBeFalsy();

      const otherTarget = { instanceId: '99:100', sessionId: '$2', windowId: '@5' };
      const origRun = pool.tmux.run;
      pool.tmux.run = async (args) => {
        const res = await origRun(args);
        return typeof res === 'string' && args.some(a => String(a).includes('@5'))
          ? res.replaceAll('$1', '$2').replaceAll('@2', '@5')
          : res;
      };
      const leaseB = await pool.subscribeWindow(otherTarget, () => {});
      expect(entryA.control.disposed).toBe(true);
      expect(pool.entries.size).toBe(1);

      // When all sessions are active (none idle), maxSessions still throws CONNECTION_LIMIT.
      await expect(pool.subscribeWindow(target, () => {})).rejects.toMatchObject({ code: 'CONNECTION_LIMIT' });
      leaseB.close();
    } finally {
      pool.dispose();
      vi.useRealTimers();
    }
  });

  it('cleans paneRings, programScanners, inputQueues on pane close and clears inputLedger + queued bytes on subscriber disconnect', async () => {
    const { pool, controls, target } = makeFixture();
    const unsubProgram = pool.onProgramStatus(() => {});
    try {
      const pendingSendKeys = [];
      const lease1 = await pool.subscribeWindow(target, () => {});
      const lease2 = await pool.subscribeWindow(target, () => {});
      const ctrl = controls[0];
      const origCmd = ctrl.command.bind(ctrl);
      ctrl.command = async (line, opts) => {
        if (line.startsWith('send-keys -H ')) {
          ctrl.commands.push(line);
          return new Promise((resolve) => pendingSendKeys.push({ line, resolve }));
        }
        return origCmd(line, opts);
      };

      const entry = [...pool.entries.values()][0];
      const ws = entry.windowSources.get('@2');
      ctrl.emit('output', '%4', Buffer.from('hello'));
      expect(entry.programScanners.has('%4')).toBe(true);
      expect(ws.paneRings.has('%4')).toBe(true);

      // Under Option A, lease1 (earliest active subscriber) owns %3: hold one send-keys in flight, queue a second, then disconnect lease1.
      const p1 = lease1.input('%3', 'A', { clientId: 'cli-1', seq: 1 });
      const p2 = lease1.input('%3', 'B', { clientId: 'cli-1', seq: 2 });
      expect(ws.inputLedger.lastSeq('cli-1', '%3')).toBe(2);
      expect(ws.inputQueues.get('%3').chunks).toHaveLength(1);

      lease1.close();
      expect(await p2).toBe(false);
      expect(ws.inputLedger.lastSeq('cli-1', '%3')).toBeNull();
      expect(ws.inputQueues.get('%3').chunks).toHaveLength(0);
      expect(ws.inputQueues.get('%3').queuedBytes).toBe(0);

      pendingSendKeys.shift().resolve(Buffer.alloc(0));
      await p1;

      // Simulate %4 closing in tmux layout reconciliation.
      const origRun = pool.tmux.run;
      pool.tmux.run = async (args) => {
        const out = await origRun(args);
        return out
          .split('\n')
          .filter((line) => !line.includes('%4'))
          .map((line) => (line.startsWith('W=:=') ? line.replace(/\{[^}]+\}/, '120x36,0,0,3') : line))
          .join('\n');
      };
      ctrl.emit('notification', '%layout-change @2 120x36,0,0,3');
      await vi.waitFor(() => expect(ws.paneStates.has('%4')).toBe(false));
      expect(ws.paneRings.has('%4')).toBe(false);
      expect(entry.programScanners.has('%4')).toBe(false);
      expect(ws.inputQueues.has('%4')).toBe(false);

      lease2.close();
    } finally {
      unsubProgram();
      pool.dispose();
    }
  });

  it('yields soloClient and zoom authority to mobile when desktop goes passive while preserving live output and mobile paneOwners across visibility restore', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    let liveZoomed = false;
    let liveActive = '%3';
    setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: '%3' });
    const desktopFrames = [];
    const mobileFrames = [];

    const desktop = await pool.subscribeWindow(target, f => desktopFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.startsWith('resize-pane -Z -t ')) {
        liveActive = text.slice('resize-pane -Z -t '.length);
        liveZoomed = !liveZoomed;
        setWindowSpec({ cols: 160, rows: 48, zoomed: liveZoomed, activePaneId: liveActive });
      }
      return origCmd(text, opts);
    };

    const mobile = await pool.subscribeWindow(
      { ...target, device: 'mobile', paneId: '%4', visiblePanesMode: 'active' },
      f => mobileFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    expect(mobileFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({
      sizeLease: 'follow-peer',
      inputAllowed: true,
      soloClient: false,
    });
    expect(desktopFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({
      sizeLease: 'owner',
      inputAllowed: true,
      soloClient: false,
    });

    // Desktop loses focus -> passive yields owner + soloClient:true to mobile while staying visible
    await desktop.setActivity('passive');
    expect(mobileFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({
      sizeLease: 'owner',
      inputAllowed: true,
      soloClient: true,
    });
    expect(desktopFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({
      sizeLease: 'observer',
      inputAllowed: false,
    });

    // Mobile can now zoom %4 to full phone width!
    expect(await mobile.zoomPane('%4', true)).toBe(true);
    expect(liveZoomed).toBe(true);
    expect(liveActive).toBe('%4');

    // Passive desktop still receives live output frames for visible panes
    const outputBefore = desktopFrames.filter(f => f.kind === 'output').length;
    controls[0].emit('output', '%4', Buffer.from('hello-passive'));
    await new Promise(r => setTimeout(r, 10));
    expect(desktopFrames.filter(f => f.kind === 'output').length).toBeGreaterThan(outputBefore);

    // Desktop returns active -> both desktop (%3) and mobile (%4) remain interactive peers
    await desktop.setActivity('active');
    expect(desktopFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({
      sizeLease: 'owner',
      inputAllowed: true,
      soloClient: false,
    });
    const mobileReadyAfterActive = mobileFrames.filter(f => f.type === 'ready').at(-1);
    expect(mobileReadyAfterActive).toMatchObject({
      sizeLease: 'follow-peer',
      inputAllowed: true,
      soloClient: false,
    });
    expect(mobileReadyAfterActive.paneLeases['%4']?.inputAllowed).toBe(true);

    // Desktop visibility(false) -> visibility(true) preserves mobile's %4 paneOwner without locking mobile out
    await desktop.visibility(false);
    await desktop.visibility(true);
    const mobileAfterVisRestore = mobileFrames.filter(f => f.type === 'ready').at(-1);
    expect(mobileAfterVisRestore.sizeLease).toBe('follow-peer');
    expect(mobileAfterVisRestore.inputAllowed).toBe(true);
    expect(mobileAfterVisRestore.paneLeases['%4']?.inputAllowed).toBe(true);

    mobile.close();
    desktop.close();
    pool.dispose();
  });

  it('preserves desktop input on unallocated panes when mobile claims size via takeover({ paneId, claimSize: true })', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    let liveZoomed = false;
    let liveActive = '%3';
    setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: '%3' });
    const desktopFrames = [];
    const mobileFrames = [];

    const desktop = await pool.subscribeWindow(target, f => desktopFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.startsWith('resize-pane -Z -t ')) {
        liveActive = text.slice('resize-pane -Z -t '.length);
        liveZoomed = !liveZoomed;
        setWindowSpec({ cols: 160, rows: 48, zoomed: liveZoomed, activePaneId: liveActive });
      }
      return origCmd(text, opts);
    };
    const mobile = await pool.subscribeWindow(
      { ...target, device: 'mobile', paneId: '%4', visiblePanesMode: 'active' },
      f => mobileFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );

    await mobile.takeover({ paneId: '%4', claimSize: true });
    const mobileReady = mobileFrames.filter(f => f.type === 'ready').at(-1);
    const desktopReady = desktopFrames.filter(f => f.type === 'ready').at(-1);
    expect(mobileReady).toMatchObject({ sizeLease: 'owner', sizeOverridden: true, inputAllowed: true });
    expect(mobileReady.paneLeases['%4']?.inputAllowed).toBe(true);
    // Desktop must NOT be kicked into observer — it stays follow-peer with inputAllowed on %3!
    expect(desktopReady).toMatchObject({ sizeLease: 'follow-peer', inputAllowed: true });
    expect(desktopReady.paneLeases['%3']?.inputAllowed).toBe(true);
    expect(await desktop.input('%3', Buffer.from('ls\n'))).toBe(true);
    expect(await mobile.zoomPane('%4', true)).toBe(true);

    // Desktop proactively grabs size back via claimSize: true -> clears mobile override & unzooms tmux cleanly
    await desktop.takeover({ paneId: '%3', claimSize: true });
    const desktopAfterReclaim = desktopFrames.filter(f => f.type === 'ready').at(-1);
    const mobileAfterReclaim = mobileFrames.filter(f => f.type === 'ready').at(-1);
    expect(desktopAfterReclaim).toMatchObject({ sizeLease: 'owner', inputAllowed: true });
    expect(desktopAfterReclaim.sizeOverridden).toBeUndefined();
    expect(mobileAfterReclaim).toMatchObject({ sizeLease: 'follow-peer', inputAllowed: true });
    expect(mobileAfterReclaim.sizeOverridden).toBeUndefined();
    expect(mobileAfterReclaim.paneLeases['%4']?.inputAllowed).toBe(true);
    expect(liveZoomed).toBe(false);

    // Full-window mobile takeover leaves no stale sizeOwnerOverride when desktop grabs back a single pane
    await mobile.takeover();
    expect(mobileFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', inputAllowed: true });
    expect(mobileFrames.filter(f => f.type === 'ready').at(-1).sizeOverridden).toBeUndefined();
    await desktop.takeover({ paneId: '%3' });
    expect(desktopFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'owner', inputAllowed: true });
    expect(mobileFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({ sizeLease: 'follow-peer', inputAllowed: true });
    expect(mobileFrames.filter(f => f.type === 'ready').at(-1).sizeOverridden).toBeUndefined();

    mobile.close();
    desktop.close();
    pool.dispose();
  });

  it('reconciles multi-client viewport demands by synthesizing exact layout, keeping same-pane zoom, and restoring persisted @anymux_saved_tile_layout', async () => {
    const ninePanes = Array.from({ length: 9 }, (_, i) => ({
      id: `%${100 + i}`,
      index: i,
      x: i === 0 ? 0 : 75 + (i - 1) * 6,
      y: 0,
      width: i === 0 ? 74 : 5,
      height: 18,
      command: 'agy',
      label: `p${i}`,
      cwd: '/repo',
    }));
    const { pool, controls, target, setWindowSpec } = makeFixture();
    let currentSpec = {
      cols: 122,
      rows: 18,
      zoomed: true,
      activePaneId: '%100',
      panes: ninePanes,
    };
    setWindowSpec(currentSpec);

    const desktopFrames = [];
    const mobileFrames = [];
    const desktop = await pool.subscribeWindow(
      { ...target, paneId: '%100', visiblePanesMode: 'active' },
      f => desktopFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.includes('resize-pane -Z') && !text.includes('select-layout')) {
        currentSpec = { ...currentSpec, zoomed: !currentSpec.zoomed };
        setWindowSpec(currentSpec);
      } else if (text.includes('select-layout')) {
        currentSpec = { ...currentSpec, zoomed: false };
        setWindowSpec(currentSpec);
      }
      return origCmd(text, opts);
    };

    // Case 1: Desktop Cockpit (%100) + Mobile ALSO on %100 -> stays zoomed!
    await desktop.setViewportDemand({ mode: 'spatial', panes: [{ paneId: '%100', cols: 180, rows: 70 }] });
    const mobile = await pool.subscribeWindow(
      { ...target, device: 'mobile', paneId: '%100', visiblePanesMode: 'active' },
      f => mobileFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    await mobile.setViewportDemand({ mode: 'mobile', panes: [{ paneId: '%100', cols: 46, rows: 32 }] });
    expect(currentSpec.zoomed).toBe(true);

    // Case 2: Mobile switches to %105 -> synthesizes exact multi-client stage layout (180x70 + 46x32)
    // and persists @anymux_saved_tile_layout without overwriting @anymux_layout_ratios
    const ratioWritesBefore = controls[0].commands.filter(c => c.includes('@anymux_layout_ratios')).length;
    await mobile.setPaneFocus({ paneId: '%105', visiblePaneIds: ['%105'] });
    await mobile.setViewportDemand({ mode: 'mobile', panes: [{ paneId: '%105', cols: 46, rows: 32 }] });
    const synthCmd = controls[0].commands.find(c => c.includes('resize-window -t @2') && c.includes("select-layout -t @2 '"));
    expect(synthCmd).toBeTruthy();
    expect(synthCmd).toContain('resize-pane -Z');
    expect(controls[0].commands.some(c => c.includes('@anymux_saved_tile_layout'))).toBe(true);
    expect(controls[0].commands.filter(c => c.includes('@anymux_layout_ratios'))).toHaveLength(ratioWritesBefore);

    // Case 3: Desktop switches to tile mode -> restores saved tile layout
    controls[0].commands.length = 0;
    await desktop.setViewportDemand({ mode: 'tile', panes: null });
    expect(controls[0].commands.some(c => c.includes('resize-window -t @2 -x 122 -y 18') && c.includes("select-layout -t @2 '"))).toBe(true);

    mobile.close();
    desktop.close();
    pool.dispose();
  });

  it('supports pure pane-level concurrency across Swift + Web + Mobile with independent typing, unclaimed pane auto-claim, and 3-way layout synthesis', async () => {
    const ninePanes = Array.from({ length: 9 }, (_, i) => ({
      id: `%${100 + i}`,
      index: i,
      x: i === 0 ? 0 : 75 + (i - 1) * 6,
      y: 0,
      width: i === 0 ? 74 : 5,
      height: 18,
      command: 'agy',
      label: `p${i}`,
      cwd: '/repo',
    }));
    const { pool, controls, target, setWindowSpec } = makeFixture();
    let currentSpec = { cols: 122, rows: 18, zoomed: false, activePaneId: '%100', panes: ninePanes };
    setWindowSpec(currentSpec);

    const swiftFrames = [];
    const webFrames = [];
    const mobileFrames = [];

    const swift = await pool.subscribeWindow(
      { ...target, device: 'desktop', paneId: '%100', visiblePanesMode: 'active' },
      f => swiftFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    const web = await pool.subscribeWindow(
      { ...target, device: 'desktop', paneId: '%101', visiblePanesMode: 'active' },
      f => webFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    const mobile = await pool.subscribeWindow(
      { ...target, device: 'mobile', paneId: '%102', visiblePanesMode: 'active' },
      f => mobileFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );

    // All three clients own their respective panes simultaneously and are blocked only on peers' panes.
    expect(await swift.input('%100', 'swift\n')).toBe(true);
    expect(await web.input('%101', 'web\n')).toBe(true);
    expect(await mobile.input('%102', 'mobile\n')).toBe(true);
    expect(await swift.input('%101', 'no')).toBe(false);
    expect(await web.input('%100', 'no')).toBe(false);
    expect(await mobile.input('%100', 'no')).toBe(false);

    // Unclaimed pane %103 is open to any active client; typing into %103 auto-claims %103 for Web and frees %101.
    expect(webFrames.filter(f => f.type === 'ready').at(-1).paneLeases['%103']).toMatchObject({
      owner: true,
      inputAllowed: true,
      claimed: false,
    });
    expect(await web.input('%103', 'claim\n')).toBe(true);
    await new Promise(r => setTimeout(r, 15));
    expect(await swift.input('%103', 'no')).toBe(false);
    expect(await swift.input('%101', 'now-free\n')).toBe(true);

    // Switch Swift back to %100 cleanly so Swift=%100, Web=%103, Mobile=%102
    const selectBefore = controls[0].commands.filter(c => c.startsWith('select-pane')).length;
    await swift.selectPane('%100');
    expect(controls[0].commands.filter(c => c.startsWith('select-pane')).length).toBe(selectBefore);

    // 3-way viewport demands synthesize exact dimensions for all three owned panes simultaneously!
    controls[0].commands.length = 0;
    await swift.setViewportDemand({ mode: 'spatial', panes: [{ paneId: '%100', cols: 180, rows: 70 }] });
    await web.setViewportDemand({ mode: 'spatial', panes: [{ paneId: '%103', cols: 140, rows: 50 }] });
    await mobile.setViewportDemand({ mode: 'mobile', panes: [{ paneId: '%102', cols: 46, rows: 32 }] });
    const synthCmd = controls[0].commands.filter(c => c.includes('resize-window -t @2') && c.includes("select-layout -t @2 '")).at(-1);
    expect(synthCmd).toBeTruthy();
    expect(synthCmd).toContain('180x');
    expect(synthCmd).toContain('140x');
    expect(synthCmd).toContain('46x');

    mobile.close();
    web.close();
    swift.close();
    pool.dispose();
  });

  it('auto-unlocks a conflicted pane when its holder goes passive and supports multi-pane stage split claims alongside another client', async () => {
    const fourPanes = [
      { id: '%3', index: 0, x: 0, y: 0, width: 40, height: 48, command: 'zsh', label: 'p1', cwd: '/a' },
      { id: '%4', index: 1, x: 41, y: 0, width: 40, height: 48, command: 'claude', label: 'p2', cwd: '/b' },
      { id: '%5', index: 2, x: 82, y: 0, width: 40, height: 48, command: 'codex', label: 'p3', cwd: '/c' },
      { id: '%6', index: 3, x: 123, y: 0, width: 37, height: 48, command: 'agy', label: 'p4', cwd: '/d' },
    ];
    const { pool, target, setWindowSpec } = makeFixture();
    setWindowSpec({ cols: 160, rows: 48, zoomed: false, activePaneId: '%3', panes: fourPanes });

    const swiftFrames = [];
    const chromeFrames = [];
    const swift = await pool.subscribeWindow(
      { ...target, device: 'desktop', paneId: '%3', visiblePanesMode: 'active' },
      f => swiftFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    // Swift opens 2-pane Cockpit stage split [%3, %4]
    await swift.setPaneFocus({ paneId: '%3', visiblePaneIds: ['%3', '%4'] });

    // Chrome lands on %3 -> blocked on %3 and %4, free on %5 and %6
    const chrome = await pool.subscribeWindow(
      { ...target, device: 'desktop', paneId: '%3', visiblePanesMode: 'active' },
      f => chromeFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    expect(await chrome.input('%3', 'no')).toBe(false);
    expect(await chrome.input('%4', 'no')).toBe(false);
    expect(await swift.input('%3', 'ok')).toBe(true);
    expect(await swift.input('%4', 'ok')).toBe(true);

    // Chrome switches to free %5 -> claims %5 with zero takeover while Swift keeps BOTH %3 and %4
    await chrome.selectPane('%5');
    expect(await chrome.input('%5', 'ok')).toBe(true);
    expect(await swift.input('%3', 'ok')).toBe(true);
    expect(await swift.input('%4', 'ok')).toBe(true);
    expect(await swift.input('%5', 'no')).toBe(false);

    // Chrome peeks back at %3 (read-only), then Swift goes passive -> Chrome automatically unlocks and claims %3!
    await chrome.selectPane('%3');
    expect(await chrome.input('%3', 'no')).toBe(false);
    await swift.setActivity('passive');
    expect(await chrome.input('%3', 'unlocked\n')).toBe(true);
    expect(chromeFrames.filter(f => f.type === 'ready').at(-1)).toMatchObject({
      sizeLease: 'owner',
      soloClient: true,
      inputAllowed: true,
    });

    chrome.close();
    swift.close();
    pool.dispose();
  });

  it('mutes background parked subscribers after backgroundMuteDelayMs and recovers with compact 250-line snapshot on foreground restore', async () => {
    vi.useFakeTimers();
    const { pool, controls, target, setWindowSpec } = makeFixture({ backgroundMuteDelayMs: 30 });
    setWindowSpec({
      cols: 80,
      rows: 48,
      zoomed: false,
      activePaneId: '%3',
      panes: [{ id: '%3', index: 0, x: 0, y: 0, width: 80, height: 48, command: 'zsh', label: 'only', cwd: '/repo/a' }],
    });
    const firstFrames = [];
    const secondFrames = [];
    try {
      const first = await pool.subscribeWindow(target, f => firstFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));

      // Before 30ms grace expires, parked subscriber remains warm and receives 0x01 output.
      await first.visibility(true, { background: true });
      await vi.advanceTimersByTimeAsync(15);
      expect(controls[0].commands.some(c => c === "refresh-client -A '%3:off'")).toBe(false);
      controls[0].emit('output', '%3', Buffer.from('warm-before-mute'));
      expect(firstFrames.filter(f => f.kind === 'output').at(-1)?.data.toString()).toBe('warm-before-mute');

      // After 30ms grace expires, parked subscriber stops receiving 0x01 and mutes tmux pane via refresh-client -A '%3:off'.
      await vi.advanceTimersByTimeAsync(20);
      expect(controls[0].commands.some(c => c === "refresh-client -A '%3:off'")).toBe(true);
      const outCountMuted = firstFrames.filter(f => f.kind === 'output').length;
      controls[0].emit('output', '%3', Buffer.from('dropped-while-muted'));
      expect(firstFrames.filter(f => f.kind === 'output')).toHaveLength(outCountMuted);

      // Foreground restore unmutes and recovers with compact 250-line snapshot (no -S -2000 splice) and resumes 0x01 output.
      controls[0].commands.length = 0;
      const snapsBeforeRestore = firstFrames.filter(f => f.kind === 'snapshot').length;
      await first.visibility(true, { background: false });
      const restoreSnaps = controls[0].commands.filter(c => c.includes('capture-pane'));
      expect(restoreSnaps).toEqual(['capture-pane -Q -p -t %3']);
      expect(firstFrames.filter(f => f.kind === 'snapshot')).toHaveLength(snapsBeforeRestore + 1);
      controls[0].emit('output', '%3', Buffer.from('warm-after-restore'));
      expect(firstFrames.filter(f => f.kind === 'output').at(-1)?.data.toString()).toBe('warm-after-restore');

      // When another foreground subscriber keeps %3 unmuted in tmux, background mute still drops 0x01 for first
      // and foreground restore still re-syncs first via compact 250-line snapshot without re-snapshotting second.
      const second = await pool.subscribeWindow(target, f => secondFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f));
      const secondSnapsInitial = secondFrames.filter(f => f.kind === 'snapshot').length;
      controls[0].commands.length = 0;

      await first.visibility(true, { background: true });
      await vi.advanceTimersByTimeAsync(35);
      expect(controls[0].commands.some(c => c === "refresh-client -A '%3:off'")).toBe(false);

      const firstOutCountWhileShared = firstFrames.filter(f => f.kind === 'output').length;
      controls[0].emit('output', '%3', Buffer.from('only-second-gets-this'));
      expect(firstFrames.filter(f => f.kind === 'output')).toHaveLength(firstOutCountWhileShared);
      expect(secondFrames.filter(f => f.kind === 'output').at(-1)?.data.toString()).toBe('only-second-gets-this');

      controls[0].commands.length = 0;
      const firstSnapsBeforeSharedRestore = firstFrames.filter(f => f.kind === 'snapshot').length;
      await first.visibility(true, { background: false });
      expect(controls[0].commands.filter(c => c.includes('capture-pane'))).toEqual(['capture-pane -Q -p -t %3']);
      expect(firstFrames.filter(f => f.kind === 'snapshot')).toHaveLength(firstSnapsBeforeSharedRestore + 1);
      expect(secondFrames.filter(f => f.kind === 'snapshot')).toHaveLength(secondSnapsInitial);
      controls[0].emit('output', '%3', Buffer.from('both-get-this'));
      expect(firstFrames.filter(f => f.kind === 'output').at(-1)?.data.toString()).toBe('both-get-this');
      expect(secondFrames.filter(f => f.kind === 'output').at(-1)?.data.toString()).toBe('both-get-this');

      first.close();
      second.close();
    } finally {
      pool.dispose();
      vi.useRealTimers();
    }
  });

  it('defers narrow snapshot on multi-client mobile switch until layout redraw settles, and flushes immediately on allExact or no-op zoom', async () => {
    const ninePanes = Array.from({ length: 4 }, (_, i) => ({
      id: `%${100 + i}`,
      index: i,
      x: i === 0 ? 0 : 75 + (i - 1) * 6,
      y: 0,
      width: i === 0 ? 74 : 5,
      height: 18,
      command: 'agy',
      label: `p${i}`,
      cwd: '/repo',
    }));
    const { pool, controls, target, setWindowSpec } = makeFixture();
    let currentSpec = { cols: 122, rows: 18, zoomed: true, activePaneId: '%100', panes: ninePanes };
    setWindowSpec(currentSpec);

    const desktopFrames = [];
    const mobileFrames = [];
    const snapPanes = [];
    const desktop = await pool.subscribeWindow(
      { ...target, device: 'desktop', paneId: '%100', visiblePanesMode: 'active' },
      f => desktopFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.includes('select-layout')) {
        currentSpec = {
          ...currentSpec,
          zoomed: false,
          cols: 228,
          rows: 70,
          panes: currentSpec.panes.map((p) => {
            if (p.id === '%100') return { ...p, width: 180, height: 70 };
            if (p.id === '%102') return { ...p, width: 46, height: 32 };
            return p;
          }),
        };
        setWindowSpec(currentSpec);
      }
      if (text.includes('capture-pane -Q -p -t ')) {
        const m = /capture-pane -Q -p -t (%\d+)/.exec(text);
        if (m) snapPanes.push({ paneId: m[1], width: currentSpec.panes.find(p => p.id === m[1])?.width });
      }
      return origCmd(text, opts);
    };
    await desktop.setViewportDemand({ mode: 'spatial', panes: [{ paneId: '%100', cols: 180, rows: 70 }] });
    const mobile = await pool.subscribeWindow(
      { ...target, device: 'mobile', paneId: '%100', visiblePanesMode: 'active' },
      f => mobileFrames.push(Buffer.isBuffer(f) ? decodeBinaryFrame(f) : f),
    );
    await mobile.setViewportDemand({ mode: 'mobile', panes: [{ paneId: '%100', cols: 46, rows: 32 }] });

    // 1. Mobile switches from %100 -> %102 (narrow 5 cols): setPaneFocus(deferSnapshot: true) must NOT snapshot at 5 cols
    mobileFrames.length = 0;
    snapPanes.length = 0;
    await mobile.setPaneFocus({ paneId: '%102', visiblePaneIds: ['%102'], deferSnapshot: true });
    expect(mobileFrames.filter(f => f.kind === 'snapshot' && f.paneId === '%102')).toHaveLength(0);

    // 2. setViewportDemand synthesizes 46x32 and waits for DEC 2026 TUI redraw settle before capturing ONE snapshot at 46 cols
    const demandPromise = mobile.setViewportDemand({ mode: 'mobile', panes: [{ paneId: '%102', cols: 46, rows: 32 }] });
    await new Promise(r => setTimeout(r, 20));
    controls[0].emit('output', '%102', Buffer.from('\x1b[?2026hredrawing-at-46'));
    await new Promise(r => setTimeout(r, 40));
    expect(snapPanes.filter(s => s.paneId === '%102')).toHaveLength(0);

    controls[0].emit('output', '%102', Buffer.from('done\x1b[?2026l'));
    await demandPromise;
    await new Promise(r => setTimeout(r, 20));
    const snaps102 = mobileFrames.filter(f => f.kind === 'snapshot' && f.paneId === '%102');
    expect(snaps102).toHaveLength(1);
    expect(snaps102[0].cols).toBe(46);

    // 3. allExact multi-client demand after deferSnapshot flushes immediately without waiting 200ms fallback
    mobileFrames.length = 0;
    await mobile.setPaneFocus({ paneId: '%100', visiblePaneIds: ['%100'], deferSnapshot: true });
    await mobile.setPaneFocus({ paneId: '%102', visiblePaneIds: ['%102'], deferSnapshot: true });
    expect(mobileFrames.filter(f => f.kind === 'snapshot' && f.paneId === '%102')).toHaveLength(0);
    await mobile.setViewportDemand({ mode: 'mobile', panes: [{ paneId: '%102', cols: 46, rows: 32 }] });
    await new Promise(r => setTimeout(r, 20));
    expect(mobileFrames.filter(f => f.kind === 'snapshot' && f.paneId === '%102')).toHaveLength(1);

    // 4. Solo no-op zoomPane(true) after deferSnapshot (pane already active & zoomed) still delivers 1 snapshot immediately
    desktop.close();
    currentSpec = { ...currentSpec, zoomed: true, activePaneId: '%100' };
    setWindowSpec(currentSpec);
    mobileFrames.length = 0;
    await mobile.setPaneFocus({ paneId: '%100', visiblePaneIds: ['%100'], deferSnapshot: true });
    expect(mobileFrames.filter(f => f.kind === 'snapshot' && f.paneId === '%100')).toHaveLength(0);
    await mobile.zoomPane('%100', true);
    await new Promise(r => setTimeout(r, 20));
    expect(mobileFrames.filter(f => f.kind === 'snapshot' && f.paneId === '%100')).toHaveLength(1);

    mobile.close();
    pool.dispose();
  });

  it('preserves savedTileLayout across zoomed resizeWindow calls and restores it on zoomPane(false)', async () => {
    const { pool, controls, target, setWindowSpec } = makeFixture();
    const initialPanes = [
      { id: '%3', index: 0, x: 0, y: 0, width: 30, height: 40, command: 'zsh', label: 'left', cwd: '/a' },
      { id: '%4', index: 1, x: 31, y: 0, width: 90, height: 40, command: 'codex', label: 'right', cwd: '/b' },
    ];
    let currentSpec = { cols: 121, rows: 40, zoomed: false, activePaneId: '%3', panes: initialPanes };
    setWindowSpec(currentSpec);

    const lease = await pool.subscribeWindow(target, () => {});
    const origCmd = controls[0].command.bind(controls[0]);
    controls[0].command = async (text, opts) => {
      if (text.includes('resize-window -t @2 -x 131 -y 58')) {
        currentSpec = {
          cols: 131,
          rows: 58,
          zoomed: false,
          activePaneId: '%3',
          panes: [
            { id: '%3', index: 0, x: 0, y: 0, width: 65, height: 58, command: 'zsh', label: 'left', cwd: '/a' },
            { id: '%4', index: 1, x: 66, y: 0, width: 65, height: 58, command: 'codex', label: 'right', cwd: '/b' },
          ],
        };
        setWindowSpec(currentSpec);
      } else if (text.includes('resize-pane -Z -t %3')) {
        currentSpec = { ...currentSpec, zoomed: !currentSpec.zoomed, activePaneId: '%3' };
        setWindowSpec(currentSpec);
      } else if (text.startsWith('resize-window -t @2 -x 148 -y 63')) {
        currentSpec = { ...currentSpec, cols: 148, rows: 63 };
        setWindowSpec(currentSpec);
      } else if (text.startsWith("select-layout -t @2 '")) {
        const match = /select-layout -t @2 '([^']+)'/.exec(text);
        if (match) {
          currentSpec = {
            ...currentSpec,
            layoutBody: match[1].replace(/^[0-9a-fA-F]{4},/, ''),
            panes: [
              { id: '%3', index: 0, x: 0, y: 0, width: 37, height: 63, command: 'zsh', label: 'left', cwd: '/a' },
              { id: '%4', index: 1, x: 38, y: 0, width: 110, height: 63, command: 'codex', label: 'right', cwd: '/b' },
            ],
          };
          setWindowSpec(currentSpec);
        }
      }
      return origCmd(text, opts);
    };

    expect(await lease.syncStagePanes({
      panes: [{ paneId: '%3', cols: 65, rows: 58 }, { paneId: '%4', cols: 65, rows: 58 }],
      activePaneId: '%3',
    })).toBe(true);
    expect(await lease.zoomPane('%3', true)).toBe(true);

    const mark = controls[0].commands.length;
    expect(await lease.resizeWindow(131, 58)).toBe(true);
    expect(await lease.resizeWindow(148, 63)).toBe(true);
    const zoomedCmds = controls[0].commands.slice(mark);
    expect(zoomedCmds.some(c => c.includes('select-layout'))).toBe(false);
    expect(zoomedCmds.some(c => c.includes('@anymux_saved_tile_layout'))).toBe(false);
    expect(zoomedCmds.some(c => c.includes('@anymux_layout_ratios'))).toBe(false);

    const unzoomMark = controls[0].commands.length;
    expect(await lease.zoomPane('%3', false)).toBe(true);
    const unzoomCmds = controls[0].commands.slice(unzoomMark);
    expect(unzoomCmds.some(c => c.includes('set-window-option -q -u -t @2 @anymux_saved_tile_layout'))).toBe(true);
    const selectCmd = unzoomCmds.find(c => c.startsWith("select-layout -t @2 '"));
    expect(selectCmd).toBeTruthy();
    expect(selectCmd).toContain('148x63,0,0{37x63,0,0,3,110x63,38,0,4}');

    lease.close();
    pool.dispose();
  });
});
