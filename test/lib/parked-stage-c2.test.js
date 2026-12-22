import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  HOST_WINDOW_OPTION,
  LOGICAL_ORDER_OPTION,
  PARKED_WINDOW_OPTION,
  buildHostPaneDiedHookCommand,
  createTmuxApi,
  parkedWindowName,
  parseLogicalOrder,
  parsePaneAddress,
  parsePaneCommands,
  parseTree,
  parseWindows,
} from '../../lib/tmux.js';
const FIELD_SEP = '=:=';
import { WorkspaceService } from '../../lib/workspace/service.js';
import { ControlPool } from '../../lib/terminal/control-pool.js';
import { WindowStreamGateway } from '../../lib/terminal/window-gateway.js';
import { resolveHookPaneAttribution } from '../../lib/agent-hooks/pane-resolver.js';
import { StatusMonitor } from '../../lib/monitor.js';
import { AgentEventService } from '../../lib/agent-events.js';
import { parseSnapshot, summarize } from '../../lib/session-protection/snapshot.js';
import { restoreSession } from '../../lib/session-protection/restore.js';

class MockSocket extends EventEmitter {
  constructor() {
    super();
    this.OPEN = 1;
    this.readyState = 1;
    this.frames = [];
    this.bufferedAmount = 0;
  }
  send(data) {
    this.frames.push(Buffer.isBuffer(data) ? data : JSON.parse(data));
  }
  close(code) {
    this.code = code;
    this.readyState = 3;
    this.emit('close');
  }
  ping() {}
}

describe('Option C2 parked-stage unit tests', () => {
  describe('lib/tmux.js parsers & helpers', () => {
    it('sanitizes parkedWindowName and parses logical orders', () => {
      expect(parkedWindowName('Windows:发布\n测试', '%7')).toBe('·Windows 发布 测试');
      expect(parkedWindowName('', '%7')).toBe('·%7');
      expect(parseLogicalOrder('0')).toBe(0);
      expect(parseLogicalOrder('12')).toBe(12);
      expect(parseLogicalOrder('')).toBeNull();
      expect(parseLogicalOrder('-1')).toBeNull();
      expect(parseLogicalOrder('abc')).toBeNull();
    });

    it('parses parseWindows with and without trailing parked= tag', () => {
      const legacy = `@0${FIELD_SEP}0${FIELD_SEP}Windows${FIELD_SEP}1${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}0${FIELD_SEP}1700000001${FIELD_SEP}0${FIELD_SEP}abcd,148x64,0,0,0`;
      const parked = `@19${FIELD_SEP}14${FIELD_SEP}·%7${FIELD_SEP}0${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}0${FIELD_SEP}1700000002${FIELD_SEP}0${FIELD_SEP}ef01,148x64,0,0,7${FIELD_SEP}parked=1`;
      const out = parseWindows(`${legacy}\n${parked}`);
      expect(out).toHaveLength(2);
      expect(out[0].parked).toBeUndefined();
      expect(out[1].parked).toBe(true);
    });

    it('parses extended parsePaneCommands fields including hostWindowId, logicalOrder, outputOffset', () => {
      const line = [
        'C', '14', '%7', 'agy', '/repo', '4242',
        '/dev/ttys012', '自更新', '@19', '@0', '3', 'off=987654',
      ].join(FIELD_SEP);
      const parsed = parsePaneCommands(line);
      expect(parsed).toEqual([
        {
          windowIndex: 14,
          paneId: '%7',
          command: 'agy',
          path: '/repo',
          pid: 4242,
          tty: '/dev/ttys012',
          label: '自更新',
          windowId: '@19',
          hostWindowId: '@0',
          logicalOrder: 3,
          outputOffset: '987654',
        },
      ]);
    });

    it('parses 7-field parked parsePaneAddress and resolves logical host via getPaneAddress', async () => {
      const parsed7 = parsePaneAddress(['%7', '$0', 'DataAnt', '@19', '14', '1', '@0'].join(FIELD_SEP));
      expect(parsed7).toEqual({
        paneId: '%7',
        sessionId: '$0',
        sessionName: 'DataAnt',
        windowId: '@19',
        windowIndex: 14,
        physicalWindowId: '@19',
        parked: true,
        hostWindowId: '@0',
      });

      const api = createTmuxApi({
        exec: async (_bin, args) => {
          if (args[0] === 'display-message' && args.includes('%7')) {
            return { stdout: ['%7', '$0', 'DataAnt', '@19', '14', '1', '@0'].join(FIELD_SEP), stderr: '' };
          }
          if (args[0] === 'display-message' && args.includes('@0')) {
            return { stdout: ['$0', '@0', '0', '0'].join(FIELD_SEP), stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });

      const resolved = await api.getPaneAddress('%7');
      expect(resolved).toMatchObject({
        sessionId: '$0',
        sessionName: 'DataAnt',
        windowId: '@0',
        windowIndex: 0,
        paneId: '%7',
        parked: true,
        physicalWindowId: '@19',
      });
    });

    it('parses parseTree with parked window flag and O-tag pane options', () => {
      const stdout = [
        `S${FIELD_SEP}$0${FIELD_SEP}DataAnt${FIELD_SEP}2${FIELD_SEP}1${FIELD_SEP}1700000000${FIELD_SEP}internal=0`,
        `W${FIELD_SEP}$0${FIELD_SEP}@0${FIELD_SEP}0${FIELD_SEP}Windows${FIELD_SEP}1${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}0${FIELD_SEP}1700000001${FIELD_SEP}0${FIELD_SEP}abcd,148x64,0,0,0${FIELD_SEP}parked=0`,
        `W${FIELD_SEP}$0${FIELD_SEP}@19${FIELD_SEP}14${FIELD_SEP}·%7${FIELD_SEP}0${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}0${FIELD_SEP}1700000002${FIELD_SEP}0${FIELD_SEP}ef01,148x64,0,0,7${FIELD_SEP}parked=1`,
        `P${FIELD_SEP}@0${FIELD_SEP}%0${FIELD_SEP}0${FIELD_SEP}0${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}1${FIELD_SEP}agy${FIELD_SEP}0${FIELD_SEP}${FIELD_SEP}pid=100`,
        `P${FIELD_SEP}@19${FIELD_SEP}%7${FIELD_SEP}0${FIELD_SEP}0${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}1${FIELD_SEP}agy${FIELD_SEP}0${FIELD_SEP}${FIELD_SEP}pid=107`,
        `O${FIELD_SEP}%0${FIELD_SEP}@0${FIELD_SEP}0`,
        `O${FIELD_SEP}%7${FIELD_SEP}@0${FIELD_SEP}1`,
      ].join('\n');
      const sessions = parseTree(stdout);
      expect(sessions).toHaveLength(1);
      const wins = sessions[0].windowList;
      expect(wins.map((w) => [w.id, Boolean(w.parked)])).toEqual([['@0', false], ['@19', true]]);
      expect(wins[0].panes[0]).toMatchObject({ id: '%0', hostWindowId: '@0', logicalOrder: 0 });
      expect(wins[1].panes[0]).toMatchObject({ id: '%7', hostWindowId: '@0', logicalOrder: 1 });
    });
  });

  describe('TmuxProvider & WorkspaceService folding + self-healing', () => {
    it('folds same-session single-pane parked windows into host window and keeps complete:true', async () => {
      const api = createTmuxApi({
        exec: async () => ({
          stdout: [
            `I${FIELD_SEP}100:1700000000`,
            `S${FIELD_SEP}$0${FIELD_SEP}DataAnt${FIELD_SEP}3${FIELD_SEP}1${FIELD_SEP}1700000000${FIELD_SEP}internal=0`,
            `W${FIELD_SEP}$0${FIELD_SEP}@0${FIELD_SEP}0${FIELD_SEP}Windows${FIELD_SEP}1${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}0${FIELD_SEP}1700000001${FIELD_SEP}0${FIELD_SEP}abcd,148x64,0,0,0${FIELD_SEP}parked=0`,
            `W${FIELD_SEP}$0${FIELD_SEP}@19${FIELD_SEP}14${FIELD_SEP}·%7${FIELD_SEP}0${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}0${FIELD_SEP}1700000002${FIELD_SEP}0${FIELD_SEP}ef01,148x64,0,0,7${FIELD_SEP}parked=1`,
            // Self-healing case: parked window with 2 panes (manually split in native tmux) must NOT fold!
            `W${FIELD_SEP}$0${FIELD_SEP}@20${FIELD_SEP}15${FIELD_SEP}·split${FIELD_SEP}0${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}0${FIELD_SEP}1700000003${FIELD_SEP}0${FIELD_SEP}ef02,148x64,0,0,8${FIELD_SEP}parked=1`,
            `P${FIELD_SEP}@0${FIELD_SEP}%0${FIELD_SEP}0${FIELD_SEP}0${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}1${FIELD_SEP}agy${FIELD_SEP}0${FIELD_SEP}${FIELD_SEP}pid=100`,
            `P${FIELD_SEP}@19${FIELD_SEP}%7${FIELD_SEP}0${FIELD_SEP}0${FIELD_SEP}148${FIELD_SEP}64${FIELD_SEP}1${FIELD_SEP}agy${FIELD_SEP}0${FIELD_SEP}${FIELD_SEP}pid=107`,
            `P${FIELD_SEP}@20${FIELD_SEP}%8${FIELD_SEP}0${FIELD_SEP}0${FIELD_SEP}74${FIELD_SEP}64${FIELD_SEP}1${FIELD_SEP}zsh${FIELD_SEP}0${FIELD_SEP}${FIELD_SEP}pid=108`,
            `P${FIELD_SEP}@20${FIELD_SEP}%9${FIELD_SEP}75${FIELD_SEP}0${FIELD_SEP}73${FIELD_SEP}64${FIELD_SEP}0${FIELD_SEP}zsh${FIELD_SEP}1${FIELD_SEP}${FIELD_SEP}pid=109`,
            `O${FIELD_SEP}%0${FIELD_SEP}@0${FIELD_SEP}2`,
            `O${FIELD_SEP}%7${FIELD_SEP}@0${FIELD_SEP}0`,
            `O${FIELD_SEP}%8${FIELD_SEP}@0${FIELD_SEP}1`,
          ].join('\n'),
          stderr: '',
        }),
      });

      const service = new WorkspaceService({ tmux: api });
      const workspace = await service.getWorkspace();
      expect(workspace.complete).toBe(true);
      expect(workspace.sessions).toHaveLength(1);
      const sess = workspace.sessions[0];
      expect(sess.windows).toHaveLength(2); // @0 (logical) + @20 (self-healed multi-pane)
      const host = sess.windows.find((w) => w.id === '@0');
      expect(host.stagePaneIds).toEqual(['%0']);
      expect(host.panes.map((p) => [p.id, Boolean(p.parked), p.physicalWindowId || null])).toEqual([
        ['%7', true, '@19'],
        ['%0', false, '@0'],
      ]);
      expect(sess.windows.find((w) => w.id === '@20')?.panes).toHaveLength(2);
    });
  });

  describe('ControlPool & WindowStreamGateway C2 protocol', () => {
    it('parses session-scoped parked panes and scopes foreign clients by windowId', () => {
      const pool = new ControlPool();
      const target = { instanceId: '100:1700000000', sessionId: '$0', windowId: '@0' };
      const raw = [
        ['P', '100:1700000000', '$0', '@0', '0', '148', '64', '0', 'abcd,148x64,0,0,0', '%0', '0', '0', '0', '148', '64', '1', 'agy', ''].join(FIELD_SEP),
        ['P', '100:1700000000', '$0', '@19', '0', '148', '64', '0', 'ef01,148x64,0,0,7', '%7', '0', '0', '0', '148', '64', '1', 'agy', ''].join(FIELD_SEP),
        ['O', '%0', '0', '@0', '0', '1700000010', '400', '0'].join(FIELD_SEP),
        ['O', '%7', '1', '@0', '1', '1700000020', '950', '0'].join(FIELD_SEP),
      ].join('\n');
      const { resolved: parsed, sawOutputOffset } = pool._parseWindowQueryOutput(target, raw);
      expect(sawOutputOffset).toBe(true);
      expect(parsed.windowId).toBe('@0');
      expect(parsed.windowCols).toBe(148);
      expect(parsed.windowRows).toBe(64);
      expect(parsed.stagePaneIds).toEqual(['%0']);
      expect([...parsed.backingWindowIds]).toEqual(['@19']);
      expect(parsed.panes).toHaveLength(2);
      expect(parsed.panes[0]).toMatchObject({ id: '%0', parked: false, physicalWindowId: '@0', outputOffset: '400' });
      expect(parsed.panes[1]).toMatchObject({ id: '%7', parked: true, physicalWindowId: '@19', outputOffset: '950' });

      // Foreign client scoping per windowId
      const clientsText = ['$0|@0|9001', '$0|@5|9002'].join('\n');
      expect([...pool._parseForeignClientPids('$0', clientsText, '@0')]).toEqual(['9001']);
      expect([...pool._parseForeignClientPids('$0', clientsText, '@5')]).toEqual(['9002']);
      expect([...pool._parseForeignClientPids('$0', clientsText, '@9')]).toEqual([]);
      // Legacy 2-field format stays compatible
      expect([...pool._parseForeignClientPids('$0', '$0|9003', '@0')]).toEqual(['9003']);
    });

    it('validates and dispatches C2 WS messages in WindowStreamGateway', async () => {
      const ws = new MockSocket();
      const lease = {
        close: vi.fn(),
        stageSwitch: vi.fn(async () => {}),
        stageJoin: vi.fn(async () => {}),
        stagePark: vi.fn(async () => {}),
        evacuateOffstage: vi.fn(async () => {}),
        resizeBackingPane: vi.fn(async () => {}),
      };
      const pool = {
        subscribeWindow: async (_target, send) => {
          send({ type: 'ready', protocol: 1, parkedStage: true });
          return lease;
        },
      };
      const gw = new WindowStreamGateway({ pool });
      await gw.handle(ws, '/ws/window-stream/%400', new URLSearchParams('instanceId=1:2&sessionId=$0&windowId=@0&protocol=1'));
      expect(ws.frames[0]).toMatchObject({ type: 'ready', parkedStage: true });

      ws.emit('message', JSON.stringify({ type: 'stage-switch', paneId: '%7', targetPaneId: '%0' }));
      ws.emit('message', JSON.stringify({ type: 'stage-join', paneId: '%7', anchorPaneId: '%0', direction: 'horizontal', before: true }));
      ws.emit('message', JSON.stringify({ type: 'stage-park', paneId: '%7' }));
      ws.emit('message', JSON.stringify({ type: 'evacuate-offstage', keepPaneIds: ['%0'] }));
      ws.emit('message', JSON.stringify({ type: 'resize-backing-pane', paneId: '%7', cols: 50, rows: 30 }));
      ws.emit('message', JSON.stringify({ type: 'stage-switch', paneId: 'bad-id' }));
      await new Promise((r) => setTimeout(r, 20));

      expect(lease.stageSwitch).toHaveBeenCalledWith({ paneId: '%7', targetPaneId: '%0' });
      expect(lease.stageJoin).toHaveBeenCalledWith({ paneId: '%7', anchorPaneId: '%0', direction: 'horizontal', before: true });
      expect(lease.stagePark).toHaveBeenCalledWith({ paneId: '%7', paneIds: null });
      expect(lease.evacuateOffstage).toHaveBeenCalledWith({ keepPaneIds: ['%0'] });
      expect(lease.resizeBackingPane).toHaveBeenCalledWith({ paneId: '%7', cols: 50, rows: 30 });
      expect(ws.frames.some((f) => f.type === 'error' && /Invalid pane identity/i.test(f.message))).toBe(true);
    });
  });

  describe('StatusMonitor & pane-resolver C2 + perf integration', () => {
    it('normalizes physical parked windowId to logical host window in resolveHookPaneAttribution', () => {
      const livePanes = [{
        paneId: '%7',
        sessionName: 'DataAnt',
        windowId: '@0',
        windowIndex: 0,
        windowName: 'Windows',
        command: 'agy',
        title: 'agy',
        path: '/repo',
        agentType: 'antigravity',
        processCommandLine: 'agy',
        sessionAgentId: 'conv-1',
      }];
      const patch = resolveHookPaneAttribution({
        agent: 'antigravity',
        event: 'Stop',
        paneId: '%7',
        session: 'DataAnt',
        windowId: '@19',
        windowIndex: 14,
        windowName: '·%7',
        conversationId: 'conv-1',
      }, livePanes, new Map());
      expect(patch).toEqual({
        windowId: '@0',
        windowIndex: 0,
        windowName: 'Windows',
      });
    });

    it('folds parked windows in StatusMonitor, reuses childrenByPid in scanPorts, and skips idle capturePaneTails by string outputOffset', async () => {
      let now = 1_700_000_500_000;
      let offset0 = '1000';
      let offset7 = '2000';
      const scanPorts = vi.fn(async (pidMap) => {
        const out = new Map();
        for (const [id] of pidMap) out.set(id, []);
        return out;
      });
      const capturePaneTails = vi.fn(async (ids) => new Map(ids.map((id) => [
        id,
        'Summary complete\n>\n? for shortcuts · Orchestrator · Gemini 4 Neon · xhigh',
      ])));
      const agentEvents = new AgentEventService({ now: () => now });
      const monitor = new StatusMonitor({
        agentEvents,
        scanProcesses: async () => new Map([
          [201, { pid: 201, ppid: 200, stat: 'S+', foreground: true, command: 'agy', basename: 'agy' }],
          [301, { pid: 301, ppid: 300, stat: 'S+', foreground: true, command: 'agy', basename: 'agy' }],
        ]),
        scanPorts,
        capturePaneTails,
        snapshotServerState: async () => ({
          serverInstance: '555:1700000000',
          sessions: [{ id: '$0', name: 'DataAnt', windows: 2, attached: true, lastActivity: '1700000500' }],
          windowsBySession: new Map([['$0', [
            { id: '@0', index: 0, name: 'Windows', active: true, width: 148, height: 64, bell: false, activity: 1700000500, parked: false },
            { id: '@19', index: 14, name: '·%7', active: false, width: 148, height: 64, bell: false, activity: 1700000500, parked: true },
          ]]]),
          paneCommandsBySession: new Map([['$0', [
            { windowIndex: 0, windowId: '@0', paneId: '%0', command: 'agy', path: '/repo', pid: 200, hostWindowId: '@0', logicalOrder: 0, outputOffset: offset0 },
            { windowIndex: 14, windowId: '@19', paneId: '%7', command: 'agy', path: '/repo', pid: 300, hostWindowId: '@0', logicalOrder: 1, outputOffset: offset7 },
          ]]]),
        }),
      });

      const msgs = [];
      monitor.subscribe({ readyState: 1, send: (raw) => msgs.push(JSON.parse(raw)) });

      // Poll 1: folds @19 into @0, calls scanPorts with childrenByPid, captures both panes
      await monitor.poll();
      expect(monitor.getServerInstance()).toBe('555:1700000000');
      const statusMsg = msgs.find((m) => m.type === 'status');
      expect(statusMsg.data.totalWindows).toBe(1);
      expect(statusMsg.data.sessions[0].windowDetails).toHaveLength(1);
      expect(statusMsg.data.sessions[0].windowDetails[0].panes).toEqual([
        { id: '%0', command: 'agy', path: '/repo', ports: [] },
        { id: '%7', command: 'agy', path: '/repo', ports: [], parked: true, physicalWindowId: '@19' },
      ]);
      expect(monitor.getLivePaneDescriptors().find((p) => p.paneId === '%7')?.windowId).toBe('@0');
      expect(scanPorts).toHaveBeenCalledTimes(1);
      expect(scanPorts.mock.calls[0][1]?.childrenByPid).toBeInstanceOf(Map);
      expect(capturePaneTails).toHaveBeenCalledTimes(1);
      expect(capturePaneTails).toHaveBeenCalledWith(['%0', '%7']);

      // Poll 2: string outputOffset unchanged -> ZERO capturePaneTails calls, ZERO duplicate scanPorts calls
      capturePaneTails.mockClear();
      await monitor.poll();
      expect(capturePaneTails).not.toHaveBeenCalled();
      expect(scanPorts).toHaveBeenCalledTimes(1);

      // Poll 3: only %7 string outputOffset increments -> captures ONLY %7!
      offset7 = '2064';
      await monitor.poll();
      expect(capturePaneTails).toHaveBeenCalledTimes(1);
      expect(capturePaneTails).toHaveBeenCalledWith(['%7']);
      monitor.stop();
    });
  });

  describe('session-protection parked snapshot parse & restore remapping', () => {
    it('parses anymux_parked_pane, counts logical windows in summarize, and remaps @anymux_host_window on restore', async () => {
      const snapText = [
        'pane\tDataAnt\t0\t1\t:*\t0\tagy\t:/repo\t1\tzsh\t:zsh',
        'pane\tDataAnt\t14\t0\t:-\t0\tagy\t:/repo\t1\tzsh\t:zsh',
        'window\tDataAnt\t0\t:Windows\t1\t:*\tabcd,148x64,0,0,0\toff',
        'window\tDataAnt\t14\t:·%7\t0\t:-\tef01,148x64,0,0,7\toff',
        'anymux_window_meta\tDataAnt\t0\t@0',
        'anymux_window_meta\tDataAnt\t14\t@19',
        'anymux_parked_pane\tDataAnt\t@19\t@0\t1',
        'anymux_parked_pane\tDataAnt\t@0\t@0\t0\t0',
        'state\tDataAnt\tDataAnt',
      ].join('\n');

      const parsed = parseSnapshot(snapText);
      expect(summarize(parsed)).toEqual({ sessions: 1, windows: 1, panes: 2 });
      expect(parsed.sessions[0].windows[1]).toMatchObject({
        origWindowId: '@19',
        parkedHostOrigWindowId: '@0',
        parkedLogicalOrder: 1,
      });
      expect(parsed.sessions[0].windows[0].panes[0].logicalOrder).toBe(0);

      const calls = [];
      let winSeq = 50;
      let paneSeq = 80;
      const tmux = async (args) => {
        calls.push(args);
        if (args[0] === 'new-session') return `$9\t@${winSeq++}\t%${paneSeq++}\n`;
        if (args[0] === 'new-window') return `@${winSeq++}\t%${paneSeq++}\n`;
        return '';
      };

      await restoreSession(tmux, parsed.sessions[0], {
        name: 'DataAnt',
        programs: [],
        defaultShell: 'zsh',
      });

      const joinedCalls = calls.map((c) => c.join(' '));
      expect(joinedCalls.some((c) => c.includes(`-t @51 ${PARKED_WINDOW_OPTION} 1`) && c.includes(`-t %81 ${HOST_WINDOW_OPTION} @50`) && c.includes(`-t %81 ${LOGICAL_ORDER_OPTION} 1`))).toBe(true);
      expect(joinedCalls.some((c) => c.includes(`-t %80 ${HOST_WINDOW_OPTION} @50`) && c.includes('remain-on-exit on') && c.includes(buildHostPaneDiedHookCommand('@50', '%80', '%81')))).toBe(true);
    });
  });
});
