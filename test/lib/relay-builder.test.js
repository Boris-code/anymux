import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { repoPath } from '../../lib/paths.js';
import {
  computeCertSha256,
  extractRelayThemeScript,
  isAllowedPanelIp,
  isDefaultPrivateIpv4,
  renderRelaySite,
  suggestAllowCidrsForIp,
  validateCidr,
  validateRelayInputs,
} from '../../lib/relay-builder.js';
import { readRoamingConfig, writeRoamingConfig } from '../../lib/roaming-config.js';

const fullThemeSource = readFileSync(repoPath('plugins/ui/client/js/theme.js'), 'utf8');
const tempDirs = [];

function makeTempDir(prefix = 'anymux-relay-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateTestCert(dir) {
  const keyPath = join(dir, 'ca.key');
  const certPath = join(dir, 'ca.crt');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=anymux-test-ca',
    '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'pipe' });
  return certPath;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('lib/relay-builder', () => {
  it('extracts a <3 KB theme script with exact WCAG token parity across all 12 themes', () => {
    const lightScript = extractRelayThemeScript();
    const byteSize = Buffer.byteLength(lightScript, 'utf8');
    expect(byteSize).toBeLessThan(3072);
    expect(byteSize).toBeLessThan(Buffer.byteLength(fullThemeSource, 'utf8') / 20);

    const fullWin = new JSDOM('<!doctype html><html><head><meta name="theme-color" content="#000000"></head><body></body></html>', {
      url: 'https://relay.example/',
      runScripts: 'outside-only',
    }).window;
    const lightWin = new JSDOM('<!doctype html><html><head><meta name="theme-color" content="#000000"></head><body></body></html>', {
      url: 'https://relay.example/',
      runScripts: 'outside-only',
    }).window;

    try {
      fullWin.eval(fullThemeSource);
      lightWin.eval(lightScript);

      const fullThemes = fullWin.Theme.getThemeList();
      const lightThemes = lightWin.Theme.getThemeList();
      expect(lightThemes.length).toBe(12);
      expect(lightThemes.map((t) => t.id)).toEqual(fullThemes.map((t) => t.id));
      expect(lightWin.Theme.DEFAULT_DARK).toBe('aurora-starlight');
      expect(lightWin.Theme.DEFAULT_LIGHT).toBe('misty-ink');
      expect(lightWin.Theme.THEME_ALIASES.oyster).toBe('misty-ink');
      expect(lightWin.Theme.THEME_ALIASES['catppuccin-mocha']).toBe('matterhorn-night');

      const keys = [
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
      for (let i = 0; i < fullThemes.length; i++) {
        expect(lightThemes[i].name).toBe(fullThemes[i].name);
        expect(lightThemes[i].colorScheme).toBe(fullThemes[i].colorScheme);
        for (const k of keys) {
          expect(lightThemes[i].colors[k]).toBe(fullThemes[i].colors[k]);
        }
        lightWin.Theme.apply(lightThemes[i].id, { persist: false });
        expect(lightWin.document.documentElement.dataset.theme).toBe(lightThemes[i].id);
        expect(lightWin.document.documentElement.style.colorScheme).toBe(lightThemes[i].colorScheme);
        expect(lightWin.document.querySelector('meta[name="theme-color"]').content)
          .toBe(lightThemes[i].colors['--workspace-bg']);
        expect(lightWin.document.documentElement.style.getPropertyValue('--relay-accent'))
          .toBe(lightThemes[i].colors['--workspace-accent']);
      }
      // persist: false must not have written localStorage
      expect(lightWin.localStorage.getItem('panel_relay_theme')).toBeNull();
      expect(lightWin.localStorage.getItem('anymux_appearance_v4')).toBeNull();
    } finally {
      fullWin.close();
      lightWin.close();
    }
  });

  it('respects exact theme priority, mobile media query, and explicit persistence', () => {
    const lightScript = extractRelayThemeScript();

    // Touch desktop (coarse pointer without compact viewport) stays dark aurora-starlight
    const touchLaptop = new JSDOM('<!doctype html><html><head><meta name="theme-color" content="#07191d"></head><body></body></html>', {
      url: 'https://relay.example/',
      runScripts: 'outside-only',
    }).window;
    touchLaptop.matchMedia = (q) => ({ matches: q === '(pointer: coarse)' });
    touchLaptop.eval(lightScript);
    expect(touchLaptop.Theme.getCurrent()).toBe('aurora-starlight');
    touchLaptop.close();

    // Compact mobile viewport defaults to misty-ink and updates theme-color synchronously
    const mobile = new JSDOM('<!doctype html><html><head><meta name="theme-color" content="#07191d"></head><body></body></html>', {
      url: 'https://relay.example/',
      runScripts: 'outside-only',
    }).window;
    mobile.matchMedia = (q) => ({ matches: q.includes('max-width: 767px') });
    mobile.eval(lightScript);
    expect(mobile.Theme.getCurrent()).toBe('misty-ink');
    expect(mobile.document.querySelector('meta[name="theme-color"]').content).toBe('#f1f3f6');
    mobile.close();

    // Initial ?theme= does NOT overwrite stored preference; persist:true writes both keys
    const explicit = new JSDOM('<!doctype html><html><head><meta name="theme-color" content="#07191d"></head><body></body></html>', {
      url: 'https://relay.example/?theme=amber-pine',
      runScripts: 'outside-only',
    }).window;
    explicit.localStorage.setItem('panel_relay_theme', 'geminid-pier');
    explicit.eval(lightScript);
    expect(explicit.Theme.getCurrent()).toBe('amber-pine');
    expect(explicit.localStorage.getItem('panel_relay_theme')).toBe('geminid-pier');

    explicit.Theme.apply('frost-peak', { persist: true });
    expect(explicit.localStorage.getItem('panel_relay_theme')).toBe('frost-peak');
    const v4 = JSON.parse(explicit.localStorage.getItem('anymux_appearance_v4'));
    expect(v4.themes.web.themeId).toBe('frost-peak');
    explicit.close();

    // Reads anymux_appearance_v4 when tmux_theme and panel_relay_theme are absent
    const fromV4 = new JSDOM('<!doctype html><html><head><meta name="theme-color" content="#07191d"></head><body></body></html>', {
      url: 'https://relay.example/',
      runScripts: 'outside-only',
    }).window;
    fromV4.localStorage.setItem('anymux_appearance_v4', JSON.stringify({
      version: 4,
      themes: { web: { mode: 'manual', themeId: 'fuji-clouds' } },
    }));
    fromV4.eval(lightScript);
    expect(fromV4.Theme.getCurrent()).toBe('fuji-clouds');
    fromV4.close();
  });

  it('validates relay inputs strictly while allowing arbitrary custom HTTPS pagesUrl', () => {
    expect(validateRelayInputs({
      domain: 'mybox',
      port: '7681',
      pagesUrl: 'https://relay.custom-domain.example/anymux',
      allowCidrs: ['10.20.0.0/16', '10.20.0.0/16'],
    })).toEqual({
      fqdn: 'mybox.duckdns.org',
      port: 7681,
      pagesUrl: 'https://relay.custom-domain.example/anymux/',
      allowCidrs: ['10.20.0.0/16'],
      builtin: false,
    });

    expect(validateRelayInputs({ builtin: true, port: 8443 })).toEqual({
      fqdn: '',
      port: 8443,
      pagesUrl: '',
      allowCidrs: [],
      builtin: true,
    });

    expect(() => validateRelayInputs({ domain: "box';alert(1)//" })).toThrow();
    expect(() => validateRelayInputs({ fqdn: '__DUCKDNS_FQDN__' })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', port: '7681;id' })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', port: 0 })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', port: 70000 })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', pagesUrl: 'http://relay.example/' })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', pagesUrl: 'https://u:p@relay.example/' })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', pagesUrl: 'https://relay.example/?x=1' })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', pagesUrl: 'https://relay.example/#h' })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['0.0.0.0/0'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['010.0.0.0/8'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['999.1.1.1/24'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['198.51.100.0/7'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['198.51.100.0/33'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['198.51.100.0/08'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['0.0.0.0/8'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['127.0.0.0/8'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['127.0.0.1/32'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['169.254.0.0/16'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['169.0.0.0/8'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['224.0.0.0/8'] })).toThrow();
    expect(() => validateRelayInputs({ domain: 'mybox', allowCidrs: ['240.0.0.0/8'] })).toThrow();
  });

  it('canonicalizes CIDRs and evaluates isDefaultPrivateIpv4, isAllowedPanelIp, and suggestAllowCidrsForIp accurately', () => {
    expect(validateCidr('198.51.100.42/24')).toBe('198.51.100.0/24');
    expect(validateCidr('203.0.113.5/8')).toBe('203.0.0.0/8');
    expect(validateCidr('198.51.100.20/32')).toBe('198.51.100.20/32');
    expect(() => validateCidr('203.0.0.0/7')).toThrow();
    expect(() => validateCidr('127.0.0.0/8')).toThrow();
    expect(() => validateCidr('169.0.0.0/8')).toThrow();
    expect(() => validateCidr('224.0.0.0/4')).toThrow();

    expect(isDefaultPrivateIpv4('10.1.2.3')).toBe(true);
    expect(isDefaultPrivateIpv4('172.16.0.1')).toBe(true);
    expect(isDefaultPrivateIpv4('172.31.255.254')).toBe(true);
    expect(isDefaultPrivateIpv4('192.168.1.10')).toBe(true);
    expect(isDefaultPrivateIpv4('100.64.1.2')).toBe(true);
    expect(isDefaultPrivateIpv4('100.127.255.1')).toBe(true);
    expect(isDefaultPrivateIpv4('198.51.100.20')).toBe(false);
    expect(isDefaultPrivateIpv4('203.0.113.10')).toBe(false);
    expect(isDefaultPrivateIpv4('172.15.0.1')).toBe(false);
    expect(isDefaultPrivateIpv4('172.32.0.1')).toBe(false);
    expect(isDefaultPrivateIpv4('127.0.0.1')).toBe(false);
    expect(isDefaultPrivateIpv4('010.0.0.1')).toBe(false);

    expect(isAllowedPanelIp('192.168.1.10', [])).toBe(true);
    expect(isAllowedPanelIp('100.64.10.20', [])).toBe(true);
    expect(isAllowedPanelIp('198.51.100.20', [])).toBe(false);
    expect(isAllowedPanelIp('198.51.100.20', ['198.51.100.0/24'])).toBe(true);
    expect(isAllowedPanelIp('198.51.101.20', ['198.51.100.0/24'])).toBe(false);
    expect(isAllowedPanelIp('203.0.113.55', ['203.0.0.0/8'])).toBe(true);
    expect(isAllowedPanelIp('203.255.255.254', ['203.0.0.0/8'])).toBe(true);
    expect(isAllowedPanelIp('204.0.0.1', ['203.0.0.0/8'])).toBe(false);
    expect(isAllowedPanelIp('198.51.100.42', ['198.51.100.42/32'])).toBe(true);
    expect(isAllowedPanelIp('198.51.100.43', ['198.51.100.42/32'])).toBe(false);
    expect(isAllowedPanelIp('127.0.0.1', ['127.0.0.0/8'])).toBe(false);
    expect(isAllowedPanelIp('169.254.1.1', ['169.254.0.0/16'])).toBe(false);
    expect(isAllowedPanelIp('224.0.0.1', ['224.0.0.0/8'])).toBe(false);

    expect(suggestAllowCidrsForIp('192.168.1.20')).toEqual([]);
    expect(suggestAllowCidrsForIp('10.0.0.5')).toEqual([]);
    expect(suggestAllowCidrsForIp('100.64.5.6')).toEqual([]);
    expect(suggestAllowCidrsForIp('127.0.0.1')).toEqual([]);
    expect(suggestAllowCidrsForIp('169.254.1.1')).toEqual([]);
    expect(suggestAllowCidrsForIp('invalid')).toEqual([]);
    expect(suggestAllowCidrsForIp('198.51.100.20')).toEqual(['198.51.0.0/16', '198.0.0.0/8']);
    expect(suggestAllowCidrsForIp('203.0.113.42')).toEqual(['203.0.0.0/16', '203.0.0.0/8']);
    // 169.0.0.0/8 overlaps forbidden 169.254.0.0/16 so only /16 is suggested
    expect(suggestAllowCidrsForIp('169.10.20.30')).toEqual(['169.10.0.0/16']);
  });

  it('renders a CSP-safe Web site with zero inline scripts, hashed assets, preview.html, and CA SHA-256', () => {
    const workDir = makeTempDir();
    const outDir = join(workDir, 'site');
    const caPath = generateTestCert(workDir);
    const expectedFp = computeCertSha256(caPath);
    expect(expectedFp).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);

    const result = renderRelaySite({
      outDir,
      domain: 'mybox',
      port: 7681,
      caCertPath: caPath,
      allowCidrs: ['192.168.50.0/24'],
    });

    expect(result.caFingerprint).toBe(expectedFp);
    expect(result.files).toEqual([
      'ca.crt',
      'index.html',
      'preview.html',
      'relay-config.js',
      'relay.js',
      'robots.txt',
      'theme.js',
      'themes.html',
    ]);

    const configJs = readFileSync(join(outDir, 'relay-config.js'), 'utf8');
    expect(configJs).toContain('"name":"mybox.duckdns.org"');
    expect(configJs).toContain(`"caFingerprint":"${expectedFp}"`);
    expect(configJs).toContain('"allowCidrs":["192.168.50.0/24"]');

    for (const page of ['index.html', 'preview.html', 'themes.html']) {
      const html = readFileSync(join(outDir, page), 'utf8');
      expect(html).toContain('http-equiv="Content-Security-Policy"');
      expect(html).toContain("script-src 'self'");
      const dom = new JSDOM(html);
      const inlineScripts = [...dom.window.document.scripts].filter((s) => !s.src);
      expect(inlineScripts, `${page} must have zero inline scripts`).toHaveLength(0);
      dom.window.close();
    }

    const indexHtml = readFileSync(join(outDir, 'index.html'), 'utf8');
    expect(indexHtml).toMatch(/src="theme\.js\?h=[0-9a-f]{8}"/);
    expect(indexHtml).toMatch(/src="relay-config\.js\?h=[0-9a-f]{8}"/);
    expect(indexHtml).toMatch(/src="relay\.js\?h=[0-9a-f]{8}"/);

    const previewHtml = readFileSync(join(outDir, 'preview.html'), 'utf8');
    expect(previewHtml).toContain('data-relay-preview="1"');
    expect(previewHtml).toContain('外观预览，不会发起连接');
    expect(previewHtml).not.toContain('relay.js');
    expect(previewHtml).not.toContain('relay-config.js');
  });

  it('renders --builtin Android assets with zero private DNS, URL, or CA data via CLI', () => {
    const outDir = join(makeTempDir(), 'android-assets');
    const stdout = execFileSync(process.execPath, [
      repoPath('lib/relay-builder.js'),
      '--out', outDir,
      '--builtin',
      '--port', '7681',
    ], { encoding: 'utf8' });

    const parsed = JSON.parse(stdout);
    expect(parsed.files).toEqual(['index.html', 'relay-config.js', 'relay.js', 'theme.js']);
    expect(parsed.caFingerprint).toBe('');
    expect(existsSync(join(outDir, 'ca.crt'))).toBe(false);
    expect(existsSync(join(outDir, 'preview.html'))).toBe(false);

    const cfg = readFileSync(join(outDir, 'relay-config.js'), 'utf8');
    expect(cfg).toContain('window.PANEL_RELAY_CONFIG = window.PANEL_RELAY_CONFIG ||');
    expect(cfg).toContain('"builtin":true');
    expect(cfg).toContain('"name":""');
    expect(cfg).not.toContain('duckdns');
    expect(cfg).not.toContain('github.io');

    const indexHtml = readFileSync(join(outDir, 'index.html'), 'utf8');
    expect(indexHtml).toContain('src="theme.js"');
    expect(indexHtml).toContain('src="relay-config.js"');
    expect(indexHtml).toContain('src="relay.js"');
  });

  it('setup-relay.sh writes roaming.json (0600) via roaming-config, syncs duckdns.domain, merges CLI --allow-cidr, and never writes repo relay-config.js', () => {
    const workDir = makeTempDir('anymux-setup-relay-');
    const cfgDir = join(workDir, 'config');
    const siteDir = join(workDir, 'site');
    const repoRelayConfig = repoPath('plugins/ui/client/js/relay-config.js');
    const existedBefore = existsSync(repoRelayConfig);
    const beforeContent = existedBefore ? readFileSync(repoRelayConfig, 'utf8') : null;

    // Seed an older duckdns.domain and token to verify setup-relay.sh updates duckdns.domain while keeping token.
    writeRoamingConfig({ configDir: cfgDir, env: {} }, {
      duckdns: { enabled: true, domain: 'box', token: 'keep-secret-token' },
    });

    execFileSync('bash', [repoPath('scripts/setup-relay.sh'), '--allow-cidr', '10.20.0.0/16'], {
      env: {
        ...process.env,
        HOME: workDir,
        ANYMUX_CONFIG_DIR: cfgDir,
        RELAY_SITE_DIR: siteDir,
        DUCKDNS_DOMAIN: 'mybox',
        PANEL_PORT: '8443',
        PAGES_URL: 'https://relay.example.com/anymux',
        RELAY_ALLOW_CIDRS: '172.20.0.0/16',
      },
      encoding: 'utf8',
    });

    const roamingPath = join(cfgDir, 'roaming.json');
    expect(existsSync(roamingPath)).toBe(true);
    expect(statSync(roamingPath).mode & 0o777).toBe(0o600);
    const roaming = JSON.parse(readFileSync(roamingPath, 'utf8'));
    expect(roaming.duckdns).toMatchObject({
      enabled: true,
      domain: 'mybox',
      token: 'keep-secret-token',
    });
    expect(roaming.relay).toMatchObject({
      enabled: true,
      domain: 'mybox.duckdns.org',
      port: 8443,
      pagesURL: 'https://relay.example.com/anymux/',
      allowCidrs: ['172.20.0.0/16', '10.20.0.0/16'],
    });
    const parsed = readRoamingConfig({ configDir: cfgDir, env: {} });
    expect(parsed.duckdns.domain).toBe('mybox');
    expect(parsed.duckdns.fqdn).toBe('mybox.duckdns.org');
    expect(parsed.duckdns.token).toBe('keep-secret-token');
    expect(parsed.relay.allowCidrs).toEqual(['172.20.0.0/16', '10.20.0.0/16']);

    expect(existsSync(join(siteDir, 'index.html'))).toBe(true);
    expect(existsSync(join(siteDir, 'relay-config.js'))).toBe(true);
    expect(readFileSync(join(siteDir, 'relay-config.js'), 'utf8')).toContain('10.20.0.0/16');

    // index.html must be rendered AFTER roaming.json updatedAt so siteStale is never falsely true
    const indexMtimeMs = Math.round(statSync(join(siteDir, 'index.html')).mtimeMs);
    expect(indexMtimeMs).toBeGreaterThanOrEqual(roaming.updatedAt);

    // Must not have created or touched repo-tree relay-config.js
    if (!existedBefore) {
      expect(existsSync(repoRelayConfig)).toBe(false);
    } else {
      expect(readFileSync(repoRelayConfig, 'utf8')).toBe(beforeContent);
    }
  });

  it('setup-relay.sh preserves existing roaming.json allowCidrs when neither env nor CLI specifies any', () => {
    const workDir = makeTempDir('anymux-setup-relay-preserve-');
    const cfgDir = join(workDir, 'config');
    const siteDir = join(workDir, 'site');

    writeRoamingConfig({ configDir: cfgDir, env: {} }, {
      duckdns: { enabled: true, domain: 'mybox', token: 'keep-secret-token' },
      relay: {
        pagesUrl: 'https://relay.example.com/anymux/',
        allowCidrs: ['198.51.100.0/24', '203.0.0.0/8'],
      },
    });

    const cleanEnv = {
      ...process.env,
      HOME: workDir,
      ANYMUX_CONFIG_DIR: cfgDir,
      RELAY_SITE_DIR: siteDir,
      DUCKDNS_DOMAIN: 'mybox',
      PANEL_PORT: '7681',
      PAGES_URL: 'https://relay.example.com/anymux/',
    };
    delete cleanEnv.RELAY_ALLOW_CIDRS;
    delete cleanEnv.ALLOW_CIDRS;

    execFileSync('bash', [repoPath('scripts/setup-relay.sh')], {
      env: cleanEnv,
      encoding: 'utf8',
    });

    const roaming = JSON.parse(readFileSync(join(cfgDir, 'roaming.json'), 'utf8'));
    expect(roaming.relay.allowCidrs).toEqual(['198.51.100.0/24', '203.0.0.0/8']);
    const renderedConfig = readFileSync(join(siteDir, 'relay-config.js'), 'utf8');
    expect(renderedConfig).toContain('"allowCidrs":["198.51.100.0/24","203.0.0.0/8"]');

    const indexMtimeMs = Math.round(statSync(join(siteDir, 'index.html')).mtimeMs);
    expect(indexMtimeMs).toBeGreaterThanOrEqual(roaming.updatedAt);
  });

  it('local-ca.sh uses 365-day leaf default and exact IP boundary matching in SAN check', () => {
    const script = readFileSync(repoPath('scripts/local-ca.sh'), 'utf8');
    expect(script).toContain('LEAF_DAYS="${LEAF_DAYS:-365}"');
    expect(script).not.toContain('grep -Fq "IP Address:${ip}"');

    // Verify exact boundary grep rejects prefix collision (192.168.1.1 vs 192.168.1.12)
    const sampleSan = '                DNS:localhost, IP Address:127.0.0.1, IP Address:192.168.1.12\n';
    const checkBoundary = (ip) => {
      try {
        execFileSync('bash', ['-c', `ip="$1"; grep -Eq "IP Address:\${ip//./\\\\.}(,[[:space:]]*|[[:space:]]*$)"`, '--', ip], {
          input: sampleSan,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        return true;
      } catch {
        return false;
      }
    };
    expect(checkBoundary('192.168.1.12')).toBe(true);
    expect(checkBoundary('127.0.0.1')).toBe(true);
    expect(checkBoundary('192.168.1.1')).toBe(false);
  });
});
