#!/usr/bin/env node
import { openSync, closeSync, readSync, writeSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { SshStore } from './ssh-store.js';

// OpenSSH calls this helper directly. Its stdout is a private pipe back to ssh.
// Other prompts (host fingerprints, key passphrases, MFA) stay interactive in the pane.
function askTerminal(prompt, echo) {
  const fd = openSync('/dev/tty', 'r+');
  let mode;
  try {
    mode = execFileSync('stty', ['-g'], { stdio: [fd, 'pipe', 'pipe'] }).toString().trim();
    execFileSync('stty', [echo ? 'echo' : '-echo', 'icanon'], { stdio: [fd, 'pipe', 'pipe'] });
    writeSync(fd, prompt);
    const buffer = Buffer.alloc(1);
    const bytes = [];
    while (bytes.length < 4096 && readSync(fd, buffer, 0, 1, null)) {
      if (buffer[0] === 10 || buffer[0] === 13) break;
      bytes.push(buffer[0]);
    }
    if (!echo) writeSync(fd, '\n');
    return Buffer.from(bytes).toString('utf8');
  } finally {
    try { if (mode) execFileSync('stty', [mode], { stdio: [fd, 'pipe', 'pipe'] }); }
    finally { closeSync(fd); }
  }
}

try {
  const prompt = process.argv[2] || '';
  if (process.env.SSH_ASKPASS_PROMPT === 'none') process.exit(0);
  // Only login prompts receive stored credentials; password changes remain manual.
  const isPassword = /^(?:password|[^\r\n]+'s password):\s*$/i.test(prompt);
  if (isPassword) {
    const connection = await new SshStore(process.env.SSH_PANEL_STORE).getConnection(process.env.SSH_PANEL_CONNECTION);
    process.stdout.write(connection.password + '\n');
  } else {
    const confirm = /yes\/no|fingerprint/i.test(prompt) || process.env.SSH_ASKPASS_PROMPT === 'confirm';
    const answer = askTerminal(prompt, confirm);
    if (process.env.SSH_ASKPASS_PROMPT === 'confirm') process.exitCode = /^y(es)?$/i.test(answer) ? 0 : 1;
    else process.stdout.write(answer + '\n');
  }
} catch { process.exitCode = 1; }
