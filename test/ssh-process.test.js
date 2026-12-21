import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { SshStore } from '../lib/ssh-store.js';
import * as pty from 'node-pty';
const exec = promisify(execFile);

describe('OpenSSH process boundary', () => {
  let directory, store;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ssh-process-test-'));
    store = new SshStore(join(directory, 'store.json.aes'));
    await symlink(resolve('test/fixtures/mock-ssh.js'), join(directory, 'ssh'));
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('sends passwords only through the askpass stdout pipe, preserving special characters', async () => {
    const password = "  p'ass$word`with spaces\\and-special  ";
    const item = await store.saveConnection({ label: 'fixture', host: 'example.test', username: 'tester', password });
    const { stdout } = await exec(process.execPath, ['lib/ssh-askpass.js', "tester's password:"], {
      env: { ...process.env, SSH_PANEL_STORE: store.filePath, SSH_PANEL_CONNECTION: item.id },
    });
    expect(stdout).toBe(password + '\n');
    expect((await stat('lib/ssh-askpass.js')).mode & 0o111).toBeTruthy();
  });

  it.each(['fixture-only-credential', ''])('launches OpenSSH argv with %s credential fixture', async password => {
    const item = await store.saveConnection({ label: 'fixture', host: 'example.test', port: 2222, username: 'tester', password });
    const { stdout } = await exec(process.execPath, ['lib/ssh-launch.js', store.filePath, item.id], {
      env: { ...process.env, PATH: `${directory}:${dirname(process.execPath)}:${process.env.PATH}` }, timeout: 10000,
    });
    const result = JSON.parse(stdout.slice(stdout.indexOf('{')));
    expect(result.argv.slice(-6)).toEqual(['-p', '2222', '-l', 'tester', '--', 'example.test']);
    expect(result.credentialSupplied).toBe(!!password);
    expect(result.argv).not.toContain('fixture-only-credential');
    expect(stdout).not.toContain('fixture-only-credential');
  }, 15000);

  it('exits without exposing store errors when credentials cannot be resolved', async () => {
    await expect(exec(process.execPath, ['lib/ssh-askpass.js', 'Password:'], {
      env: { ...process.env, SSH_PANEL_STORE: store.filePath, SSH_PANEL_CONNECTION: 'missing' },
    })).rejects.toMatchObject({ code: 1, stdout: '', stderr: '' });
  });

  it('keeps password-change prompts interactive instead of supplying the saved login password', async () => {
    const item = await store.saveConnection({ label: 'fixture', host: 'example.test', username: 'tester', password: 'fixture-only-credential' });
    // This process has no controlling terminal: an interactive challenge must fail closed.
    await expect(exec(process.execPath, ['lib/ssh-askpass.js', 'New password:'], {
      env: { ...process.env, SSH_PANEL_STORE: store.filePath, SSH_PANEL_CONNECTION: item.id }, timeout: 2000,
    })).rejects.toMatchObject({ code: 1, stdout: '', stderr: '' });
  });

  it.each([
    ['Are you sure you want to continue connecting (yes/no/[fingerprint])? ', 'yes'],
    ['Verification code: ', '123456'],
    ['New password: ', 'replacement-fixture'],
  ])('handles an interactive TTY challenge: %s', async (prompt, answer) => {
    const result = await new Promise((resolveResult, reject) => {
      const child = pty.spawn(process.execPath, ['lib/ssh-askpass.js', prompt], {
        name: 'xterm-256color', cols: 120, rows: 24, cwd: process.cwd(), env: { ...process.env },
      });
      let output = '', answered = false;
      const timer = setTimeout(() => { child.kill(); reject(new Error('SSH helper fixture timed out')); }, 8000);
      child.onData(data => {
        output += data;
        if (!answered && output.includes(prompt.trim())) { answered = true; child.write(answer + '\r'); }
      });
      child.onExit(({ exitCode }) => { clearTimeout(timer); resolveResult({ output, exitCode }); });
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(prompt.trim());
    expect(result.output).toContain(answer);
    // The helper response itself appears once on stdout; secret input is not echoed by the TTY.
    if (!prompt.includes('fingerprint')) expect(result.output.split(answer)).toHaveLength(2);
  }, 10000);
});
