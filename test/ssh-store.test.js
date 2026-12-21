import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCipheriv, createHash } from 'node:crypto';
import { mkdtemp, readFile, stat, unlink, writeFile, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { SshStore } from '../lib/ssh-store.js';
import { rm } from 'node:fs/promises';

const credentials = { label: 'Development', username: 'tester', password: 'test-only-secret' };
const connection = { label: 'Build host', group: 'Internal', host: '192.0.2.10', port: 22, username: 'tester', password: 'test-only-secret' };
function warpStore(data) {
  const salt = Buffer.alloc(16, 7);
  const nonce = Buffer.alloc(12, 9);
  const sourceDir = join(homedir(), '.warp', 'ssh');
  const hasher = createHash('sha256')
    .update('warp-ssh-manager-store-v1')
    .update(salt)
    .update(sourceDir)
    .update(homedir());
  const user = process.env.USER || process.env.USERNAME;
  if (user) hasher.update(user);
  const key = hasher
    .update(process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform)
    .digest();
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ version: 1, salt: salt.toString('base64'), nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64') });
}
describe('encrypted SSH store', () => {
  let directory, store;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ssh-store-test-'));
    store = new SshStore(join(directory, 'ssh-store.json.aes'));
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('starts empty and persists authenticated encryption with private permissions', async () => {
    expect(await store.list()).toEqual({ connections: [], keychains: [] });
    await store.saveKeychain(credentials);
    const raw = await readFile(store.filePath, 'utf8');
    expect(raw).not.toContain(credentials.password);
    expect(raw).not.toContain(credentials.username);
    expect(JSON.parse(raw).cipher).toBe('aes-256-gcm');
    expect((await stat(store.filePath)).mode & 0o777).toBe(0o600);
    expect((await stat(store.keyPath)).mode & 0o777).toBe(0o600);
    expect((await new SshStore(store.filePath).list()).keychains).toHaveLength(1);
  });

  it('references keychains without storing duplicate credentials and resolves edits live', async () => {
    const key = await store.saveKeychain(credentials);
    const saved = await store.saveConnection({ ...connection, keychainId: key.id });
    const raw = await store.read();
    expect(raw.connections[0]).not.toHaveProperty('password');
    expect(raw.connections[0]).not.toHaveProperty('username');
    await store.saveKeychain({ ...credentials, username: 'updated', password: 'changed' }, key.id);
    expect(await store.getConnection(saved.id)).toMatchObject({ username: 'updated', password: 'changed' });
    expect(await store.list()).toMatchObject({ connections: [{ username: 'updated' }] });
    expect(JSON.stringify(await store.list())).not.toContain('changed');
  });

  it('blocks referenced keychain deletion and allows it after unlinking', async () => {
    const key = await store.saveKeychain(credentials);
    const saved = await store.saveConnection({ ...connection, keychainId: key.id });
    await expect(store.deleteKeychain(key.id)).rejects.toMatchObject({ status: 409 });
    await store.saveConnection({ ...connection, keychainId: null }, saved.id);
    await store.deleteKeychain(key.id);
    await store.deleteConnection(saved.id);
    expect(await store.list()).toEqual({ connections: [], keychains: [] });
  });

  it('serializes simultaneous writes and rejects duplicate labels and missing references', async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => store.saveKeychain({ ...credentials, label: `key-${i}` })));
    expect((await store.list()).keychains).toHaveLength(8);
    await expect(store.saveKeychain({ ...credentials, label: 'key-0' })).rejects.toMatchObject({ status: 409 });
    await expect(store.saveConnection({ ...connection, keychainId: 'missing' })).rejects.toMatchObject({ status: 400 });
    await expect(store.saveConnection(connection, 'missing')).rejects.toMatchObject({ status: 404 });
  });

  it.each([{ host: '-oProxyCommand=evil' }, { host: 'host;echo x' }, { port: 0 }, { port: 65536 }, { port: 2.5 }, { username: '-option' }, { label: '' }, { password: 'bad\npassword' }])('rejects invalid input %j', async (invalid) => {
    await expect(store.saveConnection({ ...connection, ...invalid })).rejects.toMatchObject({ status: 400 });
  });

  it('exports and restores on another machine using only the migration password', async () => {
    const key = await store.saveKeychain(credentials);
    await store.saveConnection({ ...connection, keychainId: key.id });
    const backup = await store.exportBackup('migration-secret');
    expect(backup).not.toContain(directory);
    expect(backup).not.toContain(credentials.password);
    const other = new SshStore(join(directory, 'other', 'ssh-store.json.aes'));
    await other.importBackup(backup, 'migration-secret');
    expect(await other.list()).toEqual(await store.list());
    expect(await other.getKeychain(key.id)).toMatchObject(credentials);
    expect(await readFile(other.keyPath)).not.toEqual(await readFile(store.keyPath));
  });

  it('imports the machine-local Warp SSH store format and converts credential references', async () => {
    const warpKeyId = '11111111-1111-4111-8111-111111111111';
    const raw = warpStore({
      keychain: [
        { id: warpKeyId, label: 'Warp key', username: 'warp-user', password: 'warp-secret' },
        { id: '55555555-5555-4555-8555-555555555555', label: 'Warp key', username: 'second-user', password: 'second-secret' },
      ],
      connections: [
        { id: '22222222-2222-4222-8222-222222222222', label: 'Referenced', group: 'Warp', ip: 'example.test', port: 22, credential: { Keychain: warpKeyId } },
        { id: '33333333-3333-4333-8333-333333333333', label: 'Inline', group: 'Warp', ip: '192.0.2.30', port: 2200,
          credential: { Inline: { id: '44444444-4444-4444-8444-444444444444', label: 'inline', username: 'inline-user', password: 'inline-secret' } } },
      ],
    });

    expect(await store.importEncrypted(raw, '')).toMatchObject({ connections: 2, keychains: 2, source: 'warp-local' });
    expect(await store.getConnection('22222222-2222-4222-8222-222222222222')).toMatchObject({ host: 'example.test', username: 'warp-user', password: 'warp-secret' });
    expect(await store.getConnection('33333333-3333-4333-8333-333333333333')).toMatchObject({ host: '192.0.2.30', port: 2200, username: 'inline-user', password: 'inline-secret' });
    expect((await store.list()).keychains.map(item => item.label)).toEqual(['Warp key', 'Warp key (2)']);
    expect(await readFile(store.filePath, 'utf8')).not.toContain('warp-secret');
  });

  it('rejects damaged Warp stores without replacing current data', async () => {
    await store.saveConnection(connection);
    const before = await readFile(store.filePath, 'utf8');
    const raw = JSON.parse(warpStore({ keychain: [], connections: [] }));
    raw.ciphertext = Buffer.alloc(32).toString('base64');
    await expect(store.importEncrypted(JSON.stringify(raw), '', true)).rejects.toMatchObject({ status: 400 });
    expect(await readFile(store.filePath, 'utf8')).toBe(before);
  });

  it('rejects wrong passwords and tampering without changing the current store', async () => {
    await store.saveConnection(connection);
    const before = await readFile(store.filePath, 'utf8');
    const backup = await store.exportBackup('migration-secret');
    await expect(store.importBackup(backup, 'wrong')).rejects.toMatchObject({ status: 400 });
    const tampered = JSON.parse(backup);
    tampered.tag = Buffer.alloc(16).toString('base64');
    await expect(store.importBackup(JSON.stringify(tampered), 'migration-secret')).rejects.toMatchObject({ status: 400 });
    expect(await readFile(store.filePath, 'utf8')).toBe(before);
  });

  it('requires explicit replace consent for importing into a nonempty store', async () => {
    const backup = await store.exportBackup('migration-secret');
    await store.saveConnection(connection);
    await expect(store.importBackup(backup, 'migration-secret')).rejects.toMatchObject({ status: 409 });
    await store.importBackup(backup, 'migration-secret', true);
    expect((await store.list()).connections).toHaveLength(0);
  });

  it('fails closed for a missing local key or corrupt store', async () => {
    await store.saveConnection(connection);
    await unlink(store.keyPath);
    await expect(new SshStore(store.filePath).read()).rejects.toMatchObject({ status: 503 });
    await expect(new SshStore(store.filePath).saveConnection(connection)).rejects.toMatchObject({ status: 503 });
    await writeFile(store.filePath, 'broken');
    await expect(store.read()).rejects.toMatchObject({ status: 503 });
  });

  it('exports only to new .json.aes files and protects the store/key', async () => {
    await store.saveConnection(connection);
    const path = join(directory, 'backup.json.aes');
    expect(await store.exportToFile(path, 'migration-secret')).toBe(path);
    await expect(store.exportToFile(path, 'migration-secret')).rejects.toMatchObject({ status: 409 });
    await expect(store.exportToFile(store.filePath, 'migration-secret')).rejects.toMatchObject({ status: 400 });
    await expect(store.exportToFile(join(directory, 'authorized_keys'), 'migration-secret')).rejects.toMatchObject({ status: 400 });
  });

  it('atomically creates a new keychain together with the connection', async () => {
    await expect(store.saveConnection({ ...connection, port: 0, keychainLabel: 'new' })).rejects.toMatchObject({ status: 400 });
    expect(await store.list()).toEqual({ connections: [], keychains: [] });
    const item = await store.saveConnection({ ...connection, keychainLabel: 'new' });
    const data = await store.read();
    expect(data.connections[0].keychainId).toBe(data.keychains[0].id);
    expect(data.connections[0]).not.toHaveProperty('password');
    expect((await store.getConnection(item.id)).password).toBe(connection.password);
    await expect(store.saveConnection({ ...connection, keychainLabel: 'new' })).rejects.toMatchObject({ status: 409 });
  });

  it('rejects missing entries and invalid keychain edits', async () => {
    await expect(store.getConnection('missing')).rejects.toMatchObject({ status: 404 });
    await expect(store.getKeychain('missing')).rejects.toMatchObject({ status: 404 });
    await expect(store.saveKeychain(credentials, 'missing')).rejects.toMatchObject({ status: 404 });
    await expect(store.deleteConnection('missing')).rejects.toMatchObject({ status: 404 });
    await expect(store.deleteKeychain('missing')).rejects.toMatchObject({ status: 404 });
    await expect(store.saveKeychain({ ...credentials, username: 'bad user' })).rejects.toMatchObject({ status: 400 });
  });

  it('authenticates local ciphertext and refuses symlinked stores', async () => {
    await store.saveConnection(connection);
    const raw = JSON.parse(await readFile(store.filePath, 'utf8'));
    raw.tag = Buffer.alloc(16).toString('base64');
    await writeFile(store.filePath, JSON.stringify(raw));
    await expect(store.read()).rejects.toMatchObject({ status: 503 });
    await unlink(store.filePath);
    await symlink(store.keyPath, store.filePath);
    await expect(store.read()).rejects.toMatchObject({ status: 503 });
  });

  it('validates backup formats and migration passwords', async () => {
    for (const raw of ['not json', '{}', JSON.stringify({ format: 'tmux-web-panel-ssh', version: 1, kind: 'backup', cipher: 'aes-256-gcm', kdf: 'unbounded' })]) {
      await expect(store.importBackup(raw, 'test')).rejects.toMatchObject({ status: 400 });
    }
    await expect(store.exportBackup('')).rejects.toMatchObject({ status: 400 });
    await expect(store.exportToFile('relative.json.aes', 'test')).rejects.toMatchObject({ status: 400 });
    await expect(store.exportToFile(22, 'test')).rejects.toMatchObject({ status: 400 });
  });
});
