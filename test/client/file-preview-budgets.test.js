import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync, existsSync } from 'node:fs';
import { BLOCKS } from '../helpers/blocks.js';

const source = readFileSync('plugins/files/client/js/file-preview.js', 'utf8');
const opened = [];
afterEach(() => opened.splice(0).forEach((window) => {
  window.FilePreview?.close(); window.FilePreview?.closeDocked(); window.close();
}));
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const notebook = (text = 'print(1)') => JSON.stringify({ metadata: { language_info: { name: 'python' } }, cells: [
  { cell_type: 'code', execution_count: null, source: [text], outputs: [] },
] });
const patch = (text) => 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+' + text + '\n';
const diagram = '```mermaid\nflowchart TD\nA-->B\n```';
const diagramSvg = '<svg viewBox="0 0 100 40"><text x="10" y="20">graph</text></svg>';

function sheet(rows = 2, columns = 2, text = 'cell', merges = []) {
  return {
    name: 'Sheet', actualRowCount: rows, rowCount: rows, actualColumnCount: columns, columnCount: columns,
    model: { merges }, getColumn: () => ({}),
    getRow: vi.fn(() => ({ getCell: vi.fn(() => ({ text })) })),
  };
}

async function xlsxFetch(url) {
  const parsed = new URL(url, 'https://panel.test/');
  if (parsed.pathname.endsWith('/info')) return { status: 200, json: async () => ({ success: true, data: {
    absPath: parsed.searchParams.get('path'), isText: false, isXlsx: true, size: 8, mtimeMs: 1,
  } }) };
  if (parsed.pathname.endsWith('/raw')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
  throw new Error('Unexpected fetch: ' + url);
}

function enableDock(context) {
  context.window.document.body.insertAdjacentHTML('beforeend',
    '<div class="ms-app mode-terminal"><main class="ms-main"><div class="terminal-view"></div></main></div>');
  Object.defineProperty(context.window, 'innerWidth', { value: 1440 });
  context.preview.switchDockContext('local', '@0', '1873:1700000000');
}

/** CDN libraries stay offline; the real script/link load events release each renderer. */
function setup({ sheets = [sheet()], fetchImpl } = {}) {
  const dom = new JSDOM('<div id="box"></div>', { url: 'https://panel.test/' });
  const { window } = dom;
  opened.push(window);
  const fetch = vi.fn(fetchImpl || (async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
  const highlight = vi.fn((text) => ({ value: esc(text) }));
  const parse = vi.fn((text) => text);
  window.hljs = { getLanguage: (language) => language !== 'mermaid', highlight, highlightElement: vi.fn() };
  window.mermaid = { initialize: vi.fn(), render: vi.fn(async () => ({ svg: diagramSvg })) };
  window.markdownit = vi.fn((options = {}) => {
    const md = {
      options, inline: { ruler: { before() {}, push() {} } }, core: { ruler: { after() {} } }, parse,
      renderer: { render(text) {
        const fence = /^```(\w+)\n([\s\S]*?)\n```/.exec(text);
        return fence ? '<pre><code class="language-' + fence[1] + '">'
          + (options.highlight?.(fence[2], fence[1]) || esc(fence[2])) + '</code></pre>' : '<p>' + esc(text) + '</p>';
      } },
      render(text) { return md.renderer.render(text); }, use(plugin) { plugin(md); return md; },
    };
    return md;
  });
  const diffHtml = vi.fn((text) => '<pre class="diff2html-result">' + esc(text) + '</pre>');
  window.Diff2Html = { html: diffHtml };
  const workbook = { eachSheet(fn) { sheets.forEach(fn); } };
  const loadWorkbook = vi.fn(async () => workbook);
  window.ExcelJS = { Workbook: class { constructor() { this.xlsx = { load: loadWorkbook }; } } };
  window.Api = { activeServerId: () => 'local', nodeUrl: (_id, path) => path };
  const auth = { headers: () => ({}), wsTokenParam: () => '' };
  new Function('window', 'document', 'fetch', 'Auth', 'Api', BLOCKS + '\nwindow.Blocks = Blocks;\n' + source)(
    window, window.document, fetch, auth, window.Api,
  );
  const loaded = new Set();
  async function finish(promise) {
    for (let round = 0; round < 8; round++) {
      await tick();
      window.document.querySelectorAll('script[src],link[href]').forEach((node) => {
        if (!loaded.has(node)) { loaded.add(node); node.dispatchEvent(new window.Event('load')); }
      });
    }
    return promise;
  }
  const box = window.document.getElementById('box');
  const preview = window.FilePreview;
  const render = (name, content, info = {}) => preview.renderInto(box, {
    name: '/repo/' + name, content, info: { absPath: '/repo/' + name, isText: true, ...info }, versioned: true,
    rawUrl: '/api/git/raw?file=' + name,
  });
  return { window, box, preview, render, finish, fetch, auth, highlight, parse, diffHtml, loadWorkbook };
}

function expectPaged(context, content) {
  const { box } = context;
  expect(box.querySelector('.fp-code-pages')).not.toBeNull();
  const code = box.querySelector('pre > code');
  expect(code.textContent.length).toBeGreaterThan(0);
  expect(code.textContent.length).toBeLessThanOrEqual(4000);
  expect(content.startsWith(code.textContent)).toBe(true);
  expect(box.querySelectorAll('*').length).toBeLessThan(30);
}

describe('shared file preview rendering budgets', () => {
  it.each([
    ['large.md', '```json\n' + 'x'.repeat(70000) + '\n```', { isMarkdown: true }],
    ['large.ipynb', notebook('x'.repeat(70000)), {}],
  ])('pages %s before parsing or highlighting it', async (name, content, info) => {
    const context = setup();
    await context.finish(context.render(name, content, info));
    expectPaged(context, content);
    expect(context.window.markdownit).not.toHaveBeenCalled();
    expect(context.highlight).not.toHaveBeenCalled();
    expect(context.box.querySelector('.blk-nb')).toBeNull();
  });

  it('uses the bounded diff renderer for a large patch even with Diff2Html available', async () => {
    const context = setup();
    await context.finish(context.render('large.patch', patch('x'.repeat(70000))));
    expect(context.diffHtml.mock.calls.length).toBe(0);
    expect(context.box.querySelectorAll('.blk-line')).toHaveLength(2);
    expect(context.box.querySelector('.blk-line-pages')).not.toBeNull();
    expect(context.box.querySelector('.blk-line.is-add .blk-code').textContent.length).toBeLessThanOrEqual(4001);
  });

  it('pages a wide CSV whose cell count exceeds the budget even below the text budget', async () => {
    const content = Array.from({ length: 30 }, () => Array(200).fill('x').join(',')).join('\n');
    const context = setup();
    await context.finish(context.render('wide.csv', content));
    expectPaged(context, content);
    expect(context.box.querySelector('table') === null).toBe(true);
  });

  it('keeps HTML in its sandboxed document preview when its source exceeds the text budget', async () => {
    const context = setup();
    await context.finish(context.render('page.html', '<p>' + 'x'.repeat(70000) + '</p>', { language: 'html' }));
    expect(context.box.querySelector('iframe[sandbox]')).not.toBeNull();
    expect(context.box.querySelector('.fp-code-pages')).toBeNull();
  });
});

describe('decoded Notebook rendering budgets', () => {
  const codeCell = (source = [], outputs = []) => ({ cell_type: 'code', source, outputs });
  const fragments = Array(60).fill('x'.repeat(1000));
  const outputFragments = Array(6).fill('x'.repeat(1000));
  const stream = { output_type: 'stream', text: ['x'] };
  const rich = { output_type: 'display_data', data: { 'text/html': ['<p>small</p>'] } };
  const cases = [
    ['joined code source', () => [codeCell(fragments)]],
    ['joined Markdown source', () => [{ cell_type: 'markdown', source: fragments }]],
    ['joined stream text', () => [codeCell([], [{ output_type: 'stream', text: outputFragments }])]],
    ['joined plain output', () => [codeCell([], [{ output_type: 'display_data', data: { 'text/plain': outputFragments } }])]],
    ['joined HTML output', () => [codeCell([], [{ output_type: 'display_data', data: { 'text/html': outputFragments } }])]],
    ['joined SVG output', () => [codeCell([], [{ output_type: 'display_data', data: { 'image/svg+xml': outputFragments } }])]],
    ['decoded traceback lines', () => [codeCell([], [{ output_type: 'error', traceback: Array(5).fill('x\n'.repeat(250)) }])]],
    ['cell count', () => Array.from({ length: 201 }, () => codeCell())],
    ['total output count', () => [codeCell([], Array(60).fill(stream)), codeCell([], Array(60).fill(stream))]],
    ['rich output count', () => [codeCell([], Array(21).fill(rich))]],
  ];

  it.each(cases)('pages raw JSON when its %s exceeds the decoded budget', async (name, cells) => {
    // Keep the JSON below every shared raw-text threshold so only the decoded guard can catch it.
    const content = name === 'cell count'
      ? '{\n"cells":[\n' + cells().map((cell) => JSON.stringify(cell)).join(',\n') + '\n]\n}'
      : JSON.stringify({ cells: cells() }, null, 2);
    const lines = content.split('\n');
    expect(content.length).toBeLessThan(65536);
    expect(lines.length).toBeLessThanOrEqual(1000);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(4000);
    const context = setup();
    await context.finish(context.render('decoded.ipynb', content));
    expectPaged(context, content);
    expect(context.box.querySelector('.blk-cell, .blk-out, iframe')).toBeNull();
    expect(context.highlight.mock.calls.length).toBe(0);
  });

  it('applies the total decoded text budget before invoking Notebook libraries', async () => {
    const context = setup();
    const renderText = () => { context.box.textContent = 'plain text fallback'; return true; };
    const text = ('x'.repeat(3500) + '\n').repeat(10);
    const renderer = context.window.Blocks.rendererFor('/repo/total.ipynb');
    await context.finish(renderer(context.box, JSON.stringify({ cells: [codeCell([text]), codeCell([text])] }),
      { absPath: '/repo/total.ipynb' }, { readOnly: true, renderText }));
    expect(context.box.textContent).toBe('plain text fallback');
    expect(context.window.markdownit.mock.calls.length).toBe(0);
    expect(context.highlight.mock.calls.length).toBe(0);
  });

  it('shows bounded guidance when a standalone renderer has no text fallback callback', async () => {
    const context = setup();
    const renderer = context.window.Blocks.rendererFor('/repo/decoded.ipynb');
    await context.finish(renderer(context.box, JSON.stringify({ cells: [codeCell(fragments)] }),
      { absPath: '/repo/decoded.ipynb' }, { readOnly: true }));
    expect(context.box.querySelectorAll('.blk-cell, .blk-out, iframe')).toHaveLength(0);
    expect(context.box.textContent.length).toBeGreaterThan(0);
    expect(context.box.textContent.length).toBeLessThan(200);
    expect(context.highlight.mock.calls.length).toBe(0);
  });
});

describe('spreadsheet previews', () => {
  it.each([
    ['grid', () => sheet(101, 50)],
    ['text', () => sheet(20, 10, 'x'.repeat(400))],
    ['long cell', () => sheet(1, 1, 'x'.repeat(4001))],
  ])('offers download instead of mounting an oversized %s', async (_name, makeSheet) => {
    const context = setup({ sheets: [makeSheet()] });
    await context.finish(context.render('large.xlsx', null, { isXlsx: true }));
    expect(context.box.querySelector('table') === null).toBe(true);
    expect([...context.box.querySelectorAll('a,button')].some((node) => /下载/.test(node.textContent))).toBe(true);
  });

  it('clips a large merged range to the preview grid', async () => {
    const context = setup({ sheets: [sheet(2, 2, 'one merge', ['A1:GR1000'])] });
    await context.finish(context.render('merged.xlsx', null, { isXlsx: true }));
    const cell = context.box.querySelector('td');
    expect(cell.rowSpan).toBe(2);
    expect(cell.colSpan).toBe(2);
    expect(context.box.querySelectorAll('td')).toHaveLength(1);
  });

  it('renders each sheet only on its first activation', async () => {
    const first = sheet(), second = sheet();
    second.name = 'Second';
    const context = setup({ sheets: [first, second] });
    await context.finish(context.render('tabs.xlsx', null, { isXlsx: true }));
    expect(first.getRow).toHaveBeenCalled();
    expect(second.getRow).not.toHaveBeenCalled();
    const tabs = context.box.querySelectorAll('.fp-xlsx-tab');
    tabs[1].click();
    expect(second.getRow).toHaveBeenCalled();
    const secondTable = context.box.querySelectorAll('.fp-xlsx-pane')[1].querySelector('table');
    tabs[0].click(); tabs[1].click();
    expect(context.box.querySelectorAll('.fp-xlsx-pane')[1].querySelector('table')).toBe(secondTable);
  });

  it('exports unopened sheets without mounting their tables in the live preview', async () => {
    const first = sheet(2, 2, 'first sheet'), second = sheet(2, 2, 'unopened second sheet');
    second.name = 'Second';
    const context = setup({ sheets: [first, second], fetchImpl: xlsxFetch });
    await context.finish(context.preview.openFile('/repo/tabs.xlsx'));
    const liveSecond = context.window.document.querySelectorAll('.fp-body .fp-xlsx-pane')[1];
    expect(liveSecond.querySelector('table')).toBeNull();
    const exported = new JSDOM((await context.preview._test.buildStandaloneDoc()).html, { url: 'https://export.test/' });
    opened.push(exported.window);
    const exportedSecond = exported.window.document.querySelectorAll('.fp-xlsx-pane')[1];
    expect(exportedSecond.textContent).toContain('unopened second sheet');
    expect(exportedSecond.querySelectorAll('thead th')).toHaveLength(2);
    expect(exportedSecond.querySelectorAll('tbody td')).toHaveLength(2);
    expect(exportedSecond.querySelectorAll('th, td')).toHaveLength(4);
    expect(liveSecond.querySelector('table')).toBeNull();
  });

  it('exports oversized sheet download guidance without live controls, tokens or local paths', async () => {
    const context = setup({ sheets: [sheet(101, 50)], fetchImpl: xlsxFetch });
    context.auth.wsTokenParam = () => 'token=xlsx-private-token';
    const path = '/private/workspace/internal-ledger.xlsx';
    await context.finish(context.preview.openFile(path));
    expect(context.window.document.querySelector('.fp-body .fp-error-download')).not.toBeNull();
    const snapshot = await context.preview._test.buildStandaloneDoc();
    const exported = new JSDOM(snapshot.html, { url: 'https://export.test/' });
    opened.push(exported.window);
    expect(exported.window.document.querySelector('.fp-error-download')).toBeNull();
    expect(exported.window.document.body.textContent).toContain('下载');
    expect(snapshot.html.includes('xlsx-private-token')).toBe(false);
    expect(snapshot.html.includes(path)).toBe(false);
    expect(snapshot.html.includes(encodeURIComponent(path))).toBe(false);
    expect(snapshot.html.includes('/api/files/raw')).toBe(false);
  });

  it('can draw an unopened sheet after the dock is hidden and restored', async () => {
    const first = sheet(2, 2, 'first sheet'), second = sheet(2, 2, 'restored second sheet');
    second.name = 'Second';
    const context = setup({ sheets: [first, second], fetchImpl: xlsxFetch });
    enableDock(context);
    await context.finish(context.preview.openFile('/repo/restored.xlsx'));
    context.window.document.querySelector('.fp-btn-placement').click();
    const secondPane = context.window.document.querySelectorAll('.fp-dock .fp-xlsx-pane')[1];
    expect(secondPane.querySelector('table')).toBeNull();
    context.preview.blockDock.hide();
    expect(context.window.document.querySelector('.fp-dock')).toBeNull();
    context.window.document.querySelector('.fp-dock-restore').click();
    context.window.document.querySelectorAll('.fp-dock .fp-xlsx-tab')[1].click();
    expect(secondPane.textContent).toContain('restored second sheet');
    expect(secondPane.querySelectorAll('thead th')).toHaveLength(2);
    expect(secondPane.querySelectorAll('tbody td')).toHaveLength(2);
    expect(secondPane.querySelectorAll('th, td')).toHaveLength(4);
  });

  it('guards XLSX cell font contrast without fill across dark/light schemes, renders sticky thead, wires sheet aria-controls, and handles filter popover ergonomics', async () => {
    const styledSheet = {
      name: 'Contrast',
      actualRowCount: 4,
      rowCount: 4,
      actualColumnCount: 2,
      columnCount: 2,
      model: { merges: [] },
      getColumn: () => ({}),
      getRow: vi.fn((r) => ({
        getCell: vi.fn((c) => {
          if (r === 1) return { text: c === 1 ? 'Item' : 'Note', font: { bold: true, color: { argb: 'FF000000' } } };
          if (r === 2 && c === 1) return { text: 'Alpha', font: { color: { argb: 'FF000000' } } };
          if (r === 2 && c === 2) return { text: 'White', font: { color: { argb: 'FFFFFFFF' } } };
          if (r === 3 && c === 1) return { text: 'Beta', font: { color: { argb: 'FF000000' } }, fill: { type: 'pattern', fgColor: { argb: 'FFFFFF00' } } };
          if (r === 3 && c === 2) return { text: 'Red', font: { color: { argb: 'FFFF0000' } } };
          return { text: c === 1 ? 'Gamma' : 'Plain' };
        }),
      })),
    };
    const secondSheet = sheet(2, 2, 'other');
    secondSheet.name = 'Second';

    // Dark scheme (default): #000000 without fill is stripped; #FFFFFF and #FF0000 kept; #000000 WITH yellow fill kept.
    const darkCtx = setup({ sheets: [styledSheet, secondSheet] });
    await darkCtx.finish(darkCtx.render('contrast.xlsx', null, { isXlsx: true }));
    const tabs = darkCtx.box.querySelectorAll('.fp-xlsx-tab');
    const panes = darkCtx.box.querySelectorAll('.fp-xlsx-pane');
    expect(tabs[0].getAttribute('aria-controls')).toBe(panes[0].id);
    expect(panes[0].getAttribute('aria-labelledby')).toBe(tabs[0].id);

    const ths = darkCtx.box.querySelectorAll('.fp-xlsx-table thead th');
    expect(ths).toHaveLength(2);
    expect(ths[0].getAttribute('style') || '').not.toContain('#000000');
    const bodyTds = darkCtx.box.querySelectorAll('.fp-xlsx-table tbody td');
    expect(bodyTds[0].getAttribute('style') || '').not.toContain('#000000'); // dark-on-dark stripped
    expect(bodyTds[1].getAttribute('style') || '').toContain('color:#FFFFFF'); // white on dark kept
    expect(bodyTds[2].getAttribute('style') || '').toContain('background:#FFFF00');
    expect(bodyTds[2].getAttribute('style') || '').toContain('color:#000000'); // explicit bg keeps black text
    expect(bodyTds[3].getAttribute('style') || '').toContain('color:#FF0000'); // vivid red kept

    // Global table search has aria-label
    const globalSearch = darkCtx.box.querySelector('.fp-table-search-input');
    expect(globalSearch.getAttribute('aria-label')).toBeTruthy();

    // Column filter popover: search aria-label, top clamp >= 8, filtered "全选", reset action, scroll & resize close
    const filterBtn = ths[0].querySelector('.fp-colfilter-btn');
    filterBtn.getBoundingClientRect = () => ({ left: 10, bottom: -50, top: -70, width: 18, height: 18 });
    filterBtn.click();
    const pop = darkCtx.window.document.querySelector('.fp-colfilter-pop');
    expect(pop).not.toBeNull();
    expect(parseFloat(pop.style.top)).toBeGreaterThanOrEqual(8);
    const popSearch = pop.querySelector('.fp-colfilter-search');
    expect(popSearch.getAttribute('aria-label')).toBeTruthy();

    // Search "al" -> only "Alpha" visible; uncheck filtered "全选" unchecks only Alpha (Beta & Gamma remain)
    popSearch.value = 'al';
    popSearch.dispatchEvent(new darkCtx.window.Event('input', { bubbles: true }));
    const allCb = pop.querySelector('.fp-colfilter-all input[type="checkbox"]');
    allCb.checked = false;
    allCb.dispatchEvent(new darkCtx.window.Event('change', { bubbles: true }));
    const dataRows = [...darkCtx.box.querySelectorAll('.fp-xlsx-table tbody tr')];
    expect(dataRows[0].style.display).toBe('none'); // Alpha hidden
    expect(dataRows[1].style.display).toBe(''); // Beta visible
    expect(dataRows[2].style.display).toBe(''); // Gamma visible
    expect(filterBtn.classList.contains('active')).toBe(true);

    // Reset button restores all rows and clears filter search
    const resetBtn = pop.querySelector('.fp-colfilter-reset');
    expect(resetBtn).not.toBeNull();
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click();
    expect(popSearch.value).toBe('');
    expect(dataRows.every((r) => r.style.display === '')).toBe(true);
    expect(filterBtn.classList.contains('active')).toBe(false);

    // Scrolling .fp-xlsx-panes closes the popover automatically
    darkCtx.box.querySelector('.fp-xlsx-panes').dispatchEvent(new darkCtx.window.Event('scroll'));
    expect(darkCtx.window.document.querySelector('.fp-colfilter-pop')).toBeNull();

    // Window resize also closes an open popover automatically
    filterBtn.click();
    expect(darkCtx.window.document.querySelector('.fp-colfilter-pop')).not.toBeNull();
    darkCtx.window.dispatchEvent(new darkCtx.window.Event('resize'));
    expect(darkCtx.window.document.querySelector('.fp-colfilter-pop')).toBeNull();

    // Light scheme: #FFFFFF without fill is stripped while #000000 is preserved
    const lightCtx = setup({ sheets: [styledSheet] });
    lightCtx.window.document.documentElement.setAttribute('data-color-scheme', 'light');
    await lightCtx.finish(lightCtx.render('contrast-light.xlsx', null, { isXlsx: true }));
    const lightTds = lightCtx.box.querySelectorAll('.fp-xlsx-table tbody td');
    expect(lightTds[0].getAttribute('style') || '').toContain('color:#000000'); // black on light kept
    expect(lightTds[1].getAttribute('style') || '').not.toContain('#FFFFFF'); // white-on-light stripped
  });
});

describe('Mermaid preview lifetime', () => {
  it('finishes drawing after font readiness while its dock is hidden and restored', async () => {
    let fontsReady;
    const context = setup({ fetchImpl: async (url) => ({ status: 200, json: async () => ({ success: true, data:
      url.includes('/info?') ? { absPath: '/repo/graph.md', isText: true, isMarkdown: true, size: diagram.length, mtimeMs: 1 }
        : { content: diagram, language: 'markdown' },
    }) }) });
    Object.defineProperty(context.window.document, 'fonts', { value: {
      ready: new Promise((resolve) => { fontsReady = resolve; }),
    } });
    enableDock(context);
    await context.finish(context.preview.openFile('/repo/graph.md'));
    expect(context.window.document.querySelector('code.language-mermaid')).not.toBeNull();
    context.window.document.querySelector('.fp-btn-placement').click();
    context.preview.blockDock.hide();
    context.window.document.querySelector('.fp-dock-restore').click();
    fontsReady();
    await tick();
    expect(context.window.document.querySelector('.fp-dock .fp-mermaid-canvas svg')).not.toBeNull();
    context.window.document.querySelector('.fp-mermaid-open').click();
    expect(context.window.document.querySelector('.fp-mermaid-dialog')).not.toBeNull();
  });

  it('ignores a diagram result after the actual preview is disposed', async () => {
    let release;
    const context = setup();
    context.window.mermaid.render.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    await context.finish(context.render('graph.md', diagram, { isMarkdown: true }));
    const wrap = context.box.querySelector('.fp-md-wrap');
    expect(wrap.querySelector('.mermaid')).not.toBeNull();
    context.preview.disposeRendered(context.box);
    release({ svg: diagramSvg });
    await tick();
    expect(wrap.querySelector('svg')).toBeNull();
    expect(wrap.querySelector('.fp-mermaid-open')).toBeNull();
  });
});

describe('cancelled asynchronous file previews', () => {
  it.each([
    ['Markdown', 'small.md', '```json\n{}\n```', { isMarkdown: true }],
    ['Notebook', 'small.ipynb', notebook(), {}],
    ['patch', 'small.patch', patch('new'), {}],
  ])('does no late %s rendering after its box is replaced', async (_kind, name, content, info) => {
    const context = setup();
    const first = context.render(name, content, info);
    await tick();
    await context.render('new.png', null, { isImage: true });
    await expect(context.finish(first)).resolves.toBe(false);
    expect(context.window.markdownit).not.toHaveBeenCalled();
    expect(context.highlight).not.toHaveBeenCalled();
    expect(context.diffHtml).not.toHaveBeenCalled();
    expect(context.box.querySelector('img')).not.toBeNull();
  });

  it('invalidates a pending content read when the preview is disposed', async () => {
    let release;
    const context = setup();
    const pending = context.preview.renderInto(context.box, { name: '/repo/read.js', info: { isText: true },
      loadContent: () => new Promise((resolve) => { release = resolve; }),
    });
    await tick();
    context.preview.disposeRendered(context.box);
    release({ content: 'const n = 1;', language: 'javascript' });
    await expect(context.finish(pending)).resolves.toBe(false);
    expect(context.highlight).not.toHaveBeenCalled();
    expect(context.box.querySelector('code')).toBeNull();
  });

  it('does not parse an XLSX response that arrives after disposal', async () => {
    let release;
    const context = setup({ fetchImpl: () => new Promise((resolve) => { release = resolve; }) });
    const pending = context.render('late.xlsx', null, { isXlsx: true });
    await tick();
    context.preview.disposeRendered(context.box);
    release({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    await expect(context.finish(pending)).resolves.toBe(false);
    expect(context.loadWorkbook).not.toHaveBeenCalled();
    expect(context.box.querySelector('table')).toBeNull();
  });

  it('shows a read-only Notebook without a run action for the file on disk', async () => {
    const context = setup();
    await context.finish(context.render('old.ipynb', notebook()));
    expect(context.box.querySelector('.blk-cell code').textContent).toBe('print(1)');
    expect([...context.box.querySelectorAll('button')].some((node) => /运行/.test(node.textContent))).toBe(false);
  });

  it('keeps the run action for an ordinary Notebook preview', async () => {
    const context = setup();
    const renderer = context.window.Blocks.rendererFor('/repo/current.ipynb');
    await context.finish(renderer(context.box, notebook(), { absPath: '/repo/current.ipynb' }, { readOnly: false }));
    expect(context.box.querySelector('.blk-cell code').textContent).toBe('print(1)');
    expect([...context.box.querySelectorAll('button')].some((node) => /运行/.test(node.textContent))).toBe(true);
  });
});

function setupRichMarkdown({ withObserver = false, withReviewNotes = false } = {}) {
  const context = setup();
  const { window, highlight } = context;
  const observers = [];
  if (withObserver) {
    window.IntersectionObserver = class {
      constructor(cb, options) {
        this.cb = cb;
        this.options = options;
        this.targets = new Set();
        this.disconnected = false;
        observers.push(this);
      }
      observe(el) { this.targets.add(el); }
      unobserve(el) { this.targets.delete(el); }
      disconnect() { this.disconnected = true; this.targets.clear(); }
      trigger(targets) {
        this.cb(targets.map((target) => ({ target, isIntersecting: true })), this);
      }
    };
  }
  if (withReviewNotes) {
    window.ReviewNotes = {
      addNote: vi.fn((note) => ({ id: 'n1', ...note })),
      injectToTerminal: vi.fn(async () => true),
    };
  }
  const makeToken = (type, level, map, extra = {}) => ({
    type,
    level,
    map,
    attrs: [],
    attrSet(k, v) {
      const pair = this.attrs.find((a) => a[0] === k);
      if (pair) pair[1] = v;
      else this.attrs.push([k, v]);
    },
    attrGet(k) {
      const pair = this.attrs.find((a) => a[0] === k);
      return pair ? pair[1] : null;
    },
    ...extra,
  });
  window.markdownit = vi.fn((options = {}) => ({
    options,
    inline: { ruler: { before() {}, push() {} } },
    core: { ruler: { after() {} } },
    use(plugin) { plugin(this); return this; },
    parse(text, env) {
      const lines = String(text || '').split(/\r?\n/);
      const tokens = [];
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        const fence = /^```(\w*)$/.exec(line);
        if (fence) {
          const lang = fence[1];
          const start = i;
          i++;
          const body = [];
          while (i < lines.length && !/^```$/.test(lines[i])) {
            body.push(lines[i]);
            i++;
          }
          tokens.push(makeToken('fence', 0, [start, i + 1], { lang, body: body.join('\n') }));
          i++;
          continue;
        }
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
          tokens.push(makeToken('heading_open', 0, [i, i + 1], { tag: 'h' + heading[1].length, text: heading[2] }));
          i++;
          continue;
        }
        if (line.trim()) {
          tokens.push(makeToken('paragraph_open', 0, [i, i + 1], { text: line, env }));
        }
        i++;
      }
      return tokens;
    },
    renderer: {
      render(tokens, opts, env) {
        return tokens.map((tok) => {
          const lineAttr = tok.attrGet('data-fp-source-line')
            ? ' data-fp-source-line="' + tok.attrGet('data-fp-source-line') + '"'
            : '';
          if (tok.type === 'fence') {
            if (tok.lang === 'mermaid') {
              return '<pre><code class="language-mermaid">' + esc(tok.body) + '</code></pre>';
            }
            const highlighted = opts.highlight?.(tok.body, tok.lang);
            return '<pre><code class="language-' + esc(tok.lang) + '">' + (highlighted || esc(tok.body)) + '</code></pre>';
          }
          if (tok.type === 'heading_open') {
            return '<' + tok.tag + lineAttr + '>' + esc(tok.text) + '</' + tok.tag + '>';
          }
          const refLink = /\[([^\]]+)\]\[([^\]]+)\]/.exec(tok.text);
          if (refLink) {
            const def = env?.references?.[refLink[2].trim().replace(/\s+/g, ' ').toUpperCase()];
            if (def) {
              return '<p' + lineAttr + '><a href="' + esc(def.href) + '">' + esc(refLink[1]) + '</a></p>';
            }
          }
          return '<p' + lineAttr + '>' + esc(tok.text) + '</p>';
        }).join('');
      },
    },
  }));
  return { ...context, observers, highlight };
}

function buildLongMarkdown({ sections = 10, bodyRepeat = 42, includeMermaid = false, includeRefLink = false } = {}) {
  const parts = ['---\ntitle: Long Doc\n---\n', '# Master Plan\n'];
  for (let i = 1; i <= sections; i++) {
    parts.push(`## Section ${i}\n`);
    parts.push(`Intro for section ${i}.\n`);
    if (includeMermaid && (i === 1 || i === 5 || i === 8)) {
      parts.push('```mermaid\nflowchart TD\nA' + i + '-->B' + i + '\n```\n');
    }
    if (includeRefLink && i === sections) {
      parts.push('See [reference][shared-ref] here.\n');
    }
    for (let j = 0; j < bodyRepeat; j++) {
      parts.push(`Paragraph ${i}.${j}: ` + 'detail '.repeat(24) + '\n');
    }
  }
  if (includeRefLink) {
    parts.push('\n[shared-ref]: https://example.com/shared\n');
  }
  return parts.join('\n');
}

describe('progressive Markdown budgets and lazy rendering', () => {
  it('splits Markdown sections without breaking inside code fences or math blocks and carries line offsets and references', () => {
    const context = setupRichMarkdown();
    const { splitMarkdownSections } = context.preview._test;
    const body = [
      '# Intro',
      'First paragraph.',
      '```markdown',
      '## Heading Inside Backtick Fence',
      '```',
      '~~~markdown',
      '## Heading Inside Tilde Fence',
      '~~~',
      '$$',
      '## Heading Inside Math',
      '$$',
      '## Real Section',
      'See [doc][My Ref].',
      '## Real Section',
      'Duplicate title.',
      '[my ref]: https://example.com/ref "Ref"',
    ].join('\n');
    const split = splitMarkdownSections(body, 5);
    expect(split.sections).toHaveLength(3);
    expect(split.sections.map((s) => s.title)).toEqual(['Intro', 'Real Section', 'Real Section']);
    expect(split.sections.map((s) => s.lineOffset)).toEqual([5, 16, 18]);
    expect(split.sections.map((s) => s.titleId)).toEqual(['intro', 'real-section', 'real-section-1']);
    expect(split.references['MY REF']).toEqual({ href: 'https://example.com/ref', title: 'Ref' });
  });

  it('renders long Markdown (~80KB) progressively instead of paging as plain text', async () => {
    const content = buildLongMarkdown({ sections: 10, bodyRepeat: 40, includeRefLink: true });
    expect(content.length).toBeGreaterThan(65536);
    const context = setupRichMarkdown({ withObserver: true });
    await context.finish(context.render('long-plan.md', content, { isMarkdown: true }));
    expect(context.box.querySelector('.fp-code-pages')).toBeNull();
    expect(context.box.querySelector('.fp-md-wrap')).not.toBeNull();
    expect(context.box.querySelector('.fp-md-outline')).not.toBeNull();
    const sections = [...context.box.querySelectorAll('.fp-md-section')];
    expect(sections.length).toBeGreaterThan(4);
    expect(sections[0].classList.contains('is-pending')).toBe(false);
    expect(sections.at(-1).classList.contains('is-pending')).toBe(true);
    expect(context.box.querySelectorAll('.fp-md-section.is-pending').length).toBeGreaterThan(0);

    const planPath = '/Users/massachusetts/projects/tmux-web-panel/.anymux/docs/orca-tern-ux-porting-plan.md';
    if (existsSync(planPath)) {
      const realPlan = readFileSync(planPath, 'utf8');
      expect(context.preview._test.needsMarkdownPaging(realPlan)).toBe(false);
    }
  });

  it('hydrates pending sections when IntersectionObserver fires and disconnects on dispose', async () => {
    const content = buildLongMarkdown({ sections: 8, bodyRepeat: 40, includeRefLink: true });
    const context = setupRichMarkdown({ withObserver: true });
    await context.finish(context.render('lazy.md', content, { isMarkdown: true }));
    const sectionObserver = context.observers.find((obs) => [...obs.targets].some((el) => el.classList?.contains('fp-md-section')));
    expect(sectionObserver).toBeTruthy();
    const pending = [...context.box.querySelectorAll('.fp-md-section.is-pending')];
    const lastPending = pending.at(-1);
    sectionObserver.trigger([lastPending]);
    expect(lastPending.classList.contains('is-pending')).toBe(false);
    expect(lastPending.querySelector('a')?.getAttribute('href')).toBe('https://example.com/shared');
    context.preview.disposeRendered(context.box);
    expect(sectionObserver.disconnected).toBe(true);
  });

  it('hydrates target pending section on heading anchor navigation', async () => {
    const content = buildLongMarkdown({ sections: 8, bodyRepeat: 40 })
      + '\n\n## Section 8\n\nDuplicate trailing section.\n';
    const context = setupRichMarkdown({ withObserver: true });
    await context.finish(context.render('anchors.md', content, { isMarkdown: true }));
    const sections = context.box.querySelectorAll('.fp-md-section');
    const targetSec = sections[8];
    const dupSec = sections[9];
    expect(targetSec.classList.contains('is-pending')).toBe(true);
    expect(dupSec.classList.contains('is-pending')).toBe(true);
    const wrap = context.box.querySelector('.fp-md-wrap');
    const jumped = context.preview._test.scrollMarkdownHeading(wrap, 'Section 8');
    expect(jumped).toBe(true);
    expect(targetSec.classList.contains('is-pending')).toBe(false);
    expect(targetSec.querySelector('h2')?.id).toBe('section-8');

    const dupLink = [...context.box.querySelectorAll('.fp-md-outline-link')].at(-1);
    expect(dupLink.getAttribute('href')).toBe('#section-8-1');
    dupLink.click();
    expect(dupSec.classList.contains('is-pending')).toBe(false);
    expect(dupSec.querySelector('h2')?.id).toBe('section-8-1');
  });

  it('exports all pending sections in buildStandaloneDoc without mutating live pending DOM', async () => {
    const content = buildLongMarkdown({ sections: 8, bodyRepeat: 40 });
    const context = setupRichMarkdown({ withObserver: true, withReviewNotes: true });
    context.window.fetch = vi.fn(async (url) => {
      const parsed = new URL(url, 'https://panel.test/');
      if (parsed.pathname.endsWith('/info')) {
        return { status: 200, json: async () => ({ success: true, data: {
          absPath: '/repo/long.md', isText: true, isMarkdown: true, size: content.length, mtimeMs: 1,
        } }) };
      }
      if (parsed.pathname.endsWith('/content')) {
        return { status: 200, json: async () => ({ success: true, data: { content, language: 'markdown' } }) };
      }
      throw new Error('Unexpected fetch: ' + url);
    });
    // Replace global fetch inside preview closure by testing via setupRichMarkdown helper with custom fetch.
    const custom = setup({ fetchImpl: context.window.fetch });
    custom.window.markdownit = context.window.markdownit;
    custom.window.IntersectionObserver = context.window.IntersectionObserver;
    custom.window.ReviewNotes = context.window.ReviewNotes;
    await custom.finish(custom.preview.openFile('/repo/long.md'));
    const livePendingBefore = custom.window.document.querySelectorAll('.fp-md-wrap .fp-md-section.is-pending').length;
    expect(livePendingBefore).toBeGreaterThan(0);

    const exported = new JSDOM((await custom.preview._test.buildStandaloneDoc()).html, { url: 'https://export.test/' });
    opened.push(exported.window);
    expect(exported.window.document.querySelectorAll('.fp-md-section.is-pending')).toHaveLength(0);
    expect(exported.window.document.querySelector('.fp-md-outline')).toBeNull();
    expect(exported.window.document.querySelector('.fp-md-note-btn')).toBeNull();
    expect(exported.window.document.body.textContent).toContain('Section 8');
    expect(custom.window.document.querySelectorAll('.fp-md-wrap .fp-md-section.is-pending')).toHaveLength(livePendingBefore);
  });

  it('skips hljs highlighting for oversized code fences while keeping normal fences highlighted', async () => {
    const bigBlock = Array(20).fill('a'.repeat(900)).join('\n');
    const longLineBlock = 'b'.repeat(2500);
    const md = [
      '# Doc',
      '```js\nconst ok = 1;\n```',
      '```json\n' + bigBlock + '\n```',
      '```json\n' + longLineBlock + '\n```',
    ].join('\n\n');
    const context = setupRichMarkdown();
    await context.finish(context.render('mixed-code.md', md, { isMarkdown: true }));
    expect(context.highlight).toHaveBeenCalledTimes(1);
    expect(context.highlight.mock.calls[0][0]).toBe('const ok = 1;');
  });

  it('lazy-observes Mermaid diagrams and renders queued diagrams serially (concurrency = 1)', async () => {
    const content = buildLongMarkdown({ sections: 8, bodyRepeat: 40, includeMermaid: true });
    const context = setupRichMarkdown({ withObserver: true });
    const pendingRenders = [];
    context.window.mermaid.render.mockImplementation((id, code) => new Promise((resolve) => {
      pendingRenders.push({ id, code, resolve });
    }));

    await context.finish(context.render('diagrams.md', content, { isMarkdown: true }));
    // Section 1 is mounted initially, Section 5 and 8 are pending -> mermaid script is not even loaded yet.
    expect(context.window.document.querySelector('script[src*="mermaid"]')).toBeNull();
    expect(context.window.mermaid.render).not.toHaveBeenCalled();

    const mmdObserver = context.observers.find((obs) => [...obs.targets].some((el) => el.querySelector?.('code.language-mermaid')));
    expect(mmdObserver).toBeTruthy();
    const secObserver = context.observers.find((obs) => [...obs.targets].some((el) => el.classList?.contains('fp-md-section')));

    // Hydrate section 5 (contains 2nd mermaid) and trigger both diagrams into viewport together.
    const sec5 = context.box.querySelectorAll('.fp-md-section')[5];
    secObserver.trigger([sec5]);
    const hosts = [...context.box.querySelectorAll('pre')].filter((pre) => pre.querySelector('code.language-mermaid'));
    expect(hosts).toHaveLength(2);
    mmdObserver.trigger(hosts);
    await tick();
    const mmdScript = context.window.document.querySelector('script[src*="mermaid"]');
    expect(mmdScript).not.toBeNull();
    mmdScript.dispatchEvent(new context.window.Event('load'));

    await tick();
    // Strict concurrency = 1: only first diagram starts until resolved.
    expect(pendingRenders).toHaveLength(1);
    pendingRenders[0].resolve({ svg: diagramSvg });
    await tick();
    expect(pendingRenders).toHaveLength(2);
    pendingRenders[1].resolve({ svg: diagramSvg });
    await tick();
    expect(context.box.querySelectorAll('.fp-mermaid-canvas svg')).toHaveLength(2);
  });

  it('delegates ReviewNotes +批注 button to a single hovered block with accurate global line numbers', async () => {
    const content = buildLongMarkdown({ sections: 8, bodyRepeat: 40 });
    const observers = [];
    const custom = setup({
      fetchImpl: async (url) => {
        const parsed = new URL(url, 'https://panel.test/');
        if (parsed.pathname.endsWith('/info')) {
          return { status: 200, json: async () => ({ success: true, data: {
            absPath: '/repo/notes.md', isText: true, isMarkdown: true, size: content.length, mtimeMs: 1,
          } }) };
        }
        if (parsed.pathname.endsWith('/content')) {
          return { status: 200, json: async () => ({ success: true, data: { content, language: 'markdown' } }) };
        }
        throw new Error('Unexpected fetch: ' + url);
      },
    });
    const rich = setupRichMarkdown({ withObserver: true, withReviewNotes: true });
    custom.window.markdownit = rich.window.markdownit;
    custom.window.ReviewNotes = rich.window.ReviewNotes;
    custom.window.IntersectionObserver = class extends rich.window.IntersectionObserver {
      constructor(cb, options) {
        super(cb, options);
        observers.push(this);
      }
    };

    await custom.finish(custom.preview.openFile('/repo/notes.md', '%1'));
    const wrap = custom.window.document.querySelector('.fp-md-wrap');
    expect(wrap.querySelectorAll('.fp-md-note-btn')).toHaveLength(0);

    const secObserver = observers.find((obs) => [...obs.targets].some((el) => el.classList?.contains('fp-md-section')));
    const sec6 = wrap.querySelectorAll('.fp-md-section')[6];
    secObserver.trigger([sec6]);

    const heading = sec6.querySelector('h2[data-fp-source-line]');
    expect(heading).not.toBeNull();
    const expectedLine = Number(heading.getAttribute('data-fp-source-line'));
    expect(expectedLine).toBeGreaterThan(200);

    heading.dispatchEvent(new custom.window.MouseEvent('mouseover', { bubbles: true }));
    expect(wrap.querySelectorAll('.fp-md-note-btn')).toHaveLength(1);
    expect(heading.querySelector('.fp-md-note-btn')).not.toBeNull();

    heading.querySelector('.fp-md-note-btn').click();
    const editor = wrap.querySelector('.fp-md-note-editor');
    expect(editor).not.toBeNull();
    editor.querySelector('textarea').value = 'Check section 6';
    editor.dispatchEvent(new custom.window.Event('submit', { bubbles: true, cancelable: true }));
    expect(custom.window.ReviewNotes.addNote).toHaveBeenCalledWith(expect.objectContaining({
      startLine: expectedLine,
      endLine: expectedLine,
      comment: 'Check section 6',
    }));

    wrap.dispatchEvent(new custom.window.MouseEvent('mouseleave', { bubbles: false }));
    expect(wrap.querySelectorAll('.fp-md-note-btn')).toHaveLength(0);
  });

  it('still pages oversized Markdown exceeding hard limits (>512K, >8000 lines, or >8000-char line)', async () => {
    const overChars = '# Title\n\n' + 'x '.repeat(270000);
    const overLines = Array.from({ length: 8005 }, (_, i) => `line ${i}`).join('\n');
    const overLineLen = '# Title\n\n' + 'z'.repeat(8001);
    for (const sample of [overChars, overLines, overLineLen]) {
      const context = setupRichMarkdown();
      await context.finish(context.render('huge.md', sample, { isMarkdown: true }));
      expect(context.box.querySelector('.fp-code-pages')).not.toBeNull();
      expect(context.window.markdownit).not.toHaveBeenCalled();
      expect(context.highlight).not.toHaveBeenCalled();
    }
  });

  it('auto-closes flex-shell outline popover on jump, outside click, and Escape without closing the preview modal, and tracks scroll/top state', async () => {
    const content = buildLongMarkdown({ sections: 8, bodyRepeat: 40 });
    const rich = setupRichMarkdown({ withObserver: true });
    const custom = setup({
      fetchImpl: async (url) => {
        const parsed = new URL(url, 'https://panel.test/');
        if (parsed.pathname.endsWith('/info')) {
          return { status: 200, json: async () => ({ success: true, data: {
            absPath: '/repo/sticky-outline.md', isText: true, isMarkdown: true, size: content.length, mtimeMs: 1,
          } }) };
        }
        if (parsed.pathname.endsWith('/content')) {
          return { status: 200, json: async () => ({ success: true, data: { content, language: 'markdown' } }) };
        }
        throw new Error('Unexpected fetch: ' + url);
      },
    });
    custom.window.markdownit = rich.window.markdownit;
    custom.window.IntersectionObserver = rich.window.IntersectionObserver;
    await custom.finish(custom.preview.openFile('/repo/sticky-outline.md', '%1'));

    const modal = custom.window.document.querySelector('.fp-modal');
    const header = modal.querySelector('.fp-header');
    const shell = custom.window.document.querySelector('.fp-md-shell');
    const wrap = custom.window.document.querySelector('.fp-md-wrap');
    const outline = header.querySelector('.fp-md-outline');
    const popover = shell.querySelector('.fp-md-outline-popover');
    const toggleBtn = outline.querySelector('.fp-md-outline-toggle');
    const topBtn = outline.querySelector('.fp-md-outline-top');
    const progressFill = shell.querySelector('.fp-md-outline-progress-fill');

    expect(modal.classList.contains('fp-has-header-outline')).toBe(true);
    expect(shell.classList.contains('fp-has-outline')).toBe(true);
    expect(shell.classList.contains('fp-outline-hosted')).toBe(true);
    expect(wrap.classList.contains('fp-has-outline')).toBe(true);
    expect(header.contains(outline)).toBe(true);
    expect(wrap.contains(outline)).toBe(false);
    expect(wrap.contains(popover)).toBe(false);
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(topBtn.hidden).toBe(true);

    // Clicking the toggle opens the popover with parent directory context; clicking a link closes it, hydrates section 8, and updates bar state.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    const ctxEl = popover.querySelector('.fp-md-outline-popover-ctx');
    expect(ctxEl.hidden).toBe(false);
    expect(ctxEl.textContent).toContain('/repo');
    const targetLink = [...popover.querySelectorAll('.fp-md-outline-link')].find((a) => a.textContent === 'Section 8');
    targetLink.click();
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(wrap.querySelectorAll('.fp-md-section')[8].classList.contains('is-pending')).toBe(false);
    expect(outline.querySelector('.fp-md-outline-current').textContent).toBe('Section 8');
    expect(outline.querySelector('.fp-md-outline-count').textContent).toMatch(/\/ 9$/);

    // Outside mousedown closes open popover.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    custom.window.document.body.dispatchEvent(new custom.window.MouseEvent('mousedown', { bubbles: true }));
    expect(popover.hidden).toBe(true);

    // Escape closes open popover WITHOUT closing the preview modal overlay.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    custom.window.document.dispatchEvent(new custom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(popover.hidden).toBe(true);
    expect(custom.window.document.querySelector('.fp-overlay')).not.toBeNull();

    // Scrolling past 180px reveals the top button and updates the reading progress bar; clicking top resets scrollTop.
    Object.defineProperty(wrap, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(wrap, 'clientHeight', { value: 400, configurable: true });
    wrap.scrollTop = 450;
    wrap.dispatchEvent(new custom.window.Event('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    expect(topBtn.hidden).toBe(false);
    expect(progressFill.style.transform).toContain('scaleX(');
    expect(progressFill.style.transform).not.toBe('scaleX(0)');
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    topBtn.click();
    expect(wrap.scrollTop).toBe(0);
    expect(popover.hidden).toBe(true);
    expect(topBtn.hidden).toBe(true);

    // Disposing removes hosted outline from .fp-header and clears fp-has-header-outline.
    custom.preview.disposeRendered(modal);
    expect(header.querySelector('.fp-md-outline')).toBeNull();
    expect(modal.classList.contains('fp-has-header-outline')).toBe(false);

    custom.preview.close();
    expect(custom.window.document.querySelector('.fp-overlay')).toBeNull();
  });

  it('attaches flex-shell outline to medium single-render Markdown with 4+ headings and cleans up on dispose', async () => {
    const md = '# Overview\n\n## Alpha\n\nText A\n\n## Beta\n\nText B\n\n## Gamma\n\nText C\n';
    const context = setupRichMarkdown();
    await context.finish(context.render('medium.md', md, { isMarkdown: true }));
    const shell = context.box.querySelector('.fp-md-shell');
    const wrap = context.box.querySelector('.fp-md-wrap');
    expect(shell.classList.contains('fp-has-outline')).toBe(true);
    expect(wrap.classList.contains('fp-has-outline')).toBe(true);
    const outline = shell.querySelector('.fp-md-outline');
    const popover = shell.querySelector('.fp-md-outline-popover');
    const toggleBtn = outline.querySelector('.fp-md-outline-toggle');
    expect(outline).not.toBeNull();
    expect(wrap.contains(outline)).toBe(false);
    expect(outline.querySelector('.fp-md-outline-expand')).toBeNull();
    expect([...popover.querySelectorAll('.fp-md-outline-link')].map((a) => a.textContent)).toEqual([
      'Overview', 'Alpha', 'Beta', 'Gamma',
    ]);

    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    context.preview.disposeRendered(context.box);
    // Document listeners were removed; Escape / mousedown no longer touch disposed outline.
    context.window.document.body.dispatchEvent(new context.window.MouseEvent('mousedown', { bubbles: true }));
    expect(popover.hidden).toBe(false);
  });

  it('keeps collapsed outline translucent and expanded popover solid, and aligns jumped headings cleanly with highlight', async () => {
    const workspaceCss = readFileSync('plugins/files/client/css/file-preview-workspace.css', 'utf8');
    expect(workspaceCss).toMatch(/html:is\(\[data-native-transparency\], \[data-wallpaper-active\]\) \.fp-md-outline\s*\{\s*background:\s*transparent;/);
    expect(workspaceCss).toMatch(/\.fp-md-outline-popover\s*\{[\s\S]*?background:\s*var\(--ui-surface-raised,\s*var\(--fp-panel\)\);/);
    expect(workspaceCss).toContain('.fp-md-wrap .fp-md-jump-highlight::before');

    const md = '# Overview\n\n## Alpha\n\nText A\n\n## Beta\n\nText B\n\n## Gamma\n\nText C\n';
    const context = setupRichMarkdown();
    await context.finish(context.render('jump-align.md', md, { isMarkdown: true }));
    const wrap = context.box.querySelector('.fp-md-wrap');
    const beta = wrap.querySelector('#beta');

    Object.defineProperty(wrap, 'clientHeight', { value: 600, configurable: true });
    wrap.scrollTop = 100;
    wrap.getBoundingClientRect = () => ({ top: 80, height: 600 });
    beta.getBoundingClientRect = () => ({ top: 940 - wrap.scrollTop, height: 28 });

    const jumped = context.preview._test.scrollMarkdownHeading(wrap, 'Beta');
    expect(jumped).toBe(true);
    // Outline sits outside wrap, so target aligns cleanly to wrap.top (80) + 20 = 100 -> scrollTop = 940 - 100 = 840
    expect(wrap.scrollTop).toBe(840);
    expect(beta.getBoundingClientRect().top).toBe(100);
    expect(beta.classList.contains('fp-md-jump-highlight')).toBe(true);
  });

  it('jumps to and highlights target source line in both normal and progressive Markdown previews', async () => {
    const shortMd = ['# Title', '', 'First line', '', 'Target line 5', '', 'Tail'].join('\n');
    const rich = setupRichMarkdown({ withObserver: true });
    const shortClient = setup({
      fetchImpl: async (url) => {
        const parsed = new URL(url, 'https://panel.test/');
        if (parsed.pathname.endsWith('/info')) {
          return { status: 200, json: async () => ({ success: true, data: {
            absPath: '/repo/short.md', isText: true, isMarkdown: true, size: shortMd.length, mtimeMs: 1,
          } }) };
        }
        if (parsed.pathname.endsWith('/content')) {
          return { status: 200, json: async () => ({ success: true, data: { content: shortMd, language: 'markdown' } }) };
        }
        throw new Error('Unexpected fetch: ' + url);
      },
    });
    shortClient.window.markdownit = rich.window.markdownit;
    shortClient.window.HTMLElement.prototype.scrollIntoView = vi.fn();
    await shortClient.finish(shortClient.preview.openFile('/repo/short.md', '%1', { lineRef: 5 }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const shortTarget = shortClient.window.document.querySelector('.fp-md-wrap [data-fp-source-line="5"]');
    expect(shortTarget).not.toBeNull();
    expect(shortTarget.classList.contains('fp-md-jump-highlight')).toBe(true);

    const longMd = buildLongMarkdown({ sections: 8, bodyRepeat: 40 });
    const longLines = longMd.split(/\r?\n/);
    const targetSecIdx = 7;
    const lineInSec7 = longLines.findIndex((line) => line.startsWith('## Section 7')) + 1;
    expect(lineInSec7).toBeGreaterThan(200);
    const longDom = new JSDOM('<div id="box"></div>', { url: 'https://panel.test/' });
    const longWin = longDom.window;
    opened.push(longWin);
    const longFetch = vi.fn(async (url) => {
      const parsed = new URL(url, 'https://panel.test/');
      if (parsed.pathname.endsWith('/info')) {
        expect(parsed.searchParams.get('path')).toBe('/repo/long.md');
        return { status: 200, json: async () => ({ success: true, data: {
          absPath: '/repo/long.md', isText: true, isMarkdown: true, size: longMd.length, mtimeMs: 1,
        } }) };
      }
      if (parsed.pathname.endsWith('/content')) {
        return { status: 200, json: async () => ({ success: true, data: { content: longMd, language: 'markdown' } }) };
      }
      throw new Error('Unexpected fetch: ' + url);
    });
    longWin.markdownit = rich.window.markdownit;
    longWin.IntersectionObserver = rich.window.IntersectionObserver;
    longWin.HTMLElement.prototype.scrollIntoView = vi.fn();
    longWin.Api = { activeServerId: () => 'local', nodeUrl: (_id, path) => path };
    const longAuth = { headers: () => ({}), wsTokenParam: () => '' };
    new Function('window', readFileSync('plugins/terminal/client/js/link-detect.js', 'utf8'))(longWin);
    new Function('window', 'document', 'fetch', 'Auth', 'Api', 'LinkDetect', source)(
      longWin, longWin.document, longFetch, longAuth, longWin.Api, longWin.LinkDetect,
    );
    const longOpen = longWin.FilePreview.openFile(`/repo/long.md#L${lineInSec7}`, '%1');
    const longLoaded = new Set();
    for (let round = 0; round < 8; round++) {
      await tick();
      longWin.document.querySelectorAll('script[src],link[href]').forEach((node) => {
        if (!longLoaded.has(node)) { longLoaded.add(node); node.dispatchEvent(new longWin.Event('load')); }
      });
    }
    await longOpen;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const longWrap = longWin.document.querySelector('.fp-md-wrap');
    const sec7 = longWrap.querySelectorAll('.fp-md-section')[targetSecIdx];
    expect(sec7.classList.contains('is-pending')).toBe(false);
    const highlighted = sec7.querySelector('.fp-md-jump-highlight');
    expect(highlighted).not.toBeNull();
    expect(Number(highlighted.getAttribute('data-fp-source-line'))).toBeLessThanOrEqual(lineInSec7);
  });

  it('passes live getFile and body to mountShellEnhancements and suppresses legacy +批注 when AnymuxMarkdownReview is active', async () => {
    const md = '# Title\n\nParagraph text for editing.\n';
    const rich = setupRichMarkdown();
    const mountedOpts = [];
    const custom = setup({
      fetchImpl: async (url) => {
        const parsed = new URL(url, 'https://panel.test/');
        if (parsed.pathname.endsWith('/info')) {
          return { status: 200, json: async () => ({ success: true, data: {
            absPath: '/repo/edit-hook.md', isText: true, isMarkdown: true, size: md.length, mtimeMs: 42,
          } }) };
        }
        if (parsed.pathname.endsWith('/content')) {
          return { status: 200, json: async () => ({ success: true, data: { content: md, language: 'markdown' } }) };
        }
        throw new Error('Unexpected fetch: ' + url);
      },
    });
    custom.window.markdownit = rich.window.markdownit;
    custom.window.ReviewNotes = { addNote: vi.fn(), injectToTerminal: vi.fn(async () => true) };
    custom.window.AnymuxMarkdownReview = { mount: vi.fn(() => () => {}) };
    custom.window.AnymuxMarkdown = {
      mountShellEnhancements: vi.fn((opts) => {
        mountedOpts.push(opts);
        return () => {};
      }),
    };

    await custom.finish(custom.preview.openFile('/repo/edit-hook.md', '%1'));
    expect(mountedOpts).toHaveLength(1);
    expect(typeof mountedOpts[0].getFile).toBe('function');
    expect(mountedOpts[0].getFile()).toMatchObject({ absPath: '/repo/edit-hook.md', rawContent: md, isMarkdown: true });
    expect(mountedOpts[0].body).toBe(custom.window.document.querySelector('.fp-body'));

    // Hovering a paragraph must NOT mount the conflicting legacy +批注 button when AnymuxMarkdownReview is present
    const para = custom.window.document.querySelector('.fp-md-wrap p[data-fp-source-line]');
    para.dispatchEvent(new custom.window.MouseEvent('mouseover', { bubbles: true }));
    expect(custom.window.document.querySelector('.fp-md-note-btn')).toBeNull();
    custom.preview.close();
  });
});

describe('Wave 7F-5 runtime perf, offline resilience & listener cleanup', () => {
  it('detects real math delimiters without triggering on shell vars or currency', () => {
    const { preview } = setup();
    const hasMath = preview._test.hasMarkdownMath;
    expect(hasMath('Run $ anymux open and check $PATH')).toBe(false);
    expect(hasMath('Price is $10 and $20 or $10-$20')).toBe(false);
    expect(hasMath('Paths: $HOME/$USER and $FOO:$BAR')).toBe(false);
    expect(hasMath('Escaped \\$x\\$ is literal')).toBe(false);
    expect(hasMath('```bash\necho $a$ $PATH\n```\nInline `$x$` code')).toBe(false);

    expect(hasMath('Inline $x$ math')).toBe(true);
    expect(hasMath('Formula $E = mc^2$ works')).toBe(true);
    expect(hasMath('当$n>0$时成立')).toBe(true);
    expect(hasMath('$$\n\\sum_{i=1}^n i\n$$')).toBe(true);
    expect(hasMath('Escaped paren \\(a + b\\) math')).toBe(true);
    expect(hasMath('Display \\[a + b\\] math')).toBe(true);
    expect(hasMath('```math\nE = mc^2\n```')).toBe(true);
    expect(hasMath('Inline $`a_1 + a_2`$ math')).toBe(true);
    expect(hasMath('Code `` $`a_1 + a_2`$ `` span')).toBe(false);
    expect(hasMath('Escaped \\$`x`$ literal')).toBe(false);
  });

  it('resolves _loadCSS on timeout when a firewalled CDN never responds', async () => {
    const { window, preview } = setup();
    const start = Date.now();
    await preview._test.loadCSS('https://firewalled.example/style.css', 25);
    expect(Date.now() - start).toBeGreaterThanOrEqual(15);
    expect(window.document.querySelector('link[href="https://firewalled.example/style.css"]')).not.toBeNull();
  });

  it('renders Markdown immediately offline without blocking on external hljs CSS or false-positive KaTeX', async () => {
    const { window, box, render } = setup();
    window.AnymuxMarkdown = {
      VENDOR: {
        markdownIt: '/vendor/markdown/markdown-it.min.js',
        hljs: '/vendor/markdown/highlight.min.js',
      },
    };
    const promise = render('shell.md', '# CLI\n\nRun `$ anymux` with $PATH and $10.\n', { isMarkdown: true });
    await tick();

    // Only local vendor scripts fire load; external hljs CSS never fires load/error.
    const scripts = [...window.document.querySelectorAll('script[src]')];
    expect(scripts.map((s) => s.getAttribute('src'))).toEqual([
      '/vendor/markdown/markdown-it.min.js',
      '/vendor/markdown/highlight.min.js',
    ]);
    scripts.forEach((s) => s.dispatchEvent(new window.Event('load')));

    await promise;
    expect(box.querySelector('.fp-md-wrap')).not.toBeNull();
    expect(box.textContent).toContain('$PATH');
    expect(window.document.querySelector('script[src*="katex"]')).toBeNull();
    expect(window.document.querySelector('link[href*="katex"]')).toBeNull();
  });

  it('bounds KaTeX loading so a dropped CDN connection never hangs Markdown rendering', async () => {
    const { window, box, render } = setup();
    const pendingTimers = [];
    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    window.setTimeout = (fn, delay) => {
      const rec = { fn, delay, cleared: false };
      pendingTimers.push(rec);
      return pendingTimers.length;
    };
    window.clearTimeout = (id) => {
      const rec = pendingTimers[id - 1];
      if (rec) rec.cleared = true;
    };

    try {
      const promise = render('math.md', 'Energy is $E = mc^2$.', { isMarkdown: true });
      await tick();
      window.document.querySelectorAll('script[src*="/vendor/markdown/"]').forEach((s) => {
        s.dispatchEvent(new window.Event('load'));
      });
      await tick();

      expect(window.document.querySelector('script[src*="katex"]')).not.toBeNull();
      // Fire all pending bounded timers to simulate CDN timeout without load/error.
      for (const rec of pendingTimers.slice()) {
        if (!rec.cleared) rec.fn();
      }
      await promise;
      expect(box.querySelector('.fp-md-wrap')).not.toBeNull();
      expect(box.textContent).toContain('E = mc^2');
    } finally {
      window.setTimeout = origSetTimeout;
      window.clearTimeout = origClearTimeout;
    }
  });

  it('prefers local vendored highlight.min.js in _renderCode without blocking on external hljs CSS', async () => {
    const { window, box, render, highlight } = setup();
    window.AnymuxMarkdown = { VENDOR: { hljs: '/vendor/markdown/highlight.min.js' } };
    await render('app.js', 'const x = 1;', { language: 'javascript' });
    const script = window.document.querySelector('script[src="/vendor/markdown/highlight.min.js"]');
    expect(script).not.toBeNull();
    // Do NOT fire load on CDN.hljsCss — code should still highlight as soon as local hljs loads.
    script.dispatchEvent(new window.Event('load'));
    await tick();
    expect(highlight).toHaveBeenCalledWith('const x = 1;', { language: 'javascript', ignoreIllegals: true });
    expect(box.querySelector('.fp-code-wrap code')).not.toBeNull();
  });

  it('batches all getComputedStyle reads before any style.setProperty writes in _adaptMermaidPalette', () => {
    const { window, preview } = setup();
    const root = window.document.documentElement;
    root.style.setProperty('--bg-primary', '#121d17');
    root.style.setProperty('--bg-card', '#24332a');
    root.style.setProperty('--text-primary', '#e2ebde');
    const host = window.document.createElement('div');
    host.innerHTML = '<svg aria-roledescription="flowchart-v2" viewBox="0 0 400 200">'
      + '<g class="cluster"><rect style="fill:#fff9f7;stroke:#cdb1aa"/><g class="cluster-label"><text style="fill:#333333">Group</text></g></g>'
      + '<g class="node"><rect class="label-container" style="fill:#eaf2fb;stroke:#547ca6"/><g class="label"><text style="fill:#172536">Node A</text></g></g>'
      + '<g class="node"><rect class="label-container" style="fill:#fff0ee;stroke:#111111"/><g class="label"><text style="fill:#3c2521">Node B</text></g></g>'
      + '</svg>';
    window.document.body.appendChild(host);

    const events = [];
    const origGetCS = window.getComputedStyle.bind(window);
    const origSetProp = window.CSSStyleDeclaration.prototype.setProperty;
    window.getComputedStyle = function (...args) {
      events.push('read');
      return origGetCS(...args);
    };
    window.CSSStyleDeclaration.prototype.setProperty = function (...args) {
      events.push('write');
      return origSetProp.apply(this, args);
    };
    try {
      preview._test.adaptMermaidPalette(host.querySelector('svg'));
    } finally {
      window.getComputedStyle = origGetCS;
      window.CSSStyleDeclaration.prototype.setProperty = origSetProp;
    }

    const firstWrite = events.indexOf('write');
    const lastRead = events.lastIndexOf('read');
    expect(firstWrite).toBeGreaterThan(0);
    expect(lastRead).toBeLessThan(firstWrite);
    expect(host.querySelectorAll('rect')[1].getAttribute('data-fp-surface')).toBe('node');
  });

  it('binds window drag listeners in _renderImage only while actively dragging and cleans up on mouseup, blur, and dispose', () => {
    const { window, box, preview } = setup();
    // Warm up JSDOM's lazy dom-selector engine before spying on window listeners.
    box.querySelectorAll('*');
    const added = new Map();
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    window.addEventListener = function (type, fn, opts) {
      if (type === 'mousemove' || type === 'mouseup' || type === 'blur') {
        added.set(type, (added.get(type) || 0) + 1);
      }
      return origAdd(type, fn, opts);
    };
    window.removeEventListener = function (type, fn, opts) {
      if (type === 'mousemove' || type === 'mouseup' || type === 'blur') {
        added.set(type, Math.max(0, (added.get(type) || 0) - 1));
      }
      return origRemove(type, fn, opts);
    };

    try {
      preview._test.renderImage(box, '/api/files/raw?path=%2Ftmp%2Fpic.png', 'pic.png');
      // Idle image tab must hold zero window drag listeners.
      expect(added.get('mousemove') || 0).toBe(0);
      expect(added.get('mouseup') || 0).toBe(0);
      expect(added.get('blur') || 0).toBe(0);

      const stage = box.querySelector('.fp-panzoom-stage');
      stage.dispatchEvent(new window.MouseEvent('mousedown', { button: 0, clientX: 10, clientY: 10, bubbles: true }));
      expect(added.get('mousemove')).toBe(1);
      expect(added.get('mouseup')).toBe(1);
      expect(added.get('blur')).toBe(1);

      window.dispatchEvent(new window.MouseEvent('mousemove', { clientX: 40, clientY: 30 }));
      expect(box.querySelector('img').style.transform).toContain('translate3d(30.0px, 20.0px, 0)');

      window.dispatchEvent(new window.MouseEvent('mouseup'));
      expect(added.get('mousemove')).toBe(0);
      expect(added.get('mouseup')).toBe(0);
      expect(added.get('blur')).toBe(0);

      // Window blur also terminates drag and detaches listeners.
      stage.dispatchEvent(new window.MouseEvent('mousedown', { button: 0, clientX: 0, clientY: 0, bubbles: true }));
      expect(added.get('mousemove')).toBe(1);
      window.dispatchEvent(new window.Event('blur'));
      expect(added.get('mousemove')).toBe(0);
      expect(stage.classList.contains('is-dragging')).toBe(false);

      // Disposing mid-drag detaches all window listeners cleanly.
      stage.dispatchEvent(new window.MouseEvent('mousedown', { button: 0, clientX: 0, clientY: 0, bubbles: true }));
      expect(added.get('mousemove')).toBe(1);
      preview.disposeRendered(box);
      expect(added.get('mousemove')).toBe(0);
      expect(added.get('mouseup')).toBe(0);
      expect(added.get('blur')).toBe(0);
    } finally {
      window.addEventListener = origAdd;
      window.removeEventListener = origRemove;
    }
  });
});
