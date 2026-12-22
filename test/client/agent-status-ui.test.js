import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const read = (p) => readFileSync(p, 'utf8');
const doms = [];

afterEach(() => {
  while (doms.length) doms.pop().window.close();
});

function bootSidebarDom({ extraScripts = [] } = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><body>'
    + '<button id="ms-needs-you-pill" hidden></button>'
    + '<button class="workspace-notification"><span class="notification-bell-count">0</span></button>'
    + '<div id="tree"></div>'
    + '</body></html>',
    { url: 'https://panel.test/', runScripts: 'outside-only' },
  );
  doms.push(dom);
  const w = dom.window;
  w.escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  w.api = { get: vi.fn(async () => ({ success: true, data: [] })), post: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) };
  w.Api = { activeServerId: () => 'local', nodeUrl: (_id, p) => p, get: vi.fn(async () => ({})), post: vi.fn(async () => ({})) };

  w.eval(read('plugins/ui/client/js/slots.js'));
  w.eval(read('plugins/ui/client/js/router.js'));
  w.eval(read('plugins/ui/client/js/store.js'));
  w.eval(read('plugins/ui/client/js/agent-icons-data.js'));
  w.eval(read('plugins/ui/client/js/agent-status.js'));
  w.eval(read('plugins/ui/client/js/app-shell.js'));
  for (const s of extraScripts) w.eval(read(s));
  return w;
}

describe('AgentIcons & AgentStatus UI integration', () => {
  it('renders local inline SVGs and zero-textContent fallback icons without altering window text prefix', () => {
    const w = bootSidebarDom();
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '1:1',
      actions: {},
      sessions: [
        {
          id: '$1',
          name: 'work',
          windows: [
            { id: '@1', index: 0, name: 'dev', panes: [{ id: '%1', command: 'claude', title: '⠹ Fixing UI', active: true }] },
            { id: '@2', index: 1, name: 'docs', panes: [{ id: '%2', command: 'unknowncmd', active: true }] },
            { id: '@3', index: 2, name: 'agy', panes: [{ id: '%3', command: 'agy', active: true }] },
          ],
        },
      ],
    });

    const tree = w.document.getElementById('tree');
    tree.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1' } });

    const rows = tree.querySelectorAll('.tree-window-row');
    expect(rows).toHaveLength(3);
    // Keep textContent invariant expected by app-shell tests
    expect(rows[0].querySelector('.tree-item').textContent.startsWith('dev')).toBe(true);
    expect(rows[1].querySelector('.tree-item').textContent.startsWith('docs')).toBe(true);

    // T1 + 2A: pure left .sb-icon-slot (no status icon shifting text) and 2A right-rail .sb-win-pill with spinner + count
    expect(tree.querySelector('.tree-agent-list')).toBeNull();
    expect(rows[0].querySelector('.sb-icon-slot .agent-app-icon.is-kind-claude svg')).not.toBeNull();
    expect(rows[0].querySelector('.sb-icon-slot .agent-state-ico')).toBeNull();
    expect(rows[0].querySelector('.sb-win-pill.is-working .agent-state-ico.is-working .agent-spinner')).not.toBeNull();
    expect(rows[0].querySelector('.sb-win-pill.is-working')?.textContent).toBe('1');
    expect(rows[2].querySelector('.sb-icon-slot .agent-app-icon.is-kind-antigravity img.agent-app-img')).not.toBeNull();
    // Letter fallback uses data-letter CSS pseudo-element so textContent stays empty
    const letterIcon = rows[1].querySelector('.agent-app-icon.is-letter');
    expect(letterIcon).not.toBeNull();
    expect(letterIcon.getAttribute('data-letter')).toBe('U');
    expect(letterIcon.textContent).toBe('');
  });

  it('renders session rollup indicator, window-level .sb-win-pill counts, and non-current .sb-live-strip with live relative time', () => {
    const w = bootSidebarDom();
    const now = Date.now() - 120_000;
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '1:1',
      actions: {},
      sessions: [
        {
          id: '$1',
          name: 'orca-port',
          windows: [
            {
              id: '@1',
              index: 0,
              name: 'checkout',
              panes: [
                { id: '%1', index: 0, command: 'claude', active: true },
                { id: '%2', index: 1, command: 'codex', active: false },
              ],
            },
            {
              id: '@2',
              index: 1,
              name: 'billing',
              panes: [
                { id: '%3', index: 0, command: 'codex', label: '自更新', active: true },
              ],
            },
          ],
        },
        {
          id: '$2',
          name: 'collapsed-team',
          windows: [
            {
              id: '@3',
              index: 0,
              name: 'audit',
              panes: [
                { id: '%4', index: 0, command: 'claude', label: '权限检查', active: true },
              ],
            },
          ],
        },
      ],
    });

    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      updatedAt: now,
      panes: {
        '%1': {
          paneId: '%1',
          agentType: 'claude',
          appKind: 'claude',
          status: 'working',
          shortModel: 'opus-4.5',
          prompt: 'Tighten validation',
          subagentCount: 3,
          unread: false,
          updatedAt: now,
        },
        '%2': {
          paneId: '%2',
          agentType: 'codex',
          appKind: 'codex',
          status: 'done',
          shortModel: 'gpt-5.3',
          prompt: 'Verify checkout',
          subagentCount: 0,
          unread: true,
          updatedAt: now,
        },
        '%3': {
          paneId: '%3',
          agentType: 'codex',
          appKind: 'codex',
          status: 'permission',
          shortModel: 'gpt-5.3',
          prompt: 'Verify EU rules',
          subagentCount: 0,
          unread: true,
          updatedAt: now,
        },
        '%4': {
          paneId: '%4',
          agentType: 'claude',
          appKind: 'claude',
          status: 'permission',
          prompt: 'Approve write',
          unread: true,
          updatedAt: now,
        },
      },
      windows: {
        '@1': { windowId: '@1', status: 'working', appKind: 'claude', agentCount: 2, unread: true, updatedAt: now },
        '@2': { windowId: '@2', status: 'permission', appKind: 'codex', agentCount: 1, unread: true, updatedAt: now },
        '@3': { windowId: '@3', status: 'permission', appKind: 'claude', agentCount: 1, unread: true, updatedAt: now },
      },
      sessions: {
        '$1': { sessionId: '$1', sessionName: 'orca-port', status: 'permission', appKind: 'codex', agentCount: 3, unread: true, updatedAt: now },
        '$2': { sessionId: '$2', sessionName: 'collapsed-team', status: 'permission', appKind: 'claude', agentCount: 1, unread: true, updatedAt: now },
      },
    });

    const tree = w.document.getElementById('tree');
    const renderTree = () => {
      tree.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1' } });
    };
    renderTree();

    expect(tree.querySelector('.tree-agent-list')).toBeNull();
    expect(tree.querySelector('.tree-agent-row')).toBeNull();
    // T1: expanded active session $1 hides duplicate .tree-session-status; collapsed session $2 rolls up status + count
    expect(tree.querySelector('.tree-session-row[data-session="$1"] .tree-session-status')).toBeNull();
    const collapsedRow = tree.querySelector('.tree-session-row[data-session="$2"]');
    expect(collapsedRow.querySelector('.tree-session-status .sb-win-pill.is-permission, .tree-session-status .sb-win-pill.is-attention')?.textContent).toBe('1');
    expect(collapsedRow.querySelector('.sb-collapse-pill')?.textContent).toBe('1');

    // Window-level 2A pills aggregate active/unread panes without inline pane list or left-shifted icons
    const win1Row = tree.querySelector('.tree-window-row[data-window="@1"]');
    expect(win1Row.querySelector('.sb-icon-slot .agent-state-ico')).toBeNull();
    expect(win1Row.querySelector('.sb-win-pill.is-working .agent-spinner')).not.toBeNull();
    expect(win1Row.querySelector('.sb-win-pill.is-working')?.textContent).toBe('1');
    expect(win1Row.querySelector('.sb-win-pill.is-done-unread .agent-state-ico.is-done')).not.toBeNull();
    expect(win1Row.querySelector('.sb-win-pill.is-done-unread')?.textContent).toBe('1');

    // 1A triage strip keeps current-window panes visible & highlighted while showing summary head and real relative times
    const collapse = tree.querySelector('.sb-live-collapse');
    expect(collapse.classList.contains('is-open')).toBe(true);
    expect(tree.querySelector('.sb-live-summary')?.textContent).toContain('待确认 2');
    expect(tree.querySelector('.sb-live-summary')?.textContent).toContain('进行中 1');
    expect(tree.querySelector('.sb-live-summary')?.textContent).toContain('已完成 1');
    const liveItems = tree.querySelectorAll('.sb-live-strip .sb-live-item');
    expect(liveItems).toHaveLength(3);
    expect(tree.querySelector('.sb-live-more')?.textContent).toBe('展开其余 1 项');
    expect(liveItems[0].dataset.locate).toBe('1');
    expect(liveItems[0].classList.contains('is-attention')).toBe(true);
    expect(liveItems[0].querySelector('.sb-live-title')?.textContent).toBe('自更新 · billing');
    expect(liveItems[0].querySelector('.sb-live-cue')?.textContent).toBe('需确认');
    expect(liveItems[0].querySelector('.sb-live-time')?.textContent).toBe('2m');
    const itemPaneId = (n) => n.dataset.pane || decodeURIComponent(n.dataset.route?.split('/').pop() || '');
    const activeLiveItem = [...liveItems].find((n) => itemPaneId(n) === '%1');
    expect(activeLiveItem?.classList.contains('is-active')).toBe(true);
    expect(activeLiveItem?.getAttribute('aria-current')).toBe('true');
    expect([...liveItems].some((n) => n.classList.contains('is-active') && itemPaneId(n) !== '%1')).toBe(false);

    // refreshRelativeTimes() updates .sb-live-time[data-ts]
    const timeNode = liveItems[0].querySelector('.sb-live-time[data-ts]');
    timeNode.setAttribute('data-ts', String(Date.now() - 5 * 60_000));
    w.AgentStatus.refreshRelativeTimes();
    expect(timeNode.textContent).toBe('5m');

    // Acknowledge finished pane clears done unread pill and posts ack
    w.AgentStatus.acknowledge('local', { windowId: '@1', paneId: '%2', sessionId: '$1' });
    expect(w.AgentStatus.getPane('local', '%2').unread).toBe(false);
    expect(w.Api.post).toHaveBeenCalledWith('/api/agent-status/ack', { paneId: '%2', windowId: '@1', sessionId: '$1' });
    renderTree();
    expect(tree.querySelector('.tree-window-row[data-window="@1"] .sb-win-pill.is-done-unread')).toBeNull();
    expect(tree.querySelector('.tree-window-row[data-window="@1"] .sb-win-pill.is-working')?.textContent).toBe('1');
  });

  it('merges zero-config attention panes into NotificationPanel.needsYou() and auto-clears stale items when working', async () => {
    const w = bootSidebarDom({ extraScripts: ['plugins/notifications/client/js/notifications.js'] });
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '1:1',
      actions: {},
      sessions: [{ id: '$1', name: 'main', windows: [{ id: '@1', index: 0, name: 'dev', panes: [{ id: '%5', command: 'claude' }] }] }],
    });

    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      panes: {
        '%5': { paneId: '%5', agentType: 'claude', status: 'permission', label: 'Allow bash tool', updatedAt: Date.now() },
      },
      windows: { '@1': { windowId: '@1', status: 'permission', agentCount: 1, unread: true } },
      sessions: { '$1': { sessionId: '$1', status: 'permission', agentCount: 1, unread: true } },
    });

    const waiting = w.NotificationPanel.needsYou();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ paneId: '%5', state: 'waiting_attention', _ephemeral: true });
    expect(w.document.getElementById('ms-needs-you-pill').hidden).toBe(false);

    // Ephemeral Needs-You items MUST still render in NotificationPanel when _notifications is empty,
    // and Jump / Reply / Dismiss must resolve the ephemeral card cleanly.
    const bell = w.document.createElement('button');
    w.document.body.appendChild(bell);
    w.NotificationPanel.render({ stopPropagation() {} }, bell);
    const panel = w.document.getElementById('notification-panel');
    expect(panel).not.toBeNull();
    expect(panel.querySelector('.notification-empty')).toBeNull();
    expect(panel.querySelector('.notification-needs-you-item')).not.toBeNull();

    // Prefill reply from ephemeral card resolves waitingList before _notifications
    w.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    const replyInput = panel.querySelector('.notification-reply-input');
    replyInput.value = 'yes proceed';
    panel.querySelector('.notification-reply-form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(w.fetch).toHaveBeenCalledWith(
      '/api/agent-docs/reply',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ paneId: '%5', text: 'yes proceed', serverInstance: '1:1' }) }),
    );

    // Dismiss button acknowledges attention pane and clears pill
    panel.querySelector('.notification-dismiss-btn').click();
    expect(w.NotificationPanel.needsYou()).toHaveLength(0);
    expect(w.Api.post).toHaveBeenCalledWith('/api/agent-status/ack', {
      paneId: '%5',
      windowId: '@1',
      sessionId: '$1',
      includeAttention: true,
    });
    w.NotificationPanel.close();

    // Also test stale persisted notification cleared when agent transitions back to working
    w.NotificationPanel.handleServerPush([
      { id: 'n99', type: 'agent-event', state: 'waiting_attention', source: 'claude', session: 'main', windowIndex: 0, paneId: '%5', timestamp: Date.now(), read: false },
    ]);
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      panes: { '%5': { paneId: '%5', agentType: 'claude', status: 'working', updatedAt: Date.now() } },
      windows: { '@1': { windowId: '@1', status: 'working', agentCount: 1, unread: false } },
      sessions: { '$1': { sessionId: '$1', status: 'working', agentCount: 1, unread: false } },
    });

    expect(w.NotificationPanel.needsYou()).toHaveLength(0);
    expect(w.document.getElementById('ms-needs-you-pill').hidden).toBe(true);
  });

  it('renders Orca 45-agent SVG & PNG library with zero external requests, zero textContent, and clean Unicode titles', () => {
    const w = bootSidebarDom();
    const expectedAgents = [
      'claude', 'claude-agent-teams', 'openclaude', 'codex', 'grok', 'copilot',
      'opencode', 'opencode2', 'mimo-code', 'ante', 'trae', 'muse', 'dsh',
      'qoder', 'qoder-cn', 'zcode', 'pi', 'omp', 'prime-agent', 'gemini',
      'antigravity', 'aider', 'goose', 'amp', 'kilo', 'kiro', 'crush', 'aug',
      'autohand', 'cline', 'codebuff', 'freebuff', 'command-code', 'continue',
      'cursor', 'droid', 'kimi', 'mistral-vibe', 'qwen-code', 'rovo', 'hermes',
      'devin', 'openclaw', 'codebuddy', 'jcode',
    ];

    const host = w.document.createElement('div');
    for (const id of expectedAgents) {
      host.innerHTML = w.AgentIcons.appIcon(id);
      const wrap = host.querySelector('.agent-app-icon');
      expect(wrap).not.toBeNull();
      expect(wrap.classList.contains('is-letter')).toBe(false);
      expect(wrap.classList.contains('is-agent')).toBe(true);
      expect(wrap.textContent).toBe('');
      const svg = wrap.querySelector('svg');
      const img = wrap.querySelector('img.agent-app-img');
      expect(Boolean(svg || img)).toBe(true);
      if (img) {
        expect(img.getAttribute('src').startsWith('data:image/png;base64,')).toBe(true);
      }
      if (svg) {
        expect(svg.querySelector('text')).toBeNull();
      }
    }

    // Aliases resolve properly
    host.innerHTML = w.AgentIcons.appIcon('agy');
    expect(host.querySelector('.agent-app-icon.is-kind-antigravity.is-img img.agent-app-img')).not.toBeNull();
    host.innerHTML = w.AgentIcons.appIcon('dsh-tui');
    expect(host.querySelector('.agent-app-icon.is-kind-dsh.is-img img.agent-app-img')).not.toBeNull();

    // Official vector icons match Orca viewBoxes & unique gradient IDs for omp
    host.innerHTML = w.AgentIcons.appIcon('claude');
    expect(host.querySelector('svg').getAttribute('viewBox')).toBe('0 0 24 24');
    host.innerHTML = w.AgentIcons.appIcon('codex');
    expect(host.querySelector('svg').getAttribute('viewBox')).toBe('0 0 24 24');
    host.innerHTML = w.AgentIcons.appIcon('omp') + w.AgentIcons.appIcon('omp');
    const grads = host.querySelectorAll('linearGradient');
    expect(grads).toHaveLength(2);
    expect(grads[0].id).not.toBe(grads[1].id);

    // Client-side detectFromPane treats ✦ as idle brand glyph (not spinner) and handles Braille spinner cleanly without splitting surrogate emoji
    const idleDsh = w.AgentIcons.detectFromPane({ id: '%1', command: 'node', agentType: 'dsh', title: '✦ 🐋 解释 MAS 的 HWID' });
    expect(idleDsh.status).toBe('idle');
    expect(idleDsh.label).toBe('🐋 解释 MAS 的 HWID');
    const noHint = w.AgentIcons.detectFromPane({ id: '%1', command: 'node', title: '✦ 🐋 解释 MAS 的 HWID' });
    expect(noHint.status).toBeNull();
    expect(noHint.label).toBe('🐋 解释 MAS 的 HWID');
    const workingDsh = w.AgentIcons.detectFromPane({ id: '%1', command: 'node', agentType: 'dsh', title: '⠐ 🐋 解释 MAS 的 HWID' });
    expect(workingDsh.status).toBe('working');
    expect(workingDsh.label).toBe('🐋 解释 MAS 的 HWID');
  });

  it('preserves working .agent-spinner DOM node across latency/updatedAt updates and phase-locks fresh spinners', () => {
    const w = bootSidebarDom();
    w.document.body.insertAdjacentHTML('beforeend', '<div class="crumbs"><div class="crumb" id="ms-crumb"></div></div><div class="server-context" id="ms-server-context"></div>');
    w.Store.setServers([{ id: 'local', name: 'local', kind: 'local' }]);
    w.Store.setHealth('local', { state: 'online', latencyMs: 12, capabilities: {} });
    const baseTs = Math.floor(Date.now() / 15000) * 15000 + 2000;
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '1:1',
      actions: {},
      sessions: [{
        id: '$1',
        name: 'work',
        windows: [{ id: '@1', index: 0, name: 'dev', panes: [{ id: '%1', index: 0, command: 'agy', active: true }] }],
      }],
    });
    w.Store.setRoute({ name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1', paneId: '%1' } });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '1:1',
      updatedAt: baseTs,
      panes: {
        '%1': { paneId: '%1', agentType: 'antigravity', appKind: 'antigravity', status: 'working', prompt: '继续', shortModel: 'gemini-4', updatedAt: baseTs },
      },
      windows: { '@1': { windowId: '@1', status: 'working', appKind: 'antigravity', agentCount: 1, updatedAt: baseTs } },
      sessions: { '$1': { sessionId: '$1', sessionName: 'work', status: 'working', appKind: 'antigravity', agentCount: 1, updatedAt: baseTs } },
    });

    w.AppShell.render();
    const spinner = w.document.querySelector('#ms-server-context .agent-state-ico.is-working span.agent-spinner');
    expect(spinner).not.toBeNull();
    expect(spinner.querySelector('svg')).not.toBeNull();
    expect(spinner.style.animationDelay).toMatch(/^-\d+ms$/);

    // Deterministic SVG gradient UID when scoped
    expect(w.AgentIcons.appIcon('omp', 'pane-%1')).toBe(w.AgentIcons.appIcon('omp', 'pane-%1'));

    // Latency change + minor updatedAt tick within 15s bucket updates switcher only, preserving the exact spinner node
    w.Store.setHealth('local', { state: 'online', latencyMs: 48, capabilities: {} });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      serverInstance: '1:1',
      updatedAt: baseTs + 3000,
      panes: {
        '%1': { paneId: '%1', agentType: 'antigravity', appKind: 'antigravity', status: 'working', prompt: '继续', shortModel: 'gemini-4', updatedAt: baseTs + 3000 },
      },
      windows: { '@1': { windowId: '@1', status: 'working', appKind: 'antigravity', agentCount: 1, updatedAt: baseTs + 3000 } },
      sessions: { '$1': { sessionId: '$1', sessionName: 'work', status: 'working', appKind: 'antigravity', agentCount: 1, updatedAt: baseTs + 3000 } },
    });
    w.AppShell.render();

    const sameSpinner = w.document.querySelector('#ms-server-context .agent-state-ico.is-working span.agent-spinner');
    expect(sameSpinner).toBe(spinner);
    expect(w.document.querySelector('#ms-server-context .server-switcher')).toBeNull();
    const topSwitcher = w.document.querySelector('#ms-crumb .server-switcher');
    expect(topSwitcher).not.toBeNull();
    expect(topSwitcher.dataset.latency).toBe('48ms');
    expect(topSwitcher.title).toContain('48ms');
  });

  it('de-noises done checkmarks by hierarchy, fades read done after 30 minutes, and sorts unread first', () => {
    const w = bootSidebarDom();
    const now = Date.now();
    const freshTs = now - 5 * 60 * 1000;
    const staleTs = now - 35 * 60 * 1000;

    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '1:1',
      actions: {},
      sessions: [
        {
          id: '$1',
          name: 'work',
          windows: [
            {
              id: '@1',
              index: 0,
              name: 'multi',
              panes: [
                { id: '%1', index: 0, command: 'agy', active: true },
                { id: '%2', index: 1, command: 'codex', active: false },
              ],
            },
            {
              id: '@2',
              index: 1,
              name: 'single',
              panes: [
                { id: '%3', index: 0, command: 'claude', active: true },
              ],
            },
          ],
        },
      ],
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
          status: 'done',
          shortModel: 'gemini-4',
          prompt: 'Expired read task',
          unread: false,
          updatedAt: staleTs,
        },
        '%2': {
          paneId: '%2',
          agentType: 'codex',
          appKind: 'codex',
          status: 'done',
          shortModel: 'gpt-5.3',
          prompt: 'Fresh unread task',
          unread: true,
          updatedAt: freshTs,
        },
        '%3': {
          paneId: '%3',
          agentType: 'claude',
          appKind: 'claude',
          status: 'done',
          label: 'claude',
          unread: true,
          updatedAt: freshTs,
        },
      },
      windows: {
        '@1': { windowId: '@1', status: 'done', appKind: 'codex', agentCount: 2, unread: true, updatedAt: freshTs },
        '@2': { windowId: '@2', status: 'done', appKind: 'claude', agentCount: 1, unread: true, updatedAt: freshTs },
      },
      sessions: {
        '$1': { sessionId: '$1', sessionName: 'work', status: 'done', appKind: 'codex', agentCount: 3, unread: true, updatedAt: freshTs },
      },
    });

    const tree = w.document.getElementById('tree');
    const renderTree = () => {
      tree.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1' } });
    };
    renderTree();

    // Expanded active session $1 suppresses duplicate session status; windows put unread done in 2A right-rail .sb-win-pill while keeping .sb-icon-slot pure
    expect(tree.querySelector('.tree-session-row[data-session="$1"] .tree-session-status')).toBeNull();
    const win1Row = tree.querySelector('.tree-window-row[data-window="@1"]');
    const win2Row = tree.querySelector('.tree-window-row[data-window="@2"]');
    expect(win1Row.querySelector('.sb-icon-slot .agent-state-ico')).toBeNull();
    expect(win2Row.querySelector('.sb-icon-slot .agent-state-ico')).toBeNull();

    // T1 + 1A + 2A: unread done shows right-rail .sb-win-pill.is-done-unread and both @1 and @2 appear in .sb-live-strip until acknowledged
    expect(tree.querySelector('.tree-agent-list')).toBeNull();
    expect(win1Row.querySelector('.sb-win-pill.is-done-unread .agent-state-ico.is-done.is-unread')).not.toBeNull();
    expect(win1Row.querySelector('.sb-win-pill.is-done-unread')?.textContent).toBe('1');
    expect(win2Row.querySelector('.sb-win-pill.is-done-unread')?.textContent).toBe('1');
    expect(tree.querySelector('.sb-live-collapse')?.classList.contains('is-open')).toBe(true);
    const liveItems = [...tree.querySelectorAll('.sb-live-strip .sb-live-item')];
    expect(liveItems).toHaveLength(2);
    expect(liveItems.every((n) => n.classList.contains('is-done-unread'))).toBe(true);
    expect(liveItems[0].querySelector('.sb-live-cue')?.textContent).toBe('已完成');
    const win1Item = liveItems.find((n) => decodeURIComponent(n.dataset.window || n.dataset.route || '').includes('@1'));
    expect(win1Item?.classList.contains('is-active')).toBe(false);
    tree.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@1', paneId: '%2' } });
    expect([...tree.querySelectorAll('.sb-live-strip .sb-live-item')].find((n) => decodeURIComponent(n.dataset.route || '').includes('%2'))?.classList.contains('is-active')).toBe(true);
    renderTree();

    // Acknowledge @1 (%2): @1 clears unread pill and leaves strip while @2 remains
    w.AgentStatus.acknowledge('local', { windowId: '@1', paneId: '%2' });
    renderTree();
    const win1AfterAck = tree.querySelector('.tree-window-row[data-window="@1"]');
    expect(win1AfterAck.querySelector('.agent-state-ico')).toBeNull();
    expect(win1AfterAck.querySelector('.sb-win-pill.is-done-unread')).toBeNull();
    expect(tree.querySelectorAll('.sb-live-strip .sb-live-item')).toHaveLength(1);
    const remainingItem = tree.querySelector('.sb-live-strip .sb-live-item');
    expect(decodeURIComponent(remainingItem?.dataset.window || remainingItem?.dataset.route || '')).toContain('@2');

    // Acknowledge @2 (%3): @2 clears pill & dot, and .sb-live-collapse closes
    w.AgentStatus.acknowledge('local', { windowId: '@2', paneId: '%3' });
    renderTree();
    expect(tree.querySelector('.tree-session-status')).toBeNull();
    const win2AfterAck = tree.querySelector('.tree-window-row[data-window="@2"]');
    expect(win2AfterAck.querySelector('.agent-state-ico')).toBeNull();
    expect(win2AfterAck.querySelector('.sb-win-pill:not(.is-perf)')).toBeNull();
    expect(win2AfterAck.querySelector('.sb-icon-slot .agent-app-icon.is-kind-claude')).not.toBeNull();
    expect(tree.querySelector('.sb-live-collapse')?.classList.contains('is-open')).toBe(false);

    // Pane-header surface suppresses read done; pane surface emits fresh read done with expiry timestamp
    expect(w.AgentIcons.statusIcon('done', true, { surface: 'pane-header', updatedAt: freshTs })).toContain('is-done is-unread');
    expect(w.AgentIcons.statusIcon('done', false, { surface: 'pane-header', updatedAt: freshTs })).toBe('');
    const readDoneHost = w.document.createElement('div');
    readDoneHost.innerHTML = w.AgentIcons.statusIcon('done', false, { surface: 'pane', updatedAt: freshTs });
    const readDoneIco = readDoneHost.querySelector('.agent-state-ico.is-done.is-read');
    expect(readDoneIco).not.toBeNull();
    expect(Number(readDoneIco.getAttribute('data-done-expires-at'))).toBe(freshTs + w.AgentIcons.DONE_FRESH_MS);
    tree.appendChild(readDoneIco);

    // refreshRelativeTimes() notifies UI when an expired data-done-expires-at badge crosses deadline
    const onChanged = vi.fn();
    w.addEventListener('agent-status-changed', onChanged);
    const prevRender = w.AppShell.render;
    w.AppShell.render = vi.fn();
    readDoneIco.setAttribute('data-done-expires-at', String(Date.now() - 1000));
    w.AgentStatus.refreshRelativeTimes();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(w.AppShell.render).toHaveBeenCalledTimes(1);
    w.AppShell.render = prevRender;
  });

  it('caps 1A cross-window triage strip at 3 items with expand/collapse controls', () => {
    const w = bootSidebarDom();
    const now = Date.now() - 60_000;
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '1:1',
      actions: {},
      sessions: [{
        id: '$1',
        name: 'work',
        windows: [
          { id: '@0', index: 0, name: 'cur', panes: [{ id: '%0', command: 'fish', active: true }] },
          { id: '@1', index: 1, name: 'w1', panes: [{ id: '%1', command: 'agy', active: true }] },
          { id: '@2', index: 2, name: 'w2', panes: [{ id: '%2', command: 'agy', active: true }] },
          { id: '@3', index: 3, name: 'w3', panes: [{ id: '%3', command: 'agy', active: true }] },
          { id: '@4', index: 4, name: 'w4', panes: [{ id: '%4', command: 'agy', active: true }] },
        ],
      }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      updatedAt: now,
      panes: {
        '%1': { paneId: '%1', agentType: 'antigravity', appKind: 'antigravity', status: 'working', prompt: 'Task 1', updatedAt: now },
        '%2': { paneId: '%2', agentType: 'antigravity', appKind: 'antigravity', status: 'working', prompt: 'Task 2', updatedAt: now - 1000 },
        '%3': { paneId: '%3', agentType: 'antigravity', appKind: 'antigravity', status: 'working', prompt: 'Task 3', updatedAt: now - 2000 },
        '%4': { paneId: '%4', agentType: 'antigravity', appKind: 'antigravity', status: 'working', prompt: 'Task 4', updatedAt: now - 3000 },
      },
      windows: {},
      sessions: {},
    });

    const tree = w.document.getElementById('tree');
    const renderStrip = () => {
      tree.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@0' } });
    };
    renderStrip();

    expect(tree.querySelector('.sb-live-summary')?.textContent).toBe('进行中 4');
    expect(tree.querySelectorAll('.sb-live-strip .sb-live-item')).toHaveLength(3);
    expect(tree.querySelector('.sb-live-more')?.textContent).toBe('展开其余 1 项');

    // Expanding shows all 4 items
    w.AppShell._liveStripShowAll = true;
    renderStrip();
    expect(tree.querySelectorAll('.sb-live-strip .sb-live-item')).toHaveLength(4);
    expect(tree.querySelector('.sb-live-more')?.textContent).toBe('收起多余项');

    // Collapsing hides the strip body while retaining the summary header
    w.AppShell._liveStripCollapsed = true;
    renderStrip();
    expect(tree.querySelector('.sb-live-toggle')?.getAttribute('aria-expanded')).toBe('false');
    expect(tree.querySelector('.sb-live-strip')?.hasAttribute('hidden')).toBe(true);
  });

  it('distinguishes AskQuestion, approval, monitoring, and unconfirmed icons and decodes raw interactivePrompt JSON', () => {
    const w = bootSidebarDom();
    const icons = w.AgentIcons;
    const rawAsk = JSON.stringify({ questions: [{ question: '是否开启自动迁移？' }] });
    const rawApproval = JSON.stringify({ approval: { tool: 'Bash', summary: 'npm run build' } });

    expect(icons.formatInteractivePrompt(rawAsk, '', 'ask_question')).toBe('是否开启自动迁移？');
    expect(icons.formatInteractivePrompt(rawApproval, '', 'Bash')).toBe('Bash: npm run build');
    expect(icons.formatInteractivePrompt('{broken-json', '回退提示', 'ask_question')).toBe('回退提示');

    expect(icons.statusIcon('permission', true, { surface: 'pane', interactiveKind: 'question' })).toContain('is-question');
    expect(icons.statusIcon('permission', true, { surface: 'pane', interactiveKind: 'question' })).toContain('title="等待回答"');
    expect(icons.statusIcon('permission', true, { surface: 'pane' })).toContain('is-permission');
    expect(icons.statusIcon('monitoring', false, { surface: 'pane' })).toContain('is-monitoring');
    expect(icons.statusIcon('unconfirmed', false, { surface: 'pane' })).toContain('is-unconfirmed');
    expect(icons.statusIcon('unconfirmed', false, { surface: 'pane' })).toContain('title="待确认状态"');

    const now = Date.now() - 30_000;
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '1:1',
      actions: {},
      sessions: [{
        id: '$1',
        name: 'work',
        windows: [
          { id: '@0', index: 0, name: 'cur', panes: [{ id: '%0', command: 'fish', active: true }] },
          { id: '@1', index: 1, name: 'agy-ask', panes: [{ id: '%1', command: 'agy', active: true }] },
        ],
      }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      updatedAt: now,
      panes: {
        '%1': {
          paneId: '%1',
          agentType: 'antigravity',
          appKind: 'antigravity',
          status: 'permission',
          toolName: 'ask_question',
          interactiveKind: 'question',
          interactivePrompt: rawAsk,
          unread: true,
          updatedAt: now,
        },
      },
      windows: { '@1': { windowId: '@1', status: 'permission', interactiveKind: 'question', appKind: 'antigravity', agentCount: 1, unread: true, updatedAt: now } },
      sessions: { '$1': { sessionId: '$1', status: 'permission', interactiveKind: 'question', appKind: 'antigravity', agentCount: 1, unread: true, updatedAt: now } },
    });

    const tree = w.document.getElementById('tree');
    tree.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId: '@0' } });
    expect(tree.querySelector('.sb-live-summary')?.textContent).toContain('待回答 1');
    expect(tree.querySelector('.sb-live-dot')?.classList.contains('is-question')).toBe(true);
    const liveItem = tree.querySelector('.sb-live-strip .sb-live-item');
    expect(liveItem.classList.contains('is-question')).toBe(true);
    expect(liveItem.querySelector('.sb-live-cue')?.textContent).toBe('待回答');
    expect(liveItem.querySelector('.sb-live-title')?.textContent).toContain('是否开启自动迁移？');
    expect(liveItem.querySelector('.sb-live-title')?.textContent).not.toContain('{');
    expect(tree.querySelector('.tree-window-row[data-window="@1"] .sb-win-pill.is-question')?.textContent).toBe('1');
  });

  it('keeps active working pane highlighted in .sb-live-strip across switches and while hover-frozen', () => {
    const w = bootSidebarDom();
    const now = Date.now() - 30_000;
    w.Store.setWorkspace('local', {
      provider: 'tmux',
      instanceId: '1:1',
      actions: {},
      sessions: [{
        id: '$1',
        name: 'main',
        windows: [
          {
            id: '@1',
            index: 0,
            name: 'dev',
            panes: [
              { id: '%1', index: 0, command: 'codex', active: true },
              { id: '%2', index: 1, command: 'claude', active: false },
            ],
          },
          {
            id: '@2',
            index: 1,
            name: 'ops',
            panes: [{ id: '%3', index: 0, command: 'claude', active: true }],
          },
        ],
      }],
    });
    w.AgentStatus.setSnapshot('local', {
      hasAgents: true,
      updatedAt: now,
      panes: {
        '%1': { paneId: '%1', agentType: 'codex', status: 'working', prompt: 'Task A', updatedAt: now },
        '%2': { paneId: '%2', agentType: 'claude', status: 'working', prompt: 'Task B', updatedAt: now - 5_000 },
        '%3': { paneId: '%3', agentType: 'claude', status: 'working', prompt: 'Task C', updatedAt: now - 10_000 },
      },
      windows: {},
      sessions: {},
    });

    const tree = w.document.getElementById('tree');
    const renderRoute = (windowId, paneId) => {
      tree.innerHTML = w.AppShell._renderTree('local', { name: 'terminal', params: { serverId: 'local', sessionId: '$1', windowId, paneId } });
    };
    const paneIdOf = (n) => n.dataset.pane || decodeURIComponent(n.dataset.route?.split('/').pop() || '');
    const ids = () => [...tree.querySelectorAll('.sb-live-strip .sb-live-item')].map(paneIdOf);
    const activeIds = () => [...tree.querySelectorAll('.sb-live-strip .sb-live-item.is-active')].map(paneIdOf);

    renderRoute('@1', '%1');
    expect(ids()).toEqual(['%1', '%2', '%3']);
    expect(activeIds()).toEqual(['%1']);
    expect(tree.querySelector('.sb-live-item.is-active')?.getAttribute('aria-current')).toBe('true');

    // Hover-freeze the live strip, then switch to @2 (%3) -> highlight updates immediately without changing order
    w.AppShell.setCrossWindowActivityFrozen('local', true);
    renderRoute('@2', '%3');
    expect(ids()).toEqual(['%1', '%2', '%3']);
    expect(activeIds()).toEqual(['%3']);

    // Switching within the same window (@1 %1 -> @1 %2) updates .is-active while frozen
    renderRoute('@1', '%2');
    expect(ids()).toEqual(['%1', '%2', '%3']);
    expect(activeIds()).toEqual(['%2']);
  });

  it('formats child rows, exposes parseInteractivePrompt, and updates live countdown timers in refreshRelativeTimes', () => {
    const w = bootSidebarDom();
    const now = Date.now();
    const parsed = w.AgentIcons.parseInteractivePrompt(JSON.stringify({
      folderTrust: { trustSend: '\r', escBack: false },
    }));
    expect(parsed).toMatchObject({ kind: 'trust', trustSend: '\r' });
    expect(w.AgentIcons.inferInteractiveKind({ interactivePrompt: JSON.stringify({ folderTrust: { trustSend: '\r' } }) })).toBe('trust');

    const childRows = w.AgentIcons.formatChildRows({
      subagents: [{ id: 's1', name: 'audit', status: 'working', prompt: '检查权限', startedAt: now - 90_000 }],
      backgroundCommands: [{ label: '25m timer', expiresAt: now + 10 * 60_000 }],
    }, { now });
    expect(childRows.rows).toHaveLength(2);
    expect(childRows.rows[1].timeText).toBe('剩余 10m');

    const timerNode = w.document.createElement('span');
    timerNode.className = 'agent-child-time';
    timerNode.setAttribute('data-expires-at', String(Date.now() + 5 * 60_000));
    w.document.body.appendChild(timerNode);
    w.AgentStatus.refreshRelativeTimes();
    expect(timerNode.textContent).toBe('剩余 5m');
  });
});
