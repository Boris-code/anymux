import { repoPath } from '../../lib/paths.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { extractRelayThemeScript, renderRelaySite } from '../../lib/relay-builder.js';

const fullThemeSource = readFileSync('plugins/ui/client/js/theme.js', 'utf8');
const relayThemeSource = extractRelayThemeScript();
const relaySource = readFileSync(repoPath('relay/relay.js'), 'utf8');
const authSource = readFileSync('plugins/auth/client/js/auth.js', 'utf8');
const loginHtml = readFileSync('plugins/auth/client/login.html', 'utf8');

const siteDir = mkdtempSync(join(tmpdir(), 'anymux-relay-client-test-'));
renderRelaySite({
  outDir: siteDir,
  fqdn: 'example.duckdns.org',
  port: 7681,
});
const renderedIndexHtml = readFileSync(join(siteDir, 'index.html'), 'utf8');
const renderedThemesHtml = readFileSync(join(siteDir, 'themes.html'), 'utf8');
const renderedPreviewHtml = readFileSync(join(siteDir, 'preview.html'), 'utf8');

let win;
afterEach(() => {
  win?.__parentDom?.window?.close();
  if (!win?.__parentDom) win?.close();
  win = null;
  vi.useRealTimers();
});

process.on('exit', () => {
  try { rmSync(siteDir, { recursive: true, force: true }); } catch {}
});

function dohAnswer(ip = '192.168.1.12', status = 0) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      Status: status,
      Answer: ip ? [{ type: 1, data: ip }] : [],
    }),
  };
}

function pingOk() {
  return { ok: true, status: 204, json: async () => ({}) };
}

function createFetchRouter({ doh = async () => dohAnswer(), ping = async () => pingOk() } = {}) {
  return vi.fn(async (url, opts) => {
    const str = String(url);
    if (str.includes('/resolve?')) return doh(str, opts);
    if (str.includes('/api/auth/ping')) return ping(str, opts);
    throw new Error('Unexpected fetch: ' + str);
  });
}

function setup({
  page = 'index',
  search = '',
  hash = '',
  stored = {},
  mobile = false,
  fetch,
  blockedStorage = false,
  config = { builtin: false, name: 'example.duckdns.org', port: 7681, allowCidrs: [], caFingerprint: 'AA:BB:CC' },
  skipTheme = false,
  inIframe = false,
  androidBridge = null,
} = {}) {
  const html = page === 'themes'
    ? renderedThemesHtml
    : page === 'preview'
      ? renderedPreviewHtml
      : renderedIndexHtml;
  const path = page === 'themes' ? 'themes.html' : page === 'preview' ? 'preview.html' : '';
  if (inIframe) {
    const parent = new JSDOM('<!doctype html><html><body><iframe id="f"></iframe></body></html>', {
      url: 'https://attacker.example/',
      runScripts: 'outside-only',
    });
    const frameWin = parent.window.document.getElementById('f').contentWindow;
    frameWin.document.open();
    frameWin.document.write(html);
    frameWin.document.close();
    win = frameWin;
    win.__parentDom = parent;
  } else {
    win = new JSDOM(html, {
      url: 'https://relay.example/' + path + search + hash,
      runScripts: 'outside-only',
    }).window;
  }

  for (const [key, value] of Object.entries(stored)) win.localStorage.setItem(key, value);
  if (blockedStorage) {
    Object.defineProperty(win, 'localStorage', { get() { throw new Error('Storage unavailable'); } });
  }
  win.matchMedia = (q) => ({
    matches: mobile && (String(q).includes('max-width: 767px') || String(q).includes('pointer: coarse')),
  });
  if (androidBridge) {
    win.TmuxAndroid = androidBridge;
  }

  if (!skipTheme) {
    win.eval(relayThemeSource);
  }

  win.PANEL_RELAY_CONFIG = config;
  win.fetch = fetch || vi.fn(() => new Promise(() => {}));
  win.__navigateReplace = vi.fn();
  win.__navigateAssign = vi.fn();
  if (page !== 'preview') {
    win.eval(
      relaySource
        .replace('function navReplace(href) { location.replace(href); }', 'function navReplace(href) { window.__navigateReplace(href); }')
        .replace('function navAssign(href) { location.assign(href); }', 'function navAssign(href) { window.__navigateAssign(href); }'),
    );
  }
  return win;
}

describe('refactored relay jump page: UI hygiene & themes', () => {
  it('matches focused single-card login aesthetic with strict CSP and zero marketing chrome', () => {
    setup();
    const doc = win.document;
    expect(doc.querySelector('.workbench')).toBeNull();
    expect(doc.querySelector('.orbit')).toBeNull();
    expect(doc.querySelector('.steps')).toBeNull();
    expect(doc.querySelector('#theme-name')).toBeNull();
    expect(doc.querySelector('.relay-card')).not.toBeNull();
    expect(doc.querySelector('.relay-chevron')).not.toBeNull();
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull();
    expect([...doc.scripts].filter((s) => !s.src)).toHaveLength(0);
    expect(renderedIndexHtml).not.toContain('filter:brightness(');
    expect(renderedIndexHtml).not.toContain('filter: brightness(');
    expect(renderedIndexHtml).toContain('--relay-on-accent');
    expect(renderedIndexHtml).toContain('data:image/svg+xml');
  });

  it('applies all 12 workspace palettes, keeps meta theme-color in sync, and persists only on explicit persist:true', () => {
    setup();
    const themes = win.Theme.getThemeList();
    expect(themes.length).toBe(12);
    for (const theme of themes) {
      win.Theme.apply(theme.id, { persist: true });
      expect(win.localStorage.getItem('panel_relay_theme')).toBe(theme.id);
      expect(win.document.querySelector('meta[name="theme-color"]').content).toBe(theme.colors['--workspace-bg']);
    }
  });

  it.each([
    [{ mobile: true }, 'misty-ink'],
    [{ stored: { panel_relay_theme: 'geminid-pier' } }, 'geminid-pier'],
    [{ mobile: true, stored: { tmux_theme: 'aurora-starlight', panel_relay_theme: 'misty-ink' } }, 'aurora-starlight'],
    [{ search: '?theme=matterhorn-night', stored: { tmux_theme: 'fuji-clouds' } }, 'matterhorn-night'],
    [{ search: '?theme=catppuccin-mocha' }, 'matterhorn-night'],
    [{ search: '?theme=oyster' }, 'misty-ink'],
    [{ search: '?theme=unknown' }, 'aurora-starlight'],
    [{ stored: { anymux_appearance_v4: JSON.stringify({ version: 4, themes: { web: { mode: 'manual', themeId: 'starry-pine' } } }) } }, 'starry-pine'],
  ])('restores client preference %j as %s without overwriting storage on initial load', (options, expected) => {
    const beforeRelay = options.stored?.panel_relay_theme ?? null;
    setup(options);
    expect(win.document.documentElement.dataset.theme).toBe(expected);
    expect(win.localStorage.getItem('panel_relay_theme')).toBe(beforeRelay);
  });

  it('themes.html renders 12 pure-CSS tiles (zero iframes), replaces stale 牡蛎白, and persists selection for index.html', () => {
    expect(renderedThemesHtml).toContain('云雾水墨');
    expect(renderedThemesHtml).not.toContain('牡蛎白');
    setup({ page: 'themes', mobile: true });
    expect(win.document.querySelectorAll('iframe')).toHaveLength(0);
    const tiles = win.document.querySelectorAll('[data-theme-card]');
    expect(tiles).toHaveLength(12);

    const targetBtn = win.document.querySelector('[data-theme-card="geminid-pier"]');
    targetBtn.click();
    expect(win.localStorage.getItem('panel_relay_theme')).toBe('geminid-pier');
    const savedV4 = JSON.parse(win.localStorage.getItem('anymux_appearance_v4'));
    expect(savedV4.themes.mobile.themeId).toBe('geminid-pier');

    // Returning to index.html must retain the selected theme!
    const persisted = {
      panel_relay_theme: win.localStorage.getItem('panel_relay_theme'),
      anymux_appearance_v4: win.localStorage.getItem('anymux_appearance_v4'),
    };
    win.close();
    setup({ page: 'index', mobile: true, stored: persisted });
    expect(win.document.documentElement.dataset.theme).toBe('geminid-pier');
  });
});

describe('zero-login-flash, preflight reachability, and DoH security', () => {
  it('navigates directly to /#relay=1&theme=... when no relay token is saved (zero login flash)', async () => {
    const fetch = createFetchRouter();
    setup({ mobile: true, fetch });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    const target = new URL(win.__navigateReplace.mock.calls[0][0]);
    expect(target.origin).toBe('https://192.168.1.12:7681');
    expect(target.pathname).toBe('/');
    expect(target.search).toBe('');
    const hash = Object.fromEntries(new URLSearchParams(target.hash.slice(1)));
    expect(hash).toEqual({ theme: 'misty-ink', relay: '1' });
    expect(fetch.mock.calls[0][0]).toBe('https://dns.alidns.com/resolve?name=example.duckdns.org&type=A');
    expect(fetch.mock.calls[0][1]).toMatchObject({
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
  });

  it('hands off scoped token + theme to panel and strips fragment via auth.js', async () => {
    const token = 'trusted+token /=';
    const scopeKey = 'panel_relay_token:example.duckdns.org:7681';
    setup({
      search: '?theme=geminid-pier',
      stored: { [scopeKey]: token },
      fetch: createFetchRouter(),
    });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    const url = win.__navigateReplace.mock.calls[0][0];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/');
    expect(Object.fromEntries(new URLSearchParams(parsed.hash.slice(1)))).toEqual({
      handoff: token,
      theme: 'geminid-pier',
      relay: '1',
    });

    const panel = new JSDOM('', { url, runScripts: 'outside-only' });
    try {
      panel.window.eval(authSource);
      panel.window.eval(fullThemeSource);
      expect(panel.window.Auth.getToken()).toBe(token);
      expect(panel.window.localStorage.getItem('tmux_relay_login')).toBe('1');
      expect(panel.window.Theme.getCurrent()).toBe('geminid-pier');
      expect(panel.window.location.hash).toBe('');
    } finally {
      panel.window.close();
    }
  });

  it('isolates scoped tokens across distinct relay host:port instances', async () => {
    const fetch = createFetchRouter();
    setup({
      stored: {
        'panel_relay_token:box.duckdns.org:7681': 'token-a',
        'panel_relay_token:mybox.duckdns.org:7681': 'token-b',
      },
      config: { builtin: false, name: 'mybox.duckdns.org', port: 7681, allowCidrs: [] },
      fetch,
    });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    const hash = new URLSearchParams(new URL(win.__navigateReplace.mock.calls[0][0]).hash.slice(1));
    expect(hash.get('handoff')).toBe('token-b');
  });

  it('stays on page with CA fingerprint and manual button (token never in DOM) when preflight fails', async () => {
    const fetch = createFetchRouter({
      doh: async () => dohAnswer('192.168.1.44'),
      ping: async () => { throw new TypeError('Failed to fetch'); },
    });
    const token = 'secret-relay-token';
    setup({
      stored: { 'panel_relay_token:example.duckdns.org:7681': token },
      fetch,
    });
    await vi.waitFor(() => expect(win.document.body.dataset.state).toBe('unreachable'));
    expect(win.__navigateReplace).not.toHaveBeenCalled();
    expect(win.document.documentElement.dataset.revealed).toBe('1');
    expect(win.document.getElementById('target-addr').textContent).toBe('192.168.1.44:7681');
    expect(win.document.getElementById('ca-box').hidden).toBe(false);
    expect(win.document.getElementById('ca-fingerprint').textContent).toBe('AA:BB:CC');
    expect(win.document.body.innerHTML).not.toContain(token);

    const goBtn = win.document.getElementById('go');
    expect(goBtn.tagName).toBe('BUTTON');
    expect(goBtn.hidden).toBe(false);
    goBtn.click();
    expect(win.__navigateAssign).toHaveBeenCalledOnce();
    expect(win.__navigateAssign.mock.calls[0][0]).toContain('https://192.168.1.44:7681/#handoff=' + token);
  });

  it.each([
    '010.0.0.1',
    '8.8.8.8',
    '93.184.216.34',
    '127.0.0.1',
    '0.0.0.0',
    '169.254.1.10',
    '224.0.0.1',
    '255.255.255.255',
    '999.1.2.3',
  ])('rejects disallowed or octal-confused DNS IPv4 answer: %s', async (badIp) => {
    const fetch = createFetchRouter({
      doh: async () => dohAnswer(badIp),
    });
    setup({ fetch });
    await vi.waitFor(() => expect(win.document.body.dataset.state).toBe('failed'));
    expect(win.__navigateReplace).not.toHaveBeenCalled();
    expect(win.document.getElementById('status-text').textContent).toContain('内网范围');
    expect(win.document.getElementById('target-box').hidden).toBe(false);
    expect(win.document.getElementById('target-addr').textContent).toBe(badIp);
    expect(win.document.getElementById('target-note').textContent).toBe(
      '该地址不在允许的内网网段内，可在电脑端「设置 → 手机与漫游」添加允许网段后重试',
    );
    expect(win.document.getElementById('retry').hidden).toBe(false);
  });

  it('accepts Tailscale CGNAT (100.64.x.x) and explicit /8 and /24 allowCidrs while ignoring dangerous CIDRs', async () => {
    setup({ fetch: createFetchRouter({ doh: async () => dohAnswer('100.64.12.34') }) });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    expect(win.__navigateReplace.mock.calls[0][0]).toContain('https://100.64.12.34:7681/');
    win.close();

    setup({
      config: { builtin: false, name: 'example.duckdns.org', port: 7681, allowCidrs: ['198.51.100.0/24'] },
      fetch: createFetchRouter({ doh: async () => dohAnswer('198.51.100.22') }),
    });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    expect(win.__navigateReplace.mock.calls[0][0]).toContain('https://198.51.100.22:7681/');
    win.close();

    setup({
      config: { builtin: false, name: 'example.duckdns.org', port: 7681, allowCidrs: ['203.0.0.0/8'] },
      fetch: createFetchRouter({ doh: async () => dohAnswer('203.0.113.45') }),
    });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    expect(win.__navigateReplace.mock.calls[0][0]).toContain('https://203.0.113.45:7681/');
    win.close();

    // Dangerous /7 or loopback CIDRs in config must be ignored
    setup({
      config: { builtin: false, name: 'example.duckdns.org', port: 7681, allowCidrs: ['198.51.100.0/7', '127.0.0.0/8'] },
      fetch: createFetchRouter({ doh: async () => dohAnswer('198.51.100.22') }),
    });
    await vi.waitFor(() => expect(win.document.body.dataset.state).toBe('failed'));
    expect(win.__navigateReplace).not.toHaveBeenCalled();
    expect(win.document.getElementById('target-addr').textContent).toBe('198.51.100.22');
  });

  it('hedges dual DoH resolvers in parallel and fails well within 5s when both stall', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        const err = new Error('timeout');
        err.name = 'AbortError';
        reject(err);
      });
    }));
    setup({ fetch });
    await vi.advanceTimersByTimeAsync(400);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4100);
    expect(win.document.body.dataset.state).toBe('failed');
    expect(win.document.getElementById('retry').hidden).toBe(false);
  });
});

describe('#store= deposit security, offline fallback, setup, and resilience', () => {
  it('stores valid private-IP deposit under scoped key, strips hash immediately, and returns', () => {
    const params = new URLSearchParams({ store: 'test-session', return: 'https://192.168.1.15:7681/' });
    setup({ search: '?theme=frost-peak', hash: '#' + params });
    expect(win.fetch).not.toHaveBeenCalled();
    expect(win.location.hash).toBe('');
    expect(win.localStorage.getItem('panel_relay_token:example.duckdns.org:7681')).toBe('test-session');
    expect(win.localStorage.getItem('panel_relay_theme')).toBe('frost-peak');
    const target = new URL(win.__navigateReplace.mock.calls[0][0]);
    expect(target.origin).toBe('https://192.168.1.15:7681');
    expect(Object.fromEntries(new URLSearchParams(target.hash.slice(1)))).toEqual({
      handoff: 'test-session',
      theme: 'frost-peak',
      relay: '1',
    });
  });

  it.each([
    ['arbitrary domain', 'https://panel.example/'],
    ['public IP', 'https://8.8.8.8:7681/'],
    ['loopback', 'https://127.0.0.1:7681/'],
    ['octal IP', 'https://012.0.0.1:7681/'],
    ['wrong port', 'https://192.168.1.15:9999/'],
    ['non-root path', 'https://192.168.1.15:7681/steal'],
    ['protocol-relative', '//192.168.1.15:7681/'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['userinfo', 'https://u:p@192.168.1.15:7681/'],
    ['missing return', ''],
  ])('rejects unsafe #store= return (%s) and strips fragment without touching storage', (_label, ret) => {
    const params = new URLSearchParams({ store: 'stolen-or-forged' });
    if (ret) params.set('return', ret);
    setup({ hash: '#' + params });
    expect(win.location.hash).toBe('');
    expect(win.document.body.dataset.state).toBe('failed');
    expect(win.__navigateReplace).not.toHaveBeenCalled();
    expect(win.localStorage.getItem('panel_relay_token:example.duckdns.org:7681')).toBeNull();
  });

  it('surfaces honest warning when storage is blocked during valid #store= deposit', () => {
    const params = new URLSearchParams({ store: 'fixture-session', return: 'https://192.168.1.15:7681/' });
    setup({ blockedStorage: true, hash: '#' + params });
    expect(win.location.hash).toBe('');
    expect(win.document.getElementById('status-text').textContent).toContain('限制本地存储');
    expect(win.__navigateReplace).toHaveBeenCalledOnce();
    const target = new URL(win.__navigateReplace.mock.calls[0][0]);
    expect(target.origin).toBe('https://192.168.1.15:7681');
  });

  it('connects offline via lastUrl ping fast-path when DoH is unreachable', async () => {
    const bridge = { postMessage: vi.fn() };
    const fetch = createFetchRouter({
      doh: async () => { throw new Error('offline'); },
      ping: async (url) => (url.startsWith('https://192.168.1.88:7681/') ? pingOk() : Promise.reject(new Error('nope'))),
    });
    setup({
      stored: { 'panel_relay_last_ip:example.duckdns.org:7681': 'https://192.168.1.88:7681/' },
      fetch,
      androidBridge: bridge,
    });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    expect(win.__navigateReplace.mock.calls[0][0]).toContain('https://192.168.1.88:7681/#');
    expect(bridge.postMessage).toHaveBeenCalledWith(JSON.stringify({
      type: 'saveLastEndpoint',
      url: 'https://192.168.1.88:7681/',
    }));
  });

  it('stays in setup mode on ?setup=1 without auto-jumping and resolves only when user continues', async () => {
    const fetch = createFetchRouter();
    setup({ search: '?setup=1', fetch });
    expect(win.document.body.dataset.state).toBe('setup');
    expect(win.document.getElementById('ca-box').hidden).toBe(false);
    expect(fetch).not.toHaveBeenCalled();

    win.document.getElementById('go').click();
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
  });

  it('supports Android builtin offline mode with anymux://connect pairing and QR bridge', async () => {
    const bridge = { postMessage: vi.fn() };
    const fetch = createFetchRouter({
      ping: async () => pingOk(),
    });
    setup({
      config: { builtin: true, name: '', port: 7681, allowCidrs: [] },
      androidBridge: bridge,
      fetch,
    });
    expect(win.document.body.dataset.state).toBe('setup');
    expect(win.document.getElementById('manual-form').hidden).toBe(false);
    expect(win.document.getElementById('scan-qr').hidden).toBe(false);

    win.document.getElementById('scan-qr').click();
    expect(bridge.postMessage).toHaveBeenCalledWith(JSON.stringify({ type: 'openScanner' }));

    win.document.getElementById('manual-input').value = 'anymux://connect?ip=192.168.1.20&port=7681&dns=mybox&fp=aa:bb:cc:dd:ee:ff';
    win.document.getElementById('manual-form').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    expect(bridge.postMessage).toHaveBeenCalledWith(JSON.stringify({
      type: 'saveConnectionConfig',
      lanUrl: 'https://192.168.1.20:7681/',
      duckdnsDomain: 'mybox.duckdns.org',
      port: 7681,
      caFingerprint: 'AA:BB:CC:DD:EE:FF',
    }));
  });

  it('validates fp format and handles optional relay= in manually pasted anymux://connect URIs', async () => {
    const bridge = { postMessage: vi.fn() };
    setup({
      config: { builtin: true, name: '', port: 7681, allowCidrs: [] },
      androidBridge: bridge,
      fetch: createFetchRouter({ ping: async () => pingOk() }),
    });

    // 1. Rejects invalid / too-short fingerprint before posting to Android
    for (const badUri of [
      'anymux://connect?ip=192.168.1.20&port=7681&fp=AA:BB',
      'anymux://connect?ip=192.168.1.20&port=7681&fp=not-hex-value!',
      'anymux://connect?relay=http://insecure.example/',
      'anymux://connect?relay=https://user:pass@relay.example.com/',
      'anymux://connect?relay=https://relay.example.com/?q=1',
    ]) {
      win.document.getElementById('manual-input').value = badUri;
      win.document.getElementById('manual-form').dispatchEvent(new win.Event('submit', { cancelable: true }));
      expect(win.document.getElementById('manual-error').hidden, badUri).toBe(false);
    }
    expect(bridge.postMessage).not.toHaveBeenCalled();
    expect(win.__navigateAssign).not.toHaveBeenCalled();

    // 2. Accepts standalone relay=https://... and navigates cleanly
    win.document.getElementById('manual-input').value = 'anymux://connect?relay=https://relay.example.com/jump/';
    win.document.getElementById('manual-form').dispatchEvent(new win.Event('submit', { cancelable: true }));
    expect(win.document.getElementById('manual-error').hidden).toBe(true);
    expect(win.__navigateAssign).toHaveBeenCalledWith('https://relay.example.com/jump/');

    // 3. Accepts combined ip + dns + valid fp + relay= and forwards externalRelayUrl
    win.document.getElementById('manual-input').value = 'anymux://connect?ip=192.168.1.20&port=7681&dns=mybox&fp=AABBCCDDEEFF0011&relay=https://relay.example.com/';
    win.document.getElementById('manual-form').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    expect(bridge.postMessage).toHaveBeenCalledWith(JSON.stringify({
      type: 'saveConnectionConfig',
      lanUrl: 'https://192.168.1.20:7681/',
      duckdnsDomain: 'mybox.duckdns.org',
      port: 7681,
      caFingerprint: 'AABBCCDDEEFF0011',
      externalRelayUrl: 'https://relay.example.com/',
    }));
  });

  it('parses allow= in anymux://connect before validating ip=, saves allowCidrs locally and via Android bridge, and rejects dangerous allow= CIDRs', async () => {
    const bridge = { postMessage: vi.fn() };
    setup({
      config: { builtin: true, name: '', port: 7681, allowCidrs: [] },
      androidBridge: bridge,
      fetch: createFetchRouter({ ping: async () => pingOk() }),
    });

    for (const badUri of [
      'anymux://connect?ip=198.51.100.20&port=7681&allow=198.51.100.0/7',
      'anymux://connect?ip=127.0.0.1&port=7681&allow=127.0.0.0/8',
      'anymux://connect?ip=169.254.1.10&port=7681&allow=169.254.0.0/16',
      'anymux://connect?ip=224.0.0.5&port=7681&allow=224.0.0.0/4',
      'anymux://connect?ip=198.51.100.20&port=7681&allow=not-a-cidr',
      'anymux://connect?ip=203.0.113.10&port=7681&allow=198.51.100.0/24',
    ]) {
      win.document.getElementById('manual-input').value = badUri;
      win.document.getElementById('manual-form').dispatchEvent(new win.Event('submit', { cancelable: true }));
      expect(win.document.getElementById('manual-error').hidden, badUri).toBe(false);
    }
    expect(bridge.postMessage).not.toHaveBeenCalled();

    win.document.getElementById('manual-input').value =
      'anymux://connect?ip=198.51.100.20&port=7681&dns=mybox&fp=AABBCCDDEEFF0011&allow=198.51.100.42/24,203.0.113.9/8';
    win.document.getElementById('manual-form').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    expect(win.__navigateReplace.mock.calls[0][0]).toContain('https://198.51.100.20:7681/#');
    expect(bridge.postMessage).toHaveBeenCalledWith(JSON.stringify({
      type: 'saveConnectionConfig',
      lanUrl: 'https://198.51.100.20:7681/',
      duckdnsDomain: 'mybox.duckdns.org',
      port: 7681,
      caFingerprint: 'AABBCCDDEEFF0011',
      allowCidrs: ['198.51.100.0/24', '203.0.0.0/8'],
    }));

    const savedLocal = JSON.parse(win.localStorage.getItem('panel_relay_builtin_config'));
    expect(savedLocal.allowCidrs).toEqual(['198.51.100.0/24', '203.0.0.0/8']);
    expect(savedLocal.lastUrl).toBe('https://198.51.100.20:7681/');

    // Reloading builtin page with empty PANEL_RELAY_CONFIG.allowCidrs still honors saved local allowCidrs
    const savedRaw = win.localStorage.getItem('panel_relay_builtin_config');
    win.close();
    setup({
      config: { builtin: true, name: '', port: 7681, allowCidrs: [] },
      stored: { panel_relay_builtin_config: savedRaw },
      fetch: createFetchRouter({
        doh: async () => dohAnswer('203.0.113.88'),
        ping: async (url) => (url.startsWith('https://203.0.113.88:7681/') ? pingOk() : Promise.reject(new Error('nope'))),
      }),
    });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    expect(win.__navigateReplace.mock.calls[0][0]).toContain('https://203.0.113.88:7681/#');
  });

  it('survives missing theme.js without throwing and never emits theme=undefined', async () => {
    setup({ skipTheme: true, fetch: createFetchRouter() });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledOnce());
    const url = win.__navigateReplace.mock.calls[0][0];
    expect(url).not.toContain('theme=undefined');
    expect(url).not.toContain('theme=');
  });

  it('aborts cleanly inside an iframe with zero fetch or navigation', () => {
    const fetch = createFetchRouter();
    setup({ inIframe: true, fetch });
    expect(win.document.body.dataset.state).toBe('failed');
    expect(fetch).not.toHaveBeenCalled();
    expect(win.__navigateReplace).not.toHaveBeenCalled();
  });

  it('re-triggers resolution on bfcache pageshow restore', async () => {
    let calls = 0;
    const fetch = createFetchRouter({
      doh: async () => {
        calls++;
        return dohAnswer('192.168.1.12');
      },
    });
    setup({ fetch });
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledTimes(1));
    const ev = new win.Event('pageshow');
    Object.defineProperty(ev, 'persisted', { value: true });
    win.dispatchEvent(ev);
    await vi.waitFor(() => expect(win.__navigateReplace).toHaveBeenCalledTimes(2));
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('login.html still adopts relay palette before Theme loads', () => {
    win = new JSDOM(loginHtml, {
      url: 'https://192.168.1.12:7681/login.html?relay=1&theme=misty-ink',
      runScripts: 'outside-only',
    }).window;
    win.eval([...win.document.scripts].find((s) => !s.src).textContent);
    win.eval(fullThemeSource);
    expect(win.Theme.getCurrent()).toBe('misty-ink');
  });
});
