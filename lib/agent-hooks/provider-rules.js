// Provider-specific hook event normalization & subagent noise filtering.

import {
  classifyInteractiveKind,
  deriveInteractivePrompt,
  extractQuestionTitle,
  extractToolResponseText,
  isAskUserQuestionTool,
  isAsyncInteractiveToolName,
  isInteractiveToolName,
  summarizeApprovalInput,
} from './interactive-tool.js';
import { parseClaudeBackgroundTasks } from './lifecycle-rules.js';
import { extractSpawnedSubagent, summarizeToolDetail } from './subagent-metadata.js';

const CURSOR_EVENT_MAP = Object.freeze({
  beforesubmiteditprompt: 'UserPromptSubmit',
  beforesubmittedprompt: 'UserPromptSubmit',
  beforepromptsubmit: 'UserPromptSubmit',
  beforeshellexecution: 'PreToolUse',
  aftershellexecution: 'PostToolUse',
  beforemcpexecution: 'PreToolUse',
  aftermcpexecution: 'PostToolUse',
  beforereadfile: 'PreToolUse',
  afterfileedit: 'PostToolUse',
  afteragentthought: 'agent_running',
  afteragentresponse: 'agent_stop',
  stop: 'Stop',
  sessionstart: 'SessionStart',
  sessionend: 'SessionEnd',
  subagentstart: 'SubagentStart',
  subagentstop: 'SubagentStop',
});

export function shouldIgnoreHookPayload(raw) {
  if (!raw || typeof raw !== 'object') return false;
  // Subagent Stop/PostTool from sidechain transcripts must not retire parent agent status;
  // explicit SubagentStart/SubagentStop track child counts separately.
  if (raw.isSidechain === true || raw.is_sidechain === true) return true;
  if (String(raw.agent_role || raw.agentRole || '').toLowerCase() === 'sidechain') return true;
  // Async question tools (e.g. request_user_input_async) finish immediately with a PostToolUse
  // while the user prompt remains queued in the UI; ignore the immediate non-error PostToolUse
  // so it does not wipe waiting_attention 7ms after PreToolUse.
  const eventName = String(raw.event || raw.hook_event_name || raw.hookEventName || '').toLowerCase();
  const isPostTool = eventName === 'posttooluse' || eventName === 'post_tool_use' || eventName === 'aftertool';
  const toolName = raw.tool_name || raw.toolName || raw.toolCall?.name || raw.toolCall?.toolName || raw.toolCall?.tool_name || raw.name || '';
  if (isPostTool && !raw.is_error && isAsyncInteractiveToolName(toolName)) {
    return true;
  }
  return false;
}

export function normalizeProviderHookInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return rawInput;
  const raw = { ...rawInput };
  const agentHint = String(raw.agent || raw.source || raw.cli || '').toLowerCase();
  const rawEvent = String(raw.event || raw.hook_event_name || raw.hookEventName || raw.type || '').trim();
  const lowerEvent = rawEvent.toLowerCase();

  // Map provider-specific event aliases (e.g. Cursor) when event isn't already canonical.
  if (agentHint.includes('cursor') || raw.cursor_version || raw.conversation_id && raw.workspace_roots) {
    const mapped = CURSOR_EVENT_MAP[lowerEvent];
    if (mapped) {
      raw.event = mapped;
    }
    if (!raw.agent && !raw.source) raw.agent = 'cursor';
    if (!raw.cwd && Array.isArray(raw.workspace_roots) && typeof raw.workspace_roots[0] === 'string') {
      raw.cwd = raw.workspace_roots[0];
    }
  }

  // Claude / Codex / Antigravity / DSH structured tool fields (including agy toolCall.args)
  const toolName = raw.tool_name || raw.toolName || raw.toolCall?.name || raw.toolCall?.toolName || raw.toolCall?.tool_name || raw.name || '';
  const toolInput = raw.tool_input ?? raw.toolInput ?? raw.toolCall?.input ?? raw.toolCall?.args ?? raw.input;
  const eventForTool = raw.event || raw.hook_event_name || raw.hookEventName || '';

  // Antigravity emits Stop with fullyIdle=false while child subagents or background commands still hold the run open.
  const isStopEvent = /^(stop|agent_stop|agent_stopped)$/i.test(String(eventForTool));
  if (isStopEvent && (raw.fullyIdle === false || raw.fully_idle === false)) {
    raw.stopStillBusy = true;
    raw.event = 'agent_running';
  }

  // Normalize Claude TeammateIdle / PostCompact / Elicitation lifecycle hooks
  if (lowerEvent === 'teammateidle' || lowerEvent === 'teammate_idle') {
    raw.event = 'TeammateIdle';
  } else if (lowerEvent === 'postcompact' || lowerEvent === 'post_compact') {
    raw.event = 'PostCompact';
    if (typeof raw.trigger === 'string') {
      raw.trigger = raw.trigger.trim().toLowerCase();
    }
  } else if (lowerEvent === 'elicitation') {
    raw.event = 'Elicitation';
    raw.interactiveKind = raw.interactiveKind || 'question';
    if (!raw.reason) {
      const elicitReason = [raw.message, raw.prompt, raw.mcp_server_name, raw.serverName]
        .find((v) => typeof v === 'string' && v.trim().length > 0);
      if (elicitReason) raw.reason = elicitReason.trim();
    }
  } else if (lowerEvent === 'elicitationresult' || lowerEvent === 'elicitation_result') {
    raw.event = 'ElicitationResult';
  }

  // Extract structured stepIdx, tool call id, and Claude background_tasks inventory
  const rawStepIdx = raw.stepIdx ?? raw.step_idx;
  if (typeof rawStepIdx === 'number' && Number.isFinite(rawStepIdx)) {
    raw.stepIdx = rawStepIdx;
  }
  const rawCallId = raw.toolCallId || raw.toolUseId || raw.tool_use_id || raw.callId || raw.call_id || raw.toolCall?.id || raw.toolCall?.callId || '';
  if (rawCallId && !raw.toolCallId) {
    raw.toolCallId = String(rawCallId);
  }
  if (Array.isArray(raw.background_tasks) || Array.isArray(raw.backgroundTasks) || Array.isArray(raw.session_crons) || Array.isArray(raw.sessionCrons)) {
    raw.backgroundTasks = parseClaudeBackgroundTasks(raw);
  }
  const lowerTool = String(toolName || '').toLowerCase();
  let parsedToolInput = toolInput;
  if (typeof parsedToolInput === 'string' && parsedToolInput.trim().startsWith('{')) {
    try { parsedToolInput = JSON.parse(parsedToolInput); } catch { /* ignore */ }
  }
  if (toolName && !raw.toolDetail && !raw.tool_detail) {
    const toolDetail = summarizeToolDetail(toolName, parsedToolInput);
    if (toolDetail) raw.toolDetail = toolDetail;
  }
  const isPostTool = /^(posttooluse|post_tool_use|aftertool)$/i.test(String(eventForTool));
  if (
    isPostTool
    && !raw.is_error
    && !raw.isError
    && !raw.error
    && !raw.toolCall?.is_error
    && !raw.toolCall?.isError
    && !raw.spawnedSubagent
    && (lowerTool === 'swarm' || lowerTool === 'invoke_subagent')
  ) {
    const toolResponse = raw.tool_response ?? raw.toolResponse ?? raw.toolCall?.response ?? raw.toolCall?.result ?? raw.toolCall?.output;
    const spawned = extractSpawnedSubagent(toolName, parsedToolInput, toolResponse);
    if (spawned) {
      raw.spawnedSubagent = spawned;
    }
  }
  if (lowerTool === 'run_command' && parsedToolInput && typeof parsedToolInput === 'object') {
    const cmdStr = typeof parsedToolInput.CommandLine === 'string'
      ? parsedToolInput.CommandLine
      : (typeof parsedToolInput.command === 'string' ? parsedToolInput.command : '');
    if (cmdStr && !raw.backgroundCommandLabel) {
      raw.backgroundCommandLabel = cmdStr.trim().slice(0, 120);
    }
  } else if (lowerTool === 'schedule' && !raw.backgroundCommandLabel) {
    const durSec = Number(parsedToolInput?.DurationSeconds ?? parsedToolInput?.durationSeconds ?? parsedToolInput?.duration_seconds);
    const cronExpr = typeof (parsedToolInput?.CronExpression ?? parsedToolInput?.cronExpression ?? parsedToolInput?.cron_expression) === 'string'
      ? String(parsedToolInput.CronExpression ?? parsedToolInput.cronExpression ?? parsedToolInput.cron_expression).trim()
      : '';
    if (Number.isFinite(durSec) && durSec > 0) {
      if (durSec >= 3600 && durSec % 3600 === 0) raw.backgroundCommandLabel = `${durSec / 3600}h timer`;
      else if (durSec >= 60 && durSec % 60 === 0) raw.backgroundCommandLabel = `${durSec / 60}m timer`;
      else raw.backgroundCommandLabel = `${Math.round(durSec)}s timer`;
    } else if (cronExpr) {
      raw.backgroundCommandLabel = `cron ${cronExpr}`.slice(0, 120);
    } else {
      raw.backgroundCommandLabel = 'scheduled timer';
    }
  }

  // Promote interactive approval/question pre-tool calls so UI surfaces "Needs You" promptly.
  const isPreTool = /^(pretooluse|pre_tool_use|beforetool)$/i.test(String(eventForTool));
  if (isPreTool && isInteractiveToolName(toolName)) {
    if (!raw.hookEventName && !raw.hook_event_name && eventForTool) {
      raw.hookEventName = String(eventForTool);
    }
    raw.event = 'waiting_attention';
    if (isAsyncInteractiveToolName(toolName)) {
      raw.asyncAttention = true;
    }
    if ((agentHint === 'antigravity' || agentHint === 'agy' || agentHint === 'antigravity-cli') && lowerTool === 'ask_permission') {
      raw.debouncedApproval = true;
    }
    raw.interactiveKind = raw.interactiveKind || classifyInteractiveKind(toolName, eventForTool, undefined);
    if (!raw.reason) {
      if (isAskUserQuestionTool(toolName)) {
        const qTitle = extractQuestionTitle(toolInput);
        if (qTitle) raw.reason = qTitle;
      } else {
        const summary = summarizeApprovalInput(toolInput);
        if (summary) raw.reason = summary;
      }
    }
  }

  const interactivePrompt = deriveInteractivePrompt(toolName, toolInput, eventForTool);
  if (interactivePrompt && !raw.interactivePrompt) {
    raw.interactivePrompt = interactivePrompt;
  }
  const detectedKind = classifyInteractiveKind(toolName, eventForTool, raw.interactivePrompt);
  if (detectedKind && !raw.interactiveKind) {
    raw.interactiveKind = detectedKind;
  }

  if (!raw.reason && (lowerEvent === 'permissionrequest' || lowerEvent === 'permission_wait') && toolName) {
    const summary = summarizeApprovalInput(toolInput);
    raw.reason = summary ? `${toolName}: ${summary}` : String(toolName);
  }

  if (!raw.lastMessage && !raw.last_assistant_message) {
    const respText = extractToolResponseText(raw.tool_response ?? raw.toolResponse);
    if (respText && raw.is_error) {
      raw.error = raw.error || respText;
    }
  }

  return raw;
}
