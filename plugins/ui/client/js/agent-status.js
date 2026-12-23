(function (global) {
  'use strict';

  var STATUS_PRIORITY = {
    permission: 7,
    failed: 6,
    working: 5,
    monitoring: 4,
    unconfirmed: 3,
    interrupted: 2,
    done: 1,
    idle: 0,
  };

  var SHELL_COMMANDS = new Set([
    'zsh', 'bash', 'sh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'nu', 'nushell', 'pwsh', 'powershell', 'cmd', 'login',
  ]);

  var AGENT_ALIASES = {
    claude: 'claude',
    'claude-code': 'claude',
    claudecode: 'claude',
    'claude-agent-teams': 'claude-agent-teams',
    openclaude: 'openclaude',
    codex: 'codex',
    'codex-cli': 'codex',
    'openai-codex': 'codex',
    grok: 'grok',
    copilot: 'copilot',
    'gh-copilot': 'copilot',
    'github-copilot': 'copilot',
    opencode: 'opencode',
    'open-code': 'opencode',
    opencode2: 'opencode2',
    mimo: 'mimo-code',
    'mimo-code': 'mimo-code',
    ante: 'ante',
    trae: 'trae',
    traecli: 'trae',
    'trae-cli': 'trae',
    muse: 'muse',
    dsh: 'dsh',
    'dsh-tui': 'dsh',
    dst: 'dsh',
    dsb: 'dsh',
    deepseek: 'dsh',
    'deepseek-harness': 'dsh',
    qoder: 'qoder',
    qodercli: 'qoder',
    'qoder-cn': 'qoder-cn',
    qoderclicn: 'qoder-cn',
    qodercn: 'qoder-cn',
    zcode: 'zcode',
    'zcode-cli': 'zcode',
    pi: 'pi',
    omp: 'omp',
    'oh-my-pi': 'omp',
    'prime-agent': 'prime-agent',
    gemini: 'gemini',
    'gemini-cli': 'gemini',
    antigravity: 'antigravity',
    agy: 'antigravity',
    'antigravity-cli': 'antigravity',
    aider: 'aider',
    goose: 'goose',
    amp: 'amp',
    kilo: 'kilo',
    kilocode: 'kilo',
    kiro: 'kiro',
    'kiro-cli': 'kiro',
    crush: 'crush',
    charm: 'crush',
    aug: 'aug',
    auggie: 'aug',
    autohand: 'autohand',
    'autohand-code': 'autohand',
    cline: 'cline',
    codebuff: 'codebuff',
    freebuff: 'freebuff',
    'command-code': 'command-code',
    continue: 'continue',
    cn: 'continue',
    'continue-cli': 'continue',
    cursor: 'cursor',
    'cursor-agent': 'cursor',
    droid: 'droid',
    factory: 'droid',
    'factory-droid': 'droid',
    kimi: 'kimi',
    'kimi-code': 'kimi',
    'kimi-cli': 'kimi',
    'mistral-vibe': 'mistral-vibe',
    vibe: 'mistral-vibe',
    qwen: 'qwen-code',
    'qwen-code': 'qwen-code',
    rovo: 'rovo',
    rovodev: 'rovo',
    'rovo-dev': 'rovo',
    hermes: 'hermes',
    devin: 'devin',
    openclaw: 'openclaw',
    codebuddy: 'codebuddy',
    cbc: 'codebuddy',
    jcode: 'jcode',
    roo: 'roo',
    roocode: 'roo',
    windsurf: 'windsurf',
  };

  var TOOL_MAP = {
    vim: 'editor', nvim: 'editor', vi: 'editor', nano: 'editor', hx: 'editor', helix: 'editor', emacs: 'editor', micro: 'editor',
    ssh: 'ssh', mosh: 'ssh', scp: 'ssh', sftp: 'ssh',
    python: 'python', python3: 'python', python2: 'python', ipython: 'python', uv: 'python', pytest: 'python', pip: 'python', pip3: 'python', poetry: 'python',
    node: 'node', bun: 'node', deno: 'node', tsx: 'node', 'ts-node': 'node', npm: 'node', pnpm: 'node', yarn: 'node', npx: 'node',
    git: 'git', lazygit: 'git', tig: 'git', gh: 'git', gitui: 'git',
    docker: 'container', kubectl: 'container', k9s: 'container', podman: 'container', helm: 'container', compose: 'container',
    htop: 'monitor', btop: 'monitor', top: 'monitor', btm: 'monitor', glances: 'monitor', nvitop: 'monitor',
    cargo: 'rust', rustc: 'rust', rustup: 'rust',
    go: 'go', dlv: 'go',
    make: 'build', cmake: 'build', just: 'build', ninja: 'build', bazel: 'build',
    curl: 'network', wget: 'network', http: 'network', xh: 'network', nc: 'network', socat: 'network',
    psql: 'db', mysql: 'db', sqlite3: 'db', 'redis-cli': 'db', mongosh: 'db',
  };

  var AGENT_LABELS = {
    claude: 'Claude',
    'claude-agent-teams': 'Claude Agent Teams',
    openclaude: 'OpenClaude',
    codex: 'Codex',
    grok: 'Grok',
    copilot: 'GitHub Copilot',
    opencode: 'OpenCode',
    opencode2: 'OpenCode 2',
    'mimo-code': 'MiMo Code',
    ante: 'Ante',
    trae: 'Trae',
    muse: 'Muse',
    dsh: 'DeepSeek Harness',
    qoder: 'Qoder CLI',
    'qoder-cn': 'Qoder CLI China',
    zcode: 'ZCode',
    pi: 'Pi',
    omp: 'OMP',
    'prime-agent': 'Prime Agent',
    gemini: 'Gemini',
    antigravity: 'Antigravity',
    aider: 'Aider',
    goose: 'Goose',
    amp: 'Amp',
    kilo: 'Kilocode',
    kiro: 'Kiro',
    crush: 'Charm',
    aug: 'Auggie',
    autohand: 'Autohand Code',
    cline: 'Cline',
    codebuff: 'Codebuff',
    freebuff: 'Freebuff',
    'command-code': 'Command Code',
    continue: 'Continue',
    cursor: 'Cursor',
    droid: 'Droid',
    kimi: 'Kimi',
    'mistral-vibe': 'Mistral Vibe',
    'qwen-code': 'Qwen Code',
    rovo: 'Rovo Dev',
    hermes: 'Hermes',
    devin: 'Devin',
    openclaw: 'OpenClaw',
    codebuddy: 'CodeBuddy',
    jcode: 'Jcode',
    roo: 'Roo Code',
    windsurf: 'Windsurf',
    editor: '编辑器',
    ssh: 'SSH 远程',
    python: 'Python',
    node: 'Node.js',
    git: 'Git',
    container: '容器',
    monitor: '监控',
    rust: 'Rust',
    go: 'Go',
    build: '构建',
    network: '网络',
    db: '数据库',
    shell: '终端',
  };

  var SPINNER_RE = /[\u2801-\u28FF◐◓◑◒◴◵◶◷]/u;
  var ATTENTION_RE = /[⏸⚠❓✋🔔🔐]/u;
  var DONE_RE = /[✓✔✅]/u;
  var FAILED_RE = /[✗✘❌⨯]/u;
  var INTERRUPTED_RE = /[⏹⊘]/u;
  var LEADING_DECORATION_RE = /^[\s\u2800-\u28FF⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒◴◵◶◷⣾⣽⣻⢿⡿⣟⣯⣷✳✶✻✽✦✧✺✹✸✷✵✴⏸⚠❓✋🔔🔐✓✔✅✗✘❌⨯⏹⊘·•›>\-|:]+/u;

  var _svgUid = 0;

  var TITLE_AGENT_PATTERNS = [
    { agent: 'claude-agent-teams', re: /\bclaude\s+agent\s+teams\b/i },
    { agent: 'openclaude', re: /\bopenclaude\b/i },
    { agent: 'claude', re: /\bclaude(?:\s+code)?\b/i },
    { agent: 'codex', re: /\bcodex\b/i },
    { agent: 'antigravity', re: /\b(?:antigravity|agy)\b/i },
    { agent: 'dsh', re: /\b(?:dsh(?:-tui)?|deepseek\s+harness)\b/i },
    { agent: 'qoder-cn', re: /\b(?:qoderclicn|qoder-cn)\b/i },
    { agent: 'qoder', re: /\bqoder(?:cli)?\b/i },
    { agent: 'gemini', re: /\bgemini(?:\s+cli)?\b/i },
    { agent: 'opencode2', re: /\bopencode2\b/i },
    { agent: 'opencode', re: /\bopencode\b/i },
    { agent: 'grok', re: /\bgrok\b/i },
    { agent: 'kimi', re: /\bkimi(?:\s+code)?\b/i },
    { agent: 'qwen-code', re: /\bqwen(?:-code|\s+code)?\b/i },
    { agent: 'trae', re: /\btrae(?:cli)?\b/i },
    { agent: 'cursor', re: /\bcursor(?:\s+agent)?\b/i },
    { agent: 'aider', re: /\baider\b/i },
    { agent: 'goose', re: /\bgoose\b/i },
    { agent: 'amp', re: /\bamp\b/i },
    { agent: 'kilo', re: /\bkilo(?:code)?\b/i },
    { agent: 'kiro', re: /\bkiro(?:-cli)?\b/i },
    { agent: 'droid', re: /\bdroid\b/i },
    { agent: 'copilot', re: /\bcopilot\b/i },
    { agent: 'cline', re: /\bcline\b/i },
    { agent: 'devin', re: /\bdevin\b/i },
    { agent: 'hermes', re: /\bhermes\b/i },
    { agent: 'openclaw', re: /\bopenclaw\b/i },
    { agent: 'codebuddy', re: /\bcodebuddy\b/i },
    { agent: 'zcode', re: /\bzcode\b/i },
    { agent: 'autohand', re: /\bautohand\b/i },
    { agent: 'codebuff', re: /\bcodebuff\b/i },
    { agent: 'freebuff', re: /\bfreebuff\b/i },
    { agent: 'crush', re: /\bcrush\b/i },
    { agent: 'aug', re: /\bauggie\b/i },
    { agent: 'rovo', re: /\brovo(?:\s+dev|dev)?\b/i },
    { agent: 'mimo-code', re: /\bmimo(?:-code|\s+code)\b/i },
    { agent: 'prime-agent', re: /\bprime-agent\b/i },
    { agent: 'jcode', re: /\bjcode\b/i },
  ];

  function escAttr(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function commandBasename(cmd) {
    if (!cmd) return '';
    var token = String(cmd).trim().split(/\s+/)[0] || '';
    var base = token.split(/[\\/]+/).filter(Boolean).pop() || '';
    return base.replace(/^-+/, '').replace(/\.exe$/i, '').toLowerCase();
  }

  function normalizeAgentType(name) {
    if (!name || typeof name !== 'string') return '';
    var clean = name.trim().toLowerCase().replace(/[_\s]+/g, '-');
    return AGENT_ALIASES[clean] || '';
  }

  function isAgentKind(kind) {
    return Boolean(kind && AGENT_ALIASES[kind]);
  }

  function isShellCommand(cmd) {
    var base = commandBasename(cmd);
    return Boolean(base && SHELL_COMMANDS.has(base));
  }

  function resolveKind(command, agentType) {
    var normAgent = normalizeAgentType(agentType);
    if (normAgent) return normAgent;
    var base = commandBasename(command);
    if (!base || SHELL_COMMANDS.has(base)) return 'shell';
    if (AGENT_ALIASES[base]) return AGENT_ALIASES[base];
    return TOOL_MAP[base] || base;
  }

  // Fallback SVG geometry table when AgentIconLibrary is absent or for dev tools
  var SVG_BODIES = {
    // Minimal fallbacks for core AI agents
    claude: '<path d="M12 2.5v4.2M12 17.3v4.2M4.9 4.9l3 3M16.1 16.1l3 3M2.5 12h4.2M17.3 12h4.2M4.9 19.1l3-3M16.1 7.9l3-3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="12" r="2.1" fill="currentColor"/>',
    codex: '<circle cx="12" cy="12" r="7.5" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M12 4.5v5.2l4.5 2.6M19.5 12l-4.5-2.6-4.5 2.6M12 19.5v-5.2l-4.5-2.6M4.5 12l4.5 2.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
    qoder: '<polygon points="12,3 19.8,7.5 19.8,16.5 12,21 4.2,16.5 4.2,7.5" stroke="currentColor" stroke-width="1.7" fill="none"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M14.2 14.2 17 17" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    gemini: '<path d="M12 2.5c1 5.1 4.4 8.5 9.5 9.5-5.1 1-8.5 4.4-9.5 9.5-1-5.1-4.4-8.5-9.5-9.5 5.1-1 8.5-4.4 9.5-9.5Z" stroke="currentColor" stroke-width="1.6" fill="currentColor" fill-opacity="0.18" stroke-linejoin="round"/>',
    opencode: '<rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="M9 8.5 6.5 12 9 15.5M15 8.5 17.5 12 15 15.5M12.8 8l-1.6 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
    cursor: '<path d="M5 4.5 19.5 11.2 12.6 13.4 9.8 19.8Z" stroke="currentColor" stroke-width="1.7" fill="currentColor" fill-opacity="0.2" stroke-linejoin="round"/>',
    aider: '<circle cx="8" cy="12" r="3.2" stroke="currentColor" stroke-width="1.6" fill="none"/><circle cx="16" cy="12" r="3.2" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M11.2 12h1.6M8 6.2V8.8M16 15.2v2.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
    goose: '<path d="M5 17.5c2-4.2 5.2-6 9.5-6.5l3-4.5 2.5 1-2.5 4.5c.8 2.2-.2 5-3.2 5.5H5Z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/><circle cx="16.4" cy="9.4" r="1" fill="currentColor"/>',
    amp: '<path d="M13.5 2.5 5.5 13h5.8l-.8 8.5 8-10.5h-5.8Z" stroke="currentColor" stroke-width="1.6" fill="currentColor" fill-opacity="0.18" stroke-linejoin="round"/>',
    kiro: '<path d="M6 19V11a6 6 0 0 1 12 0v8l-3-2-3 2-3-2-3 2Z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/><circle cx="9.8" cy="11.2" r="1.1" fill="currentColor"/><circle cx="14.2" cy="11.2" r="1.1" fill="currentColor"/>',
    droid: '<rect x="5" y="7" width="14" height="11" rx="4" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M8.5 12h7M9 4.5l1.5 2.5M15 4.5 13.5 7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
    copilot: '<path d="M4.5 13.5c0-3.5 3.3-6 7.5-6s7.5 2.5 7.5 6v2.2a2 2 0 0 1-2 2h-3l-2.5-1.7-2.5 1.7h-3a2 2 0 0 1-2-2v-2.2Z" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M8.5 13h2.2M13.3 13h2.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    cline: '<rect x="4.5" y="5" width="15" height="14" rx="2.5" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M8 9.5h8M8 13h5M8 16h3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
    roo: '<circle cx="12" cy="12" r="7.5" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M8.5 10.5c1-2 6-2 7 0M9 14.5l3 2.2 3-2.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
    windsurf: '<path d="M4 16c3-6.5 6.5-9.5 11.5-9.5-2.2 2.8-2.8 5.2-1.8 7.5 2.2-.8 4.2-.5 6.3 1.2-4.2 1.2-8.2 1.6-16 .8Z" stroke="currentColor" stroke-width="1.6" fill="currentColor" fill-opacity="0.16" stroke-linejoin="round"/>',
    devin: '<path d="M7 5.5h5.5a6.5 6.5 0 0 1 0 13H7V5.5Z" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round"/><path d="M10.5 9.5 13 12l-2.5 2.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
    // Dev tools & shell
    shell: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5" stroke="currentColor" stroke-width="1.7" fill="none"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 14.5h4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
    editor: '<path d="M14.5 4.5 19.5 9.5 9 20H4v-5L14.5 4.5Z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/><path d="M12.5 6.5 17.5 11.5" stroke="currentColor" stroke-width="1.6"/>',
    ssh: '<rect x="3.5" y="5" width="17" height="5.5" rx="1.5" stroke="currentColor" stroke-width="1.6" fill="none"/><rect x="3.5" y="13.5" width="17" height="5.5" rx="1.5" stroke="currentColor" stroke-width="1.6" fill="none"/><circle cx="7" cy="7.8" r="1" fill="currentColor"/><circle cx="7" cy="16.2" r="1" fill="currentColor"/>',
    python: '<path d="M12 4c-3.3 0-3.5 1.5-3.5 3.2V9h4v1H6.8C4.8 10 4 11.3 4 13.5S4.8 17 6.8 17H8.5v-1.8c0-1.6 1.2-2.7 3-2.7h4c1.5 0 2.5-1 2.5-2.5V7.2C18 5.2 16 4 12 4Z" stroke="currentColor" stroke-width="1.5" fill="none"/><circle cx="10" cy="6.6" r=".8" fill="currentColor"/>',
    node: '<polygon points="12,3.2 19.5,7.6 19.5,16.4 12,20.8 4.5,16.4 4.5,7.6" stroke="currentColor" stroke-width="1.7" fill="none"/><circle cx="12" cy="12" r="2.2" fill="currentColor"/>',
    git: '<circle cx="7" cy="6.5" r="2.2" stroke="currentColor" stroke-width="1.6" fill="none"/><circle cx="7" cy="17.5" r="2.2" stroke="currentColor" stroke-width="1.6" fill="none"/><circle cx="17" cy="9.5" r="2.2" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M7 8.7v6.6M9.2 7.5c4.5 0 5.6 1 7.8 0" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
    container: '<rect x="4" y="9" width="16" height="9.5" rx="2" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M8.5 9V5.5h7V9M9 13h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
    monitor: '<path d="M3.5 12h3.8l2.2-5 4 10 2.2-5h4.8" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
    rust: '<circle cx="12" cy="12" r="6.8" stroke="currentColor" stroke-width="1.8" fill="none" stroke-dasharray="3 2"/><circle cx="12" cy="12" r="2.5" stroke="currentColor" stroke-width="1.6" fill="none"/>',
    go: '<path d="M5 9.5h7.5M4 12.5h9.5M6.5 15.5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="16.5" cy="12.5" r="3.5" stroke="currentColor" stroke-width="1.6" fill="none"/>',
    build: '<path d="M14.5 5.5a4 4 0 0 0-5 5L4.5 15.5l2 2 5-5a4 4 0 0 0 5-5l-2.2 2.2-1.8-1.8L14.5 5.5Z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/>',
    network: '<circle cx="12" cy="12" r="7.5" stroke="currentColor" stroke-width="1.6" fill="none"/><ellipse cx="12" cy="12" rx="3.5" ry="7.5" stroke="currentColor" stroke-width="1.3" fill="none"/><path d="M4.8 12h14.4" stroke="currentColor" stroke-width="1.4"/>',
    db: '<ellipse cx="12" cy="6.8" rx="6.5" ry="2.6" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M5.5 6.8v10.4c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6V6.8M5.5 12c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6" stroke="currentColor" stroke-width="1.5" fill="none"/>',
  };

  var SPINNER_PERIOD_MS = 850;
  var DONE_FRESH_MS = 30 * 60 * 1000;

  function isDoneFresh(updatedAt, now) {
    var ts = Number(updatedAt || 0);
    if (!ts || !Number.isFinite(ts) || ts <= 0) return false;
    var ref = Number.isFinite(now) ? now : Date.now();
    return Math.max(0, ref - ts) < DONE_FRESH_MS;
  }

  function idleDotHtml() {
    return '<span class="agent-state-ico is-idle" aria-hidden="true">'
      + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
      + '<circle cx="8" cy="8" r="2.5" fill="currentColor"/></svg>'
      + '</span>';
  }

  function doneDotHtml(unread) {
    var cls = 'agent-state-ico is-done-dot' + (unread ? ' is-unread' : '');
    return '<span class="' + cls + '" aria-hidden="true" title="有未读的已完成任务">'
      + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
      + '<circle cx="8" cy="8" r="3.4" fill="currentColor"/></svg>'
      + '</span>';
  }

  function doneCheckHtml(unread, expiresAt) {
    if (unread) {
      return '<span class="agent-state-ico is-done is-unread" aria-hidden="true" title="已完成（未读）">'
        + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="5.5" fill="currentColor" fill-opacity="0.24" stroke="currentColor" stroke-width="1.35"/>'
        + '<path d="m5.5 8.1 1.7 1.7 3.4-3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        + '</span>';
    }
    var expAttr = expiresAt > 0 ? ' data-done-expires-at="' + escAttr(String(expiresAt)) + '"' : '';
    return '<span class="agent-state-ico is-done is-read"' + expAttr + ' aria-hidden="true" title="已完成">'
      + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
      + '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.25"/>'
      + '<path d="m5.5 8.1 1.7 1.7 3.4-3.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      + '</span>';
  }

  function appIcon(kind, uidKey) {
    var raw = String(kind || 'shell').trim().toLowerCase().replace(/[_\s]+/g, '-');
    var clean = AGENT_ALIASES[raw] || raw;
    var agentCls = isAgentKind(clean) ? ' is-agent' : '';
    var lib = global.AgentIconLibrary;
    if (lib && lib.svg && lib.svg[clean]) {
      var spec = lib.svg[clean];
      var svgBody = spec.body;
      if (svgBody.indexOf('{{UID}}') >= 0) {
        var suffix = uidKey
          ? escAttr(String(uidKey).replace(/[^A-Za-z0-9_-]+/g, '-'))
          : String(++_svgUid);
        svgBody = svgBody.replace(/\{\{UID\}\}/g, suffix);
      }
      return '<span class="agent-app-icon is-kind-' + escAttr(clean) + agentCls + '" aria-hidden="true">'
        + '<svg viewBox="' + escAttr(spec.viewBox || '0 0 24 24') + '" fill="none" aria-hidden="true" focusable="false">' + svgBody + '</svg>'
        + '</span>';
    }
    if (lib && lib.img && lib.img[clean]) {
      return '<span class="agent-app-icon is-kind-' + escAttr(clean) + ' is-img' + agentCls + '" aria-hidden="true">'
        + '<img class="agent-app-img" src="' + escAttr(lib.img[clean]) + '" alt="" aria-hidden="true" draggable="false"/>'
        + '</span>';
    }
    var body = SVG_BODIES[clean];
    if (body) {
      return '<span class="agent-app-icon is-kind-' + escAttr(clean) + agentCls + '" aria-hidden="true">'
        + '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">' + body + '</svg>'
        + '</span>';
    }
    var letter = (clean.charAt(0) || '?').toUpperCase();
    return '<span class="agent-app-icon is-letter' + agentCls + '" data-letter="' + escAttr(letter) + '" aria-hidden="true"></span>';
  }

  function statusIcon(status, unread, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var surface = opts.surface || 'pane';
    var now = Number.isFinite(opts.now) ? opts.now : Date.now();
    var updatedAt = Number(opts.updatedAt || 0);
    if (!status || status === 'idle' || status === 'session_ended') {
      if ((surface === 'pane' && status === 'idle') || (surface === 'window' && opts.showIdleDot)) {
        return idleDotHtml();
      }
      return '';
    }
    if (status === 'working') {
      return '<span class="agent-state-ico is-working" aria-hidden="true" title="Agent 正在执行">'
        + '<span class="agent-spinner">'
        + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.8"/>'
        + '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="14 22"/></svg>'
        + '</span>'
        + '</span>';
    }
    if (status === 'question' || ((status === 'permission' || status === 'waiting') && (opts.interactiveKind === 'question' || opts.interactiveKind === 'plan'))) {
      var qTitle = opts.interactiveKind === 'plan' ? '等待审批方案' : '等待回答';
      return '<span class="agent-state-ico is-question" aria-hidden="true" title="' + escAttr(qTitle) + '">'
        + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="6" fill="currentColor" fill-opacity="0.22"/>'
        + '<path d="M6.45 6.25a1.65 1.65 0 1 1 2.42 1.45c-.62.35-.87.68-.87 1.3v.25M8 11.45h.01" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>'
        + '</span>';
    }
    if (status === 'permission' || status === 'waiting') {
      return '<span class="agent-state-ico is-permission" aria-hidden="true" title="等待确认">'
        + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="6" fill="currentColor" fill-opacity="0.22"/>'
        + '<path d="M8 4.4v4M8 10.9h.01" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>'
        + '</span>';
    }
    if (status === 'failed') {
      return '<span class="agent-state-ico is-failed" aria-hidden="true" title="异常失败">'
        + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="6" fill="currentColor" fill-opacity="0.22"/>'
        + '<path d="M5.7 5.7 10.3 10.3M10.3 5.7 5.7 10.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>'
        + '</span>';
    }
    if (status === 'monitoring') {
      return '<span class="agent-state-ico is-monitoring" aria-hidden="true" title="后台监控">'
        + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="3.4" fill="currentColor"/></svg>'
        + '</span>';
    }
    if (status === 'unconfirmed') {
      return '<span class="agent-state-ico is-unconfirmed" aria-hidden="true" title="待确认状态">'
        + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="5.3" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.8 2.2"/></svg>'
        + '</span>';
    }
    if (status === 'interrupted') {
      if (surface === 'session') return '';
      return '<span class="agent-state-ico is-interrupted" aria-hidden="true" title="已中断">'
        + '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
        + '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.4"/>'
        + '<rect x="5.8" y="5.8" width="4.4" height="4.4" rx="0.8" fill="currentColor"/></svg>'
        + '</span>';
    }
    if (status === 'done') {
      if (surface === 'session') {
        return unread ? doneDotHtml(true) : '';
      }
      if (surface === 'window') {
        return unread ? doneDotHtml(true) : (opts.showIdleDot ? idleDotHtml() : '');
      }
      if (surface === 'pane-header') {
        return unread ? doneCheckHtml(true, 0) : '';
      }
      if (unread) return doneCheckHtml(true, 0);
      if (isDoneFresh(updatedAt, now)) return doneCheckHtml(false, updatedAt + DONE_FRESH_MS);
      return idleDotHtml();
    }
    return '';
  }

  function syncSpinnerPhases(root) {
    var scope = root || global.document;
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    var now = (global.performance && typeof global.performance.now === 'function')
      ? global.performance.now()
      : Date.now();
    var delay = '-' + Math.round(now % SPINNER_PERIOD_MS) + 'ms';
    var nodes = scope.querySelectorAll('.agent-state-ico.is-working .agent-spinner');
    for (var i = 0; i < nodes.length; i += 1) {
      if (!nodes[i].style.animationDelay) {
        nodes[i].style.animationDelay = delay;
      }
    }
  }

  function labelOf(kind) {
    return AGENT_LABELS[String(kind || '').toLowerCase()] || String(kind || '终端');
  }

  function formatShortModel(model) {
    if (!model || typeof model !== 'string') return '';
    var clean = model.trim();
    if (!clean) return '';
    var slash = clean.lastIndexOf('/');
    if (slash >= 0 && slash < clean.length - 1) clean = clean.slice(slash + 1);
    clean = clean.replace(/-(?:20\d{6}|latest)$/i, '');
    var cNew = clean.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-(.+))?$/i);
    if (cNew) return cNew[1].toLowerCase() + '-' + (cNew[3] ? cNew[2] + '.' + cNew[3] : cNew[2]);
    var cOld = clean.match(/^claude-(\d+)(?:-(\d+))?-(opus|sonnet|haiku)$/i);
    if (cOld) return cOld[3].toLowerCase() + '-' + (cOld[2] ? cOld[1] + '.' + cOld[2] : cOld[1]);
    var gpt = clean.match(/^(gpt-\d+(?:\.\d+)?)(?:-codex.*)?$/i);
    if (gpt) return gpt[1].toLowerCase();
    var gem = clean.match(/^(gemini)[\s-]+(\d+(?:\.\d+)?)/i);
    if (gem) return gem[1].toLowerCase() + '-' + gem[2];
    return clean.length > 18 ? clean.slice(0, 18) : clean;
  }

  function formatRelativeTime(ts, now) {
    var t = Number(ts || 0);
    if (!t || !Number.isFinite(t)) return '';
    var ref = Number.isFinite(now) ? now : Date.now();
    var diffSec = Math.max(0, Math.floor((ref - t) / 1000));
    if (diffSec < 45) return 'now';
    if (diffSec < 3600) return Math.floor(diffSec / 60) + 'm';
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + 'h';
    return Math.floor(diffSec / 86400) + 'd';
  }

  var SAFE_MENU_KEY_RE = /^(?:\x1b\[[AB])*\r$/;
  var TERMINAL_ONLY_AGENTS = { omp: true };
  var RECOMMENDED_LABEL_RE = /\s*(?:\(\s*recommended\s*\)|（\s*推荐\s*）|\[\s*recommended\s*\]|\[\s*推荐\s*\])\s*$/i;
  var PREVIEW_INTERNAL_ENUM_RE = /^(?:NO_TOOL_CALL|END_TURN|MAX_TOKENS|STOP_SEQUENCE|TOOL_USE|USER_CANCELLED?|STOP|COMPLETED|OK)$/;
  var PREVIEW_MAIL_WAKEUP_RE = /^You have \d+ unread messages?\.\s*Run\s+`?anymux\s+mail\s+check\b/i;
  var PREVIEW_TRANSIENT_AUTH_RE = /^sign\s+in\s+required$/i;
  var PREVIEW_TEMP_UPLOAD_RE = /\/(?:tmp\/anymux-uploads|(?:private\/)?var\/folders\/\S*anymux-uploads)\/\S+/gi;
  var PREVIEW_TUI_CHROME_RE = /\b(?:WORK|READY)\s+\[(?:AUTO|MANUAL|PLAN)\]|Orchestrator\s*\(|\?\s*for\s+shortcuts|esc\s+to\s+interrupt|esc\s+to\s+dismiss\b|shift\+tab|bypass\s+permissions|^\s*ctrl\+|\bctrl\+[a-z]\b.*\bctrl\+[a-z]\b|^\s*context:\s*\d+(?:\.\d+)?%|^\s*ctx\b[\s█▓░▒·]*\d+(?:\.\d+)?%|^\s*ctx\s+[█▓░▒·]+(?:[\s\d.]*$|\s)|\besc\s+to\s+cancel\b|\b\d+(?:\.\d+)?%\s*context\s+left\b|\baccept\s+edits\s+on\b|\bplan\s+mode\s+on\b|\bauto-compact\b|^\s*❯\s*Try\s+"|^[─━═╭╮╰╯│┃║\s]+$/i;
  var PREVIEW_ANSI_RE = /(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-Z\\-_])/g;

  function isSafeMenuKey(send) {
    return typeof send === 'string' && (send === '\x1b' || SAFE_MENU_KEY_RE.test(send));
  }

  function sanitizePreviewText(raw, status) {
    if (typeof raw !== 'string') return '';
    var st = String(status || 'idle').toLowerCase();
    var isWait = st === 'permission' || st === 'needs_you' || st === 'waiting' || st === 'waiting_attention';
    var cleaned = raw.replace(PREVIEW_ANSI_RE, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
    if (!cleaned || PREVIEW_MAIL_WAKEUP_RE.test(cleaned) || PREVIEW_INTERNAL_ENUM_RE.test(cleaned)) return '';
    if (!isWait && PREVIEW_TRANSIENT_AUTH_RE.test(cleaned)) return '';
    var lines = cleaned.split(/\r?\n/);
    var out = [];
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].replace(PREVIEW_TEMP_UPLOAD_RE, ' ').replace(/[ \t]+/g, ' ').trim();
      if (!line) continue;
      if (PREVIEW_MAIL_WAKEUP_RE.test(line) || PREVIEW_INTERNAL_ENUM_RE.test(line)) continue;
      if (!isWait && PREVIEW_TRANSIENT_AUTH_RE.test(line)) continue;
      if (PREVIEW_TUI_CHROME_RE.test(line)) continue;
      out.push(line);
    }
    return out.join('\n').trim();
  }

  function formatDurationCompact(ms, roundMode) {
    var val = Math.max(0, Number(ms) || 0);
    if (val < 60000) {
      var secs = roundMode === 'ceil' ? Math.max(1, Math.ceil(val / 1000)) : Math.max(1, Math.floor(val / 1000));
      return secs + 's';
    }
    if (val < 3600000) {
      var mins = roundMode === 'round'
        ? Math.max(1, Math.round(val / 60000))
        : (roundMode === 'ceil' ? Math.max(1, Math.ceil(val / 60000)) : Math.max(1, Math.floor(val / 60000)));
      return mins + 'm';
    }
    var totalMins = roundMode === 'round' ? Math.round(val / 60000) : Math.floor(val / 60000);
    var hours = Math.floor(totalMins / 60);
    var remMins = totalMins % 60;
    return remMins > 0 && hours < 10 ? (hours + 'h' + remMins + 'm') : (hours + 'h');
  }

  function parseTimerDurationMs(text) {
    if (!text || typeof text !== 'string') return 0;
    var s = text.trim();
    var m = s.match(/(\d+(?:\.\d+)?)\s*(?:(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b|(小时|分钟|分|秒)).*?(?:timer|countdown|remind|alarm|倒计时|定时)/i)
      || s.match(/(?:timer|countdown|remind|alarm|sleep|倒计时|定时)\s*[:：\-]?\s*(\d+(?:\.\d+)?)\s*(?:(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b|(小时|分钟|分|秒))?/i);
    if (!m) return 0;
    var num = Number(m[1]);
    if (!Number.isFinite(num) || num <= 0) return 0;
    var unit = String(m[2] || m[3] || 's').toLowerCase();
    if (unit === 'h' || unit === 'hr' || unit === 'hrs' || unit === 'hour' || unit === 'hours' || unit === '小时') {
      return Math.round(num * 3600000);
    }
    if (unit === 'm' || unit === 'min' || unit === 'mins' || unit === 'minute' || unit === 'minutes' || unit === '分钟' || unit === '分') {
      return Math.round(num * 60000);
    }
    return Math.round(num * 1000);
  }

  var OPAQUE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var OPAQUE_HEX_RE = /^(?:(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,15}|[0-9a-f]{16,40})$/i;
  var OPAQUE_SYNTHETIC_ID_RE = /^(?:sub-\d+-\d+|(?:sub|subagent|agent|task|worker|call|toolu)[-_](?:(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,15}|[0-9a-f]{16,40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+-\d+))$/i;
  var SWARM_WORKER_WRAPPER_RE = /^swarm\s+worker\s*[(\uFF08]\s*(.+?)\s*[)\uFF09]$/i;
  var GENERIC_SUBAGENT_ROLE_RE = /^(?:worker|subagent|swarm\s+worker)$/i;

  function isOpaqueSubagentId(text) {
    if (typeof text !== 'string') return false;
    var s = text.trim();
    if (!s) return false;
    return OPAQUE_UUID_RE.test(s) || OPAQUE_HEX_RE.test(s) || OPAQUE_SYNTHETIC_ID_RE.test(s);
  }

  function cleanSubagentName(raw) {
    if (typeof raw !== 'string') return '';
    var s = raw.trim();
    if (!s) return '';
    var wrapped = s.match(SWARM_WORKER_WRAPPER_RE);
    if (wrapped) s = wrapped[1].trim();
    if (!s || isOpaqueSubagentId(s)) return '';
    return s;
  }

  function formatSubagentToolVerb(toolName) {
    if (!toolName || typeof toolName !== 'string') return '';
    var clean = toolName.trim();
    if (!clean) return '';
    var norm = clean.toLowerCase().replace(/[\s-]+/g, '_');
    var map = {
      edit: '编辑',
      edit_file: '编辑',
      replace_file_content: '编辑',
      multi_replace_file_content: '编辑',
      write: '写入',
      write_file: '写入',
      write_to_file: '写入',
      bash: '执行',
      run_command: '执行',
      terminal: '执行',
      read: '读取',
      read_file: '读取',
      view_file: '读取',
      search: '检索',
      grep: '检索',
      grep_search: '检索',
      rg: '检索',
      find: '检索',
      find_by_name: '检索',
      glob: '检索',
      search_web: '检索',
      run_workflow: '工作流',
      swarm: '协调团队',
      post_message: '汇报',
      send_message: '汇报',
      invoke_subagent: '派发子任务',
    };
    if (map[norm]) return map[norm];
    if (norm.indexOf('browser_') === 0 || norm === 'browser') return '浏览器';
    return clean;
  }

  function firstSanitizedLine(raw, status) {
    var cleaned = sanitizePreviewText(raw || '', status);
    if (!cleaned) return '';
    return cleaned.split(/\r?\n/)[0].trim();
  }

  function normalizeChildStatus(raw) {
    var s = String(raw || '').trim().toLowerCase();
    if (!s || s === 'working' || s === 'running' || s === 'busy' || s === 'agent_running' || s === 'starting') return 'working';
    if (s === 'permission' || s === 'needs_you' || s === 'needs-you' || s === 'waiting' || s === 'waiting_attention' || s === 'blocked' || s === 'question' || s === 'approval') return 'permission';
    if (s === 'monitoring') return 'monitoring';
    if (s === 'failed' || s === 'error') return 'failed';
    if (s === 'unconfirmed' || s === 'unverifiable') return 'unconfirmed';
    if (s === 'done' || s === 'idle' || s === 'ended' || s === 'stopped' || s === 'completed' || s === 'agent_stopped') return 'done';
    return 'working';
  }

  function formatChildRows(info, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var now = Number.isFinite(opts.now) ? opts.now : Date.now();
    var maxRows = Number.isInteger(opts.maxRows) && opts.maxRows > 0 ? opts.maxRows : 3;
    if (!info || typeof info !== 'object') return { rows: [], overflow: 0, total: 0 };

    var parentAgentRaw = info.agentType || (isAgentKind(normalizeAgentType(info.appKind)) ? info.appKind : '');
    var parentAgentNorm = normalizeAgentType(parentAgentRaw) || String(parentAgentRaw || '').trim().toLowerCase();

    var collected = [];
    var unnamedRows = [];
    var subagents = Array.isArray(info.subagents) ? info.subagents : [];
    for (var i = 0; i < subagents.length; i += 1) {
      var sub = subagents[i];
      if (!sub) continue;
      if (typeof sub === 'string') {
        var subStr = sub.trim();
        if (!subStr) continue;
        var cleanStrName = cleanSubagentName(subStr);
        var strRow = {
          id: 'sub:' + i,
          kind: 'subagent',
          status: 'working',
          name: cleanStrName,
          detail: '',
          timeText: '',
          startedAt: 0,
          updatedAt: 0,
          expiresAt: 0,
        };
        if (!cleanStrName) unnamedRows.push(strRow);
        collected.push(strRow);
        continue;
      }
      if (typeof sub !== 'object') continue;
      var subStatus = normalizeChildStatus(sub.status || sub.state);
      if (subStatus === 'done') continue;
      var rawId = String(sub.id || sub.agentId || ('sub-' + (i + 1)));
      var name = cleanSubagentName(sub.name);
      if (!name) {
        var cleanedRole = cleanSubagentName(sub.role);
        if (cleanedRole && !GENERIC_SUBAGENT_ROLE_RE.test(cleanedRole)) {
          name = cleanedRole;
        }
      }
      if (!name && typeof sub.label === 'string') {
        var rawLabel = sub.label.trim();
        if (rawLabel && rawLabel.indexOf('\n') < 0 && rawLabel.indexOf('\r') < 0) {
          var cleanedLabel = cleanSubagentName(rawLabel);
          if (cleanedLabel && cleanedLabel.length <= 24) {
            name = cleanedLabel;
          }
        }
      }
      if (!name && typeof sub.agentType === 'string') {
        var rawSubAgent = sub.agentType.trim();
        var subAgentNorm = normalizeAgentType(rawSubAgent) || rawSubAgent.toLowerCase();
        if (rawSubAgent && !isOpaqueSubagentId(rawSubAgent) && !GENERIC_SUBAGENT_ROLE_RE.test(rawSubAgent) && subAgentNorm !== parentAgentNorm) {
          name = labelOf(normalizeAgentType(rawSubAgent) || rawSubAgent);
        }
      }
      var subStartedAt = Number(sub.startedAt || 0) || 0;
      var subUpdatedAt = Number(sub.updatedAt || 0) || 0;
      var detail = '';
      var toolDetailLine = firstSanitizedLine(sub.toolDetail, subStatus);
      if (toolDetailLine && !isOpaqueSubagentId(toolDetailLine) && (!name || (toolDetailLine !== name && cleanSubagentName(toolDetailLine) !== name))) {
        detail = toolDetailLine;
      }
      if (!detail) {
        var textCandidates = [sub.prompt, sub.lastMessage, sub.task, sub.label];
        for (var c = 0; c < textCandidates.length; c += 1) {
          var candLine = firstSanitizedLine(textCandidates[c], subStatus);
          if (candLine && !isOpaqueSubagentId(candLine) && (!name || (candLine !== name && cleanSubagentName(candLine) !== name))) {
            detail = candLine;
            break;
          }
        }
      }
      if (!detail) {
        var toolVerb = formatSubagentToolVerb(sub.toolName);
        if (toolVerb && toolVerb !== name) {
          detail = toolVerb;
        }
      }
      if (!detail) {
        if (subStatus === 'permission') detail = '需确认';
        else if (subStatus === 'failed') detail = '异常';
        else if (subStatus === 'monitoring') detail = '监控中';
        else if (subStatus === 'unconfirmed') detail = '待确认';
      }
      var timeText = '';
      if (subStartedAt > 0 && now >= subStartedAt) {
        var elapsed = now - subStartedAt;
        if (elapsed >= 1000) timeText = formatDurationCompact(elapsed, 'floor');
      }
      var subRow = {
        id: rawId,
        kind: 'subagent',
        status: subStatus,
        name: name,
        detail: detail,
        timeText: timeText,
        startedAt: subStartedAt,
        updatedAt: subUpdatedAt,
        expiresAt: 0,
      };
      if (!name) unnamedRows.push(subRow);
      collected.push(subRow);
    }

    var bgCommands = Array.isArray(info.backgroundCommands) ? info.backgroundCommands : [];
    var fallbackAnchor = Number(info.stateStartedAt || info.startedAt || info.updatedAt || 0) || 0;
    for (var j = 0; j < bgCommands.length; j += 1) {
      var bg = bgCommands[j];
      if (!bg) continue;
      var bgLabel = '';
      var bgCmd = '';
      var bgStarted = 0;
      var bgUpdated = 0;
      var bgDurationMs = 0;
      var bgExpiresAt = 0;
      var bgExplicitKind = '';
      var bgStatus = 'monitoring';
      if (typeof bg === 'string') {
        bgLabel = bg.trim();
        bgCmd = bgLabel;
      } else if (typeof bg === 'object') {
        bgLabel = String(bg.label || bg.name || bg.command || bg.cmd || '').trim();
        bgCmd = String(bg.command || bg.cmd || bgLabel).trim();
        bgStarted = Number(bg.startedAt || 0) || 0;
        bgUpdated = Number(bg.updatedAt || 0) || 0;
        bgDurationMs = Number(bg.durationMs || 0) || 0;
        bgExpiresAt = Number(bg.expiresAt || 0) || 0;
        bgExplicitKind = String(bg.kind || '').trim().toLowerCase();
        bgStatus = normalizeChildStatus(bg.status || bg.state || 'monitoring');
        if (bgStatus === 'done') continue;
      }
      if (!bgLabel) continue;
      var parsedDur = bgDurationMs || parseTimerDurationMs(bgCmd || bgLabel);
      var isCron = /\bcron\b|\*\/\d+/i.test(bgCmd || bgLabel);
      var isTimer = bgExplicitKind === 'timer' || bgExplicitKind === 'cron' || bgExpiresAt > 0 || parsedDur > 0 || isCron || /\b(?:timer|countdown|倒计时)\b/i.test(bgLabel);
      var anchor = bgStarted || bgUpdated || fallbackAnchor;
      var bgDetail = '';
      var bgTimeText = '';
      if (bgExpiresAt > 0) {
        var remExp = bgExpiresAt - now;
        bgTimeText = remExp > 0 ? ('剩余 ' + formatDurationCompact(remExp, 'round')) : '即将触发';
      } else if (parsedDur > 0 && anchor > 0) {
        bgExpiresAt = anchor + parsedDur;
        var remDur = bgExpiresAt - now;
        if (remDur > 0) {
          bgTimeText = '剩余 ' + formatDurationCompact(remDur, 'round');
        } else {
          bgTimeText = '已到期';
        }
      } else if (isCron) {
        bgDetail = '定时监控';
      } else if (anchor > 0 && now > anchor + 1000) {
        bgTimeText = '已运行 ' + formatDurationCompact(now - anchor, 'floor');
      } else {
        bgDetail = '后台运行';
      }
      collected.push({
        id: (typeof bg === 'object' && bg.id) ? String(bg.id) : ('bg:' + j + ':' + bgLabel),
        kind: isTimer ? 'timer' : 'command',
        status: bgStatus,
        name: bgLabel,
        detail: bgDetail,
        timeText: bgTimeText,
        startedAt: anchor,
        updatedAt: bgUpdated,
        expiresAt: bgExpiresAt,
      });
    }

    var childRank = { permission: 0, failed: 1, working: 2, monitoring: 3, unconfirmed: 4 };
    collected.sort(function (a, b) {
      var ra = childRank[a.status] != null ? childRank[a.status] : 5;
      var rb = childRank[b.status] != null ? childRank[b.status] : 5;
      if (ra !== rb) return ra - rb;
      if (a.kind !== b.kind) {
        if (a.kind === 'subagent') return -1;
        if (b.kind === 'subagent') return 1;
      }
      return 0;
    });

    if (unnamedRows.length > 0) {
      var unnamedIdx = 0;
      for (var u = 0; u < collected.length; u += 1) {
        var item = collected[u];
        if (item.kind === 'subagent' && !item.name) {
          unnamedIdx += 1;
          item.name = unnamedRows.length > 1 ? ('子代理 ' + unnamedIdx) : '子代理';
          if (item.detail === item.name) item.detail = '';
        }
      }
    }

    var total = collected.length;
    var visible = collected.slice(0, maxRows);
    return {
      rows: visible,
      overflow: Math.max(0, total - visible.length),
      total: total,
    };
  }

  function _normalizeQuestionItem(q) {
    if (!q || typeof q !== 'object') return null;
    var qText = String(q.question || q.title || q.prompt || q.label || q.header || '').trim();
    if (!qText) return null;
    var header = String(q.header || '').trim();
    if (header === qText) header = '';
    var multiSelect = Boolean(q.multiSelect || q.multi || q.isMultiSelect || q.is_multi_select);
    var rawOptions = Array.isArray(q.options) ? q.options : (Array.isArray(q.choices) ? q.choices : []);
    var options = [];
    var hasPreviews = Boolean(q.hasPreviews);
    for (var i = 0; i < rawOptions.length; i += 1) {
      var item = rawOptions[i];
      var rawLabel = '';
      var desc = '';
      var rec = false;
      if (typeof item === 'string') {
        rawLabel = item.trim();
      } else if (item && typeof item === 'object') {
        rawLabel = String(item.label || item.title || item.text || item.value || '').trim();
        desc = String(item.description || item.desc || item.detail || '').trim();
        rec = Boolean(item.recommended || item.isRecommended || item.default);
        if (item.preview) hasPreviews = true;
      }
      if (!rawLabel) continue;
      if (RECOMMENDED_LABEL_RE.test(rawLabel) || /^★/.test(rawLabel)) rec = true;
      var cleanLabel = rawLabel.replace(/^★\s*/, '').replace(RECOMMENDED_LABEL_RE, '').trim() || rawLabel;
      options.push({
        index: i,
        label: cleanLabel,
        rawLabel: rawLabel,
        description: desc,
        recommended: rec,
      });
    }
    return {
      question: qText,
      header: header,
      multiSelect: multiSelect,
      hasPreviews: hasPreviews,
      allowOther: q.allowOther !== false,
      options: options,
    };
  }

  function parseInteractivePrompt(rawPrompt, meta) {
    var m = meta && typeof meta === 'object' ? meta : {};
    var agentNorm = normalizeAgentType(m.agentType || m.source || '');
    var requiresTerminal = Boolean(agentNorm && TERMINAL_ONLY_AGENTS[agentNorm]);
    var toolName = String(m.toolName || '').trim();
    var fallbackReason = typeof m.reason === 'string' ? m.reason.trim() : '';
    var parsed = null;
    if (rawPrompt && typeof rawPrompt === 'object') {
      parsed = rawPrompt;
    } else if (typeof rawPrompt === 'string') {
      var text = rawPrompt.trim();
      if (text && (text.charAt(0) === '{' || text.charAt(0) === '[')) {
        try {
          parsed = JSON.parse(text);
        } catch (_) {
          return null;
        }
      }
    }
    if (!parsed || typeof parsed !== 'object') return null;

    if (Array.isArray(parsed.questions) && parsed.questions.length > 0) {
      var questions = [];
      for (var qi = 0; qi < parsed.questions.length; qi += 1) {
        var normQ = _normalizeQuestionItem(parsed.questions[qi]);
        if (normQ) questions.push(normQ);
      }
      if (questions.length > 0) {
        return {
          kind: 'question',
          replyKind: 'question',
          structured: true,
          questions: questions,
          summary: questions[0].question || fallbackReason,
          replyAsMessage: Boolean(parsed.replyAsMessage || m.asyncAttention),
          requiresTerminal: Boolean(parsed.requiresTerminal || requiresTerminal),
          tool: toolName,
        };
      }
    }

    if (typeof parsed.question === 'string' && parsed.question.trim()) {
      var singleQ = _normalizeQuestionItem(parsed);
      if (singleQ) {
        return {
          kind: 'question',
          replyKind: 'question',
          structured: true,
          questions: [singleQ],
          summary: singleQ.question || fallbackReason,
          replyAsMessage: Boolean(parsed.replyAsMessage || m.asyncAttention),
          requiresTerminal: Boolean(parsed.requiresTerminal || requiresTerminal),
          tool: toolName,
        };
      }
    }

    if (parsed.approval && typeof parsed.approval === 'object') {
      var ap = parsed.approval;
      var apTool = String(ap.tool || toolName || '').trim();
      var apSummary = typeof ap.summary === 'string' ? ap.summary.trim() : '';
      if (apSummary && apSummary.charAt(0) === '{') apSummary = '';
      var apCommand = typeof ap.command === 'string' ? ap.command.trim() : '';
      var apDisplay = apSummary || apCommand || fallbackReason;
      return {
        kind: 'approval',
        replyKind: 'approval',
        structured: true,
        tool: apTool,
        summary: apDisplay,
        command: apCommand || apSummary,
        noAlways: Boolean(ap.noAlways),
        requiresTerminal: Boolean(parsed.requiresTerminal || requiresTerminal),
      };
    }

    if (parsed.folderTrust && typeof parsed.folderTrust === 'object') {
      var ft = parsed.folderTrust;
      var escBack = ft.escBack === true;
      var trustSend = null;
      if (Object.prototype.hasOwnProperty.call(ft, 'trustSend') && ft.trustSend !== null && ft.trustSend !== undefined) {
        if (typeof ft.trustSend !== 'string' || !SAFE_MENU_KEY_RE.test(ft.trustSend)) {
          return null;
        }
        trustSend = ft.trustSend;
      }
      var ftDesc = typeof ft.description === 'string' && ft.description.trim()
        ? ft.description.trim()
        : '是否信任当前目录中的文件？';
      var ftChoices = [];
      if (trustSend) {
        ftChoices.push({ label: '信任目录', send: trustSend, primary: true, danger: false });
      }
      ftChoices.push({ label: escBack ? '返回' : '退出', send: '\x1b', primary: false, danger: !escBack });
      return {
        kind: 'trust',
        replyKind: 'trust',
        structured: true,
        trustSend: trustSend,
        exitSend: '\x1b',
        escBack: escBack,
        description: ftDesc,
        summary: ftDesc,
        choices: ftChoices,
        requiresTerminal: false,
      };
    }

    if (parsed.startupMenu && typeof parsed.startupMenu === 'object') {
      var sm = parsed.startupMenu;
      if (!Array.isArray(sm.choices)) return null;
      var rawChoices = sm.choices.slice(0, 9);
      var smChoices = [];
      for (var ci = 0; ci < rawChoices.length; ci += 1) {
        var ch = rawChoices[ci];
        if (!ch || typeof ch !== 'object') return null;
        var chLabel = typeof ch.label === 'string' ? ch.label.trim() : '';
        var chSend = ch.send;
        if (!chLabel || chLabel.length > 300 || !isSafeMenuKey(chSend)) {
          return null;
        }
        smChoices.push({
          label: chLabel,
          send: chSend,
          primary: ci === 0 && chSend !== '\x1b',
          danger: chSend === '\x1b',
        });
      }
      var smDesc = typeof sm.description === 'string' && sm.description.trim()
        ? sm.description.trim().slice(0, 4000)
        : '';
      return {
        kind: 'menu',
        replyKind: 'menu',
        structured: true,
        description: smDesc,
        summary: smDesc || (smChoices[0] ? smChoices[0].label : '启动菜单'),
        choices: smChoices,
        requiresTerminal: smChoices.length === 0,
      };
    }

    if (parsed.interactive && typeof parsed.interactive === 'object') {
      var iv = parsed.interactive;
      var ivTool = String(iv.tool || toolName || '').trim();
      var ivSummary = typeof iv.summary === 'string' ? iv.summary.trim() : '';
      if (ivSummary && ivSummary.charAt(0) === '{') ivSummary = '';
      var isPlan = /plan/i.test(ivTool.replace(/[^a-z0-9]+/gi, ''));
      return {
        kind: isPlan ? 'plan' : 'approval',
        replyKind: 'approval',
        structured: true,
        isPlan: isPlan,
        tool: ivTool,
        summary: ivSummary || (isPlan ? '等待审批方案' : fallbackReason),
        interactive: { tool: ivTool, summary: ivSummary },
        requiresTerminal: Boolean(parsed.requiresTerminal || requiresTerminal),
      };
    }

    return null;
  }

  function inferInteractiveKind(info) {
    if (!info || typeof info !== 'object') return '';
    if (info.interactiveKind) return String(info.interactiveKind);
    var tool = String(info.toolName || '').replace(/[^a-z0-9]+/gi, '').toLowerCase();
    if (tool === 'askuserquestion' || tool === 'askquestion' || tool === 'askuser' || tool.indexOf('requestuserinput') >= 0) {
      return 'question';
    }
    if (tool === 'exitplanmode' || tool === 'enterplanmode' || tool === 'planmode') return 'plan';
    var raw = typeof info.interactivePrompt === 'string' ? info.interactivePrompt.trim() : '';
    if (raw && (raw.charAt(0) === '{' || raw.charAt(0) === '[')) {
      try {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.questions) || typeof parsed.question === 'string') return 'question';
          if (parsed.folderTrust) return 'trust';
          if (parsed.startupMenu) return 'menu';
          if (parsed.interactive && /planmode/i.test(String(parsed.interactive.tool || ''))) return 'plan';
          if (parsed.approval) return 'approval';
        }
      } catch (_) {}
    }
    return '';
  }

  function formatInteractivePrompt(rawPrompt, fallbackReason, toolName) {
    var reason = typeof fallbackReason === 'string' ? fallbackReason.trim() : '';
    var text = typeof rawPrompt === 'string' ? rawPrompt.trim() : '';
    if (!text) return reason;
    if (text.charAt(0) === '{' || text.charAt(0) === '[') {
      try {
        var parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.questions) && parsed.questions[0]) {
            var q = parsed.questions[0];
            var qt = q.question || q.title || q.header || q.prompt || q.label;
            if (typeof qt === 'string' && qt.trim()) return qt.trim();
          }
          for (var k = 0; k < 4; k += 1) {
            var key = ['question', 'title', 'prompt', 'message'][k];
            if (typeof parsed[key] === 'string' && parsed[key].trim()) return parsed[key].trim();
          }
          if (parsed.folderTrust && typeof parsed.folderTrust === 'object') {
            var ftDesc = typeof parsed.folderTrust.description === 'string' ? parsed.folderTrust.description.trim() : '';
            return ftDesc || '信任当前目录？';
          }
          if (parsed.startupMenu && typeof parsed.startupMenu === 'object') {
            var smDesc = typeof parsed.startupMenu.description === 'string' ? parsed.startupMenu.description.trim() : '';
            if (smDesc) return smDesc.split(/\r?\n/)[0].trim();
            if (Array.isArray(parsed.startupMenu.choices) && parsed.startupMenu.choices[0] && parsed.startupMenu.choices[0].label) {
              return String(parsed.startupMenu.choices[0].label).trim();
            }
            return '启动选项确认';
          }
          if (parsed.approval && typeof parsed.approval === 'object') {
            var apTool = String(parsed.approval.tool || toolName || '').trim();
            var apSummary = typeof parsed.approval.summary === 'string' ? parsed.approval.summary.trim() : '';
            if (apSummary && apSummary.charAt(0) !== '{') return apTool ? (apTool + ': ' + apSummary) : apSummary;
            if (apTool) return '允许 ' + apTool;
          }
          if (parsed.interactive && typeof parsed.interactive === 'object') {
            var intTool = String(parsed.interactive.tool || toolName || '').trim();
            var intSummary = typeof parsed.interactive.summary === 'string' ? parsed.interactive.summary.trim() : '';
            if (intSummary && intSummary.charAt(0) !== '{') return intSummary;
            if (/plan/i.test(intTool)) return '等待审批方案';
            if (intTool) return intTool;
          }
        }
      } catch (_) {}
      return reason;
    }
    return text;
  }

  function stripTitle(title) {
    if (!title || typeof title !== 'string') return '';
    return title.replace(LEADING_DECORATION_RE, '').trim();
  }

  function detectFromPane(pane) {
    if (!pane) return null;
    var command = pane.command || '';
    var title = String(pane.title || '').trim();
    var kind = resolveKind(command, pane.agentType);
    var agentType = isAgentKind(kind) ? kind : '';
    var status = null;
    if (title) {
      if (!agentType) {
        for (var i = 0; i < TITLE_AGENT_PATTERNS.length; i += 1) {
          if (TITLE_AGENT_PATTERNS[i].re.test(title)) {
            agentType = TITLE_AGENT_PATTERNS[i].agent;
            break;
          }
        }
      }
      if (ATTENTION_RE.test(title)) status = 'permission';
      else if (FAILED_RE.test(title)) status = 'failed';
      else if (SPINNER_RE.test(title)) status = 'working';
      else if (INTERRUPTED_RE.test(title)) status = 'interrupted';
      else if (DONE_RE.test(title)) status = 'done';
    }
    var customLabel = pane.label ? String(pane.label).trim() : '';
    var finalKind = agentType || kind;
    return {
      paneId: pane.id || '',
      agentType: agentType,
      appKind: finalKind,
      status: status || (agentType ? 'idle' : null),
      label: customLabel || (title ? title.replace(LEADING_DECORATION_RE, '').trim() : '') || command || '',
      shortModel: formatShortModel(pane.model || ''),
      prompt: '',
      subagentCount: 0,
      unread: status === 'done' || status === 'permission' || status === 'failed',
      updatedAt: 0,
      command: command,
    };
  }

  function paneSortRank(info, now) {
    if (!info) return 0;
    if (info.status === 'done') {
      if (info.unread) return 1.5;
      return isDoneFresh(info.updatedAt, now) ? 1 : 0;
    }
    return STATUS_PRIORITY[info.status] || 0;
  }

  var _byServer = Object.create(null);
  var _sigByServer = Object.create(null);
  var _refetchByInstance = Object.create(null);
  var _tickTimer = null;

  function _stripUpdatedAt(key, value) {
    return key === 'updatedAt' ? undefined : value;
  }

  function _snapshotSignature(snap) {
    return JSON.stringify({
      hasAgents: Boolean(snap && snap.hasAgents),
      serverInstance: (snap && snap.serverInstance) || '',
      panes: (snap && snap.panes) || {},
      windows: (snap && snap.windows) || {},
      sessions: (snap && snap.sessions) || {},
    }, _stripUpdatedAt);
  }

  function _liveSnapshot(serverId) {
    var sid = serverId || 'local';
    var snap = _byServer[sid];
    if (!snap) return null;
    var workspace = global.AppShell && typeof global.AppShell.workspace === 'function'
      ? global.AppShell.workspace(sid)
      : null;
    if (snap.serverInstance && workspace && workspace.instanceId && snap.serverInstance !== workspace.instanceId) {
      var key = sid + '\u0000' + workspace.instanceId;
      if (!_refetchByInstance[key]) {
        _refetchByInstance[key] = true;
        AgentStatus.fetch(sid).then(function (data) {
          if (!data || data.serverInstance !== workspace.instanceId) {
            delete _refetchByInstance[key];
          }
        });
      }
      return null;
    }
    return snap;
  }

  function _notifyUi(emitEvent) {
    if (emitEvent && typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
      try { global.dispatchEvent(new global.CustomEvent('agent-status-changed')); } catch (_) {}
    }
    if (global.AppShell && typeof global.AppShell.render === 'function') {
      global.AppShell.render();
    }
  }

  var AgentStatus = {
    _rank: function (status) {
      return STATUS_PRIORITY[status] || 0;
    },

    setSnapshot: function (serverId, snapshot) {
      var sid = serverId || 'local';
      var next = snapshot && typeof snapshot === 'object'
        ? {
            hasAgents: Boolean(snapshot.hasAgents),
            serverInstance: snapshot.serverInstance || '',
            updatedAt: snapshot.updatedAt || Date.now(),
            panes: snapshot.panes || {},
            windows: snapshot.windows || {},
            sessions: snapshot.sessions || {},
          }
        : { hasAgents: false, serverInstance: '', updatedAt: Date.now(), panes: {}, windows: {}, sessions: {} };
      var nextSig = _snapshotSignature(next);
      if (_byServer[sid] && _sigByServer[sid] === nextSig) {
        _byServer[sid] = next;
        return;
      }
      _byServer[sid] = next;
      _sigByServer[sid] = nextSig;
      _notifyUi(true);
    },

    getSnapshot: function (serverId) {
      return _byServer[serverId || 'local'] || null;
    },

    getPane: function (serverId, paneId) {
      if (!paneId) return null;
      var snap = _liveSnapshot(serverId);
      return (snap && snap.panes && snap.panes[paneId]) || null;
    },

    getSession: function (serverId, session) {
      if (!session) return null;
      var snap = _liveSnapshot(serverId);
      var sessions = snap && snap.sessions;
      if (!sessions) return null;
      if (session.id && sessions[session.id]) return sessions[session.id];
      if (session.name && sessions[session.name]) return sessions[session.name];
      if (session.name) {
        var keys = Object.keys(sessions);
        for (var i = 0; i < keys.length; i += 1) {
          var entry = sessions[keys[i]];
          if (entry && entry.sessionName === session.name) return entry;
        }
      }
      return null;
    },

    getWindow: function (serverId, win) {
      if (!win) return null;
      var snap = _liveSnapshot(serverId);
      var entry = snap && snap.windows && win.id && snap.windows[win.id];
      if (entry) return entry;

      var panes = Array.isArray(win.panes) ? win.panes : [];
      var bestStatus = null;
      var bestRank = -1;
      var primaryAgent = '';
      var primaryKind = '';
      var agentCount = 0;
      var unread = false;

      for (var i = 0; i < panes.length; i += 1) {
        var pane = panes[i];
        var snapPane = snap && snap.panes && pane.id && snap.panes[pane.id];
        var info = snapPane || detectFromPane(pane);
        if (!info) continue;
        if (info.agentType || (info.status && info.status !== 'idle')) agentCount += 1;
        if (info.unread) unread = true;
        var rank = STATUS_PRIORITY[info.status] || 0;
        if (rank > bestRank || (rank === bestRank && !primaryAgent && info.agentType)) {
          bestRank = rank;
          bestStatus = info.status;
          primaryAgent = info.agentType || primaryAgent;
          primaryKind = info.appKind || primaryKind;
        }
      }

      var fallbackPane = panes.find(function (p) { return p.active; }) || panes[0];
      if (!primaryKind && fallbackPane) {
        primaryKind = resolveKind(fallbackPane.command || fallbackPane.name, primaryAgent);
      }
      return {
        windowId: win.id || '',
        status: bestStatus || (primaryAgent ? 'idle' : null),
        appKind: primaryKind || 'shell',
        agentType: primaryAgent,
        agentCount: agentCount,
        unread: unread,
        updatedAt: 0,
      };
    },

    getWindowAgentPanes: function (serverId, win) {
      var snap = _liveSnapshot(serverId);
      var panes = Array.isArray(win && win.panes) ? win.panes : [];
      var result = [];
      for (var i = 0; i < panes.length; i += 1) {
        var pane = panes[i];
        var snapPane = snap && snap.panes && pane.id && snap.panes[pane.id];
        var info = snapPane || detectFromPane(pane);
        if (!info) continue;
        if (!info.agentType && (!info.status || info.status === 'idle')) continue;
        result.push({ pane: pane, info: info });
      }
      var sortNow = Date.now();
      result.sort(function (a, b) {
        var diff = paneSortRank(b.info, sortNow) - paneSortRank(a.info, sortNow);
        if (diff !== 0) return diff;
        return Number(a.pane.index || 0) - Number(b.pane.index || 0);
      });
      return result;
    },

    getAttentionPanes: function (serverId) {
      var sid = serverId || 'local';
      var snap = _liveSnapshot(sid);
      if (!snap || !snap.panes) return [];
      var workspace = global.AppShell && typeof global.AppShell.workspace === 'function'
        ? global.AppShell.workspace(sid)
        : null;
      var locByPane = Object.create(null);
      if (workspace && Array.isArray(workspace.sessions)) {
        workspace.sessions.forEach(function (sess) {
          (sess.windows || []).forEach(function (win) {
            (win.panes || []).forEach(function (p) {
              locByPane[p.id] = {
                session: sess.name,
                sessionId: sess.id,
                windowId: win.id,
                windowIndex: win.index,
                windowName: win.name,
              };
            });
          });
        });
      }
      var list = [];
      Object.keys(snap.panes).forEach(function (paneId) {
        var entry = snap.panes[paneId];
        if (!entry || entry.dismissed || (entry.status !== 'permission' && entry.status !== 'failed')) return;
        var loc = locByPane[paneId] || {};
        list.push(Object.assign({}, entry, loc, { serverId: sid, paneId: paneId }));
      });
      return list;
    },

    fetch: function (serverId) {
      var sid = serverId || 'local';
      if (!global.Api || typeof global.Api.get !== 'function' || typeof global.Api.nodeUrl !== 'function') {
        return Promise.resolve(null);
      }
      return global.Api.get(global.Api.nodeUrl(sid, '/api/agent-status')).then(function (data) {
        if (data && typeof data === 'object') {
          AgentStatus.setSnapshot(sid, data);
        }
        return data;
      }).catch(function () {
        return null;
      });
    },

    acknowledge: function (serverId, target) {
      var sid = serverId || 'local';
      var t = target || {};
      var snap = _byServer[sid];
      if (!snap || !snap.panes) return;

      var workspace = global.AppShell && typeof global.AppShell.workspace === 'function'
        ? global.AppShell.workspace(sid)
        : null;
      var targetPaneIds = Object.create(null);
      if (t.paneId) targetPaneIds[t.paneId] = true;
      if (t.windowId && workspace && Array.isArray(workspace.sessions)) {
        workspace.sessions.forEach(function (sess) {
          (sess.windows || []).forEach(function (win) {
            if (win.id === t.windowId) {
              (win.panes || []).forEach(function (p) { targetPaneIds[p.id] = true; });
            }
          });
        });
      }

      var includeAttention = Boolean(t.includeAttention);
      var changed = false;
      Object.keys(targetPaneIds).forEach(function (pid) {
        var entry = snap.panes[pid];
        if (!entry) return;
        if (entry.status === 'done' && entry.unread) {
          entry.unread = false;
          changed = true;
        } else if (includeAttention && (entry.status === 'permission' || entry.status === 'failed')) {
          entry.unread = false;
          entry.dismissed = true;
          entry.status = 'idle';
          changed = true;
        }
      });

      if (workspace && Array.isArray(workspace.sessions) && snap.windows) {
        workspace.sessions.forEach(function (sess) {
          (sess.windows || []).forEach(function (win) {
            var wEntry = snap.windows[win.id];
            if (!wEntry || !wEntry.unread) return;
            if (t.windowId && win.id !== t.windowId && !((win.panes || []).some(function (p) { return targetPaneIds[p.id]; }))) {
              return;
            }
            var stillUnread = (win.panes || []).some(function (p) {
              var pEntry = snap.panes[p.id];
              return Boolean(pEntry && pEntry.unread);
            });
            if (!stillUnread) {
              wEntry.unread = false;
              changed = true;
            }
          });
        });
      } else if (t.windowId && snap.windows && snap.windows[t.windowId] && snap.windows[t.windowId].unread) {
        snap.windows[t.windowId].unread = false;
        changed = true;
      }

      if (!changed) return;

      // Recompute session unread flags
      if (workspace && Array.isArray(workspace.sessions) && snap.sessions) {
        workspace.sessions.forEach(function (sess) {
          var sEntry = AgentStatus.getSession(sid, sess);
          if (!sEntry) return;
          sEntry.unread = (sess.windows || []).some(function (win) {
            var wEntry = snap.windows && snap.windows[win.id];
            return Boolean(wEntry && wEntry.unread);
          });
        });
      }

      _sigByServer[sid] = _snapshotSignature(snap);
      _notifyUi(true);

      if (global.Api && typeof global.Api.post === 'function' && typeof global.Api.nodeUrl === 'function') {
        var ackPayload = {
          paneId: t.paneId || '',
          windowId: t.windowId || '',
          sessionId: t.sessionId || '',
        };
        if (includeAttention) ackPayload.includeAttention = true;
        global.Api.post(global.Api.nodeUrl(sid, '/api/agent-status/ack'), ackPayload).catch(function () {});
      }
    },

    sendInteractiveReply: function (serverId, payload) {
      var sid = serverId || (global.Api && typeof global.Api.activeServerId === 'function' ? global.Api.activeServerId() : '') || 'local';
      var body = Object.assign({}, payload || {});
      var workspace = global.AppShell && typeof global.AppShell.workspace === 'function'
        ? global.AppShell.workspace(sid)
        : null;
      var snap = _byServer[sid] || null;
      if (!body.serverInstance) {
        var inst = (snap && snap.serverInstance) || (workspace && workspace.instanceId) || '';
        if (inst) body.serverInstance = inst;
      }
      var cleanBody = {};
      Object.keys(body).forEach(function (k) {
        if (body[k] !== undefined && body[k] !== null && body[k] !== '') {
          cleanBody[k] = body[k];
        }
      });
      var url = global.Api && typeof global.Api.nodeUrl === 'function'
        ? global.Api.nodeUrl(sid, '/api/agent-events/interactive-reply')
        : '/api/agent-events/interactive-reply';
      var headers = Object.assign(
        { 'Content-Type': 'application/json' },
        global.Auth && typeof global.Auth.headers === 'function' ? global.Auth.headers() : {}
      );
      if (typeof global.fetch !== 'function') {
        return Promise.resolve({ ok: false, status: 0, code: 'no_fetch', error: '当前环境不支持网络请求' });
      }
      return global.fetch(url, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(cleanBody),
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          var payloadData = data && typeof data === 'object' ? data : {};
          if (res.ok && payloadData.ok !== false && payloadData.success !== false) {
            var nextStatus = payloadData.optimisticStatus || 'working';
            if (cleanBody.paneId) {
              AgentStatus._applyOptimisticStatus(sid, cleanBody.paneId, nextStatus);
            }
            return { ok: true, status: res.status || 200, data: payloadData };
          }
          var errMsg = payloadData.error || '';
          var code = payloadData.code || '';
          if (res.status === 409) {
            if (global.AppShell && typeof global.AppShell.toast === 'function') {
              global.AppShell.toast(errMsg || '该提示已过期或已处理，已刷新状态');
            }
            AgentStatus.fetch(sid);
            return { ok: false, status: 409, code: code || 'stale_prompt', error: errMsg || '该提示已过期或已处理' };
          }
          if (res.status === 422) {
            var guideMsg = errMsg
              ? (errMsg.indexOf('跳转') >= 0 ? errMsg : (errMsg + '，请点击「跳转终端」'))
              : '该 Agent 需在终端中直接回答，请点击「跳转终端」';
            if (global.AppShell && typeof global.AppShell.toast === 'function') {
              global.AppShell.toast(guideMsg);
            }
            AgentStatus.fetch(sid);
            return { ok: false, status: 422, code: code || 'terminal_required', error: errMsg || '该 Agent 需在终端中直接回答', requiresTerminal: true };
          }
          if (global.AppShell && typeof global.AppShell.toast === 'function') {
            global.AppShell.toast(errMsg || '发送回复失败，请重试');
          }
          return { ok: false, status: res.status || 500, code: code || 'error', error: errMsg || '发送回复失败' };
        });
      }).catch(function (err) {
        var msg = (err && err.message) ? ('发送失败：' + err.message) : '发送失败，请检查网络连接';
        if (global.AppShell && typeof global.AppShell.toast === 'function') {
          global.AppShell.toast(msg);
        }
        return { ok: false, status: 0, code: 'network_error', error: msg };
      });
    },

    _applyOptimisticStatus: function (serverId, paneId, nextStatus) {
      var sid = serverId || 'local';
      var snap = _byServer[sid];
      if (!snap || !snap.panes || !paneId || !snap.panes[paneId]) return;
      var entry = snap.panes[paneId];
      var now = Date.now();
      entry.status = nextStatus || 'working';
      entry.interactivePrompt = '';
      entry.interactiveKind = '';
      entry.unread = false;
      entry.updatedAt = now;
      entry.stateStartedAt = now;
      var workspace = global.AppShell && typeof global.AppShell.workspace === 'function'
        ? global.AppShell.workspace(sid)
        : null;
      if (workspace && Array.isArray(workspace.sessions) && snap.windows) {
        workspace.sessions.forEach(function (sess) {
          (sess.windows || []).forEach(function (win) {
            if (!((win.panes || []).some(function (p) { return p && p.id === paneId; }))) return;
            var wEntry = snap.windows[win.id];
            if (!wEntry) return;
            var bestStatus = null;
            var bestRank = -1;
            var anyUnread = false;
            (win.panes || []).forEach(function (p) {
              var pe = snap.panes[p.id];
              if (!pe) return;
              if (pe.unread) anyUnread = true;
              var rank = STATUS_PRIORITY[pe.status] || 0;
              if (rank > bestRank) { bestRank = rank; bestStatus = pe.status; }
            });
            if (bestStatus) wEntry.status = bestStatus;
            wEntry.unread = anyUnread;
            if (bestStatus !== 'permission') wEntry.interactiveKind = '';
          });
        });
      }
      _sigByServer[sid] = _snapshotSignature(snap);
      _notifyUi(true);
    },

    refreshRelativeTimes: function () {
      if (!global.document || typeof global.document.querySelectorAll !== 'function') return;
      var now = Date.now();
      var nodes = global.document.querySelectorAll('[data-ts].agent-row-time, [data-ts].sb-live-time, [data-ts].seam-wing-time, [data-ts].crumb-option-time, [data-ts].ahc-time');
      for (var i = 0; i < nodes.length; i += 1) {
        var el = nodes[i];
        var ts = Number(el.getAttribute('data-ts') || 0);
        if (ts > 0) el.textContent = formatRelativeTime(ts, now);
      }
      var timerNodes = global.document.querySelectorAll('[data-expires-at].agent-child-time');
      for (var t = 0; t < timerNodes.length; t += 1) {
        var tel = timerNodes[t];
        var expAt = Number(tel.getAttribute('data-expires-at') || 0);
        if (expAt > 0) {
          var rem = expAt - now;
          tel.textContent = rem > 0 ? ('剩余 ' + formatDurationCompact(rem, 'round')) : '已到期';
        }
      }
      var doneNodes = global.document.querySelectorAll('.agent-state-ico.is-done.is-read[data-done-expires-at]');
      for (var j = 0; j < doneNodes.length; j += 1) {
        var exp = Number(doneNodes[j].getAttribute('data-done-expires-at') || 0);
        if (exp > 0 && now >= exp) {
          _notifyUi(true);
          break;
        }
      }
    },

    startRelativeTimeTick: function () {
      if (_tickTimer) return;
      if (typeof global.setInterval !== 'function') return;
      _tickTimer = global.setInterval(function () {
        if (global.document && global.document.hidden) return;
        AgentStatus.refreshRelativeTimes();
      }, 30000);
    },

    _reset: function () {
      _byServer = Object.create(null);
      _sigByServer = Object.create(null);
      _refetchByInstance = Object.create(null);
      if (_tickTimer && typeof global.clearInterval === 'function') {
        global.clearInterval(_tickTimer);
      }
      _tickTimer = null;
    },
  };

  function _installWindowFocusPauseHook() {
    var doc = global.document;
    var root = doc && doc.documentElement;
    if (!root || !root.classList || global.__anymuxWindowBlurHookInstalled) return;
    global.__anymuxWindowBlurHookInstalled = true;
    var setBlurred = function (blurred) {
      root.classList.toggle('is-window-blurred', Boolean(blurred));
    };
    if (doc.visibilityState === 'hidden') setBlurred(true);
    if (typeof global.addEventListener === 'function') {
      global.addEventListener('blur', function () { setBlurred(true); });
      global.addEventListener('focus', function () {
        if (!doc.hidden) setBlurred(false);
      });
    }
    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', function () {
        if (doc.hidden) {
          setBlurred(true);
        } else if (typeof doc.hasFocus !== 'function' || doc.hasFocus()) {
          setBlurred(false);
        }
      });
      doc.addEventListener('anymux-native-activity', function (event) {
        var state = event && event.detail && event.detail.state;
        if (state === 'active') setBlurred(false);
        else if (state === 'passive' || state === 'hidden') setBlurred(true);
      });
    }
  }
  _installWindowFocusPauseHook();

  var STAR_SVG = '<svg class="iq-star-svg" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false"><path d="M8 1.6l1.95 4.02 4.43.62-3.22 3.1.78 4.41L8 11.64 4.06 13.75l.78-4.41-3.22-3.1 4.43-.62L8 1.6z"/></svg>';

  function mountInteractivePrompt(container, options) {
    if (!container || !options || !options.parsed) return null;
    var doc = container.ownerDocument || global.document;
    var parsed = options.parsed;
    var serverId = options.serverId || (global.Api && typeof global.Api.activeServerId === 'function' ? global.Api.activeServerId() : '') || 'local';
    var paneId = options.paneId || '';
    var compact = Boolean(options.compact);
    var showFreeform = options.showFreeform !== false;
    var draft = options.draftState || { step: 0, selections: [], freeformText: '' };
    if (!Array.isArray(draft.selections)) draft.selections = [];
    var inFlight = false;
    var inputFocused = false;

    function setBusy(busy, activeBtn) {
      inFlight = busy;
      var controls = container.querySelectorAll('button, input');
      for (var i = 0; i < controls.length; i += 1) {
        controls[i].disabled = busy;
      }
      if (activeBtn) {
        activeBtn.classList.toggle('is-sending', busy);
      }
    }

    function showTerminalJumpGuide() {
      if (typeof options.onJump !== 'function') return;
      if (container.querySelector('.iq-terminal-jump-btn')) return;
      var bar = doc.createElement('div');
      bar.className = 'iq-terminal-guide';
      var jumpBtn = doc.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'iq-btn is-primary iq-terminal-jump-btn';
      jumpBtn.textContent = '跳转终端';
      jumpBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        options.onJump();
      });
      bar.appendChild(jumpBtn);
      container.appendChild(bar);
    }

    function dispatchReply(extraPayload, activeBtn) {
      if (inFlight || !paneId) return Promise.resolve({ ok: false });
      setBusy(true, activeBtn);
      var req = Object.assign({
        paneId: paneId,
        serverInstance: options.serverInstance || undefined,
        baselineUpdatedAt: options.baselineUpdatedAt || undefined,
        baselineStateStartedAt: options.baselineStateStartedAt || undefined,
      }, extraPayload);
      return AgentStatus.sendInteractiveReply(serverId, req).then(function (res) {
        if (res && res.ok) {
          if (typeof options.onSuccess === 'function') options.onSuccess(res);
          return res;
        }
        if (container.isConnected) {
          setBusy(false, activeBtn);
          if (res && res.requiresTerminal) {
            showTerminalJumpGuide();
          }
        }
        if (typeof options.onError === 'function') options.onError(res);
        return res;
      });
    }

    function buildNormalizedSelections(questions) {
      var list = [];
      for (var i = 0; i < questions.length; i += 1) {
        var s = draft.selections[i] || {};
        var indices = Array.isArray(s.indices)
          ? s.indices.filter(function (n) { return Number.isInteger(n) && n >= 0; })
          : [];
        var other = typeof s.other === 'string' ? s.other.trim() : '';
        var entry = { indices: indices };
        if (other) entry.other = other;
        list.push(entry);
      }
      return list;
    }

    function render() {
      if (inputFocused) {
        inputFocused = false;
        if (typeof options.onFocusChange === 'function') options.onFocusChange(false);
      }
      container.textContent = '';
      var root = doc.createElement('div');
      root.className = 'iq-surface is-kind-' + parsed.kind + (compact ? ' is-compact' : '');
      root.addEventListener('click', function (ev) { ev.stopPropagation(); });

      if (parsed.requiresTerminal) {
        if (parsed.summary) {
          var tMsg = doc.createElement('div');
          tMsg.className = 'iq-desc';
          tMsg.textContent = parsed.summary;
          root.appendChild(tMsg);
        }
        var tAct = doc.createElement('div');
        tAct.className = 'iq-actions';
        var tJump = doc.createElement('button');
        tJump.type = 'button';
        tJump.className = 'iq-btn is-primary iq-terminal-jump-btn';
        tJump.textContent = '跳转终端';
        tJump.addEventListener('click', function (ev) {
          ev.stopPropagation();
          if (typeof options.onJump === 'function') options.onJump();
        });
        tAct.appendChild(tJump);
        root.appendChild(tAct);
        container.appendChild(root);
        return;
      }

      if (parsed.kind === 'question' && Array.isArray(parsed.questions) && parsed.questions.length > 0) {
        var questions = parsed.questions;
        var total = questions.length;
        var step = Math.max(0, Math.min(Number(draft.step || 0), total - 1));
        draft.step = step;
        var q = questions[step];
        var curSel = draft.selections[step] || { indices: [], other: '' };
        if (!Array.isArray(curSel.indices)) curSel.indices = [];
        draft.selections[step] = curSel;

        var qHead = doc.createElement('div');
        qHead.className = 'iq-q-head';
        if (step > 0) {
          var backBtn = doc.createElement('button');
          backBtn.type = 'button';
          backBtn.className = 'iq-step-back';
          backBtn.textContent = '‹';
          backBtn.title = '上一题';
          backBtn.setAttribute('aria-label', '上一题');
          backBtn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            draft.step = Math.max(0, step - 1);
            render();
          });
          qHead.appendChild(backBtn);
        }
        var qText = doc.createElement('div');
        qText.className = 'iq-q-text';
        qText.textContent = q.question;
        qHead.appendChild(qText);
        if (total > 1) {
          var stepMeta = doc.createElement('span');
          stepMeta.className = 'iq-q-step';
          stepMeta.textContent = (step + 1) + '/' + total;
          qHead.appendChild(stepMeta);
        }
        root.appendChild(qHead);

        if (q.options && q.options.length > 0) {
          var optList = doc.createElement('div');
          optList.className = 'iq-options';
          optList.setAttribute('role', 'group');
          optList.setAttribute('aria-label', q.question);
          q.options.forEach(function (opt) {
            var isSelected = curSel.indices.indexOf(opt.index) >= 0;
            var btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'iq-opt'
              + (opt.recommended ? ' is-recommended' : '')
              + (isSelected ? ' is-selected' : '');
            btn.dataset.optIndex = String(opt.index);
            if (q.multiSelect) btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

            if (q.multiSelect) {
              var box = doc.createElement('span');
              box.className = 'iq-check';
              box.setAttribute('aria-hidden', 'true');
              box.textContent = isSelected ? '✓' : '';
              btn.appendChild(box);
            } else if (opt.recommended) {
              var starWrap = doc.createElement('span');
              starWrap.className = 'iq-star';
              starWrap.title = '推荐';
              starWrap.innerHTML = STAR_SVG;
              btn.appendChild(starWrap);
            }

            var bodyWrap = doc.createElement('span');
            bodyWrap.className = 'iq-opt-body';
            var lbl = doc.createElement('span');
            lbl.className = 'iq-opt-label';
            lbl.textContent = opt.label;
            bodyWrap.appendChild(lbl);
            if (opt.description) {
              var descEl = doc.createElement('span');
              descEl.className = 'iq-opt-desc';
              descEl.textContent = opt.description;
              bodyWrap.appendChild(descEl);
            }
            btn.appendChild(bodyWrap);

            if (q.multiSelect && opt.recommended) {
              var recStar = doc.createElement('span');
              recStar.className = 'iq-star';
              recStar.title = '推荐';
              recStar.innerHTML = STAR_SVG;
              btn.appendChild(recStar);
            }

            btn.addEventListener('click', function (ev) {
              ev.stopPropagation();
              if (inFlight) return;
              if (q.multiSelect) {
                var pos = curSel.indices.indexOf(opt.index);
                if (pos >= 0) curSel.indices.splice(pos, 1);
                else curSel.indices.push(opt.index);
                curSel.indices.sort(function (a, b) { return a - b; });
                render();
                return;
              }
              draft.selections[step] = { indices: [opt.index] };
              if (step < total - 1) {
                draft.step = step + 1;
                render();
                return;
              }
              dispatchReply({
                kind: 'question',
                selections: buildNormalizedSelections(questions),
              }, btn);
            });
            optList.appendChild(btn);
          });
          root.appendChild(optList);
        }

        if (q.multiSelect) {
          var multiBar = doc.createElement('div');
          multiBar.className = 'iq-actions iq-multi-bar';
          var confirmBtn = doc.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'iq-btn is-primary iq-multi-submit';
          confirmBtn.textContent = step < total - 1 ? '下一步' : '确认提交';
          var hasPick = curSel.indices.length > 0 || Boolean((curSel.other || '').trim());
          confirmBtn.disabled = !hasPick;
          confirmBtn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            if (inFlight) return;
            if (step < total - 1) {
              draft.step = step + 1;
              render();
              return;
            }
            dispatchReply({
              kind: 'question',
              selections: buildNormalizedSelections(questions),
            }, confirmBtn);
          });
          multiBar.appendChild(confirmBtn);
          root.appendChild(multiBar);
        }

        if (showFreeform && q.allowOther !== false) {
          var form = doc.createElement('form');
          form.className = 'iq-freeform';
          var input = doc.createElement('input');
          input.type = 'text';
          input.className = 'iq-input';
          input.placeholder = '输入回复…';
          input.setAttribute('aria-label', '自定义回复');
          if (curSel.other) input.value = curSel.other;
          input.addEventListener('input', function () {
            curSel.other = input.value;
            if (q.multiSelect) {
              var submitMulti = root.querySelector('.iq-multi-submit');
              if (submitMulti) submitMulti.disabled = curSel.indices.length === 0 && !input.value.trim();
            }
          });
          input.addEventListener('focus', function () {
            inputFocused = true;
            if (typeof options.onFocusChange === 'function') options.onFocusChange(true);
          });
          input.addEventListener('blur', function () {
            if (!inputFocused) return;
            inputFocused = false;
            if (typeof options.onFocusChange === 'function') options.onFocusChange(false);
          });
          var sendBtn = doc.createElement('button');
          sendBtn.type = 'submit';
          sendBtn.className = 'iq-btn is-primary iq-send-btn';
          sendBtn.textContent = step < total - 1 ? '下一步' : '发送';
          form.appendChild(input);
          form.appendChild(sendBtn);
          form.addEventListener('submit', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            if (inFlight) return;
            var txt = input.value.trim();
            if (!txt && curSel.indices.length === 0) return;
            curSel.other = txt;
            if (step < total - 1) {
              draft.step = step + 1;
              render();
              return;
            }
            var replyPayload = {
              kind: 'question',
              selections: buildNormalizedSelections(questions),
            };
            if (txt) replyPayload.text = txt;
            dispatchReply(replyPayload, sendBtn);
          });
          root.appendChild(form);
        }
      } else if (parsed.kind === 'approval' || parsed.kind === 'plan') {
        var box = doc.createElement('div');
        box.className = 'iq-approval-box';
        if (parsed.tool) {
          var toolBadge = doc.createElement('span');
          toolBadge.className = 'iq-tool-badge';
          toolBadge.textContent = parsed.tool;
          box.appendChild(toolBadge);
        }
        var apText = parsed.command || parsed.summary || '';
        if (apText) {
          var cmdEl = doc.createElement('span');
          var isCmd = /bash|shell|cmd|command|exec|terminal|run/i.test(parsed.tool || '');
          cmdEl.className = 'iq-approval-cmd' + (isCmd ? ' is-mono' : '');
          cmdEl.textContent = apText;
          box.appendChild(cmdEl);
        }
        if (box.childNodes.length > 0) root.appendChild(box);
        var actRow = doc.createElement('div');
        actRow.className = 'iq-actions';
        var allowBtn = doc.createElement('button');
        allowBtn.type = 'button';
        allowBtn.className = 'iq-btn is-primary';
        allowBtn.dataset.decision = 'allow';
        allowBtn.textContent = '允许';
        allowBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          dispatchReply({ kind: 'approval', decision: 'allow' }, allowBtn);
        });
        var denyBtn = doc.createElement('button');
        denyBtn.type = 'button';
        denyBtn.className = 'iq-btn is-deny';
        denyBtn.dataset.decision = 'deny';
        denyBtn.textContent = '拒绝';
        denyBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          dispatchReply({ kind: 'approval', decision: 'deny' }, denyBtn);
        });
        actRow.appendChild(allowBtn);
        actRow.appendChild(denyBtn);
        root.appendChild(actRow);
      } else if (parsed.kind === 'trust' || parsed.kind === 'menu') {
        if (parsed.description) {
          var dEl = doc.createElement('div');
          dEl.className = 'iq-desc';
          dEl.textContent = parsed.description;
          root.appendChild(dEl);
        }
        var choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        if (choices.length > 0) {
          var chWrap = doc.createElement('div');
          chWrap.className = parsed.kind === 'trust' ? 'iq-actions' : 'iq-menu-choices';
          choices.forEach(function (ch) {
            var chBtn = doc.createElement('button');
            chBtn.type = 'button';
            chBtn.className = 'iq-btn'
              + (ch.primary ? ' is-primary' : '')
              + (ch.danger ? ' is-deny' : '');
            chBtn.dataset.choiceSend = ch.send;
            chBtn.textContent = ch.label;
            chBtn.addEventListener('click', function (ev) {
              ev.stopPropagation();
              dispatchReply({ kind: parsed.replyKind || parsed.kind, choiceSend: ch.send }, chBtn);
            });
            chWrap.appendChild(chBtn);
          });
          root.appendChild(chWrap);
        }
      }

      container.appendChild(root);
    }

    render();
    return { rerender: render };
  }

  global.AgentIcons = {
    DONE_FRESH_MS: DONE_FRESH_MS,
    isDoneFresh: isDoneFresh,
    resolveKind: resolveKind,
    isAgentKind: isAgentKind,
    isShellCommand: isShellCommand,
    appIcon: appIcon,
    statusIcon: statusIcon,
    syncSpinnerPhases: syncSpinnerPhases,
    labelOf: labelOf,
    stripTitle: stripTitle,
    isSafeMenuKey: isSafeMenuKey,
    sanitizePreviewText: sanitizePreviewText,
    formatDurationCompact: formatDurationCompact,
    isOpaqueSubagentId: isOpaqueSubagentId,
    cleanSubagentName: cleanSubagentName,
    formatSubagentToolVerb: formatSubagentToolVerb,
    formatChildRows: formatChildRows,
    parseInteractivePrompt: parseInteractivePrompt,
    mountInteractivePrompt: mountInteractivePrompt,
    inferInteractiveKind: inferInteractiveKind,
    formatInteractivePrompt: formatInteractivePrompt,
    formatShortModel: formatShortModel,
    formatRelativeTime: formatRelativeTime,
    detectFromPane: detectFromPane,
  };
  global.AgentStatus = AgentStatus;
})(typeof window !== 'undefined' ? window : globalThis);
