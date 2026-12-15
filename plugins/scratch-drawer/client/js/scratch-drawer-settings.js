(function (global) {
  'use strict';

  var PRESET_LIST = [
    {
      id: 'disabled',
      label: '关闭外网兜底',
      mode: 'disabled',
      baseUrl: '',
      defaultModel: '',
    },
    {
      id: 'zhipu',
      label: '智谱 BigModel · glm-4-flash 长期免费',
      mode: 'openai',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      defaultModel: 'glm-4-flash',
    },
    {
      id: 'siliconflow',
      label: '硅基流动 · 免费开源模型',
      mode: 'openai',
      baseUrl: 'https://api.siliconflow.cn/v1',
      defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    },
    {
      id: 'baidu',
      label: '百度翻译 · 100 万字符/月',
      mode: 'baidu',
      baseUrl: 'https://fanyi-api.baidu.com/api/trans/vip/translate',
      defaultModel: '',
    },
    {
      id: 'openai-compatible',
      label: '自定义 OpenAI 兼容',
      mode: 'openai',
      baseUrl: '',
      defaultModel: '',
    },
    {
      id: 'custom-http',
      label: '自定义 REST 接口',
      mode: 'custom-http',
      baseUrl: '',
      defaultModel: '',
    },
  ];

  var PRESET_MAP = {};
  PRESET_LIST.forEach(function (item) {
    PRESET_MAP[item.id] = item;
  });

  function unwrap(res) {
    if (
      res &&
      typeof res === 'object' &&
      !Array.isArray(res) &&
      res.data &&
      typeof res.data === 'object' &&
      !('preset' in res) &&
      !('ok' in res)
    ) {
      return res.data;
    }
    return res;
  }

  function errorMessage(err, fallback) {
    if (err && typeof err.message === 'string' && err.message.trim()) return err.message.trim();
    if (typeof err === 'string' && err.trim()) return err.trim();
    return fallback;
  }

  function toast(msg) {
    if (global.AppShell && typeof global.AppShell.toast === 'function') {
      global.AppShell.toast(msg);
    }
  }

  function getPresetMeta(presetId, serverPresets) {
    var local = PRESET_MAP[presetId] || PRESET_MAP.disabled;
    var remote = serverPresets && serverPresets[presetId];
    return {
      id: local.id,
      label: local.label,
      mode: (remote && remote.mode) || local.mode,
      baseUrl: remote && typeof remote.baseUrl === 'string' ? remote.baseUrl : local.baseUrl,
      defaultModel: remote && typeof remote.defaultModel === 'string' ? remote.defaultModel : local.defaultModel,
    };
  }

  function isKnownDefaultUrl(value, serverPresets) {
    if (!value) return true;
    for (var i = 0; i < PRESET_LIST.length; i++) {
      var meta = getPresetMeta(PRESET_LIST[i].id, serverPresets);
      if (meta.baseUrl && meta.baseUrl === value) return true;
    }
    return false;
  }

  function isKnownDefaultModel(value, serverPresets) {
    if (!value) return true;
    for (var i = 0; i < PRESET_LIST.length; i++) {
      var meta = getPresetMeta(PRESET_LIST[i].id, serverPresets);
      if (meta.defaultModel && meta.defaultModel === value) return true;
    }
    return false;
  }

  function ensureStyles(doc) {
    if (!doc || !doc.head || doc.getElementById('scratch-drawer-settings-style')) return;
    var style = doc.createElement('style');
    style.id = 'scratch-drawer-settings-style';
    style.textContent = [
      '.sd-settings-card { padding: 18px 20px; display: flex; flex-direction: column; gap: 14px; }',
      '.sd-settings-summary { margin: 0; font-size: 13px; line-height: 1.6; color: var(--workspace-muted, var(--text-secondary)); }',
      '.sd-env-banner { padding: 10px 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--accent-yellow, #e0af68) 45%, transparent); background: color-mix(in srgb, var(--accent-yellow, #e0af68) 12%, transparent); color: var(--workspace-text, var(--text-primary)); font-size: 12.5px; line-height: 1.5; }',
      '.sd-env-banner[hidden] { display: none; }',
      '.sd-form { display: flex; flex-direction: column; gap: 14px; }',
      '.sd-field-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }',
      '@media (max-width: 720px) { .sd-field-grid { grid-template-columns: minmax(0, 1fr); } }',
      '.ms-field { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: var(--workspace-muted, var(--text-secondary)); }',
      '.ms-field[hidden] { display: none; }',
      '.ms-field.is-wide { grid-column: 1 / -1; }',
      '.ms-field-label { font-weight: 500; color: var(--workspace-text, var(--text-primary)); }',
      '.sd-input, .sd-select { min-height: 36px; padding: 7px 10px; border: 1px solid var(--workspace-line-strong, var(--border)); border-radius: 8px; background: var(--workspace-bg, var(--bg-primary)); color: var(--workspace-text, var(--text-primary)); font-size: 13px; width: 100%; box-sizing: border-box; }',
      '.sd-input:disabled, .sd-select:disabled { opacity: 0.6; cursor: not-allowed; }',
      '.sd-key-row { display: flex; gap: 8px; align-items: center; }',
      '.sd-key-row .sd-input { flex: 1; }',
      '.sd-key-hint { font-size: 12px; color: var(--workspace-muted, var(--text-secondary)); }',
      '.sd-key-hint[hidden] { display: none; }',
      '.sd-actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding-top: 4px; }',
      '.sd-status { margin: 0; font-size: 12.5px; line-height: 1.5; min-height: 18px; color: var(--workspace-muted, var(--text-secondary)); }',
      '.sd-status[data-tone="ok"] { color: var(--accent-green, #9ece6a); }',
      '.sd-status[data-tone="error"] { color: var(--accent-red, #f7768e); }',
    ].join('\n');
    doc.head.appendChild(style);
  }

  function createEl(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function createField(doc, opts) {
    var wrap = createEl(doc, 'label', 'ms-field' + (opts.wide ? ' is-wide' : ''));
    wrap.dataset.sdGroup = opts.name;
    var labelEl = createEl(doc, 'span', 'ms-field-label', opts.label);
    wrap.appendChild(labelEl);

    var control;
    if (opts.tag === 'select') {
      control = createEl(doc, 'select', 'sd-select appearance-select');
    } else {
      control = createEl(doc, 'input', 'sd-input');
      control.type = opts.type || 'text';
      if (opts.autocomplete) control.autocomplete = opts.autocomplete;
      if (opts.placeholder) control.placeholder = opts.placeholder;
    }
    control.dataset.sdField = opts.name;
    control.name = opts.name;
    wrap.appendChild(control);
    return { wrap: wrap, control: control };
  }

  var mountSeq = 0;

  async function mount(view) {
    if (!view || !global.document) return;
    var doc = global.document;
    var host = (typeof view.querySelector === 'function' && view.querySelector('#scratch-drawer-settings-root')) || view;
    var seq = ++mountSeq;
    ensureStyles(doc);

    host.textContent = '';
    var intro = createEl(doc, 'div', 'intro');
    intro.appendChild(createEl(doc, 'h2', '', '下拉抽屉'));
    host.appendChild(intro);

    var loading = createEl(doc, 'p', 'sd-status', '正在读取词典配置…');
    loading.setAttribute('role', 'status');
    host.appendChild(loading);

    var config;
    try {
      var raw = await global.Api.get('/api/scratch-hub/dict/config');
      config = unwrap(raw) || {};
    } catch (err) {
      if (seq !== mountSeq || !host.isConnected) return;
      host.textContent = '';
      host.appendChild(intro);
      var errCard = createEl(doc, 'div', 'ms-card settings-card sd-settings-card');
      var errMsg = createEl(doc, 'p', 'sd-status', '读取词典配置失败：' + errorMessage(err, '请稍后重试'));
      errMsg.setAttribute('role', 'alert');
      errMsg.dataset.tone = 'error';
      var retryBtn = createEl(doc, 'button', 'ms-btn', '重新加载');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', function () {
        mount(view);
      });
      errCard.appendChild(errMsg);
      errCard.appendChild(retryBtn);
      host.appendChild(errCard);
      return;
    }

    if (seq !== mountSeq || !host.isConnected) return;

    host.textContent = '';
    host.appendChild(intro);

    var section = createEl(doc, 'div', 'section');
    var head = createEl(doc, 'div', 'section-head');
    head.appendChild(createEl(doc, 'h3', '', '词典与兜底翻译'));
    section.appendChild(head);

    var card = createEl(doc, 'div', 'ms-card settings-card sd-settings-card');

    var summary = createEl(
      doc,
      'p',
      'sd-settings-summary',
      'Tier 1（内置开发英汉词库）与 Tier 2（macOS 本机词典）可完全离线运行且无需任何密钥。Tier 3 外网词典为可选项，仅在前两级未命中时触发兜底查询。'
    );
    card.appendChild(summary);

    var envBanner = createEl(
      doc,
      'div',
      'sd-env-banner',
      '当前已由环境变量 ANYMUX_SCRATCH_DICT_* 接管配置，持久化设置处于只读锁定状态；仍可点击「测试连通性」验证当前生效配置。'
    );
    envBanner.dataset.sdEnvBanner = '1';
    envBanner.setAttribute('role', 'note');
    card.appendChild(envBanner);

    var form = createEl(doc, 'form', 'sd-form');
    form.dataset.sdForm = '1';

    var grid = createEl(doc, 'div', 'sd-field-grid');

    var presetField = createField(doc, { name: 'preset', label: '外网词典预设', tag: 'select', wide: true });
    PRESET_LIST.forEach(function (item) {
      var option = doc.createElement('option');
      option.value = item.id;
      option.textContent = item.label;
      presetField.control.appendChild(option);
    });
    grid.appendChild(presetField.wrap);

    var baseUrlField = createField(doc, {
      name: 'baseUrl',
      label: 'API Base URL',
      type: 'url',
      placeholder: 'https://api.example.com/v1',
      wide: true,
    });
    grid.appendChild(baseUrlField.wrap);

    var modelField = createField(doc, {
      name: 'model',
      label: '模型名称',
      type: 'text',
      placeholder: '例如 glm-4-flash',
    });
    grid.appendChild(modelField.wrap);

    var appIdField = createField(doc, {
      name: 'appId',
      label: 'App ID',
      type: 'text',
      placeholder: '百度翻译 App ID',
    });
    grid.appendChild(appIdField.wrap);

    var urlTplField = createField(doc, {
      name: 'customUrlTemplate',
      label: '请求 URL 模板（使用 {word} 作为词条占位符）',
      type: 'url',
      placeholder: 'https://api.dictionaryapi.dev/api/v2/entries/en/{word}',
      wide: true,
    });
    grid.appendChild(urlTplField.wrap);

    var methodField = createField(doc, {
      name: 'customMethod',
      label: 'HTTP 方法',
      tag: 'select',
    });
    ['GET', 'POST'].forEach(function (m) {
      var opt = doc.createElement('option');
      opt.value = m;
      opt.textContent = m;
      methodField.control.appendChild(opt);
    });
    grid.appendChild(methodField.wrap);

    var authHeaderField = createField(doc, {
      name: 'customAuthHeader',
      label: '鉴权请求头名称',
      type: 'text',
      placeholder: 'Authorization',
    });
    grid.appendChild(authHeaderField.wrap);

    // Custom API key field with inline clear button and masked key hint
    var apiKeyWrap = createEl(doc, 'div', 'ms-field is-wide');
    apiKeyWrap.dataset.sdGroup = 'apiKey';
    var apiKeyLabel = createEl(doc, 'label', 'ms-field-label', 'API Key / 密钥');
    apiKeyLabel.htmlFor = 'sd-dict-api-key';
    apiKeyWrap.appendChild(apiKeyLabel);

    var keyRow = createEl(doc, 'div', 'sd-key-row');
    var apiKeyInput = createEl(doc, 'input', 'sd-input');
    apiKeyInput.id = 'sd-dict-api-key';
    apiKeyInput.type = 'password';
    apiKeyInput.name = 'apiKey';
    apiKeyInput.autocomplete = 'new-password';
    apiKeyInput.dataset.sdField = 'apiKey';
    keyRow.appendChild(apiKeyInput);

    var clearKeyBtn = createEl(doc, 'button', 'ms-btn', '清除密钥');
    clearKeyBtn.type = 'button';
    clearKeyBtn.dataset.sdAction = 'clear-key';
    keyRow.appendChild(clearKeyBtn);
    apiKeyWrap.appendChild(keyRow);

    var keyHint = createEl(doc, 'span', 'sd-key-hint', '');
    keyHint.dataset.sdKeyHint = '1';
    apiKeyWrap.appendChild(keyHint);
    grid.appendChild(apiKeyWrap);

    form.appendChild(grid);

    var actions = createEl(doc, 'div', 'sd-actions');
    var saveBtn = createEl(doc, 'button', 'ms-btn primary', '保存配置');
    saveBtn.type = 'submit';
    saveBtn.dataset.sdAction = 'save';

    var testBtn = createEl(doc, 'button', 'ms-btn', '测试连通性');
    testBtn.type = 'button';
    testBtn.dataset.sdAction = 'test';

    actions.appendChild(saveBtn);
    actions.appendChild(testBtn);
    form.appendChild(actions);

    var statusEl = createEl(doc, 'p', 'sd-status', '');
    statusEl.setAttribute('role', 'status');
    statusEl.setAttribute('aria-live', 'polite');
    statusEl.dataset.sdStatus = '1';
    form.appendChild(statusEl);

    card.appendChild(form);
    section.appendChild(card);
    host.appendChild(section);

    var currentConfig = config;
    var busy = false;

    function setStatus(text, tone) {
      statusEl.textContent = text || '';
      if (tone) statusEl.dataset.tone = tone;
      else delete statusEl.dataset.tone;
    }

    function syncVisibility(presetId) {
      var meta = getPresetMeta(presetId, currentConfig.presets);
      var mode = meta.mode;
      var showRemote = mode !== 'disabled';
      var showOpenAi = mode === 'openai';
      var showBaidu = mode === 'baidu';
      var showCustom = mode === 'custom-http';

      baseUrlField.wrap.hidden = !showOpenAi;
      modelField.wrap.hidden = !showOpenAi;
      appIdField.wrap.hidden = !showBaidu;
      urlTplField.wrap.hidden = !showCustom;
      methodField.wrap.hidden = !showCustom;
      authHeaderField.wrap.hidden = !showCustom;
      apiKeyWrap.hidden = !showRemote;
    }

    function syncKeyIndicator(cfg) {
      var hasKey = Boolean(cfg && cfg.hasApiKey);
      var envManaged = Boolean(cfg && cfg.envManaged);
      if (hasKey) {
        keyHint.textContent = '已保存密钥：' + (cfg.apiKeyHint || '****');
        keyHint.hidden = false;
        apiKeyInput.placeholder = '留空保留当前密钥';
      } else {
        keyHint.textContent = '';
        keyHint.hidden = true;
        apiKeyInput.placeholder = '输入 API Key（可留空）';
      }
      clearKeyBtn.hidden = !hasKey;
      clearKeyBtn.disabled = envManaged || !hasKey || busy;
    }

    function syncDisabledState() {
      var envManaged = Boolean(currentConfig && currentConfig.envManaged);
      envBanner.hidden = !envManaged;
      var formDisabled = envManaged || busy;
      presetField.control.disabled = formDisabled;
      baseUrlField.control.disabled = formDisabled;
      modelField.control.disabled = formDisabled;
      appIdField.control.disabled = formDisabled;
      urlTplField.control.disabled = formDisabled;
      methodField.control.disabled = formDisabled;
      authHeaderField.control.disabled = formDisabled;
      apiKeyInput.disabled = formDisabled;
      saveBtn.disabled = formDisabled;
      clearKeyBtn.disabled = envManaged || !currentConfig.hasApiKey || busy;
      testBtn.disabled = busy;
    }

    function applyConfigToForm(cfg, preserveInputs) {
      currentConfig = cfg || {};
      var preset = PRESET_MAP[currentConfig.preset] ? currentConfig.preset : 'disabled';
      if (!preserveInputs) {
        presetField.control.value = preset;
        baseUrlField.control.value = currentConfig.baseUrl || '';
        modelField.control.value = currentConfig.model || '';
        appIdField.control.value = currentConfig.appId || '';
        urlTplField.control.value = currentConfig.customUrlTemplate || '';
        methodField.control.value = currentConfig.customMethod === 'POST' ? 'POST' : 'GET';
        authHeaderField.control.value = currentConfig.customAuthHeader || 'Authorization';
        apiKeyInput.value = '';
      }
      syncVisibility(presetField.control.value);
      syncKeyIndicator(currentConfig);
      syncDisabledState();
    }

    applyConfigToForm(currentConfig, false);

    presetField.control.addEventListener('change', function () {
      var nextPreset = presetField.control.value;
      var nextMeta = getPresetMeta(nextPreset, currentConfig.presets);
      if (isKnownDefaultUrl(baseUrlField.control.value.trim(), currentConfig.presets)) {
        baseUrlField.control.value = nextMeta.baseUrl || '';
      }
      if (isKnownDefaultModel(modelField.control.value.trim(), currentConfig.presets)) {
        modelField.control.value = nextMeta.defaultModel || '';
      }
      syncVisibility(nextPreset);
    });

    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      if (busy || currentConfig.envManaged) return;

      var preset = presetField.control.value;
      var meta = getPresetMeta(preset, currentConfig.presets);
      var payload = { preset: preset };

      if (meta.mode === 'openai') {
        payload.baseUrl = baseUrlField.control.value.trim();
        payload.model = modelField.control.value.trim();
      } else if (meta.mode === 'baidu') {
        payload.appId = appIdField.control.value.trim();
      } else if (meta.mode === 'custom-http') {
        payload.customUrlTemplate = urlTplField.control.value.trim();
        payload.customMethod = methodField.control.value;
        payload.customAuthHeader = authHeaderField.control.value.trim() || 'Authorization';
      }

      if (meta.mode !== 'disabled') {
        var enteredKey = apiKeyInput.value.trim();
        if (enteredKey) payload.apiKey = enteredKey;
      }

      busy = true;
      syncDisabledState();
      setStatus('正在保存配置…', '');
      try {
        var saved = unwrap(await global.Api.put('/api/scratch-hub/dict/config', payload));
        applyConfigToForm(saved || currentConfig, false);
        setStatus('配置已保存', 'ok');
        toast('词典配置已保存');
      } catch (err) {
        setStatus('保存失败：' + errorMessage(err, '请检查配置项'), 'error');
      } finally {
        busy = false;
        syncDisabledState();
      }
    });

    clearKeyBtn.addEventListener('click', async function () {
      if (busy || currentConfig.envManaged || !currentConfig.hasApiKey) return;
      busy = true;
      syncDisabledState();
      setStatus('正在清除已保存密钥…', '');
      try {
        var updated = unwrap(await global.Api.put('/api/scratch-hub/dict/config', { clearApiKey: true }));
        apiKeyInput.value = '';
        currentConfig = Object.assign({}, currentConfig, updated || {}, {
          hasApiKey: Boolean(updated && updated.hasApiKey),
          apiKeyHint: (updated && updated.apiKeyHint) || '',
        });
        syncKeyIndicator(currentConfig);
        setStatus('已清除保存的密钥', 'ok');
        toast('已清除词典密钥');
      } catch (err) {
        setStatus('清除密钥失败：' + errorMessage(err, '请稍后重试'), 'error');
      } finally {
        busy = false;
        syncDisabledState();
      }
    });

    testBtn.addEventListener('click', async function () {
      if (busy) return;
      busy = true;
      syncDisabledState();
      setStatus('正在测试词典连通性…', '');
      try {
        var res = unwrap(await global.Api.post('/api/scratch-hub/dict/test', { word: 'idempotent' })) || {};
        var latency = typeof res.latencyMs === 'number' ? res.latencyMs + ' ms' : '';
        var timing = latency ? '（' + latency + '）' : '';
        if (res.ok) {
          var entry = res.result || {};
          var meaning = entry.meaningZh || entry.meaningEn || '';
          var summaryText = '连通成功' + timing + '：' + (entry.word || 'idempotent') + (meaning ? ' — ' + meaning : '');
          setStatus(summaryText, 'ok');
        } else {
          setStatus('连通失败' + timing + '：' + (res.error || '未返回有效释义'), 'error');
        }
      } catch (err) {
        setStatus('测试失败：' + errorMessage(err, '请求异常'), 'error');
      } finally {
        busy = false;
        syncDisabledState();
      }
    });
  }

  function render() {
    return '<div id="scratch-drawer-settings-root" class="settings-section"></div>';
  }

  function open() {
    if (global.ServersPage) {
      global.ServersPage.settingsSection = 'scratch-drawer';
    }
    var alreadySettings = global.Router
      && typeof global.Router.current === 'function'
      && global.Router.current().name === 'settings';
    if (alreadySettings && global.MsApp && typeof global.MsApp._onRoute === 'function') {
      if (global.AppShell && typeof global.AppShell.render === 'function') {
        global.AppShell.render();
      }
      Promise.resolve(global.MsApp._onRoute(global.Router.current())).catch(function () {});
      return;
    }
    if (global.Router && typeof global.Router.go === 'function') {
      global.Router.go({ name: 'settings', params: {} });
    } else if (global.location) {
      global.location.hash = '#/settings';
    }
  }

  global.ScratchDrawerSettings = {
    open: open,
    mount: mount,
  };

  if (global.PanelSlots && global.PanelSlots.settingsSections) {
    global.PanelSlots.settingsSections.register({
      id: 'scratch-drawer',
      label: '下拉抽屉',
      order: 25,
      render: render,
      mount: mount,
    });
  }
})(typeof window !== 'undefined' ? window : globalThis);
