import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const reconcilerSrc = readFileSync(resolve('plugins/markdown/client/js/markdown-reconciler.js'), 'utf8');
const enhanceSrc = readFileSync(resolve('plugins/markdown/client/js/markdown-enhance.js'), 'utf8');
const reviewSrc = readFileSync(resolve('plugins/markdown/client/js/markdown-review.js'), 'utf8');
const editorSrc = readFileSync(resolve('plugins/markdown/client/js/markdown-editor.js'), 'utf8');
const editorialCss = readFileSync(resolve('plugins/markdown/client/css/markdown-editorial.css'), 'utf8');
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
    expect(dialog.getAttribute('style')).toBeNull();
    dialog.querySelector('button[data-act="zoom-in"]').click();
    expect(dialog.querySelector('.fp-md-img-stage img').style.transform).toBe('scale(1.25)');
    const bgToggle = dialog.querySelector('button[data-act="bg-toggle"]');
    expect(bgToggle.getAttribute('aria-pressed')).toBe('false');
    bgToggle.click();
    expect(dialog.querySelector('.fp-md-img-stage').classList.contains('is-light-bg')).toBe(true);
    expect(bgToggle.getAttribute('aria-pressed')).toBe('true');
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
    const shell = env.window.document.querySelector('.fp-md-shell');
    expect(shell.classList.contains('has-md-minimap')).toBe(true);
    const minimap = env.window.document.querySelector('.fp-md-minimap');
    expect(minimap).not.toBeNull();
    expect(minimap.querySelectorAll('.fp-md-minimap-bar')).toHaveLength(2);
    expect(minimap.querySelectorAll('.fp-md-minimap-item')).toHaveLength(2);
    expect(minimap.querySelector('.fp-md-minimap-bar').getAttribute('data-level')).toBe('1');
    expect(minimap.querySelectorAll('.fp-md-minimap-bar')[1].getAttribute('data-level')).toBe('2');
    expect(minimap.querySelector('.fp-md-minimap-bar').getAttribute('aria-label')).toBe('标题一');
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

    await vi.waitFor(() => {
      expect(window.document.querySelectorAll('.fp-md-wrap mark.fp-md-find-hit').length).toBe(3);
    });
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
    await vi.waitFor(() => {
      expect(window.document.querySelectorAll('.fp-md-wrap mark.fp-md-find-hit').length).toBe(3);
    });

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

    await vi.waitFor(() => {
      expect(window.document.querySelector('.fp-md-find-count').textContent).toBe('1/1');
    });
    expect(window.document.querySelectorAll('.fp-md-section.is-pending')).toHaveLength(0);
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

describe('Wave 4A UI/UX cohesion, accessibility, and CSS contract regressions', () => {
  it('registers valid SVG path icons in preview actions (Blocks.ui.iconPaths + Lucide fallback)', async () => {
    const env = setupMarkdownEnv({ initialContent: '# Icons\n\nBody\n', filePath: '/repo/icons.md' });
    const { window } = env;
    const registered = [];
    window.Blocks = {
      registerPreviewActions: vi.fn((spec) => registered.push(spec)),
      ui: {
        iconPaths: vi.fn((name) => `<path data-icon="${name}" d="M0 0"/>`),
      },
    };

    const shell = window.document.createElement('div');
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    shell.appendChild(wrap);
    window.document.body.appendChild(shell);

    const dispose = window.AnymuxMarkdown.mountShellEnhancements({ shell, wrap, filePath: '/repo/icons.md', rawContent: '# Icons' });
    expect(registered).toHaveLength(1);
    const itemsWithUi = registered[0].items({}, { body: window.document.body });
    expect(itemsWithUi).toHaveLength(3);
    for (const item of itemsWithUi.filter((i) => i.kind !== 'segmented')) {
      expect(item.icon).toContain('<path');
      expect(item.icon).not.toBe('search');
      expect(item.icon).not.toBe('code');
      expect(item.icon).not.toBe('edit');
    }
    const seg = itemsWithUi.find((i) => i.kind === 'segmented');
    expect(seg?.options?.map((o) => o.label)).toEqual(['自适应', '全宽', '窄栏']);

    // Fallback when Blocks.ui.iconPaths is absent
    delete window.Blocks.ui;
    const itemsFallback = registered[0].items({}, { body: window.document.body });
    for (const item of itemsFallback.filter((i) => i.kind !== 'segmented')) {
      expect(item.icon).toMatch(/<(?:path|circle|rect)\b/);
    }
    dispose();
  });

  it('uses CSS.highlights fp-md-search and fp-md-search-active, updates active range, and clears both on Escape', async () => {
    const env = setupMarkdownEnv({
      initialContent: '# Find\n\nAlpha token and second token here.\n',
      filePath: '/repo/find.md',
    });
    const { window, preview } = env;

    const highlightMap = new Map();
    window.CSS = { highlights: highlightMap, escape: (s) => s };
    window.Highlight = class MockHighlight {
      constructor() { this.ranges = []; }
      add(r) { this.ranges.push(r); }
    };

    await preview.openFile('/repo/find.md', '%1');
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
    const input = window.document.querySelector('.fp-md-find-input');
    input.value = 'token';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      expect(highlightMap.has('fp-md-search')).toBe(true);
    });
    expect(highlightMap.get('fp-md-search').ranges).toHaveLength(2);
    expect(highlightMap.has('fp-md-search-active')).toBe(true);
    expect(highlightMap.get('fp-md-search-active').ranges).toHaveLength(1);
    const firstActive = highlightMap.get('fp-md-search-active').ranges[0];

    // Step to second match
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(window.document.querySelector('.fp-md-find-count').textContent).toBe('2/2');
    expect(highlightMap.get('fp-md-search-active').ranges[0]).not.toBe(firstActive);

    // Escape clears both highlights
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(highlightMap.has('fp-md-search')).toBe(false);
    expect(highlightMap.has('fp-md-search-active')).toBe(false);
  });

  it('supports opts.getFile on double-click edit and gracefully falls back without throwing', () => {
    const env = setupMarkdownEnv({ initialContent: '# Dbl\n\nEditable prose.\n', filePath: '/repo/dbl.md' });
    const { window } = env;
    const host = window.document.createElement('div');
    const shell = window.document.createElement('div');
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    const p = window.document.createElement('p');
    p.textContent = 'Editable prose.';
    wrap.appendChild(p);
    shell.appendChild(wrap);
    host.appendChild(shell);
    window.document.body.appendChild(host);

    const openSpy = vi.spyOn(window.AnymuxMarkdown, 'openEditor').mockImplementation(() => null);
    let liveFile = { absPath: '/repo/dbl.md', filename: 'dbl.md', rawContent: '# Dbl\n\nEditable prose.\n' };
    const dispose = window.AnymuxMarkdown.mountShellEnhancements({
      shell,
      wrap,
      body: host,
      filePath: '/repo/dbl.md',
      rawContent: '# Dbl\n\nEditable prose.\n',
      getFile: () => liveFile,
      refresh: vi.fn(),
    });

    p.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy.mock.calls[0][1]).toEqual(liveFile);

    // Null file gracefully no-ops without throwing
    liveFile = null;
    expect(() => p.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }))).not.toThrow();
    expect(openSpy).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('makes Review Rail cards keyboard-accessible with tabindex, role="button", and Enter/Space jump', async () => {
    const env = setupMarkdownEnv({
      initialContent: '# Keyboard Rail\n\nFirst reviewable paragraph.\n',
      filePath: '/repo/kb-rail.md',
    });
    const { window, preview } = env;
    await preview.openFile('/repo/kb-rail.md', '%3');

    const wrap = window.document.querySelector('.fp-md-wrap');
    const p = wrap.querySelector('p');
    selectTextInNode(window, p, 0, 12);
    wrap.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
    Array.from(window.document.querySelectorAll('.fp-md-float-capsule button')).find((b) => b.textContent === '加批注').click();
    const popover = window.document.querySelector('.fp-md-note-popover');
    popover.querySelector('textarea').value = 'Keyboard accessible note';
    Array.from(popover.querySelectorAll('button')).find((b) => b.textContent === '加入批注栏').click();

    const card = window.document.querySelector('.fp-md-review-card');
    expect(card).not.toBeNull();
    expect(card.getAttribute('tabindex')).toBe('0');
    expect(card.getAttribute('role')).toBe('button');

    card.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(wrap.querySelector('.fp-md-jump-highlight')).not.toBeNull();

    // Clear highlight and verify Space key also jumps
    wrap.querySelectorAll('.fp-md-jump-highlight').forEach((el) => el.classList.remove('fp-md-jump-highlight'));
    card.dispatchEvent(new window.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(wrap.querySelector('.fp-md-jump-highlight')).not.toBeNull();
  });

  it('streams editor copy cleanly, provides condensed frontmatter source action, and exposes ARIA state', async () => {
    const initialDoc = '---\ntitle: 测试\n---\n\n# 标题\n\n正文。\n';
    const env = setupMarkdownEnv({ initialContent: initialDoc, filePath: '/repo/clean.md', preloadEditorCore: true });
    const { window } = env;
    const host = window.document.createElement('div');
    window.document.body.appendChild(host);

    const ui = {
      el: (tag, cls, text) => {
        const n = window.document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
      },
      button: (label, onClick, opts = {}) => {
        const b = window.document.createElement('button');
        b.type = 'button';
        b.className = 'blk-btn ' + (opts.className || '');
        b.textContent = label;
        if (onClick) b.addEventListener('click', onClick);
        return b;
      },
      spinnerLine: () => window.document.createElement('div'),
      toast: vi.fn(),
      errorText: (e) => String(e),
      confirmAction: vi.fn(async () => true),
      busy: () => () => {},
      loadScript: () => Promise.resolve(),
      client: () => ({ get: vi.fn(async () => ({ files: [] })), send: vi.fn(async () => ({ mtimeMs: 2, size: 10 })) }),
    };

    const handle = window.AnymuxMarkdown.openEditor(host, {
      absPath: '/repo/clean.md',
      filename: 'clean.md',
      mtimeMs: 1,
      size: initialDoc.length,
      rawContent: initialDoc,
    }, vi.fn(), { ui });

    expect(host.querySelector('.fp-md-editor-dirty')).toBeNull();
    const status = host.querySelector('.fp-md-editor-status');
    expect(status.textContent).toBe('已保存');
    expect(host.textContent).not.toContain('无损回写');
    expect(host.textContent).not.toContain('无损补丁');

    const visualBtn = host.querySelector('.fp-md-editor-seg-btn[data-mode="visual"]');
    const sourceBtn = host.querySelector('.fp-md-editor-seg-btn[data-mode="source"]');
    expect(visualBtn.getAttribute('aria-pressed')).toBe('true');
    expect(sourceBtn.getAttribute('aria-pressed')).toBe('false');

    const slashMenu = host.querySelector('.fp-md-slash-menu');
    const doclinkMenu = host.querySelector('.fp-md-doclink-menu');
    expect(slashMenu.getAttribute('role')).toBe('listbox');
    expect(doclinkMenu.getAttribute('role')).toBe('listbox');

    // Condensed frontmatter capsule with '文档属性' + '源码编辑' action
    const fmLabel = host.querySelector('.fp-md-editor-fm-label');
    const fmAction = host.querySelector('.fp-md-editor-fm-action');
    expect(fmLabel.textContent).toBe('文档属性');
    expect(fmAction.textContent).toBe('源码编辑');

    fmAction.click();
    expect(handle.getMode()).toBe('source');
    expect(visualBtn.getAttribute('aria-pressed')).toBe('false');
    expect(sourceBtn.getAttribute('aria-pressed')).toBe('true');

    // Editing source transitions status to '未保存'
    const ta = host.querySelector('.fp-md-source-area');
    ta.value += '\n更新内容\n';
    ta.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(status.textContent).toBe('未保存');
    expect(status.classList.contains('is-dirty')).toBe(true);
    handle.destroy();
  });

  it('enforces markdown-editorial.css token, container, z-index, callout, and mobile contracts', () => {
    // Adaptive fluid measure & scale pref wiring
    expect(editorialCss).toContain('--md-measure: var(--fp-md-measure, 100%)');
    expect(editorialCss).toContain('--md-measure: var(--fp-md-measure, 1120px)');
    expect(editorialCss).toContain('--md-scale: var(--fp-md-scale, 1)');
    expect(editorialCss).toContain('--md-font-size: calc(14.5px * var(--md-scale))');

    // Container query moved onto .fp-md-shell
    expect(editorialCss).toMatch(/\.fp-md-shell\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*fp-md;/s);
    expect(editorialCss).not.toMatch(/\.fp-md-wrap\s*\{[^}]*container-name:\s*fp-md;/s);

    // Minimap aligned to [data-level] with UA button reset
    expect(editorialCss).toContain('.fp-md-minimap-bar[data-level="1"]');
    expect(editorialCss).toContain('.fp-md-minimap-item[data-level="1"]');
    expect(editorialCss).toMatch(/\.fp-md-minimap-bar\s*\{[^}]*border:\s*0;[^}]*padding:\s*0;[^}]*background:\s*transparent;/s);

    // Code wrap selector & active button style
    expect(editorialCss).toContain('.fp-md-code-block.is-wrapped > pre');
    expect(editorialCss).toContain('.fp-md-code-block.is-wrapped > pre code');
    expect(editorialCss).toContain('.fp-md-code-btn.is-active');

    // Z-index unification + <dialog> resets
    expect(editorialCss).toContain('z-index: var(--z-fp-popover, 12700)');
    expect(editorialCss).toContain('z-index: var(--z-fp-lightbox, 12800)');
    expect(editorialCss).toMatch(/\.fp-md-img-dialog\s*\{[^}]*max-width:\s*none;[^}]*max-height:\s*none;/s);

    // Light & glass scoping + dock outline file chip hidden + mobile 16px/44px
    expect(editorialCss).toContain('--workspace-line-strong');
    expect(editorialCss).toContain('html[data-backdrop-active] .fp-md-float-capsule');
    expect(editorialCss).toContain('.fp-overlay.fp-side .fp-md-outline-file');
    expect(editorialCss).toMatch(/@media\s*\(max-width:\s*767px\)[\s\S]*font-size:\s*16px[\s\S]*min-height:\s*44px/);
  });
});

describe('Wave 7F-1 Markdown runtime performance & listener hygiene', () => {
  it('RAF-throttles syncMinimapActive on scroll and cancels pending RAF on dispose', () => {
    const env = setupMarkdownEnv({ initialContent: '# A\n\n## B\n\n## C\n', filePath: '/repo/minimap-raf.md' });
    const { window } = env;

    const rafQueue = new Map();
    let rafSeq = 0;
    window.requestAnimationFrame = vi.fn((cb) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    });
    window.cancelAnimationFrame = vi.fn((id) => {
      rafQueue.delete(id);
    });

    const shell = window.document.createElement('div');
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    const headings = [0, 220, 520].map((top, idx) => {
      const h = window.document.createElement('h2');
      h.id = 'sec-' + idx;
      h.textContent = 'Section ' + (idx + 1);
      Object.defineProperty(h, 'offsetTop', { value: top, configurable: true });
      wrap.appendChild(h);
      return h;
    });
    shell.appendChild(wrap);
    window.document.body.appendChild(shell);

    const getElementSpies = headings.map((h) => vi.fn(() => h));
    const outlineItems = headings.map((h, idx) => ({
      title: h.textContent,
      level: 2,
      id: h.id,
      getElement: getElementSpies[idx],
    }));

    const dispose = window.AnymuxMarkdown.mountShellEnhancements({
      shell,
      wrap,
      outlineItems,
      filePath: '/repo/minimap-raf.md',
    });

    // Initial synchronous sync sets item 0 active
    const bars = shell.querySelectorAll('.fp-md-minimap-bar');
    expect(bars[0].classList.contains('is-active')).toBe(true);
    expect(bars[0].getAttribute('aria-current')).toBe('location');
    getElementSpies.forEach((spy) => spy.mockClear());
    window.requestAnimationFrame.mockClear();
    rafQueue.clear();

    // 5 raw scroll events in a single frame coalesce to 1 RAF callback
    wrap.scrollTop = 240;
    for (let i = 0; i < 5; i++) {
      wrap.dispatchEvent(new window.Event('scroll'));
    }
    expect(window.requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(getElementSpies[0]).not.toHaveBeenCalled();

    // Flushing the single RAF updates active bar to index 1
    const [firstId, firstCb] = Array.from(rafQueue.entries())[0];
    rafQueue.delete(firstId);
    firstCb(16);
    expect(getElementSpies[0]).toHaveBeenCalledTimes(1);
    expect(bars[0].classList.contains('is-active')).toBe(false);
    expect(bars[0].hasAttribute('aria-current')).toBe(false);
    expect(bars[1].classList.contains('is-active')).toBe(true);
    expect(bars[1].getAttribute('aria-current')).toBe('location');

    // Pending RAF is cancelled cleanly on dispose
    wrap.scrollTop = 540;
    wrap.dispatchEvent(new window.Event('scroll'));
    expect(window.requestAnimationFrame).toHaveBeenCalledTimes(2);
    const pendingId = Array.from(rafQueue.keys())[0];
    dispose();
    expect(window.cancelAnimationFrame).toHaveBeenCalledWith(pendingId);
    expect(rafQueue.size).toBe(0);
  });

  it('tracks active minimap heading across content-visibility: auto sections when scrolling to bottom and back up', () => {
    const env = setupMarkdownEnv({ initialContent: '', filePath: '/repo/progressive-minimap.md' });
    const { window } = env;

    const rafQueue = [];
    window.requestAnimationFrame = vi.fn((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    window.cancelAnimationFrame = vi.fn();
    const flushRaf = () => {
      while (rafQueue.length) {
        const cb = rafQueue.shift();
        cb(16);
      }
    };

    const shell = window.document.createElement('div');
    shell.className = 'fp-md-shell';
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    wrap.style.overflowY = 'auto';
    Object.defineProperty(wrap, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(wrap, 'scrollHeight', { value: 4000, configurable: true });
    wrap.scrollTop = 0;
    wrap.getBoundingClientRect = () => ({ top: 100, bottom: 700, height: 600, width: 800, left: 0, right: 800 });

    const sectionSpecs = [
      { top: 0, height: 900, pending: false, headings: [{ title: 'Intro', docTop: 20 }, { title: 'Scope', docTop: 320 }] },
      { top: 900, height: 1000, pending: false, headings: [{ title: 'Section 1', docTop: 920 }, { title: 'Detail 1.1', docTop: 1250 }] },
      { top: 1900, height: 1100, pending: true, headings: [{ title: 'Section 2', docTop: 1920 }] },
      { top: 3000, height: 1000, pending: true, headings: [{ title: 'Section 5', docTop: 3020 }] },
    ];

    const sectionEls = [];
    const outlineItems = [];

    sectionSpecs.forEach((spec, sIdx) => {
      const sec = window.document.createElement('section');
      sec.className = spec.pending ? 'fp-md-section is-pending' : 'fp-md-section';
      sec.setAttribute('data-fp-section-index', String(sIdx));
      Object.defineProperty(sec, 'offsetTop', { value: spec.top, configurable: true });
      Object.defineProperty(sec, 'offsetParent', { value: wrap, configurable: true });
      sec.getBoundingClientRect = () => {
        const top = 100 + spec.top - wrap.scrollTop;
        return { top, bottom: top + spec.height, height: spec.height, width: 740, left: 0, right: 740 };
      };
      wrap.appendChild(sec);
      sectionEls.push(sec);

      spec.headings.forEach((hSpec, hIdx) => {
        const h = window.document.createElement('h2');
        h.id = 'sec-' + sIdx + '-' + hIdx;
        h.textContent = hSpec.title;
        // Simulate content-visibility: auto (contain: layout) making <section> the offsetParent
        Object.defineProperty(h, 'offsetParent', { value: sec, configurable: true });
        Object.defineProperty(h, 'offsetTop', { value: hSpec.docTop - spec.top, configurable: true });
        h.getBoundingClientRect = () => {
          const top = 100 + hSpec.docTop - wrap.scrollTop;
          return { top, bottom: top + 30, height: 30, width: 740, left: 0, right: 740 };
        };
        sec.appendChild(h);

        outlineItems.push({
          title: hSpec.title,
          level: 2,
          id: h.id,
          sectionIndex: sIdx,
          getElement: () => (sec.classList.contains('is-pending') ? sec : h),
        });
      });
    });

    shell.appendChild(wrap);
    window.document.body.appendChild(shell);

    const dispose = window.AnymuxMarkdown.mountShellEnhancements({
      shell,
      wrap,
      outlineItems,
      filePath: '/repo/progressive-minimap.md',
    });

    const activeBarIndex = () => [...shell.querySelectorAll('.fp-md-minimap-bar')].findIndex((b) => b.classList.contains('is-active'));
    const activeFlyIndex = () => [...shell.querySelectorAll('.fp-md-minimap-item')].findIndex((b) => b.classList.contains('is-active'));

    // Initial state at top: bar 0 active (not bar 2 whose h.offsetTop is also 20)
    expect(activeBarIndex()).toBe(0);
    expect(activeFlyIndex()).toBe(0);

    // Scroll to bottom and hydrate trailing sections (like IntersectionObserver mounting .fp-md-section)
    sectionEls.forEach((sec) => sec.classList.remove('is-pending'));
    wrap.scrollTop = 3400;
    wrap.dispatchEvent(new window.Event('scroll'));
    flushRaf();
    expect(activeBarIndex()).toBe(5);
    expect(activeFlyIndex()).toBe(5);

    // Scroll back up to Section 1 (docTop 920): must NOT stay pinned on bottom bar 5
    wrap.scrollTop = 950;
    wrap.dispatchEvent(new window.Event('scroll'));
    flushRaf();
    expect(activeBarIndex()).toBe(2);
    expect(activeFlyIndex()).toBe(2);

    // Scroll slightly down to Detail 1.1 (docTop 1250)
    wrap.scrollTop = 1260;
    wrap.dispatchEvent(new window.Event('scroll'));
    flushRaf();
    expect(activeBarIndex()).toBe(3);

    // Scroll all the way back to top
    wrap.scrollTop = 0;
    wrap.dispatchEvent(new window.Event('scroll'));
    flushRaf();
    expect(activeBarIndex()).toBe(0);
    expect(activeFlyIndex()).toBe(0);

    dispose();
  });

  it('falls back to offsetParent chain relative to scrollRoot when bounding rects are zero (JSDOM)', () => {
    const env = setupMarkdownEnv({ initialContent: '', filePath: '/repo/offset-chain.md' });
    const { window } = env;

    const rafQueue = [];
    window.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    window.cancelAnimationFrame = () => {};
    const flushRaf = () => {
      while (rafQueue.length) {
        const cb = rafQueue.shift();
        cb(16);
      }
    };

    const shell = window.document.createElement('div');
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    wrap.scrollTop = 0;

    const sectionTops = [0, 600, 1200];
    const outlineItems = sectionTops.map((secTop, idx) => {
      const sec = window.document.createElement('section');
      sec.className = 'fp-md-section';
      Object.defineProperty(sec, 'offsetParent', { value: wrap, configurable: true });
      Object.defineProperty(sec, 'offsetTop', { value: secTop, configurable: true });

      const h = window.document.createElement('h2');
      h.id = 'chain-' + idx;
      h.textContent = 'Chain ' + idx;
      // Each heading reports offsetTop=20 relative to its containing section
      Object.defineProperty(h, 'offsetParent', { value: sec, configurable: true });
      Object.defineProperty(h, 'offsetTop', { value: 20, configurable: true });

      sec.appendChild(h);
      wrap.appendChild(sec);
      return { title: h.textContent, level: 2, id: h.id, getElement: () => h };
    });

    shell.appendChild(wrap);
    window.document.body.appendChild(shell);

    const dispose = window.AnymuxMarkdown.mountShellEnhancements({
      shell,
      wrap,
      outlineItems,
      filePath: '/repo/offset-chain.md',
    });

    const activeIdx = () => [...shell.querySelectorAll('.fp-md-minimap-bar')].findIndex((b) => b.classList.contains('is-active'));
    expect(activeIdx()).toBe(0);

    wrap.scrollTop = 1220;
    wrap.dispatchEvent(new window.Event('scroll'));
    flushRaf();
    expect(activeIdx()).toBe(2);

    wrap.scrollTop = 590;
    wrap.dispatchEvent(new window.Event('scroll'));
    flushRaf();
    expect(activeIdx()).toBe(1);

    wrap.scrollTop = 0;
    wrap.dispatchEvent(new window.Event('scroll'));
    flushRaf();
    expect(activeIdx()).toBe(0);

    dispose();
  });

  it('chains wrap.__fpSyncOutlineActive and restores the original handler on dispose', () => {
    const env = setupMarkdownEnv({ initialContent: '', filePath: '/repo/chain-sync.md' });
    const { window } = env;

    const shell = window.document.createElement('div');
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    wrap.scrollTop = 0;

    const outlineItems = [0, 300, 700].map((top, idx) => {
      const h = window.document.createElement('h2');
      h.id = 'sync-' + idx;
      h.textContent = 'Sync ' + idx;
      Object.defineProperty(h, 'offsetTop', { value: top, configurable: true });
      wrap.appendChild(h);
      return { title: h.textContent, level: 2, id: h.id, getElement: () => h };
    });

    const origSync = vi.fn();
    wrap.__fpSyncOutlineActive = origSync;

    shell.appendChild(wrap);
    window.document.body.appendChild(shell);

    const dispose = window.AnymuxMarkdown.mountShellEnhancements({
      shell,
      wrap,
      outlineItems,
      filePath: '/repo/chain-sync.md',
    });

    expect(wrap.__fpSyncOutlineActive).not.toBe(origSync);
    wrap.scrollTop = 320;
    wrap.__fpSyncOutlineActive();

    expect(origSync).toHaveBeenCalledTimes(1);
    const activeIdx = [...shell.querySelectorAll('.fp-md-minimap-bar')].findIndex((b) => b.classList.contains('is-active'));
    expect(activeIdx).toBe(1);

    dispose();
    expect(wrap.__fpSyncOutlineActive).toBe(origSync);
  });

  it('debounces Mod+F input (~120ms), flushes immediately on Enter, and selectively hydrates matching pending sections', () => {
    vi.useFakeTimers();
    const env = setupMarkdownEnv({ initialContent: '', filePath: '/repo/find-perf.md' });
    const { window } = env;

    const shell = window.document.createElement('div');
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    const sectionTexts = [
      'Alpha intro paragraph with nothing special.',
      'Beta section holding BETA_TARGET keyword.',
      'Gamma section holding GAMMA_TARGET keyword.',
    ];
    const secEls = sectionTexts.map((txt, idx) => {
      const sec = window.document.createElement('section');
      sec.className = 'fp-md-section is-pending';
      sec.setAttribute('data-fp-section-index', String(idx));
      sec.setAttribute('data-fp-raw-text', txt);
      wrap.appendChild(sec);
      return sec;
    });
    shell.appendChild(wrap);
    window.document.body.appendChild(shell);

    const mountSection = vi.fn((idx) => {
      const sec = secEls[idx];
      if (!sec || !sec.classList.contains('is-pending')) return;
      sec.classList.remove('is-pending');
      const p = window.document.createElement('p');
      p.textContent = sectionTexts[idx];
      sec.appendChild(p);
    });

    const dispose = window.AnymuxMarkdown.mountShellEnhancements({
      shell,
      wrap,
      filePath: '/repo/find-perf.md',
      rawContent: sectionTexts.join('\n\n'),
      mountSection,
    });

    window.document.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }));
    const findInput = shell.querySelector('.fp-md-find-input');

    // Rapid typing coalesces into a single debounced runFind after 120ms
    for (const partial of ['B', 'BE', 'BET', 'BETA_TARGET']) {
      findInput.value = partial;
      findInput.dispatchEvent(new window.Event('input', { bubbles: true }));
      vi.advanceTimersByTime(30);
    }
    expect(mountSection).not.toHaveBeenCalled();
    expect(wrap.querySelectorAll('mark.fp-md-find-hit')).toHaveLength(0);

    vi.advanceTimersByTime(100);
    expect(mountSection).toHaveBeenCalledTimes(1);
    expect(mountSection).toHaveBeenCalledWith(1);
    expect(secEls[0].classList.contains('is-pending')).toBe(true);
    expect(secEls[2].classList.contains('is-pending')).toBe(true);
    expect(shell.querySelector('.fp-md-find-count').textContent).toBe('1/1');

    // Enter flushes pending search immediately without waiting 120ms
    findInput.value = 'GAMMA_TARGET';
    findInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(mountSection).toHaveBeenCalledTimes(1);
    findInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(mountSection).toHaveBeenCalledTimes(2);
    expect(mountSection).toHaveBeenLastCalledWith(2);
    expect(secEls[0].classList.contains('is-pending')).toBe(true);
    expect(shell.querySelector('.fp-md-find-count').textContent).toBe('1/1');

    // Escape cancels any pending debounced find so it never fires after close
    findInput.value = 'Alpha';
    findInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    findInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    vi.advanceTimersByTime(300);
    expect(mountSection).toHaveBeenCalledTimes(2);
    expect(secEls[0].classList.contains('is-pending')).toBe(true);

    // Non-matching query when per-section text is absent skips hydrating pending sections via rawContent pre-check
    const wrap2 = window.document.createElement('div');
    wrap2.className = 'fp-md-wrap';
    const shell2 = window.document.createElement('div');
    const pending2 = window.document.createElement('section');
    pending2.className = 'fp-md-section is-pending';
    pending2.setAttribute('data-fp-section-index', '0');
    wrap2.appendChild(pending2);
    shell2.appendChild(wrap2);
    window.document.body.appendChild(shell2);

    const mountSection2 = vi.fn(() => {
      pending2.classList.remove('is-pending');
      const p = window.document.createElement('p');
      p.textContent = 'Hydrated matchable needle';
      pending2.appendChild(p);
    });
    const dispose2 = window.AnymuxMarkdown.mountShellEnhancements({
      shell: shell2,
      wrap: wrap2,
      filePath: '/repo/find-raw-skip.md',
      rawContent: 'Hydrated matchable needle',
      mountSection: mountSection2,
    });
    shell2.__fpOpenMdFind();
    const findInput2 = shell2.querySelector('.fp-md-find-input');
    findInput2.value = 'NONEXISTENT_QUERY';
    findInput2.dispatchEvent(new window.Event('input', { bubbles: true }));
    vi.advanceTimersByTime(150);
    expect(mountSection2).not.toHaveBeenCalled();
    expect(pending2.classList.contains('is-pending')).toBe(true);

    // Matching query hydrates once; subsequent searches do not re-query/re-hydrate
    findInput2.value = 'needle';
    findInput2.dispatchEvent(new window.Event('input', { bubbles: true }));
    vi.advanceTimersByTime(150);
    expect(mountSection2).toHaveBeenCalledTimes(1);
    expect(pending2.classList.contains('is-pending')).toBe(false);
    const qsaSpy = vi.spyOn(wrap2, 'querySelectorAll');
    findInput2.value = 'Hydrated';
    findInput2.dispatchEvent(new window.Event('input', { bubbles: true }));
    vi.advanceTimersByTime(150);
    expect(mountSection2).toHaveBeenCalledTimes(1);
    expect(qsaSpy.mock.calls.some(([sel]) => sel === '.fp-md-section.is-pending')).toBe(false);

    dispose2();
    dispose();
  });

  it('cancels pending code-copy and footnote-highlight timers on shell dispose', async () => {
    vi.useFakeTimers();
    const env = setupMarkdownEnv({ initialContent: '', filePath: '/repo/timers.md' });
    const { window } = env;

    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => {}) },
      configurable: true,
    });

    const shell = window.document.createElement('div');
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    wrap.innerHTML = [
      '<pre><code class="language-js">const ok = true;</code></pre>',
      '<p>Body <sup class="fp-md-fn-ref"><a href="#fp-fn-t1" data-fn-target="fp-fn-t1">[1]</a></sup></p>',
      '<section class="fp-md-footnotes"><ol><li id="fp-fn-t1">Footnote text</li></ol></section>',
    ].join('');
    shell.appendChild(wrap);
    window.document.body.appendChild(shell);

    window.AnymuxMarkdown.enhanceFragment(wrap);
    const dispose = window.AnymuxMarkdown.mountShellEnhancements({
      shell,
      wrap,
      filePath: '/repo/timers.md',
    });

    const scheduledTimers = [];
    const origSetTimeout = window.setTimeout;
    vi.spyOn(window, 'setTimeout').mockImplementation((fn, delay, ...args) => {
      const id = origSetTimeout.call(window, fn, delay, ...args);
      scheduledTimers.push({ id, delay });
      return id;
    });

    const copyBtn = Array.from(wrap.querySelectorAll('.fp-md-code-btn')).find((b) => b.textContent.includes('复制'));
    const fnLink = wrap.querySelector('a[data-fn-target="fp-fn-t1"]');
    const fnTarget = wrap.querySelector('#fp-fn-t1');

    copyBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(copyBtn.classList.contains('is-copied')).toBe(true);

    fnLink.click();
    expect(fnTarget.classList.contains('fp-md-jump-highlight')).toBe(true);

    const copyEntry = scheduledTimers.find((t) => t.delay === 1600);
    const fnEntry = scheduledTimers.find((t) => t.delay === 1800);
    expect(copyEntry).toBeDefined();
    expect(fnEntry).toBeDefined();

    const clearSpy = vi.spyOn(window, 'clearTimeout');
    dispose();
    expect(clearSpy).toHaveBeenCalledWith(copyEntry.id);
    expect(clearSpy).toHaveBeenCalledWith(fnEntry.id);

    // Advancing past both 1600ms and 1800ms must NOT fire the cancelled callbacks
    vi.advanceTimersByTime(3000);
    expect(copyBtn.classList.contains('is-copied')).toBe(true);
    expect(fnTarget.__fpFnHighlightTimer).toBe(fnEntry.id);
  });

  it('observes only direct mount host without subtree:true or ancestor chain, cleans up via host removal or __fpEditorDispose, and RAF-throttles scroll viewport updates', async () => {
    const initialDoc = [
      '# Table Doc',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
    ].join('\n');
    const env = setupMarkdownEnv({ initialContent: initialDoc, filePath: '/repo/editor-perf.md', preloadEditorCore: true });
    const { window } = env;

    const rafQueue = new Map();
    let rafSeq = 0;
    window.requestAnimationFrame = vi.fn((cb) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    });
    window.cancelAnimationFrame = vi.fn((id) => {
      rafQueue.delete(id);
    });

    const ancestor = window.document.createElement('div');
    const host = window.document.createElement('div');
    ancestor.appendChild(host);
    window.document.body.appendChild(ancestor);

    const observeCalls = [];
    const origObserve = window.MutationObserver.prototype.observe;
    vi.spyOn(window.MutationObserver.prototype, 'observe').mockImplementation(function (target, options) {
      observeCalls.push({ target, options });
      return origObserve.call(this, target, options);
    });

    const sent = [];
    const ui = {
      el: (tag, cls, text) => {
        const n = window.document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
      },
      button: (label, onClick, opts = {}) => {
        const b = window.document.createElement('button');
        b.type = 'button';
        b.className = 'blk-btn ' + (opts.className || '');
        b.textContent = label;
        if (onClick) b.addEventListener('click', onClick);
        return b;
      },
      spinnerLine: () => window.document.createElement('div'),
      toast: vi.fn(),
      errorText: (e) => String(e),
      confirmAction: vi.fn(async () => true),
      busy: () => () => {},
      loadScript: () => Promise.resolve(),
      client: () => ({
        get: vi.fn(async () => ({ files: [] })),
        send: vi.fn(async (method, url, payload) => {
          sent.push({ method, url, payload });
          return { mtimeMs: 2, size: 10 };
        }),
      }),
    };

    const handle = window.AnymuxMarkdown.openEditor(host, {
      absPath: '/repo/editor-perf.md',
      filename: 'editor-perf.md',
      mtimeMs: 1,
      size: initialDoc.length,
      rawContent: initialDoc,
    }, vi.fn(), { ui });

    // Unmount observer must ONLY observe the direct mount host with { childList: true } (never subtree:true, ancestor, or document.body)
    const hostCalls = observeCalls.filter((c) => c.target === host);
    const ancestorOrBodyCalls = observeCalls.filter((c) => c.target === ancestor || c.target === window.document.body);
    expect(hostCalls).toHaveLength(1);
    expect(hostCalls[0].options.childList).toBe(true);
    expect(hostCalls[0].options.subtree).not.toBe(true);
    expect(ancestorOrBodyCalls).toHaveLength(0);

    // Move selection into table cell so viewport updates measure table geometry
    const pm = host.querySelector('.ProseMirror');
    const td = pm.querySelector('td');
    const table = pm.querySelector('table');
    pm.focus();
    selectTextInNode(window, td.querySelector('p'), 0, 0);
    window.document.dispatchEvent(new window.Event('selectionchange'));

    const rectSpy = vi.spyOn(table, 'getBoundingClientRect').mockReturnValue({
      left: 20, top: 100, right: 300, bottom: 200, width: 280, height: 100,
    });
    rectSpy.mockClear();
    window.requestAnimationFrame.mockClear();
    rafQueue.clear();

    const scrollHost = host.querySelector('.fp-md-editor-host');
    for (let i = 0; i < 6; i++) {
      scrollHost.dispatchEvent(new window.Event('scroll'));
    }
    expect(window.requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(rectSpy).not.toHaveBeenCalled();

    // Flush the single coalesced RAF
    const [rid, rcb] = Array.from(rafQueue.entries())[0];
    rafQueue.delete(rid);
    rcb(16);
    expect(rectSpy).toHaveBeenCalledTimes(1);

    // Queue another scroll RAF, then detach editor wrap from direct mount host -> unmountObserver auto-destroys & cancels pending RAF
    scrollHost.dispatchEvent(new window.Event('scroll'));
    expect(window.requestAnimationFrame).toHaveBeenCalledTimes(2);
    const pendingRafId = Array.from(rafQueue.keys())[0];

    host.querySelector('.fp-md-editor').remove();
    await Promise.resolve();
    await Promise.resolve();
    expect(window.cancelAnimationFrame).toHaveBeenCalledWith(pendingRafId);

    // Confirm document keydown listener was cleaned up by auto-destroy
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(sent).toHaveLength(0);
    handle.destroy();
  });

  it('skips re-rendering unchanged Mermaid blocks on unrelated edits and serializes multiple Mermaid renders with concurrency 1', async () => {
    vi.useFakeTimers();
    const initialDoc = [
      '# Diagrams',
      '',
      'Intro paragraph.',
      '',
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
      '',
      '```mermaid',
      'graph LR',
      '  C --> D',
      '```',
      '',
    ].join('\n');
    const env = setupMarkdownEnv({ initialContent: initialDoc, filePath: '/repo/mermaid-perf.md', preloadEditorCore: true });
    const { window } = env;

    let activeRenders = 0;
    let maxConcurrency = 0;
    const pendingRenders = [];
    const renderedSources = [];
    window.mermaid = {
      render: vi.fn((id, src) => {
        activeRenders += 1;
        maxConcurrency = Math.max(maxConcurrency, activeRenders);
        renderedSources.push(src);
        return new Promise((resolve) => {
          pendingRenders.push(() => {
            activeRenders -= 1;
            resolve({ svg: `<svg data-id="${id}">${src}</svg>` });
          });
        });
      }),
    };

    const host = window.document.createElement('div');
    window.document.body.appendChild(host);
    const ui = {
      el: (tag, cls, text) => {
        const n = window.document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
      },
      button: (label, onClick, opts = {}) => {
        const b = window.document.createElement('button');
        b.type = 'button';
        b.className = 'blk-btn ' + (opts.className || '');
        b.textContent = label;
        if (onClick) b.addEventListener('click', onClick);
        return b;
      },
      spinnerLine: () => window.document.createElement('div'),
      toast: vi.fn(),
      errorText: String,
      confirmAction: vi.fn(async () => true),
      busy: () => () => {},
      loadScript: () => Promise.resolve(),
      client: () => ({ get: vi.fn(async () => ({ files: [] })), send: vi.fn(async () => ({ mtimeMs: 2, size: 10 })) }),
    };

    const handle = window.AnymuxMarkdown.openEditor(host, {
      absPath: '/repo/mermaid-perf.md',
      filename: 'mermaid-perf.md',
      mtimeMs: 1,
      size: initialDoc.length,
      rawContent: initialDoc,
    }, vi.fn(), { ui });

    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };

    // Initial render pass must run concurrency-1: only 1 render starts before the first resolves
    await flushMicrotasks();
    expect(window.mermaid.render).toHaveBeenCalledTimes(1);
    expect(maxConcurrency).toBe(1);

    // Finish diagram 1 -> diagram 2 starts next
    pendingRenders.shift()();
    await flushMicrotasks();
    expect(window.mermaid.render).toHaveBeenCalledTimes(2);
    expect(maxConcurrency).toBe(1);

    // Finish diagram 2
    pendingRenders.shift()();
    await flushMicrotasks();
    expect(host.querySelectorAll('.fp-md-edit-mermaid-preview svg')).toHaveLength(2);

    // Simulate unrelated text edit outside Mermaid blocks -> ZERO extra mermaid.render calls!
    const firstPara = host.querySelector('.ProseMirror p');
    firstPara.textContent = 'Intro paragraph updated with unrelated keystrokes.';
    await flushMicrotasks();
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(window.mermaid.render).toHaveBeenCalledTimes(2);

    // Edit ONLY diagram 2's code content -> ONLY diagram 2 re-renders (diagram 1 skipped!)
    const mermaidCodes = host.querySelectorAll('pre > code.language-mermaid');
    expect(mermaidCodes).toHaveLength(2);
    mermaidCodes[1].textContent = 'graph LR\n  C --> E';
    await flushMicrotasks();
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(window.mermaid.render).toHaveBeenCalledTimes(3);
    expect(renderedSources[2]).toContain('C --> E');
    expect(maxConcurrency).toBe(1);
    pendingRenders.shift()();
    await flushMicrotasks();
    expect(host.querySelectorAll('.fp-md-edit-mermaid-preview')[1].innerHTML).toContain('C --&gt; E');

    // Generation cancellation: queue a fresh edit while another edit is in flight -> only latest renders
    mermaidCodes[0].textContent = 'graph TD\n  A --> X1';
    await flushMicrotasks();
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(window.mermaid.render).toHaveBeenCalledTimes(4);

    // While diagram 1 (X1) is in-flight, edit diagram 2 twice before X1 finishes
    mermaidCodes[1].textContent = 'graph LR\n  C --> STALE';
    await flushMicrotasks();
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    mermaidCodes[1].textContent = 'graph LR\n  C --> FINAL';
    await flushMicrotasks();
    vi.advanceTimersByTime(500);
    await flushMicrotasks();

    // Still concurrency 1: STALE has not started while X1 is in-flight
    expect(window.mermaid.render).toHaveBeenCalledTimes(4);
    expect(maxConcurrency).toBe(1);

    // Finish X1 -> STALE generation is skipped, only FINAL runs!
    pendingRenders.shift()();
    await flushMicrotasks();
    expect(window.mermaid.render).toHaveBeenCalledTimes(5);
    expect(renderedSources[4]).toContain('C --> FINAL');
    expect(renderedSources.some((s) => s.includes('STALE'))).toBe(false);
    pendingRenders.shift()();
    await flushMicrotasks();

    handle.destroy();
  });

  it('early-returns on global selectionchange outside wrap without scheduling a timer, while hiding visible capsule when collapsed or outside', () => {
    vi.useFakeTimers();
    const env = setupMarkdownEnv({ initialContent: '', filePath: '/repo/review-sel.md' });
    const { window } = env;

    const terminal = window.document.createElement('div');
    terminal.className = 'terminal-pane';
    terminal.textContent = 'Terminal output text outside markdown';
    window.document.body.appendChild(terminal);

    const shell = window.document.createElement('div');
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    const p = window.document.createElement('p');
    p.textContent = 'Selectable markdown review text';
    wrap.appendChild(p);
    shell.appendChild(wrap);
    window.document.body.appendChild(shell);

    const dispose = window.AnymuxMarkdownReview.mount({
      shell,
      wrap,
      filePath: '/repo/review-sel.md',
      paneId: '%1',
    });

    const timeoutSpy = vi.spyOn(window, 'setTimeout');

    // 1. Selecting text in terminal must early-return with zero timers scheduled
    selectTextInNode(window, terminal, 0, 15);
    window.document.dispatchEvent(new window.Event('selectionchange'));
    expect(timeoutSpy).not.toHaveBeenCalled();
    expect(shell.querySelector('.fp-md-float-capsule')).toBeNull();

    // 2. Selecting text in wrap via selectionchange still schedules debounced capsule
    selectTextInNode(window, p, 0, 16);
    window.document.dispatchEvent(new window.Event('selectionchange'));
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(45);
    const capsule = shell.querySelector('.fp-md-float-capsule');
    expect(capsule).not.toBeNull();
    expect(capsule.hidden).toBe(false);

    // 3. Collapsing selection hides visible capsule cleanly without scheduling a timer
    timeoutSpy.mockClear();
    window.getSelection().removeAllRanges();
    window.document.dispatchEvent(new window.Event('selectionchange'));
    expect(timeoutSpy).not.toHaveBeenCalled();
    expect(capsule.hidden).toBe(true);
    expect(shell.querySelector('.fp-md-float-capsule')).toBeNull();

    // 4. Re-show capsule, then move selection to terminal -> hides capsule cleanly with zero timers
    selectTextInNode(window, p, 0, 16);
    wrap.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
    expect(shell.querySelector('.fp-md-float-capsule')).not.toBeNull();

    timeoutSpy.mockClear();
    selectTextInNode(window, terminal, 0, 10);
    window.document.dispatchEvent(new window.Event('selectionchange'));
    expect(timeoutSpy).not.toHaveBeenCalled();
    expect(shell.querySelector('.fp-md-float-capsule')).toBeNull();

    dispose();
  });
});

describe('Wave M2-B Markdown editor Cmd/Ctrl+S stay-in-edit, focus scoping, and docked draft preservation', () => {
  it('saves via Cmd/Ctrl+S without exiting edit mode when focused inside editor, and never hijacks Ctrl+S from terminal', async () => {
    const initialDoc = '# Draft\n\nInitial paragraph.\n';
    const env = setupMarkdownEnv({ initialContent: initialDoc, filePath: '/repo/stay.md', preloadEditorCore: true });
    const { window } = env;

    const terminal = window.document.createElement('textarea');
    terminal.className = 'xterm-helper-textarea';
    window.document.body.appendChild(terminal);

    const host = window.document.createElement('div');
    window.document.body.appendChild(host);

    const sent = [];
    const refresh = vi.fn();
    const ui = {
      el: (tag, cls, text) => {
        const n = window.document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
      },
      button: (label, onClick, opts = {}) => {
        const b = window.document.createElement('button');
        b.type = 'button';
        b.className = 'blk-btn ' + (opts.className || '');
        b.textContent = label;
        if (onClick) b.addEventListener('click', onClick);
        return b;
      },
      spinnerLine: () => window.document.createElement('div'),
      toast: vi.fn(),
      errorText: (e) => String(e),
      confirmAction: vi.fn(async () => true),
      busy: () => () => {},
      loadScript: () => Promise.resolve(),
      client: () => ({
        get: vi.fn(async () => ({ files: [] })),
        send: vi.fn(async (method, url, payload) => {
          sent.push({ method, url, payload });
          return { mtimeMs: 100 + sent.length, size: payload.content.length };
        }),
      }),
    };

    const handle = window.AnymuxMarkdown.openEditor(host, {
      absPath: '/repo/stay.md',
      filename: 'stay.md',
      mtimeMs: 100,
      size: initialDoc.length,
      rawContent: initialDoc,
    }, refresh, { ui });

    // Switch to source mode and make a dirty edit
    host.querySelector('.fp-md-editor-seg-btn[data-mode="source"]').click();
    const ta = host.querySelector('.fp-md-source-area');
    ta.value = '# Draft\n\nEdited paragraph.\n';
    ta.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(handle.isDirty()).toBe(true);

    // Focusing terminal and pressing Ctrl+S must NOT be hijacked by markdown editor
    terminal.focus();
    const termEv = new window.KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
    terminal.dispatchEvent(termEv);
    expect(termEv.defaultPrevented).toBe(false);
    expect(sent).toHaveLength(0);

    // Focusing editor and pressing Cmd+S saves and STAYS in edit mode without calling refresh()
    ta.focus();
    const saveEv = new window.KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true });
    ta.dispatchEvent(saveEv);
    expect(saveEv.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].payload.content).toBe('# Draft\n\nEdited paragraph.\n');
    expect(handle.isDirty()).toBe(false);
    expect(host.querySelector('.fp-md-editor')).not.toBeNull();
    expect(host.querySelector('.fp-md-editor-status').textContent).toBe('已保存');
    expect(refresh).not.toHaveBeenCalled();

    handle.destroy();
  });

  it('preserves unsaved Markdown editor drafts across dock tab switches, dock hide/show, and Escape inside file-tab editor', async () => {
    const initialDoc = '# Tab One\n\nOriginal.\n';
    const env = setupMarkdownEnv({ initialContent: initialDoc, filePath: '/repo/one.md', preloadEditorCore: true });
    const { window, preview } = env;
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    const app = window.document.createElement('div');
    app.className = 'ms-app mode-terminal';
    app.innerHTML = '<main class="ms-main"><div class="terminal-view"></div></main>';
    window.document.body.appendChild(app);
    const confirmMock = vi.fn(async () => false);
    window.Blocks = {
      icon: () => '',
      rendererFor: () => null,
      ui: {
        el: (tag, cls, text) => { const n = window.document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; },
        button: (label, onClick, opts = {}) => { const b = window.document.createElement('button'); b.type = 'button'; b.className = 'blk-btn ' + (opts.className || ''); b.textContent = label; if (onClick) b.addEventListener('click', onClick); return b; },
        spinnerLine: () => window.document.createElement('div'),
        toast: vi.fn(),
        errorText: String,
        confirmAction: confirmMock,
        busy: () => () => {},
        loadScript: () => Promise.resolve(),
        client: () => ({ get: vi.fn(async () => ({ files: [] })), send: vi.fn(async () => ({ mtimeMs: 2, size: 10 })) }),
      },
    };
    preview.switchDockContext('local', '@1', '100:1');

    // Open two docked tabs
    await preview.openDocked('/repo/one.md', '%1');
    await preview.openDocked('/repo/two.md', '%1');
    const tabBtns = [...window.document.querySelectorAll('.fp-dock-tab')];
    expect(tabBtns).toHaveLength(2);
    tabBtns[0].click();

    // Open Markdown editor inside Tab 1 and make unsaved edits
    const tab1Body = window.document.querySelector('.fp-dock-panels .fp-modal:not([hidden]) .fp-body');
    const handle = window.AnymuxMarkdown.openEditor(tab1Body, {
      absPath: '/repo/one.md',
      filename: 'one.md',
      mtimeMs: 1,
      size: initialDoc.length,
      rawContent: initialDoc,
    }, vi.fn(), { ui: window.Blocks.ui });
    tab1Body.querySelector('.fp-md-editor-seg-btn[data-mode="source"]').click();
    const ta = tab1Body.querySelector('.fp-md-source-area');
    ta.value = '# Tab One\n\nUNSAVED_DRAFT_TEXT\n';
    ta.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(handle.isDirty()).toBe(true);

    // 1. Pressing Escape while focused inside docked file editor must NOT hide the dock
    ta.focus();
    ta.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(window.document.querySelector('.fp-dock')).not.toBeNull();
    expect(handle.isDirty()).toBe(true);

    // 2. Switching to Tab 2 and back to Tab 1 preserves exact unsaved editor state
    window.document.querySelectorAll('.fp-dock-tab')[1].click();
    await Promise.resolve();
    window.document.querySelectorAll('.fp-dock-tab')[0].click();
    await Promise.resolve();
    expect(tab1Body.querySelector('.fp-md-source-area').value).toBe('# Tab One\n\nUNSAVED_DRAFT_TEXT\n');
    expect(handle.isDirty()).toBe(true);

    // 3. Hiding dock and re-expanding preserves exact unsaved editor state
    preview.toggleDock();
    await Promise.resolve();
    expect(window.document.querySelector('.fp-dock')).toBeNull();
    preview.toggleDock();
    await Promise.resolve();
    expect(window.document.querySelector('.fp-dock')).not.toBeNull();
    expect(tab1Body.querySelector('.fp-md-source-area').value).toBe('# Tab One\n\nUNSAVED_DRAFT_TEXT\n');
    expect(handle.isDirty()).toBe(true);

    // 4. Attempting to close the dirty tab prompts confirmation; cancelling keeps tab & draft intact
    const closeTab1 = window.document.querySelectorAll('.fp-dock-tab-close')[0];
    closeTab1.click();
    await Promise.resolve();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(window.document.querySelectorAll('.fp-dock-tab')).toHaveLength(2);
    expect(tab1Body.querySelector('.fp-md-source-area').value).toBe('# Tab One\n\nUNSAVED_DRAFT_TEXT\n');

    preview.closeDocked();
  });
});

describe('GitHub Flavored Markdown & safe HTML preview', () => {
  it('renders GitHub HTML layout, inline elements, rich details, comments, anchors, linked badges, and theme-aware images', async () => {
    const mdDoc = [
      '<!-- top secret drafting comment',
      'spanning multiple lines -->',
      '',
      '<h1 align="center"><img src="assets/logo.png" alt="Logo" width="60" valign="middle" /> Anymux</h1>',
      '',
      '<p align="center">',
      '  <a href="package.json"><img src="https://img.shields.io/badge/license-ISC-0F2228" alt="ISC" /></a>',
      '  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="assets/icon-dark.svg" /><img src="assets/icon-light.svg" alt="" width="14" height="14" valign="middle" /></picture> Codex</kbd>',
      '</p>',
      '',
      '<p align="center"><sub>中文 · <a href="README.en.md">English</a></sub></p>',
      '',
      '<p align="center"><strong>Bold</strong><br /><ins>Under</ins> <sup>2</sup> <abbr title="HyperText Markup Language">HTML</abbr></p>',
      '',
      '<p align="center">',
      '  <picture>',
      '    <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.webp" />',
      '    <img src="assets/hero-dark.webp" alt="Hero" width="960" />',
      '  </picture>',
      '</p>',
      '',
      '![Dark only](assets/d.png#gh-dark-mode-only)',
      '![Light only](assets/l.png#gh-light-mode-only)',
      '',
      '<table>',
      '<tr>',
      '<td width="46%" valign="middle" align="left" colspan="1">',
      '',
      '### Cell Heading',
      '',
      'Body with **strong** and [doc](docs/guide.md).',
      '',
      '</td>',
      '<td width="54%" valign="middle">',
      '  <picture>',
      '    <source media="(prefers-reduced-motion: reduce)" srcset="assets/demo.poster.webp" />',
      '    <img src="assets/demo.webp" alt="Demo" width="100%" />',
      '  </picture>',
      '</td>',
      '</tr>',
      '</table>',
      '',
      '<details>',
      '<summary><strong>macOS Client</strong></summary>',
      '',
      '```html',
      '</details>',
      '```',
      '',
      'Still inside details.',
      '',
      '</details>',
      '',
      '<details open>',
      '',
      '<summary>',
      '<em>Multi-line</em> summary',
      '</summary>',
      '',
      'Visible body.',
      '</details>',
      '',
      '<a id="FilePreview" name="legacy-anchor"></a>',
      '<p><a href="#FilePreview">Jump custom</a> · <a href="#user-content-FilePreview">Jump prefixed</a> · <a href="#top">Back top</a></p>',
      '',
      '<dl><dt>Term</dt><dd>Definition</dd></dl>',
      '<figure><figcaption>Caption</figcaption></figure>',
      '',
      '<img src="assets/standalone.png" width="200px" alt="Standalone" />',
      '',
      '<!-- inline comment -->Visible after comment.',
    ].join('\n');

    const env = setupMarkdownEnv({ initialContent: mdDoc, filePath: '/repo/README.md' });
    const { window, preview } = env;
    window.document.documentElement.setAttribute('data-color-scheme', 'dark');

    await preview.openFile('/repo/README.md', '%1');
    const wrap = window.document.querySelector('.fp-md-wrap');
    expect(wrap).not.toBeNull();

    // HTML comments hidden
    expect(wrap.textContent).not.toContain('top secret drafting comment');
    expect(wrap.textContent).not.toContain('inline comment');
    expect(wrap.textContent).toContain('Visible after comment.');

    // Aligned heading & inline image attrs
    const h1 = wrap.querySelector('h1[align="center"]');
    expect(h1).not.toBeNull();
    const logo = h1.querySelector('img');
    expect(logo.getAttribute('width')).toBe('60');
    expect(logo.getAttribute('valign')).toBe('middle');
    expect(new URL(logo.src).searchParams.get('path')).toBe('/repo/assets/logo.png');

    // Standalone block <img>
    const standaloneImg = wrap.querySelector('img[alt="Standalone"]');
    expect(standaloneImg).not.toBeNull();
    expect(standaloneImg.getAttribute('width')).toBe('200');

    // Inline HTML semantics
    expect(wrap.querySelector('sub a[href="README.en.md"]')).not.toBeNull();
    expect(wrap.querySelector('ins')?.textContent).toBe('Under');
    expect(wrap.querySelector('sup')?.textContent).toBe('2');
    expect(wrap.querySelector('abbr[title="HyperText Markup Language"]')?.textContent).toBe('HTML');
    expect(wrap.querySelector('dl dt')?.textContent).toBe('Term');
    expect(wrap.querySelector('figure figcaption')?.textContent).toBe('Caption');

    // <picture><source> local srcset rewriting + live theme sync
    const lightSource = wrap.querySelector('source[data-fp-color-scheme="light"]');
    const darkSource = wrap.querySelector('source[data-fp-color-scheme="dark"]');
    const motionSource = wrap.querySelector('source[media="(prefers-reduced-motion: reduce)"]');
    expect(lightSource).not.toBeNull();
    expect(darkSource).not.toBeNull();
    expect(motionSource).not.toBeNull();
    expect(new URL(lightSource.getAttribute('srcset'), window.location.href).searchParams.get('path')).toBe('/repo/assets/hero-light.webp');
    expect(new URL(motionSource.getAttribute('srcset'), window.location.href).searchParams.get('path')).toBe('/repo/assets/demo.poster.webp');
    expect(lightSource.getAttribute('media')).toBe('not all');
    expect(darkSource.getAttribute('media')).toBe('all');

    window.document.documentElement.setAttribute('data-color-scheme', 'light');
    window.document.dispatchEvent(new window.Event('tmux-theme-change'));
    expect(lightSource.getAttribute('media')).toBe('all');
    expect(darkSource.getAttribute('media')).toBe('not all');

    // #gh-dark-mode-only / #gh-light-mode-only fragments
    expect(wrap.querySelector('img[alt="Dark only"]')?.getAttribute('data-fp-color-scheme-only')).toBe('dark');
    expect(wrap.querySelector('img[alt="Light only"]')?.getAttribute('data-fp-color-scheme-only')).toBe('light');

    // HTML <table> with Markdown rendered inside <td> and percentage width on <td> & <img>
    const cells = wrap.querySelectorAll('.fp-md-table-wrap td');
    expect(cells).toHaveLength(2);
    expect(cells[0].style.width).toBe('46%');
    expect(cells[0].getAttribute('valign')).toBe('middle');
    expect(cells[0].querySelector('h3')?.textContent).toBe('Cell Heading');
    expect(cells[0].querySelector('strong')?.textContent).toBe('strong');
    expect(cells[1].querySelector('img[alt="Demo"]')?.style.width).toBe('100%');

    // <details> with rich <summary>, fenced </details> inside, and blank-line + multi-line <summary>
    const detailsList = wrap.querySelectorAll('details.fp-md-details');
    expect(detailsList).toHaveLength(2);
    expect(detailsList[0].querySelector('summary strong')?.textContent).toBe('macOS Client');
    expect(detailsList[0].textContent).toContain('Still inside details.');
    expect(detailsList[1].hasAttribute('open')).toBe(true);
    expect(detailsList[1].querySelector('summary em')?.textContent).toBe('Multi-line');
    expect(detailsList[1].textContent).toContain('Visible body.');

    // Custom anchor stored as data-fp-anchor (no DOM clobbering of id/name) and navigable
    const anchor = wrap.querySelector('a[data-fp-anchor="FilePreview"]');
    expect(anchor).not.toBeNull();
    expect(anchor.hasAttribute('id')).toBe(false);
    expect(anchor.hasAttribute('name')).toBe(false);
    expect(window.document.getElementById('FilePreview')).toBeNull();
    expect(preview._test.scrollMarkdownHeading(wrap, 'FilePreview')).toBe(true);
    expect(preview._test.scrollMarkdownHeading(wrap, 'user-content-FilePreview')).toBe(true);
    wrap.scrollTop = 240;
    expect(preview._test.scrollMarkdownHeading(wrap, 'top')).toBe(true);
    expect(wrap.scrollTop).toBe(0);

    // <kbd> icon ignores lightbox; linked badge opens target instead of lightbox
    const kbdImg = wrap.querySelector('kbd img');
    expect(kbdImg).not.toBeNull();
    kbdImg.click();
    expect(window.document.querySelector('.fp-md-img-dialog')).toBeNull();

    const badgeLink = wrap.querySelector('a[href="package.json"]');
    expect(badgeLink).not.toBeNull();
    badgeLink.querySelector('img').click();
    expect(window.document.querySelector('.fp-md-img-dialog')).toBeNull();
    expect(env.fetchMock.mock.calls.some(([u]) => String(u).includes(encodeURIComponent('/repo/package.json')))).toBe(true);
  });

  it('escapes disallowed HTML, strips unsafe attributes/protocols, and blocks DOM clobbering and raw token leaks in export', async () => {
    const mdDoc = [
      '<script>window.__xss = 1;</script>',
      '',
      '<div align="center" onclick="alert(1)" style="position:fixed" class="fp-modal" id="Auth">',
      '  <iframe src="https://evil.test"></iframe>',
      '  <style>body{display:none}</style>',
      '  <noscript><img src="assets/x.png" onerror="alert(2)"></noscript>',
      '  <a href="jav&#x61;script:alert(3)" onclick="bad()">Blocked</a>',
      '  <a href="java&#x09;script:alert(4)">TabBlocked</a>',
      '  <img src="javascript:alert(5)" alt="bad" />',
      '  <source media="(min-width: 1px)" srcset="assets/evil.png" />',
      '  <source media="(prefers-color-scheme: dark)" srcset="assets/fail-dark.png" />',
      '  <source media="(prefers-color-scheme: light)" srcset="assets/ok-light.png" />',
      '  <td colspan="999999" rowspan="0"></td>',
      '</div>',
      '',
      '![Dark](assets/d.png#gh-dark-mode-only)',
      '![Light](assets/l.png#gh-light-mode-only)',
      '',
      'Generic type Set<WebSocket> stays visible.',
      '<!-- unclosed comment should not eat following text',
      '',
      'After unclosed.',
    ].join('\n');

    const env = setupMarkdownEnv({ initialContent: mdDoc, filePath: '/repo/sec.md' });
    const { window, preview } = env;
    window.document.documentElement.setAttribute('data-color-scheme', 'dark');
    const origFetch = env.fetchMock.getMockImplementation();
    env.fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/api/files/raw')) {
        return { ok: false, status: 404, blob: async () => new window.Blob([]) };
      }
      return origFetch(url, init);
    });

    await preview.openFile('/repo/sec.md', '%1');
    const wrap = window.document.querySelector('.fp-md-wrap');
    expect(window.__xss).toBeUndefined();
    expect(wrap.querySelector('script, iframe, style, noscript')).toBeNull();
    expect(wrap.textContent).toContain('<script>window.__xss = 1;</script>');
    expect(wrap.textContent).toContain('<iframe src="https://evil.test"></iframe>');
    expect(wrap.textContent).toContain('Set<WebSocket>');
    expect(wrap.textContent).toContain('After unclosed.');

    const div = wrap.querySelector('div[align="center"]');
    expect(div).not.toBeNull();
    expect(div.hasAttribute('onclick')).toBe(false);
    expect(div.hasAttribute('style')).toBe(false);
    expect(div.hasAttribute('class')).toBe(false);
    expect(div.hasAttribute('id')).toBe(false);
    expect(div.getAttribute('data-fp-anchor')).toBe('Auth');

    wrap.querySelectorAll('a').forEach((a) => expect(a.hasAttribute('href')).toBe(false));
    wrap.querySelectorAll('*').forEach((el) => {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.startsWith('on')).toBe(false);
      }
    });
    // Unsupported media query source is escaped, not kept as live <source>
    expect(wrap.querySelector('source[media="(min-width: 1px)"]')).toBeNull();

    // Standalone export removes inactive light source/image and drops failed raw dark source (no token leak)
    const exported = await preview._test.buildStandaloneDoc();
    expect(exported).not.toBeNull();
    const expDom = new JSDOM(exported.html);
    expect(expDom.window.document.documentElement.getAttribute('data-color-scheme')).toBe('dark');
    expect(expDom.window.document.querySelector('img[alt="Light"]')).toBeNull();
    expect(expDom.window.document.querySelector('source[srcset*="/api/files/raw"]')).toBeNull();
    expect(exported.html).not.toContain('fail-dark.png');
    expect(exported.html).not.toContain('ok-light.png');
    expDom.window.close();
  });

  it('supports GitHub alert classes/nesting/<br>, ```math and $`...`$, and preserves <table>/<details>/<!-- --> in progressive splits', async () => {
    const mdDoc = [
      '> [!IMPORTANT]<br>',
      '> Purple alert body.',
      '',
      '> [!CAUTION]',
      '> Red alert body.',
      '',
      '> > [!NOTE]',
      '> > Nested note stays inside outer blockquote.',
      '',
      'Inline $`x^2 + y^2`$ formula.',
      '',
      '```math',
      'E = mc^2',
      '```',
    ].join('\n');

    const env = setupMarkdownEnv({ initialContent: mdDoc, filePath: '/repo/alerts-math.md' });
    const { window, preview } = env;
    window.katex = {
      renderToString: vi.fn((expr, opts) => `<span class="katex-mock" data-display="${!!opts.displayMode}">${expr}</span>`),
    };
    window.markdownitKatex = (md) => {
      // Simulate real markdown-it-katex registering math_inline right after escape.
      md.inline.ruler.after('escape', 'math_inline', (state, silent) => {
        if (state.src.charAt(state.pos) !== '$') return false;
        const end = state.src.indexOf('$', state.pos + 1);
        if (end < 0) return false;
        if (!silent) {
          const tok = state.push('html_inline', '', 0);
          tok.content = 'GREEDY_MATH:' + state.src.slice(state.pos + 1, end);
        }
        state.pos = end + 1;
        return true;
      });
    };

    await preview.openFile('/repo/alerts-math.md', '%1');
    const wrap = window.document.querySelector('.fp-md-wrap');

    const important = wrap.querySelector('.fp-callout.fp-callout-important');
    expect(important).not.toBeNull();
    expect(important.querySelector('.fp-callout-titletext')?.textContent).toBe('Important');
    expect(important.querySelector('.fp-callout-title')?.innerHTML).not.toContain('<br');
    expect(important.textContent).toContain('Purple alert body.');

    const caution = wrap.querySelector('.fp-callout.fp-callout-caution');
    expect(caution).not.toBeNull();

    const nestedNote = wrap.querySelector('blockquote:not(.fp-callout) > blockquote.fp-callout-note');
    expect(nestedNote).not.toBeNull();

    const inlineMath = wrap.querySelector('.katex-mock[data-display="false"]');
    const blockMath = wrap.querySelector('.fp-md-math-block .katex-mock[data-display="true"]');
    expect(inlineMath?.textContent).toBe('x^2 + y^2');
    expect(blockMath?.textContent.trim()).toBe('E = mc^2');
    expect(window.katex.renderToString).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ trust: false }));

    // Callout palette matches GitHub: IMPORTANT=purple, CAUTION=red
    expect(editorialCss).toMatch(/\.fp-md-wrap \.fp-callout-important,[\s\S]*?--co-color:\s*var\(--accent-purple/);
    expect(editorialCss).toMatch(/\.fp-md-wrap \.fp-callout-caution,[\s\S]*?--co-color:\s*var\(--accent-red/);

    // Progressive split does not tear open <table>, <details>, or multi-line <!-- -->
    const bigDoc = [
      '<!--',
      '## Commented Heading',
      '-->',
      '',
      '<table>',
      '<tr><td>',
      '',
      '## Inside Table',
      '',
      'x'.repeat(13000),
      '',
      '</td></tr>',
      '</table>',
      '',
      '<details>',
      '<summary>Open</summary>',
      '',
      '## Inside Details',
      '',
      'y'.repeat(13000),
      '',
      '</details>',
      '',
      '## After All',
      '',
      'Done.',
    ].join('\n');
    const split = preview._test.splitMarkdownSections(bigDoc, 0);
    const tableSec = split.sections.find((s) => s.text.includes('<table>'));
    const detailsSec = split.sections.find((s) => s.text.includes('<details>'));
    expect(tableSec.text).toContain('</table>');
    expect(detailsSec.text).toContain('</details>');
    expect(split.sections.flatMap((s) => s.headings).some((h) => h.text === 'Commented Heading')).toBe(false);
  });

  it('keeps sanitization safe when the markdown plugin is absent (FilePreview standalone)', () => {
    const env = setupMarkdownEnv({ initialContent: '# x', filePath: '/repo/x.md' });
    const { window, preview } = env;
    window.eval(VENDOR_FILES['/vendor/markdown/markdown-it.min.js']);
    const md = window.markdownit({ html: true });
    md.use(preview._test.installMarkdownGithubHtml);
    const html = md.render('<p align="center" onclick="alert(1)">ok</p>\n\n<script>bad()</script>');
    expect(html).toContain('<p align="center">ok</p>');
    expect(html).not.toContain('onclick');
    expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;');
  });
});
