import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { loadSlots } from '../helpers/slots.js';

const blocksKitSrc = readFileSync('plugins/ui/client/js/blocks-kit.js', 'utf8');
const portsSrc = readFileSync('plugins/ports/client/js/ports-ui.js', 'utf8');

let dom;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

function bootPorts({ serverId = 'srv-uuid-1234', server = null, listeners = [] } = {}) {
  dom = new JSDOM('<!doctype html><html><body><button id="opener">Open</button></body></html>', {
    url: 'http://localhost:3456/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  loadSlots(win, { sections: false });
  win.Api = { activeServerId: () => serverId, nodeUrl: (_sid, p) => p };
  win.AppShell = {
    server: (id) => (id === serverId ? server : null),
    toast: vi.fn(),
  };
  win.Blocks = {};
  win.eval(blocksKitSrc);
  win.Blocks.openBrowser = vi.fn();
  win.Blocks.ui.currentContext = () => ({ serverId });
  win.Blocks.ui.toast = vi.fn();
  win.Blocks.ui.client = () => ({
    get: vi.fn(async () => ({ listeners })),
    post: vi.fn(async () => ({})),
  });
  win.eval(portsSrc);
  return { win, doc: win.document };
}

describe('ports-ui SSH forward command, remote browser URL & Tab focus trap', () => {
  it('builds SSH forward snippet with real user@host and port instead of raw UUID serverId, and opens remote host URL for non-loopback listeners', async () => {
    const copied = [];
    const { win, doc } = bootPorts({
      serverId: 'srv-uuid-1234',
      server: { id: 'srv-uuid-1234', name: 'GPU Box', kind: 'remote', ssh: { user: 'ubuntu', host: '10.20.30.40', port: 2222 } },
      listeners: [
        { port: 8080, address: '0.0.0.0', process: 'node', pid: 101 },
        { port: 5173, address: '127.0.0.1', process: 'vite', pid: 102 },
      ],
    });
    win._copyToClipboard = (text) => copied.push(text);

    const cmd = win.PanelSlots.commands.list().find((c) => c.id === 'ports');
    expect(cmd).toBeTruthy();
    cmd.run();
    await new Promise((r) => setTimeout(r, 10));

    // Tab focus trap wraps inside modal dialog before navigating away
    const modal = doc.querySelector('.ports-modal');
    expect(modal).not.toBeNull();
    const focusables = [...modal.querySelectorAll('button, input, [tabindex]')].filter((el) => !el.disabled && el.tabIndex !== -1);
    expect(focusables.length).toBeGreaterThanOrEqual(2);
    focusables[focusables.length - 1].focus();
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(doc.activeElement).toBe(focusables[0]);

    // Clicking "转发命令" copies real ssh -N -p 2222 -L 8080:127.0.0.1:8080 ubuntu@10.20.30.40 (never srv-uuid-1234)
    const forwardBtns = [...doc.querySelectorAll('button')].filter((b) => b.textContent.includes('转发'));
    expect(forwardBtns.length).toBeGreaterThan(0);
    forwardBtns[0].click();
    expect(copied[0]).toContain('ubuntu@10.20.30.40');
    expect(copied[0]).toContain('-p 2222');
    expect(copied[0]).toContain('8080:127.0.0.1:8080');
    expect(copied[0]).not.toContain('srv-uuid-1234');

    // Opening browser for 0.0.0.0 remote listener uses http://10.20.30.40:8080; loopback 127.0.0.1 uses http://localhost:5173
    const openBtns = [...doc.querySelectorAll('button')].filter((b) => b.textContent.includes('打开'));
    expect(openBtns.length).toBe(2);
    openBtns[0].click();
    expect(win.Blocks.openBrowser).toHaveBeenNthCalledWith(1, 'http://10.20.30.40:8080');

    // Reopen to test loopback remote listener URL
    cmd.run();
    await new Promise((r) => setTimeout(r, 10));
    const openBtns2 = [...doc.querySelectorAll('button')].filter((b) => b.textContent.includes('打开'));
    openBtns2[1].click();
    expect(win.Blocks.openBrowser).toHaveBeenNthCalledWith(2, 'http://localhost:5173');
  });
});
