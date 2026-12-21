import { describe, expect, it } from 'vitest';
import { cleanPaneExcerpt, stripAnsiAndControl } from '../../lib/terminal/pane-summary.js';

describe('pane summaries', () => {
  it('strips terminal escapes and keeps the final carriage-return update on each line', () => {
    const raw = '\x1b[31mold\x1b[0m\r新进度\x07\t50%\r\n'
      + '\x1b]0;title\x07\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\x1b(B\x1b7\x01';

    expect(stripAnsiAndControl(raw)).toBe('新进度\t50%\nlink');
  });

  it('keeps the newest meaningful lines in chronological order', () => {
    const lines = [
      'Earlier notes',
      '────',
      '┌──┼──┴─a─┐',
      '◆ WORK [AUTO] / Orchestrator (Neon) / tmux-web-panel',
      '● READY [AUTO]',
      '⠇',
      '⠇ ✓ 已完成索引构建',
      '• Running integration tests',
      '? for shortcuts',
      'Esc to interrupt',
      'Shift+Tab to change mode',
      'bypass permissions',
      'ctrl+c to cancel / ctrl+r to search',
      'Context: 42%',
      '(master) ❯',
      'user@host:~$',
      '❯',
    ];

    expect(cleanPaneExcerpt(lines)).toEqual({
      text: '已完成索引构建\nRunning integration tests',
      lines: ['已完成索引构建', 'Running integration tests'],
      kindHint: 'output',
      url: null,
      contextPct: 42,
    });
  });

  it.each([
    ['Dev Server: http://127.0.0.1:7681', 'http://127.0.0.1:7681'],
    ['Listening on :3000', 'http://localhost:3000'],
    ['Listening on port 4321', 'http://localhost:4321'],
    ['Open (https://[::1]:8443/health)', 'https://[::1]:8443/health'],
  ])('extracts a local URL from %s', (line, url) => {
    expect(cleanPaneExcerpt(`${line}\nCompiled successfully`, { maxLines: 1 })).toEqual({
      text: 'Compiled successfully', lines: ['Compiled successfully'], kindHint: 'server', url, contextPct: null,
    });
  });

  it('prefers an error hint even when the error falls outside the selected lines', () => {
    expect(cleanPaneExcerpt('Command ended with exit code 2\nListening on :3000\nRestart scheduled', { maxLines: 1 }))
      .toEqual({ text: 'Restart scheduled', lines: ['Restart scheduled'], kindHint: 'error', url: 'http://localhost:3000', contextPct: null });
  });

  it('returns an empty summary when only chrome and prompts remain', () => {
    expect(cleanPaneExcerpt('  \r\n ━━━\n⠇\n● READY [AUTO]\n❯')).toEqual({
      text: '', lines: [], kindHint: 'empty', url: null, contextPct: null,
    });
  });

  it('only scans the newest 40 non-empty candidates and truncates long lines', () => {
    const longLine = '进'.repeat(150);
    const raw = ['Fatal error', ...Array(39).fill('────'), '', longLine].join('\n');

    expect(cleanPaneExcerpt(raw)).toEqual({
      text: `${'进'.repeat(139)}…`, lines: [`${'进'.repeat(139)}…`], kindHint: 'output', url: null, contextPct: null,
    });
  });

  it('filters Antigravity, Codex, and Claude TUI footer chrome and extracts contextPct', () => {
    expect(cleanPaneExcerpt([
      'Applied patch to server.js',
      'ctx ██▓··· 18.2% · 5h 97%',
      'agy · Orchestrator · gemini-4-neon · high',
      'esc to cancel',
      'Press up to edit queued messages',
    ])).toEqual({
      text: 'Applied patch to server.js',
      lines: ['Applied patch to server.js'],
      kindHint: 'output',
      url: null,
      contextPct: 18,
    });

    expect(cleanPaneExcerpt([
      '28% context left',
      'Refactored status store',
      'GPT-6.2-Sol xhigh · 28% context left',
      'tab to queue',
    ])).toEqual({
      text: 'Refactored status store',
      lines: ['Refactored status store'],
      kindHint: 'output',
      url: null,
      contextPct: 72,
    });

    expect(cleanPaneExcerpt([
      'Context: 12%',
      'Updated unit tests',
      'accept edits on',
      'plan mode on',
      'auto-compact enabled',
      '❯ Try "refactor auth"',
      'Context: 42.6%',
    ])).toEqual({
      text: 'Updated unit tests',
      lines: ['Updated unit tests'],
      kindHint: 'output',
      url: null,
      contextPct: 43,
    });
  });

  it('ignores 1-column squeezed pane captures and 1-2 character fragments', () => {
    expect(cleanPaneExcerpt([
      '─', '>', 'R', 'c', 't', 'x', '成', '步',
    ])).toEqual({
      text: '',
      lines: [],
      kindHint: 'empty',
      url: null,
      contextPct: null,
    });

    expect(cleanPaneExcerpt([
      'R',
      'ctx',
      '）。',
      '完成修复并验证通过',
    ])).toEqual({
      text: '完成修复并验证通过',
      lines: ['完成修复并验证通过'],
      kindHint: 'output',
      url: null,
      contextPct: null,
    });
  });

  it('drops squeezed background pane captures (<30 cols), truncated READY/WORK bars, and fresh welcome splashes', () => {
    // 5-6 col Antigravity panes (● REA / ● READ / > Au.. / ctx ██)
    expect(cleanPaneExcerpt([
      '026-', '12-', '21.m', 'd。', '─────', '>', '─────', '● REA', 'ctx █',
    ])).toEqual({
      text: '', lines: [], kindHint: 'empty', url: null, contextPct: null,
    });
    expect(cleanPaneExcerpt([
      '', '  到', '  。', '──────', '> Au..', '──────', '● READ', 'ctx ██',
    ])).toEqual({
      text: '', lines: [], kindHint: 'empty', url: null, contextPct: null,
    });

    // 17-col wrapped fragment ('同步（synced') blocked by paneWidth while keeping real contextPct if present
    expect(cleanPaneExcerpt([
      '  7.md 并完成',
      '  Git',
      '  同步（synced',
      '  ）。',
      '─────────────────',
      '>',
      '─────────────────',
      '● READY [AUTO] ╱',
      'ctx █▓······ 22.1%',
    ], { paneWidth: 17 })).toEqual({
      text: '', lines: [], kindHint: 'empty', url: null, contextPct: 22,
    });

    // Fresh Antigravity CLI welcome splash produces an empty excerpt
    expect(cleanPaneExcerpt([
      'Antigravity CLI 1.6.1',
      'user@example.com (Google AI Ultra)',
      'Orchestrator (Neon)',
      '~/projects/tmux-web-panel',
      'Introducing Gemini Helium',
      'The next evolution of Gemini models for efficient, fast tasks.',
      'esc to dismiss',
      '────────────────────────────────────',
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      '────────────────────────────────────',
      '● READY [AUTO] / Orchestrator (Neon) / tmux-web-panel (master)',
    ])).toEqual({
      text: '', lines: [], kindHint: 'empty', url: null, contextPct: null,
    });

    // Normal bullets starting with English "Read"/"Work" remain intact
    expect(cleanPaneExcerpt([
      '• Read the migration guide',
      '• Work on sidebar spacing',
      '● READY [AUTO]',
    ])).toEqual({
      text: 'Read the migration guide\nWork on sidebar spacing',
      lines: ['Read the migration guide', 'Work on sidebar spacing'],
      kindHint: 'output',
      url: null,
      contextPct: null,
    });
  });
});
