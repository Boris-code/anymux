import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { SshStore } from './ssh-store.js';
import { sshArguments } from './ssh-connect.js';

// Runs inside a dedicated tmux pane. OpenSSH owns the terminal and all host-key checks.
async function main() {
  const [path, id] = process.argv.slice(2);
  if (!path || !id) throw new Error('missing connection');
  const connection = await new SshStore(path).getConnection(id);
  const env = { ...process.env };
  if (connection.password) Object.assign(env, {
    SSH_ASKPASS: fileURLToPath(new URL('./ssh-askpass.js', import.meta.url)),
    SSH_ASKPASS_REQUIRE: 'force',
    SSH_PANEL_STORE: path,
    SSH_PANEL_CONNECTION: id,
    PATH: `${dirname(process.execPath)}:${process.env.PATH || ''}`,
  });
  connection.password = '';
  process.stdout.write(`SSH · ${connection.label}\r\n`);
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', sshArguments(connection), { stdio: 'inherit', env });
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
}

let code;
try { code = await main(); }
catch { process.stderr.write('无法启动 SSH，请检查 OpenSSH 和本地 SSH store。\n'); code = 1; }
if (code) {
  process.stderr.write(`SSH 已退出（${code}）。检查上方错误后可从管理面板重新连接。\n`);
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try { await reader.question('按 Enter 关闭此窗口…'); } finally { reader.close(); }
}
process.exitCode = code;
