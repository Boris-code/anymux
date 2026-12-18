import { describe, it, expect } from 'vitest';
import { extractCommandWorkingDir, resolveHookPaneAttribution } from '../../lib/agent-hooks/pane-resolver.js';

describe('pane-resolver stale TMUX_PANE re-attribution', () => {
  it('extracts -C / --cd / --cwd flags cleanly', () => {
    expect(extractCommandWorkingDir('codex -C /Users/me/worktrees/windows-instance-reimage-20261209 prompt...'))
      .toBe('/Users/me/worktrees/windows-instance-reimage-20261209');
    expect(extractCommandWorkingDir('codex --cwd="/Users/me/repo with spaces/" --model gpt-6'))
      .toBe('/Users/me/repo with spaces');
    expect(extractCommandWorkingDir("codex --cd '/Users/me/project'"))
      .toBe('/Users/me/project');
    expect(extractCommandWorkingDir('codex')).toBe('');
  });

  it('re-attributes dead app-server-daemon pane (%31) using codex -C dir, remembers session_id, and skips ambiguous targets', () => {
    const livePanes = [
      {
        paneId: '%72',
        sessionName: 'DataAnt',
        windowId: '@0',
        windowIndex: 0,
        windowName: 'Windows',
        command: 'codex',
        title: '检查 Windows 镜像语言 | windows',
        path: '/Users/me/projects/dataant-win',
        agentType: 'codex',
        processCommandLine: 'codex',
        sessionAgentId: '',
      },
      {
        paneId: '%118',
        sessionName: 'DataAnt',
        windowId: '@38',
        windowIndex: 3,
        windowName: 'codex-reimage',
        command: 'codex',
        title: '[ ! ] Action Required | Implement Windows VM reimage | windows-instance-reim...',
        path: '/Users/me',
        agentType: 'codex',
        processCommandLine: 'codex -C /Users/me/worktrees/windows-instance-reimage-20261209 You are autonomous...',
        sessionAgentId: '',
      },
    ];
    const sessionMap = new Map();

    // Dead pane %31 in worktree subdir matches %118 via `-C` prefix match
    const patch = resolveHookPaneAttribution({
      agent: 'codex',
      event: 'PreToolUse',
      paneId: '%31',
      session_id: 'sess-reimage-1',
      cwd: '/Users/me/worktrees/windows-instance-reimage-20261209/dataant-win',
    }, livePanes, sessionMap);

    expect(patch).toEqual({
      paneId: '%118',
      session: 'DataAnt',
      windowId: '@38',
      windowIndex: 3,
      windowName: 'codex-reimage',
    });
    expect(sessionMap.get('sess-reimage-1')).toBe('%118');

    // Next hook with same session_id resolves via sessionMap even without matching subdir
    const bySession = resolveHookPaneAttribution({
      agent: 'codex',
      event: 'Stop',
      paneId: '%31',
      session_id: 'sess-reimage-1',
    }, livePanes, sessionMap);
    expect(bySession?.paneId).toBe('%118');

    // Valid live pane enriches blank session/window metadata instead of overriding paneId
    const enriched = resolveHookPaneAttribution({
      agent: 'codex',
      event: 'Stop',
      paneId: '%118',
      cwd: '/Users/me/worktrees/windows-instance-reimage-20261209',
    }, livePanes, sessionMap);
    expect(enriched).toEqual({
      session: 'DataAnt',
      windowId: '@38',
      windowIndex: 3,
      windowName: 'codex-reimage',
    });

    // Dead pane with unrelated cwd and 2 live codex panes must NOT guess ambiguously
    const ambiguous = resolveHookPaneAttribution({
      agent: 'codex',
      event: 'Stop',
      paneId: '%999',
      session_id: 'unknown-sess',
      cwd: '/tmp/unrelated',
    }, livePanes, sessionMap);
    expect(ambiguous).toBeNull();
  });

  it('keeps Antigravity child and unresolved sidechain hooks pinned to their live pane instead of jumping by cwd', () => {
    const livePanes = [
      {
        paneId: '%12',
        sessionName: 'DataAnt',
        windowId: '@0',
        windowIndex: 1,
        windowName: 'Windows',
        command: 'agy',
        title: 'agy',
        path: '/Users/me/workspace/dataant',
        agentType: 'antigravity',
        processCommandLine: 'agy --conversation main-A',
        sessionAgentId: 'main-A',
      },
      {
        paneId: '%13',
        sessionName: 'DataAnt',
        windowId: '@0',
        windowIndex: 1,
        windowName: 'Windows',
        command: 'agy',
        title: 'agy',
        path: '/Users/me/workspace/dataant/windows',
        agentType: 'antigravity',
        processCommandLine: 'agy --conversation main-B',
        sessionAgentId: 'main-B',
      },
    ];
    const sessionMap = new Map([['main-A', '%12'], ['main-B', '%13']]);

    // Child conversation running inside %13's subdir stays on %12 via rootConversationId and does not pollute sessionMap
    const childPatch = resolveHookPaneAttribution({
      agent: 'antigravity',
      event: 'PreToolUse',
      paneId: '%12',
      conversationId: 'sub-A1',
      rootConversationId: 'main-A',
      cwd: '/Users/me/workspace/dataant/windows',
    }, livePanes, sessionMap);
    expect(childPatch?.paneId).toBeUndefined();
    expect(childPatch?.session).toBe('DataAnt');
    expect(sessionMap.has('sub-A1')).toBe(false);

    // Child SessionEnd must not evict main-A from sessionMap
    resolveHookPaneAttribution({
      agent: 'antigravity',
      event: 'SessionEnd',
      paneId: '%12',
      conversationId: 'sub-A1',
      rootConversationId: 'main-A',
    }, livePanes, sessionMap);
    expect(sessionMap.get('main-A')).toBe('%12');

    // Unresolved Antigravity sidechain on live %12 must not jump to %13 solely on cwd
    const unresolved = resolveHookPaneAttribution({
      agent: 'antigravity',
      event: 'SessionStart',
      paneId: '%12',
      conversationId: 'sub-A2',
      cwd: '/Users/me/workspace/dataant/windows',
    }, livePanes, sessionMap);
    expect(unresolved?.paneId).toBeUndefined();
    expect(unresolved?.session).toBe('DataAnt');
    expect(sessionMap.has('sub-A2')).toBe(false);
  });
});
