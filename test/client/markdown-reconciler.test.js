import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const markdownItSrc = readFileSync(resolve('plugins/markdown/client/vendor/markdown/markdown-it.min.js'), 'utf8');
const mdEditorCoreSrc = readFileSync(resolve('plugins/markdown/client/vendor/markdown/md-editor-core.js'), 'utf8');
const reconcilerSrc = readFileSync(resolve('plugins/markdown/client/js/markdown-reconciler.js'), 'utf8');

function bootMarkdownEnv() {
  const dom = new JSDOM('<!doctype html><html><body><div id="editor-host"></div></body></html>', {
    url: 'https://panel.local/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  win.eval(markdownItSrc);
  win.eval(mdEditorCoreSrc);
  win.eval(reconcilerSrc);

  const core = win.AnymuxMdEditorCore;
  const reconciler = win.AnymuxMarkdownReconciler;
  const markdownit = win.markdownit;

  function buildExtensions() {
    return [
      core.StarterKit.configure({ link: { openOnClick: false } }),
      core.Image,
      core.Highlight,
      core.Table.configure({ resizable: false }),
      core.TableRow,
      core.TableHeader,
      core.TableCell,
      core.TaskList,
      core.TaskItem.configure({ nested: true }),
      core.Markdown,
    ];
  }

  function createEditor(content) {
    const host = win.document.createElement('div');
    return new core.Editor({
      element: host,
      extensions: buildExtensions(),
      content,
      contentType: 'markdown',
    });
  }

  function roundTrip(candidate) {
    const ed = createEditor(candidate);
    const out = ed.getMarkdown();
    ed.destroy();
    return out;
  }

  return { dom, win, core, reconciler, markdownit, createEditor, roundTrip };
}

describe('AnymuxMarkdownReconciler', () => {
  const env = bootMarkdownEnv();
  const { reconciler, core, markdownit, createEditor, roundTrip } = env;

  it('loads vendored md-editor-core, dmp, and markdown-it globals', () => {
    expect(reconciler).toBeTruthy();
    expect(typeof markdownit).toBe('function');
    expect(core).toBeTruthy();
    expect(typeof core.Editor).toBe('function');
    expect(core.dmp).toBeTruthy();
    expect(typeof core.dmp.makeDiff).toBe('function');
    expect(typeof core.dmp.makePatches).toBe('function');
    expect(typeof core.dmp.applyPatches).toBe('function');
  });

  describe('extractFrontmatterRaw', () => {
    it('preserves LF frontmatter verbatim and splits cleanly from body', () => {
      const fm = '---\ntitle: "Release Plan"\ntags:\n  - alpha\n  - beta\n---\n';
      const body = '\n# Heading\n\nParagraph text.\n';
      const res = reconciler.extractFrontmatterRaw(fm + body);
      expect(res.frontmatter).toBe(fm);
      expect(res.body).toBe(body);
      expect(res.lineOffset).toBe(6);
    });

    it('preserves CRLF frontmatter verbatim and splits cleanly from CRLF body', () => {
      const fm = '---\r\ntitle: CRLF Doc\r\nauthor: Alice\r\n---\r\n';
      const body = '\r\n# Title\r\n\r\nBody line.\r\n';
      const res = reconciler.extractFrontmatterRaw(fm + body);
      expect(res.frontmatter).toBe(fm);
      expect(res.body).toBe(body);
      expect(res.lineOffset).toBe(4);
    });

    it('returns empty frontmatter and full source when leading --- is absent or unclosed', () => {
      const noFrontmatter = '# Just a Heading\n\n---\n\nThematic break later.\n';
      expect(reconciler.extractFrontmatterRaw(noFrontmatter)).toEqual({
        frontmatter: '',
        body: noFrontmatter,
        lineOffset: 0,
      });

      const unclosed = '---\ntitle: Broken\n# Still inside unclosed block\n';
      expect(reconciler.extractFrontmatterRaw(unclosed)).toEqual({
        frontmatter: '',
        body: unclosed,
        lineOffset: 0,
      });

      expect(reconciler.extractFrontmatterRaw(null)).toEqual({
        frontmatter: '',
        body: '',
        lineOffset: 0,
      });
    });
  });

  describe('checkRichModeEligibility', () => {
    it('allows normal GFM, headings, tables, Mermaid, ==highlight==, and safe inline tags under 600KB', () => {
      const doc = [
        '---',
        'title: Eligible Doc',
        '---',
        '',
        '# Overview',
        '',
        'Paragraph with ==highlighted text==, <https://example.com>, line<br/>break, and <img src="a.png" alt="a">.',
        '',
        '| Col A | Col B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '',
        '- [x] Completed task',
        '- [ ] Open task',
        '',
        '```mermaid',
        'flowchart LR',
        '  A --> B',
        '```',
        '',
        'Inline code `<MyComponent />` and fenced HTML:',
        '',
        '```tsx',
        '<div className="ignored-in-fence"><MyComponent /></div>',
        '```',
      ].join('\n');

      const res = reconciler.checkRichModeEligibility(doc);
      expect(res.eligible).toBe(true);
      expect(res.reason).toBeFalsy();
      expect(res.frontmatter).toBe('---\ntitle: Eligible Doc\n---\n');
      expect(res.body).toContain('# Overview');
    });

    it('rejects documents over RICH_MAX_BYTES (614400 bytes) with a non-empty reason', () => {
      expect(reconciler.RICH_MAX_BYTES).toBe(614400);

      const atLimit = 'a'.repeat(reconciler.RICH_MAX_BYTES);
      expect(reconciler.checkRichModeEligibility(atLimit).eligible).toBe(true);

      const overLimitAscii = 'a'.repeat(reconciler.RICH_MAX_BYTES + 1);
      const resAscii = reconciler.checkRichModeEligibility(overLimitAscii);
      expect(resAscii.eligible).toBe(false);
      expect(resAscii.reason).toBe('size-limit');
      expect(resAscii.message).toBeTruthy();

      // Multi-byte UTF-8: 204801 * 3 = 614403 bytes even though string.length < 614400
      const overLimitUtf8 = '中'.repeat(204801);
      expect(overLimitUtf8.length).toBeLessThan(reconciler.RICH_MAX_BYTES);
      const resUtf8 = reconciler.checkRichModeEligibility(overLimitUtf8);
      expect(resUtf8.eligible).toBe(false);
      expect(resUtf8.reason).toBe('size-limit');
      expect(resUtf8.message.length).toBeGreaterThan(0);
    });

    it('rejects native HTML blocks, JSX components, and HTML comments', () => {
      const htmlDiv = '# Doc\n\n<div className="x">content</div>\n';
      const resDiv = reconciler.checkRichModeEligibility(htmlDiv);
      expect(resDiv.eligible).toBe(false);
      expect(resDiv.reason).toBe('html-or-jsx');
      expect(resDiv.message).toBeTruthy();

      const jsxComp = '# Doc\n\n<MyComponent prop="1" />\n';
      const resJsx = reconciler.checkRichModeEligibility(jsxComp);
      expect(resJsx.eligible).toBe(false);
      expect(resJsx.reason).toBe('html-or-jsx');

      const comment = '# Doc\n\n<!-- hidden comment -->\n';
      const resComment = reconciler.checkRichModeEligibility(comment);
      expect(resComment.eligible).toBe(false);
      expect(resComment.reason).toBe('html-or-jsx');
    });

    it('rejects footnotes and reference link definitions', () => {
      const withFootnote = 'Text with note[^1].\n\n[^1]: Footnote detail.\n';
      const resFn = reconciler.checkRichModeEligibility(withFootnote);
      expect(resFn.eligible).toBe(false);
      expect(resFn.reason).toBe('footnotes');
      expect(resFn.message).toBeTruthy();

      const withRefLink = 'See [the guide][guide-id].\n\n[guide-id]: https://example.com/guide\n';
      const resRef = reconciler.checkRichModeEligibility(withRefLink);
      expect(resRef.eligible).toBe(false);
      expect(resRef.reason).toBe('reference-links');
      expect(resRef.message).toBeTruthy();
    });
  });

  describe('reconcileMarkdown', () => {
    it('returns exact originalSource byte-for-byte when canonical markdown is unchanged', () => {
      const originalSource = [
        '# Heading',
        '',
        '> [!NOTE]',
        '> Untouched callout with *asterisk* emphasis',
        '',
        '* Bullet using asterisk',
        '  * Nested bullet with extra spaces',
        '',
        'See [ref][1].',
        '',
        '[1]: https://example.com',
      ].join('\r\n');

      const editor = createEditor(originalSource);
      const baseCanonical = editor.getMarkdown();
      editor.destroy();

      const out = reconciler.reconcileMarkdown({
        originalSource,
        baseCanonical,
        edited: baseCanonical,
        dmp: core.dmp,
        roundTrip,
      });

      expect(out).toBe(originalSource);
    });

    it('preserves untouched formatted structures during localized rich-mode edits (including CJK UTF-8 offsets)', () => {
      const originalSource = [
        '# 文档标题',
        '',
        '> [!TIP]',
        '> 这是一段带中文和 emoji 🚀 的提示，保持原样不被改写。',
        '',
        '* 使用星号的一级列表',
        '* 另一条星号列表',
        '',
        'First target paragraph before edit.',
        '',
        '> [!WARNING]',
        '> Trailing callout with _underscore_ formatting.',
      ].join('\n');

      const editor = createEditor(originalSource);
      const baseCanonical = editor.getMarkdown();
      editor.destroy();

      // Simulate a localized paragraph edit in the visual editor
      const edited = baseCanonical.replace(
        'First target paragraph before edit.',
        'First target paragraph after edit.'
      );
      expect(edited).not.toBe(baseCanonical);

      const out = reconciler.reconcileMarkdown({
        originalSource,
        baseCanonical,
        edited,
        dmp: core.dmp,
        roundTrip,
      });

      expect(out).toContain('First target paragraph after edit.');
      expect(out).not.toContain('First target paragraph before edit.');
      // Untouched formatting quirks from originalSource must survive reconciliation
      expect(out).toContain('* 使用星号的一级列表');
      expect(out).toContain('* 另一条星号列表');
      expect(out).toContain('> [!TIP]');
      expect(out).toContain('> Trailing callout with _underscore_ formatting.');
    });

    it('preserves CRLF line endings when originalSource uses \\r\\n', () => {
      const originalSource = [
        '# CRLF Title',
        '',
        '* Asterisk item',
        '',
        'Original line to change.',
        '',
        'Final unchanged line.',
      ].join('\r\n');

      const editor = createEditor(originalSource);
      const baseCanonical = editor.getMarkdown();
      editor.destroy();

      const edited = baseCanonical.replace('Original line to change.', 'Updated line value.');
      const out = reconciler.reconcileMarkdown({
        originalSource,
        baseCanonical,
        edited,
        dmp: core.dmp,
        roundTrip,
      });

      expect(out).toContain('\r\n');
      expect(out.replace(/\r\n/g, '')).not.toContain('\n');
      expect(out).toContain('Updated line value.');
      expect(out).toContain('* Asterisk item');
    });

    it('falls back safely to edited (preserving EOL) when roundTrip diverges semantically', () => {
      const originalSource = '# Title\r\n\r\n* Untouched item\r\n\r\nAlpha line.\r\n\r\nBeta line.\r\n';
      const baseCanonical = '# Title\n\n- Untouched item\n\nAlpha line.\n\nBeta line.';
      const edited = '# Title\n\n- Untouched item\n\nAlpha line updated.\n\nBeta line.';

      let roundTripCalled = 0;
      const outDivergent = reconciler.reconcileMarkdown({
        originalSource,
        baseCanonical,
        edited,
        dmp: core.dmp,
        roundTrip: () => {
          roundTripCalled += 1;
          return '# Title\n\nCorrupted parse output.';
        },
      });
      expect(roundTripCalled).toBe(1);
      expect(outDivergent).toBe('# Title\r\n\r\n- Untouched item\r\n\r\nAlpha line updated.\r\n\r\nBeta line.');

      const outNull = reconciler.reconcileMarkdown({
        originalSource: '# Title\n\n* Untouched item\n\nAlpha line.\n\nBeta line.\n',
        baseCanonical,
        edited,
        dmp: core.dmp,
        roundTrip: () => null,
      });
      expect(outNull).toBe(edited);
    });
  });

  describe('normalizeStreamingMarkdown', () => {
    it('appends closing backtick fence for unclosed ```ts block', () => {
      const stream = '# Streaming\n\n```ts\nconst x = 1;';
      expect(reconciler.normalizeStreamingMarkdown(stream)).toBe(
        '# Streaming\n\n```ts\nconst x = 1;\n```\n'
      );

      const streamTrailingNl = '```ts\nconst x = 1;\n';
      expect(reconciler.normalizeStreamingMarkdown(streamTrailingNl)).toBe(
        '```ts\nconst x = 1;\n```\n'
      );
    });

    it('appends closing fence for unclosed tilde fence ~~~ and unclosed math block $$', () => {
      const tildeStream = 'Text\n\n~~~json\n{"a": 1}';
      expect(reconciler.normalizeStreamingMarkdown(tildeStream)).toBe(
        'Text\n\n~~~json\n{"a": 1}\n~~~\n'
      );

      const fourTildeStream = '~~~~md\ninner ~~~ fence';
      expect(reconciler.normalizeStreamingMarkdown(fourTildeStream)).toBe(
        '~~~~md\ninner ~~~ fence\n~~~~\n'
      );

      const mathStream = 'Formula:\n\n$$\nE = mc^2';
      expect(reconciler.normalizeStreamingMarkdown(mathStream)).toBe(
        'Formula:\n\n$$\nE = mc^2\n$$\n'
      );
    });

    it('leaves already balanced fences and math blocks untouched', () => {
      const balanced = [
        '# Done',
        '',
        '```ts',
        'const a = "$$";',
        '```',
        '',
        '~~~bash',
        'echo hi',
        '~~~',
        '',
        '$$',
        'x^2 + y^2 = z^2',
        '$$',
      ].join('\n');

      expect(reconciler.normalizeStreamingMarkdown(balanced)).toBe(balanced);

      // Unclosed $$ inside a closed code fence should NOT trigger math closing
      const mathInsideCode = '```tex\n$$\nx = 1\n```';
      expect(reconciler.normalizeStreamingMarkdown(mathInsideCode)).toBe(mathInsideCode);
    });
  });

  describe('preprocessCjkBold', () => {
    it('fixes adjacent CJK punctuation around **「重要」** so markdown-it renders <strong>', () => {
      const md = markdownit({ html: false, linkify: true });
      const single = '这是**「重要」**内容。';

      // Verify the underlying CommonMark quirk exists without preprocessing
      const rawHtml = md.render(single);
      expect(rawHtml).not.toContain('<strong>');

      const processedSingle = reconciler.preprocessCjkBold(single);
      const renderedSingle = md.render(processedSingle);
      expect(renderedSingle).toContain('<strong>');
      expect(renderedSingle).toMatch(/<strong>.*「重要」.*<\/strong>/);

      // Multiple CJK-punctuated bold spans on the same line should each render as <strong>
      const multi = '这是**「重要」**内容，以及**（备注）**说明。';
      const renderedMulti = md.render(reconciler.preprocessCjkBold(multi));
      expect(renderedMulti).toMatch(/<strong>.*「重要」.*<\/strong>/);
      expect(renderedMulti).toMatch(/<strong>.*（备注）.*<\/strong>/);
      expect(renderedMulti).not.toContain('<strong>内容，以及</strong>');
    });

    it('leaves fenced code blocks and inline `**raw**` code spans untouched', () => {
      const input = [
        '正文**「强调」**继续。',
        '',
        '行内代码 `这是**「重要」**原样` 和 `**raw**` 保留。',
        '',
        '```markdown',
        '这是**「重要」**代码块内容',
        '```',
        '',
        '~~~text',
        '波浪线**「重要」**代码块内容',
        '~~~',
      ].join('\n');

      const out = reconciler.preprocessCjkBold(input);
      const lines = out.split('\n');

      expect(lines[0]).toContain('\u200B');
      expect(lines[2]).toContain('`这是**「重要」**原样`');
      expect(lines[2]).toContain('`**raw**`');
      expect(lines[5]).toBe('这是**「重要」**代码块内容');
      expect(lines[9]).toBe('波浪线**「重要」**代码块内容');

      const md = markdownit({ html: false });
      const html = md.render(out);
      expect(html).toContain('<code>这是**「重要」**原样</code>');
      expect(html).toContain('<code>**raw**</code>');
      expect(html).toContain('这是**「重要」**代码块内容');
    });
  });
});
