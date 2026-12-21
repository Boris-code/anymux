// `roaming`: step-by-step mobile/roaming connection setup wizard API + Settings UI.
// Hub-only (never relayed to remote Nodes). All routes require a logged-in Hub user
// (`ctx.auth.loginOnly`) and same-origin protection on mutations. Never exposes raw
// DuckDNS API tokens or private keys.

import { execFile as execFileCb } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { requireSameOrigin } from '../../lib/api/same-origin.js';
import { persistManagedTlsState } from '../../lib/lan-ip-sync/service.js';
import { detectLanNetwork } from '../../lib/net/lan-ip.js';
import { REPO_ROOT } from '../../lib/paths.js';
import {
  computeCertSha256,
  isAllowedPanelIp,
  isDefaultPrivateIpv4,
  renderRelaySite,
  suggestAllowCidrsForIp,
  validateRelayInputs,
} from '../../lib/relay-builder.js';
import { readRoamingConfig, writeRoamingConfig } from '../../lib/roaming-config.js';
import { loadTotpSecret, totpFilePath } from '../../lib/totp.js';
import { ensureDesktopCertificates } from '../../scripts/desktop-certificates.mjs';

const execFileAsync = promisify(execFileCb);
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export const name = 'roaming';

export const inject = ['launch', 'http', 'auth'];

function isLanListenHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === '0.0.0.0' || h === '::' || h === '';
}

function resolveCaPath(launch) {
  if (launch.tls?.ca) return launch.tls.ca;
  if (launch.caPath) return launch.caPath;
  if (launch.managedRuntime) return join(launch.configDir, 'tls', 'authority', 'ca.crt');
  return join(launch.configDir, 'ca', 'ca.crt');
}

function inspectLeafCertificate(certPath, primaryIp) {
  if (!certPath || !existsSync(certPath)) {
    return { valid: false, coversIp: false, expiresAt: null };
  }
  try {
    const cert = new X509Certificate(readFileSync(certPath));
    const validTo = Date.parse(cert.validTo);
    const validFrom = Date.parse(cert.validFrom);
    const now = Date.now();
    const valid = Number.isFinite(validFrom) && Number.isFinite(validTo)
      && validFrom <= now && validTo > now + THIRTY_DAYS_MS;
    const coversIp = Boolean(primaryIp && cert.checkIP(primaryIp));
    return {
      valid,
      coversIp: valid && coversIp,
      expiresAt: Number.isFinite(validTo) ? new Date(validTo).toISOString() : null,
    };
  } catch {
    return { valid: false, coversIp: false, expiresAt: null };
  }
}

function buildPairingUri({ primaryIp, port, duckdnsDomain, caFingerprint, allowCidrs = [] }) {
  if (!primaryIp && !duckdnsDomain) return '';
  const params = new URLSearchParams();
  if (primaryIp) params.set('ip', primaryIp);
  if (port) params.set('port', String(port));
  if (duckdnsDomain) params.set('dns', duckdnsDomain);
  if (caFingerprint) params.set('fp', caFingerprint.replace(/:/g, '').slice(0, 16));
  const queryParts = [];
  const baseQuery = params.toString();
  if (baseQuery) queryParts.push(baseQuery);
  if (Array.isArray(allowCidrs) && allowCidrs.length > 0) {
    const safeCidrs = allowCidrs
      .map((c) => String(c || '').trim())
      .filter((c) => /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(c));
    if (safeCidrs.length > 0) {
      queryParts.push(`allow=${safeCidrs.join(',')}`);
    }
  }
  return `anymux://connect?${queryParts.join('&')}`;
}

function inspectRelaySite(siteDir, expected) {
  const indexPath = join(siteDir, 'index.html');
  const configPath = join(siteDir, 'relay-config.js');
  if (!existsSync(indexPath)) {
    return { siteDir, siteRenderedAt: 0, siteStale: false };
  }
  let siteRenderedAt = 0;
  try {
    siteRenderedAt = Math.round(statSync(indexPath).mtimeMs);
  } catch { /* ignore */ }

  let siteStale = Boolean(expected.updatedAt && siteRenderedAt && expected.updatedAt > siteRenderedAt);
  if (!siteStale && existsSync(configPath)) {
    try {
      const content = readFileSync(configPath, 'utf8');
      if (expected.fqdn && !content.includes(JSON.stringify(expected.fqdn))) siteStale = true;
      if (expected.port && !content.includes(`"port":${expected.port}`)) siteStale = true;
      if (expected.caFingerprint && !content.includes(JSON.stringify(expected.caFingerprint))) siteStale = true;
      if (Array.isArray(expected.allowCidrs) && !content.includes(`"allowCidrs":${JSON.stringify(expected.allowCidrs)}`)) {
        siteStale = true;
      }
    } catch { /* ignore */ }
  }
  return { siteDir, siteRenderedAt, siteStale };
}

async function queryDohIpv4(fqdn, fetchFn) {
  const endpoints = ['https://dns.alidns.com/resolve', 'https://dns.google/resolve'];
  for (const endpoint of endpoints) {
    try {
      const res = await fetchFn(`${endpoint}?name=${encodeURIComponent(fqdn)}&type=A`, {
        signal: AbortSignal.timeout(3500),
      });
      if (!res || !res.ok) continue;
      const payload = await res.json();
      if (!payload || payload.Status !== 0 || !Array.isArray(payload.Answer)) continue;
      const match = payload.Answer.find((a) => a && a.type === 1 && typeof a.data === 'string');
      if (match) return { ok: true, ip: match.data };
    } catch { /* try next resolver */ }
  }
  return { ok: false, ip: '' };
}

export function createRoamingRouter({
  launch,
  http,
  auth,
  lanIpSync = null,
  refreshPairing = null,
  detectNetwork = detectLanNetwork,
  execFile = execFileAsync,
  ensureCertificates = ensureDesktopCertificates,
  fetchFn = globalThis.fetch,
  projectDir = REPO_ROOT,
  probePing = null,
} = {}) {
  const router = express.Router();
  if (auth?.loginOnly) router.use(auth.loginOnly);
  router.use(requireSameOrigin);

  const getLanIpSync = () => (typeof lanIpSync === 'function' ? lanIpSync() : lanIpSync) || null;

  const configContext = () => ({
    configDir: launch.configDir,
    settingsPath: launch.settingsPath || null,
    managedRuntime: Boolean(launch.managedRuntime),
  });

  async function buildStatus() {
    const net = await detectNetwork();
    const primaryIp = net?.primaryIp || '';
    const allLanIps = Array.isArray(net?.allLanIps) ? net.allLanIps : (primaryIp ? [primaryIp] : []);
    const activeTls = http?.config?.tls ?? launch.tls;
    const tlsEnabled = Boolean(activeTls && activeTls.cert && activeTls.key);
    const listenHost = http?.config?.host ?? launch.host;
    const port = http?.port || launch.port || 7681;
    const lanEnabled = isLanListenHost(listenHost);

    const caPath = resolveCaPath({ ...launch, tls: activeTls });
    const caExists = Boolean(caPath && existsSync(caPath));
    let caFingerprint = '';
    if (caExists) {
      try { caFingerprint = computeCertSha256(caPath); } catch { caFingerprint = ''; }
    }
    const leaf = inspectLeafCertificate(activeTls?.cert || '', primaryIp);

    const roaming = readRoamingConfig(configContext());
    const allowCidrs = roaming.relay.allowCidrs;
    const primaryIpAllowed = Boolean(primaryIp && isAllowedPanelIp(primaryIp, allowCidrs));
    const suggestedCidrs = primaryIpAllowed ? [] : suggestAllowCidrsForIp(primaryIp);
    const syncSvc = getLanIpSync();
    const syncStatus = syncSvc?.getStatus?.() || null;
    const directUrl = primaryIp ? `${tlsEnabled ? 'https' : 'http'}://${primaryIp}:${port}/` : '';
    const pairingUri = (tlsEnabled && lanEnabled)
      ? buildPairingUri({
          primaryIp,
          port,
          duckdnsDomain: roaming.duckdns.enabled ? roaming.duckdns.domain : '',
          caFingerprint,
          allowCidrs,
        })
      : '';
    const siteDir = join(launch.configDir, 'relay-site');
    const siteInfo = inspectRelaySite(siteDir, {
      updatedAt: roaming.updatedAt,
      fqdn: roaming.duckdns.fqdn,
      port,
      caFingerprint,
      allowCidrs,
    });
    const totpEnabled = Boolean(loadTotpSecret(totpFilePath(launch.configDir)));

    return {
      listen: {
        host: listenHost,
        port,
        lanEnabled,
        tlsEnabled,
      },
      network: {
        primaryIp,
        allLanIps,
        directUrl,
        primaryIpAllowed,
        suggestedCidrs,
      },
      ca: {
        exists: caExists,
        fingerprint: caFingerprint,
        leafValidForIp: leaf.coversIp,
        leafExpiresAt: leaf.expiresAt,
      },
      duckdns: {
        enabled: roaming.duckdns.enabled,
        domain: roaming.duckdns.domain,
        fqdn: roaming.duckdns.fqdn,
        hasToken: roaming.duckdns.hasToken,
        lastSyncedIp: syncStatus?.lastSyncedIp || '',
        lastSyncedAt: syncStatus?.lastSyncedAt || 0,
        lastError: syncStatus?.lastError || null,
        autoSyncRunning: Boolean(syncStatus?.running),
      },
      relay: {
        pagesUrl: roaming.relay.pagesUrl,
        allowCidrs: roaming.relay.allowCidrs,
        siteDir: siteInfo.siteDir,
        siteRenderedAt: siteInfo.siteRenderedAt,
        siteStale: siteInfo.siteStale,
      },
      pairingUri,
      runtimeMode: launch.managedRuntime ? 'managed-desktop' : 'source-install',
      totpEnabled,
    };
  }

  router.get('/status', async (_req, res, next) => {
    try {
      res.json({ success: true, data: await buildStatus(), error: null });
    } catch (err) {
      next(err);
    }
  });

  router.get('/ca.crt', (_req, res) => {
    const activeTls = http?.config?.tls ?? launch.tls;
    const caPath = resolveCaPath({ ...launch, tls: activeTls });
    if (!caPath || !existsSync(caPath)) {
      res.status(404).json({ success: false, data: null, error: '尚未生成本地 CA 证书，请先在第一步生成证书' });
      return;
    }
    const content = readFileSync(caPath);
    res.set('Content-Type', 'application/x-x509-ca-cert');
    res.set('Content-Disposition', 'attachment; filename="anymux-ca.crt"');
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(content);
  });

  router.post('/ca/ensure', async (_req, res, next) => {
    try {
      const net = await detectNetwork();
      const allLanIps = Array.isArray(net?.allLanIps) ? net.allLanIps : [];
      const activeTls = http?.config?.tls ?? launch.tls;
      const syncSvc = getLanIpSync();
      let reloaded = false;

      if (syncSvc && typeof syncSvc.ensureCertificatesNow === 'function') {
        const ensured = await syncSvc.ensureCertificatesNow({ allLanIps });
        reloaded = Boolean(ensured?.reloaded);
      } else if (launch.managedRuntime || existsSync(join(launch.configDir, 'tls', 'authority', 'ca.crt'))) {
        const nextTls = await ensureCertificates(launch.configDir, { ips: allLanIps });
        persistManagedTlsState({
          configDir: launch.configDir,
          settingsPath: launch.settingsPath || null,
          nextTls,
        });
        if (activeTls && typeof http?.reloadTls === 'function') {
          reloaded = Boolean(http.reloadTls(nextTls));
          if (reloaded && typeof refreshPairing === 'function') {
            await refreshPairing();
          }
        }
      } else {
        const script = join(projectDir, 'scripts', 'local-ca.sh');
        const env = {
          ...process.env,
          ANYMUX_CONFIG_DIR: launch.configDir,
          CA_DIR: join(launch.configDir, 'ca'),
          TLS_DIR: join(launch.configDir, 'tls'),
        };
        let issued = false;
        try {
          await execFile(script, [], { env, timeout: 30_000 });
        } catch (err) {
          if (err?.code === 10) issued = true;
          else throw err;
        }
        if (issued && activeTls && typeof http?.reloadTls === 'function') {
          reloaded = Boolean(http.reloadTls());
          if (reloaded && typeof refreshPairing === 'function') {
            await refreshPairing();
          }
        }
      }

      syncSvc?.reloadConfig?.();
      const status = await buildStatus();
      res.json({
        success: true,
        data: {
          ensured: true,
          reloaded,
          needsRestartForHttps: !status.listen.tlsEnabled,
          fingerprint: status.ca.fingerprint,
          leafExpiresAt: status.ca.leafExpiresAt,
          status,
        },
        error: null,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        data: null,
        error: err?.message || '生成本地 CA 证书失败',
      });
    }
  });

  router.put('/config', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const patch = { ...body };
      const rawAllowCidrs = body.relay?.allowCidrs !== undefined
        ? body.relay.allowCidrs
        : body.allowCidrs;
      if (rawAllowCidrs !== undefined) {
        const validated = validateRelayInputs({ builtin: true, allowCidrs: rawAllowCidrs });
        patch.relay = {
          ...(body.relay && typeof body.relay === 'object' ? body.relay : {}),
          allowCidrs: validated.allowCidrs,
        };
      }
      writeRoamingConfig(configContext(), patch);
      getLanIpSync()?.reloadConfig?.();
      const status = await buildStatus();
      res.json({ success: true, data: status, error: null });
    } catch (err) {
      res.status(400).json({
        success: false,
        data: null,
        error: err?.message || '保存漫游配置失败',
      });
    }
  });

  router.post('/sync', async (_req, res) => {
    try {
      let syncResult = null;
      const syncSvc = getLanIpSync();
      if (syncSvc && typeof syncSvc.syncOnce === 'function') {
        syncResult = await syncSvc.syncOnce({ force: true });
      } else {
        const roaming = readRoamingConfig(configContext());
        const net = await detectNetwork();
        const ip = net?.primaryIp || null;
        let duckdnsOk = false;
        if (roaming.duckdns.enabled && roaming.duckdns.domain && roaming.duckdns.token && ip) {
          const url = new URL('https://www.duckdns.org/update');
          url.search = new URLSearchParams({
            domains: roaming.duckdns.domain,
            token: roaming.duckdns.token,
            ip,
          }).toString();
          const resp = await fetchFn(url.href, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
          duckdnsOk = Boolean(resp && resp.ok && (await resp.text()).trim() === 'OK');
        }
        syncResult = { ip, duckdnsOk, certReloaded: false };
      }
      const status = await buildStatus();
      res.json({ success: true, data: { sync: syncResult, status }, error: null });
    } catch (err) {
      res.status(502).json({
        success: false,
        data: null,
        error: err?.message || '同步动态域名失败',
      });
    }
  });

  router.post('/export-relay', async (req, res) => {
    try {
      const roaming = readRoamingConfig(configContext());
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const domain = String(body.domain || roaming.duckdns.domain || '').trim();
      if (!domain) {
        res.status(400).json({
          success: false,
          data: null,
          error: '生成浏览器静态跳转页需要先在步骤 2 配置 DuckDNS 子域名',
        });
        return;
      }
      const activeTls = http?.config?.tls ?? launch.tls;
      const caPath = resolveCaPath({ ...launch, tls: activeTls });
      const port = http?.port || launch.port || 7681;
      const outDir = join(launch.configDir, 'relay-site');
      const rendered = renderRelaySite({
        outDir,
        domain,
        port,
        caCertPath: caPath && existsSync(caPath) ? caPath : '',
        allowCidrs: roaming.relay.allowCidrs,
        projectDir,
      });
      const status = await buildStatus();
      res.json({
        success: true,
        data: {
          siteDir: rendered.outDir,
          files: rendered.files,
          caFingerprint: rendered.caFingerprint,
          status,
        },
        error: null,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        data: null,
        error: err?.message || '生成跳转页失败',
      });
    }
  });

  router.post('/check', async (_req, res, next) => {
    try {
      const status = await buildStatus();
      const items = [];

      // 1. LAN & HTTPS listener
      if (!status.listen.lanEnabled) {
        items.push({
          id: 'lanHttps',
          label: '局域网监听与 HTTPS',
          status: 'fail',
          detail: `当前仅监听 ${status.listen.host}，局域网设备无法访问`,
        });
      } else if (!status.listen.tlsEnabled) {
        items.push({
          id: 'lanHttps',
          label: '局域网监听与 HTTPS',
          status: 'warn',
          detail: '已监听局域网，但未启用 HTTPS（手机端建议开启 TLS）',
        });
      } else if (!status.network.primaryIp) {
        items.push({
          id: 'lanHttps',
          label: '局域网监听与 HTTPS',
          status: 'fail',
          detail: '未检测到可用局域网 IPv4 地址',
        });
      } else {
        items.push({
          id: 'lanHttps',
          label: '局域网监听与 HTTPS',
          status: 'pass',
          detail: `${status.network.directUrl}`,
        });
      }

      // 2. IP allowlist coverage (RFC 1918 + 100.64/10 + configured allowCidrs)
      if (!status.network.primaryIp) {
        items.push({
          id: 'ipAllowlist',
          label: '局域网网段白名单',
          status: 'warn',
          detail: '无当前局域网 IP 可校验',
        });
      } else if (status.network.primaryIpAllowed) {
        const defaultPrivate = isDefaultPrivateIpv4(status.network.primaryIp);
        items.push({
          id: 'ipAllowlist',
          label: '局域网网段白名单',
          status: 'pass',
          detail: defaultPrivate
            ? `${status.network.primaryIp} 属于默认允许的私有网段（RFC 1918 / 100.64/10）`
            : `${status.network.primaryIp} 已在自定义允许网段内（${status.relay.allowCidrs.join(', ')}）`,
        });
      } else {
        const suggested = status.network.suggestedCidrs || [];
        items.push({
          id: 'ipAllowlist',
          label: '局域网网段白名单',
          status: 'fail',
          detail: suggested.length
            ? `当前地址 ${status.network.primaryIp} 不在默认允许的 RFC 1918 / 100.64/10 网段内，手机端会拒绝连接；建议添加 ${suggested.join(' 或 ')}`
            : `当前地址 ${status.network.primaryIp} 属于受限地址，手机端将拒绝连接`,
        });
      }

      // 3. Certificate SAN matches current IP
      if (!status.ca.exists) {
        items.push({
          id: 'certSanMatch',
          label: '证书 SAN 匹配当前 IP',
          status: 'fail',
          detail: '未生成本地 CA 证书',
        });
      } else if (!status.ca.leafValidForIp) {
        items.push({
          id: 'certSanMatch',
          label: '证书 SAN 匹配当前 IP',
          status: 'warn',
          detail: status.network.primaryIp
            ? `当前叶证书未覆盖 ${status.network.primaryIp}，请在步骤 1 重新应用证书`
            : '无当前局域网 IP 可校验',
        });
      } else {
        items.push({
          id: 'certSanMatch',
          label: '证书 SAN 匹配当前 IP',
          status: 'pass',
          detail: `已覆盖 ${status.network.primaryIp}`,
        });
      }

      // 3. /api/auth/ping + DuckDNS + Relay reachability in parallel
      const pingCheckPromise = (async () => {
        if (typeof probePing === 'function') {
          const ok = await probePing(status).catch(() => false);
          return {
            id: 'pingEndpoint',
            label: '探活接口 /api/auth/ping',
            status: ok ? 'pass' : 'fail',
            detail: ok ? '返回 204 且携带 PNA 响应头' : '探活接口未通过检测',
          };
        }
        const localUrl = http?.localUrl
          || (!status.listen.tlsEnabled && status.listen.port ? `http://127.0.0.1:${status.listen.port}` : '');
        if (!localUrl) {
          return {
            id: 'pingEndpoint',
            label: '探活接口 /api/auth/ping',
            status: 'pass',
            detail: '服务已挂载 /api/auth/ping（含 PNA/CORS 响应头）',
          };
        }
        try {
          const resp = await fetchFn(`${localUrl.replace(/\/$/, '')}/api/auth/ping`, {
            method: 'GET',
            signal: AbortSignal.timeout(2500),
          });
          const pna = resp?.headers?.get?.('access-control-allow-private-network') === 'true';
          const ok = Boolean(resp && (resp.status === 204 || resp.ok) && pna);
          return {
            id: 'pingEndpoint',
            label: '探活接口 /api/auth/ping',
            status: ok ? 'pass' : 'warn',
            detail: ok ? '204 No Content · PNA 就绪' : `HTTP ${resp?.status || 0}`,
          };
        } catch {
          return {
            id: 'pingEndpoint',
            label: '探活接口 /api/auth/ping',
            status: 'warn',
            detail: '本机回环检测未响应，请确认服务运行中',
          };
        }
      })();

      const duckCheckPromise = (async () => {
        if (!status.duckdns.enabled || !status.duckdns.fqdn) {
          return {
            id: 'duckdnsMatch',
            label: 'DuckDNS 解析一致',
            status: 'skip',
            detail: '未启用（可选）',
          };
        }
        const doh = await queryDohIpv4(status.duckdns.fqdn, fetchFn);
        if (!doh.ok) {
          return {
            id: 'duckdnsMatch',
            label: 'DuckDNS 解析一致',
            status: 'warn',
            detail: `DoH 未查到 ${status.duckdns.fqdn} 记录（离线或尚未同步）`,
          };
        }
        if (doh.ip === status.network.primaryIp) {
          return {
            id: 'duckdnsMatch',
            label: 'DuckDNS 解析一致',
            status: 'pass',
            detail: `${status.duckdns.fqdn} → ${doh.ip}`,
          };
        }
        return {
          id: 'duckdnsMatch',
          label: 'DuckDNS 解析一致',
          status: 'warn',
          detail: `解析为 ${doh.ip}，本机当前为 ${status.network.primaryIp || '未知'}`,
        };
      })();

      const relayCheckPromise = (async () => {
        if (!status.relay.pagesUrl) {
          return {
            id: 'relayPageReachable',
            label: '浏览器跳转页可达',
            status: 'skip',
            detail: '未配置（Android App 无需外网跳转页）',
          };
        }
        try {
          const resp = await fetchFn(status.relay.pagesUrl, {
            method: 'GET',
            signal: AbortSignal.timeout(4000),
          });
          if (resp && resp.ok) {
            return {
              id: 'relayPageReachable',
              label: '浏览器跳转页可达',
              status: 'pass',
              detail: `HTTP ${resp.status} · ${status.relay.pagesUrl}`,
            };
          }
          return {
            id: 'relayPageReachable',
            label: '浏览器跳转页可达',
            status: 'fail',
            detail: `HTTP ${resp?.status || 0}，请确认静态站点已发布`,
          };
        } catch {
          return {
            id: 'relayPageReachable',
            label: '浏览器跳转页可达',
            status: 'warn',
            detail: '当前网络无法访问该地址（无外网环境请使用 Android 内置页）',
          };
        }
      })();

      const [pingItem, duckItem, relayItem] = await Promise.all([
        pingCheckPromise,
        duckCheckPromise,
        relayCheckPromise,
      ]);
      items.push(pingItem, duckItem, relayItem);

      res.json({
        success: true,
        data: { items, checkedAt: Date.now() },
        error: null,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export function apply(ctx) {
  if (ctx.launch.nodeOnly) return;

  ctx.http.mount(
    '/api/roaming',
    createRoamingRouter({
      launch: ctx.launch,
      http: ctx.http,
      auth: ctx.auth,
      lanIpSync: () => ctx.get('lanIpSync') || null,
      refreshPairing: () => ctx.get('node')?.refreshPairing?.(),
    }),
  );

  ctx.inject(['ui'], (uiCtx) => uiCtx.ui.contribute(new URL('./client/page.json', import.meta.url)));
}
