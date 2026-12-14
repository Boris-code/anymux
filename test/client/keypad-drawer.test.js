import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const sceneSource = readFileSync('plugins/keypad/client/js/fab-scene.js', 'utf8');
const heatSource = readFileSync('plugins/keypad/client/js/fab-heat.js', 'utf8');
const drawerSource = readFileSync('plugins/keypad/client/js/fab-drawer.js', 'utf8');

let dom;
afterEach(() => {
  vi.useRealTimers();
  dom?.window.close();
  dom = null;
});

function bootDrawer() {
  dom = new JSDOM('<div class="terminal-view" id="host"></div>', {
    url: 'http://localhost/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  win.innerWidth = 375;
  win.localStorage.setItem('fab-discover-v1', '1');
  win.localStorage.setItem('fab-builtin-seeded-v1', '1');
  win.eval(sceneSource);
  win.eval(heatSource);
  win.eval(drawerSource);
  const drawer = win.FabDrawer.mount(win.document.getElementById('host'), {
    send: vi.fn(),
    onLayoutChange: vi.fn(),
  });
  return { win, doc: win.document, drawer };
}

describe('FabDrawer P0-7 built-in delete cloning & touchmove long-press guard', () => {
  it('clones a built-in scene into custom scenes before deleting an item so removal persists', async () => {
    vi.useFakeTimers();
    const { win, doc, drawer } = bootDrawer();
    win.showConfirm = vi.fn(async () => true);
    drawer.setScene('codex');
    // Built-in scene has no custom override yet
    expect(win.localStorage.getItem('fab-scenes-v1')).toBeNull();

    // Switch to a non-常用 tab (renderOtherTab) where long-press deletes items
    const tabs = [...doc.querySelectorAll('.fab-drawer-tab')];
    expect(tabs.length).toBeGreaterThan(1);
    tabs[1].click();

    const firstBtn = doc.querySelector('.fab-drawer-btn');
    expect(firstBtn).not.toBeNull();
    const removedLabel = firstBtn.firstChild.textContent;

    const touchStart = new win.Event('touchstart', { bubbles: true, cancelable: true });
    touchStart.touches = [{ clientX: 40, clientY: 40 }];
    firstBtn.dispatchEvent(touchStart);
    await vi.advanceTimersByTimeAsync(650);

    expect(win.showConfirm).toHaveBeenCalledOnce();
    // Custom scenes storage now contains a cloned 'codex' scene without the deleted item
    const saved = JSON.parse(win.localStorage.getItem('fab-scenes-v1') || '[]');
    const customCodex = saved.find((s) => s.id === 'codex');
    expect(customCodex).toBeTruthy();
    const remainingLabels = [...doc.querySelectorAll('.fab-drawer-btn')].map((b) => b.firstChild.textContent);
    expect(remainingLabels).not.toContain(removedLabel);
  });

  it('cancels the 600ms long-press timer when touchmove exceeds 8px so scrolling does not trigger delete', async () => {
    vi.useFakeTimers();
    const { win, doc, drawer } = bootDrawer();
    win.showConfirm = vi.fn(async () => true);
    drawer.setScene('codex');
    const tabs = [...doc.querySelectorAll('.fab-drawer-tab')];
    tabs[1].click();

    const btn = doc.querySelector('.fab-drawer-btn');
    expect(btn).not.toBeNull();

    const startEv = new win.Event('touchstart', { bubbles: true, cancelable: true });
    startEv.touches = [{ clientX: 50, clientY: 50 }];
    btn.dispatchEvent(startEv);

    // Move finger by 15px vertically (> 8px threshold) before 600ms elapses
    await vi.advanceTimersByTimeAsync(200);
    const moveEv = new win.Event('touchmove', { bubbles: true, cancelable: true });
    moveEv.touches = [{ clientX: 50, clientY: 65 }];
    btn.dispatchEvent(moveEv);

    await vi.advanceTimersByTimeAsync(600);
    expect(win.showConfirm).not.toHaveBeenCalled();
  });
});
