import { describe, expect, it } from 'vitest';
import {
  buildPaneCardModel, buildPaneGroupCardModel, cleanTerminalLines, createStableOrderController,
  DONE_FRESH_MS, parseInteractivePromptMeta, resolveWorkerSummary,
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

    const askJsonCard = buildPaneCardModel(entry({ command: 'agy' }), {
      status: 'needs_you',
      agentInfo: {
        agentType: 'antigravity',
        toolName: 'ask_question',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({ questions: [{ question: '要直接重启服务吗？' }] }),
      },
    });
    expect(askJsonCard.actionVerb).toBe('待回答');
    expect(askJsonCard.interactiveKind).toBe('question');
    expect(askJsonCard.primaryText).toBe('要直接重启服务吗？');

    const approvalJsonCard = buildPaneCardModel(entry({ command: 'claude' }), {
      status: 'needs_you',
      agentInfo: {
        agentType: 'claude',
        toolName: 'Bash',
        interactiveKind: 'approval',
        interactivePrompt: JSON.stringify({ approval: { tool: 'Bash', summary: 'pnpm test' } }),
      },
    });
    expect(approvalJsonCard.actionVerb).toBe('待确认');
    expect(approvalJsonCard.primaryText).toBe('Bash: pnpm test');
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

  it('ranks wing cards across 7 tiers with unread/fresh/stale done, MRU working-set recency, non-jittering working panes, immediate entrant insertion, and group metadata', () => {
    const now = 10_000_000;
    const item = (id, index, cardModel) => ({
      orderKey: 'pane:' + id,
      minIndex: index,
      paneId: id,
      lastFocusedAt: cardModel.lastFocusedAt || 0,
      cardModel,
    });
    const ctrl = createStableOrderController({ settleMs: 3000 });

    const pNeeds = item('%1', 9, { status: 'needs_you', updatedAt: now - 5000 });
    const pFail = item('%2', 8, { status: 'failed', updatedAt: now - 4000 });
    const pWorkOlderFocus = item('%3', 0, { status: 'working', lastFocusedAt: now - 20_000, updatedAt: now - 100 });
    const pWorkNewerFocus = item('%4', 1, { status: 'working', lastFocusedAt: now - 5_000, updatedAt: now - 9_000 });
    const pDoneUnreadNew = item('%5', 6, { status: 'done', unread: true, updatedAt: now - 1000 });
    const pDoneUnreadOld = item('%6', 2, { status: 'done', unread: true, updatedAt: now - 8000 });
    const pDoneFreshRead = item('%7', 5, { status: 'done', unread: false, staleDone: false, updatedAt: now - 60_000 });
    const pMruStaleDone = item('%8', 4, { status: 'done', unread: false, staleDone: true, lastFocusedAt: now - 3000, updatedAt: now - DONE_FRESH_MS - 60_000 });
    const pMruIdle = item('%9', 3, { status: 'idle', lastFocusedAt: now - 10_000, updatedAt: now - 200_000 });
    const pColdStaleDone = item('%10', 0, { status: 'done', unread: false, staleDone: true, updatedAt: 0 });
    const pColdIdle = item('%11', 1, { status: 'idle', updatedAt: 0 });

    const first = ctrl.sort([
      pColdIdle, pColdStaleDone, pMruIdle, pMruStaleDone, pDoneFreshRead,
      pDoneUnreadOld, pDoneUnreadNew, pWorkOlderFocus, pWorkNewerFocus, pFail, pNeeds,
    ], (e) => e.cardModel.status, now);
    expect(first.map((x) => x.paneId)).toEqual([
      '%1', '%2', '%4', '%3', '%5', '%6', '%7', '%8', '%9', '%10', '%11',
    ]);

    // Concurrent working panes keep order when raw updatedAt ticks (must not ping-pong)
    pWorkOlderFocus.cardModel.updatedAt = now + 500;
    const afterTick = ctrl.sort(first, (e) => e.cardModel.status, now + 500);
    expect(afterTick.map((x) => x.paneId)).toEqual(first.map((x) => x.paneId));
    expect(ctrl.nextSettleIn(now + 500)).toBe(0);

    // Newly demoted stage pane (%12, MRU idle) lands directly in its ranked slot (between %7 fresh done and %8 older MRU),
    // NOT shoved to the bottom behind %11, while existing items hold steady during background churn.
    const ctrl2 = createStableOrderController({ settleMs: 3000 });
    const wA = item('%a', 0, { status: 'working', lastFocusedAt: now - 20_000 });
    const wD = item('%d', 1, { status: 'done', unread: true, updatedAt: now - 1000 });
    const wCold = item('%z', 2, { status: 'idle', lastFocusedAt: 0 });
    expect(ctrl2.sort([wA, wD, wCold], (e) => e.cardModel.status, now).map((x) => x.paneId)).toEqual(['%a', '%d', '%z']);

    // Just-left stage pane enters between %d (tier 3) and %z (tier 6); meanwhile %z becomes working -> held 3s while %left places immediately
    const wLeft = item('%left', 5, { status: 'idle', lastFocusedAt: now + 100 });
    wCold.cardModel.status = 'working';
    const withEntrant = ctrl2.sort([wA, wD, wLeft, wCold], (e) => e.cardModel.status, now + 100);
    expect(withEntrant.map((x) => x.paneId)).toEqual(['%a', '%d', '%z', '%left']);

    // Pure background promotion hold & exact nextSettleIn(now) countdown / settle reset
    const ctrl3 = createStableOrderController({ settleMs: 3000 });
    const s1 = item('%s1', 0, { status: 'working', lastFocusedAt: 100 });
    const s2 = item('%s2', 1, { status: 'idle', lastFocusedAt: 0 });
    const s3 = item('%s3', 2, { status: 'idle', lastFocusedAt: 0 });
    expect(ctrl3.sort([s1, s2, s3], (e) => e.cardModel.status, 1000).map((x) => x.paneId)).toEqual(['%s1', '%s2', '%s3']);
    const sLeft = item('%sleft', 4, { status: 'idle', lastFocusedAt: 1050 });
    expect(ctrl3.sort([s1, sLeft, s2, s3], (e) => e.cardModel.status, 1050).map((x) => x.paneId)).toEqual(['%s1', '%sleft', '%s2', '%s3']);
    // Now background %s3 turns working -> held for 3s until 4100
    s3.cardModel.status = 'working';
    expect(ctrl3.sort([s1, sLeft, s2, s3], (e) => e.cardModel.status, 1100).map((x) => x.paneId)).toEqual(['%s1', '%sleft', '%s2', '%s3']);
    expect(ctrl3.nextSettleIn(1100)).toBe(3000);
    expect(ctrl3.nextSettleIn(3100)).toBe(1000);
    expect(ctrl3.sort([s1, sLeft, s2, s3], (e) => e.cardModel.status, 4100).map((x) => x.paneId)).toEqual(['%s1', '%s3', '%sleft', '%s2']);
    expect(ctrl3.nextSettleIn(4100)).toBe(0);

    // buildPaneGroupCardModel propagates hasUnreadDone, staleDone, updatedAt, lastFocusedAt
    const groupModel = buildPaneGroupCardModel({
      groupId: 'g-rank',
      root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] },
      cardModelsByPaneId: new Map([
        ['%1', { index: 0, title: 'A', status: 'done', unread: true, staleDone: false, updatedAt: 4200 }],
        ['%2', { index: 1, title: 'B', status: 'done', unread: false, staleDone: true, updatedAt: 1000 }],
      ]),
      paneLastFocusedAt: new Map([['%1', 2500], ['%2', 5100]]),
    });
    expect(groupModel).toMatchObject({
      status: 'done',
      hasUnreadDone: true,
      staleDone: false,
      updatedAt: 4200,
      lastFocusedAt: 5100,
    });
  });

  it('bypasses freeze and settleMs on immediate sort without unfreezing passive background updates', () => {
    const ctrl = createStableOrderController({ settleMs: 3000 });
    const a = { paneId: '%a', meta: { index: 0 }, lastFocusedAt: 100 };
    const b = { paneId: '%b', meta: { index: 1 }, lastFocusedAt: 0 };
    const c = { paneId: '%c', meta: { index: 2 }, lastFocusedAt: 0 };
    const st = { '%a': 'idle', '%b': 'working', '%c': 'idle' };

    expect(ctrl.sort([a, b, c], (x) => st[x.paneId], 1000).map((x) => x.paneId)).toEqual(['%b', '%a', '%c']);

    ctrl.freeze();
    expect(ctrl.isFrozen()).toBe(true);

    // Passive update while frozen appends new entrant at the end
    const passiveEntrant = { paneId: '%d', meta: { index: 3 }, lastFocusedAt: 9999 };
    st['%d'] = 'idle';
    expect(ctrl.sort([a, b, c, passiveEntrant], (x) => st[x.paneId], 1100).map((x) => x.paneId)).toEqual(['%b', '%a', '%c', '%d']);

    // Immediate user-swap places newly demoted MRU card directly into its ranked slot even while frozen
    const leftStage = { paneId: '%stage', meta: { index: 4 }, lastFocusedAt: 12_000 };
    st['%stage'] = 'idle';
    const immediateRes = ctrl.sort([a, b, c, passiveEntrant, leftStage], (x) => st[x.paneId], 1200, { immediate: true });
    expect(immediateRes.map((x) => x.paneId)).toEqual(['%b', '%stage', '%d', '%a', '%c']);
    expect(ctrl.isFrozen()).toBe(true);

    // Subsequent passive update while still frozen remains frozen and preserves immediate order
    st['%c'] = 'working';
    expect(ctrl.sort([a, b, c, passiveEntrant, leftStage], (x) => st[x.paneId], 1300).map((x) => x.paneId))
      .toEqual(['%b', '%stage', '%d', '%a', '%c']);

    // Unfreezing schedules only the passive %c promotion, NOT a delayed jump of %stage (whose order is already settled)
    ctrl.unfreeze();
    expect(ctrl.nextSettleIn(1300)).toBe(0);
    st['%c'] = 'idle';
    expect(ctrl.sort([a, b, c, passiveEntrant, leftStage], (x) => st[x.paneId], 1400).map((x) => x.paneId))
      .toEqual(['%b', '%stage', '%d', '%a', '%c']);
    expect(ctrl.nextSettleIn(1400)).toBe(0);
  });

  it('models all 8 backend agent states including question/plan, monitoring, unconfirmed, interrupted, and bare ctx bars', () => {
    const now = 5_000_000;
    const plainQuestion = buildPaneCardModel(entry({ command: 'agy' }), {
      agentInfo: {
        agentType: 'antigravity',
        status: 'permission',
        interactiveKind: 'question',
        interactivePrompt: '目前是在哪个移动端环境测试的？',
        updatedAt: now - 60_000,
      },
      now,
    });
    expect(plainQuestion).toMatchObject({
      status: 'needs_you',
      scenario: 'agent_needs_you',
      interactiveKind: 'question',
      actionVerb: '待回答',
      primaryTone: 'question',
      primaryText: '目前是在哪个移动端环境测试的？',
    });

    const plainPlan = buildPaneCardModel(entry({ command: 'claude' }), {
      agentInfo: {
        agentType: 'claude',
        status: 'permission',
        interactiveKind: 'plan',
        interactivePrompt: '确认执行数据库迁移方案',
      },
      now,
    });
    expect(plainPlan).toMatchObject({
      status: 'needs_you',
      interactiveKind: 'plan',
      actionVerb: '待审方案',
      primaryTone: 'question',
      primaryText: '确认执行数据库迁移方案',
    });

    const monitoring = buildPaneCardModel(entry({ command: 'claude' }), {
      agentInfo: { agentType: 'claude', status: 'monitoring', lastMessage: 'Watching CI build', shortModel: 'opus-4.6' },
      now,
    });
    expect(monitoring).toMatchObject({
      status: 'monitoring',
      scenario: 'agent_monitoring',
      primaryTone: 'monitoring',
      primaryText: 'Watching CI build',
      actionVerb: '',
      compact: false,
    });

    const monitoringBgCmd = buildPaneCardModel(entry({ command: 'claude' }), {
      agentInfo: { agentType: 'claude', status: 'monitoring', toolName: 'Bash', backgroundCommands: ['npm run watch'] },
      now,
    });
    expect(monitoringBgCmd).toMatchObject({
      status: 'monitoring',
      actionVerb: '',
      primaryText: '后台监控: npm run watch',
    });

    const unconfirmedStale = buildPaneCardModel(entry({ command: 'codex' }), {
      agentInfo: { agentType: 'codex', status: 'unconfirmed', toolName: 'Read', staleSince: now - (34 * 60 * 1000) },
      now,
    });
    expect(unconfirmedStale).toMatchObject({
      status: 'unconfirmed',
      actionVerb: '',
      primaryText: '34分钟无更新',
    });

    const unconfirmed = buildPaneCardModel(entry({ command: 'codex' }), {
      agentInfo: { agentType: 'codex', status: 'unconfirmed', reason: 'Session output stalled', shortModel: 'gpt-5' },
      now,
    });
    expect(unconfirmed).toMatchObject({
      status: 'unconfirmed',
      scenario: 'agent_unconfirmed',
      primaryTone: 'attention',
      primaryText: 'Session output stalled',
      compact: false,
    });

    const interrupted = buildPaneCardModel(entry({ command: 'agy' }), {
      agentInfo: { agentType: 'antigravity', status: 'interrupted', unread: true, reason: 'Cancelled by user' },
      now,
    });
    expect(interrupted).toMatchObject({
      status: 'interrupted',
      scenario: 'agent_interrupted',
      primaryTone: 'muted',
      unread: true,
      primaryText: 'Cancelled by user',
      compact: false,
    });

    expect(cleanTerminalLines(['320 step...', 'ctx ████████'])).toEqual(['320 step...']);

    // Group propagation preserves question metadata and unread interrupted state
    const qGroup = buildPaneGroupCardModel({
      groupId: 'g-q',
      root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] },
      cardModelsByPaneId: new Map([
        ['%1', { index: 0, title: 'Ask', status: 'needs_you', interactiveKind: 'question', spineSnippet: '选哪个方案？' }],
        ['%2', { index: 1, title: 'Mon', status: 'monitoring', spineSnippet: 'Watching' }],
      ]),
    });
    expect(qGroup).toMatchObject({
      status: 'needs_you',
      hasNeedsYou: true,
      hasQuestion: true,
      interactiveKind: 'question',
    });
    expect(qGroup.minimapRects.map((r) => ({ id: r.paneId, status: r.status, isQuestion: r.isQuestion }))).toEqual([
      { id: '%1', status: 'needs_you', isQuestion: true },
      { id: '%2', status: 'monitoring', isQuestion: false },
    ]);

    // Ranking keeps monitoring > unconfirmed > unread done > unread interrupted > fresh done > idle
    const ctrl = createStableOrderController({ settleMs: 3000 });
    const makeItem = (id, index, cardModel) => ({ orderKey: 'pane:' + id, minIndex: index, paneId: id, cardModel });
    const sorted = ctrl.sort([
      makeItem('%idle', 0, { status: 'idle' }),
      makeItem('%doneRead', 1, { status: 'done', unread: false, staleDone: false, updatedAt: now - 1000 }),
      makeItem('%intUnread', 2, { status: 'interrupted', unread: true, updatedAt: now - 1000 }),
      makeItem('%doneUnread', 3, { status: 'done', unread: true, updatedAt: now - 1000 }),
      makeItem('%unconf', 4, { status: 'unconfirmed', updatedAt: now - 1000 }),
      makeItem('%mon', 5, { status: 'monitoring', lastFocusedAt: now - 1000 }),
      makeItem('%work', 6, { status: 'working', lastFocusedAt: now - 2000 }),
      makeItem('%fail', 7, { status: 'failed', updatedAt: now - 2000 }),
      makeItem('%perm', 8, { status: 'permission', updatedAt: now - 2000 }),
    ], (x) => x.cardModel.status, now);
    expect(sorted.map((x) => x.paneId)).toEqual([
      '%perm', '%fail', '%work', '%mon', '%unconf', '%doneUnread', '%intUnread', '%doneRead', '%idle',
    ]);
  });

  it('prioritizes current prompt while working and filters upload paths, wakeup commands, internal enums, stale auth, and welcome splashes', () => {
    // Working prefers current turn prompt over stale previous lastMessage / Sign in required
    const workingNewTurn = buildPaneCardModel(entry({ command: 'agy' }), {
      agentInfo: {
        agentType: 'antigravity',
        status: 'working',
        toolName: 'run_command',
        shortModel: 'gemini-4',
        prompt: '还有没有其他类似东西可以一并移植优化',
        lastMessage: '先拉取一下最新的orca的代码吧',
      },
    });
    expect(workingNewTurn).toMatchObject({
      status: 'working',
      actionVerb: '执行',
      primaryText: '还有没有其他类似东西可以一并移植优化',
      compact: false,
    });

    // Stale Sign in required & raw /tmp/anymux-uploads path are stripped outside needs_you
    const workingAuthLeak = buildPaneCardModel(entry({ command: 'agy' }), {
      agentInfo: {
        agentType: 'antigravity',
        status: 'working',
        toolName: 'read_file',
        shortModel: 'gemini-4',
        prompt: '/tmp/anymux-uploads/1797825187831_81dea8b9_paste.png 看下这个页面状态',
        lastMessage: 'Sign in required',
      },
    });
    expect(workingAuthLeak.primaryText).toBe('看下这个页面状态');

    // Bare temp upload path + Sign in required leaves body empty without falling back to redundant cwd
    const workingBareUpload = buildPaneCardModel(entry({ command: 'agy', cwd: '/work/anymux' }), {
      agentInfo: {
        agentType: 'antigravity',
        status: 'working',
        toolName: 'run_command',
        shortModel: 'gemini-4',
        prompt: '/tmp/anymux-uploads/1797825187831_81dea8b9_paste.png',
        lastMessage: 'Sign in required',
      },
    });
    expect(workingBareUpload).toMatchObject({
      primaryText: '',
      actionVerb: '执行',
      compact: false,
    });

    // Genuine needs_you keeps Sign in required visible
    const realAuthWait = buildPaneCardModel(entry({ command: 'agy' }), {
      agentInfo: {
        agentType: 'antigravity',
        status: 'permission',
        reason: 'Sign in required',
      },
    });
    expect(realAuthWait).toMatchObject({
      status: 'needs_you',
      primaryText: 'Sign in required',
    });

    // Internal mail wakeup prompt & NO_TOOL_CALL enum are hidden
    const mailWakeup = buildPaneCardModel(entry({ command: 'agy' }), {
      agentInfo: {
        agentType: 'antigravity',
        status: 'interrupted',
        reason: 'NO_TOOL_CALL',
        prompt: 'You have 1 unread message. Run `anymux mail check --pane %19`.',
      },
    });
    expect(mailWakeup).toMatchObject({ primaryText: '', compact: true });

    // Done with empty lastMessage & empty squeezed summary falls back cleanly to task prompt
    const doneWithPrompt = buildPaneCardModel(entry({ command: 'agy' }), {
      agentInfo: {
        agentType: 'antigravity',
        status: 'done',
        reason: 'NO_TOOL_CALL',
        lastMessage: '',
        prompt: '你可以直接用我的haotian手机测试',
      },
      serverSummary: { text: '', kindHint: 'empty' },
    });
    expect(doneWithPrompt).toMatchObject({
      status: 'done',
      primaryText: '你可以直接用我的haotian手机测试',
      compact: false,
    });

    // Squeezed xterm (<30 cols) & fresh Antigravity welcome splash collapse to compact idle card
    const squeezedXterm = {
      ...withTerminal(['──────', '> Au..', '──────', '● READ', 'ctx ██'], { command: 'agy' }),
      term: {
        cols: 6,
        buffer: { active: { length: 5, getLine: (i) => ({ translateToString: () => ['──────', '> Au..', '──────', '● READ', 'ctx ██'][i] }) } },
      },
    };
    expect(buildPaneCardModel(squeezedXterm, {
      agentInfo: { agentType: 'antigravity', status: 'idle', lastMessage: 'Sign in required' },
    })).toMatchObject({
      scenario: 'agent_idle',
      primaryText: '',
      compact: true,
    });

    const freshAgySplash = withTerminal([
      'Antigravity CLI 1.6.1',
      'user@example.com (Google AI Ultra)',
      'Orchestrator (Neon)',
      '~/projects/tmux-web-panel',
      'Introducing Gemini Helium',
      'The next evolution of Gemini models for efficient, fast tasks.',
      'esc to dismiss',
      '────────────────────────────────',
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      '● READY [AUTO] / Orchestrator (Neon)',
    ], { command: 'agy' });
    expect(buildPaneCardModel(freshAgySplash, {
      agentInfo: { agentType: 'antigravity', status: 'idle' },
    })).toMatchObject({
      scenario: 'agent_idle',
      primaryText: '',
      compact: true,
    });
  });

  it('exposes subagents, backgroundCommands, interactivePrompt, updatedAt, stateStartedAt and decodes trust/menu envelopes', () => {
    const now = 9_000_000;
    const subagents = [{ id: 'sub1', name: 'ui-review', status: 'working', prompt: '核对窄屏' }];
    const backgroundCommands = [{ label: '25m timer', startedAt: now - 600_000 }];
    const activeWithChildren = buildPaneCardModel(entry({ command: 'agy' }), {
      serverId: 'local',
      agentInfo: {
        agentType: 'antigravity',
        status: 'working',
        subagents,
        backgroundCommands,
        updatedAt: now - 5_000,
        stateStartedAt: now - 600_000,
      },
      now,
    });
    expect(activeWithChildren).toMatchObject({
      compact: false,
      subagents,
      backgroundCommands,
      updatedAt: now - 5_000,
      stateStartedAt: now - 600_000,
    });

    const monitoringObjBg = buildPaneCardModel(entry({ command: 'agy' }), {
      agentInfo: {
        agentType: 'antigravity',
        status: 'monitoring',
        backgroundCommands: [{ label: '25m timer' }],
      },
      now,
    });
    expect(monitoringObjBg.primaryText).toBe('后台监控: 25m timer');

    const trustCard = buildPaneCardModel(entry({ command: 'claude' }), {
      agentInfo: {
        agentType: 'claude',
        status: 'permission',
        interactiveKind: 'trust',
        interactivePrompt: JSON.stringify({ folderTrust: { trustSend: '\r', escBack: false } }),
        updatedAt: now,
        stateStartedAt: now - 2_000,
      },
      now,
    });
    expect(trustCard).toMatchObject({
      status: 'needs_you',
      interactiveKind: 'trust',
      actionVerb: '信任目录',
      primaryText: '是否信任当前目录中的文件？',
      stateStartedAt: now - 2_000,
    });
    expect(trustCard.interactivePrompt).toContain('folderTrust');

    const menuCard = buildPaneCardModel(entry({ command: 'codex' }), {
      agentInfo: {
        agentType: 'codex',
        status: 'permission',
        interactivePrompt: JSON.stringify({
          startupMenu: { description: '选择恢复方式', choices: [{ label: '恢复会话', send: '\r' }] },
        }),
      },
      now,
    });
    expect(menuCard).toMatchObject({
      status: 'needs_you',
      interactiveKind: 'menu',
      actionVerb: '待选择',
      primaryText: '选择恢复方式',
    });
  });

  it('exports parseInteractivePromptMeta and decodes worker summaries/excerpts without leaking raw JSON while propagating subagent metadata', () => {
    expect(parseInteractivePromptMeta({
      interactivePrompt: JSON.stringify({ questions: [{ question: '是否覆盖生产索引？' }] }),
    })).toEqual({ kind: 'question', verb: '待回答', summary: '是否覆盖生产索引？' });

    expect(parseInteractivePromptMeta({
      interactivePrompt: JSON.stringify({ folderTrust: { trustSend: '\r' } }),
    })).toEqual({ kind: 'trust', verb: '信任目录', summary: '是否信任当前目录中的文件？' });

    expect(parseInteractivePromptMeta({
      interactivePrompt: JSON.stringify({ startupMenu: { description: '恢复历史会话', choices: [{ label: '继续', send: '\r' }] } }),
    })).toEqual({ kind: 'menu', verb: '待选择', summary: '恢复历史会话' });

    expect(parseInteractivePromptMeta({
      interactivePrompt: JSON.stringify({ approval: { tool: 'Bash', command: 'pnpm db:migrate' } }),
    })).toEqual({ kind: 'approval', verb: '待确认', summary: 'Bash: pnpm db:migrate' });

    // Malformed / unknown JSON never leaks raw braces into worker summary
    const unknownJsonWorker = {
      id: 'w-raw',
      name: 'raw-worker',
      state: 'running',
      unread_attention: 1,
      checkpoint_text: '{"opaque":true}',
      agentStatus: {
        status: 'permission',
        interactivePrompt: '{"unexpected":123}',
        lastMessage: 'NO_TOOL_CALL',
        prompt: '/tmp/anymux-uploads/123_paste.png 修复样式间距',
      },
    };
    expect(resolveWorkerSummary(unknownJsonWorker, null)).toBe('修复样式间距');
    expect(resolveWorkerSummary(unknownJsonWorker, null)).not.toContain('{');

    // Non-needs_you worker encountering unknown JSON must not fall back to a stale agentStatus.reason
    const nonNeedsYouStaleReason = {
      id: 'w-stale-reason',
      name: 'working-worker',
      state: 'running',
      checkpoint_text: '{"opaque":true}',
      agentStatus: {
        status: 'working',
        reason: '旧审批原因',
        prompt: '正在运行增量构建',
      },
    };
    expect(resolveWorkerSummary(nonNeedsYouStaleReason, null)).toBe('正在运行增量构建');

    // Interactive prompt takes priority over checkpoint_text, and falls back to checkpoint_text -> lastMessage -> prompt
    const questionWorker = {
      id: 'w-q',
      name: 'schema-worker',
      parent_pane_id: '%1',
      pane_id: '%9',
      server_id: 'srv-a',
      worktree_path: '/repo/.wt/schema',
      state: 'running',
      unread_attention: 1,
      checkpoint_text: '旧检查点文本',
      agentStatus: {
        appKind: 'codex',
        agentType: 'codex',
        status: 'permission',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({ questions: [{ question: '要重建索引吗？' }] }),
        subagents: [{ id: 's1', name: 'check-sql', status: 'working', lastMessage: '扫描表结构' }],
        backgroundCommands: [{ label: '10m timer', durationMs: 600_000 }],
      },
    };
    expect(resolveWorkerSummary(questionWorker, null)).toBe('要重建索引吗？');

    const group = buildPaneGroupCardModel({
      groupId: 'g-team',
      root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] },
      cardModelsByPaneId: new Map([
        ['%1', { index: 0, title: 'Lead', status: 'working', serverId: 'srv-a', spineSnippet: 'Coordinating' }],
        ['%2', { index: 1, title: 'Review', status: 'needs_you', serverId: 'srv-a', interactivePrompt: JSON.stringify({ approval: { tool: 'Bash', summary: 'npm test' } }), spineSnippet: 'npm test' }],
      ]),
      workersByParent: new Map([['%1', [questionWorker]]]),
      globalAgentIcons: { appIcon: (kind, id) => `<svg data-kind="${kind}" data-id="${id}"></svg>` },
    });

    const subMember = group.members.find((m) => m.key === 'worker:w-q');
    expect(subMember).toMatchObject({
      serverId: 'srv-a',
      iconSvg: '<svg data-kind="codex" data-id="stage-%9"></svg>',
      subagents: [{ id: 's1', name: 'check-sql', status: 'working', lastMessage: '扫描表结构' }],
      backgroundCommands: [{ label: '10m timer', durationMs: 600_000 }],
      excerpt: 'schema · 要重建索引吗？',
    });
    expect(subMember.excerpt).not.toContain('{');
    expect(group.primaryAttentionMember?.key).toBe('worker:w-q');

    // Ordinary pane needs_you becomes primaryAttentionMember when no worker needs attention
    const paneOnlyAttnGroup = buildPaneGroupCardModel({
      groupId: 'g-pane-attn',
      root: { type: 'split', dir: 'row', ratios: [0.5, 0.5], children: [{ type: 'pane', paneId: '%1' }, { type: 'pane', paneId: '%2' }] },
      cardModelsByPaneId: new Map([
        ['%1', { index: 0, title: 'Shell', status: 'idle', spineSnippet: '' }],
        ['%2', { index: 1, title: 'Claude', status: 'needs_you', serverId: 'srv-a', spineSnippet: '允许写入文件' }],
      ]),
    });
    expect(paneOnlyAttnGroup.primaryAttentionMember?.key).toBe('pane:%2');
  });
});
