import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { TMUX_BIN } from '../../lib/msys.js';
import {
  HOST_WINDOW_OPTION,
  LOGICAL_ORDER_OPTION,
  PARKED_WINDOW_OPTION,
  createTmuxApi,
} from '../../lib/tmux.js';
import { WorkspaceService } from '../../lib/workspace/service.js';
import { SessionProtection } from '../../lib/session-protection/service.js';
import { parseSnapshot } from '../../lib/session-protection/snapshot.js';
import { restoreSession } from '../../lib/session-protection/restore.js';

const execFileAsync = promisify(execFile);

const SOCKET_NAME = `anymux-c2-int-${process.pid}-${Date.now()}`;
const CLEAN_ENV = (() => {
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
})();

async function rawTmux(args, { timeout = 15000 } = {}) {
  const fullArgs = ['-L', SOCKET_NAME, '-f', '/dev/null', ...args];
  const { stdout, stderr } = await execFileAsync(TMUX_BIN, fullArgs, {
    env: CLEAN_ENV,
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}

function makeIsolatedApi() {
  return createTmuxApi({
    exec: async (_bin, args) => rawTmux(args),
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 60 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  return predicate();
}

async function installWinchCounter(paneId, counterFile) {
  const cmd = `sh -c 'trap "echo W >> ${counterFile}" WINCH; echo READY > ${counterFile}.ready; while :; do sleep 0.2; done'`;
  await rawTmux(['send-keys', '-t', paneId, '-l', cmd]);
  await rawTmux(['send-keys', '-t', paneId, 'Enter']);
  const ready = await waitFor(() => {
    try {
      return readFileSync(`${counterFile}.ready`, 'utf8').includes('READY');
    } catch {
      return false;
    }
  }, { timeoutMs: 4000, intervalMs: 50 });
  if (!ready) throw new Error(`WINCH counter trap did not become ready in ${paneId}`);
}

function readWinchCount(counterFile) {
  try {
    return readFileSync(counterFile, 'utf8').split('\n').filter((l) => l.trim() === 'W').length;
  } catch {
    return 0;
  }
}

describe('Option C2 parked-stage real isolated tmux integration', () => {
  let tempDir;
  let api;
  let hasTmux = false;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'anymux-c2-int-'));
    try {
      await execFileAsync(TMUX_BIN, ['-V'], { env: CLEAN_ENV, timeout: 5000 });
      hasTmux = true;
    } catch {
      hasTmux = false;
    }
    api = makeIsolatedApi();
  });

  afterAll(async () => {
    if (hasTmux) {
      let sockPath = '';
      try {
        // Safety gate: verify socket_path belongs to our isolated test socket before kill-server.
        const { stdout } = await rawTmux(['display-message', '-p', '#{socket_path}|#{pid}']);
        if (stdout.includes(SOCKET_NAME)) {
          sockPath = stdout.trim().split('|')[0];
          await rawTmux(['kill-server']);
        }
      } catch {
        // Server already exited cleanly
      }
      if (sockPath && sockPath.includes(SOCKET_NAME)) {
        rmSync(sockPath, { force: true });
      }
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('evacuates a 10-pane squeezed window, runs 20 solo swaps + #11 standalone pane with 0 SIGWINCH, and supports join/park + independent mobile resize', async () => {
    if (!hasTmux) return;

    // 1. Create 148x64 session & squeeze 10 panes into one window (legacy DataAnt/Windows shape)
    const { stdout: initOut } = await rawTmux([
      'new-session', '-d', '-s', 'DataAnt', '-n', 'Windows', '-x', '148', '-y', '64',
      '-P', '-F', '#{session_id}|#{window_id}|#{pane_id}',
    ]);
    const [sessionId, hostWinId, firstPaneId] = initOut.trim().split('|');
    const allPaneIds = [firstPaneId];
    for (let i = 1; i < 10; i += 1) {
      const { stdout: spOut } = await rawTmux([
        'split-window', '-d', '-h', '-t', hostWinId, '-P', '-F', '#{pane_id}',
      ]).catch(() => rawTmux([
        'split-window', '-d', '-v', '-t', hostWinId, '-P', '-F', '#{pane_id}',
      ]));
      allPaneIds.push(spOut.trim());
      await rawTmux(['select-layout', '-t', hostWinId, 'tiled']).catch(() => {});
    }
    expect(allPaneIds).toHaveLength(10);

    // 2. Evacuate 9 off-stage panes to same-session full-size parked windows
    const { parked } = await api.evacuateOffstagePanes({
      sessionId,
      hostWindowId: hostWinId,
      keepPaneIds: [firstPaneId],
      cols: 148,
      rows: 64,
    });
    expect(parked).toHaveLength(9);

    // Verify ZERO narrow panes remain: every single pane is 148x64!
    const { stdout: sizesAfterEvac } = await rawTmux([
      'list-panes', '-s', '-t', sessionId, '-F',
      `#{pane_id}|#{window_id}|#{pane_width}x#{pane_height}|#{${PARKED_WINDOW_OPTION}}|#{${HOST_WINDOW_OPTION}}`,
    ]);
    const rows = sizesAfterEvac.trim().split('\n').map((l) => l.split('|'));
    expect(rows).toHaveLength(10);
    for (const [, winId, dims, parkedOpt, hostOpt] of rows) {
      expect(dims).toBe('148x64');
      expect(hostOpt).toBe(hostWinId);
      expect(parkedOpt).toBe(winId === hostWinId ? '' : '1');
    }

    // Verify WorkspaceService folds all 10 panes under 1 logical window with complete: true
    const wsSvc = new WorkspaceService({ tmux: api });
    const workspace = await wsSvc.getWorkspace();
    expect(workspace.complete).toBe(true);
    expect(workspace.sessions).toHaveLength(1);
    expect(workspace.sessions[0].windows).toHaveLength(1);
    expect(workspace.sessions[0].windows[0].id).toBe(hostWinId);
    expect(workspace.sessions[0].windows[0].panes).toHaveLength(10);
    expect(workspace.sessions[0].windows[0].stagePaneIds).toEqual([firstPaneId]);

    // 3. Install SIGWINCH counters in 3 panes (on-stage + 2 parked)
    const tracked = [allPaneIds[0], allPaneIds[1], allPaneIds[2]];
    const counterFiles = tracked.map((id, idx) => join(tempDir, `winch-${idx}-${id.slice(1)}.log`));
    for (let i = 0; i < tracked.length; i += 1) {
      await installWinchCounter(tracked[i], counterFiles[i]);
    }
    // Allow any initial resize debounce from evacuation to flush before measuring swaps
    await sleep(200);
    for (const f of counterFiles) writeFileSync(f, '');

    // 4. Perform 20 solo stage switches across panes
    let currentOnStage = allPaneIds[0];
    for (let step = 0; step < 20; step += 1) {
      const target = allPaneIds[(step + 1) % allPaneIds.length];
      if (target === currentOnStage) continue;
      await api.swapStagePane({
        outgoingPaneId: currentOnStage,
        incomingPaneId: target,
      });
      currentOnStage = target;
    }
    await sleep(250);

    // Assert ZERO SIGWINCH on all tracked panes across 20 switches!
    for (let i = 0; i < counterFiles.length; i += 1) {
      expect(readWinchCount(counterFiles[i])).toBe(0);
    }

    // 5. Create #11 standalone pane at 148x64 and swap it onto stage (0 SIGWINCH on outgoing!)
    const created11 = await api.createParkedPane({
      sessionId,
      hostWindowId: hostWinId,
      cols: 148,
      rows: 64,
      order: 10,
      label: 'pane-11',
    });
    expect(created11.paneId).toMatch(/^%\d+$/);
    await api.swapStagePane({
      outgoingPaneId: currentOnStage,
      incomingPaneId: created11.paneId,
    });
    currentOnStage = created11.paneId;
    await sleep(200);
    for (let i = 0; i < counterFiles.length; i += 1) {
      expect(readWinchCount(counterFiles[i])).toBe(0);
    }

    // 6. Desktop (148x64) + Mobile (50x30) independent resize on a parked backing window
    const mobilePane = allPaneIds[5];
    const { stdout: mobileWinOut } = await rawTmux(['display-message', '-p', '-t', mobilePane, '#{window_id}']);
    const mobileWinId = mobileWinOut.trim();
    expect(mobileWinId).not.toBe(hostWinId);
    await rawTmux(['resize-window', '-t', mobileWinId, '-x', '50', '-y', '30']);
    const { stdout: dualSizes } = await rawTmux([
      'display-message', '-p', '-t', currentOnStage, '#{pane_width}x#{pane_height}',
      ';', 'display-message', '-p', '-t', mobilePane, '#{pane_width}x#{pane_height}',
    ]);
    expect(dualSizes.trim().split('\n')).toEqual(['148x64', '50x30']);
    for (let i = 0; i < counterFiles.length; i += 1) {
      expect(readWinchCount(counterFiles[i])).toBe(0);
    }

    // 7. 2-pane stageJoin + stagePark
    const joinCandidate = allPaneIds[6];
    await rawTmux(['join-pane', '-d', '-h', '-s', joinCandidate, '-t', currentOnStage]);
    const { stdout: stageCount2 } = await rawTmux(['display-message', '-p', '-t', hostWinId, '#{window_panes}']);
    expect(Number(stageCount2.trim())).toBe(2);
    const parkedBack = await api.parkPane({
      paneId: joinCandidate,
      sessionId,
      hostWindowId: hostWinId,
      cols: 148,
      rows: 64,
      order: 6,
    });
    expect(parkedBack.windowId).not.toBe(hostWinId);
    const { stdout: stageCount1 } = await rawTmux(['display-message', '-p', '-t', hostWinId, '#{window_panes}']);
    expect(Number(stageCount1.trim())).toBe(1);

    // 8. Rich pane (-E, @pane_kind/@pane_payload) preservation across createParkedPane + swapStagePane
    const rich = await api.createParkedPane({
      sessionId,
      hostWindowId: hostWinId,
      cols: 148,
      rows: 64,
      order: 11,
      kind: 'doc',
      payload: JSON.stringify({ path: '/tmp/a.md' }),
      label: 'docs',
    });
    await api.swapStagePane({
      outgoingPaneId: currentOnStage,
      incomingPaneId: rich.paneId,
    });
    const { stdout: richVerify } = await rawTmux([
      'display-message', '-p', '-t', rich.paneId, '#{window_id}|#{@pane_kind}|#{@pane_payload}',
    ]);
    expect(richVerify.trim()).toBe(`${hostWinId}|doc|{"path":"/tmp/a.md"}`);

    // 9. kill-session leaves 0 orphan parked panes/windows
    await rawTmux(['kill-session', '-t', sessionId]);
    const { stdout: remainingAfterKill } = await rawTmux(['list-panes', '-a', '-F', '#{session_id}|#{pane_id}']).catch(() => ({ stdout: '' }));
    expect(remainingAfterKill.split('\n').filter((l) => l.startsWith(`${sessionId}|`))).toEqual([]);
  }, 30000);

  it('protects host window on unsolicited sole-pane exit, handles 2-pane split exit, and round-trips session-protection under renumber-windows on', async () => {
    if (!hasTmux) return;

    const { stdout: initOut } = await rawTmux([
      'new-session', '-d', '-s', 'Protect', '-n', 'Stage', '-x', '120', '-y', '40',
      '-P', '-F', '#{session_id}|#{window_id}|#{pane_id}',
    ]);
    await rawTmux(['set-option', '-g', 'renumber-windows', 'on']);
    const [sessionId, hostWinId, paneA] = initOut.trim().split('|');
    await rawTmux([
      'set-option', '-p', '-t', paneA, HOST_WINDOW_OPTION, hostWinId,
      ';', 'set-option', '-p', '-t', paneA, LOGICAL_ORDER_OPTION, '0',
    ]);

    const parkedB = await api.createParkedPane({ sessionId, hostWindowId: hostWinId, cols: 120, rows: 40, order: 1, label: 'B' });
    const parkedC = await api.createParkedPane({ sessionId, hostWindowId: hostWinId, cols: 120, rows: 40, order: 2, label: 'C' });

    // Arm remain-on-exit + native pane-died failover hook
    const armed = await api.armHostWindowProtection(hostWinId, {
      stagePaneId: paneA,
      failoverPaneId: parkedB.paneId,
      parkedCount: 2,
    });
    expect(armed).toBe(true);

    // 1. Unsolicited `exit` in sole on-stage paneA -> hostWinId MUST survive with parkedB promoted!
    await rawTmux(['send-keys', '-t', paneA, 'exit', 'Enter']);
    const promoted = await waitFor(async () => {
      const { stdout } = await rawTmux([
        'list-panes', '-s', '-t', sessionId, '-F', '#{pane_id}|#{window_id}|#{pane_dead}',
      ]);
      const list = stdout.trim().split('\n').filter(Boolean).map((l) => l.split('|'));
      const aGone = !list.some(([id]) => id === paneA);
      const bOnHost = list.some(([id, wid, dead]) => id === parkedB.paneId && wid === hostWinId && dead === '0');
      const cStillParked = list.some(([id, wid, dead]) => id === parkedC.paneId && wid !== hostWinId && dead === '0');
      return aGone && bOnHost && cStillParked ? list : null;
    }, { timeoutMs: 4000, intervalMs: 80 });
    expect(promoted).not.toBeNull();
    expect(promoted).toHaveLength(2);

    // Re-arm failover pointing to parkedC, then split a fresh paneD onto stage (2 panes on stage)
    // and verify exiting paneD kills ONLY paneD via the `else` branch!
    await api.armHostWindowProtection(hostWinId, {
      stagePaneId: parkedB.paneId,
      failoverPaneId: parkedC.paneId,
      parkedCount: 1,
    });
    const { stdout: paneDOut } = await rawTmux(['split-window', '-d', '-h', '-t', hostWinId, '-P', '-F', '#{pane_id}']);
    const paneD = paneDOut.trim();
    await rawTmux(['send-keys', '-t', paneD, 'exit', 'Enter']);
    const afterSplitExit = await waitFor(async () => {
      const { stdout } = await rawTmux(['list-panes', '-t', hostWinId, '-F', '#{pane_id}|#{pane_dead}']);
      const list = stdout.trim().split('\n').filter(Boolean);
      return list.length === 1 && list[0] === `${parkedB.paneId}|0` ? list : null;
    }, { timeoutMs: 4000, intervalMs: 80 });
    expect(afterSplitExit).toEqual([`${parkedB.paneId}|0`]);

    // 2. SessionProtection save + parse + restore under renumber-windows on
    const snapDir = join(tempDir, 'resurrect');
    mkdirSync(snapDir, { recursive: true });
    const snapFile = join(snapDir, 'tmux_resurrect_20261222T120000.txt');
    const svc = new SessionProtection({
      configDir: tempDir,
      projectDir: tempDir,
      exec: async (_bin, args) => rawTmux(args),
    });
    const { stdout: winLines } = await rawTmux([
      'list-windows', '-t', sessionId, '-F',
      'window\t#{session_name}\t#{window_index}\t:#{window_name}\t#{window_active}\t:#{window_flags}\t#{window_layout}\t#{?automatic-rename,:,off}',
    ]);
    const { stdout: paneLines } = await rawTmux([
      'list-panes', '-s', '-t', sessionId, '-F',
      'pane\t#{session_name}\t#{window_index}\t#{window_active}\t:#{window_flags}\t#{pane_index}\t#{pane_title}\t:#{pane_current_path}\t#{pane_active}\t#{pane_current_command}\t:#{pane_current_command}',
    ]);
    writeFileSync(snapFile, `${paneLines.trim()}\n${winLines.trim()}\nstate\tProtect\tProtect\n`);
    writeFileSync(join(snapDir, 'last'), readFileSync(snapFile));

    await svc._appendWindowMeta({ dir: snapDir });
    await svc._appendParkedPanes({ dir: snapDir });

    const augmentedText = readFileSync(join(snapDir, 'last'), 'utf8');
    expect(augmentedText).toContain('anymux_window_meta\tProtect\t');
    expect(augmentedText).toContain('anymux_parked_pane\tProtect\t');

    const parsed = parseSnapshot(augmentedText);
    expect(parsed.sessions).toHaveLength(1);

    // Restore into a brand-new session name `ProtectRestored`
    const restored = await restoreSession((args) => rawTmux(args).then((r) => r.stdout), parsed.sessions[0], {
      name: 'ProtectRestored',
      programs: [],
      defaultShell: 'sh',
      includeWindows: true,
    });
    expect(restored.sessionId).toMatch(/^\$\d+$/);

    // Verify restored session folds back to 1 logical window with 2 panes, remapped to NEW hostWindowId
    const wsSvc = new WorkspaceService({ tmux: api });
    const workspace = await wsSvc.getWorkspace();
    const restoredSess = workspace.sessions.find((s) => s.name === 'ProtectRestored');
    expect(restoredSess).toBeTruthy();
    expect(restoredSess.windows).toHaveLength(1);
    expect(restoredSess.windows[0].panes).toHaveLength(2);
    expect(restoredSess.windows[0].id).not.toBe(hostWinId);
    const restoredParked = restoredSess.windows[0].panes.find((p) => p.parked);
    expect(restoredParked).toBeTruthy();
    const { stdout: restoredHostOpt } = await rawTmux([
      'display-message', '-p', '-t', restoredParked.id, `#{${HOST_WINDOW_OPTION}}`,
    ]);
    expect(restoredHostOpt.trim()).toBe(restoredSess.windows[0].id);

    // Verify host protection hook is armed on the restored host window
    const { stdout: remainOpt } = await rawTmux([
      'show-options', '-w', '-v', '-t', restoredSess.windows[0].id, 'remain-on-exit',
    ]);
    expect(remainOpt.trim()).toBe('on');
  }, 30000);
});
