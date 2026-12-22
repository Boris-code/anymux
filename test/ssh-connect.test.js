import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../lib/tmux.js', () => ({ tmuxExec: vi.fn() }));
import { tmuxExec } from '../lib/tmux.js';
import { connectSsh, sshArguments } from '../lib/ssh-connect.js';

describe('SSH terminal connection', () => {
  let sessions;
  beforeEach(() => {
    sessions = new Map();
    tmuxExec.mockReset().mockImplementation(async args => {
      const target = args[args.indexOf('-t') + 1];
      if (args[0] === 'has-session') {
        if (!sessions.has(target.slice(1))) throw new Error('no such session');
        return '';
      }
      const session = args[0] === 'new-session' ? args[args.indexOf('-s') + 1] : target.slice(1, -1);
      const window = sessions.get(session) || 0;
      sessions.set(session, window + 1);
      return `${session}|${window}|%${window + 10}\n`;
    });
  });

  const storeFor = connection => ({ filePath: '/tmp/test-store.json.aes', getConnection: vi.fn().mockResolvedValue(connection) });
  const launches = () => tmuxExec.mock.calls.map(([args]) => args).filter(args => args[0] !== 'has-session');

  it('launches a grouped tmux session with argv and no password in command arguments', async () => {
    const store = { filePath: '/tmp/test-store.json.aes', getConnection: vi.fn().mockResolvedValue({ label: "Build '; echo injected", username: 'tester', password: 'secret-fixture' }) };
    expect(await connectSsh(store, 'connection-id')).toEqual({ session: expect.stringMatching(/^ssh-group-[\w-]+$/), window: 0, pane: '%10' });
    const args = tmuxExec.mock.calls.at(-1)[0];
    expect(args[0]).toBe('new-session');
    expect(args.slice(-2)).toEqual([store.filePath, 'connection-id']);
    expect(args).not.toContain('secret-fixture');
    expect(args).not.toContain('send-keys');
  });

  it('aggregates simultaneous connections in one group as separate label-named windows', async () => {
    const group = 'DataAnt 生产 / 华东';
    const connections = ['铁马', '构建机', '数据库'].map(label => connectSsh(storeFor({ group, label }), label));
    const results = await Promise.all(connections);
    expect(new Set(results.map(result => result.session)).size).toBe(1);
    expect(results.map(result => result.window)).toEqual([0, 1, 2]);
    expect(launches().map(args => args[0])).toEqual(['new-session', 'new-window', 'new-window']);
    expect(launches().map(args => args[args.indexOf('-n') + 1])).toEqual(['铁马', '构建机', '数据库']);
    expect(results[0].session).not.toContain(group);
  });

  it('separates different groups and reuses the ungrouped session', async () => {
    const a = await connectSsh(storeFor({ group: 'A', label: 'One' }), 'one');
    const b = await connectSsh(storeFor({ group: 'B', label: 'Two' }), 'two');
    const first = await connectSsh(storeFor({ group: '', label: 'Three' }), 'three');
    const second = await connectSsh(storeFor({ label: 'Four' }), 'four');
    expect(a.session).not.toBe(b.session);
    expect(first.session).toBe(second.session);
    expect(second.window).toBe(1);
  });
  it('keeps host-key confirmation enabled and passes each SSH option separately', () => {
    const args = sshArguments({ host: '2001:db8::1', port: 2222, username: 'tester' });
    expect(args).toContain('StrictHostKeyChecking=ask');
    expect(args.slice(-6)).toEqual(['-p', '2222', '-l', 'tester', '--', '2001:db8::1']);
  });
  it('does not expose tmux command failures to callers', async () => {
    tmuxExec.mockRejectedValue(new Error('internal command path'));
    await expect(connectSsh({ getConnection: async () => ({ label: 'test' }), filePath: 'test' }, 'id')).rejects.toThrow('无法创建 SSH 终端');
  });

  it('quotes the tmux argument-level command separator in labels', async () => {
    await connectSsh(storeFor({ label: 'test;', group: 'group;' }), 'id');
    expect(tmuxExec.mock.calls.at(-1)[0]).toContain('test\\;');
    expect(tmuxExec.mock.calls.at(-1)[0]).not.toContain('group;');
  });
  it('treats tmux format job expressions in labels as literal text', async () => {
    await connectSsh({ getConnection: async () => ({ label: '#(echo injected)' }), filePath: '/tmp/store.json.aes' }, 'id');
    expect(tmuxExec.mock.calls.at(-1)[0]).toContain('##(echo injected)');
  });

  it('allows a later connection after a failed group launch', async () => {
    const implementation = tmuxExec.getMockImplementation();
    tmuxExec.mockImplementation(async args => {
      if (args[0] === 'new-session') throw new Error('unavailable');
      return implementation(args);
    });
    const store = storeFor({ label: 'Build', group: 'Recovery' });
    await expect(connectSsh(store, 'id')).rejects.toThrow('无法创建 SSH 终端');
    tmuxExec.mockImplementation(implementation);
    await expect(connectSsh(store, 'id')).resolves.toMatchObject({ window: 0 });
  });
});
