import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { classifyInteractiveKind } from './agent-hooks/interactive-tool.js';
import {
  AGENT_STATUS_STALE_AFTER_MS,
  ANTIGRAVITY_PARENT_WAKE_GRACE_MS,
  formatNoUpdateLabel,
} from './agent-hooks/lifecycle-rules.js';

export { AGENT_STATUS_STALE_AFTER_MS };

const execFileAsync = promisify(execFile);

export const AGENT_STATES = Object.freeze([
  'permission',
  'failed',
  'working',
  'monitoring',
  'unconfirmed',
  'interrupted',
  'done',
  'idle',
]);

export const STATUS_PRIORITY = Object.freeze({
  permission: 7,
  failed: 6,
  working: 5,
  monitoring: 4,
  unconfirmed: 3,
  interrupted: 2,
  done: 1,
  idle: 0,
});

export const SHELL_COMMANDS = new Set([
  'zsh',
  'bash',
  'sh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'nu',
  'nushell',
  'pwsh',
  'powershell',
  'cmd',
  'login',
]);

const AGENT_ALIASES = new Map([
  ['claude', 'claude'],
  ['claude-code', 'claude'],
  ['claudecode', 'claude'],
  ['claude-agent-teams', 'claude-agent-teams'],
  ['openclaude', 'openclaude'],
  ['codex', 'codex'],
  ['codex-cli', 'codex'],
  ['openai-codex', 'codex'],
  ['grok', 'grok'],
  ['copilot', 'copilot'],
  ['gh-copilot', 'copilot'],
  ['github-copilot', 'copilot'],
  ['opencode', 'opencode'],
  ['open-code', 'opencode'],
  ['opencode2', 'opencode2'],
  ['mimo', 'mimo-code'],
  ['mimo-code', 'mimo-code'],
  ['ante', 'ante'],
  ['trae', 'trae'],
  ['traecli', 'trae'],
  ['trae-cli', 'trae'],
  ['muse', 'muse'],
  ['dsh', 'dsh'],
  ['dsh-tui', 'dsh'],
  ['dst', 'dsh'],
  ['dsb', 'dsh'],
  ['deepseek', 'dsh'],
  ['deepseek-harness', 'dsh'],
  ['qoder', 'qoder'],
  ['qodercli', 'qoder'],
  ['qoder-cn', 'qoder-cn'],
  ['qoderclicn', 'qoder-cn'],
  ['qodercn', 'qoder-cn'],
  ['zcode', 'zcode'],
  ['zcode-cli', 'zcode'],
  ['pi', 'pi'],
  ['omp', 'omp'],
  ['oh-my-pi', 'omp'],
  ['prime-agent', 'prime-agent'],
  ['gemini', 'gemini'],
  ['gemini-cli', 'gemini'],
  ['antigravity', 'antigravity'],
  ['agy', 'antigravity'],
  ['antigravity-cli', 'antigravity'],
  ['aider', 'aider'],
  ['goose', 'goose'],
  ['amp', 'amp'],
  ['kilo', 'kilo'],
  ['kilocode', 'kilo'],
  ['kiro', 'kiro'],
  ['kiro-cli', 'kiro'],
  ['crush', 'crush'],
  ['charm', 'crush'],
  ['aug', 'aug'],
  ['auggie', 'aug'],
  ['autohand', 'autohand'],
  ['autohand-code', 'autohand'],
  ['cline', 'cline'],
  ['codebuff', 'codebuff'],
  ['freebuff', 'freebuff'],
  ['command-code', 'command-code'],
  ['continue', 'continue'],
  ['cn', 'continue'],
  ['continue-cli', 'continue'],
  ['cursor', 'cursor'],
  ['cursor-agent', 'cursor'],
  ['droid', 'droid'],
  ['factory', 'droid'],
  ['factory-droid', 'droid'],
  ['kimi', 'kimi'],
  ['kimi-code', 'kimi'],
  ['kimi-cli', 'kimi'],
  ['mistral-vibe', 'mistral-vibe'],
  ['vibe', 'mistral-vibe'],
  ['qwen', 'qwen-code'],
  ['qwen-code', 'qwen-code'],
  ['rovo', 'rovo'],
  ['rovodev', 'rovo'],
  ['rovo-dev', 'rovo'],
  ['hermes', 'hermes'],
  ['devin', 'devin'],
  ['openclaw', 'openclaw'],
  ['codebuddy', 'codebuddy'],
  ['cbc', 'codebuddy'],
  ['jcode', 'jcode'],
  ['roo', 'roo'],
  ['roocode', 'roo'],
  ['windsurf', 'windsurf'],
]);

const RUNTIME_WRAPPERS = new Set([
  'node',
  'nodejs',
  'bun',
  'deno',
  'tsx',
  'ts-node',
  'npx',
  'python',
  'python3',
  'python2',
  'uv',
  'uvx',
  'ruby',
  'env',
  'bash',
  'sh',
]);

const SCOPED_PACKAGE_PATTERNS = [
  { agent: 'claude', re: /@anthropic-ai\/claude-code/i },
  { agent: 'codex', re: /@openai\/codex/i },
  { agent: 'gemini', re: /@google\/gemini-cli/i },
  { agent: 'dsh', re: /@deepseek-ai\/dsh/i },
  { agent: 'qwen-code', re: /@qwen-code\/qwen-code/i },
  { agent: 'amp', re: /@sourcegraph\/amp/i },
];

const COMMAND_LINE_PATTERNS = [
  { agent: 'claude-agent-teams', re: /(?:^|[\/\s"'=])claude-agent-teams(?:\s|$|["'\/@:])/i },
  { agent: 'openclaude', re: /(?:^|[\/\s"'=])openclaude(?:\s|$|["'\/@:])/i },
  { agent: 'claude', re: /(?:^|[\/\s"'=])(?:claude-code|@anthropic-ai\/claude-code|claude)(?:\s|$|["'\/@:])/i },
  { agent: 'codex', re: /(?:^|[\/\s"'=])(?:@openai\/codex|openai-codex|codex-cli|codex)(?:\s|$|["'\/@:])/i },
  { agent: 'qoder-cn', re: /(?:^|[\/\s"'=])(?:qoderclicn|qodercn)(?:\s|$|["'\/@:])/i },
  { agent: 'qoder', re: /(?:^|[\/\s"'=])(?:qodercli|qoder)(?:\s|$|["'\/@:])/i },
  { agent: 'gemini', re: /(?:^|[\/\s"'=])(?:@google\/gemini-cli|gemini-cli|gemini)(?:\s|$|["'\/@:])/i },
  { agent: 'antigravity', re: /(?:^|[\/\s"'=])antigravity(?:-cli)?(?:\s|$|["'\/@:])/i },
  { agent: 'opencode2', re: /(?:^|[\/\s"'=])opencode2(?:\s|$|["'\/@:])/i },
  { agent: 'opencode', re: /(?:^|[\/\s"'=])(?:opencode|sst\/opencode)(?:\s|$|["'\/@:])/i },
  { agent: 'dsh', re: /(?:^|[\/\s"'=])(?:@deepseek-ai\/dsh|dsh-tui)(?:\s|$|["'\/@:])/i },
  { agent: 'trae', re: /(?:^|[\/\s"'=])traecli(?:\s|$|["'\/@:])/i },
  { agent: 'cursor', re: /(?:^|[\/\s"'=])cursor-agent(?:\s|$|["'\/@:])/i },
  { agent: 'aider', re: /(?:^|[\/\s"'=])aider(?:\s|$|["'\/@:])/i },
  { agent: 'goose', re: /(?:^|[\/\s"'=])goose(?:\s|$|["'\/@:])/i },
  { agent: 'amp', re: /(?:^|[\/\s"'=])@sourcegraph\/amp(?:\s|$|["'\/@:])/i },
  { agent: 'kiro', re: /(?:^|[\/\s"'=])(?:kiro-cli|kiro)(?:\s|$|["'\/@:])/i },
  { agent: 'kilo', re: /(?:^|[\/\s"'=])kilocode(?:\s|$|["'\/@:])/i },
  { agent: 'droid', re: /(?:^|[\/\s"'=])(?:droid|factory-droid)(?:\s|$|["'\/@:])/i },
  { agent: 'copilot', re: /(?:^|[\/\s"'=])(?:gh-copilot|copilot)(?:\s|$|["'\/@:])/i },
  { agent: 'cline', re: /(?:^|[\/\s"'=])cline(?:\s|$|["'\/@:])/i },
  { agent: 'codebuddy', re: /(?:^|[\/\s"'=])codebuddy(?:\s|$|["'\/@:])/i },
  { agent: 'codebuff', re: /(?:^|[\/\s"'=])codebuff(?:\s|$|["'\/@:])/i },
  { agent: 'freebuff', re: /(?:^|[\/\s"'=])freebuff(?:\s|$|["'\/@:])/i },
  { agent: 'command-code', re: /(?:^|[\/\s"'=])command-code(?:\s|$|["'\/@:])/i },
  { agent: 'prime-agent', re: /(?:^|[\/\s"'=])prime-agent(?:\s|$|["'\/@:])/i },
  { agent: 'autohand', re: /(?:^|[\/\s"'=])autohand(?:\s|$|["'\/@:])/i },
  { agent: 'aug', re: /(?:^|[\/\s"'=])auggie(?:\s|$|["'\/@:])/i },
  { agent: 'mistral-vibe', re: /(?:^|[\/\s"'=])mistral-vibe(?:\s|$|["'\/@:])/i },
  { agent: 'qwen-code', re: /(?:^|[\/\s"'=])qwen-code(?:\s|$|["'\/@:])/i },
  { agent: 'openclaw', re: /(?:^|[\/\s"'=])openclaw(?:\s|$|["'\/@:])/i },
  { agent: 'hermes', re: /(?:^|[\/\s"'=])hermes(?:\s|$|["'\/@:])/i },
  { agent: 'devin', re: /(?:^|[\/\s"'=])devin(?:\s|$|["'\/@:])/i },
  { agent: 'jcode', re: /(?:^|[\/\s"'=])jcode(?:\s|$|["'\/@:])/i },
  { agent: 'zcode', re: /(?:^|[\/\s"'=])zcode(?:-cli)?(?:\s|$|["'\/@:])/i },
  { agent: 'mimo-code', re: /(?:^|[\/\s"'=])mimo-code(?:\s|$|["'\/@:])/i },
  { agent: 'omp', re: /(?:^|[\/\s"'=])oh-my-pi(?:\s|$|["'\/@:])/i },
  { agent: 'grok', re: /(?:^|[\/\s"'=])grok(?:\s|$|["'\/@:])/i },
  { agent: 'kimi', re: /(?:^|[\/\s"'=])kimi(?:-code|-cli)?(?:\s|$|["'\/@:])/i },
];

const TITLE_AGENT_PATTERNS = [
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

const TOOL_GROUPS = [
  { kind: 'editor', cmds: ['vim', 'nvim', 'vi', 'nano', 'hx', 'helix', 'emacs', 'micro'] },
  { kind: 'ssh', cmds: ['ssh', 'mosh', 'scp', 'sftp'] },
  { kind: 'python', cmds: ['python', 'python3', 'python2', 'ipython', 'uv', 'pytest', 'pip', 'pip3', 'poetry'] },
  { kind: 'node', cmds: ['node', 'bun', 'deno', 'tsx', 'ts-node', 'npm', 'pnpm', 'yarn', 'npx'] },
  { kind: 'git', cmds: ['git', 'lazygit', 'tig', 'gh', 'gitui'] },
  { kind: 'container', cmds: ['docker', 'kubectl', 'k9s', 'podman', 'helm', 'compose'] },
  { kind: 'monitor', cmds: ['htop', 'btop', 'top', 'btm', 'glances', 'nvitop'] },
  { kind: 'rust', cmds: ['cargo', 'rustc', 'rustup'] },
  { kind: 'go', cmds: ['go', 'dlv'] },
  { kind: 'build', cmds: ['make', 'cmake', 'just', 'ninja', 'bazel'] },
  { kind: 'network', cmds: ['curl', 'wget', 'http', 'xh', 'nc', 'socat'] },
  { kind: 'db', cmds: ['psql', 'mysql', 'sqlite3', 'redis-cli', 'mongosh'] },
];

const TOOL_KIND_MAP = new Map();
for (const group of TOOL_GROUPS) {
  for (const cmd of group.cmds) {
    TOOL_KIND_MAP.set(cmd, group.kind);
  }
}

const SPINNER_CHAR_RE = /[\u2801-\u28FF◐◓◑◒◴◵◶◷]/u;
const ATTENTION_CHAR_RE = /[⏸⚠❓✋🔔🔐]/u;
const DONE_CHAR_RE = /[✓✔✅]/u;
const FAILED_CHAR_RE = /[✗✘❌⨯]/u;
const INTERRUPTED_CHAR_RE = /[⏹⊘]/u;

const LEADING_DECORATION_RE = /^[\s\u2800-\u28FF⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒◴◵◶◷⣾⣽⣻⢿⡿⣟⣯⣷✳✶✻✽✦✧✺✹✸✷✵✴⏸⚠❓✋🔔🔐✓✔✅✗✘❌⨯⏹⊘·•›>\-|:]+/u;
const TITLE_PERMISSION_RE = /\b(?:permission|action\s+required|input\s+required|approval\s+required|requires\s+approval|needs\s+(?:your\s+)?(?:confirmation|attention|input|response)|waiting\s+for\s+(?:input|user|approval)|confirm(?:ation)?)\b/i;
const TITLE_FAILED_RE = /^(?:error|failed)\s*[:\-]|(?:\bfailed\b|\berror\b).*$/i;
const TITLE_INTERRUPTED_RE = /\b(?:interrupted|cancelled|canceled|aborted)\b/i;
const TITLE_DONE_RE = /\b(?:done|completed|finished|ready)\b/i;

const ACTIVE_AGENT_STATES = new Set(['working', 'permission', 'monitoring', 'unconfirmed']);
const UNREAD_AGENT_STATES = new Set(['done', 'permission', 'failed', 'interrupted']);
const HOOK_GRACE_MS = 5_000;
const PROCESS_CACHE_DEFAULT_TTL_MS = 1_500;
export const DONE_FRESH_MS = 30 * 60 * 1000;

let processTableCache = {
  at: 0,
  map: new Map(),
};

export function rankAgentStatus(status) {
  if (!status || typeof status !== 'string') return 0;
  return STATUS_PRIORITY[status] ?? 0;
}

export function commandBasename(cmd) {
  if (!cmd) return '';
  const raw = String(cmd).trim();
  if (!raw) return '';
  const token = raw.split(/\s+/)[0];
  const base = token.split(/[\\/]+/).filter(Boolean).pop() || '';
  return base.replace(/^-+/, '').replace(/\.exe$/i, '').toLowerCase();
}

export function isShellCommand(cmd) {
  const base = commandBasename(cmd);
  if (!base) return true;
  return SHELL_COMMANDS.has(base);
}

export function normalizeAgentType(name) {
  if (!name || typeof name !== 'string') return '';
  const clean = name.trim().toLowerCase().replace(/[_\s]+/g, '-');
  return AGENT_ALIASES.get(clean) || '';
}

export function matchAgentFromCommand(cmd) {
  const base = commandBasename(cmd);
  if (!base) return '';
  return normalizeAgentType(base);
}

function tokenizeCommandLine(cmdLine) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmdLine)) !== null) {
    const val = m[1] ?? m[2] ?? m[3] ?? '';
    if (val) tokens.push(val);
    if (tokens.length >= 16) break;
  }
  return tokens;
}

function stripScriptExt(name) {
  return String(name || '').replace(/\.(?:m?js|cjs|tsx?|mts|py|sh|rb|exe)$/i, '');
}

export function matchAgentFromCommandLine(cmdLine) {
  if (!cmdLine || typeof cmdLine !== 'string') return '';
  const direct = matchAgentFromCommand(cmdLine);
  if (direct) return direct;

  const tokens = tokenizeCommandLine(cmdLine);
  if (tokens.length > 0) {
    const firstBase = commandBasename(tokens[0]);
    if (firstBase === 'acli' && tokens.some((tok) => /^rovodev$/i.test(tok))) {
      return 'rovo';
    }
    if (RUNTIME_WRAPPERS.has(firstBase)) {
      let skipNext = false;
      for (let i = 1; i < Math.min(tokens.length, 8); i += 1) {
        const tok = tokens[i];
        if (skipNext) {
          skipNext = false;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
        if (tok === '--') continue;
        if (tok === '-m' || tok === '--module') {
          const mod = tokens[i + 1];
          if (mod) {
            const modBase = stripScriptExt(commandBasename(mod));
            const modAgent = normalizeAgentType(modBase);
            if (modAgent) return modAgent;
          }
          skipNext = true;
          continue;
        }
        if (tok === '-e' || tok === '-c') break;
        if (tok === '-r' || tok === '--require' || tok === '--import' || tok === '--loader' || tok === '--profile') {
          skipNext = true;
          continue;
        }
        if (tok.startsWith('-')) continue;

        for (const { agent, re } of SCOPED_PACKAGE_PATTERNS) {
          if (re.test(tok)) return agent;
        }
        const scriptStem = stripScriptExt(commandBasename(tok));
        const scriptAgent = normalizeAgentType(scriptStem);
        if (scriptAgent) return scriptAgent;
        // Stop at the first positional script path so script arguments are not misread as agent binaries
        break;
      }
    }
  }

  for (const { agent, re } of COMMAND_LINE_PATTERNS) {
    if (re.test(cmdLine)) return agent;
  }
  return '';
}

export function resolveAppKind(command, agentType = '') {
  const normalizedAgent = normalizeAgentType(agentType);
  if (normalizedAgent) return normalizedAgent;
  const matchedAgent = matchAgentFromCommand(command);
  if (matchedAgent) return matchedAgent;
  const base = commandBasename(command);
  if (!base || SHELL_COMMANDS.has(base)) return 'shell';
  return TOOL_KIND_MAP.get(base) || base;
}

export function parseProcessTable(stdout) {
  const map = new Map();
  if (!stdout || typeof stdout !== 'string') return map;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const stat = match[3];
    const command = match[4].trim();
    if (!Number.isFinite(pid) || pid <= 0) continue;
    map.set(pid, {
      pid,
      ppid: Number.isFinite(ppid) ? ppid : 0,
      stat,
      foreground: stat.includes('+'),
      command,
      basename: commandBasename(command),
    });
  }
  return map;
}

export function _resetProcessCache() {
  processTableCache = { at: 0, map: new Map() };
}

export async function scanProcessTable({ ttlMs = PROCESS_CACHE_DEFAULT_TTL_MS, force = false, runner } = {}) {
  if (process.platform === 'win32' && !runner) {
    return new Map();
  }
  const now = Date.now();
  if (!force && ttlMs > 0 && now - processTableCache.at < ttlMs) {
    return processTableCache.map;
  }
  try {
    const stdout = runner
      ? await runner()
      : (await execFileAsync('ps', ['-ww', '-eo', 'pid=,ppid=,stat=,command='], {
          timeout: 2000,
          maxBuffer: 4 * 1024 * 1024,
        })).stdout;
    const map = parseProcessTable(stdout);
    processTableCache = { at: now, map };
    return map;
  } catch {
    return processTableCache.map;
  }
}

export function buildProcessChildrenMap(processMap) {
  const childrenByPpid = new Map();
  if (!(processMap instanceof Map) || processMap.size === 0) {
    return childrenByPpid;
  }
  for (const proc of processMap.values()) {
    if (proc.ppid <= 0 || proc.pid === proc.ppid) continue;
    let list = childrenByPpid.get(proc.ppid);
    if (!list) {
      list = [];
      childrenByPpid.set(proc.ppid, list);
    }
    list.push(proc);
  }
  return childrenByPpid;
}

export function resolvePaneAgentFromProcesses(panePid, processMap, prebuiltChildrenByPpid = null) {
  const rootPid = Number(panePid);
  if (!Number.isFinite(rootPid) || rootPid <= 0 || !(processMap instanceof Map) || processMap.size === 0) {
    return null;
  }

  const rootProc = processMap.get(rootPid);
  if (rootProc) {
    const rootAgent = matchAgentFromCommand(rootProc.basename) || matchAgentFromCommandLine(rootProc.command);
    if (rootAgent) {
      return {
        agentType: rootAgent,
        pid: rootProc.pid,
        command: rootProc.basename,
        commandLine: rootProc.command,
        foreground: rootProc.foreground,
      };
    }
  }

  const childrenByPpid = prebuiltChildrenByPpid instanceof Map
    ? prebuiltChildrenByPpid
    : buildProcessChildrenMap(processMap);

  const visited = new Set([rootPid]);
  const queue = (childrenByPpid.get(rootPid) || []).map((proc) => ({ proc, depth: 1 }));
  let best = null;

  for (let head = 0; head < queue.length; head += 1) {
    const { proc, depth } = queue[head];
    if (visited.has(proc.pid)) continue;
    visited.add(proc.pid);

    const directAgent = matchAgentFromCommand(proc.basename);
    const cliAgent = directAgent || matchAgentFromCommandLine(proc.command);
    if (cliAgent) {
      const score = (proc.foreground ? 100 : 0) + (directAgent ? 20 : 10) - depth;
      if (!best || score > best.score) {
        best = {
          score,
          agentType: cliAgent,
          pid: proc.pid,
          command: proc.basename,
          commandLine: proc.command,
          foreground: proc.foreground,
        };
      }
    }

    const children = childrenByPpid.get(proc.pid);
    if (children) {
      for (const child of children) {
        if (!visited.has(child.pid)) {
          queue.push({ proc: child, depth: depth + 1 });
        }
      }
    }
  }

  if (!best) return null;
  const { score: _score, ...result } = best;
  return result;
}

export function stripTitleDecorations(title) {
  if (!title || typeof title !== 'string') return '';
  return title.replace(LEADING_DECORATION_RE, '').trim();
}

export function parseOsc9999Payload(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let body = raw.trim();
  const prefixMatch = body.match(/^(?:9999|133);(.+)$/);
  if (prefixMatch) {
    body = prefixMatch[1].trim();
  }
  if (!body) return null;

  let obj = null;
  if (body.startsWith('{') && body.endsWith('}')) {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object') obj = parsed;
    } catch {
      return null;
    }
  } else if (body.includes('=')) {
    obj = {};
    for (const part of body.split(/[;&]/)) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (k) obj[k] = v;
    }
  }

  if (!obj) return null;
  const rawState = String(obj.state || obj.status || '').trim().toLowerCase();
  const stateMap = {
    working: 'working',
    running: 'working',
    busy: 'working',
    thinking: 'working',
    permission: 'permission',
    waiting: 'permission',
    attention: 'permission',
    failed: 'failed',
    error: 'failed',
    interrupted: 'interrupted',
    cancelled: 'interrupted',
    aborted: 'interrupted',
    done: 'done',
    completed: 'done',
    stopped: 'done',
    idle: 'idle',
    monitoring: 'monitoring',
  };
  const status = stateMap[rawState] || null;
  const agentType = normalizeAgentType(obj.agent || obj.agentType || obj.source || '');
  if (!status && !agentType) return null;

  return {
    status,
    agentType,
    model: obj.model ? String(obj.model) : '',
    prompt: obj.prompt ? String(obj.prompt) : '',
    label: obj.title || obj.label ? String(obj.title || obj.label) : '',
    subagentCount: Number.isFinite(Number(obj.subagents || obj.subagentCount))
      ? Number(obj.subagents || obj.subagentCount)
      : 0,
  };
}

export function detectAgentFromTitle(title, hintCommand = '') {
  if (!title || typeof title !== 'string') return null;
  const trimmed = title.trim();
  if (!trimmed) return null;

  const osc = parseOsc9999Payload(trimmed);
  if (osc) {
    return {
      status: osc.status,
      agentType: osc.agentType || normalizeAgentType(hintCommand),
      label: osc.label || stripTitleDecorations(trimmed),
      model: osc.model,
      prompt: osc.prompt,
      subagentCount: osc.subagentCount,
      spinner: osc.status === 'working',
      source: 'osc',
    };
  }

  let agentType = normalizeAgentType(hintCommand) || matchAgentFromCommand(hintCommand);
  if (!agentType) {
    for (const { agent, re } of TITLE_AGENT_PATTERNS) {
      if (re.test(trimmed)) {
        agentType = agent;
        break;
      }
    }
  }

  let status = null;
  let spinner = false;
  if (ATTENTION_CHAR_RE.test(trimmed) || (agentType && TITLE_PERMISSION_RE.test(trimmed))) {
    status = 'permission';
  } else if (FAILED_CHAR_RE.test(trimmed) || (agentType && TITLE_FAILED_RE.test(stripTitleDecorations(trimmed)))) {
    status = 'failed';
  } else if (SPINNER_CHAR_RE.test(trimmed)) {
    status = 'working';
    spinner = true;
  } else if (INTERRUPTED_CHAR_RE.test(trimmed) || (agentType && TITLE_INTERRUPTED_RE.test(trimmed))) {
    status = 'interrupted';
  } else if (DONE_CHAR_RE.test(trimmed) || (agentType && TITLE_DONE_RE.test(trimmed))) {
    status = 'done';
  }

  if (!status && !agentType) return null;
  return {
    status,
    agentType: agentType || '',
    label: stripTitleDecorations(trimmed) || trimmed,
    model: '',
    prompt: '',
    subagentCount: 0,
    spinner,
    source: 'title',
  };
}

export function formatShortModel(model) {
  if (!model || typeof model !== 'string') return '';
  let clean = model.trim();
  if (!clean) return '';

  // Strip provider prefix like "anthropic/claude-..."
  const slashIdx = clean.lastIndexOf('/');
  if (slashIdx >= 0 && slashIdx < clean.length - 1) {
    clean = clean.slice(slashIdx + 1);
  }
  // Strip trailing YYYYMMDD date suffix or -latest
  clean = clean.replace(/-(?:20\d{6}|latest)$/i, '');

  // Claude family: claude-opus-4-5 -> opus-4.5, claude-3-5-sonnet -> sonnet-3.5
  const claudeNew = clean.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-(.+))?$/i);
  if (claudeNew) {
    const ver = claudeNew[3] ? `${claudeNew[2]}.${claudeNew[3]}` : claudeNew[2];
    return `${claudeNew[1].toLowerCase()}-${ver}`;
  }
  const claudeOld = clean.match(/^claude-(\d+)(?:-(\d+))?-(opus|sonnet|haiku)$/i);
  if (claudeOld) {
    const ver = claudeOld[2] ? `${claudeOld[1]}.${claudeOld[2]}` : claudeOld[1];
    return `${claudeOld[3].toLowerCase()}-${ver}`;
  }

  // GPT / Codex family: gpt-5.3-codex -> gpt-5.3, gpt-4o-mini -> gpt-4o-mini
  const gptCodex = clean.match(/^(gpt-\d+(?:\.\d+)?)(?:-codex.*)?$/i);
  if (gptCodex) return gptCodex[1].toLowerCase();

  // Gemini family: gemini-2.5-pro-preview -> gemini-2.5, Gemini 4 Neon -> gemini-4
  const gemini = clean.match(/^(gemini)[\s-]+(\d+(?:\.\d+)?)/i);
  if (gemini) return `${gemini[1].toLowerCase()}-${gemini[2]}`;

  if (clean.length > 18) return clean.slice(0, 18);
  return clean;
}

const SCREEN_APPROVAL_RE = /(?:^|\n)\s*(?:❯|▸|›|>)\s*(?:\d+\.\s*)?(?:Allow(?:\s+once|\s+for|\s+this)?|Always\s+allow|Yes,?\s+(?:allow|proceed)|Approve|允许|同意|批准)\b/i;
const SCREEN_QUEUED_QUESTION_RE = /(?:Queued\s+follow-up\s+inputs[\s\S]{0,160}\?\s*\d+\s+questions?\b)|(?:\?\s*\d+\s+questions?\b[\s\S]{0,80}(?:⇧\s*(?:↵|←|⏎|↩|Enter)|Shift\+Enter)\s+to\s+answer)|(?:(?:⇧\s*(?:↵|←|⏎|↩|Enter)|Shift\+Enter)\s+to\s+answer)/i;
const SCREEN_QUESTION_CHOICE_RE = /(?:↑↓|↑\/↓|use\s+arrow\s+keys)[\s\S]{0,140}(?:enter\s+to\s+(?:select|confirm|submit)|space\s+to\s+(?:select|toggle))|enter\s+to\s+select[\s\S]{0,80}(?:esc\s+to\s+(?:cancel|dismiss)|↑↓|↑\/↓|space\s+to)|type\s+(?:something|your\s+own)[\s\S]{0,80}(?:enter\s+to\s+select|esc\s+to)/i;
const AGY_WORK_FOOTER_RE = /(?:^|\n)\s*◆\s*WORK\b|\bWORK\s+\[(?:AUTO|MANUAL|PLAN)\]/i;
const AGY_READY_FOOTER_RE = /(?:^|\n)\s*[●•]\s*READY\b|\bREADY\s+\[(?:AUTO|MANUAL|PLAN)\]/i;
const AGY_INTERACTIVE_SCREEN_RE = /\b(?:sign\s+in\s+required|press\s+enter\s+to\s+(?:confirm|continue|sign\s+in)|enter\s+to\s+select|↑↓\s+to\s+navigate|use\s+arrow\s+keys)\b/i;

function extractFooterModel(footerText) {
  const orchMatch = String(footerText || '').match(/·\s*Orchestrator\s*·\s*([^·\n]+?)\s*·\s*(?:low|medium|high|xhigh|max)\b/i);
  if (orchMatch) return orchMatch[1].trim();
  const modelMatch = String(footerText || '').match(/\b(Gemini\s+[\w. -]+|Claude\s+[\w. -]+|GPT-[\w. -]+)\b/i);
  return modelMatch ? modelMatch[1].trim() : '';
}

function extractContextPct(text) {
  const lines = String(text || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const antigravity = line.match(/\bctx\s*[█▓░▒·\s]*(\d+(?:\.\d+)?)%/i);
    const codex = line.match(/(\d+(?:\.\d+)?)%\s*context\s*left\b/i);
    const claude = line.match(/\bcontext:\s*(\d+(?:\.\d+)?)%/i);
    const match = antigravity || codex || claude;
    if (!match) continue;
    const rawPct = Number(match[1]);
    const usedPct = match === codex ? 100 - rawPct : rawPct;
    if (Number.isFinite(usedPct)) return Math.max(0, Math.min(100, Math.round(usedPct)));
  }
  return null;
}

export function detectAgentFromScreen(screenText, agentType = '') {
  if (!screenText || typeof screenText !== 'string') return null;
  const nonEmptyLines = screenText
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter(Boolean);
  if (nonEmptyLines.length === 0) return null;

  const tail = nonEmptyLines.slice(-12);
  const footer = nonEmptyLines.slice(-3);
  const tailBottom10 = tail.slice(-10).join('\n');
  const tailBottom8 = tail.slice(-8).join('\n');
  const tailBottom6 = tail.slice(-6).join('\n');
  const tailBottom5 = tail.slice(-5).join('\n');
  const footerText = footer.join('\n');
  const contextPct = extractContextPct(tailBottom10);
  const screenResult = (status, model = '', useFooterModel = false, interactiveKind = '', backgroundCommands = []) => ({
    status,
    model: model || (useFooterModel ? extractFooterModel(footerText) : ''),
    source: 'screen',
    contextPct,
    ...(interactiveKind ? { interactiveKind } : {}),
    ...(backgroundCommands.length ? { backgroundCommands } : {}),
  });
  const kind = normalizeAgentType(agentType) || String(agentType || '').trim().toLowerCase();

  if (kind === 'antigravity') {
    const model = extractFooterModel(footerText);
    if (SCREEN_QUEUED_QUESTION_RE.test(tailBottom10) || SCREEN_QUESTION_CHOICE_RE.test(tailBottom10)) {
      return screenResult('permission', model, false, 'question');
    }
    if (SCREEN_APPROVAL_RE.test(tailBottom8)) {
      return screenResult('permission', model);
    }
    if (
      /\besc\s+to\s+cancel\b/i.test(footerText)
      || /\bPress\s+up\s+to\s+edit\s+queued\s+messages\b/i.test(footerText)
      || AGY_WORK_FOOTER_RE.test(footerText)
    ) {
      return screenResult('working', model);
    }
    const hasReadyFooter = AGY_READY_FOOTER_RE.test(footerText) || /\?\s*for\s+shortcuts\b/i.test(footerText);
    if (!hasReadyFooter && tail.slice(0, -1).some((l) => /^\s*[\u2801-\u28FF]\s+\S/.test(l))) {
      return screenResult('working', model);
    }
    if (hasReadyFooter) {
      if (AGY_INTERACTIVE_SCREEN_RE.test(tailBottom8)) {
        return null;
      }
      const runningBgLines = [];
      for (const line of tail) {
        const m = /^\s*●\s*\[\d{2}:\d{2}:\d{2}\]\s*(.+?\brunning)\s*$/i.exec(line);
        if (m && m[1]) runningBgLines.push(m[1].trim().slice(0, 120));
      }
      const hasFooterBgTasks = /\b[1-9]\d*\s+task\(s\)\s*·\s*\/tasks\b/i.test(footerText)
        || /(?:·|\||│)\s*bg\s+[1-9]\d*\b/i.test(footerText);
      if (runningBgLines.length > 0 || hasFooterBgTasks) {
        return screenResult('monitoring', model, false, '', runningBgLines.slice(0, 3));
      }
      return screenResult('idle', model);
    }
    return null;
  }

  if (kind === 'dsh') {
    if (SCREEN_QUEUED_QUESTION_RE.test(tailBottom10) || SCREEN_QUESTION_CHOICE_RE.test(tailBottom10)) {
      return screenResult('permission', '', false, 'question');
    }
    if (SCREEN_APPROVAL_RE.test(tailBottom8)) {
      return screenResult('permission');
    }
    if (/\besc\s*(?:中断|取消)|\besc\s+to\s+(?:interrupt|cancel)\b/i.test(tailBottom5)) {
      return screenResult('working');
    }
    if (tail.slice(-6).some((l) => /⌸\s*❯/.test(l))) {
      return screenResult('idle');
    }
    return null;
  }

  if (kind === 'codex') {
    if (SCREEN_QUEUED_QUESTION_RE.test(tailBottom10) || SCREEN_QUESTION_CHOICE_RE.test(tailBottom10)) {
      return screenResult('permission', '', true, 'question');
    }
    if (SCREEN_APPROVAL_RE.test(tailBottom8)) {
      return screenResult('permission', '', true);
    }
    if (/\besc\s+to\s+interrupt\b/i.test(tailBottom10)) {
      return screenResult('working', '', true);
    }
    if (tail.slice(-6).some((l) => /^\s*›\s/.test(l))) {
      return screenResult('idle', '', true);
    }
    return null;
  }

  if (SCREEN_QUEUED_QUESTION_RE.test(tailBottom10) || SCREEN_QUESTION_CHOICE_RE.test(tailBottom10)) {
    return screenResult('permission', '', true, 'question');
  }
  if (SCREEN_APPROVAL_RE.test(tailBottom8)) {
    return screenResult('permission', '', true);
  }
  if (/\b(?:esc\s+to\s+(?:interrupt|cancel)|ctrl\+c\s+to\s+interrupt)\b|\besc\s*(?:中断|取消)/i.test(tailBottom5)) {
    return screenResult('working', '', true);
  }
  return null;
}

function mapHookStateToCanonical(hookState) {
  if (!hookState) return null;
  const raw = String(hookState.status || hookState.state || '').trim();
  const map = {
    agent_running: 'working',
    working: 'working',
    running: 'working',
    waiting_attention: 'permission',
    permission: 'permission',
    agent_stopped: hookState.interrupted ? 'interrupted' : 'done',
    done: 'done',
    failed: 'failed',
    interrupted: 'interrupted',
    session_started: 'idle',
    session_ended: 'session_ended',
    monitoring: 'monitoring',
    unconfirmed: 'unconfirmed',
    idle: 'idle',
  };
  return map[raw] || null;
}

export function normalizeDirPath(path) {
  const text = String(path || '').trim();
  if (!text) return '';
  return text === '/' ? '/' : text.replace(/\/+$/, '');
}

export function fusePaneAgentStatus({
  pane = {},
  hookState = null,
  processMatch = null,
  screenMatch = null,
  prevStatus = null,
  ackedAt = 0,
  now = Date.now(),
  staleAfterMs = AGENT_STATUS_STALE_AFTER_MS,
} = {}) {
  const command = pane.command || '';
  const shell = isShellCommand(command);
  const ackedTs = Number(ackedAt) || 0;
  const directCmdAgent = matchAgentFromCommand(command);
  const processAgent = processMatch?.agentType || directCmdAgent || '';
  const hasLiveProcess = Boolean(processAgent);

  let effectiveHook = hookState;
  if (effectiveHook && !hasLiveProcess) {
    if (effectiveHook.windowId && pane.windowId && effectiveHook.windowId !== pane.windowId) {
      effectiveHook = null;
    } else if (effectiveHook.cwd && pane.path && normalizeDirPath(effectiveHook.cwd) !== normalizeDirPath(pane.path)) {
      effectiveHook = null;
    }
  }

  const hookCanonical = mapHookStateToCanonical(effectiveHook);
  const hookUpdatedAt = Number(effectiveHook?.updatedAt || effectiveHook?.timestamp || 0);
  const hookAgent = normalizeAgentType(effectiveHook?.agentType || effectiveHook?.agent || '');

  const hintAgent = processAgent || hookAgent || prevStatus?.agentType || '';
  const titleMatch = detectAgentFromTitle(pane.title || '', hintAgent);

  let status = null;
  let source = 'process';
  let agentType = processAgent || titleMatch?.agentType || hookAgent || '';

  const hookAge = hookUpdatedAt > 0 ? Math.max(0, now - hookUpdatedAt) : Infinity;

  if (hookCanonical === 'session_ended' && !hasLiveProcess) {
    return null;
  }

  // 1. Hook event fusion (highest authority when valid for live process or terminal outcome)
  if (effectiveHook && hookCanonical && hookCanonical !== 'session_ended') {
    if (ACTIVE_AGENT_STATES.has(hookCanonical)) {
      if (hasLiveProcess || !shell || hookAge <= HOOK_GRACE_MS) {
        status = hookCanonical;
        source = 'hook';
      } else if (prevStatus && prevStatus.status === 'working' && shell && !hasLiveProcess) {
        // Agent process exited back to shell while hook still claims working -> treat as done
        status = 'done';
        source = 'process';
      }
    } else if (hookCanonical === 'done' || hookCanonical === 'failed' || hookCanonical === 'interrupted') {
      const ackedByTs = ackedTs > 0 && hookUpdatedAt > 0 && ackedTs >= hookUpdatedAt;
      const staleReadExitedDone = hookCanonical === 'done'
        && !hasLiveProcess
        && shell
        && (prevStatus?.unread === false || ackedByTs)
        && hookAge > DONE_FRESH_MS;
      if (!staleReadExitedDone) {
        status = hookCanonical;
        source = 'hook';
      }
    } else if (hookCanonical === 'idle' && hasLiveProcess) {
      status = 'idle';
      source = 'hook';
    }
  }

  // 2. Title / OSC / Screen staleness override & zero-config fusion
  if (status === 'working' && hasLiveProcess && (titleMatch?.status === 'permission' || screenMatch?.status === 'permission')) {
    if (titleMatch?.status === 'permission') {
      status = 'permission';
      source = titleMatch.source || 'title';
    } else {
      status = 'permission';
      source = 'screen';
    }
  } else if ((status === 'done' || status === 'idle') && hasLiveProcess && screenMatch?.status === 'monitoring') {
    status = 'monitoring';
    source = 'screen';
  } else if ((status === 'done' || status === 'idle') && hasLiveProcess && hookAge > 2_000) {
    if (titleMatch?.status === 'working' || titleMatch?.status === 'permission') {
      status = titleMatch.status;
      source = titleMatch.source || 'title';
    } else if (screenMatch?.status === 'working' || screenMatch?.status === 'permission') {
      status = screenMatch.status;
      source = 'screen';
    }
  } else if (status === 'monitoring' && source === 'hook' && hasLiveProcess && hookAge > 15_000 && screenMatch?.status === 'idle') {
    // Background timer/command disappeared from live READY screen -> settle monitoring back to done
    status = 'done';
    source = 'screen';
  } else if (status === 'working' && hasLiveProcess && screenMatch?.status === 'idle' && titleMatch?.status !== 'working') {
    const heldByChild = Boolean(effectiveHook?.heldByChildWork);
    const agyHelpersIdleAt = Number(effectiveHook?.helpersIdleAt || 0);
    if (heldByChild) {
      // Never settle a working pane held open by live subagents just because the lead prompt looks idle;
      // Antigravity settles once all helpers are idle past the parent-wake grace window.
      if (
        effectiveHook?.agentType === 'antigravity'
        && agyHelpersIdleAt > 0
        && now >= Math.max(agyHelpersIdleAt, hookUpdatedAt) + ANTIGRAVITY_PARENT_WAKE_GRACE_MS
      ) {
        status = 'done';
        source = 'screen';
      }
    } else if (hookAge > 15_000) {
      // Missed Stop hook recovery when live TUI screen is clearly back at idle prompt
      status = 'done';
      source = 'screen';
    }
  } else if (
    status === 'permission'
    && hasLiveProcess
    && hookAge > (effectiveHook?.blockKind === 'auth' ? 1_500 : 15_000)
    && screenMatch?.status === 'idle'
    && titleMatch?.status !== 'permission'
  ) {
    // Stale permission/auth wait recovery when live TUI screen is clearly back at idle prompt
    status = 'idle';
    source = 'screen';
  }

  // Silence proves no completion: stale working/permission hooks with a live process decay to unconfirmed.
  let staleSince = null;
  let staleReason = '';
  if (
    (status === 'working' || status === 'permission')
    && source === 'hook'
    && hasLiveProcess
    && hookUpdatedAt > 0
    && Number.isFinite(hookAge)
    && Number.isFinite(staleAfterMs)
    && staleAfterMs > 0
    && hookAge >= staleAfterMs
    && screenMatch?.status !== 'working'
    && screenMatch?.status !== 'permission'
    && titleMatch?.status !== 'working'
    && titleMatch?.status !== 'permission'
  ) {
    status = 'unconfirmed';
    staleSince = hookUpdatedAt || now;
    staleReason = formatNoUpdateLabel(hookAge);
  }

  if (!status && titleMatch?.status) {
    status = titleMatch.status;
    source = titleMatch.source || 'title';
  }

  if (!status && screenMatch?.status) {
    if (screenMatch.status !== 'idle') {
      status = screenMatch.status;
      source = 'screen';
    } else if (prevStatus && prevStatus.agentType === (processAgent || agentType)) {
      if (prevStatus.status === 'working' || prevStatus.status === 'permission') {
        status = 'done';
        source = 'screen';
      } else if (prevStatus.status === 'done' && prevStatus.unread) {
        status = 'done';
        source = prevStatus.source || 'screen';
      } else {
        status = 'idle';
        source = 'screen';
      }
    } else {
      status = 'idle';
      source = 'screen';
    }
  }

  // 3. Process-based fallback & transition edge detection
  if (!status && hasLiveProcess) {
    if (prevStatus && prevStatus.agentType === processAgent && (prevStatus.status === 'working' || prevStatus.status === 'permission' || (prevStatus.status === 'done' && prevStatus.unread))) {
      // Running process lost spinner and has no working hook -> edge transition working -> done (preserve until ack)
      status = 'done';
      source = prevStatus.status === 'done' ? (prevStatus.source || 'process') : 'process';
    } else {
      status = 'idle';
      source = 'process';
    }
  }

  if (!status && !hasLiveProcess && prevStatus && prevStatus.agentType) {
    if (prevStatus.status === 'working' || prevStatus.status === 'permission' || prevStatus.status === 'monitoring') {
      status = 'done';
      agentType = prevStatus.agentType;
      source = 'process';
    } else if (prevStatus.status === 'done' || prevStatus.status === 'failed' || prevStatus.status === 'interrupted') {
      const prevAcked = prevStatus.unread === false
        || (ackedTs > 0 && prevStatus.updatedAt > 0 && ackedTs >= prevStatus.updatedAt);
      const staleReadExitedDone = prevStatus.status === 'done'
        && shell
        && prevAcked
        && prevStatus.updatedAt > 0
        && (now - prevStatus.updatedAt) > DONE_FRESH_MS;
      if (!staleReadExitedDone) {
        // Preserve finished/failed state until acknowledged or replaced (and read exited shells decay after 30m)
        status = prevStatus.status;
        agentType = prevStatus.agentType;
        source = prevStatus.source || 'process';
      }
    }
  }

  if (!status) {
    return null;
  }

  status = status || 'idle';
  const model = effectiveHook?.model || titleMatch?.model || screenMatch?.model || prevStatus?.model || '';
  const prompt = effectiveHook?.prompt || titleMatch?.prompt || prevStatus?.prompt || '';
  const lastMessage = status === 'idle'
    ? ''
    : (status === 'working'
        ? (effectiveHook?.lastMessage || '')
        : (effectiveHook?.lastMessage
            || (prevStatus?.status === status ? (prevStatus?.lastMessage || '') : '')));
  const paneCustomLabel = typeof pane.label === 'string' ? pane.label.trim() : '';
  const label = paneCustomLabel
    || (effectiveHook?.prompt && effectiveHook.prompt.trim())
    || (titleMatch?.label && titleMatch.label.trim())
    || (prevStatus?.label && prevStatus.label.trim())
    || command
    || agentType
    || 'shell';
  const subagentCount = Number.isFinite(Number(effectiveHook?.subagentCount))
    ? Number(effectiveHook.subagentCount)
    : (Number.isFinite(Number(titleMatch?.subagentCount))
        ? Number(titleMatch.subagentCount)
        : Number(prevStatus?.subagentCount || 0));
  const toolName = (status === 'working' || status === 'permission')
    ? (effectiveHook?.toolName || prevStatus?.toolName || '')
    : '';
  const interactivePrompt = status === 'permission'
    ? (effectiveHook?.interactivePrompt || prevStatus?.interactivePrompt || '')
    : '';
  const interactiveKind = status === 'permission'
    ? (effectiveHook?.interactiveKind
        || screenMatch?.interactiveKind
        || classifyInteractiveKind(toolName, effectiveHook?.event || '', interactivePrompt)
        || prevStatus?.interactiveKind
        || '')
    : '';
  const reason = status === 'idle'
    ? ''
    : (staleReason
        || effectiveHook?.reason
        || (status === 'working' ? '' : (prevStatus?.status === status ? (prevStatus?.reason || '') : '')));
  const hookProgress = effectiveHook?.progress;
  const hasHookProgress = hookProgress !== null
    && hookProgress !== undefined
    && typeof hookProgress !== 'boolean'
    && !(typeof hookProgress === 'string' && hookProgress.trim() === '');
  const progress = hasHookProgress && Number.isFinite(Number(hookProgress))
    ? Math.max(0, Math.min(100, Math.round(Number(hookProgress))))
    : (status === 'working' && Number.isFinite(prevStatus?.progress) ? prevStatus.progress : null);
  const blockKind = status === 'permission' ? (effectiveHook?.blockKind || '') : '';
  const mainStatus = effectiveHook?.mainStatus || status;
  const heldByChildWork = Boolean(
    effectiveHook?.heldByChildWork
    && (status === 'working' || status === 'monitoring' || status === 'permission'),
  );
  const workingMode = status === 'monitoring' ? 'monitoring' : '';
  const hookBgCommands = Array.isArray(effectiveHook?.backgroundCommands) ? effectiveHook.backgroundCommands : [];
  const screenBgCommands = Array.isArray(screenMatch?.backgroundCommands) ? screenMatch.backgroundCommands : [];
  const backgroundCommands = (status === 'monitoring' || heldByChildWork)
    ? (hookBgCommands.length ? hookBgCommands : screenBgCommands)
    : [];
  const contextPct = Number.isFinite(screenMatch?.contextPct)
    ? screenMatch.contextPct
    : (Number.isFinite(prevStatus?.contextPct) ? prevStatus.contextPct : null);
  const interrupted = Boolean(status === 'interrupted' || effectiveHook?.interrupted);
  const cwd = pane.path || effectiveHook?.cwd || prevStatus?.cwd || '';

  const stateChanged = !prevStatus || prevStatus.status !== status || prevStatus.agentType !== agentType;
  const startedAt = status === 'working'
    ? (prevStatus?.status === 'working' ? (prevStatus.startedAt || now) : now)
    : (prevStatus?.startedAt || null);

  const updatedAt = hookUpdatedAt && source === 'hook'
    ? hookUpdatedAt
    : (stateChanged ? now : (prevStatus?.updatedAt || now));

  const isAckedDone = status === 'done' && ackedTs > 0 && updatedAt > 0 && ackedTs >= updatedAt;
  const unread = UNREAD_AGENT_STATES.has(status)
    ? (isAckedDone
        ? false
        : (stateChanged ? true : (prevStatus?.unread !== undefined ? Boolean(prevStatus.unread) : true)))
    : false;

  return {
    paneId: pane.id || '',
    agentType: agentType || '',
    appKind: resolveAppKind(command, agentType),
    status,
    mainStatus,
    heldByChildWork,
    workingMode,
    backgroundCommands,
    staleSince,
    source,
    model,
    shortModel: formatShortModel(model),
    prompt,
    lastMessage,
    toolName,
    interactivePrompt,
    interactiveKind,
    reason,
    progress,
    blockKind,
    contextPct,
    interrupted,
    cwd,
    label,
    subagentCount,
    unread,
    startedAt,
    updatedAt,
    command,
  };
}

export function buildAgentStatusSnapshot({
  sessions: inputSessions = null,
  sessionId = '',
  windows = [],
  fusedPanes = new Map(),
  serverInstance = '',
  updatedAt = Date.now(),
} = {}) {
  const panes = {};
  const windowsOut = {};
  const sessionsOut = {};
  let hasAgents = false;

  const sessionList = Array.isArray(inputSessions)
    ? inputSessions
    : ((windows.length > 0 || sessionId) ? [{ id: sessionId, name: sessionId, windows }] : []);

  for (const sess of sessionList) {
    const sessKey = sess.id || sess.name || '';
    const sessName = sess.name || '';
    const sessWindows = Array.isArray(sess.windows) ? sess.windows : [];
    let sessionBestStatus = null;
    let sessionBestRank = -1;
    let sessionAppKind = '';
    let sessionAgentType = '';
    let sessionUnread = false;
    let sessionAgentCount = 0;
    let sessionUpdatedAt = 0;

    for (const win of sessWindows) {
      const winId = win.id || '';
      const winPanes = Array.isArray(win.panes) ? win.panes : [];
      let bestStatus = null;
      let bestRank = -1;
      let primaryAppKind = '';
      let primaryAgentType = '';
      let primaryLabel = '';
      let primaryModel = '';
      let primaryInteractiveKind = '';
      let winUnread = false;
      let agentCount = 0;
      let winUpdatedAt = 0;

      for (const pane of winPanes) {
        const fused = fusedPanes instanceof Map ? fusedPanes.get(pane.id) : fusedPanes?.[pane.id];
        if (!fused) continue;

        panes[pane.id] = fused;
        hasAgents = true;
        agentCount += 1;
        if (fused.unread) winUnread = true;
        if ((fused.updatedAt || 0) > winUpdatedAt) winUpdatedAt = fused.updatedAt || 0;

        const rank = rankAgentStatus(fused.status);
        if (rank > bestRank || (rank === bestRank && !primaryAgentType && fused.agentType)) {
          bestRank = rank;
          bestStatus = fused.status;
          primaryAppKind = fused.appKind || primaryAppKind;
          primaryAgentType = fused.agentType || primaryAgentType;
          primaryLabel = fused.label || primaryLabel;
          primaryModel = fused.shortModel || fused.model || primaryModel;
          primaryInteractiveKind = fused.status === 'permission' ? (fused.interactiveKind || '') : '';
        } else if (rank === bestRank && fused.status === 'permission' && fused.interactiveKind === 'question') {
          primaryInteractiveKind = 'question';
        }
      }

      if (agentCount > 0 && winId) {
        windowsOut[winId] = {
          windowId: winId,
          status: bestStatus || 'idle',
          appKind: primaryAppKind || resolveAppKind(winPanes[0]?.command || '', primaryAgentType),
          agentType: primaryAgentType,
          label: primaryLabel,
          shortModel: primaryModel,
          interactiveKind: bestStatus === 'permission' ? primaryInteractiveKind : '',
          agentCount,
          unread: winUnread,
          updatedAt: winUpdatedAt || updatedAt,
        };

        sessionAgentCount += agentCount;
        if (winUnread) sessionUnread = true;
        if (winUpdatedAt > sessionUpdatedAt) sessionUpdatedAt = winUpdatedAt;
        if (bestRank > sessionBestRank) {
          sessionBestRank = bestRank;
          sessionBestStatus = bestStatus;
          sessionAppKind = primaryAppKind;
          sessionAgentType = primaryAgentType;
        }
      }
    }

    if (sessKey && sessionAgentCount > 0) {
      const sessInteractiveKind = sessionBestStatus === 'permission'
        ? (sessWindows.some((w) => windowsOut[w.id]?.status === 'permission' && windowsOut[w.id]?.interactiveKind === 'question')
            ? 'question'
            : (sessWindows.map((w) => windowsOut[w.id]?.interactiveKind).find(Boolean) || ''))
        : '';
      sessionsOut[sessKey] = {
        sessionId: sessKey,
        sessionName: sessName,
        status: sessionBestStatus || 'idle',
        appKind: sessionAppKind,
        agentType: sessionAgentType,
        interactiveKind: sessInteractiveKind,
        agentCount: sessionAgentCount,
        unread: sessionUnread,
        updatedAt: sessionUpdatedAt || updatedAt,
      };
    }
  }

  return {
    hasAgents,
    serverInstance: serverInstance || '',
    updatedAt,
    panes,
    windows: windowsOut,
    sessions: sessionsOut,
  };
}
