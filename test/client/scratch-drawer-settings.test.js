import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const SLOTS_SRC = readFileSync('plugins/ui/client/js/slots.js', 'utf8');
const SETTINGS_SRC_PATH = 'plugins/scratch-drawer/client/js/scratch-drawer-settings.js';

let dom;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

function basePresets() {
  return {
    disabled: { label: '仅本地（关闭在线词典）', mode: 'disabled', baseUrl: '', defaultModel: '' },
    zhipu: { label: '智谱 BigModel (glm-4-flash)', mode: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', defaultModel: 'glm-4-flash' },
    siliconflow: { label: '硅基流动 SiliconFlow (Qwen2.5-7B)', mode: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', defaultModel: 'Qwen/Qwen2.5-7B-Instruct' },
    baidu: { label: '百度翻译 (通用/词典 API)', mode: 'baidu', baseUrl: 'https://fanyi-api.baidu.com/api/trans/vip/translate', defaultModel: '' },
    'openai-compatible': { label: 'OpenAI 兼容接口', mode: 'openai', baseUrl: '', defaultModel: '' },
    'custom-http': { label: '自定义 HTTP REST', mode: 'custom-http', baseUrl: '', defaultModel: '' },
  };
}

function makeConfig(overrides = {}) {
  return {
    mode: 'disabled',
    preset: 'disabled',
    baseUrl: '',
    model: '',
    appId: '',
    customUrlTemplate: '',
    customMethod: 'GET',
    customAuthHeader: 'Authorization',
    hasApiKey: false,
    apiKeyHint: '',
    envManaged: false,
    presets: basePresets(),
    ...overrides,
  };
}

function setup({ initialConfig = makeConfig(), wrapApiData = false } = {}) {
  dom = new JSDOM('<!DOCTYPE html><body><main id="view"></main></body>', {
    url: 'http://localhost/',
    runScripts: 'outside-only',
  });
  const win = dom.window;
  win.eval(SLOTS_SRC);
  win.AppShell = {
    escape: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    toast: vi.fn(),
  };
  win.ServersPage = { settingsSection: 'appearance' };
  win.Router = { go: vi.fn() };

  let currentConfig = makeConfig(initialConfig);
  const wrap = (val) => (wrapApiData ? { success: true, data: val } : val);

  win.Api = {
    get: vi.fn(async () => wrap(currentConfig)),
    put: vi.fn(async (_path, body) => {
      if (body.clearApiKey === true) {
        currentConfig = makeConfig({ ...currentConfig, hasApiKey: false, apiKeyHint: '' });
      } else {
        const nextPreset = body.preset || currentConfig.preset;
        const meta = basePresets()[nextPreset] || basePresets().disabled;
        const nextHasKey = body.apiKey ? true : currentConfig.hasApiKey;
        const nextHint = body.apiKey
          ? (body.apiKey.length > 4 ? `****${body.apiKey.slice(-4)}` : '****')
          : currentConfig.apiKeyHint;
        currentConfig = makeConfig({
          ...currentConfig,
          ...body,
          preset: nextPreset,
          mode: meta.mode,
          hasApiKey: nextHasKey,
          apiKeyHint: nextHint,
        });
      }
      return wrap(currentConfig);
    }),
    post: vi.fn(async () => wrap({
      ok: true,
      latencyMs: 42,
      source: 'remote',
      result: { word: 'idempotent', found: true, source: 'remote', meaningZh: '幂等的' },
    })),
  };

  const settingsSrc = readFileSync(SETTINGS_SRC_PATH, 'utf8');
  win.eval(settingsSrc);

  return {
    win,
    doc: win.document,
    view: win.document.getElementById('view'),
    getConfig: () => currentConfig,
  };
}

async function mountSection(ctx) {
  const entry = ctx.win.PanelSlots.settingsSections.get('scratch-drawer');
  ctx.view.innerHTML = entry.render();
  await entry.mount(ctx.view);
}

describe('ScratchDrawerSettings (#/settings section)', () => {
  it('registers scratch-drawer section in PanelSlots.settingsSections with order 25 and exposes open()', () => {
    const ctx = setup();
    const entry = ctx.win.PanelSlots.settingsSections.get('scratch-drawer');
    expect(entry).not.toBeNull();
    expect(entry.id).toBe('scratch-drawer');
    expect(entry.label).toBe('下拉抽屉');
    expect(entry.order).toBe(25);
    expect(typeof entry.render).toBe('function');
    expect(typeof entry.mount).toBe('function');

    expect(ctx.win.ScratchDrawerSettings).toBeDefined();
    ctx.win.ScratchDrawerSettings.open();
    expect(ctx.win.ServersPage.settingsSection).toBe('scratch-drawer');
    expect(ctx.win.Router.go).toHaveBeenCalledWith({ name: 'settings', params: {} });

    // Re-renders in place when already on #/settings
    ctx.win.ServersPage.settingsSection = 'appearance';
    ctx.win.Router.current = () => ({ name: 'settings', params: {} });
    ctx.win.AppShell.render = vi.fn();
    ctx.win.MsApp = { _onRoute: vi.fn(async () => {}) };
    ctx.win.ScratchDrawerSettings.open();
    expect(ctx.win.ServersPage.settingsSection).toBe('scratch-drawer');
    expect(ctx.win.AppShell.render).toHaveBeenCalled();
    expect(ctx.win.MsApp._onRoute).toHaveBeenCalledWith({ name: 'settings', params: {} });

    delete ctx.win.Router;
    ctx.win.ServersPage.settingsSection = 'appearance';
    ctx.win.ScratchDrawerSettings.open();
    expect(ctx.win.ServersPage.settingsSection).toBe('scratch-drawer');
    expect(ctx.win.location.hash).toBe('#/settings');
  });

  it('fetches config, renders offline Tier 1/2 summary, all 6 presets, and masked key hint without plaintext', async () => {
    const ctx = setup({
      initialConfig: {
        preset: 'zhipu',
        mode: 'openai',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        model: 'glm-4-flash',
        hasApiKey: true,
        apiKeyHint: '****9876',
      },
      wrapApiData: true,
    });

    await mountSection(ctx);

    expect(ctx.win.Api.get).toHaveBeenCalledWith('/api/scratch-hub/dict/config');
    expect(ctx.view.textContent).toContain('内置开发英汉词库');
    expect(ctx.view.textContent).toContain('macOS 本机词典');

    const presetSelect = ctx.view.querySelector('[data-sd-field="preset"]');
    expect(presetSelect).not.toBeNull();
    const optionValues = [...presetSelect.options].map((o) => o.value);
    expect(optionValues).toEqual([
      'disabled',
      'zhipu',
      'siliconflow',
      'baidu',
      'openai-compatible',
      'custom-http',
    ]);

    expect(ctx.view.textContent).toContain('已保存密钥：****9876');
    const apiKeyInput = ctx.view.querySelector('[data-sd-field="apiKey"]');
    expect(apiKeyInput).not.toBeNull();
    expect(apiKeyInput.type).toBe('password');
    expect(apiKeyInput.value).toBe('');
    expect(apiKeyInput.placeholder).toBe('留空保留当前密钥');
  });

  it('dynamically switches visible fields and auto-fills defaults unless custom edited', async () => {
    const ctx = setup({
      initialConfig: {
        preset: 'zhipu',
        mode: 'openai',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        model: 'glm-4-flash',
        hasApiKey: true,
        apiKeyHint: '****9876',
      },
    });
    await mountSection(ctx);

    const presetSelect = ctx.view.querySelector('[data-sd-field="preset"]');
    const isVisible = (field) => {
      const wrap = ctx.view.querySelector(`[data-sd-group="${field}"]`);
      return Boolean(wrap && !wrap.hidden);
    };

    // Initially zhipu: baseUrl, model, apiKey visible; appId, custom-* hidden
    expect(isVisible('baseUrl')).toBe(true);
    expect(isVisible('model')).toBe(true);
    expect(isVisible('apiKey')).toBe(true);
    expect(isVisible('appId')).toBe(false);
    expect(isVisible('customUrlTemplate')).toBe(false);
    expect(isVisible('customMethod')).toBe(false);
    expect(isVisible('customAuthHeader')).toBe(false);

    // Switch zhipu (still at default values) -> siliconflow: auto-fills siliconflow defaults
    presetSelect.value = 'siliconflow';
    presetSelect.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(ctx.view.querySelector('[data-sd-field="baseUrl"]').value).toBe('https://api.siliconflow.cn/v1');
    expect(ctx.view.querySelector('[data-sd-field="model"]').value).toBe('Qwen/Qwen2.5-7B-Instruct');

    // Customize baseUrl & model, then switch to openai-compatible: custom values preserved
    ctx.view.querySelector('[data-sd-field="baseUrl"]').value = 'https://my-llm.internal/v1';
    ctx.view.querySelector('[data-sd-field="model"]').value = 'my-model';
    presetSelect.value = 'openai-compatible';
    presetSelect.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(ctx.view.querySelector('[data-sd-field="baseUrl"]').value).toBe('https://my-llm.internal/v1');
    expect(ctx.view.querySelector('[data-sd-field="model"]').value).toBe('my-model');

    // Switch to baidu: appId + apiKey visible; baseUrl + model + custom-* hidden
    presetSelect.value = 'baidu';
    presetSelect.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(isVisible('appId')).toBe(true);
    expect(isVisible('apiKey')).toBe(true);
    expect(isVisible('baseUrl')).toBe(false);
    expect(isVisible('model')).toBe(false);
    expect(isVisible('customUrlTemplate')).toBe(false);

    // Switch to custom-http: customUrlTemplate + customMethod + customAuthHeader + apiKey visible
    presetSelect.value = 'custom-http';
    presetSelect.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(isVisible('customUrlTemplate')).toBe(true);
    expect(isVisible('customMethod')).toBe(true);
    expect(isVisible('customAuthHeader')).toBe(true);
    expect(isVisible('apiKey')).toBe(true);
    expect(isVisible('appId')).toBe(false);
    expect(isVisible('baseUrl')).toBe(false);
    expect(isVisible('model')).toBe(false);

    // Switch to disabled: all remote fields hidden
    presetSelect.value = 'disabled';
    presetSelect.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    expect(isVisible('baseUrl')).toBe(false);
    expect(isVisible('model')).toBe(false);
    expect(isVisible('appId')).toBe(false);
    expect(isVisible('apiKey')).toBe(false);
    expect(isVisible('customUrlTemplate')).toBe(false);
  });

  it('submits PUT /api/scratch-hub/dict/config, clears apiKey with clearApiKey:true, and tests connectivity via POST', async () => {
    const ctx = setup({
      initialConfig: {
        preset: 'zhipu',
        mode: 'openai',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        model: 'glm-4-flash',
        hasApiKey: true,
        apiKeyHint: '****9876',
      },
    });
    await mountSection(ctx);

    // Save without typing new apiKey -> omits apiKey so server keeps current key
    const form = ctx.view.querySelector('[data-sd-form]');
    const statusEl = ctx.view.querySelector('[role="status"]');
    form.dispatchEvent(new ctx.win.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(statusEl.textContent).toBe('配置已保存'));
    expect(ctx.win.Api.put).toHaveBeenCalledTimes(1);
    expect(ctx.win.Api.put).toHaveBeenLastCalledWith('/api/scratch-hub/dict/config', {
      preset: 'zhipu',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-4-flash',
    });

    // Save with new apiKey -> includes apiKey and updates hint
    ctx.view.querySelector('[data-sd-field="apiKey"]').value = 'sk-new-secret-1234';
    form.dispatchEvent(new ctx.win.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(ctx.win.Api.put).toHaveBeenCalledTimes(2));
    expect(ctx.win.Api.put).toHaveBeenLastCalledWith('/api/scratch-hub/dict/config', {
      preset: 'zhipu',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-4-flash',
      apiKey: 'sk-new-secret-1234',
    });
    await vi.waitFor(() => expect(ctx.view.textContent).toContain('已保存密钥：****1234'));
    expect(ctx.view.querySelector('[data-sd-field="apiKey"]').value).toBe('');

    // Clear apiKey button -> PUT { clearApiKey: true }
    const clearBtn = ctx.view.querySelector('[data-sd-action="clear-key"]');
    expect(clearBtn).not.toBeNull();
    clearBtn.click();
    await vi.waitFor(() => expect(ctx.win.Api.put).toHaveBeenCalledTimes(3));
    expect(ctx.win.Api.put).toHaveBeenLastCalledWith('/api/scratch-hub/dict/config', { clearApiKey: true });
    await vi.waitFor(() => expect(ctx.view.textContent).not.toContain('已保存密钥：'));

    // Test connectivity button -> POST /api/scratch-hub/dict/test & displays result in role="status"
    const testBtn = ctx.view.querySelector('[data-sd-action="test"]');
    testBtn.click();
    await vi.waitFor(() => expect(ctx.win.Api.post).toHaveBeenCalledWith('/api/scratch-hub/dict/test', expect.any(Object)));
    expect(statusEl).not.toBeNull();
    await vi.waitFor(() => expect(statusEl.textContent).toContain('42 ms'));
    expect(statusEl.textContent).toContain('幂等的');
  });

  it('submits preset-specific payloads for baidu and custom-http and handles initial load failure', async () => {
    const ctx = setup();
    ctx.win.Api.get.mockRejectedValueOnce(new Error('Network down'));
    await mountSection(ctx);
    expect(ctx.view.querySelector('[role="alert"]').textContent).toContain('Network down');

    // Click retry -> loads config successfully
    const retryBtn = [...ctx.view.querySelectorAll('button')].find((b) => b.textContent.includes('重新加载'));
    expect(retryBtn).toBeDefined();
    retryBtn.click();
    await vi.waitFor(() => expect(ctx.view.querySelector('[data-sd-form]')).not.toBeNull());

    const presetSelect = ctx.view.querySelector('[data-sd-field="preset"]');
    const form = ctx.view.querySelector('[data-sd-form]');
    const statusEl = ctx.view.querySelector('[role="status"]');

    presetSelect.value = 'baidu';
    presetSelect.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    ctx.view.querySelector('[data-sd-field="appId"]').value = 'baidu-app-01';
    ctx.view.querySelector('[data-sd-field="apiKey"]').value = 'baidu-secret';
    form.dispatchEvent(new ctx.win.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(statusEl.textContent).toBe('配置已保存'));
    expect(ctx.win.Api.put).toHaveBeenLastCalledWith('/api/scratch-hub/dict/config', {
      preset: 'baidu',
      appId: 'baidu-app-01',
      apiKey: 'baidu-secret',
    });

    presetSelect.value = 'custom-http';
    presetSelect.dispatchEvent(new ctx.win.Event('change', { bubbles: true }));
    ctx.view.querySelector('[data-sd-field="customUrlTemplate"]').value = 'https://dict.example.com/{word}';
    ctx.view.querySelector('[data-sd-field="customMethod"]').value = 'POST';
    ctx.view.querySelector('[data-sd-field="customAuthHeader"]').value = 'X-Api-Token';
    form.dispatchEvent(new ctx.win.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(ctx.win.Api.put).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(statusEl.textContent).toBe('配置已保存'));
    expect(ctx.win.Api.put).toHaveBeenLastCalledWith('/api/scratch-hub/dict/config', {
      preset: 'custom-http',
      customUrlTemplate: 'https://dict.example.com/{word}',
      customMethod: 'POST',
      customAuthHeader: 'X-Api-Token',
    });
  });

  it('displays read-only env notice and disables save/clear when envManaged is true, while keeping test enabled', async () => {
    const ctx = setup({
      initialConfig: {
        preset: 'zhipu',
        mode: 'openai',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        model: 'glm-4-flash',
        hasApiKey: true,
        apiKeyHint: '****5555',
        envManaged: true,
      },
    });
    await mountSection(ctx);

    expect(ctx.view.textContent).toContain('ANYMUX_SCRATCH_DICT_*');
    expect(ctx.view.querySelector('[data-sd-field="preset"]').disabled).toBe(true);
    expect(ctx.view.querySelector('[data-sd-field="baseUrl"]').disabled).toBe(true);
    expect(ctx.view.querySelector('[data-sd-field="model"]').disabled).toBe(true);
    expect(ctx.view.querySelector('[data-sd-field="apiKey"]').disabled).toBe(true);
    expect(ctx.view.querySelector('[data-sd-action="save"]').disabled).toBe(true);
    expect(ctx.view.querySelector('[data-sd-action="clear-key"]').disabled).toBe(true);

    const testBtn = ctx.view.querySelector('[data-sd-action="test"]');
    expect(testBtn.disabled).toBe(false);
    testBtn.click();
    await vi.waitFor(() => expect(ctx.win.Api.post).toHaveBeenCalledWith('/api/scratch-hub/dict/test', expect.any(Object)));
  });

  it('escapes/avoids raw HTML injection for server error strings and fields', async () => {
    const ctx = setup({
      initialConfig: {
        preset: 'baidu',
        mode: 'baidu',
        appId: '<img src=x onerror=alert(1)>',
        hasApiKey: true,
        apiKeyHint: '****<script>alert(1)</script>',
      },
    });
    ctx.win.Api.post = vi.fn(async () => ({
      ok: false,
      latencyMs: 12,
      error: '<script>window.__xss=1</script>bad auth',
    }));

    await mountSection(ctx);

    expect(ctx.view.querySelectorAll('img, script')).toHaveLength(0);
    expect(ctx.view.querySelector('[data-sd-field="appId"]').value).toBe('<img src=x onerror=alert(1)>');
    expect(ctx.view.textContent).toContain('****<script>alert(1)</script>');

    ctx.view.querySelector('[data-sd-action="test"]').click();
    const statusEl = ctx.view.querySelector('[role="status"]');
    await vi.waitFor(() => expect(statusEl.textContent).toContain('bad auth'));
    expect(ctx.view.querySelectorAll('script')).toHaveLength(0);
    expect(ctx.win.__xss).toBeUndefined();
  });
});
