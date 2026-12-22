import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scrypt } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
const FORMAT = 'tmux-web-panel-ssh';
const WARP_STORE_VERSION = 1;
const WARP_STORE_KEY_CONTEXT = 'warp-ssh-manager-store-v1';
const WARP_AUTH_TAG_BYTES = 16;
export const MAX_BACKUP_BYTES = 8 * 1024 * 1024;
const MAX_RECORDS = 10000;
const queues = new Map();
const empty = () => ({ version: 1, connections: [], keychains: [] });

export class SshStoreError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (message, status) => { throw new SshStoreError(message, status); };

function text(value, name, max = 128, optional = false) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) fail(`${name} 格式无效`);
  const result = value.trim();
  if (!optional && !result) fail(`请填写 ${name}`);
  return result;
}
function password(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00\r\n]/.test(value)) fail('Password 格式无效');
  return value;
}
function account(input) {
  const username = text(input.username, 'Username', 128);
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.@\\-]*$/u.test(username)) fail('Username 格式无效');
  return { username, password: password(input.password ?? '') };
}
function keychain(input, id) {
  return { id, label: text(input.label, 'Label'), ...account(input) };
}
function connection(input, id, keys) {
  const host = text(input.host, 'IP / Host', 253);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.:%_-]*$/.test(host) && !/^[a-fA-F0-9:]+(%[\w.-]+)?$/.test(host)) fail('IP / Host 格式无效');
  const port = input.port ?? 22;
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('Port 必须为 1–65535 的整数');
  const result = { id, label: text(input.label, 'Label'), group: text(input.group ?? '', 'Group', 128, true), host, port, keychainId: input.keychainId || null };
  if (result.keychainId) {
    if (!keys.some(k => k.id === result.keychainId)) fail('选择的 Keychain 不存在');
  } else Object.assign(result, account(input));
  return result;
}
function validateData(input) {
  if (!input || input.version !== 1 || !Array.isArray(input.connections) || !Array.isArray(input.keychains)
      || input.connections.length + input.keychains.length > MAX_RECORDS) fail('SSH 数据格式或数量无效');
  const ids = new Set();
  const labels = new Set();
  const checkId = value => {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(value) || ids.has(value)) fail('SSH 条目 ID 无效或重复');
    ids.add(value);
    return value;
  };
  const keys = input.keychains.map(k => {
    const result = keychain(k, checkId(k.id));
    const label = result.label.toLowerCase();
    if (labels.has(label)) fail('Keychain label 重复');
    labels.add(label);
    return result;
  });
  return { version: 1, keychains: keys, connections: input.connections.map(c => connection(c, checkId(c.id), keys)) };
}

function encrypt(data, key, kind, salt) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${FORMAT}:1:${kind}`));
  const plaintext = JSON.stringify(data);
  if (Buffer.byteLength(plaintext) > MAX_BACKUP_BYTES / 2) fail('SSH 数据超出大小限制');
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return JSON.stringify({ format: FORMAT, version: 1, kind, cipher: 'aes-256-gcm',
    ...(salt ? { kdf: 'scrypt-32768-8-1', salt: salt.toString('base64') } : {}),
    iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: encrypted.toString('base64') });
}
function decode(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('encoding');
  const bytes = Buffer.from(value, 'base64');
  if ((length && bytes.length !== length) || bytes.toString('base64') !== value) throw new Error('length');
  return bytes;
}
function envelope(raw, kind) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_BACKUP_BYTES) throw new Error('size');
  const value = JSON.parse(raw);
  if (value.format !== FORMAT || value.version !== 1 || value.kind !== kind || value.cipher !== 'aes-256-gcm') throw new Error('format');
  if (kind === 'backup' && value.kdf !== 'scrypt-32768-8-1') throw new Error('kdf');
  return value;
}
function decrypt(value, key, kind) {
  const decipher = createDecipheriv('aes-256-gcm', key, decode(value.iv, 12));
  decipher.setAAD(Buffer.from(`${FORMAT}:1:${kind}`));
  decipher.setAuthTag(decode(value.tag, 16));
  return validateData(JSON.parse(Buffer.concat([decipher.update(decode(value.data)), decipher.final()]).toString('utf8')));
}
function rustOsName() {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return process.platform;
}
function warpLocalKey(salt, sourceDir) {
  const hasher = createHash('sha256');
  hasher.update(WARP_STORE_KEY_CONTEXT);
  hasher.update(salt);
  hasher.update(sourceDir);
  hasher.update(homedir());
  const user = process.env.USER || process.env.USERNAME;
  if (user) hasher.update(user);
  hasher.update(rustOsName());
  return hasher.digest();
}
function warpData(input) {
  if (!input || !Array.isArray(input.keychain) || !Array.isArray(input.connections)
      || input.keychain.length + input.connections.length > MAX_RECORDS) fail('Warp SSH 数据格式或数量无效');
  const usedLabels = new Set();
  const uniqueLabel = value => {
    const base = typeof value === 'string' ? value.trim() : value;
    let candidate = base;
    for (let index = 2; typeof candidate === 'string' && usedLabels.has(candidate.toLowerCase()); index += 1) {
      const suffix = ` (${index})`;
      candidate = `${base.slice(0, 128 - suffix.length)}${suffix}`;
    }
    if (typeof candidate === 'string') usedLabels.add(candidate.toLowerCase());
    return candidate;
  };
  const data = {
    version: 1,
    keychains: input.keychain.map(item => ({
      id: item?.id,
      label: uniqueLabel(item?.label),
      username: item?.username,
      password: item?.password,
    })),
    connections: input.connections.map(item => {
      const base = { id: item?.id, label: item?.label, group: item?.group, host: item?.ip, port: item?.port };
      if (typeof item?.credential?.Keychain === 'string') {
        return { ...base, keychainId: item.credential.Keychain };
      }
      if (item?.credential?.Inline && typeof item.credential.Inline === 'object') {
        return { ...base, username: item.credential.Inline.username, password: item.credential.Inline.password };
      }
      fail('Warp SSH 连接的账密引用无效');
    }),
  };
  return validateData(data);
}
function decryptWarpStore(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_BACKUP_BYTES) throw new Error('size');
  const value = JSON.parse(raw);
  if (value.version !== WARP_STORE_VERSION || value.format !== undefined || value.kdf !== undefined) throw new Error('format');
  const salt = decode(value.salt, 16);
  const nonce = decode(value.nonce, 12);
  const packed = decode(value.ciphertext);
  if (packed.length <= WARP_AUTH_TAG_BYTES) throw new Error('ciphertext');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    warpLocalKey(salt, join(homedir(), '.warp', 'ssh')),
    nonce,
  );
  decipher.setAuthTag(packed.subarray(-WARP_AUTH_TAG_BYTES));
  const plaintext = Buffer.concat([
    decipher.update(packed.subarray(0, -WARP_AUTH_TAG_BYTES)),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString('utf8'));
}
async function migrationKey(secret, salt) {
  if (typeof secret !== 'string' || !secret.trim() || secret.length > 1024) fail('请填写迁移密码（最多 1024 字符）');
  return deriveKey(secret, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}
async function readPrivate(path, max) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > max) throw new Error('invalid file');
    return await file.readFile();
  } finally { await file.close(); }
}
async function exists(path) {
  try { return await lstat(path); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

/** Single panel process owns writes; helpers only read. Failed writes never update in-memory state. */
export class SshStore {
  constructor(filePath = join(homedir(), '.ssh', 'ssh-store.json.aes')) {
    this.filePath = resolve(filePath);
    this.keyPath = join(dirname(this.filePath), 'ssh-store.key');
  }
  async _key(create = false) {
    try {
      const key = await readPrivate(this.keyPath, 32);
      if (key.length !== 32) throw new Error('invalid key');
      return key;
    } catch (err) {
      if (err.code !== 'ENOENT' || !create || await exists(this.filePath)) fail('本地 SSH 密钥缺失或无法读取，请恢复原密钥', 503);
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const key = randomBytes(32);
      try {
        const file = await open(this.keyPath, 'wx', 0o600);
        try { await file.writeFile(key); await file.sync(); } finally { await file.close(); }
      } catch (e) { if (e.code === 'EEXIST') return this._key(); throw e; }
      return key;
    }
  }
  async read() {
    let raw;
    try { raw = await readPrivate(this.filePath, MAX_BACKUP_BYTES); }
    catch (err) { if (err.code === 'ENOENT') return empty(); fail('无法读取本地 SSH store', 503); }
    const key = await this._key();
    try { return decrypt(envelope(raw.toString('utf8'), 'local'), key, 'local'); }
    catch { fail('本地 SSH store 已损坏或密钥不匹配，原文件已保留', 503); }
  }
  async _write(data) {
    const validated = validateData(data);
    const key = await this._key(true);
    const target = await exists(this.filePath);
    if (target && !target.isFile()) fail('SSH store 必须为普通文件', 503);
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try { await file.writeFile(encrypt(validated, key, 'local')); await file.sync(); } finally { await file.close(); }
      await rename(temp, this.filePath);
    } finally { await unlink(temp).catch(() => {}); }
  }
  _mutate(update) {
    const prior = queues.get(this.filePath) || Promise.resolve();
    const task = prior.catch(() => {}).then(async () => {
      const data = await this.read();
      const result = await update(data);
      await this._write(data);
      return result;
    });
    queues.set(this.filePath, task);
    task.finally(() => { if (queues.get(this.filePath) === task) queues.delete(this.filePath); }).catch(() => {});
    return task;
  }
  async list() {
    const data = await this.read();
    return {
      connections: data.connections.map(c => {
        const { password: secret, ...item } = c;
        const key = data.keychains.find(k => k.id === c.keychainId);
        return { ...item, username: key ? key.username : c.username, keychainLabel: key?.label || '', hasPassword: !!(key ? key.password : secret) };
      }),
      keychains: data.keychains.map(({ password: secret, ...key }) => ({ ...key, hasPassword: !!secret, usedBy: data.connections.filter(c => c.keychainId === key.id).length })),
    };
  }
  async getKeychain(id) {
    const key = (await this.read()).keychains.find(k => k.id === id);
    if (!key) fail('Keychain 不存在', 404);
    return key;
  }
  async getConnection(id) {
    const data = await this.read();
    const item = data.connections.find(c => c.id === id);
    if (!item) fail('SSH 连接不存在', 404);
    const key = data.keychains.find(k => k.id === item.keychainId);
    return { ...item, ...(key ? { username: key.username, password: key.password, keychainLabel: key.label } : {}) };
  }
  saveKeychain(input, id) {
    return this._mutate(data => {
      const item = keychain(input, id || randomUUID());
      if (id && !data.keychains.some(k => k.id === id)) fail('Keychain 不存在', 404);
      if (data.keychains.some(k => k.id !== id && k.label.toLowerCase() === item.label.toLowerCase())) fail('Keychain label 已存在，请选择或编辑已有条目', 409);
      data.keychains = [...data.keychains.filter(k => k.id !== id), item];
      return { id: item.id, label: item.label, username: item.username };
    });
  }
  saveConnection(input, id) {
    return this._mutate(data => {
      if (id && !data.connections.some(c => c.id === id)) fail('SSH 连接不存在', 404);
      if (!input.keychainId && input.keychainLabel) {
        const key = keychain({ ...input, label: input.keychainLabel }, randomUUID());
        if (data.keychains.some(k => k.label.toLowerCase() === key.label.toLowerCase())) fail('Keychain label 已存在，请选择已有条目或使用新 label', 409);
        data.keychains.push(key);
        input = { ...input, keychainId: key.id };
      }
      const item = connection(input, id || randomUUID(), data.keychains);
      data.connections = [...data.connections.filter(c => c.id !== id), item];
      return { id: item.id };
    });
  }
  deleteConnection(id) {
    return this._mutate(data => {
      if (!data.connections.some(c => c.id === id)) fail('SSH 连接不存在', 404);
      data.connections = data.connections.filter(c => c.id !== id);
    });
  }
  deleteKeychain(id) {
    return this._mutate(data => {
      if (!data.keychains.some(k => k.id === id)) fail('Keychain 不存在', 404);
      if (data.connections.some(c => c.keychainId === id)) fail('此 Keychain 正被连接引用，请先编辑连接解除引用', 409);
      data.keychains = data.keychains.filter(k => k.id !== id);
    });
  }
  async exportBackup(secret) {
    const data = await this.read();
    const salt = randomBytes(16);
    return encrypt(data, await migrationKey(secret, salt), 'backup', salt);
  }
  async importBackup(raw, secret, replace = false) {
    let data;
    try {
      const value = envelope(raw, 'backup');
      data = decrypt(value, await migrationKey(secret, decode(value.salt, 16)), 'backup');
    } catch { fail('迁移密码错误，或备份文件无效 / 已损坏'); }
    return this._mutate(current => {
      if (!replace && (current.connections.length || current.keychains.length)) fail('本地已有数据，请确认替换后再导入', 409);
      Object.assign(current, data);
      return { connections: data.connections.length, keychains: data.keychains.length };
    });
  }
  async importEncrypted(raw, secret, replace = false) {
    let value;
    try {
      if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_BACKUP_BYTES) throw new Error('size');
      value = JSON.parse(raw);
    } catch {
      fail('加密 SSH 文件无效或已损坏');
    }
    if (value?.format === FORMAT) return this.importBackup(raw, secret, replace);

    let source;
    try { source = decryptWarpStore(raw); }
    catch { fail('无法解密 Warp 本机 SSH store；请在生成该文件的同一系统用户下导入'); }
    const data = warpData(source);
    return this._mutate(current => {
      if (!replace && (current.connections.length || current.keychains.length)) fail('本地已有数据，请确认替换后再导入', 409);
      Object.assign(current, data);
      return { connections: data.connections.length, keychains: data.keychains.length, source: 'warp-local' };
    });
  }
  async exportToFile(input, secret) {
    const requested = input || '~/.ssh/ssh-store-export.json.aes';
    if (typeof requested !== 'string' || requested.length > 4096 || requested.includes('\0')) fail('备份路径无效');
    const expanded = requested.startsWith('~/') ? join(homedir(), requested.slice(2)) : requested;
    if (!isAbsolute(expanded)) fail('请输入绝对路径或 ~/ 开头的路径');
    const path = resolve(expanded);
    if (!path.endsWith('.json.aes') || path === this.filePath || path === this.keyPath) fail('请选择独立的 .json.aes 备份文件');
    const raw = await this.exportBackup(secret);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    let file;
    try { file = await open(path, 'wx', 0o600); }
    catch (err) { if (err.code === 'EEXIST') fail('备份文件已存在，请使用新文件名', 409); fail('无法创建备份文件，请检查目录和写入权限'); }
    try { await file.writeFile(raw); await file.sync(); }
    catch { await unlink(path).catch(() => {}); fail('备份写入失败'); }
    finally { await file.close(); }
    return path;
  }
}
