import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import xterm from '@xterm/headless';
import { installLineEditor } from '../../plugins/workbench/client/terminal/line-editor.js';

const disposables = [];
afterEach(() => { while (disposables.length) disposables.pop()(); });

function fixture() {
  const { window } = new JSDOM('<div><main class="xterm-screen"></main><textarea></textarea></div>');
  const { document } = window;
  const body = document.querySelector('div');
  const screen = document.querySelector('main');
  screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 160, height: 80 });
  const terminal = new xterm.Terminal({ cols: 16, rows: 4, allowProposedApi: true });
  const term = {
    element: body, textarea: document.querySelector('textarea'), buffer: terminal.buffer,
    parser: terminal.parser, cols: terminal.cols, rows: terminal.rows,
    get modes() { return terminal.modes; },
    select: vi.fn(), clearSelection: vi.fn(), focus: vi.fn(),
  };
  const send = vi.fn();
  const paste = vi.fn();
  const enabled = vi.fn(() => true);
  const clipboard = { writeText: vi.fn().mockResolvedValue(), readText: vi.fn().mockResolvedValue('粘贴') };
  Object.defineProperty(window.navigator, 'clipboard', { value: clipboard });
  Object.defineProperty(window.navigator, 'platform', { value: 'MacIntel' });
  const editor = installLineEditor({ term, body, enabled, send, paste });
  disposables.push(() => { editor.dispose(); terminal.dispose(); window.close(); });
  const write = data => new Promise(resolve => terminal.write(data, resolve));
  const state = data => write('\x1b]7512;' + data + '\x1b\\');
  const prompt = async () => {
    await write('\x1b[?2004h$ echo 中文');
    await state('zle;7;7;9');
  };
  const key = (key, opts = {}) => {
    const e = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts });
    term.textarea.dispatchEvent(e);
    return e.defaultPrevented;
  };
  const mouse = (type, x, y = 0, opts = {}) => {
    const e = new window.MouseEvent(type, {
      bubbles: true, cancelable: true, clientX: x * 10 + 1, clientY: y * 20 + 5, ...opts,
    });
    screen.dispatchEvent(e);
    return e.defaultPrevented;
  };
  return { term, editor, send, enabled, paste, clipboard, write, state, prompt, key, mouse };
}

describe('desktop ZLE editing', () => {
  it('moves by character, preserves double-click selection over a late cursor echo and replaces the selected word', async () => {
    const f = fixture();
    await f.prompt();
    expect(f.mouse('mousedown', 1)).toBe(false);
    expect(f.mouse('mousedown', 12)).toBe(false);
    expect(f.mouse('mousedown', 9)).toBe(true);
    f.mouse('mouseup', 9);
    expect(f.send).toHaveBeenCalledWith('\x1b[7512~M000600000000');
    f.mouse('mousedown', 9, 0, { detail: 2 });
    f.mouse('mouseup', 9);
    await f.state('zle;6;7;9');
    expect(f.term.select).toHaveBeenCalledWith(7, 0, 4);
    expect(f.editor.input('输入')).toBe('\x1b[7512~P000500070007\x1b[200~输入\x1b[201~');
    expect(f.editor.input('!')).toBe('!');
  });

  it('selects the word under the right half of its last letter and sanitizes pasted escape bytes', async () => {
    const f = fixture();
    await f.prompt();
    f.mouse('mousedown', 5.7, 0, { detail: 2 });
    f.mouse('mouseup', 5.7);
    expect(f.term.select).toHaveBeenCalledWith(2, 0, 4);
    expect(f.editor.input('\x1b[200~a\x1b[201~b\x1b[201~')).toBe(
      '\x1b[7512~P000000040007\x1b[200~a␛[201~b\x1b[201~',
    );
  });

  it('extends a selection across soft wraps and collapses it at the original cursor', async () => {
    const f = fixture();
    await f.write('\x1b[?2004h$ 0123456789abcdefgh');
    await f.state('zle;18;18;18');
    expect(f.key('ArrowUp', { shiftKey: true })).toBe(true);
    expect(f.term.select).toHaveBeenCalledWith(4, 0, 16);
    expect(f.key('ArrowDown', { shiftKey: true })).toBe(true);
    expect(f.term.clearSelection).toHaveBeenCalled();
    expect(f.key('Delete')).toBe(false);
  });

  it('cuts only after clipboard success and keeps Ctrl+C as interrupt without a selection', async () => {
    const f = fixture();
    await f.prompt();
    expect(f.key('a', { ctrlKey: true })).toBe(true);
    expect(f.term.select).toHaveBeenCalledWith(2, 0, 9);
    f.clipboard.writeText.mockRejectedValueOnce(Error('denied'));
    f.key('x', { ctrlKey: true });
    await Promise.resolve();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.key('x', { metaKey: true })).toBe(true);
    await Promise.resolve();
    expect(f.clipboard.writeText).toHaveBeenCalledWith('echo 中文');
    expect(f.send).toHaveBeenCalledWith('\x1b[7512~D000000070007');
    expect(f.key('c', { ctrlKey: true })).toBe(false);
    expect(f.key('z', { metaKey: true })).toBe(true);
    expect(f.send).toHaveBeenLastCalledWith('\x1b[7512~U000000000000');
    expect(f.key('z', { ctrlKey: true, shiftKey: true })).toBe(true);
    expect(f.send).toHaveBeenLastCalledWith('\x1b[7512~R000000000000');
  });

  it.each([['\x1b[7m \x1b[27m', 14, 15, ''], [' ', 15, 16, ' ']])(
    'distinguishes wide-glyph padding from a real space at the margin (%s)', async (gap, length, width, space) => {
      const f = fixture();
      await f.write('\x1b[?2004h$ 1234567890123' + gap + '中');
      await f.state('zle;' + length + ';' + length + ';' + width);
      f.mouse('mousedown', 12);
      f.mouse('mousemove', 2, 1);
      f.mouse('mouseup', 2, 1);
      expect(f.key('c', { ctrlKey: true })).toBe(true);
      expect(f.clipboard.writeText).toHaveBeenCalledWith('123' + space + '中');
      expect(f.editor.input('\x1b[200~abc\x1b[201~')).toBe(
        '\x1b[7512~P001000' + length + '00' + length + '\x1b[200~abc\x1b[201~',
      );
    },
  );

  it('extends selections with Shift, handles deletion, and leaves completion, history and IME to xterm', async () => {
    const f = fixture();
    await f.prompt();
    for (const key of ['Tab', 'ArrowUp', 'ArrowDown', 'Enter']) expect(f.key(key)).toBe(false);
    expect(f.key('a', { metaKey: true, isComposing: true })).toBe(false);
    expect(f.key('ArrowLeft', { shiftKey: true })).toBe(true);
    expect(f.term.select).toHaveBeenCalledWith(9, 0, 2);
    expect(f.key('Backspace')).toBe(true);
    expect(f.send).toHaveBeenCalledWith('\x1b[7512~D000600070007');
    expect(f.key('v', { ctrlKey: true })).toBe(true);
    await Promise.resolve();
    expect(f.paste).toHaveBeenCalledWith('粘贴');
    expect(f.key('v', { metaKey: true })).toBe(false);
  });

  it('scopes edits to the current prompt, suppressing delayed clipboard work across a reset', async () => {
    const a = fixture();
    const b = fixture();
    await Promise.all([a.prompt(), b.prompt()]);
    a.key('a', { metaKey: true });
    expect(b.key('Delete')).toBe(false);
    a.key('x', { ctrlKey: true });
    a.key('v', { ctrlKey: true });
    a.editor.reset();
    await Promise.resolve();
    expect(a.send).not.toHaveBeenCalled();
    expect(a.paste).not.toHaveBeenCalled();
    expect(a.key('a', { metaKey: true })).toBe(false);
    expect(b.key('a', { metaKey: true })).toBe(true);
    b.editor.input('\r');
    expect(b.key('z', { ctrlKey: true })).toBe(false);
  });

  it('leaves regular terminals, read-only panes, programs and malformed reports alone', async () => {
    const f = fixture();
    const check = () => {
      expect(f.key('a', { ctrlKey: true })).toBe(false);
      expect(f.mouse('mousedown', 5)).toBe(false);
      expect(f.send).not.toHaveBeenCalled();
    };
    check();
    await f.prompt();
    f.enabled.mockReturnValue(false);
    check();
    f.enabled.mockReturnValue(true);
    await f.write('\x1b[?1002h');
    check();
    await f.write('\x1b[?1002l\x1b[?1049h');
    check();
    await f.write('\x1b[?1049l\x1b[?2004l');
    check();
    await f.write('\x1b[?2004h');
    for (const value of ['off', 'zle;8;7;7', 'zle;0;1;999', 'zle;1;2;2;extra']) {
      await f.state(value);
      check();
    }
  });
});
