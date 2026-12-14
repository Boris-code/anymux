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
} = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url, runScripts: 'outside-only' });
  cleanups.push(() => dom.window.close());
  const { window } = dom;
  window.__anymuxStatus = {
    sessions: [{ name: 'dev', windowDetails: [{ name: 'web', panes: [{ id: '%1', command: 'next-dev', ports: statusPorts }] }] }],
  };
  window.Api = { activeServerId: () => serverId, nodeUrl: (_s, p) => p };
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

  const api = { params: {}, setTitle: vi.fn(), setSubtitle: vi.fn(), setParams: vi.fn() };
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
});
