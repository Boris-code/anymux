import { isUtf8 } from 'node:buffer';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmod, lstat, mkdir, rmdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isTrustedLocalRequest } from '../auth.js';
import { MAX_HELD_INPUT_BYTES } from './protocol.js';

const MAX_OUTPUT_BODY = 16 * 1024 * 1024 + 128;
const HANDSHAKE_MS = 3000;

// Called only after the panel's WebSocket upgrade and login checks.
export function canUseLocalWindowStream(req, url, nodeOnly, isServiceToken, platform = process.platform) {
  return platform === 'darwin' && !nodeOnly && url.searchParams.get('localIpc') === '1'
    && Boolean(req?.headers?.origin) && isTrustedLocalRequest(req, { isServiceToken });
}

/** Keep the authenticated WebSocket for liveness and use one local socket for gateway data. */
export class LocalWindowStream extends EventEmitter {
  constructor(ws) {
    super();
    this.ws = ws;
    this.OPEN = ws.OPEN;
    this.extensions = '';
    this.closed = false;
    this.onPong = () => this.emit('pong');
    this.onClose = () => this.dispose();
    this.fail = () => this.close(1011, 'Local stream unavailable');
    ws.on('pong', this.onPong);
    ws.once('close', this.onClose);
    ws.on('error', this.fail);
  }

  get transport() { return 'local-ipc'; }
  get readyState() { return this.closed ? 3 : this.ws.readyState; }
  get bufferedAmount() { return this.socket?.writableLength || 0; }
  ping() { this.ws.ping(); }

  async offer(handle) {
    let path, token;
    try {
      const dir = '/tmp/anymux-ipc-' + randomBytes(16).toString('hex');
      token = randomBytes(16).toString('hex');
      path = dir + '/stream.sock';
      await mkdir(dir, { mode: 0o700 });
      this.dir = dir;
      if (this.closed) return this.stopListening();
      this.server = createServer(socket => {
        if (!this.offered || this.socket || this.readyState !== this.OPEN) return socket.destroy();
        this.socket = socket;
        this.stopListening();
        socket.on('error', this.fail);
        socket.once('close', this.fail);
        socket.once('end', this.fail);
        this.receive(socket, token, handle);
      });
      this.server.listen({ path, backlog: 1 });
      await once(this.server, 'listening');
      this.server.on('error', () => this.offered ? this.fail() : this.stopListening());
      await chmod(path, 0o600);
      const [parent, file] = await Promise.all([lstat(dir), lstat(path)]);
      if (!this.server.listening || !parent.isDirectory() || (parent.mode & 0o7777) !== 0o700
        || !file.isSocket() || (file.mode & 0o7777) !== 0o600) throw new Error('Local stream permissions');
    } catch {
      if (this.closed) return;
      this.dispose();
      if (this.ws.readyState === this.OPEN) return handle(this.ws);
      return;
    }
    if (this.readyState !== this.OPEN) return this.dispose();
    this.offered = true;
    this.timer = setTimeout(this.fail, HANDSHAKE_MS);
    this.timer.unref();
    try {
      this.ws.send(JSON.stringify({ type: 'local-ipc', path, token }), { compress: false }, error => {
        if (error) this.fail();
      });
    } catch { this.fail(); }
  }

  receive(socket, token, handle) {
    const expected = Buffer.from(token, 'ascii');
    let size = 0;
    const readFrames = () => {
      while (this.readyState === this.OPEN) {
        if (!size) {
          const header = socket.read(4);
          if (!header) return;
          if (header.length !== 4) return this.fail();
          size = header.readUInt32BE();
          if (!size || size > MAX_HELD_INPUT_BYTES) return this.fail();
        }
        const body = socket.read(size);
        if (!body) return;
        if (body.length !== size || !isUtf8(body)) return this.fail();
        size = 0;
        this.emit('message', body);
      }
    };
    const authenticate = async () => {
      const proof = socket.read(expected.length);
      if (!proof) return;
      socket.off('readable', authenticate);
      if (proof.length !== expected.length || !timingSafeEqual(proof, expected)) return this.fail();
      clearTimeout(this.timer);
      if (this.readyState !== this.OPEN) return;
      try {
        await handle(this);
        if (this.readyState !== this.OPEN) return;
        socket.on('readable', readFrames);
        readFrames();
      } catch { this.fail(); }
    };
    socket.on('readable', authenticate);
  }

  send(data) {
    if (this.readyState !== this.OPEN) return;
    const binary = Buffer.isBuffer(data);
    const size = Buffer.byteLength(data) + 1;
    if (size > MAX_OUTPUT_BODY) return this.fail();
    const frame = Buffer.allocUnsafe(4 + size);
    frame.writeUInt32BE(size);
    frame[4] = binary ? 2 : 1;
    if (binary) data.copy(frame, 5);
    else frame.write(data, 5);
    this.socket.write(frame);
  }

  stopListening() {
    // Node unlinks the Unix socket when its listener closes.
    if (this.server?.listening) this.server.close();
    if (this.dir) {
      rmdir(this.dir).catch(() => {});
      this.dir = null;
    }
  }

  dispose({ closing = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.stopListening();
    this.socket?.destroy();
    this.ws.off('pong', this.onPong);
    this.ws.off('close', this.onClose);
    // The control socket can still emit errors during its close handshake.
    if (closing) this.ws.once('close', () => this.ws.off('error', this.fail));
    else this.ws.off('error', this.fail);
    this.emit('close');
  }

  close(code, reason) {
    if (this.closed) return;
    this.dispose({ closing: true });
    this.ws.close(code, reason);
  }

  terminate() {
    if (this.closed) return;
    this.dispose({ closing: true });
    this.ws.terminate();
  }
}
