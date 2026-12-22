import { EventEmitter, once } from 'node:events';
import { existsSync, lstatSync } from 'node:fs';
import { connect, Server } from 'node:net';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalWindowStream, canUseLocalWindowStream } from '../../lib/terminal/local-window-stream.js';
import { WindowStreamGateway } from '../../lib/terminal/window-gateway.js';
import { encodeOutputFrame } from '../../lib/terminal/window-protocol.js';

const url = new URL('http://127.0.0.1:7682/ws/window-stream/%402?instanceId=1:2&sessionId=$1&protocol=1&localIpc=1');
const cleanup = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture() {
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, ping: vi.fn(), send: vi.fn(),
    close: vi.fn(code => { ws.readyState = 3; ws.emit('close', code); }),
    terminate: vi.fn(() => ws.close(1006)),
  });
  const stream = new LocalWindowStream(ws);
  cleanup.push(() => stream.dispose());
  const lease = { close: vi.fn(), input: vi.fn() };
  const binary = encodeOutputFrame(3, 1, Buffer.from([0, 255]));
  const subscribeWindow = vi.fn(async (_target, send) => {
    send({ type: 'ready', label: '中文' });
    send(binary);
    return lease;
  });
  const gateway = new WindowStreamGateway({ pool: { subscribeWindow } });
  const handle = vi.fn(socket => gateway.handle(socket, url.pathname, url.searchParams));
  const offer = async () => {
    await stream.offer(handle);
    return JSON.parse(ws.send.mock.calls[0][0]);
  };
  return { ws, stream, lease, handle, offer, binary, subscribeWindow };
}

async function open(path) {
  const client = connect(path);
  cleanup.push(() => client.destroy());
  await once(client, 'connect');
  return client;
}

function frame(payload) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(payload.length);
  return Buffer.concat([head, payload]);
}

describe('local window stream selection', () => {
  it.each(['close', 'terminate'])('handles late socket errors until %s completes', method => {
    const { ws, stream } = fixture();
    ws[method].mockImplementationOnce(() => { ws.readyState = 2; });
    stream[method]();
    expect(stream.closed).toBe(true);
    expect(() => ws.emit('error', new Error('connection reset'))).not.toThrow();
    expect(ws[method]).toHaveBeenCalledOnce();
    ws.emit('close', 1006);
    expect(ws.listenerCount('error')).toBe(0);
  });

  it('requires an explicit request from the same-origin Mac loopback panel', () => {
    const req = {
      socket: { remoteAddress: '127.0.0.1', localPort: 7682 },
      headers: { host: url.host, origin: url.origin }, url: url.pathname + url.search,
    };
    const check = (request = req, target = url, nodeOnly = false, platform = 'darwin') =>
      canUseLocalWindowStream(request, target, nodeOnly, token => token === 'node-token', platform);
    expect(check()).toBe(true);
    expect(check(req, url, false, 'linux')).toBe(false);
    expect(check(req, url, false, 'win32')).toBe(false);
    expect(check(req, url, true)).toBe(false);
    expect(check(req, new URL(url.pathname, url))).toBe(false);
    expect(check({ ...req, socket: { ...req.socket, remoteAddress: '192.0.2.1' } })).toBe(false);
    for (const extra of [{ origin: undefined }, { origin: 'https://example.com' }, { 'x-forwarded-for': '127.0.0.1' }, { authorization: 'Bearer node-token' }]) {
      expect(check({ ...req, headers: { ...req.headers, ...extra } })).toBe(false);
    }
  });

});

describe.skipIf(process.platform === 'win32')('local window stream over a Unix socket', () => {
  it('uses the ordinary gateway before any offer if the listener cannot start', async () => {
    const { ws, stream, handle } = fixture();
    const listen = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(() => { throw new Error('unavailable'); });
    await stream.offer(handle);
    expect(handle).toHaveBeenCalledWith(ws);
    expect(JSON.parse(ws.send.mock.calls[0][0]).type).toBe('ready');
    ws.close(1000);
    await vi.waitFor(() => expect(existsSync(dirname(listen.mock.calls[0][0].path))).toBe(false));
  });

  it('authenticates once, frames UTF-8 and binary output and preserves fragmented input order', async () => {
    const { ws, stream, lease, handle, offer, binary } = fixture();
    const { type, path, token } = await offer();
    expect(type).toBe('local-ipc');
    expect(path).toMatch(/^\/tmp\/anymux-ipc-[0-9a-f]{32}\/stream\.sock$/);
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(path).not.toContain(token);
    expect(lstatSync(dirname(path)).mode & 0o7777).toBe(0o700);
    expect(lstatSync(path).mode & 0o7777).toBe(0o600);
    const client = await open(path);
    const received = [];
    client.on('data', bytes => received.push(bytes));
    client.write(token.slice(0, 9));
    await new Promise(resolve => setImmediate(resolve));
    expect(handle).not.toHaveBeenCalled();
    const input = data => frame(Buffer.from(JSON.stringify({ type: 'input', paneId: '%3', data })));
    const first = input('甲');
    client.write(Buffer.concat([Buffer.from(token.slice(9)), first.subarray(0, 2)]));
    const expected = Buffer.concat([
      frame(Buffer.from('\x01' + JSON.stringify({ type: 'ready', label: '中文' }))),
      frame(Buffer.concat([Buffer.from([2]), binary])),
    ]);
    await vi.waitFor(() => expect(Buffer.concat(received)).toEqual(expected));
    expect(handle).toHaveBeenCalledWith(stream);
    expect(stream.transport).toBe('local-ipc');
    expect(ws.send).toHaveBeenCalledOnce();
    expect(ws.listenerCount('message')).toBe(0);
    ws.emit('message', JSON.stringify({ type: 'input', paneId: '%3', data: 'ignored' }));
    client.write(first.subarray(2, 10));
    await new Promise(resolve => setImmediate(resolve));
    client.write(Buffer.concat([first.subarray(10), input('b'), input('c')]));
    await vi.waitFor(() => expect(lease.input.mock.calls.map(args => args[1])).toEqual(['甲', 'b', 'c']));
    client.end();
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1011, expect.any(String)));
    expect(lease.close).toHaveBeenCalledOnce();
    expect(ws.listenerCount('pong')).toBe(0);
    expect(existsSync(dirname(path))).toBe(false);
  });

  it('rejects the wrong token before subscribing and removes the listener', async () => {
    const { ws, handle, offer } = fixture();
    const { path } = await offer();
    const client = await open(path);
    client.write('x'.repeat(32));
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1011, expect.any(String)));
    expect(handle).not.toHaveBeenCalled();
    expect(existsSync(dirname(path))).toBe(false);
  });

  it('expires a missing handshake in three seconds and releases the directory', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { ws, offer, handle } = fixture();
    const { path } = await offer();
    vi.advanceTimersByTime(3000);
    expect(ws.close).toHaveBeenCalledWith(1011, expect.any(String));
    expect(handle).not.toHaveBeenCalled();
    vi.useRealTimers();
    await vi.waitFor(() => expect(existsSync(dirname(path))).toBe(false));
  });

  it.each([0, 1024 * 1024 + 1, 0xffffffff])('rejects a %i byte input header before reading the body', async size => {
    const { ws, offer, lease } = fixture();
    const { path, token } = await offer();
    const client = await open(path);
    client.resume();
    const header = Buffer.alloc(4);
    header.writeUInt32BE(size);
    client.write(Buffer.concat([Buffer.from(token), header]));
    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(1011, expect.any(String)));
    expect(lease.input).not.toHaveBeenCalled();
    expect(lease.close).toHaveBeenCalledOnce();
  });

  it('reports queued local bytes to the gateway and preserves its backpressure close code', async () => {
    const { ws, stream, offer, subscribeWindow, lease } = fixture();
    const { path, token } = await offer();
    const client = await open(path);
    client.write(token);
    await once(client, 'data');
    const send = subscribeWindow.mock.calls[0][1];
    stream.socket.cork();
    send(Buffer.alloc(1024 * 1024));
    expect(stream.bufferedAmount).toBe(1024 * 1024 + 5);
    expect(() => send({ type: 'ready' })).toThrow(/too slow/);
    expect(ws.close).toHaveBeenCalledWith(1013, expect.any(String));
    expect(lease.close).toHaveBeenCalledOnce();
  });

  it('closes oversized output before allocating the wire frame', async () => {
    const { ws, stream, offer, lease } = fixture();
    const { path, token } = await offer();
    const client = await open(path);
    client.write(token);
    await once(client, 'data');
    stream.send(Buffer.alloc(16 * 1024 * 1024 + 128));
    expect(ws.close).toHaveBeenCalledWith(1011, expect.any(String));
    expect(lease.close).toHaveBeenCalledOnce();
  });

  it('terminates both transports on a failed heartbeat', async () => {
    const { ws, stream, offer, lease } = fixture();
    const { path, token } = await offer();
    const client = await open(path);
    client.write(token);
    await once(client, 'data');
    const closed = once(client, 'close');
    stream.terminate();
    await closed;
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(lease.close).toHaveBeenCalledOnce();
  });

  it('forwards WebSocket liveness and releases the lease when the WebSocket goes away', async () => {
    const { ws, offer, stream, lease } = fixture();
    const { path, token } = await offer();
    const client = await open(path);
    client.resume();
    client.write(token);
    await once(client, 'data');
    const pong = vi.fn();
    stream.on('pong', pong);
    stream.ping();
    expect(ws.ping).toHaveBeenCalledOnce();
    ws.emit('pong');
    expect(pong).toHaveBeenCalledOnce();
    const closed = once(client, 'close');
    ws.close(1000);
    await closed;
    expect(lease.close).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledOnce();
    expect(stream.readyState).toBe(3);
  });
});
