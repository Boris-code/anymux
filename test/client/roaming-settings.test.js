import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const slotsSource = readFileSync('plugins/ui/client/js/slots.js', 'utf8');
const qrSource = readFileSync('plugins/roaming/client/js/qr-svg.js', 'utf8');
const settingsSource = readFileSync('plugins/roaming/client/js/roaming-settings.js', 'utf8');

let win;
afterEach(() => {
  win?.close();
  win = null;
});

function sampleStatus(overrides = {}) {
  return {
    listen: { host: '0.0.0.0', port: 7681, lanEnabled: true, tlsEnabled: true },
    network: { primaryIp: '192.168.1.20', allLanIps: ['192.168.1.20'], directUrl: 'https://192.168.1.20:7681/' },
    ca: { exists: true, fingerprint: 'AA:BB:CC:DD:EE:FF', leafValidForIp: true, leafExpiresAt: '2027-12-21T00:00:00.000Z' },
    duckdns: { enabled: true, domain: 'mybox', fqdn: 'mybox.duckdns.org', hasToken: true, lastSyncedIp: '192.168.1.20', lastSyncedAt: 1700000000000, lastError: null, autoSyncRunning: true },
    relay: { pagesUrl: '', allowCidrs: [], siteDir: '/tmp/relay-site', siteRenderedAt: 0, siteStale: false },
    pairingUri: 'anymux://connect?ip=192.168.1.20&port=7681&dns=mybox&fp=AABBCCDDEEFF',
    runtimeMode: 'source-install',
    totpEnabled: false,
    ...overrides,
  };
}

describe('qr-svg.js pure-JS SVG QR encoder', () => {
  it('encodes pairing URIs and HTTPS URLs into crisp white-backed vector SVGs', () => {
    win = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' }).window;
    win.eval(qrSource);
    const payload = 'anymux://connect?ip=192.168.1.20&port=7681&dns=mybox&fp=AABBCCDDEEFF0011';
    const matrix = win.QrSvg.encodeMatrix(payload);
    expect(matrix.version).toBeGreaterThanOrEqual(4);
    expect(matrix.size).toBe(matrix.version * 4 + 17);
    // Finder top-left 7x7 outer border must be dark
    expect(matrix.modules[0][0]).toBe(1);
    expect(matrix.modules[0][6]).toBe(1);
    expect(matrix.modules[6][0]).toBe(1);
    expect(matrix.modules[3][3]).toBe(1);

    const svg = win.QrSvg.renderSvg(payload, { label: '测试二维码' });
    expect(svg).toContain('<svg');
    expect(svg).toContain('fill="#ffffff"');
    expect(svg).toContain('fill="#000000"');
    expect(svg).toContain('aria-label="测试二维码"');
  });
});

describe('roaming-settings.js progressive 4-step wizard', () => {
  it('registers section in PanelSlots, auto-expands first incomplete step, renders QR, and executes wizard actions', async () => {
    win = new JSDOM('<div id="view"></div>', { url: 'https://192.168.1.20:7681/', runScripts: 'outside-only' }).window;
    const status = sampleStatus({
      ca: { exists: false, fingerprint: '', leafValidForIp: false, leafExpiresAt: null },
    });
    const nextStatus = sampleStatus();
    const api = {
      get: vi.fn(async () => status),
      put: vi.fn(async () => nextStatus),
      post: vi.fn(async (path) => {
        if (path === '/api/roaming/ca/ensure') return { ensured: true, reloaded: true, status: nextStatus };
        if (path === '/api/roaming/check') {
          return {
            items: [
              { id: 'lanHttps', label: '局域网监听与 HTTPS', status: 'pass', detail: 'https://192.168.1.20:7681/' },
              { id: 'certSanMatch', label: '证书 SAN 匹配当前 IP', status: 'pass', detail: '已覆盖 192.168.1.20' },
              { id: 'pingEndpoint', label: '探活接口 /api/auth/ping', status: 'pass', detail: '204 No Content' },
              { id: 'duckdnsMatch', label: 'DuckDNS 解析一致', status: 'pass', detail: 'mybox.duckdns.org → 192.168.1.20' },
              { id: 'relayPageReachable', label: '浏览器跳转页可达', status: 'skip', detail: '未配置' },
            ],
            checkedAt: Date.now(),
          };
        }
        return { sync: { duckdnsOk: true }, status: nextStatus };
      }),
    };
    win.Api = api;
    win.AppShell = { toast: vi.fn() };
    win.eval(slotsSource);
    win.eval(qrSource);
    win.eval(settingsSource);

    const section = win.PanelSlots.settingsSections.get('roaming');
    expect(section).toMatchObject({ id: 'roaming', label: '手机与漫游', order: 28 });

    const view = win.document.getElementById('view');
    view.innerHTML = section.render();
    await section.mount(view);

    // Step 1 is incomplete (no CA), so step 1 auto-expands and steps 2/3/4 are collapsed
    expect(view.querySelectorAll('.roam-kpi')).toHaveLength(4);
    expect(view.querySelector('[data-roam-step="1"] .roam-step-body').hidden).toBe(false);
    expect(view.querySelector('[data-roam-step="4"] .roam-step-body').hidden).toBe(true);

    // Click "生成并应用证书"
    view.querySelector('[data-roam-action="ensure-ca"]').click();
    await vi.waitFor(() => expect(view.querySelector('[data-roam-step="1"]').classList.contains('is-done')).toBe(true));
    expect(api.post).toHaveBeenCalledWith('/api/roaming/ca/ensure', {});

    // Expand Step 4, run self-check, verify SVG QR code & switch to HTTPS mode
    view.querySelector('[data-roam-toggle="4"]').click();
    expect(view.querySelector('[data-roam-step="4"] .roam-step-body').hidden).toBe(false);
    expect(view.querySelector('.roam-qr-frame svg')).not.toBeNull();
    expect(view.querySelector('.roam-qr-url').textContent).toContain('anymux://connect?');

    view.querySelector('[data-roam-action="run-check"]').click();
    await vi.waitFor(() => expect(view.querySelector('[data-roam-step="4"]').classList.contains('is-done')).toBe(true));
    expect(api.post).toHaveBeenCalledWith('/api/roaming/check', {});

    view.querySelector('[data-roam-qr="https"]').click();
    expect(view.querySelector('.roam-qr-url').textContent).toBe('https://192.168.1.20:7681/');
  });

  it('shows non-RFC1918 warning banner with one-click allow buttons and editable allowCidrs input', async () => {
    win = new JSDOM('<div id="view"></div>', { url: 'https://198.51.100.20:7681/', runScripts: 'outside-only' }).window;
    const blockedStatus = sampleStatus({
      network: {
        primaryIp: '198.51.100.20',
        allLanIps: ['198.51.100.20'],
        directUrl: 'https://198.51.100.20:7681/',
        primaryIpAllowed: false,
        suggestedCidrs: ['198.51.0.0/16', '198.0.0.0/8'],
      },
      relay: { pagesUrl: '', allowCidrs: [], siteDir: '/tmp/relay-site', siteRenderedAt: 0, siteStale: false },
      pairingUri: 'anymux://connect?ip=198.51.100.20&port=7681&dns=mybox',
    });
    const allowedStatus = sampleStatus({
      network: {
        primaryIp: '198.51.100.20',
        allLanIps: ['198.51.100.20'],
        directUrl: 'https://198.51.100.20:7681/',
        primaryIpAllowed: true,
        suggestedCidrs: [],
      },
      relay: { pagesUrl: '', allowCidrs: ['198.0.0.0/8'], siteDir: '/tmp/relay-site', siteRenderedAt: 0, siteStale: false },
      pairingUri: 'anymux://connect?ip=198.51.100.20&port=7681&dns=mybox&allow=198.0.0.0/8',
    });
    const editedStatus = sampleStatus({
      network: {
        primaryIp: '198.51.100.20',
        allLanIps: ['198.51.100.20'],
        directUrl: 'https://198.51.100.20:7681/',
        primaryIpAllowed: true,
        suggestedCidrs: [],
      },
      relay: { pagesUrl: '', allowCidrs: ['198.51.100.0/24', '203.0.0.0/8'], siteDir: '/tmp/relay-site', siteRenderedAt: 0, siteStale: false },
      pairingUri: 'anymux://connect?ip=198.51.100.20&port=7681&dns=mybox&allow=198.51.100.0/24,203.0.0.0/8',
    });

    const api = {
      get: vi.fn(async () => blockedStatus),
      put: vi.fn(async (_path, body) => {
        if (Array.isArray(body?.relay?.allowCidrs)) return allowedStatus;
        return editedStatus;
      }),
      post: vi.fn(async () => ({})),
    };
    win.Api = api;
    win.AppShell = { toast: vi.fn() };
    win.eval(slotsSource);
    win.eval(qrSource);
    win.eval(settingsSource);

    const section = win.PanelSlots.settingsSections.get('roaming');
    const view = win.document.getElementById('view');
    view.innerHTML = section.render();
    await section.mount(view);

    // Warning banner appears with one-click /8 and /16 buttons
    const banner = view.querySelector('[data-roam-cidr-banner]');
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('198.51.100.20');
    const btn8 = view.querySelector('[data-roam-action="allow-cidr"][data-roam-cidr="198.0.0.0/8"]');
    const btn16 = view.querySelector('[data-roam-action="allow-cidr"][data-roam-cidr="198.51.0.0/16"]');
    expect(btn8).not.toBeNull();
    expect(btn8.textContent).toBe('放行 198.0.0.0/8（整个企业网段）');
    expect(btn16).not.toBeNull();
    expect(btn16.textContent).toBe('放行 198.51.0.0/16');

    // Clicking /8 saves via PUT /api/roaming/config, removes banner, and updates QR pairingUri
    btn8.click();
    await vi.waitFor(() => expect(view.querySelector('[data-roam-cidr-banner]')).toBeNull());
    expect(api.put).toHaveBeenCalledWith('/api/roaming/config', { relay: { allowCidrs: ['198.0.0.0/8'] } });
    expect(view.querySelector('.roam-qr-url').textContent).toContain('allow=198.0.0.0/8');

    // Step 3 editable CIDR input saves comma-separated allowCidrs
    view.querySelector('[data-roam-toggle="3"]').click();
    const input = view.querySelector('#roam-allow-cidrs');
    expect(input).not.toBeNull();
    expect(input.value).toBe('198.0.0.0/8');
    expect(input.placeholder).toBe('如 198.51.100.0/24');
    input.value = '198.51.100.0/24, 203.0.0.0/8';
    view.querySelector('[data-roam-action="save-allow-cidrs"]').click();
    await vi.waitFor(() => expect(view.querySelector('#roam-allow-cidrs').value).toBe('198.51.100.0/24, 203.0.0.0/8'));
    expect(api.put).toHaveBeenCalledWith('/api/roaming/config', { relay: { allowCidrs: '198.51.100.0/24, 203.0.0.0/8' } });
    expect(view.querySelector('.roam-qr-url').textContent).toContain('allow=198.51.100.0/24,203.0.0.0/8');
  });
});
