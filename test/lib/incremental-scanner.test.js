import { afterEach, describe, expect, it } from 'vitest';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIncrementalJsonlScanner } from '../../lib/agent-usage/incremental-scanner.js';
import { parseSessionFile } from '../../lib/session-vault/scanner.js';

const dirs = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'anymux-inc-scan-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('incremental JSONL scanner', () => {
  it('reads appended Claude JSONL chunks incrementally and deduplicates streaming message.id usage', async () => {
    const dir = await tempDir();
    const file = join(dir, 'sess-1.jsonl');
    const scanner = createIncrementalJsonlScanner({ maxFiles: 10 });

    const line1 = JSON.stringify({
      type: 'user',
      sessionId: 'sess-1',
      cwd: '/repo/app',
      gitBranch: 'main',
      timestamp: '2026-12-01T10:00:00Z',
      message: { role: 'user', content: 'Fix quota bug' },
    });
    const line2 = JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-1',
      timestamp: '2026-12-01T10:00:05Z',
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 10 },
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Read' }],
      },
    });
    await writeFile(file, `${line1}\n${line2}\n`, 'utf8');

    const first = await scanner.scanClaude(file);
    expect(first.session_id).toBe('sess-1');
    expect(first.input_tokens).toBe(110);
    expect(first.output_tokens).toBe(20);
    expect(first.tool_counts.Read).toBe(1);

    // Append duplicate streaming chunk with higher token count + a half-written incomplete line
    const line3 = JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-1',
      timestamp: '2026-12-01T10:00:08Z',
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 100, output_tokens: 55, cache_read_input_tokens: 40 },
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Read' }],
      },
    });
    const line4Start = '{"type":"assistant","sessionId":"sess-1","message":{"id":"msg-2"';
    await appendFile(file, `${line3}\n${line4Start}`, 'utf8');

    const second = await scanner.scanClaude(file);
    expect(second.input_tokens).toBe(140);
    expect(second.output_tokens).toBe(55);
    expect(second.assistant_message_count).toBe(1);
    expect(second.tool_counts.Read).toBe(1);

    // Finish line4 so partial line buffer completes and parses cleanly
    await appendFile(file, ',"role":"assistant","model":"claude-sonnet-4-6","usage":{"input_tokens":50,"output_tokens":10}}}\n', 'utf8');
    const third = await scanner.scanClaude(file);
    expect(third.input_tokens).toBe(190);
    expect(third.output_tokens).toBe(65);
    expect(third.assistant_message_count).toBe(2);
  });

  it('re-parses from start on truncation or inode replacement', async () => {
    const dir = await tempDir();
    const file = join(dir, 'rollout-x.jsonl');
    const scanner = createIncrementalJsonlScanner();

    await writeFile(file, `${JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-01T10:00:00Z',
      payload: { id: 'codex-1', cwd: '/repo' },
    })}\n${JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:01:00Z',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 500, output_tokens: 100, total_tokens: 600 } } },
    })}\n`);

    const a = await scanner.scanCodex(file);
    expect(a.tokenUsage.totalTokens).toBe(600);

    // Replace via atomic rename (new inode, smaller size)
    const tmp = join(dir, 'tmp.jsonl');
    await writeFile(tmp, `${JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-01T11:00:00Z',
      payload: { id: 'codex-2', cwd: '/repo2' },
    })}\n${JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T11:01:00Z',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
    })}\n`);
    await rename(tmp, file);

    const b = await scanner.scanCodex(file);
    expect(b.session_id).toBe('codex-2');
    expect(b.tokenUsage.totalTokens).toBe(15);
  });

  it('also deduplicates streaming chunks when session-vault parses Claude transcripts', async () => {
    const dir = await tempDir();
    const file = join(dir, 'c-dedupe.jsonl');
    await writeFile(file, [
      JSON.stringify({ type: 'user', sessionId: 'c-dedupe', timestamp: '2026-12-01T00:00:00Z', message: { role: 'user', content: 'Hi' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'c-dedupe', timestamp: '2026-12-01T00:00:01Z', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'text', text: 'Working...' }] } }),
      JSON.stringify({ type: 'assistant', sessionId: 'c-dedupe', timestamp: '2026-12-01T00:00:02Z', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20 }, content: [{ type: 'text', text: 'Done.' }] } }),
    ].join('\n'));

    const meta = await parseSessionFile('claude', file, { includeTurns: false });
    expect(meta.session.inputTokens).toBe(120);
    expect(meta.session.outputTokens).toBe(50);

    const full = await parseSessionFile('claude', file, { includeTurns: true });
    expect(full.session.inputTokens).toBe(120);
    expect(full.session.outputTokens).toBe(50);
    expect(full.turns.length).toBeGreaterThanOrEqual(2);
  });
});
