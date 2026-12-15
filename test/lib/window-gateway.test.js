import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { WindowStreamGateway } from '../../lib/terminal/window-gateway.js';
import { encodeOutputFrame, decodeBinaryFrame } from '../../lib/terminal/window-protocol.js';

class Socket extends EventEmitter {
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

const params = () => new URLSearchParams('instanceId=1:2&sessionId=$1&windowId=@2&protocol=1');

describe('window stream gateway', () => {
  it('sends binary data frames verbatim and dispatches all window control commands', async () => {
    const ws = new Socket();
    const calls = [];
    const lease = {
      close: vi.fn(),
      input: (paneId, data) => calls.push(['input', paneId, Buffer.isBuffer(data) ? [...data] : data]),
      resizeWindow: (cols, rows) => calls.push(['resize-window', cols, rows]),
      resizePaneSize: (paneId, dims) => calls.push(['resize-pane-size', paneId, dims]),
      resizePaneBatch: (resizes) => calls.push(['resize-pane-batch', resizes]),
      resizeSplits: (adjustments, opts) => calls.push(['resize-splits', adjustments, opts]),
      selectPane: paneId => calls.push(['select-pane', paneId]),
      zoomPane: (paneId, zoomed) => calls.push(['zoom-pane', paneId, zoomed]),
      takeover: opts => calls.push(opts ? ['takeover', opts] : ['takeover']),
      releaseTakeover: () => calls.push(['release-takeover']),
      resync: (opts) => calls.push(['resync', opts]),
      ack: (paneId, bytes) => calls.push(['ack', paneId, bytes]),
      setPaneFocus: (opts) => calls.push(['pane-focus', opts]),
      visibility: (v, opts) => calls.push(opts && Object.keys(opts).length ? ['visibility', v, opts] : ['visibility', v]),
      setActivity: state => calls.push(['activity', state]),
      setViewportDemand: opts => calls.push(['viewport-demand', opts]),
    };
    const pool = {
      subscribeWindow: async (_target, send) => {
        send({ type: 'ready', protocol: 1 });
        send(encodeOutputFrame(5, 1, Buffer.from('ok')));
        return lease;
      },
    };
    const gw = new WindowStreamGateway({ pool });
    await gw.handle(ws, '/ws/window-stream/%402', params());

    expect(ws.frames[0]).toEqual({ type: 'ready', protocol: 1 });
    expect(Buffer.isBuffer(ws.frames[1])).toBe(true);
    expect(decodeBinaryFrame(ws.frames[1]).data.toString()).toBe('ok');

    ws.emit('message', JSON.stringify({ type: 'input', paneId: '%5', encoding: 'base64', data: 'G1tNIP+A' }));
    ws.emit('message', JSON.stringify({ type: 'resize-window', cols: 120, rows: 40 }));
    ws.emit('message', JSON.stringify({ type: 'resize-pane-size', paneId: '%5', cols: 60 }));
    ws.emit('message', JSON.stringify({ type: 'resize-pane-batch', resizes: [{ paneId: '%5', cols: 64 }, { paneId: '%6', rows: 22 }] }));
    ws.emit('message', JSON.stringify({
      type: 'resize-splits',
      layoutSig: 'row(pane(%5),pane(%6))',
      adjustments: [{ path: [], index: 0, dir: 'row', delta: 6 }],
    }));
    ws.emit('message', JSON.stringify({ type: 'select-pane', paneId: '%5' }));
    ws.emit('message', JSON.stringify({ type: 'zoom-pane', paneId: '%5', zoomed: true }));
    ws.emit('message', JSON.stringify({ type: 'takeover' }));
    ws.emit('message', JSON.stringify({ type: 'takeover', paneId: '%5' }));
    ws.emit('message', JSON.stringify({ type: 'takeover', paneId: '%5', claimSize: true }));
    ws.emit('message', JSON.stringify({ type: 'release-takeover' }));
    ws.emit('message', JSON.stringify({ type: 'resync', paneId: '%5', forceSnapshot: true, historyLines: 5000 }));
    ws.emit('message', JSON.stringify({ type: 'ack', paneId: '%5', bytes: 4096 }));
    ws.emit('message', JSON.stringify({ type: 'pane-focus', paneId: '%5', visiblePaneIds: ['%5'] }));
    ws.emit('message', JSON.stringify({ type: 'visibility', visible: false }));
    ws.emit('message', JSON.stringify({ type: 'visibility', visible: true, passive: true }));
    ws.emit('message', JSON.stringify({ type: 'activity', state: 'passive' }));
    ws.emit('message', JSON.stringify({ type: 'activity', state: 'active' }));
    ws.emit('message', JSON.stringify({
      type: 'viewport-demand',
      mode: 'mobile',
      panes: [{ paneId: '%5', cols: 46, rows: 32 }],
    }));
    ws.emit('message', JSON.stringify({ type: 'viewport-demand', mode: 'tile', panes: null }));
    await new Promise(r => setTimeout(r, 10));

    expect(calls).toEqual([
      ['input', '%5', [27, 91, 77, 32, 255, 128]],
      ['resize-window', 120, 40],
      ['resize-pane-size', '%5', { cols: 60, rows: undefined }],
      ['resize-pane-batch', [{ paneId: '%5', cols: 64 }, { paneId: '%6', rows: 22 }]],
      ['resize-splits', [{ path: [], index: 0, dir: 'row', delta: 6 }], { layoutSig: 'row(pane(%5),pane(%6))' }],
      ['select-pane', '%5'],
      ['zoom-pane', '%5', true],
      ['takeover'],
      ['takeover', { paneId: '%5' }],
      ['takeover', { paneId: '%5', claimSize: true }],
      ['release-takeover'],
      ['resync', { paneId: '%5', forceSnapshot: true, historyLines: 5000 }],
      ['ack', '%5', 4096],
      ['pane-focus', { paneId: '%5', visiblePaneIds: ['%5'] }],
      ['visibility', false, { background: false }],
      ['visibility', true, { background: false, passive: true }],
      ['activity', 'passive'],
      ['activity', 'active'],
      ['viewport-demand', { mode: 'mobile', panes: [{ paneId: '%5', cols: 46, rows: 32 }] }],
      ['viewport-demand', { mode: 'tile', panes: null }],
    ]);

    ws.close(1000);
    expect(lease.close).toHaveBeenCalledOnce();
  });

  it('closes slow connections with 1013 and expires missing pongs', async () => {
    vi.useFakeTimers();
    const slow = new Socket();
    slow.bufferedAmount = 2 * 1024 * 1024;
    await new WindowStreamGateway({ pool: { subscribeWindow: async (_t, send) => { send({ type: 'ready' }); return null; } } })
      .handle(slow, '/ws/window-stream/@2', params());
    expect(slow.code).toBe(1013);

    const stale = new Socket();
    const lease = { close: vi.fn() };
    stale.ping = vi.fn();
    stale.terminate = vi.fn();
    try {
      await new WindowStreamGateway({ pool: { subscribeWindow: async () => lease } })
        .handle(stale, '/ws/window-stream/@2', params());
      await vi.advanceTimersByTimeAsync(15_000);
      expect(stale.ping).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(stale.terminate).toHaveBeenCalledOnce();
      expect(lease.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }

    const { parseWindowStreamTarget } = await import('../../lib/terminal/window-protocol.js');
    expect(parseWindowStreamTarget('/ws/window-stream/%402', new URLSearchParams('instanceId=1:2&sessionId=$1&protocol=1&device=mobile&paneId=%255&passive=1'))).toEqual({
      instanceId: '1:2',
      sessionId: '$1',
      windowId: '@2',
      device: 'mobile',
      paneId: '%5',
      passive: true,
    });
  });

  it('rejects malformed resize-splits messages with VALIDATION_ERROR', async () => {
    const gw = new WindowStreamGateway({
      pool: {
        subscribeWindow: async () => ({
          close: vi.fn(),
          resizeSplits: vi.fn(),
        }),
      },
    });
    for (const payload of [
      { type: 'resize-splits', adjustments: [] },
      { type: 'resize-splits', adjustments: [{ path: [], index: 0, dir: 'row', delta: 0 }] },
      { type: 'resize-splits', adjustments: [{ path: [-1], index: 0, dir: 'row', delta: 4 }] },
      { type: 'resize-splits', adjustments: [{ path: [], index: 0, dir: 'diag', delta: 4 }] },
      { type: 'resize-splits', layoutSig: 'x'.repeat(2049), adjustments: [{ path: [], index: 0, dir: 'row', delta: 4 }] },
    ]) {
      const ws = new Socket();
      await gw.handle(ws, '/ws/window-stream/%402', params());
      ws.emit('message', JSON.stringify(payload));
      await new Promise(r => setTimeout(r, 10));
      expect(ws.code).toBe(1008);
      expect(ws.frames.some(f => f.type === 'error' && f.code === 'VALIDATION_ERROR')).toBe(true);
    }
  });

  it('rejects malformed activity and viewport-demand messages with VALIDATION_ERROR', async () => {
    const gw = new WindowStreamGateway({
      pool: {
        subscribeWindow: async () => ({
          close: vi.fn(),
          setActivity: vi.fn(),
          setViewportDemand: vi.fn(),
        }),
      },
    });
    for (const payload of [
      { type: 'activity', state: 'sleeping' },
      { type: 'viewport-demand', mode: 'invalid', panes: null },
      { type: 'viewport-demand', mode: 'mobile', panes: [] },
      { type: 'viewport-demand', mode: 'mobile', panes: [{ paneId: 'bad', cols: 40, rows: 20 }] },
      { type: 'viewport-demand', mode: 'mobile', panes: [{ paneId: '%5', cols: 0, rows: 20 }] },
      { type: 'viewport-demand', mode: 'mobile', panes: [{ paneId: '%5', cols: 40, rows: 20 }, { paneId: '%5', cols: 50, rows: 20 }] },
    ]) {
      const ws = new Socket();
      await gw.handle(ws, '/ws/window-stream/%402', params());
      ws.emit('message', JSON.stringify(payload));
      await new Promise(r => setTimeout(r, 10));
      expect(ws.code).toBe(1008);
      expect(ws.frames.some(f => f.type === 'error' && f.code === 'VALIDATION_ERROR')).toBe(true);
    }
  });
});
