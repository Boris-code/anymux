// Bounded shell precheck gate for Automations v2.

import { spawn } from 'node:child_process';

const MAX_OUTPUT_BYTES = 128 * 1024;
const KILL_ESCALATION_MS = 2_000;

function killChildTree(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== 'win32' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch { /* fall back to direct child kill */ }
  }
  try {
    child.kill(signal);
  } catch { /* ignore */ }
}

export function runPrecheck({
  command,
  cwd,
  timeoutMs = 15_000,
  onChild = null,
} = {}) {
  const trimmed = typeof command === 'string' ? command.trim() : '';
  if (!trimmed) return Promise.resolve({ passed: true, exitCode: 0, output: '' });
  const boundedTimeout = Math.max(500, Math.min(120_000, Number(timeoutMs) || 15_000));
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', trimmed] : ['-c', trimmed];
    const child = spawn(shell, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const cleanupChild = typeof onChild === 'function' ? onChild(child) : null;
    const chunks = [];
    let total = 0;
    let timedOut = false;
    let settled = false;
    let killTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (typeof cleanupChild === 'function') cleanupChild();
      resolve(result);
    };

    const append = (chunk) => {
      if (total >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - total);
      chunks.push(slice);
      total += slice.length;
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child, 'SIGTERM');
      killTimer = setTimeout(() => killChildTree(child, 'SIGKILL'), KILL_ESCALATION_MS);
      killTimer.unref?.();
    }, boundedTimeout);
    timer.unref?.();

    child.on('error', (err) => {
      finish({ passed: false, exitCode: 1, output: String(err?.message || 'precheck failed').trim() });
    });
    child.on('close', (code) => {
      const output = Buffer.concat(chunks).toString('utf8').trim();
      if (timedOut) {
        finish({ passed: false, exitCode: code ?? 124, output: output ? `${output}\n[timed out]` : '[timed out]' });
      } else {
        finish({
          passed: code === 0,
          exitCode: typeof code === 'number' ? code : 1,
          output: output || (code === 0 ? '' : 'precheck failed'),
        });
      }
    });
  });
}
