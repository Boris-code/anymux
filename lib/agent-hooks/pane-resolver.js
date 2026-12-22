import { normalizeAgentType, normalizeDirPath } from '../agent-status.js';

function firstString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function isHomeRoot(dirPath) {
  const norm = normalizeDirPath(dirPath);
  if (!norm || norm === '/') return true;
  return /^\/(?:Users|home)\/[^/]+$/.test(norm);
}

/**
 * Extract the explicit working directory flag (-C, --cd, --cwd) from an agent CLI command line.
 */
export function extractCommandWorkingDir(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return '';
  const patterns = [
    /(?:^|\s)(?:-C|--cd|--cwd)=(?:"([^"]+)"|'([^']+)'|(\S+))/,
    /(?:^|\s)(?:-C|--cd|--cwd)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/,
  ];
  for (const re of patterns) {
    const match = re.exec(commandLine);
    if (!match) continue;
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!raw || raw.startsWith('-')) continue;
    return normalizeDirPath(raw);
  }
  return '';
}

function scoreCwdMatch(candidateDir, incomingCwd) {
  const cand = normalizeDirPath(candidateDir);
  const target = normalizeDirPath(incomingCwd);
  if (!cand || !target || cand === '/' || target === '/') return 0;
  if (cand === target) return 3000;
  if (target.startsWith(`${cand}/`)) {
    const baseScore = isHomeRoot(cand) ? 500 : 2000;
    return baseScore + cand.length;
  }
  if (cand.startsWith(`${target}/`)) {
    const baseScore = isHomeRoot(target) ? 500 : 1000;
    return baseScore + target.length;
  }
  return 0;
}

function candidateCwdScore(pane, incomingCwd) {
  if (!pane || !incomingCwd) return 0;
  const cmdDir = extractCommandWorkingDir(pane.processCommandLine || '');
  const cmdScore = cmdDir ? scoreCwdMatch(cmdDir, incomingCwd) + 50 : 0;
  const pathScore = pane.path ? scoreCwdMatch(pane.path, incomingCwd) : 0;
  return Math.max(cmdScore, pathScore);
}

function titleMatchesCwdBasename(title, incomingCwd) {
  const cleanTitle = String(title || '').toLowerCase();
  const base = normalizeDirPath(incomingCwd).split('/').filter(Boolean).pop()?.toLowerCase() || '';
  if (!cleanTitle || !base || base.length < 4) return false;
  if (cleanTitle.includes(base)) return true;
  if (base.length >= 12) {
    for (const prefixLen of [18, 15, 12]) {
      const prefix = base.slice(0, prefixLen);
      if (prefix.length >= 12 && (cleanTitle.includes(`${prefix}...`) || cleanTitle.includes(`${prefix}…`))) {
        return true;
      }
    }
  }
  return false;
}

function enrichmentPatch(pane, existing = {}) {
  const patch = {};
  if (!firstString(existing.session) && pane.sessionName) patch.session = pane.sessionName;
  const existingWindowId = firstString(existing.windowId, existing.window_id);
  const windowChanged = Boolean(pane.windowId && existingWindowId && existingWindowId !== pane.windowId);
  if (pane.windowId && existingWindowId !== pane.windowId) patch.windowId = pane.windowId;
  if ((windowChanged || existing.windowIndex === undefined || existing.windowIndex === null || existing.windowIndex === '') && pane.windowIndex !== undefined && pane.windowIndex !== null) {
    patch.windowIndex = pane.windowIndex;
  }
  if ((windowChanged || !firstString(existing.windowName, existing.window_name)) && pane.windowName) {
    patch.windowName = pane.windowName;
  }
  return Object.keys(patch).length ? patch : null;
}

/**
 * Re-attribute hooks carrying stale or shared TMUX_PANE (such as shared Codex
 * app-server daemons) onto the matching live pane, and enrich missing pane/window
 * metadata so notifications carry session and window context.
 */
export function resolveHookPaneAttribution(body, livePanes = [], sessionPaneMap = null) {
  if (!body || typeof body !== 'object' || !Array.isArray(livePanes) || livePanes.length === 0) {
    return null;
  }
  const tmuxInfo = (body.tmux && typeof body.tmux === 'object') ? body.tmux : {};
  const incomingPaneId = firstString(body.paneId, body.pane_id, tmuxInfo.paneId, tmuxInfo.pane_id);
  const incomingAgent = normalizeAgentType(firstString(body.agent, body.source, body.cli)) || '';
  const incomingSessionId = firstString(
    body.session_id,
    body.sessionId,
    body.conversation_id,
    body.conversationId,
    body.thread_id,
    body.threadId,
  );
  const incomingRootSessionId = firstString(
    body.rootConversationId,
    body.root_conversation_id,
    body.mainConversationId,
    body.main_conversation_id,
    body.parentConversationId,
    body.parent_conversation_id,
  );
  const isChildSession = Boolean(
    incomingSessionId && incomingRootSessionId && incomingRootSessionId !== incomingSessionId,
  );
  const matchSessionId = isChildSession ? incomingRootSessionId : incomingSessionId;
  const incomingCwd = normalizeDirPath(firstString(body.cwd));
  const rawEvent = firstString(body.event, body.hook_event_name, body.hookEventName, body.type).toLowerCase();
  const isSessionEnd = rawEvent === 'sessionend' || rawEvent === 'session_end' || rawEvent === 'session_ended';

  const byPaneId = new Map();
  for (const pane of livePanes) {
    if (pane?.paneId) byPaneId.set(pane.paneId, pane);
  }

  const direct = incomingPaneId ? (byPaneId.get(incomingPaneId) || null) : null;
  const sameAgent = incomingAgent
    ? livePanes.filter((p) => normalizeAgentType(p.agentType) === incomingAgent)
    : livePanes;

  const updateSessionMap = (paneId) => {
    if (!sessionPaneMap || !incomingSessionId || isChildSession) return;
    if (isSessionEnd) sessionPaneMap.delete(incomingSessionId);
    else if (paneId) sessionPaneMap.set(incomingSessionId, paneId);
  };

  let bestOtherCwdScore = 0;
  if (incomingCwd) {
    for (const cand of sameAgent) {
      if (direct && cand.paneId === direct.paneId) continue;
      const sc = candidateCwdScore(cand, incomingCwd);
      if (sc > bestOtherCwdScore) bestOtherCwdScore = sc;
    }
  }
  const directCwdScore = direct ? candidateCwdScore(direct, incomingCwd) : 0;

  const directMatchesAgent = Boolean(
    direct && (!incomingAgent || !direct.agentType || normalizeAgentType(direct.agentType) === incomingAgent),
  );
  const needsReattribution = Boolean(
    !direct
    || !directMatchesAgent
    || (matchSessionId && direct.sessionAgentId && direct.sessionAgentId !== matchSessionId)
    || (incomingAgent === 'codex' && incomingCwd && directCwdScore === 0 && bestOtherCwdScore >= 1000),
  );

  if (!needsReattribution && direct) {
    updateSessionMap(direct.paneId);
    return enrichmentPatch(direct, body);
  }

  let matched = null;

  // 1. Exact session_id match from previous mapping or @anymux_agent_session
  if (matchSessionId) {
    const mappedPaneId = sessionPaneMap?.get(matchSessionId);
    if (mappedPaneId) {
      const mapped = sameAgent.find((p) => p.paneId === mappedPaneId);
      if (mapped) matched = mapped;
    }
    if (!matched) {
      matched = sameAgent.find((p) => p.sessionAgentId && p.sessionAgentId === matchSessionId) || null;
    }
  }

  // Antigravity runs one CLI process per pane (no shared app-server daemon);
  // keep child or newly switched conversations pinned to a live matching pane
  // instead of jumping to another pane that happens to match a subagent's cwd.
  const pinLiveAntigravityPane = incomingAgent === 'antigravity' && directMatchesAgent;

  // 2. Working directory match against `-C <dir>` or non-home pane path (unique highest scorer)
  if (!matched && !pinLiveAntigravityPane && incomingCwd && sameAgent.length > 0) {
    let topScore = 0;
    let topPanes = [];
    for (const cand of sameAgent) {
      const score = candidateCwdScore(cand, incomingCwd);
      if (score <= 0) continue;
      if (score > topScore) {
        topScore = score;
        topPanes = [cand];
      } else if (score === topScore) {
        topPanes.push(cand);
      }
    }
    if (topScore >= 1000 && topPanes.length === 1) {
      matched = topPanes[0];
    }
  }

  // 3. Unique basename / truncated project title match when cwd & command are ambiguous
  if (!matched && !pinLiveAntigravityPane && incomingCwd && sameAgent.length > 0) {
    const titleHits = sameAgent.filter((p) => titleMatchesCwdBasename(p.title, incomingCwd));
    if (titleHits.length === 1) {
      matched = titleHits[0];
    }
  }

  // 4. Last-resort unique same-agent live pane only when the incoming pane is completely missing
  if (!matched && !direct && incomingAgent && sameAgent.length === 1) {
    matched = sameAgent[0];
  }

  if (!matched) {
    return pinLiveAntigravityPane ? enrichmentPatch(direct, body) : null;
  }

  updateSessionMap(matched.paneId);
  return {
    paneId: matched.paneId,
    session: matched.sessionName || '',
    windowId: matched.windowId || '',
    windowIndex: matched.windowIndex ?? '',
    windowName: matched.windowName || '',
  };
}
