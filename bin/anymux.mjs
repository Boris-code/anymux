#!/usr/bin/env node
// anymux — script the panel from inside a pane or over Hub /n/:serverId.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { assertLocalOnly, createPanelClient, resolveServerId } from '../lib/cli/client.js';
import { CliError, formatCliError, formatCliSuccess } from '../lib/cli/errors.js';
import {
  getBundledSkill,
  installBundledSkills,
  listBundledSkills,
  resolveEnabledCapabilities,
} from '../lib/cli/skills.js';
import {
  buildAgentContext,
  CLI_VERSION,
  COMMAND_SPECS,
  findCommandSpec,
  formatAgentContextSummary,
  formatCommandHelp,
  formatRootHelp,
  isCommandGroup,
  suggestCommands,
} from '../lib/cli/specs.js';

function tmux(args, options = {}) {
  return execFileSync('tmux', args, { encoding: 'utf8', ...options });
}

function currentPane(env = process.env) {
  return env?.TMUX_PANE || null;
}

export function parseTmuxServerPid(tmuxEnv = process.env.TMUX) {
  const parts = String(tmuxEnv || '').split(',');
  if (parts.length < 3) return null;
  const pid = parts[parts.length - 2].trim();
  return /^\d+$/.test(pid) && Number(pid) > 0 ? pid : null;
}

export function collectSourceContext({ explicitPane = null, env = process.env, pid = process.pid } = {}) {
  const trimmedExplicit = typeof explicitPane === 'string' && explicitPane.trim() ? explicitPane.trim() : null;
  const trimmedEnv = typeof env?.TMUX_PANE === 'string' && env.TMUX_PANE.trim() ? env.TMUX_PANE.trim() : null;
  const paneSource = trimmedExplicit ? 'arg' : (trimmedEnv ? 'env' : 'none');
  const paneId = trimmedExplicit || trimmedEnv || null;
  const tmuxServerPid = parseTmuxServerPid(env?.TMUX ?? '');
  const rawThread = env?.CODEX_THREAD_ID || env?.CODEX_SESSION_ID || '';
  const codexThreadId = typeof rawThread === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(rawThread.trim())
    ? rawThread.trim() : null;
  return {
    ...(paneId ? { paneId } : {}),
    paneSource,
    ...(tmuxServerPid ? { tmuxServerPid } : {}),
    ...(Number.isInteger(pid) && pid > 1 ? { callerPid: pid } : {}),
    ...(codexThreadId ? { codexThreadId } : {}),
  };
}

function quoteArg(value) {
  const str = String(value);
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(str) ? str : `'${str.replace(/'/g, `'\\''`)}'`;
}

export function formatRetryCommand(subcommandArgs, { scriptPath = process.argv[1] } = {}) {
  const prefix = scriptPath ? ['node', quoteArg(scriptPath)] : ['anymux'];
  return [...prefix, ...subcommandArgs.map(quoteArg)].join(' ');
}

function appendRetryHint(error, retryCommand) {
  const message = error?.message || '';
  if (/\bpreview_source_(?:ambiguous|untrusted|unavailable|invalid_pane)\b/.test(message) && message.includes('--pane')) {
    error.message = `${message}\nRetry command:\n  ${retryCommand}`;
    if (error instanceof CliError) {
      error.nextSteps = [`Run retry command: ${retryCommand}`];
    }
  }
  throw error;
}

function takeOption(args, names, { flag = false, allowEmpty = false } = {}) {
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--') return flag ? false : null;
    if (names.includes(token)) {
      if (flag) { args.splice(i, 1); return true; }
      const value = args[i + 1];
      if (value === undefined || value === '--') {
        throw new CliError('invalid_argument', `${token} needs a value`, { exitCode: 2 });
      }
      args.splice(i, 2);
      return value;
    }
    const eq = token.indexOf('=');
    if (eq > 2 && token.startsWith('--')) {
      const optName = token.slice(0, eq);
      if (names.includes(optName)) {
        if (flag) {
          throw new CliError('invalid_argument', `${optName} does not take a value`, { exitCode: 2 });
        }
        const value = token.slice(eq + 1);
        if (!allowEmpty && value === '') {
          throw new CliError('invalid_argument', `${optName} needs a non-empty value`, { exitCode: 2 });
        }
        args.splice(i, 1);
        return value;
      }
    }
  }
  return flag ? false : null;
}

function rejectUnknownOptions(args, commandPath = null) {
  for (const token of args) {
    if (token === '--') break;
    if (token.startsWith('-') && token.length > 1) {
      const nextSteps = commandPath?.length
        ? [`Run \`anymux ${commandPath.join(' ')} --help\` to see supported options.`]
        : ['Run `anymux --help` to see supported options.'];
      throw new CliError('invalid_argument', `Unknown option: ${token}`, {
        data: { option: token, ...(commandPath?.length ? { command: commandPath.join(' ') } : {}) },
        nextSteps,
        exitCode: 2,
      });
    }
  }
}

function rest(args) {
  const idx = args.indexOf('--');
  if (idx === -1) return args;
  return [...args.slice(0, idx), ...args.slice(idx + 1)];
}

function wrapTmuxError(commandName, err) {
  if (err instanceof CliError) return err;
  const stderr = typeof err?.stderr === 'string'
    ? err.stderr.trim()
    : (Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8').trim() : '');
  const code = err?.code ? String(err.code) : '';
  if (code === 'ENOENT') {
    return new CliError('tmux_unavailable', `tmux binary not found while running \`anymux ${commandName}\``, {
      data: { command: commandName, code },
      nextSteps: ['Install tmux or ensure tmux is available on PATH.'],
      exitCode: 1,
    });
  }
  const detail = stderr || err?.message || `tmux ${commandName} failed`;
  const noServer = /no server running|failed to connect to server/i.test(detail);
  return new CliError(noServer ? 'tmux_unavailable' : 'tmux_error', detail, {
    data: {
      command: commandName,
      ...(typeof err?.status === 'number' ? { status: err.status } : {}),
      ...(code ? { code } : {}),
    },
    nextSteps: noServer || /can't find (?:pane|window|session)/i.test(detail)
      ? ['Check that a local tmux server and target pane exist (`tmux list-panes -a`).']
      : [],
    exitCode: 1,
  });
}

function runTmux(commandName, execTmux, tmuxArgs) {
  try {
    return execTmux(tmuxArgs);
  } catch (err) {
    throw wrapTmuxError(commandName, err);
  }
}

/** A path as the panel takes it: absolute, `~/...`, or relative to this shell's directory. */
function absolutePath(target, cwd = process.cwd()) {
  return target.startsWith('/') || target.startsWith('~') ? target : resolve(cwd, target);
}

/**
 * `notes.md#Next steps` -> the file and the heading, but only when that file
 * exists and the whole string does not (a name may contain `#`).
 */
export function splitFragment(target, exists = existsSync) {
  const at = target.lastIndexOf('#');
  if (at <= 0 || at === target.length - 1 || exists(target)) return { target, fragment: null };
  const file = target.slice(0, at);
  return exists(file) ? { target: file, fragment: target.slice(at + 1) } : { target, fragment: null };
}

/** Pane ids in a tmux layout string: leaves are `WxH,X,Y,ID`. */
export function layoutPanes(layout) {
  const ids = new Set();
  const re = /\d+x\d+,\d+,\d+,(\d+)/g;
  let match;
  while ((match = re.exec(layout))) ids.add('%' + match[1]);
  return ids;
}

/** Turns one control-mode line into zero or more events. */
export function controlEvents(line, panesByWindow) {
  const parts = line.split(' ');
  const at = new Date().toISOString();
  switch (parts[0]) {
    case '%layout-change': {
      const windowId = parts[1];
      const next = layoutPanes(parts[2] || '');
      const previous = panesByWindow.get(windowId) || new Set();
      panesByWindow.set(windowId, next);
      const events = [];
      for (const id of next) if (!previous.has(id) && previous.size) events.push({ event: 'pane_spawned', at, windowId, paneId: id });
      for (const id of previous) if (!next.has(id)) events.push({ event: 'pane_closed', at, windowId, paneId: id });
      events.push({ event: 'layout_changed', at, windowId, layout: parts[2] });
      return events;
    }
    case '%window-add': return [{ event: 'window_added', at, windowId: parts[1] }];
    case '%window-close':
    case '%unlinked-window-close':
      panesByWindow.delete(parts[1]);
      return [{ event: 'window_closed', at, windowId: parts[1] }];
    case '%window-renamed': return [{ event: 'window_renamed', at, windowId: parts[1], name: parts.slice(2).join(' ') }];
    case '%window-pane-changed': return [{ event: 'pane_focused', at, windowId: parts[1], paneId: parts[2] }];
    case '%session-window-changed': return [{ event: 'window_focused', at, sessionId: parts[1], windowId: parts[2] }];
    case '%sessions-changed': return [{ event: 'sessions_changed', at }];
    case '%session-renamed': return [{ event: 'session_renamed', at, sessionId: parts[1], name: parts.slice(2).join(' ') }];
    case '%pane-mode-changed': return [{ event: 'pane_mode_changed', at, paneId: parts[1] }];
    case '%exit': return [{ event: 'exit', at }];
    default: return [];
  }
}

export function parseWorkspaceArgs(argv) {
  const args = [...argv];
  const sub = (!args[0] || args[0].startsWith('-')) ? 'list' : args.shift();
  const name = takeOption(args, ['--name', '-n']);
  const cwd = takeOption(args, ['--cwd', '-c']);
  const session = takeOption(args, ['--session', '-s']);
  rejectUnknownOptions(args, ['workspace', sub]);
  return { sub, name, cwd, session };
}

export function parseWorktreeArgs(argv, cwdDefault = process.cwd()) {
  const args = [...argv];
  const sub = (!args[0] || args[0].startsWith('-')) ? 'list' : args.shift();
  const repo = takeOption(args, ['--repo', '-C']) || cwdDefault;
  const baseRef = takeOption(args, ['--base', '-b']);
  const openWindow = takeOption(args, ['--open'], { flag: true });
  const force = takeOption(args, ['--force', '-f'], { flag: true });
  rejectUnknownOptions(args, ['worktree', sub]);
  const target = rest(args)[0] || null;
  return { sub, repo, baseRef, openWindow, force, target };
}

export function parsePaneArgs(argv, envPane = currentPane()) {
  const args = [...argv];
  const sub = args.shift();
  const pane = takeOption(args, ['--pane', '-t']) || envPane;
  const windowId = takeOption(args, ['--window', '-w']);
  const dir = takeOption(args, ['--dir', '--direction', '-d']) || 'horizontal';
  const payloadRaw = takeOption(args, ['--payload']);
  const url = takeOption(args, ['--url']);
  const path = takeOption(args, ['--path']);
  const optLabel = takeOption(args, ['--label']);
  rejectUnknownOptions(args, sub ? ['pane', sub] : ['pane']);
  const positionals = rest(args);
  let payload = payloadRaw ?? '';
  if (url || path) {
    let base = {};
    if (payload) {
      try { base = JSON.parse(payload); } catch { base = {}; }
    }
    if (url) base.url = url;
    if (path) base.path = path;
    payload = JSON.stringify(base);
  }
  const kind = (sub === 'open' || sub === 'set-kind') ? (positionals[0] || '') : '';
  const label = optLabel ?? (sub === 'rename' ? positionals.join(' ').trim() : '');
  return {
    sub, pane, windowId, dir, label,
    ...(sub === 'open' || sub === 'set-kind' ? { kind, payload } : {}),
  };
}

export function parseSessionsArgs(argv) {
  const args = [...argv];
  const provider = takeOption(args, ['--provider', '-p']) || '';
  const q = takeOption(args, ['--q', '-q']) || '';
  const limit = Number(takeOption(args, ['--limit', '-l']) || '50') || 50;
  rejectUnknownOptions(args, ['sessions']);
  return { provider, q, limit };
}

function usageError(commandPath, reason = '') {
  const path = Array.isArray(commandPath) && commandPath.length ? commandPath : [];
  const spec = path.length ? findCommandSpec(path) : null;
  const help = path.length ? formatCommandHelp(path) : formatRootHelp();
  const cmdLabel = spec ? spec.command : path.join(' ');
  const concise = reason
    || (spec
      ? `Invalid usage for \`anymux ${spec.command}\`. Usage: ${spec.usage}`
      : (cmdLabel ? `Invalid usage for \`anymux ${cmdLabel}\`` : 'Invalid command usage'));
  const nextSteps = cmdLabel
    ? [`Run \`anymux ${cmdLabel} --help\` for usage and examples.`]
    : ['Run `anymux --help` or `anymux agent-context --json`.'];
  const err = new CliError('invalid_argument', help || formatRootHelp(), {
    data: {
      ...(cmdLabel ? { command: cmdLabel } : {}),
      ...(spec?.usage ? { usage: spec.usage } : {}),
    },
    nextSteps,
    exitCode: 2,
  });
  err._conciseMessage = concise;
  throw err;
}

function extractGlobalOptions(argv, env) {
  const args = [...argv];
  let json = false;
  let help = false;
  let version = false;
  let serverFlag = null;
  const clean = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--') {
      clean.push(...args.slice(i));
      break;
    }
    const cmd = clean[0];
    const isRun = cmd === 'run';
    const isSplit = cmd === 'split';
    if (isRun || isSplit) {
      const takesValue = token === '-t' || token === '--pane'
        || (isSplit && (token === '-c' || token === '--cwd'));
      if (takesValue) {
        clean.push(token);
        if (i + 1 < args.length && args[i + 1] !== '--') {
          clean.push(args[i + 1]);
          i += 1;
        }
        continue;
      }
      const isLeadingOpt = token.startsWith('--pane=')
        || (isSplit && (
          token === '-h' || token === '--horizontal'
          || token === '-v' || token === '--vertical'
          || token.startsWith('--cwd=')
        ));
      if (isLeadingOpt) {
        clean.push(token);
        continue;
      }
      if (!token.startsWith('-') || token === '-') {
        clean.push(...args.slice(i));
        break;
      }
    }
    if (token === '--json') {
      json = true;
    } else if (token === '--help' || (token === '-h' && !isSplit)) {
      help = true;
    } else if ((token === '--version' || token === '-v') && clean.length === 0) {
      version = true;
    } else if (token === '--server' || token === '-S') {
      const value = args[i + 1];
      if (value === undefined || value === '--') {
        throw new CliError('invalid_argument', `${token} needs a value`, {
          nextSteps: ['Pass a server ID such as `--server local` or run `anymux server list --json`.'],
          exitCode: 2,
        });
      }
      serverFlag = value;
      i += 1;
    } else if (token.startsWith('--server=')) {
      serverFlag = token.slice('--server='.length);
      if (!serverFlag) {
        throw new CliError('invalid_argument', '--server needs a non-empty value', { exitCode: 2 });
      }
    } else {
      clean.push(token);
    }
  }

  return {
    args: clean,
    json,
    help,
    version,
    serverId: resolveServerId({ flagValue: serverFlag, env }),
  };
}

function helpPathFromTokens(tokens) {
  if (!tokens.length) return [];
  const two = tokens.slice(0, 2);
  if (findCommandSpec(two) || isCommandGroup(two)) return two;
  return [tokens[0]];
}

function formatStatusText(data) {
  const lines = [
    `server:   ${data.server}`,
    `version:  ${data.version || 'unknown'} (protocol ${data.protocol ?? '?'})`,
    `host:     ${data.hostname || 'unknown'} (${data.platform || '?'}/${data.arch || '?'})`,
    `tmux:     ${data.tmux?.available ? (data.tmux.version || 'available') : `unavailable (${data.tmux?.reason || 'missing'})`}`,
    `plugins:  ${Array.isArray(data.plugins) ? data.plugins.join(', ') : 'unknown'}`,
  ];
  const panes = data.agentStatus?.panes;
  if (panes) {
    const count = Array.isArray(panes) ? panes.length : (typeof panes === 'object' ? Object.keys(panes).length : 0);
    lines.push(`agents:   ${count} tracked pane(s)`);
  }
  return lines.join('\n');
}

function formatServerListText(data) {
  const servers = Array.isArray(data?.servers) ? data.servers : (Array.isArray(data) ? data : []);
  if (!servers.length) return 'No servers registered.';
  return servers.map((s) => {
    const id = s.id || '?';
    const name = s.name && s.name !== id ? ` (${s.name})` : '';
    const state = typeof s.status === 'string'
      ? s.status
      : (s.status?.state || s.state || (s.connected ? 'connected' : 'unknown'));
    const transport = s.mode || s.status?.workspace?.transport || (s.status?.node?.installed ? 'node' : '');
    const mode = transport ? ` [${transport}]` : '';
    return `${id}${name}: ${state}${mode}`;
  }).join('\n');
}

function formatSkillsListText(topics) {
  return topics.map((t) => `${t.name}: ${t.description}`).join('\n');
}

function formatSkillInstallText(result) {
  const lines = result.results.map((r) => `${r.status.padEnd(9)} ${r.name} -> ${r.target} (${r.path})`);
  if (result.warnings.length) {
    lines.push('', 'Warnings:');
    for (const w of result.warnings) lines.push(`  - ${w}`);
  }
  return lines.join('\n');
}

async function cmdStatus({ args = [], client, json, writeOut }) {
  rejectUnknownOptions(args, ['status']);
  const info = await client.requestJson('GET', '/api/node/info');
  let agentStatus = null;
  try {
    agentStatus = await client.requestJson('GET', '/api/agent-status', null, { timeoutMs: 2000 });
  } catch {
    agentStatus = null;
  }
  const payload = {
    server: client.serverId,
    reachable: true,
    ...info,
    ...(agentStatus ? { agentStatus } : {}),
  };
  writeOut(formatCliSuccess(payload, { json, formatText: formatStatusText }));
}

function cmdAgentContext({ args = [], serverId, json, writeOut }) {
  rejectUnknownOptions(args, ['agent-context']);
  assertLocalOnly('agent-context', serverId, ['Drop --server or pass `--server local`.']);
  const schema = buildAgentContext(COMMAND_SPECS);
  writeOut(formatCliSuccess(schema, { json, formatText: formatAgentContextSummary }));
}

async function cmdServer({ args, client, json, writeOut }) {
  const sub = (!args[0] || args[0].startsWith('-')) ? 'list' : args.shift();
  if (sub !== 'list') usageError(['server']);
  rejectUnknownOptions(args, ['server', 'list']);
  assertLocalOnly('server list', client.serverId, [
    'Server registry belongs to the local Hub; drop --server or pass `--server local`.',
  ]);
  const data = await client.requestJson('GET', '/api/servers', null, { scope: 'hub' });
  writeOut(formatCliSuccess(data, { json, formatText: formatServerListText }));
}

async function cmdSkills({ args, client, json, writeOut, writeErr = () => {}, projectDir, userHome, env }) {
  const sub = args.shift();
  if (!sub) usageError(['skills']);

  if (sub === 'list') {
    rejectUnknownOptions(args, ['skills', 'list']);
    const topics = await listBundledSkills({ projectDir });
    writeOut(formatCliSuccess({ topics }, { json, formatText: (d) => formatSkillsListText(d.topics) }));
    return;
  }

  if (sub === 'get') {
    const listReferences = takeOption(args, ['--references'], { flag: true });
    const full = takeOption(args, ['--full'], { flag: true });
    const reference = takeOption(args, ['--reference']);
    rejectUnknownOptions(args, ['skills', 'get']);
    const name = rest(args)[0];
    if (!name) usageError(['skills', 'get']);
    const caps = await resolveEnabledCapabilities({ client });
    const result = await getBundledSkill({
      name,
      reference,
      listReferences,
      full,
      projectDir,
      enabledCapabilities: caps.enabled,
      verified: caps.verified,
    });
    if (!json && result.warnings?.length) {
      for (const warning of result.warnings) writeErr(`[anymux] warning: ${warning}\n`);
    }
    writeOut(formatCliSuccess(result.data, {
      json,
      warnings: result.warnings,
      formatText: (data) => {
        if (result.mode === 'references') return data.references.join('\n');
        return data.markdown;
      },
    }));
    return;
  }

  if (sub === 'install' || sub === 'update') {
    assertLocalOnly(`skills ${sub}`, client.serverId, ['Skill symlinks can only be managed on the local machine.']);
    const agents = takeOption(args, ['--agent']);
    rejectUnknownOptions(args, ['skills', sub]);
    const names = rest(args).filter(Boolean);
    const result = await installBundledSkills({
      names: names.length ? names : null,
      agents,
      update: sub === 'update',
      projectDir,
      userHome,
      env,
    });
    writeOut(formatCliSuccess(result, {
      json,
      warnings: result.warnings,
      formatText: formatSkillInstallText,
    }));
    return;
  }

  usageError(['skills']);
}

async function cmdOpen({ args, client, json, writeOut, env, pid, cwd, scriptPath }) {
  takeOption(args, ['--preview', '-p'], { flag: true });
  const dock = takeOption(args, ['--dock', '-d'], { flag: true });
  const background = takeOption(args, ['--background', '-b'], { flag: true });
  const changed = takeOption(args, ['--changed'], { flag: true });
  const mode = takeOption(args, ['--mode']) || 'diff';
  const repo = takeOption(args, ['--repo', '-C']);
  const replaces = takeOption(args, ['--replaces']);
  const kind = takeOption(args, ['--kind']);
  const owner = takeOption(args, ['--owner']);
  const explicitPane = takeOption(args, ['--pane', '-t']);
  rejectUnknownOptions(args, ['open']);
  const sourceCtx = collectSourceContext({ explicitPane, env, pid });

  if (changed) {
    const absRepo = absolutePath(repo || '.', cwd);
    const retryArgs = [
      'open', '--changed', '--mode', mode, '--repo', absRepo, '--pane', '<PANE_ID>',
    ];
    const result = await client.postJson('/api/open/changed', {
      repo: absRepo,
      cwd,
      mode,
      ...sourceCtx,
    }).catch((error) => appendRetryHint(error, formatRetryCommand(retryArgs, { scriptPath })));
    writeOut(formatCliSuccess(result, {
      json,
      formatText: (d) => `opened ${d.count} changed file(s) from ${d.repoRoot}`,
    }));
    return;
  }

  const raw = rest(args)[0];
  if (!raw) usageError(['open']);
  let body;
  let retryArgs = null;
  if (/^https?:\/\//i.test(raw)) {
    body = { url: raw };
    if (sourceCtx.paneId) body.paneId = sourceCtx.paneId;
  } else {
    const { target, fragment } = splitFragment(raw);
    body = { path: absolutePath(target, cwd) };
    if (dock || background) {
      body.placement = 'dock';
      body.cwd = cwd;
      if (background) body.activate = false;
      Object.assign(body, sourceCtx);
      retryArgs = [
        'open',
        background ? '--background' : '--dock',
        '--pane', '<PANE_ID>',
        ...(replaces ? ['--replaces', absolutePath(replaces, cwd)] : []),
        ...(kind ? ['--kind', kind] : []),
        ...(owner ? ['--owner', owner] : []),
        raw,
      ];
    } else if (sourceCtx.paneId) {
      body.paneId = sourceCtx.paneId;
    }
    if (fragment) body.fragment = fragment;
    if (replaces) body.replaces = absolutePath(replaces, cwd);
    if (kind) body.kind = kind;
    if (owner) body.owner = owner;
  }
  const result = await client.postJson('/api/open', body).catch((error) => {
    if (retryArgs) appendRetryHint(error, formatRetryCommand(retryArgs, { scriptPath }));
    throw error;
  });
  writeOut(formatCliSuccess(result, {
    json,
    formatText: (res) => `requested ${res.path || res.url}${body.placement === 'dock' ? ` (side panel, window ${res.windowId}${res.paneId ? `, pane ${res.paneId}` : ''})` : ''}`,
  }));
}

async function cmdGit({ args, client, json, writeOut, env, pid, cwd, scriptPath }) {
  if (args.shift() !== 'show') usageError(['git', 'show']);
  const background = takeOption(args, ['--background', '-b'], { flag: true });
  const repo = takeOption(args, ['--repo', '-C']) || '.';
  const explicitPane = takeOption(args, ['--pane', '-t']);
  rejectUnknownOptions(args, ['git', 'show']);
  const sourceCtx = collectSourceContext({ explicitPane, env, pid });
  const remaining = rest(args);
  const commit = remaining[0] || 'HEAD';
  if (remaining.length > 1 || !/^(HEAD|[0-9a-f]{4,64})$/i.test(commit)) {
    throw new CliError('invalid_argument', 'expected a commit hash or HEAD', { exitCode: 2 });
  }
  const absRepo = absolutePath(repo, cwd);
  const retryArgs = [
    'git', 'show', commit,
    ...(background ? ['--background'] : []),
    '--repo', absRepo,
    '--pane', '<PANE_ID>',
  ];
  const data = await client.postJson('/api/git/open', {
    path: absRepo,
    commit,
    cwd,
    activate: !background,
    ...sourceCtx,
  }).catch((error) => appendRetryHint(error, formatRetryCommand(retryArgs, { scriptPath })));

  writeOut(formatCliSuccess(data, {
    json,
    formatText: (d) => `requested commit ${d.commit} in ${d.path} (window ${d.windowId}${d.paneId ? `, pane ${d.paneId}` : ''}${background ? ', background' : ''})`,
  }));
}

async function cmdAnnotations({ args, client, json, writeOut, env, pid }) {
  const sub = (!args[0] || args[0].startsWith('-')) ? 'list' : args.shift();
  if (sub === 'list') {
    const scopeKey = takeOption(args, ['--scope']) || '';
    const pathFilter = takeOption(args, ['--path']) || '';
    const windowId = takeOption(args, ['--window']) || '';
    rejectUnknownOptions(args, ['annotations']);
    const query = new URLSearchParams();
    if (scopeKey) query.set('scopeKey', scopeKey);
    if (pathFilter) query.set('path', pathFilter);
    if (windowId) query.set('windowId', windowId);
    const qs = query.toString();
    const data = await client.requestJson('GET', `/api/dock/annotations${qs ? `?${qs}` : ''}`);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => {
        const list = d.annotations || [];
        if (!list.length) return '(no annotations)';
        return list.map((a) => `${a.id}  ${a.path || a.scopeKey}:L${a.startLine}${a.endLine > a.startLine ? `-L${a.endLine}` : ''}  ${a.comment}`).join('\n');
      },
    }));
    return;
  }
  if (sub === 'add') {
    const scopeKey = takeOption(args, ['--scope']) || 'default';
    const path = takeOption(args, ['--path']) || '';
    const startLine = Number(takeOption(args, ['--line']) || '1') || 1;
    const endLine = Number(takeOption(args, ['--end-line']) || String(startLine)) || startLine;
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const windowId = takeOption(args, ['--window']) || null;
    const commentOpt = takeOption(args, ['--comment']);
    rejectUnknownOptions(args, ['annotations']);
    const comment = commentOpt ?? rest(args).join(' ');
    if (!comment) usageError(['annotations']);
    const sourceCtx = collectSourceContext({ explicitPane, env, pid });
    const data = await client.postJson('/api/dock/annotations', {
      scopeKey,
      path,
      startLine,
      endLine,
      comment,
      ...(sourceCtx.paneId ? { paneId: sourceCtx.paneId } : {}),
      ...(windowId ? { windowId } : {}),
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `added ${d.annotation?.id} (${d.annotation?.path || d.annotation?.scopeKey}:L${d.annotation?.startLine})`,
    }));
    return;
  }
  if (sub === 'delete') {
    const idOpt = takeOption(args, ['--id']);
    rejectUnknownOptions(args, ['annotations']);
    const id = idOpt || rest(args)[0];
    if (!id) usageError(['annotations']);
    const data = await client.requestJson('DELETE', `/api/dock/annotations/${encodeURIComponent(id)}`);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => (d.removed ? `deleted annotation ${id}` : `annotation ${id} not found`),
    }));
    return;
  }
  usageError(['annotations']);
}

async function cmdDoc({ args, client, json, writeOut, cwd, platform }) {
  const [action, ...more] = args;
  if (action !== 'path') usageError(['doc', 'path']);
  const html = takeOption(more, ['--html'], { flag: true });
  rejectUnknownOptions(more, ['doc', 'path']);
  const name = rest(more).join(' ').trim();
  if (!name) usageError(['doc', 'path']);
  const result = await client.postJson('/api/agent-docs/draft', { cwd, name, ext: html ? 'html' : undefined });
  writeOut(formatCliSuccess(result, {
    json,
    formatText: (res) => (platform === 'win32' ? res.nativePath : res.path),
  }));
}

function cmdSplit({ args, serverId, json, writeOut, env, cwd, execTmux }) {
  assertLocalOnly('split', serverId, ['Use `anymux pane new --server <id>` for remote windows.']);
  let horizontal = false;
  let vertical = false;
  let targetCwd = null;
  let target = null;
  const remaining = [...args];
  while (remaining.length) {
    const token = remaining[0];
    if (token === '--') {
      remaining.shift();
      break;
    }
    if (!token.startsWith('-') || token === '-') break;
    if (token === '-h' || token === '--horizontal') {
      horizontal = true;
      remaining.shift();
    } else if (token === '-v' || token === '--vertical') {
      vertical = true;
      remaining.shift();
    } else if (token === '-c' || token === '--cwd') {
      if (remaining.length < 2 || remaining[1] === '--') {
        throw new CliError('invalid_argument', `${token} needs a value`, { exitCode: 2 });
      }
      targetCwd = remaining[1];
      remaining.splice(0, 2);
    } else if (token.startsWith('--cwd=')) {
      targetCwd = token.slice('--cwd='.length);
      if (!targetCwd) {
        throw new CliError('invalid_argument', '--cwd needs a non-empty value', { exitCode: 2 });
      }
      remaining.shift();
    } else if (token === '-t' || token === '--pane') {
      if (remaining.length < 2 || remaining[1] === '--') {
        throw new CliError('invalid_argument', `${token} needs a value`, { exitCode: 2 });
      }
      target = remaining[1];
      remaining.splice(0, 2);
    } else if (token.startsWith('--pane=')) {
      target = token.slice('--pane='.length);
      if (!target) {
        throw new CliError('invalid_argument', '--pane needs a non-empty value', { exitCode: 2 });
      }
      remaining.shift();
    } else {
      rejectUnknownOptions([token], ['split']);
    }
  }
  const effectiveCwd = targetCwd || cwd;
  const effectiveTarget = target || currentPane(env);
  const tmuxArgs = ['split-window', '-P', '-F', '#{pane_id}', '-c', effectiveCwd];
  if (horizontal && !vertical) tmuxArgs.push('-h');
  else if (vertical && !horizontal) tmuxArgs.push('-v');
  if (effectiveTarget) tmuxArgs.push('-t', effectiveTarget);
  if (remaining.length > 1) tmuxArgs.push('--', ...remaining);
  else if (remaining.length === 1) tmuxArgs.push(remaining[0]);
  const out = runTmux('split', execTmux, tmuxArgs);
  const paneId = out.trim();
  writeOut(formatCliSuccess({ paneId }, { json, formatText: () => out.trimEnd() }));
}

function cmdRun({ args, serverId, json, writeOut, env, execTmux }) {
  assertLocalOnly('run', serverId, ['`run` targets local tmux directly.']);
  let target = null;
  const remaining = [...args];
  while (remaining.length) {
    const token = remaining[0];
    if (token === '--') {
      remaining.shift();
      break;
    }
    if (!token.startsWith('-') || token === '-') break;
    if (token === '-t' || token === '--pane') {
      if (remaining.length < 2 || remaining[1] === '--') {
        throw new CliError('invalid_argument', `${token} needs a value`, { exitCode: 2 });
      }
      target = remaining[1];
      remaining.splice(0, 2);
    } else if (token.startsWith('--pane=')) {
      target = token.slice('--pane='.length);
      if (!target) {
        throw new CliError('invalid_argument', '--pane needs a non-empty value', { exitCode: 2 });
      }
      remaining.shift();
    } else {
      rejectUnknownOptions([token], ['run']);
    }
  }
  const effectiveTarget = target || currentPane(env);
  const command = remaining.join(' ');
  if (!command) usageError(['run']);
  const base = effectiveTarget ? ['-t', effectiveTarget] : [];
  runTmux('run', execTmux, ['send-keys', ...base, '-l', command]);
  runTmux('run', execTmux, ['send-keys', ...base, 'Enter']);
  if (json) writeOut(formatCliSuccess({ paneId: effectiveTarget, sent: true }, { json: true }));
}

function cmdCapture({ args, serverId, json, writeOut, env, execTmux }) {
  assertLocalOnly('capture', serverId, ['`capture` targets local tmux directly.']);
  const target = takeOption(args, ['-t', '--pane']) || currentPane(env);
  const screen = takeOption(args, ['--screen'], { flag: true });
  const lines = Number.parseInt(takeOption(args, ['-n', '--lines']) || '0', 10);
  rejectUnknownOptions(args, ['capture']);
  const tmuxArgs = ['capture-pane', '-p', '-J'];
  if (target) tmuxArgs.push('-t', target);
  if (!screen && lines > 0) tmuxArgs.push('-S', String(-lines));
  let content = runTmux('capture', execTmux, tmuxArgs);
  if (screen) content = String(content || '').replace(/\n+$/, '\n');
  if (json) {
    writeOut(formatCliSuccess({ paneId: target, screen, content }, { json: true }));
  } else {
    writeOut(content);
  }
}

async function cmdEvents({ args, serverId, writeOut, execTmux = tmux, spawnTmux = spawn }) {
  assertLocalOnly('events', serverId, ['`events` streams local tmux control mode directly.']);
  const filter = takeOption(args, ['--filter', '-f']);
  rejectUnknownOptions(args, ['events']);
  const wanted = filter ? new Set(filter.split(',').map((name) => name.trim()).filter(Boolean)) : null;
  const panesByWindow = new Map();
  try {
    for (const row of execTmux(['list-windows', '-a', '-F', '#{window_id} #{window_layout}']).split('\n')) {
      const [id, layout] = row.split(' ');
      if (id) panesByWindow.set(id, layoutPanes(layout || ''));
    }
  } catch {
    throw new CliError('panel_unavailable', 'no tmux server', { exitCode: 1 });
  }
  const child = spawnTmux('tmux', ['-C', 'attach-session', '-f', 'read-only,ignore-size,no-output'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buffered = '';
  child.stdout?.on('data', (chunk) => {
    buffered += chunk.toString('utf8');
    let newline;
    while ((newline = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, newline).replace(/\r$/, '');
      buffered = buffered.slice(newline + 1);
      for (const event of controlEvents(line, panesByWindow)) {
        if (!wanted || wanted.has(event.event)) writeOut(JSON.stringify(event) + '\n');
      }
    }
  });
  return await new Promise((resolveExit, rejectExit) => {
    let settled = false;
    const onSigint = () => {
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    };
    const cleanup = () => {
      process.off('SIGINT', onSigint);
    };
    process.on('SIGINT', onSigint);
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectExit(wrapTmuxError('events', err));
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveExit(signal === 'SIGINT' ? 0 : (code || 0));
    });
  });
}

async function cmdWorkspace({ args, client, json, writeOut, cwd, env, pid }) {
  if (args[0] === 'checkpoint') {
    args.shift();
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const dispatchId = takeOption(args, ['--dispatch']) || '';
    const status = takeOption(args, ['--status']) || '';
    const commentOpt = takeOption(args, ['--comment']);
    const unread = takeOption(args, ['--unread'], { flag: true });
    rejectUnknownOptions(args, ['workspace', 'checkpoint']);
    const comment = commentOpt ?? rest(args).join(' ');
    const sourceContext = collectSourceContext({ explicitPane, env, pid });
    const data = await client.postJson('/api/orchestration/checkpoint', {
      paneId: sourceContext.paneId || '',
      dispatchId,
      status,
      comment,
      ...(unread ? { unreadAttention: true } : {}),
      sourceContext,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `checkpoint ${d.dispatch?.id} [${d.dispatch?.checkpoint_status}]: ${d.dispatch?.checkpoint_text || ''}`,
    }));
    return;
  }
  const parsed = parseWorkspaceArgs(args);
  if (parsed.sub === 'list') {
    const ws = await client.requestJson('GET', '/api/workspace');
    writeOut(formatCliSuccess(ws, { json }));
    return;
  }
  if (parsed.sub === 'new') {
    let sessionId = parsed.session;
    if (!sessionId) {
      const ws = await client.requestJson('GET', '/api/workspace');
      sessionId = ws?.sessions?.[0]?.id;
    }
    if (!sessionId) {
      const created = await client.requestJson('POST', '/api/workspace/sessions', {
        name: parsed.name || 'work',
        ...(parsed.cwd ? { cwd: absolutePath(parsed.cwd, cwd) } : {}),
      });
      writeOut(formatCliSuccess(created, { json }));
      return;
    }
    const created = await client.requestJson('POST', `/api/workspace/sessions/${encodeURIComponent(sessionId)}/windows`, {
      ...(parsed.name ? { name: parsed.name } : {}),
      ...(parsed.cwd ? { cwd: absolutePath(parsed.cwd, cwd) } : {}),
    });
    writeOut(formatCliSuccess(created, { json }));
    return;
  }
  usageError(['workspace']);
}

async function cmdWorktree({ args, client, json, writeOut, cwd }) {
  const parsed = parseWorktreeArgs(args, cwd);
  const repo = absolutePath(parsed.repo, cwd);
  if (parsed.sub === 'list') {
    const data = await client.requestJson('GET', `/api/worktrees?path=${encodeURIComponent(repo)}`);
    writeOut(formatCliSuccess(data, { json }));
    return;
  }
  if (parsed.sub === 'new' && parsed.target) {
    const data = await client.requestJson('POST', '/api/worktrees', {
      path: repo,
      branch: parsed.target,
      ...(parsed.baseRef ? { baseRef: parsed.baseRef } : {}),
      openWindow: parsed.openWindow,
    });
    writeOut(formatCliSuccess(data, { json }));
    return;
  }
  if (parsed.sub === 'remove' && parsed.target) {
    const data = await client.requestJson('DELETE', '/api/worktrees', {
      path: repo,
      worktreePath: absolutePath(parsed.target, cwd),
      force: parsed.force,
    });
    writeOut(formatCliSuccess(data, { json }));
    return;
  }
  usageError(['worktree']);
}

async function cmdSessions({ args, client, json, writeOut }) {
  const { provider, q, limit } = parseSessionsArgs(args);
  const query = new URLSearchParams();
  if (provider) query.set('provider', provider);
  if (q) query.set('q', q);
  if (limit) query.set('limit', String(limit));
  const data = await client.requestJson('GET', `/api/session-vault/sessions?${query}`);
  writeOut(formatCliSuccess(data, { json }));
}

async function cmdAutomation({ args, client, json, writeOut }) {
  const sub = (!args[0] || args[0].startsWith('-')) ? 'list' : args.shift();
  if (sub === 'list') {
    rejectUnknownOptions(args, ['automation', 'list']);
    const data = await client.requestJson('GET', '/api/automations');
    writeOut(formatCliSuccess(data, { json }));
    return;
  }
  if (sub === 'run') {
    rejectUnknownOptions(args, ['automation', 'run']);
    const id = rest(args)[0];
    if (!id) usageError(['automation', 'run']);
    const data = await client.requestJson('POST', `/api/automations/${encodeURIComponent(id)}/run`, {});
    writeOut(formatCliSuccess(data, { json }));
    return;
  }
  usageError(['automation']);
}

async function cmdMail({ args, client, json, writeOut, env, pid }) {
  const sub = args.shift();
  if (sub === 'send') {
    const to = takeOption(args, ['--to']);
    const from = takeOption(args, ['--from']);
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const type = takeOption(args, ['--type']) || 'status';
    const priority = takeOption(args, ['--priority']) || 'normal';
    const subject = takeOption(args, ['--subject']) || '';
    const bodyOpt = takeOption(args, ['--body']);
    const runId = takeOption(args, ['--run']) || '';
    const threadId = takeOption(args, ['--thread']) || '';
    const replyTo = takeOption(args, ['--reply-to']) || '';
    rejectUnknownOptions(args, ['mail', 'send']);
    const body = bodyOpt ?? rest(args).join(' ');
    if (!to) usageError(['mail', 'send']);
    const sourceContext = collectSourceContext({ explicitPane, env, pid });
    const data = await client.postJson('/api/orchestration/mail/send', {
      to,
      ...(from ? { from } : {}),
      type,
      priority,
      subject,
      body,
      runId,
      threadId,
      replyTo,
      sourceContext,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `sent ${d.count ?? (d.messages || []).length} message(s): ${(d.messages || []).map((m) => m.id).join(', ')}`,
    }));
    return;
  }

  if (sub === 'reply') {
    const id = takeOption(args, ['--id']);
    const from = takeOption(args, ['--from']);
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const subject = takeOption(args, ['--subject']) || '';
    const bodyOpt = takeOption(args, ['--body']);
    rejectUnknownOptions(args, ['mail', 'reply']);
    const body = bodyOpt ?? rest(args).join(' ');
    if (!id || !body) usageError(['mail', 'reply']);
    const sourceContext = collectSourceContext({ explicitPane, env, pid });
    const data = await client.postJson('/api/orchestration/mail/reply', {
      id,
      ...(from ? { from } : {}),
      subject,
      body,
      sourceContext,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `replied ${d.message?.id} -> ${d.message?.to_addr}`,
    }));
    return;
  }

  if (sub === 'ask') {
    const to = takeOption(args, ['--to']);
    const from = takeOption(args, ['--from']);
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const questionOpt = takeOption(args, ['--question']);
    const rawOptions = takeOption(args, ['--options']) || '';
    const wait = takeOption(args, ['--wait'], { flag: true });
    const timeoutMs = Number(takeOption(args, ['--timeout']) || '30000') || 30000;
    const runId = takeOption(args, ['--run']) || '';
    const dispatchId = takeOption(args, ['--dispatch']) || '';
    const subject = takeOption(args, ['--subject']) || '';
    const priority = takeOption(args, ['--priority']) || 'high';
    rejectUnknownOptions(args, ['mail', 'ask']);
    const question = questionOpt ?? rest(args).join(' ');
    if (!to || !question) usageError(['mail', 'ask']);
    const options = rawOptions ? rawOptions.split(',').map((o) => o.trim()).filter(Boolean) : [];
    const sourceContext = collectSourceContext({ explicitPane, env, pid });
    const data = await client.postJson('/api/orchestration/mail/ask', {
      to,
      ...(from ? { from } : {}),
      question,
      options,
      wait,
      timeoutMs,
      runId,
      dispatchId,
      subject,
      priority,
      sourceContext,
    }, wait ? { timeoutMs: Math.max(15_000, timeoutMs + 5_000) } : undefined);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => {
        if (d.replyBatch?.formatted) return d.replyBatch.formatted;
        return `asked ${d.message?.id} -> ${d.message?.to_addr}`;
      },
    }));
    return;
  }

  if (sub === 'check') {
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const addr = takeOption(args, ['--addr']);
    const typeFilter = takeOption(args, ['--type']);
    const wait = takeOption(args, ['--wait'], { flag: true });
    const timeoutMs = Number(takeOption(args, ['--timeout']) || '30000') || 30000;
    const ackBatchId = takeOption(args, ['--ack']);
    const all = takeOption(args, ['--all'], { flag: true });
    const noMarkRead = takeOption(args, ['--no-mark-read'], { flag: true });
    const limit = Number(takeOption(args, ['--limit']) || '20') || 20;
    rejectUnknownOptions(args, ['mail', 'check']);
    const sourceContext = collectSourceContext({ explicitPane, env, pid });
    const targetAddr = addr || explicitPane || sourceContext.paneId;
    if (!targetAddr) usageError(['mail', 'check']);
    const data = await client.postJson('/api/orchestration/mail/check', {
      addr: targetAddr,
      ...(typeFilter ? { types: typeFilter.split(',').map((t) => t.trim()).filter(Boolean) } : {}),
      wait,
      timeoutMs,
      ...(ackBatchId ? { ackBatchId } : {}),
      unreadOnly: !all,
      markRead: !noMarkRead,
      limit,
      sourceContext,
    }, wait ? { timeoutMs: Math.max(15_000, timeoutMs + 5_000) } : undefined);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => (d.messages?.length ? d.formatted : '(no unread messages)'),
    }));
    return;
  }

  if (sub === 'inbox') {
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const addr = takeOption(args, ['--addr']);
    const unreadOnly = takeOption(args, ['--unread'], { flag: true });
    const limit = Number(takeOption(args, ['--limit']) || '50') || 50;
    rejectUnknownOptions(args, ['mail', 'inbox']);
    const target = addr || explicitPane || currentPane(env);
    if (!target) usageError(['mail', 'inbox']);
    const query = new URLSearchParams();
    query.set('addr', target);
    if (unreadOnly) query.set('includeRead', 'false');
    if (limit) query.set('limit', String(limit));
    const data = await client.requestJson('GET', `/api/orchestration/mail/inbox?${query}`);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => {
        const msgs = d.messages || [];
        if (!msgs.length) return '(empty inbox)';
        return msgs.map((m) => `${m.id}  [${m.read_at ? 'read' : 'unread'}]  from=${m.from_addr}  ${m.type}  ${m.subject}`).join('\n');
      },
    }));
    return;
  }

  usageError(['mail']);
}

async function cmdGate({ args, client, json, writeOut, env, pid }) {
  const sub = (!args[0] || args[0].startsWith('-')) ? 'list' : args.shift();
  if (sub === 'list') {
    const status = takeOption(args, ['--status']) || '';
    const runId = takeOption(args, ['--run']) || '';
    rejectUnknownOptions(args, ['gate', 'list']);
    const query = new URLSearchParams();
    if (status) query.set('status', status);
    if (runId) query.set('runId', runId);
    const qs = query.toString();
    const data = await client.requestJson('GET', `/api/orchestration/gates${qs ? `?${qs}` : ''}`);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => {
        const gates = d.gates || [];
        if (!gates.length) return '(no decision gates)';
        return gates.map((g) => `${g.id}  [${g.status}]  ${g.title}  (${g.question})`).join('\n');
      },
    }));
    return;
  }

  if (sub === 'create') {
    const title = takeOption(args, ['--title']) || '';
    const questionOpt = takeOption(args, ['--question']);
    const rawOptions = takeOption(args, ['--options']) || '';
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const dispatchId = takeOption(args, ['--dispatch']) || '';
    const taskId = takeOption(args, ['--task']) || '';
    const runId = takeOption(args, ['--run']) || '';
    rejectUnknownOptions(args, ['gate', 'create']);
    const question = questionOpt ?? rest(args).join(' ');
    if (!question) usageError(['gate', 'create']);
    const options = rawOptions ? rawOptions.split(',').map((o) => o.trim()).filter(Boolean) : [];
    const sourceContext = collectSourceContext({ explicitPane, env, pid });
    const data = await client.postJson('/api/orchestration/gates', {
      title,
      question,
      options,
      paneId: sourceContext.paneId || '',
      dispatchId,
      taskId,
      runId,
      sourceContext,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `gate ${d.gate?.id} [${d.gate?.status}]`,
    }));
    return;
  }

  if (sub === 'resolve') {
    const id = takeOption(args, ['--id']);
    const choice = takeOption(args, ['--choice']);
    const rationale = takeOption(args, ['--rationale']) || '';
    rejectUnknownOptions(args, ['gate', 'resolve']);
    if (!id || !choice) usageError(['gate', 'resolve']);
    const data = await client.postJson(`/api/orchestration/gates/${encodeURIComponent(id)}/resolve`, {
      chosenOption: choice,
      rationale,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `resolved ${d.gate?.id} -> ${d.gate?.chosen_option}`,
    }));
    return;
  }

  usageError(['gate']);
}

async function cmdWhereAmI({ args, client, json, writeOut, env }) {
  const explicitPane = takeOption(args, ['--pane', '-t']);
  rejectUnknownOptions(args, ['whereami']);
  const pane = explicitPane || currentPane(env);
  const qs = pane ? `?pane=${encodeURIComponent(pane)}` : '';
  const data = await client.requestJson('GET', `/api/context/whereami${qs}`);
  writeOut(formatCliSuccess(data, {
    json,
    formatText: (d) => `${d.paneId} (${d.sessionName}:${d.windowIndex}:${d.windowName}) cwd=${d.cwd} cmd=${d.command} team=${d.teamCount}`,
  }));
}

async function cmdContext({ args, client, json, writeOut, env }) {
  const explicitPane = takeOption(args, ['--pane', '-t']);
  const includePorts = takeOption(args, ['--ports'], { flag: true });
  rejectUnknownOptions(args, ['context']);
  const pane = explicitPane || currentPane(env);
  const query = new URLSearchParams();
  if (pane) query.set('pane', pane);
  if (includePorts) query.set('includePorts', '1');
  const qs = query.toString();
  const data = await client.requestJson('GET', `/api/context${qs ? `?${qs}` : ''}`);
  writeOut(formatCliSuccess(data, {
    json,
    formatText: (d) => {
      const head = `${d.self?.paneId} (${d.self?.sessionName}:${d.window?.index}:${d.window?.name}) cwd=${d.self?.cwd}`;
      return d.window?.asciiLayout ? `${head}\n${d.window.asciiLayout}` : head;
    },
  }));
}

async function cmdWorker({ args, client, json, writeOut, env, pid, cwd }) {
  const sub = (!args[0] || args[0].startsWith('-')) ? 'list' : args.shift();
  if (sub === 'start') {
    const agentType = takeOption(args, ['--agent']) || 'codex';
    const name = takeOption(args, ['--name']) || '';
    const promptOpt = takeOption(args, ['--prompt']);
    const specFile = takeOption(args, ['--spec']) || '';
    const placeMode = takeOption(args, ['--place']) || 'background';
    const worktreeMode = takeOption(args, ['--worktree']) || 'current';
    const branch = takeOption(args, ['--branch']) || null;
    const baseRef = takeOption(args, ['--base']) || null;
    const repo = takeOption(args, ['--repo', '-C']);
    const model = takeOption(args, ['--model']) || '';
    const command = takeOption(args, ['--command']) || '';
    const runId = takeOption(args, ['--run']) || '';
    const taskId = takeOption(args, ['--task']) || '';
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const keepOpen = takeOption(args, ['--keep-open'], { flag: true });
    rejectUnknownOptions(args, ['worker', 'start']);
    const prompt = promptOpt ?? rest(args).join(' ');
    const sourceContext = collectSourceContext({ explicitPane, env, pid });
    const data = await client.postJson('/api/orchestration/workers/start', {
      parentPaneId: sourceContext.paneId || '',
      agentType,
      name,
      prompt,
      specFile: specFile ? absolutePath(specFile, cwd) : '',
      placeMode,
      worktreeMode,
      ...(branch ? { branch } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(repo ? { repoPath: absolutePath(repo, cwd) } : {}),
      model,
      command,
      runId,
      taskId,
      keepOpen,
      sourceContext,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `started ${d.dispatch?.id} (${d.dispatch?.name}) in ${d.dispatch?.pane_id} [${d.dispatch?.place_mode}]`,
    }));
    return;
  }

  if (sub === 'list') {
    const runId = takeOption(args, ['--run']) || '';
    const pane = takeOption(args, ['--pane', '-t']) || '';
    const all = takeOption(args, ['--all'], { flag: true });
    rejectUnknownOptions(args, ['worker', 'list']);
    const query = new URLSearchParams();
    if (runId) query.set('runId', runId);
    if (pane) query.set('parentPaneId', pane);
    if (all) query.set('includeSettled', '1');
    const qs = query.toString();
    const data = await client.requestJson('GET', `/api/orchestration/workers${qs ? `?${qs}` : ''}`);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => {
        const list = d.workers || [];
        if (!list.length) return '(no workers)';
        return list.map((w) => `${w.id}  ${w.name}  ${w.pane_id}  [${w.agentStatus?.status || w.state}]  ${w.place_mode}`).join('\n');
      },
    }));
    return;
  }

  if (sub === 'show') {
    rejectUnknownOptions(args, ['worker', 'show']);
    const id = rest(args)[0];
    if (!id) usageError(['worker', 'show']);
    const data = await client.requestJson('GET', `/api/orchestration/workers/${encodeURIComponent(id)}`);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `${d.worker?.id}  ${d.worker?.name}  ${d.worker?.pane_id}  [${d.worker?.state}]`,
    }));
    return;
  }

  if (sub === 'read') {
    const lines = Number(takeOption(args, ['--lines', '-n']) || '80') || 80;
    rejectUnknownOptions(args, ['worker', 'read']);
    const id = rest(args)[0];
    if (!id) usageError(['worker', 'read']);
    const data = await client.requestJson('GET', `/api/orchestration/workers/${encodeURIComponent(id)}/read?lines=${lines}`);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => d.content || '',
    }));
    return;
  }

  if (sub === 'join') {
    const dir = takeOption(args, ['--dir', '-d']) || 'right';
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const size = takeOption(args, ['--size']);
    rejectUnknownOptions(args, ['worker', 'join']);
    const id = rest(args)[0];
    if (!id) usageError(['worker', 'join']);
    const sourceContext = collectSourceContext({ explicitPane, env, pid });
    const data = await client.postJson(`/api/orchestration/workers/${encodeURIComponent(id)}/join`, {
      direction: dir,
      ...(sourceContext.paneId ? { targetPaneId: sourceContext.paneId } : {}),
      ...(size ? { size } : {}),
      sourceContext,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `joined ${d.dispatch?.id} (${d.direction})`,
    }));
    return;
  }

  if (sub === 'break') {
    rejectUnknownOptions(args, ['worker', 'break']);
    const id = rest(args)[0];
    if (!id) usageError(['worker', 'break']);
    const data = await client.postJson(`/api/orchestration/workers/${encodeURIComponent(id)}/break`, {});
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `collapsed ${d.dispatch?.id} to background`,
    }));
    return;
  }

  if (sub === 'approve') {
    const deny = takeOption(args, ['--deny'], { flag: true });
    const key = takeOption(args, ['--key']);
    rejectUnknownOptions(args, ['worker', 'approve']);
    const id = rest(args)[0];
    if (!id) usageError(['worker', 'approve']);
    const data = await client.postJson(`/api/orchestration/workers/${encodeURIComponent(id)}/approve`, {
      allow: !deny,
      ...(key ? { key } : {}),
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `${d.allowed ? 'approved' : 'denied'} ${d.dispatch?.id} (${d.key})`,
    }));
    return;
  }

  if (sub === 'stop') {
    const keepPane = takeOption(args, ['--keep-pane'], { flag: true });
    rejectUnknownOptions(args, ['worker', 'stop']);
    const id = rest(args)[0];
    if (!id) usageError(['worker', 'stop']);
    const data = await client.postJson(`/api/orchestration/workers/${encodeURIComponent(id)}/stop`, {
      killPane: !keepPane,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `stopped ${d.dispatch?.id}`,
    }));
    return;
  }

  if (sub === 'keep-open') {
    const off = takeOption(args, ['--off'], { flag: true });
    rejectUnknownOptions(args, ['worker', 'keep-open']);
    const id = rest(args)[0];
    if (!id) usageError(['worker', 'keep-open']);
    const data = await client.requestJson('PATCH', `/api/orchestration/workers/${encodeURIComponent(id)}`, {
      keepOpen: !off,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `keepOpen=${Boolean(d.worker?.keep_open)} on ${d.worker?.id}`,
    }));
    return;
  }

  if (sub === 'sleep') {
    rejectUnknownOptions(args, ['worker', 'sleep']);
    const id = rest(args)[0];
    if (!id) usageError(['worker', 'sleep']);
    const data = await client.postJson(`/api/orchestration/workers/${encodeURIComponent(id)}/sleep`, {});
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `sleeping ${d.dispatch?.id}${d.sessionId ? ` (session ${d.sessionId})` : ''}`,
    }));
    return;
  }

  if (sub === 'resume') {
    const sessionId = takeOption(args, ['--session', '-s']) || null;
    rejectUnknownOptions(args, ['worker', 'resume']);
    const id = rest(args)[0];
    if (!id) usageError(['worker', 'resume']);
    const data = await client.postJson(`/api/orchestration/workers/${encodeURIComponent(id)}/resume`, {
      ...(sessionId ? { sessionId } : {}),
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `resumed ${d.dispatch?.id} in ${d.dispatch?.pane_id}`,
    }));
    return;
  }

  usageError(['worker']);
}

function parseJsonArgOrFile(raw, label, cwd) {
  let source = raw;
  if (source.startsWith('@')) {
    const filePath = absolutePath(source.slice(1), cwd);
    try {
      source = readFileSync(filePath, 'utf8');
    } catch (err) {
      throw new CliError('invalid_argument', `Cannot read file for ${label} (${filePath}): ${err.message}`, {
        data: { label, path: filePath, ...(err?.code ? { code: err.code } : {}) },
        exitCode: 2,
      });
    }
  }
  try {
    return JSON.parse(source);
  } catch (err) {
    throw new CliError('invalid_argument', `Invalid JSON for ${label}: ${err.message}`, { exitCode: 2 });
  }
}

async function cmdTeam({ args, client, json, writeOut, cwd }) {
  const sub = (!args[0] || args[0].startsWith('-')) ? 'list' : args.shift();
  if (sub === 'list') {
    rejectUnknownOptions(args, ['team', 'list']);
    const data = await client.requestJson('GET', '/api/orchestration/runs');
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => {
        const runs = d.runs || [];
        if (!runs.length) return '(no teams)';
        return runs.map((r) => `${r.id}  [${r.status}]  ${r.title}`).join('\n');
      },
    }));
    return;
  }

  if (sub === 'show') {
    rejectUnknownOptions(args, ['team', 'show']);
    const runId = rest(args)[0];
    if (!runId) usageError(['team', 'show']);
    const data = await client.requestJson('GET', `/api/orchestration/runs/${encodeURIComponent(runId)}`);
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `${d.run?.id} [${d.run?.status}] ${d.run?.title} (${(d.tasks || []).length} tasks)`,
    }));
    return;
  }

  if (sub === 'create') {
    const title = takeOption(args, ['--title']) || '';
    const tasksRaw = takeOption(args, ['--tasks']);
    const edgesRaw = takeOption(args, ['--edges']);
    const rootCwdOpt = takeOption(args, ['--cwd', '-C']);
    rejectUnknownOptions(args, ['team', 'create']);
    if (!title || !tasksRaw) usageError(['team', 'create']);
    const tasks = parseJsonArgOrFile(tasksRaw, '--tasks', cwd);
    const edges = edgesRaw ? parseJsonArgOrFile(edgesRaw, '--edges', cwd) : [];
    const data = await client.postJson('/api/orchestration/runs', {
      title,
      rootCwd: rootCwdOpt ? absolutePath(rootCwdOpt, cwd) : cwd,
      tasks,
      edges,
    });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `created ${d.run?.id}: ${d.run?.title} (${(d.tasks || []).length} tasks)`,
    }));
    return;
  }

  usageError(['team']);
}

const PANE_TARGET_SUBS = new Set(['set-kind', 'zoom', 'break', 'clear', 'rename']);

async function cmdPane({ args, client, json, writeOut, env }) {
  if (args[0] === 'wait') {
    args.shift();
    const explicitPane = takeOption(args, ['--pane', '-t']);
    const targetState = takeOption(args, ['--for']) || 'idle';
    const timeoutMs = Number(takeOption(args, ['--timeout']) || '30000') || 30000;
    rejectUnknownOptions(args, ['pane', 'wait']);
    const targetPane = explicitPane || currentPane(env);
    if (!targetPane) throw new CliError('invalid_argument', 'pane id required (--pane %N)', { exitCode: 2 });
    const data = await client.postJson(`/api/orchestration/panes/${encodeURIComponent(targetPane)}/wait`, {
      target: targetState,
      timeoutMs,
    }, { timeoutMs: Math.max(15_000, timeoutMs + 5_000) });
    writeOut(formatCliSuccess(data, {
      json,
      formatText: (d) => `${d.paneId}: ${d.matched ? `matched ${d.target}` : `timed out waiting for ${d.target}`}`,
    }));
    return;
  }
  const parsed = parsePaneArgs(args, currentPane(env));
  if (parsed.sub === 'new' || parsed.sub === 'open') {
    const winId = parsed.windowId || (await client.requestJson('GET', '/api/workspace'))?.sessions?.[0]?.windows?.[0]?.id;
    if (!winId) throw new CliError('invalid_argument', 'window id required (--window @id)', { exitCode: 2 });
    const direction = parsed.dir === 'v' || parsed.dir === 'vertical' ? 'vertical' : 'horizontal';
    if (parsed.sub === 'open' && !parsed.kind) {
      throw new CliError('invalid_argument', 'pane kind required (e.g. browser|diff|doc)', { exitCode: 2 });
    }
    const data = await client.requestJson('POST', `/api/workspace/windows/${encodeURIComponent(winId)}/panes`, {
      ...(parsed.pane ? { paneId: parsed.pane } : {}),
      direction,
      ...(parsed.sub === 'open' ? { kind: parsed.kind, ...(parsed.payload ? { payload: parsed.payload } : {}), ...(parsed.label ? { label: parsed.label } : {}) } : {}),
    });
    writeOut(formatCliSuccess(data, { json }));
    return;
  }
  if (!PANE_TARGET_SUBS.has(parsed.sub)) {
    usageError(['pane']);
  }
  if (!parsed.pane) throw new CliError('invalid_argument', 'pane id required (--pane %N)', { exitCode: 2 });
  const encodedPane = encodeURIComponent(parsed.pane);
  if (parsed.sub === 'set-kind') {
    if (!parsed.kind) throw new CliError('invalid_argument', 'pane kind required (e.g. terminal|browser|diff|doc)', { exitCode: 2 });
    const body = { kind: parsed.kind, ...(parsed.payload !== '' ? { payload: parsed.payload } : {}) };
    const data = await client.requestJson('PATCH', `/api/workspace/panes/${encodedPane}`, body);
    writeOut(formatCliSuccess(data, { json, formatText: (d) => JSON.stringify(d) }));
  } else if (parsed.sub === 'zoom') {
    const data = await client.requestJson('POST', `/api/workspace/panes/${encodedPane}/zoom`, {});
    writeOut(formatCliSuccess(data, { json, formatText: (d) => JSON.stringify(d) }));
  } else if (parsed.sub === 'break') {
    const data = await client.requestJson('POST', `/api/workspace/panes/${encodedPane}/break`, {});
    writeOut(formatCliSuccess(data, { json, formatText: (d) => JSON.stringify(d) }));
  } else if (parsed.sub === 'clear') {
    const data = await client.requestJson('POST', `/api/workspace/panes/${encodedPane}/clear`, {});
    writeOut(formatCliSuccess(data, { json, formatText: (d) => JSON.stringify(d) }));
  } else if (parsed.sub === 'rename') {
    if (!parsed.label) usageError(['pane', 'rename']);
    const data = await client.requestJson('PATCH', `/api/workspace/panes/${encodedPane}`, { label: parsed.label });
    writeOut(formatCliSuccess(data, { json, formatText: (d) => JSON.stringify(d) }));
  }
}

async function cmdBrowser({ args, client, json, writeOut, env }) {
  const sub = (!args[0] || args[0].startsWith('-')) ? 'status' : args.shift();
  if (sub === 'status') {
    rejectUnknownOptions(args, ['browser', 'status']);
    const status = await client.requestJson('GET', '/api/browser/agent-browser');
    writeOut(formatCliSuccess(status, { json }));
    return;
  }
  if (sub === 'open' || sub === 'snapshot' || sub === 'screenshot' || sub === 'get-url' || sub === 'close') {
    try {
      const result = await client.requestJson('POST', '/api/browser/agent-browser', { command: sub, args });
      writeOut(formatCliSuccess(result, { json }));
      return;
    } catch (err) {
      if (sub === 'open' && args[0] && /^https?:\/\//i.test(args[0])) {
        const opened = await client.postJson('/api/open', { url: args[0], ...(currentPane(env) ? { paneId: currentPane(env) } : {}) });
        writeOut(formatCliSuccess(opened, { json }));
        return;
      }
      throw err;
    }
  }
  usageError(['browser']);
}

export async function runCli(argv, deps = {}) {
  const env = deps.env || process.env;
  const cwd = deps.cwd || process.cwd();
  const pid = deps.pid ?? process.pid;
  const platform = deps.platform || process.platform;
  const scriptPath = deps.scriptPath !== undefined ? deps.scriptPath : process.argv[1];
  const writeOut = deps.writeOut || ((text) => process.stdout.write(text));
  const writeErr = deps.writeErr || ((text) => process.stderr.write(text));
  const execTmux = deps.execTmux || tmux;

  let jsonFlag = false;
  try {
    const parsed = extractGlobalOptions(argv, env);
    jsonFlag = parsed.json;
    const args = parsed.args;
    const serverId = parsed.serverId;

    if (parsed.version && args.length === 0) {
      writeOut(formatCliSuccess({ version: CLI_VERSION }, {
        json: jsonFlag,
        formatText: (d) => d.version,
      }));
      return 0;
    }

    if (args[0] === 'help') {
      const target = helpPathFromTokens(args.slice(1));
      const helpText = target.length ? formatCommandHelp(target) : formatRootHelp();
      if (!helpText) {
        throw new CliError('unknown_command', `Unknown help topic: ${args.slice(1).join(' ')}`, {
          nextSteps: ['Run `anymux --help` to see available commands.'],
          exitCode: 2,
        });
      }
      writeOut(helpText + '\n');
      return 0;
    }

    if (parsed.help || args.length === 0) {
      const target = helpPathFromTokens(args);
      if (target.length) {
        const helpText = formatCommandHelp(target);
        if (!helpText) {
          const topic = target.join(' ');
          const candidates = suggestCommands(topic);
          const nextSteps = [];
          if (candidates.length) nextSteps.push(`Did you mean: ${candidates.join(', ')}?`);
          nextSteps.push('Run `anymux --help` to see available commands.');
          throw new CliError('unknown_command', `Unknown command: ${topic}`, {
            data: { command: topic, suggestions: candidates },
            nextSteps,
            exitCode: 2,
          });
        }
        writeOut(helpText + '\n');
        return 0;
      }
      writeOut(formatRootHelp() + '\n');
      return 0;
    }

    const client = deps.client || createPanelClient({
      serverId,
      env,
      ...(deps.readPairingFn ? { readPairingFn: deps.readPairingFn } : {}),
      ...(deps.transport ? { transport: deps.transport } : {}),
    });

    const [command, ...restArgs] = args;
    switch (command) {
      case 'status':
        await cmdStatus({ args: restArgs, client, json: jsonFlag, writeOut });
        return 0;
      case 'agent-context':
        cmdAgentContext({ args: restArgs, serverId, json: jsonFlag, writeOut });
        return 0;
      case 'server':
      case 'servers':
        await cmdServer({ args: restArgs, client, json: jsonFlag, writeOut });
        return 0;
      case 'skills':
        await cmdSkills({
          args: restArgs,
          client,
          json: jsonFlag,
          writeOut,
          writeErr,
          projectDir: deps.projectDir,
          userHome: deps.userHome,
          env,
        });
        return 0;
      case 'open':
        await cmdOpen({ args: restArgs, client, json: jsonFlag, writeOut, env, pid, cwd, scriptPath });
        return 0;
      case 'annotations':
        await cmdAnnotations({ args: restArgs, client, json: jsonFlag, writeOut, env, pid });
        return 0;
      case 'doc':
        await cmdDoc({ args: restArgs, client, json: jsonFlag, writeOut, cwd, platform });
        return 0;
      case 'git':
        await cmdGit({ args: restArgs, client, json: jsonFlag, writeOut, env, pid, cwd, scriptPath });
        return 0;
      case 'workspace':
        await cmdWorkspace({ args: restArgs, client, json: jsonFlag, writeOut, cwd, env, pid });
        return 0;
      case 'whereami':
        await cmdWhereAmI({ args: restArgs, client, json: jsonFlag, writeOut, env });
        return 0;
      case 'context':
        await cmdContext({ args: restArgs, client, json: jsonFlag, writeOut, env });
        return 0;
      case 'worktree':
        await cmdWorktree({ args: restArgs, client, json: jsonFlag, writeOut, cwd });
        return 0;
      case 'sessions':
        await cmdSessions({ args: restArgs, client, json: jsonFlag, writeOut });
        return 0;
      case 'automation':
        await cmdAutomation({ args: restArgs, client, json: jsonFlag, writeOut });
        return 0;
      case 'mail':
        await cmdMail({ args: restArgs, client, json: jsonFlag, writeOut, env, pid });
        return 0;
      case 'gate':
        await cmdGate({ args: restArgs, client, json: jsonFlag, writeOut, env, pid });
        return 0;
      case 'worker':
        await cmdWorker({ args: restArgs, client, json: jsonFlag, writeOut, env, pid, cwd });
        return 0;
      case 'team':
        await cmdTeam({ args: restArgs, client, json: jsonFlag, writeOut, cwd });
        return 0;
      case 'pane':
        await cmdPane({ args: restArgs, client, json: jsonFlag, writeOut, env });
        return 0;
      case 'browser':
        await cmdBrowser({ args: restArgs, client, json: jsonFlag, writeOut, env });
        return 0;
      case 'split':
        cmdSplit({ args: restArgs, serverId, json: jsonFlag, writeOut, env, cwd, execTmux });
        return 0;
      case 'run':
        cmdRun({ args: restArgs, serverId, json: jsonFlag, writeOut, env, execTmux });
        return 0;
      case 'capture':
        cmdCapture({ args: restArgs, serverId, json: jsonFlag, writeOut, env, execTmux });
        return 0;
      case 'events':
        return await cmdEvents({ args: restArgs, serverId, writeOut, execTmux, spawnTmux: deps.spawnTmux });
      default: {
        const candidates = suggestCommands(command);
        const nextSteps = [];
        if (candidates.length) nextSteps.push(`Did you mean: ${candidates.join(', ')}?`);
        nextSteps.push('Run `anymux --help` or `anymux agent-context --json`.');
        throw new CliError('unknown_command', `Unknown command: ${command}`, {
          data: { command, suggestions: candidates },
          nextSteps,
          exitCode: 2,
        });
      }
    }
  } catch (error) {
    if (jsonFlag && error instanceof CliError && error._conciseMessage) {
      error.message = error._conciseMessage;
    }
    const formatted = formatCliError(error, { json: jsonFlag });
    if (formatted.stream === 'stdout') writeOut(formatted.text);
    else writeErr(formatted.text);
    return formatted.exitCode;
  }
}

const invokedDirectly = process.argv[1] && /anymux(\.mjs)?$/.test(process.argv[1].replace(/\\/g, '/'));
if (invokedDirectly) {
  runCli(process.argv.slice(2)).then((code) => {
    if (code) process.exit(code);
  });
}
