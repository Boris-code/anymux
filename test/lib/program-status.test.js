import { describe, expect, it, vi } from 'vitest';
import {
  HOOK_SILENCE_BEFORE_PROGRAM_STATUS_FALLBACK_MS,
  PROGRAM_STATUS_QUERY_REPLY,
  createProgramStatusScanner,
  createProgramStatusTracker,
  parseProgramStatusBody,
  projectProgramStatusToAgentEvent,
  shouldProgramStatusYieldToHook,
} from '../../lib/terminal/program-status.js';
import { AgentEventService } from '../../lib/agent-events.js';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

describe('wave 3 OSC 7501, OSC 133, standalone BEL scanner & hook precedence', () => {
  it('parses OSC 7501 query and report frames with UTF-8 base64 msg/title validation', () => {
    expect(parseProgramStatusBody('?')).toEqual({ type: 'query' });
    const rep = parseProgramStatusBody(`state=blocked:kind=permission:app=claude-code:progress=45:msg=${b64('Approve Bash tool')}`);
    expect(rep).toEqual({
      type: 'report',
      report: {
        id: null,
        state: 'blocked',
        kind: 'permission',
        progress: 45,
        app: 'claude-code',
        msg: 'Approve Bash tool',
      },
    });
    expect(PROGRAM_STATUS_QUERY_REPLY).toContain('\x1b]7501;?:states=');
    // Reject C0 control characters inside base64 msg
    expect(parseProgramStatusBody(`state=working:msg=${b64('bad\nline')}`)).toBeNull();
    // Project onto Anymux agent event
    expect(projectProgramStatusToAgentEvent(rep.report, { paneId: '%8' })).toMatchObject({
      source: 'osc7501',
      origin: 'terminal',
      agent: 'claude',
      event: 'permission_wait',
      state: 'waiting_attention',
      paneId: '%8',
      reason: 'Approve Bash tool',
    });
  });

  it('distinguishes standalone BEL from 0x07 terminating OSC sequences and handles split chunks', () => {
    const scanner = createProgramStatusScanner();
    // Title OSC ending in 0x07 MUST NOT emit a standalone 'bel' event!
    const titleWithBelTerminator = '\x1b]0;build ok\x07normal text';
    expect(scanner.scan(titleWithBelTerminator)).toEqual([]);

    // Split OSC 7501 across chunks + OSC 133 C/D + standalone BEL
    expect(scanner.scan('\x1b]7501;state=work')).toEqual([]);
    const events1 = scanner.scan(`ing:app=codex:msg=${b64('Indexing')}\x1b\\done\x07`);
    expect(events1.map((e) => e.type)).toEqual(['report', 'bel']);
    expect(events1[0].report).toMatchObject({ state: 'working', app: 'codex', msg: 'Indexing' });

    // OMP adjacent B;C;D;0 ignores the spurious D;0 command-finished, whereas real 133;C + output + 133;D;2 emits command-finished
    const ompEvents = scanner.scan('\x1b]133;B\x07\x1b]133;C\x07\x1b]133;D;0\x07');
    expect(ompEvents.some((e) => e.type === 'command-finished')).toBe(false);
    const events2 = scanner.scan('\x1b]133;C\x07hello\n\x1b]133;D;2\x07');
    expect(events2).toMatchObject([
      { type: 'command-start' },
      { type: 'command-finished', exitCode: 2 },
    ]);
  });

  it('yields passive OSC 7501/133 events to active explicit hooks until 2m silence fallback', () => {
    let now = 10_000;
    const svc = new AgentEventService({ now: () => now });
    svc.ingest({ agent: 'claude', event: 'UserPromptSubmit', paneId: '%19' });
    expect(svc.getPaneState('%19').status).toBe('working');

    // Passive OSC 7501 idle arriving 5s later MUST yield to live explicit hook
    now += 5000;
    const passiveEarly = svc.ingest({
      source: 'osc7501',
      origin: 'terminal',
      agent: 'claude',
      event: 'agent_stop',
      paneId: '%19',
    });
    expect(passiveEarly.yielded).toBe(true);
    expect(svc.getPaneState('%19').status).toBe('working');

    // After >= 2 minutes of hook silence, OSC 7501 fallback succeeds
    now += HOOK_SILENCE_BEFORE_PROGRAM_STATUS_FALLBACK_MS;
    expect(shouldProgramStatusYieldToHook(svc.getPaneState('%19'), { origin: 'terminal', source: 'osc7501' }, now)).toBe(false);
    const passiveLate = svc.ingest({
      source: 'osc7501',
      origin: 'terminal',
      agent: 'claude',
      event: 'agent_stop',
      paneId: '%19',
    });
    expect(passiveLate.yielded).toBeUndefined();
    expect(svc.getPaneState('%19').status).toBe('done');
  });

  it('does not self-suppress subsequent OSC 7501 clear/idle after blocked auth and clears stale fields', () => {
    let now = 50_000;
    const markReadByPane = vi.fn();
    const notificationStore = { add: vi.fn((x) => x), markReadByPane };
    const svc = new AgentEventService({ notificationStore, now: () => now });

    const authRep = parseProgramStatusBody(`state=blocked:kind=auth:app=antigravity:msg=${b64('Sign in required')}`);
    const authEv = projectProgramStatusToAgentEvent(authRep.report, { paneId: '%51' });
    expect(authEv).toMatchObject({
      source: 'osc7501',
      origin: 'terminal',
      agent: 'antigravity',
      state: 'waiting_attention',
      blockKind: 'auth',
      reason: 'Sign in required',
    });
    expect(authEv.lastMessage).toBeUndefined();

    const first = svc.ingest(authEv, { notify: false, recordDedupe: false });
    expect(first.yielded).toBeUndefined();
    expect(svc.getPaneState('%51')).toMatchObject({
      status: 'permission',
      origin: 'terminal',
      blockKind: 'auth',
      reason: 'Sign in required',
      lastMessage: '',
    });

    // 100ms later, agy finishes auth check and emits OSC 7501 idle -> must NOT yield to itself
    now += 100;
    const idleRep = parseProgramStatusBody('state=idle:app=antigravity');
    const idleEv = projectProgramStatusToAgentEvent(idleRep.report, { paneId: '%51' });
    expect(idleEv).toMatchObject({
      source: 'osc7501',
      origin: 'terminal',
      event: 'session_start',
      state: 'session_started',
    });
    const second = svc.ingest(idleEv, { notify: true });
    expect(second.yielded).toBeUndefined();
    expect(svc.getPaneState('%51')).toMatchObject({
      status: 'idle',
      origin: 'terminal',
      blockKind: '',
      reason: '',
      lastMessage: '',
    });
    expect(markReadByPane).toHaveBeenCalledWith('%51');

    // clear also maps to session_started(idle) and clears blocked state without yielding
    now += 100;
    svc.ingest(authEv, { notify: false, recordDedupe: false });
    now += 100;
    const clearRep = parseProgramStatusBody('state=clear:app=antigravity');
    const clearEv = projectProgramStatusToAgentEvent(clearRep.report, { paneId: '%51' });
    expect(clearEv).toMatchObject({
      source: 'osc7501',
      origin: 'terminal',
      event: 'status_clear',
      state: 'session_started',
    });
    const third = svc.ingest(clearEv, { notify: true });
    expect(third.yielded).toBeUndefined();
    expect(svc.getPaneState('%51')).toMatchObject({
      status: 'idle',
      blockKind: '',
      reason: '',
      lastMessage: '',
    });

    // Only done/error carries report.msg into lastMessage
    const doneRep = parseProgramStatusBody(`state=done:app=antigravity:msg=${b64('Build succeeded')}`);
    const doneEv = projectProgramStatusToAgentEvent(doneRep.report, { paneId: '%51' });
    expect(doneEv).toMatchObject({ state: 'agent_stopped', reason: 'Build succeeded', lastMessage: 'Build succeeded' });
  });

  it('tracks OSC 7501 child records into subagent folding and applies agy permission, stale replay, and grace precedence rules', () => {
    let now = 80_000;
    const tracker = createProgramStatusTracker({ now: () => now });
    const svc = new AgentEventService({ now: () => now });

    const rootWorking = tracker.project(parseProgramStatusBody('state=working:app=claude-code').report, { paneId: '%61' });
    svc.ingest(rootWorking, { notify: false });
    const childStart = tracker.project(parseProgramStatusBody('id=worker-1:state=working:app=claude-code').report, { paneId: '%61' });
    svc.ingest(childStart, { notify: false });
    expect(svc.getPaneState('%61')).toMatchObject({ status: 'working', subagentCount: 1 });

    // Root done while OSC child is still working holds pane working
    now += 1_000;
    const rootDone = tracker.project(parseProgramStatusBody('state=done:app=claude-code').report, { paneId: '%61' });
    svc.ingest(rootDone, { notify: false });
    expect(svc.getPaneState('%61')).toMatchObject({ status: 'working', mainStatus: 'done', heldByChildWork: true, subagentCount: 1 });

    // Child done settles pane to done
    now += 1_000;
    const childDone = tracker.project(parseProgramStatusBody('id=worker-1:state=done:app=claude-code').report, { paneId: '%61' });
    svc.ingest(childDone, { notify: false });
    expect(svc.getPaneState('%61')).toMatchObject({ status: 'done', heldByChildWork: false, subagentCount: 0 });

    // Precedence rule 1: agy OSC 7501 blocked:permission immediately overrides working hook (no 2m wait)
    expect(shouldProgramStatusYieldToHook(
      { origin: 'hook', agentType: 'antigravity', status: 'working', updatedAt: now },
      { origin: 'terminal', source: 'osc7501', agentType: 'antigravity', state: 'waiting_attention' },
      now + 500,
    )).toBe(false);

    // Precedence rule 2: settled done turn rejects replayed working started before doneAt
    expect(shouldProgramStatusYieldToHook(
      { origin: 'hook', agentType: 'codex', status: 'done', updatedAt: now },
      { origin: 'terminal', source: 'osc7501', agentType: 'codex', state: 'agent_running', programWorkingSince: now - 10_000 },
      now + HOOK_SILENCE_BEFORE_PROGRAM_STATUS_FALLBACK_MS + 1_000,
    )).toBe(true);

    // Precedence rule 3: agy helper-held turn yields to OSC done after 2s helpersIdleAt grace
    expect(shouldProgramStatusYieldToHook(
      { origin: 'hook', agentType: 'antigravity', status: 'working', heldByChildWork: true, helpersIdleAt: now, updatedAt: now },
      { origin: 'terminal', source: 'osc7501', agentType: 'antigravity', state: 'agent_stopped' },
      now + 1_000,
    )).toBe(true);
    expect(shouldProgramStatusYieldToHook(
      { origin: 'hook', agentType: 'antigravity', status: 'working', heldByChildWork: true, helpersIdleAt: now, updatedAt: now },
      { origin: 'terminal', source: 'osc7501', agentType: 'antigravity', state: 'agent_stopped' },
      now + 2_100,
    )).toBe(false);
  });
});
