// Unified LAN IPv4 discovery shared across LanIpSyncService, desktop-runtime,
// and plugins/roaming. Prefers the OS default-route interface so VPN, Docker,
// or VM virtual NICs never shadow real Wi-Fi/Ethernet addresses.

import { execFile, execFileSync } from 'node:child_process';
import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;

export function isValidIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

export function isUsableLanIpv4(ip) {
  if (!isValidIpv4(ip)) return false;
  if (ip.startsWith('127.') || ip.startsWith('169.254.') || ip.startsWith('0.')) return false;
  const first = Number(ip.split('.')[0]);
  if (first >= 224) return false;
  return true;
}

function isIpv4Entry(entry) {
  return Boolean(entry && !entry.internal && (entry.family === 'IPv4' || entry.family === 4));
}

/**
 * Extracts all unique non-internal, non-link-local IPv4 addresses from an
 * `os.networkInterfaces()` snapshot.
 */
export function listLanIpv4s(interfaces = networkInterfaces()) {
  if (!interfaces || typeof interfaces !== 'object') return [];
  const seen = new Set();
  const out = [];
  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isIpv4Entry(entry)) continue;
      const addr = entry.address;
      if (!isUsableLanIpv4(addr) || seen.has(addr)) continue;
      seen.add(addr);
      out.push(addr);
    }
  }
  return out;
}

/**
 * Synchronous lightweight helper returning the first usable non-internal IPv4
 * address from a networkInterfaces map (kept compatible with unit tests).
 */
export function detectPrimaryLanIpv4(interfaces = networkInterfaces()) {
  const ips = listLanIpv4s(interfaces);
  return ips.length > 0 ? ips[0] : null;
}

/**
 * Zero-packet UDP connect probe: the OS routing table selects the local IPv4
 * address for the default route without transmitting any packet.
 */
export function probeDefaultRouteUdp({ targetIp = '1.1.1.1', targetPort = 53, timeoutMs = 400 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = dgram.createSocket('udp4');
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      resolve(value && isUsableLanIpv4(value) ? value : null);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    socket.once('error', () => finish(null));
    try {
      socket.connect(targetPort, targetIp, () => {
        try {
          const addr = socket.address()?.address || null;
          finish(addr);
        } catch {
          finish(null);
        }
      });
    } catch {
      finish(null);
    }
  });
}

function ipFromInterface(interfaces, ifaceName) {
  if (!interfaces || !ifaceName || !Array.isArray(interfaces[ifaceName])) return null;
  for (const entry of interfaces[ifaceName]) {
    if (isIpv4Entry(entry) && isUsableLanIpv4(entry.address)) {
      return entry.address;
    }
  }
  return null;
}

/**
 * Resolves the primary default-route IPv4 address using OS routing tables
 * (macOS `route -n get default`, Linux `ip route get 1.1.1.1`), falling back
 * to a zero-packet UDP connect probe and finally the first usable interface.
 */
export async function detectDefaultRouteIpv4({
  interfaces = networkInterfaces(),
  platform = process.platform,
  run = execFileAsync,
  udpProbe = probeDefaultRouteUdp,
} = {}) {
  if (platform === 'darwin') {
    try {
      const { stdout } = await run('/sbin/route', ['-n', 'get', 'default'], { timeout: 1500 });
      const match = String(stdout || '').match(/^\s*interface:\s*(\S+)/m);
      if (match) {
        const ip = ipFromInterface(interfaces, match[1]);
        if (ip) return ip;
      }
    } catch { /* fall through */ }
  } else if (platform === 'linux') {
    try {
      const { stdout } = await run('ip', ['route', 'get', '1.1.1.1'], { timeout: 1500 });
      const match = String(stdout || '').match(/\bsrc\s+([0-9.]+)/);
      if (match && isUsableLanIpv4(match[1])) return match[1];
    } catch { /* fall through */ }
  }

  if (typeof udpProbe === 'function') {
    const probed = await udpProbe().catch(() => null);
    if (probed && isUsableLanIpv4(probed)) return probed;
  }

  return detectPrimaryLanIpv4(interfaces);
}

/**
 * Synchronous variant for CLI/runtime helpers that cannot await (e.g., sync
 * inspection paths). Uses macOS `route -n get default` when on Darwin.
 */
export function detectLanNetworkSync({
  interfaces = networkInterfaces(),
  platform = process.platform,
} = {}) {
  const all = listLanIpv4s(interfaces);
  let primaryIp = null;
  if (platform === 'darwin') {
    try {
      const stdout = execFileSync('/sbin/route', ['-n', 'get', 'default'], {
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = stdout.match(/^\s*interface:\s*(\S+)/m);
      if (match) primaryIp = ipFromInterface(interfaces, match[1]);
    } catch { /* fall through */ }
  }
  if (!primaryIp) primaryIp = all[0] || null;
  const allLanIps = primaryIp ? [primaryIp, ...all.filter((ip) => ip !== primaryIp)] : all;
  const signature = `${primaryIp || ''}|${[...allLanIps].sort().join(',')}`;
  return { primaryIp, allLanIps, signature };
}

/**
 * Detects primary default-route IPv4, ordered allLanIps (primary first), and
 * a stable change-detection signature across all usable LAN IPv4 addresses.
 */
export async function detectLanNetwork({
  interfaces = networkInterfaces(),
  platform = process.platform,
  run = execFileAsync,
  udpProbe = probeDefaultRouteUdp,
  probeDefaultRoute = true,
} = {}) {
  const all = listLanIpv4s(interfaces);
  let primaryIp = null;
  if (probeDefaultRoute) {
    primaryIp = await detectDefaultRouteIpv4({ interfaces, platform, run, udpProbe });
  }
  if (!primaryIp) primaryIp = all[0] || null;
  const allLanIps = primaryIp ? [primaryIp, ...all.filter((ip) => ip !== primaryIp)] : all;
  const signature = `${primaryIp || ''}|${[...allLanIps].sort().join(',')}`;
  return { primaryIp, allLanIps, signature };
}
