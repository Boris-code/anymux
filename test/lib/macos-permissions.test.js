import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listen, request } from './api-helpers.js';
import {
  buildMacosPermissionsMatrix,
  defaultFullDiskAccessProbePaths,
  inspectLiveTmuxAttribution,
  openPrivacySettings,
  parseCodesignOutput,
  probeFullDiskAccess,
  probeTmuxFullDiskAccess,
  probeTmuxGuiSession,
  probeTmuxRuntimePermissions,
  requestTmuxPermission,
  resolveSafePython3,
} from '../../lib/macos-permissions/probe.js';
import {
  isAnymuxAttributedPrompt,
  parseTccPromptEvent,
  TccPromptStore,
} from '../../lib/macos-permissions/tcc-prompt-watch.js';
import { createMacosPermissionsRouter } from '../../plugins/macos-permissions/index.js';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe('macOS permissions probe and attribution', () => {
  it('probes Full Disk Access silently via TCC.db open/read', async () => {
    expect(await probeFullDiskAccess({ platform: 'linux' })).toBe('unsupported');
    expect(await probeFullDiskAccess({ platform: 'darwin', homeDir: '/Users/test', openFile: async () => {} })).toBe('granted');
    expect(await probeFullDiskAccess({
      platform: 'darwin',
      homeDir: '/Users/test',
      openFile: async () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); },
    })).toBe('denied');
    expect(await probeFullDiskAccess({
      platform: 'darwin',
      homeDir: '/Users/test',
      openFile: async () => { throw Object.assign(new Error('eacces'), { code: 'EACCES' }); },
    })).toBe('denied');
    expect(await probeFullDiskAccess({
      platform: 'darwin',
      homeDir: '/Users/test',
      openFile: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    })).toBe('unknown');

    // Falls back past missing user TCC.db to /Library/Application Support/com.apple.TCC/TCC.db
    const candidates = defaultFullDiskAccessProbePaths('/Users/test');
    expect(candidates[1]).toBe('/Library/Application Support/com.apple.TCC/TCC.db');
    expect(await probeFullDiskAccess({
      platform: 'darwin',
      homeDir: '/Users/test',
      openFile: async (p) => {
        if (p.startsWith('/Users/test')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        if (p === '/Library/Application Support/com.apple.TCC/TCC.db') {
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        }
      },
    })).toBe('denied');
    expect(await probeFullDiskAccess({
      platform: 'darwin',
      homeDir: '/Users/test',
      openFile: async (p) => {
        if (p !== '/Library/Application Support/com.apple.TCC/TCC.db') {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        }
      },
    })).toBe('granted');
  });

  it('probes runtime Accessibility, Screen Recording, and Automation silently inside tmux', async () => {
    expect(await probeTmuxRuntimePermissions({ platform: 'linux' })).toEqual({
      accessibility: { status: 'unsupported' },
      screen: { status: 'unsupported' },
      automation: { status: 'unsupported', targets: {} },
    });

    expect(await probeTmuxRuntimePermissions({
      platform: 'darwin',
      tmuxRun: async () => { throw new Error('no server running'); },
    })).toEqual({
      accessibility: { status: 'not_running' },
      screen: { status: 'not_running' },
      automation: { status: 'not_running', targets: {} },
    });

    const pythonProbe = await probeTmuxRuntimePermissions({
      platform: 'darwin',
      pythonBin: '/Library/Developer/CommandLineTools/usr/bin/python3',
      tmuxRun: async (args) => {
        if (args[0] === 'display-message') return '6165\n';
        return JSON.stringify({
          accessibility: 'denied',
          screen: 'granted',
          automation: 'not_determined',
          targets: { 'com.apple.finder': 'not_determined', 'com.apple.systemevents': 'not_running' },
        }) + '\n';
      },
    });
    expect(pythonProbe).toEqual({
      accessibility: { status: 'denied' },
      screen: { status: 'granted' },
      automation: {
        status: 'not_determined',
        targets: { 'com.apple.finder': 'not_determined', 'com.apple.systemevents': 'not_running' },
      },
    });

    // When no non-shim python3 exists, never call /usr/bin/python3 stub; fall back to JXA for accessibility
    expect(resolveSafePython3({ exists: () => false })).toBeNull();
    const jxaFallback = await probeTmuxRuntimePermissions({
      platform: 'darwin',
      pythonBin: false,
      tmuxRun: async (args) => {
        if (args[0] === 'display-message') return '6165\n';
        expect(args[1]).toContain('/usr/bin/osascript');
        expect(args[1]).not.toContain('python3');
        return 'true\n';
      },
    });
    expect(jxaFallback).toEqual({
      accessibility: { status: 'granted' },
      screen: { status: 'unknown' },
      automation: { status: 'unknown', targets: {} },
    });
  });

  it('builds unified 6-row permissions matrix accurately for granted, partial, denied, and uncheckable states', () => {
    const allDenied = buildMacosPermissionsMatrix({
      platform: 'darwin',
      panelFda: 'denied',
      tmuxFda: 'denied',
      runtimePermissions: {
        accessibility: { status: 'denied' },
        screen: { status: 'granted' },
        automation: {
          status: 'not_determined',
          targets: { 'com.apple.finder': 'not_determined', 'com.apple.systemevents': 'not_running' },
        },
      },
    });
    expect(allDenied['full-disk-access'].status).toBe('denied');
    expect(allDenied['files-and-folders'].status).toBe('uncheckable');
    expect(allDenied['local-network'].status).toBe('uncheckable');
    expect(allDenied.automation.status).toBe('not_determined');
    expect(allDenied.automation.detail).toContain('访达（Finder）');
    expect(allDenied.accessibility.status).toBe('denied');
    expect(allDenied.screen.status).toBe('granted');

    // When tmux helper has FDA, standalone Node panel lacking FDA still yields granted FDA + covered files-and-folders
    const tmuxFdaGranted = buildMacosPermissionsMatrix({
      platform: 'darwin',
      panelFda: 'denied',
      tmuxFda: 'granted',
      runtimePermissions: {
        accessibility: { status: 'granted' },
        screen: { status: 'granted' },
        automation: { status: 'denied', targets: { 'com.apple.finder': 'denied' } },
      },
    });
    expect(tmuxFdaGranted['full-disk-access'].status).toBe('granted');
    expect(tmuxFdaGranted['files-and-folders'].status).toBe('covered');
    expect(tmuxFdaGranted.automation.status).toBe('rejected');
  });

  it('probes tmux Full Disk Access inside the running tmux server', async () => {
    expect(await probeTmuxFullDiskAccess({ platform: 'linux' })).toBe('unsupported');
    expect(await probeTmuxFullDiskAccess({
      platform: 'darwin',
      tmuxRun: async () => { throw new Error('no server running'); },
    })).toBe('not_running');
    expect(await probeTmuxFullDiskAccess({
      platform: 'darwin',
      tmuxRun: async (args) => (args[0] === 'display-message' ? '18130\n' : 'denied\n'),
    })).toBe('denied');
    expect(await probeTmuxFullDiskAccess({
      platform: 'darwin',
      tmuxRun: async (args) => (args[0] === 'display-message' ? '18130\n' : 'granted\n'),
    })).toBe('granted');
  });

  it('parses codesign output for ad-hoc vs signed bundles', () => {
    const adhoc = parseCodesignOutput(
      'Identifier=.tmux.new.4717\nSignature=adhoc\nTeamIdentifier=not set\n',
      '',
    );
    expect(adhoc).toEqual({
      identifier: '.tmux.new.4717',
      adhoc: true,
      authority: null,
      teamIdentifier: null,
      designatedRequirement: null,
    });

    const signed = parseCodesignOutput(
      'Identifier=com.anymux.app\nAuthority=HaoDouDou Dev\nTeamIdentifier=not set\n',
      'designated => identifier "com.anymux.app" and certificate leaf = H"abcd"\n',
    );
    expect(signed).toEqual({
      identifier: 'com.anymux.app',
      adhoc: false,
      authority: 'HaoDouDou Dev',
      teamIdentifier: null,
      designatedRequirement: 'identifier "com.anymux.app" and certificate leaf = H"abcd"',
    });
  });

  it('detects unified, restart_required, legacy_adhoc, and not_running tmux attribution states', async () => {
    const appPath = '/Applications/Anymux.app';
    const helperExec = '/Users/me/.local/share/anymux/Helpers/AnymuxTerminalHelper.app/Contents/MacOS/AnymuxTerminalHelper';
    const legacyBin = '/Users/me/.local/share/anymux/bin/tmux';
    const req = 'designated => identifier "com.anymux.app" and certificate leaf = H"ae0dae"\n';

    const makeExec = (livePath, liveCodesign, installedCodesign = {
      dvv: 'Identifier=com.anymux.app\nAuthority=HaoDouDou Dev\n',
      req,
    }) => async (cmd, args) => {
      if (cmd === '/bin/ps') return { stdout: `${livePath}\n`, stderr: '' };
      if (cmd === '/usr/bin/codesign') {
        const target = args.at(-1);
        const isDvv = args[0] === '-dvv';
        if (target === appPath) {
          return { stdout: '', stderr: isDvv ? 'Identifier=com.anymux.app\nAuthority=HaoDouDou Dev\n' : req };
        }
        if (target === helperExec || target === legacyBin) {
          if (target === livePath) return { stdout: '', stderr: isDvv ? liveCodesign.dvv : liveCodesign.req };
          return { stdout: '', stderr: isDvv ? installedCodesign.dvv : installedCodesign.req };
        }
      }
      throw new Error(`Unexpected exec: ${cmd} ${args.join(' ')}`);
    };

    const exists = (p) => [appPath, helperExec, legacyBin].includes(p);
    const resolveRealpath = async (p) => (p === legacyBin ? helperExec : p);

    const unified = await inspectLiveTmuxAttribution({
      platform: 'darwin',
      tmuxBin: helperExec,
      appCandidates: [appPath],
      tmuxRun: async () => '100:1700000100\n',
      statFile: async () => ({ mtimeMs: 1700000000 * 1000 }),
      execFile: makeExec(helperExec, { dvv: 'Identifier=com.anymux.app\nAuthority=HaoDouDou Dev\n', req }),
      resolveRealpath,
      exists,
    });
    expect(unified.state).toBe('unified');

    // Legacy process launched at legacyBin before legacyBin became a symlink to helperExec.
    const symlinkReplaced = await inspectLiveTmuxAttribution({
      platform: 'darwin',
      tmuxBin: helperExec,
      appCandidates: [appPath],
      tmuxRun: async () => '18130:1700000000\n',
      statFile: async () => ({ mtimeMs: 1700000500 * 1000 }),
      execFile: makeExec(legacyBin, { dvv: 'Identifier=com.anymux.app\nAuthority=HaoDouDou Dev\n', req }),
      resolveRealpath,
      exists,
    });
    expect(symlinkReplaced.state).toBe('restart_required');

    // Bundle binary replaced on disk after the running process started.
    const binaryRebuiltWhileRunning = await inspectLiveTmuxAttribution({
      platform: 'darwin',
      tmuxBin: helperExec,
      appCandidates: [appPath],
      tmuxRun: async () => '18130:1700000000\n',
      statFile: async () => ({ mtimeMs: 1700000500 * 1000 }),
      execFile: makeExec(helperExec, { dvv: 'Identifier=com.anymux.app\nAuthority=HaoDouDou Dev\n', req }),
      resolveRealpath,
      exists,
    });
    expect(binaryRebuiltWhileRunning.state).toBe('restart_required');

    const restartRequired = await inspectLiveTmuxAttribution({
      platform: 'darwin',
      tmuxBin: helperExec,
      appCandidates: [appPath],
      tmuxRun: async () => '18130:1700000000\n',
      statFile: async () => ({ mtimeMs: 1700000500 * 1000 }),
      execFile: makeExec(legacyBin, { dvv: 'Identifier=.tmux.new.4717\nSignature=adhoc\n', req: '' }),
      resolveRealpath: async (p) => p,
      exists,
    });
    expect(restartRequired.state).toBe('restart_required');
    expect(restartRequired.livePid).toBe(18130);

    const legacyAdhoc = await inspectLiveTmuxAttribution({
      platform: 'darwin',
      tmuxBin: legacyBin,
      appCandidates: [appPath],
      tmuxRun: async () => '18130\n',
      execFile: makeExec(
        legacyBin,
        { dvv: 'Identifier=.tmux.new.4717\nSignature=adhoc\n', req: '' },
        { dvv: 'Identifier=.tmux.new.4717\nSignature=adhoc\n', req: '' },
      ),
      resolveRealpath: async (p) => p,
      exists: (p) => p === appPath || p === legacyBin,
    });
    expect(legacyAdhoc.state).toBe('legacy_adhoc');

    const notRunning = await inspectLiveTmuxAttribution({
      platform: 'darwin',
      tmuxBin: helperExec,
      appCandidates: [appPath],
      tmuxRun: async () => { throw new Error('no server'); },
      execFile: makeExec(helperExec, { dvv: 'Identifier=com.anymux.app\nAuthority=HaoDouDou Dev\n', req }),
      resolveRealpath,
      exists,
    });
    expect(notRunning.state).toBe('not_running');
    expect(notRunning.installedReady).toBe(true);
  });

  it('probes tmux GUI session namespace across ok, detached, non_gui, not_running, and unsupported', async () => {
    expect(await probeTmuxGuiSession({ platform: 'linux' })).toEqual({
      supported: false,
      state: 'unsupported',
      panelManager: null,
      tmuxManager: null,
      detail: null,
    });

    expect(await probeTmuxGuiSession({
      platform: 'darwin',
      execFile: async () => ({ stdout: 'Aqua\n', stderr: '' }),
      tmuxRun: async () => { throw new Error('no server running'); },
    })).toEqual({
      supported: true,
      state: 'not_running',
      panelManager: 'Aqua',
      tmuxManager: null,
      detail: null,
    });

    expect(await probeTmuxGuiSession({
      platform: 'darwin',
      execFile: async () => ({ stdout: 'Aqua\n', stderr: '' }),
      tmuxRun: async (args) => (args[0] === 'display-message' ? '73348\n' : 'Aqua\n'),
    })).toEqual({
      supported: true,
      state: 'ok',
      panelManager: 'Aqua',
      tmuxManager: 'Aqua',
      detail: 'Aqua',
    });

    expect(await probeTmuxGuiSession({
      platform: 'darwin',
      execFile: async () => ({ stdout: 'Aqua\n', stderr: '' }),
      tmuxRun: async (args) => (args[0] === 'display-message' ? '55931\n' : 'Could not get manager name.\n'),
    })).toEqual({
      supported: true,
      state: 'detached',
      panelManager: 'Aqua',
      tmuxManager: null,
      detail: 'Could not get manager name.',
    });

    expect(await probeTmuxGuiSession({
      platform: 'darwin',
      execFile: async () => ({ stdout: 'Aqua\n', stderr: '' }),
      tmuxRun: async (args) => (args[0] === 'display-message' ? '55931\n' : 'Background\n'),
    })).toEqual({
      supported: true,
      state: 'detached',
      panelManager: 'Aqua',
      tmuxManager: 'Background',
      detail: 'Background',
    });

    expect(await probeTmuxGuiSession({
      platform: 'darwin',
      execFile: async () => ({ stdout: 'Background\n', stderr: '' }),
      tmuxRun: async (args) => (args[0] === 'display-message' ? '1234\n' : 'Background\n'),
    })).toEqual({
      supported: true,
      state: 'non_gui',
      panelManager: 'Background',
      tmuxManager: 'Background',
      detail: 'Background',
    });
  });

  it('rejects non-whitelisted privacy settings panes', async () => {
    const execFile = vi.fn(async () => ({ stdout: '', stderr: '' }));
    await expect(openPrivacySettings('arbitrary-pane', { platform: 'darwin', execFile })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await openPrivacySettings('full-disk-access', { platform: 'darwin', execFile });
    expect(execFile).toHaveBeenCalledWith(
      '/usr/bin/open',
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'],
      { timeout: 5000 },
    );
  });

  it('triggers non-blocking permission prompts inside running tmux and validates errors', async () => {
    await expect(requestTmuxPermission('automation', { platform: 'linux' })).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    });
    await expect(requestTmuxPermission('unknown-perm', { platform: 'darwin', tmuxRun: async () => '6165\n' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(requestTmuxPermission('automation', {
      platform: 'darwin',
      tmuxRun: async () => { throw new Error('no server running'); },
    })).rejects.toMatchObject({
      code: 'WORKSPACE_UNAVAILABLE',
    });

    const calls = [];
    const mockTmuxRun = async (args) => {
      calls.push(args);
      if (args[0] === 'display-message') return '6165\n';
      return '';
    };

    const autoPyRes = await requestTmuxPermission('automation', {
      platform: 'darwin',
      tmuxRun: mockTmuxRun,
      pythonBin: '/Library/Developer/CommandLineTools/usr/bin/python3',
    });
    expect(autoPyRes).toEqual({
      requested: true,
      id: 'automation',
      target: 'finder',
      targetLabel: '访达（Finder）',
      promptTriggered: true,
    });
    expect(calls.at(-1)[0]).toBe('run-shell');
    expect(calls.at(-1)[1]).toBe('-b');
    expect(calls.at(-1)[2]).toContain('AEDeterminePermissionToAutomateTarget');
    expect(calls.at(-1)[2]).toContain('True');
    expect(calls.at(-1)[2]).toContain('com.apple.finder');

    const autoOsascriptRes = await requestTmuxPermission('automation', {
      platform: 'darwin',
      tmuxRun: mockTmuxRun,
      pythonBin: false,
    });
    expect(autoOsascriptRes.requested).toBe(true);
    expect(calls.at(-1)[0]).toBe('run-shell');
    expect(calls.at(-1)[1]).toBe('-b');
    expect(calls.at(-1)[2]).toContain('/usr/bin/osascript');
    expect(calls.at(-1)[2]).toContain('tell application "Finder" to count of windows');
    expect(calls.at(-1)[2]).not.toContain('to get name');

    const netRes = await requestTmuxPermission('local-network', {
      platform: 'darwin',
      tmuxRun: mockTmuxRun,
      nodeBin: '/usr/local/bin/node',
    });
    expect(netRes).toEqual({ requested: true, id: 'local-network', promptTriggered: true });
    expect(calls.at(-1)[1]).toBe('-b');
    expect(calls.at(-1)[2]).toContain('224.0.0.251');

    const axRes = await requestTmuxPermission('accessibility', { platform: 'darwin', tmuxRun: mockTmuxRun });
    expect(axRes).toEqual({ requested: true, id: 'accessibility', promptTriggered: true });
    expect(calls.at(-1)[2]).toContain('AXTrustedCheckOptionPrompt');

    const screenPy = await requestTmuxPermission('screen', {
      platform: 'darwin',
      tmuxRun: mockTmuxRun,
      pythonBin: '/Library/Developer/CommandLineTools/usr/bin/python3',
    });
    expect(screenPy).toEqual({ requested: true, id: 'screen', promptTriggered: true });
    expect(calls.at(-1)[2]).toContain('CGRequestScreenCaptureAccess');

    const screenFallback = await requestTmuxPermission('screen', {
      platform: 'darwin',
      tmuxRun: mockTmuxRun,
      pythonBin: false,
    });
    expect(screenFallback).toEqual({
      requested: false,
      id: 'screen',
      promptTriggered: false,
      fallbackOpenSettings: true,
    });
  });
});

describe('TCC prompt watcher & store', () => {
  it('parses real tccd AUTHREQ_PROMPTING lines and attributes Anymux/tmux prompts', () => {
    const tmuxLine = '2026-11-27 18:43:31.801 Df tccd[81835:13d3ec5f] [com.apple.TCC:access] AUTHREQ_PROMPTING: msgID=13511.448, service=kTCCServiceSystemPolicyDesktopFolder, subject=Sub:{/Users/massachusetts/.local/share/anymux/bin/tmux}Resp:{TCCDProcess: identifier=.tmux.new.4717, pid=18130, auid=501, euid=501, responsible_path=/Users/massachusetts/.local/share/anymux/bin/tmux, binary_path=/Users/massachusetts/.local/share/anymux/bin/tmux},';
    const helperLine = '2026-12-01 12:00:00.000 Df tccd[81835:13d3ec5f] [com.apple.TCC:access] AUTHREQ_PROMPTING: msgID=13511.449, service=kTCCServiceSystemPolicyDesktopFolder, subject=Sub:{com.anymux.app}Resp:{TCCDProcess: identifier=com.anymux.app, pid=73348, auid=501, euid=501, responsible_path=/Users/massachusetts/.local/share/anymux/Helpers/AnymuxTerminalHelper.app/Contents/MacOS/AnymuxTerminalHelper},';
    const appLine = '2026-11-27 17:24:51.542 Df tccd[81835:13c55b54] [com.apple.TCC:access] AUTHREQ_PROMPTING: msgID=88520.23, service=kTCCServiceSystemPolicyDownloadsFolder, subject=Sub:{com.anymux.app}Resp:{TCCDProcess: identifier=com.anymux.app, pid=44377, auid=501, euid=501, binary_path=/Users/massachusetts/projects/tmux-web-panel/dist/macos/Anymux.app/Contents/MacOS/Anymux},';
    const unrelatedLine = '2026-11-27 18:43:31.801 Df tccd[81835:1] [com.apple.TCC:access] AUTHREQ_PROMPTING: msgID=1.1, service=kTCCServiceSystemPolicyDesktopFolder, subject=Sub:{com.apple.Terminal}Resp:{TCCDProcess: identifier=com.apple.Terminal, pid=999},';

    const tmuxEvt = parseTccPromptEvent(tmuxLine);
    expect(tmuxEvt?.service).toBe('kTCCServiceSystemPolicyDesktopFolder');
    expect(isAnymuxAttributedPrompt(tmuxEvt)).toBe(true);

    const helperEvt = parseTccPromptEvent(helperLine);
    expect(isAnymuxAttributedPrompt(helperEvt)).toBe(true);

    const appEvt = parseTccPromptEvent(appLine);
    expect(isAnymuxAttributedPrompt(appEvt)).toBe(true);

    const otherEvt = parseTccPromptEvent(unrelatedLine);
    expect(isAnymuxAttributedPrompt(otherEvt)).toBe(false);
  });

  it('persists prompt count and dismiss state atomically', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anymux-tcc-store-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = TccPromptStore.forConfigDir(dir);
    await store.load();
    expect(store.snapshot().promptCount).toBe(0);

    await store.recordPrompt({ service: 'kTCCServiceSystemPolicyDesktopFolder', responsibleIdentifier: 'com.anymux.app' }, 1000);
    await store.dismiss(2000);

    const reloaded = TccPromptStore.forConfigDir(dir);
    const snap = await reloaded.load();
    expect(snap).toEqual({
      promptCount: 1,
      lastService: 'kTCCServiceSystemPolicyDesktopFolder',
      lastResponsible: 'com.anymux.app',
      lastAt: 1000,
      dismissed: true,
      acknowledgedAt: 2000,
    });
  });

  it('serves status, open-settings, acknowledge-nudge, and dismiss-nudge endpoints with freshness & legacy guards', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anymux-perm-router-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = TccPromptStore.forConfigDir(dir);
    await store.recordPrompt({ service: 'kTCCServiceSystemPolicyDownloadsFolder', responsibleIdentifier: '.tmux.new.4717' }, 5000);

    let currentNow = 10_000;
    let attrState = 'restart_required';
    let guiState = { supported: true, state: 'detached', panelManager: 'Aqua', tmuxManager: null, detail: 'Could not get manager name.' };
    let panelFdaState = 'denied';
    let tmuxFdaState = 'denied';
    const openSettings = vi.fn(async (id) => ({ opened: true, id }));
    let requestPermHandler = async (id) => ({ requested: true, id, promptTriggered: true });
    const requestPermission = vi.fn(async (id, opts) => requestPermHandler(id, opts));
    const onDismiss = vi.fn();
    const app = express();
    app.use(express.json());
    app.use('/api/macos-permissions', createMacosPermissionsRouter({
      platform: 'darwin',
      store,
      onDismiss,
      now: () => currentNow,
      panelProcessPath: '/opt/homebrew/opt/node@24/bin/node',
      probeFda: async () => panelFdaState,
      probeTmuxFda: async () => tmuxFdaState,
      probeRuntimePermissions: async () => ({
        accessibility: { status: 'denied' },
        screen: { status: 'granted' },
        automation: { status: 'not_determined', targets: { 'com.apple.finder': 'not_determined' } },
      }),
      probeGuiSession: async () => guiState,
      inspectAttribution: async () => ({ supported: true, state: attrState, livePid: 18130 }),
      requestPermission,
      openSettings,
    }));

    const { server, port } = await listen(app);
    cleanups.push(() => new Promise((done) => server.close(done)));

    const status = await request(port, 'GET', '/api/macos-permissions/status');
    expect(status.status).toBe(200);
    expect(status.body.data.supported).toBe(true);
    expect(status.body.data.panelProcessPath).toBe('/opt/homebrew/opt/node@24/bin/node');
    expect(Object.keys(status.body.data.permissions)).toEqual([
      'full-disk-access',
      'files-and-folders',
      'local-network',
      'automation',
      'accessibility',
      'screen',
    ]);
    expect(status.body.data.permissions.screen.status).toBe('granted');
    expect(status.body.data.permissions.accessibility.status).toBe('denied');
    expect(status.body.data.attribution.state).toBe('restart_required');
    expect(status.body.data.guiSession.state).toBe('detached');
    expect(status.body.data.tccPrompt.nudgePending).toBe(true);

    // When tmux FDA is granted (even if standalone Node panelFda is denied), nudgePending clears
    tmuxFdaState = 'granted';
    const satisfied = await request(port, 'GET', '/api/macos-permissions/status?refresh=1');
    expect(satisfied.body.data.permissions['full-disk-access'].status).toBe('granted');
    expect(satisfied.body.data.permissions['files-and-folders'].status).toBe('covered');
    expect(satisfied.body.data.tccPrompt.nudgePending).toBe(false);
    tmuxFdaState = 'denied';

    // Acknowledging clears nudgePending without setting dismissed=true
    currentNow = 11_000;
    const acked = await request(port, 'POST', '/api/macos-permissions/acknowledge-nudge', {});
    expect(acked.status).toBe(200);
    expect(acked.body.data.dismissed).toBe(false);
    expect(acked.body.data.acknowledgedAt).toBe(11_000);
    expect(onDismiss).toHaveBeenCalledTimes(0);

    const afterAck = await request(port, 'GET', '/api/macos-permissions/status');
    expect(afterAck.body.data.tccPrompt.nudgePending).toBe(false);

    // A newer prompt after acknowledgedAt re-arms nudgePending while unified attribution ignores legacy .tmux.new.*
    await store.recordPrompt({ service: 'kTCCServiceSystemPolicyDesktopFolder', responsibleIdentifier: 'com.anymux.app' }, 15_000);
    currentNow = 20_000;
    const rearmed = await request(port, 'GET', '/api/macos-permissions/status');
    expect(rearmed.body.data.tccPrompt.nudgePending).toBe(true);

    // Stale prompt (> 30 min old) does not trigger nudgePending
    currentNow = 15_000 + 31 * 60 * 1000;
    const stale = await request(port, 'GET', '/api/macos-permissions/status');
    expect(stale.body.data.tccPrompt.nudgePending).toBe(false);

    // Legacy .tmux.new.* prompt is suppressed once attribution is unified
    currentNow = 25_000;
    attrState = 'unified';
    await store.recordPrompt({ service: 'kTCCServiceMediaLibrary', responsibleIdentifier: '.tmux.new.4717' }, 24_000);
    const legacySuppressed = await request(port, 'GET', '/api/macos-permissions/status');
    expect(legacySuppressed.body.data.tccPrompt.nudgePending).toBe(false);

    const opened = await request(port, 'POST', '/api/macos-permissions/open-settings', { id: 'full-disk-access' });
    expect(opened.status).toBe(200);
    expect(openSettings).toHaveBeenCalledWith('full-disk-access', { platform: 'darwin' });

    const requested = await request(port, 'POST', '/api/macos-permissions/request', { id: 'automation' });
    expect(requested.status).toBe(200);
    expect(requested.body.data).toEqual({ requested: true, id: 'automation', promptTriggered: true });
    expect(requestPermission).toHaveBeenCalledWith('automation', expect.objectContaining({ platform: 'darwin', target: 'finder' }));

    requestPermHandler = async (id) => ({ requested: false, id, promptTriggered: false, fallbackOpenSettings: true });
    const reqFallback = await request(port, 'POST', '/api/macos-permissions/request', { id: 'screen' });
    expect(reqFallback.status).toBe(200);
    expect(reqFallback.body.data.fallbackOpenSettings).toBe(true);
    expect(openSettings).toHaveBeenCalledWith('screen', { platform: 'darwin' });

    const dismissed = await request(port, 'POST', '/api/macos-permissions/dismiss-nudge', {});
    expect(dismissed.status).toBe(200);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    const after = await request(port, 'GET', '/api/macos-permissions/status');
    expect(after.body.data.tccPrompt.nudgePending).toBe(false);
  });

  it('caches /status probes for 5s TTL, coalesces concurrent requests, and bypasses cache with ?refresh=1', async () => {
    let currentNow = 50_000;
    let releaseProbe;
    const probeFda = vi.fn(() => new Promise((resolve) => {
      releaseProbe = () => resolve('denied');
    }));
    const probeTmuxFda = vi.fn(async () => 'denied');
    const probeRuntimePermissions = vi.fn(async () => ({
      accessibility: { status: 'denied' },
      screen: { status: 'denied' },
      automation: { status: 'not_determined', targets: {} },
    }));
    const probeGuiSession = vi.fn(async () => ({ supported: true, state: 'ok', panelManager: 'Aqua', tmuxManager: 'Aqua', detail: 'Aqua' }));
    const inspectAttribution = vi.fn(async () => ({ supported: true, state: 'unified', livePid: 123 }));
    const requestPermission = vi.fn(async (id) => ({ requested: true, id, promptTriggered: true }));

    const app = express();
    app.use(express.json());
    app.use('/api/macos-permissions', createMacosPermissionsRouter({
      platform: 'darwin',
      now: () => currentNow,
      probeFda,
      probeTmuxFda,
      probeRuntimePermissions,
      probeGuiSession,
      inspectAttribution,
      requestPermission,
    }));
    const { server, port } = await listen(app);
    cleanups.push(() => new Promise((done) => server.close(done)));

    // Two concurrent requests coalesce into a single probe run
    const p1 = request(port, 'GET', '/api/macos-permissions/status');
    const p2 = request(port, 'GET', '/api/macos-permissions/status');
    await vi.waitFor(() => expect(probeFda).toHaveBeenCalledTimes(1));
    releaseProbe();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(probeFda).toHaveBeenCalledTimes(1);

    // Within 5s TTL -> hits cache
    probeFda.mockImplementation(async () => 'granted');
    currentNow += 4_000;
    const cached = await request(port, 'GET', '/api/macos-permissions/status');
    expect(cached.body.data.panelFda).toBe('denied');
    expect(probeFda).toHaveBeenCalledTimes(1);

    // ?refresh=1 bypasses cache immediately
    const forced = await request(port, 'GET', '/api/macos-permissions/status?refresh=1');
    expect(forced.body.data.panelFda).toBe('granted');
    expect(probeFda).toHaveBeenCalledTimes(2);

    // Past 5s TTL -> re-probes
    currentNow += 5_001;
    await request(port, 'GET', '/api/macos-permissions/status');
    expect(probeFda).toHaveBeenCalledTimes(3);

    // POST /request invalidates cache
    await request(port, 'POST', '/api/macos-permissions/request', { id: 'automation' });
    await request(port, 'GET', '/api/macos-permissions/status');
    expect(probeFda).toHaveBeenCalledTimes(4);
  });
});
