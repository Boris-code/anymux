import { describe, expect, it, vi } from 'vitest';
import { detectPrimaryLanIpv4, LanIpSyncService } from '../../lib/lan-ip-sync/service.js';

describe('lan-ip-sync service', () => {
  it('extracts primary non-internal IPv4 address cleanly', () => {
    expect(detectPrimaryLanIpv4({})).toBeNull();
    expect(detectPrimaryLanIpv4({
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      en0: [
        { address: 'fe80::1', family: 'IPv6', internal: false },
        { address: '192.168.1.42', family: 'IPv4', internal: false },
      ],
    })).toBe('192.168.1.42');
  });

  it('stays disabled when neither DuckDNS nor local CA is present or when disabled via env', () => {
    const svcMissing = new LanIpSyncService({
      configDir: '/tmp/nonexistent-anymux',
      tls: { cert: '/tmp/c.pem', key: '/tmp/k.pem' },
      env: {},
      exists: () => false,
    });
    expect(svcMissing.isEnabled()).toBe(false);
    expect(svcMissing.start()).toBe(false);

    const svcDisabled = new LanIpSyncService({
      configDir: '/tmp/cfg',
      tls: { cert: '/tmp/c.pem', key: '/tmp/k.pem' },
      env: { ANYMUX_DISABLE_LAN_IP_SYNC: '1' },
      exists: () => true,
    });
    expect(svcDisabled.isEnabled()).toBe(false);
  });

  it('runs DuckDNS update and hot-reloads TLS only when local-ca.sh exits with code 10', async () => {
    let caExit = 0;
    const reloadTls = vi.fn(() => true);
    const execFile = vi.fn(async (script) => {
      if (script.endsWith('duckdns-update.sh')) return { stdout: 'duckdns-update: box.duckdns.org -> 10.0.0.5\n', stderr: '' };
      if (script.endsWith('local-ca.sh')) {
        if (caExit !== 0) {
          throw Object.assign(new Error('re-issued'), { code: caExit, stdout: '', stderr: '' });
        }
        return { stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected script: ${script}`);
    });

    const svc = new LanIpSyncService({
      configDir: '/cfg',
      tls: { cert: '/cfg/tls/cert.pem', key: '/cfg/tls/key.pem' },
      env: {},
      reloadTls,
      logger: { info: vi.fn(), warn: vi.fn() },
      execFile,
      exists: () => true,
      getNetworkInterfaces: () => ({ en0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }] }),
      now: () => 1000,
    });

    const resUnchanged = await svc.syncOnce();
    expect(resUnchanged).toEqual({ ip: '10.0.0.5', duckdnsOk: true, certReloaded: false });
    expect(reloadTls).not.toHaveBeenCalled();

    caExit = 10;
    const resReissued = await svc.syncOnce();
    expect(resReissued).toEqual({ ip: '10.0.0.5', duckdnsOk: true, certReloaded: true });
    expect(reloadTls).toHaveBeenCalledTimes(1);
  });

  it('skips checkAndSync when IP is unchanged within backstop window and deduplicates concurrent syncOnce calls', async () => {
    let currentIp = '10.0.0.5';
    let currentNow = 10_000;
    let release;
    const execFile = vi.fn(() => new Promise((resolve) => {
      release = () => resolve({ stdout: '', stderr: '' });
    }));

    const svc = new LanIpSyncService({
      configDir: '/cfg',
      tls: { cert: '/cfg/tls/cert.pem', key: '/cfg/tls/key.pem' },
      env: { DUCKDNS_CONFIG: '/cfg/duckdns.env' },
      backstopIntervalMs: 60_000,
      logger: { info: vi.fn(), warn: vi.fn() },
      execFile,
      exists: (p) => p === '/cfg/duckdns.env',
      getNetworkInterfaces: () => ({ en0: [{ address: currentIp, family: 'IPv4', internal: false }] }),
      now: () => currentNow,
    });

    const p1 = svc.syncOnce();
    const p2 = svc.syncOnce();
    expect(execFile).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([p1, p2]);

    // Same IP within backstopIntervalMs -> skipped
    const skipped = await svc.checkAndSync();
    expect(skipped).toBeNull();
    expect(execFile).toHaveBeenCalledTimes(1);

    // IP changed -> triggers sync immediately
    currentIp = '10.0.0.99';
    currentNow = 15_000;
    const p3 = svc.checkAndSync();
    expect(execFile).toHaveBeenCalledTimes(2);
    release();
    await p3;
  });

  it('attaches an error listener to the filesystem watcher so watcher errors do not crash Node', async () => {
    const { EventEmitter } = await import('node:events');
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn(), unref: vi.fn() });
    const warn = vi.fn();
    const svc = new LanIpSyncService({
      configDir: '/cfg',
      env: { DUCKDNS_CONFIG: '/cfg/duckdns.env' },
      watchConfigPath: '/fake/sysconfig',
      logger: { info: vi.fn(), warn },
      exists: () => true,
      watchDir: () => watcher,
      execFile: vi.fn(async () => ({ stdout: '', stderr: '' })),
    });
    expect(svc.start()).toBe(true);
    expect(() => watcher.emit('error', new Error('EMFILE'))).not.toThrow();
    expect(warn).toHaveBeenCalled();
    svc.stop();
  });
});
