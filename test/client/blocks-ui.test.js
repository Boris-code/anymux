import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { layoutPanes, controlEvents } from '../../bin/anymux.mjs';
import { BLOCKS } from '../helpers/blocks.js';

let B;
beforeAll(() => {
  const w = {};
  new Function('window', 'Api', BLOCKS + '\nwindow.Blocks = Blocks;')(w, {});
  B = w.Blocks._test;
});

const DIFF = [
  'diff --git a/a.txt b/a.txt',
  'index 1..2 100644',
  '--- a/a.txt',
  '+++ b/a.txt',
  '@@ -1,3 +1,4 @@',
  ' one',
  '-two',
  '+TWO',
  ' three',
  '+four',
  '',
].join('\n');

describe('line staging patches', () => {
  it('parses files and hunks', () => {
    const files = B.parseUnifiedDiff(DIFF);
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('a.txt');
    expect(files[0].hunks[0].lines).toEqual([' one', '-two', '+TWO', ' three', '+four']);
  });

  it('keeps unselected deletions as context when staging', () => {
    const [file] = B.parseUnifiedDiff(DIFF);
    const patch = B.buildPatch(file, file.hunks[0], { 4: true }, false);
    expect(patch.split('\n').slice(5)).toEqual([' one', ' two', ' three', '+four', '']);
  });

  it('keeps unselected additions as context when unstaging', () => {
    const [file] = B.parseUnifiedDiff(DIFF);
    const patch = B.buildPatch(file, file.hunks[0], { 1: true }, true);
    expect(patch.split('\n').slice(5)).toEqual([' one', '-two', ' TWO', ' three', ' four', '']);
  });

  it('returns null when nothing is selected', () => {
    const [file] = B.parseUnifiedDiff(DIFF);
    expect(B.buildPatch(file, file.hunks[0], { 0: true }, false)).toBeNull();
  });
});

describe('blocks on native glass', () => {
  const css = fs.readFileSync('plugins/ui/client/css/blocks.css', 'utf8');
  const glass = css.slice(css.indexOf('/* --- native glass'));

  it('lets the window material show through and tints each depth separately', () => {
    expect(glass).toMatch(/html\[data-native-transparency\] :is\(\.blk-frame, \.git-side, \.git-log\) \{ background: transparent; \}/);
    for (const depth of ['--g-well', '--g-bar', '--g-raised', '--g-float']) {
      expect(glass).toContain(depth + ':');
    }
    expect(glass).toContain('[data-color-scheme="light"]');
    expect(fs.readFileSync('plugins/ui/client/js/theme.js', 'utf8')).toContain("root.setAttribute('data-color-scheme', t.colorScheme)");
  });

  it('blurs only surfaces with content moving behind them, never a scrolling pane', () => {
    const blurred = [...glass.matchAll(/([^{}]+)\{[^{}]*backdrop-filter[^{}]*\}/g)].map((m) => m[1].trim());
    expect(blurred.join(' ')).not.toMatch(/\.git-(list|log|main|diff-scroll|side)\b/);
    expect(blurred.join(' ')).toContain('.blk-mode-float');
    expect(blurred.join(' ')).toContain('.blk-menu');
  });

  it('scopes --b-* tokens to :root, overrides light --b-sunken, and stacks portaled menus above mobile sheets', () => {
    expect(css).toMatch(/:root\s*\{[^}]*--b-bg:/);
    expect(css).toMatch(/:root\s*\{[^}]*--z-block-menu:\s*13200;/);
    expect(css).toMatch(/html\[data-color-scheme="light"\]\s*\{[^}]*--b-sunken:/);
    expect(css).toContain('z-index: var(--z-block-menu, 13200);');
    expect(css).not.toContain('#39c5cf');
    expect(css).not.toContain('#f778ba');
  });

  it('defines glass tokens on .fp-body, removes .git-head-jump blur, protects mobile .browser-url, and covers file blocks in reduced transparency', () => {
    // .fp-body gets glass depth tokens in both dark & light modes
    expect(glass).toMatch(/:is\(\.blk-frame, \.blk-dialog-overlay, \.blk-menu, \.blk-picker-overlay, \.fp-body\)/);
    // File blocks honor translucent glass and reduced-transparency fallback
    expect(glass).toContain(':is(.blk-db, .blk-nb, .blk-board, .blk-editor, .blk-difffile)');
    const reducedIdx = css.indexOf('@media (prefers-reduced-transparency: reduce)');
    expect(reducedIdx).toBeGreaterThan(-1);
    const reduced = css.slice(reducedIdx);
    for (const cls of ['.blk-frame', '.blk-dialog', '.blk-menu', '.blk-picker', '.blk-toolbar', '.blk-db', '.blk-nb', '.blk-board', '.blk-editor']) {
      expect(reduced).toContain(cls);
    }
    // .git-head-jump must not trigger per-frame backdrop blur while scrolling history
    const headJumpRule = css.match(/\.git-head-jump\s*\{[^}]*\}/)?.[0] || '';
    expect(headJumpRule).not.toContain('backdrop-filter');
    // Mobile browser URL input stays usable (>=160px) on narrow screens
    expect(css).toMatch(/\.browser-url\s*\{\s*flex:\s*1 0 160px;\s*min-width:\s*160px;\s*\}/);
    // Notebook code cells beat .fp-md-wrap pre and rich output iframes resize vertically
    expect(css).toContain('.blk-nb pre.blk-cell-src');
    expect(css).toMatch(/\.blk-out-frame\s*\{[^}]*min-height:\s*160px;[^}]*resize:\s*vertical;/);
  });
});

describe('TODO.md board', () => {
  it('round-trips sections, notes and indented card details', () => {
    const text = '# Plan\n\nintro\n\n## Todo\n\nsome note\n\n- [ ] a\n  - detail\n- [ ] b\n\n## Done\n\n- [x] c\n';
    const board = B.parseBoard(text);
    expect(board.columns.map((c) => [c.title, c.cards.length])).toEqual([['Todo', 2], ['Done', 1]]);
    expect(B.serializeBoard(board)).toBe(text);
  });

  it('splits a heading-less checklist into todo and done', () => {
    const board = B.parseBoard('Tasks\n\n- [ ] a\n- [x] b\n');
    expect(board.statusMode).toBe(true);
    expect(board.columns.map((c) => c.cards.length)).toEqual([1, 1]);
    board.columns[1].cards.push(board.columns[0].cards.pop());
    expect(B.serializeBoard(board)).toBe('Tasks\n\n- [x] b\n- [ ] a\n');
  });
});

describe('anymux events', () => {
  it('reads pane ids from layout leaves', () => {
    expect([...layoutPanes('b25f,80x24,0,0{40x24,0,0,1,39x24,41,0[39x12,41,0,2,39x11,41,13,5]}')]).toEqual(['%1', '%2', '%5']);
  });

  it('derives pane_spawned and pane_closed from layout changes', () => {
    const panes = new Map([['@1', new Set(['%1'])]]);
    const spawned = controlEvents('%layout-change @1 b25f,80x24,0,0{40x24,0,0,1,39x24,41,0,7} b25f,80x24,0,0 *', panes);
    expect(spawned.map((e) => e.event)).toEqual(['pane_spawned', 'layout_changed']);
    expect(spawned[0].paneId).toBe('%7');
    const closed = controlEvents('%layout-change @1 a,80x24,0,0,7 a *', panes);
    expect(closed.map((e) => [e.event, e.paneId])).toEqual([['pane_closed', '%1'], ['layout_changed', undefined]]);
    expect(controlEvents('%output %1 hi', panes)).toEqual([]);
  });
});

describe('diff syntax helpers', () => {
  it('maps extensions and special filenames to highlight.js languages', () => {
    expect(B.languageFromPath('src/index.mjs')).toBe('javascript');
    expect(B.languageFromPath('Sources/App.swift')).toBe('swift');
    expect(B.languageFromPath('styles/blocks.css')).toBe('css');
    expect(B.languageFromPath('README.md')).toBe('markdown');
    expect(B.languageFromPath('deploy/Dockerfile')).toBe('dockerfile');
    expect(B.languageFromPath('notes.unknownext')).toBeNull();
  });

  it('splits multi-line highlighted HTML while keeping open span tags balanced per line', () => {
    const html = '<span class="hljs-comment">/* start\n   middle\n   end */</span> <span class="hljs-keyword">return</span> 1;';
    expect(B.splitHighlightedLines(html)).toEqual([
      '<span class="hljs-comment">/* start</span>',
      '<span class="hljs-comment">   middle</span>',
      '<span class="hljs-comment">   end */</span> <span class="hljs-keyword">return</span> 1;',
    ]);
  });
});

describe('BlockHost & inline diff review note regressions', () => {
  it('renders BlockHost header buttons with .blk-btn and caps float z-index between 40 and max 80', () => {
    const dom = new JSDOM('<!doctype html><body><div class="ms-app"><main class="ms-main"></main></div></body>', {
      url: 'https://panel.test/',
      runScripts: 'outside-only',
    });
    try {
      const win = dom.window;
      Object.defineProperty(win, 'innerWidth', { value: 1440, configurable: true });
      win.Api = { activeServerId: () => 'local', nodeUrl: (_s, p) => p };
      win.eval(fs.readFileSync('plugins/ui/client/js/block-host.js', 'utf8'));
      win.BlockHost.register('demo', {
        title: 'Demo',
        icon: 'git',
        defaultMode: 'float',
        create: () => ({ el: win.document.createElement('div') }),
      });
      const api = win.BlockHost.open('demo', {}, { mode: 'float' });
      const frame = win.document.querySelector('.blk-mode-float');
      const headerBtns = [...frame.querySelectorAll('.blk-frame-actions button')];
      expect(headerBtns.length).toBeGreaterThan(0);
      expect(headerBtns.every((b) => b.classList.contains('blk-btn') && b.classList.contains('blk-icon-btn'))).toBe(true);
      expect(Number(frame.style.zIndex)).toBeGreaterThanOrEqual(40);
      expect(Number(frame.style.zIndex)).toBeLessThan(80);
      // Repeatedly raising float windows must stay strictly below max (80)
      for (let i = 0; i < 60; i++) frame.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
      expect(Number(frame.style.zIndex)).toBeLessThan(80);
      win.BlockHost.setMode(api.id, 'max');
      expect(Number(frame.style.zIndex)).toBe(80);
    } finally {
      dom.window.close();
    }
  });

  it('populates diff review note excerpt from .blk-code, styles save button as primary, and works via click without leaking mouseup listeners', () => {
    const dom = new JSDOM('<!doctype html><body><div id="box"></div></body>', {
      url: 'https://panel.test/',
      runScripts: 'outside-only',
    });
    try {
      const win = dom.window;
      const saved = [];
      win.ReviewNotes = {
        addNote: (note) => { saved.push({ id: 'n1', ...note }); return saved[0]; },
        listNotes: () => saved,
        removeNote: () => {},
        injectToTerminal: async () => true,
      };
      win.eval(BLOCKS);
      const box = win.document.getElementById('box');
      win.Blocks.ui.renderDiffInto(box, DIFF, { reviewScope: 'test:a.txt' });
      expect(box.__blkNoteMouseUp).toBeUndefined();
      const noteBtn = box.querySelector('.blk-line.is-add .blk-diff-note-btn');
      expect(noteBtn.querySelector('svg')).not.toBeNull();
      // Keyboard / click activation opens inline editor with primary submit button
      noteBtn.click();
      const editor = box.querySelector('.blk-diff-note-editor');
      expect(editor).not.toBeNull();
      const submitBtn = editor.querySelector('button[type="submit"]');
      expect(submitBtn.classList.contains('blk-btn')).toBe(true);
      expect(submitBtn.classList.contains('blk-btn-primary')).toBe(true);
      const textarea = editor.querySelector('.blk-diff-note-input');
      textarea.value = 'Check uppercase';
      editor.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
      expect(saved).toHaveLength(1);
      expect(saved[0].excerpt).toBe('+TWO');
    } finally {
      dom.window.close();
    }
  });

  it('uses semantic contrast tokens on orchestration primary buttons and removes cross-plugin wt-card-row dependency', () => {
    const orchCss = fs.readFileSync('plugins/orchestration/client/css/orchestration.css', 'utf8');
    const orchJs = fs.readFileSync('plugins/orchestration/client/js/orchestration-ui.js', 'utf8');
    expect(orchCss).toContain('var(--ui-on-accent');
    expect(orchCss).not.toMatch(/\.am-btn\.is-primary\s*\{[^}]*color:\s*#fff/);
    expect(orchCss).toContain('.orch-card-head');
    expect(orchJs).not.toContain('wt-card-row');
    expect(orchJs).toContain("icon: 'activity'");
  });

  it('exposes .post(), .del(), .put(), .patch(), and .request() on Blocks.ui.client() and invalidates read coalescing', async () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://panel.test/', runScripts: 'outside-only' });
    try {
      const win = dom.window;
      const calls = [];
      let getCount = 0;
      win.Api = {
        activeServerId: () => 'local',
        nodeUrl: (sid, p) => (sid === 'local' ? '' : '/n/' + sid) + p,
        get: (url) => { getCount++; calls.push(['GET', url]); return Promise.resolve({ n: getCount }); },
        request: (method, url, body, opts) => { calls.push([method, url, body, opts]); return Promise.resolve({ ok: true }); },
      };
      win.eval(BLOCKS);
      const client = win.Blocks.ui.client('dev');
      await client.post('/api/worktrees', { branch: 'feat' });
      await client.del('/api/automations/job-1');
      await client.put('/api/files/content', { path: '/a.md', content: 'hi' });
      await client.patch('/api/panes/%1', { label: 'x' }, { timeout: 5000 });
      await client.request('POST', '/api/session-vault/index', {});
      expect(calls).toEqual([
        ['POST', '/n/dev/api/worktrees', { branch: 'feat' }, undefined],
        ['DELETE', '/n/dev/api/automations/job-1', null, undefined],
        ['PUT', '/n/dev/api/files/content', { path: '/a.md', content: 'hi' }, undefined],
        ['PATCH', '/n/dev/api/panes/%1', { label: 'x' }, { timeout: 5000 }],
        ['POST', '/n/dev/api/session-vault/index', {}, undefined],
      ]);
      // Read coalescing bumps generation across .post()/.del()
      let resolveFirst;
      win.Api.get = () => new Promise((r) => { resolveFirst = r; });
      const first = client.get('/api/worktrees');
      await client.post('/api/worktrees', { branch: 'b2' });
      let secondCalls = 0;
      win.Api.get = () => { secondCalls++; return Promise.resolve({ fresh: true }); };
      const second = await client.get('/api/worktrees');
      expect(secondCalls).toBe(1);
      expect(second).toEqual({ fresh: true });
      resolveFirst({ stale: true });
      await first;
    } finally {
      dom.window.close();
    }
  });

  it('supports inline review notes in Git Split Diff and renders notes attached to deleted (-) lines even when old/new line ranges diverge', () => {
    const dom = new JSDOM('<!doctype html><body><div id="box"></div></body>', {
      url: 'https://panel.test/',
      runScripts: 'outside-only',
    });
    try {
      const win = dom.window;
      const saved = [];
      win.ReviewNotes = {
        addNote: (note) => { const entry = { id: 'n' + (saved.length + 1), ...note }; saved.push(entry); return entry; },
        listNotes: () => saved.slice(),
        removeNote: (scope, id) => {
          const idx = saved.findIndex((n) => n.id === id);
          if (idx >= 0) saved.splice(idx, 1);
        },
        injectToTerminal: async () => true,
      };
      win.eval(BLOCKS);
      const box = win.document.getElementById('box');
      const shiftedDiff = [
        'diff --git a/shifted.js b/shifted.js',
        'index 1..2 100644',
        '--- a/shifted.js',
        '+++ b/shifted.js',
        '@@ -100,4 +5,2 @@',
        ' keep()',
        '-oldRemovedOne()',
        '-oldRemovedTwo()',
        '+newAddedOne()',
        '',
      ].join('\n');
      win.Blocks.ui.renderDiffInto(box, shiftedDiff, { layout: 'split', reviewScope: 'split:shifted.js' });

      // Split diff renders note buttons on both old (-) and new (+) halves
      const delNoteBtn = box.querySelector('.blk-split-half.is-old.is-del .blk-diff-note-btn');
      const addNoteBtn = box.querySelector('.blk-split-half.is-new.is-add .blk-diff-note-btn');
      expect(delNoteBtn).not.toBeNull();
      expect(addNoteBtn).not.toBeNull();

      // Clicking deleted-line note button opens inline editor cleanly after .blk-split-row and renders saved deleted-line chip
      delNoteBtn.click();
      const editor = box.querySelector('.blk-diff-note-editor');
      expect(editor).not.toBeNull();
      expect(editor.parentNode.classList.contains('blk-hunk-lines')).toBe(true);
      editor.querySelector('.blk-diff-note-input').value = 'Why delete line 101?';
      editor.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));

      expect(saved).toHaveLength(1);
      expect(saved[0].side).toBe('old');
      expect(saved[0].startLine).toBe(101);
      expect(saved[0].excerpt).toBe('-oldRemovedOne()');

      const chips = [...box.querySelectorAll('.blk-diff-note-chip')];
      expect(chips).toHaveLength(1);
      expect(chips[0].querySelector('.blk-diff-note-loc').textContent).toContain('shifted.js:L101');
      expect(chips[0].querySelector('.blk-diff-note-body').textContent).toBe('Why delete line 101?');
    } finally {
      dom.window.close();
    }
  });

  it('returns focus to active Workbench session when BlockHost.close() runs on desktop', () => {
    const dom = new JSDOM('<!doctype html><body><div class="ms-app"><main class="ms-main"></main></div></body>', {
      url: 'https://panel.test/',
      runScripts: 'outside-only',
    });
    try {
      const win = dom.window;
      Object.defineProperty(win, 'innerWidth', { value: 1440, configurable: true });
      win.Api = { activeServerId: () => 'local', nodeUrl: (_s, p) => p };
      let focusedCount = 0;
      win.Workbench = { focusedSession: () => ({ focus: () => { focusedCount++; } }) };
      win.eval(fs.readFileSync('plugins/ui/client/js/block-host.js', 'utf8'));
      win.BlockHost.register('demo', {
        title: 'Demo',
        icon: 'git',
        defaultMode: 'float',
        create: () => ({ el: win.document.createElement('div') }),
      });
      const api = win.BlockHost.open('demo', {}, { mode: 'float' });
      win.BlockHost.close(api.id);
      expect(focusedCount).toBe(1);
    } finally {
      dom.window.close();
    }
  });

  it('coalesces BlockHost float drag pointermoves via rAF, caches container bounds on pointerdown, and captures scroll on known scrollable containers only', () => {
    const dom = new JSDOM('<!doctype html><body><div class="ms-app"><main class="ms-main"></main></div></body>', {
      url: 'https://panel.test/',
      runScripts: 'outside-only',
    });
    try {
      const win = dom.window;
      Object.defineProperty(win, 'innerWidth', { value: 1440, configurable: true });
      Object.defineProperty(win, 'innerHeight', { value: 900, configurable: true });
      const main = win.document.querySelector('.ms-main');
      let rectReads = 0;
      main.getBoundingClientRect = () => {
        rectReads += 1;
        return { left: 0, top: 0, width: 1200, height: 800 };
      };
      const rafQueue = [];
      win.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
      win.cancelAnimationFrame = () => {};
      win.Api = { activeServerId: () => 'local', nodeUrl: (_s, p) => p };
      win.eval(fs.readFileSync('plugins/ui/client/js/block-host.js', 'utf8'));

      const content = win.document.createElement('div');
      const scroller = win.document.createElement('div');
      scroller.className = 'git-list';
      const innerSpan = win.document.createElement('span');
      scroller.appendChild(innerSpan);
      content.appendChild(scroller);

      win.BlockHost.register('drag-test', {
        title: 'DragTest',
        icon: 'git',
        defaultMode: 'float',
        create: () => ({ el: content }),
      });
      win.BlockHost.open('drag-test', {}, { mode: 'float' });
      const frame = win.document.querySelector('.blk-mode-float');
      const head = frame.querySelector('.blk-frame-head');
      const startLeft = parseInt(frame.style.left, 10);

      rectReads = 0;
      const mkPtr = (type, x, y) => {
        const ev = new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
        return ev;
      };
      head.dispatchEvent(mkPtr('pointerdown', 100, 100));
      // 1 bounds read on pointerdown
      expect(rectReads).toBe(1);

      // 5 pointermoves within one frame schedule only 1 rAF and perform 0 extra layout reads
      for (let i = 1; i <= 5; i++) {
        win.dispatchEvent(mkPtr('pointermove', 100 - i * 10, 100 + i * 5));
      }
      expect(rafQueue).toHaveLength(1);
      expect(rectReads).toBe(1);

      // Flush rAF applies the latest coordinates via compositor translate3d with 0 extra layout reads
      rafQueue.shift()();
      expect(rectReads).toBe(1);
      expect(frame.style.transform).toBe('translate3d(-50px, 25px, 0)');
      expect(parseInt(frame.style.left, 10)).toBe(startLeft);

      win.dispatchEvent(mkPtr('pointerup', 50, 125));
      expect(win.document.body.classList.contains('blk-dragging')).toBe(false);
      expect(frame.style.transform).toBe('');
      expect(parseInt(frame.style.left, 10)).toBe(startLeft - 50);

      // Verify captureScroll only reads known scrollable containers (never deep leaf spans)
      let spanScrollRead = 0;
      Object.defineProperty(innerSpan, 'scrollTop', {
        get() { spanScrollRead += 1; return 0; },
      });
      scroller.scrollTop = 240;
      // Trigger server switch render() so captureScroll runs on the instance
      win.Api.activeServerId = () => 'other-server';
      win.BlockHost.render();
      expect(spanScrollRead).toBe(0);
      const inst = win.BlockHost._test.instances()[0];
      expect(inst._scrollSnapshot).toEqual([[scroller, 240, 0]]);
    } finally {
      dom.window.close();
    }
  });
});
