import { existsSync } from 'node:fs';
import { it, expect, vi } from 'vitest';
import pty from 'node-pty';

const zsh = ['/bin/zsh', '/usr/bin/zsh'].find(path => existsSync(path));

it.skipIf(!zsh || process.platform === 'win32')('edits a live ZLE buffer and leaves execution and history to zsh', async () => {
  const shell = pty.spawn(zsh, ['-f', '-i'], {
    name: 'xterm-256color', cols: 120, rows: 20,
    env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', TMUX_PANE: '%1' },
  });
  let output = '';
  const listener = shell.onData(chunk => { output += chunk; });
  const wait = text => vi.waitFor(() => expect(output).toContain(text), { interval: 10, timeout: 2500 });
  async function step(input, expected) {
    output = '';
    shell.write(input);
    await wait('\x1b]7512;' + expected + '\x1b\\');
  }
  try {
    await wait('\x1b[?2004h');
    await step('bindkey -e; PS1="test> "; source scripts/anymux-line-editor.zsh\r', 'zle;0;0;0');
    await step('echo AB中文', 'zle;9;9;11');
    await step('\x1b[7512~M000600000000', 'zle;6;9;11');
    await step('!', 'zle;7;10;12');
    await step('\x1b[7512~D000600080010', 'zle;6;8;10');
    await step('\x1b[7512~U000000000000', 'zle;7;10;12');
    await step('\x1b[7512~R000000000000', 'zle;6;8;10');
    await step('\x1b[7512~P000500080008\x1b[200~替换\x1b[201~', 'zle;7;7;9');
    await step('\x1b[7512~U000000000000', 'zle;6;8;10');
    // A stale client cannot delete a range in a buffer with a different size.
    await step('\x1b[7512~D000000070009', 'zle;6;8;10');
    await step('\r', 'zle;0;0;0');
    expect(output).toContain('\x1b]7512;off\x1b\\');
    expect(output).toContain('A中文\r\n');
    await step('\x1b[A', 'zle;8;8;10');
    await step('\x1b[7512~D000000080008', 'zle;0;0;0');
    await step('cat scripts/anymux-line-edit\t', 'zle;35;35;35');
    await step('\x03', 'zle;0;0;0');
    await step('\x1b[200~first\rsecond\x1b[201~', 'off');
  } finally {
    listener.dispose();
    shell.kill();
  }
});
