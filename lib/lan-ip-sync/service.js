// In-panel LAN IP monitor, DuckDNS publisher, and local CA certificate renewer
// with zero-restart HTTPS TLS hot reload. Works in both managed macOS desktop
// installations (settings.json + tls/authority/ca.crt) and source installs
// (roaming.json / legacy duckdns.env + ca/ca.crt).
import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ensureDesktopCertificates } from '../../scripts/desktop-certificates.mjs';
import { detectLanNetwork, detectPrimaryLanIpv4, listLanIpv4s } from '../net/lan-ip.js';
import { REPO_ROOT } from '../paths.js';
import { legacyDuckDnsEnvPath, readRoamingConfig } from '../roaming-config.js';

const execFileAsync = promisify(execFileCb);

export { detectPrimaryLanIpv4 };

function atomicUpdateJson(filePath, mutator) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    const current = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!current || typeof current !== 'object') return false;
    const next = mutator(current);
    const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* non-POSIX */ }
    renameSync(tmp, filePath);
    try { chmodSync(filePath, 0o600); } catch { /* non-POSIX */ }
    return true;
  } catch {
    return false;
  }
}

export function persistManagedTlsState({ configDir, settingsPath = null, nextTls } = {}) {
  if (!nextTls || !nextTls.cert) return { settingsUpdated: false, stateUpdated: false };
  const settingsUpdated = Boolean(
    settingsPath && atomicUpdateJson(settingsPath, (cfg) => ({ ...cfg, tls: nextTls })),
  );
  const stateUpdated = Boolean(
    configDir && atomicUpdateJson(join(configDir, 'service-state.json'), (state) => ({
      ...state,
      tlsCertificate: nextTls.cert,
    })),
  );
  return { settingsUpdated, stateUpdated };
}

export class LanIpSyncService {
  constructor({
    configDir,
    settingsPath = null,
    managedRuntime = false,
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
    getNetworkInterfaces = null,
    detectNetwork = null,
    fetch = globalThis.fetch,
    ensureCertificates = ensureDesktopCertificates,
    now = () => Date.now(),
  } = {}) {
    this.configDir = configDir || null;
    this.settingsPath = settingsPath || null;
    this.managedRuntime = Boolean(managedRuntime);
    this.tls = tls ? { ...tls } : null;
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
    this._customGetNetworkInterfaces = typeof getNetworkInterfaces === 'function';
    this.getNetworkInterfaces = getNetworkInterfaces || networkInterfaces;
    this.detectNetwork = detectNetwork;
    this.fetch = fetch;
    this.ensureCertificates = ensureCertificates;
    this.now = now;

    this._inFlight = null;
    this._initialTimer = null;
    this._pollTimer = null;
    this._debounceTimer = null;
    this._watcher = null;
    this._stopped = false;
    this.lastIp = null;
    this.lastAllLanIps = [];
    this.lastSignature = null;
    this.lastSyncAt = 0;
    this.lastSyncedIp = null;
    this.lastSyncedDomain = null;
    this.lastSyncedAt = 0;
    this.lastError = null;
  }

  _duckdnsConfigPath() {
    return legacyDuckDnsEnvPath(this.configDir, this.env);
  }

  _readRoaming() {
    if (!this.configDir && !this.settingsPath) return null;
    try {
      return readRoamingConfig({
        configDir: this.configDir,
        settingsPath: this.settingsPath,
        managedRuntime: this.managedRuntime,
        env: this.env,
      });
    } catch {
      return null;
    }
  }

  _hasManagedDuckdns() {
    const roaming = this._readRoaming();
    return Boolean(roaming?.duckdns?.enabled && roaming.duckdns.domain && roaming.duckdns.token);
  }

  _hasLegacyDuckdnsFile() {
    const p = this._duckdnsConfigPath();
    return Boolean(p && this.exists(p));
  }

  _hasDuckdnsConfig() {
    return this._hasManagedDuckdns() || this._hasLegacyDuckdnsFile();
  }

  _hasManagedCa() {
    if (!this.configDir || !this.tls) return false;
    if (!this.managedRuntime && this._hasSourceCa()) return false;
    const caDir = join(this.configDir, 'tls', 'authority');
    return this.exists(join(caDir, 'ca.crt')) && this.exists(join(caDir, 'ca.key'));
  }

  _hasSourceCa() {
    if (!this.configDir || !this.tls) return false;
    return this.exists(join(this.configDir, 'ca', 'ca.crt'))
      && this.exists(join(this.configDir, 'ca', 'ca.key'));
  }

  _hasLocalCa() {
    return this._hasManagedCa() || this._hasSourceCa();
  }

  isEnabled() {
    if (this.env.ANYMUX_DISABLE_LAN_IP_SYNC === '1') return false;
    return this._hasDuckdnsConfig() || this._hasLocalCa();
  }

  _detectNetworkFromInterfaces() {
    const allLanIps = listLanIpv4s(this.getNetworkInterfaces());
    const primaryIp = allLanIps[0] || null;
    const signature = `${primaryIp || ''}|${[...allLanIps].sort().join(',')}`;
    return { primaryIp, allLanIps, signature };
  }

  async _detectNetwork() {
    if (typeof this.detectNetwork === 'function') {
      const result = await this.detectNetwork();
      const primaryIp = result?.primaryIp || null;
      const allLanIps = Array.isArray(result?.allLanIps)
        ? result.allLanIps
        : (primaryIp ? [primaryIp] : []);
      const signature = result?.signature || `${primaryIp || ''}|${[...allLanIps].sort().join(',')}`;
      return { primaryIp, allLanIps, signature };
    }
    if (this._customGetNetworkInterfaces) {
      return this._detectNetworkFromInterfaces();
    }
    return detectLanNetwork({ interfaces: this.getNetworkInterfaces() });
  }

  async _syncDuckDns(currentIp, { force = false } = {}) {
    const roaming = this._readRoaming();
    const duck = roaming?.duckdns;
    if (duck?.enabled && duck.domain && duck.token && typeof this.fetch === 'function') {
      if (!currentIp) {
        return { ok: false, skipped: true };
      }
      if (!force && this.lastSyncedIp === currentIp && this.lastSyncedDomain === duck.domain) {
        return { ok: true, skipped: true };
      }
      const url = new URL('https://www.duckdns.org/update');
      url.search = new URLSearchParams({
        domains: duck.domain,
        token: duck.token,
        ip: currentIp,
      }).toString();
      try {
        const response = await this.fetch(url.href, {
          signal: AbortSignal.timeout(15_000),
          redirect: 'error',
        });
        const body = response ? String(await response.text()).trim() : '';
        if (!response || !response.ok || body !== 'OK') {
          const msg = `DuckDNS rejected update (${response?.status || 'no-status'}: ${body || 'empty'})`;
          this.lastError = msg;
          this.logger?.warn?.('duckdns sync failed: %s', msg);
          return { ok: false, error: msg };
        }
        this.lastSyncedIp = currentIp;
        this.lastSyncedDomain = duck.domain;
        this.lastSyncedAt = this.now();
        this.lastError = null;
        this.logger?.info?.('duckdns-update: %s -> %s', duck.fqdn || duck.domain, currentIp);
        return { ok: true };
      } catch (err) {
        const detail = String(err?.message || err || 'network error').trim();
        this.lastError = detail;
        this.logger?.warn?.('duckdns sync failed: %s', detail);
        return { ok: false, error: detail };
      }
    }

    if (this._hasLegacyDuckdnsFile()) {
      const duckdnsPath = this._duckdnsConfigPath();
      const childEnv = { ...this.env, DUCKDNS_CONFIG: duckdnsPath };
      if (this.configDir) {
        childEnv.ANYMUX_CONFIG_DIR = childEnv.ANYMUX_CONFIG_DIR || this.configDir;
      }
      const args = force ? ['--force'] : [];
      try {
        const { stdout } = await this.execFile(join(this.scriptsDir, 'duckdns-update.sh'), args, {
          env: childEnv,
          timeout: 30_000,
        });
        this.lastSyncedIp = currentIp;
        this.lastSyncedAt = this.now();
        this.lastError = null;
        const msg = String(stdout || '').trim();
        if (msg) this.logger?.info?.('%s', msg);
        return { ok: true };
      } catch (err) {
        const detail = String(err?.stderr || err?.message || '').trim();
        this.lastError = detail || 'unknown error';
        this.logger?.warn?.('duckdns sync failed: %s', this.lastError);
        return { ok: false, error: this.lastError };
      }
    }

    return { ok: false, skipped: true };
  }

  async _syncCertificates(allLanIps) {
    if (this._hasManagedCa()) {
      try {
        const nextTls = await this.ensureCertificates(this.configDir, { ips: allLanIps });
        const changed = Boolean(
          nextTls && nextTls.cert && nextTls.key
          && (nextTls.cert !== this.tls?.cert || nextTls.key !== this.tls?.key),
        );
        if (!changed) return false;
        this.tls = { ...nextTls };
        persistManagedTlsState({
          configDir: this.configDir,
          settingsPath: this.settingsPath,
          nextTls,
        });
        this.logger?.info?.('managed local CA re-issued leaf certificate; reloading HTTPS TLS context');
        if (typeof this.reloadTls === 'function') {
          return Boolean(await this.reloadTls(nextTls));
        }
        return false;
      } catch (err) {
        const detail = String(err?.message || err || 'unknown error').trim();
        this.logger?.warn?.('managed certificate renewal failed: %s', detail);
        return false;
      }
    }

    if (this._hasSourceCa()) {
      const childEnv = { ...this.env };
      if (this.configDir) {
        childEnv.ANYMUX_CONFIG_DIR = childEnv.ANYMUX_CONFIG_DIR || this.configDir;
        childEnv.CA_DIR = childEnv.CA_DIR || join(this.configDir, 'ca');
        if (this.tls?.cert || this.tls?.key) {
          childEnv.TLS_DIR = childEnv.TLS_DIR || join(this.configDir, 'tls');
        }
      }
      try {
        await this.execFile(join(this.scriptsDir, 'local-ca.sh'), [], {
          env: childEnv,
          timeout: 30_000,
        });
        return false;
      } catch (err) {
        if (err?.code === 10) {
          this.logger?.info?.('local CA re-issued leaf certificate; reloading HTTPS TLS context');
          if (typeof this.reloadTls === 'function') {
            return Boolean(await this.reloadTls());
          }
          return false;
        }
        const detail = String(err?.stderr || err?.message || '').trim();
        this.logger?.warn?.('local-ca check failed: %s', detail || `exit ${err?.code ?? 'unknown'}`);
        return false;
      }
    }

    return false;
  }

  async ensureCertificatesNow({ allLanIps = null } = {}) {
    let ips = Array.isArray(allLanIps) ? allLanIps : null;
    if (!ips) {
      const net = (this._customGetNetworkInterfaces && typeof this.detectNetwork !== 'function')
        ? this._detectNetworkFromInterfaces()
        : await this._detectNetwork();
      ips = net.allLanIps;
    }

    const useManaged = Boolean(
      this.managedRuntime
      || (this.configDir && this.exists(join(this.configDir, 'tls', 'authority', 'ca.crt'))),
    );

    if (useManaged) {
      const nextTls = await this.ensureCertificates(this.configDir, { ips });
      if (nextTls && nextTls.cert && nextTls.key) {
        this.tls = { ...nextTls };
        persistManagedTlsState({
          configDir: this.configDir,
          settingsPath: this.settingsPath,
          nextTls,
        });
      }
      let reloaded = false;
      if (nextTls && nextTls.cert && nextTls.key && typeof this.reloadTls === 'function') {
        reloaded = Boolean(await this.reloadTls(nextTls));
      }
      return { ensured: true, reloaded, tls: nextTls };
    }

    const childEnv = { ...this.env };
    if (this.configDir) {
      childEnv.ANYMUX_CONFIG_DIR = childEnv.ANYMUX_CONFIG_DIR || this.configDir;
      childEnv.CA_DIR = childEnv.CA_DIR || join(this.configDir, 'ca');
      childEnv.TLS_DIR = childEnv.TLS_DIR || join(this.configDir, 'tls');
    }
    let issued = false;
    try {
      await this.execFile(join(this.scriptsDir, 'local-ca.sh'), [], {
        env: childEnv,
        timeout: 30_000,
      });
    } catch (err) {
      if (err?.code === 10) issued = true;
      else throw err;
    }
    let reloaded = false;
    if (issued && typeof this.reloadTls === 'function') {
      reloaded = Boolean(await this.reloadTls());
    }
    return { ensured: true, reloaded, tls: this.tls };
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
    const net = (this._customGetNetworkInterfaces && typeof this.detectNetwork !== 'function')
      ? this._detectNetworkFromInterfaces()
      : await this._detectNetwork();
    const currentIp = net.primaryIp;
    const allLanIps = net.allLanIps;

    const duckResult = await this._syncDuckDns(currentIp, { force });
    const duckdnsOk = Boolean(duckResult?.ok);
    const certReloaded = await this._syncCertificates(allLanIps);

    this.lastIp = currentIp;
    this.lastAllLanIps = allLanIps;
    this.lastSignature = net.signature;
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
    const net = (this._customGetNetworkInterfaces && typeof this.detectNetwork !== 'function')
      ? this._detectNetworkFromInterfaces()
      : await this._detectNetwork();
    const elapsed = this.now() - this.lastSyncAt;
    if (net.signature === this.lastSignature && elapsed < this.backstopIntervalMs) {
      return null;
    }
    return this.syncOnce();
  }

  _clearTimers() {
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
      try { this._watcher.close(); } catch { /* ignore */ }
      this._watcher = null;
    }
  }

  start() {
    if (!this.isEnabled()) return false;
    this._stopped = false;
    if (this._pollTimer) return true;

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

  reloadConfig() {
    const roaming = this._readRoaming();
    if (roaming?.duckdns?.domain !== this.lastSyncedDomain) {
      this.lastSyncedIp = null;
      this.lastSyncedDomain = roaming?.duckdns?.domain || null;
    }
    if (this._stopped) return false;
    if (this.isEnabled()) {
      if (!this._pollTimer) return this.start();
      return true;
    }
    this._clearTimers();
    return false;
  }

  getStatus() {
    return {
      enabled: this.isEnabled(),
      running: Boolean(this._pollTimer),
      lastIp: this.lastIp,
      allLanIps: this.lastAllLanIps.slice(),
      lastSyncedIp: this.lastSyncedIp,
      lastSyncedDomain: this.lastSyncedDomain,
      lastSyncedAt: this.lastSyncedAt,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
    };
  }

  stop() {
    this._stopped = true;
    this._clearTimers();
  }
}
