// Mobile terminal input-zone detector for Agent TUIs (agy, codex, claude, opencode, dsh)
// and standard interactive shells, so tapping output/history never opens the soft keyboard
// while tapping the live prompt/composer box opens it reliably.

const BOX_RULE_CHAR_RE = /[─━═⎯▔▁╌╍┄┅┈┉]/g;
const BOX_TOP_START_RE = /^[╭┌┏╔]/;
const BOX_BOTTOM_START_RE = /^[╰└┗╚]/;
const APPROVAL_OPTION_RE = /^\s*(?:[│┃║▌▎]\s*)?(?:❯|▸|›|>)\s*\d+\.\s*\S/;
const AGENT_PROMPT_RE = /^\s*(?:[│┃║▌▎]\s*)?(?:⌸\s*)?(?:❯|›|>)(?:\s|$)/;
const DISTINCTIVE_PROMPT_RE = /^\s*(?:[│┃║▌▎]\s*)?(?:⌸\s*❯|❯|›)(?:\s|$)/;
const STATUS_BULLET_RE = /^\s*[●○◆✓✔✅✗✘❌⚠\u2801-\u28FF]/u;
const TRAY_MORE_RE = /^\s*(?:[↓↑▸▾]\s*\d+\s+more\b|\+\d+\s+more\b)/i;
const FOOTER_HINT_RE = new RegExp([
  '\\?\\s*for\\s+shortcuts',
  '\\besc\\s+(?:to\\s+(?:cancel|interrupt)|中断|取消)',
  '\\bcontext\\s+left\\b',
  '\\bctx\\s*[█▓░▒·\\s]*\\d+(?:\\.\\d+)?%',
  '\\bcontext:\\s*\\d+%',
  '·\\s*Orchestrator\\s*·',
  '\\bPress\\s+up\\s+to\\s+edit\\s+queued\\s+messages\\b',
  '\\b(?:bypass\\s+permissions|accept\\s+edits|shift\\+tab|ctrl\\+c\\s+to|f2\\s+to\\s+view)\\b',
  '\\b\\d+\\s+task\\(s\\)\\s*·\\s*\\/tasks\\b',
  '\\b(?:GPT-\\d|Claude\\s+(?:Opus|Sonnet|Haiku)|Gemini\\s+\\d|glm-\\d)',
].join('|'), 'i');

const AGENT_KINDS = new Set([
  'antigravity',
  'agy',
  'codex',
  'claude',
  'claude-agent-teams',
  'openclaude',
  'opencode',
  'opencode2',
  'dsh',
]);

function isHorizontalRule(text, cols) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  const bars = trimmed.match(BOX_RULE_CHAR_RE);
  if (!bars) return false;
  const minBars = Math.max(8, Math.min(24, Math.floor((cols || 40) * 0.35)));
  return bars.length >= minBars && bars.length / trimmed.length >= 0.55;
}

function isBoxTop(text, cols) {
  const trimmed = String(text || '').trim();
  return BOX_TOP_START_RE.test(trimmed) && isHorizontalRule(trimmed, cols);
}

function isBoxBottom(text, cols) {
  const trimmed = String(text || '').trim();
  return BOX_BOTTOM_START_RE.test(trimmed) && isHorizontalRule(trimmed, cols);
}

function isFooterLine(text) {
  return FOOTER_HINT_RE.test(String(text || ''));
}

function isApprovalOptionLine(text) {
  return APPROVAL_OPTION_RE.test(String(text || ''));
}

function isPromptLine(text) {
  const s = String(text || '');
  return !isApprovalOptionLine(s) && AGENT_PROMPT_RE.test(s);
}

function isTrayStatusLine(text) {
  const s = String(text || '');
  return STATUS_BULLET_RE.test(s) || TRAY_MORE_RE.test(s) || isFooterLine(s);
}

function analyzeRowCells(line, cols) {
  if (!line || typeof line.getCell !== 'function' || cols <= 0) {
    return { shadedBg: false, hasInverse: false };
  }
  let nonDefaultBg = 0;
  let hasInverse = false;
  const bgCounts = new Map();
  for (let c = 0; c < cols; c++) {
    const cell = line.getCell(c);
    if (!cell) break;
    if (typeof cell.isInverse === 'function' && cell.isInverse()) {
      hasInverse = true;
    }
    const mode = typeof cell.getBgColorMode === 'function' ? cell.getBgColorMode() : 0;
    const isDefault = typeof cell.isBgDefault === 'function' ? cell.isBgDefault() : mode === 0;
    if (!isDefault && mode !== 0) {
      nonDefaultBg++;
      const key = `${mode}:${typeof cell.getBgColor === 'function' ? cell.getBgColor() : 0}`;
      bgCounts.set(key, (bgCounts.get(key) || 0) + 1);
    }
  }
  const minShaded = Math.max(8, Math.floor(cols * 0.45));
  let dominant = 0;
  for (const count of bgCounts.values()) {
    if (count > dominant) dominant = count;
  }
  const shadedBg = nonDefaultBg >= minShaded && dominant >= Math.floor(nonDefaultBg * 0.7);
  return { shadedBg, hasInverse };
}

function clampZone(topRow, bottomRow, baseY, rows, { cushion = false } = {}) {
  let top = Math.max(0, Math.min(rows - 1, topRow));
  let bottom = Math.max(top, Math.min(rows - 1, bottomRow));
  if (cushion && bottom - top < 2) {
    top = Math.max(0, top - 1);
    bottom = Math.min(rows - 1, bottom + 1);
  }
  return { topAbsRow: baseY + top, bottomAbsRow: baseY + bottom };
}

/**
 * Detect the active input/composer box on the live bottom screen of a terminal.
 * Returns `{ topAbsRow, bottomAbsRow, kind }` in absolute buffer coordinates, or `null`
 * when no interactive text input area is present (e.g., approval menus or full-screen viewers).
 */
export function detectMobileInputZone(term, { agentKind = '' } = {}) {
  const buf = term?.buffer?.active;
  const rows = Number(term?.rows) || 0;
  const cols = Number(term?.cols) || 0;
  if (!buf || rows <= 0 || cols <= 0 || typeof buf.getLine !== 'function') return null;

  const baseY = Math.max(0, Number(buf.baseY) || 0);
  const cursorY = Number.isInteger(buf.cursorY) ? buf.cursorY : -1;
  const cursorHidden = Boolean(term._core?.coreService?.isCursorHidden);
  const normalizedAgent = String(agentKind || '').trim().toLowerCase();
  const isAgentPane = AGENT_KINDS.has(normalizedAgent);

  const texts = new Array(rows);
  const cellMeta = new Array(rows);
  const getText = (r) => {
    if (r < 0 || r >= rows) return '';
    if (texts[r] === undefined) {
      const line = buf.getLine(baseY + r);
      texts[r] = line?.translateToString?.(true) || '';
    }
    return texts[r];
  };
  const getMeta = (r) => {
    if (r < 0 || r >= rows) return { shadedBg: false, hasInverse: false };
    if (cellMeta[r] === undefined) {
      const line = buf.getLine(baseY + r);
      cellMeta[r] = analyzeRowCells(line, cols);
    }
    return cellMeta[r];
  };

  let lastContentRow = -1;
  for (let r = rows - 1; r >= 0; r--) {
    if (getText(r).trim().length > 0 || getMeta(r).shadedBg) {
      lastContentRow = r;
      break;
    }
  }
  if (lastContentRow < 0) {
    if (!cursorHidden && cursorY >= 0 && cursorY < rows) {
      return { ...clampZone(cursorY, cursorY, baseY, rows, { cushion: true }), kind: 'cursor' };
    }
    return null;
  }

  const hasVisibleCursor = !cursorHidden && cursorY >= 0 && cursorY <= lastContentRow;
  const searchTop = Math.max(
    0,
    Math.min(
      lastContentRow - Math.min(rows - 1, 24),
      hasVisibleCursor ? cursorY - 6 : lastContentRow,
    ),
  );
  const maxBoxBottomBack = Math.min(rows - 1, 14);
  const boxBottomLimit = Math.max(
    searchTop + 2,
    Math.min(
      lastContentRow - maxBoxBottomBack,
      hasVisibleCursor ? cursorY + 1 : lastContentRow - maxBoxBottomBack,
    ),
  );
  const hasFooterInRange = (from, to) => {
    for (let r = Math.max(0, from); r <= Math.min(lastContentRow, to); r++) {
      if (isFooterLine(getText(r))) return true;
    }
    return false;
  };
  const hasApprovalInRange = (from, to) => {
    for (let r = Math.max(0, from); r <= Math.min(lastContentRow, to); r++) {
      if (isApprovalOptionLine(getText(r))) return true;
    }
    return false;
  };

  // 1. Boxed or dual-horizontal-rule composer (Claude Code, Antigravity/agy, OpenCode, Ratatui/Ink).
  // Score candidates so a background-task / subagent tray rendered below the composer never steals
  // the match from the actual prompt box above it.
  let bestBox = null;
  for (let bottomRule = lastContentRow; bottomRule >= boxBottomLimit; bottomRule--) {
    const bText = getText(bottomRule);
    const bottomIsBox = isBoxBottom(bText, cols);
    if (!bottomIsBox && !isHorizontalRule(bText, cols)) continue;

    for (let topRule = bottomRule - 2; topRule >= Math.max(searchTop, bottomRule - 12); topRule--) {
      const tText = getText(topRule);
      if (bottomIsBox ? !isBoxTop(tText, cols) : !isHorizontalRule(tText, cols)) continue;
      if (hasApprovalInRange(topRule + 1, lastContentRow)) break;

      let hasPrompt = false;
      let hasInverse = false;
      let hasShaded = false;
      let nonEmptyCount = 0;
      let trayLineCount = 0;
      let firstNonEmpty = '';
      for (let r = topRule + 1; r < bottomRule; r++) {
        const lineText = getText(r);
        if (lineText.trim().length > 0) {
          nonEmptyCount++;
          if (!firstNonEmpty) firstNonEmpty = lineText;
          if (isTrayStatusLine(lineText)) trayLineCount++;
        }
        if (isPromptLine(lineText)) hasPrompt = true;
        const m = getMeta(r);
        if (m.hasInverse) hasInverse = true;
        if (m.shadedBg) hasShaded = true;
      }
      const cursorInside = hasVisibleCursor && cursorY > topRule && cursorY < bottomRule;
      const footerBelow = hasFooterInRange(bottomRule + 1, lastContentRow);
      const isTrayOnly = nonEmptyCount > 0 && trayLineCount === nonEmptyCount;
      const startsWithStatus = Boolean(firstNonEmpty) && STATUS_BULLET_RE.test(firstNonEmpty);

      let score = -1;
      if (cursorInside) {
        score = 4;
      } else if (hasPrompt && !startsWithStatus) {
        score = 3;
      } else if (hasInverse && !isTrayOnly) {
        score = 2;
      } else if (hasShaded && !isTrayOnly && !startsWithStatus) {
        score = 1;
      } else if (
        (footerBelow || isAgentPane)
        && !isTrayOnly
        && !startsWithStatus
        && bottomRule >= lastContentRow - 6
      ) {
        score = 0;
      }

      if (score >= 0 && (!bestBox || score > bestBox.score)) {
        bestBox = { topRule, bottomRule, score };
      }
      break;
    }
    if (bestBox && bestBox.score >= 4) break;
  }
  if (bestBox) {
    return { ...clampZone(bestBox.topRule, bestBox.bottomRule, baseY, rows), kind: 'box' };
  }

  // 2. Shaded background composer block near the bottom (Codex, OpenCode, Agy tinted input bar)
  let bestShaded = null;
  const shadedBottomLimit = Math.max(
    searchTop,
    Math.min(
      lastContentRow - 12,
      hasVisibleCursor ? cursorY : lastContentRow - 12,
    ),
  );
  for (let r = lastContentRow; r >= shadedBottomLimit; r--) {
    if (!getMeta(r).shadedBg || isFooterLine(getText(r))) continue;
    const bgBottom = r;
    let bgTop = r;
    while (bgTop > searchTop && bgBottom - bgTop < 10 && getMeta(bgTop - 1).shadedBg && !isFooterLine(getText(bgTop - 1))) {
      bgTop--;
    }
    if (hasApprovalInRange(bgTop, lastContentRow)) {
      r = bgTop;
      continue;
    }
    let hasPrompt = false;
    let hasInverse = false;
    let nonEmptyCount = 0;
    let trayLineCount = 0;
    let firstNonEmpty = '';
    for (let i = bgTop; i <= bgBottom; i++) {
      const lineText = getText(i);
      if (lineText.trim().length > 0) {
        nonEmptyCount++;
        if (!firstNonEmpty) firstNonEmpty = lineText;
        if (isTrayStatusLine(lineText)) trayLineCount++;
      }
      if (isPromptLine(lineText)) hasPrompt = true;
      if (getMeta(i).hasInverse) hasInverse = true;
    }
    const cursorInside = hasVisibleCursor && cursorY >= bgTop && cursorY <= bgBottom;
    const footerBelow = hasFooterInRange(bgBottom + 1, lastContentRow);
    const tallBlock = bgBottom - bgTop >= 1;
    const isTrayOnly = nonEmptyCount > 0 && trayLineCount === nonEmptyCount;
    const startsWithStatus = Boolean(firstNonEmpty) && STATUS_BULLET_RE.test(firstNonEmpty);

    let score = -1;
    if (cursorInside) {
      score = 3;
    } else if (hasPrompt && !startsWithStatus) {
      score = 2;
    } else if (hasInverse && !isTrayOnly) {
      score = 1;
    } else if ((footerBelow || (isAgentPane && tallBlock)) && !isTrayOnly && !startsWithStatus && bgBottom >= lastContentRow - 6) {
      score = 0;
    }
    if (score >= 0 && (!bestShaded || score > bestShaded.score)) {
      bestShaded = { bgTop, bgBottom, score };
    }
    r = bgTop;
    if (bestShaded && bestShaded.score >= 3) break;
  }
  if (bestShaded) {
    return { ...clampZone(bestShaded.bgTop, bestShaded.bgBottom, baseY, rows, { cushion: true }), kind: 'shaded-box' };
  }

  // 3. Bare prompt line near the bottom (Codex `› `, Agy `>`, Claude `❯ `, dsh `⌸ ❯ `)
  const promptSearchTop = Math.max(
    searchTop,
    Math.min(lastContentRow - 14, hasVisibleCursor ? cursorY - 2 : lastContentRow - 14),
  );
  const approvalBottomTop = Math.max(searchTop, lastContentRow - 8);
  if (!hasApprovalInRange(approvalBottomTop, lastContentRow)) {
    for (let p = lastContentRow; p >= promptSearchTop; p--) {
      const pText = getText(p);
      if (!isPromptLine(pText)) continue;
      if (hasApprovalInRange(p, lastContentRow)) continue;
      const footerBelow = hasFooterInRange(p + 1, lastContentRow);
      const distinctive = DISTINCTIVE_PROMPT_RE.test(pText) && lastContentRow - p <= 6;
      const nearCursor = !cursorHidden && cursorY >= 0 && Math.abs(cursorY - p) <= 2;
      if (!isAgentPane && !footerBelow && !distinctive && !nearCursor) continue;

      let top = p;
      if (p > 0 && isHorizontalRule(getText(p - 1), cols)) top = p - 1;
      let bottom = p;
      while (bottom + 1 <= lastContentRow && bottom - p < 8) {
        const nextText = getText(bottom + 1);
        if (!nextText.trim() || isFooterLine(nextText) || isHorizontalRule(nextText, cols) || STATUS_BULLET_RE.test(nextText)) {
          break;
        }
        bottom++;
      }
      return { ...clampZone(top, bottom, baseY, rows, { cushion: true }), kind: 'prompt' };
    }
  }

  // 4. Fallback for standard shells / editors when hardware cursor is visible (skip approval menus)
  if (!cursorHidden && cursorY >= 0 && cursorY < rows && !hasApprovalInRange(approvalBottomTop, lastContentRow)) {
    return { ...clampZone(cursorY, cursorY, baseY, rows, { cushion: true }), kind: 'cursor' };
  }

  return null;
}

/**
 * Determine whether a mobile tap cell lands inside the terminal's live input box.
 */
export function isTapInMobileInputZone(term, tapCell, options = {}) {
  if (!term || !tapCell || !Number.isInteger(tapCell.row)) return false;
  const zone = detectMobileInputZone(term, options);
  if (!zone) return false;
  return tapCell.row >= zone.topAbsRow && tapCell.row <= zone.bottomAbsRow;
}
