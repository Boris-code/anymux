import { BRACKETED_PASTE_START, BRACKETED_PASTE_END, wrapTerminalBracketedPasteText } from './paste.js';

// ZLE owns the buffer, undo history, completion and actual cursor. OSC 7512
// describes the editable range, in code points (ZLE) and screen cells (xterm).
// Only explicit user gestures send edits. Never replay text from pane output.
function edit(op, start = 0, end = 0, size = 0) {
  return '\x1b[7512~' + op + [start, end, size].map(n => String(n).padStart(4, '0')).join('');
}

// Walk from the live cursor to avoid guessing the prompt width. ZLE can wrap
// with explicit cursor motion, so xterm's isWrapped flag alone is insufficient.
export function readCommandCells(term, { cursor, length, width }) {
  const buf = term.buffer.active;
  const cols = term.cols;
  const caret = (buf.baseY + buf.cursorY) * cols + buf.cursorX;
  const get = pos => buf.getLine(Math.floor(pos / cols))?.getCell(pos % cols);
  const cells = [];
  let measured = 0;
  for (const direction of [-1, 1]) {
    let pos = caret;
    let remaining = direction < 0 ? cursor : length - cursor;
    while (remaining > 0) {
      if (direction < 0) pos--;
      const cell = get(pos);
      if (!cell || pos < buf.viewportY * cols) return null;
      const span = cell.getWidth();
      // At the right margin ZLE pads a wide glyph with a reverse-video
      // space. A regular space before a wrapped glyph belongs to the user.
      const padding = pos % cols === cols - 1 && get(pos + 1)?.getWidth() === 2
        && (!cell.getChars() || (cell.getChars() === ' ' && cell.isInverse()));
      if (!span || padding) {
        if (direction > 0) pos++;
        continue;
      }
      const text = cell.getChars() || ' ';
      remaining -= Array.from(text).length;
      if (remaining < 0) return null;
      cells.push({ pos, span, text });
      measured += span;
      if (direction > 0) pos += span;
    }
    if (direction < 0) cells.reverse();
  }
  if (measured !== width || !cells.length) return null;
  let offset = 0;
  for (const cell of cells) {
    cell.offset = offset;
    offset += Array.from(cell.text).length;
  }
  const last = cells.at(-1);
  cells.push({ pos: last.pos + last.span, span: 0, text: '', offset });
  return cells;
}

function wordRange(cells, at) {
  const kind = i => /^[\p{L}\p{N}_]/u.test(cells[i].text) ? 'word' : cells[i].text;
  let start = Math.min(at, cells.length - 2);
  let end = start + 1;
  while (start && kind(start - 1) === kind(start)) start--;
  while (end < cells.length - 1 && kind(end) === kind(start)) end++;
  return [start, end];
}

export function installLineEditor({ term, body, enabled, send, paste }) {
  const doc = body.ownerDocument;
  const win = doc.defaultView;
  const screen = term.element?.querySelector('.xterm-screen');
  if (!screen || !term.select) return null;
  let state = null;
  let selection = null;
  let drag = null;
  let pendingCursor = null;
  const active = () => state && enabled() && term.buffer.active.type === 'normal'
    && term.modes.bracketedPasteMode && term.modes.mouseTrackingMode === 'none'
    && term.buffer.active.viewportY === term.buffer.active.baseY;

  function clear() {
    if (selection) term.clearSelection();
    selection = null;
  }
  function stopDrag() {
    if (!drag) return;
    drag = null;
    doc.removeEventListener('mousemove', onMove, true);
    doc.removeEventListener('mouseup', onUp, true);
    win.removeEventListener('blur', stopDrag);
  }
  function reset() {
    state = null;
    pendingCursor = null;
    stopDrag();
    clear();
  }
  const osc = term.parser.registerOscHandler(7512, data => {
    const match = /^zle;(\d{1,4});(\d{1,4});(\d{1,5})$/.exec(data);
    if (!match) {
      reset();
      return true;
    }
    const [, cursor, length, width] = match.map(Number);
    // A double click can select a word before ZLE echoes the first click.
    const moved = pendingCursor === cursor && state?.length === length && state.width === width;
    if (!moved) reset();
    pendingCursor = null;
    if (cursor <= length && width <= length * 2) state = { cursor, length, width };
    return true;
  });

  function select(cells, anchor, head) {
    if (anchor === head) {
      clear();
      return;
    }
    const start = Math.min(anchor, head);
    const end = Math.max(anchor, head);
    selection = { cells, anchor, head, start, end };
    const pos = cells[start].pos;
    term.select(pos % term.cols, Math.floor(pos / term.cols), cells[end].pos - pos);
  }
  function move(cell) {
    clear();
    pendingCursor = cell.offset;
    send(edit('M', cell.offset));
  }
  function replaceSelection(pasteFrame = '') {
    const { cells, start, end } = selection;
    clear();
    return edit(pasteFrame ? 'P' : 'D', cells[start].offset, cells[end].offset, state.length) + pasteFrame;
  }
  function nearest(cells, pos) {
    return cells.findIndex((cell, i) => i === cells.length - 1 || pos < cell.pos + cell.span / 2);
  }
  function hit(event, cells, clamp) {
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return -1;
    const x = (event.clientX - rect.left) * term.cols / rect.width;
    const y = Math.floor((event.clientY - rect.top) * term.rows / rect.height);
    const pos = (term.buffer.active.viewportY + y) * term.cols + Math.max(0, Math.min(x, term.cols));
    if (!clamp && (pos < cells[0].pos || pos >= cells.at(-1).pos + 1 || x < 0 || x >= term.cols)) return -1;
    // Double clicks target the glyph under the pointer, including its right half.
    if (!clamp && event.detail === 2) return cells.findIndex(cell => pos < cell.pos + cell.span);
    return nearest(cells, pos);
  }
  function consume(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function onDown(event) {
    if (!active() || event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
      clear();
      return;
    }
    const cells = readCommandCells(term, state);
    const anchor = cells ? hit(event, cells, false) : -1;
    clear();
    if (anchor < 0) return;
    consume(event);
    term.focus();
    term.clearSelection();
    const word = event.detail === 2;
    if (word) select(cells, ...wordRange(cells, anchor));
    drag = { cells, anchor, word };
    doc.addEventListener('mousemove', onMove, true);
    doc.addEventListener('mouseup', onUp, true);
    win.addEventListener('blur', stopDrag);
  }
  function onMove(event) {
    if (!active()) return stopDrag();
    consume(event);
    const { cells, anchor, word } = drag;
    const head = hit(event, cells, true);
    if (!word && head >= 0) select(cells, anchor, head);
  }
  function onUp(event) {
    const { cells, anchor, word } = drag;
    stopDrag();
    consume(event);
    if (!active() || word) return;
    const head = hit(event, cells, true);
    if (head < 0) return clear();
    if (head === anchor) move(cells[head]);
    else select(cells, anchor, head);
  }

  function copy(cut) {
    const current = selection;
    const text = current.cells.slice(current.start, current.end).map(cell => cell.text).join('');
    // Use the trusted copy event in WKWebView as well as plain HTTP panels.
    let copied = false;
    const write = event => {
      if (!event.clipboardData) return;
      consume(event);
      event.clipboardData.setData('text/plain', text);
      copied = true;
    };
    const finish = () => {
      if (cut && selection === current && active()) send(replaceSelection());
    };
    doc.addEventListener('copy', write, true);
    try {
      if (!doc.execCommand?.('copy')) copied = false;
    } catch {
      copied = false;
    } finally {
      doc.removeEventListener('copy', write, true);
    }
    if (copied) finish();
    else win.navigator.clipboard?.writeText(text).then(finish).catch(() => {});
  }

  function onKey(event) {
    if (event.target !== term.textarea || !active() || event.isComposing || event.keyCode === 229) return;
    const key = event.key;
    const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
    const letter = event.code?.startsWith('Key') ? event.code.slice(3) : key.toUpperCase();
    if (mod && !event.shiftKey && letter === 'A' && state.length) {
      const cells = readCommandCells(term, state);
      if (!cells) return;
      consume(event);
      select(cells, 0, cells.length - 1);
    } else if (mod && !event.shiftKey && selection && (letter === 'X' || letter === 'C')) {
      consume(event);
      copy(letter === 'X');
    } else if (mod && letter === 'Z') {
      consume(event);
      clear();
      send(edit(event.shiftKey ? 'R' : 'U'));
    } else if (mod && !event.shiftKey && letter === 'V' && event.ctrlKey &&
               /Mac/.test(win.navigator.platform) && win.navigator.clipboard?.readText) {
      consume(event);
      const before = state;
      win.navigator.clipboard.readText().then(text => {
        if (text && state === before && active()) paste(text);
      }).catch(() => {});
    } else if (selection && (key === 'Backspace' || key === 'Delete')) {
      consume(event);
      send(replaceSelection());
    } else if (!event.altKey && !mod && (selection || event.shiftKey) &&
               (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)
                 || (event.shiftKey && ['ArrowUp', 'ArrowDown'].includes(key)))) {
      const cells = selection?.cells || readCommandCells(term, state);
      if (!cells) return;
      consume(event);
      const anchor = selection?.anchor ?? cells.findIndex(c => c.offset === (pendingCursor ?? state.cursor));
      if (anchor < 0) return;
      const head = selection?.head ?? anchor;
      let next;
      if (key === 'Home') next = 0;
      else if (key === 'End') next = cells.length - 1;
      else if (key === 'ArrowUp') next = nearest(cells, cells[head].pos - term.cols);
      else if (key === 'ArrowDown') next = nearest(cells, cells[head].pos + term.cols);
      else if (!event.shiftKey) next = key === 'ArrowLeft' ? selection.start : selection.end;
      else next = Math.max(0, Math.min(cells.length - 1, head + (key === 'ArrowLeft' ? -1 : 1)));
      if (!event.shiftKey || next === anchor) move(cells[next]);
      else select(cells, anchor, next);
    } else if (key === 'Escape' && selection) {
      consume(event);
      clear();
    }
  }

  body.addEventListener('mousedown', onDown, true);
  body.addEventListener('keydown', onKey, true);
  return {
    reset,
    input(data) {
      if (!active()) return data;
      if (selection && data.startsWith(BRACKETED_PASTE_START) && data.endsWith(BRACKETED_PASTE_END)) {
        const text = data.slice(BRACKETED_PASTE_START.length, -BRACKETED_PASTE_END.length);
        return replaceSelection(wrapTerminalBracketedPasteText(text));
      }
      if (selection && /^[^\x00-\x1f\x7f]/u.test(data)) {
        return replaceSelection(wrapTerminalBracketedPasteText(data));
      }
      clear();
      if (data === '\r' || data === '\x03' || data === '\x04') reset();
      return data;
    },
    dispose() {
      reset();
      osc.dispose();
      body.removeEventListener('mousedown', onDown, true);
      body.removeEventListener('keydown', onKey, true);
    },
  };
}
