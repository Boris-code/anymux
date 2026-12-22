import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  buildAskAnswerKeys,
  buildCodexAskAnswerKeys,
  buildQuestionAnswerKeys,
  formatAskAnswer,
  parseInteractivePromptCard,
  resolveApprovalKeys,
  sendPacedKeysToPane,
  validateSafeMenuKey,
} from '../../lib/agent-hooks/interactive-reply.js';
import { AgentEventService } from '../../lib/agent-events.js';
import { createAgentEventsRouter } from '../../lib/api/agent-events.js';
import { apply as applyAgentEventsPlugin } from '../../plugins/agent-events/index.js';

function makeNotificationStore() {
  const items = [];
  const markedPanes = [];
  return {
    items,
    markedPanes,
    add(item) {
      const rec = { id: `n_${items.length + 1}`, read: false, ...item };
      items.push(rec);
      return rec;
    },
    markReadByPane(paneId) {
      markedPanes.push(paneId);
      for (const item of items) {
        if (item.paneId === paneId) item.read = true;
      }
    },
  };
}

describe('interactive-reply pure encoders & validators', () => {
  it('resolves agent-specific approval keys accurately', () => {
    for (const agent of ['claude', 'claude-code', 'openclaude', 'qoder', 'qodercli', 'qoder-cn', 'codex', 'codex-cli']) {
      expect(resolveApprovalKeys(agent, 'allow')).toEqual([{ raw: '1' }]);
      expect(resolveApprovalKeys(agent, 'deny')).toEqual([{ raw: '\x1b' }]);
    }

    for (const agent of ['antigravity', 'agy', 'antigravity-cli']) {
      expect(resolveApprovalKeys(agent, 'allow')).toEqual([{ raw: '\r' }]);
      expect(resolveApprovalKeys(agent, 'deny')).toEqual([{ raw: '\x1b' }]);
    }

    for (const agent of ['gemini', 'aider', 'unknown', '']) {
      expect(resolveApprovalKeys(agent, 'allow')).toEqual([{ raw: 'y' }, { raw: '\r' }]);
      expect(resolveApprovalKeys(agent, 'deny')).toEqual([{ raw: 'n' }, { raw: '\r' }]);
    }
  });

  it('strictly validates safe menu key whitelist and blocks command injection', () => {
    expect(validateSafeMenuKey('\r')).toBe(true);
    expect(validateSafeMenuKey('\x1b')).toBe(true);
    expect(validateSafeMenuKey('\x1b[B\r')).toBe(true);
    expect(validateSafeMenuKey('\x1b[A\x1b[A\r')).toBe(true);
    expect(validateSafeMenuKey('\x1b[B\x1b[A\r')).toBe(true);

    const unsafe = [
      '',
      null,
      undefined,
      123,
      '1',
      'y\r',
      'rm -rf /\r',
      '\x1b[B;ls\r',
      '\x1b[C\r',
      '\x1b[2J\r',
      '\r\n',
      '\x1b\r',
      '\rls\r',
      '\x1b]0;title\x07',
    ];
    for (const bad of unsafe) {
      expect(validateSafeMenuKey(bad)).toBe(false);
    }
  });

  it('parses all interactivePrompt card formats and rejects tampered envelopes', () => {
    const qCard = parseInteractivePromptCard(JSON.stringify({
      questions: [{
        question: 'Choose database?',
        header: 'DB',
        multiSelect: false,
        options: [
          { label: 'Postgres (Recommended)', description: 'ACID SQL' },
          { label: 'SQLite', description: 'Embedded' },
        ],
      }],
    }), { agentType: 'claude', toolName: 'AskUserQuestion' });
    expect(qCard).toMatchObject({
      kind: 'question',
      agentType: 'claude',
      title: 'Choose database?',
    });
    expect(qCard.questions[0].options[0]).toMatchObject({
      label: 'Postgres (Recommended)',
      displayLabel: 'Postgres',
      recommended: true,
      description: 'ACID SQL',
    });

    const approvalCard = parseInteractivePromptCard(JSON.stringify({
      approval: { tool: 'Bash', summary: 'pnpm db:migrate', noAlways: true },
    }), { agentType: 'codex' });
    expect(approvalCard).toMatchObject({
      kind: 'approval',
      toolName: 'Bash',
      title: 'Bash: pnpm db:migrate',
      approval: { tool: 'Bash', summary: 'pnpm db:migrate', noAlways: true },
    });

    const trustCard = parseInteractivePromptCard(JSON.stringify({
      folderTrust: { trustSend: '\x1b[B\r', escBack: true },
    }), { agentType: 'codex' });
    expect(trustCard).toMatchObject({
      kind: 'trust',
      folderTrust: { trustSend: '\x1b[B\r', exitSend: '\x1b', escBack: true },
    });
    expect(parseInteractivePromptCard(JSON.stringify({
      folderTrust: { trustSend: 'rm -rf /\r', escBack: false },
    }))).toBeNull();

    const menuCard = parseInteractivePromptCard(JSON.stringify({
      startupMenu: {
        description: 'Pick startup profile',
        choices: [
          { label: 'Default', send: '\r' },
          { label: 'Skip', send: '\x1b[B\r' },
          { label: 'Cancel', send: '\x1b' },
        ],
      },
    }));
    expect(menuCard).toMatchObject({
      kind: 'menu',
      description: 'Pick startup profile',
      choices: [
        { label: 'Default', send: '\r' },
        { label: 'Skip', send: '\x1b[B\r' },
        { label: 'Cancel', send: '\x1b' },
      ],
    });
    expect(parseInteractivePromptCard(JSON.stringify({
      startupMenu: {
        description: 'Evil menu',
        choices: [{ label: 'Run', send: 'touch /tmp/pwn\r' }],
      },
    }))).toBeNull();

    const interactiveCard = parseInteractivePromptCard(JSON.stringify({
      interactive: { tool: 'ExitPlanMode', summary: 'Approve implementation plan' },
    }), { interactiveKind: 'plan' });
    expect(interactiveCard).toMatchObject({
      kind: 'plan',
      toolName: 'ExitPlanMode',
      title: 'Approve implementation plan',
    });
  });

  it('encodes question answers for omp, asyncAttention, Claude/Antigravity, and Codex', () => {
    const singlePrompt = JSON.stringify({
      questions: [{
        question: 'Which framework?',
        multiSelect: false,
        options: [{ label: 'Vitest' }, { label: 'Jest' }, { label: 'Node test' }],
      }],
    });

    // omp requires terminal
    expect(buildQuestionAnswerKeys({
      agentType: 'omp',
      interactivePrompt: singlePrompt,
      selections: [{ indices: [0] }],
    })).toMatchObject({ requiresTerminal: true, keys: [] });

    // asyncAttention formats quoted message matching Codex clients
    const asyncBuilt = buildQuestionAnswerKeys({
      agentType: 'codex',
      interactivePrompt: singlePrompt,
      selections: [{ indices: [0], other: 'with coverage' }],
      asyncAttention: true,
    });
    expect(asyncBuilt.requiresTerminal).toBe(false);
    expect(asyncBuilt.replyAsMessage).toBe(true);
    expect(asyncBuilt.message).toBe('> Which framework?\n\nVitest, with coverage');
    expect(asyncBuilt.keys).toEqual([
      { text: '> Which framework?\n\nVitest, with coverage' },
      { raw: '\r' },
    ]);

    // Claude / Antigravity single-select
    expect(buildQuestionAnswerKeys({
      agentType: 'claude',
      interactivePrompt: singlePrompt,
      selections: [{ indices: [1] }],
    }).keys).toEqual([{ raw: '2' }]);

    expect(buildQuestionAnswerKeys({
      agentType: 'antigravity',
      interactivePrompt: singlePrompt,
      selections: [{ indices: [], other: 'Custom runner' }],
    }).keys).toEqual([
      { raw: '4' },
      { text: 'Custom runner' },
      { raw: '\r' },
    ]);

    // Claude multi-select + other
    const multiSelectPrompt = JSON.stringify({
      questions: [{
        question: 'Enable features?',
        multiSelect: true,
        options: [{ label: 'Lint' }, { label: 'Types' }, { label: 'Bench' }],
      }],
    });
    expect(buildQuestionAnswerKeys({
      agentType: 'claude',
      interactivePrompt: multiSelectPrompt,
      selections: [{ indices: [0, 2], other: 'E2E' }],
    }).keys).toEqual([
      { raw: '1' },
      { raw: '3' },
      { raw: '4' },
      { text: 'E2E' },
      { raw: '\r' },
      { raw: '\x1b[C' },
      { raw: '\r' },
    ]);

    // Multi-question prompt with one skipped question
    const multiQPrompt = JSON.stringify({
      questions: [
        { question: 'Q1', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] },
        { question: 'Q2', multiSelect: false, options: [{ label: 'X' }, { label: 'Y' }] },
      ],
    });
    expect(buildQuestionAnswerKeys({
      agentType: 'claude',
      interactivePrompt: multiQPrompt,
      selections: [{ indices: [0] }, { indices: [] }],
    }).keys).toEqual([
      { raw: '1' },
      { raw: '\x1b[C' },
      { raw: '\r' },
    ]);

    // Preview selector: row 0 with note moves focus first
    const previewKeys = buildAskAnswerKeys({
      questions: [{
        question: 'Pick layout',
        multiSelect: false,
        hasPreviews: true,
        options: [{ label: 'Grid', preview: '...' }, { label: 'List', preview: '...' }],
      }],
    }, [{ indices: [0], other: 'compact gap' }]);
    expect(previewKeys).toEqual([
      { raw: '2' },
      { raw: '1' },
      { raw: 'n' },
      { text: 'compact gap' },
      { raw: '\r' },
    ]);

    // Codex: direct digit selection vs shortest-path arrow navigation + Tab for notes + unanswered confirmation
    expect(buildQuestionAnswerKeys({
      agentType: 'codex',
      interactivePrompt: singlePrompt,
      selections: [{ indices: [2] }],
    }).keys).toEqual([{ raw: '3' }]);

    // 3 options -> 4 rows total (0..3). Free text without selectedIndex targets row 3 -> 1 Up is shorter than 3 Downs.
    expect(buildQuestionAnswerKeys({
      agentType: 'codex',
      interactivePrompt: singlePrompt,
      selections: [{ indices: [], other: 'bun test' }],
    }).keys).toEqual([
      { raw: '\x1b[A' },
      { raw: '\t' },
      { text: 'bun test' },
      { raw: '\r' },
    ]);

    // Codex multi-question with unanswered second question
    expect(buildCodexAskAnswerKeys({
      questions: [
        { question: 'Q1', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] },
        { question: 'Q2', multiSelect: false, options: [{ label: 'X' }, { label: 'Y' }] },
      ],
    }, [{ indices: [0] }, { indices: [] }])).toEqual([
      { raw: '1' },
      { raw: '\x7f' },
      { raw: '\r' },
      { raw: '\r' },
    ]);

    // Plain formatAskAnswer helper
    expect(formatAskAnswer({
      questions: [{ question: 'Deploy?', multiSelect: false, options: [{ label: 'Yes' }] }],
    }, [{ indices: [0] }])).toBe('Yes');
  });

  it('sends paced tmux send-keys with proper control mapping, literal -- protection, and bracketed paste for multiline text', async () => {
    const calls = [];
    const sleeps = [];
    const tmux = {
      run: vi.fn(async (args) => { calls.push(args); return ''; }),
      prefillText: vi.fn(async (paneId, text) => { calls.push(['prefillText', paneId, text]); }),
    };

    const res = await sendPacedKeysToPane(
      tmux,
      '%42',
      [
        { raw: '\x1b[B\x1b[B\r' },
        { raw: '\x1b[A' },
        { raw: '\x1b[C' },
        { raw: '\t' },
        { raw: '\x1b' },
        { raw: '1' },
        { text: '-leading-dash\x1b[31m' },
        { text: '> Q1\n\nAnswer 1' },
      ],
      {
        stepDelayMs: 30,
        sleep: async (ms) => { sleeps.push(ms); },
      },
    );

    expect(res.sent).toBe(10);
    expect(sleeps).toEqual(Array(9).fill(30));
    expect(calls).toEqual([
      ['send-keys', '-t', '%42', 'Down'],
      ['send-keys', '-t', '%42', 'Down'],
      ['send-keys', '-t', '%42', 'Enter'],
      ['send-keys', '-t', '%42', 'Up'],
      ['send-keys', '-t', '%42', 'Right'],
      ['send-keys', '-t', '%42', 'Tab'],
      ['send-keys', '-t', '%42', 'Escape'],
      ['send-keys', '-t', '%42', '-l', '--', '1'],
      ['send-keys', '-t', '%42', '-l', '--', '-leading-dash[31m'],
      ['prefillText', '%42', '> Q1\n\nAnswer 1'],
    ]);
  });
});

describe('POST /api/agent-events/interactive-reply HTTP contract', () => {
  function setupApp({
    now = 100_000,
    liveInstance = '12345:1700000000',
    monitorPanes = {},
    tmuxOverride = null,
  } = {}) {
    const notificationStore = makeNotificationStore();
    const agentEvents = new AgentEventService({ notificationStore, now: () => now });
    const tmuxCalls = [];
    const tmux = tmuxOverride || {
      getServerInstance: vi.fn(async () => liveInstance),
      run: vi.fn(async (args) => { tmuxCalls.push(args); return ''; }),
      prefillText: vi.fn(async (paneId, text) => { tmuxCalls.push(['prefillText', paneId, text]); }),
    };
    const emittedReplies = [];
    const app = express();
    app.use(express.json());
    app.use('/api/agent-events', createAgentEventsRouter(agentEvents, {
      getTmux: () => tmux,
      getServerInstance: async () => liveInstance,
      getPaneStatus: (paneId) => monitorPanes[paneId] || null,
      onInteractiveReply: (ev) => emittedReplies.push(ev),
      stepDelayMs: 0,
    }));
    return { app, agentEvents, notificationStore, tmux, tmuxCalls, emittedReplies };
  }

  it('validates paneId, kind, unsafe choiceSend, and cross-origin requests', async () => {
    const { app } = setupApp();

    await request(app)
      .post('/api/agent-events/interactive-reply')
      .set('Origin', 'https://evil.example')
      .set('Host', '127.0.0.1:7699')
      .send({ paneId: '%1', kind: 'approval', decision: 'allow' })
      .expect(403);

    const badPane = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: 'not-a-pane', kind: 'approval', decision: 'allow' })
      .expect(400);
    expect(badPane.body.ok).toBe(false);

    const badKind = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%1', kind: 'exec', decision: 'allow' })
      .expect(400);
    expect(badKind.body.code).toBe('invalid_kind');

    const unsafeMenu = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%1', kind: 'menu', choiceSend: 'rm -rf /\r' })
      .expect(400);
    expect(unsafeMenu.body.code).toBe('unsafe_key');
  });

  it('rejects stale serverInstance (409), stale prompts (409), baseline drift (409), and omp questions (422)', async () => {
    const { app, agentEvents } = setupApp({
      now: 50_000,
      liveInstance: '999:1700000000',
      monitorPanes: {
        '%20': {
          paneId: '%20',
          agentType: 'claude',
          status: 'permission',
          updatedAt: 50_000,
          stateStartedAt: 49_500,
        },
      },
    });

    agentEvents.ingest({
      paneId: '%20',
      agent: 'claude',
      event: 'PermissionRequest',
      toolName: 'Bash',
      toolInput: { command: 'pnpm test' },
    });

    // Wrong serverInstance -> 409 stale_instance
    const staleInst = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%20', serverInstance: '111:1600000000', kind: 'approval', decision: 'allow' })
      .expect(409);
    expect(staleInst.body).toMatchObject({ ok: false, code: 'stale_instance' });

    // Non-waiting pane -> 409 stale_prompt
    const notWaiting = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%99', kind: 'approval', decision: 'allow' })
      .expect(409);
    expect(notWaiting.body).toMatchObject({ ok: false, code: 'stale_prompt' });

    // baselineUpdatedAt drift -> 409 stale_prompt
    const driftedUpd = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%20', baselineUpdatedAt: 40_000, kind: 'approval', decision: 'allow' })
      .expect(409);
    expect(driftedUpd.body).toMatchObject({ ok: false, code: 'stale_prompt' });

    // baselineStateStartedAt drift -> 409 stale_prompt
    const driftedStart = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%20', baselineUpdatedAt: 50_000, baselineStateStartedAt: 48_000, kind: 'approval', decision: 'allow' })
      .expect(409);
    expect(driftedStart.body).toMatchObject({ ok: false, code: 'stale_prompt' });

    // omp interactive question -> 422 terminal_required
    agentEvents.ingest({
      paneId: '%21',
      agent: 'omp',
      event: 'PreToolUse',
      toolName: 'AskUserQuestion',
      toolInput: { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] },
    });
    const ompRes = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%21', kind: 'question', selections: [{ indices: [0] }] })
      .expect(422);
    expect(ompRes.body).toMatchObject({ ok: false, code: 'terminal_required' });
  });

  it('sends accurate keys for approvals, questions, async questions, and screen-only folderTrust/startupMenu and advances state to working', async () => {
    const monitorPanes = {
      '%30': {
        paneId: '%30',
        agentType: 'claude',
        status: 'permission',
        source: 'screen',
        interactiveKind: 'trust',
        interactivePrompt: JSON.stringify({ folderTrust: { trustSend: '\r', escBack: false } }),
        updatedAt: 70_000,
      },
      '%31': {
        paneId: '%31',
        agentType: 'codex',
        status: 'permission',
        source: 'screen',
        interactiveKind: 'menu',
        interactivePrompt: JSON.stringify({
          startupMenu: {
            description: 'Model picker',
            choices: [{ label: 'Default', send: '\r' }, { label: 'Fast', send: '\x1b[B\r' }],
          },
        }),
        updatedAt: 70_000,
      },
    };
    const { app, agentEvents, notificationStore, tmuxCalls, emittedReplies } = setupApp({
      now: 70_000,
      liveInstance: '555:1700000000',
      monitorPanes,
    });

    // 1. Antigravity ask_permission allow -> sends Enter, clears openFeedbackTools, marks read, advances to working
    agentEvents.ingest({
      paneId: '%10',
      agent: 'antigravity',
      event: 'PreToolUse',
      toolName: 'ask_permission',
      toolInput: { command: 'git status' },
      stepIdx: 1,
    });
    expect(agentEvents.getPaneState('%10')?.status).toBe('permission');

    const agyRes = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({
        paneId: '%10',
        serverInstance: '555:1700000000',
        baselineUpdatedAt: 70_000,
        kind: 'approval',
        decision: 'allow',
      })
      .expect(200);
    expect(agyRes.body).toEqual({
      success: true,
      ok: true,
      paneId: '%10',
      kind: 'approval',
      optimisticStatus: 'working',
    });
    expect(tmuxCalls).toEqual([['send-keys', '-t', '%10', 'Enter']]);
    expect(agentEvents.getPaneState('%10')).toMatchObject({
      status: 'working',
      state: 'agent_running',
      interactivePrompt: '',
    });
    expect(notificationStore.markedPanes).toContain('%10');
    expect(emittedReplies.at(-1)).toMatchObject({ paneId: '%10', state: 'agent_running', status: 'working' });

    // 2. Claude question selections -> sends digit
    tmuxCalls.length = 0;
    agentEvents.ingest({
      paneId: '%11',
      agent: 'claude',
      event: 'PreToolUse',
      toolName: 'AskUserQuestion',
      toolInput: {
        questions: [{
          question: 'Pick style',
          multiSelect: false,
          options: [{ label: 'Compact (Recommended)' }, { label: 'Expanded' }],
        }],
      },
    });
    await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({
        paneId: '%11',
        kind: 'question',
        selections: [{ indices: [0] }],
      })
      .expect(200);
    expect(tmuxCalls).toEqual([['send-keys', '-t', '%11', '-l', '--', '1']]);
    expect(agentEvents.getPaneState('%11')?.status).toBe('working');

    // 3. Codex async question -> sends quoted bracketed paste + Enter
    tmuxCalls.length = 0;
    agentEvents.ingest({
      paneId: '%12',
      agent: 'codex',
      event: 'PreToolUse',
      toolName: 'request_user_input_async',
      toolInput: {
        questions: [{ question: 'Target branch?', options: [{ label: 'main' }, { label: 'dev' }] }],
      },
    });
    await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({
        paneId: '%12',
        kind: 'question',
        selections: [{ indices: [1] }],
      })
      .expect(200);
    expect(tmuxCalls).toEqual([
      ['prefillText', '%12', '> Target branch?\n\ndev'],
      ['send-keys', '-t', '%12', 'Enter'],
    ]);
    expect(agentEvents.getPaneState('%12')?.status).toBe('working');

    // 4. Screen-only folderTrust from monitorState
    tmuxCalls.length = 0;
    await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%30', baselineUpdatedAt: 70_000, kind: 'trust', decision: 'allow' })
      .expect(200);
    expect(tmuxCalls).toEqual([['send-keys', '-t', '%30', 'Enter']]);
    expect(agentEvents.getPaneState('%30')?.status).toBe('working');

    // 5. Screen-only startupMenu from monitorState
    tmuxCalls.length = 0;
    await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%31', kind: 'menu', choiceSend: '\x1b[B\r' })
      .expect(200);
    expect(tmuxCalls).toEqual([
      ['send-keys', '-t', '%31', 'Down'],
      ['send-keys', '-t', '%31', 'Enter'],
    ]);
  });

  it('wires interactive-reply through plugins/agent-events/index.js with injected tmux & status', async () => {
    const tmuxCalls = [];
    const emitted = [];
    let mountedRouter = null;
    const fakeTmux = {
      getServerInstance: async () => '777:1700000000',
      run: vi.fn(async (args) => { tmuxCalls.push(args); return ''; }),
    };
    const fakeMonitor = {
      getServerInstance: () => '777:1700000000',
      getLivePaneDescriptors: () => [{ paneId: '%5', agentType: 'claude', sessionName: 's', windowId: '@0', windowIndex: 0, path: '/repo' }],
      getAgentStatus: () => ({
        panes: {
          '%5': { paneId: '%5', agentType: 'claude', status: 'permission', updatedAt: 1234 },
        },
      }),
    };

    const ctx = {
      http: { mount: (_p, r) => { mountedRouter = r; } },
      inject: (deps, fn) => {
        if (deps.includes('tmux')) fn({ tmux: fakeTmux, effect: () => {} });
        if (deps.includes('status')) fn({ status: fakeMonitor, effect: () => {} });
      },
      on: () => {},
      emit: (name, payload) => emitted.push({ name, payload }),
      provide: () => {},
    };
    applyAgentEventsPlugin(ctx);

    const app = express();
    app.use(express.json());
    app.use('/api/agent-events', mountedRouter);

    const res = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({
        paneId: '%5',
        serverInstance: '777:1700000000',
        kind: 'approval',
        decision: 'deny',
      })
      .expect(200);
    expect(res.body).toMatchObject({ success: true, ok: true, optimisticStatus: 'working' });
    expect(tmuxCalls).toEqual([['send-keys', '-t', '%5', 'Escape']]);
    expect(emitted.some((e) => e.name === 'status/agent-state' && e.payload.paneId === '%5' && e.payload.state === 'agent_running')).toBe(true);
  });

  it('handles 0/null baselines gracefully and maps tmux pane errors (404 pane_not_found, 409 pane_in_mode)', async () => {
    const { app, agentEvents, tmux } = setupApp({ now: 60_000 });
    agentEvents.ingest({
      paneId: '%61',
      agent: 'claude',
      event: 'PermissionRequest',
      toolName: 'Bash',
      toolInput: { command: 'ls' },
    });

    await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%61', baselineUpdatedAt: 0, baselineStateStartedAt: null, kind: 'approval', decision: 'allow' })
      .expect(200);

    // Pane gone -> 404
    agentEvents.ingest({ paneId: '%62', agent: 'claude', event: 'PermissionRequest', toolName: 'Bash' });
    tmux.run.mockRejectedValueOnce(new Error("can't find pane: %62"));
    const gone = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%62', kind: 'approval', decision: 'allow' })
      .expect(404);
    expect(gone.body).toMatchObject({ ok: false, code: 'pane_not_found' });

    // Copy mode -> 409
    tmux.run.mockRejectedValueOnce(Object.assign(new Error('pane in mode'), { code: 'PANE_IN_MODE' }));
    const copyMode = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({ paneId: '%62', kind: 'approval', decision: 'allow' })
      .expect(409);
    expect(copyMode.body).toMatchObject({ ok: false, code: 'pane_in_mode' });
  });

  it('treats baselineStateStartedAt as authoritative when Notification refreshes updatedAt on the same prompt', async () => {
    let clock = 10_000;
    const monitorPanes = {
      '%65': {
        paneId: '%65',
        agentType: 'claude',
        status: 'permission',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({
          questions: [{ question: 'Proceed?', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }],
        }),
        stateStartedAt: 10_000,
        updatedAt: 10_050,
      },
    };
    const notificationStore = makeNotificationStore();
    const agentEvents = new AgentEventService({ notificationStore, now: () => clock });
    const tmuxCalls = [];
    const tmux = {
      getServerInstance: vi.fn(async () => '888:1700000000'),
      run: vi.fn(async (args) => { tmuxCalls.push(args); return ''; }),
    };

    const app = express();
    app.use(express.json());
    app.use('/api/agent-events', createAgentEventsRouter(agentEvents, {
      getTmux: () => tmux,
      getServerInstance: async () => '888:1700000000',
      getPaneStatus: (paneId) => monitorPanes[paneId] || null,
      stepDelayMs: 0,
    }));

    // PreToolUse at t=10000, then Notification at t=10050 bumps hook updatedAt while stateStartedAt stays 10000
    agentEvents.ingest({
      paneId: '%65',
      agent: 'claude',
      event: 'PreToolUse',
      toolName: 'AskUserQuestion',
      toolInput: { questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
    });
    clock = 10_050;
    agentEvents.ingest({
      paneId: '%65',
      agent: 'claude',
      event: 'Notification',
      message: 'Claude is waiting for your input',
    });

    // Browser sends stale updatedAt=10000 alongside matching stateStartedAt=10000 -> MUST succeed (200)
    await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({
        paneId: '%65',
        baselineUpdatedAt: 10_000,
        baselineStateStartedAt: 10_000,
        kind: 'question',
        selections: [{ indices: [0] }],
      })
      .expect(200);
    expect(tmuxCalls).toEqual([['send-keys', '-t', '%65', '-l', '--', '1']]);

    // When a brand-new prompt epoch starts (stateStartedAt=20000), old baselineStateStartedAt=10000 MUST still 409
    clock = 20_000;
    monitorPanes['%65'] = { ...monitorPanes['%65'], stateStartedAt: 20_000, updatedAt: 20_000 };
    agentEvents.ingest({
      paneId: '%65',
      agent: 'claude',
      event: 'PreToolUse',
      toolName: 'AskUserQuestion',
      toolInput: { questions: [{ question: 'Second question?', options: [{ label: 'A' }] }] },
    });

    const staleEpoch = await request(app)
      .post('/api/agent-events/interactive-reply')
      .send({
        paneId: '%65',
        baselineUpdatedAt: 20_000,
        baselineStateStartedAt: 10_000,
        kind: 'question',
        selections: [{ indices: [0] }],
      })
      .expect(409);
    expect(staleEpoch.body).toMatchObject({ ok: false, code: 'stale_prompt' });
  });

  it('suppresses debounced events in agent-events plugin and forwards settled onDeferredEvent with effect cleanup', async () => {
    const emitted = [];
    const inspectDirtyWorktree = vi.fn(async () => ({ repoRoot: '/repo', dirtyCount: 1 }));
    let mountedRouter = null;
    const deferredListeners = new Set();
    const effectTeardowns = [];

    const mockService = {
      ingest: vi.fn((payload) => ({
        event: {
          paneId: payload.paneId,
          agentType: 'antigravity',
          source: 'antigravity',
          event: 'PreToolUse',
          state: 'waiting_attention',
          cwd: '/repo',
        },
        duplicate: false,
        notification: null,
        debounced: true,
      })),
      getPaneState: vi.fn(() => null),
      onDeferredEvent: vi.fn((fn) => {
        deferredListeners.add(fn);
        return () => deferredListeners.delete(fn);
      }),
    };

    const ctx = {
      http: { mount: (_p, r) => { mountedRouter = r; } },
      inject: () => {},
      on: () => {},
      emit: (name, payload) => emitted.push({ name, payload }),
      provide: () => {},
      effect: (fn, label) => {
        const teardown = fn();
        if (typeof teardown === 'function') effectTeardowns.push({ label, teardown });
      },
    };

    applyAgentEventsPlugin(ctx, { service: mockService, inspectDirtyWorktree });

    const app = express();
    app.use(express.json());
    app.use('/api/agent-events', mountedRouter);

    // Debounced ask_permission must NOT emit status/agent-state, agent-events/raw, or inspectDirtyWorktree
    await request(app)
      .post('/api/agent-events')
      .send({ agent: 'antigravity', event: 'PreToolUse', toolName: 'ask_permission', paneId: '%70', cwd: '/repo' })
      .expect(200);
    await new Promise((r) => setTimeout(r, 15));
    expect(emitted).toHaveLength(0);
    expect(inspectDirtyWorktree).not.toHaveBeenCalled();

    // When deferred timer settles (non-duplicate), emit status/agent-state only (no duplicate status/notifications)
    expect(deferredListeners.size).toBe(1);
    for (const listener of deferredListeners) {
      listener({
        event: { paneId: '%70', agentType: 'antigravity', state: 'waiting_attention', status: 'permission' },
        duplicate: false,
        notification: { id: 'n_deferred', paneId: '%70' },
      });
      listener({
        event: { paneId: '%70', agentType: 'antigravity', state: 'waiting_attention', status: 'permission' },
        duplicate: true,
        notification: null,
      });
    }
    expect(emitted.filter((e) => e.name === 'status/agent-state')).toHaveLength(1);
    expect(emitted.filter((e) => e.name === 'status/notifications')).toHaveLength(0);

    // Plugin disposal unsubscribes deferred listener
    const deferredEffect = effectTeardowns.find((e) => e.label === 'agent-events.deferred');
    expect(deferredEffect).toBeTruthy();
    deferredEffect.teardown();
    expect(deferredListeners.size).toBe(0);
  });
});
