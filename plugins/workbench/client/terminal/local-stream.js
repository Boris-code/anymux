import { newId } from '../model.js';

const receivers = new WeakMap();

function decodeBinary(global, value) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(value);
  const raw = global.atob(value);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

// The normal authenticated WebSocket owns the lease and liveness checks. Only
// its first message can select a local data channel, before input is enabled.
export function createWindowSocket(global, url, serverId, onLocalFailure) {
  const bridge = global.webkit?.messageHandlers?.anymuxLocalTerminal;
  if (serverId !== 'local' || global.location.hostname !== '127.0.0.1'
    || !onLocalFailure || typeof bridge?.postMessage !== 'function') {
    return new global.WebSocket(url);
  }
  const ws = new global.WebSocket(url + '&localIpc=1');
  ws.binaryType = 'arraybuffer';
  let handlers = receivers.get(global);
  if (!handlers) {
    handlers = new Map();
    receivers.set(global, handlers);
    global.__anymuxLocalTerminalEvent = event => handlers.get(event?.id)?.(event);
  }
  let id;
  let timer;
  const socket = {
    readyState: 0,
    get localIpc() { return !!id; },
    send(data) {
      if (socket.readyState !== 1) return false;
      if (!id) return ws.send(data);
      try { bridge.postMessage({ action: 'send', id, data }); }
      catch { fail(); return false; }
    },
    close() {
      if (socket.readyState === 3) return;
      socket.readyState = 3;
      global.clearTimeout(timer);
      ws.onmessage = ws.onclose = ws.onerror = null;
      if (id) {
        handlers.delete(id);
        try { bridge.postMessage({ action: 'close', id }); } catch { /* page detached */ }
      }
      ws.close();
    },
  };
  function fail() {
    if (socket.readyState === 3) return;
    socket.close();
    onLocalFailure();
    socket.onclose?.({ code: 1006 });
  }
  function deliver(data) {
    if (socket.readyState === 0) {
      global.clearTimeout(timer);
      socket.readyState = 1;
      socket.onopen?.();
    }
    socket.onmessage?.({ data });
  }
  ws.onerror = event => socket.onerror?.(event);
  ws.onclose = event => {
    if (id && (event.code === 1006 || event.code === 1011)) onLocalFailure();
    socket.close();
    socket.onclose?.(event);
  };
  ws.onmessage = ({ data }) => {
    if (id) return;
    if (socket.readyState === 1 || typeof data !== 'string') return deliver(data);
    let offer;
    try { offer = JSON.parse(data); } catch { return deliver(data); }
    if (offer?.type !== 'local-ipc') return deliver(data);
    id = newId('ipc');
    handlers.set(id, event => {
      if (event.type === 'close') {
        // Unix EOF can arrive before the WebSocket's authoritative close code.
        // Block input immediately and give the control channel time to finish.
        socket.readyState = 2;
        handlers.delete(id);
        global.clearTimeout(timer);
        timer = global.setTimeout(fail, 1000);
        return;
      }
      try {
        if (event.type === 'text') return deliver(event.data);
        if (event.type === 'binary') return deliver(decodeBinary(global, event.data));
      } catch { /* reconnect through the original transport */ }
      fail();
    });
    timer = global.setTimeout(fail, 5000);
    try { bridge.postMessage({ action: 'open', id, path: offer.path, token: offer.token }); }
    catch { fail(); }
  };
  return socket;
}
