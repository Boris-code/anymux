import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { Context } from 'cordis';
import {
  createToken,
  getTokenInfo,
  hashPassword,
  initTokenPersistence,
  revokeToken,
} from '../../lib/auth.js';
import { LanIpSyncService } from '../../lib/lan-ip-sync/service.js';
import { detectLanNetwork, listLanIpv4s } from '../../lib/net/lan-ip.js';
import { readRoamingConfig, resolveRelayPageUrl, writeRoamingConfig } from '../../lib/roaming-config.js';
import { apply as applyAuth } from '../../plugins/auth/index.js';
import { createRoamingRouter } from '../../plugins/roaming/index.js';
import { migrateLegacyRelayConfigOutOfRepo } from '../../plugins/ui/relay-config.js';
import UiService from '../../plugins/ui/index.js';
import { isRelayable } from '../../lib/hub/proxy.js';
import { POSIX_MODES } from '../helpers/permissions.js';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeTempDir(prefix = 'anymux-roaming-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('lib/net/lan-ip.js', () => {
  it('prefers OS default-route interface over virtual/Docker NICs and filters loopback/link-local', async () => {
    const interfaces = {
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      bridge100: [{ address: '192.168.64.1', family: 'IPv4', internal: false }],
      en0: [
        { address: '169.254.12.34', family: 'IPv4', internal: false },
        { address: '192.168.1.55', family: 'IPv4', internal: false },
      ],
    };
    expect(listLanIpv4s(interfaces)).toEqual(['192.168.64.1', '192.168.1.55']);

    const net = await detectLanNetwork({
      interfaces,
      platform: 'darwin',
      run: async () => ({ stdout: '   route to: default\n  interface: en0\n' }),
      udpProbe: async () => null,
    });
    expect(net.primaryIp).toBe('192.168.1.55');
    expect(net.allLanIps).toEqual(['192.168.1.55', '192.168.64.1']);
    expect(net.signature).toBe('192.168.1.55|192.168.1.55,192.168.64.1');
  });
});

describe('lib/roaming-config.js & legacy repo migration', () => {
  it('reads/writes roaming.json (0600) in configDir, supports custom HTTPS domains, and falls back read-only to duckdns.env', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'duckdns.env'), 'DUCKDNS_DOMAIN=mybox\nDUCKDNS_TOKEN=legacy-tok\n', { mode: 0o600 });

    const fallback = readRoamingConfig({ configDir: dir, env: {} });
    expect(fallback.duckdns.domain).toBe('mybox');
    expect(fallback.duckdns.token).toBe('legacy-tok');
    expect(fallback.duckdns.enabled).toBe(true);

    const saved = writeRoamingConfig({ configDir: dir, env: {} }, {
      duckdns: { enabled: true, domain: 'box.duckdns.org', token: 'fresh-tok' },
      relay: { pagesUrl: 'https://relay.example.com/jump' },
    });
    expect(saved.duckdns.domain).toBe('box');
    expect(saved.duckdns.fqdn).toBe('box.duckdns.org');
    expect(saved.duckdns.token).toBe('fresh-tok');
    expect(saved.relay.pagesUrl).toBe('https://relay.example.com/jump/');
    if (POSIX_MODES) expect(statSync(join(dir, 'roaming.json')).mode & 0o777).toBe(0o600);

    expect(resolveRelayPageUrl({ configDir: dir, env: {} })).toBe('https://relay.example.com/jump/');
    expect(resolveRelayPageUrl({ configDir: dir, env: { ANYMUX_RELAY_PAGE: 'https://example.github.io/panel' } }))
      .toBe('https://example.github.io/panel/');
  });

  it('migrates legacy repo-tree relay-config.js files out to configDir/roaming.json and deletes them from repo', () => {
    const repo = makeTempDir('anymux-repo-');
    const cfg = makeTempDir('anymux-cfg-');
    mkdirSync(join(repo, 'plugins', 'ui', 'client', 'js'), { recursive: true });
    mkdirSync(join(repo, 'public', 'js'), { recursive: true });
    const pluginLegacy = join(repo, 'plugins', 'ui', 'client', 'js', 'relay-config.js');
    const publicLegacy = join(repo, 'public', 'js', 'relay-config.js');
    writeFileSync(pluginLegacy, "window.PANEL_RELAY_PAGE = 'https://example.github.io/my-relay/';\n");
    writeFileSync(publicLegacy, "window.PANEL_RELAY_PAGE = 'https://example.github.io/old/';\n");

    const res = migrateLegacyRelayConfigOutOfRepo({ repoRoot: repo, configDir: cfg, env: {} });
    expect(res.migrated).toBe(true);
    expect(res.pagesUrl).toBe('https://example.github.io/my-relay/');
    expect(existsSync(pluginLegacy)).toBe(false);
    expect(existsSync(publicLegacy)).toBe(false);
    expect(existsSync(join(repo, 'public'))).toBe(false);
    expect(readRoamingConfig({ configDir: cfg, env: {} }).relay.pagesUrl).toBe('https://example.github.io/my-relay/');
  });
});

describe('auth ping, trusted metadata, and synchronous revokeToken flush', () => {
  it('flushes tokens.json immediately on revokeToken and returns trusted flag on getTokenInfo', () => {
    const dir = makeTempDir();
    const file = join(dir, 'tokens.json');
    const map = new Map();
    initTokenPersistence(map, file);
    const trustedTok = createToken(map, { trusted: true });
    const shortTok = createToken(map, { trusted: false });
    expect(getTokenInfo(map, trustedTok)?.trusted).toBe(true);
    expect(getTokenInfo(map, shortTok)?.trusted).toBe(false);

    revokeToken(map, trustedTok);
    const persisted = JSON.parse(readFileSync(file, 'utf8'));
    expect(persisted.map(([t]) => t)).toEqual([shortTok]);
  });

  it('serves unauthenticated GET/OPTIONS /api/auth/ping with PNA+CORS headers and includes trusted in /api/auth/check', async () => {
    const dir = makeTempDir();
    const app = express();
    const effects = [];
    const ctx = {
      launch: {
        auth: true,
        nodeOnly: false,
        authCredentials: { username: 'admin', ...hashPassword('password123') },
        configDir: dir,
        tokenFileName: 'tokens.json',
      },
      node: { isNodeToken: () => false },
      http: {
        use: (h) => app.use(h),
        mount: (p, r) => app.use(p, express.json(), r),
        useUpgrade: () => {},
      },
      effect: (fn) => { const c = fn(); if (c) effects.push(c); },
      inject: () => {},
      provide: (_n, svc) => { ctx.auth = svc; },
    };
    applyAuth(ctx, { trustLocal: false });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(async () => {
      await new Promise((r) => server.close(r));
      effects.reverse().forEach((c) => c());
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    for (const method of ['OPTIONS', 'GET']) {
      const pingRes = await fetch(`${base}/api/auth/ping`, {
        method,
        headers: { Origin: 'https://example.github.io' },
      });
      expect(pingRes.status).toBe(204);
      expect(pingRes.headers.get('access-control-allow-origin')).toBe('https://example.github.io');
      expect(pingRes.headers.get('access-control-allow-private-network')).toBe('true');
      expect(pingRes.headers.get('cache-control')).toBe('no-store');
    }

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password123', trusted: true }),
    });
    const token = (await loginRes.json()).data.token;
    const checkRes = await fetch(`${base}/api/auth/check`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect((await checkRes.json()).data).toEqual({ authenticated: true, trusted: true, local: false });

    // Logout immediately flushes tokens.json
    const logoutRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(logoutRes.status).toBe(200);
    expect(JSON.parse(readFileSync(join(dir, 'tokens.json'), 'utf8'))).toEqual([]);
  });
});

describe('dynamic /js/relay-config.js & LanIpSyncService managed desktop mode', () => {
  it('serves /js/relay-config.js dynamically with no-store and skips static hashing on login.html', async () => {
    const dir = makeTempDir();
    const app = express();
    const root = new Context();
    root.provide('launch', { configDir: dir, managedRuntime: false, settingsPath: null });
    root.provide('logger', { info: vi.fn(), warn: vi.fn() });
    root.provide('http', {
      get: (path, handler) => app.get(path, (req, res) => handler({ req, res })),
      mount: (p, r) => app.use(p, r),
    });
    const fiber = root.plugin(UiService);
    await fiber;
    const ui = root.get('ui');
    cleanups.push(() => fiber.dispose());
    const server = createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${server.address().port}`;

    let resp = await fetch(`${base}/js/relay-config.js`);
    expect(resp.headers.get('cache-control')).toBe('no-store');
    expect(await resp.text()).toBe('window.PANEL_RELAY_PAGE = "";\n');

    writeRoamingConfig({ configDir: dir, env: {} }, { relay: { pagesUrl: 'https://relay.example.com/' } });
    resp = await fetch(`${base}/js/relay-config.js`);
    expect(await resp.text()).toBe('window.PANEL_RELAY_PAGE = "https://relay.example.com/";\n');

    // login.html must keep bare /js/relay-config.js (not content-hashed)
    ui.contribute(new URL('../../plugins/auth/client/page.json', import.meta.url));
    const renderedLogin = await ui.renderPage('login.html');
    expect(renderedLogin).toContain('src="/js/relay-config.js"');
    expect(renderedLogin).not.toMatch(/\/js\/relay-config\.js\?h=/);
  });

  it('syncs DuckDNS via pure Node fetch and hot-reloads managed desktop TLS certificates', async () => {
    const dir = makeTempDir();
    const settingsPath = join(dir, 'settings.json');
    const caDir = join(dir, 'tls', 'authority');
    mkdirSync(caDir, { recursive: true });
    writeFileSync(join(caDir, 'ca.crt'), 'ca-cert');
    writeFileSync(join(caDir, 'ca.key'), 'ca-key');
    writeFileSync(settingsPath, JSON.stringify({
      schemaVersion: 1,
      initialized: true,
      tls: { cert: join(dir, 'tls/leaves/old/cert.pem'), key: join(dir, 'tls/leaves/old/key.pem'), ca: join(caDir, 'ca.crt') },
      relay: { enabled: true, domain: 'mybox', pagesURL: 'https://relay.example.com/', duckdnsToken: 'duck-secret' },
    }));
    writeFileSync(join(dir, 'service-state.json'), JSON.stringify({ tlsCertificate: join(dir, 'tls/leaves/old/cert.pem') }));

    const nextTls = {
      cert: join(dir, 'tls/leaves/new-id/cert.pem'),
      key: join(dir, 'tls/leaves/new-id/key.pem'),
      ca: join(caDir, 'ca.crt'),
    };
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, text: async () => 'OK' }));
    const reloadTls = vi.fn(() => true);
    const ensureCertificates = vi.fn(async () => nextTls);

    const svc = new LanIpSyncService({
      configDir: dir,
      settingsPath,
      managedRuntime: true,
      tls: { cert: join(dir, 'tls/leaves/old/cert.pem'), key: join(dir, 'tls/leaves/old/key.pem'), ca: join(caDir, 'ca.crt') },
      env: {},
      reloadTls,
      fetch: fetchMock,
      ensureCertificates,
      detectNetwork: async () => ({
        primaryIp: '192.168.1.77',
        allLanIps: ['192.168.1.77', '10.0.0.5'],
        signature: '192.168.1.77|10.0.0.5,192.168.1.77',
      }),
      logger: { info: vi.fn(), warn: vi.fn() },
    });

    expect(svc.isEnabled()).toBe(true);
    const res = await svc.syncOnce();
    expect(res).toEqual({ ip: '192.168.1.77', duckdnsOk: true, certReloaded: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toContain('domains=mybox');
    expect(fetchMock.mock.calls[0][0]).toContain('ip=192.168.1.77');
    expect(ensureCertificates).toHaveBeenCalledWith(dir, { ips: ['192.168.1.77', '10.0.0.5'] });
    expect(reloadTls).toHaveBeenCalledWith(nextTls);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).tls.cert).toBe(nextTls.cert);
    expect(JSON.parse(readFileSync(join(dir, 'service-state.json'), 'utf8')).tlsCertificate).toBe(nextTls.cert);
    expect(svc.getStatus()).toMatchObject({ lastSyncedIp: '192.168.1.77', lastSyncedDomain: 'mybox', lastError: null });
  });
});

describe('plugins/roaming HTTP endpoints & Hub-only boundary', () => {
  it('marks /api/roaming/* as hub-only and serves status, config, sync, export-relay, and check without leaking tokens', async () => {
    expect(isRelayable('/api/roaming/status')).toBe(false);
    expect(isRelayable('/api/roaming/config')).toBe(false);

    const dir = makeTempDir();
    const app = express();
    app.use(express.json());
    const reloadConfig = vi.fn();
    const syncOnce = vi.fn(async () => ({ ip: '192.168.1.20', duckdnsOk: true, certReloaded: false }));
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('dns.alidns.com')) {
        return { ok: true, status: 200, json: async () => ({ Status: 0, Answer: [{ type: 1, data: '192.168.1.20' }] }) };
      }
      return { ok: true, status: 200, text: async () => 'OK' };
    });

    const router = createRoamingRouter({
      launch: {
        configDir: dir,
        host: '0.0.0.0',
        port: 7681,
        tls: { cert: join(dir, 'tls/cert.pem'), key: join(dir, 'tls/key.pem'), ca: join(dir, 'ca/ca.crt') },
        managedRuntime: false,
      },
      http: { port: 7681, config: { host: '0.0.0.0', tls: { cert: join(dir, 'tls/cert.pem'), key: join(dir, 'tls/key.pem') } } },
      auth: { loginOnly: (_req, _res, next) => next() },
      lanIpSync: { reloadConfig, syncOnce, getStatus: () => ({ running: true, lastSyncedIp: '192.168.1.20', lastSyncedAt: 1234, lastError: null }) },
      detectNetwork: async () => ({ primaryIp: '192.168.1.20', allLanIps: ['192.168.1.20'], signature: '192.168.1.20|192.168.1.20' }),
      fetchFn: fetchMock,
      probePing: async () => true,
    });
    app.use('/api/roaming', router);
    const server = createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Save config with secret DuckDNS token + custom HTTPS pagesUrl
    const putRes = await fetch(`${base}/api/roaming/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        duckdns: { enabled: true, domain: 'mybox', token: 'top-secret-duckdns-token' },
        relay: { pagesUrl: 'https://relay.example.com/' },
      }),
    });
    expect(putRes.status).toBe(200);
    const putJson = await putRes.json();
    expect(JSON.stringify(putJson)).not.toContain('top-secret-duckdns-token');
    expect(putJson.data.duckdns.hasToken).toBe(true);
    expect(putJson.data.duckdns.fqdn).toBe('mybox.duckdns.org');
    expect(putJson.data.relay.pagesUrl).toBe('https://relay.example.com/');
    expect(putJson.data.pairingUri).toBe('anymux://connect?ip=192.168.1.20&port=7681&dns=mybox');
    expect(reloadConfig).toHaveBeenCalledOnce();

    // Trigger sync
    const syncRes = await fetch(`${base}/api/roaming/sync`, { method: 'POST' });
    expect((await syncRes.json()).data.sync.duckdnsOk).toBe(true);
    expect(syncOnce).toHaveBeenCalledWith({ force: true });

    // Export relay site into configDir/relay-site
    const expRes = await fetch(`${base}/api/roaming/export-relay`, { method: 'POST' });
    const expJson = await expRes.json();
    expect(expRes.status).toBe(200);
    expect(expJson.data.siteDir).toBe(join(dir, 'relay-site'));
    expect(expJson.data.files).toContain('relay-config.js');
    expect(readFileSync(join(dir, 'relay-site', 'relay-config.js'), 'utf8')).toContain('mybox.duckdns.org');

    // Run 6-item connectivity self-check (including ipAllowlist)
    const checkRes = await fetch(`${base}/api/roaming/check`, { method: 'POST' });
    const checkJson = await checkRes.json();
    expect(checkJson.data.items.map((i) => i.id)).toEqual([
      'lanHttps',
      'ipAllowlist',
      'certSanMatch',
      'pingEndpoint',
      'duckdnsMatch',
      'relayPageReachable',
    ]);
    expect(checkJson.data.items.find((i) => i.id === 'ipAllowlist').status).toBe('pass');
    expect(checkJson.data.items.find((i) => i.id === 'duckdnsMatch').status).toBe('pass');
    expect(checkJson.data.items.find((i) => i.id === 'relayPageReachable').status).toBe('pass');
  });

  it('detects non-RFC1918 primary IP, exposes suggestedCidrs, validates/persists allowCidrs, updates pairingUri, and verifies ipAllowlist check', async () => {
    const dir = makeTempDir();
    const app = express();
    app.use(express.json());
    const reloadConfig = vi.fn();

    app.use('/api/roaming', createRoamingRouter({
      launch: {
        configDir: dir,
        host: '0.0.0.0',
        port: 7681,
        tls: { cert: join(dir, 'tls/cert.pem'), key: join(dir, 'tls/key.pem'), ca: join(dir, 'ca/ca.crt') },
        managedRuntime: false,
      },
      http: { port: 7681, config: { host: '0.0.0.0', tls: { cert: join(dir, 'tls/cert.pem'), key: join(dir, 'tls/key.pem') } } },
      auth: { loginOnly: (_req, _res, next) => next() },
      lanIpSync: { reloadConfig, getStatus: () => ({ running: false }) },
      detectNetwork: async () => ({ primaryIp: '198.51.100.20', allLanIps: ['198.51.100.20'], signature: '198.51.100.20|198.51.100.20' }),
      probePing: async () => true,
    }));
    const server = createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Initially blocked with clear suggestedCidrs and pairingUri omitting allow=
    const initialStatus = (await (await fetch(`${base}/api/roaming/status`)).json()).data;
    expect(initialStatus.network.primaryIpAllowed).toBe(false);
    expect(initialStatus.network.suggestedCidrs).toEqual(['198.51.0.0/16', '198.0.0.0/8']);
    expect(initialStatus.pairingUri).toBe('anymux://connect?ip=198.51.100.20&port=7681');

    // Self-check reports ipAllowlist fail with exact suggested CIDRs
    const failCheck = (await (await fetch(`${base}/api/roaming/check`, { method: 'POST' })).json()).data;
    const failItem = failCheck.items.find((i) => i.id === 'ipAllowlist');
    expect(failItem.status).toBe('fail');
    expect(failItem.detail).toContain('198.51.0.0/16');
    expect(failItem.detail).toContain('198.0.0.0/8');

    // Rejects invalid / dangerous CIDRs with 400
    for (const bad of ['198.51.100.0/7', '127.0.0.0/8', '169.254.0.0/16', '224.0.0.0/4', 'not-a-cidr']) {
      const badRes = await fetch(`${base}/api/roaming/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowCidrs: bad }),
      });
      expect(badRes.status, bad).toBe(400);
    }

    // Accepts top-level comma-separated string, canonicalizes, persists to roaming.json, updates pairingUri
    const okRes = await fetch(`${base}/api/roaming/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowCidrs: '198.51.100.42/24, 203.0.113.5/8' }),
    });
    expect(okRes.status).toBe(200);
    const updated = (await okRes.json()).data;
    expect(updated.relay.allowCidrs).toEqual(['198.51.100.0/24', '203.0.0.0/8']);
    expect(updated.network.primaryIpAllowed).toBe(true);
    expect(updated.network.suggestedCidrs).toEqual([]);
    expect(updated.pairingUri).toBe('anymux://connect?ip=198.51.100.20&port=7681&allow=198.51.100.0/24,203.0.0.0/8');
    expect(readRoamingConfig({ configDir: dir, env: {} }).relay.allowCidrs).toEqual(['198.51.100.0/24', '203.0.0.0/8']);

    // Self-check now passes ipAllowlist
    const passCheck = (await (await fetch(`${base}/api/roaming/check`, { method: 'POST' })).json()).data;
    const passItem = passCheck.items.find((i) => i.id === 'ipAllowlist');
    expect(passItem.status).toBe('pass');
    expect(passItem.detail).toContain('198.51.100.0/24');

    // Also verifies managed settings.json persistence via PUT /api/roaming/config
    const managedDir = makeTempDir('anymux-roaming-managed-');
    const settingsPath = join(managedDir, 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({ schemaVersion: 1, initialized: true, relay: { enabled: false } }));
    const managedApp = express();
    managedApp.use(express.json());
    managedApp.use('/api/roaming', createRoamingRouter({
      launch: { configDir: managedDir, settingsPath, managedRuntime: true, host: '0.0.0.0', port: 17681, tls: null },
      http: { port: 17681, config: { host: '0.0.0.0', tls: null } },
      auth: { loginOnly: (_req, _res, next) => next() },
      detectNetwork: async () => ({ primaryIp: '203.0.113.10', allLanIps: ['203.0.113.10'], signature: '203.0.113.10|203.0.113.10' }),
    }));
    const managedServer = createServer(managedApp);
    await new Promise((r) => managedServer.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => managedServer.close(r)));
    const mBase = `http://127.0.0.1:${managedServer.address().port}`;
    const mPut = await fetch(`${mBase}/api/roaming/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relay: { allowCidrs: ['203.0.0.0/8'] } }),
    });
    expect(mPut.status).toBe(200);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).relay.allowCidrs).toEqual(['203.0.0.0/8']);
  });

  it('delegates POST /api/roaming/ca/ensure to dynamic lanIpSync.ensureCertificatesNow and falls back to managed state sync + refreshPairing', async () => {
    const dir = makeTempDir();
    const settingsPath = join(dir, 'settings.json');
    const caDir = join(dir, 'tls', 'authority');
    mkdirSync(caDir, { recursive: true });
    writeFileSync(join(caDir, 'ca.crt'), 'ca-cert');
    writeFileSync(join(caDir, 'ca.key'), 'ca-key');
    const oldTls = { cert: join(dir, 'tls/leaves/old/cert.pem'), key: join(dir, 'tls/leaves/old/key.pem'), ca: join(caDir, 'ca.crt') };
    const nextTls1 = { cert: join(dir, 'tls/leaves/new-1/cert.pem'), key: join(dir, 'tls/leaves/new-1/key.pem'), ca: join(caDir, 'ca.crt') };
    const nextTls2 = { cert: join(dir, 'tls/leaves/new-2/cert.pem'), key: join(dir, 'tls/leaves/new-2/key.pem'), ca: join(caDir, 'ca.crt') };
    writeFileSync(settingsPath, JSON.stringify({ schemaVersion: 1, initialized: true, tls: oldTls }));
    writeFileSync(join(dir, 'service-state.json'), JSON.stringify({ tlsCertificate: oldTls.cert }));

    const reloadTls = vi.fn(() => true);
    const refreshPairing = vi.fn(async () => {});
    const svc = new LanIpSyncService({
      configDir: dir,
      settingsPath,
      managedRuntime: true,
      tls: oldTls,
      env: {},
      reloadTls: async (tls) => {
        const ok = reloadTls(tls);
        if (ok) await refreshPairing();
        return ok;
      },
      ensureCertificates: vi.fn(async () => nextTls1),
      detectNetwork: async () => ({ primaryIp: '192.168.1.30', allLanIps: ['192.168.1.30'], signature: '192.168.1.30|192.168.1.30' }),
      logger: { info: vi.fn(), warn: vi.fn() },
    });

    // Dynamic getter starts as null, then resolves late-registered lanIpSync
    let currentSync = null;
    const fallbackReload = vi.fn(() => true);
    const fallbackRefresh = vi.fn(async () => {});
    const app = express();
    app.use(express.json());
    app.use('/api/roaming', createRoamingRouter({
      launch: { configDir: dir, settingsPath, managedRuntime: true, host: '0.0.0.0', port: 17681, tls: oldTls },
      http: { port: 17681, config: { host: '0.0.0.0', tls: oldTls }, reloadTls: fallbackReload },
      auth: { loginOnly: (_req, _res, next) => next() },
      lanIpSync: () => currentSync,
      refreshPairing: fallbackRefresh,
      ensureCertificates: vi.fn(async () => nextTls2),
      detectNetwork: async () => ({ primaryIp: '192.168.1.30', allLanIps: ['192.168.1.30'], signature: '192.168.1.30|192.168.1.30' }),
    }));
    const server = createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${server.address().port}`;

    // 1. Without lanIpSync: fallback path still persists settings.json, service-state.json, reloads TLS, and refreshes pairing
    let res = await fetch(`${base}/api/roaming/ca/ensure`, { method: 'POST' });
    let body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.reloaded).toBe(true);
    expect(fallbackReload).toHaveBeenCalledWith(nextTls2);
    expect(fallbackRefresh).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).tls.cert).toBe(nextTls2.cert);
    expect(JSON.parse(readFileSync(join(dir, 'service-state.json'), 'utf8')).tlsCertificate).toBe(nextTls2.cert);

    // 2. Once lanIpSync is registered later, dynamic getter delegates to svc.ensureCertificatesNow()
    currentSync = svc;
    res = await fetch(`${base}/api/roaming/ca/ensure`, { method: 'POST' });
    body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.reloaded).toBe(true);
    expect(reloadTls).toHaveBeenCalledWith(nextTls1);
    expect(refreshPairing).toHaveBeenCalledOnce();
    expect(svc.tls.cert).toBe(nextTls1.cert);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).tls.cert).toBe(nextTls1.cert);
    expect(JSON.parse(readFileSync(join(dir, 'service-state.json'), 'utf8')).tlsCertificate).toBe(nextTls1.cert);
  });

  it('omits pairingUri when TLS or LAN listening is disabled', async () => {
    const dir = makeTempDir();
    for (const cfg of [
      { host: '0.0.0.0', tls: null },
      { host: '127.0.0.1', tls: { cert: join(dir, 'c.pem'), key: join(dir, 'k.pem') } },
    ]) {
      const app = express();
      app.use('/api/roaming', createRoamingRouter({
        launch: { configDir: dir, host: cfg.host, port: 7681, tls: cfg.tls, managedRuntime: false },
        http: { port: 7681, config: { host: cfg.host, tls: cfg.tls } },
        auth: { loginOnly: (_req, _res, next) => next() },
        detectNetwork: async () => ({ primaryIp: '192.168.1.20', allLanIps: ['192.168.1.20'], signature: '192.168.1.20|192.168.1.20' }),
      }));
      const server = createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const res = await fetch(`${base}/api/roaming/status`);
      const json = await res.json();
      await new Promise((r) => server.close(r));
      expect(json.data.pairingUri).toBe('');
    }
  });
});
