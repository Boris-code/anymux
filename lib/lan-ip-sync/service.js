// In-panel LAN IP monitor, DuckDNS publisher, and local CA certificate renewer
// with zero-restart HTTPS TLS hot reload.
import { execFile as execFileCb } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { REPO_ROOT } from '../paths.js';

const execFileAsync = promisify(execFileCb);

/** Extract the first non-internal IPv4 address for lightweight LAN change checks. */
export function detectPrimaryLanIpv4(interfaces = networkInterfaces()) {
  if (!interfaces || typeof interfaces !== 'object') return null;
  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      if (entry.family === 'IPv4' || entry.family === 4) return entry.address || null;
    }
  }
  return null;
}

export class LanIpSyncService {
  constructor({
    configDir,
    tls = null,
    scriptsDir = join(REPO_ROOT, 'scripts'),
    env = process.env,
    reloadTls = null,
    logger = console,
    checkIntervalMs = 60_000,
    backstopIntervalMs = 30 * 60_000,
    initialDelayMs = 5_000,
    debounceMs = 3_000,
    watchConfigPath = process.platform === 'darwin' ? '/Library/Preferences/SystemConfiguration' : null,
    execFile = execFileAsync,
    exists = existsSync,
    watchDir = watch,
    getNetworkInterfaces = networkInterfaces,
    now = () => Date.now(),
  } = {}) {
    this.configDir = configDir || null;
    this.tls = tls || null;
    this.scriptsDir = scriptsDir;
    this.env = env;
    this.reloadTls = reloadTls;
    this.logger = logger;
    this.checkIntervalMs = checkIntervalMs;
    this.backstopIntervalMs = backstopIntervalMs;
    this.initialDelayMs = initialDelayMs;
    this.debounceMs = debounceMs;
    this.watchConfigPath = watchConfigPath;
    this.execFile = execFile;
    this.exists = exists;
    this.watchDir = watchDir;
    this.getNetworkInterfaces = getNetworkInterfaces;
    this.now = now;

    this._inFlight = null;
    this._initialTimer = null;
    this._pollTimer = null;
    this._debounceTimer = null;
    this._watcher = null;
    this._stopped = false;
    this.lastIp = null;
    this.lastSyncAt = 0;
  }

  _duckdnsConfigPath() {
    if (this.env.DUCKDNS_CONFIG) return this.env.DUCKDNS_CONFIG;
    return this.configDir ? join(this.configDir, 'duckdns.env') : null;
  }

  _hasDuckdnsConfig() {
    const p = this._duckdnsConfigPath();
    return Boolean(p && this.exists(p));
  }

  _hasLocalCa() {
    if (!this.configDir || !this.tls) return false;
    return this.exists(join(this.configDir, 'ca', 'ca.crt'))
      && this.exists(join(this.configDir, 'ca', 'ca.key'));
  }

  isEnabled() {
    if (this.env.ANYMUX_DISABLE_LAN_IP_SYNC === '1') return false;
    return this._hasDuckdnsConfig() || this._hasLocalCa();
  }

  async syncOnce({ force = false } = {}) {
    if (this._inFlight) return this._inFlight;
    const run = this._runSync({ force }).finally(() => {
      if (this._inFlight === run) this._inFlight = null;
    });
    this._inFlight = run;
    return run;
  }

  async _runSync({ force = false } = {}) {
    const currentIp = detectPrimaryLanIpv4(this.getNetworkInterfaces());
    let certReloaded = false;
    let duckdnsOk = false;

    const childEnv = { ...this.env };
    if (this.configDir) {
      childEnv.ANYMUX_CONFIG_DIR = childEnv.ANYMUX_CONFIG_DIR || this.configDir;
      childEnv.CA_DIR = childEnv.CA_DIR || join(this.configDir, 'ca');
      if (this.tls?.cert || this.tls?.key) {
        childEnv.TLS_DIR = childEnv.TLS_DIR || join(this.configDir, 'tls');
      }
    }

    if (this._hasDuckdnsConfig()) {
      const duckdnsPath = this._duckdnsConfigPath();
      const args = force ? ['--force'] : [];
      try {
        const { stdout } = await this.execFile(join(this.scriptsDir, 'duckdns-update.sh'), args, {
          env: { ...childEnv, DUCKDNS_CONFIG: duckdnsPath },
          timeout: 30_000,
        });
        duckdnsOk = true;
        const msg = String(stdout || '').trim();
        if (msg) this.logger?.info?.('%s', msg);
      } catch (err) {
        const detail = String(err?.stderr || err?.message || '').trim();
        this.logger?.warn?.('duckdns sync failed: %s', detail || 'unknown error');
      }
    }

    if (this._hasLocalCa()) {
      try {
        await this.execFile(join(this.scriptsDir, 'local-ca.sh'), [], {
          env: childEnv,
          timeout: 30_000,
        });
      } catch (err) {
        if (err?.code === 10) {
          this.logger?.info?.('local CA re-issued leaf certificate; reloading HTTPS TLS context');
          if (typeof this.reloadTls === 'function') {
            certReloaded = Boolean(await this.reloadTls());
          }
        } else {
          const detail = String(err?.stderr || err?.message || '').trim();
          this.logger?.warn?.('local-ca check failed: %s', detail || `exit ${err?.code ?? 'unknown'}`);
        }
      }
    }

    this.lastIp = currentIp;
    this.lastSyncAt = this.now();
    return { ip: currentIp, duckdnsOk, certReloaded };
  }

  _scheduleDebouncedSync() {
    if (this._stopped || this._debounceTimer) return;
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      if (!this._stopped) this.syncOnce().catch(() => {});
    }, this.debounceMs);
    this._debounceTimer.unref?.();
  }

  async checkAndSync() {
    if (this._stopped || !this.isEnabled()) return null;
    const ip = detectPrimaryLanIpv4(this.getNetworkInterfaces());
    const elapsed = this.now() - this.lastSyncAt;
    if (ip === this.lastIp && elapsed < this.backstopIntervalMs) {
      return null;
    }
    return this.syncOnce();
  }

  start() {
    if (!this.isEnabled()) return false;
    this._stopped = false;

    this._initialTimer = setTimeout(() => {
      this._initialTimer = null;
      if (!this._stopped) this.syncOnce().catch(() => {});
    }, this.initialDelayMs);
    this._initialTimer.unref?.();

    this._pollTimer = setInterval(() => {
      if (!this._stopped) this.checkAndSync().catch(() => {});
    }, this.checkIntervalMs);
    this._pollTimer.unref?.();

    if (this.watchConfigPath && this.exists(this.watchConfigPath)) {
      try {
        this._watcher = this.watchDir(this.watchConfigPath, () => {
          this._scheduleDebouncedSync();
        });
        this._watcher?.on?.('error', (err) => {
          this.logger?.warn?.('network config watcher error for %s: %s', this.watchConfigPath, err?.message || err);
        });
        this._watcher?.unref?.();
      } catch (err) {
        this.logger?.warn?.('could not watch %s for network changes: %s', this.watchConfigPath, err?.message || err);
      }
    }
    return true;
  }

  stop() {
    this._stopped = true;
    if (this._initialTimer) {
      clearTimeout(this._initialTimer);
      this._initialTimer = null;
    }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    if (this._watcher) {
      try { this._watcher.close(); } catch {}
      this._watcher = null;
    }
  }
}
