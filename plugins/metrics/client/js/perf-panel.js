// Perf panel — Observatory layout.
// Self-managing: polls only while its DOM root exists.
var PerfPanel = (function () {
  var POLL_MS = 2000;
  var HISTORY_POLL_MS = 4000;
  var DEFAULT_RANGE = 60; // seconds

  var U = window.PerfUtils;
  var fmtBytes   = U.fmtBytes;
  var fmtBps     = U.fmtBps;
  var fmtUptime  = U.fmtUptime;
  var fmtPercent = U.fmtPercent;
  var colorFor   = U.colorFor;

  var state = {
    range: DEFAULT_RANGE,
    snapshot: null,
    snapError: null,
    history: { points: [] },
    drilldown: new Map(),      // windowKey → { ts, procs }
    openDrilldowns: new Set(), // windowKey currently expanded
    timers: { snap: null, hist: null },
    inFlight: { snap: false, hist: false },
    serverId: null,
    mode: null,
    mountSeq: 0,
    pendingPaint: false,
  };
  var mountSeq = 0;
  var histReqSeq = 0;
  var drillTokens = new Map();
  var visibilityBound = false;
  var selectionBound = false;
  var telemetryModeUnsub = null;

  function currentServerId() {
    if (window.Api && typeof window.Api.activeServerId === 'function') {
      return window.Api.activeServerId() || 'local';
    }
    return 'local';
  }

  function isDocumentHidden() {
    if (typeof document === 'undefined' || !document) return false;
    if (document.visibilityState === 'hidden') return true;
    if (document.hidden !== true) return false;
    if (document.visibilityState !== 'prerender') return true;
    return Object.prototype.hasOwnProperty.call(document, 'hidden');
  }

  function escapeHtml(s) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function hasCapability(snapshot, name) {
    return !snapshot.capabilities || snapshot.capabilities[name] !== false;
  }

  // === Skeleton ===
  function panelMode() {
    return 'performance';
  }

  /**
   * Renders the machine performance dashboard skeleton cleanly without
   * legacy Claude/Codex sections (which moved to AgentHub).
   */
  function renderSkeleton() {
    return '<div id="perf-panel" class="pp-card">'
      + '<div class="section pp-section-single"><span class="ms-badge" id="pp-badge-perf" hidden></span>'
      + '<div id="perf-view-root"><div class="pp-loading">加载机器与窗口性能…</div></div></div>'
      + '</div>';
  }

  // === Renderers (filled in by Tasks 8–12) ===
  function renderDiskKpi(disks, capabilities) {
    var count = disks.length;
    var tipParts = [];
    var rows = disks.map(function(d) {
      var pct = Number.isFinite(Number(d.percent)) ? Number(d.percent) : 0;
      var color = pct >= 95 ? 'var(--accent-red)' : pct >= 80 ? 'var(--accent-yellow)' : 'var(--accent-green)';
      var ioParts = [];
      if (capabilities.diskIoPerDevice === false) {
        ioParts.push('I/O —（仅提供整机吞吐）');
      } else {
        if (d.readBps > 100) ioParts.push('R ' + U.fmtBps(d.readBps));
        if (d.writeBps > 100) ioParts.push('W ' + U.fmtBps(d.writeBps));
      }
      var ioLine = ioParts.join(' · ') || 'I/O 0 B/s';
      var rowTip = d.mount + ' ' + pct + '% · ' + ioLine;
      tipParts.push(rowTip);
      return '<div class="pp-disk-row" title="' + escapeHtml(rowTip) + '">' +
        '<div class="pp-disk-head">' +
          '<span class="pp-disk-mount">' + escapeHtml(d.mount) + '</span>' +
          '<span class="pp-disk-pct">' + pct + '%</span>' +
        '</div>' +
        '<div class="pp-disk-bar" aria-hidden="true"><div class="pp-disk-fill" style="width:' + pct + '%;background:' + color + '"></div></div>' +
        '<div class="pp-disk-io">' + escapeHtml(ioLine) + '</div>' +
      '</div>';
    }).join('');
    var diskTip = count > 0
      ? ('磁盘 (' + count + ' 个挂载点) · ' + tipParts.join(' | '))
      : '磁盘 · 0 个挂载点';
    return '<div class="pp-kpi pp-kpi-disk" data-disk-count="' + count + '" title="' + escapeHtml(diskTip) + '">' +
      '<div class="pp-kpi-row">' +
        '<span class="pp-kpi-label">磁盘</span>' +
        '<span class="pp-kpi-count">' + count + ' 个挂载点</span>' +
      '</div>' +
      '<div class="pp-disk-list">' + rows + '</div>' +
    '</div>';
  }

  var RANGE_OPTIONS = [{ v: 60, l: '1分' }, { v: 600, l: '10分' }, { v: 3600, l: '1小时' }];
  var TELEMETRY_MODE_OPTIONS = [
    { id: 'standard', label: '常规双值' },
    { id: 'single', label: '极简单值' },
    { id: 'hot-only', label: '仅异常' },
    { id: 'off', label: '关闭' },
  ];

  function getTelemetryApi() {
    var pt = window.PerfTelemetry;
    if (!pt || typeof pt.getMode !== 'function' || typeof pt.setMode !== 'function') return null;
    return pt;
  }

  function renderTelemetryModeControl() {
    var pt = getTelemetryApi();
    if (!pt) return '';
    var current = pt.getMode();
    var html = '<div class="pp-telemetry-mode" role="group" aria-label="终端实时显示">';
    html += '<span class="pp-telemetry-mode-lbl">终端实时显示</span>';
    html += '<div class="pp-range pp-telemetry-mode-group">';
    TELEMETRY_MODE_OPTIONS.forEach(function (opt) {
      var active = opt.id === current;
      html += '<button type="button" class="pp-tm-btn' + (active ? ' pp-active' : '') + '" data-perf-mode="' + opt.id + '" aria-pressed="' + (active ? 'true' : 'false') + '">' + opt.label + '</button>';
    });
    html += '</div></div>';
    return html;
  }

  function syncTelemetryModeButtons(root) {
    var pt = getTelemetryApi();
    if (!pt) return;
    var current = pt.getMode();
    (root || document).querySelectorAll('.pp-tm-btn[data-perf-mode]').forEach(function (btn) {
      var active = btn.getAttribute('data-perf-mode') === current;
      btn.classList.toggle('pp-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function bindTelemetryModeButtons(root) {
    (root || document).querySelectorAll('.pp-tm-btn[data-perf-mode]').forEach(function (btn) {
      if (btn._ppTelemetryModeBound) return;
      btn._ppTelemetryModeBound = true;
      btn.addEventListener('click', function (e) {
        var nextMode = e.currentTarget.getAttribute('data-perf-mode');
        var pt = getTelemetryApi();
        if (!nextMode || !pt) return;
        pt.setMode(nextMode);
        syncTelemetryModeButtons(root);
      });
    });
  }

  function onTelemetryModeChange() {
    syncTelemetryModeButtons(document.getElementById('perf-view-root'));
  }
  var TABLE_HEAD_HTML =
    '<div class="pp-wt-head">' +
      '<span>名称</span><span class="pp-r">CPU</span><span>CPU 趋势</span>' +
      '<span class="pp-r">内存</span><span class="pp-r">IO</span><span class="pp-r">进程</span><span></span>' +
    '</div>';

  function renderHdrLeft(s, alerts) {
    var t = s.total;
    var alertPill = '';
    if (alerts.critical.length > 0) {
      alertPill = '<div class="pp-alert"><span class="pp-alert-dot"></span>' + escapeHtml(alerts.critical.length + ' 项告警 · ' + alerts.critical[0].message) + '</div>';
    }
    return '  <div class="pp-host-badge"><span class="pp-pulse" aria-hidden="true"></span><span class="pp-host">' + escapeHtml(t.hostname) + '</span><span class="pp-host-meta">' + t.cpuCount + ' 核 · 负载 ' + t.load1.toFixed(2) + ' · 运行 ' + U.fmtUptime(t.uptime) + '</span></div>' + alertPill;
  }

  function renderKpisInner(s) {
    var t = s.total;
    var capabilities = s.capabilities || {};
    var cpuMachinePct = Number.isFinite(t.systemCpuPercent) ? t.systemCpuPercent : null;
    var memPct = t.systemMemTotal > 0 ? (t.systemMemUsed / t.systemMemTotal) * 100 : 0;

    var historyTotals = (state.history.points || []);
    var sparkCpu = historyTotals.map(function (p) { return p.total.cpu / 100; });
    var sparkMem = historyTotals.map(function (p) { return p.total.mem / t.systemMemTotal; });
    var sparkIo  = historyTotals.map(function (p) { return p.total.io; });
    var ioCurrent = Number.isFinite(t.systemDiskIoBps)
      ? t.systemDiskIoBps
      : (sparkIo.length ? sparkIo[sparkIo.length - 1] : null);

    function kpi(cls, label, valueText, unit, sub, sparkValues, color, bar) {
      var sp = sparkValues && sparkValues.length ? U.sparkPath(sparkValues, 160, 32, { pad: 2 }) : null;
      var spId = 'pp-sg-' + cls;
      var spSvg = sp ? '<svg viewBox="0 0 160 32" preserveAspectRatio="none" class="pp-kpi-spark" aria-hidden="true"><defs><linearGradient id="' + spId + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + color + '" stop-opacity=".4"/><stop offset="100%" stop-color="' + color + '" stop-opacity="0"/></linearGradient></defs><path d="' + sp.fill + '" fill="url(#' + spId + ')"/><path d="' + sp.line + '" fill="none" stroke="' + color + '" stroke-width="1.6"/></svg>' : '';
      var pctWidth = bar != null ? Math.max(0, Math.min(100, Number(bar) || 0)) : null;
      var barHtml = pctWidth != null ? '<div class="pp-kpi-bar" aria-hidden="true"><div style="width:' + pctWidth + '%;background:' + color + '"></div></div>' : '';
      var valWithUnit = unit ? (unit === '%' ? valueText + '%' : valueText + ' ' + unit) : valueText;
      var tip = label + ' ' + valWithUnit + (sub ? ' · ' + sub : '');
      return '<div class="pp-kpi pp-kpi-' + cls + '" title="' + escapeHtml(tip) + '">' +
        '<div class="pp-kpi-row"><span class="pp-kpi-label">' + label + '</span></div>' +
        '<div class="pp-kpi-value">' + valueText + '<span class="pp-kpi-unit">' + unit + '</span></div>' +
        '<div class="pp-kpi-sub">' + escapeHtml(sub) + '</div>' +
        spSvg + barHtml +
        '</div>';
    }

    var html = '';
    html += kpi('cpu', 'CPU', cpuMachinePct == null ? '—' : cpuMachinePct.toFixed(0), cpuMachinePct == null ? '' : '%',
                '整机 · tmux ' + t.windowCpuPercent.toFixed(0) + '% / ' + (t.cpuCount * 100) + '%',
                sparkCpu, 'var(--accent-red)', cpuMachinePct);
    var memSub = U.fmtBytes(t.systemMemUsed) + ' / ' + U.fmtBytes(t.systemMemTotal);
    if (Number.isFinite(t.systemMemCached)) memSub += ' · 缓存 ' + U.fmtBytes(t.systemMemCached);
    if (t.systemMemoryMetric === 'os-free-fallback') memSub += ' · 估算值';
    html += kpi('mem',  '内存', memPct.toFixed(0), '%', memSub,
                sparkMem, 'var(--accent-blue)', memPct);
    var ioText = ioCurrent == null ? ['—', ''] : [U.fmtBps(ioCurrent).split(' ')[0], U.fmtBps(ioCurrent).split(' ').slice(1).join(' ')];
    html += kpi('io', '磁盘 IO', ioText[0], ioText[1],
                ioCurrent == null ? '当前平台不可用' : '整机磁盘吞吐', sparkIo, 'var(--accent-yellow)', null);
    html += renderDiskKpi(s.disks || [], capabilities);
    return html;
  }

  function renderHero(s, alerts) {
    var html = '<div class="pp-hdr">';
    html += '<div class="pp-hdr-l">' + renderHdrLeft(s, alerts) + '</div>';
    html += '<div class="pp-hdr-r">' + renderTelemetryModeControl() + '<div class="pp-range" role="group" aria-label="统计时间范围">';
    RANGE_OPTIONS.forEach(function (r) {
      var active = r.v === state.range;
      html += '<button type="button" class="pp-rb' + (active ? ' pp-active' : '') + '" data-range="' + r.v + '" aria-pressed="' + (active ? 'true' : 'false') + '">' + r.l + '</button>';
    });
    html += '</div></div>';
    html += '</div>';
    html += '<div class="pp-kpis pp-kpi-strip" role="region" aria-label="核心性能指标">' + renderKpisInner(s) + '</div>';
    return html;
  }

  function renderPressureList(s) {
    var t = s.total;
    var processIoAvailable = hasCapability(s, 'processIo');
    var items = [];
    (s.windows || []).forEach(function (w) {
      items.push({
        key: w.session + '|' + w.windowIndex,
        name: w.session + ':' + w.windowIndex + ' ' + w.windowName,
        ext: false,
        cpu: w.cpuPercent,
        mem: w.memBytes,
        io: w.ioBps,
        procs: w.procCount,
        score: U.pressureScore({ cpuPercent: w.cpuPercent, memBytes: w.memBytes, ioBps: w.ioBps }, t, s.capabilities),
      });
    });
    (s.external || []).forEach(function (e) {
      items.push({
        key: 'sys|' + e.comm,
        name: e.comm,
        ext: true,
        cpu: e.cpuPercent,
        mem: e.memBytes,
        io: e.ioBps,
        procs: e.procCount,
        score: U.pressureScore({ cpuPercent: e.cpuPercent, memBytes: e.memBytes, ioBps: e.ioBps }, t, s.capabilities),
      });
    });
    items.sort(function (a, b) { return b.score - a.score; });
    items = items.slice(0, 5);
    if (items.length === 0) return '<div class="pp-empty">暂无活跃窗口</div>';

    return items.map(function (it, i) {
      return '<div class="pp-pr-row" data-rank="' + (i + 1) + '">' +
        '<span class="pp-pr-rank">' + (i + 1) + '</span>' +
        '<div class="pp-pr-main">' +
          '<div class="pp-pr-name">' + escapeHtml(it.name) + '<span class="pp-pr-tag' + (it.ext ? ' pp-pr-tag-ext' : '') + '">' + (it.ext ? '系统' : 'tmux') + '</span></div>' +
          '<div class="pp-pr-metrics">' +
            '<span class="pp-pr-m"><span class="pp-sw" style="background:var(--accent-red)"></span>' + it.cpu.toFixed(0) + '% CPU</span>' +
            '<span class="pp-pr-m"><span class="pp-sw" style="background:var(--accent-blue)"></span>' + U.fmtBytes(it.mem) + '</span>' +
            '<span class="pp-pr-m"><span class="pp-sw" style="background:var(--accent-yellow)"></span>' + (processIoAvailable ? U.fmtBps(it.io) : 'IO —') + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="pp-pr-score"><div class="pp-pr-score-num">' + it.score.toFixed(1) + '</div><div class="pp-pr-score-lbl">压力分</div></div>' +
      '</div>';
    }).join('');
  }
  function renderTrendChart() {
    var pts = (state.history && state.history.points) || [];
    if (pts.length === 0) {
      return '<svg viewBox="0 0 540 200" preserveAspectRatio="none" class="pp-trend-svg"><text x="270" y="100" text-anchor="middle" fill="var(--text-muted)" font-size="12">采样中…</text></svg>';
    }
    var t = (state.snapshot && state.snapshot.total) || {};
    var memMax = t.systemMemTotal || 1;
    var ioPeak = Math.max(1, Math.max.apply(null, pts.map(function (p) { return p.total.io; })));

    var series = [
      { color: 'var(--accent-red)',    name: 'cpu', values: pts.map(function (p) { return p.total.cpu / 100; }) },
      { color: 'var(--accent-blue)',   name: 'mem', values: pts.map(function (p) { return p.total.mem / memMax; }) },
      { color: 'var(--accent-yellow)', name: 'io',  values: pts.map(function (p) { return p.total.io / ioPeak; }) },
    ];

    var W = 540, H = 200;
    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" class="pp-trend-svg">';
    for (var i = 1; i < 4; i++) {
      var y = (H / 4) * i;
      svg += '<line x1="0" y1="' + y + '" x2="' + W + '" y2="' + y + '" stroke="var(--border-subtle)" stroke-dasharray="2,4" opacity=".5"/>';
    }
    series.forEach(function (s, idx) {
      var p = U.sparkPath(s.values, W, H, { pad: 8 });
      var gid = 'pp-tg-' + idx;
      svg += '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + s.color + '" stop-opacity=".22"/><stop offset="100%" stop-color="' + s.color + '" stop-opacity="0"/></linearGradient></defs>';
      svg += '<path d="' + p.fill + '" fill="url(#' + gid + ')"/>';
      svg += '<path d="' + p.line + '" fill="none" stroke="' + s.color + '" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>';
    });
    svg += '</svg>';
    return svg;
  }
  function buildTableRows(s) {
    var processIoAvailable = hasCapability(s, 'processIo');
    var rows = [];
    (s.windows || []).forEach(function (w) {
      rows.push({
        key: w.session + '|' + w.windowIndex,
        session: w.session,
        windowIndex: w.windowIndex,
        label: w.windowName,
        sLabel: w.session + ':' + w.windowIndex,
        ext: false,
        cpu: w.cpuPercent, mem: w.memBytes, io: w.ioBps, procs: w.procCount,
      });
    });
    (s.external || []).forEach(function (e) {
      rows.push({
        key: 'sys|' + e.comm,
        label: e.comm, sLabel: '[sys]', ext: true,
        cpu: e.cpuPercent, mem: e.memBytes, io: e.ioBps, procs: e.procCount,
      });
    });
    rows.sort(function (a, b) { return b.cpu - a.cpu; });
    if (rows.length === 0) return [];

    var maxMem = Math.max.apply(null, rows.map(function (r) { return r.mem; })) || 1;
    var maxIO = Math.max.apply(null, rows.map(function (r) { return r.io; })) || 1;
    // Per-key recent history from state.history.points
    var perKeyHist = {};
    (state.history.points || []).forEach(function (p) {
      (p.top || []).forEach(function (e) {
        if (!perKeyHist[e.key]) perKeyHist[e.key] = [];
        perKeyHist[e.key].push(e.cpu);
      });
    });

    return rows.map(function (r) {
      var color = U.colorFor(r.key);
      var hist = perKeyHist[r.key] || [];
      var sp = hist.length >= 2 ? U.sparkPath(hist.slice(-20), 90, 22, { pad: 2 }) : null;
      var cpuCls = r.cpu >= 200 ? 'pp-hi' : r.cpu >= 80 ? 'pp-warn' : '';
      var summaryHtml =
        '<div class="pp-wt-name"><span class="pp-wt-icn" style="background:' + color + '"></span>' +
          '<span class="pp-wt-txt">' + (r.ext ? '<span class="pp-wt-sess">[系统]</span>' : '<span class="pp-wt-sess">' + escapeHtml(r.sLabel) + '</span>') + escapeHtml(r.label) + '</span></div>' +
        '<div class="pp-wt-cpu-val ' + cpuCls + '">' + r.cpu.toFixed(0) + '%</div>' +
        (sp ? '<svg class="pp-wt-spark" viewBox="0 0 90 22" preserveAspectRatio="none"><path d="' + sp.line + '" fill="none" stroke="' + color + '" stroke-width="1.4"/></svg>' : '<span class="pp-wt-spark">—</span>') +
        '<div class="pp-wt-bar" data-l="内存"><div class="pp-wt-tr"><div class="pp-wt-fl" style="width:' + Math.min(100, (r.mem / maxMem) * 100) + '%;background:var(--accent-blue)"></div></div><span class="pp-wt-lbl">' + U.fmtBytes(r.mem) + '</span></div>' +
        '<div class="pp-wt-bar" data-l="IO"><div class="pp-wt-tr"><div class="pp-wt-fl" style="width:' + (processIoAvailable ? Math.min(100, (r.io / maxIO) * 100) : 0) + '%;background:var(--accent-yellow)"></div></div><span class="pp-wt-lbl">' + (processIoAvailable ? U.fmtBps(r.io) : '—') + '</span></div>' +
        '<span class="pp-wt-procs">' + r.procs + '</span>' +
        (r.ext ? '<span class="pp-wt-arrow" aria-hidden="true"></span>' : '<span class="pp-wt-arrow" aria-hidden="true">›</span>');
      return {
        key: r.key,
        ext: r.ext,
        session: r.session,
        windowIndex: r.windowIndex,
        summaryHtml: summaryHtml,
      };
    });
  }

  function renderDrill(procs) {
    procs = procs || [];
    if (procs.length === 0) {
      return '<div class="pp-wt-drill"><div class="pp-empty">暂无进程详情</div></div>';
    }
    var rows = procs.map(function (p) {
      var cmdline = p.cmdline || '';
      return '<tr>' +
        '<td class="pp-wt-pid">' + escapeHtml(p.pid) + '</td>' +
        '<td>' + escapeHtml(p.comm || '') + '</td>' +
        '<td class="pp-r">' + fmtPercent(p.cpuPercent || 0) + '</td>' +
        '<td class="pp-r">' + fmtBytes(p.memBytes || 0) + '</td>' +
        '<td class="pp-wt-cmd" title="' + escapeHtml(cmdline) + '">' + escapeHtml(cmdline) + '</td>' +
      '</tr>';
    }).join('');
    return '<div class="pp-wt-drill"><div class="pp-wt-drill-scroll">' +
      '<table><thead><tr><th>PID</th><th>进程</th><th class="pp-r">CPU</th><th class="pp-r">内存</th><th>命令</th></tr></thead><tbody>' + rows + '</tbody></table>' +
    '</div></div>';
  }

  function setDrill(row, html) {
    var open = row.querySelector('.pp-wt-drill');
    if (open) open.remove();
    row.insertAdjacentHTML('beforeend', html);
    row.classList.add('is-open');
    row.setAttribute('aria-expanded', 'true');
  }

  function findWindowRow(key) {
    var root = document.getElementById('perf-view-root');
    if (!root) return null;
    var rows = root.querySelectorAll('.pp-wt-row');
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute('data-key') === key) return rows[i];
    }
    return null;
  }

  function toggleRow(row) {
    var key = row.getAttribute('data-key') || '';
    var open = row.querySelector('.pp-wt-drill');
    if (open) {
      open.remove();
      row.classList.remove('is-open');
      row.setAttribute('aria-expanded', 'false');
      if (key) {
        state.openDrilldowns.delete(key);
        drillTokens.delete(key);
      }
      return;
    }

    if (!key || key.indexOf('sys|') === 0) return;

    var cached = state.drilldown.get(key);
    if (cached && Date.now() - cached.ts < 5000) {
      state.openDrilldowns.add(key);
      setDrill(row, renderDrill(cached.procs));
      return;
    }

    var session = row.getAttribute('data-session');
    var windowIndex = row.getAttribute('data-windowindex');
    if (!session || windowIndex == null) return;

    var token = Date.now() + ':' + Math.random();
    var seq = mountSeq;
    var reqServerId = state.serverId;
    state.openDrilldowns.add(key);
    drillTokens.set(key, token);
    setDrill(row, '<div class="pp-wt-drill"><div class="pp-loading">加载进程详情…</div></div>');
    api.get('/api/perf/drilldown?session=' + encodeURIComponent(session) + '&windowIndex=' + encodeURIComponent(windowIndex))
      .then(function (resp) {
        if (seq !== mountSeq) return;
        if (drillTokens.get(key) !== token) return;
        drillTokens.delete(key);
        if (reqServerId !== currentServerId() || !state.openDrilldowns.has(key)) return;
        var liveRow = findWindowRow(key);
        if (!liveRow) return;
        if (!resp || !resp.success) {
          setDrill(liveRow, '<div class="pp-wt-drill"><div class="pp-empty">进程详情加载失败</div></div>');
          return;
        }
        var procs = (resp.data && resp.data.procs) || [];
        state.drilldown.set(key, { ts: Date.now(), procs: procs });
        setDrill(liveRow, renderDrill(procs));
      })
      .catch(function () {
        if (seq !== mountSeq) return;
        if (drillTokens.get(key) !== token) return;
        drillTokens.delete(key);
        if (reqServerId !== currentServerId() || !state.openDrilldowns.has(key)) return;
        var liveRow = findWindowRow(key);
        if (!liveRow) return;
        setDrill(liveRow, '<div class="pp-wt-drill"><div class="pp-empty">进程详情加载失败</div></div>');
      });
  }

  function bindWindowRow(row) {
    if (!row || row._ppRowBound) return;
    row._ppRowBound = true;
    row.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('.pp-wt-drill')) return;
      toggleRow(row);
    });
    row.addEventListener('keydown', function (e) {
      if (e.target !== row) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleRow(row);
      }
    });
  }

  function updateRowSummary(rowEl, summaryHtml) {
    var drill = null;
    for (var i = 0; i < rowEl.children.length; i++) {
      if (rowEl.children[i].classList && rowEl.children[i].classList.contains('pp-wt-drill')) {
        drill = rowEl.children[i];
        break;
      }
    }
    var child = rowEl.firstChild;
    while (child) {
      var next = child.nextSibling;
      if (child !== drill) rowEl.removeChild(child);
      child = next;
    }
    rowEl.insertAdjacentHTML('afterbegin', summaryHtml);
  }

  function restoreFocus(el) {
    if (!el || !el.isConnected || document.activeElement === el || typeof el.focus !== 'function') return;
    try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); }
  }

  function reconcileWindowTable(wtCard, s, externalFocusedKey) {
    if (!wtCard) return;
    var activeEl = document.activeElement;
    var focusedInsideCard = Boolean(activeEl && wtCard.contains(activeEl));
    var focusedRowKey = externalFocusedKey || null;
    if (!focusedRowKey && focusedInsideCard) {
      var focusedRow = activeEl.closest ? activeEl.closest('.pp-wt-row') : null;
      if (focusedRow && activeEl === focusedRow) {
        focusedRowKey = focusedRow.getAttribute('data-key');
      }
    }

    var existingByKey = new Map();
    var existingHead = null;
    var existingEmpty = null;
    for (var i = 0; i < wtCard.children.length; i++) {
      var ch = wtCard.children[i];
      if (!ch.classList) continue;
      if (ch.classList.contains('pp-wt-row')) {
        var k = ch.getAttribute('data-key');
        if (k) {
          existingByKey.set(k, ch);
          if (ch.getAttribute('aria-expanded') === 'true' || ch.querySelector('.pp-wt-drill')) {
            state.openDrilldowns.add(k);
          }
        }
      } else if (ch.classList.contains('pp-wt-head')) {
        existingHead = ch;
      } else if (ch.classList.contains('pp-empty')) {
        existingEmpty = ch;
      }
    }

    var models = buildTableRows(s);
    if (models.length === 0) {
      if (existingHead) existingHead.remove();
      existingByKey.forEach(function (el) { el.remove(); });
      state.openDrilldowns.clear();
      drillTokens.clear();
      if (!existingEmpty) {
        wtCard.insertAdjacentHTML('beforeend', '<div class="pp-empty">暂无活动 tmux 窗口</div>');
      }
      return;
    }

    if (existingEmpty) existingEmpty.remove();
    if (!existingHead) {
      wtCard.insertAdjacentHTML('beforeend', TABLE_HEAD_HTML);
      existingHead = wtCard.lastElementChild;
    }

    var nextKeys = new Set();
    models.forEach(function (m) { nextKeys.add(m.key); });
    existingByKey.forEach(function (el, k) {
      if (!nextKeys.has(k)) {
        el.remove();
        state.openDrilldowns.delete(k);
        drillTokens.delete(k);
      }
    });
    Array.from(state.openDrilldowns).forEach(function (k) {
      if (!nextKeys.has(k)) {
        state.openDrilldowns.delete(k);
        drillTokens.delete(k);
      }
    });

    var nextRowByKey = new Map();
    var orderedRows = models.map(function (m) {
      var rowEl = existingByKey.get(m.key);
      if (rowEl) {
        updateRowSummary(rowEl, m.summaryHtml);
        if (!m.ext) {
          rowEl.setAttribute('data-session', m.session);
          rowEl.setAttribute('data-windowindex', String(m.windowIndex));
          bindWindowRow(rowEl);
        }
      } else {
        rowEl = document.createElement('div');
        rowEl.setAttribute('data-key', m.key);
        if (m.ext) {
          rowEl.className = 'pp-wt-row pp-wt-row-sys';
        } else {
          rowEl.className = 'pp-wt-row is-expandable';
          rowEl.setAttribute('tabindex', '0');
          rowEl.setAttribute('role', 'button');
          rowEl.setAttribute('aria-expanded', 'false');
          rowEl.setAttribute('data-session', m.session);
          rowEl.setAttribute('data-windowindex', String(m.windowIndex));
        }
        rowEl.innerHTML = m.summaryHtml;
        if (!m.ext) bindWindowRow(rowEl);
      }

      if (!m.ext && state.openDrilldowns.has(m.key)) {
        if (!rowEl.querySelector('.pp-wt-drill')) {
          var cached = state.drilldown.get(m.key);
          if (cached) {
            setDrill(rowEl, renderDrill(cached.procs));
          } else if (drillTokens.has(m.key)) {
            setDrill(rowEl, '<div class="pp-wt-drill"><div class="pp-loading">加载进程详情…</div></div>');
          } else {
            state.openDrilldowns.delete(m.key);
          }
        } else {
          rowEl.classList.add('is-open');
          rowEl.setAttribute('aria-expanded', 'true');
        }
      }

      nextRowByKey.set(m.key, rowEl);
      return rowEl;
    });

    var cursor = existingHead.nextSibling;
    for (var idx = 0; idx < orderedRows.length; idx++) {
      var target = orderedRows[idx];
      if (target === cursor) {
        cursor = cursor.nextSibling;
      } else {
        wtCard.insertBefore(target, cursor);
      }
    }

    if (focusedRowKey) {
      restoreFocus(nextRowByKey.get(focusedRowKey));
    } else if (focusedInsideCard) {
      restoreFocus(activeEl);
    }
  }

  function bindRangeButtons(root) {
    (root || document).querySelectorAll('.pp-rb[data-range]').forEach(function (b) {
      if (b._ppRangeBound) return;
      b._ppRangeBound = true;
      b.addEventListener('click', function (e) {
        var nextRange = Number(e.currentTarget.getAttribute('data-range'));
        if (!Number.isFinite(nextRange)) return;
        var changed = nextRange !== state.range;
        state.range = nextRange;
        tickHist(changed);
        paintPerf({ force: true });
      });
    });
  }

  function nodeInRoot(root, node) {
    if (!root || !node) return false;
    return node === root || (typeof root.contains === 'function' && root.contains(node));
  }

  function hasActiveSelectionIn(root) {
    if (!root || typeof window.getSelection !== 'function') return false;
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    if (nodeInRoot(root, sel.anchorNode) || nodeInRoot(root, sel.focusNode)) return true;
    try {
      var range = sel.getRangeAt(0);
      if (range && (nodeInRoot(root, range.startContainer) || nodeInRoot(root, range.endContainer))) {
        return true;
      }
    } catch (_) {}
    return false;
  }

  function paintPerf(opts) {
    var force = Boolean(opts && opts.force);
    var root = document.getElementById('perf-view-root');
    if (!root) return;
    if (!force && hasActiveSelectionIn(root)) {
      state.pendingPaint = true;
      return;
    }
    state.pendingPaint = false;
    if (!state.snapshot) {
      if (state.snapError) {
        root.innerHTML = '<div class="pp-error" role="alert"><span>性能数据读取失败：' + escapeHtml(state.snapError) + '</span>'
          + '<button type="button" class="ms-btn" data-pp-retry>重试</button></div>';
        var retryBtn = root.querySelector('[data-pp-retry]');
        if (retryBtn) {
          retryBtn.addEventListener('click', function () {
            state.snapError = null;
            paintPerf({ force: true });
            tickSnap();
            tickHist(true);
          });
        }
        return;
      }
      root.innerHTML = '<div class="pp-loading">加载机器与窗口性能…</div>';
      return;
    }
    var s = state.snapshot;
    var alerts = U.detectAlerts(s);
    var pressureHint = hasCapability(s, 'processIo')
      ? 'CPU 50% · 内存 35% · IO 15%'
      : 'CPU 59% · 内存 41% · 进程 IO 不可用';

    var hdrL = root.querySelector('.pp-hdr-l');
    var hdrR = root.querySelector('.pp-hdr-r');
    var kpisEl = root.querySelector('.pp-kpis');
    var pressureList = root.querySelector('#pp-pressure-list');
    var pressureHintEl = root.querySelector('.pp-pressure-card .pp-hint');
    var trendEl = root.querySelector('#pp-trend');
    var trendHintEl = root.querySelector('.pp-trend-card .pp-hint');
    var wtCard = root.querySelector('.pp-wt-card');

    if (hdrL && hdrR && kpisEl && pressureList && trendEl && wtCard) {
      hdrL.innerHTML = renderHdrLeft(s, alerts);
      hdrR.querySelectorAll('.pp-rb[data-range]').forEach(function (btn) {
        var active = Number(btn.getAttribute('data-range')) === state.range;
        btn.classList.toggle('pp-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      syncTelemetryModeButtons(hdrR);
      kpisEl.innerHTML = renderKpisInner(s);
      if (pressureHintEl) pressureHintEl.textContent = pressureHint;
      pressureList.innerHTML = renderPressureList(s);
      if (trendHintEl) trendHintEl.textContent = '最近 ' + state.range + ' 秒';
      trendEl.innerHTML = renderTrendChart();
      reconcileWindowTable(wtCard, s);
      return;
    }

    var focusedKey = null;
    var activeEl = document.activeElement;
    if (activeEl && root.contains(activeEl) && activeEl.classList && activeEl.classList.contains('pp-wt-row')) {
      focusedKey = activeEl.getAttribute('data-key');
    }
    root.querySelectorAll('.pp-wt-row[aria-expanded="true"]').forEach(function (row) {
      var k = row.getAttribute('data-key');
      if (k) state.openDrilldowns.add(k);
    });

    var html = '';
    html += renderHero(s, alerts);
    html += '<div class="pp-row-2col">';
    html += '  <div class="pp-card pp-pressure-card"><div class="pp-card-title"><h3>Top 压力来源</h3><span class="pp-hint">' + pressureHint + '</span></div><div class="pp-pressure-list" id="pp-pressure-list">' + renderPressureList(s) + '</div></div>';
    html += '  <div class="pp-card pp-trend-card"><div class="pp-card-title"><h3>历史趋势</h3><span class="pp-hint">最近 ' + state.range + ' 秒</span></div><div class="pp-trend-legend"><span class="pp-li"><span class="pp-sw" style="background:var(--accent-red)"></span>CPU</span><span class="pp-li"><span class="pp-sw" style="background:var(--accent-blue)"></span>内存</span><span class="pp-li"><span class="pp-sw" style="background:var(--accent-yellow)"></span>IO</span></div><div class="pp-trend" id="pp-trend">' + renderTrendChart() + '</div></div>';
    html += '</div>';
    html += '<div class="pp-card pp-wt-card"><div class="pp-card-title"><h3>窗口与系统进程</h3><span class="pp-hint">按 CPU 排序</span></div></div>';
    root.innerHTML = html;
    bindRangeButtons(root);
    bindTelemetryModeButtons(root);
    reconcileWindowTable(root.querySelector('.pp-wt-card'), s, focusedKey);
  }

  // === Polling loops ===
  // Uses the global `api` ApiClient (defined in app.js) which sends the
  // bearer auth header. Plain fetch() would 401 because the server checks
  // the Authorization header, not cookies.
  function tickSnap() {
    if (!document.getElementById('perf-panel')) { stop(); return; }
    if (isDocumentHidden()) return;
    if (state.inFlight.snap) return;
    var seq = mountSeq;
    var reqServerId = state.serverId;
    state.inFlight.snap = true;
    api.get('/api/window-stats')
      .then(function (resp) {
        if (seq !== mountSeq) return;
        state.inFlight.snap = false;
        if (reqServerId !== currentServerId()) return;
        if (!resp || !resp.success) {
          if (!state.snapshot) {
            state.snapError = (resp && resp.error) || '接口返回异常';
            paintPerf();
          }
          return;
        }
        state.snapError = null;
        state.snapshot = resp.data;
        updatePerfBadge();
        paintPerf();
      })
      .catch(function (err) {
        if (seq !== mountSeq) return;
        state.inFlight.snap = false;
        if (reqServerId !== currentServerId()) return;
        if (!state.snapshot) {
          state.snapError = (err && err.message) || '网络连接失败';
          paintPerf();
        }
      });
  }

  function tickHist(force) {
    if (!document.getElementById('perf-panel')) { stop(); return; }
    if (isDocumentHidden()) return;
    if (!force && state.inFlight.hist) return;
    var seq = mountSeq;
    var reqServerId = state.serverId;
    var reqRange = state.range;
    var reqId = ++histReqSeq;
    state.inFlight.hist = true;
    api.get('/api/perf/history?window=' + reqRange)
      .then(function (resp) {
        if (seq !== mountSeq || reqId !== histReqSeq) return;
        state.inFlight.hist = false;
        if (reqServerId !== currentServerId() || reqRange !== state.range) return;
        if (!resp || !resp.success) return;
        state.history = resp.data;
        paintPerf();
      })
      .catch(function () {
        if (seq !== mountSeq || reqId !== histReqSeq) return;
        state.inFlight.hist = false;
      });
  }

  function paintBadge(id, text, toneName) {
    var el = document.getElementById(id);
    if (!el) return;
    if (text === null) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = text;
    el.className = 'ms-badge ' + toneName;
  }

  function updatePerfBadge() {
    if (!state.snapshot || !U) return;
    var critical = U.detectAlerts(state.snapshot).critical.length;
    paintBadge('pp-badge-perf', critical === 0 ? null : critical + ' 项告警', 'red');
  }

  function resetServerScopedState() {
    state.snapshot = null;
    state.snapError = null;
    state.history = { points: [] };
    state.drilldown.clear();
    state.openDrilldowns.clear();
    drillTokens.clear();
    state.pendingPaint = false;
    paintBadge('pp-badge-perf', null);
  }

  function pollActiveMode() {
    tickSnap();
    if (state.mode) tickHist(false);
  }

  function onVisibilityChange() {
    if (isDocumentHidden()) return;
    if (!state.mode) return;
    if (!document.getElementById('perf-panel')) { stop(); return; }
    pollActiveMode();
  }

  function onSelectionChange() {
    if (!state.pendingPaint) return;
    var root = document.getElementById('perf-view-root');
    if (!root) {
      state.pendingPaint = false;
      return;
    }
    if (hasActiveSelectionIn(root)) return;
    state.pendingPaint = false;
    paintPerf();
  }

  function start(mode) {
    var selected = panelMode(mode);
    stop();
    mountSeq += 1;
    state.mountSeq = mountSeq;
    state.mode = selected;

    var activeServerId = currentServerId();
    var serverChanged = state.serverId !== null && state.serverId !== activeServerId;
    state.serverId = activeServerId;
    if (serverChanged) {
      resetServerScopedState();
      paintPerf({ force: true });
    } else {
      state.snapError = null;
    }

    if (!visibilityBound) {
      document.addEventListener('visibilitychange', onVisibilityChange);
      visibilityBound = true;
    }
    if (!selectionBound) {
      document.addEventListener('selectionchange', onSelectionChange);
      selectionBound = true;
    }
    if (!telemetryModeUnsub) {
      var pt = getTelemetryApi();
      if (pt && typeof pt.onModeChange === 'function') {
        telemetryModeUnsub = pt.onModeChange(onTelemetryModeChange);
      }
    }

    state.timers.snap = setInterval(tickSnap, POLL_MS);
    state.timers.hist = setInterval(function () { tickHist(false); }, HISTORY_POLL_MS);
    tickSnap();
    if (state.mode) tickHist(false);
  }

  function stop() {
    mountSeq += 1;
    state.mountSeq = mountSeq;
    state.mode = null;
    state.pendingPaint = false;
    ['snap', 'hist'].forEach(function (k) {
      if (state.timers[k]) clearInterval(state.timers[k]);
      state.timers[k] = null;
      state.inFlight[k] = false;
    });
    drillTokens.clear();
    if (visibilityBound) {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      visibilityBound = false;
    }
    if (selectionBound) {
      document.removeEventListener('selectionchange', onSelectionChange);
      selectionBound = false;
    }
    if (typeof telemetryModeUnsub === 'function') {
      telemetryModeUnsub();
      telemetryModeUnsub = null;
    }
  }

  return { renderSkeleton: renderSkeleton, start: start, stop: stop, _state: state };
})();
