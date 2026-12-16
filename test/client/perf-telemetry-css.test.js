import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { indexSource as composedIndex, pageStyles } from '../helpers/pages.js';

const CSS_PATH = 'plugins/metrics/client/css/perf-telemetry.css';
const PAGE_JSON_PATH = 'plugins/metrics/client/page.json';
const TELEMETRY_JS_PATH = 'plugins/metrics/client/js/perf-telemetry.js';

const doms = [];
afterEach(() => {
  while (doms.length) doms.pop().window.close();
});

function readCss() {
  expect(existsSync(CSS_PATH)).toBe(true);
  return readFileSync(CSS_PATH, 'utf8');
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Extract top-level blocks or inner rules for a given at-rule header prefix. */
function findAtBlock(css, headerPrefix) {
  const clean = stripComments(css);
  const idx = clean.indexOf(headerPrefix);
  expect(idx).toBeGreaterThanOrEqual(0);
  const open = clean.indexOf('{', idx);
  expect(open).toBeGreaterThan(idx);
  let depth = 1;
  let i = open + 1;
  while (i < clean.length && depth > 0) {
    if (clean[i] === '{') depth += 1;
    else if (clean[i] === '}') depth -= 1;
    i += 1;
  }
  expect(depth).toBe(0);
  return clean.slice(open + 1, i - 1);
}

/** Find declaration body for an exact rule selector (or comma-separated group containing it). */
function findRuleBody(css, selectorSnippet) {
  const clean = stripComments(css);
  const escaped = selectorSnippet.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[}\\n;])\\s*([^@{}]*${escaped}[^{}]*)\\{([^{}]*)\\}`, 'g');
  const matches = [];
  let m;
  while ((m = re.exec(clean)) !== null) {
    matches.push({ selector: m[2].trim(), body: m[3].trim() });
  }
  return matches;
}

describe('perf-telemetry.css registration & theme tokens', () => {
  it('registers /css/perf-telemetry.css?v=1 in metrics/client/page.json at unique order 50.55 and composed HTML', () => {
    expect(existsSync(CSS_PATH)).toBe(true);
    const manifest = JSON.parse(readFileSync(PAGE_JSON_PATH, 'utf8'));
    expect(Array.isArray(manifest.head)).toBe(true);
    expect(manifest.head).toContainEqual({ order: 50.5, style: '/css/metrics.css' });
    expect(manifest.head).toContainEqual({ order: 50.55, style: '/css/perf-telemetry.css?v=1' });
    expect(composedIndex()).toContain('<link rel="stylesheet" href="/css/perf-telemetry.css?v=1">');
  });

  it('defines --perf-sep, --perf-warn, --perf-hot tokens for dark and light schemes', () => {
    const css = readCss();
    const rootRules = findRuleBody(css, ':root');
    expect(rootRules.length).toBeGreaterThan(0);
    const rootBody = rootRules.map((r) => r.body).join('\n');
    expect(rootBody).toContain('--perf-sep:');
    expect(rootBody).toContain('--perf-warn:');
    expect(rootBody).toContain('--perf-hot:');
    expect(rootBody).toContain('--accent-yellow');
    expect(rootBody).toContain('--accent-red');

    const lightRules = findRuleBody(css, 'html[data-color-scheme="light"]');
    expect(lightRules.length).toBeGreaterThan(0);
    const lightBody = lightRules.map((r) => r.body).join('\n');
    expect(lightBody).toContain('--perf-sep:');
    expect(lightBody).toContain('--perf-warn:');
    expect(lightBody).toContain('--perf-hot:');
  });

  it('styles shared value tone spans with tabular-nums and value-only warning/hot colors', () => {
    const css = readCss();
    expect(css).toContain('.perf-ico');
    expect(css).toContain('.perf-val');
    expect(css).toContain('.perf-sep');
    expect(css).toContain('.perf-cpu.is-warn');
    expect(css).toContain('.perf-mem.is-warn');
    expect(css).toContain('.perf-cpu.is-hot');
    expect(css).toContain('.perf-mem.is-hot');
    expect(css).toContain('var(--perf-sep)');
    expect(css).toContain('var(--perf-warn)');
    expect(css).toContain('var(--perf-hot)');
  });
});

describe('perf-telemetry.css native sibling alignment & responsive coexistence', () => {
  it('aligns .topbar-perf-chip with .crumb-host and compacts under body.fp-side-open and mobile', () => {
    const css = readCss();
    const topbarRules = findRuleBody(css, '.topbar-perf-chip');
    const base = topbarRules.find((r) => r.selector === '.topbar-perf-chip');
    expect(base).toBeDefined();
    expect(base.body).toMatch(/height:\s*26px/);
    expect(base.body).toMatch(/border-radius:\s*(var\(--ui-radius-sm,\s*6px\)|6px)/);
    expect(base.body).toMatch(/padding:\s*0 8px/);
    expect(base.body).toMatch(/5\.5%/);
    expect(base.body).toMatch(/10%/);
    expect(base.body).toMatch(/font-family:\s*var\(--font-mono/);
    expect(base.body).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(base.body).toMatch(/flex:\s*none/);

    const expanded = findRuleBody(css, '.topbar-perf-chip[aria-expanded="true"]');
    expect(expanded.length).toBeGreaterThan(0);

    expect(css).toMatch(/body\.fp-side-open[^{]*\.topbar-perf-chip[^{]*\.perf-ico\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/body\.fp-side-open[^{]*\.topbar-perf-chip\s*\{[^}]*padding:\s*0 6px/);

    const media900 = findAtBlock(css, '@media (max-width: 900px)');
    expect(media900).toMatch(/\.topbar-perf-chip[^{]*\.perf-ico\s*\{[^}]*display:\s*none/);
    expect(media900).toMatch(/\.topbar-perf-chip\s*\{[^}]*padding:\s*0 6px/);

    const mobileRule = findRuleBody(css, '.topbar-perf-chip.is-mobile').find((r) => r.selector === '.topbar-perf-chip.is-mobile');
    expect(mobileRule).toBeDefined();
    expect(mobileRule.body).toMatch(/height:\s*26px/);

    // Light, backdrop, and light+backdrop modes must exist and never override :hover or [aria-expanded="true"]
    expect(css).toContain(':where(html[data-color-scheme="light"]) .topbar-perf-chip');
    expect(css).toContain(':where(html[data-backdrop-active]) .topbar-perf-chip');
    expect(css).toContain(':where(html[data-backdrop-active][data-color-scheme="light"]) .topbar-perf-chip');
    expect(css).not.toMatch(/(?:^|\n)\s*html\[data-color-scheme="light"\]\s+\.topbar-perf-chip\s*\{/);
    expect(css).not.toMatch(/(?:^|\n)\s*html\[data-backdrop-active\]\s+\.topbar-perf-chip\s*\{/);
    expect(css).not.toMatch(/(?:^|\n)\s*html\[data-backdrop-active\]\[data-color-scheme="light"\]\s+\.topbar-perf-chip\s*\{/);

    const clean = stripComments(css);
    const lightIdx = clean.indexOf(':where(html[data-color-scheme="light"]) .topbar-perf-chip');
    const backdropIdx = clean.indexOf(':where(html[data-backdrop-active]) .topbar-perf-chip');
    const lightBackdropIdx = clean.indexOf(':where(html[data-backdrop-active][data-color-scheme="light"]) .topbar-perf-chip');
    const hoverIdx = clean.indexOf('.topbar-perf-chip:hover');
    const expandedIdx = clean.indexOf('.topbar-perf-chip[aria-expanded="true"]');
    expect(Math.max(lightIdx, backdropIdx, lightBackdropIdx)).toBeLessThan(hoverIdx);
    expect(hoverIdx).toBeLessThan(expandedIdx);

    const backdropHover = findRuleBody(css, ':where(html[data-backdrop-active]) .topbar-perf-chip:hover');
    expect(backdropHover.length).toBeGreaterThan(0);
    const backdropExpanded = findRuleBody(css, ':where(html[data-backdrop-active]) .topbar-perf-chip[aria-expanded="true"]');
    expect(backdropExpanded.length).toBeGreaterThan(0);
    expect(backdropExpanded[0].body).toContain('--workspace-accent');
  });

  it('aligns .pane-rail-perf-chip with .pane-rail-git-chip, hides on .seam-pane.is-confirming, and sets @container pane breakpoints', () => {
    const css = readCss();
    const chipRule = findRuleBody(css, '.pane-rail-perf-chip').find((r) => r.selector === '.pane-rail-perf-chip');
    expect(chipRule).toBeDefined();
    expect(chipRule.body).toMatch(/height:\s*20px/);
    expect(chipRule.body).toMatch(/border-radius:\s*10px/);
    expect(chipRule.body).toMatch(/padding:\s*0 7px/);
    expect(chipRule.body).toMatch(/border:\s*1px solid var\(--workspace-line/);
    expect(chipRule.body).toMatch(/55%/);
    expect(chipRule.body).toMatch(/font-size:\s*11px/);
    expect(chipRule.body).toMatch(/font-family:\s*var\(--font-mono/);
    expect(chipRule.body).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(chipRule.body).toMatch(/flex:\s*none/);

    // Review Focus #4: yield immediately when inline close confirmation is active
    const confirming = findRuleBody(css, '.seam-pane.is-confirming .pane-rail-perf-chip');
    expect(confirming.length).toBeGreaterThan(0);
    expect(confirming[0].body).toMatch(/display:\s*none/);

    // Harmonized @container pane breakpoints
    const cq520 = findAtBlock(css, '@container pane (max-width: 520px)');
    expect(cq520).toMatch(/\.seam-rail\.has-team\.has-pane-git\s+\.pane-rail-perf-chip\s+\.perf-sec\s*\{[^}]*display:\s*none/);

    const cq340 = findAtBlock(css, '@container pane (max-width: 340px)');
    expect(cq340).toMatch(/\.pane-rail-perf-chip\s+\.perf-sec\s*\{[^}]*display:\s*none/);

    const cq260 = findAtBlock(css, '@container pane (max-width: 260px)');
    expect(cq260).toMatch(/\.pane-rail-perf-chip\.is-cool\s*\{[^}]*display:\s*none/);
    expect(cq260).not.toMatch(/\.pane-rail-perf-chip\.is-(warn|hot)/);
  });

  it('styles .chromeless-perf-btn quietly and lifts chromeless bar opacity on hot/warn without border/glow', () => {
    const css = readCss();
    const btnRules = findRuleBody(css, '.chromeless-perf-btn');
    const monoRule = btnRules.find((r) => r.selector.includes('.seam-chromeless-bar') && !r.selector.includes(':has(') && !r.selector.includes('[hidden]') && !r.selector.includes(':hover'));
    expect(monoRule).toBeDefined();
    expect(monoRule.body).toMatch(/font-family:\s*var\(--font-mono/);
    expect(monoRule.body).toMatch(/font-size:\s*10\.5px/);
    expect(monoRule.body).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(css).toMatch(/\.seam-chromeless-bar[^{]*:has\(\.chromeless-perf-btn\.is-hot[^{]*\)\s*\{[^}]*opacity:\s*0\.\d+/);
  });

  it('aligns .sb-win-pill.is-perf with .sb-win-pill (17px, 999px, borderless) and collapses empty .sb-win-right.is-perf-only', () => {
    const css = readCss();
    const pillRules = findRuleBody(css, '.sb-win-pill.is-perf');
    const base = pillRules.find((r) => !r.selector.includes('.is-warn') && !r.selector.includes('.is-hot') && !r.selector.includes('[hidden]'));
    expect(base).toBeDefined();
    expect(base.body).toMatch(/height:\s*17px/);
    expect(base.body).toMatch(/border-radius:\s*999px/);
    expect(base.body).toMatch(/font-size:\s*10px/);
    expect(base.body).toMatch(/border:\s*0/);
    expect(base.body).toMatch(/font-family:\s*var\(--font-mono/);
    expect(base.body).toMatch(/font-variant-numeric:\s*tabular-nums/);

    expect(css).toMatch(/\.sb-win-right\.is-perf-only:not\(:has\(\.is-perf:not\(\[hidden\]\)\)\)\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.agent-row-perf\s*\{[^}]*font-size:\s*10px/);
    expect(css).toMatch(/\.agent-row-perf\s*\{[^}]*margin-left:\s*auto/);
    expect(css).toMatch(/\.agent-row-meta\s*\+\s*\.agent-row-perf\s*\{[^}]*margin-left:\s*6px/);
  });

  it('styles collapsed rail .radar-perf-bar and fixes Task 6 .rail-radar-row truncation specificity', () => {
    const css = readCss();
    const radarBar = findRuleBody(css, '.radar-perf-bar').find((r) => r.selector === '.radar-perf-bar');
    expect(radarBar).toBeDefined();
    expect(radarBar.body).toMatch(/position:\s*absolute/);
    expect(radarBar.body).toMatch(/top:\s*2px/);
    expect(radarBar.body).toMatch(/left:\s*50%/);
    expect(radarBar.body).toMatch(/width:\s*12px/);
    expect(radarBar.body).toMatch(/height:\s*1\.5px/);

    // Task 6 CSS Handoff: must beat workspace.css:622 `.rail-radar-row > span:last-child` (0,2,1)
    expect(css).toMatch(/\.rail-radar-row\s*>\s*span:not\(\.rail-radar-perf\):not\(\.agent-state-ico\)\s*\{[^}]*flex:\s*1 1 auto/);
    expect(css).toMatch(/\.rail-radar-row\s*>\s*span\.rail-radar-perf\[data-perf-pane\]\s*\{[^}]*flex:\s*0 0 auto/);
  });

  it('aligns .seam-perf-chip, .seam-group-perf, .seam-member-perf hover fade, edge hairline, inline pills, and Task 7 CSS handoffs', () => {
    const css = readCss();

    // .seam-perf-chip matches .seam-ctx-chip (4px radius, 10px font)
    const seamChip = findRuleBody(css, '.seam-perf-chip').find((r) => r.selector === '.seam-perf-chip');
    expect(seamChip).toBeDefined();
    expect(seamChip.body).toMatch(/border-radius:\s*4px/);
    expect(seamChip.body).toMatch(/padding:\s*0 4px/);
    expect(seamChip.body).toMatch(/font-size:\s*10px/);
    expect(seamChip.body).toMatch(/line-height:\s*1\.35/);
    expect(seamChip.body).toMatch(/font-family:\s*var\(--font-mono/);
    expect(seamChip.body).toMatch(/border:\s*0/);

    // Task 7 Handoff #1: .is-perf-only containers collapse when .seam-perf-chip is hidden
    expect(css).toContain('.seam-wing-summary.is-perf-only:not(:has(.seam-perf-chip:not([hidden])))');
    expect(css).toContain('.seam-wing-meta.is-perf-only:not(:has(.seam-perf-chip:not([hidden])))');
    expect(css).toContain('.seam-wing-compact-telemetry.is-perf-only:not(:has(.seam-perf-chip:not([hidden])))');

    // Task 7 Handoff #2: selectively unhide .seam-wing-meta inside .seam-cockpit-wing.is-compact when perf chip is visible
    expect(css).toMatch(/\.seam-cockpit-wing\.is-compact\s+\.seam-wing-meta:has\(\s*>\s*\.seam-wing-meta-right\s*>\s*\.seam-perf-chip:not\(\[hidden\]\)\s*\)\s*\{[^}]*display:\s*flex/);
    expect(css).toMatch(/\.seam-cockpit-wing\.is-compact\s+\.seam-wing-meta-left\s*\{[^}]*display:\s*none/);

    // .seam-group-perf matches .seam-group-count (16px height, 999px radius)
    const groupPerf = findRuleBody(css, '.seam-group-perf').find((r) => r.selector === '.seam-group-perf');
    expect(groupPerf).toBeDefined();
    expect(groupPerf.body).toMatch(/height:\s*16px/);
    expect(groupPerf.body).toMatch(/border-radius:\s*999px/);
    expect(groupPerf.body).toMatch(/padding:\s*0 5px/);
    expect(groupPerf.body).toMatch(/font-size:\s*10px/);

    // Review Focus #4: .seam-member-perf fades out on row hover when .seam-member-close appears
    const memberHover = findRuleBody(css, '.seam-group-member-row:hover .seam-member-perf');
    expect(memberHover.length).toBeGreaterThan(0);
    expect(memberHover[0].body).toMatch(/opacity:\s*0/);

    // Active member row active-dot clearance in both non-compact (:last-child) and compact wings
    expect(css).toContain('.seam-group-member-row.is-active:not(:hover, :focus-within) .seam-member-perf:last-child');
    expect(css).toContain('.seam-cockpit-wing.is-compact .seam-group-member-row.is-active:not(:hover, :focus-within) .seam-member-perf');

    // Edge hairline indicator without glow/hiding
    expect(css).toMatch(/\.seam-edge-seg\.is-warn::after/);
    expect(css).toMatch(/\.seam-edge-seg\.is-hot::after/);
    expect(css).not.toMatch(/\.seam-edge-seg[^{]*\{[^}]*display:\s*none/);

    // Inline pills without nested pill background/border
    const inlinePills = findRuleBody(css, '.pane-pill-perf').find((r) => r.selector.includes('.seam-ribbon-mini-perf') && r.selector.includes('.pane-pill-perf'));
    expect(inlinePills).toBeDefined();
    expect(inlinePills.body).toMatch(/font-size:\s*10px/);
    expect(inlinePills.body).toMatch(/border:\s*0/);
    expect(inlinePills.body).toMatch(/background:\s*transparent/);
  });

  it('styles .perf-popover and every perf-pop-* class rendered by perf-telemetry.js', () => {
    const css = readCss();
    const telemetrySrc = readFileSync(TELEMETRY_JS_PATH, 'utf8');
    const popClasses = new Set(
      [...telemetrySrc.matchAll(/perf-pop-[a-z-]+/g)].map((m) => m[0]),
    );
    expect(popClasses.size).toBeGreaterThanOrEqual(20);
    for (const cls of popClasses) {
      expect(css).toContain('.' + cls);
    }

    const popRule = findRuleBody(css, '.blk-menu.perf-popover').find((r) => r.selector === '.blk-menu.perf-popover');
    expect(popRule).toBeDefined();
    expect(popRule.body).toMatch(/position:\s*fixed/);
    expect(popRule.body).toMatch(/z-index:\s*var\(--z-block-menu/);
    expect(popRule.body).toMatch(/border-radius:\s*12px/);
    expect(popRule.body).toMatch(/padding:\s*8px/);
    expect(popRule.body).toMatch(/width:\s*340px/);
    expect(popRule.body).toMatch(/max-width:\s*calc\(100vw - 16px\)/);
  });

  it('enforces hard anti-goals: zero @keyframes, zero pulse/glow shadows, and zero card border overrides', () => {
    const css = stripComments(readCss());
    expect(css).not.toMatch(/@keyframes\b/);
    expect(css).not.toMatch(/\banimation\s*:/);
    expect(css).not.toMatch(/\bbox-shadow\s*:/);
    expect(css).not.toMatch(/\btext-shadow\s*:/);
    expect(css).not.toMatch(/drop-shadow/);
    expect(css).not.toMatch(/\.seam-wing-card[^{]*\{[^}]*border(-color)?\s*:/);
    expect(css).not.toMatch(/\.seam-deck-back[^{]*\{[^}]*border(-color)?\s*:/);
    expect(css).not.toMatch(/\.seam-wp-sheet[^{]*\{[^}]*border(-color)?\s*:/);
  });
});

describe('perf-telemetry.css JSDOM computed style verification', () => {
  it('applies exact geometry and hiding states in JSDOM DOM nodes', () => {
    const css = readCss();
    const dom = new JSDOM(`<!doctype html><html><head><style>${css}</style></head><body>
      <header class="workspace-chrome"><div class="ms-topbar">
        <button class="topbar-perf-chip" aria-expanded="false"></button>
      </div></header>
      <div class="seam-pane is-confirming">
        <div class="seam-rail"><button class="pane-rail-perf-chip"></button></div>
      </div>
      <div class="seam-pane">
        <div class="seam-rail"><button class="pane-rail-perf-chip"></button></div>
      </div>
      <span class="sb-win-right"><span class="sb-win-pill is-perf"></span></span>
      <span class="seam-perf-chip"></span>
      <span class="seam-group-perf"></span>
      <span class="seam-perf-chip" id="hidden-chip" hidden></span>
      <div class="blk-menu perf-popover"></div>
    </body></html>`);
    doms.push(dom);
    const w = dom.window;
    const doc = w.document;

    const topChipStyle = w.getComputedStyle(doc.querySelector('.topbar-perf-chip'));
    expect(topChipStyle.height).toBe('26px');
    expect(topChipStyle.borderRadius).toMatch(/^(6px|var\(--ui-radius-sm,\s*6px\))$/);

    const confirmingRailChip = w.getComputedStyle(doc.querySelector('.seam-pane.is-confirming .pane-rail-perf-chip'));
    expect(confirmingRailChip.display).toBe('none');

    const normalRailChip = w.getComputedStyle(doc.querySelector('.seam-pane:not(.is-confirming) .pane-rail-perf-chip'));
    expect(normalRailChip.height).toBe('20px');
    expect(normalRailChip.borderRadius).toBe('10px');

    const sbPill = w.getComputedStyle(doc.querySelector('.sb-win-pill.is-perf'));
    expect(sbPill.height).toBe('17px');
    expect(sbPill.borderRadius).toBe('999px');

    const seamChip = w.getComputedStyle(doc.querySelector('.seam-perf-chip'));
    expect(seamChip.borderRadius).toBe('4px');
    expect(seamChip.fontSize).toBe('10px');

    const groupPerf = w.getComputedStyle(doc.querySelector('.seam-group-perf'));
    expect(groupPerf.height).toBe('16px');
    expect(groupPerf.borderRadius).toBe('999px');

    const hiddenChip = w.getComputedStyle(doc.getElementById('hidden-chip'));
    expect(hiddenChip.display).toBe('none');

    const popover = w.getComputedStyle(doc.querySelector('.blk-menu.perf-popover'));
    expect(popover.position).toBe('fixed');
    expect(popover.width).toBe('340px');
    expect(popover.borderRadius).toBe('12px');
    expect(popover.padding).toBe('8px');
  });

  it('retains specificity over later stylesheets (workspace.css, blocks.css, workbench.css) in full composed cascade', () => {
    const fullCss = pageStyles();
    const dom = new JSDOM(`<!doctype html><html><head><style>${fullCss}</style></head><body>
      <div class="seam-pane is-chromeless">
        <div class="seam-chromeless-bar">
          <button class="pane-btn chromeless-pill-btn chromeless-perf-btn" data-perf-pane="%1"></button>
          <button class="pane-btn chromeless-pill-btn chromeless-perf-btn" id="chromeless-hidden" hidden></button>
        </div>
      </div>
      <div class="rail-radar-popover">
        <div class="rail-radar-rows">
          <button class="rail-radar-row">
            <span class="agent-state-ico"></span>
            <span id="radar-title">agent</span>
            <span class="rail-radar-perf" data-perf-pane="%1">12%</span>
          </button>
        </div>
      </div>
      <span class="sb-win-right"><span class="sb-win-pill is-perf">480M</span><span class="sb-win-pill is-perf" id="sb-hidden" hidden></span></span>
      <div class="blk-menu perf-popover">
        <div class="perf-pop-head"><button class="blk-btn-small perf-pop-close">×</button></div>
        <div class="blk-menu-list perf-pop-list">
          <button class="blk-menu-item perf-pop-win-row"></button>
        </div>
        <div class="perf-pop-foot"><button class="blk-menu-item perf-pop-link"></button></div>
      </div>
    </body></html>`);
    doms.push(dom);
    const w = dom.window;
    const doc = w.document;

    const chromelessBtn = w.getComputedStyle(doc.querySelector('.chromeless-perf-btn'));
    expect(chromelessBtn.fontSize).toBe('10.5px');
    expect(w.getComputedStyle(doc.getElementById('chromeless-hidden')).display).toBe('none');

    const radarTitle = w.getComputedStyle(doc.getElementById('radar-title'));
    expect(radarTitle.flex).toMatch(/^1\b/);
    const radarPerf = w.getComputedStyle(doc.querySelector('.rail-radar-perf'));
    expect(radarPerf.flex).toMatch(/^0\b/);
    expect(radarPerf.fontSize).toBe('10px');

    const sbPerf = w.getComputedStyle(doc.querySelector('.sb-win-pill.is-perf'));
    expect(sbPerf.fontWeight).toBe('500');
    expect(w.getComputedStyle(doc.getElementById('sb-hidden')).display).toBe('none');

    const pop = w.getComputedStyle(doc.querySelector('.blk-menu.perf-popover'));
    expect(pop.width).toBe('340px');
    expect(pop.borderRadius).toBe('12px');
    expect(pop.padding).toBe('8px');

    const popClose = w.getComputedStyle(doc.querySelector('.perf-pop-close'));
    expect(popClose.width).toBe('22px');
    expect(popClose.height).toBe('22px');

    const popRow = w.getComputedStyle(doc.querySelector('.perf-pop-win-row'));
    expect(popRow.minHeight).toBe('30px');

    const popLink = w.getComputedStyle(doc.querySelector('.perf-pop-link'));
    expect(popLink.height).toBe('26px');
  });

  it('preserves .topbar-perf-chip[aria-expanded="true"] and :hover over light and backdrop base rules in JSDOM', () => {
    const css = readCss();
    for (const attrs of [
      '',
      'data-color-scheme="light"',
      'data-backdrop-active="1"',
      'data-backdrop-active="1" data-color-scheme="light"',
    ]) {
      const dom = new JSDOM(`<!doctype html><html ${attrs}><head><style>${css}</style></head><body>
        <header class="workspace-chrome"><div class="ms-topbar">
          <button class="topbar-perf-chip" id="closed" aria-expanded="false"></button>
          <button class="topbar-perf-chip" id="open" aria-expanded="true"></button>
        </div></header>
      </body></html>`);
      doms.push(dom);
      const w = dom.window;
      const doc = w.document;
      const closedStyle = w.getComputedStyle(doc.getElementById('closed'));
      const openStyle = w.getComputedStyle(doc.getElementById('open'));
      expect(closedStyle.color).toContain('--workspace-muted');
      expect(openStyle.color).toContain('--workspace-text');
      if (attrs.includes('data-backdrop-active="1" data-color-scheme="light"')) {
        expect(closedStyle.backgroundColor).toBe('rgba(255, 255, 255, 0.38)');
      }
    }
  });

  it('applies active-dot margin clearance to non-compact active group member rows without close button', () => {
    const css = readCss();
    const dom = new JSDOM(`<!doctype html><html><head><style>${css}</style></head><body>
      <div class="seam-cockpit-wing">
        <div class="seam-group-member-row is-active">
          <span class="seam-member-title">main</span>
          <span class="seam-member-perf" id="non-compact-last">12%</span>
        </div>
        <div class="seam-group-member-row is-active">
          <span class="seam-member-title">with-close</span>
          <span class="seam-member-perf" id="non-compact-before-close">12%</span>
          <button class="seam-member-close">×</button>
        </div>
      </div>
      <div class="seam-cockpit-wing is-compact">
        <div class="seam-group-member-row is-active">
          <span class="seam-member-title">compact</span>
          <span class="seam-member-perf" id="compact-before-close">12%</span>
          <button class="seam-member-close">×</button>
        </div>
      </div>
    </body></html>`);
    doms.push(dom);
    const w = dom.window;
    const doc = w.document;
    expect(w.getComputedStyle(doc.getElementById('non-compact-last')).marginRight).toBe('10px');
    expect(w.getComputedStyle(doc.getElementById('non-compact-before-close')).marginRight).not.toBe('10px');
    expect(w.getComputedStyle(doc.getElementById('compact-before-close')).marginRight).toBe('10px');
  });
});
