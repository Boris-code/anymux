/* global api, Api, state, TerminalTarget, Theme, _showToast, escapeHtml */

var LayoutPicker = (function () {
  var TILE_LAYOUTS = [
    { name: 'main-vertical', label: '主从' },
    { name: 'tiled', label: '网格' },
    { name: 'even-horizontal', label: '竖栏' },
    { name: 'even-vertical', label: '横栏' },
    { name: 'main-horizontal', label: '上下' },
  ];

  var MODES = [
    ['tile', '平铺', '1'],
    ['cockpit', '驾驶舱', '2'],
    ['deck', '纵深卡', '3'],
    ['ribbon', '卷轴', '4'],
    ['workplane', '画布', '5'],
  ];

  var MODE_ICONS = {
    tile: '<svg class="lp-mode-thumb" viewBox="0 0 56 30" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2" width="30" height="26" rx="2.5" fill="currentColor" fill-opacity="0.18"/><rect x="35" y="2" width="19" height="11.5" rx="2"/><rect x="35" y="16.5" width="19" height="11.5" rx="2"/></svg>',
    cockpit: '<svg class="lp-mode-thumb" viewBox="0 0 56 30" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2" width="34" height="26" rx="2.5" fill="currentColor" fill-opacity="0.18"/><path d="M40 4l13 2.5v8L40 16V4zM40 17.5l13 1.5v7.5L40 28.5v-11z"/></svg>',
    deck: '<svg class="lp-mode-thumb" viewBox="0 0 56 30" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="12" y="2" width="32" height="14" rx="2.5"/><rect x="8" y="6.5" width="40" height="15" rx="2.5" fill="var(--workspace-panel, var(--bg-card))"/><rect x="4" y="11" width="48" height="17" rx="2.5" fill="var(--workspace-panel, var(--bg-card))"/><rect x="4" y="11" width="48" height="17" rx="2.5" fill="currentColor" fill-opacity="0.18"/></svg>',
    ribbon: '<svg class="lp-mode-thumb" viewBox="0 0 56 30" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 5l10 2.5v15L2 25V5z"/><rect x="15" y="2" width="26" height="26" rx="2.5" fill="currentColor" fill-opacity="0.18"/><path d="M54 5l-10 2.5v15L54 25V5z"/></svg>',
    workplane: '<svg class="lp-mode-thumb" viewBox="0 0 56 30" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="18" height="11" rx="2" fill="currentColor" fill-opacity="0.18"/><rect x="35" y="4" width="18" height="11" rx="2"/><rect x="18" y="17" width="20" height="11" rx="2"/><path d="M20 9h15M27 14v3" stroke-dasharray="2.5 2"/></svg>',
  };

  var PARAM_ICONS = {
    'main-vertical': '<svg class="lp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="15" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/><rect x="18" y="1" width="9" height="7" rx="1.5"/><rect x="18" y="10" width="9" height="7" rx="1.5"/></svg>',
    tiled: '<svg class="lp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="12" height="7" rx="1.5" fill="currentColor" fill-opacity="0.18"/><rect x="15" y="1" width="12" height="7" rx="1.5"/><rect x="1" y="10" width="12" height="7" rx="1.5"/><rect x="15" y="10" width="12" height="7" rx="1.5"/></svg>',
    'even-horizontal': '<svg class="lp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="7" height="16" rx="1.5" fill="currentColor" fill-opacity="0.18"/><rect x="10.5" y="1" width="7" height="16" rx="1.5"/><rect x="20" y="1" width="7" height="16" rx="1.5"/></svg>',
    'even-vertical': '<svg class="lp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="26" height="4.2" rx="1.2" fill="currentColor" fill-opacity="0.18"/><rect x="1" y="6.9" width="26" height="4.2" rx="1.2"/><rect x="1" y="12.8" width="26" height="4.2" rx="1.2"/></svg>',
    'main-horizontal': '<svg class="lp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="26" height="9.5" rx="1.8" fill="currentColor" fill-opacity="0.18"/><rect x="1" y="12.5" width="12" height="4.5" rx="1.2"/><rect x="15" y="12.5" width="12" height="4.5" rx="1.2"/></svg>',
    right: '<svg class="lp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="17" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/><rect x="20" y="1" width="7" height="16" rx="1.5"/></svg>',
    left: '<svg class="lp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="7" height="16" rx="1.5"/><rect x="10" y="1" width="17" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/></svg>',
    both: '<svg class="lp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="5" height="16" rx="1.2"/><rect x="8" y="1" width="12" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/><rect x="22" y="1" width="5" height="16" rx="1.2"/></svg>',
    edge: '<svg class="lp-param-icon" viewBox="0 0 28 18" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="1" y="1" width="22" height="16" rx="1.8" fill="currentColor" fill-opacity="0.18"/><path d="M26 2v14" stroke-width="2"/></svg>',
    save: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>',
    reset: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  };

  var SAVED_VIEWS_KEY = 'anymux_saved_stage_views_v1';
  var popover, dragGhost, sizeTooltip;
  var anchorEl = null;
  var returnFocusEl = null;
  var isOpen = false;
  var domReady = false;
  var panes = [];
  var paneRects = [];
  var paneContents = {};
  var currentLayout = '';
  var winWidth = 0, winHeight = 0;
  var scaleX = 1, scaleY = 1;
  var dirty = false;

  function loadSavedViews() {
    try {
      var raw = localStorage.getItem(SAVED_VIEWS_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function persistSavedViews(list) {
    try { localStorage.setItem(SAVED_VIEWS_KEY, JSON.stringify(list)); } catch (_) {}
  }

  function injectStyles() {
    if (document.getElementById('layout-picker-styles')) return;
    var style = document.createElement('style');
    style.id = 'layout-picker-styles';
    style.textContent = [
      '.lp-view-popover{position:fixed;top:46px;right:12px;width:min(500px,calc(100vw - 16px));max-height:calc(100dvh - 64px);z-index:12000;border-radius:14px;border:1px solid var(--workspace-line-strong,var(--border,#3b4261));background:color-mix(in srgb,var(--workspace-panel,var(--bg-card,#1a1b26)) 94%,transparent);backdrop-filter:blur(26px) saturate(175%);-webkit-backdrop-filter:blur(26px) saturate(175%);box-shadow:0 24px 64px rgba(0,0,0,0.45),inset 0 1px 0 rgba(255,255,255,0.16);display:flex;flex-direction:column;overflow:hidden;color:var(--workspace-text,var(--text-primary,#c0caf5));}',
      'html[data-color-scheme="light"] .lp-view-popover{box-shadow:0 20px 56px rgba(15,23,42,0.16),0 4px 14px rgba(15,23,42,0.08),inset 0 1px 0 rgba(255,255,255,0.72);}',
      '.lp-view-popover[hidden]{display:none !important;}',
      'html[data-backdrop-active] .lp-view-popover{border-radius:16px;border-color:var(--glass-outer-stroke);background:var(--glass-float-sheen),var(--glass-float-bg);backdrop-filter:blur(var(--glass-float-blur,26px)) saturate(var(--glass-float-sat,185%)) brightness(var(--glass-float-bright,1.08));-webkit-backdrop-filter:blur(var(--glass-float-blur,26px)) saturate(var(--glass-float-sat,185%)) brightness(var(--glass-float-bright,1.08));box-shadow:var(--glass-float-shadow);}',
      'html[data-backdrop-active] .lp-view-popover::after{content:"";position:absolute;inset:0;border-radius:inherit;padding:1px;background:var(--glass-rim-gradient);-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);mask-composite:exclude;pointer-events:none;z-index:2;}',
      'html[data-backdrop-active] .lp-sec{border-bottom-color:var(--glass-hairline-soft);}',
      'html[data-backdrop-active] .lp-saved-row{border-top-color:var(--glass-hairline-soft);}',
      'html[data-backdrop-active] .lp-mode-card{border-radius:11px;border-color:var(--glass-hairline);background:var(--glass-card-sheen),var(--glass-pill-bg);box-shadow:inset 0 1px 0 var(--glass-specular-soft);}',
      'html[data-backdrop-active] .lp-mode-card:hover:not(:disabled){border-color:var(--glass-hairline);background:var(--glass-card-sheen),var(--glass-pill-hover-bg);}',
      'html[data-backdrop-active] .lp-mode-card.is-active{border-color:color-mix(in srgb,var(--workspace-accent,#7aa2f7) 62%,rgba(255,255,255,0.35));background:color-mix(in srgb,var(--workspace-accent,#7aa2f7) 20%,rgba(255,255,255,0.06));box-shadow:inset 0 1px 0 rgba(255,255,255,0.28),0 4px 14px -4px color-mix(in srgb,var(--workspace-accent,#7aa2f7) 40%,transparent);}',
      'html[data-backdrop-active][data-color-scheme="light"] .lp-mode-card.is-active{border-color:color-mix(in srgb,var(--workspace-accent,#0969da) 68%,rgba(15,23,42,0.14));background:color-mix(in srgb,var(--workspace-accent,#0969da) 16%,rgba(255,255,255,0.48));box-shadow:inset 0 1px 0 rgba(255,255,255,0.72),0 4px 14px -4px color-mix(in srgb,var(--workspace-accent,#0969da) 28%,transparent);}',
      'html[data-backdrop-active] .lp-pill,html[data-backdrop-active] .lp-saved-chip{border-color:var(--glass-hairline);background:var(--glass-pill-bg);box-shadow:inset 0 1px 0 var(--glass-specular-soft);}',
      'html[data-backdrop-active] .lp-pill:hover{border-color:var(--glass-hairline);background:var(--glass-pill-hover-bg);}',
      'html[data-backdrop-active] .lp-pill.is-active{border-color:color-mix(in srgb,var(--workspace-accent,#7aa2f7) 60%,rgba(255,255,255,0.3));background:color-mix(in srgb,var(--workspace-accent,#7aa2f7) 22%,var(--glass-pill-bg));box-shadow:inset 0 1px 0 rgba(255,255,255,0.24);}',
      'html[data-backdrop-active][data-color-scheme="light"] .lp-pill.is-active{border-color:color-mix(in srgb,var(--workspace-accent,#0969da) 64%,rgba(15,23,42,0.12));background:color-mix(in srgb,var(--workspace-accent,#0969da) 18%,var(--glass-pill-bg));box-shadow:inset 0 1px 0 rgba(255,255,255,0.68);}',
      'html[data-backdrop-active] .lp-preview-stage{border-radius:11px;border-color:var(--glass-hairline-soft);background:var(--glass-well-bg);box-shadow:inset 0 1px 2px rgba(0,0,0,0.22);}',
      'html[data-backdrop-active][data-color-scheme="light"] .lp-preview-stage{box-shadow:inset 0 1px 2px rgba(15,23,42,0.08);}',
      'html[data-backdrop-active] .lp-preview-pane{border-color:var(--glass-hairline);background:var(--glass-card-sheen),var(--glass-card-bg);box-shadow:inset 0 1px 0 var(--glass-specular-soft);}',
      'html[data-backdrop-active] .lp-pane-header{background:var(--glass-pane-rail-bg);border-bottom-color:var(--glass-hairline-soft);}',
      '.lp-sec{padding:10px 12px;border-bottom:1px solid var(--workspace-line,var(--border,#3b4261));}',
      '.lp-sec:last-child{border-bottom:0;overflow-y:auto;}',
      '.lp-mode-bar{display:flex;align-items:center;gap:6px;}',
      '.lp-mode-grid{flex:1 1 auto;min-width:0;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;}',
      '.lp-mode-card{border-radius:10px;border:1px solid var(--workspace-line,var(--border,#3b4261));background:color-mix(in srgb,var(--workspace-bg,#0d0e17) 58%,transparent);padding:7px 4px 6px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;cursor:pointer;color:var(--workspace-accent,var(--accent-blue,#7aa2f7));transition:border-color 140ms ease,background 140ms ease;}',
      '.lp-mode-card:hover:not(:disabled){border-color:var(--workspace-line-strong,var(--border));background:var(--workspace-hover,#292e42);}',
      '.lp-mode-card.is-active{border-color:var(--workspace-accent,var(--accent-blue,#7aa2f7));background:color-mix(in srgb,var(--workspace-accent,var(--accent-blue,#7aa2f7)) 18%,transparent);box-shadow:0 0 0 1px color-mix(in srgb,var(--workspace-accent,#7aa2f7) 35%,transparent);}',
      '.lp-mode-card:disabled{opacity:.35;cursor:not-allowed;}',
      '.lp-mode-card:focus-visible,.lp-pill:focus-visible,.lp-saved-del:focus-visible,.lp-mini-edge-seg:focus-visible{outline:2px solid var(--workspace-accent,var(--accent-blue,#7aa2f7));outline-offset:2px;}',
      '.lp-mode-thumb{width:100%;max-width:50px;height:24px;display:block;}',
      '.lp-mode-label{font-size:11px;font-weight:500;line-height:1.15;color:var(--workspace-muted,var(--text-secondary,#a9b1d6));white-space:nowrap;}',
      '.lp-mode-card.is-active .lp-mode-label,.lp-mode-card:hover:not(:disabled) .lp-mode-label{color:var(--workspace-text,var(--text-primary,#c0caf5));}',
      '.lp-save-btn{flex:none;width:30px;height:30px;border-radius:9px;}',
      '.lp-params-row{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-height:26px;}',
      '.lp-param-sep{width:1px;height:14px;background:var(--workspace-line,var(--border,#3b4261));flex:none;margin:0 2px;}',
      '.lp-pill{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:26px;padding:0 10px;border-radius:999px;border:1px solid var(--workspace-line,var(--border,#3b4261));background:transparent;color:var(--workspace-muted,var(--text-secondary,#a9b1d6));font:inherit;font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap;}',
      '.lp-pill:hover{color:var(--workspace-text,var(--text-primary,#c0caf5));border-color:var(--workspace-line-strong,var(--border));background:var(--workspace-hover,#292e42);}',
      '.lp-pill.is-active{color:var(--workspace-text,var(--text-primary,#c0caf5));border-color:color-mix(in srgb,var(--workspace-accent,#7aa2f7) 58%,transparent);background:color-mix(in srgb,var(--workspace-accent,#7aa2f7) 18%,transparent);}',
      '.lp-pill.icon-pill{width:34px;height:26px;padding:0;border-radius:7px;}',
      '.lp-pill.icon-only{width:26px;height:26px;padding:0;}',
      '.lp-pill svg{width:13px;height:13px;display:block;}',
      '.lp-pill .lp-param-icon{width:22px;height:14px;}',
      '.lp-saved-row{margin-top:8px;padding-top:8px;border-top:1px solid var(--workspace-line,var(--border,#3b4261));display:flex;align-items:center;gap:5px;flex-wrap:wrap;}',
      '.lp-saved-row:first-child{margin-top:0;padding-top:0;border-top:0;}',
      '.lp-saved-chip{display:inline-flex;align-items:center;height:26px;border-radius:999px;border:1px solid var(--workspace-line,var(--border,#3b4261));overflow:hidden;}',
      '.lp-saved-chip .lp-saved-apply{height:24px;border:0;border-radius:0;padding:0 6px 0 10px;background:transparent;box-shadow:none;}',
      '.lp-saved-del{display:inline-flex;align-items:center;justify-content:center;width:22px;height:24px;padding:0;border:0;border-left:1px solid var(--workspace-line,var(--border,#3b4261));background:transparent;color:var(--workspace-muted,var(--text-secondary));font:inherit;font-size:13px;line-height:1;cursor:pointer;}',
      '.lp-saved-del:hover{color:var(--accent-red,#f7768e);background:color-mix(in srgb,var(--accent-red,#f7768e) 14%,transparent);}',
      '.lp-preview-stage{position:relative;width:100%;height:212px;border-radius:10px;border:1px solid var(--workspace-line,var(--border,#3b4261));background:color-mix(in srgb,var(--workspace-bg,#0d0e17) 82%,transparent);padding:6px;overflow:hidden;display:flex;perspective:900px;}',
      '.lp-tile-canvas{position:relative;width:100%;height:100%;overflow:hidden;}',
      '.lp-preview-pane{position:absolute;background:var(--workspace-panel,var(--bg-card,#1a1b26));border:1px solid var(--workspace-line,var(--border,#3b4261));border-radius:7px;overflow:hidden;cursor:grab;display:flex;flex-direction:column;user-select:none;-webkit-user-select:none;touch-action:none;transition:border-color 140ms ease,box-shadow 140ms ease;}',
      '.lp-preview-pane.is-flex{position:relative;width:100%;height:100%;min-width:0;min-height:0;}',
      '.lp-preview-pane:hover{border-color:var(--workspace-accent,var(--accent-blue,#7aa2f7));}',
      '.lp-preview-pane:focus-visible{outline:2px solid var(--workspace-accent,var(--accent-blue,#7aa2f7));outline-offset:-2px;}',
      '.lp-preview-pane.is-active,.lp-preview-pane.main-pane{border-color:var(--workspace-accent,var(--accent-blue,#7aa2f7));box-shadow:0 0 0 1px color-mix(in srgb,var(--workspace-accent,#7aa2f7) 32%,transparent);}',
      '.lp-preview-pane.dragging{opacity:0.45;border-style:dashed;}',
      '.lp-preview-pane.drag-over{border-color:var(--accent-yellow,#ff9e64);background:color-mix(in srgb,var(--accent-yellow,#ff9e64) 10%,var(--workspace-panel,#1a1b26));}',
      '.lp-pane-header{height:22px;flex:none;display:flex;align-items:center;gap:5px;padding:0 7px;background:color-mix(in srgb,var(--workspace-sidebar,#16161e) 76%,transparent);border-bottom:1px solid var(--workspace-line,var(--border,#3b4261));font-size:10.5px;min-width:0;}',
      '.lp-pane-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--workspace-muted,#6b7280);opacity:0.7;}',
      '.lp-pane-dot.working{background:var(--workspace-accent,#7aa2f7);opacity:1;}',
      '.lp-pane-dot.needs_you{background:var(--accent-yellow,#e0af68);opacity:1;}',
      '.lp-pane-dot.done{background:var(--accent-green,#9ece6a);opacity:1;}',
      '.lp-pane-dot.failed{background:var(--accent-red,#f7768e);opacity:1;}',
      '.lp-pane-idx{font-weight:700;color:var(--workspace-muted,var(--text-secondary,#a9b1d6));font-size:10px;font-variant-numeric:tabular-nums;flex:none;}',
      '.lp-pane-cmd{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.lp-pane-content{flex:1;min-height:0;padding:4px 6px;font-family:var(--ms-mono,"Menlo","Consolas",monospace);font-size:8.5px;line-height:1.35;color:var(--workspace-muted,var(--text-secondary,#a9b1d6));overflow:hidden;white-space:pre;opacity:0.78;pointer-events:none;}',
      '.lp-mini-cockpit{display:flex;gap:6px;width:100%;height:100%;transform-style:preserve-3d;}',
      '.lp-mini-cockpit.wing-left{flex-direction:row-reverse;}',
      '.lp-mini-main{flex:1 1 auto;min-width:0;display:flex;height:100%;}',
      '.lp-mini-wing{width:28%;flex:none;display:flex;flex-direction:column;gap:4px;min-height:0;perspective:600px;}',
      '.lp-mini-wing.is-dual{width:22%;}',
      '.lp-mini-wing>.lp-preview-pane{flex:1 1 0;transform:rotateY(-12deg);}',
      '.lp-mini-cockpit.wing-left .lp-mini-wing>.lp-preview-pane,.lp-mini-wing.wing-side-left>.lp-preview-pane{transform:rotateY(12deg);}',
      '.lp-mini-wing>.lp-preview-pane:hover{transform:none;}',
      '.lp-mini-edge-wrap{position:relative;width:100%;height:100%;display:flex;padding-right:10px;}',
      '.lp-mini-edge-strip{position:absolute;right:1px;top:4px;bottom:4px;width:5px;display:flex;flex-direction:column;gap:3px;}',
      '.lp-mini-edge-seg{flex:1 1 0;border-radius:999px;border:0;padding:0;cursor:pointer;background:color-mix(in srgb,var(--workspace-muted,#6b7280) 42%,transparent);}',
      '.lp-mini-edge-seg.working{background:var(--workspace-accent,#7aa2f7);}',
      '.lp-mini-edge-seg.needs_you{background:var(--accent-yellow,#e0af68);}',
      '.lp-mini-edge-seg.done{background:var(--accent-green,#9ece6a);}',
      '.lp-mini-edge-seg.failed{background:var(--accent-red,#f7768e);}',
      '.lp-mini-deck{position:relative;width:100%;height:100%;}',
      '.lp-mini-deck-card{position:absolute !important;}',
      '.lp-mini-deck-card.is-front{left:0;right:0;bottom:0;z-index:20;}',
      '.lp-mini-ribbon{display:flex;align-items:stretch;justify-content:center;gap:6px;width:100%;height:100%;overflow:hidden;perspective:700px;}',
      '.lp-mini-ribbon-side{flex:1 1 0;min-width:44px;opacity:0.78;}',
      '.lp-mini-ribbon-side.is-left>.lp-preview-pane{transform:rotateY(16deg) scale(0.9);}',
      '.lp-mini-ribbon-side.is-right>.lp-preview-pane{transform:rotateY(-16deg) scale(0.9);}',
      '.lp-mini-ribbon-center{flex:none;height:100%;}',
      '.lp-mini-wp{position:relative;width:100%;height:100%;border-radius:6px;overflow:hidden;background:radial-gradient(circle,color-mix(in srgb,var(--workspace-text,#cbd5e1) 14%,transparent) 1px,transparent 1px);background-size:14px 14px;}',
      '.lp-mini-wp-sheet{position:absolute !important;cursor:grab;}',
      '.lp-mini-wp-sheet .lp-pane-content{display:none;}',
      '.lp-resize-handle{position:absolute;z-index:5;background:transparent;touch-action:none;}',
      '.lp-resize-handle:hover,.lp-resize-handle.active{background:color-mix(in srgb,var(--workspace-accent,#7aa2f7) 36%,transparent);}',
      '.lp-resize-handle.horizontal{cursor:row-resize;}',
      '.lp-resize-handle.vertical{cursor:col-resize;}',
      '.lp-resize-handle.cross{cursor:move;border-radius:50%;z-index:6;}',
      '.lp-drag-ghost{position:fixed;pointer-events:none;z-index:12500;background:var(--workspace-panel,#292e42);border:1.5px solid var(--accent-yellow,#ff9e64);border-radius:6px;padding:4px 10px;font-size:12px;font-weight:700;color:var(--accent-yellow,#ff9e64);box-shadow:0 8px 24px rgba(0,0,0,0.45);display:none;}',
      'html[data-color-scheme="light"] .lp-drag-ghost{box-shadow:0 8px 24px rgba(15,23,42,0.16);}',
      '.lp-size-tooltip{position:fixed;pointer-events:none;z-index:12500;background:var(--workspace-panel,#292e42);border:1px solid var(--workspace-accent,#7aa2f7);border-radius:999px;padding:2px 9px;font-size:11px;font-weight:600;color:var(--workspace-text,#c0caf5);display:none;white-space:nowrap;font-variant-numeric:tabular-nums;}',
    ].join('\n');
    document.head.appendChild(style);
  }

  function focusedSession() {
    return window.Workbench && typeof window.Workbench.focusedSession === 'function'
      ? window.Workbench.focusedSession()
      : null;
  }

  function createDOM() {
    if (domReady) return;
    injectStyles();

    popover = document.createElement('section');
    popover.id = 'lp-view-popover';
    popover.className = 'lp-view-popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', '视图切换');
    popover.tabIndex = -1;
    popover.hidden = true;
    popover.addEventListener('click', function (e) { e.stopPropagation(); });
    popover.addEventListener('keydown', function (e) { e.stopPropagation(); });

    dragGhost = document.createElement('div');
    dragGhost.className = 'lp-drag-ghost';

    sizeTooltip = document.createElement('div');
    sizeTooltip.className = 'lp-size-tooltip';

    document.body.appendChild(popover);
    document.body.appendChild(dragGhost);
    document.body.appendChild(sizeTooltip);
    domReady = true;
  }

  function placePopover() {
    if (!popover || popover.hidden) return;
    var margin = 8;
    var vw = window.innerWidth || 1024;
    var vh = window.innerHeight || 768;
    var popRect = typeof popover.getBoundingClientRect === 'function' ? popover.getBoundingClientRect() : null;
    var popW = (popRect && popRect.width > 0) ? popRect.width : Math.min(500, Math.max(0, vw - margin * 2));
    var maxLeft = Math.max(margin, vw - popW - margin);
    var anchor = anchorEl || document.querySelector('[data-wb-quick="layout"]');
    if (anchor && typeof anchor.getBoundingClientRect === 'function') {
      var r = anchor.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        var top = Math.min(Math.max(margin, Math.round(r.bottom + 8)), Math.max(margin, vh - 120));
        var desiredLeft = Math.round(r.right - popW);
        var clampedLeft = Math.max(margin, Math.min(desiredLeft, maxLeft));
        popover.style.top = top + 'px';
        popover.style.left = clampedLeft + 'px';
        popover.style.right = 'auto';
        return;
      }
    }
    popover.style.top = '46px';
    popover.style.left = Math.round(maxLeft) + 'px';
    popover.style.right = 'auto';
  }

  function onDocClick(e) {
    if (!isOpen || !popover) return;
    var path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    var trigger = anchorEl || document.querySelector('[data-wb-quick="layout"]');
    var inPopover = path.indexOf(popover) >= 0 || (e.target && popover.contains(e.target));
    var inTrigger = trigger && (path.indexOf(trigger) >= 0 || (e.target && trigger.contains(e.target)));
    if (!inPopover && !inTrigger) close();
  }

  function getPopoverFocusables() {
    if (!popover || popover.hidden) return [];
    return Array.prototype.filter.call(
      popover.querySelectorAll('button:not(:disabled), [tabindex="0"], .lp-preview-pane[tabindex]'),
      function (node) {
        return !node.disabled && !node.closest('[hidden], [inert]');
      }
    );
  }

  function focusPopoverDefault() {
    if (!popover || popover.hidden) return;
    var target = popover.querySelector('.lp-mode-card.is-active:not(:disabled)')
      || popover.querySelector('.lp-mode-card:not(:disabled)')
      || popover;
    if (target && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  }

  function describeFocusedControl() {
    var active = document.activeElement;
    if (!active || !popover || !popover.contains(active)) return null;
    if (active === popover) return { self: true };
    if (active.dataset && active.dataset.vmode) return { selector: '[data-vmode="' + active.dataset.vmode + '"]' };
    if (active.dataset && active.dataset.preset) return { selector: '[data-preset="' + active.dataset.preset + '"]' };
    if (active.dataset && active.dataset.cockpitLayout) return { selector: '[data-cockpit-layout="' + active.dataset.cockpitLayout + '"]' };
    if (active.dataset && active.dataset.rw) return { selector: '[data-rw="' + active.dataset.rw + '"]' };
    if (active.dataset && active.dataset.wz) return { selector: '[data-wz="' + active.dataset.wz + '"]' };
    if (active.dataset && active.dataset.paneId) return { selector: '.lp-preview-pane[data-pane-id="' + active.dataset.paneId + '"]' };
    if (active.id) return { selector: '#' + active.id };
    return null;
  }

  function onKeyDown(e) {
    if (!isOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    var active = document.activeElement;
    var tag = active && active.tagName;
    var isTerminalTextarea = !!(active && active.classList && active.classList.contains('xterm-helper-textarea'));
    if ((tag === 'INPUT' || (tag === 'TEXTAREA' && !isTerminalTextarea)) && !(popover && popover.contains(active))) {
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      var n = parseInt(e.key, 10);
      if (e.key.length === 1 && n >= 1 && n <= 5) {
        e.preventDefault();
        e.stopPropagation();
        var session = focusedSession();
        if (session && typeof session.setStageMode === 'function') {
          session.setStageMode(MODES[n - 1][0]);
          renderPopover();
          var card = popover && popover.querySelector('[data-vmode="' + MODES[n - 1][0] + '"]:not(:disabled)');
          if (card && typeof card.focus === 'function') card.focus({ preventScroll: true });
        } else {
          selectLayout(TILE_LAYOUTS[n - 1].name);
          var preset = popover && popover.querySelector('[data-preset="' + TILE_LAYOUTS[n - 1].name + '"]');
          if (preset && typeof preset.focus === 'function') preset.focus({ preventScroll: true });
        }
        return;
      }
    }
    if (e.key === 'Tab') {
      var items = getPopoverFocusables();
      if (!items.length) return;
      e.preventDefault();
      e.stopPropagation();
      var idx = items.indexOf(active);
      var nextIdx = idx < 0
        ? (e.shiftKey ? items.length - 1 : 0)
        : (idx + (e.shiftKey ? items.length - 1 : 1)) % items.length;
      items[nextIdx].focus({ preventScroll: true });
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      var step = (e.key === 'ArrowLeft' || e.key === 'ArrowUp') ? -1 : 1;
      var group = null;
      if (active && popover && popover.contains(active)) {
        if (active.classList.contains('lp-mode-card')) {
          group = Array.prototype.slice.call(popover.querySelectorAll('.lp-mode-card:not(:disabled)'));
        } else if (active.classList.contains('lp-pill')) {
          var row = active.closest('.lp-params-row, .lp-saved-row');
          if (row) group = Array.prototype.slice.call(row.querySelectorAll('button:not(:disabled)'));
        } else if (active.classList.contains('lp-preview-pane')) {
          group = Array.prototype.slice.call(popover.querySelectorAll('.lp-preview-pane'));
        }
      }
      if (!group || !group.length) {
        group = Array.prototype.slice.call(popover.querySelectorAll('.lp-mode-card:not(:disabled)'));
      }
      if (group.length) {
        e.preventDefault();
        e.stopPropagation();
        var cur = group.indexOf(active);
        var next = cur < 0 ? 0 : (cur + step + group.length) % group.length;
        group[next].focus({ preventScroll: true });
      }
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && (!popover || !popover.contains(e.target))) {
      e.preventDefault();
      e.stopPropagation();
      focusPopoverDefault();
    }
  }

  function open(anchor) {
    if (anchor && anchor.nodeType === 1) anchorEl = anchor;
    if (isOpen) { renderPopover(); placePopover(); focusPopoverDefault(); return; }
    var hasTarget = typeof TerminalTarget !== 'undefined' && Boolean(TerminalTarget.windowId);
    var hasLegacy = typeof state !== 'undefined' && Boolean(state.currentSession) && state.currentWindow != null;
    if (!hasTarget && !hasLegacy && !focusedSession()) {
      if (typeof _showToast === 'function') _showToast('暂无活动窗口', 2000);
      return;
    }
    returnFocusEl = document.activeElement;
    createDOM();
    isOpen = true;
    dirty = false;
    currentLayout = '';
    paneContents = {};
    popover.hidden = false;
    var trigger = anchorEl || document.querySelector('[data-wb-quick="layout"]');
    if (trigger) trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', placePopover);

    renderPopover();
    placePopover();
    focusPopoverDefault();
    if (hasTarget || hasLegacy) {
      fetchData().then(function () {
        if (!isOpen) return;
        renderPopover();
        fetchAllCaptures();
      }).catch(function () {});
    }
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    if (popover) popover.hidden = true;
    var trigger = anchorEl || document.querySelector('[data-wb-quick="layout"]');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', placePopover);

    var prev = returnFocusEl;
    returnFocusEl = null;
    if (prev && prev.isConnected && prev !== document.body && typeof prev.focus === 'function') {
      prev.focus({ preventScroll: true });
    } else {
      var session = focusedSession();
      if (session && typeof session.focus === 'function') session.focus();
    }

    if (dirty && typeof state !== 'undefined') {
      document.dispatchEvent(new CustomEvent('layout-picker-changed'));
    }
  }

  function toggle(anchor) {
    if (anchor && anchor.nodeType === 1) anchorEl = anchor;
    if (isOpen) close(); else open(anchor);
  }

  function workspacePath(path) {
    return Api.workspaceUrl(TerminalTarget.serverId, path);
  }

  function windowPath(path) {
    if (!TerminalTarget.windowId) throw new Error('窗口未就绪');
    return workspacePath('/windows/' + encodeURIComponent(TerminalTarget.windowId) + path);
  }

  function panePath(paneId, path) {
    return workspacePath('/panes/' + encodeURIComponent(paneId) + path);
  }

  function fetchData() {
    if (typeof Api === 'undefined' || !TerminalTarget.windowId) return Promise.resolve();
    return Promise.all([Api.get(windowPath('/panes')), Api.get(windowPath('/layout'))]).then(function (results) {
      panes = ((results[0] && results[0].panes) || []).map(function (p) {
        var g = p.geometry || {};
        return { id: p.id, command: p.command || p.name, active: p.active, x: g.x || 0, y: g.y || 0, width: g.width || 40, height: g.height || 24 };
      });
      var size = results[1] || {};
      winWidth = size.width || 80;
      winHeight = size.height || 24;
    });
  }

  function fetchAllCaptures() {
    if (typeof Api === 'undefined' || !panes.length) return;
    Promise.all(panes.map(function (p) {
      return Api.get(panePath(p.id, '/capture?escape=0')).then(function (r) {
        if (r && r.content) paneContents[p.id] = String(r.content).split('\n').slice(-4).join('\n');
      }).catch(function () {});
    })).then(function () {
      if (isOpen) renderPreview();
    });
  }

  function selectLayout(name) {
    var session = focusedSession();
    if (session && session.stageMode !== 'tile') session.setStageMode('tile');
    currentLayout = name;
    renderPopover();
    if (typeof Api === 'undefined' || !TerminalTarget.windowId) return;
    Api.post(windowPath('/layout'), { layout: name }).then(function () {
      dirty = true;
      return fetchData();
    }).then(function () {
      if (isOpen) { renderPopover(); fetchAllCaptures(); }
    }).catch(function (err) {
      if (typeof _showToast === 'function') _showToast('布局切换失败: ' + (err.message || err), 2500);
    });
  }

  function effectiveStageState() {
    var session = focusedSession();
    if (session && typeof session.getStageViewState === 'function') {
      return { session: session, state: session.getStageViewState() };
    }
    return {
      session: null,
      state: {
        mode: 'tile',
        cockpitLayout: 'right',
        ribbonWidthPct: 68,
        workplaneZoom: 1,
        activePaneId: (panes.find(function (p) { return p.active; }) || panes[0] || {}).id || null,
        paneCount: panes.length,
        panes: panes.map(function (p, i) {
          return { id: p.id, index: i, title: p.command || 'zsh', status: p.active ? 'working' : 'idle', active: Boolean(p.active) };
        }),
      },
    };
  }

  function renderPopover() {
    if (!popover || !isOpen) return;
    var focusDesc = describeFocusedControl();
    var ctx = effectiveStageState();
    var session = ctx.session;
    var st = ctx.state;
    var savedViews = loadSavedViews();
    var pill = function (attrs, act, inner, label) {
      return '<button type="button" class="lp-pill icon-pill' + (act ? ' is-active' : '') + '" ' + attrs + ' title="' + label + '" aria-label="' + label + '" aria-pressed="' + act + '">' + inner + '</button>';
    };
    var radioPill = function (attrs, act, inner, label) {
      return '<button type="button" class="lp-pill icon-pill' + (act ? ' is-active' : '') + '" role="radio" ' + attrs + ' title="' + label + '" aria-label="' + label + '" aria-checked="' + act + '">' + inner + '</button>';
    };

    var paramsHtml = '';
    if (st.mode === 'tile') {
      paramsHtml = TILE_LAYOUTS.map(function (l) {
        return pill('data-preset="' + l.name + '"', currentLayout === l.name, PARAM_ICONS[l.name], l.label);
      }).join('');
    } else if (st.mode === 'cockpit') {
      paramsHtml = '<div style="display:inline-flex;align-items:center;gap:5px;" role="radiogroup" aria-label="侧翼形态">' +
        [['right', '右翼'], ['left', '左翼'], ['both', '双翼']].map(function (item) {
          var s = item[0], lbl = item[1];
          return radioPill('data-cockpit-layout="' + s + '"', st.cockpitLayout === s, PARAM_ICONS[s], lbl);
        }).join('') +
        '<span class="lp-param-sep" aria-hidden="true"></span>' +
        radioPill('data-cockpit-layout="edge"', st.cockpitLayout === 'edge', PARAM_ICONS.edge, '光轨') +
        '</div>';
    } else if (st.mode === 'deck') {
      paramsHtml = '';
    } else if (st.mode === 'ribbon') {
      paramsHtml = [55, 68, 82].map(function (w) {
        return '<button type="button" class="lp-pill' + (st.ribbonWidthPct === w ? ' is-active' : '') + '" data-rw="' + w + '" aria-pressed="' + (st.ribbonWidthPct === w) + '">' + w + '%</button>';
      }).join('');
    } else {
      paramsHtml = [0.75, 1, 1.25].map(function (z) {
        return '<button type="button" class="lp-pill' + (st.workplaneZoom === z ? ' is-active' : '') + '" data-wz="' + z + '" aria-pressed="' + (st.workplaneZoom === z) + '">' + Math.round(z * 100) + '%</button>';
      }).join('') +
        '<button type="button" class="lp-pill icon-only" id="lp-wp-reset" title="重置视角" aria-label="重置视角">' + PARAM_ICONS.reset + '</button>';
    }

    var hasSecondSec = Boolean(paramsHtml) || savedViews.length > 0;
    popover.innerHTML =
      '<div class="lp-sec"><div class="lp-mode-bar"><div class="lp-mode-grid" role="radiogroup" aria-label="视图模式">' +
        MODES.map(function (item) {
          var m = item[0], lbl = item[1], key = item[2];
          var act = st.mode === m;
          var dis = !session && m !== 'tile' ? ' disabled' : '';
          return '<button type="button" class="lp-mode-card' + (act ? ' is-active' : '') + '" role="radio" data-vmode="' + m + '" data-mode="' + m + '" aria-checked="' + act + '" aria-keyshortcuts="' + key + '" title="' + lbl + ' (' + key + ')" aria-label="' + lbl + '"' + dis + '>' + MODE_ICONS[m] + '<span class="lp-mode-label">' + lbl + '</span></button>';
        }).join('') +
      '</div>' +
      '<button type="button" class="lp-pill icon-only lp-save-btn" id="lp-save-view" title="保存视图" aria-label="保存视图">' + PARAM_ICONS.save + '</button>' +
      '</div></div>' +
      (hasSecondSec
        ? '<div class="lp-sec">' +
          (paramsHtml ? '<div class="lp-params-row">' + paramsHtml + '</div>' : '') +
          (savedViews.length ? '<div class="lp-saved-row">' + savedViews.map(function (sv, i) {
            var safeName = escapeHtml(sv.name);
            return '<span class="lp-saved-chip"><button type="button" class="lp-pill lp-saved-apply" data-apply-sv="' + i + '">' + safeName + '</button><button type="button" class="lp-saved-del" data-del-sv="' + i + '" title="删除视图" aria-label="删除 ' + safeName + '">×</button></span>';
          }).join('') + '</div>' : '') +
          '</div>'
        : '') +
      '<div class="lp-sec"><div class="lp-preview-stage" id="lp-preview-stage" aria-label="布局预览"></div></div>';

    popover.querySelectorAll('[data-vmode]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (session && typeof session.setStageMode === 'function') {
          session.setStageMode(b.dataset.vmode);
          renderPopover();
        }
      });
    });
    popover.querySelectorAll('[data-preset]').forEach(function (b) {
      b.addEventListener('click', function () { selectLayout(b.dataset.preset); });
    });
    popover.querySelectorAll('[data-cockpit-layout]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (session && typeof session.setCockpitLayout === 'function') {
          session.setCockpitLayout(b.dataset.cockpitLayout);
          renderPopover();
        }
      });
    });
    popover.querySelectorAll('[data-rw]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (session && typeof session.setRibbonWidthPct === 'function') {
          session.setRibbonWidthPct(Number(b.dataset.rw));
          renderPopover();
        }
      });
    });
    popover.querySelectorAll('[data-wz]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (session && typeof session.setWorkplaneZoom === 'function') {
          session.setWorkplaneZoom(Number(b.dataset.wz));
          renderPopover();
        }
      });
    });
    var resetBtn = popover.querySelector('#lp-wp-reset');
    if (resetBtn) {
      resetBtn.addEventListener('click', function () {
        if (session && typeof session.resetWorkplaneView === 'function') {
          session.resetWorkplaneView();
          renderPopover();
        }
      });
    }
    var saveBtn = popover.querySelector('#lp-save-view');
    if (saveBtn) {
      saveBtn.addEventListener('click', function () {
        var list = loadSavedViews();
        list.push({ name: '视图 ' + (list.length + 1), mode: st.mode, cockpitLayout: st.cockpitLayout, layout: currentLayout || 'main-vertical' });
        persistSavedViews(list);
        renderPopover();
      });
    }
    popover.querySelectorAll('[data-apply-sv]').forEach(function (b) {
      b.addEventListener('click', function () {
        var list = loadSavedViews();
        var sv = list[Number(b.dataset.applySv)];
        if (!sv) return;
        if (sv.mode === 'tile' && sv.layout) selectLayout(sv.layout);
        if (session && typeof session.setStageMode === 'function') {
          if (sv.mode === 'cockpit' && sv.cockpitLayout) session.setCockpitLayout(sv.cockpitLayout);
          else session.setStageMode(sv.mode);
          renderPopover();
        }
      });
    });
    popover.querySelectorAll('[data-del-sv]').forEach(function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        var idx = Number(b.dataset.delSv);
        var list = loadSavedViews();
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return;
        list.splice(idx, 1);
        persistSavedViews(list);
        renderPopover();
      });
    });

    renderPreview();
    if (focusDesc) {
      var restored = focusDesc.self ? popover : popover.querySelector(focusDesc.selector);
      if (restored && !restored.disabled && typeof restored.focus === 'function') {
        restored.focus({ preventScroll: true });
      } else {
        focusPopoverDefault();
      }
    }
  }

  function buildMiniPane(p, idx, opts) {
    opts = opts || {};
    var el = document.createElement('div');
    el.className = 'lp-preview-pane' + (opts.flex ? ' is-flex' : '') + (p.active ? ' is-active' : '');
    el.dataset.paneId = p.id;
    el.dataset.idx = String(idx);
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    var labelText = p.title || p.command || 'zsh';
    el.setAttribute('aria-label', '#' + (idx + 1) + ' ' + labelText);
    var dot = '<span class="lp-pane-dot ' + (p.status || 'idle') + '"></span>';
    var num = '<span class="lp-pane-idx">#' + (idx + 1) + '</span>';
    var cmd = '<span class="lp-pane-cmd">' + escapeHtml(labelText) + '</span>';
    var content = opts.hideBody ? '' : '<div class="lp-pane-content">' + escapeHtml(paneContents[p.id] || '') + '</div>';
    el.innerHTML = '<div class="lp-pane-header">' + dot + num + cmd + '</div>' + content;

    var activatePane = function () {
      var session = focusedSession();
      if (session) {
        session.selectPane?.(p.id);
        renderPopover();
      }
    };
    el.addEventListener('click', activatePane);
    el.addEventListener('keydown', function (e) {
      if (e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      e.stopPropagation();
      activatePane();
    });
    el.addEventListener('dblclick', function () {
      var session = focusedSession();
      if (session) {
        session.selectPane?.(p.id);
      }
      close();
    });
    return el;
  }

  function renderPreview() {
    if (!popover || !isOpen) return;
    var stage = popover.querySelector('#lp-preview-stage');
    if (!stage) return;
    stage.innerHTML = '';

    var ctx = effectiveStageState();
    var st = ctx.state;
    var list = st.panes && st.panes.length ? st.panes : [];
    var active = list.find(function (p) { return p.id === st.activePaneId; }) || list[0];
    if (!active) return;
    var bg = list.filter(function (p) { return p.id !== active.id; });

    if (st.mode === 'deck' && list.length > 1) {
      var deck = document.createElement('div');
      deck.className = 'lp-mini-deck';
      var visibleBack = bg.slice(0, 4).reverse();
      visibleBack.forEach(function (p, i) {
        var depth = visibleBack.length - i;
        var card = buildMiniPane(p, p.index, { hideBody: true });
        card.classList.add('lp-mini-deck-card');
        Object.assign(card.style, { top: (i * 18) + 'px', left: (depth * 10) + 'px', right: (depth * 10) + 'px', bottom: (depth * 4) + 'px', zIndex: String(i + 1) });
        deck.appendChild(card);
      });
      var front = buildMiniPane(active, active.index, { hideBody: false });
      front.classList.add('lp-mini-deck-card', 'is-front');
      front.style.top = (visibleBack.length * 18) + 'px';
      deck.appendChild(front);
      stage.appendChild(deck);
      return;
    }

    if (st.mode === 'cockpit' && list.length > 1) {
      if (st.cockpitLayout === 'edge') {
        var edgeWrap = document.createElement('div');
        edgeWrap.className = 'lp-mini-edge-wrap';
        edgeWrap.appendChild(buildMiniPane(active, active.index, { flex: true }));
        var strip = document.createElement('div');
        strip.className = 'lp-mini-edge-strip';
        bg.forEach(function (p) {
          var seg = document.createElement('button');
          seg.type = 'button';
          seg.className = 'lp-mini-edge-seg ' + (p.status || 'idle');
          seg.title = p.title || p.command || 'zsh';
          seg.addEventListener('click', function (e) {
            e.stopPropagation();
            if (ctx.session) {
              ctx.session.selectPane?.(p.id);
              renderPopover();
            }
          });
          strip.appendChild(seg);
        });
        edgeWrap.appendChild(strip);
        stage.appendChild(edgeWrap);
        return;
      }

      var wrap = document.createElement('div');
      wrap.className = 'lp-mini-cockpit' + (st.cockpitLayout === 'left' ? ' wing-left' : '');
      var mainWrap = document.createElement('div');
      mainWrap.className = 'lp-mini-main';
      mainWrap.appendChild(buildMiniPane(active, active.index, { flex: true }));

      if (st.cockpitLayout === 'both' && bg.length >= 2) {
        var half = Math.ceil(bg.length / 2);
        var lw = document.createElement('div'); lw.className = 'lp-mini-wing is-dual wing-side-left';
        bg.slice(0, half).forEach(function (p) { lw.appendChild(buildMiniPane(p, p.index, { flex: true, hideBody: true })); });
        var rw = document.createElement('div'); rw.className = 'lp-mini-wing is-dual';
        bg.slice(half).forEach(function (p) { rw.appendChild(buildMiniPane(p, p.index, { flex: true, hideBody: true })); });
        wrap.append(lw, mainWrap, rw);
      } else {
        wrap.appendChild(mainWrap);
        if (bg.length) {
          var w = document.createElement('div'); w.className = 'lp-mini-wing';
          bg.forEach(function (p) { w.appendChild(buildMiniPane(p, p.index, { flex: true, hideBody: true })); });
          wrap.appendChild(w);
        }
      }
      stage.appendChild(wrap);
      return;
    }

    if (st.mode === 'ribbon' && list.length > 1) {
      var idx = Math.max(0, list.findIndex(function (p) { return p.id === active.id; }));
      var rib = document.createElement('div');
      rib.className = 'lp-mini-ribbon';
      if (list[idx - 1]) {
        var ls = document.createElement('div'); ls.className = 'lp-mini-ribbon-side is-left';
        ls.appendChild(buildMiniPane(list[idx - 1], list[idx - 1].index, { flex: true, hideBody: true }));
        rib.appendChild(ls);
      }
      var cs = document.createElement('div'); cs.className = 'lp-mini-ribbon-center';
      cs.style.width = Math.round((st.ribbonWidthPct || 68) * 0.72) + '%';
      cs.appendChild(buildMiniPane(active, active.index, { flex: true }));
      rib.appendChild(cs);
      if (list[idx + 1]) {
        var rs = document.createElement('div'); rs.className = 'lp-mini-ribbon-side is-right';
        rs.appendChild(buildMiniPane(list[idx + 1], list[idx + 1].index, { flex: true, hideBody: true }));
        rib.appendChild(rs);
      }
      stage.appendChild(rib);
      return;
    }

    if (st.mode === 'workplane') {
      var wp = document.createElement('div');
      wp.className = 'lp-mini-wp';
      var cols = list.length <= 2 ? Math.max(1, list.length) : 3;
      var rows = Math.max(1, Math.ceil(list.length / cols));
      var padX = 3;
      var padY = 5;
      var gapX = 3;
      var gapY = 5;
      var cellW = (100 - padX * 2 - gapX * (cols - 1)) / cols;
      var cellH = Math.min(44, (100 - padY * 2 - gapY * (rows - 1)) / rows);
      list.forEach(function (p, i) {
        var col = i % cols;
        var row = Math.floor(i / cols);
        var card = buildMiniPane(p, p.index, { hideBody: true });
        card.classList.add('lp-mini-wp-sheet');
        Object.assign(card.style, {
          width: cellW.toFixed(2) + '%',
          height: cellH.toFixed(2) + '%',
          left: (padX + col * (cellW + gapX)).toFixed(2) + '%',
          top: (padY + row * (cellH + gapY)).toFixed(2) + '%',
        });
        wp.appendChild(card);
      });
      stage.appendChild(wp);
      return;
    }

    // Tile mode: proportional tmux geometry with live swap & divider drag
    var canvas = document.createElement('div');
    canvas.className = 'lp-tile-canvas';
    stage.appendChild(canvas);

    var pixW = canvas.clientWidth || 460;
    var pixH = canvas.clientHeight || 198;
    if (panes.length && winWidth > 0 && winHeight > 0) {
      scaleX = pixW / winWidth;
      scaleY = pixH / winHeight;
      paneRects = panes.map(function (p) {
        return { x: p.x * scaleX, y: p.y * scaleY, w: p.width * scaleX, h: p.height * scaleY };
      });
      panes.forEach(function (p, i) {
        var r = paneRects[i];
        var status = st.panes.find(function (sp) { return sp.id === p.id; })?.status || (p.active ? 'working' : 'idle');
        var card = buildMiniPane({ id: p.id, title: p.command || 'zsh', active: p.active || p.id === st.activePaneId, status: status }, i);
        Object.assign(card.style, {
          left: (r.x + 2) + 'px', top: (r.y + 2) + 'px',
          width: Math.max(24, r.w - 4) + 'px', height: Math.max(22, r.h - 4) + 'px',
        });
        card.addEventListener('pointerdown', onTilePanePointerDown);
        canvas.appendChild(card);
      });
      renderTileResizeHandles(canvas);
    } else if (list.length) {
      list.forEach(function (p, i) {
        var cols = list.length > 1 ? 2 : 1;
        var w = Math.floor((pixW - 8) / cols);
        var rows = Math.ceil(list.length / cols);
        var h = Math.floor((pixH - 8) / rows);
        var card = buildMiniPane(p, i);
        Object.assign(card.style, {
          left: (2 + (i % cols) * (w + 4)) + 'px',
          top: (2 + Math.floor(i / cols) * (h + 4)) + 'px',
          width: w + 'px', height: h + 'px',
        });
        canvas.appendChild(card);
      });
    }
  }

  function findPixelBorders(rects) {
    var maxScale = Math.max(scaleX || 4, scaleY || 4);
    var tol = Math.ceil(maxScale * 1.5) + 2;
    var map = {};
    for (var i = 0; i < rects.length; i += 1) {
      for (var j = i + 1; j < rects.length; j += 1) {
        checkBorder(rects[i].x + rects[i].w, rects[j].x, 'vertical', rects[i], rects[j], i, j, map, tol);
        checkBorder(rects[j].x + rects[j].w, rects[i].x, 'vertical', rects[j], rects[i], j, i, map, tol);
        checkBorder(rects[i].y + rects[i].h, rects[j].y, 'horizontal', rects[i], rects[j], i, j, map, tol);
        checkBorder(rects[j].y + rects[j].h, rects[i].y, 'horizontal', rects[j], rects[i], j, i, map, tol);
      }
    }
    return Object.keys(map).map(function (k) {
      var b = map[k];
      return { dir: b.dir, pos: b.pos, start: b.start, end: b.end, leftPanes: Object.keys(b.leftSet).map(Number), rightPanes: Object.keys(b.rightSet).map(Number) };
    });
  }

  function checkBorder(e1, e2, dir, a, b, ia, ib, map, tol) {
    if (Math.abs(e1 - e2) > tol) return;
    var pos = (e1 + e2) / 2;
    var key = dir + ':' + Math.round(pos);
    var start = dir === 'vertical' ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
    var end = dir === 'vertical' ? Math.min(a.y + a.h, b.y + b.h) : Math.min(a.x + a.w, b.x + b.w);
    if (end - start < 2) return;
    if (!map[key]) map[key] = { dir: dir, pos: pos, leftSet: {}, rightSet: {}, start: start, end: end };
    map[key].leftSet[ia] = true;
    map[key].rightSet[ib] = true;
    map[key].start = Math.min(map[key].start, start);
    map[key].end = Math.max(map[key].end, end);
  }

  function renderTileResizeHandles(canvas) {
    var borders = findPixelBorders(paneRects);
    borders.forEach(function (b) {
      var el = document.createElement('div');
      el.className = 'lp-resize-handle ' + b.dir;
      if (b.dir === 'vertical') {
        Object.assign(el.style, { left: (b.pos - 4) + 'px', top: (b.start + 2) + 'px', width: '8px', height: Math.max(4, b.end - b.start - 4) + 'px' });
      } else {
        Object.assign(el.style, { left: (b.start + 2) + 'px', top: (b.pos - 4) + 'px', width: Math.max(4, b.end - b.start - 4) + 'px', height: '8px' });
      }
      el.dataset.border = JSON.stringify(b);
      el.addEventListener('pointerdown', function (e) { onResizeStart(e, canvas); });
      canvas.appendChild(el);
    });
  }

  function onResizeStart(e, canvas) {
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    var handle = e.currentTarget;
    var pointerId = e.pointerId;
    var border = JSON.parse(handle.dataset.border);
    handle.classList.add('active');
    if (pointerId != null && typeof handle.setPointerCapture === 'function') {
      try { handle.setPointerCapture(pointerId); } catch (_) {}
    }
    var startPos = border.dir === 'vertical' ? e.clientX : e.clientY;
    var rects = paneRects.map(function (r) { return { x: r.x, y: r.y, w: r.w, h: r.h }; });
    var delta = 0;

    function syncRatio(cx, cy) {
      var l0 = rects[border.leftPanes[0]], r0 = rects[border.rightPanes[0]];
      if (!l0 || !r0) return;
      var a = border.dir === 'vertical' ? l0.w : l0.h;
      var b = border.dir === 'vertical' ? r0.w : r0.h;
      var pct = Math.max(5, Math.min(95, Math.round((a / Math.max(1, a + b)) * 100)));
      sizeTooltip.textContent = pct + '% | ' + (100 - pct) + '%';
      sizeTooltip.style.display = 'block';
      sizeTooltip.style.left = (cx + 12) + 'px';
      sizeTooltip.style.top = (cy - 26) + 'px';
    }
    syncRatio(e.clientX, e.clientY);

    function onMove(ev) {
      if (pointerId != null && ev.pointerId != null && ev.pointerId !== pointerId) return;
      var cur = border.dir === 'vertical' ? ev.clientX : ev.clientY;
      var raw = cur - startPos;
      var minPx = 18;
      var maxNeg = -Infinity, maxPos = Infinity;
      border.leftPanes.forEach(function (i) { var r = paneRects[i]; maxNeg = Math.max(maxNeg, minPx - (border.dir === 'vertical' ? r.w : r.h)); });
      border.rightPanes.forEach(function (i) { var r = paneRects[i]; maxPos = Math.min(maxPos, (border.dir === 'vertical' ? r.w : r.h) - minPx); });
      delta = Math.max(maxNeg, Math.min(maxPos, raw));
      rects = paneRects.map(function (r) { return { x: r.x, y: r.y, w: r.w, h: r.h }; });
      if (border.dir === 'vertical') {
        border.leftPanes.forEach(function (i) { rects[i].w += delta; });
        border.rightPanes.forEach(function (i) { rects[i].x += delta; rects[i].w -= delta; });
      } else {
        border.leftPanes.forEach(function (i) { rects[i].h += delta; });
        border.rightPanes.forEach(function (i) { rects[i].y += delta; rects[i].h -= delta; });
      }
      canvas.querySelectorAll('.lp-preview-pane').forEach(function (el, i) {
        var r = rects[i];
        if (!r) return;
        el.style.left = (r.x + 2) + 'px';
        el.style.top = (r.y + 2) + 'px';
        el.style.width = Math.max(24, r.w - 4) + 'px';
        el.style.height = Math.max(22, r.h - 4) + 'px';
      });
      syncRatio(ev.clientX, ev.clientY);
    }

    var finished = false;
    function cleanup() {
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onCancel, true);
      if (pointerId != null && typeof handle.releasePointerCapture === 'function') {
        try {
          if (!handle.hasPointerCapture || handle.hasPointerCapture(pointerId)) {
            handle.releasePointerCapture(pointerId);
          }
        } catch (_) {}
      }
      handle.classList.remove('active');
      sizeTooltip.style.display = 'none';
    }

    function onCancel(ev) {
      if (finished || (pointerId != null && ev.pointerId != null && ev.pointerId !== pointerId)) return;
      finished = true;
      cleanup();
      renderPreview();
    }

    function onUp(ev) {
      if (finished || (pointerId != null && ev.pointerId != null && ev.pointerId !== pointerId)) return;
      finished = true;
      cleanup();
      if (!delta || typeof Api === 'undefined') return;
      var ops = [];
      var didH = false, didV = false;
      panes.forEach(function (p, i) {
        var dCols = Math.round(rects[i].w / scaleX) - p.width;
        var dRows = Math.round(rects[i].h / scaleY) - p.height;
        if (dCols !== 0 && !didH) {
          didH = true;
          ops.push(Api.post(panePath(p.id, '/resize'), { direction: dCols > 0 ? 'R' : 'L', amount: Math.abs(dCols) }));
        }
        if (dRows !== 0 && !didV) {
          didV = true;
          ops.push(Api.post(panePath(p.id, '/resize'), { direction: dRows > 0 ? 'D' : 'U', amount: Math.abs(dRows) }));
        }
      });
      if (ops.length) {
        dirty = true;
        Promise.all(ops).then(fetchData).then(renderPreview).catch(function () {});
      }
    }

    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onCancel, true);
  }

  function onTilePanePointerDown(e) {
    var paneEl = e.currentTarget;
    var idx = parseInt(paneEl.dataset.idx, 10);
    var startX = e.clientX, startY = e.clientY;
    var moved = false;
    paneEl.setPointerCapture?.(e.pointerId);

    function onMove(ev) {
      if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 5) {
        moved = true;
        paneEl.classList.add('dragging');
        dragGhost.textContent = '#' + (idx + 1) + ' ' + ((panes[idx] && panes[idx].command) || 'zsh');
        dragGhost.style.display = 'block';
      }
      if (!moved) return;
      dragGhost.style.left = (ev.clientX - 20) + 'px';
      dragGhost.style.top = (ev.clientY - 14) + 'px';
      popover.querySelectorAll('.lp-preview-pane').forEach(function (other) {
        other.classList.remove('drag-over');
        if (other === paneEl) return;
        var r = other.getBoundingClientRect();
        if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
          other.classList.add('drag-over');
        }
      });
    }

    function onUp() {
      paneEl.removeEventListener('pointermove', onMove);
      paneEl.removeEventListener('pointerup', onUp);
      paneEl.removeEventListener('pointercancel', onUp);
      paneEl.classList.remove('dragging');
      dragGhost.style.display = 'none';
      if (!moved) return;
      var target = null;
      popover.querySelectorAll('.lp-preview-pane').forEach(function (other) {
        if (other !== paneEl && other.classList.contains('drag-over')) target = parseInt(other.dataset.idx, 10);
        other.classList.remove('drag-over');
      });
      if (target !== null && panes[idx] && panes[target] && typeof Api !== 'undefined') {
        Api.post(panePath(panes[idx].id, '/swap'), { target: panes[target].id })
          .then(function () { dirty = true; return fetchData(); })
          .then(function () { if (isOpen) renderPreview(); })
          .catch(function () {});
      }
    }

    paneEl.addEventListener('pointermove', onMove);
    paneEl.addEventListener('pointerup', onUp);
    paneEl.addEventListener('pointercancel', onUp);
  }

  return { open: open, close: close, toggle: toggle };
})();
