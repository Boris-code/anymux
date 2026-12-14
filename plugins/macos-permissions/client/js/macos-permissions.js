(function (global) {
  'use strict';

  var STATUS_URL = '/api/macos-permissions/status';
  var cachedStatus = null;
  var inflight = null;
  var focusBound = false;
  var nudgeDismissedInSession = false;
  var sessionNudgeDismissedInSession = false;

  var PERMISSION_ROWS = [
    {
      id: 'full-disk-access',
      title: '完全磁盘访问权限',
      desc: '允许终端内 Agent 访问桌面、文稿、下载与应用数据。',
      primaryLabel: '打开系统设置',
      showFdaBadge: true,
      showReveal: true,
    },
    {
      id: 'files-and-folders',
      title: '文件和文件夹',
      desc: '未开启完全磁盘访问时按目录单独放行。',
      primaryLabel: '打开系统设置',
    },
    {
      id: 'local-network',
      title: '本地网络',
      desc: '允许访问本地开发服务与局域网设备。',
      primaryLabel: '打开系统设置',
      requestable: true,
    },
    {
      id: 'automation',
      title: '自动化（Apple Events）',
      desc: '首次需点击「请求授权」触发系统登记。',
      primaryLabel: '打开系统设置',
      requestable: true,
    },
    {
      id: 'accessibility',
      title: '辅助功能',
      desc: '允许自动化脚本注入按键与读取窗口状态。',
      primaryLabel: '打开系统设置',
      requestable: true,
    },
    {
      id: 'screen',
      title: '屏幕录制',
      desc: '允许本地截图与视觉检查工具读取屏幕。',
      primaryLabel: '打开系统设置',
      requestable: true,
    },
  ];

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fetchStatus(force) {
    if (!global.Api || typeof global.Api.get !== 'function') return Promise.resolve(null);
    if (!force && cachedStatus) return Promise.resolve(cachedStatus);
    if (inflight) return inflight;
    inflight = global.Api.get(STATUS_URL, { timeout: 5000 }).then(function (data) {
      cachedStatus = data || null;
      syncSettingsNavVisibility();
      syncNudgeBanner(cachedStatus);
      return cachedStatus;
    }).catch(function () {
      return null;
    }).finally(function () {
      inflight = null;
    });
    return inflight;
  }

  function syncSettingsNavVisibility() {
    if (!global.AppShell || !global.document) return;
    if (cachedStatus && cachedStatus.supported && !global.document.querySelector('[data-settings-section="macos-permissions"]')) {
      if (typeof global.AppShell.render === 'function') global.AppShell.render();
    }
  }

  function badgeForFda(status) {
    if (status === 'granted') return '<span class="ms-badge green">已授权</span>';
    if (status === 'partial') return '<span class="ms-badge yellow">部分已授权</span>';
    if (status === 'denied') return '<span class="ms-badge yellow">未授权</span>';
    if (status === 'not_running') return '<span class="ms-badge muted">tmux 未运行</span>';
    return '<span class="ms-badge muted">无法检测</span>';
  }

  function badgeForPermission(item, rowId) {
    var status = item && item.status ? item.status : 'unknown';
    if (status === 'granted') return '<span class="ms-badge green">已授权</span>';
    if (status === 'covered') return '<span class="ms-badge green">已覆盖</span>';
    if (status === 'partial') return '<span class="ms-badge yellow">部分已授权</span>';
    if (status === 'denied' || status === 'not_determined') return '<span class="ms-badge yellow">未授权</span>';
    if (status === 'rejected') return '<span class="ms-badge red">已拒绝</span>';
    if (status === 'not_running') return '<span class="ms-badge muted">tmux 未运行</span>';
    if (status === 'uncheckable') {
      return '<span class="ms-badge muted">' + (rowId === 'files-and-folders' ? '按目录单独授权' : '需在系统设置查看') + '</span>';
    }
    return '<span class="ms-badge muted">无法检测</span>';
  }

  function statusToneClass(status) {
    if (status === 'granted' || status === 'covered') return ' is-ok';
    if (status === 'rejected') return ' is-danger';
    if (status === 'denied' || status === 'not_determined' || status === 'partial') return ' is-warn';
    return '';
  }

  function summarizePermissions(permissions) {
    if (!permissions || typeof permissions !== 'object') return '';
    var probedItems = PERMISSION_ROWS.map(function (row) {
      return permissions[row.id];
    }).filter(function (entry) {
      return entry && entry.probed;
    });
    if (!probedItems.length) return '';
    var grantedCount = probedItems.filter(function (entry) {
      return entry.status === 'granted' || entry.status === 'covered';
    }).length;
    var tone = grantedCount === probedItems.length ? 'green' : (grantedCount > 0 ? 'yellow' : 'muted');
    return '<span class="ms-badge ' + tone + '">可检测项 ' + grantedCount + ' / ' + probedItems.length + ' 已授权</span>';
  }

  function attributionSummary(attr) {
    if (!attr || !attr.supported) return { tone: 'ms-badge muted', label: '不适用', detail: '' };
    if (attr.state === 'unified') {
      return {
        tone: 'ms-badge green',
        label: '已统一归因',
        detail: (attr.live?.authority || '已签名') + ' · ' + (attr.live?.identifier || 'com.anymux.app'),
      };
    }
    if (attr.state === 'restart_required') {
      return {
        tone: 'ms-badge yellow',
        label: '待重启 tmux 生效',
        detail: '新版签名助手已在磁盘就绪；当前运行中的 tmux PID ' + (attr.livePid || '') + ' 仍使用旧身份',
      };
    }
    if (attr.state === 'not_running') {
      return {
        tone: attr.installedReady ? 'ms-badge green' : 'ms-badge yellow',
        label: attr.installedReady ? '助手已签名就绪' : '待签名构建',
        detail: attr.installed?.realPath || attr.installed?.path || '',
      };
    }
    return {
      tone: 'ms-badge red',
      label: '未统一（裸二进制）',
      detail: attr.live?.identifier ? '当前 Identifier: ' + attr.live.identifier : '当前 tmux 使用 ad-hoc 裸二进制',
    };
  }

  function guiSessionSummary(guiSession) {
    if (!guiSession || !guiSession.supported) return { tone: 'ms-badge muted', label: '不适用', detail: '' };
    if (guiSession.state === 'ok') {
      return {
        tone: 'ms-badge green',
        label: '正常（Aqua）',
        detail: 'tmux 与面板共享当前图形登录会话（Keychain 与 TLS 信任可用）',
      };
    }
    if (guiSession.state === 'detached') {
      return {
        tone: 'ms-badge red',
        label: '已脱离 GUI 会话',
        detail: 'tmux=' + (guiSession.tmuxManager || '失效') + '，面板=' + (guiSession.panelManager || 'Aqua') + '（会导致 Keychain/TLS 异常）',
      };
    }
    if (guiSession.state === 'not_running') {
      return {
        tone: 'ms-badge muted',
        label: 'tmux 未运行',
        detail: '面板会话：' + (guiSession.panelManager || '未知'),
      };
    }
    if (guiSession.state === 'non_gui') {
      return {
        tone: 'ms-badge muted',
        label: '非图形会话',
        detail: '当前运行在 ' + (guiSession.tmuxManager || guiSession.panelManager || 'Background') + ' 会话下',
      };
    }
    return {
      tone: 'ms-badge muted',
      label: '无法检测',
      detail: guiSession.detail || '',
    };
  }

  function confirmDialog(options) {
    if (typeof global.showConfirm === 'function') return global.showConfirm(options);
    return Promise.resolve(global.confirm([options.title, options.message].filter(Boolean).join('\n')));
  }

  function toast(text) {
    if (global.AppShell && global.AppShell.toast) global.AppShell.toast(text);
  }

  function restartTmux(btn, renderCurrent) {
    return confirmDialog({
      title: '保存快照并重启 tmux 服务',
      message: '将先保存当前全部窗口和布局快照，再重启 tmux 服务端由最新助手接管。窗格内正在运行的交互进程会被中断，重启后自动恢复窗口布局与目录。确认现在重启吗？',
      confirmText: '保存并重启',
      danger: true,
    }).then(function (ok) {
      if (!ok) return;
      var origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '正在保存并重启…';
      return global.Api.post('/api/session-protection/restart-tmux', { confirm: true, save: true }, { timeout: 60000 })
        .then(function (res) {
          toast(res && res.running
            ? 'tmux 已重启（PID ' + res.pid + '），正在恢复会话'
            : 'tmux 已停止，等待守护服务拉起');
          if (global.MsApp && typeof global.MsApp.refreshWorkspace === 'function') {
            global.MsApp.refreshWorkspace('local');
          }
          return renderCurrent(true);
        })
        .catch(function (err) {
          toast('重启失败：' + (err && err.message ? err.message : '未知错误'));
          if (btn.isConnected) {
            btn.disabled = false;
            btn.textContent = origText;
          }
        });
    });
  }

  function renderBanner(data) {
    if (!data || !data.supported) {
      return '<div class="macos-perm-banner"><div class="macos-perm-banner-copy"><strong>当前主机非 macOS</strong><p>macOS 系统隐私权限引导仅在 Apple 桌面端生效。</p></div></div>';
    }
    if (data.guiSession && data.guiSession.state === 'detached') {
      return '<div class="macos-perm-banner is-danger"><div class="macos-perm-banner-copy">'
        + '<strong>当前 tmux 服务端已脱离活动 macOS GUI 会话（Aqua）</strong>'
        + '<p>运行中的 tmux 滞留在已失效的登录会话中（<code>' + esc(data.guiSession.detail || 'non-Aqua') + '</code>），会导致终端内无法读取系统钥匙串且 Go TLS 证书校验失败（如 agy 反复要求登录、OSStatus -26276）。点击右侧按钮保存快照并重启 tmux，即可由当前 Aqua 会话的 LaunchAgent 重新接管。</p>'
        + '</div>'
        + '<div class="macos-perm-banner-actions"><button type="button" class="ms-btn primary" data-mp-restart-tmux="1">保存快照并重启 tmux</button></div>'
        + '</div>';
    }
    var attr = data.attribution || {};
    var fdaEntry = data.permissions && data.permissions['full-disk-access'];
    var fdaStatus = fdaEntry ? fdaEntry.status : data.tmuxFda;
    if (attr.state === 'unified' && fdaStatus === 'granted') {
      return '';
    }
    if (attr.state === 'restart_required') {
      return '<div class="macos-perm-banner"><div class="macos-perm-banner-copy">'
        + '<strong>新版签名 tmux 助手已就绪，需重启 tmux 生效</strong>'
        + '<p>当前 tmux（PID ' + esc(attr.livePid || '') + '）仍使用旧身份，保存快照并重启后即可接管。</p>'
        + '</div>'
        + '<div class="macos-perm-banner-actions"><button type="button" class="ms-btn primary" data-mp-restart-tmux="1">保存快照并重启 tmux</button></div>'
        + '</div>';
    }
    if (attr.state === 'unified' && (fdaStatus === 'denied' || data.tmuxFda === 'denied')) {
      return '<div class="macos-perm-banner"><div class="macos-perm-banner-copy">'
        + '<strong>尚未授予完全磁盘访问权限</strong>'
        + '<p>签名身份已统一（<code>' + esc(attr.live?.identifier || 'com.anymux.app') + '</code>），在系统设置勾选 Anymux 即可生效。</p>'
        + '</div>'
        + '<div class="macos-perm-banner-actions"><button type="button" class="ms-btn primary" data-mp-open="full-disk-access">打开完全磁盘访问权限</button></div>'
        + '</div>';
    }
    return '<div class="macos-perm-banner"><div class="macos-perm-banner-copy">'
      + '<strong>将 Anymux 加入完全磁盘访问权限</strong>'
      + '<p>授权后终端内 Agent 继承宿主权限，不再反复弹出系统确认框。</p>'
      + '</div></div>';
  }

  function renderPanel(data) {
    if (!data) {
      return '<div class="intro"><h2>系统权限</h2><p>正在检测本机 macOS 隐私权限状态…</p></div>';
    }
    var attrInfo = attributionSummary(data.attribution);
    var guiInfo = guiSessionSummary(data.guiSession);
    var permissions = data.permissions || {};
    var rows = PERMISSION_ROWS.map(function (row) {
      var item = permissions[row.id] || (row.showFdaBadge ? { status: data.tmuxFda || 'unknown', detail: '' } : { status: 'unknown', detail: '' });
      var badge = badgeForPermission(item, row.id);
      var extraBtns = '';
      if (row.showReveal && data.appPath) {
        extraBtns += '<button type="button" class="ms-btn" data-mp-reveal="app">在 Finder 中显示 Anymux</button>';
      }
      if (row.showReveal && data.tmuxInstalledPath && data.attribution?.state !== 'unified') {
        extraBtns += '<button type="button" class="ms-btn" data-mp-reveal="tmux">显示 tmux 位置</button>';
      }
      if (row.requestable && item.status !== 'granted' && item.status !== 'covered' && item.status !== 'rejected') {
        extraBtns += '<button type="button" class="ms-btn primary" data-mp-request="' + esc(row.id) + '">请求授权</button>';
      }
      var openBtnClass = (row.id === 'automation' && item.status === 'rejected') ? 'ms-btn primary' : 'ms-btn';
      var statusLine = item.detail
        ? '<p class="macos-perm-row-status' + statusToneClass(item.status) + '">' + esc(item.detail) + '</p>'
        : '';
      return '<div class="macos-perm-row">'
        + '<div class="macos-perm-row-main">'
        + '<div class="macos-perm-row-title"><span>' + esc(row.title) + '</span>' + badge + '</div>'
        + '<p class="macos-perm-row-desc">' + esc(row.desc) + '</p>'
        + statusLine
        + '</div>'
        + '<div class="macos-perm-row-actions">'
        + extraBtns
        + '<button type="button" class="' + openBtnClass + '" data-mp-open="' + esc(row.id) + '">' + esc(row.primaryLabel) + '</button>'
        + '</div></div>';
    }).join('');

    var panelBadge = (data.tmuxFda === 'granted' && data.panelFda === 'denied')
      ? '<span class="ms-badge muted">独立进程未授权</span>'
      : badgeForFda(data.panelFda);

    return '<div class="intro"><h2>系统权限</h2></div>'
      + '<div class="macos-perm-section">'
      + renderBanner(data)
      + '<div class="macos-perm-summary">'
      + '<div class="macos-perm-stat"><div class="macos-perm-stat-head"><span>终端 / tmux 磁盘权限</span>' + badgeForFda(data.tmuxFda) + '</div>'
      + '<div class="macos-perm-stat-detail">' + esc(data.attribution?.live?.realPath || data.tmuxInstalledPath || 'tmux') + '</div></div>'
      + '<div class="macos-perm-stat"><div class="macos-perm-stat-head"><span>面板进程磁盘权限</span>' + panelBadge + '</div>'
      + '<div class="macos-perm-stat-detail">' + esc(data.panelProcessPath || data.appPath || 'Node 面板进程') + '</div></div>'
      + '<div class="macos-perm-stat"><div class="macos-perm-stat-head"><span>TCC 签名归因</span><span class="' + attrInfo.tone + '">' + esc(attrInfo.label) + '</span></div>'
      + '<div class="macos-perm-stat-detail">' + esc(attrInfo.detail || '—') + '</div></div>'
      + '<div class="macos-perm-stat"><div class="macos-perm-stat-head"><span>GUI 会话命名空间</span><span class="' + guiInfo.tone + '">' + esc(guiInfo.label) + '</span></div>'
      + '<div class="macos-perm-stat-detail">' + esc(guiInfo.detail || '—') + '</div></div>'
      + '</div>'
      + '<div class="section-head"><div class="macos-perm-head-title"><h3>macOS 隐私授权项</h3>' + summarizePermissions(permissions) + '</div>'
      + '<div class="macos-perm-head-actions">'
      + (data.attribution && data.attribution.livePid ? '<button type="button" class="ms-btn" data-mp-restart-tmux="1">保存并重启 tmux</button>' : '')
      + '<button type="button" class="ms-btn" data-mp-refresh="1">重新检测</button></div></div>'
      + '<div class="macos-perm-list">' + rows + '</div>'
      + '</div>';
  }

  function ensureNudgeStack() {
    if (!global.document || !global.document.body) return null;
    var stack = global.document.getElementById('macos-perm-nudge-stack');
    if (!stack) {
      stack = global.document.createElement('div');
      stack.id = 'macos-perm-nudge-stack';
      stack.className = 'macos-perm-nudge-stack';
      global.document.body.appendChild(stack);
    }
    return stack;
  }

  function removeNudge(id) {
    var existing = global.document && global.document.getElementById(id || 'macos-perm-nudge');
    if (existing) existing.remove();
    var stack = global.document && global.document.getElementById('macos-perm-nudge-stack');
    if (stack && stack.children.length === 0) stack.remove();
  }

  function navigateToPermissionsSettings() {
    if (global.ServersPage) global.ServersPage.settingsSection = 'macos-permissions';
    if (global.Router && typeof global.Router.go === 'function') {
      global.Router.go({ name: 'settings', params: {} });
    } else {
      global.location.hash = '#settings';
    }
  }

  function syncSessionDetachedNudge(data) {
    if (!global.document || !data || !data.supported || sessionNudgeDismissedInSession) {
      removeNudge('macos-session-nudge');
      return;
    }
    if (!data.guiSession || data.guiSession.state !== 'detached') {
      removeNudge('macos-session-nudge');
      return;
    }
    if (global.document.getElementById('macos-session-nudge')) return;

    var card = global.document.createElement('aside');
    card.id = 'macos-session-nudge';
    card.className = 'macos-perm-nudge';
    card.setAttribute('role', 'status');
    card.innerHTML = '<div class="macos-perm-nudge-head">'
      + '<strong>tmux 会话已脱离当前 macOS 图形会话</strong>'
      + '<button type="button" class="macos-perm-nudge-close" data-mp-session-nudge="close" aria-label="关闭">×</button>'
      + '</div>'
      + '<p>终端内的 Keychain 读取与原生 TLS 校验会因此失败（如 CLI 反复要求登录）。保存快照并重启 tmux 服务即可恢复。</p>'
      + '<div class="macos-perm-nudge-actions">'
      + '<button type="button" class="ms-btn primary" data-mp-session-nudge="open">查看恢复指引</button>'
      + '</div>';

    card.addEventListener('click', function (event) {
      var btn = event.target.closest('[data-mp-session-nudge]');
      if (!btn) return;
      var action = btn.dataset.mpSessionNudge;
      if (action === 'close') {
        sessionNudgeDismissedInSession = true;
        removeNudge('macos-session-nudge');
      } else if (action === 'open') {
        sessionNudgeDismissedInSession = true;
        removeNudge('macos-session-nudge');
        navigateToPermissionsSettings();
      }
    });

    var stack = ensureNudgeStack();
    if (stack) stack.appendChild(card);
  }

  function syncNudgeBanner(data) {
    syncSessionDetachedNudge(data);
    if (!global.document || !data || !data.supported || nudgeDismissedInSession) {
      removeNudge('macos-perm-nudge');
      return;
    }
    var prompt = data.tccPrompt;
    if (!prompt || !prompt.nudgePending) {
      removeNudge('macos-perm-nudge');
      return;
    }
    if (global.document.getElementById('macos-perm-nudge')) return;

    var card = global.document.createElement('aside');
    card.id = 'macos-perm-nudge';
    card.className = 'macos-perm-nudge';
    card.setAttribute('role', 'status');
    card.innerHTML = '<div class="macos-perm-nudge-head">'
      + '<strong>macOS 刚刚弹出了 ' + esc(prompt.promptCount) + ' 次系统权限确认框</strong>'
      + '<button type="button" class="macos-perm-nudge-close" data-mp-nudge="close" aria-label="关闭">×</button>'
      + '</div>'
      + '<p>为 Anymux 开启「完全磁盘访问权限」可让终端内的 Agent 一次授权、不再反复弹窗。</p>'
      + '<div class="macos-perm-nudge-actions">'
      + '<button type="button" class="ms-btn primary" data-mp-nudge="open">前往授权</button>'
      + '<button type="button" class="ms-btn" data-mp-nudge="dismiss">不再提示</button>'
      + '</div>';

    card.addEventListener('click', function (event) {
      var btn = event.target.closest('[data-mp-nudge]');
      if (!btn) return;
      var action = btn.dataset.mpNudge;
      if (action === 'close') {
        nudgeDismissedInSession = true;
        removeNudge('macos-perm-nudge');
        global.Api.post('/api/macos-permissions/acknowledge-nudge', {}).catch(function () {});
      } else if (action === 'dismiss') {
        nudgeDismissedInSession = true;
        removeNudge('macos-perm-nudge');
        global.Api.post('/api/macos-permissions/dismiss-nudge', {}).catch(function () {});
      } else if (action === 'open') {
        nudgeDismissedInSession = true;
        removeNudge('macos-perm-nudge');
        global.Api.post('/api/macos-permissions/acknowledge-nudge', {}).catch(function () {});
        navigateToPermissionsSettings();
      }
    });

    var stack = ensureNudgeStack();
    if (stack) stack.appendChild(card);
  }

  async function mount(view) {
    if (!view) return;
    var host = view.querySelector('#macos-permissions-root');
    if (!host) return;

    var renderCurrent = async function (force) {
      var data = await fetchStatus(force);
      if (!host.isConnected) return;
      host.innerHTML = renderPanel(data);
    };

    if (!host.dataset.mpBound) {
      host.dataset.mpBound = '1';
      host.addEventListener('click', function (event) {
        var requestBtn = event.target.closest('[data-mp-request]');
        if (requestBtn) {
          var reqId = requestBtn.dataset.mpRequest;
          var origLabel = requestBtn.textContent;
          requestBtn.disabled = true;
          requestBtn.textContent = '请求中…';
          global.Api.post('/api/macos-permissions/request', { id: reqId })
            .then(function (res) {
              if (reqId === 'automation') {
                toast('已触发系统自动化确认弹窗（目标：访达），点击「允许」后 Anymux 将出现在系统设置 → 自动化列表中');
              } else if (reqId === 'local-network') {
                toast('已向系统触发本地网络登记，请在系统弹窗中允许或打开系统设置确认');
              } else if (reqId === 'accessibility') {
                toast('已请求辅助功能授权，请在系统弹窗或系统设置中勾选 Anymux');
              } else if (reqId === 'screen') {
                toast(res && res.fallbackOpenSettings
                  ? '已打开屏幕录制系统设置，请在列表中勾选 Anymux'
                  : '已触发屏幕录制授权请求，请在系统弹窗或系统设置中确认');
              } else {
                toast('已发起授权请求');
              }
              setTimeout(function () {
                if (host.isConnected) renderCurrent(true);
              }, 2500);
              setTimeout(function () {
                if (host.isConnected) renderCurrent(true);
              }, 6000);
            })
            .catch(function (err) {
              toast((err && err.message) || '请求授权失败');
            })
            .finally(function () {
              if (requestBtn.isConnected) {
                requestBtn.disabled = false;
                requestBtn.textContent = origLabel;
              }
            });
          return;
        }
        var openBtn = event.target.closest('[data-mp-open]');
        if (openBtn) {
          global.Api.post('/api/macos-permissions/open-settings', { id: openBtn.dataset.mpOpen })
            .then(function () {
              if (global.AppShell && global.AppShell.toast) global.AppShell.toast('已打开 macOS 系统设置，授权后切回会自动刷新');
            })
            .catch(function (err) {
              if (global.AppShell && global.AppShell.toast) global.AppShell.toast(err.message || '打开系统设置失败');
            });
          return;
        }
        var revealBtn = event.target.closest('[data-mp-reveal]');
        if (revealBtn) {
          global.Api.post('/api/macos-permissions/reveal', { target: revealBtn.dataset.mpReveal })
            .catch(function (err) {
              if (global.AppShell && global.AppShell.toast) global.AppShell.toast(err.message || '定位文件失败');
            });
          return;
        }
        var restartBtn = event.target.closest('[data-mp-restart-tmux]');
        if (restartBtn) {
          restartTmux(restartBtn, renderCurrent);
          return;
        }
        var refreshBtn = event.target.closest('[data-mp-refresh]');
        if (refreshBtn) {
          refreshBtn.disabled = true;
          refreshBtn.textContent = '检测中…';
          renderCurrent(true).finally(function () {
            if (refreshBtn.isConnected) {
              refreshBtn.disabled = false;
              refreshBtn.textContent = '重新检测';
            }
          });
        }
      });
    }

    if (cachedStatus) host.innerHTML = renderPanel(cachedStatus);
    await renderCurrent(true);
  }

  if (global.PanelSlots) {
    global.PanelSlots.settingsSections.register({
      id: 'macos-permissions',
      label: '系统权限',
      order: 35,
      available: function () { return Boolean(cachedStatus && cachedStatus.supported); },
      render: function () { return '<div id="macos-permissions-root"></div>'; },
      mount: mount,
    });
  }

  if (global.window && !focusBound) {
    focusBound = true;
    global.window.addEventListener('focus', function () {
      fetchStatus(true).then(function (data) {
        var host = global.document && global.document.querySelector('#macos-permissions-root');
        if (host && host.isConnected && data) host.innerHTML = renderPanel(data);
      });
    });
    setTimeout(function () { fetchStatus(true); }, 1200);
  }
})(typeof window !== 'undefined' ? window : globalThis);
