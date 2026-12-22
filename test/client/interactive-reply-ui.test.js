import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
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
      panes: [{ id: '%1', index: 0, command: 'agy', active: true }],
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
      },
      windows: { '@1': { windowId: '@1', status: 'monitoring', appKind: 'antigravity', agentCount: 1 } },
      sessions: { '$1': { sessionId: '$1', status: 'monitoring', agentCount: 1 } },
    });

    const holder = w.document.getElementById('tree');
    // richSingle expands when only backgroundCommands / subagents exist even with label === win.name and no shortModel/prompt
    holder.innerHTML = w.AppShell._renderAgentRows('local', { id: '$1' }, winObj, { windowId: '@1', paneId: '%1' });
    const children = holder.querySelectorAll('.tree-agent-row .tree-agent-children .tree-agent-child:not(.is-overflow)');
    expect(children).toHaveLength(3);
    expect(holder.querySelector('.tree-agent-child.is-overflow')?.textContent).toBe('+1');
    expect(holder.textContent).toContain('ui-review');
    expect(holder.textContent).toContain('25m timer');

    // Also renders in live Scheme A tree (.sb-live-strip & .tree-window-row)
    holder.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1' } });
    expect(holder.querySelector('.sb-live-strip .tree-agent-children')).not.toBeNull();
    expect(holder.querySelector('.tree-window-row .tree-agent-children')).not.toBeNull();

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
    holder.innerHTML = w.AppShell._renderAgentRows('local', { id: '$1' }, winObj, { windowId: '@1', paneId: '%1' });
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
});
