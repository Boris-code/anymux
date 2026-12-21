import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../lib/paths.js';

const BINARY_EXTENSIONS = new Set([
  '.png', '.webp', '.jpg', '.jpeg', '.gif', '.ico', '.icns',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.pdf', '.zip', '.tgz', '.gz', '.jar', '.apk',
  '.mp4', '.mov', '.webm', '.wav', '.mp3',
]);

const ALLOWED_DUCKDNS_SUBDOMAINS = new Set([
  'www',
  'example',
  'mybox',
  'box',
  'your-name',
  'my-workbench',
  'your-domain',
]);

const ALLOWED_GITHUB_IO_HOSTS = new Set([
  'example',
  'you',
  'me',
  'user',
]);

const ALLOWED_THIRD_PARTY_GITHUB_IO_REPOS = new Set([
  'migueldeicaza.github.io/swiftterm',
]);

const LEAKED_INTERNAL_IPS = [
  ['29', '29', '29', '29'].join('.'),
  ['30', '166', '3', '252'].join('.'),
  ['30', '43', '181', '196'].join('.'),
  ['192', '168', '50', '134'].join('.'),
];

const PRIVATE_KEY_RE = new RegExp(['-----BEGIN ', '[A-Z0-9 ]*PRIVATE ', 'KEY-----'].join(''));

function listTrackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return out.split('\0').filter(Boolean);
}

function isVendorPath(relPath) {
  return relPath.startsWith('vendor/') || /^plugins\/[^/]+\/vendor\//.test(relPath);
}

function listTrackedTextFiles() {
  return listTrackedFiles().filter((relPath) => {
    if (isVendorPath(relPath)) return false;
    return !BINARY_EXTENSIONS.has(extname(relPath).toLowerCase());
  });
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

describe('repository privacy hygiene', () => {
  it('never tracks sensitive runtime configs, keys, or certificates', () => {
    const tracked = listTrackedFiles();
    const forbiddenPathMatchers = [
      /(?:^|\/)(?:client\/js|public\/js|assets)\/relay-config\.js$/i,
      /(?:^|\/)(?:duckdns\.env|roaming\.json|relay\.json|totp\.json|tokens(?:\.[a-f0-9]+)?\.json|panel_ca\.crt)$/i,
      /(?:^|\/)relay-site\//i,
      /\.(?:crt|key|pem|p12|pfx|jks|keystore)$/i,
    ];
    const violations = tracked.filter((relPath) =>
      !isVendorPath(relPath) && forbiddenPathMatchers.some((re) => re.test(relPath)));
    expect(violations).toEqual([]);
  });

  it('contains no private DuckDNS domains in tracked files', () => {
    const duckdnsRe = /\b([a-z0-9-]+)\.duckdns\.org\b/gi;
    const violations = [];
    for (const relPath of listTrackedTextFiles()) {
      const content = readFileSync(join(REPO_ROOT, relPath), 'utf8');
      for (const match of content.matchAll(duckdnsRe)) {
        const sub = match[1].toLowerCase();
        if (!ALLOWED_DUCKDNS_SUBDOMAINS.has(sub)) {
          violations.push(`${relPath}:${lineNumberAt(content, match.index)} -> ${match[0]}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('contains no personal GitHub Pages URLs in tracked files', () => {
    const githubIoRe = /\b([a-z0-9-]+)\.github\.io(?:\/([a-z0-9._-]+))?/gi;
    const violations = [];
    for (const relPath of listTrackedTextFiles()) {
      const content = readFileSync(join(REPO_ROOT, relPath), 'utf8');
      for (const match of content.matchAll(githubIoRe)) {
        const user = match[1].toLowerCase();
        if (ALLOWED_GITHUB_IO_HOSTS.has(user)) continue;
        const repoKey = match[2] ? `${user}.github.io/${match[2].toLowerCase()}` : '';
        if (repoKey && ALLOWED_THIRD_PARTY_GITHUB_IO_REPOS.has(repoKey)) continue;
        violations.push(`${relPath}:${lineNumberAt(content, match.index)} -> ${match[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('contains no PEM private keys or leaked personal internal IPs in tracked files', () => {
    const leakedIpMatchers = LEAKED_INTERNAL_IPS.map((ip) => ({
      ip,
      re: new RegExp(`(?<![0-9.])${ip.replace(/\./g, '\\.')}(?![0-9.])`),
    }));
    const violations = [];
    for (const relPath of listTrackedTextFiles()) {
      const content = readFileSync(join(REPO_ROOT, relPath), 'utf8');
      const keyMatch = PRIVATE_KEY_RE.exec(content);
      if (keyMatch) {
        violations.push(`${relPath}:${lineNumberAt(content, keyMatch.index)} -> private key header`);
      }
      for (const { ip, re } of leakedIpMatchers) {
        const ipMatch = re.exec(content);
        if (ipMatch) {
          violations.push(`${relPath}:${lineNumberAt(content, ipMatch.index)} -> ${ip}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('hardens .gitignore against local certificates, keys, and roaming configs', () => {
    const lines = new Set(
      readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#')),
    );
    const required = [
      '*.pem',
      '*.key',
      '*.crt',
      '*.p12',
      '*.pfx',
      '**/relay-config.js',
      'relay-site/',
      'duckdns.env',
      'roaming.json',
      'relay.json',
      'tokens*.json',
      'totp.json',
      '/android/app/src/main/res/raw/panel_ca.crt',
      '/android/app/src/main/assets/relay-config.*',
    ];
    for (const pattern of required) {
      expect(lines.has(pattern), `missing .gitignore rule: ${pattern}`).toBe(true);
    }
  });

  it('build and setup scripts never write relay-config.js or ca.crt into the repository source tree', () => {
    const setupRelay = readFileSync(join(REPO_ROOT, 'scripts/setup-relay.sh'), 'utf8');
    const buildAndroid = readFileSync(join(REPO_ROOT, 'scripts/build-android-app.sh'), 'utf8');
    const desktopRuntime = readFileSync(join(REPO_ROOT, 'scripts/desktop-runtime.mjs'), 'utf8');
    const androidGradle = readFileSync(join(REPO_ROOT, 'android/app/build.gradle'), 'utf8');

    for (const [relPath, source] of [
      ['scripts/setup-relay.sh', setupRelay],
      ['scripts/build-android-app.sh', buildAndroid],
      ['scripts/desktop-runtime.mjs', desktopRuntime],
    ]) {
      expect(source, `${relPath} must not reference repo relay-config.js`).not.toMatch(
        /(?:plugins\/ui\/client|public)\/js\/relay-config\.js|relay-config\.js/,
      );
      expect(source, `${relPath} must not write into android/app/src`).not.toMatch(
        /android\/app\/src\/main\/(?:res|assets)/,
      );
    }

    expect(setupRelay).toContain('ROAMING_JSON="${ROAMING_CONFIG:-$CONFIG_DIR/roaming.json}"');
    expect(setupRelay).toContain('SITE_DIR="${RELAY_SITE_DIR:-$CONFIG_DIR/relay-site}"');
    expect(setupRelay).not.toMatch(/\b(?:cp|install|tee|cat)\b[^\n]*\$PROJECT_DIR[^\n]*(?:relay-config\.js|ca\.crt)/);

    expect(buildAndroid).not.toMatch(/\b(?:cp|install|tee|cat)\b[^\n]*(?:panel_ca\.crt|ca\.crt|relay-config)/);
    expect(desktopRuntime).toContain("relaySite: join(this.root, 'relay-site')");
    expect(desktopRuntime).not.toMatch(
      /(?:writeFile|copyFile)\s*\([^\n]*(?:plugins|public|android\/app\/src)[^\n]*(?:relay-config\.js|ca\.crt)/,
    );

    expect(androidGradle).not.toMatch(/src\/main\/(?:res|assets)/);
    expect(androidGradle).toContain("layout.buildDirectory.dir('generated/panelTrust/res')");
    expect(androidGradle).toContain("layout.buildDirectory.dir('generated/relayAssets/assets')");
    expect(androidGradle).toContain("'--builtin'");
  });
});
