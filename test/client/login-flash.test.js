import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const loginHtml = readFileSync('plugins/auth/client/login.html', 'utf8');
const authSource = readFileSync('plugins/auth/client/js/auth.js', 'utf8');
const apiSource = readFileSync('plugins/ui/client/js/api.js', 'utf8');
const appSource = readFileSync('plugins/ui/client/js/app.js', 'utf8');
const themeSource = readFileSync('plugins/ui/client/js/theme.js', 'utf8');

let win;
afterEach(() => {
  win?.close();
  win = null;
});

function setupLogin({
  url = 'https://192.168.1.12:7681/login.html',
  stored = {},
  relay = '',
  builtinRelay = '',
  fetch = vi.fn(() => new Promise(() => {})),
  desktopPointer = false,
  loadTheme = false,
} = {}) {
  win = new JSDOM(loginHtml, { url, runScripts: 'outside-only' }).window;
  for (const [k, v] of Object.entries(stored)) win.localStorage.setItem(k, v);
  if (desktopPointer) {
    win.matchMedia = vi.fn((q) => ({ matches: String(q).includes('pointer: fine') }));
  }
  win.PANEL_RELAY_PAGE = relay;
  if (builtinRelay) win.__anymuxBuiltinRelay = builtinRelay;
  win.__navigate = vi.fn();
  win.fetch = fetch;

  const scripts = [...win.document.scripts];
  // Run head scripts first so we can assert pre-paint auth-checking mask.
  for (const script of scripts) {
    if (script.src) {
      if (loadTheme && script.getAttribute('src') === '/js/theme.js') win.eval(themeSource);
      continue;
    }
    win.eval(script.textContent.replace('window.location.replace(', 'window.__navigate('));
  }
  return win;
}

describe('zero-login-flash & hardened login.html state machine', () => {
  it('masks .login-card in <head> before paint when tmux_auth_token exists and navigates via replace on 200', async () => {
    let resolveCheck;
    const fetch = vi.fn(() => new Promise((resolve) => { resolveCheck = resolve; }));
    setupLogin({
      stored: { tmux_auth_token: 'valid-token' },
      fetch,
    });
    expect(win.document.documentElement.classList.contains('auth-checking')).toBe(true);
    expect(loginHtml).toContain('html.auth-checking .login-card');
    expect(fetch).toHaveBeenCalledWith('/api/auth/check', {
      headers: { Authorization: 'Bearer valid-token' },
    });

    resolveCheck({ ok: true, status: 200, json: async () => ({ success: true, data: { authenticated: true, trusted: false } }) });
    await vi.waitFor(() => expect(win.__navigate).toHaveBeenCalledWith('/'));
    // Card must stay masked through navigation so zero frames of the form ever paint.
    expect(win.document.documentElement.classList.contains('auth-checking')).toBe(true);
  });

  it('heals missing relay token via #store= when already authenticated with a trusted token and arriving via ?relay=1', async () => {
    const fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { authenticated: true, trusted: true } }),
    }));
    setupLogin({
      url: 'https://192.168.1.12:7681/login.html?relay=1&theme=misty-ink',
      stored: { tmux_auth_token: 'trusted-existing-token' },
      relay: 'https://relay.example.com/',
      fetch,
      loadTheme: true,
    });
    await vi.waitFor(() => expect(win.__navigate).toHaveBeenCalledOnce());
    const dest = new URL(win.__navigate.mock.calls[0][0]);
    expect(dest.origin).toBe('https://relay.example.com');
    expect(dest.searchParams.get('theme')).toBe('misty-ink');
    const frag = new URLSearchParams(dest.hash.slice(1));
    expect(frag.get('store')).toBe('trusted-existing-token');
    expect(frag.get('return')).toBe('https://192.168.1.12:7681/');
  });

  it('reveals .login-card and focuses #username on desktop when /api/auth/check fails (401)', async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ success: false }) }));
    setupLogin({
      stored: { tmux_auth_token: 'expired-token' },
      fetch,
      desktopPointer: true,
    });
    await vi.waitFor(() => expect(win.document.documentElement.classList.contains('auth-checking')).toBe(false));
    expect(win.__navigate).not.toHaveBeenCalled();
    expect(win.document.activeElement).toBe(win.document.querySelector('#username'));
  });

  it('defaults #trusted checked on ?relay=1, prefers __anymuxBuiltinRelay, and skips writeback when untrusted, relay=0, or plain http', async () => {
    // 1. ?relay=1 pre-checks #trusted and prefers __anymuxBuiltinRelay
    const fetchOk = vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: { token: 'new-tok', trusted: true } }),
    }));
    setupLogin({
      url: 'https://192.168.1.12:7681/login.html?relay=1',
      relay: 'https://example.github.io/relay/',
      builtinRelay: 'https://appassets.androidplatform.net/relay/',
      fetch: fetchOk,
    });
    expect(win.document.querySelector('#trusted').checked).toBe(true);
    win.document.querySelector('#username').value = 'admin';
    win.document.querySelector('#password').value = 'pw';
    win.document.querySelector('form').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(win.__navigate).toHaveBeenCalledOnce());
    expect(win.__navigate.mock.calls[0][0]).toContain('https://appassets.androidplatform.net/relay/');
    win.close();

    // 2. trusted: false must NOT bounce to relay
    setupLogin({
      url: 'https://192.168.1.12:7681/login.html?relay=1',
      relay: 'https://relay.example.com/',
      fetch: vi.fn(async () => ({
        ok: true,
        json: async () => ({ success: true, data: { token: 'short-tok', trusted: false } }),
      })),
    });
    win.document.querySelector('#username').value = 'admin';
    win.document.querySelector('#password').value = 'pw';
    win.document.querySelector('#trusted').checked = false;
    win.document.querySelector('form').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(win.__navigate).toHaveBeenCalledWith('/'));
    win.close();

    // 3. ?relay=0 must NOT bounce even if tmux_relay_login was previously set
    setupLogin({
      url: 'https://192.168.1.12:7681/login.html?relay=0',
      stored: { tmux_relay_login: '1' },
      relay: 'https://relay.example.com/',
      fetch: fetchOk,
    });
    win.document.querySelector('#username').value = 'admin';
    win.document.querySelector('#password').value = 'pw';
    win.document.querySelector('#trusted').checked = true;
    win.document.querySelector('form').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(win.__navigate).toHaveBeenCalledWith('/'));
    win.close();

    // 4. Plain http:// origin must NOT bounce to https:// relay
    setupLogin({
      url: 'http://192.168.1.12:7681/login.html?relay=1',
      relay: 'https://relay.example.com/',
      fetch: fetchOk,
    });
    win.document.querySelector('#username').value = 'admin';
    win.document.querySelector('#password').value = 'pw';
    win.document.querySelector('form').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(win.__navigate).toHaveBeenCalledWith('/'));
  });
});

describe('auth.js + api.js + app.js handoff and logout hardening', () => {
  it('handles #relay=1&theme=... without handoff, applies over v4 storage, and never writes undefined', () => {
    const existingV4 = JSON.stringify({
      version: 4,
      updatedAt: 1000,
      themes: { web: { updatedAt: 1000, mode: 'manual', themeId: 'aurora-starlight' } },
    });
    win = new JSDOM('', {
      url: 'https://192.168.1.12:7681/#relay=1&theme=frost-peak',
      runScripts: 'outside-only',
    }).window;
    win.localStorage.setItem('anymux_appearance_v4', existingV4);
    win.eval(authSource);
    win.eval(themeSource);
    expect(win.localStorage.getItem('tmux_relay_login')).toBe('1');
    expect(win.Theme.getCurrent()).toBe('frost-peak');
    expect(win.location.hash).toBe('');
    win.close();

    win = new JSDOM('', {
      url: 'https://192.168.1.12:7681/#relay=1&theme=undefined',
      runScripts: 'outside-only',
    }).window;
    win.eval(authSource);
    expect(win.localStorage.getItem('tmux_theme')).toBeNull();
    expect(win.location.hash).toBe('');
  });

  it('stashes __prevAuthToken on handoff and recovers cleanly across concurrent app.js + Api.get 401s without redirecting', async () => {
    win = new JSDOM('', {
      url: 'https://192.168.1.12:7681/#handoff=stale-relay-token&relay=1',
      runScripts: 'outside-only',
    }).window;
    win.localStorage.setItem('tmux_auth_token', 'good-local-token');
    win.eval(authSource);
    expect(win.Auth.getToken()).toBe('stale-relay-token');
    expect(win.__prevAuthToken).toBe('good-local-token');

    const replaceSpy = vi.fn();
    let resolvePrevCheck;
    const prevChecks = [];
    const fetchMock = vi.fn((url, opts = {}) => {
      const auth = opts?.headers?.Authorization || '';
      if (auth === 'Bearer good-local-token' && url === '/api/auth/check') {
        prevChecks.push(url);
        return new Promise((resolve) => {
          resolvePrevCheck = () => resolve({ status: 200, ok: true, json: async () => ({ success: true, data: { authenticated: true } }) });
        });
      }
      return Promise.resolve({ status: 401, ok: false, json: async () => ({ success: false, error: 'Unauthorized' }) });
    });

    const apiWin = {
      Auth: win.Auth,
      localStorage: win.localStorage,
      location: { href: 'https://192.168.1.12:7681/', replace: replaceSpy },
      fetch: fetchMock,
      __prevAuthToken: win.__prevAuthToken,
    };
    new Function('window', apiSource)(apiWin);

    const initMatch = appSource.match(/function init\(\)\s*\{[\s\S]*?\n\}/);
    expect(initMatch).not.toBeNull();
    const startApp = vi.fn();
    const runInit = new Function('window', 'Auth', 'Api', 'fetch', '_startApp', `${initMatch[0]}; init();`);

    // Fire app.js init() AND MsApp-style Api.get('/api/servers') concurrently while stale handoff token is active.
    runInit(apiWin, apiWin.Auth, apiWin.Api, fetchMock, startApp);
    const serversReq = apiWin.Api.get('/api/servers').catch((err) => err);

    await vi.waitFor(() => expect(resolvePrevCheck).toBeTypeOf('function'));
    // Recovery probe must be shared (only 1 /api/auth/check with good-local-token) and never clear/redirect prematurely.
    expect(prevChecks).toHaveLength(1);
    expect(replaceSpy).not.toHaveBeenCalled();

    resolvePrevCheck();
    const serversErr = await serversReq;
    expect(serversErr.status).toBe(401);
    await vi.waitFor(() => expect(startApp).toHaveBeenCalledOnce());
    expect(apiWin.Auth.getToken()).toBe('good-local-token');
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('redirects once to /login.html?relay=1 when both handed-off token and __prevAuthToken are expired concurrently', async () => {
    win = new JSDOM('', {
      url: 'https://192.168.1.12:7681/#handoff=stale-relay&relay=1',
      runScripts: 'outside-only',
    }).window;
    win.localStorage.setItem('tmux_auth_token', 'also-expired-local');
    win.eval(authSource);

    const replaceSpy = vi.fn();
    const fetchMock = vi.fn(async () => ({
      status: 401,
      ok: false,
      json: async () => ({ success: false, error: 'Unauthorized' }),
    }));
    const apiWin = {
      Auth: win.Auth,
      localStorage: win.localStorage,
      location: { href: 'https://192.168.1.12:7681/', replace: replaceSpy },
      fetch: fetchMock,
      __prevAuthToken: win.__prevAuthToken,
    };
    new Function('window', apiSource)(apiWin);

    const [r1, r2] = await Promise.all([
      apiWin.Api.handleUnauthorized('/api/auth/check', { Authorization: 'Bearer stale-relay' }),
      apiWin.Api.get('/api/servers').catch((err) => err),
    ]);
    expect(r1).toBe(true);
    expect(r2.status).toBe(401);
    expect(apiWin.Auth.getToken()).toBeNull();
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy).toHaveBeenCalledWith('/login.html?relay=1');
  });

  it('Auth.logout clears tmux_relay_login with replace() on success and surfaces errors on network failure', async () => {
    win = new JSDOM('', { url: 'https://192.168.1.12:7681/', runScripts: 'outside-only' }).window;
    win.localStorage.setItem('tmux_auth_token', 'tok-1');
    win.localStorage.setItem('tmux_relay_login', '1');
    const toast = vi.fn();
    win.AppShell = { toast };
    win.fetch = vi.fn().mockRejectedValueOnce(new Error('offline'));
    win.eval(authSource);

    const failed = await win.Auth.logout();
    expect(failed.ok).toBe(false);
    expect(toast).toHaveBeenCalled();
    // Token stays intact when server revocation failed offline
    expect(win.Auth.getToken()).toBe('tok-1');

    const replaceSpy = vi.fn();
    win.fetch = vi.fn(async () => ({ ok: true, status: 200 }));
    win.eval(authSource.replace('window.location.replace(', 'window.__replace('));
    win.__replace = replaceSpy;
    const okRes = await win.Auth.logout();
    expect(okRes.ok).toBe(true);
    expect(win.Auth.getToken()).toBeNull();
    expect(win.localStorage.getItem('tmux_relay_login')).toBeNull();
    expect(replaceSpy).toHaveBeenCalledWith('/login.html');
  });

  it('Api.handleUnauthorized uses location.replace and preserves ?relay=1&theme=... when tmux_relay_login is set', async () => {
    const replace = vi.fn();
    const store = new Map([
      ['tmux_auth_token', 'expired'],
      ['tmux_relay_login', '1'],
      ['tmux_theme', 'misty-ink'],
    ]);
    const apiWin = {
      Auth: {
        headers: () => ({ Authorization: 'Bearer expired' }),
        clearToken: () => store.delete('tmux_auth_token'),
      },
      localStorage: { getItem: (k) => store.get(k) ?? null },
      location: { href: 'https://192.168.1.12:7681/', replace },
      fetch: vi.fn(async () => ({ status: 401, ok: false, json: async () => ({ error: 'Unauthorized' }) })),
    };
    new Function('window', apiSource)(apiWin);
    await expect(apiWin.Api.get('/api/servers')).rejects.toMatchObject({ status: 401 });
    expect(replace).toHaveBeenCalledWith('/login.html?relay=1&theme=misty-ink');
  });

  it('early <head> snippet strips #handoff= immediately and auth.js consumes & deletes __earlyAuthHash', () => {
    const authPage = JSON.parse(readFileSync(new URL('../../plugins/auth/client/page.json', import.meta.url), 'utf8'));
    const headScriptHtml = authPage.head.find((part) => typeof part.html === 'string')?.html || '';
    const match = headScriptHtml.match(/<script>([\s\S]*?)<\/script>/);
    expect(match).toBeTruthy();

    win = new JSDOM('', {
      url: 'https://192.168.1.12:7681/#handoff=early-tok&relay=1&theme=misty-ink',
      runScripts: 'outside-only',
    }).window;
    win.eval(match[1]);
    expect(win.location.hash).toBe('');
    expect(win.__earlyAuthHash).toBe('#handoff=early-tok&relay=1&theme=misty-ink');

    win.eval(authSource);
    expect(win.__earlyAuthHash).toBeUndefined();
    expect(win.Auth.getToken()).toBe('early-tok');
    expect(win.localStorage.getItem('tmux_relay_login')).toBe('1');
    expect(win.localStorage.getItem('tmux_theme')).toBe('misty-ink');
  });
});
