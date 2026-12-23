import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { createAgentEventService } from '../../lib/agent-events.js';
import { fusePaneAgentStatus } from '../../lib/agent-status.js';
import { buildPaneCardModel, buildPaneGroupCardModel } from '../../plugins/workbench/client/stage-card-model.js';
import { createWingCard, renderCockpitView } from '../../plugins/workbench/client/stage-view.js';

const read = (p) => readFileSync(p, 'utf8');
const doms = [];

afterEach(() => {
  vi.useRealTimers();
  while (doms.length) doms.pop().window.close();
});

function bootUiDom({ withNotifications = true, extraHtml = '', matchMedia = null } = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><body>'
    + '<div id="ms-toast"></div>'
    + '<button id="ms-needs-you-pill" hidden></button>'
    + '<button id="bell" class="workspace-notification"><span class="notification-bell-count">0</span></button>'
    + '<div class="ms-sidebar"><div class="subnav" id="tree"></div></div>'
    + extraHtml
    + '</body></html>',
    { url: 'https://panel.test/', runScripts: 'outside-only' },
  );
  doms.push(dom);
  const w = dom.window;
  w.escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  w.api = { get: vi.fn(async () => ({ success: true, data: [] })), post: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) };
  w.Api = {
    activeServerId: () => 'local',
    nodeUrl: (sid, p) => (sid && sid !== 'local' ? `/n/${sid}${p}` : p),
    get: vi.fn(async () => ({})),
    post: vi.fn(async () => ({})),
  };
  w.Auth = { headers: () => ({ 'X-CSRF-Test': '1' }) };
  if (typeof matchMedia === 'function') {
    w.matchMedia = matchMedia;
  }

  w.eval(read('plugins/ui/client/js/slots.js'));
  w.eval(read('plugins/ui/client/js/router.js'));
  w.eval(read('plugins/ui/client/js/store.js'));
  w.eval(read('plugins/ui/client/js/agent-icons-data.js'));
  w.eval(read('plugins/ui/client/js/agent-status.js'));
  w.eval(read('plugins/ui/client/js/app-shell.js'));
  if (withNotifications) {
    w.eval(read('plugins/notifications/client/js/notifications.js'));
  }
  return w;
}

describe('Shared interactive prompt parser & child-row formatter', () => {
  it('parses questions (single/multi/multi-step/recommended), approval, folderTrust, startupMenu, interactive, and rejects unsafe menu keys', () => {
    const w = bootUiDom({ withNotifications: false });
    const icons = w.AgentIcons;

    const qParsed = icons.parseInteractivePrompt(JSON.stringify({
      questions: [
        {
          question: '选择数据库引擎？',
          options: [
            { label: 'PostgreSQL (Recommended)', description: '生产级关系数据库' },
            { label: 'SQLite', description: '轻量嵌入式' },
          ],
        },
        {
          question: '启用哪些附加模块？',
          multiSelect: true,
          options: [
            { label: '审计日志', recommended: true },
            { label: '指标采集' },
          ],
        },
      ],
    }), { agentType: 'claude' });
    expect(qParsed).toMatchObject({
      kind: 'question',
      replyKind: 'question',
      structured: true,
      requiresTerminal: false,
      summary: '选择数据库引擎？',
    });
    expect(qParsed.questions).toHaveLength(2);
    expect(qParsed.questions[0].options[0]).toMatchObject({
      index: 0,
      label: 'PostgreSQL',
      description: '生产级关系数据库',
      recommended: true,
    });
    expect(qParsed.questions[1].multiSelect).toBe(true);
    expect(qParsed.questions[1].options[0].recommended).toBe(true);

    // omp requires terminal
    const ompQ = icons.parseInteractivePrompt(JSON.stringify({ questions: [{ question: '继续？', options: ['是'] }] }), { agentType: 'omp' });
    expect(ompQ.requiresTerminal).toBe(true);

    // approval
    const ap = icons.parseInteractivePrompt(JSON.stringify({ approval: { tool: 'Bash', summary: 'pnpm db:migrate' } }), { agentType: 'claude' });
    expect(ap).toMatchObject({ kind: 'approval', replyKind: 'approval', tool: 'Bash', summary: 'pnpm db:migrate' });

    // folderTrust valid & unsafe injection rejection
    const trustOk = icons.parseInteractivePrompt(JSON.stringify({ folderTrust: { trustSend: '\r', escBack: true } }));
    expect(trustOk).toMatchObject({ kind: 'trust', trustSend: '\r', escBack: true });
    expect(trustOk.choices.map((c) => c.label)).toEqual(['信任目录', '返回']);
    expect(icons.parseInteractivePrompt(JSON.stringify({ folderTrust: { trustSend: 'rm -rf /\r' } }))).toBeNull();

    // startupMenu valid & unsafe injection rejection
    const menuOk = icons.parseInteractivePrompt(JSON.stringify({
      startupMenu: {
        description: '选择启动模式',
        choices: [
          { label: '继续上次会话', send: '\r' },
          { label: '新建会话', send: '\x1b[B\r' },
          { label: '取消', send: '\x1b' },
        ],
      },
    }));
    expect(menuOk).toMatchObject({ kind: 'menu', description: '选择启动模式' });
    expect(menuOk.choices).toHaveLength(3);
    expect(icons.parseInteractivePrompt(JSON.stringify({
      startupMenu: { choices: [{ label: 'evil', send: 'whoami\r' }] },
    }))).toBeNull();

    // interactive plan
    const plan = icons.parseInteractivePrompt(JSON.stringify({ interactive: { tool: 'ExitPlanMode', summary: '审批迁移计划' } }));
    expect(plan).toMatchObject({ kind: 'plan', replyKind: 'approval', isPlan: true, summary: '审批迁移计划' });

    // unstructured fallback
    expect(icons.parseInteractivePrompt('Allow bash?')).toBeNull();
    expect(icons.parseInteractivePrompt('{bad-json')).toBeNull();
  });

  it('formats subagents and background timers/commands up to 3 rows with +N overflow and live countdowns', () => {
    const w = bootUiDom({ withNotifications: false });
    const now = 1_700_000_000_000;
    const formatted = w.AgentIcons.formatChildRows({
      startedAt: now - 11 * 60_000,
      subagents: [
        { id: 's1', name: 'ui-review', status: 'working', prompt: '排查窄屏截断', startedAt: now - 125_000 },
        { id: 's2', role: 'verifier', status: 'permission', toolName: 'Bash', startedAt: now - 30_000 },
        { id: 's3', name: 'finished-one', status: 'done', prompt: 'ignored' },
      ],
      backgroundCommands: [
        '25m timer',
        'npm test',
        '15分钟倒计时',
      ],
    }, { now, maxRows: 3 });

    expect(formatted.total).toBe(5);
    expect(formatted.overflow).toBe(2);
    expect(formatted.rows).toHaveLength(3);
    // Permission subagent prioritized first, then working subagent, then timer
    expect(formatted.rows[0]).toMatchObject({ name: 'verifier', status: 'permission', kind: 'subagent' });
    expect(formatted.rows[1]).toMatchObject({ name: 'ui-review', detail: '排查窄屏截断', timeText: '2m', kind: 'subagent' });
    expect(formatted.rows[2]).toMatchObject({ name: '25m timer', kind: 'timer', timeText: '剩余 14m' });
  });

  it('never leaks opaque UUID/hex subagent IDs, strips Swarm Worker wrappers, formats toolDetail/task/verbs, and numbers multiple unnamed subagents', () => {
    const w = bootUiDom({ withNotifications: false, extraHtml: '<div id="stage-host"></div>' });
    const icons = w.AgentIcons;
    const now = 1_700_000_000_000;

    // 1. Opaque ID detection & name cleanup helpers
    expect(icons.isOpaqueSubagentId('dfec22e6-1866-44d6-b39e-a76cc8ec5297')).toBe(true);
    expect(icons.isOpaqueSubagentId('dfec22e6')).toBe(true);
    expect(icons.isOpaqueSubagentId('a1b2c3')).toBe(true);
    expect(icons.isOpaqueSubagentId('deadbeefdeadbeef')).toBe(true);
    expect(icons.isOpaqueSubagentId('sub-1700000000000-1')).toBe(true);
    expect(icons.isOpaqueSubagentId('worker-dfec22e6')).toBe(true);
    expect(icons.isOpaqueSubagentId('layout-fixer')).toBe(false);
    expect(icons.isOpaqueSubagentId('sub-a')).toBe(false);
    // Legitimate hex-letter English words, plain numbers, and prefixed names must NOT be misclassified as opaque IDs
    for (const validName of ['cafe', 'dead', 'feed', 'facade', 'decade', 'beaded', 'deface', '123456', '20261223', 'worker-facade', 'agent-decade', 'task-123456']) {
      expect(icons.isOpaqueSubagentId(validName)).toBe(false);
      expect(icons.cleanSubagentName(validName)).toBe(validName);
    }
    expect(icons.cleanSubagentName('Swarm Worker (layout-fixer)')).toBe('layout-fixer');
    expect(icons.cleanSubagentName('Swarm Worker (facade)')).toBe('facade');
    expect(icons.cleanSubagentName('Swarm Worker (dfec22e6)')).toBe('');
    expect(icons.cleanSubagentName('dfec22e6-1866-44d6-b39e-a76cc8ec5297')).toBe('');

    // 2. Extended tool verb mappings
    expect(icons.formatSubagentToolVerb('view_file')).toBe('读取');
    expect(icons.formatSubagentToolVerb('replace_file_content')).toBe('编辑');
    expect(icons.formatSubagentToolVerb('multi_replace_file_content')).toBe('编辑');
    expect(icons.formatSubagentToolVerb('grep_search')).toBe('检索');
    expect(icons.formatSubagentToolVerb('find_by_name')).toBe('检索');
    expect(icons.formatSubagentToolVerb('search_web')).toBe('检索');
    expect(icons.formatSubagentToolVerb('run_workflow')).toBe('工作流');
    expect(icons.formatSubagentToolVerb('swarm')).toBe('协调团队');
    expect(icons.formatSubagentToolVerb('post_message')).toBe('汇报');
    expect(icons.formatSubagentToolVerb('send_message')).toBe('汇报');
    expect(icons.formatSubagentToolVerb('invoke_subagent')).toBe('派发子任务');
    expect(icons.formatSubagentToolVerb('browser_navigate')).toBe('浏览器');

    // 3. Single UUID-only subagent with run_command -> never exposes dfec22e6, falls back to 子代理 · 执行
    const uuidOnly = icons.formatChildRows({
      agentType: 'antigravity',
      subagents: [
        { id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', agentType: 'antigravity', status: 'working', toolName: 'run_command', startedAt: now - 45_000 },
      ],
    }, { now, maxRows: 5 });
    expect(uuidOnly.rows).toHaveLength(1);
    expect(uuidOnly.rows[0]).toMatchObject({ name: '子代理', detail: '执行', timeText: '45s' });
    expect(uuidOnly.rows[0].name).not.toContain('dfec22e6');

    // 4. Named + toolDetail, Swarm Worker role + task, short label, cross-agentType, generic role ignored, long label moves to detail
    const rich = icons.formatChildRows({
      agentType: 'antigravity',
      subagents: [
        { id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', name: 'layout-fixer', status: 'working', toolName: 'edit_file', toolDetail: '编辑 workbench.css', startedAt: now - 15_000 },
        { id: '99aa11bb-1866-44d6-b39e-a76cc8ec5297', role: 'Swarm Worker (ui-verifier)', status: 'working', task: 'Verify UI fixes', toolName: 'run_command' },
        { id: 'sub-1700000000000-3', role: 'worker', agentType: 'codex', status: 'working', toolName: 'view_file' },
        { id: 'sub-1700000000000-4', label: 'lint-check', status: 'working', toolName: 'grep_search' },
        { id: 'sub-1700000000000-5', role: 'subagent', label: '检查整个侧边栏实时子代理任务在窄屏下的截断和溢出表现', status: 'working' },
      ],
    }, { now, maxRows: 10 });
    expect(rich.rows.map((r) => [r.name, r.detail])).toEqual([
      ['layout-fixer', '编辑 workbench.css'],
      ['ui-verifier', 'Verify UI fixes'],
      ['Codex', '读取'],
      ['lint-check', '检索'],
      ['子代理', '检查整个侧边栏实时子代理任务在窄屏下的截断和溢出表现'],
    ]);

    // 5. Multiple unnamed subagents (UUID, hex, synthetic ID, string opaque ID) -> 子代理 1 / 子代理 2 / 子代理 3
    const multiUnnamed = icons.formatChildRows({
      agentType: 'antigravity',
      subagents: [
        { id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', status: 'working', label: 'dfec22e6', toolName: 'run_command' },
        { id: '1234abcd', name: '1234abcd', status: 'working', toolName: 'replace_file_content' },
        'sub-1700000000000-9',
      ],
    }, { now, maxRows: 5 });
    expect(multiUnnamed.rows.map((r) => [r.name, r.detail])).toEqual([
      ['子代理 1', '执行'],
      ['子代理 2', '编辑'],
      ['子代理 3', ''],
    ]);
    expect(multiUnnamed.rows.map((r) => r.name).join(' ')).not.toMatch(/dfec22e6|1234abcd|sub-1700000000000/);

    // 6. End-to-end UI rendering consistency across Live Strip + Stage wing card
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '11:22',
      actions: {},
      sessions: [{
        id: '$1',
        name: 'work',
        windows: [{ id: '@1', index: 0, name: 'dev', panes: [{ id: '%6', index: 0, command: 'agy', active: true }] }],
      }],
    });
    const paneInfo = {
      paneId: '%6',
      agentType: 'antigravity',
      appKind: 'antigravity',
      status: 'working',
      subagents: [
        { id: 'dfec22e6-1866-44d6-b39e-a76cc8ec5297', status: 'working', toolName: 'run_command' },
        { id: 'aa11bb22-1866-44d6-b39e-a76cc8ec5297', name: 'layout-fixer', status: 'working', toolDetail: '编辑 workbench.css' },
        { id: 'cc33dd44-1866-44d6-b39e-a76cc8ec5297', role: 'Swarm Worker (ui-verifier)', status: 'working', task: 'Verify UI fixes' },
      ],
      updatedAt: now,
    };
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '11:22',
      updatedAt: now,
      panes: { '%6': paneInfo },
      windows: { '@1': { windowId: '@1', status: 'working', appKind: 'antigravity', agentCount: 1 } },
      sessions: { '$1': { sessionId: '$1', status: 'working', agentCount: 1 } },
    });

    const tree = w.document.getElementById('tree');
    tree.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1' } });
    const liveChildren = [...tree.querySelectorAll('.sb-live-entry[data-pane="%6"] .tree-agent-child:not(.is-overflow)')];
    expect(liveChildren).toHaveLength(3);
    expect(liveChildren[0].querySelector('.agent-child-name')?.textContent).toBe('子代理');
    expect(liveChildren[0].querySelector('.agent-child-detail')?.textContent).toBe('执行');
    expect(liveChildren[1].querySelector('.agent-child-name')?.textContent).toBe('layout-fixer');
    expect(liveChildren[1].querySelector('.agent-child-detail')?.textContent).toBe('编辑 workbench.css');
    expect(liveChildren[2].querySelector('.agent-child-name')?.textContent).toBe('ui-verifier');
    expect(liveChildren[2].querySelector('.agent-child-detail')?.textContent).toBe('Verify UI fixes');
    expect(tree.textContent).not.toContain('dfec22e6');

    const cardModel = buildPaneCardModel({ paneId: '%6', meta: { index: 0, command: 'agy', cwd: '/repo' } }, {
      global: w,
      serverId: 'local',
      agentInfo: paneInfo,
      now,
    });
    const wingCard = createWingCard(w.document, { paneId: '%6', meta: { index: 0, command: 'agy' } }, { cardModel });
    const wingRows = [...wingCard.querySelectorAll('.seam-wing-children .seam-wing-child')];
    expect(wingRows).toHaveLength(2);
    expect(wingRows[0].querySelector('.seam-wing-child-name')?.textContent).toBe('子代理');
    expect(wingRows[0].querySelector('.seam-wing-child-detail')?.textContent).toBe('· 执行');
    expect(wingRows[1].querySelector('.seam-wing-child-name')?.textContent).toBe('layout-fixer');
    expect(wingRows[1].querySelector('.seam-wing-child-detail')?.textContent).toBe('· 编辑 workbench.css');
    expect(wingCard.textContent).not.toContain('dfec22e6');
  });

  it('connects backend metadata resolution and fusion end-to-end: prefers live toolDetail over plan task, falls back to task on empty toolDetail, and never leaks opaque IDs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anymux-e2e-subagent-'));
    const brainDir = join(dir, 'brain');
    const stateFile = join(dir, 'agent-states.json');
    const rootUuid = '1796007f-0445-4ef3-8c34-bcf28d92cc38';
    const childUuid = 'dfec22e6-1866-44d6-b39e-a76cc8ec5297';
    try {
      const sysGen = join(brainDir, rootUuid, '.system_generated');
      mkdirSync(join(sysGen, 'subagents'), { recursive: true });
      mkdirSync(join(sysGen, 'swarm'), { recursive: true });
      writeFileSync(join(sysGen, 'subagents', `${childUuid}.json`), JSON.stringify({
        conversationId: childUuid,
        subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (layout-fixer)' },
      }), 'utf8');
      writeFileSync(join(sysGen, 'swarm', 'members.json'), JSON.stringify({
        members: { 'layout-fixer': { conversation_id: childUuid, role: 'worker' } },
      }), 'utf8');
      writeFileSync(join(sysGen, 'swarm', 'plan.json'), JSON.stringify({
        tasks: { 'layout-fixer': '修复侧边栏与驾驶舱对齐' },
      }), 'utf8');

      let now = 1_760_000_000_000;
      const service = createAgentEventService({ antigravityBrainDir: brainDir, now: () => now });
      service.ingest({
        agent: 'antigravity',
        event: 'PreInvocation',
        paneId: '%88',
        conversationId: rootUuid,
        lastUserInput: '优化界面',
      });
      now += 1_000;
      service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%88',
        conversationId: childUuid,
        parentConversationId: rootUuid,
        toolCall: { name: 'edit_file', args: { Path: '/repo/plugins/ui/workbench.css' } },
      });

      const fusedEdit = fusePaneAgentStatus({
        pane: { id: '%88', command: 'agy', title: 'agy', path: '/repo', windowId: '@8' },
        processMatch: { agentType: 'antigravity', pid: 880, command: 'agy' },
        hookState: service.getPaneState('%88'),
        now: now + 5_000,
      });

      const w = bootUiDom({ withNotifications: false });
      const editRows = w.AgentIcons.formatChildRows(fusedEdit, { now: now + 5_000, maxRows: 5 });
      expect(editRows.rows).toHaveLength(1);
      expect(editRows.rows[0]).toMatchObject({
        name: 'layout-fixer',
        detail: '编辑 workbench.css',
        timeText: '5s',
      });
      const editHtml = w.AppShell._renderAgentChildrenHtml(fusedEdit, { now: now + 5_000, maxRows: 5 });
      expect(editHtml).toContain('layout-fixer');
      expect(editHtml).toContain('编辑 workbench.css');
      expect(editHtml).not.toContain('dfec22e6');

      // Switch to a tool with no toolDetail -> backend clears stale toolDetail, UI falls back to plan.json task
      now += 10_000;
      service.ingest({
        agent: 'antigravity',
        event: 'PreToolUse',
        paneId: '%88',
        conversationId: childUuid,
        parentConversationId: rootUuid,
        toolCall: { name: 'read_board', args: {} },
      });
      const fusedFallback = fusePaneAgentStatus({
        pane: { id: '%88', command: 'agy', title: 'agy', path: '/repo', windowId: '@8' },
        processMatch: { agentType: 'antigravity', pid: 880, command: 'agy' },
        hookState: service.getPaneState('%88'),
        now: now + 5_000,
      });
      const fallbackRows = w.AgentIcons.formatChildRows(fusedFallback, { now: now + 5_000, maxRows: 5 });
      expect(fallbackRows.rows).toHaveLength(1);
      expect(fallbackRows.rows[0]).toMatchObject({
        name: 'layout-fixer',
        detail: '修复侧边栏与驾驶舱对齐',
      });
      const fallbackHtml = w.AppShell._renderAgentChildrenHtml(fusedFallback, { now: now + 5_000, maxRows: 5 });
      expect(fallbackHtml).toContain('layout-fixer');
      expect(fallbackHtml).toContain('修复侧边栏与驾驶舱对齐');
      expect(fallbackHtml).not.toContain('dfec22e6');

      // Legacy 3-tuple persisted state with only sessionId (no mainConversationId) enriches and renders cleanly
      writeFileSync(stateFile, JSON.stringify({
        version: 1,
        savedAt: now,
        panes: {
          '%89': {
            paneId: '%89',
            agentType: 'antigravity',
            source: 'antigravity',
            origin: 'hook',
            state: 'agent_running',
            status: 'working',
            mainStatus: 'working',
            event: 'PreToolUse',
            sessionId: rootUuid,
            subagents: [[childUuid, 'working', 'antigravity']],
            updatedAt: now,
          },
        },
      }), 'utf8');
      const restoredSvc = createAgentEventService({
        antigravityBrainDir: brainDir,
        filePath: stateFile,
        now: () => now + 2_000,
      });
      const fusedRestored = fusePaneAgentStatus({
        pane: { id: '%89', command: 'agy', title: 'agy', path: '/repo', windowId: '@8' },
        processMatch: { agentType: 'antigravity', pid: 881, command: 'agy' },
        hookState: restoredSvc.getPaneState('%89'),
        now: now + 2_000,
      });
      const restoredRows = w.AgentIcons.formatChildRows(fusedRestored, { now: now + 2_000, maxRows: 5 });
      expect(restoredRows.rows[0]).toMatchObject({
        name: 'layout-fixer',
        detail: '修复侧边栏与驾驶舱对齐',
      });
      const restoredCardModel = buildPaneCardModel({ paneId: '%89', meta: { index: 0, command: 'agy', cwd: '/repo' } }, {
        global: w,
        serverId: 'local',
        agentInfo: fusedRestored,
        now: now + 2_000,
      });
      const restoredWingCard = createWingCard(w.document, { paneId: '%89', meta: { index: 0, command: 'agy' } }, { cardModel: restoredCardModel });
      expect(restoredWingCard.querySelector('.seam-wing-child-name')?.textContent).toBe('layout-fixer');
      expect(restoredWingCard.querySelector('.seam-wing-child-detail')?.textContent).toBe('· 修复侧边栏与驾驶舱对齐');
      expect(restoredWingCard.textContent).not.toContain('dfec22e6');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Notification drawer structured interactive replies (Option 1A)', () => {
  function seedNotificationEnv() {
    const w = bootUiDom();
    const now = Date.now();
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '99:1234',
      actions: {},
      sessions: [{
        id: '$1',
        name: 'work',
        windows: [{
          id: '@1',
          index: 0,
          name: 'dev',
          panes: [
            { id: '%42', index: 0, command: 'claude', label: 'Agent交互优化' },
            { id: '%51', index: 1, command: 'codex', label: 'db-mig' },
            { id: '%61', index: 2, command: 'claude', label: 'trust-pane' },
          ],
        }],
      }],
    });
    return { w, now };
  }

  it('renders multi-step question with recommended star, submits structured selections, and handles approval & trust', async () => {
    const { w, now } = seedNotificationEnv();
    const qPrompt = JSON.stringify({
      questions: [
        {
          question: '你要选哪个实现方案？',
          options: [
            { label: '方案 A：最小改动', description: '零侵入快答', recommended: true },
            { label: '方案 B：彻底重构' },
          ],
        },
        {
          question: '选择验证项',
          multiSelect: true,
          options: [
            { label: '前端单测', recommended: true },
            { label: '构建检查' },
          ],
        },
      ],
    });
    const apPrompt = JSON.stringify({ approval: { tool: 'Bash', summary: 'pnpm db:migrate --apply-local' } });
    const trustPrompt = JSON.stringify({ folderTrust: { trustSend: '\r', escBack: false } });

    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '99:1234',
      updatedAt: now,
      panes: {
        '%42': {
          paneId: '%42', agentType: 'claude', status: 'permission', interactiveKind: 'question',
          interactivePrompt: qPrompt, updatedAt: now - 1000, stateStartedAt: now - 5000, unread: true,
        },
        '%51': {
          paneId: '%51', agentType: 'codex', status: 'permission', interactiveKind: 'approval',
          toolName: 'Bash', interactivePrompt: apPrompt, updatedAt: now - 2000, stateStartedAt: now - 6000, unread: true,
        },
        '%61': {
          paneId: '%61', agentType: 'claude', status: 'permission', interactiveKind: 'trust',
          interactivePrompt: trustPrompt, updatedAt: now - 3000, stateStartedAt: now - 7000, unread: true,
        },
      },
      windows: {},
      sessions: {},
    });

    const waiting = w.NotificationPanel.needsYou();
    expect(waiting).toHaveLength(3);
    expect(waiting.find((x) => x.paneId === '%42')).toMatchObject({
      interactivePrompt: qPrompt,
      interactiveKind: 'question',
      agentType: 'claude',
      stateStartedAt: now - 5000,
    });

    const fetchCalls = [];
    w.fetch = vi.fn(async (url, init) => {
      fetchCalls.push({ url, body: JSON.parse(init.body), headers: init.headers });
      return { ok: true, status: 200, json: async () => ({ success: true, ok: true, optimisticStatus: 'working' }) };
    });

    const bell = w.document.getElementById('bell');
    w.NotificationPanel.render({ stopPropagation() {} }, bell);
    const panel = w.document.getElementById('notification-panel');
    expect(panel).not.toBeNull();

    // 1. Question item: shows 1/2 step badge, recommended star, and description
    const qItem = panel.querySelector('.notification-needs-you-item[data-notif-id="agent-status:local:%42"]');
    expect(qItem.querySelector('.iq-q-step')?.textContent).toBe('1/2');
    expect(qItem.querySelector('.iq-opt.is-recommended .iq-star')).not.toBeNull();
    expect(qItem.querySelector('.iq-opt-desc')?.textContent).toBe('零侵入快答');

    // Step 1 single-select click advances to step 2/2 without sending yet
    qItem.querySelector('.iq-opt[data-opt-index="0"]').click();
    expect(fetchCalls).toHaveLength(0);
    expect(qItem.querySelector('.iq-q-step')?.textContent).toBe('2/2');

    // Step 2 multi-select toggles both options and submits on 确认提交
    qItem.querySelector('.iq-opt[data-opt-index="0"]').click();
    qItem.querySelector('.iq-opt[data-opt-index="1"]').click();
    qItem.querySelector('.iq-multi-submit').click();
    await new Promise((r) => setTimeout(r, 0));

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe('/api/agent-events/interactive-reply');
    expect(fetchCalls[0].headers['X-CSRF-Test']).toBe('1');
    expect(fetchCalls[0].body).toMatchObject({
      paneId: '%42',
      serverInstance: '99:1234',
      baselineUpdatedAt: now - 1000,
      baselineStateStartedAt: now - 5000,
      kind: 'question',
      selections: [{ indices: [0] }, { indices: [0, 1] }],
    });
    expect(w.AgentStatus.getPane('local', '%42').status).toBe('working');

    // 2. Approval item: click 拒绝 sends decision: 'deny'
    const apItem = panel.querySelector('.notification-needs-you-item[data-notif-id="agent-status:local:%51"]');
    expect(apItem.querySelector('.iq-tool-badge')?.textContent).toBe('Bash');
    expect(apItem.querySelector('.iq-approval-cmd')?.textContent).toBe('pnpm db:migrate --apply-local');
    apItem.querySelector('button[data-decision="deny"]').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchCalls[1].body).toMatchObject({ paneId: '%51', kind: 'approval', decision: 'deny' });

    // 3. Trust item: click 信任目录 sends choiceSend: '\r' and closes panel once 0 waiting remain
    const trustItem = panel.querySelector('.notification-needs-you-item[data-notif-id="agent-status:local:%61"]');
    const trustBtn = [...trustItem.querySelectorAll('button[data-choice-send]')].find((b) => b.dataset.choiceSend === '\r');
    expect(trustBtn?.textContent).toBe('信任目录');
    trustBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchCalls[2].body).toMatchObject({ paneId: '%61', kind: 'trust', choiceSend: '\r' });
    expect(w.document.getElementById('notification-panel')).toBeNull();
  });

  it('handles 409 stale_prompt and 422 terminal_required gracefully with toast, refresh, and jump guidance', async () => {
    const { w, now } = seedNotificationEnv();
    const apPrompt = JSON.stringify({ approval: { tool: 'Bash', summary: 'git push' } });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '99:1234',
      updatedAt: now,
      panes: {
        '%42': {
          paneId: '%42', agentType: 'claude', status: 'permission', interactiveKind: 'approval',
          interactivePrompt: apPrompt, updatedAt: now, stateStartedAt: now - 1000, unread: true,
        },
      },
      windows: {},
      sessions: {},
    });
    const toastSpy = vi.spyOn(w.AppShell, 'toast');
    const fetchStatusSpy = vi.spyOn(w.AgentStatus, 'fetch').mockResolvedValue(null);
    const selectPaneSpy = vi.fn();
    w.Workbench = { selectPane: selectPaneSpy };

    const bell = w.document.getElementById('bell');
    w.NotificationPanel.render({ stopPropagation() {} }, bell);
    const panel = w.document.getElementById('notification-panel');

    // 422 terminal_required -> toasts guidance and displays clickable 跳转终端 CTA
    w.fetch = vi.fn(async () => ({
      ok: false,
      status: 422,
      json: async () => ({ ok: false, code: 'terminal_required', error: '该 Agent 需在终端中直接回答' }),
    }));
    panel.querySelector('button[data-decision="allow"]').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining('跳转终端'));
    expect(fetchStatusSpy).toHaveBeenCalledWith('local');
    const jumpCta = panel.querySelector('.iq-terminal-jump-btn');
    expect(jumpCta).not.toBeNull();
    jumpCta.click();
    expect(selectPaneSpy).toHaveBeenCalledWith('%42');
    expect(w.document.getElementById('notification-panel')).toBeNull();

    // 409 stale_prompt -> toasts and refreshes
    w.NotificationPanel.render({ stopPropagation() {} }, bell);
    w.fetch = vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ ok: false, code: 'stale_prompt', error: '该提示已过期或已处理，已阻止写入' }),
    }));
    w.document.querySelector('#notification-panel button[data-decision="allow"]').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(toastSpy).toHaveBeenCalledWith('该提示已过期或已处理，已阻止写入');
  });

  it('supports startupMenu choiceSend, question freeform text reply, and preserves legacy prefill form when unstructured', async () => {
    const { w, now } = seedNotificationEnv();
    const menuPrompt = JSON.stringify({
      startupMenu: {
        description: '选择启动项',
        choices: [
          { label: '继续上次对话', send: '\r' },
          { label: '重新开始', send: '\x1b[B\r' },
        ],
      },
    });
    const qPrompt = JSON.stringify({
      questions: [{ question: '输入目标环境？', options: [{ label: 'Staging' }] }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '99:1234',
      updatedAt: now,
      panes: {
        '%42': { paneId: '%42', agentType: 'codex', status: 'permission', interactiveKind: 'menu', interactivePrompt: menuPrompt, updatedAt: now, unread: true },
        '%51': { paneId: '%51', agentType: 'claude', status: 'permission', interactiveKind: 'question', interactivePrompt: qPrompt, updatedAt: now, unread: true },
        '%61': { paneId: '%61', agentType: 'claude', status: 'permission', reason: '手动确认输出', updatedAt: now, unread: true },
      },
      windows: {},
      sessions: {},
    });

    const sent = [];
    w.fetch = vi.fn(async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ success: true, ok: true, optimisticStatus: 'working' }) };
    });

    const bell = w.document.getElementById('bell');
    w.NotificationPanel.render({ stopPropagation() {} }, bell);
    const panel = w.document.getElementById('notification-panel');

    // Menu second choice sends '\x1b[B\r'
    const menuItem = panel.querySelector('.notification-needs-you-item[data-notif-id="agent-status:local:%42"]');
    const secondChoice = [...menuItem.querySelectorAll('button[data-choice-send]')].find((b) => b.dataset.choiceSend === '\x1b[B\r');
    expect(secondChoice?.textContent).toBe('重新开始');
    secondChoice.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent[0]).toEqual({
      url: '/api/agent-events/interactive-reply',
      body: expect.objectContaining({ paneId: '%42', kind: 'menu', choiceSend: '\x1b[B\r' }),
    });

    // Question freeform input submits other + text
    const qItem = panel.querySelector('.notification-needs-you-item[data-notif-id="agent-status:local:%51"]');
    const freeInput = qItem.querySelector('.iq-input');
    freeInput.value = 'canary-eu';
    qItem.querySelector('.iq-freeform').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(sent[1]).toEqual({
      url: '/api/agent-events/interactive-reply',
      body: expect.objectContaining({
        paneId: '%51',
        kind: 'question',
        selections: [{ indices: [], other: 'canary-eu' }],
        text: 'canary-eu',
      }),
    });

    // Unstructured item retains legacy prefill form (填入 -> /api/agent-docs/reply)
    const legacyItem = panel.querySelector('.notification-needs-you-item[data-notif-id="agent-status:local:%61"]');
    expect(legacyItem.querySelector('.notification-reply-btn')?.textContent).toBe('填入');
    legacyItem.querySelector('.notification-reply-input').value = 'ok';
    legacyItem.querySelector('.notification-reply-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(sent[2].url).toBe('/api/agent-docs/reply');
  });
});

describe('Sidebar child rows (Option 2A) & hover rich preview card (Option 2B)', () => {
  it('renders indented .tree-agent-children under .tree-agent-row, expands richSingle for backgroundCommands, and auto-collapses when cleared', () => {
    const w = bootUiDom({ withNotifications: false });
    const now = Date.now();
    const winObj = {
      id: '@1',
      index: 0,
      name: 'dev',
      panes: [
        { id: '%1', index: 0, command: 'agy', active: true },
        { id: '%2', index: 1, command: 'claude', active: false },
      ],
    };
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '1:1',
      actions: {},
      sessions: [{ id: '$1', name: 'work', windows: [winObj] }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '1:1',
      updatedAt: now,
      panes: {
        '%1': {
          paneId: '%1',
          agentType: 'antigravity',
          appKind: 'antigravity',
          status: 'monitoring',
          label: 'dev',
          subagents: [{ id: 'sub-1', name: 'ui-review', status: 'working', prompt: '排查窄屏截断', startedAt: now - 60_000 }],
          backgroundCommands: ['25m timer', 'npm test', 'cron */5 * * * *'],
          startedAt: now - 11 * 60_000,
          updatedAt: now,
        },
        '%2': {
          paneId: '%2',
          agentType: 'claude',
          appKind: 'claude',
          status: 'monitoring',
          lastMessage: '等待 CI 完成',
          updatedAt: now - 1000,
        },
      },
      windows: { '@1': { windowId: '@1', status: 'monitoring', appKind: 'antigravity', agentCount: 2 } },
      sessions: { '$1': { sessionId: '$1', status: 'monitoring', agentCount: 2 } },
    });

    const holder = w.document.getElementById('tree');
    // Isolated _renderAgentRows compatibility: richSingle expands when only backgroundCommands / subagents exist
    const singleWin = { id: '@1', index: 0, name: 'dev', panes: [{ id: '%1', index: 0, command: 'agy', active: true }] };
    holder.innerHTML = w.AppShell._renderAgentRows('local', { id: '$1' }, singleWin, { windowId: '@1', paneId: '%1' });
    const children = holder.querySelectorAll('.tree-agent-row .tree-agent-children .tree-agent-child:not(.is-overflow)');
    expect(children).toHaveLength(3);
    expect(holder.querySelector('.tree-agent-child.is-overflow')?.textContent).toBe('+1');
    expect(holder.textContent).toContain('ui-review');
    expect(holder.textContent).toContain('25m timer');

    // In live sidebar tree, agent child details & monitoring panes appear ONLY in .sb-live-strip, never under .tree-window-row
    holder.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1' } });
    const entry1 = holder.querySelector('.sb-live-strip .sb-live-entry[data-server-id="local"][data-session="$1"][data-window="@1"][data-pane="%1"]');
    expect(entry1).not.toBeNull();
    expect(entry1.querySelector('.tree-agent-children.is-live-children')).not.toBeNull();
    // Monitoring pane without child rows still enters Live Strip
    const entry2 = holder.querySelector('.sb-live-strip .sb-live-entry[data-server-id="local"][data-session="$1"][data-window="@1"][data-pane="%2"]');
    expect(entry2).not.toBeNull();
    expect(entry2.querySelector('.sb-live-item.is-monitoring .sb-live-cue')?.textContent).toBe('后台监控');
    expect(holder.querySelector('.sb-live-summary')?.textContent).toContain('监控 2');
    // Window tree stays clean window-granularity
    const winRow = holder.querySelector('.tree-window-row[data-window="@1"]');
    expect(winRow).not.toBeNull();
    expect(winRow.classList.contains('has-panes')).toBe(false);
    expect(winRow.classList.contains('is-expanded')).toBe(false);
    expect(winRow.classList.contains('has-agent-children')).toBe(false);
    expect(holder.querySelector('.tree-window-toggle')).toBeNull();
    expect(holder.querySelector('.tree-pane-list')).toBeNull();
    expect(holder.querySelector('.tree-pane-row')).toBeNull();
    expect(holder.querySelector('.tree-window-row .tree-agent-children')).toBeNull();
    expect(holder.querySelector('.is-window-children')).toBeNull();

    // Main task done & clears subagents/backgroundCommands -> auto-collapses
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '1:1',
      updatedAt: now + 5000,
      panes: {
        '%1': {
          paneId: '%1', agentType: 'antigravity', appKind: 'antigravity', status: 'done',
          label: 'dev', subagents: [], backgroundCommands: [], updatedAt: now + 5000,
        },
      },
      windows: { '@1': { windowId: '@1', status: 'done', appKind: 'antigravity', agentCount: 1 } },
      sessions: { '$1': { sessionId: '$1', status: 'done', agentCount: 1 } },
    });
    holder.innerHTML = w.AppShell._renderAgentRows('local', { id: '$1' }, singleWin, { windowId: '@1', paneId: '%1' });
    expect(holder.querySelector('.tree-agent-children')).toBeNull();
  });

  it('opens hover rich preview card after 220ms on desktop, sanitizes noise, supports inline reply, and closes on Esc/scroll/outside click', async () => {
    vi.useFakeTimers();
    const w = bootUiDom({ withNotifications: false });
    const now = Date.now();
    const winObj = {
      id: '@1',
      index: 0,
      name: 'checkout',
      panes: [{ id: '%9', index: 0, command: 'claude', label: '权限检查', active: true }],
    };
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '7:77',
      actions: {},
      sessions: [{ id: '$1', name: 'work', windows: [winObj] }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '7:77',
      updatedAt: now,
      panes: {
        '%9': {
          paneId: '%9',
          agentType: 'claude',
          appKind: 'claude',
          status: 'permission',
          interactiveKind: 'question',
          interactivePrompt: JSON.stringify({
            questions: [{
              question: '是否保留旧配置？',
              options: [
                { label: '保留', recommended: true },
                { label: '重置' },
              ],
            }],
          }),
          lastMessage: 'NO_TOOL_CALL\n已完成扫描，等待确认。',
          subagents: [{ id: 's1', name: 'scanner', status: 'working', prompt: '检查依赖' }],
          updatedAt: now - 60_000,
          stateStartedAt: now - 60_000,
        },
      },
      windows: {},
      sessions: {},
    });

    const tree = w.document.getElementById('tree');
    tree.innerHTML = w.AppShell._renderAgentRows('local', { id: '$1' }, winObj, { windowId: '@1', paneId: '%9' });
    const row = tree.querySelector('.tree-agent-row');
    row.getBoundingClientRect = () => ({ left: 10, right: 240, top: 80, bottom: 110, width: 230, height: 30 });

    // Hover opens after 220ms
    row.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(150);
    expect(w.document.getElementById('ms-agent-hover-card')).toBeNull();
    vi.advanceTimersByTime(80);
    const card = w.document.getElementById('ms-agent-hover-card');
    expect(card).not.toBeNull();
    expect(card.hidden).toBe(false);
    expect(card.querySelector('.ahc-title')?.textContent).toBe('权限检查');
    expect(card.querySelector('.ahc-status')?.textContent).toBe('待回答');
    expect(card.querySelector('.ahc-children')?.textContent).toContain('scanner');
    expect(card.querySelector('.ahc-summary')?.textContent).toBe('已完成扫描，等待确认。');
    expect(card.querySelector('.ahc-summary')?.textContent).not.toContain('NO_TOOL_CALL');

    // Moving mouse from row into card keeps card open
    row.dispatchEvent(new w.MouseEvent('mouseout', { bubbles: true, relatedTarget: card }));
    card.dispatchEvent(new w.MouseEvent('mouseenter', { bubbles: true }));
    vi.advanceTimersByTime(300);
    expect(card.hidden).toBe(false);

    // Inline option click submits to /api/agent-events/interactive-reply and auto-closes hover card
    w.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, ok: true, optimisticStatus: 'working' }),
    }));
    card.querySelector('.iq-opt.is-recommended').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.fetch).toHaveBeenCalledWith(
      '/api/agent-events/interactive-reply',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"indices":[0]'),
      }),
    );
    expect(card.hidden).toBe(true);
    expect(w.AgentStatus.getPane('local', '%9').status).toBe('working');

    // Re-open directly and test Escape, scroll, and outside click close
    w.AppShell.showAgentHoverCard(row, { serverId: 'local', sessionId: '$1', windowId: '@1', paneId: '%9' });
    expect(card.hidden).toBe(false);
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(card.hidden).toBe(true);

    w.AppShell.showAgentHoverCard(row, { serverId: 'local', sessionId: '$1', windowId: '@1', paneId: '%9' });
    tree.dispatchEvent(new w.Event('scroll'));
    expect(card.hidden).toBe(true);

    w.AppShell.showAgentHoverCard(row, { serverId: 'local', sessionId: '$1', windowId: '@1', paneId: '%9' });
    w.document.body.click();
    expect(card.hidden).toBe(true);
  });

  it('does not open hover preview card on coarse-pointer / touch environments', () => {
    vi.useFakeTimers();
    const w = bootUiDom({
      withNotifications: false,
      matchMedia: (q) => ({ matches: q.includes('coarse') || q.includes('hover: none') }),
    });
    const winObj = { id: '@1', index: 0, name: 'dev', panes: [{ id: '%1', index: 0, command: 'claude', active: true }] };
    w.Store.setWorkspace('local', {
      provider: 'tmux', instanceId: '1:1', actions: {},
      sessions: [{ id: '$1', name: 'work', windows: [winObj] }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      panes: { '%1': { paneId: '%1', agentType: 'claude', status: 'working', prompt: 'Testing' } },
      windows: {}, sessions: {},
    });
    const tree = w.document.getElementById('tree');
    tree.innerHTML = w.AppShell._renderAgentRows('local', { id: '$1' }, winObj, { windowId: '@1', paneId: '%1' });
    tree.querySelector('.tree-agent-row').dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(500);
    expect(w.document.getElementById('ms-agent-hover-card')).toBeNull();
  });

  it('triggers hover preview card only from Live Strip (.sb-live-item / .sb-live-entry) and never from sidebar .tree-window-row', () => {
    vi.useFakeTimers();
    const w = bootUiDom({ withNotifications: false });
    const now = Date.now();
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '8:88',
      actions: {},
      sessions: [{
        id: '$1',
        name: 'work',
        windows: [{
          id: '@1',
          index: 0,
          name: 'checkout',
          panes: [
            { id: '%9', index: 0, command: 'claude', label: '权限检查', active: true },
            { id: '%10', index: 1, command: 'zsh', active: false },
          ],
        }],
      }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '8:88',
      updatedAt: now,
      panes: {
        '%9': {
          paneId: '%9',
          agentType: 'claude',
          appKind: 'claude',
          status: 'permission',
          interactiveKind: 'question',
          interactivePrompt: JSON.stringify({
            questions: [{ question: '继续发布？', options: [{ label: '继续', recommended: true }, { label: '取消' }] }],
          }),
          subagents: [{ id: 's1', name: 'scanner', status: 'working', prompt: '检查依赖' }],
          updatedAt: now - 30_000,
          stateStartedAt: now - 30_000,
        },
      },
      windows: { '@1': { windowId: '@1', status: 'permission', appKind: 'claude', agentCount: 1 } },
      sessions: { '$1': { sessionId: '$1', status: 'permission', agentCount: 1 } },
    });

    const tree = w.document.getElementById('tree');
    tree.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1' } });

    // Hovering sidebar .tree-window-row or its button must NEVER open #ms-agent-hover-card
    const winRow = tree.querySelector('.tree-window-row[data-window="@1"]');
    const winBtn = winRow.querySelector('.tree-item');
    winBtn.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(500);
    expect(w.document.getElementById('ms-agent-hover-card')).toBeNull();

    // Hovering .sb-live-item inside .sb-live-entry opens #ms-agent-hover-card after 220ms
    const liveEntry = tree.querySelector('.sb-live-entry[data-pane="%9"]');
    const liveItem = liveEntry.querySelector('.sb-live-item[data-pane="%9"]');
    const liveChild = liveEntry.querySelector('.tree-agent-children.is-live-children .tree-agent-child');
    expect(liveEntry).not.toBeNull();
    expect(liveItem).not.toBeNull();
    expect(liveChild).not.toBeNull();
    liveEntry.getBoundingClientRect = () => ({ left: 8, right: 248, top: 60, bottom: 112, width: 240, height: 52 });

    liveItem.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true }));
    vi.advanceTimersByTime(230);
    const card = w.document.getElementById('ms-agent-hover-card');
    expect(card).not.toBeNull();
    expect(card.hidden).toBe(false);
    expect(card.querySelector('.ahc-title')?.textContent).toBe('权限检查');
    expect(card.querySelector('.ahc-children')?.textContent).toContain('scanner');

    // Moving mouse from .sb-live-item down into its .is-live-children child row keeps hover card open
    liveItem.dispatchEvent(new w.MouseEvent('mouseout', { bubbles: true, relatedTarget: liveChild }));
    liveChild.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true, relatedTarget: liveItem }));
    vi.advanceTimersByTime(300);
    expect(card.hidden).toBe(false);

    // Moving mouse from .sb-live-entry to .tree-window-row closes hover card and does not reopen on .tree-window-row
    liveChild.dispatchEvent(new w.MouseEvent('mouseout', { bubbles: true, relatedTarget: winBtn }));
    winBtn.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true, relatedTarget: liveChild }));
    vi.advanceTimersByTime(400);
    expect(card.hidden).toBe(true);

    // Entering directly onto .is-live-children child row opens hover card
    liveChild.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true, relatedTarget: winBtn }));
    vi.advanceTimersByTime(230);
    expect(card.hidden).toBe(false);
  });

  it('opens hover card from stage/cockpit cards with paneId-only params, cancels pending timers, flips left near right edge, and supports background team workers', () => {
    vi.useFakeTimers();
    const w = bootUiDom({ withNotifications: false, extraHtml: '<div id="stage-host"><div class="seam-wing-card" id="right-wing"><button type="button" id="more-btn">+2</button></div><button type="button" id="team-btn">详情</button></div>' });
    Object.defineProperty(w, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 800, configurable: true });
    const now = Date.now();
    w.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1', paneId: '%1' } });
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '9:99',
      actions: {},
      sessions: [{
        id: '$1',
        name: 'work',
        windows: [{
          id: '@1',
          index: 0,
          name: 'api-server',
          panes: [
            { id: '%1', index: 0, command: 'zsh', active: true },
            { id: '%42', index: 1, command: 'claude', label: '重构任务', active: false },
          ],
        }],
      }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '9:99',
      updatedAt: now,
      panes: {
        '%42': {
          paneId: '%42',
          agentType: 'claude',
          appKind: 'claude',
          status: 'permission',
          interactiveKind: 'question',
          interactivePrompt: JSON.stringify({
            questions: [{
              question: '选择部署策略？',
              options: [
                { label: '灰度 10%', recommended: true },
                { label: '灰度 50%' },
                { label: '全量发布' },
                { label: '仅预演' },
              ],
            }],
          }),
          subagents: [
            { id: 's1', name: 'sub-a', status: 'working', prompt: '检查 schema' },
            { id: 's2', name: 'sub-b', status: 'working', prompt: '检查路由' },
            { id: 's3', name: 'sub-c', status: 'working', prompt: '检查权限' },
          ],
          backgroundCommands: ['25m timer', 'npm run watch'],
          startedAt: now - 5 * 60_000,
          updatedAt: now - 10_000,
          stateStartedAt: now - 10_000,
        },
        // Background team worker pane not present in workspace.sessions
        '%77': {
          paneId: '%77',
          agentType: 'codex',
          appKind: 'codex',
          label: 'schema-worker',
          status: 'permission',
          interactiveKind: 'approval',
          toolName: 'Bash',
          interactivePrompt: JSON.stringify({ approval: { tool: 'Bash', summary: 'pnpm db:migrate' } }),
          subagents: [{ id: 'tw-1', name: 'sql-lint', status: 'working', prompt: '校验迁移 SQL' }],
          updatedAt: now - 5_000,
          stateStartedAt: now - 5_000,
        },
      },
      windows: {},
      sessions: {},
    });

    // Seed a pending close timer before cockpit button click opens the hover card
    w.AppShell._scheduleHoverCardClose();

    const rightWing = w.document.getElementById('right-wing');
    rightWing.getBoundingClientRect = () => ({ left: 1000, right: 1250, top: 160, bottom: 260, width: 250, height: 100 });

    // Invoke with empty serverId (falls back to activeServerId) and paneId only (no sessionId/windowId)
    const opened = w.AppShell.showAgentHoverCard(rightWing, { serverId: '', paneId: '%42' });
    expect(opened).toBe(true);
    const card = w.document.getElementById('ms-agent-hover-card');
    expect(card.hidden).toBe(false);
    expect(w.AppShell._hoverCardTarget).toMatchObject({
      serverId: 'local',
      sessionId: '$1',
      windowId: '@1',
      paneId: '%42',
    });
    expect(card.querySelector('.ahc-title')?.textContent).toBe('重构任务');
    // Renders all 4 options + all 5 child tasks (not capped at 3)
    expect(card.querySelectorAll('.iq-opt')).toHaveLength(4);
    expect(card.querySelectorAll('.ahc-children .tree-agent-child:not(.is-overflow)')).toHaveLength(5);

    // Flipped to the left of right-wing cockpit card without overflowing viewport
    const cardLeft = Number.parseInt(card.style.left, 10);
    expect(cardLeft).toBe(1000 - 312 - 8);
    expect(cardLeft).toBeGreaterThanOrEqual(8);

    // Pending hover-close timer was cancelled -> card stays open
    vi.advanceTimersByTime(500);
    expect(card.hidden).toBe(false);

    // Clicking inside card keeps it open; clicking outside or pressing Esc closes it
    card.querySelector('.ahc-title').click();
    expect(card.hidden).toBe(false);
    w.document.body.click();
    expect(card.hidden).toBe(true);

    // Background team worker paneId not in workspace.sessions still resolves via AgentStatus.getPane
    const teamBtn = w.document.getElementById('team-btn');
    teamBtn.getBoundingClientRect = () => ({ left: 960, right: 1020, top: 200, bottom: 224, width: 60, height: 24 });
    expect(w.AppShell.showAgentHoverCard(teamBtn, { serverId: 'local', paneId: '%77' })).toBe(true);
    expect(card.hidden).toBe(false);
    expect(card.querySelector('.ahc-title')?.textContent).toBe('schema-worker');
    expect(card.querySelector('.iq-approval-cmd')?.textContent).toBe('pnpm db:migrate');
    expect(card.querySelector('.ahc-children')?.textContent).toContain('sql-lint');
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(card.hidden).toBe(true);
  });
});

describe('Stage cards child rows & interactive quick-reply (Option 1B)', () => {
  it('renders child task strip (max 2 + +N) on active wing cards and stops propagation on quick-reply buttons', async () => {
    const w = bootUiDom({ withNotifications: false, extraHtml: '<div id="stage-host"></div>' });
    const doc = w.document;
    const now = Date.now();
    const entry = { paneId: '%12', meta: { index: 1, command: 'claude', cwd: '/repo' } };
    const cardModel = buildPaneCardModel(entry, {
      global: w,
      serverId: 'local',
      agentInfo: {
        agentType: 'claude',
        status: 'permission',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({
          questions: [{
            question: '发布前先跑全量测试吗？',
            options: [
              { label: '先跑全量测试', recommended: true },
              { label: '仅跑增量' },
            ],
          }],
        }),
        subagents: [
          { id: 'a1', name: 'lint-check', status: 'working', prompt: 'ESLint' },
          { id: 'a2', name: 'type-check', status: 'working', prompt: 'tsc' },
        ],
        backgroundCommands: ['25m timer'],
        updatedAt: now - 1000,
        stateStartedAt: now - 4000,
      },
      now,
    });

    expect(cardModel.subagents).toHaveLength(2);
    expect(cardModel.backgroundCommands).toEqual(['25m timer']);
    expect(cardModel.stateStartedAt).toBe(now - 4000);
    expect(cardModel.interactivePrompt).toContain('发布前先跑全量测试吗？');

    const onSelect = vi.fn();
    w.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, ok: true, optimisticStatus: 'working' }),
    }));
    const card = createWingCard(doc, entry, { cardModel, onSelect });
    doc.getElementById('stage-host').append(card);

    // Max 2 child items + +1 overflow
    expect(card.querySelectorAll('.seam-wing-children .seam-wing-child')).toHaveLength(2);
    expect(card.querySelector('.seam-wing-child-more')?.textContent).toBe('+1');

    // Quick-reply option click stops propagation (never calls onSelect) and hits /api/agent-events/interactive-reply
    const recBtn = card.querySelector('.seam-wing-opt.is-recommended');
    expect(recBtn).not.toBeNull();
    recBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(onSelect).not.toHaveBeenCalled();
    expect(w.fetch).toHaveBeenCalledWith(
      '/api/agent-events/interactive-reply',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"paneId":"%12"'),
      }),
    );
  });

  it('handles 422 terminal_required on stage wing card by toasting and showing jump button, and renders structured options on team cards', async () => {
    const w = bootUiDom({ withNotifications: false, extraHtml: '<div id="stage-host"></div>' });
    const doc = w.document;
    const toastSpy = vi.spyOn(w.AppShell, 'toast');
    const onSelect = vi.fn();

    const active = { paneId: '%1', meta: { index: 0, command: 'zsh' }, el: doc.createElement('div') };
    const bg = { paneId: '%2', meta: { index: 1, command: 'claude' }, el: doc.createElement('div') };
    const bgModel = buildPaneCardModel(bg, {
      global: w,
      serverId: 'local',
      agentInfo: {
        agentType: 'claude',
        status: 'permission',
        interactiveKind: 'approval',
        interactivePrompt: JSON.stringify({ approval: { tool: 'Bash', summary: 'rm build/' } }),
        updatedAt: Date.now(),
      },
    });
    const teamWorker = {
      id: 'w1',
      name: 'schema-worker',
      parent_pane_id: '%1',
      pane_id: '%33',
      worktree_path: '/wt/schema',
      state: 'running',
      unread_attention: 1,
      agentStatus: {
        agentType: 'codex',
        status: 'permission',
        interactiveKind: 'question',
        interactivePrompt: JSON.stringify({
          questions: [{ question: '覆盖索引？', options: [{ label: '覆盖', recommended: true }, { label: '保留' }] }],
        }),
        updatedAt: Date.now(),
      },
    };

    const host = doc.getElementById('stage-host');
    renderCockpitView({
      doc,
      host,
      activeEntry: active,
      bgEntries: [bg],
      cockpitLayout: 'right',
      edgeOpen: false,
      onSelect,
      getStatus: (e) => (e.paneId === '%2' ? 'needs_you' : 'idle'),
      getCardModel: (e) => (e.paneId === '%2' ? bgModel : buildPaneCardModel(e)),
      teamWorkers: [teamWorker],
      pendingGates: [],
      onTeamAction: vi.fn(),
    });

    // Normal needs_you card: 422 shows toast and jump button that invokes onSelect('%2')
    w.fetch = vi.fn(async () => ({
      ok: false,
      status: 422,
      json: async () => ({ ok: false, code: 'terminal_required', error: '需在终端操作' }),
    }));
    const paneCard = host.querySelector('.seam-wing-card[data-pane-id="%2"]');
    paneCard.querySelector('button[data-decision="allow"]').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining('跳转终端'));
    expect(onSelect).not.toHaveBeenCalled();
    paneCard.querySelector('.seam-wing-jump-btn').click();
    expect(onSelect).toHaveBeenCalledWith('%2');

    // Team card with structured question sends interactive-reply directly
    w.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, ok: true, optimisticStatus: 'working' }),
    }));
    const teamCard = host.querySelector('.seam-wing-card.is-team[data-worker-id="w1"]');
    teamCard.querySelector('.seam-wing-opt[data-opt-index="0"]').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.fetch).toHaveBeenCalledWith(
      '/api/agent-events/interactive-reply',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"paneId":"%33"'),
      }),
    );

    // Group card propagates structured interactivePrompt metadata
    const gModel = buildPaneGroupCardModel({
      groupId: 'g-int',
      root: { type: 'pane', paneId: '%2' },
      cardModelsByPaneId: new Map([['%2', bgModel]]),
    });
    expect(gModel.members[0].interactivePrompt).toContain('rm build/');
  });

  it('links real createWingCard +N / 自定义 / child +N clicks with AppShell #ms-agent-hover-card across pointerdown/click, multi-step switch, freeform submit, and close gestures', async () => {
    vi.useFakeTimers();
    const w = bootUiDom({ withNotifications: false, extraHtml: '<div id="stage-host"></div>' });
    Object.defineProperty(w, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 800, configurable: true });
    const doc = w.document;
    const now = Date.now();
    const multiStepPrompt = JSON.stringify({
      questions: [
        {
          question: '选择目标集群？',
          options: [
            { label: '杭州灰度', recommended: true },
            { label: '上海预发' },
            { label: '北京主网' },
            { label: '海外镜像' },
            { label: '本地沙箱' },
          ],
        },
        {
          question: '补充发布说明？',
          options: [
            { label: '按默认变更单', recommended: true },
            { label: '跳过说明' },
          ],
        },
      ],
    });
    const paneInfo = {
      paneId: '%24',
      agentType: 'claude',
      appKind: 'claude',
      status: 'permission',
      interactiveKind: 'question',
      interactivePrompt: multiStepPrompt,
      subagents: [
        { id: 's1', name: 'diff-check', status: 'working', prompt: '核对改动' },
        { id: 's2', name: 'lint-check', status: 'working', prompt: '检查格式' },
        { id: 's3', name: 'e2e-check', status: 'working', prompt: '跑端到端' },
      ],
      backgroundCommands: ['20m timer'],
      startedAt: now - 3 * 60_000,
      updatedAt: now - 2000,
      stateStartedAt: now - 8000,
    };

    w.Store.setRoute({ name: 'terminal', params: { serverId: 'gpu-1', sessionId: '$2', windowId: '@3', paneId: '%1' } });
    w.Store.setWorkspace('gpu-1', {
      provider: 'tmux',
      instanceId: 'gpu:101',
      actions: {},
      sessions: [{
        id: '$2',
        name: 'deploy',
        windows: [{
          id: '@3',
          index: 0,
          name: 'release',
          panes: [
            { id: '%1', index: 0, command: 'zsh', active: true },
            { id: '%24', index: 1, command: 'claude', label: '灰度发布', active: false },
          ],
        }],
      }],
    });
    w.AgentStatus.setSnapshot('gpu-1', {
      hasAgents: true,
      serverInstance: 'gpu:101',
      updatedAt: now,
      panes: { '%24': paneInfo },
      windows: {},
      sessions: {},
    });

    const entry = { paneId: '%24', meta: { index: 1, command: 'claude', label: '灰度发布', cwd: '/repo' } };
    const cardModel = buildPaneCardModel(entry, { global: w, serverId: 'gpu-1', agentInfo: paneInfo, now });
    const onSelect = vi.fn();
    const wingCard = createWingCard(doc, entry, { cardModel, onSelect, enableDrag: true });
    wingCard.getBoundingClientRect = () => ({ left: 1000, right: 1240, top: 150, bottom: 290, width: 240, height: 140 });
    doc.getElementById('stage-host').append(wingCard);
    expect(wingCard.dataset.serverId).toBe('gpu-1');

    const simulatePointerClick = (target) => {
      target.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      target.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    };

    // 1. Clicking +2 options overflow with real pointerdown -> click opens #ms-agent-hover-card and flips left
    const optMoreBtn = wingCard.querySelector('.seam-wing-opt-more');
    expect(optMoreBtn?.textContent).toBe('+2');
    simulatePointerClick(optMoreBtn);
    expect(onSelect).not.toHaveBeenCalled();

    const hoverCard = doc.getElementById('ms-agent-hover-card');
    expect(hoverCard).not.toBeNull();
    expect(hoverCard.hidden).toBe(false);
    expect(hoverCard.dataset.pane).toBe('%24');
    expect(hoverCard.dataset.serverId).toBe('gpu-1');
    expect(Number.parseInt(hoverCard.style.left, 10)).toBe(1000 - 312 - 8);
    expect(hoverCard.querySelectorAll('.iq-opt')).toHaveLength(5);
    expect(hoverCard.querySelectorAll('.ahc-children .tree-agent-child:not(.is-overflow)')).toHaveLength(4);

    // 2. Clicking 自定义 while hover card is already open still keeps hover card open cleanly
    const customBtn = wingCard.querySelector('.seam-wing-opt-custom');
    expect(customBtn?.textContent).toBe('自定义');
    simulatePointerClick(customBtn);
    expect(hoverCard.hidden).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();

    // 3. Inside hover card: focus freeform input on step 1 -> mouseleave must NOT close -> submit advances to step 2 and unpins cleanly
    hoverCard.dispatchEvent(new w.MouseEvent('mouseenter', { bubbles: true }));
    const step1Input = hoverCard.querySelector('.iq-input');
    step1Input.dispatchEvent(new w.FocusEvent('focus'));
    expect(w.AppShell._hoverCardPinnedInput).toBe(true);
    hoverCard.dispatchEvent(new w.MouseEvent('mouseleave', { bubbles: true }));
    vi.advanceTimersByTime(400);
    expect(hoverCard.hidden).toBe(false);

    step1Input.value = '自定义集群A';
    hoverCard.querySelector('.iq-freeform').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    expect(hoverCard.hidden).toBe(false);
    expect(hoverCard.querySelector('.iq-q-step')?.textContent).toBe('2/2');
    // Advancing steps replaces the focused input cleanly so pinnedInput does not stay leaked
    expect(w.AppShell._hoverCardPinnedInput).toBe(false);

    // Clicking back inside hover card switches back to step 1 without closing, then selecting option advances to step 2
    simulatePointerClick(hoverCard.querySelector('.iq-step-back'));
    expect(hoverCard.hidden).toBe(false);
    expect(hoverCard.querySelector('.iq-q-step')?.textContent).toBe('1/2');
    simulatePointerClick(hoverCard.querySelector('.iq-opt[data-opt-index="3"]'));
    expect(hoverCard.hidden).toBe(false);
    expect(hoverCard.querySelector('.iq-q-step')?.textContent).toBe('2/2');

    // 4. Moving mouse out of hover card (when not focused) closes it after close delay
    hoverCard.dispatchEvent(new w.MouseEvent('mouseenter', { bubbles: true }));
    hoverCard.dispatchEvent(new w.MouseEvent('mouseleave', { bubbles: true }));
    vi.advanceTimersByTime(350);
    expect(hoverCard.hidden).toBe(true);

    // 5. Clicking child task overflow +2 (.seam-wing-child-more) re-opens hover card with all 4 child items & preserved draft step 2/2
    const childMoreBtn = wingCard.querySelector('.seam-wing-child-more');
    expect(childMoreBtn?.tagName).toBe('BUTTON');
    expect(childMoreBtn?.textContent).toBe('+2');
    simulatePointerClick(childMoreBtn);
    expect(hoverCard.hidden).toBe(false);
    expect(hoverCard.querySelector('.iq-q-step')?.textContent).toBe('2/2');

    // Focus step 2 freeform input and submit final structured answer -> hits remote server URL and closes hover card
    const sent = [];
    w.fetch = vi.fn(async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ success: true, ok: true, optimisticStatus: 'working' }) };
    });
    const step2Input = hoverCard.querySelector('.iq-input');
    step2Input.dispatchEvent(new w.FocusEvent('focus'));
    step2Input.value = '已确认变更单 #402';
    hoverCard.querySelector('.iq-freeform').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('/n/gpu-1/api/agent-events/interactive-reply');
    expect(sent[0].body).toMatchObject({
      paneId: '%24',
      serverInstance: 'gpu:101',
      kind: 'question',
      selections: [{ indices: [3] }, { indices: [], other: '已确认变更单 #402' }],
      text: '已确认变更单 #402',
    });
    expect(hoverCard.hidden).toBe(true);
  });

  it('links real cockpit team wing card (createTeamWingCard) +N / 自定义 / child +N to AppShell #ms-agent-hover-card for background workers and closes on outside pointerdown or Escape', () => {
    vi.useFakeTimers();
    const w = bootUiDom({ withNotifications: false, extraHtml: '<div id="stage-host"></div>' });
    Object.defineProperty(w, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 800, configurable: true });
    const doc = w.document;
    const now = Date.now();
    const workerPrompt = JSON.stringify({
      questions: [{
        question: '选择索引迁移方式？',
        options: [
          { label: 'CONCURRENTLY 在线重建', recommended: true },
          { label: '维护窗口锁表' },
          { label: '先导影子表' },
          { label: '仅输出 DDL' },
        ],
      }],
    });
    const workerAgentStatus = {
      paneId: '%88',
      agentType: 'codex',
      appKind: 'codex',
      label: 'schema-worker',
      status: 'permission',
      interactiveKind: 'question',
      interactivePrompt: workerPrompt,
      subagents: [
        { id: 'w-s1', name: 'ddl-lint', status: 'working', prompt: '校验 DDL' },
        { id: 'w-s2', name: 'lock-check', status: 'working', prompt: '评估锁影响' },
        { id: 'w-s3', name: 'rollback-gen', status: 'working', prompt: '生成回滚脚本' },
      ],
      startedAt: now - 120_000,
      updatedAt: now - 3000,
      stateStartedAt: now - 3000,
    };

    // Route active server is local; %88 is a background team worker absent from workspace.sessions
    w.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1', paneId: '%1' } });
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: 'local:88',
      actions: {},
      sessions: [{
        id: '$1',
        name: 'work',
        windows: [{ id: '@1', index: 0, name: 'main', panes: [{ id: '%1', index: 0, command: 'claude', active: true }] }],
      }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: 'local:88',
      updatedAt: now,
      panes: { '%88': workerAgentStatus },
      windows: {},
      sessions: {},
    });

    const host = doc.getElementById('stage-host');
    const onTeamAction = vi.fn();
    renderCockpitView({
      doc,
      host,
      activeEntry: { paneId: '%1', meta: { index: 0, command: 'claude' }, el: doc.createElement('div') },
      bgEntries: [],
      cockpitLayout: 'right',
      edgeOpen: false,
      onSelect: vi.fn(),
      getStatus: () => 'working',
      getCardModel: (e) => buildPaneCardModel(e, { global: w, serverId: 'local' }),
      teamWorkers: [{
        id: 'tw-88',
        name: 'schema-worker',
        parent_pane_id: '%1',
        pane_id: '%88',
        worktree_path: '/wt/schema',
        state: 'running',
        unread_attention: 1,
        agentStatus: workerAgentStatus,
      }],
      pendingGates: [],
      onTeamAction,
    });

    const teamCard = host.querySelector('.seam-wing-card.is-team[data-worker-id="tw-88"]');
    expect(teamCard).not.toBeNull();
    teamCard.getBoundingClientRect = () => ({ left: 1010, right: 1250, top: 180, bottom: 320, width: 240, height: 140 });

    const simulatePointerClick = (target) => {
      target.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      target.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    };

    // Click +1 option overflow -> opens hover card via activeServerId fallback (empty server_id on worker), never invokes join fallback
    simulatePointerClick(teamCard.querySelector('.seam-wing-opt-more'));
    const hoverCard = doc.getElementById('ms-agent-hover-card');
    expect(hoverCard).not.toBeNull();
    expect(hoverCard.hidden).toBe(false);
    expect(hoverCard.dataset.pane).toBe('%88');
    expect(hoverCard.querySelector('.ahc-title')?.textContent).toBe('schema-worker');
    expect(hoverCard.querySelectorAll('.iq-opt')).toHaveLength(4);
    expect(hoverCard.querySelectorAll('.ahc-children .tree-agent-child:not(.is-overflow)')).toHaveLength(3);
    expect(Number.parseInt(hoverCard.style.left, 10)).toBe(1010 - 312 - 8);
    expect(onTeamAction).not.toHaveBeenCalled();

    // Outside pointerdown closes hover card
    doc.body.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true }));
    expect(hoverCard.hidden).toBe(true);

    // Click child +1 overflow (.seam-wing-child-more) -> re-opens hover card; Escape closes it
    simulatePointerClick(teamCard.querySelector('.seam-wing-child-more'));
    expect(hoverCard.hidden).toBe(false);
    doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(hoverCard.hidden).toBe(true);

    // Click 自定义 -> re-opens hover card cleanly
    simulatePointerClick(teamCard.querySelector('.seam-wing-opt-custom'));
    expect(hoverCard.hidden).toBe(false);
    expect(onTeamAction).not.toHaveBeenCalled();
  });
});
