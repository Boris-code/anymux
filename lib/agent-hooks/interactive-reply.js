// Agent-aware PTY keystroke encoder, interactive prompt card parser, safe menu key validator,
// and paced tmux key sender for quick-reply and approval flows.

import { normalizeAgentType } from '../agent-status.js';
import { validatePaneId } from '../tmux.js';

export const ESCAPE_KEY = '\x1b';
export const ENTER_KEY = '\r';
export const TAB_KEY = '\t';
export const BACKSPACE_KEY = '\x7f';
export const ARROW_UP_KEY = '\x1b[A';
export const ARROW_DOWN_KEY = '\x1b[B';
export const ARROW_RIGHT_KEY = '\x1b[C';
export const ARROW_LEFT_KEY = '\x1b[D';

export const DEFAULT_STEP_DELAY_MS = 45;
const MAX_KEY_GROUPS = 128;
const MAX_TEXT_BYTES = 16 * 1024;
const STARTUP_MENU_LABEL_MAX = 300;
const STARTUP_MENU_DESCRIPTION_MAX = 4000;
const STARTUP_MENU_CHOICES_MAX = 9;

// Strict whitelist matching Orca MENU_KEYS_RE: zero or more Up/Down arrows followed by CR.
const MENU_KEYS_RE = /^(?:\x1b\[[AB])*\r$/;
const RECOMMENDED_SUFFIX_RE = /\s*\((?:recommended|推荐)\)\s*$/i;
const ATOMIC_CONTROL_SEQ_RE = /^(?:\x1b\[[ABCD]|\r|\n|\x1b|\t|\x7f)+$/;
const ATOMIC_CONTROL_TOKEN_RE = /\x1b\[[ABCD]|[\r\n\x1b\t\x7f]/g;

const DIGIT_APPROVAL_AGENTS = new Set([
  'claude',
  'claude-agent-teams',
  'openclaude',
  'qoder',
  'qoder-cn',
  'codex',
]);

const SELECTOR_STEP_AGENTS = new Set([
  'claude',
  'claude-agent-teams',
  'openclaude',
  'qoder',
  'qoder-cn',
  'antigravity',
  'codex',
  'opencode',
  'opencode2',
  'zcode',
]);

const TERMINAL_ONLY_ASK_AGENTS = new Set([
  'omp',
]);

const RAW_KEY_TO_TMUX = Object.freeze({
  '\r': 'Enter',
  '\n': 'Enter',
  '\x1b': 'Escape',
  '\t': 'Tab',
  '\x7f': 'BSpace',
  '\x1b[A': 'Up',
  '\x1b[B': 'Down',
  '\x1b[C': 'Right',
  '\x1b[D': 'Left',
});

export function normalizeInteractiveAgent(agentType) {
  if (!agentType) return '';
  const normalized = normalizeAgentType(agentType);
  if (normalized) return normalized;
  return String(agentType).trim().toLowerCase();
}

export function requiresTerminalForQuestion(agentType) {
  return TERMINAL_ONLY_ASK_AGENTS.has(normalizeInteractiveAgent(agentType));
}

/**
 * Strict whitelist for startup-menu / folder-trust keystrokes:
 * only zero or more Up/Down arrow keys followed by Enter (`\r`), or plain Escape (`\x1b`).
 */
export function validateSafeMenuKey(send) {
  if (typeof send !== 'string' || send.length === 0) return false;
  return send === ESCAPE_KEY || MENU_KEYS_RE.test(send);
}

/**
 * Agent-specific keystroke sequence for binary Allow / Deny approval prompts.
 */
export function resolveApprovalKeys(agentType, decision = 'allow') {
  const agent = normalizeInteractiveAgent(agentType);
  const isDeny = decision === false || String(decision || '').trim().toLowerCase() === 'deny';

  if (DIGIT_APPROVAL_AGENTS.has(agent)) {
    return isDeny ? [{ raw: ESCAPE_KEY }] : [{ raw: '1' }];
  }
  if (agent === 'antigravity') {
    return isDeny ? [{ raw: ESCAPE_KEY }] : [{ raw: ENTER_KEY }];
  }
  return isDeny
    ? [{ raw: 'n' }, { raw: ENTER_KEY }]
    : [{ raw: 'y' }, { raw: ENTER_KEY }];
}

function tryParseJson(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function stripRecommendedLabel(label) {
  const raw = String(label || '').trim();
  const stripped = raw.replace(RECOMMENDED_SUFFIX_RE, '').trim();
  if (stripped && stripped !== raw) {
    return { displayLabel: stripped, recommended: true };
  }
  return { displayLabel: raw, recommended: false };
}

function normalizeQuestionOption(rawOpt) {
  if (typeof rawOpt === 'string') {
    const label = rawOpt.trim();
    if (!label) return null;
    const { displayLabel, recommended } = stripRecommendedLabel(label);
    return { label, displayLabel, recommended };
  }
  if (!rawOpt || typeof rawOpt !== 'object') return null;
  const rawLabel = rawOpt.label ?? rawOpt.title ?? rawOpt.name ?? rawOpt.value ?? '';
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : String(rawLabel || '').trim();
  if (!label) return null;
  const parsed = stripRecommendedLabel(label);
  const recommended = Boolean(rawOpt.recommended === true || parsed.recommended);
  const description = typeof rawOpt.description === 'string' && rawOpt.description.trim()
    ? rawOpt.description.trim()
    : undefined;
  const preview = typeof rawOpt.preview === 'string' && rawOpt.preview.length > 0
    ? rawOpt.preview
    : undefined;
  return {
    label,
    displayLabel: parsed.displayLabel,
    recommended,
    ...(description ? { description } : {}),
    ...(preview ? { preview } : {}),
  };
}

function normalizeQuestionItem(rawQ) {
  if (!rawQ || typeof rawQ !== 'object') return null;
  const questionText = [rawQ.question, rawQ.title, rawQ.prompt, rawQ.header, rawQ.label]
    .find((v) => typeof v === 'string' && v.trim());
  const options = Array.isArray(rawQ.options)
    ? rawQ.options.map(normalizeQuestionOption).filter(Boolean)
    : [];
  const header = typeof rawQ.header === 'string' && rawQ.header.trim() ? rawQ.header.trim() : undefined;
  const text = questionText ? questionText.trim() : '';
  if (!text && options.length === 0) return null;
  const hasPreviews = Boolean(rawQ.hasPreviews === true || options.some((opt) => Boolean(opt.preview)));
  return {
    question: text,
    ...(header ? { header } : {}),
    multiSelect: Boolean(rawQ.multiSelect ?? rawQ.multi_select ?? rawQ.isMultiSelect),
    options,
    ...(hasPreviews ? { hasPreviews: true } : {}),
    ...(rawQ.required === true ? { required: true } : {}),
  };
}

function isBoundedText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/**
 * Parse `interactivePrompt` JSON (or plain fallback metadata) into a unified card structure
 * supporting `questions[]`, `approval`, `folderTrust`, `startupMenu`, and `interactive`.
 */
export function parseInteractivePromptCard(
  interactivePrompt,
  { agentType = '', toolName = '', interactiveKind = '', reason = '' } = {},
) {
  const cleanAgent = normalizeInteractiveAgent(agentType);
  const cleanTool = typeof toolName === 'string' ? toolName.trim() : '';
  const cleanKind = typeof interactiveKind === 'string' ? interactiveKind.trim().toLowerCase() : '';
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';

  const parsed = tryParseJson(interactivePrompt);
  if (parsed && !Array.isArray(parsed)) {
    if (Array.isArray(parsed.questions) && parsed.questions.length > 0) {
      const questions = parsed.questions.map(normalizeQuestionItem).filter(Boolean);
      if (questions.length > 0) {
        return {
          kind: 'question',
          agentType: cleanAgent,
          toolName: cleanTool,
          title: questions[0].question || cleanReason,
          questions,
          replyAsMessage: Boolean(parsed.replyAsMessage === true),
        };
      }
    }

    if (typeof parsed.question === 'string' && parsed.question.trim()) {
      const single = normalizeQuestionItem(parsed);
      if (single) {
        return {
          kind: 'question',
          agentType: cleanAgent,
          toolName: cleanTool,
          title: single.question || cleanReason,
          questions: [single],
          replyAsMessage: Boolean(parsed.replyAsMessage === true),
        };
      }
    }

    if (parsed.folderTrust && typeof parsed.folderTrust === 'object' && !Array.isArray(parsed.folderTrust)) {
      const ft = parsed.folderTrust;
      const escBack = ft.escBack === true;
      let trustSend = null;
      if ('trustSend' in ft && ft.trustSend !== null && ft.trustSend !== undefined) {
        if (typeof ft.trustSend !== 'string' || !MENU_KEYS_RE.test(ft.trustSend)) {
          return null;
        }
        trustSend = ft.trustSend;
      }
      const description = typeof ft.description === 'string' && ft.description.trim()
        ? ft.description.trim()
        : cleanReason;
      return {
        kind: 'trust',
        agentType: cleanAgent,
        toolName: cleanTool,
        title: description || '是否信任此目录？',
        description,
        folderTrust: {
          trustSend,
          exitSend: ESCAPE_KEY,
          escBack,
        },
      };
    }

    if (
      parsed.startupMenu
      && typeof parsed.startupMenu === 'object'
      && !Array.isArray(parsed.startupMenu)
      && Array.isArray(parsed.startupMenu.choices)
    ) {
      const menu = parsed.startupMenu;
      const choices = [];
      for (const choice of menu.choices.slice(0, STARTUP_MENU_CHOICES_MAX)) {
        const label = choice?.label;
        const send = choice?.send;
        if (!isBoundedText(label, STARTUP_MENU_LABEL_MAX) || !validateSafeMenuKey(send)) {
          return null;
        }
        choices.push({ label: label.trim(), send });
      }
      const description = isBoundedText(menu.description, STARTUP_MENU_DESCRIPTION_MAX)
        ? menu.description.trim()
        : (typeof menu.description === 'string' && menu.description.length > STARTUP_MENU_DESCRIPTION_MAX
            ? menu.description.slice(0, STARTUP_MENU_DESCRIPTION_MAX).trim()
            : cleanReason);
      return {
        kind: 'menu',
        agentType: cleanAgent,
        toolName: cleanTool,
        title: description || cleanReason,
        description,
        startupMenu: {
          ...(description ? { description } : {}),
          choices,
        },
        choices,
      };
    }

    if (parsed.approval && typeof parsed.approval === 'object' && !Array.isArray(parsed.approval)) {
      const tool = typeof parsed.approval.tool === 'string' && parsed.approval.tool.trim()
        ? parsed.approval.tool.trim()
        : cleanTool;
      const summary = typeof parsed.approval.summary === 'string'
        ? parsed.approval.summary.trim()
        : '';
      const noAlways = parsed.approval.noAlways === true;
      return {
        kind: 'approval',
        agentType: cleanAgent,
        toolName: tool,
        title: summary ? (tool ? `${tool}: ${summary}` : summary) : (tool || cleanReason),
        approval: {
          tool,
          ...(summary ? { summary } : {}),
          ...(noAlways ? { noAlways: true } : {}),
        },
      };
    }

    if (parsed.interactive && typeof parsed.interactive === 'object' && !Array.isArray(parsed.interactive)) {
      const tool = typeof parsed.interactive.tool === 'string' && parsed.interactive.tool.trim()
        ? parsed.interactive.tool.trim()
        : cleanTool;
      const summary = typeof parsed.interactive.summary === 'string'
        ? parsed.interactive.summary.trim()
        : '';
      return {
        kind: cleanKind === 'plan' ? 'plan' : 'interactive',
        agentType: cleanAgent,
        toolName: tool,
        title: summary || tool || cleanReason,
        interactive: {
          tool,
          ...(summary ? { summary } : {}),
        },
      };
    }
  }

  const plainText = typeof interactivePrompt === 'string' ? interactivePrompt.trim() : '';
  const safeText = plainText && plainText[0] !== '{' && plainText[0] !== '[' ? plainText : '';
  if (!safeText && !cleanKind && !cleanTool && !cleanReason) {
    return null;
  }

  const fallbackKind = cleanKind || 'approval';
  const summary = safeText || cleanReason;
  return {
    kind: fallbackKind,
    agentType: cleanAgent,
    toolName: cleanTool,
    title: summary || cleanTool,
    ...(fallbackKind === 'approval'
      ? { approval: { tool: cleanTool, ...(summary ? { summary } : {}) } }
      : { interactive: { tool: cleanTool, ...(summary ? { summary } : {}) } }),
  };
}

function collapseInlineText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function normalizeSelections(questions, selections) {
  const list = Array.isArray(selections) ? selections : [];
  return questions.map((q, qi) => {
    const sel = list[qi];
    const optCount = Array.isArray(q.options) ? q.options.length : 0;
    const seen = new Set();
    const indices = [];
    if (Array.isArray(sel?.indices)) {
      for (const rawIdx of sel.indices) {
        const n = Number(rawIdx);
        if (!Number.isInteger(n) || n < 0) continue;
        if (optCount > 0 && n >= optCount) continue;
        if (!seen.has(n)) {
          seen.add(n);
          indices.push(n);
        }
      }
    }
    const other = typeof sel?.other === 'string' ? sel.other.trim() : '';
    return { indices, other };
  });
}

function answerLabels(question, sel) {
  const labels = (sel?.indices || [])
    .map((idx) => question?.options?.[idx]?.label || '')
    .filter((label) => label.length > 0);
  const other = (sel?.other || '').trim();
  return other ? [...labels, other] : labels;
}

export function askAnswerQuote(question) {
  const text = String(question?.question || '').replace(/[\r\n]+/g, ' ').trim();
  return `> ${text}\n\n`;
}

export function formatAskAnswer(prompt, selections, { replyAsMessage = false } = {}) {
  const questions = Array.isArray(prompt?.questions) ? prompt.questions : [];
  const norm = normalizeSelections(questions, selections);
  const useQuote = Boolean(replyAsMessage || prompt?.replyAsMessage);
  if (useQuote) {
    return questions
      .flatMap((q, i) => {
        const answer = answerLabels(q, norm[i]).join(', ');
        return answer ? [`${askAnswerQuote(q)}${answer}`] : [];
      })
      .join('\n\n');
  }
  return questions.map((q, i) => answerLabels(q, norm[i]).join(', ')).join('\n');
}

/**
 * Claude / Antigravity / OpenCode interactive selector keystroke sequence
 * (aligned with Orca `buildAskAnswerKeys`).
 */
export function buildAskAnswerKeys(prompt, selections) {
  const questions = Array.isArray(prompt?.questions) ? prompt.questions : [];
  if (questions.length === 0) return [];
  const norm = normalizeSelections(questions, selections);
  const multiQuestion = questions.length > 1;
  const groups = [];

  questions.forEach((q, qi) => {
    const sel = norm[qi];
    const other = collapseInlineText(sel.other);
    const optCount = Array.isArray(q.options) ? q.options.length : 0;
    const typeSomething = String(optCount + 1);

    if (q.hasPreviews && (other || sel.indices.length > 0)) {
      const index = sel.indices[0];
      if (index === 0 && other && optCount > 1) {
        groups.push({ raw: '2' }, { raw: '1' });
      } else if (index !== undefined) {
        groups.push({ raw: String(index + 1) });
      }
      if (other) {
        groups.push({ raw: 'n' }, { text: other });
      }
      groups.push({ raw: ENTER_KEY });
    } else if (q.multiSelect) {
      for (const idx of sel.indices) {
        groups.push({ raw: String(idx + 1) });
      }
      if (other) {
        groups.push({ raw: typeSomething }, { text: other }, { raw: ENTER_KEY });
      }
      groups.push({ raw: ARROW_RIGHT_KEY });
    } else if (other) {
      const combined = collapseInlineText(answerLabels(q, sel).join(', '));
      groups.push({ raw: typeSomething }, { text: combined }, { raw: ENTER_KEY });
    } else if (sel.indices.length > 0) {
      groups.push({ raw: String(sel.indices[0] + 1) });
    } else if (multiQuestion) {
      groups.push({ raw: ARROW_RIGHT_KEY });
    }
  });

  const endsOnSubmitTab = multiQuestion || (questions.length === 1 && questions[0].multiSelect === true);
  if (endsOnSubmitTab && groups.length > 0) {
    groups.push({ raw: ENTER_KEY });
  }
  return groups;
}

/**
 * Codex interactive selector keystroke sequence
 * (aligned with Orca `buildCodexAskAnswerKeys`).
 */
export function buildCodexAskAnswerKeys(prompt, selections) {
  const questions = Array.isArray(prompt?.questions) ? prompt.questions : [];
  if (questions.length === 0) return [];
  const norm = normalizeSelections(questions, selections);
  const groups = [];
  let hasUnanswered = false;

  questions.forEach((q, qi) => {
    const sel = norm[qi];
    const selectedIndex = sel.indices[0];
    const note = collapseInlineText(sel.other);
    const optCount = Array.isArray(q.options) ? q.options.length : 0;

    if (note) {
      const targetIndex = selectedIndex !== undefined ? selectedIndex : optCount;
      const rowCount = optCount + 1;
      const nextSteps = targetIndex;
      const previousSteps = rowCount - targetIndex;
      const usePrevious = previousSteps < nextSteps;
      const navKey = usePrevious ? ARROW_UP_KEY : ARROW_DOWN_KEY;
      const navSteps = usePrevious ? previousSteps : nextSteps;
      for (let step = 0; step < navSteps; step += 1) {
        groups.push({ raw: navKey });
      }
      groups.push({ raw: TAB_KEY }, { text: note }, { raw: ENTER_KEY });
      return;
    }

    if (selectedIndex !== undefined) {
      groups.push({ raw: String(selectedIndex + 1) });
      return;
    }

    hasUnanswered = true;
    groups.push({ raw: BACKSPACE_KEY });
    if (qi < questions.length - 1) {
      groups.push({ raw: ARROW_RIGHT_KEY });
    } else {
      groups.push({ raw: ENTER_KEY });
    }
  });

  if (hasUnanswered) {
    groups.push({ raw: ENTER_KEY });
  }
  return groups;
}

/**
 * Build paced key groups (or `{ requiresTerminal: true }`) for answering an interactive question prompt.
 */
export function buildQuestionAnswerKeys({
  agentType = '',
  interactivePrompt = '',
  selections = [],
  asyncAttention = false,
} = {}) {
  const agent = normalizeInteractiveAgent(agentType);
  if (requiresTerminalForQuestion(agent)) {
    return { requiresTerminal: true, replyAsMessage: false, keys: [] };
  }

  const card = parseInteractivePromptCard(interactivePrompt, { agentType: agent, interactiveKind: 'question' });
  const questions = card?.kind === 'question' ? card.questions : [];
  if (questions.length === 0) {
    return { requiresTerminal: false, replyAsMessage: false, keys: [] };
  }

  const norm = normalizeSelections(questions, selections);
  const hasAnyAnswer = norm.some((sel) => sel.indices.length > 0 || sel.other.length > 0);
  if (!hasAnyAnswer) {
    return { requiresTerminal: false, replyAsMessage: false, keys: [] };
  }

  const replyAsMessage = Boolean(asyncAttention || card.replyAsMessage);
  if (replyAsMessage) {
    const message = formatAskAnswer({ questions, replyAsMessage: true }, norm, { replyAsMessage: true });
    if (!message) {
      return { requiresTerminal: false, replyAsMessage: true, keys: [] };
    }
    return {
      requiresTerminal: false,
      replyAsMessage: true,
      message,
      keys: [{ text: message }, { raw: ENTER_KEY }],
    };
  }

  if (SELECTOR_STEP_AGENTS.has(agent)) {
    const keys = agent === 'codex'
      ? buildCodexAskAnswerKeys({ questions }, norm)
      : buildAskAnswerKeys({ questions }, norm);
    return { requiresTerminal: false, replyAsMessage: false, keys };
  }

  const message = formatAskAnswer({ questions }, norm, { replyAsMessage: false });
  if (!message) {
    return { requiresTerminal: false, replyAsMessage: true, keys: [] };
  }
  return {
    requiresTerminal: false,
    replyAsMessage: true,
    message,
    keys: [{ text: message }, { raw: ENTER_KEY }],
  };
}

function sanitizeLiteralText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\x1b/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function expandKeyGroups(keyGroups) {
  const steps = [];
  for (const group of keyGroups) {
    if (!group || typeof group !== 'object') continue;
    if (typeof group.raw === 'string' && group.raw.length > 0) {
      if (RAW_KEY_TO_TMUX[group.raw]) {
        steps.push({ kind: 'key', tmuxKey: RAW_KEY_TO_TMUX[group.raw] });
      } else if (ATOMIC_CONTROL_SEQ_RE.test(group.raw)) {
        const tokens = group.raw.match(ATOMIC_CONTROL_TOKEN_RE) || [];
        for (const token of tokens) {
          const tmuxKey = RAW_KEY_TO_TMUX[token];
          if (tmuxKey) steps.push({ kind: 'key', tmuxKey });
        }
      } else {
        const safe = sanitizeLiteralText(group.raw).replace(/[\r\n]/g, '');
        if (safe) steps.push({ kind: 'literal', text: safe });
      }
    } else if (typeof group.text === 'string' && group.text.length > 0) {
      const safe = sanitizeLiteralText(group.text);
      if (!safe) continue;
      if (Buffer.byteLength(safe, 'utf8') > MAX_TEXT_BYTES) {
        throw new Error('Reply text exceeds 16 KiB limit');
      }
      steps.push({ kind: 'text', text: safe });
    }
  }
  return steps;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Send paced keystroke groups to a tmux pane so TUIs redraw between steps.
 * Maps control keys (`\r`->Enter, `\x1b`->Escape, `\t`->Tab, `\x1b[A/B/C/D`->Up/Down/Right/Left, `\x7f`->BSpace)
 * and sends literal text via `send-keys -t <paneId> -l -- <text>` (or bracketed paste for multi-line text).
 */
export async function sendPacedKeysToPane(
  tmux,
  paneId,
  keyGroups,
  { stepDelayMs = DEFAULT_STEP_DELAY_MS, sleep = defaultSleep } = {},
) {
  if (!validatePaneId(paneId)) {
    throw new Error(`Invalid paneId: ${paneId}`);
  }
  if (!tmux || typeof tmux.run !== 'function') {
    throw new Error('tmux runner unavailable');
  }
  if (!Array.isArray(keyGroups) || keyGroups.length === 0) {
    return { sent: 0 };
  }

  const steps = expandKeyGroups(keyGroups);
  if (steps.length > MAX_KEY_GROUPS) {
    throw new Error(`Key sequence exceeds maximum of ${MAX_KEY_GROUPS} steps`);
  }
  const delayMs = Number.isFinite(Number(stepDelayMs)) ? Math.max(0, Number(stepDelayMs)) : DEFAULT_STEP_DELAY_MS;

  for (let i = 0; i < steps.length; i += 1) {
    if (i > 0 && delayMs > 0) {
      await sleep(delayMs);
    }
    const step = steps[i];
    if (step.kind === 'key') {
      await tmux.run(['send-keys', '-t', paneId, step.tmuxKey]);
    } else if (step.kind === 'text' && step.text.includes('\n') && typeof tmux.prefillText === 'function') {
      await tmux.prefillText(paneId, step.text);
    } else {
      await tmux.run(['send-keys', '-t', paneId, '-l', '--', step.text]);
    }
  }

  return { sent: steps.length };
}

/**
 * Summarize a keystroke group array into a compact label for audit/dispatch return values.
 */
export function summarizeKeyGroups(keyGroups) {
  if (!Array.isArray(keyGroups) || keyGroups.length === 0) return '';
  const first = keyGroups[0];
  if (first?.raw && RAW_KEY_TO_TMUX[first.raw]) return RAW_KEY_TO_TMUX[first.raw];
  if (typeof first?.raw === 'string' && first.raw) return first.raw;
  if (typeof first?.text === 'string' && first.text) return 'text';
  return '';
}
