import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const SOURCE = readFileSync('plugins/agent-hub/client/js/agent-hub.js', 'utf8');

function loadHub(data = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'http://localhost:7681/#/servers/local/agents',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  let serverId = data.serverId || 'local';
  const uiState = data.ui ? { ...data.ui } : null;
  win.Router = { serialize: () => `#/servers/${serverId}/agents` };
  win.Api = {
    get: vi.fn(async (path) => {
      if (path.startsWith('/api/agent-hub')) return data.hub || { codexSwitcher: { accounts: [] }, ccSwitch: { providers: [] }, qoder: {} };
      if (path === '/api/claude-usage') {
        if (data.claudeError) throw new Error(data.claudeError);
        return data.claude || {};
      }
      if (path === '/api/codex-usage') return data.codex || {};
      if (path === '/api/agent-quota/summary') return data.quota ? { success: true, data: data.quota } : {};
      if (path.startsWith('/api/agent-quota/readings')) return data.readings ? { success: true, data: data.readings } : {};
      if (path === '/api/agent-quota/credentials') return data.credentials ? { success: true, data: data.credentials } : {};
      if (path === '/api/agent-quota/claude-statusline') return data.statusLine ? { success: true, data: data.statusLine } : {};
      return {};
    }),
    post: vi.fn(async () => ({ success: true, data: {} })),
    delete: vi.fn(async () => ({ success: true, data: {} })),
    activeServerId: () => serverId,
    // The local server: machine paths stay unprefixed.
    activeUrl: (path) => path,
  };
  win.AppShell = {
    toast: vi.fn(),
    activeServerId: () => serverId,
    setServerId: (next) => { serverId = next; },
  };
  if (uiState) {
    win.Store = {
      getState: () => ({ ui: uiState }),
      setUi: vi.fn((patch) => Object.assign(uiState, patch)),
    };
  }
  win.eval(SOURCE);
  win.document.getElementById('host').innerHTML = win.AgentHub.renderSkeleton();
  return { dom, win, hub: win.AgentHub, uiState };
}

describe('AgentHub', () => {
  it('switches DSH between existing native models and the shared enterprise pool in the same view', async () => {
    const { win, hub } = loadHub({ hub: {
      dsh: { installed: true, version: '0.16.1', backend: 'dsh', provider: 'tmux-enterprise', model: 'mode-auto', enterpriseModelId: 'mode-auto',
        profiles: [{ provider: 'glm', model: 'glm-test', name: 'GLM', providerName: 'Coding Plan' }] },
      enterprise: { available: true, pools: [{ id: 'enterprise', name: '集团 AI 资源包', usage: { usedCredits: 10, totalCredits: 100, remainingCredits: 90, usedPercent: 10 } }],
        tokenSwitch: { loggedIn: true, canSwitchInPanel: true, models: [
          { id: 'mode-auto', app: 'codex', name: 'Auto', meta: { managedCatalog: { multiplier: 1 } } },
          { id: 'mode-base', app: 'codex', name: '基础', meta: { managedCatalog: { multiplier: 0.1 } } },
        ] } },
    } });
    win.showConfirm = vi.fn().mockResolvedValue(true);
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-agent-id="dsh"]').click();
    expect(win.document.querySelector('.section-head h3').textContent).toBe('dsh-tui 运行身份');
    expect(win.document.querySelector('.ah-current-profile').textContent).toContain('Auto');
    expect(win.document.getElementById('agent-hub').textContent).toContain('集团 AI 资源包');
    win.document.querySelector('[data-ah-action="activate-managed"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-hub/enterprise/models/mode-base/activate', { agent: 'dsh' });
    win.document.querySelector('[data-ah-action="activate-dsh"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-hub/dsh/models/activate', { provider: 'glm', model: 'glm-test' });
    hub.stop();
  });

  it('keeps refresh inside the Agent panel without a duplicate standalone action', async () => {
    const { win, hub } = loadHub();
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.document.querySelector('[data-ah-action="refresh"]')).not.toBeNull();
    expect(win.document.querySelector('[data-ah-action="detach"]')).toBeNull();
    expect(hub._detachedURL).toBeUndefined();
    hub.stop();
    win.close();
  });

  it('treats background indexing as a soft state instead of a panel error', async () => {
    const { win, hub } = loadHub({ claudeError: 'loading' });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.document.querySelector('.ah-error')).toBeNull();
    hub.stop();
  });

  it('renders agents and normalizes accounts and providers as peer runtime profiles', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{
          id: 'acct-1', name: 'Work', email: 'hidden@example.com', masked: true, authKind: 'chatgpt', active: true,
          usage: { primary: { usedPercent: 20 }, secondary: { usedPercent: 40 } },
        }] },
        ccSwitch: { providers: [{ id: 'glm', agent: 'codex', name: 'Zhipu GLM', category: 'cn_official', active: false }] },
        qoder: { installed: true, taskCount: 12, lastActivityAt: new Date().toISOString() },
      },
      claude: { subscription: { type: 'max' }, aggregate: { totalSessions: 7, totalMessages: 20 } },
      codex: {
        aggregate: { totalSessions: 2, totalTokens: 12345 },
        recentSessions: [{ project_path: '/tmp/demo', start_time: new Date().toISOString(), model: 'gpt-5.5', tokens: 1234 }],
      },
    });

    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    const text = win.document.getElementById('agent-hub').textContent;
    expect(text).toContain('Claude');
    expect(text).toContain('Codex');
    expect(text).toContain('Qoder');
    expect(text).toContain('Work');
    expect(text).toContain('Zhipu GLM');
    expect(win.document.querySelectorAll('.ah-profile-card')).toHaveLength(2);
    expect(text).toContain('智谱 Coding Plan');
    expect(text).toContain('运行身份未记录');
    expect(win.document.querySelector('.ah-binding-note')).toBeNull();
    expect(win.document.querySelector('[data-agent-id="codex"]').getAttribute('aria-pressed')).toBe('true');
    expect(win.document.querySelector('[data-agent-id="claude"]').getAttribute('aria-pressed')).toBe('false');
    expect(win.document.querySelector('[data-ah-action="activate-provider"]')).toBeTruthy();
    expect(text).not.toContain('hidden@example.com');
    expect(text).not.toMatch(/access_token|refresh_token|api[_ -]?key/i);
    hub.stop();
  });

  it('changes the detail view when an Agent card is selected', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{ id: 'acct', name: 'Codex Work', active: true, usage: {} }] },
        ccSwitch: { providers: [] },
        qoder: { installed: true, taskCount: 3 },
      },
      claude: { subscription: { type: 'max' }, aggregate: { totalSessions: 1 } },
    });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.document.querySelector('.section-head h3').textContent).toBe('Codex 运行身份');
    win.document.querySelector('[data-agent-id="claude"]').click();
    expect(win.document.querySelector('.section-head h3').textContent).toBe('Claude 运行身份');
    expect(win.document.getElementById('agent-hub').textContent).toContain('Anthropic 官方订阅');
    hub.stop();
  });

  it('routes account and API provider cards through the same switch interaction', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{ id: 'acct', name: 'Account', active: false, usage: {} }] },
        ccSwitch: { providers: [{ id: 'glm', agent: 'codex', name: 'Zhipu GLM', category: 'cn_official', active: false }] },
        qoder: {},
      },
    });
    win.showConfirm = vi.fn().mockResolvedValue(true);
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-ah-action="activate-provider"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-hub/providers/glm/activate', { agent: 'codex' });
    hub.stop();
  });

  it('requires confirmation before warming one Codex OAuth account', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{ id: 'acct', name: 'Weekly', authKind: 'chatgpt', active: true, usage: {} }] },
        ccSwitch: { providers: [] }, qoder: {},
      },
    });
    win.showConfirm = vi.fn().mockResolvedValue(true);
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-ah-action="warmup-account"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.showConfirm.mock.calls[0][0].message).toContain('消耗该账号的周额度');
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-hub/codex-switcher/acct/warmup');
    hub.stop();
  });

  it('requires confirmation before enabling per-account automatic warm-up', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{ id: 'acct', name: 'Weekly', authKind: 'chatgpt', active: true, usage: {} }] },
        ccSwitch: { providers: [] }, qoder: {},
      },
    });
    win.showConfirm = vi.fn().mockResolvedValue(true);
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-ah-action="toggle-auto-warmup"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.showConfirm.mock.calls[0][0].message).toContain('页面关闭');
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-hub/codex-switcher/acct/auto-warmup', { enabled: true });
    hub.stop();
  });

  it('treats Zhipu Coding Plan as a subscription with provider warm-up controls', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [] },
        ccSwitch: { providers: [{
          id: 'glm', agent: 'codex', name: 'Zhipu GLM', category: 'cn_official', active: true,
          autoWarmupEnabled: false,
          usage: {
            primary: { usedPercent: 0, windowMinutes: 300 },
            secondary: { usedPercent: 20, windowMinutes: 10080 },
          },
        }] },
        qoder: {},
      },
    });
    win.showConfirm = vi.fn().mockResolvedValue(true);
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));

    const card = win.document.querySelector('.ah-profile-card');
    expect(card.textContent).toContain('智谱 Coding Plan');
    expect(card.textContent).toContain('5 小时');
    expect(card.textContent).toContain('周额度');
    win.document.querySelector('[data-ah-action="warmup-provider"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.showConfirm.mock.calls[0][0].message).toContain('5 小时与周订阅额度');
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-hub/providers/glm/warmup');

    win.document.querySelector('[data-ah-action="toggle-auto-warmup"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.showConfirm.mock.calls[1][0].message).toContain('5 小时订阅窗口');
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-hub/providers/glm/auto-warmup', { enabled: true });
    hub.stop();
  });

  it('keeps a stored Claude official profile switchable and renders Qoder sessions', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [] },
        ccSwitch: { providers: [
          { id: 'claude-api', agent: 'claude', name: 'Claude API', category: 'custom', active: true },
          { id: 'claude-official', agent: 'claude', name: 'Claude Official', category: 'official', active: false },
        ] },
        qoder: {
          installed: true, taskCount: 1, totalSessions: 1, totalTokens: 150,
          recentSessions: [{ project_path: '/tmp/qoder-demo', start_time: new Date().toISOString(), model: 'qoder-model', tokens: 150 }],
        },
      },
      claude: { subscription: { type: 'max' }, aggregate: { totalSessions: 1 } },
    });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-agent-id="claude"]').click();
    const official = win.document.querySelector('[data-provider-id="claude-official"]');
    expect(official).toBeTruthy();
    expect(official.dataset.agentId).toBe('claude');
    win.document.querySelector('[data-agent-id="qoder"]').click();
    expect(win.document.getElementById('agent-hub').textContent).toContain('qoder-demo');
    expect(win.document.getElementById('agent-hub').textContent).toContain('150 tokens');
    hub.stop();
  });

  it('attributes sessions only when a profile event predates the session', async () => {
    const switchedAt = '2026-09-21T10:00:00Z';
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{ id: 'acct', name: 'Work', active: true, usage: {} }] },
        ccSwitch: { providers: [] }, qoder: {},
        profileEvents: [{ agent: 'codex', profileId: 'acct', profileName: 'Work', switchedAt }],
      },
      codex: { recentSessions: [
        { project_path: '/tmp/before', start_time: '2026-09-21T09:00:00Z', tokens: 1 },
        { project_path: '/tmp/after', start_time: '2026-09-21T11:00:00Z', tokens: 2 },
      ] },
    });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    const rows = [...win.document.querySelectorAll('.ah-activity-row')].map((row) => row.textContent);
    expect(rows.find((row) => row.includes('before'))).toContain('运行身份未记录');
    expect(rows.find((row) => row.includes('after'))).toContain('Work');
    hub.stop();
  });

  it('labels the actual Codex quota window instead of assuming a five-hour limit', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{
          id: 'acct', name: 'Weekly only', active: true,
          usage: { primary: { usedPercent: 10, windowMinutes: 10080 } },
        }] },
        ccSwitch: { providers: [] }, qoder: {},
      },
    });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    const text = win.document.getElementById('agent-hub').textContent;
    expect(text).toContain('周额度');
    expect(text).not.toContain('5 小时');
    expect(text).not.toContain('7 天');
    hub.stop();
  });

  it('shows elapsed time in the same quota progress track when the window is known', async () => {
    const nowMs = Date.parse('2026-10-01T12:00:00Z');
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{
          id: 'acct', name: 'Weekly', active: true,
          usage: {
            primary: {
              usedPercent: 25,
              windowMinutes: 10080,
              resetsAt: (nowMs + 3.5 * 24 * 60 * 60 * 1000) / 1000,
            },
          },
        }] },
        ccSwitch: { providers: [] }, qoder: {},
      },
    });
    vi.spyOn(win.Date, 'now').mockReturnValue(nowMs);
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));

    const track = win.document.querySelector('.ah-quota-track');
    expect(track.title).toBe('额度已用 25%；时间已过 50%');
    expect(track.querySelector('.ah-quota-used').style.width).toBe('25%');
    expect(track.querySelector('.ah-quota-time').style.width).toBe('50%');
    expect(win.document.getElementById('agent-hub').textContent).toContain('时间 50%');
    hub.stop();
  });

  it('does not request or render data sources disabled in settings', async () => {
    const { win, hub } = loadHub({ ui: { showClaude: false, showCodex: true } });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.get).toHaveBeenCalledWith('/api/agent-hub?claude=0');
    expect(win.Api.get).not.toHaveBeenCalledWith('/api/claude-usage');
    expect(win.document.getElementById('agent-hub').textContent).not.toContain('Claude');
    hub.stop();
  });

  it('shows Claude GLM subscription quota and per-model tokens without an official login', async () => {
    const { win, hub } = loadHub({
      hub: { codexSwitcher: { accounts: [] }, ccSwitch: { providers: [{
        id: 'claude-glm', agent: 'claude', name: 'GLM', category: 'cn_official', active: true,
        usage: { primary: { usedPercent: 25, windowMinutes: 300, used: 25, total: 100, remaining: 75 }, balance: 42.5 },
      }] }, qoder: {} },
      claude: { subscription: null, aggregate: { totalSessions: 2, totalMessages: 8, totalTokens: 190 }, modelUsage: {
        'glm-5.3': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 30, cacheCreationInputTokens: 10 },
      } },
    });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-agent-id="claude"]').click();
    const text = win.document.getElementById('agent-hub').textContent;
    expect(text).toContain('智谱 Coding Plan');
    expect(text).toContain('已用 25 / 100 · 剩余 75');
    expect(text).toContain('¥42.50');
    expect(text).not.toContain('Anthropic 官方订阅');
    const cells = [...win.document.querySelectorAll('.ah-model-usage tbody tr > *')].map((cell) => cell.textContent);
    expect(cells).toEqual(['glm-5.3', '100', '50', '40', '190']);
    expect(win.document.querySelector('[data-ah-action="warmup-provider"]')).toBeNull();
    hub.stop();
  });

  it('shows Qoder credit counts and marks the sampled history scope', async () => {
    const { win, hub } = loadHub({ hub: {
      codexSwitcher: { accounts: [] }, ccSwitch: { providers: [] }, qoder: {
        installed: true, totalSessions: 30, totalMessages: 50, totalTokens: 150, usageScope: '最近 20 个会话',
        usage: { usedPercent: 20, usedCredits: 20, totalCredits: 100, remainingCredits: 80 },
        modelUsage: { 'qoder-model': { inputTokens: 120, outputTokens: 30 } },
      },
    } });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-agent-id="qoder"]').click();
    const text = win.document.getElementById('agent-hub').textContent;
    expect(text).toContain('已用 20 / 100 · 剩余 80');
    expect(text).toContain('模型用量 · 最近 20 个会话');
    expect(text).toContain('qoder-model');
    hub.stop();
  });

  it('separates cached Codex input without adding it to the total a second time', async () => {
    const { win, hub } = loadHub({ codex: { modelUsage: {
      'codex-model': { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40, totalTokens: 120 },
    } } });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    const cells = [...win.document.querySelectorAll('.ah-model-usage tbody tr > *')].map((cell) => cell.textContent);
    expect(cells).toEqual(['codex-model', '60', '20', '40', '120']);
    expect([...win.document.querySelectorAll('.ah-model-usage td')].map(cell => cell.dataset.label))
      .toEqual(['非缓存输入', '输出', '缓存', '总 Tokens']);
    hub.stop();
  });

  it('does not turn unknown quotas into zero-percent usage', async () => {
    const { win, hub } = loadHub({ hub: {
      codexSwitcher: { accounts: [] }, ccSwitch: { providers: [{
        id: 'unknown', agent: 'claude', name: 'Unknown quota', active: true,
        usage: { primary: { usedPercent: null } },
      }] }, qoder: {},
    } });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-agent-id="claude"]').click();
    expect(win.document.querySelector('.ah-quota-used')).toBeNull();
    expect(win.document.querySelector('.ah-source-card.claude').textContent).not.toContain('已用 0%');
    hub.stop();
  });

  it('merges both credit pools and managed models into the existing profiles and usage area', async () => {
    const usage = { usedPercent: 100, usedCredits: 20000, totalCredits: 20000, remainingCredits: 0 };
    const { win, hub } = loadHub({ hub: {
      codexSwitcher: { accounts: [] }, ccSwitch: { providers: [] },
      qoder: { installed: true, usage },
      enterprise: { available: true, qoder: { reason: '当前账号未开通自定义模型' },
        tokenSwitch: { installed: true, loggedIn: true, canSwitchInPanel: true, models: [{ id: 'auto', app: 'codex', name: 'Auto',
          meta: { managedCatalog: { multiplier: 1, description: '<集团模型>' } } }] },
        pools: [{ id: 'qoder-ide', name: 'Qoder 专属月额度', usage },
          { id: 'enterprise', name: '集团 AI 月额度', reason: '阿里郎额度查询尚未接通' }],
      },
    } });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    const profile = [...win.document.querySelectorAll('.ah-profile-card')].find((card) => card.textContent.includes('Auto'));
    expect(profile.textContent).toContain('集团 Credits');
    expect(profile.textContent).toContain('<集团模型>');
    expect(profile.querySelector('[data-ah-action="activate-provider"]')).toBeNull();
    expect(profile.querySelector('[data-ah-action="activate-managed"]')).toBeTruthy();
    expect(profile.querySelector('[data-app="tokenswitch"]')).toBeNull();
    expect(win.document.querySelectorAll('.ah-usage-grid .ah-enterprise-pool')).toHaveLength(2);
    const unknown = [...win.document.querySelectorAll('.ah-enterprise-pool')].find((card) => card.textContent.includes('集团 AI'));
    expect(unknown.textContent).toContain('查询未接通');
    expect(unknown.querySelector('.ah-quota-used')).toBeNull();
    win.document.querySelector('[data-agent-id="qoder"]').click();
    expect(win.document.querySelectorAll('.ah-usage-grid .ah-enterprise-pool')).toHaveLength(1);
    expect(win.document.querySelector('.ah-usage-grid').textContent).toContain('Qoder 月额度');
    expect(win.document.querySelector('[data-ah-action="configure-qoder"]')).toBeNull();
    expect(win.document.querySelector('.ah-profile-card').textContent).toContain('当前账号未开通自定义模型');
    hub.stop();
  });

  it('merges the active embedded Claude provider into its managed model card', async () => {
    const { win, hub } = loadHub({ hub: {
      ccSwitch: { providers: [{ id: 'relay', agent: 'claude', name: '集团中继', active: true,
        embeddedEnterprise: true, enterpriseModelId: 'auto', requiresNativeProxy: false }] },
      enterprise: { available: true, tokenSwitch: { installed: true, loggedIn: true, canSwitchInPanel: true,
        models: [{ id: 'auto', app: 'codex', name: 'Auto', meta: { managedCatalog: {} } }] }, pools: [] },
    } });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-agent-id="claude"]').click();
    expect(win.document.querySelectorAll('.ah-profile-card')).toHaveLength(1);
    expect(win.document.querySelector('.ah-profile-card').textContent).toContain('集团 Credits');
    expect(win.document.querySelector('.ah-profile-card').classList.contains('active')).toBe(true);
    expect(win.document.querySelector('[data-app="ccswitch"]')).toBeNull();
    expect(win.document.querySelector('[data-ah-action="activate-provider"]')).toBeNull();
    expect(win.document.querySelector('[data-ah-action="preview-claude-relay"]')).toBeNull();
    hub.stop();
  });

  it('shows a shared group quota once and gives actionable authorization feedback on retry', async () => {
    const reason = '额度读取超时，请检查系统钥匙串授权或网络后手动重试';
    const { win, hub } = loadHub({ hub: {
      ccSwitch: { providers: [{ id: 'group', agent: 'codex', active: true,
        embeddedEnterprise: true, enterpriseModelId: 'auto' }] },
      enterprise: { available: true,
        tokenSwitch: { installed: true, loggedIn: true, canSwitchInPanel: true,
          models: ['auto', 'basic'].map((id) => ({ id, app: 'codex', name: id, meta: { managedCatalog: {} } })) },
        pools: [{ id: 'enterprise', name: '集团 AI 月额度', status: 'needs-authorization', reason }],
      },
    } });
    let finish;
    win.Api.post.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    const profiles = win.document.querySelector('.ah-profile-grid');
    expect(profiles.querySelectorAll('[data-ah-action="activate-managed"]')).toHaveLength(1);
    expect(profiles.textContent).toContain('集团模型共用月 Credits');
    expect(profiles.textContent).not.toContain('暂未读取到额度');
    expect(win.document.querySelectorAll('.ah-enterprise-pool')).toHaveLength(1);
    expect(win.document.getElementById('agent-hub').textContent.split(reason)).toHaveLength(2);
    const retry = win.document.querySelector('[data-ah-action="refresh-enterprise-quota"]');
    expect(retry.closest('article').textContent).toContain('等待系统授权');
    expect(retry.closest('article').textContent).toContain('证书或私钥访问提示');
    retry.click();
    expect(retry.disabled).toBe(true);
    expect(retry.textContent).toBe('正在读取…');
    finish({ alilang: { status: 'needs-authorization', reason } });
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-hub/enterprise/quota/refresh');
    expect(win.AppShell.toast).toHaveBeenCalledWith(reason);
    expect(win.document.querySelector('[data-ah-action="refresh-enterprise-quota"]').disabled).toBe(false);
    hub.stop();
  });

  it('switches a managed Claude model directly through the existing confirmation flow', async () => {
    const { win, hub } = loadHub({ hub: {
      enterprise: { available: true, tokenSwitch: { installed: true, loggedIn: true, canSwitchInPanel: true,
        models: [{ id: 'auto', app: 'codex', name: 'Auto', meta: { managedCatalog: {} } }] }, pools: [] },
    } });
    win.showConfirm = vi.fn().mockResolvedValue(false);
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    win.document.querySelector('[data-agent-id="claude"]').click();
    win.document.querySelector('[data-ah-action="activate-managed"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.post).not.toHaveBeenCalled();
    win.showConfirm.mockResolvedValue(true);
    win.document.querySelector('[data-ah-action="activate-managed"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-hub/enterprise/models/auto/activate', { agent: 'claude' });
    expect(win.Api.post).toHaveBeenCalledTimes(1);
    hub.stop();
  });

  it('drops filler card-header subtitles and uses concise Qoder card stat labels while keeping usageScope', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{ id: 'acct', name: 'Work', active: true, usage: {} }] },
        ccSwitch: { providers: [] },
        qoder: { installed: true, totalSessions: 4, totalMessages: 12, taskCount: 3, usageScope: '最近 20 个会话' },
      },
    });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    const codexText = win.document.getElementById('agent-hub').textContent;
    expect(codexText).not.toContain('归属当前运行身份');
    expect(codexText).not.toContain('由历史会话汇总');

    const qoderCard = win.document.querySelector('.ah-source-card.qoder .ah-source-stats');
    expect(qoderCard.textContent).toContain('消息');
    expect(qoderCard.textContent).toContain('任务');
    expect(qoderCard.textContent).not.toContain('消息（近期）');
    expect(qoderCard.textContent).not.toContain('本地任务');

    win.document.querySelector('[data-agent-id="qoder"]').click();
    const qoderUsage = win.document.querySelector('.ah-usage-grid').textContent;
    expect(qoderUsage).toContain('最近 20 个会话');
    expect(qoderUsage).toContain('本地任务');
    hub.stop();
  });

  it('toggles used/remaining metric, formats 10080m weekly window, and renders quotaPace badges', async () => {
    const now = Date.parse('2026-09-08T00:00:00Z');
    const scenarios = [
      { used: 40, elapsedPct: 80, color: 'green', status: '健康' },
      { used: 56, elapsedPct: 50, color: 'yellow', status: '略超前' },
      { used: 30, elapsedPct: 10, color: 'red', status: '明显超前' },
    ];
    for (const s of scenarios) {
      const weeklyMs = 7 * 24 * 60 * 60 * 1000;
      const resetsAt = new Date(now + weeklyMs * (1 - s.elapsedPct / 100)).toISOString();
      const { win, hub, uiState } = loadHub({
        ui: { showAgents: true, agentQuotaMetric: 'used', agentQuotaMode: 'always', agentQuotaHiddenProviders: [] },
        hub: {
          codexSwitcher: {
            accounts: [{
              id: 'acct-1',
              name: 'Work',
              active: true,
              usage: { primary: { usedPercent: s.used, windowMinutes: 10080, resetsAt } },
            }],
          },
          ccSwitch: { providers: [] },
          qoder: {},
        },
      });
      win.Date.now = () => now;
      hub.start();
      await new Promise((resolve) => win.setTimeout(resolve, 0));

      const usageText = win.document.querySelector('.ah-usage-grid').textContent;
      expect(usageText).toContain('周额度');
      expect(usageText).toContain(`${s.used}%`);
      const pace = win.document.querySelector('.ah-pace-badge');
      expect(pace).not.toBeNull();
      expect(pace.classList.contains(s.color)).toBe(true);
      expect(pace.textContent).toBe(s.status);

      win.document.querySelector('[data-ah-action="set-metric"][data-metric="remaining"]').click();
      expect(uiState.agentQuotaMetric).toBe('remaining');
      expect(win.document.querySelector('.ah-usage-grid').textContent).toContain(`余 ${100 - s.used}%`);
      hub.stop();
    }
  });

  it('renders 14-day SVG sparkline, Antigravity buckets, DeepSeek card, and honors hidden providers', async () => {
    const t0 = 1780000000;
    const { win, hub } = loadHub({
      ui: { showAgents: true, agentQuotaMetric: 'used', agentQuotaMode: 'always', agentQuotaHiddenProviders: ['copilot'] },
      hub: { codexSwitcher: { accounts: [] }, ccSwitch: { providers: [] }, qoder: {} },
      quota: {
        providers: {
          claude: {
            status: 'ok',
            planType: 'Max',
            session: { usedPercent: 35, windowMinutes: 300, resetsAt: new Date(Date.now() + 7200_000).toISOString() },
          },
          antigravity: {
            status: 'ok',
            planType: 'Local',
            buckets: [
              { id: 'claude-4', label: 'Claude 4.5', usedPercent: 18, remainingPercent: 82 },
              { id: 'gemini-3', label: 'Gemini 3 Pro', usedPercent: 45, remainingPercent: 55 },
            ],
          },
          deepseek: {
            status: 'ok',
            planType: '余额计费',
            balanceText: '¥42.50',
          },
          copilot: {
            status: 'ok',
            planType: 'Copilot Pro',
            monthly: { usedPercent: 12 },
          },
        },
      },
      readings: {
        series: {
          'claude:session': [[t0, 10], [t0 + 86400, 35]],
        },
      },
    });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));

    // Hidden provider copilot is omitted from agent tabs
    expect(win.document.querySelector('[data-agent-id="copilot"]')).toBeNull();
    expect(win.document.querySelector('[data-agent-id="antigravity"]')).not.toBeNull();

    win.document.querySelector('[data-agent-id="claude"]').click();
    expect(win.document.querySelector('.ah-spark-svg polyline')).not.toBeNull();

    win.document.querySelector('[data-agent-id="antigravity"]').click();
    const bucketsCard = win.document.querySelector('.ah-buckets-card');
    expect(bucketsCard).not.toBeNull();
    expect(bucketsCard.textContent).toContain('Claude 4.5');
    expect(bucketsCard.textContent).toContain('Gemini 3 Pro');

    // DeepSeek surfaces inside DSH profiles without leaking raw secret strings
    expect(win.document.querySelector('[data-agent-id="dsh"]').textContent).toContain('DeepSeek');
    hub.stop();
  });

  it('saves and deletes manual credentials with masked hints only and shows Claude statusLine conflict', async () => {
    const secret = 'sk-test-secret-value-9988';
    const { win, hub } = loadHub({
      hub: { codexSwitcher: { accounts: [] }, ccSwitch: { providers: [] }, qoder: {} },
      credentials: {
        providers: {
          deepseek: { configured: true, keyHint: 'sk-t...9988' },
          zcode: { configured: false },
        },
      },
      statusLine: {
        supported: true,
        enabled: false,
        conflict: true,
        existingCommand: '~/.claude/custom-statusline.sh',
      },
    });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));

    win.document.querySelector('[data-agent-id="claude"]').click();
    const statusCard = win.document.querySelector('.ah-statusline-card');
    expect(statusCard).not.toBeNull();
    expect(statusCard.textContent).toContain('已有自定义配置（未覆盖）');
    expect(statusCard.textContent).toContain('custom-statusline.sh');
    expect(win.document.querySelector('[data-ah-action="toggle-claude-statusline"]')).toBeNull();

    win.document.querySelector('[data-ah-action="open-key-modal"]').click();
    const panel = win.document.querySelector('.ah-key-panel');
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain('sk-t...9988');
    expect(panel.textContent).not.toContain(secret);

    panel.querySelector('[data-key-input="zcode"]').value = secret;
    panel.querySelector('[data-key-site="zcode"]').value = 'intl';
    panel.querySelector('[data-ah-action="save-key"][data-provider-id="zcode"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-quota/credentials/zcode', {
      apiKey: secret,
      site: 'intl',
    });

    win.document.querySelector('[data-ah-action="delete-key"][data-provider-id="deepseek"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.delete).toHaveBeenCalledWith('/api/agent-quota/credentials/deepseek');
    hub.stop();
  });

  it('toggles Claude statusLine when slot is free and discards late responses after server switch', async () => {
    const deferredA = [];
    const { win, hub } = loadHub({
      hub: { codexSwitcher: { accounts: [{ id: 'a1', name: 'AlphaAcct', active: true, usage: {} }] }, ccSwitch: { providers: [] }, qoder: {} },
      statusLine: { supported: true, enabled: false, conflict: false },
    });
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));

    win.document.querySelector('[data-agent-id="claude"]').click();
    win.document.querySelector('[data-ah-action="toggle-claude-statusline"]').click();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.Api.post).toHaveBeenCalledWith('/api/agent-quota/claude-statusline', { enabled: true });

    // Trigger slow server-A refresh then immediately switch to server B
    win.Api.get = vi.fn((path) => {
      if (win.AppShell.activeServerId() === 'server-a') {
        return new Promise((resolve) => deferredA.push({ path, resolve }));
      }
      if (path.startsWith('/api/agent-hub')) {
        return Promise.resolve({ codexSwitcher: { accounts: [{ id: 'b1', name: 'BetaAcct', active: true, usage: {} }] }, ccSwitch: { providers: [] }, qoder: {} });
      }
      return Promise.resolve({});
    });
    win.AppShell.setServerId('server-a');
    hub.start();
    expect(win.document.getElementById('agent-hub').textContent).not.toContain('AlphaAcct');

    win.AppShell.setServerId('server-b');
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.document.getElementById('agent-hub').textContent).toContain('BetaAcct');

    // Late server-A responses must not overwrite server-B UI
    deferredA.forEach((item) => item.resolve({
      codexSwitcher: { accounts: [{ id: 'stale', name: 'StaleAlpha', active: true, usage: {} }] },
      ccSwitch: { providers: [] },
      qoder: {},
    }));
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.document.getElementById('agent-hub').textContent).not.toContain('StaleAlpha');
    expect(win.document.getElementById('agent-hub').textContent).toContain('BetaAcct');
    hub.stop();
  });

  it('prevents Claude official quota leak, falls back Codex to summary quota, summarizes Orca hook, scopes pools, and paints progressively', async () => {
    let resolveHub;
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{ id: 'c1', name: 'CodexAcct', active: true, usage: { error: '读取超时' } }] },
        ccSwitch: {
          providers: [
            { id: 'official', agent: 'claude', name: 'Claude Official', category: 'official', active: false },
            { id: 'zhipu', agent: 'claude', name: 'Zhipu GLM', category: 'cn_official', active: true, usage: { primary: { usedPercent: 28, windowMinutes: 300 }, secondary: { usedPercent: 19, windowMinutes: 10080 } } },
          ],
        },
        qoder: { installed: true, taskCount: 1 },
        enterprise: {
          available: true,
          pools: [{ id: 'enterprise', name: '集团 AI 资源包', usage: { usedPercent: 0 } }],
        },
      },
      quota: {
        providers: {
          claude: {
            status: 'ok',
            activeProfile: { id: 'zhipu-glm', name: 'Zhipu GLM', mode: 'zhipu' },
            session: { usedPercent: 28, windowMinutes: 300 },
            weekly: { usedPercent: 19, windowMinutes: 10080 },
            extraUsage: { unit: 'currency', currencyCode: 'CNY', enabled: true, balance: 0 },
          },
          codex: {
            status: 'ok',
            planType: 'free',
            activeProfile: { id: 'c1', name: 'CodexAcct', mode: 'official' },
            session: { id: 'session', label: '月', usedPercent: 66, windowMinutes: 43200 },
            extraUsage: { unit: 'credits', enabled: true, balance: 58991.62 },
          },
          antigravity: {
            status: 'ok',
            planType: 'agy 1.6.1',
            session: { id: 'gemini-5h', label: 'Gemini · 5h', usedPercent: 15, windowMinutes: 300 },
            weekly: { id: 'gemini-weekly', label: 'Gemini · 7d', usedPercent: 47, windowMinutes: 10080 },
            buckets: [
              { id: 'gemini-weekly', label: 'Gemini · 7d', usedPercent: 47, windowMinutes: 10080 },
              { id: 'gemini-5h', label: 'Gemini · 5h', usedPercent: 15, windowMinutes: 300 },
              { id: '3p-weekly', label: 'Claude and GPT · 7d', usedPercent: 0, windowMinutes: 10080 },
              { id: '3p-5h', label: 'Claude and GPT · 5h', usedPercent: 0, windowMinutes: 300 },
            ],
          },
        },
      },
      statusLine: {
        supported: true,
        enabled: false,
        conflict: true,
        existingCommand: 'if [ -x "$HOME/.orca/agent-hooks/claude-statusline.sh" ]; then ... very long shell script ... fi',
      },
    });

    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));

    // Codex card falls back to summary quota without stale error notice
    const codexProfileText = win.document.querySelector('.ah-profile-card').textContent;
    expect(codexProfileText).toContain('66%');
    expect(codexProfileText).not.toContain('读取超时');
    expect(win.document.getElementById('agent-hub').textContent).toContain('58,992 Credits');

    // Claude Official card does NOT inherit Zhipu 28% / 19% bars, and Orca statusLine shows concise notice
    win.document.querySelector('[data-agent-id="claude"]').click();
    const profileCards = [...win.document.querySelectorAll('.ah-profile-card')];
    const officialCard = profileCards.find((el) => el.textContent.includes('Claude Official'));
    expect(officialCard).toBeTruthy();
    expect(officialCard.textContent).not.toContain('28%');
    expect(officialCard.textContent).not.toContain('19%');
    expect(win.document.querySelector('.ah-statusline-card').textContent).toContain('检测到 Orca statusLine Hook（已自动退让保留，不会覆盖）');
    expect(win.document.querySelector('.ah-statusline-card').textContent).not.toContain('very long shell script');
    expect(win.document.getElementById('agent-hub').textContent).not.toContain('¥0.00');

    // Antigravity tab must NOT show Enterprise / Qoder pool cards and deduplicates buckets against primary windows
    win.document.querySelector('[data-agent-id="antigravity"]').click();
    expect(win.document.querySelector('.ah-enterprise-pool')).toBeNull();
    const bucketsCard = win.document.querySelector('.ah-buckets-card');
    expect(bucketsCard).not.toBeNull();
    expect(bucketsCard.textContent).toContain('更多配额');
    expect(bucketsCard.textContent).toContain('2 项');
    expect(bucketsCard.textContent).toContain('Claude and GPT · 7d');
    expect(bucketsCard.textContent).toContain('Claude and GPT · 5h');
    expect(bucketsCard.textContent).not.toContain('Gemini · 5h');
    expect(bucketsCard.textContent).not.toContain('Gemini · 7d');
    hub.stop();

    // Progressive paint renders quota summary before slow /api/agent-hub resolves
    win.Api.get = vi.fn((path) => {
      if (path.startsWith('/api/agent-hub')) return new Promise((r) => { resolveHub = r; });
      if (path === '/api/agent-quota/summary') {
        return Promise.resolve({
          success: true,
          data: {
            providers: {
              codex: { status: 'ok', planType: 'free', activeProfile: { mode: 'official', name: 'FastCodex' }, session: { label: '月', usedPercent: 66, windowMinutes: 43200 } },
            },
          },
        });
      }
      return Promise.resolve({});
    });
    win.document.getElementById('host').innerHTML = hub.renderSkeleton();
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    expect(win.document.querySelector('.ah-source-card')).not.toBeNull();
    expect(win.document.getElementById('agent-hub').textContent).toContain('66%');
    resolveHub({ codexSwitcher: { accounts: [] }, ccSwitch: { providers: [] }, qoder: {} });
    await new Promise((resolve) => win.setTimeout(resolve, 0));
    hub.stop();
  });

  it('renders brand icons from AgentIconLibrary on AgentHub source cards', async () => {
    const { win, hub } = loadHub({
      hub: {
        codexSwitcher: { accounts: [{ id: 'c1', name: 'Work', active: true, usage: {} }] },
        ccSwitch: { providers: [] },
        qoder: { installed: true, taskCount: 1 },
        dsh: { installed: true, version: '0.20.2', backend: 'dsh', profiles: [] },
      },
      quota: {
        providers: {
          antigravity: { status: 'ok', planType: 'agy 1.6.1', session: { id: 'gemini-5h', label: 'Gemini · 5h', usedPercent: 10 } },
          zcode: { status: 'ok', planType: 'max', session: { id: 'session', label: '5h', usedPercent: 5 } },
        },
      },
    });
    win.AgentIconLibrary = {
      svg: {
        claude: { viewBox: '0 0 24 24', body: '<path d="M0 0"/>' },
        codex: { viewBox: '0 0 24 24', body: '<circle cx="12" cy="12" r="6"/>' },
      },
      img: {
        dsh: 'data:image/png;base64,DSH',
        qoder: 'data:image/png;base64,QDR',
        antigravity: 'data:image/png;base64,AGY',
        zcode: 'data:image/png;base64,ZCD',
      },
    };
    hub.start();
    await new Promise((resolve) => win.setTimeout(resolve, 0));

    expect(win.document.querySelector('.ah-source-card.claude .ah-agent-mark svg.ah-agent-icon-svg')).not.toBeNull();
    expect(win.document.querySelector('.ah-source-card.codex .ah-agent-mark svg.ah-agent-icon-svg')).not.toBeNull();
    for (const id of ['dsh', 'qoder', 'antigravity', 'zcode']) {
      const img = win.document.querySelector(`.ah-source-card.${id} .ah-agent-mark img.ah-agent-icon-img`);
      expect(img, `missing img icon for ${id}`).not.toBeNull();
    }
    hub.stop();
  });
});
