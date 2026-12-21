import { fileURLToPath } from 'node:url';
import { tmuxExec } from './tmux.js';
import { SshStoreError } from './ssh-store.js';
import { sshGroupSessionName } from './ssh-group.js';

const groupQueues = new Map();

export function sshArguments(connection) {
  return ['-tt', '-o', 'StrictHostKeyChecking=ask', '-o', 'ConnectTimeout=20',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '-p', String(connection.port), '-l', connection.username, '--', connection.host];
}

export async function connectSsh(store, id) {
  const connection = await store.getConnection(id);
  const group = connection.group || 'Ungrouped';
  // Reversible, target-safe names preserve the group through tmux-resurrect restores.
  const session = sshGroupSessionName(group);
  const previous = groupQueues.get(session) || Promise.resolve();
  const task = previous.catch(() => {}).then(() => openWindow(store, id, connection, session));
  groupQueues.set(session, task);
  try { return await task; }
  finally { if (groupQueues.get(session) === task) groupQueues.delete(session); }
}

async function openWindow(store, id, connection, session) {
  // Multiple command arguments make tmux execute argv directly, without a shell.
  // Only the store path and record ID cross the process boundary; passwords stay out of argv.
  try {
    let exists = false;
    try { await tmuxExec(['has-session', '-t', `=${session}`]); exists = true; } catch {}
    const command = exists ? ['new-window', '-d', '-t', `=${session}:`] : ['new-session', '-d', '-s', session];
    // Window names are tmux formats. Escape # so labels cannot trigger #(shell jobs).
    const output = await tmuxExec([...command, '-n', connection.label.replace(/#/g, '##'),
      '-P', '-F', '#{session_name}|#{window_index}|#{pane_id}',
      process.execPath, fileURLToPath(new URL('./ssh-launch.js', import.meta.url)), store.filePath, id]
      // tmux also parses trailing semicolons as separators in argv.
      .map(arg => arg.replace(/;$/, '\\;')));
    const [name, window, pane] = output.trim().split('|');
    if (name !== session || !/^\d+$/.test(window) || !/^%\d+$/.test(pane)) throw new Error('invalid tmux response');
    return { session: name, window: Number(window), pane };
  } catch { throw new SshStoreError('无法创建 SSH 终端，请检查 tmux 服务状态', 503); }
}
