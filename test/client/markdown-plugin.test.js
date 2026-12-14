import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const reconcilerSrc = readFileSync(resolve('plugins/markdown/client/js/markdown-reconciler.js'), 'utf8');
const enhanceSrc = readFileSync(resolve('plugins/markdown/client/js/markdown-enhance.js'), 'utf8');
const reviewSrc = readFileSync(resolve('plugins/markdown/client/js/markdown-review.js'), 'utf8');
const editorSrc = readFileSync(resolve('plugins/markdown/client/js/markdown-editor.js'), 'utf8');
const filePreviewSrc = readFileSync(resolve('plugins/files/client/js/file-preview.js'), 'utf8');

const VENDOR_FILES = {
  '/vendor/markdown/markdown-it.min.js': readFileSync(resolve('plugins/markdown/client/vendor/markdown/markdown-it.min.js'), 'utf8'),
  '/vendor/markdown/highlight.min.js': readFileSync(resolve('plugins/markdown/client/vendor/markdown/highlight.min.js'), 'utf8'),
  '/vendor/markdown/md-editor-core.js': readFileSync(resolve('plugins/markdown/client/vendor/markdown/md-editor-core.js'), 'utf8'),
};

const cleanupWindows = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanupWindows.length) {
    const win = cleanupWindows.pop();
    try { win.FilePreview?.close(); } catch (_) { /* ignore */ }
    try { win.FilePreview?.closeDocked(); } catch (_) { /* ignore */ }
    try { win.close(); } catch (_) { /* ignore */ }
  }
});

function createReviewNotesMock() {
  const byScope = new Map();
  let seq = 0;
  return {
    addNote: vi.fn((payload) => {
      const scope = payload.scopeKey || 'default';
      const list = byScope.get(scope) || [];
      const note = {
        id: 'note-' + (++seq),
        scopeKey: scope,
        path: payload.path,
        startLine: payload.startLine,
        endLine: payload.endLine,
        excerpt: payload.excerpt || '',
        comment: payload.comment || '',
      };
      list.push(note);
      byScope.set(scope, list);
      return note;
    }),
    removeNote: vi.fn((scope, id) => {
      const list = byScope.get(scope) || [];
      byScope.set(scope, list.filter((n) => n.id !== id));
    }),
    listNotes: vi.fn((scope) => (byScope.get(scope) || []).slice()),
    clearNotes: vi.fn((scope) => {
      byScope.delete(scope);
    }),
    injectToTerminal: vi.fn(async () => true),
  };
}

function setupMarkdownEnv({ initialContent = '# Hello', filePath = '/repo/doc.md', preloadEditorCore = false } = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body><div class="ms-app mode-terminal"><main class="ms-main"><div class="terminal-view"></div></main></div></body></html>',
    { url: 'https://panel.test/', runScripts: 'outside-only' },
  );
  const { window } = dom;
  cleanupWindows.push(window);

  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });

  window.URL.createObjectURL = vi.fn(() => 'blob:https://panel.test/' + window.URL.createObjectURL.mock.calls.length);
  window.URL.revokeObjectURL = vi.fn();

  if (!window.HTMLElement.prototype.scrollIntoView) {
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
  } else {
    vi.spyOn(window.HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
  }

  // Deterministic offline loader for /vendor/markdown/* and external stylesheets/scripts
  const evaluatedScripts = new Set();
  const origAppendChild = window.HTMLHeadElement.prototype.appendChild;
  window.HTMLHeadElement.prototype.appendChild = function (node) {
    const res = origAppendChild.call(this, node);
    if (node && node.tagName === 'SCRIPT' && node.src) {
      let pathname = node.src;
      try { pathname = new URL(node.src, window.location.href).pathname; } catch (_) { /* ignore */ }
      const vendorCode = VENDOR_FILES[pathname];
      if (vendorCode) {
        if (!evaluatedScripts.has(pathname)) {
          evaluatedScripts.add(pathname);
          window.eval(vendorCode);
        }
        queueMicrotask(() => {
          node.dispatchEvent(new window.Event('load'));
        });
      } else {
        queueMicrotask(() => {
          node.dispatchEvent(new window.Event('error'));
        });
      }
    } else if (node && node.tagName === 'LINK') {
      queueMicrotask(() => {
        node.dispatchEvent(new window.Event('load'));
      });
    }
    return res;
  };

  let content = initialContent;
  let mtimeMs = 1700000001000;
  const savedRequests = [];

  const fetchMock = vi.fn(async (url, init = {}) => {
    const parsed = new URL(url, window.location.href);
    const path = parsed.searchParams.get('path') || filePath;
    if (parsed.pathname.endsWith('/api/files/info')) {
      return {
        status: 200,
        json: async () => ({
          success: true,
          data: {
            absPath: path,
            isText: true,
            isMarkdown: true,
            size: Buffer.byteLength(content, 'utf8'),
            mtimeMs,
          },
        }),
      };
    }
    if (parsed.pathname.endsWith('/api/files/content')) {
      const method = String(init.method || 'GET').toUpperCase();
      if (method === 'PUT') {
        const body = JSON.parse(init.body || '{}');
        content = String(body.content || '');
        mtimeMs += 1000;
        savedRequests.push(body);
        return {
          status: 200,
          json: async () => ({
            success: true,
            data: { mtimeMs, size: Buffer.byteLength(content, 'utf8') },
          }),
        };
      }
      return {
        status: 200,
        json: async () => ({
          success: true,
          data: {
            content,
            language: 'markdown',
            size: Buffer.byteLength(content, 'utf8'),
            mtimeMs,
          },
        }),
      };
    }
    if (parsed.pathname.endsWith('/api/files/markdown-task')) {
      const body = JSON.parse(init.body || '{}');
      const lines = content.split(/\r?\n/);
      if (Number.isInteger(body.line) && lines[body.line] != null) {
        lines[body.line] = lines[body.line].replace(/\[([ xX])\]/, body.checked ? '[x]' : '[ ]');
        content = lines.join('\n');
        mtimeMs += 1000;
      }
      return {
        status: 200,
        json: async () => ({
          success: true,
          data: { mtimeMs, size: Buffer.byteLength(content, 'utf8') },
        }),
      };
    }
    throw new Error('Unexpected fetch: ' + url);
  });

  window.fetch = fetchMock;
  window.Api = {
    activeServerId: () => 'local',
    nodeUrl: (_serverId, p) => p,
  };
  window.Auth = {
    headers: () => ({ Authorization: 'Bearer test-token' }),
    wsTokenParam: () => 'token=test-token',
  };

  const reviewNotes = createReviewNotesMock();
  window.ReviewNotes = reviewNotes;

  if (preloadEditorCore) {
    evaluatedScripts.add('/vendor/markdown/md-editor-core.js');
    window.eval(VENDOR_FILES['/vendor/markdown/md-editor-core.js']);
  }

  window.eval(reconcilerSrc);
  window.eval(enhanceSrc);
  window.eval(reviewSrc);
  window.eval(editorSrc);
  new Function('window', 'document', 'fetch', 'Auth', filePreviewSrc)(
    window,
    window.document,
    fetchMock,
    window.Auth,
  );

  return {
    dom,
    window,
    preview: window.FilePreview,
    reviewNotes,
    fetchMock,
    savedRequests,
    getContent: () => content,
    setContent: (next) => {
      content = next;
      mtimeMs += 1000;
    },
  };
}

function selectTextInNode(window, node, start = 0, end = null) {
  const textNode = node.nodeType === 3 ? node : node.firstChild;
  const len = (textNode && textNode.nodeValue ? textNode.nodeValue.length : 0);
  const range = window.document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end == null ? len : Math.min(end, len));
  if (typeof range.getBoundingClientRect !== 'function') {
    range.getBoundingClientRect = () => ({ left: 40, top: 120, right: 140, bottom: 138, width: 100, height: 18 });
  }
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  return { sel, range };
}

describe('Markdown plugin manifest and profile wiring', () => {
  it('exports plugin metadata and contributes ./client/page.json to ui', async () => {
    const mod = await import('../../plugins/markdown/index.js');
    expect(mod.name).toBe('markdown');
    expect(mod.inject).toEqual(['ui']);

    const contribute = vi.fn();
    mod.apply({ ui: { contribute } });
    expect(contribute).toHaveBeenCalledTimes(1);
    const contributedUrl = contribute.mock.calls[0][0];
    expect(contributedUrl).toBeInstanceOf(URL);
    expect(contributedUrl.pathname.endsWith('/plugins/markdown/client/page.json')).toBe(true);
  });

  it('registers markdown after files in profiles/panel.yml', () => {
    const panelYml = readFileSync(resolve('profiles/panel.yml'), 'utf8');
    const filesIdx = panelYml.search(/-\s+id:\s+files\b/);
    const mdMatch = /-\s+id:\s+markdown\s*\n\s+use:\s+markdown\b/.exec(panelYml);
    expect(filesIdx).toBeGreaterThan(-1);
    expect(mdMatch).not.toBeNull();
    expect(mdMatch.index).toBeGreaterThan(filesIdx);
  });

  it('declares markdown-editorial.css after file-preview-workspace.css and scripts in expected order in page.json', () => {
    const pageJson = JSON.parse(readFileSync(resolve('plugins/markdown/client/page.json'), 'utf8'));
    const filesPageJson = JSON.parse(readFileSync(resolve('plugins/files/client/page.json'), 'utf8'));
    const editorialEntry = pageJson.head.find((entry) => entry.style === '/css/markdown-editorial.css');
    const workspaceEntry = filesPageJson.head.find((entry) => entry.style && entry.style.startsWith('/css/file-preview-workspace.css'));
    const mobileEntry = filesPageJson.head.find((entry) => entry.style && entry.style.startsWith('/css/mobile-files.css'));
    expect(editorialEntry).toBeTruthy();
    expect(editorialEntry.order).toBeGreaterThan(workspaceEntry.order);
    expect(editorialEntry.order).toBeGreaterThan(mobileEntry.order);
    expect(pageJson.body.map((entry) => entry.script)).toEqual([
      '/js/markdown-reconciler.js',
      '/js/markdown-enhance.js',
      '/js/markdown-review.js',
      '/js/markdown-editor.js',
    ]);
    const css = readFileSync(resolve('plugins/markdown/client/css/markdown-editorial.css'), 'utf8');
    expect(css).not.toContain('72ch');
    expect(css).toContain('::highlight(fp-md-find)');
  });
});

describe('Markdown-it safe extensions and editorial DOM upgrades', () => {
  it('renders details, footnotes, CJK bold without ZWSP, callouts, code bars, tables, frontmatter, tasks, and image lightbox', async () => {
    const longPyLines = Array.from({ length: 45 }, (_, i) => `print("line ${i + 1}")`).join('\n');
    const mdDoc = [
      '---',
      'title: 测试规格',
      'author: Anymux',
      'status: draft',
      '---',
      '',
      '# 第一节',
      '',
      '中文**「加粗」**末尾与脚注引用[^n1]。',
      '',
      '<details>',
      '<summary>展开</summary>',
      '隐藏内容 **粗体**',
      '</details>',
      '',
      '## 第二节',
      '',
      '> [!tip]- 隐藏提示',
      '> 这是折叠提示内容。',
      '',
      '```js',
      'const x = 1;',
      '```',
      '',
      '```python',
      longPyLines,
      '```',
      '',
      '## 第三节',
      '',
      '| 列一 | 列二 |',
      '| --- | --- |',
      '| A | B |',
      '',
      '- [x] 已完成任务',
      '- [ ] 待完成任务',
      '',
      '## 第四节',
      '',
      '![示意图](photo.png)',
      '',
      '[^n1]: Footnote body',
    ].join('\n');

    const env = setupMarkdownEnv({ initialContent: mdDoc, filePath: '/repo/spec.md' });
    const { window, preview } = env;
    window.document.execCommand = vi.fn(() => true);
    if (!window.navigator.clipboard) {
      Object.defineProperty(window.navigator, 'clipboard', {
        value: { writeText: vi.fn(async () => { throw new Error('clipboard blocked'); }) },
        configurable: true,
      });
    } else {
      vi.spyOn(window.navigator.clipboard, 'writeText').mockRejectedValue(new Error('clipboard blocked'));
    }

    await preview.openFile('/repo/spec.md', '%1');
    const wrap = window.document.querySelector('.fp-md-wrap');
    expect(wrap).not.toBeNull();

    // 1. <details> with html: false
    const details = wrap.querySelector('details.fp-md-details');
    expect(details).not.toBeNull();
    const summary = details.querySelector('summary');
    expect(summary.textContent.trim()).toBe('展开');
    expect(details.innerHTML).toContain('<strong>粗体</strong>');
    summary.click();
    expect(details.open || details.hasAttribute('open')).toBe(true);

    // 2. Footnotes & jump highlight
    const fnRefLink = wrap.querySelector('.fp-md-fn-ref a[data-fn-target="fp-fn-n1"]');
    expect(fnRefLink).not.toBeNull();
    const fnItem = wrap.querySelector('.fp-md-footnotes #fp-fn-n1');
    expect(fnItem).not.toBeNull();
    expect(fnItem.textContent).toContain('Footnote body');
    fnRefLink.click();
    expect(fnItem.classList.contains('fp-md-jump-highlight')).toBe(true);
    const fnBack = fnItem.querySelector('.fp-md-fn-back');
    expect(fnBack).not.toBeNull();
    fnBack.click();
    expect(fnRefLink.classList.contains('fp-md-jump-highlight')).toBe(true);

    // 3. CJK bold with zero \u200B anywhere in DOM textContent
    const strongs = Array.from(wrap.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongs).toContain('「加粗」');
    expect(wrap.textContent.includes('\u200B')).toBe(false);

    // 4. Collapsible callout
    const callout = wrap.querySelector('.fp-callout.fp-callout-tip');
    expect(callout).not.toBeNull();
    expect(callout.classList.contains('is-collapsible')).toBe(true);
    expect(callout.classList.contains('is-collapsed')).toBe(true);
    const calloutTitle = callout.querySelector('.fp-callout-title');
    expect(calloutTitle.getAttribute('aria-expanded')).toBe('false');
    calloutTitle.click();
    expect(callout.classList.contains('is-collapsed')).toBe(false);
    expect(calloutTitle.getAttribute('aria-expanded')).toBe('true');

    // 5. Code block bars, wrap toggle, copy fallback, and >40-line fold
    const codeBlocks = wrap.querySelectorAll('.fp-md-code-block');
    expect(codeBlocks.length).toBe(2);
    const jsBlock = codeBlocks[0];
    expect(jsBlock.querySelector('.fp-md-code-lang').textContent).toBe('js');
    const btns = Array.from(jsBlock.querySelectorAll('.fp-md-code-btn'));
    const wrapBtn = btns.find((b) => b.textContent.trim() === '换行');
    const copyBtn = btns.find((b) => b.textContent.includes('复制'));
    wrapBtn.click();
    expect(jsBlock.classList.contains('is-wrapped')).toBe(true);
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
    copyBtn.click();
    await vi.waitFor(() => expect(copyBtn.classList.contains('is-copied')).toBe(true));
    expect(window.document.execCommand).toHaveBeenCalledWith('copy');

    const pyBlock = codeBlocks[1];
    expect(pyBlock.querySelector('.fp-md-code-lang').textContent).toBe('python');
    expect(pyBlock.classList.contains('is-long-collapsed')).toBe(true);
    const foldBtn = pyBlock.querySelector('.fp-md-code-fold-btn');
    expect(foldBtn.textContent).toBe('展开全部 45 行');
    foldBtn.click();
    expect(pyBlock.classList.contains('is-long-collapsed')).toBe(false);
    expect(foldBtn.textContent).toBe('收起代码块');

    // 6. Table wrapper
    expect(wrap.querySelector('.fp-md-table-wrap > table')).not.toBeNull();

    // 7. Frontmatter >= 3 fields collapsible toggle
    const fm = wrap.querySelector('.fp-frontmatter');
    expect(fm).not.toBeNull();
    expect(fm.classList.contains('fp-fm-collapsible')).toBe(true);
    expect(fm.classList.contains('is-collapsed')).toBe(true);
    const fmToggle = fm.querySelector('.fp-fm-toggle');
    expect(fmToggle.getAttribute('aria-expanded')).toBe('false');
    fmToggle.click();
    expect(fm.classList.contains('is-collapsed')).toBe(false);
    expect(fmToggle.getAttribute('aria-expanded')).toBe('true');

    // 8. Task checkbox .is-done & .fp-md-task-stat progress chip
    const taskStat = window.document.querySelector('.fp-md-task-stat');
    expect(taskStat).not.toBeNull();
    expect(taskStat.hidden).toBe(false);
    expect(taskStat.textContent).toBe('✓ 1/2');
    const taskBoxes = wrap.querySelectorAll('.fp-task-checkbox');
    expect(taskBoxes).toHaveLength(2);
    expect(taskBoxes[0].closest('li').classList.contains('is-done')).toBe(true);
    expect(taskBoxes[1].closest('li').classList.contains('is-done')).toBe(false);

    taskBoxes[1].checked = true;
    taskBoxes[1].dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(taskBoxes[1].closest('li').classList.contains('is-done')).toBe(true);
    expect(taskStat.textContent).toBe('✓ 2/2');

    // 9. Raster img lightbox with zoom, white-bg, and Escape close
    const img = wrap.querySelector('img:not(.fp-svg-embed-img)');
    expect(img).not.toBeNull();
    img.click();
    const dialog = window.document.querySelector('.fp-md-img-dialog');
    expect(dialog).not.toBeNull();
    dialog.querySelector('button[data-act="zoom-in"]').click();
    expect(dialog.querySelector('.fp-md-img-stage img').style.transform).toBe('scale(1.25)');
    dialog.querySelector('button[data-act="bg-toggle"]').click();
    expect(dialog.querySelector('.fp-md-img-stage').style.background).toMatch(/#ffffff|rgb\(255,\s*255,\s*255\)/i);
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(window.document.querySelector('.fp-md-img-dialog')).toBeNull();
  });
});

describe('Markdown shell ergonomics: minimap, Mod+F, source toggle, progressive search, and buildStandaloneDoc', () => {
  it('mounts minimap for 2-heading docs (< 4 headings) without requiring the outline bar', async () => {
    const env = setupMarkdownEnv({
      initialContent: '# 标题一\n\n第一段正文。\n\n## 标题二\n\n第二段正文。\n',
      filePath: '/repo/short.md',
    });
    await env.preview.openFile('/repo/short.md', '%1');

    expect(env.window.document.querySelector('.fp-md-outline')).toBeNull();
    const minimap = env.window.document.querySelector('.fp-md-minimap');
    expect(minimap).not.toBeNull();
    expect(minimap.querySelectorAll('.fp-md-minimap-bar')).toHaveLength(2);
    expect(minimap.querySelectorAll('.fp-md-minimap-item')).toHaveLength(2);
  });

  it('opens find bar on Cmd/Ctrl+F, closes on Escape without closing .fp-overlay, toggles source, and strips chrome in buildStandaloneDoc', async () => {
    const mdDoc = [
      '---',
      'title: Shell Test',
      'author: Bob',
      'tag: test',
      '---',
      '',
      '# Alpha',
      '',
      'Here is a needle word and another needle word.',
      '',
      '## Beta',
      '',
      '### Gamma',
      '',
      '## Delta',
      '',
      '```js',
      'const needle = true;',
      '```',
    ].join('\n');

    const env = setupMarkdownEnv({ initialContent: mdDoc, filePath: '/repo/shell.md' });
    const { window, preview } = env;
    await preview.openFile('/repo/shell.md', '%1');

    const overlay = window.document.querySelector('.fp-overlay');
    expect(overlay).not.toBeNull();

    // Open find bar via Ctrl+F
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }));
    const findBar = window.document.querySelector('.fp-md-find-bar');
    expect(findBar).not.toBeNull();
    expect(findBar.hidden).toBe(false);

    const findInput = findBar.querySelector('.fp-md-find-input');
    findInput.value = 'needle';
    findInput.dispatchEvent(new window.Event('input', { bubbles: true }));

    const marks = window.document.querySelectorAll('.fp-md-wrap mark.fp-md-find-hit');
    expect(marks.length).toBe(3);
    expect(findBar.querySelector('.fp-md-find-count').textContent).toBe('1/3');

    // Escape closes find bar WITHOUT closing .fp-overlay
    findInput.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    }));
    expect(findBar.hidden).toBe(true);
    expect(window.document.querySelector('.fp-overlay')).not.toBeNull();
    expect(window.document.querySelectorAll('.fp-md-wrap mark.fp-md-find-hit')).toHaveLength(0);

    // Toggle source view
    const shell = window.document.querySelector('.fp-md-shell');
    const wrap = window.document.querySelector('.fp-md-wrap');
    expect(typeof shell.__fpToggleMdSource).toBe('function');
    expect(shell.__fpToggleMdSource()).toBe(true);
    const sourceView = window.document.querySelector('.fp-md-source-view');
    expect(sourceView.hidden).toBe(false);
    expect(wrap.hidden).toBe(true);
    expect(sourceView.querySelector('code').textContent).toBe(mdDoc);
    expect(shell.__fpToggleMdSource()).toBe(false);
    expect(sourceView.hidden).toBe(true);
    expect(wrap.hidden).toBe(false);

    // Re-open find bar with matches active, and inject ephemeral chrome inside wrap to verify buildStandaloneDoc strips all of them
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'f',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }));
    findInput.value = 'needle';
    findInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(window.document.querySelectorAll('.fp-md-wrap mark.fp-md-find-hit').length).toBe(3);

    const standalone = await preview._test.buildStandaloneDoc();
    expect(standalone).not.toBeNull();
    const exportedDom = new JSDOM(standalone.html);
    const expDoc = exportedDom.window.document;
    for (const sel of [
      '.fp-md-code-bar',
      '.fp-md-find-bar',
      '.fp-md-minimap',
      '.fp-md-float-capsule',
      '.fp-md-review-rail',
      '.fp-fm-toggle',
      'mark.fp-md-find-hit',
    ]) {
      expect(expDoc.querySelector(sel)).toBeNull();
    }
    expect(expDoc.querySelector('.fp-md-wrap').textContent).toContain('Here is a needle word');
    exportedDom.window.close();
  });

  it('hydrates pending sections progressively when searching a large >24KB Markdown doc', async () => {
    const filler = ('Lorem ipsum dolor sit amet, consectetur adipiscing elit. ').repeat(60);
    const sections = [];
    for (let i = 0; i < 9; i++) {
      sections.push(`## Section ${i + 1}\n\n${filler}\n`);
    }
    sections.push('## Final Section\n\nContains UNIQUE_PROGRESSIVE_NEEDLE inside final section.\n');
    const largeDoc = '# Large Doc\n\n' + sections.join('\n');
    expect(largeDoc.length).toBeGreaterThan(24 * 1024);

    const env = setupMarkdownEnv({ initialContent: largeDoc, filePath: '/repo/large.md' });
    const { window, preview } = env;
    await preview.openFile('/repo/large.md', '%1');

    const pendingBefore = window.document.querySelectorAll('.fp-md-section.is-pending').length;
    expect(pendingBefore).toBeGreaterThan(0);
    expect(window.document.querySelector('.fp-md-wrap').textContent).not.toContain('UNIQUE_PROGRESSIVE_NEEDLE');

    window.document.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }));
    const findInput = window.document.querySelector('.fp-md-find-input');
    findInput.value = 'UNIQUE_PROGRESSIVE_NEEDLE';
    findInput.dispatchEvent(new window.Event('input', { bubbles: true }));

    expect(window.document.querySelectorAll('.fp-md-section.is-pending')).toHaveLength(0);
    expect(window.document.querySelector('.fp-md-find-count').textContent).toBe('1/1');
    const hit = window.document.querySelector('mark.fp-md-find-hit');
    expect(hit).not.toBeNull();
    expect(hit.textContent).toBe('UNIQUE_PROGRESSIVE_NEEDLE');
  });
});

describe('Markdown selection quote capsule, adaptive Review Rail, and refresh deferral', () => {
  it('supports Quote to Agent, Add Note popover, adaptive Review Rail, and clear/send actions', async () => {
    const env = setupMarkdownEnv({
      initialContent: [
        '# Review Doc',
        '',
        'First paragraph with selectable prose content.',
        '',
        '## Section Two',
        '',
        'Second paragraph line.',
        '',
        '## Section Three',
        '',
        'Third paragraph line.',
        '',
        '## Section Four',
        '',
        'Fourth paragraph line.',
      ].join('\n'),
      filePath: '/repo/review.md',
    });
    const { window, preview, reviewNotes } = env;
    await preview.openFile('/repo/review.md', '%7');

    const wrap = window.document.querySelector('.fp-md-wrap');
    const rail = window.document.querySelector('.fp-md-review-rail');
    expect(rail).not.toBeNull();
    expect(rail.hidden).toBe(true);

    // Select prose text and trigger capsule
    const firstP = wrap.querySelector('p');
    selectTextInNode(window, firstP, 0, 20);
    wrap.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));

    const capsule = window.document.querySelector('.fp-md-float-capsule');
    expect(capsule).not.toBeNull();
    expect(capsule.hidden).toBe(false);

    // Quote to Agent (no Enter)
    const quoteBtn = Array.from(capsule.querySelectorAll('button')).find((b) => b.textContent === '引用到 Agent');
    expect(quoteBtn).not.toBeNull();
    quoteBtn.click();
    expect(reviewNotes.injectToTerminal).toHaveBeenCalledTimes(1);
    const [quotedItems, quoteOpts] = reviewNotes.injectToTerminal.mock.calls[0];
    expect(quotedItems[0]).toMatchObject({
      path: '/repo/review.md',
      comment: '',
    });
    expect(quotedItems[0].excerpt).toContain('First paragraph');
    expect(quoteOpts).toEqual({ paneId: '%7' });

    // Re-select and open Add Note popover
    selectTextInNode(window, firstP, 6, 25);
    wrap.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
    const noteBtn = Array.from(window.document.querySelectorAll('.fp-md-float-capsule button')).find((b) => b.textContent === '加批注');
    noteBtn.click();

    const popover = window.document.querySelector('.fp-md-note-popover');
    expect(popover).not.toBeNull();
    expect(popover.getAttribute('data-fp-hold-refresh')).toBe('1');

    const ta = popover.querySelector('textarea');
    ta.value = 'Please clarify this sentence';
    const addBtn = Array.from(popover.querySelectorAll('button')).find((b) => b.textContent === '加入批注栏');
    addBtn.click();

    expect(reviewNotes.addNote).toHaveBeenCalledTimes(1);
    expect(rail.hidden).toBe(false);
    expect(rail.querySelectorAll('.fp-md-review-card')).toHaveLength(1);
    expect(rail.textContent).toContain('Please clarify this sentence');

    // Send all to Agent
    const sendAllBtn = Array.from(rail.querySelectorAll('button')).find((b) => b.textContent === '发送到 Agent');
    sendAllBtn.click();
    expect(reviewNotes.injectToTerminal).toHaveBeenCalledTimes(2);

    // Clear rail
    const clearBtn = Array.from(rail.querySelectorAll('button')).find((b) => b.textContent === '清空');
    clearBtn.click();
    expect(reviewNotes.clearNotes).toHaveBeenCalledWith('md:/repo/review.md');
    expect(rail.hidden).toBe(true);
  });

  it('defers refresh while selection/popover is active (<3000ms) and resumes after clear or >=3000ms', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T10:00:00Z'));

    const env = setupMarkdownEnv({
      initialContent: '# Defer Doc\n\nSelectable text for deferral check.\n',
      filePath: '/repo/defer.md',
    });
    const { window, preview } = env;
    vi.spyOn(window.Date, 'now').mockImplementation(() => Date.now());
    await preview.openFile('/repo/defer.md', '%1');

    const body = window.document.querySelector('.fp-body');
    const p = body.querySelector('.fp-md-wrap p');
    const retry = vi.fn();

    // Active selection < 3000ms -> defers & schedules retry
    selectTextInNode(window, p, 0, 15);
    expect(window.AnymuxMarkdownReview.shouldDeferRefresh(body, retry)).toBe(true);
    vi.advanceTimersByTime(350);
    expect(retry).toHaveBeenCalledTimes(1);

    // Clearing selection -> immediately stops deferring
    window.getSelection().removeAllRanges();
    expect(window.AnymuxMarkdownReview.shouldDeferRefresh(body, retry)).toBe(false);

    // Holding selection for >= 3000ms -> stops deferring at timeout
    selectTextInNode(window, p, 0, 15);
    expect(window.AnymuxMarkdownReview.shouldDeferRefresh(body, retry)).toBe(true);
    vi.advanceTimersByTime(3000);
    expect(window.AnymuxMarkdownReview.shouldDeferRefresh(body, retry)).toBe(false);
  });
});

describe('Headless Tiptap editor (AnymuxMarkdown.openEditor)', () => {
  function makeEditorUi(window, sentRequests) {
    return {
      el: (tag, cls, text) => {
        const node = window.document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
      },
      button: (label, onClick, opts = {}) => {
        const b = window.document.createElement('button');
        b.type = 'button';
        b.className = 'blk-btn ' + (opts.className || '');
        b.textContent = label;
        if (onClick) b.addEventListener('click', onClick);
        return b;
      },
      spinnerLine: (label) => {
        const d = window.document.createElement('div');
        d.textContent = label || '';
        return d;
      },
      toast: vi.fn(),
      errorText: (err) => (err && err.message) || String(err),
      confirmAction: vi.fn(async () => true),
      busy: () => () => {},
      loadScript: (src) => new Promise((resolveScript, rejectScript) => {
        const s = window.document.createElement('script');
        s.src = src;
        s.onload = () => resolveScript();
        s.onerror = () => rejectScript(new Error('Failed: ' + src));
        window.document.head.appendChild(s);
      }),
      client: () => ({
        get: vi.fn(async () => ({ files: [] })),
        send: vi.fn(async (method, url, payload) => {
          sentRequests.push({ method, url, payload });
          return { mtimeMs: 1700000002000, size: Buffer.byteLength(payload.content, 'utf8') };
        }),
      }),
    };
  }

  it('opens Visual mode with frontmatter capsule, inserts table row via ghost +行, and saves PUT /api/files/content cleanly', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const initialDoc = [
      '---',
      'title: 编辑文档',
      'owner: alice',
      '---',
      '',
      '# 概览',
      '',
      '| 名称 | 状态 |',
      '| --- | --- |',
      '| 任务A | 进行中 |',
      '',
      '原始段落保留不变。',
      '',
    ].join('\n');

    const env = setupMarkdownEnv({ initialContent: initialDoc, filePath: '/repo/edit.md', preloadEditorCore: false });
    const { window } = env;
    const host = window.document.createElement('div');
    window.document.body.appendChild(host);

    const sent = [];
    const ui = makeEditorUi(window, sent);
    const refresh = vi.fn();

    const handle = window.AnymuxMarkdown.openEditor(host, {
      absPath: '/repo/edit.md',
      filename: 'edit.md',
      mtimeMs: 1700000001000,
      size: Buffer.byteLength(initialDoc, 'utf8'),
      rawContent: initialDoc,
    }, refresh, { ui });

    await vi.waitFor(() => expect(host.querySelector('.ProseMirror')).not.toBeNull());
    expect(handle.getMode()).toBe('visual');

    // Frontmatter capsule is preserved & visible
    const fmCapsule = host.querySelector('.fp-md-editor-fm');
    expect(fmCapsule).not.toBeNull();
    expect(fmCapsule.hidden).toBe(false);
    expect(fmCapsule.textContent).toContain('title: 编辑文档');

    // Move cursor into table cell -> table ghost handles appear -> click +行
    const pm = host.querySelector('.ProseMirror');
    const td = pm.querySelector('td');
    expect(td).not.toBeNull();
    pm.focus();
    selectTextInNode(window, td.querySelector('p'), 0, 0);
    window.document.dispatchEvent(new window.Event('selectionchange'));

    const ghostLayer = host.querySelector('.fp-md-table-ghost-layer');
    expect(ghostLayer.hidden).toBe(false);
    expect(pm.querySelectorAll('tr')).toHaveLength(2);

    const addRowBtn = Array.from(ghostLayer.querySelectorAll('button')).find((b) => b.textContent === '+行');
    expect(addRowBtn).not.toBeNull();
    addRowBtn.click();
    expect(pm.querySelectorAll('tr')).toHaveLength(3);

    // Save triggers PUT /api/files/content combining preserved frontmatter + reconciled body
    const saveBtn = Array.from(host.querySelectorAll('.fp-md-editor-actions button')).find((b) => b.textContent === '保存');
    saveBtn.click();
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0].method).toBe('PUT');
    expect(sent[0].url).toBe('/api/files/content');
    expect(sent[0].payload.path).toBe('/repo/edit.md');
    expect(sent[0].payload.content.startsWith('---\ntitle: 编辑文档\nowner: alice\n---\n')).toBe(true);
    expect(sent[0].payload.content).toContain('原始段落保留不变。');
    expect((sent[0].payload.content.match(/\|[^\n]+\|/g) || []).length).toBeGreaterThanOrEqual(4);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('automatically degrades to Source mode with reason banner for raw JSX and >600KB docs', async () => {
    const env = setupMarkdownEnv({ preloadEditorCore: true });
    const { window } = env;

    // 1. Raw JSX
    const hostJsx = window.document.createElement('div');
    window.document.body.appendChild(hostJsx);
    const jsxDoc = '# JSX\n\n<CustomCard title="demo" />\n';
    const handleJsx = window.AnymuxMarkdown.openEditor(hostJsx, {
      absPath: '/repo/jsx.md',
      filename: 'jsx.md',
      mtimeMs: 1,
      size: jsxDoc.length,
      rawContent: jsxDoc,
    }, vi.fn(), { ui: makeEditorUi(window, []) });

    expect(handleJsx.getMode()).toBe('source');
    expect(hostJsx.querySelector('.fp-md-source-area').value).toBe(jsxDoc);
    const jsxReason = hostJsx.querySelector('.fp-md-editor-reason');
    expect(jsxReason.hidden).toBe(false);
    expect(jsxReason.textContent).toContain('HTML/JSX');

    // 2. > 614400 bytes
    const hostBig = window.document.createElement('div');
    window.document.body.appendChild(hostBig);
    const bigDoc = '# Big\n\n' + 'a'.repeat(615000);
    const handleBig = window.AnymuxMarkdown.openEditor(hostBig, {
      absPath: '/repo/big.md',
      filename: 'big.md',
      mtimeMs: 1,
      size: bigDoc.length,
      rawContent: bigDoc,
    }, vi.fn(), { ui: makeEditorUi(window, []) });

    expect(handleBig.getMode()).toBe('source');
    expect(hostBig.querySelector('.fp-md-source-area').value).toBe(bigDoc);
    const bigReason = hostBig.querySelector('.fp-md-editor-reason');
    expect(bigReason.hidden).toBe(false);
    expect(bigReason.textContent).toContain('600KB');
  });
});
