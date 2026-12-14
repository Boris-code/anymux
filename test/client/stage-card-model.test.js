import { describe, expect, it } from 'vitest';
import {
  buildPaneCardModel, cleanTerminalLines, createStableOrderController, DONE_FRESH_MS,
} from '../../plugins/workbench/client/stage-card-model.js';

const entry = (meta = {}) => ({ paneId: '%3', meta: { index: 2, command: 'zsh', cwd: '/work/anymux', ...meta } });

function withTerminal(lines, meta) {
  return {
    ...entry(meta),
    term: { buffer: { active: { length: lines.length, getLine: (i) => ({ translateToString: () => lines[i] }) } } },
  };
}

describe('terminal excerpts', () => {
  it.each([
    ['#2', ['◆ WORK [AUTO] / Orchestrator (Neon)', '──────', '❯']],
    ['#4', ['● READY [AUTO]', '⠇', '? for shortcuts']],
    ['#5', ['esc to interrupt', 'shift+tab to cycle', 'bypass permissions']],
    ['#6', ['ctrl+c to quit', 'context: 90%', 'me@host:~$', '╭────────╮']],
  ])('filters screenshot chrome %s while preserving localized output', (_, noise) => {
    expect(cleanTerminalLines(['\u001b[32m• 已完成验证\u001b[0m', '⠋ Running unit tests', ...noise]))
      .toEqual(['已完成验证', 'Running unit tests']);
  });

  it('limits its scan to the last 40 lines and keeps recent lines in display order', () => {
    const noise = Array(38).fill('────');
    expect(cleanTerminalLines(['old', 'newer', ...noise, 'newest'].join('\n'))).toEqual(['newer', 'newest']);
    expect(cleanTerminalLines(['old', ...noise, '────', 'fresh'], 3)).toEqual(['fresh']);
  });
});

describe('pane card models', () => {
  it('uses a meaningful agent prompt for an attention card', () => {
    const model = buildPaneCardModel(withTerminal(['WORK [AUTO]', '❯']), {
      status: 'needs_you', gitInfo: { branch: 'feature' },
      agentInfo: { lastMessage: 'WORK [AUTO]', prompt: 'Approve the migration?', shortModel: 'gpt-5', subagentCount: 2 },
    });
    expect(model).toMatchObject({
      paneId: '%3', index: 2, scenario: 'agent_needs_you', compact: false, primaryTone: 'attention',
      primaryText: 'Approve the migration?', metaItems: ['gpt-5', '+2', 'feature'],
    });
  });

  it('finds the first error even when newer terminal lines are routine', () => {
    const model = buildPaneCardModel(withTerminal(['Fatal: missing configuration', 'retry scheduled', 'waiting']), {
      status: 'failed', serverSummary: { text: 'INFO: starting' }, agentInfo: { lastMessage: 'Error: request failed' },
    });
    expect(model).toMatchObject({
      scenario: 'agent_failed', compact: false, primaryTone: 'danger', primaryText: 'Fatal: missing configuration',
    });
  });

  it('prefers team checkpoint progress and rejects out-of-range percentages', () => {
    const ctx = {
      status: 'working', agentInfo: { progress: 0, lastMessage: 'Running tests', shortModel: 'gpt-5' },
      teamWorker: { checkpoint_text: 'Checking tests\nReviewing routes' },
    };
    expect(buildPaneCardModel(entry(), ctx)).toMatchObject({
      scenario: 'agent_working', compact: false, primaryTone: 'default',
      primaryText: 'Checking tests\nReviewing routes', progress: 0, spineSnippet: 'Checking tests Reviewing routes',
    });
    expect(buildPaneCardModel(entry(), { ...ctx, agentInfo: { progress: 101 } }).progress).toBeNull();
    expect(buildPaneCardModel(entry(), { status: 'working' }).compact).toBe(true);
  });

  it('expires the success treatment for done cards after thirty minutes', () => {
    const updatedAt = 100;
    const recent = { status: 'done', now: updatedAt + DONE_FRESH_MS, agentInfo: { updatedAt, lastMessage: 'Tests passed' } };
    expect(buildPaneCardModel(entry(), recent)).toMatchObject({
      scenario: 'agent_done', staleDone: false, compact: false, primaryTone: 'success', primaryText: 'Tests passed',
    });
    expect(buildPaneCardModel(entry(), {
      ...recent, now: recent.now + 1, agentInfo: { updatedAt, lastMessage: '● READY [AUTO]' },
    })).toMatchObject({ staleDone: true, compact: true, primaryText: '' });
    expect(buildPaneCardModel(entry(), { ...recent, now: recent.now + 1 }))
      .toMatchObject({ staleDone: true, compact: false, primaryText: 'Tests passed' });
  });

  it.each([
    ['browser', { url: 'https://example.test:8443/docs/intro?token=private' }, 'example.test:8443/docs/intro'],
    ['diff', { path: '/work/anymux', file: 'plugins/workbench/client/stage.js' }, 'plugins/workbench/client/stage.js'],
    ['diff', { commit: '1234abcd5678', stats: { additions: 5, deletions: 2 } }, '1234abcd · +5 −2'],
    ['doc', { path: '/work/guide.md#layout', section: 'Layout' }, 'guide.md · Layout'],
  ])('renders a concise %s rich pane', (kind, payload, primaryText) => {
    expect(buildPaneCardModel(entry({ kind, payload: JSON.stringify(payload) }))).toMatchObject({
      scenario: 'rich', compact: false, primaryTone: 'accent', primaryText,
    });
  });

  it('normalizes server announcements and avoids repeating the URL', () => {
    const pane = withTerminal(['listening on :3000', 'GET /health 200'], { command: 'node' });
    expect(buildPaneCardModel(pane)).toMatchObject({
      scenario: 'dev_server', compact: false, primaryTone: 'accent', openUrl: 'http://localhost:3000',
      primaryText: 'http://localhost:3000\nGET /health 200', metaItems: ['node', ':3000', 'anymux'],
    });
    expect(buildPaneCardModel(entry({ command: 'node' }), { ports: [5173] }).openUrl).toBe('http://localhost:5173');
    expect(buildPaneCardModel(entry(), { serverSummary: { url: 'https://example.test:8443/ready' } })).toMatchObject({
      openUrl: 'https://example.test:8443/ready', primaryText: 'https://example.test:8443/ready',
    });
  });

  it('keeps idle shells compact and omits placeholder labels', () => {
    const model = buildPaneCardModel(withTerminal(['◆ WORK [AUTO]', '(master) ❯']), { gitInfo: { branch: 'main' } });
    expect(model).toMatchObject({ scenario: 'shell_or_tool', compact: true, primaryText: '', spineSnippet: 'anymux · main' });
    expect(JSON.stringify(model)).not.toMatch(/运行中|等待中|点击切换|空闲/);
    expect(buildPaneCardModel(withTerminal(['Loaded symbols'], { command: 'lldb' }))).toMatchObject({
      primaryText: 'Loaded symbols', compact: false, primaryTone: 'mono',
    });
    expect(buildPaneCardModel(entry(), { serverSummary: { kindHint: 'empty', url: null } }).compact).toBe(true);
  });

  it('builds a Swift card from AgentStatus and the server excerpt without an xterm buffer', () => {
    const model = buildPaneCardModel(entry(), {
      serverId: 'mac',
      agentStatus: { getPane: (server, paneId) => server === 'mac' && paneId === '%3'
        ? { agentType: 'codex', status: 'working', shortModel: 'gpt-5' } : null },
      globalAgentIcons: new Map([['codex', '<svg/>']]),
      serverSummary: { text: 'Building native app\n⠇' },
    });
    expect(model).toMatchObject({
      scenario: 'agent_working', compact: false, primaryText: 'Building native app', iconSvg: '<svg/>',
    });
  });
});

describe('stable card order', () => {
  const a = { paneId: 'a', meta: { index: 0 } };
  const b = { paneId: 'b', meta: { index: 1 } };
  const c = { paneId: 'c', meta: { index: 2 } };

  it('defers rank churn until the candidate order holds for three seconds', () => {
    const controller = createStableOrderController();
    const status = { a: 'working', b: 'idle' };
    const at = (ms) => controller.sort([a, b], (pane) => status[pane.paneId], ms);
    expect(at(0)).toEqual([a, b]);
    status.a = 'done';
    status.b = 'working';
    expect(at(100)).toEqual([a, b]);
    status.b = 'idle';
    expect(at(2000)).toEqual([a, b]);
    status.b = 'working';
    expect(at(2100)).toEqual([a, b]);
    expect(at(5099)).toEqual([a, b]);
    expect(at(5100)).toEqual([b, a]);
  });

  it('escalates urgency immediately except while frozen and appends new panes during hover', () => {
    const controller = createStableOrderController();
    const status = { a: 'working', b: 'idle', c: 'needs_you' };
    const order = (entries, now) => controller.sort(entries, (pane) => status[pane.paneId], now);
    expect(order([a, b], 0)).toEqual([a, b]);
    status.b = 'failed';
    expect(order([a, b], 1)).toEqual([b, a]);
    controller.freeze();
    expect(controller.isFrozen()).toBe(true);
    expect(order([c, a, b], 100)).toEqual([b, a, c]);
    expect(order([c, b], 5000)).toEqual([b, c]);
    controller.unfreeze();
    expect(order([b, c], 5001)).toEqual([c, b]);
    controller.reset();
    expect(order([a, b], 5002)).toEqual([b, a]);
  });
});

describe('semantic card enhancements, chrome stripping, context & dedup', () => {
  it('joins soft-wrapped xterm buffer lines cleanly via line.isWrapped', () => {
    const wrappedEntry = {
      paneId: '%9',
      meta: { index: 1, command: 'codex', cwd: '/work/anymux' },
      term: {
        buffer: {
          active: {
            length: 3,
            getLine: (i) => [
              { translateToString: () => 'Refactoring ', isWrapped: false },
              { translateToString: () => 'stage-card-model.js cleanly', isWrapped: true },
              { translateToString: () => '❯', isWrapped: false },
            ][i],
          },
        },
      },
    };
    const model = buildPaneCardModel(wrappedEntry, {
      status: 'working',
      agentInfo: { agentType: 'codex', status: 'working' },
    });
    expect(model.primaryText).toBe('Refactoring stage-card-model.js cleanly');
  });

  it('strips Antigravity, Codex, and Claude TUI chrome lines while keeping real output', () => {
    const lines = [
      'Updated navigation layout',
      'ctx ████░░ 42.5%',
      'opus-4.6 · Orchestrator · fast',
      '5h 82% · 2d',
      'esc to cancel',
      'Press up to edit queued messages',
      '34% context left · tab to queue',
      'accept edits on (shift+tab)',
      'plan mode on',
      'auto-compact enabled',
      '❯ Try "refactor the auth module"',
    ];
    expect(cleanTerminalLines(lines, 4)).toEqual(['Updated navigation layout']);
  });

  it('extracts contextPct thresholds (<70 hidden, 70-84 warn, >=85 danger) and % context left', () => {
    const low = buildPaneCardModel(withTerminal(['Running tests', 'ctx 69%']), { status: 'working' });
    expect(low.contextPct).toBe(69);
    expect(low.contextLevel).toBeNull();

    const warn = buildPaneCardModel(withTerminal(['Running tests', 'ctx ██ 72.4%']), { status: 'working' });
    expect(warn.contextPct).toBe(72.4);
    expect(warn.contextLevel).toBe('warn');

    const danger = buildPaneCardModel(withTerminal(['Implementing', '12% context left']), { status: 'working' });
    expect(danger.contextPct).toBe(88);
    expect(danger.contextLevel).toBe('danger');
  });

  it('uses agent_idle scenario without repeating CLI binary name in metaItems', () => {
    const idleWithMsg = buildPaneCardModel(entry({ command: 'agy', branch: 'main' }), {
      status: 'idle',
      agentInfo: { agentType: 'antigravity', shortModel: 'opus-4.6', lastMessage: 'Finished reviewing PR' },
    });
    expect(idleWithMsg).toMatchObject({
      scenario: 'agent_idle',
      compact: false,
      primaryText: 'Finished reviewing PR',
      metaItems: ['opus-4.6', 'main'],
    });
    expect(idleWithMsg.metaItems).not.toContain('agy');

    const idleEmpty = buildPaneCardModel(entry({ command: 'claude' }), {
      status: 'idle',
      agentInfo: { agentType: 'claude', shortModel: 'sonnet-4.5' },
    });
    expect(idleEmpty).toMatchObject({ scenario: 'agent_idle', compact: true, primaryText: '' });
  });

  it('computes actionVerb, dirtyCount (±N), unread/timestamps, and deduplicates shared windowContext', () => {
    const working = buildPaneCardModel(entry({ command: 'claude', cwd: '/work/anymux' }), {
      status: 'working',
      agentInfo: { agentType: 'claude', toolName: 'edit_file', shortModel: 'opus', lastMessage: 'Editing CSS', updatedAt: 1000 },
      gitInfo: [{ branch: 'master', dirtyCount: 3 }],
      windowContext: { sharedCwd: 'anymux', sharedBranch: 'master' },
    });
    expect(working).toMatchObject({
      actionVerb: '编辑',
      metaItems: ['opus', 'master', '±3'],
      metaLeft: ['opus', 'master', '±3'],
      updatedAt: 1000,
    });

    const cleanShared = buildPaneCardModel(entry({ command: 'zsh', cwd: '/work/anymux' }), {
      status: 'done',
      agentInfo: { unread: true, lastMessage: 'All green', updatedAt: 2000 },
      gitInfo: { branch: 'master', dirtyCount: 0 },
      windowContext: { sharedCwd: 'anymux', sharedBranch: 'master' },
    });
    expect(cleanShared).toMatchObject({
      unread: true,
      metaItems: [],
      metaLeft: [],
    });

    const needsYou = buildPaneCardModel(entry({ command: 'codex' }), {
      status: 'needs_you',
      agentInfo: { agentType: 'codex', interactivePrompt: '确认执行测试' },
    });
    expect(needsYou.actionVerb).toBe('确认执行测试');
  });

  it('filters 1-column squeezed pane shards and orphaned closing punctuation from card excerpts', () => {
    const squeezed = buildPaneCardModel(withTerminal([
      '─', '>', 'R', 'ct', 'x', '成', '步',
    ]), { status: 'idle' });
    expect(squeezed.primaryText).toBe('');
    expect(squeezed.compact).toBe(true);

    const shardFallback = buildPaneCardModel(withTerminal([
      'R', 'ctx', '）。', '已完成部署验证',
    ]), { status: 'done' });
    expect(shardFallback.primaryText).toBe('已完成部署验证');
  });
});
