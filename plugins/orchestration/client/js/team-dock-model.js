/* global window */
(function (global) {
  'use strict';

  var STATUS_ORDER = {
    needs_you: 0,
    failed: 1,
    working: 2,
    done: 3,
    idle: 4,
  };

  var SAFE_MENU_KEY_RE = /^(?:\x1b\[[AB])*\r$/;
  var RECOMMENDED_SUFFIX_RE = /\s*\((?:recommended|推荐)\)\s*$/i;

  function isSafeMenuKey(send) {
    return typeof send === 'string' && send.length > 0 && (send === '\x1b' || SAFE_MENU_KEY_RE.test(send));
  }

  function cleanDisplayText(value) {
    if (typeof value !== 'string') return '';
    var trimmed = value.trim();
    if (!trimmed || trimmed[0] === '{' || trimmed[0] === '[') return '';
    return trimmed;
  }

  function normalizeQuestionOptions(rawOptions) {
    if (!Array.isArray(rawOptions)) return [];
    var out = [];
    for (var i = 0; i < rawOptions.length; i += 1) {
      var opt = rawOptions[i];
      var rawLabel = '';
      var desc = '';
      var recFlag = false;
      if (typeof opt === 'string') {
        rawLabel = opt.trim();
      } else if (opt && typeof opt === 'object') {
        rawLabel = String(opt.label || opt.title || opt.name || opt.value || '').trim();
        desc = typeof opt.description === 'string' ? opt.description.trim() : '';
        recFlag = opt.recommended === true;
      }
      if (!rawLabel) continue;
      var stripped = rawLabel.replace(RECOMMENDED_SUFFIX_RE, '').trim();
      var hasSuffix = Boolean(stripped && stripped !== rawLabel);
      out.push({
        index: out.length,
        label: rawLabel,
        displayLabel: hasSuffix ? stripped : rawLabel,
        description: desc,
        recommended: Boolean(recFlag || hasSuffix),
      });
    }
    return out;
  }

  function normalizeQuestionList(rawQuestions) {
    var out = [];
    for (var i = 0; i < rawQuestions.length; i += 1) {
      var q = rawQuestions[i];
      if (!q || typeof q !== 'object') continue;
      var text = String(q.question || q.title || q.prompt || q.header || q.label || '').trim();
      var options = normalizeQuestionOptions(q.options);
      if (!text && !options.length) continue;
      out.push({
        question: text,
        header: typeof q.header === 'string' ? q.header.trim() : '',
        multiSelect: Boolean(q.multiSelect || q.multi_select || q.isMultiSelect),
        options: options,
      });
    }
    return out;
  }

  function parseWorkerInteractivePrompt(worker) {
    if (!worker || typeof worker !== 'object') return null;
    var st = worker.agentStatus || null;
    if (!st || typeof st !== 'object') return null;
    var rawPrompt = st.interactivePrompt;
    var reason = cleanDisplayText(st.reason || '');
    var toolName = typeof st.toolName === 'string' ? st.toolName.trim() : '';
    var parsed = null;
    if (rawPrompt && typeof rawPrompt === 'object' && !Array.isArray(rawPrompt)) {
      parsed = rawPrompt;
    } else if (typeof rawPrompt === 'string') {
      var trimmed = rawPrompt.trim();
      if (trimmed && trimmed[0] === '{') {
        try {
          parsed = JSON.parse(trimmed);
        } catch (_e) {
          parsed = null;
        }
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    if (Array.isArray(parsed.questions) && parsed.questions.length > 0) {
      var qs = normalizeQuestionList(parsed.questions);
      if (qs.length > 0) {
        return {
          kind: 'question',
          questions: qs,
          question: qs[0].question || reason,
          options: qs[0].options,
          multiSelect: qs[0].multiSelect,
          totalQuestions: qs.length,
          text: qs[0].question || reason,
        };
      }
    }

    if (typeof parsed.question === 'string' && parsed.question.trim()) {
      var single = normalizeQuestionList([parsed]);
      if (single.length > 0) {
        return {
          kind: 'question',
          questions: single,
          question: single[0].question,
          options: single[0].options,
          multiSelect: single[0].multiSelect,
          totalQuestions: 1,
          text: single[0].question,
        };
      }
    }

    if (parsed.folderTrust && typeof parsed.folderTrust === 'object' && !Array.isArray(parsed.folderTrust)) {
      var ft = parsed.folderTrust;
      var trustSend = null;
      if ('trustSend' in ft && ft.trustSend != null) {
        if (typeof ft.trustSend !== 'string' || !SAFE_MENU_KEY_RE.test(ft.trustSend)) return null;
        trustSend = ft.trustSend;
      }
      var trustDesc = cleanDisplayText(ft.description) || reason || '目录信任确认';
      return {
        kind: 'trust',
        trustSend: trustSend,
        escBack: ft.escBack === true,
        text: trustDesc,
      };
    }

    if (parsed.startupMenu && typeof parsed.startupMenu === 'object' && Array.isArray(parsed.startupMenu.choices)) {
      var menuChoices = [];
      var rawChoices = parsed.startupMenu.choices.slice(0, 9);
      for (var c = 0; c < rawChoices.length; c += 1) {
        var ch = rawChoices[c];
        if (!ch || typeof ch.label !== 'string' || !ch.label.trim() || !isSafeMenuKey(ch.send)) {
          return null;
        }
        menuChoices.push({ label: ch.label.trim(), send: ch.send });
      }
      var menuDesc = cleanDisplayText(parsed.startupMenu.description) || reason;
      return {
        kind: 'menu',
        description: menuDesc,
        choices: menuChoices,
        text: menuDesc,
      };
    }

    if (parsed.approval && typeof parsed.approval === 'object') {
      var tool = typeof parsed.approval.tool === 'string' && parsed.approval.tool.trim()
        ? parsed.approval.tool.trim()
        : toolName;
      var summary = cleanDisplayText(parsed.approval.summary);
      return {
        kind: 'approval',
        tool: tool,
        summary: summary,
        text: summary ? (tool ? tool + ': ' + summary : summary) : (tool || reason),
      };
    }

    if (parsed.interactive && typeof parsed.interactive === 'object') {
      var iTool = typeof parsed.interactive.tool === 'string' && parsed.interactive.tool.trim()
        ? parsed.interactive.tool.trim()
        : toolName;
      var iSummary = cleanDisplayText(parsed.interactive.summary);
      return {
        kind: 'approval',
        tool: iTool,
        summary: iSummary,
        text: iSummary || iTool || reason,
      };
    }

    return null;
  }

  function normalizeWorkerStatus(worker) {
    if (!worker || typeof worker !== 'object') return 'idle';
    if (worker.unread_attention) return 'needs_you';

    var rawAgent = String(worker.agentStatus?.status || worker.agentStatus?.state || '').toLowerCase();
    var rawDispatch = String(worker.state || '').toLowerCase();
    var raw = rawAgent || rawDispatch;

    if (
      raw === 'permission' ||
      raw === 'waiting_attention' ||
      raw === 'needs_you' ||
      raw === 'needs-you' ||
      raw === 'attention' ||
      raw === 'approval'
    ) {
      return 'needs_you';
    }
    if (raw === 'failed' || raw === 'error' || worker.checkpoint_status === 'failed' || worker.checkpoint_status === 'blocked') {
      return worker.checkpoint_status === 'blocked' ? 'needs_you' : 'failed';
    }
    if (
      raw === 'working' ||
      raw === 'agent_running' ||
      raw === 'starting' ||
      raw === 'running' ||
      raw === 'monitoring' ||
      raw === 'busy'
    ) {
      return 'working';
    }
    if (raw === 'done' || raw === 'agent_stopped' || raw === 'completed' || raw === 'stopped' || worker.checkpoint_status === 'done') {
      return 'done';
    }
    return 'idle';
  }

  function sortWorkers(workers, options) {
    var list = Array.isArray(workers) ? workers.slice() : [];
    var frozenOrder = options && Array.isArray(options.frozenOrder) && options.frozenOrder.length
      ? options.frozenOrder
      : null;

    if (frozenOrder) {
      var rankMap = new Map();
      frozenOrder.forEach(function (id, idx) {
        rankMap.set(id, idx);
      });
      return list.sort(function (a, b) {
        var ra = rankMap.has(a.id) ? rankMap.get(a.id) : 100000;
        var rb = rankMap.has(b.id) ? rankMap.get(b.id) : 100000;
        if (ra !== rb) return ra - rb;
        return Number(b.created_at || 0) - Number(a.created_at || 0);
      });
    }

    return list.sort(function (a, b) {
      var sa = STATUS_ORDER[normalizeWorkerStatus(a)];
      var sb = STATUS_ORDER[normalizeWorkerStatus(b)];
      var ra = sa === undefined ? 4 : sa;
      var rb = sb === undefined ? 4 : sb;
      if (ra !== rb) return ra - rb;
      return Number(b.created_at || 0) - Number(a.created_at || 0);
    });
  }

  function summarizeTeam(workers, gates) {
    var list = Array.isArray(workers) ? workers : [];
    var gateList = Array.isArray(gates) ? gates : [];
    var counts = { needs_you: 0, failed: 0, working: 0, done: 0, idle: 0 };
    var hasSplit = false;
    var pendingItems = [];
    var seenGateIds = new Set();

    list.forEach(function (worker) {
      if (!worker) return;
      var st = normalizeWorkerStatus(worker);
      counts[st] = (counts[st] || 0) + 1;
      if (worker.place_mode === 'split-right' || worker.place_mode === 'split-bottom') {
        hasSplit = true;
      }
      if (st === 'needs_you') {
        var interactive = parseWorkerInteractivePrompt(worker);
        var text = (interactive && interactive.kind === 'question' && interactive.question)
          ? interactive.question
          : (
            cleanDisplayText(worker.checkpoint_text)
            || (interactive && interactive.text)
            || cleanDisplayText(worker.agentStatus?.reason)
            || cleanDisplayText(worker.agentStatus?.prompt)
            || cleanDisplayText(worker.agentStatus?.lastMessage)
            || '等待命令确认'
          );
        pendingItems.push({
          kind: 'permission',
          id: 'perm:' + worker.id,
          workerId: worker.id,
          worker: worker,
          title: worker.name || worker.id,
          text: text,
          promptKind: interactive ? interactive.kind : 'approval',
          interactive: interactive,
        });
      }
    });

    gateList.forEach(function (gate) {
      if (!gate || gate.status !== 'pending' || seenGateIds.has(gate.id)) return;
      seenGateIds.add(gate.id);
      var opts = Array.isArray(gate.options) ? gate.options : null;
      if (!opts && typeof gate.options_json === 'string') {
        try {
          var parsed = JSON.parse(gate.options_json);
          opts = Array.isArray(parsed) ? parsed : [];
        } catch (_e) {
          opts = [];
        }
      }
      pendingItems.push({
        kind: 'gate',
        id: 'gate:' + gate.id,
        gateId: gate.id,
        gate: gate,
        title: gate.title || '待决策',
        text: gate.question || gate.title || '',
        options: opts || [],
      });
    });

    return {
      total: list.length,
      counts: counts,
      hasSplit: hasSplit,
      pendingItems: pendingItems,
      hasAttention: counts.needs_you > 0 || pendingItems.some(function (p) { return p.kind === 'gate'; }),
    };
  }

  function computeTopologyEdges(entries, workers, gates) {
    var entrySet = new Set();
    (Array.isArray(entries) ? entries : []).forEach(function (e) {
      if (e && e.paneId) entrySet.add(e.paneId);
    });
    var pendingByDispatch = new Set();
    var pendingByPane = new Set();
    (Array.isArray(gates) ? gates : []).forEach(function (g) {
      if (!g || g.status !== 'pending') return;
      if (g.dispatch_id) pendingByDispatch.add(g.dispatch_id);
      if (g.pane_id) pendingByPane.add(g.pane_id);
    });

    var edges = [];
    (Array.isArray(workers) ? workers : []).forEach(function (w) {
      if (!w || !w.parent_pane_id) return;
      if (entrySet.size && !entrySet.has(w.parent_pane_id)) return;
      var st = normalizeWorkerStatus(w);
      var attention = st === 'needs_you' || pendingByDispatch.has(w.id) || (w.pane_id && pendingByPane.has(w.pane_id));
      edges.push({
        fromPaneId: w.parent_pane_id,
        toPaneId: w.pane_id || ('worker:' + w.id),
        workerId: w.id,
        kind: attention ? 'attention' : 'lineage',
        active: st === 'working' || attention,
      });
    });
    return edges;
  }

  global.AnymuxTeamModel = {
    normalizeWorkerStatus: normalizeWorkerStatus,
    parseWorkerInteractivePrompt: parseWorkerInteractivePrompt,
    sortWorkers: sortWorkers,
    summarizeTeam: summarizeTeam,
    computeTopologyEdges: computeTopologyEdges,
  };
})(typeof window !== 'undefined' ? window : globalThis);
