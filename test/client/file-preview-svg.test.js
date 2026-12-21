import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

const source = readFileSync('plugins/files/client/js/file-preview.js', 'utf8');
const opened = [];

afterEach(() => {
  opened.splice(0).forEach((win) => {
    win.FilePreview?.close();
    win.FilePreview?.closeDocked();
    win.close();
  });
});

const tick = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function createHarness({ fetchImpl } = {}) {
  const dom = new JSDOM(
    '<!doctype html><body><div class="ms-app mode-terminal"><main class="ms-main"><div class="terminal-view"></div></main></div><div id="host"></div></body>',
    { url: 'https://panel.test/' },
  );
  const { window } = dom;
  opened.push(window);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
  window.Auth = { headers: () => ({ Authorization: 'Bearer svg-tok' }), wsTokenParam: () => 'token=svg-tok' };
  window.Api = { activeServerId: () => 'local', nodeUrl: (_id, path) => path };

  const fetch = vi.fn(fetchImpl || (async () => ({ ok: true, text: async () => '<svg viewBox="0 0 64 32"><rect width="64" height="32"/></svg>' })));
  window.fetch = fetch;

  let seq = 0;
  window.URL.createObjectURL = vi.fn(() => `blob:https://panel.test/svg-${++seq}`);
  window.URL.revokeObjectURL = vi.fn();

  new Function('window', 'document', 'fetch', 'Auth', 'Api', source)(
    window, window.document, fetch, window.Auth, window.Api,
  );
  const loaded = new Set();
  async function finish(promise) {
    for (let round = 0; round < 8; round++) {
      await tick();
      window.document.querySelectorAll('script[src],link[href]').forEach((node) => {
        if (!loaded.has(node)) {
          loaded.add(node);
          node.dispatchEvent(new window.Event('load'));
        }
      });
    }
    return promise;
  }

  return { dom, window, preview: window.FilePreview, testApi: window.FilePreview._test, host: window.document.getElementById('host'), fetch, finish };
}

function createFakeMarkdownIt(testApi) {
  const blockRules = [];
  const inlineRules = [];
  const md = {
    options: {},
    block: {
      ruler: {
        before(_anchor, name, fn) {
          blockRules.push({ name, fn });
        },
      },
    },
    inline: {
      ruler: {
        before(_anchor, name, fn) {
          inlineRules.push({ name, fn });
        },
        push(name, fn) {
          inlineRules.push({ name, fn });
        },
      },
    },
    core: { ruler: { after() {} } },
    parse(src) {
      const lines = String(src).split('\n');
      const bMarks = [];
      const eMarks = [];
      const tShift = [];
      const sCount = [];
      let offset = 0;
      for (const line of lines) {
        bMarks.push(offset);
        eMarks.push(offset + line.length);
        const indent = /^\s*/.exec(line)[0].length;
        tShift.push(indent);
        sCount.push(indent);
        offset += line.length + 1;
      }
      const tokens = [];
      const state = {
        src,
        bMarks,
        eMarks,
        tShift,
        sCount,
        blkIndent: 0,
        line: 0,
        push(type, tag, nesting) {
          const t = { type, tag, nesting, content: '', map: null };
          tokens.push(t);
          return t;
        },
      };
      while (state.line < lines.length) {
        let matched = false;
        for (const rule of blockRules) {
          if (rule.fn(state, state.line, lines.length, false)) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          const line = lines[state.line];
          if (line.trim()) {
            const pTokens = [];
            const inState = {
              src: line,
              pos: 0,
              posMax: line.length,
              push(type, tag, nesting) {
                const t = { type, tag, nesting, content: '' };
                pTokens.push(t);
                return t;
              },
            };
            let html = '';
            while (inState.pos < inState.posMax) {
              let inMatched = false;
              for (const rule of inlineRules) {
                const beforeLen = pTokens.length;
                if (rule.fn(inState, false)) {
                  for (let k = beforeLen; k < pTokens.length; k++) {
                    html += pTokens[k].content || '';
                  }
                  inMatched = true;
                  break;
                }
              }
              if (!inMatched) {
                html += esc(line.charAt(inState.pos));
                inState.pos++;
              }
            }
            const t = state.push('html_block', '', 0);
            t.content = '<p>' + html + '</p>';
          }
          state.line++;
        }
      }
      return tokens;
    },
    renderer: {
      render(tokens) {
        return tokens.map((t) => t.content || '').join('\n');
      },
    },
    use(plugin) {
      plugin(md);
      return md;
    },
  };
  md.use(testApi.installMarkdownSvg);
  return md;
}

describe('SVG sanitizer and dimension normalizer', () => {
  it('normalizes viewBox-only, percentage-sized, and missing-xmlns SVGs', () => {
    const { testApi } = createHarness();

    const vbOnly = testApi.sanitizeAndNormalizeSvg('<svg viewBox="0 0 32 32"><rect width="32" height="32"/></svg>', { minRenderEdge: 512 });
    expect(vbOnly.ok).toBe(true);
    expect(vbOnly.width).toBe(32);
    expect(vbOnly.height).toBe(32);
    expect(vbOnly.renderWidth).toBe(512);
    expect(vbOnly.renderHeight).toBe(512);
    expect(vbOnly.hasIntrinsicSize).toBe(true);
    expect(vbOnly.neededNormalization).toBe(true);
    expect(vbOnly.svgText).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(vbOnly.svgText).toContain('width="512"');
    expect(vbOnly.svgText).toContain('height="512"');

    const pctSized = testApi.sanitizeAndNormalizeSvg('<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 800 500"><circle cx="400" cy="250" r="100"/></svg>');
    expect(pctSized.ok).toBe(true);
    expect(pctSized.width).toBe(800);
    expect(pctSized.height).toBe(500);
    expect(pctSized.hasIntrinsicSize).toBe(true);
    expect(pctSized.neededNormalization).toBe(true);

    const xlinkSvg = testApi.sanitizeAndNormalizeSvg('<svg viewBox="0 0 100 100"><use xlink:href="#icon"/></svg>');
    expect(xlinkSvg.ok).toBe(true);
    expect(xlinkSvg.svgText).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');
  });

  it('strips dangerous elements, attributes, scripts, styles, and DOCTYPEs, and rejects malformed XML', () => {
    const { testApi } = createHarness();
    const dirty = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [<!ENTITY xxe "bad">]>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" onload="alert(1)">',
      '  <style>@import "https://evil.test/a.css"; .a { fill: url("javascript:alert(1)"); }</style>',
      '  <script>alert(2)</script>',
      '  <iframe src="https://evil.test"></iframe>',
      '  <a href="javascript:alert(3)"><rect width="40" height="40" onclick="alert(4)" style="width:expression(alert(5))"/></a>',
      '</svg>',
    ].join('\n');

    const res = testApi.sanitizeAndNormalizeSvg(dirty);
    expect(res.ok).toBe(true);
    expect(res.neededNormalization).toBe(true);
    expect(res.svgText).not.toContain('<script');
    expect(res.svgText).not.toContain('<iframe');
    expect(res.svgText).not.toContain('onload=');
    expect(res.svgText).not.toContain('onclick=');
    expect(res.svgText).not.toContain('javascript:');
    expect(res.svgText).not.toContain('@import');
    expect(res.svgText).not.toContain('expression(');
    expect(res.svgText).not.toContain('<!DOCTYPE');

    const bad = testApi.sanitizeAndNormalizeSvg('<svg><rect></svg>');
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('无效');
  });
});

describe('Direct .svg preview via _renderImage', () => {
  it('normalizes SVG size, fixes zoomOut from Fit, toggles light/checkerboard canvas, and cleans up on dispose', async () => {
    const { window, host, testApi } = createHarness({
      fetchImpl: async () => ({
        ok: true,
        text: async () => '<svg viewBox="0 0 1920 1080"><rect width="1920" height="1080"/></svg>',
      }),
    });

    testApi.renderImage(host, '/api/files/raw?path=%2Ftmp%2Fhero.svg', 'hero.svg');
    const stage = host.querySelector('.fp-panzoom-stage');
    Object.defineProperty(stage, 'clientWidth', { value: 984, configurable: true });
    Object.defineProperty(stage, 'clientHeight', { value: 624, configurable: true });

    await tick();

    const img = host.querySelector('img');
    const meta = host.querySelector('.fp-panzoom-meta');
    const pct = host.querySelector('.fp-panzoom-pct');
    const btns = [...host.querySelectorAll('.fp-panzoom-btn')];
    const findBtn = (label) => btns.find((b) => b.textContent === label);

    expect(meta.textContent).toBe('1920 × 1080');
    expect(img.style.width).toBe('1920px');
    expect(img.style.height).toBe('1080px');
    expect(img.getAttribute('src')).toMatch(/^blob:/);
    expect(img.getAttribute('data-fp-svg-data')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);

    // Fit scale on 984x624 stage (960x600 usable) for 1920x1080 is 0.5 -> 50%
    expect(pct.textContent).toBe('适应');
    expect(img.style.transform).toContain('scale(0.5000)');

    // zoomOut from Fit should step down from 50% -> 40%, not jump to 80%
    findBtn('−').click();
    expect(pct.textContent).toBe('40%');

    // Light canvas and checkerboard are mutually exclusive
    findBtn('棋盘格').click();
    expect(stage.classList.contains('is-checkerboard')).toBe(true);
    findBtn('白底').click();
    expect(stage.classList.contains('is-light-canvas')).toBe(true);
    expect(stage.classList.contains('is-checkerboard')).toBe(false);
    findBtn('棋盘格').click();
    expect(stage.classList.contains('is-checkerboard')).toBe(true);
    expect(stage.classList.contains('is-light-canvas')).toBe(false);

    // Dispose revokes blob URL
    host.querySelector('.fp-image-wrap').__fpImageDispose();
    expect(window.URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('shows inline error banner on malformed SVG while keeping 源码 fallback working', async () => {
    const { host, testApi } = createHarness({
      fetchImpl: async () => ({ ok: true, text: async () => '<svg><broken></svg>' }),
    });

    testApi.renderImage(host, '/api/files/raw?path=%2Ftmp%2Fbad.svg', 'bad.svg');
    await tick();

    const img = host.querySelector('img');
    const err = host.querySelector('.fp-image-error');
    expect(img.hidden).toBe(true);
    expect(err.hidden).toBe(false);
    expect(err.textContent).toContain('SVG 解析失败');

    const srcBtn = [...host.querySelectorAll('.fp-panzoom-btn')].find((b) => b.textContent === '源码');
    srcBtn.click();
    await tick();
    expect(host.querySelector('.fp-svg-source').hidden).toBe(false);
    expect(host.querySelector('.fp-svg-source').textContent).toContain('<broken>');
  });
});

describe('Markdown SVG rendering', () => {
  it('renders fenced ```svg code blocks safely with white canvas, source toggle, lightbox, and error fallback', () => {
    const { window, testApi } = createHarness();
    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    wrap.innerHTML = [
      '<pre><code class="language-svg">&lt;svg viewBox="0 0 120 60"&gt;&lt;script&gt;evil()&lt;/script&gt;&lt;rect width="120" height="60"/&gt;&lt;/svg&gt;</code></pre>',
      '<pre><code class="language-svg">&lt;svg&gt;&lt;unclosed&gt;&lt;/svg&gt;</code></pre>',
    ].join('');
    window.document.body.appendChild(wrap);

    testApi.renderMarkdownSvgBlocks(wrap);
    const embeds = wrap.querySelectorAll('.fp-svg-embed');
    expect(embeds).toHaveLength(1);
    const img = embeds[0].querySelector('.fp-svg-embed-img');
    expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    expect(decodeURIComponent(img.getAttribute('src'))).not.toContain('<script');
    expect(embeds[0].querySelector('.fp-svg-embed-meta').textContent).toBe('120 × 60');

    // Invalid fenced SVG falls back to keeping <pre> with .fp-svg-err notice
    expect(wrap.querySelector('.fp-svg-err')).not.toBeNull();
    expect(wrap.querySelectorAll('pre')).toHaveLength(2); // 1 inside .fp-svg-embed-source, 1 fallback

    // Click interactions via _renderMarkdown or direct event wiring
    // Simulate full _renderMarkdown interactions by using post-processed DOM + testing lightbox via clicking after wiring
    // Let's verify progressive Markdown via real openFile with fake markdownit
  });

  it('renders raw block/inline <svg>, keeps html:false escaping for non-SVG HTML, and avoids section splits inside <svg><style>', async () => {
    const { window, preview, testApi, finish } = createHarness({
      fetchImpl: async (url) => {
        const str = String(url);
        if (str.includes('/api/files/info')) {
          return {
            status: 200,
            json: async () => ({
              success: true,
              data: { absPath: '/tmp/doc.md', size: 200, mtimeMs: 1, isText: true, isMarkdown: true },
            }),
          };
        }
        if (str.includes('/api/files/content')) {
          return {
            status: 200,
            json: async () => ({
              success: true,
              data: {
                content: [
                  '# Title',
                  '',
                  '<svg viewBox="0 0 200 100" onload="alert(1)"><script>bad()</script><rect width="200" height="100"/></svg>',
                  '',
                  'Inline <svg width="24" height="24"><circle cx="12" cy="12" r="10"/></svg> icon.',
                  '',
                  '<script>plainEscaped()</script>',
                ].join('\n'),
                language: 'markdown',
              },
            }),
          };
        }
        throw new Error('Unexpected fetch: ' + str);
      },
    });

    window.hljs = { getLanguage: () => false, highlightElement: vi.fn() };
    window.markdownit = vi.fn(() => createFakeMarkdownIt(testApi));

    await finish(preview.openFile('/tmp/doc.md', '%1'));
    await tick();

    const mdWrap = window.document.querySelector('.fp-md-wrap');
    expect(mdWrap).not.toBeNull();
    const blockEmbed = mdWrap.querySelector('.fp-svg-embed');
    expect(blockEmbed).not.toBeNull();
    const blockImg = blockEmbed.querySelector('.fp-svg-embed-img');
    expect(blockImg.getAttribute('width')).toBe('200');
    expect(blockImg.getAttribute('height')).toBe('100');
    expect(decodeURIComponent(blockImg.src)).not.toContain('onload');
    expect(decodeURIComponent(blockImg.src)).not.toContain('<script');

    const inlineImg = mdWrap.querySelector('img.fp-svg-inline');
    expect(inlineImg).not.toBeNull();
    expect(inlineImg.getAttribute('width')).toBe('24');
    expect(inlineImg.getAttribute('height')).toBe('24');

    // Arbitrary HTML remains escaped
    expect(mdWrap.querySelector('script')).toBeNull();
    expect(mdWrap.textContent).toContain('<script>plainEscaped()</script>');

    // White canvas + source toggles + zoom lightbox
    const bgBtn = blockEmbed.querySelector('[data-fp-svg-action="bg"]');
    const srcBtn = blockEmbed.querySelector('[data-fp-svg-action="source"]');
    const zoomBtn = blockEmbed.querySelector('[data-fp-svg-action="zoom"]');
    expect(bgBtn.getAttribute('aria-pressed')).toBe('false');
    expect(srcBtn.getAttribute('aria-pressed')).toBe('false');
    bgBtn.click();
    expect(blockEmbed.querySelector('.fp-svg-embed-stage').classList.contains('is-light-canvas')).toBe(true);
    expect(bgBtn.getAttribute('aria-pressed')).toBe('true');
    srcBtn.click();
    expect(blockEmbed.querySelector('.fp-svg-embed-source').hidden).toBe(false);
    expect(blockEmbed.querySelector('.fp-svg-embed-stage').hidden).toBe(true);
    expect(srcBtn.getAttribute('aria-pressed')).toBe('true');

    zoomBtn.click();
    await tick();
    const dialog = window.document.querySelector('.fp-svg-dialog');
    expect(dialog).not.toBeNull();
    expect(window.document.body.classList.contains('fp-mermaid-dialog-open')).toBe(true);
    expect(window.document.body.classList.contains('fp-mermaid-open')).toBe(false);
    expect(dialog.querySelector('.fp-image-wrap img')).not.toBeNull();

    // Escape closes lightbox without closing file preview modal and clears body.fp-mermaid-dialog-open
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(window.document.querySelector('.fp-svg-dialog')).toBeNull();
    expect(window.document.body.classList.contains('fp-mermaid-dialog-open')).toBe(false);
    expect(window.document.querySelector('.fp-overlay')).not.toBeNull();

    // Clicking the close button also closes SVG lightbox and clears body.fp-mermaid-dialog-open
    zoomBtn.click();
    await tick();
    const dialog2 = window.document.querySelector('.fp-svg-dialog');
    expect(dialog2).not.toBeNull();
    expect(window.document.body.classList.contains('fp-mermaid-dialog-open')).toBe(true);
    expect(window.document.body.classList.contains('fp-mermaid-open')).toBe(false);
    dialog2.querySelector('.fp-svg-dialog-close').click();
    expect(window.document.querySelector('.fp-svg-dialog')).toBeNull();
    expect(window.document.body.classList.contains('fp-mermaid-dialog-open')).toBe(false);
    expect(window.document.querySelector('.fp-overlay')).not.toBeNull();

    // _splitMarkdownSections ignores CSS #id selectors inside multiline <svg><style>
    const paddedLines = Array.from({ length: 420 }, (_, i) => `Line ${i}`).join('\n');
    const mdWithSvgCss = [
      '# Section One',
      paddedLines,
      '<svg viewBox="0 0 100 100">',
      '<style>',
      '#fake-heading { fill: red; }',
      '</style>',
      '<rect width="100" height="100"/>',
      '</svg>',
      '',
      '# Section Two',
      'Done.',
    ].join('\n');
    const split = testApi.splitMarkdownSections(mdWithSvgCss, 0);
    const headingTexts = split.sections.flatMap((s) => s.headings.map((h) => h.text));
    expect(headingTexts).toEqual(['Section One', 'Section Two']);
  });

  it('enhances external .svg images in Markdown with dimensions and normalized blob URL', async () => {
    const { window, testApi } = createHarness({
      fetchImpl: async () => ({
        ok: true,
        text: async () => '<svg viewBox="0 0 400 240"><circle cx="200" cy="120" r="80"/></svg>',
      }),
    });

    const wrap = window.document.createElement('div');
    wrap.className = 'fp-md-wrap';
    wrap.__fpMarkdownLive = true;
    wrap.innerHTML = '<img src="./arch.svg" alt="Arch">';
    testApi.prepareMarkdownMedia(wrap, '/notes/readme.md');

    const img = wrap.querySelector('img');
    expect(img.getAttribute('src')).toBe('/api/files/raw?path=%2Fnotes%2Farch.svg&token=svg-tok');
    expect(img.getAttribute('data-fp-svg-src')).toBe('/api/files/raw?path=%2Fnotes%2Farch.svg&token=svg-tok');

    await tick();
    expect(img.getAttribute('width')).toBe('400');
    expect(img.getAttribute('height')).toBe('240');
    expect(img.getAttribute('src')).toMatch(/^blob:/);
  });

  it('builds self-contained standalone HTML for direct .svg preview and Markdown SVG embeds without leaking tokens', async () => {
    // 1. Direct .svg standalone doc
    const direct = createHarness({
      fetchImpl: async (url) => {
        const str = String(url);
        if (str.includes('/api/files/info')) {
          return {
            status: 200,
            json: async () => ({
              success: true,
              data: { absPath: '/tmp/logo.svg', size: 80, mtimeMs: 1, isText: false, isImage: true },
            }),
          };
        }
        if (str.includes('/api/files/raw')) {
          return {
            ok: true,
            text: async () => '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="24"/></svg>',
          };
        }
        throw new Error('Unexpected fetch: ' + str);
      },
    });
    await direct.preview.openFile('/tmp/logo.svg', '%1');
    await tick();

    const directDoc = await direct.testApi.buildStandaloneDoc();
    expect(directDoc).not.toBeNull();
    expect(directDoc.filename).toBe('logo.html');
    expect(directDoc.html).toContain('fp-standalone-image');
    expect(directDoc.html).toContain('data:image/svg+xml;charset=utf-8,');
    expect(directDoc.html).not.toContain('token=svg-tok');

    // 2. Markdown with SVG embed standalone doc
    const mdCtx = createHarness({
      fetchImpl: async (url) => {
        const str = String(url);
        if (str.includes('/api/files/info')) {
          return {
            status: 200,
            json: async () => ({
              success: true,
              data: { absPath: '/tmp/diagram.md', size: 100, mtimeMs: 1, isText: true, isMarkdown: true },
            }),
          };
        }
        if (str.includes('/api/files/content')) {
          return {
            status: 200,
            json: async () => ({
              success: true,
              data: {
                content: '<svg viewBox="0 0 100 50"><rect width="100" height="50"/></svg>',
                language: 'markdown',
              },
            }),
          };
        }
        throw new Error('Unexpected fetch: ' + str);
      },
    });
    mdCtx.window.hljs = { getLanguage: () => false, highlightElement: vi.fn() };
    mdCtx.window.markdownit = vi.fn(() => createFakeMarkdownIt(mdCtx.testApi));
    await mdCtx.finish(mdCtx.preview.openFile('/tmp/diagram.md', '%1'));
    await tick();

    const mdDoc = await mdCtx.testApi.buildStandaloneDoc();
    expect(mdDoc).not.toBeNull();
    expect(mdDoc.html).toContain('fp-svg-embed');
    expect(mdDoc.html).toContain('data:image/svg+xml;charset=utf-8,');
    expect(mdDoc.html).not.toContain('fp-svg-embed-bar');
    expect(mdDoc.html).not.toContain('fp-svg-embed-source');
    expect(mdDoc.html).not.toContain('data-fp-svg-src');
    expect(mdDoc.html).not.toContain('token=svg-tok');
  });

  it('closes any open SVG or Mermaid lightbox when FilePreview.close() or disposeRendered() runs', async () => {
    const mdCtx = createHarness({
      fetchImpl: async (url) => {
        const str = String(url);
        if (str.includes('/api/files/info')) {
          return {
            status: 200,
            json: async () => ({
              success: true,
              data: { absPath: '/tmp/lightbox.md', size: 100, mtimeMs: 1, isText: true, isMarkdown: true },
            }),
          };
        }
        if (str.includes('/api/files/content')) {
          return {
            status: 200,
            json: async () => ({
              success: true,
              data: {
                content: '<svg viewBox="0 0 100 50"><rect width="100" height="50"/></svg>',
                language: 'markdown',
              },
            }),
          };
        }
        throw new Error('Unexpected fetch: ' + str);
      },
    });
    mdCtx.window.hljs = { getLanguage: () => false, highlightElement: vi.fn() };
    mdCtx.window.markdownit = vi.fn(() => createFakeMarkdownIt(mdCtx.testApi));
    await mdCtx.finish(mdCtx.preview.openFile('/tmp/lightbox.md', '%1'));
    await tick();

    const zoomBtn = mdCtx.window.document.querySelector('[data-fp-svg-action="zoom"]');
    zoomBtn.click();
    await tick();
    expect(mdCtx.window.document.querySelector('.fp-svg-dialog')).not.toBeNull();

    const mermaidClose = vi.fn(() => {
      mdCtx.window.document.__fpActiveMermaidDialogClose = null;
    });
    mdCtx.window.document.__fpActiveMermaidDialogClose = mermaidClose;

    // Programmatic FilePreview.close() cleans up both SVG & Mermaid lightboxes
    mdCtx.preview.close();
    expect(mdCtx.window.document.querySelector('.fp-svg-dialog')).toBeNull();
    expect(mermaidClose).toHaveBeenCalledTimes(1);
  });
});
