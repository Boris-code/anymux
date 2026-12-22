// Interactive tool detection & approval/question payload normalization.

const INTERACTIVE_TOOLS = new Set([
  'askuserquestion',
  'ask_user_question',
  'askquestion',
  'ask_question',
  'askuser',
  'ask_user',
  'request_user_input',
  'askpermission',
  'ask_permission',
  'requestpermission',
  'request_permission',
  'exitplanmode',
  'exit_plan_mode',
]);

function compactToolKey(toolName) {
  return String(toolName || '').trim().replaceAll(/[^a-z0-9]/gi, '').toLowerCase();
}

export function canonicalToolName(toolName) {
  return String(toolName || '').trim();
}

export function isInteractiveToolName(toolName) {
  const normalized = canonicalToolName(toolName).toLowerCase();
  if (!normalized) return false;
  if (INTERACTIVE_TOOLS.has(normalized)) return true;
  return isAskUserQuestionTool(toolName) || isApprovalInteractiveTool(toolName) || isPlanInteractiveTool(toolName);
}

export function isAskUserQuestionTool(toolName) {
  const compact = compactToolKey(toolName);
  if (!compact) return false;
  return (
    compact === 'askuserquestion'
    || compact === 'askquestion'
    || compact === 'askuser'
    || compact.includes('requestuserinput')
  );
}

export function isApprovalInteractiveTool(toolName) {
  const compact = compactToolKey(toolName);
  return compact === 'askpermission' || compact === 'requestpermission';
}

export function isPlanInteractiveTool(toolName) {
  const compact = compactToolKey(toolName);
  return compact === 'exitplanmode';
}

export function isAsyncInteractiveToolName(toolName) {
  const normalized = canonicalToolName(toolName).toLowerCase();
  return (
    normalized === 'request_user_input_async'
    || (normalized.includes('request_user_input') && normalized.includes('async'))
  );
}

export function summarizeApprovalInput(toolInput) {
  if (toolInput && typeof toolInput === 'object') {
    const direct = toolInput.command ?? toolInput.file_path ?? toolInput.path ?? toolInput.url ?? toolInput.pattern;
    if (typeof direct === 'string' && direct.length > 0) {
      return direct.length > 200 ? `${direct.slice(0, 200)}…` : direct;
    }
  }
  if (typeof toolInput === 'string' && toolInput.length > 0) {
    return toolInput.length > 200 ? `${toolInput.slice(0, 200)}…` : toolInput;
  }
  try {
    const json = JSON.stringify(toolInput) ?? '';
    return json.length > 200 ? `${json.slice(0, 200)}…` : json;
  } catch {
    return '';
  }
}

export function deriveInteractivePrompt(toolName, toolInput, eventName = '') {
  const normalizedEvent = String(eventName || '').toLowerCase();
  const isPostTool = normalizedEvent === 'posttooluse'
    || normalizedEvent === 'post_tool_use'
    || normalizedEvent === 'posttoolusefailure'
    || normalizedEvent === 'post_tool_use_failure'
    || normalizedEvent === 'aftertool';
  if (isInteractiveToolName(toolName) && !isPostTool && toolInput !== undefined && toolInput !== null) {
    if (isAskUserQuestionTool(toolName)) {
      try {
        return typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput);
      } catch {
        return undefined;
      }
    }
    if (isApprovalInteractiveTool(toolName)) {
      return JSON.stringify({
        approval: { tool: canonicalToolName(toolName), summary: summarizeApprovalInput(toolInput) },
      });
    }
    return JSON.stringify({
      interactive: { tool: canonicalToolName(toolName), summary: summarizeApprovalInput(toolInput) },
    });
  }
  if ((normalizedEvent === 'permissionrequest' || normalizedEvent === 'permission_wait') && toolName) {
    return JSON.stringify({
      approval: { tool: canonicalToolName(toolName), summary: summarizeApprovalInput(toolInput) },
    });
  }
  return undefined;
}

export function extractToolResponseText(toolResponse) {
  if (typeof toolResponse === 'string' && toolResponse.length > 0) return toolResponse;
  if (!toolResponse || typeof toolResponse !== 'object') return undefined;
  for (const key of ['text_result_for_llm', 'textResultForLlm', 'text', 'message']) {
    const val = toolResponse[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  if (Array.isArray(toolResponse.content)) {
    for (const part of toolResponse.content) {
      if (part && typeof part === 'object' && typeof part.text === 'string' && part.text.trim()) {
        return part.text.trim();
      }
    }
  }
  return undefined;
}

function tryParseJson(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function extractQuestionTitle(toolInput) {
  let obj = toolInput;
  if (typeof obj === 'string') {
    const parsed = tryParseJson(obj);
    if (parsed && typeof parsed === 'object') {
      obj = parsed;
    } else {
      const trimmed = obj.trim();
      return trimmed && trimmed[0] !== '{' && trimmed[0] !== '[' ? trimmed : '';
    }
  }
  if (!obj || typeof obj !== 'object') return '';
  if (Array.isArray(obj.questions) && obj.questions[0]) {
    const q = obj.questions[0];
    if (typeof q.question === 'string' && q.question.trim()) return q.question.trim();
    if (typeof q.title === 'string' && q.title.trim()) return q.title.trim();
    if (typeof q.header === 'string' && q.header.trim()) return q.header.trim();
    if (typeof q.prompt === 'string' && q.prompt.trim()) return q.prompt.trim();
    if (typeof q.label === 'string' && q.label.trim()) return q.label.trim();
  }
  for (const key of ['question', 'title', 'prompt', 'message']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
  }
  return '';
}

export function classifyInteractiveKind(toolName, eventName = '', interactivePrompt = '') {
  if (isAskUserQuestionTool(toolName)) return 'question';
  if (isPlanInteractiveTool(toolName)) return 'plan';
  const parsed = tryParseJson(interactivePrompt);
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.questions) || typeof parsed.question === 'string') return 'question';
    if (parsed.folderTrust && typeof parsed.folderTrust === 'object') return 'trust';
    if (parsed.startupMenu && typeof parsed.startupMenu === 'object') return 'menu';
    if (parsed.interactive && typeof parsed.interactive === 'object') {
      if (isPlanInteractiveTool(parsed.interactive.tool)) return 'plan';
      if (isApprovalInteractiveTool(parsed.interactive.tool)) return 'approval';
    }
    if (parsed.approval && typeof parsed.approval === 'object') return 'approval';
  }
  if (isApprovalInteractiveTool(toolName)) return 'approval';
  if (/^elicitation$/i.test(String(eventName || '').trim())) {
    return 'question';
  }
  if (/^(permissionrequest|permission_wait)$/i.test(String(eventName || '').trim())) {
    return 'approval';
  }
  return '';
}

export function formatInteractivePromptLabel(rawPrompt, { toolName = '', interactiveKind = '', reason = '' } = {}) {
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  const text = typeof rawPrompt === 'string' ? rawPrompt.trim() : '';
  if (!text) return cleanReason;
  const parsed = tryParseJson(text);
  if (!parsed && (text[0] === '{' || text[0] === '[')) {
    return cleanReason;
  }
  if (!parsed) {
    return text;
  }
  if (Array.isArray(parsed.questions) || typeof parsed.question === 'string' || typeof parsed.title === 'string' || typeof parsed.prompt === 'string') {
    return extractQuestionTitle(parsed) || cleanReason || (interactiveKind === 'question' ? '待回答' : '');
  }
  if (parsed.folderTrust && typeof parsed.folderTrust === 'object') {
    return cleanReason || '信任此目录';
  }
  if (parsed.startupMenu && typeof parsed.startupMenu === 'object') {
    const desc = typeof parsed.startupMenu.description === 'string' ? parsed.startupMenu.description.trim() : '';
    if (desc) return desc.split('\n')[0].trim();
    return cleanReason || '启动确认';
  }
  if (parsed.approval && typeof parsed.approval === 'object') {
    const tool = canonicalToolName(parsed.approval.tool || toolName);
    const summary = typeof parsed.approval.summary === 'string' ? parsed.approval.summary.trim() : '';
    if (summary && summary[0] !== '{') return tool ? `${tool}: ${summary}` : summary;
    return tool ? `允许 ${tool}` : cleanReason;
  }
  if (parsed.interactive && typeof parsed.interactive === 'object') {
    const tool = canonicalToolName(parsed.interactive.tool || toolName);
    const summary = typeof parsed.interactive.summary === 'string' ? parsed.interactive.summary.trim() : '';
    if (summary && summary[0] !== '{') return summary;
    return isPlanInteractiveTool(tool) ? '等待审批方案' : (tool || cleanReason);
  }
  return extractQuestionTitle(parsed) || cleanReason;
}
