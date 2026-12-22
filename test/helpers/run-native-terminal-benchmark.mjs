// macOS only. Runs the signed app from this worktree against one fresh private fixture per lane.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../..', import.meta.url));
const scratch = join(root, '.anymux');
await mkdir(scratch, { recursive: true });
const dir = await mkdtemp(join(scratch, 'native-terminal-results-'));
const swift = join(dir, 'presentation');
const appBundle = join(dir, 'Anymux.app');
const app = join(appBundle, 'Contents/MacOS/Anymux');
const exec = promisify(execFile);
const env = { ...process.env };
delete env.TMUX;
delete env.TMUX_PANE;
delete env.ANYMUX_NATIVE_TERMINAL;
const sourceBundle = await realpath(resolve(root, env.ANYMUX_BENCHMARK_APP_BUNDLE || 'dist/macos/Anymux.app'));
assert.ok(sourceBundle.startsWith(root) && sourceBundle.endsWith('.app'), 'Select an app bundle inside this worktree');
const lanes = {
  metal: ['metal', 'loopbackURL'],
  'xterm-ipc': ['web', 'loopbackURL'],
  'xterm-loopback': ['web', 'loopbackURL'],
  'xterm-https': ['web', 'httpsURL'],
  'metal-hub': ['metal', 'hubURL'],
};
const selected = process.argv.slice(2);
const names = selected.length ? selected : ['metal', 'xterm-loopback', 'xterm-https'];
for (const name of names) assert.ok(lanes[name], `Unknown lane ${name}`);
const testSwitch = env.ANYMUX_BENCHMARK_SWITCH_RENDERER === '1';
assert.ok(!testSwitch || (names.length === 1 && names[0] === 'xterm-loopback'), 'Renderer switch smoke starts from xterm-loopback');
const samples = Number(env.ANYMUX_BENCHMARK_SAMPLES || 500);
const burstMs = Number(env.ANYMUX_BENCHMARK_BURST_MS || 30_000);
assert.ok(Number.isSafeInteger(samples) && samples > 0 && Number.isSafeInteger(burstMs) && burstMs > 0);

await exec('/usr/bin/swiftc', ['-O', '-parse-as-library', '-module-cache-path', join(scratch, 'benchmark-cache'),
  join(root, 'test/helpers/NativeTerminalPresentationBenchmark.swift'), '-o', swift], { env });
await exec('/usr/bin/codesign', ['--verify', '--strict', swift], { env });
await exec('/usr/bin/ditto', [sourceBundle, appBundle], { env });
await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', appBundle], { env });
const build = (await exec('/usr/bin/shasum', ['-a', '256', app], { env })).stdout.split(' ')[0];
const preflight = () => exec(swift, ['--preflight'], { env });
const { stdout } = await preflight().catch(async error => {
  // macOS may kill the first launch immediately after linking the probe; it
  // has already passed code signature verification, so retry that check once.
  if (error.signal !== 'SIGKILL') throw error;
  await pause(500);
  return preflight();
});
const permissions = JSON.parse(stdout);
assert.ok(permissions.screenRecording, 'Screen Recording is required for WindowServer frame timestamps');
assert.ok(permissions.postEvents, 'Posting targeted keyboard events requires Accessibility permission');
console.log(`Results: ${dir}`);

function launch(executable, args, extraEnv = {}) {
  const child = spawn(executable, args, { cwd: root, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'inherit'] });
  child.done = once(child, 'exit');
  return child;
}

async function stop(child) {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  return child ? child.done : [0];
}

function readDescriptor(child) {
  const lines = createInterface({ input: child.stdout });
  return (async () => {
    for await (const line of lines) {
      if (line.startsWith('{"loopbackURL"')) return JSON.parse(line);
    }
    throw new Error('Private fixture exited before emitting endpoints');
  })();
}

function cpuSeconds(raw) {
  return raw.split(':').reduce((seconds, value) => seconds * 60 + Number(value), 0);
}

function summarizeBurst(result, samples) {
  const elapsedSeconds = result.burstElapsedMs / 1000;
  const marker = /BYTES=(\d+) REDRAWS=(\d+) DURATION_MS=(\d+)/.exec(result.after.capture);
  assert.ok(marker, 'Workload counters are missing from the tmux capture');
  const producer = { bytes: Number(marker[1]), redraws: Number(marker[2]), elapsedMs: Number(marker[3]) };
  const outputDelta = result.after.streams.reduce((total, stream) => total + stream.outputBytes, 0)
    - result.before.streams.reduce((total, stream) => total + stream.outputBytes, 0);
  const snapshotDelta = result.after.streams.reduce((total, stream) => total + stream.snapshots, 0)
    - result.before.streams.reduce((total, stream) => total + stream.snapshots, 0);
  const readings = samples.filter(sample => sample.phase === 'burst').sort((left, right) => left.at - right.at);
  const processes = {};
  for (const name of ['app', 'fixture', 'tmux']) {
    const series = readings.filter(reading => reading.processes[name]);
    const first = series[0], last = series.at(-1);
    processes[name] = series.length > 1 ? {
      cpuPercent: 100 * (last.processes[name].cpuSeconds - first.processes[name].cpuSeconds) / ((last.at - first.at) / 1000),
      rssPeakMiB: Math.max(...series.map(reading => reading.processes[name].rssMiB)),
    } : null;
  }
  const gpu = readings.map(sample => sample.deviceGPUUtilizationPercent).filter(value => value !== null);
  return { producer, snapshotFramesDuringBurst: snapshotDelta, emittedVTMiBPerSecond: outputDelta / 1048576 / elapsedSeconds,
    visuallyChangedFPS: result.visuallyChangedFrames / elapsedSeconds, processes,
    deviceWideGPUPercentMean: gpu.length ? gpu.reduce((total, value) => total + value, 0) / gpu.length : null };
}

async function resourceSnapshot(pids, phase) {
  const at = performance.now();
  const [ps, gpu] = await Promise.allSettled([
    exec('/bin/ps', ['-p', Object.values(pids).join(','), '-o', 'pid=,time=,rss='], { env }),
    exec('/usr/sbin/ioreg', ['-r', '-c', 'IOAccelerator', '-d', '1', '-l', '-w0'], { env }),
  ]);
  const byPid = new Map((ps.value?.stdout ?? '').trim().split('\n').map(line => {
    const [pid, cpu = '0', rss] = line.trim().split(/\s+/);
    return [Number(pid), { cpuSeconds: cpuSeconds(cpu), rssMiB: Number(rss) / 1024 }];
  }));
  const deviceGPUUtilizationPercent = /"Device Utilization %"\s*=\s*(\d+)/.exec(gpu.value?.stdout ?? '')?.[1];
  return { phase, at, processes: Object.fromEntries(Object.entries(pids).map(([name, pid]) => [name, byPid.get(pid) ?? null])),
    deviceGPUUtilizationPercent: deviceGPUUtilizationPercent === undefined ? null : Number(deviceGPUUtilizationPercent) };
}

let closing;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    try { await closing?.(); }
    finally { process.exit(130); }
  });
}

let failed = false;
for (const name of names) {
  const [renderer, endpoint] = lanes[name];
  const fixture = launch(process.execPath, [join(root, 'test/helpers/native-terminal-workbench-fixture.mjs')], {
    ANYMUX_BENCHMARK_LOCAL_IPC: name === 'xterm-ipc' ? '1' : '0',
  });
  let desktop, probe, info;
  closing = async () => {
    await stop(probe);
    await stop(desktop);
    const [code] = await stop(fixture);
    assert.equal(code, 0, 'private fixture cleanup failed');
    if (info) {
      await assert.rejects(access(info.socket), { code: 'ENOENT' });
      assert.throws(() => process.kill(info.tmuxPid, 0), { code: 'ESRCH' });
    }
  };
  try {
    info = await readDescriptor(fixture);
    const configuration = join(dir, `${name}-fixture.json`);
    const dataDirectory = join(info.dir, 'desktop');
    await mkdir(dataDirectory);
    await writeFile(configuration, JSON.stringify(info, null, 2), { mode: 0o600 });
    desktop = launch(app, ['-ApplePersistenceIgnoreState', 'YES'], { ANYMUX_URL: info[endpoint], ANYMUX_URL_CERT: info.certificate,
      ANYMUX_DATA_DIR: dataDirectory, ANYMUX_TERMINAL_RENDERER: renderer });
    desktop.stdout.resume();
    probe = launch(swift, [String(desktop.pid), configuration, renderer === 'metal' ? 'metal' : 'xterm', String(samples), String(burstMs)]);
    const output = createInterface({ input: probe.stdout });
    const readings = [];
    let phase = 'latency';
    const pids = { app: desktop.pid, fixture: fixture.pid, tmux: info.tmuxPid };
    const timer = setInterval(async () => { readings.push(await resourceSnapshot(pids, phase)); }, 1_000);
    let result;
    try {
      for await (const line of output) {
        const record = JSON.parse(line);
        if (record.phase) { phase = record.phase; continue; }
        result = record;
      }
      const [code] = await probe.done;
      assert.ok(code === 0 && result, `${name}: presentation benchmark failed`);
      if (name === 'xterm-ipc') {
        assert.deepEqual(result.after.streams.map(stream => stream.lane), ['local-ipc'], 'IPC was not used throughout the benchmark');
      }
      if (env.ANYMUX_BENCHMARK_STALL_TCP === '1') {
        assert.ok(result.before.streams.some(stream => stream.pausedControlMs === 1300), 'TCP pause was not applied during input');
      }
      if (testSwitch) assert.equal(result.rendererSwitch?.secondaryTextRestored, true, 'Renderer switch smoke did not validate restored text');
    } finally {
      clearInterval(timer);
    }
    const evidence = { ...result, name, executableSHA256: build, burst: summarizeBurst(result, readings), resources: readings };
    await writeFile(join(dir, `${name}.json`), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ lane: name, latencyMs: evidence.latencyMs, misses: evidence.missedEchoFrames,
      burstElapsedMs: evidence.burstElapsedMs, visuallyChangedFrames: evidence.visuallyChangedFrames, grids: evidence.distinctTmuxGrids }));
  } catch (error) {
    failed = true;
    console.error(`${name}: ${error.message}`);
  } finally {
    await closing();
  }
}
if (failed) process.exitCode = 1;
