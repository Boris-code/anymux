// What the project manages on this machine, as two panels of the management
// centre (PanelSlots.managementPanels, plugins/ui/client/js/management-page.js):
// the tmux runtime with where its configuration is set, and the Agent Skills
// with the presentation-page skill. Both read /api/managed-resources.

(function (global) {
  'use strict';
  if (!global.PanelSlots) return;

  const esc = (text) => global.AppShell.escape(text);
  const api = '/api/managed-resources';
  const button = (label, action, extra = '', variant = '') => '<button type="button" class="ms-btn'
    + (variant ? ' ' + variant : '') + '" data-managed="' + action + '"'
    + (extra ? ' ' + extra : '') + '>' + esc(label) + '</button>';
  const badge = (label, tone) => '<span class="ms-badge ' + tone + '">' + esc(label) + '</span>';
  const statusNames = { running: '构建中', completed: '构建完成', failed: '构建失败', interrupted: '结果待核对' };
  const skillStates = {
    managed: '已安装',
    outdated: '可更新',
    conflict: '路径冲突',
    not_installed: '未安装',
  };
  const statusTone = (status) => {
    if (status === 'managed' || status === 'installed') return 'green';
    if (status === 'outdated' || status === 'partial') return 'yellow';
    if (status === 'conflict' || status === 'error') return 'red';
    return 'muted';
  };
  const skillActionLabel = (status) => (status === 'managed' ? '移除' : (status === 'outdated' ? '更新' : '安装'));
  const skillActionName = (status) => (status === 'managed' ? 'skill-uninstall' : 'skill-install');
  const skillActionVariant = (status) => (status === 'managed' ? 'danger' : '');
  const skillRows = (skills) => skills.map((skill) => '<div class="managed-skill"><div>'
    + '<div class="managed-skill-head"><strong>' + esc(agentName(skill.target)) + ' · ' + esc(skill.name) + '</strong>'
    + badge(skillStates[skill.status] || skill.status, statusTone(skill.status)) + '</div>'
    + '<small class="mono">' + esc(skill.path) + '</small></div>'
    + button(
      skillActionLabel(skill.status),
      skillActionName(skill.status),
      'data-name="' + esc(skill.name) + '" data-target="' + esc(skill.target) + '"' + (skill.status === 'conflict' ? ' disabled' : ''),
      skillActionVariant(skill.status),
    ) + '</div>').join('');

  function buildHtml(build) {
    return build ? '<p>' + esc(statusNames[build.status] || build.status) + (build.exitCode != null ? ' · exit ' + build.exitCode : '')
      + '</p><pre>' + esc(build.output || build.message || '') + '</pre>' : '';
  }

  // Both panels mount together: one request serves them (read-only, shared).
  // A write drops it, so what is shown after an action is read after it.
  let reading = null;
  function read() {
    if (!reading) {
      const request = global.Api.get(api).finally(() => { if (reading === request) reading = null; });
      reading = request;
    }
    return reading;
  }

  /** Reads the resources into `host`, or shows why not with a retry; null when it could not. */
  async function load(host, again) {
    host.innerHTML = '<p role="status">正在读取管理状态…</p>';
    try {
      const resources = await read();
      return host.isConnected ? resources : null;
    } catch (error) {
      if (host.isConnected) host.innerHTML = '<p role="alert">' + esc(error.message) + '</p>' + button('重试', 'refresh');
      host.onclick = (event) => {
        if (event.target.closest('[data-managed="refresh"]')) again();
      };
      return null;
    }
  }

  async function confirmDestructive(options) {
    if (typeof global.showConfirm === 'function') return Boolean(await global.showConfirm(options));
    if (global.Blocks && global.Blocks.ui && typeof global.Blocks.ui.confirmAction === 'function') {
      return Boolean(await global.Blocks.ui.confirmAction({
        title: options.title,
        message: options.message,
        confirmLabel: options.confirmText,
        danger: options.danger,
      }));
    }
    return true;
  }

  function confirmationForAction(action, target) {
    if (action === 'rollback') {
      return {
        title: '回退 tmux 运行时',
        message: '确定将项目 tmux 运行时回退到上一版本？',
        confirmText: '回退',
        danger: true,
      };
    }
    if (action === 'docs-uninstall' && target.dataset.target === 'all') {
      return {
        title: '从全部 Agent 移除',
        message: '将从全部已托管 Agent 移除 agent-docs 技能与全局指令规则。',
        confirmText: '全部移除',
        danger: true,
      };
    }
    if (action === 'skill-uninstall' && target.dataset.target === 'all') {
      return {
        title: '从全部 Agent 移除',
        message: '将从全部已托管 Agent 移除 ' + (target.dataset.name || '技能') + '。',
        confirmText: '全部移除',
        danger: true,
      };
    }
    if (action === 'hooks-uninstall' && target.dataset.hookTarget === 'all') {
      return {
        title: '移除全部 Agent 状态 Hook',
        message: '将从全部已检测 Agent 移除 Anymux 状态 Hook。',
        confirmText: '全部移除',
        danger: true,
      };
    }
    return null;
  }

  /** Runs an action button's request, then shows the panel again; a failure is reported on the page. */
  function actions(host, page, remount, run) {
    host.onclick = async (event) => {
      const target = event.target.closest('[data-managed]');
      if (!target || target.disabled) return;
      const action = target.dataset.managed;
      target.disabled = true;
      try {
        if (action === 'refresh') { await remount(); return; }
        const confirmOpts = confirmationForAction(action, target);
        if (confirmOpts && !await confirmDestructive(confirmOpts)) return;
        reading = null;
        await run(action, target);
        reading = null;
        global.AppShell.toast(action === 'build' ? '构建已启动，可在此查看结果' : '操作完成');
        await remount();
      } catch (error) {
        // A filesystem error may interrupt a bulk operation after one install.
        reading = null;
        await remount();
        page.feedback(error.message);
        global.AppShell.toast(error.message);
      } finally { target.disabled = false; }
    };
  }

  async function mountTmux(host, page) {
    const remount = () => mountTmux(host, page);
    const resources = await load(host, remount);
    if (!resources) return;
    const runtime = resources.runtime;
    const sessionsRoute = global.Router ? global.Router.serialize({ name: 'server', params: { serverId: 'local', section: 'sessions' } }) : '';
    host.innerHTML = '<div class="section"><div class="section-head"><h3>tmux 运行时</h3>' + button('刷新状态', 'refresh') + '</div>'
      + '<div class="ms-card managed-card">'
      + '<div class="managed-skill-head"><strong>' + esc(runtime.version || '尚未安装项目 tmux') + '</strong>'
      + badge(runtime.available ? '就绪' : '未安装', runtime.available ? 'green' : 'yellow') + '</div>'
      + '<p class="mono">' + esc(runtime.path) + '</p><p>' + (runtime.packaged
        ? '随桌面客户端内置，更新客户端即可升级，不影响系统 tmux。'
        : '由固定源码构建并保留回退版本；更新不重启运行中的会话。') + '</p>'
      + '<div class="managed-actions">' + (runtime.buildSupported === false ? '' : button(runtime.available ? '重新构建 / 更新' : '构建并安装', 'build', runtime.build?.status === 'running' ? 'disabled' : ''))
      + (runtime.rollbackSupported === false ? '' : button('回退上一版本', 'rollback', runtime.build?.status === 'running' ? 'disabled' : '', 'danger')) + '</div>'
      + '<div id="managed-build" aria-live="polite">' + buildHtml(runtime.build) + '</div></div></div>'
      + '<div class="section"><div class="section-head"><h3>tmux 配置</h3></div>'
      + '<div class="ms-card managed-card"><p>会话保护、快照恢复与 tmux 基础设置在各服务器的「会话」页面管理。</p>'
      + (sessionsRoute ? '<button type="button" class="ms-btn" data-route="' + esc(sessionsRoute) + '">打开本机会话页面</button>' : '') + '</div></div>';

    actions(host, page, remount, (action) => global.Api.post(api + '/tmux/' + action));

    if (runtime.build?.status === 'running') {
      const buildNode = host.querySelector('#managed-build');
      const poll = async () => {
        if (!buildNode.isConnected) return;
        try {
          const latest = await global.Api.get(api);
          if (!buildNode.isConnected) return;
          buildNode.innerHTML = buildHtml(latest.runtime.build);
          if (latest.runtime.build?.status === 'running') global.setTimeout(poll, 2000);
          else {
            const buildBtn = host.querySelector('[data-managed="build"]');
            const rbBtn = host.querySelector('[data-managed="rollback"]');
            if (buildBtn) buildBtn.disabled = false;
            if (rbBtn) rbBtn.disabled = false;
          }
        } catch (error) { buildNode.textContent = error.message; }
      };
      global.setTimeout(poll, 2000);
    }
  }

  const AGENT_NAMES = {
    universal: 'Universal (~/.agents)',
    codex: 'Codex',
    claude: 'Claude',
    qoder: 'Qoder',
    dsh: 'DeepSeek Harness',
    gemini: 'Gemini CLI',
  };
  const agentName = (target) => AGENT_NAMES[target] || target;
  const ruleStates = { managed: '已安装', outdated: '可更新', conflict: '标记异常', not_installed: '未安装' };

  /**
   * The agent-docs skill (across 6 targets) and its marked global instructions
   * rule (across 4 supported instruction files: Codex, Claude, Qoder, DSH).
   */
  function docsSection(resources) {
    const skills = resources.skills.filter((skill) => skill.name === 'agent-docs');
    const rules = resources.instructions || [];
    if (!skills.length && !rules.length) return '';
    const ruleByTarget = Object.fromEntries(rules.map((r) => [r.target, r]));
    const skillOnlyTargets = skills.map((s) => s.target).filter((t) => !ruleByTarget[t]);

    const pairedInstalled = (target) => {
      const sk = skills.find((s) => s.target === target);
      const rl = ruleByTarget[target];
      return Boolean(sk?.status === 'managed' && rl?.status === 'managed');
    };
    const pairedBlocked = (target) => {
      const sk = skills.find((s) => s.target === target);
      const rl = ruleByTarget[target];
      return sk?.status === 'conflict' || rl?.status === 'conflict';
    };

    const allSkillsManaged = skills.length > 0 && skills.every((s) => s.status === 'managed');
    const allRulesManaged = rules.length === 0 || rules.every((r) => r.status === 'managed');
    const allInstalled = allSkillsManaged && allRulesManaged;
    const anyBlocked = skills.some((s) => s.status === 'conflict') || rules.some((r) => r.status === 'conflict');

    const pairedRows = rules.map((rule) => {
      const skill = skills.find((s) => s.target === rule.target) || { status: 'not_installed', path: '' };
      const done = pairedInstalled(rule.target);
      const needsUpdate = !done && (skill.status === 'outdated' || rule.status === 'outdated' || skill.status === 'managed' || rule.status !== 'not_installed');
      const label = done ? '移除' : (needsUpdate ? '更新' : '安装');
      return '<div class="managed-skill"><div>'
        + '<div class="managed-skill-head"><strong>' + esc(agentName(rule.target)) + '</strong>'
        + badge('Skill ' + (skillStates[skill.status] || skill.status), statusTone(skill.status))
        + badge('规则 ' + (ruleStates[rule.status] || rule.status), statusTone(rule.status)) + '</div>'
        + '<small class="mono">' + esc(skill.path) + '</small>'
        + '<small class="mono">' + esc(rule.path) + '</small></div>'
        + button(label, done ? 'docs-uninstall' : 'docs-install', 'data-name="agent-docs" data-target="' + esc(rule.target) + '"' + (pairedBlocked(rule.target) ? ' disabled' : ''), done ? 'danger' : '') + '</div>';
    }).join('');

    const extraRows = skillOnlyTargets.map((target) => {
      const skill = skills.find((s) => s.target === target);
      if (!skill) return '';
      return '<div class="managed-skill"><div>'
        + '<div class="managed-skill-head"><strong>' + esc(agentName(target)) + '</strong>'
        + badge(skillStates[skill.status] || skill.status, statusTone(skill.status)) + '</div>'
        + '<small class="mono">' + esc(skill.path) + '</small></div>'
        + button(skillActionLabel(skill.status), skillActionName(skill.status), 'data-name="agent-docs" data-target="' + esc(target) + '"' + (skill.status === 'conflict' ? ' disabled' : ''), skillActionVariant(skill.status)) + '</div>';
    }).join('');

    return '<div class="section"><div class="section-head"><h3>Agent 文档分窗与主题适配</h3></div><div class="ms-card managed-card">'
      + '<p>管理右侧分窗文档、HTML 主题适配与全局常驻规则（写入前自动备份，新会话生效）。</p>'
      + (resources.cli ? '<p class="managed-skill-meta">命令：<span class="mono">' + esc(resources.cli) + '</span></p>' : '')
      + '<div class="managed-actions">' + button(
        allInstalled ? '从全部 Agent 移除' : '为全部 Agent 安装 / 更新',
        allInstalled ? 'docs-uninstall' : 'docs-install',
        'data-name="agent-docs" data-target="all"' + (anyBlocked ? ' disabled' : ''),
        allInstalled ? 'danger' : '',
      ) + '</div>'
      + pairedRows + extraRows + '</div></div>';
  }

  function anymuxSkillsSection(resources) {
    const anymuxSkills = resources.skills.filter((skill) => skill.name === 'anymux');
    if (!anymuxSkills.length) return '';
    const allInstalled = anymuxSkills.every((skill) => skill.status === 'managed');
    const anyBlocked = anymuxSkills.some((skill) => skill.status === 'conflict');
    const needsUpdate = !allInstalled && anymuxSkills.some((skill) => skill.status === 'outdated');
    const bulkLabel = allInstalled ? '从全部 Agent 移除' : (needsUpdate ? '为全部 Agent 更新' : '为全部 Agent 安装');
    return '<div class="section"><div class="section-head"><h3>AnyMux 技能</h3></div><div class="ms-card managed-card">'
      + '<p>覆盖 Anymux CLI、tmux 工作区、多 Agent 编排与 Worktree；不覆盖已有同名目录。</p>'
      + '<div class="managed-actions">' + button(
        bulkLabel,
        allInstalled ? 'skill-uninstall' : 'skill-install',
        'data-name="anymux" data-target="all"' + (anyBlocked ? ' disabled' : ''),
        allInstalled ? 'danger' : '',
      ) + '</div>'
      + skillRows(anymuxSkills)
      + '</div></div>';
  }

  function hooksSection(resources) {
    const info = resources.agentHooks;
    if (!info || !Array.isArray(info.agents)) return '';
    const hookStateText = {
      installed: '已安装',
      outdated: '待升级',
      partial: '部分缺失',
      not_installed: '未安装',
      disabled: '已禁用',
      error: '配置异常',
    };
    const detected = info.agents.filter((a) => a.cliFound);
    const allInstalled = detected.length > 0 && detected.every((a) => a.state === 'installed');
    const anyPresent = info.agents.some((a) => a.state === 'installed' || a.state === 'outdated' || a.state === 'partial');
    const rows = info.agents.map((a) => {
      const cliLabel = a.cliFound
        ? 'CLI 就绪' + (a.cliPath ? ' · ' + a.cliPath : '')
        : '未检测到 CLI';
      const stateLabel = (hookStateText[a.state] || a.state)
        + (a.totalEvents ? ' ' + String(a.installedEvents ?? 0) + '/' + String(a.totalEvents) : '');
      const actionLabel = a.state === 'installed' ? '移除' : (a.state === 'outdated' || a.state === 'partial' ? '更新' : '安装');
      const actionVerb = a.state === 'installed' ? 'hooks-uninstall' : 'hooks-install';
      return '<div class="managed-skill"><div>'
        + '<div class="managed-skill-head"><strong>' + esc(a.label || a.agent) + '</strong>'
        + badge(stateLabel, statusTone(a.state)) + '</div>'
        + '<small class="mono">' + esc(a.configPath) + '</small>'
        + '<small class="managed-skill-meta">' + esc(cliLabel) + (a.detail ? ' · ' + esc(a.detail) : '') + '</small></div>'
        + button(actionLabel, actionVerb, 'data-hook-target="' + esc(a.agent) + '"', a.state === 'installed' ? 'danger' : '') + '</div>';
    }).join('');

    return '<div class="section"><div class="section-head"><h3>Agent 状态 Hook（自动托管）</h3></div><div class="ms-card managed-card">'
      + '<p>同步已检测 Agent 的运行、等待确认、完成与失败状态到侧边栏。</p>'
      + '<p class="managed-skill-meta">路由脚本：<span class="mono">' + esc(info.scriptPath || '') + '</span></p>'
      + '<label class="managed-toggle"><input type="checkbox" data-managed="hooks-auto" ' + (info.autoInstall !== false ? 'checked' : '') + '>'
      + '<span>启动时自动维护已检测 Agent 的状态 Hook</span></label>'
      + '<div class="managed-actions">'
      + button(allInstalled ? '重新同步全部' : '一键同步/安装', 'hooks-install', 'data-hook-target="all"')
      + (anyPresent ? button('全部移除', 'hooks-uninstall', 'data-hook-target="all"', 'danger') : '')
      + '</div>'
      + rows + '</div></div>';
  }

  async function runDocs(action, target) {
    const verb = action === 'docs-install' ? 'install' : 'uninstall';
    await global.Api.post(api + '/skills/agent-docs/' + target + '/' + verb);
    await global.Api.post(api + '/instructions/' + target + '/' + verb);
  }

  async function mountSkills(host, page) {
    const remount = () => mountSkills(host, page);
    const resources = await load(host, remount);
    if (!resources) return;
    host.innerHTML = hooksSection(resources)
      + docsSection(resources)
      + anymuxSkillsSection(resources);

    host.onchange = async (event) => {
      const box = event.target.closest('input[data-managed="hooks-auto"]');
      if (!box) return;
      box.disabled = true;
      try {
        reading = null;
        await global.Api.post(api + '/hooks/settings', { autoInstall: Boolean(box.checked) });
        reading = null;
        global.AppShell.toast(box.checked ? '已开启自动托管并同步 Hook' : '已关闭自动托管并清理 Anymux Hook');
        await remount();
      } catch (error) {
        reading = null;
        await remount();
        page.feedback(error.message);
        global.AppShell.toast(error.message);
      } finally { box.disabled = false; }
    };

    actions(host, page, remount, (action, target) => {
      if (action === 'hooks-install' || action === 'hooks-uninstall') {
        const hookTarget = target.dataset.hookTarget || 'all';
        return global.Api.post(api + '/hooks/' + hookTarget + '/' + (action === 'hooks-install' ? 'install' : 'uninstall'));
      }
      if (action.startsWith('docs-')) return runDocs(action, target.dataset.target);
      return global.Api.post(api + '/skills/' + target.dataset.name + '/' + target.dataset.target + '/' + action.slice(6));
    });
  }

  global.PanelSlots.managementPanels.register({ id: 'tmux', order: 10, mount: mountTmux });
  global.PanelSlots.managementPanels.register({ id: 'skills', order: 30, mount: mountSkills });
})(typeof window !== 'undefined' ? window : globalThis);
