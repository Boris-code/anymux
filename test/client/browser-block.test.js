import { describe, it, expect, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { createTileRegistry, sanitizeHttpUrl } from '../../plugins/workbench/client/tile-registry.js';

const browserSource = readFileSync('plugins/browser/client/js/browser-block.js', 'utf8');
const blocksKitSource = readFileSync('plugins/ui/client/js/blocks-kit.js', 'utf8');

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

function setupBrowserBlock({
  url = 'https://panel.test:7681/',
  statusPorts = [7681, 3000],
  apiPorts = {
    listeners: [
      { port: 7681, pid: 100, address: '127.0.0.1:7681', command: 'node' },
      { port: 5173, pid: 200, address: '127.0.0.1:5173', command: 'vite' },
    ],
    byPane: {
      '%1': { ports: [3000], command: 'next-dev', windowName: 'web', sessionName: 'dev' },
    },
  },
  serverId = 'local',
  server = null,
  initialParams = {},
} = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url, runScripts: 'outside-only' });
  cleanups.push(() => dom.window.close());
  const { window } = dom;
  window.__anymuxStatus = {
    sessions: [{ name: 'dev', windowDetails: [{ name: 'web', panes: [{ id: '%1', command: 'next-dev', ports: statusPorts }] }] }],
  };
  window.Api = { activeServerId: () => serverId, nodeUrl: (_s, p) => p };
  if (server) {
    window.AppShell = {
      server: (id) => (id === serverId ? server : null),
    };
  }
  window.PanelSlots = {
    commands: { register() {} },
    openers: { register() {} },
  };
  let blockSpec = null;
  window.BlockHost = {
    register(_id, spec) { blockSpec = spec; },
    open: vi.fn(),
  };
  window.eval(blocksKitSource);
  window.Blocks.ui.currentContext = () => ({ serverId, paneId: '%1' });
  const send = vi.fn(async (method, path) => (
    path === '/api/browser/grab-format' ? { note: 'Context: #hero' } : { ok: true }
  ));
  window.Blocks.ui.client = () => ({
    get: vi.fn(async (path) => (path === '/api/ports' ? apiPorts : {})),
    send,
  });
  window.eval(browserSource);

  const api = { params: Object.assign({}, initialParams), setTitle: vi.fn(), setSubtitle: vi.fn(), setParams: vi.fn() };
  const instance = blockSpec.create(api);
  window.document.getElementById('root').appendChild(instance.el);
  return { window, instance, api, send };
}

describe('browser-block & browser tile local dev preview', () => {
  it('normalizes bare port shortcuts, blocks self-embedding, and strips allow-same-origin for /p/ previews', async () => {
    const { window, instance } = setupBrowserBlock();
    const input = instance.toolbar.querySelector('.browser-input');
    const frame = instance.el.querySelector('.browser-frame');
    const banner = instance.el.querySelector('.browser-banner');

    // Wait for /api/ports merge and confirm panel own port 7681 is excluded while 3000 and 5173 appear.
    await vi.waitFor(() => {
      expect(instance.el.textContent).toContain('localhost:5173');
    });
    expect(instance.el.textContent).toContain('localhost:3000');
    expect(instance.el.textContent).not.toContain('localhost:7681');

    // Bare port with path shortcut.
    input.value = ':3000/dashboard?tab=1';
    instance.toolbar.dispatchEvent(new window.Event('submit', { cancelable: true }));
    expect(frame.getAttribute('src')).toBe('http://localhost:3000/dashboard?tab=1');
    expect(frame.getAttribute('sandbox')).toContain('allow-same-origin');

    // Mixed-content notice for plain HTTP remote host under HTTPS panel.
    input.value = 'http://192.168.1.50:8080';
    instance.toolbar.dispatchEvent(new window.Event('submit', { cancelable: true }));
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain('HTTPS');

    // Refuse self-embedding panel origin.
    input.value = 'https://panel.test:7681/#window=%400';
    instance.toolbar.dispatchEvent(new window.Event('submit', { cancelable: true }));
    expect(frame.getAttribute('src')).toBe('http://192.168.1.50:8080');
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain('嵌套面板自身');

    // Allow /p/<grantId>/... capability URL without allow-same-origin.
    input.value = '/p/abc12345/style-board-review.html';
    instance.toolbar.dispatchEvent(new window.Event('submit', { cancelable: true }));
    expect(frame.getAttribute('src')).toBe('/p/abc12345/style-board-review.html');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');

    // Cycle viewport presets: 自适应 -> 390 -> 768 -> 自适应, preserving .blk-btn-label span.
    const vpBtn = instance.toolbar.querySelector('.browser-viewport-btn');
    const stage = instance.el.querySelector('.browser-stage');
    const frameWrap = instance.el.querySelector('.browser-frame-wrap');
    expect(vpBtn.querySelector('.blk-btn-label')?.textContent).toBe('自适应');
    expect(vpBtn.textContent).toBe('自适应');
    vpBtn.click();
    expect(vpBtn.querySelector('.blk-btn-label')?.textContent).toBe('390');
    expect(vpBtn.textContent).toBe('390');
    expect(stage.classList.contains('is-framed')).toBe(true);
    expect(frameWrap.style.width).toBe('390px');
    vpBtn.click();
    expect(vpBtn.querySelector('.blk-btn-label')?.textContent).toBe('768');
    expect(vpBtn.textContent).toBe('768');
    expect(frameWrap.style.width).toBe('768px');
    vpBtn.click();
    expect(vpBtn.querySelector('.blk-btn-label')?.textContent).toBe('自适应');
    expect(vpBtn.textContent).toBe('自适应');
    expect(stage.classList.contains('is-framed')).toBe(false);
  });

  it('disables grab button on start page and uses client.send + promptText instead of client.post/window.prompt', async () => {
    const { window, instance, send } = setupBrowserBlock();
    const grabBtn = instance.toolbar.querySelector('[aria-label="抓取元素上下文到终端"]');
    expect(grabBtn).not.toBeNull();
    expect(grabBtn.disabled).toBe(true);

    const input = instance.toolbar.querySelector('.browser-input');
    input.value = ':3000/app';
    instance.toolbar.dispatchEvent(new window.Event('submit', { cancelable: true }));
    expect(grabBtn.disabled).toBe(false);

    const nativePromptSpy = vi.fn();
    window.prompt = nativePromptSpy;
    const promptSpy = vi.spyOn(window.Blocks.ui, 'promptText').mockResolvedValue('#submit-btn');

    grabBtn.click();
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith('POST', '/api/agent-docs/prefill', { paneId: '%1', text: 'Context: #hero' });
    });
    expect(nativePromptSpy).not.toHaveBeenCalled();
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('POST', '/api/browser/grab-format', expect.objectContaining({
      url: 'http://localhost:3000/app',
      selector: '#submit-btn',
    }));
  });

  it('normalizes ports and enforces self-embedding + /p/ sandbox in Seam browser tile', () => {
    const dom = new JSDOM('<div id="host"></div>', { url: 'https://panel.test:7681/' });
    cleanups.push(() => dom.window.close());
    const win = dom.window;
    const host = win.document.getElementById('host');
    const registry = createTileRegistry();

    expect(sanitizeHttpUrl('3000')).toBe('http://localhost:3000');
    expect(sanitizeHttpUrl(':5173/app#home')).toBe('http://localhost:5173/app#home');
    expect(sanitizeHttpUrl('javascript:alert(1)')).toBeNull();

    const tile = registry.mount('browser', host, {
      global: win,
      serverId: 'local',
      payload: JSON.stringify({ url: '3000' }),
    });
    expect(host.querySelector('iframe.seam-tile-frame')?.getAttribute('src')).toBe('http://localhost:3000');

    tile.update({ global: win, serverId: 'local', payloadData: { url: 'https://panel.test:7681/' } });
    expect(host.querySelector('iframe.seam-tile-frame')).toBeNull();
    expect(host.querySelector('.seam-tile-empty')?.textContent).toContain('嵌套面板自身');

    tile.update({ global: win, serverId: 'local', payloadData: { url: '/p/grant99/index.html' } });
    const pFrame = host.querySelector('iframe.seam-tile-frame');
    expect(pFrame?.getAttribute('src')).toBe('/p/grant99/index.html');
    expect(pFrame?.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    tile.dispose();
  });

  it('resolves remote SSH target user@host/-p/configHost and remote non-loopback listener URLs via AppShell.server()', async () => {
    const copied = [];
    const { window, instance } = setupBrowserBlock({
      serverId: 'srv-uuid-9999',
      server: { id: 'srv-uuid-9999', name: 'GPU Node', ssh: { user: 'ubuntu', host: '10.20.30.40', port: 2222 } },
      statusPorts: [],
      apiPorts: {
        listeners: [
          { port: 8080, pid: 101, address: '0.0.0.0:8080', command: 'node' },
          { port: 5173, pid: 102, address: '127.0.0.1:5173', command: 'vite' },
        ],
        byPane: {},
      },
    });
    window._copyToClipboard = (text) => copied.push(text);

    await vi.waitFor(() => {
      expect(instance.el.textContent).toContain('10.20.30.40:8080');
    });
    expect(instance.el.textContent).toContain('GPU Node');
    expect(instance.el.textContent).not.toContain('srv-uuid-9999');
    expect(instance.el.textContent).toContain('localhost:5173');

    const forwardBtns = [...instance.el.querySelectorAll('.browser-port-ssh')];
    expect(forwardBtns.length).toBe(2);
    // Ports are sorted ascending: 5173 is index 0, 8080 is index 1
    forwardBtns[0].click();
    expect(copied[0]).toBe('ssh -N -p 2222 -L 5173:127.0.0.1:5173 ubuntu@10.20.30.40');
    expect(copied[0]).not.toContain('srv-uuid-9999');

    // Clicking non-loopback remote listener chip navigates to http://10.20.30.40:8080
    const portChips = [...instance.el.querySelectorAll('.browser-port')];
    const remoteChip = portChips.find((b) => b.textContent.includes('10.20.30.40:8080'));
    remoteChip.click();
    expect(instance.el.querySelector('.browser-frame').getAttribute('src')).toBe('http://10.20.30.40:8080');

    // Also verify configHost fallback when ssh.host is absent
    const copied2 = [];
    const second = setupBrowserBlock({
      serverId: 'srv-uuid-cfg',
      server: { id: 'srv-uuid-cfg', name: 'Alias Box', ssh: { configHost: 'prod-jump' } },
      statusPorts: [],
      apiPorts: { listeners: [{ port: 3000, pid: 103, address: '127.0.0.1:3000', command: 'app' }], byPane: {} },
    });
    second.window._copyToClipboard = (text) => copied2.push(text);
    await vi.waitFor(() => expect(second.instance.el.querySelector('.browser-port-ssh')).not.toBeNull());
    second.instance.el.querySelector('.browser-port-ssh').click();
    expect(copied2[0]).toBe('ssh -N -L 3000:127.0.0.1:3000 prod-jump');
  });

  it('calls render() on early error returns in navigate() and guards about:blank load during cross-origin reload', () => {
    // 1. Initial invalid scheme URL renders clean start state with disabled nav buttons + visible error banner
    const badInit = setupBrowserBlock({ initialParams: { url: 'javascript:alert(1)' } });
    const backBtn = badInit.instance.toolbar.querySelector('[aria-label="后退"]');
    const forwardBtn = badInit.instance.toolbar.querySelector('[aria-label="前进"]');
    const reloadBtn = badInit.instance.toolbar.querySelector('[aria-label="重新加载"]');
    const grabBtn = badInit.instance.toolbar.querySelector('[aria-label="抓取元素上下文到终端"]');
    expect(backBtn.disabled).toBe(true);
    expect(forwardBtn.disabled).toBe(true);
    expect(reloadBtn.disabled).toBe(true);
    expect(grabBtn.disabled).toBe(true);
    expect(badInit.instance.el.querySelector('.browser-start').hidden).toBe(false);
    expect(badInit.instance.el.querySelector('.browser-frame-wrap').hidden).toBe(true);
    expect(badInit.instance.el.querySelector('.browser-banner').hidden).toBe(false);
    expect(badInit.instance.el.querySelector('.browser-banner').textContent).toContain('仅支持');

    // 2. Initial panel self-URL also renders clean start state + self-embed error banner
    const selfInit = setupBrowserBlock({ initialParams: { url: 'https://panel.test:7681/#window=%401' } });
    expect(selfInit.instance.toolbar.querySelector('[aria-label="后退"]').disabled).toBe(true);
    expect(selfInit.instance.el.querySelector('.browser-start').hidden).toBe(false);
    expect(selfInit.instance.el.querySelector('.browser-frame-wrap').hidden).toBe(true);
    expect(selfInit.instance.el.querySelector('.browser-banner').hidden).toBe(false);
    expect(selfInit.instance.el.querySelector('.browser-banner').textContent).toContain('嵌套面板自身');

    // 3. Cross-origin reload: about:blank load event must NOT clear .is-loading prematurely
    const { window, instance } = setupBrowserBlock({ initialParams: { url: 'https://example.org/app' } });
    const stage = instance.el.querySelector('.browser-stage');
    const frame = instance.el.querySelector('.browser-frame');
    frame.dispatchEvent(new window.Event('load'));
    expect(stage.classList.contains('is-loading')).toBe(false);

    // Simulate cross-origin SecurityError when accessing contentWindow.location
    Object.defineProperty(frame, 'contentWindow', {
      configurable: true,
      value: {
        get location() { throw new Error('SecurityError: cross-origin'); },
      },
    });
    instance.toolbar.querySelector('[aria-label="重新加载"]').click();
    expect(stage.classList.contains('is-loading')).toBe(true);
    expect(frame.getAttribute('src')).toBe('about:blank');

    // Dispatch load for about:blank -> advances src back to target AND keeps is-loading active!
    frame.dispatchEvent(new window.Event('load'));
    expect(frame.getAttribute('src')).toBe('https://example.org/app');
    expect(stage.classList.contains('is-loading')).toBe(true);

    // Dispatch load for target -> clears is-loading
    frame.dispatchEvent(new window.Event('load'));
    expect(stage.classList.contains('is-loading')).toBe(false);
  });
});
