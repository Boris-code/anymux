export const MIN_READABLE_SUMMARY_COLS = 30;

const CHROME = [
  /\b(?:WORK|READY)\s+\[(?:AUTO|MANUAL|PLAN)\]/i,
  /^\s*[◆●•]\s*(?:WORK|WOR|WO|READY|READ|REA|RE)(?:\s*$|\s*\[(?:AUTO|MANUAL|PLAN)\b|\s*[╱/])/,
  /Orchestrator\s*\(/i,
  /\?\s*for\s+shortcuts/i,
  /esc\s+to\s+interrupt/i,
  /esc\s+to\s+dismiss\b/i,
  /shift\+tab\s+to/i,
  /bypass\s+permissions/i,
  /\bctrl\+[a-z]\b.*\bctrl\+[a-z]\b/i,
  /^\s*context:\s*\d+(?:\.\d+)?%/i,
  /^\s*ctx\b[\s█▓░▒·]*\d+(?:\.\d+)?%/i,
  /^\s*ctx\s+[█▓░▒·]+(?:[\s\d.]*$|\s)/i,
  /·\s*Orchestrator\s*·/i,
  /\b5h\s+\d+%\s*·/i,
  /\besc\s+to\s+cancel\b/i,
  /\bPress\s+up\s+to\s+edit(?:\s+queued\s+messages)?\b/i,
  /\b\d+(?:\.\d+)?%\s*context\s+left\b/i,
  /\btab\s+to\s+queue\b/i,
  /\baccept\s+edits\s+on\b/i,
  /\bplan\s+mode\s+on\b/i,
  /\bauto-compact\b/i,
  /^\s*❯\s*Try\s+"/i,
  /^\s*>\s*Au(?:\.{2,}|to\s+mode:)/i,
  /^\s*(?:Antigravity\s+CLI\s+v?\d|└\s*Tip\b)/i,
  /^(?:ctx?|ready|work|wk|bg|art|[RW])$/i,
];
const WELCOME_BANNER = /^\s*(?:Antigravity\s+CLI\s+v?\d|Claude\s+Code\s+v?\d)/i;
const PURE_RULE_OR_SYMBOL = /^[\p{P}\p{S}\u2500-\u257f\s]+$/u;
const SPINNER_LINE = /^[\u2800-\u28ff◐◓◑◒◴◵◶◷✳✶✻✽✦✧·•\s]+$/;
const LEADING_MARKS = /^[\s\u2800-\u28ff◐◓◑◒◴◵◶◷◆●•✓✔✅✗✘❌✳✶✻✽✦✧›>]+/u;
const BARE_PROMPT = /^[~:/\w.\-()@\s]*[❯$%#]\s*$/;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}\b(?:\/[^\s'")]*)?/i;
const LISTENING_PORT = /\blistening on\s+(?:port\s+)?\s*:?\s*(\d{2,5})\b/i;
const ERROR_HINT = /\b(?:error|failed|exception|traceback|panic|fatal)\b|\bexit code [1-9]/i;

function isSqueezedNarrowCapture(lines) {
  const recent = lines.slice(-40).map(l => l.trim()).filter(Boolean);
  if (recent.length < 4) return false;
  const widths = recent.map(l => [...l.replace(/\s+/g, '')].length);
  const narrowCount = widths.filter(w => w <= 3).length;
  if (narrowCount / recent.length >= 0.85 && Math.max(...widths) <= 4) return true;
  const nonRule = recent.filter(l => !PURE_RULE_OR_SYMBOL.test(l));
  if (nonRule.length >= 4) {
    const nonRuleWidths = nonRule.map(l => [...l.replace(/\s+/g, '')].length);
    if (nonRuleWidths.filter(w => w <= 5).length / nonRule.length >= 0.85 && Math.max(...nonRuleWidths) <= 6) {
      return true;
    }
  }
  return false;
}

function isFreshWelcomeSplash(lines) {
  const recent = lines.slice(-40).map(l => l.trim()).filter(Boolean);
  if (!recent.length) return false;
  let bannerIdx = -1;
  for (let i = recent.length - 1; i >= 0; i--) {
    if (WELCOME_BANNER.test(recent[i])) {
      bannerIdx = i;
      break;
    }
  }
  if (bannerIdx < 0) return false;
  const tail = recent.slice(bannerIdx + 1);
  const isChromeOrBare = (line) => {
    if (SPINNER_LINE.test(line) || PURE_RULE_OR_SYMBOL.test(line) || CHROME.some(p => p.test(line))) return true;
    const cleaned = line.replace(LEADING_MARKS, '').trim();
    return !cleaned || BARE_PROMPT.test(cleaned) || CHROME.some(p => p.test(cleaned));
  };
  const dismissIdx = tail.findIndex(line => /^\s*esc\s+to\s+dismiss\b/i.test(line));
  if (dismissIdx >= 0) {
    return tail.slice(dismissIdx + 1).every(isChromeOrBare);
  }
  const dividerIdx = tail.findIndex(line => /^[─━═]{4,}$/.test(line));
  if (dividerIdx >= 0 && dividerIdx <= 5) {
    return tail.slice(dividerIdx + 1).every(isChromeOrBare);
  }
  return tail.every(isChromeOrBare);
}

function extractContextPct(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const antigravity = line.match(/\bctx\s*[█▓░▒·\s]*(\d+(?:\.\d+)?)%/i);
    const codex = line.match(/(\d+(?:\.\d+)?)%\s*context\s*left\b/i);
    const claude = line.match(/\bcontext:\s*(\d+(?:\.\d+)?)%/i);
    const match = antigravity || codex || claude;
    if (!match) continue;
    const rawPct = Number(match[1]);
    const usedPct = match === codex ? 100 - rawPct : rawPct;
    if (Number.isFinite(usedPct)) return Math.max(0, Math.min(100, Math.round(usedPct)));
  }
  return null;
}

export function stripAnsiAndControl(raw) {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[ -/]*[0-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/(^|\n)[^\n]*\r/g, '$1')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export function cleanPaneExcerpt(rawOrLines, { maxLines = 2, paneWidth = null } = {}) {
  const lines = stripAnsiAndControl(Array.isArray(rawOrLines) ? rawOrLines.join('\n') : rawOrLines).split('\n');
  const contextPct = extractContextPct(lines);
  if (
    (Number.isFinite(paneWidth) && paneWidth > 0 && paneWidth < MIN_READABLE_SUMMARY_COLS)
    || isSqueezedNarrowCapture(lines)
    || isFreshWelcomeSplash(lines)
  ) {
    return { text: '', lines: [], kindHint: 'empty', url: null, contextPct };
  }
  const meaningful = [];
  let candidates = 0;
  let url = null;
  let isError = false;

  for (let i = lines.length - 1; i >= 0 && candidates < 40; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    candidates++;
    if (SPINNER_LINE.test(line) || CHROME.some(pattern => pattern.test(line))) continue;

    const cleaned = line.replace(LEADING_MARKS, '').trim();
    if (!cleaned || BARE_PROMPT.test(cleaned) || CHROME.some(pattern => pattern.test(cleaned))) continue;
    const compactChars = [...cleaned.replace(/\s/g, '')];
    if (compactChars.length <= 2) continue;
    const symbols = cleaned.match(/[\p{P}\u2500-\u257f=~]/gu)?.length ?? 0;
    if (symbols >= compactChars.length * 0.7) continue;

    if (!url) {
      const port = cleaned.match(LISTENING_PORT)?.[1];
      url = cleaned.match(LOCAL_URL)?.[0] ?? (port ? 'http://localhost:' + port : null);
    }
    isError ||= ERROR_HINT.test(cleaned);
    const trimmedClause = cleaned.replace(/^[）)】\].,;:。，；：、\s]+/, '').trim();
    if ([...trimmedClause.replace(/\s/g, '')].length <= 2) continue;
    meaningful.push(trimmedClause);
  }

  const selected = meaningful.slice(0, maxLines).reverse().map(line => {
    return line.length <= 140 ? line : line.slice(0, 139).replace(/[\ud800-\udbff]$/, '') + '…';
  });
  const kindHint = !meaningful.length ? 'empty' : isError ? 'error' : url ? 'server' : 'output';
  return { text: selected.join('\n'), lines: selected, kindHint, url, contextPct };
}
