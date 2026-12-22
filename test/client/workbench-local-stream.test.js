import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWindowSocket } from '../../plugins/workbench/client/terminal/local-stream.js';

const url = 'ws://127.0.0.1:7681/n/local/ws/window-stream/@3?protocol=1';
const offer = { type: 'local-ipc', path: '/tmp/anymux-ipc-' + 'a'.repeat(32) + '/stream.sock', token: 'b'.repeat(32) };

function fixture() {
  const sockets = [];
  const postMessage = vi.fn();
  const fail = vi.fn();
  const win = {
    location: { hostname: '127.0.0.1' },
    webkit: { messageHandlers: { anymuxLocalTerminal: { postMessage } } },
    atob, setTimeout, clearTimeout,
    WebSocket: class {
      constructor(url) { this.url = url; sockets.push(this); }
      send = vi.fn();
      close = vi.fn();
    },
  };
  const connect = () => {
    const socket = createWindowSocket(win, url, 'local', fail);
    socket.onmessage = vi.fn();
    socket.onclose = vi.fn();
    const ws = sockets.at(-1);
    expect(ws.url).toBe(url + '&localIpc=1');
    return { socket, ws };
  };
  return { win, connect, postMessage, fail };
}

afterEach(() => vi.useRealTimers());

describe('Mac workbench local stream', () => {
  it('uses the original WebSocket on other hosts, remote panes, browsers and after a local failure', () => {
    const { win, fail } = fixture();
    expect(createWindowSocket(win, url, 'remote', fail).url).toBe(url);
    expect(createWindowSocket(win, url, 'local', null).url).toBe(url);
    win.location.hostname = 'other.test';
    expect(createWindowSocket(win, url, 'local', fail).url).toBe(url);
    win.location.hostname = '127.0.0.1';
    delete win.webkit;
    expect(createWindowSocket(win, url, 'local', fail).url).toBe(url);
  });

  it('keeps a WebSocket-only server on the original connection after its first frame', () => {
    const { connect, postMessage } = fixture();
    const { socket, ws } = connect();
    ws.onmessage({ data: '{"type":"ready"}' });
    ws.onmessage({ data: JSON.stringify(offer) });
    socket.send('input');
    expect(ws.send).toHaveBeenCalledWith('input');
    expect(socket.onmessage).toHaveBeenCalledTimes(2);
    expect(postMessage).not.toHaveBeenCalled();
    socket.close();
  });

  it('routes ordered frames per window and removes the old receiver on close', () => {
    const { win, connect, postMessage, fail } = fixture();
    const { socket, ws } = connect();
    const second = connect();
    for (const control of [ws, second.ws]) control.onmessage({ data: JSON.stringify(offer) });
    const [{ id }] = postMessage.mock.calls[0];
    expect(postMessage.mock.calls[0][0]).toEqual({ id, action: 'open', path: offer.path, token: offer.token });
    expect(socket.readyState).toBe(0);
    win.__anymuxLocalTerminalEvent({ id, type: 'text', data: 'ready' });
    win.__anymuxLocalTerminalEvent({ id, type: 'binary', data: 'AQD/' });
    expect(socket.readyState).toBe(1);
    expect(socket.onmessage.mock.calls).toEqual([[{ data: 'ready' }], [{ data: Uint8Array.of(1, 0, 255) }]]);
    socket.send('中文');
    expect(postMessage).toHaveBeenLastCalledWith({ action: 'send', id, data: '中文' });
    expect(ws.send).not.toHaveBeenCalled();
    ws.onclose({ code: 1000, reason: 'window closed' });
    expect(socket.onclose).toHaveBeenCalledWith({ code: 1000, reason: 'window closed' });
    expect(postMessage).toHaveBeenLastCalledWith({ action: 'close', id });
    win.__anymuxLocalTerminalEvent({ id, type: 'text', data: 'stale' });
    expect(socket.onmessage).toHaveBeenCalledTimes(2);
    expect(second.socket.onmessage).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    second.socket.close();
  });

  it.each([1000, 1008, 1013])('preserves server close %s even when the local EOF arrives first', code => {
    vi.useFakeTimers();
    const { win, connect, postMessage, fail } = fixture();
    const { socket, ws } = connect();
    ws.onmessage({ data: JSON.stringify(offer) });
    const [{ id }] = postMessage.mock.calls[0];
    win.__anymuxLocalTerminalEvent({ id, type: 'text', data: 'ready' });
    win.__anymuxLocalTerminalEvent({ id, type: 'close' });
    expect(socket.readyState).toBe(2);
    socket.send('x');
    expect(postMessage).toHaveBeenCalledOnce();
    ws.onclose({ code, reason: 'closed' });
    vi.advanceTimersByTime(6000);
    expect(socket.onclose).toHaveBeenCalledOnce();
    expect(socket.onclose).toHaveBeenCalledWith({ code, reason: 'closed' });
    expect(fail).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'broken pipe', 'server failure'])('requests a clean reconnect without replay on %s', reason => {
    vi.useFakeTimers();
    const { win, connect, postMessage, fail } = fixture();
    const { socket, ws } = connect();
    ws.onmessage({ data: JSON.stringify(offer) });
    const [{ id }] = postMessage.mock.calls[0];
    if (reason !== 'timeout') {
      win.__anymuxLocalTerminalEvent({ id, type: 'text', data: 'ready' });
      socket.send('x');
      if (reason === 'broken pipe') win.__anymuxLocalTerminalEvent({ id, type: 'close' });
      else ws.onclose({ code: 1011 });
    }
    vi.advanceTimersByTime(6000);
    expect(socket.readyState).toBe(3);
    expect(socket.onclose).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(ws.send).not.toHaveBeenCalled();
  });
});
