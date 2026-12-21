#!/usr/bin/env node
// Unified builder for the Anymux relay jump page (Web static sites & Android
// built-in offline bootstrap). Single source of truth for lightweight themes,
// config serialization, CSP-safe templates, and CA certificate fingerprints.

import { createHash, X509Certificate } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { ROOT } from './paths.js';

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DECIMAL_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const HEX6_RE = /^#[0-9a-f]{6}$/i;
const CONTROL_OR_QUOTE_RE = /[\u0000-\u001f\u007f"'\\<>`\s]/;

function hash8(content) {
  return createHash('sha256').update(content).digest('hex').slice(0, 8);
}

function parseStrictIpv4Octets(ip) {
  if (typeof ip !== 'string') return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const part of parts) {
    if (!DECIMAL_OCTET_RE.test(part)) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    out.push(num);
  }
  return out;
}

const FORBIDDEN_IPV4_RANGES = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 loopback
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 link-local
  [0xe0000000, 0xffffffff], // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
];

function octetsToUint32(o) {
  return (((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0);
}

function uint32ToIpv4(num) {
  const n = num >>> 0;
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

function prefixToMask(prefix) {
  return prefix === 32 ? 0xffffffff : ((0xffffffff << (32 - prefix)) >>> 0);
}

function isForbiddenIpv4Octets(o) {
  if (o[0] === 0) return true;
  if (o[0] === 127) return true;
  if (o[0] === 169 && o[1] === 254) return true;
  if (o[0] >= 224) return true;
  return false;
}

function isDefaultPrivateOctets(o) {
  if (o[0] === 10) return true; // 10.0.0.0/8
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true; // 172.16.0.0/12
  if (o[0] === 192 && o[1] === 168) return true; // 192.168.0.0/16
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true; // 100.64.0.0/10 Tailscale / CGNAT
  return false;
}

function overlapsForbiddenRange(start, end) {
  for (const [fStart, fEnd] of FORBIDDEN_IPV4_RANGES) {
    if (start <= fEnd && end >= fStart) return true;
  }
  return false;
}

function parseCidrInfo(raw) {
  const value = String(raw || '').trim();
  const slash = value.indexOf('/');
  if (slash <= 0 || value.indexOf('/', slash + 1) !== -1) {
    throw new Error(`Invalid CIDR: ${value}`);
  }
  const ipPart = value.slice(0, slash);
  const prefixPart = value.slice(slash + 1);
  const octets = parseStrictIpv4Octets(ipPart);
  if (!octets) {
    throw new Error(`Invalid CIDR IPv4 address: ${value}`);
  }
  if (!/^(?:[89]|[12]\d|3[0-2])$/.test(prefixPart)) {
    throw new Error(`Invalid CIDR prefix (must be 8..32): ${value}`);
  }
  const prefix = Number(prefixPart);
  const mask = prefixToMask(prefix);
  const start = (octetsToUint32(octets) & mask) >>> 0;
  const end = (start | ((~mask) >>> 0)) >>> 0;
  if (overlapsForbiddenRange(start, end)) {
    throw new Error(`Disallowed CIDR range (overlaps reserved/local range): ${value}`);
  }
  return {
    cidr: `${uint32ToIpv4(start)}/${prefix}`,
    start,
    end,
    mask,
    prefix,
  };
}

export function validateCidr(raw) {
  return parseCidrInfo(raw).cidr;
}

export function isDefaultPrivateIpv4(ip) {
  const octets = parseStrictIpv4Octets(ip);
  if (!octets || isForbiddenIpv4Octets(octets)) return false;
  return isDefaultPrivateOctets(octets);
}

export function isAllowedPanelIp(ip, allowCidrs = []) {
  const octets = parseStrictIpv4Octets(ip);
  if (!octets || isForbiddenIpv4Octets(octets)) return false;
  if (isDefaultPrivateOctets(octets)) return true;
  const rawList = Array.isArray(allowCidrs)
    ? allowCidrs
    : (typeof allowCidrs === 'string' ? allowCidrs.split(',') : []);
  if (rawList.length === 0) return false;
  const ipNum = octetsToUint32(octets);
  for (const item of rawList) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    try {
      const info = parseCidrInfo(trimmed);
      if (((ipNum & info.mask) >>> 0) === info.start) return true;
    } catch {
      // Ignore invalid CIDR entries when evaluating predicate
    }
  }
  return false;
}

export function suggestAllowCidrsForIp(ip) {
  const octets = parseStrictIpv4Octets(ip);
  if (!octets || isForbiddenIpv4Octets(octets) || isDefaultPrivateOctets(octets)) {
    return [];
  }
  const [a, b] = octets;
  const candidates = [`${a}.${b}.0.0/16`, `${a}.0.0.0/8`];
  const valid = [];
  for (const cidr of candidates) {
    try {
      valid.push(validateCidr(cidr));
    } catch {
      // Skip candidate if widening overlaps a forbidden range (e.g. 169.0.0.0/8)
    }
  }
  return valid;
}

/**
 * Validates and normalizes relay build inputs.
 * Rejects control/injection characters, invalid ports, invalid CIDRs, and
 * non-HTTPS pages URLs. Accepts any valid HTTPS hostname for `pagesUrl`.
 */
export function validateRelayInputs({
  fqdn = '',
  domain = '',
  port = 7681,
  pagesUrl = '',
  allowCidrs = [],
  builtin = false,
} = {}) {
  const isBuiltin = Boolean(builtin);

  let parsedPort;
  if (port === undefined || port === null || port === '') {
    parsedPort = 7681;
  } else {
    const portStr = String(port).trim();
    if (!/^\d{1,5}$/.test(portStr)) {
      throw new Error(`Invalid panel port: ${port}`);
    }
    parsedPort = Number(portStr);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error(`Panel port out of range (1..65535): ${port}`);
    }
  }

  const rawHost = String(fqdn || domain || '').trim();
  let normalizedFqdn = '';
  if (rawHost) {
    if (CONTROL_OR_QUOTE_RE.test(rawHost) || rawHost.includes('://') || rawHost.includes('/') || rawHost.includes('__')) {
      throw new Error(`Invalid relay hostname/domain: ${rawHost}`);
    }
    const lower = rawHost.toLowerCase();
    if (!lower.includes('.')) {
      if (!DNS_LABEL_RE.test(lower)) {
        throw new Error(`Invalid DuckDNS subdomain: ${rawHost}`);
      }
      normalizedFqdn = `${lower}.duckdns.org`;
    } else {
      if (lower.length > 253 || !DNS_FQDN_RE.test(lower)) {
        throw new Error(`Invalid FQDN: ${rawHost}`);
      }
      normalizedFqdn = lower;
    }
  } else if (!isBuiltin) {
    throw new Error('Either fqdn or domain is required when builtin is false');
  }

  let normalizedPagesUrl = '';
  const rawPages = String(pagesUrl || '').trim();
  if (rawPages) {
    if (CONTROL_OR_QUOTE_RE.test(rawPages)) {
      throw new Error(`Invalid pagesUrl: ${rawPages}`);
    }
    let parsed;
    try {
      parsed = new URL(rawPages);
    } catch {
      throw new Error(`Invalid pagesUrl: ${rawPages}`);
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(`pagesUrl must use https://: ${rawPages}`);
    }
    if (parsed.username || parsed.password) {
      throw new Error('pagesUrl must not contain credentials');
    }
    if (parsed.search || parsed.hash) {
      throw new Error('pagesUrl must not contain query or fragment');
    }
    if (!parsed.hostname) {
      throw new Error('pagesUrl must have a hostname');
    }
    if (!parsed.pathname.endsWith('/') && !/\.html?$/i.test(parsed.pathname)) {
      parsed.pathname += '/';
    }
    normalizedPagesUrl = parsed.href;
  }

  const rawCidrList = Array.isArray(allowCidrs)
    ? allowCidrs
    : String(allowCidrs || '').split(',');
  const normalizedCidrs = [];
  const seenCidrs = new Set();
  for (const item of rawCidrList) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    const valid = validateCidr(trimmed);
    if (!seenCidrs.has(valid)) {
      seenCidrs.add(valid);
      normalizedCidrs.push(valid);
    }
  }

  return {
    fqdn: normalizedFqdn,
    port: parsedPort,
    pagesUrl: normalizedPagesUrl,
    allowCidrs: normalizedCidrs,
    builtin: isBuiltin,
  };
}

/**
 * Computes an uppercase colon-separated SHA-256 fingerprint for a PEM
 * certificate string or filesystem path. Returns '' if absent.
 */
export function computeCertSha256(certPathOrPem) {
  if (!certPathOrPem || typeof certPathOrPem !== 'string') return '';
  let pem = '';
  if (certPathOrPem.includes('-----BEGIN CERTIFICATE-----')) {
    pem = certPathOrPem;
  } else {
    if (!existsSync(certPathOrPem)) return '';
    pem = readFileSync(certPathOrPem, 'utf8');
  }
  const cert = new X509Certificate(pem);
  return String(cert.fingerprint256 || '').toUpperCase();
}

function loadThemeRegistry(themeSourcePath) {
  const source = readFileSync(themeSourcePath, 'utf8');

  const darkMatch = source.match(/var\s+DEFAULT_THEME\s*=\s*'([a-z0-9-]+)'\s*;/);
  const lightMatch = source.match(/var\s+DEFAULT_LIGHT_THEME\s*=\s*'([a-z0-9-]+)'\s*;/);
  const aliasMatch = source.match(/var\s+THEME_ALIASES\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (!darkMatch || !lightMatch || !aliasMatch) {
    throw new Error(`Could not extract theme metadata from ${themeSourcePath}`);
  }
  const defaultDark = darkMatch[1];
  const defaultLight = lightMatch[1];
  const aliases = vm.runInNewContext(`(${aliasMatch[1]})`, Object.create(null));

  const styleMap = new Map();
  const rootEl = {
    style: {
      setProperty(k, v) { styleMap.set(k, v); },
      colorScheme: '',
    },
    dataset: {},
    setAttribute(k, v) {
      if (k === 'data-theme') this.dataset.theme = v;
      if (k === 'data-color-scheme') this.dataset.colorScheme = v;
    },
    toggleAttribute() {},
  };
  const doc = {
    documentElement: rootEl,
    body: null,
    getElementById: () => null,
    addEventListener: () => {},
    dispatchEvent: () => {},
  };
  const storage = new Map();
  const sandbox = {
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: (k) => { storage.delete(k); },
    },
    navigator: { userAgent: '' },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {},
    CustomEvent: function CustomEvent(type, init) {
      this.type = type;
      this.detail = init && init.detail;
    },
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(`${source}\nthis.__EXTRACTED_THEME = Theme;`, ctx);
  const Theme = sandbox.__EXTRACTED_THEME;
  if (!Theme || typeof Theme.getThemeList !== 'function') {
    throw new Error(`Failed to evaluate Theme from ${themeSourcePath}`);
  }

  const tokenOrder = [
    '--workspace-bg',
    '--workspace-panel',
    '--workspace-text',
    '--workspace-muted',
    '--workspace-accent',
    '--workspace-on-accent',
    '--workspace-line',
    '--workspace-line-strong',
    '--accent-red',
  ];

  const palette = {};
  for (const item of Theme.getThemeList()) {
    let packed = '';
    for (const key of tokenOrder) {
      const hex = item.colors && item.colors[key];
      if (!HEX6_RE.test(hex || '')) {
        throw new Error(`Theme ${item.id} is missing valid 6-digit hex for ${key}: ${hex}`);
      }
      packed += hex.slice(1).toLowerCase();
    }
    palette[item.id] = [item.name, item.colorScheme === 'light' ? 1 : 0, packed];
  }

  return { defaultDark, defaultLight, aliases, palette };
}

/**
 * Extracts a lightweight (<2.5 KB) standalone relay theme script directly from
 * `plugins/ui/client/js/theme.js`, preserving WCAG-compiled colors for all 12
 * built-in themes and applying the initial theme in one synchronous pass.
 */
export function extractRelayThemeScript({
  themeSourcePath = join(ROOT, 'plugins/ui/client/js/theme.js'),
} = {}) {
  const { defaultDark, defaultLight, aliases, palette } = loadThemeRegistry(themeSourcePath);
  const ids = Object.keys(palette);
  const idIndex = new Map(ids.map((id, idx) => [id, idx]));
  const darkIdx = idIndex.get(defaultDark) ?? 0;
  const lightIdx = idIndex.get(defaultLight) ?? 0;
  let lightMask = 0;
  const colorChunks = [];
  const names = [];
  ids.forEach((id, idx) => {
    const [name, light, hex] = palette[id];
    if (light) lightMask |= (1 << idx);
    colorChunks.push(Buffer.from(hex, 'hex'));
    names.push(name);
  });
  const allB64 = Buffer.concat(colorChunks).toString('base64');
  const aliasGroups = new Map();
  for (const [from, to] of Object.entries(aliases)) {
    const target = idIndex.has(to) ? String(idIndex.get(to)) : to;
    if (!aliasGroups.has(target)) aliasGroups.set(target, []);
    aliasGroups.get(target).push(from);
  }
  const packedAliases = [...aliasGroups.entries()]
    .map(([target, list]) => `${target}:${list.join(',')}`)
    .join(';');

  return `((w,d)=>{`
    + `const K="bg,panel,text,muted,accent,on-accent,line,line-strong,red".split(","),`
    + `I=${JSON.stringify(ids.join(','))}.split(","),N=${JSON.stringify(names.join(','))}.split(","),`
    + `B=atob(${JSON.stringify(allB64)}),A=Object.create(null),V="anymux_appearance_v4",T="panel_relay_theme",E=d.documentElement,st=E.style;`
    + `${JSON.stringify(packedAliases)}.split(";").map(g=>{let[t,l]=g.split(":");l&&l.split(",").map(f=>A[f]=I[+t]||t)});`
    + `let DD=I[${darkIdx}],DL=I[${lightIdx}],C=DD,`
    + `Y=(f,x)=>{try{return f()}catch{return x}},`
    + `m=q=>Y(()=>w.matchMedia(q).matches,!1),`
    + `mb=()=>m("(max-width: 767px)")||m("(pointer: coarse) and (max-height: 560px) and (max-width: 1023px)"),`
    + `pf=()=>mb()?"mobile":"web",`
    + `R=i=>I.includes(i=A[i]||i)?i:DD,`
    + `g=k=>Y(()=>w.localStorage.getItem(k)||"",""),`
    + `J=k=>Y(()=>JSON.parse(g(k))),`
    + `sc=j=>(${lightMask}>>j&1)?"light":"dark",`
    + `wk=u=>u<8?"--workspace-"+K[u]:"--accent-red",`
    + `b=q=>B.charCodeAt(q),`
    + `F=j=>K.map((_,i)=>{let q=j*27+i*3;return"#"+(1<<24|b(q)<<16|b(q+1)<<8|b(q+2)).toString(16).slice(1)}),`
    + `apply=(i,o)=>{let r=R(i),j=I.indexOf(r),c=F(j),z=sc(j),ps=o?.persist===!0,mt=d.querySelector("meta[name=theme-color]");C=r;`
    + `K.map((k,u)=>{st.setProperty(wk(u),c[u]);st.setProperty("--relay-"+k,c[u])});`
    + `E.dataset.theme=r;E.dataset.colorScheme=z;st.colorScheme=z;mt&&(mt.content=c[0]);`
    + `ps&&Y(()=>{let S=w.localStorage,n=Date.now(),f=pf(),s=J(V)||{version:4};S.setItem(T,r);g("tmux_theme")&&S.setItem("tmux_theme",r);`
    + `(s.themes||={})[f]={...s.themes[f],mode:"manual",themeId:r,updatedAt:n};s.updatedAt=n;S.setItem(V,JSON.stringify(s))});`
    + `Y(()=>d.dispatchEvent(new CustomEvent("tmux-theme-change",{detail:{themeId:r,persist:ps}})));return r};`
    + `let t=J(V)?.themes,sl=t&&(t[pf()]||t.web),v=sl&&(sl.mode=="system"?m("(prefers-color-scheme: light)")?sl.lightThemeId:sl.darkThemeId:sl.themeId),`
    + `s=Y(()=>new URLSearchParams(w.location.search).get("theme"))||g("tmux_theme")||g(T)||v;`
    + `apply(s?R(s):mb()?DL:DD);`
    + `w.Theme={apply,getCurrent:()=>C,getName:i=>N[I.indexOf(R(i||C))],`
    + `getThemeList:()=>I.map((id,j)=>({id,name:N[j],colorScheme:sc(j),colors:Object.fromEntries(F(j).map((c,u)=>[wk(u),c]))})),`
    + `THEME_ALIASES:A,DEFAULT_DARK:DD,DEFAULT_LIGHT:DL}})(window,document);\n`;
}

/**
 * Renders a complete relay site (Web static deployment or Android built-in
 * offline assets) into `outDir`.
 */
export function renderRelaySite({
  outDir,
  fqdn = '',
  domain = '',
  port = 7681,
  caCertPath = '',
  builtin = false,
  allowCidrs = [],
  projectDir = ROOT,
} = {}) {
  if (!outDir || typeof outDir !== 'string') {
    throw new Error('outDir is required');
  }
  const validated = validateRelayInputs({ fqdn, domain, port, allowCidrs, builtin });
  const targetDir = resolve(outDir);
  mkdirSync(targetDir, { recursive: true });

  const templateHtml = readFileSync(join(projectDir, 'relay/index.template.html'), 'utf8');
  const relayJs = readFileSync(join(projectDir, 'relay/relay.js'), 'utf8');
  const themeJs = extractRelayThemeScript({
    themeSourcePath: join(projectDir, 'plugins/ui/client/js/theme.js'),
  });

  const hasCa = Boolean(!validated.builtin && caCertPath && existsSync(caCertPath));
  const caFingerprint = hasCa ? computeCertSha256(caCertPath) : '';

  const config = validated.builtin
    ? { builtin: true, name: '', port: validated.port, allowCidrs: validated.allowCidrs }
    : {
        builtin: false,
        name: validated.fqdn,
        port: validated.port,
        allowCidrs: validated.allowCidrs,
        caFingerprint,
      };

  const relayConfigJs = validated.builtin
    ? `window.PANEL_RELAY_CONFIG = window.PANEL_RELAY_CONFIG || ${JSON.stringify(config)};\n`
    : `window.PANEL_RELAY_CONFIG = ${JSON.stringify(config)};\n`;

  writeFileSync(join(targetDir, 'theme.js'), themeJs, 'utf8');
  writeFileSync(join(targetDir, 'relay.js'), relayJs, 'utf8');
  writeFileSync(join(targetDir, 'relay-config.js'), relayConfigJs, 'utf8');

  const themeSrc = validated.builtin ? 'theme.js' : `theme.js?h=${hash8(themeJs)}`;
  const configSrc = validated.builtin ? 'relay-config.js' : `relay-config.js?h=${hash8(relayConfigJs)}`;
  const relaySrc = validated.builtin ? 'relay.js' : `relay.js?h=${hash8(relayJs)}`;

  const renderPage = ({ preview }) => templateHtml
    .replace('<!--RELAY_HTML_ATTRS-->', preview ? ' data-relay-preview="1" data-revealed="1"' : '')
    .replace('<!--RELAY_HEAD_SCRIPTS-->', `<script src="${themeSrc}"></script>`)
    .replace('<!--RELAY_DEFAULT_STATUS-->', preview ? '外观预览，不会发起连接' : '正在定位工作台…')
    .replace(
      '<!--RELAY_BODY_SCRIPTS-->',
      preview ? '' : `<script src="${configSrc}"></script>\n  <script src="${relaySrc}"></script>`,
    );

  const indexHtml = renderPage({ preview: false });
  writeFileSync(join(targetDir, 'index.html'), indexHtml, 'utf8');
  const files = ['index.html', 'relay-config.js', 'relay.js', 'theme.js'];

  if (!validated.builtin) {
    const previewHtml = renderPage({ preview: true });
    writeFileSync(join(targetDir, 'preview.html'), previewHtml, 'utf8');

    const themesTemplate = readFileSync(join(projectDir, 'relay/themes.html'), 'utf8');
    const themesHtml = themesTemplate
      .replace('<!--RELAY_THEME_SCRIPT-->', `<script src="${themeSrc}"></script>`)
      .replace('<!--RELAY_MAIN_SCRIPT-->', `<script src="${relaySrc}"></script>`);
    writeFileSync(join(targetDir, 'themes.html'), themesHtml, 'utf8');

    copyFileSync(join(projectDir, 'relay/robots.txt'), join(targetDir, 'robots.txt'));
    files.push('preview.html', 'robots.txt', 'themes.html');

    if (hasCa) {
      copyFileSync(caCertPath, join(targetDir, 'ca.crt'));
      files.push('ca.crt');
    }
  }

  files.sort();
  return { outDir: targetDir, files, caFingerprint, config };
}

function parseCliArgs(argv) {
  const opts = { allowCidrs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--out') opts.outDir = next();
    else if (arg === '--builtin') opts.builtin = true;
    else if (arg === '--fqdn') opts.fqdn = next();
    else if (arg === '--domain') opts.domain = next();
    else if (arg === '--port') opts.port = next();
    else if (arg === '--ca') opts.caCertPath = next();
    else if (arg === '--allow-cidr') opts.allowCidrs.push(next());
    else if (arg === '--pages-url') opts.pagesUrl = next();
    else if (arg === '--project-dir') opts.projectDir = next();
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        'Usage: node lib/relay-builder.js --out <dir> [--builtin] [--fqdn <fqdn> | --domain <sub-or-fqdn>] [--port <port>] [--ca <path>] [--allow-cidr <cidr>] [--pages-url <https://...>]',
      );
      process.exit(0);
    }
    if (opts.pagesUrl) {
      validateRelayInputs({
        fqdn: opts.fqdn,
        domain: opts.domain,
        port: opts.port,
        pagesUrl: opts.pagesUrl,
        allowCidrs: opts.allowCidrs,
        builtin: opts.builtin,
      });
    }
    const result = renderRelaySite(opts);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    process.stderr.write(`relay-builder: ${err?.message || err}\n`);
    process.exit(1);
  }
}
