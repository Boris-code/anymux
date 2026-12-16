// Unified cached single-flight host process snapshot across macOS, Linux, and Windows.

import os from 'node:os';
import { commandBasename } from './agent-status.js';
import {
  loadDarwinProcessSnapshot,
  _resetDarwinSnapshotForTests,
} from './darwin-stats.js';
import {
  loadLinuxProcessSnapshot,
  _resetLinuxSnapshotForTests,
} from './proc-stats.js';

export async function loadProcessSnapshot(options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'darwin') {
    return loadDarwinProcessSnapshot(options);
  }
  if (platform === 'linux') {
    return loadLinuxProcessSnapshot(options);
  }
  const now = options.now;
  const sampledAt = typeof now === 'function' ? now() : (Number.isFinite(now) ? now : Date.now());
  return {
    available: false,
    reason: 'unsupported_platform',
    sampledAt,
    cpuCount: Math.max(1, os.cpus().length || 1),
    byPid: new Map(),
    children: new Map(),
  };
}

/** Adapt ProcessSnapshot into the `{ pid, ppid, stat, foreground, command, basename }` map expected by agent-status. */
export function toAgentProcessMap(snapshot) {
  const map = new Map();
  if (!snapshot || !(snapshot.byPid instanceof Map)) return map;
  for (const [pid, proc] of snapshot.byPid) {
    if (!proc || !Number.isInteger(proc.pid) || proc.pid <= 0) continue;
    const command = String(proc.cmdline || proc.comm || '').trim();
    const stat = typeof proc.stat === 'string' ? proc.stat : '';
    const foreground = typeof proc.foreground === 'boolean' ? proc.foreground : stat.includes('+');
    map.set(pid, {
      pid: proc.pid,
      ppid: Number.isFinite(proc.ppid) ? proc.ppid : 0,
      stat,
      foreground,
      command,
      basename: proc.basename || commandBasename(command),
    });
  }
  return map;
}

export function _resetProcessSnapshotForTests() {
  _resetDarwinSnapshotForTests();
  _resetLinuxSnapshotForTests();
}
