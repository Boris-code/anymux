// The actual composed workbench and its HTTP/auth/Hub plugins, without the installed panel or its tmux.
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Context } from 'cordis';
import { hashPassword } from '../../lib/auth.js';
import { NodeLink } from '../../lib/hub/node-link.js';
import { selectTmuxServer } from '../../lib/tmux-server.js';
import { cleanupPrivateTmux, parsePrivateTmuxIdentity, PRIVATE_TMUX_IDENTITY_FORMAT } from './private-tmux.js';

delete process.env.TMUX;
delete process.env.TMUX_PANE;
process.env.TERM = 'xterm-256color';
process.env.LC_ALL = 'en_US.UTF-8';
const binary = process.env.ANYMUX_CONTROL_TEST_TMUX ?? join(homedir(), '.local/share/anymux/bin/tmux');
if (!binary.startsWith('/')) throw new Error('Patched tmux must be an absolute path');
process.env.TMUX_BIN = binary;

const root = fileURLToPath(new URL('../..', import.meta.url));
const scratch = join(root, '.anymux');
await mkdir(scratch, { recursive: true });
const dir = await mkdtemp(join(scratch, 'nb-'));
const socket = join(dir, 's');
if (Buffer.byteLength(socket) >= 104) throw new Error('Worktree path is too long for a private tmux socket');
const exec = promisify(execFile);
const run = async args => (await exec(binary, ['-S', socket, ...args], { timeout: 5_000 })).stdout;
const readIdentity = async () => parsePrivateTmuxIdentity(await run(['display-message', '-p', PRIVATE_TMUX_IDENTITY_FORMAT]), socket);
const restoreSelection = selectTmuxServer({ socketPath: socket });
const fibers = [];
const servers = [];
const stopped = new Promise(resolve => {
  process.once('SIGINT', resolve);
  process.once('SIGTERM', resolve);
});
const tls = { cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') };
const ids = ['node', 'auth', 'workspace', 'status', 'terminal', 'control-terminal', 'files', 'dock'];
const hubIds = [...ids, 'server-registry', 'hub-relay', 'servers', 'ui', 'client', 'workbench'];
const observer = { page: null, streams: [] };
let identity, link, primaryError, workloadStarted = false;

async function add(ctx, name, config) {
  const plugin = await import(`../../plugins/${name}/index.js`);
  const fiber = ctx.plugin(plugin.default ?? plugin, config);
  fibers.push(fiber);
  await fiber;
}

async function createContext(configDir, nodeOnly) {
  await mkdir(configDir, { mode: 0o700 });
  const ctx = new Context();
  ctx.provide('launch', {
    host: '127.0.0.1', port: 0, localPort: nodeOnly ? null : 0, tls, configDir, nodeOnly,
    httpPort: null, maxConnections: 8, pollInterval: 1500, managedRuntime: true,
    auth: !nodeOnly, authCredentials: { username: 'fixture-owner', ...hashPassword('private-fixture') },
    tokenFileName: 'tokens.json',
  });
  ctx.provide('tmux', (await import('../../lib/tmux.js')).localTmux);
  ctx.provide('loader', { activeIds: () => nodeOnly ? ids : hubIds });
  await add(ctx, 'http');
  ctx.launch.port = ctx.http.port;
  servers.push(ctx.http);
  const config = {
    files: { roots: [root] },
    terminal: { disableLegacyTerminal: true },
    'control-terminal': { localIpc: process.env.ANYMUX_BENCHMARK_LOCAL_IPC === '1' },
  };
  for (const name of ids) await add(ctx, name, config[name]);

  const gateway = ctx.controlTerminals.windowGateway;
  const handle = gateway.handle.bind(gateway);
  gateway.handle = (ws, ...args) => {
    const record = { lane: ws.transport || (nodeOnly ? 'hub-node' : ws.extensions ? 'https' : 'loopback'), extensions: ws.extensions,
      openedAt: performance.now(), outputBytes: 0, snapshots: 0, closed: null, resizes: 0 };
    observer.streams.push(record);
    const send = ws.send.bind(ws);
    ws.send = (frame, ...arguments_) => {
      if (Buffer.isBuffer(frame) && frame[0] === 1) record.outputBytes += frame.length - 9;
      if (Buffer.isBuffer(frame) && (frame[0] === 2 || (frame[0] === 3 && frame.readUInt16BE(21) === 0))) record.snapshots++;
      return send(frame, ...arguments_);
    };
    ws.on('message', (raw, binary) => {
      if (binary) return;
      try {
        const { type } = JSON.parse(raw);
        if (String(type).startsWith('resize-')) record.resizes++;
        // Reproduce a stalled TCP read on this fixture only, after initial login.
        if (type === 'input' && !record.pausedControlMs && process.env.ANYMUX_BENCHMARK_STALL_TCP === '1') {
          const control = ws.transport === 'local-ipc' ? ws.ws : ws;
          control.pause();
          record.pausedControlMs = 1300;
          setTimeout(() => control.resume(), record.pausedControlMs).unref();
        }
      } catch { /* The real gateway validates the message. */ }
    });
    ws.once('close', (code) => { record.closed = code; });
    return handle(ws, ...args);
  };
  return ctx;
}

function fixtureLink(remote) {
  // Both listeners are local to this fixture. Use the live private Node listener
  // as the forwarded endpoint, while the production link owns TLS pinning,
  // bearer credentials, HTTP streaming and the proxied WebSocket upgrade.
  const pairing = remote.node.pairing;
  const server = { transport: { api: 'ssh', terminal: 'ssh' } };
  return new NodeLink({
    freePort: async () => remote.http.port,
    connection: {
      id: 'fixture-node', server,
      fetchPairing: async () => pairing,
      openForward: () => {
        const child = Object.assign(new EventEmitter(), { exitCode: null });
        child.kill = () => { child.exitCode = 0; child.emit('exit', 0, null); };
        return { child, whenFailed: new Promise(() => {}) };
      },
    },
  });
}

try {
  const config = join(dir, 'tmux.conf');
  const program = fileURLToPath(new URL('./native-terminal-workload.cjs', import.meta.url));
  await writeFile(config, 'set -g history-limit 2500\nset -g status off\nset -g mouse on\n');
  await run(['-f', config, 'new-session', '-d', '-s', 'native-terminal', '-x', '108', '-y', '32', '-c', root, process.execPath, program, 'PRIMARY']);
  workloadStarted = true;
  identity = await readIdentity();
  const [instanceId, sessionId, windowId, primaryPane] = (await run([
    'display-message', '-p', '#{pid}:#{start_time}|#{session_id}|#{window_id}|#{pane_id}',
  ])).trim().split('|');
  const secondaryPane = (await run(['split-window', '-h', '-d', '-l', '38%', '-t', primaryPane, '-c', root,
    '-P', '-F', '#{pane_id}', process.execPath, program, 'SECONDARY'])).trim();
  await exec('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-keyout', tls.key, '-out', tls.cert, '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1']);

  const remote = await createContext(join(dir, 'node'), true);
  const hub = await createContext(join(dir, 'hub'), false);
  await add(hub, 'server-registry');
  await hub.serverRegistry.create({ id: 'fixture-node', name: 'Fixture Node', address: { host: '127.0.0.1', user: 'fixture' } });
  link = fixtureLink(remote);
  hub.provide('hubLinks', { mode: async () => 'node', link: () => link });
  const capabilities = (await remote.node.info()).capabilities;
  hub.provide('serverHealth', { getStatus: () => ({ state: 'online', mode: 'node', capabilities, plugins: ids }) });
  for (const name of ['hub-relay', 'servers', 'ui', 'client', 'workbench']) await add(hub, name);
  // Run after the deferred xterm scripts and before the workbench boots.
  hub.ui.part('body', 96, '<script defer src="/__fixture/observer.js"></script>');
  hub.http.get('/__fixture/observer.js', async ({ res }) => {
    res.type('application/javascript').send(await readFile(new URL('./native-terminal-workbench-observer.js', import.meta.url), 'utf8'));
  });
  hub.http.post('/__fixture/page', async ({ body }) => { observer.page = await body(); return { ok: true }; });
  hub.http.get('/__fixture/page', () => ({ page: observer.page }));
  hub.http.get('/__fixture/status', async () => {
    const capture = await run(['capture-pane', '-p', '-t', primaryPane]);
    const geometry = await run(['list-panes', '-t', windowId, '-F', '#{pane_id}|#{pane_width}|#{pane_height}']);
    return { ...observer, capture, geometry: geometry.trim().split('\n') };
  });
  hub.http.get('/__fixture/interaction', async () => ({
    page: observer.page,
    primary: await run(['capture-pane', '-p', '-t', primaryPane]),
    secondary: await run(['capture-pane', '-p', '-t', secondaryPane]),
  }));
  hub.http.post('/__fixture/resize', async ({ body }) => {
    const { cols, rows } = await body() ?? {};
    if (!Number.isInteger(cols) || cols < 85 || cols > 135 || !Number.isInteger(rows) || rows < 22 || rows > 42) {
      throw new Error('Invalid fixture grid');
    }
    await run(['resize-window', '-t', windowId, '-x', String(cols), '-y', String(rows)]);
    return { ok: true };
  });
  const cfg = {
    loopbackURL: `${hub.http.localUrl}#/terminal/local/${encodeURIComponent(sessionId)}/${encodeURIComponent(windowId)}`,
    httpsURL: `https://127.0.0.1:${hub.http.port}/#/terminal/local/${encodeURIComponent(sessionId)}/${encodeURIComponent(windowId)}`,
    hubURL: `https://127.0.0.1:${hub.http.port}/#/terminal/fixture-node/${encodeURIComponent(sessionId)}/${encodeURIComponent(windowId)}`,
    certificate: tls.cert, socket, tmuxPid: identity.pid, dir, instanceId, sessionId, windowId, panes: [primaryPane, secondaryPane],
  };
  console.log(JSON.stringify(cfg));
  await stopped;
} catch (error) {
  primaryError = error;
  throw error;
} finally {
  link?.close();
  for (const http of servers) {
    for (const wss of [http.wss, http.localWss]) {
      for (const client of wss?.clients ?? []) client.terminate();
    }
  }
  for (const fiber of fibers.reverse()) await fiber.dispose();
  restoreSelection();
  if (workloadStarted) {
    await cleanupPrivateTmux({ dir, socket, identity, readIdentity, killServer: () => run(['kill-server']), primaryError });
  } else {
    // Do not erase a possible socket if new-session failed after launch.
    const socketExists = await lstat(socket).then(() => true, (error) => error.code !== 'ENOENT');
    if (!socketExists) await rm(dir, { recursive: true, force: true });
    else console.warn(`Retained ${dir}: startup did not establish the private tmux identity`);
  }
}
