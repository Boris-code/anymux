import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAntigravitySubagentResolver,
  extractAntigravitySwarmWorkerName,
  extractSpawnedSubagent,
  summarizeToolDetail,
} from '../../lib/agent-hooks/subagent-metadata.js';

const tempDirs = [];

function makeTempBrain(prefix = 'anymux-subagent-meta-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath, data) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

afterEach(() => {
  delete process.env.ANYMUX_ANTIGRAVITY_BRAIN_DIR;
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('extractAntigravitySwarmWorkerName', () => {
  it('strips Swarm Worker wrapper and ignores plain roles or empty inputs', () => {
    expect(extractAntigravitySwarmWorkerName('Swarm Worker (layout-fixer)')).toBe('layout-fixer');
    expect(extractAntigravitySwarmWorkerName('  swarm   worker ( ui-verifier )  ')).toBe('ui-verifier');
    expect(extractAntigravitySwarmWorkerName('Code Reviewer')).toBe('');
    expect(extractAntigravitySwarmWorkerName('worker')).toBe('');
    expect(extractAntigravitySwarmWorkerName('Swarm Worker ()')).toBe('');
    expect(extractAntigravitySwarmWorkerName('Swarm Worker (   )')).toBe('');
    expect(extractAntigravitySwarmWorkerName('')).toBe('');
    expect(extractAntigravitySwarmWorkerName(null)).toBe('');
  });
});

describe('createAntigravitySubagentResolver', () => {
  const rootUuid = '1796007f-0445-4ef3-8c34-bcf28d92cc38';
  const childUuid = 'dfec22e6-1866-44d6-b39e-a76cc8ec5297';
  const childUuid2 = 'ad324973-5867-4cc1-9297-47bfe458193d';
  const childUuid3 = 'fea4f1e7-1b4f-45f8-9054-276d01e30c80';

  it('resolves Swarm worker name from subagents/<id>.json, prefers swarm/members.json, and attaches truncated swarm/plan.json task', () => {
    const brainDir = makeTempBrain();
    const sysGen = join(brainDir, rootUuid, '.system_generated');

    // Worker 1: subagents/<id>.json only (Swarm Worker wrapper)
    writeJson(join(sysGen, 'subagents', `${childUuid}.json`), {
      conversationId: childUuid,
      subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (layout-fixer)' },
    });

    const resolver = createAntigravitySubagentResolver({ brainDir });
    expect(resolver.resolve(rootUuid, childUuid)).toEqual({
      name: 'layout-fixer',
      role: 'worker',
      task: '',
    });

    // Worker 2: subagents/<id>.json has generic role, members.json has real nickname (higher priority), plan.json has long multiline task
    writeJson(join(sysGen, 'subagents', `${childUuid2}.json`), {
      conversationId: childUuid2,
      subagentDescriptor: { typeName: 'worker', role: 'Generic Worker' },
    });
    writeJson(join(sysGen, 'swarm', 'members.json'), {
      title: 'Subagent Polish',
      members: {
        coordinator: { conversation_id: rootUuid, role: 'coordinator' },
        'ui-verifier': { conversation_id: childUuid2, role: 'worker' },
        monitor: { conversation_id: childUuid3, role: 'monitor' },
      },
    });
    const longTask = 'Verify sidebar Live Strip\nand cockpit stage cards across all viewports with extra details beyond one hundred characters limit';
    writeJson(join(sysGen, 'swarm', 'plan.json'), {
      tasks: {
        'ui-verifier': longTask,
        monitor: 'Watch swarm liveness',
      },
    });

    const res2 = resolver.resolve(rootUuid, childUuid2);
    expect(res2.name).toBe('ui-verifier');
    expect(res2.role).toBe('worker');
    expect(res2.task).not.toContain('\n');
    expect(res2.task.length).toBeLessThanOrEqual(100);
    expect(res2.task.endsWith('…')).toBe(true);
    expect(res2.task.startsWith('Verify sidebar Live Strip and cockpit')).toBe(true);

    // Worker 3: exists only in swarm/members.json + plan.json (no subagents/<id>.json yet)
    expect(resolver.resolve(rootUuid, childUuid3)).toEqual({
      name: 'monitor',
      role: 'monitor',
      task: 'Watch swarm liveness',
    });
  });

  it('resolves non-swarm subagent role and typeName from subagents/<id>.json', () => {
    const brainDir = makeTempBrain();
    const sysGen = join(brainDir, rootUuid, '.system_generated');
    writeJson(join(sysGen, 'subagents', `${childUuid}.json`), {
      conversationId: childUuid,
      subagentDescriptor: { typeName: 'general_purpose', role: 'Code Reviewer' },
    });
    writeJson(join(sysGen, 'subagents', `${childUuid2}.json`), {
      conversationId: childUuid2,
      subagentDescriptor: { role: 'Explorer' },
    });

    const resolver = createAntigravitySubagentResolver({ brainDir });
    expect(resolver.resolve(rootUuid, childUuid)).toEqual({
      name: 'Code Reviewer',
      role: 'general_purpose',
      task: '',
    });
    expect(resolver.resolve(rootUuid, childUuid2)).toEqual({
      name: 'Explorer',
      role: 'Explorer',
      task: '',
    });

    // Generic roles ('worker', 'subagent') do not leak into name unless swarm/members.json supplies a nickname
    const childUuid3 = 'fea4f1e7-1b4f-45f8-9054-276d01e30c80';
    writeJson(join(sysGen, 'subagents', `${childUuid3}.json`), {
      conversationId: childUuid3,
      subagentDescriptor: { typeName: 'worker', role: 'worker' },
    });
    expect(resolver.resolve(rootUuid, childUuid3)).toEqual({
      name: '',
      role: 'worker',
      task: '',
    });
  });

  it('rejects symlinks and oversized metadata files, recovers after transient read errors, and ignores Object.prototype task keys', () => {
    const brainDir = makeTempBrain();
    const sysGen = join(brainDir, rootUuid, '.system_generated');
    const subagentsDir = join(sysGen, 'subagents');
    const swarmDir = join(sysGen, 'swarm');
    mkdirSync(subagentsDir, { recursive: true });
    mkdirSync(swarmDir, { recursive: true });

    // Symlink target outside subagents dir must be ignored
    const outsidePath = join(brainDir, 'outside.json');
    writeJson(outsidePath, { subagentDescriptor: { role: 'Swarm Worker (evil-link)' } });
    symlinkSync(outsidePath, join(subagentsDir, `${childUuid}.json`));

    // Oversized file (> 512KB) must be skipped without reading
    const hugePath = join(subagentsDir, `${childUuid2}.json`);
    writeFileSync(hugePath, JSON.stringify({
      subagentDescriptor: { role: 'Swarm Worker (huge)' },
      padding: 'x'.repeat(600 * 1024),
    }), 'utf8');

    // Object.prototype key ('toString') in plan.json lookup must not crash or return prototype values
    writeJson(join(swarmDir, 'members.json'), {
      members: { toString: { conversation_id: childUuid3, role: 'worker' } },
    });
    writeJson(join(swarmDir, 'plan.json'), { tasks: {} });

    let now = 10_000;
    const resolver = createAntigravitySubagentResolver({ brainDir, now: () => now });
    expect(resolver.resolve(rootUuid, childUuid)).toBeNull();
    expect(resolver.resolve(rootUuid, childUuid2)).toBeNull();
    expect(resolver.resolve(rootUuid, childUuid3)).toEqual({
      name: 'toString',
      role: 'worker',
      task: '',
    });

    // Transient EACCES read error must NOT be permanently cached once chmod restores permission
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const childUuid4 = '11223344-5566-4777-8888-99aabbccddee';
      const permPath = join(subagentsDir, `${childUuid4}.json`);
      writeJson(permPath, { subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (perm-worker)' } });
      chmodSync(permPath, 0o000);
      try {
        expect(resolver.resolve(rootUuid, childUuid4)).toBeNull();
        chmodSync(permPath, 0o644);
        now += 6_000; // past negative resultCache TTL
        expect(resolver.resolve(rootUuid, childUuid4)).toEqual({
          name: 'perm-worker',
          role: 'worker',
          task: '',
        });
      } finally {
        chmodSync(permPath, 0o644);
      }
    }
  });

  it('rejects non-UUID and path traversal inputs and tolerates missing/corrupt JSON', () => {
    const brainDir = makeTempBrain();
    const sysGen = join(brainDir, rootUuid, '.system_generated');
    mkdirSync(join(sysGen, 'subagents'), { recursive: true });
    mkdirSync(join(sysGen, 'swarm'), { recursive: true });
    writeFileSync(join(sysGen, 'subagents', `${childUuid}.json`), '{broken-json', 'utf8');
    writeFileSync(join(sysGen, 'swarm', 'members.json'), 'not json at all', 'utf8');
    writeFileSync(join(sysGen, 'swarm', 'plan.json'), '[', 'utf8');

    const resolver = createAntigravitySubagentResolver({ brainDir });

    expect(resolver.resolve('../etc', childUuid)).toBeNull();
    expect(resolver.resolve(rootUuid, `../../${childUuid}`)).toBeNull();
    expect(resolver.resolve(`${rootUuid}/../evil`, childUuid)).toBeNull();
    expect(resolver.resolve('not-a-uuid', childUuid)).toBeNull();
    expect(resolver.resolve(rootUuid, 'dfec22e6')).toBeNull();
    expect(resolver.resolve(rootUuid, rootUuid)).toBeNull();
    expect(resolver.resolve('', '')).toBeNull();
    expect(resolver.resolve(null, undefined)).toBeNull();

    // Corrupt JSON does not throw
    expect(resolver.resolve(rootUuid, childUuid)).toBeNull();
    // Missing files do not throw
    expect(resolver.resolve(rootUuid, childUuid2)).toBeNull();
  });

  it('caches negative hits for 5s, revalidates positive hits after TTL, and respects ANYMUX_ANTIGRAVITY_BRAIN_DIR', () => {
    const brainDir = makeTempBrain();
    process.env.ANYMUX_ANTIGRAVITY_BRAIN_DIR = brainDir;
    let now = 10_000;
    const resolver = createAntigravitySubagentResolver({ now: () => now });

    // Initial miss is cached negatively for 5s
    expect(resolver.resolve(rootUuid, childUuid)).toBeNull();

    const sysGen = join(brainDir, rootUuid, '.system_generated');
    writeJson(join(sysGen, 'subagents', `${childUuid}.json`), {
      subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (builder)' },
    });

    // Still inside 5s negative cache window
    now += 4_000;
    expect(resolver.resolve(rootUuid, childUuid)).toBeNull();

    // Past 5s negative cache window -> resolves from disk via env brain dir
    now += 1_500;
    expect(resolver.resolve(rootUuid, childUuid)).toEqual({
      name: 'builder',
      role: 'worker',
      task: '',
    });

    // Add plan.json and advance past positive cache TTL -> picks up updated task
    const planPath = join(sysGen, 'swarm', 'plan.json');
    writeJson(planPath, { tasks: { builder: 'Compile backend bundle' } });
    const futureTime = new Date(Date.now() + 5_000);
    utimesSync(planPath, futureTime, futureTime);

    // Still within positive TTL -> returns cached value
    now += 2_000;
    expect(resolver.resolve(rootUuid, childUuid).task).toBe('');

    // Past positive TTL -> revalidates file and reads new task
    now += 20_000;
    expect(resolver.resolve(rootUuid, childUuid)).toEqual({
      name: 'builder',
      role: 'worker',
      task: 'Compile backend bundle',
    });
  });
});

describe('summarizeToolDetail', () => {
  it('summarizes shell commands with toolSummary priority, prefix stripping, first-segment truncation, and token redaction', () => {
    expect(summarizeToolDetail('run_command', {
      toolSummary: 'Unit test execution',
      CommandLine: 'npx vitest run',
    })).toBe('Unit test execution');

    expect(summarizeToolDetail('bash', {
      description: '构建并验证 UI',
      command: 'pnpm build',
    })).toBe('构建并验证 UI');

    expect(summarizeToolDetail('run_command', {
      CommandLine: 'cd /Users/me/repo && pnpm build && pnpm test',
    })).toBe('执行 pnpm build');

    expect(summarizeToolDetail('terminal', {
      cmd: 'env -u http_proxy -u https_proxy -u all_proxy npx vitest run test/lib/a.test.js',
    })).toBe('执行 npx vitest run test/lib/a.test.js');

    // Accepts JSON string toolInput
    expect(summarizeToolDetail('run_command', JSON.stringify({
      CommandLine: 'export NODE_ENV=test && cd /tmp && git status | head -n 5',
    }))).toBe('执行 git status');

    // Sensitive tokens redacted (Bearer, TOKEN=..., --token, query api_key, provider keys, URL creds)
    const bearerOut = summarizeToolDetail('bash', {
      command: 'curl -H "Authorization: Bearer dXNlcjpwYXNz==" https://api.test/v1',
    });
    expect(bearerOut).toBe('执行 curl -H "Authorization: Bearer [REDACTED]" https://api.test/v1');
    expect(bearerOut).not.toContain('dXNlcjpwYXNz');

    const assignOut = summarizeToolDetail('bash', {
      command: 'TOKEN=supersecret123 pnpm test',
    });
    expect(assignOut).toBe('执行 pnpm test');
    expect(assignOut).not.toContain('supersecret123');

    const argTokenOut = summarizeToolDetail('bash', {
      command: "echo 'TOKEN=abc987654' SECRET=mysecret PWD=/tmp/repo",
    });
    expect(argTokenOut).toBe("执行 echo 'TOKEN=[REDACTED]' SECRET=[REDACTED] PWD=/tmp/repo");
    expect(argTokenOut).not.toContain('abc987654');
    expect(argTokenOut).not.toContain('mysecret');

    const inlineSecretOut = summarizeToolDetail('bash', {
      command: 'node send.js --token=my_secret_tok --api-key sk-proj-1234567890abcdef',
    });
    expect(inlineSecretOut).not.toContain('my_secret_tok');
    expect(inlineSecretOut).not.toContain('sk-proj-1234567890abcdef');
    expect(inlineSecretOut).toContain('[REDACTED]');

    const queryCredOut = summarizeToolDetail('bash', {
      command: 'curl https://alice:hunter2@api.test/hook?api_key=abc99999',
    });
    expect(queryCredOut).not.toContain('hunter2');
    expect(queryCredOut).not.toContain('abc99999');
    expect(queryCredOut).toContain('[REDACTED]');

    // Prefixed CLI secret flags, curl -u, non-HTTP URIs, empty-user URIs, Authorization & multi-part Cookie headers
    for (const [cmd, forbidden] of [
      ['cli --access-token=my_secret_tok --client-secret my_sec', ['my_secret_tok', 'my_sec']],
      ['cli --db-password hunter2 --github-token=gh_my_tok', ['hunter2', 'gh_my_tok']],
      ['curl -u admin:supersecret https://api.test/v1', ['supersecret']],
      ['curl --user=admin:supersecret https://api.test/v1', ['supersecret']],
      ['psql postgres://admin:supersecret@db.internal:5432/prod', ['supersecret']],
      ['redis-cli -u redis://:redispass123@127.0.0.1:6379', ['redispass123']],
      ['curl https://:mytoken123@api.test/v1', ['mytoken123']],
      ['curl -H "Authorization: Bearer tok:withcolon123" https://api.test/v1', ['tok:withcolon123']],
      ['curl -H "Authorization: ApiKey mysecretkey99" https://api.test/v1', ['mysecretkey99']],
      ['curl -H "Authorization: rawsecret9999" https://api.test/v1', ['rawsecret9999']],
      ['curl -H "Cookie: sid=secret1; auth=secret2" https://api.test/v1', ['secret1', 'secret2']],
      ["curl -H 'Cookie: sid=secret1; auth=secret2' https://api.test/v1", ['secret1', 'secret2']],
    ]) {
      const out = summarizeToolDetail('bash', { command: cmd });
      expect(out).toContain('[REDACTED]');
      for (const secret of forbidden) {
        expect(out).not.toContain(secret);
      }
    }

    // Non-secret flags like --author or env -u http_proxy remain intact
    expect(summarizeToolDetail('bash', { command: 'git commit --author "Alice" -m ok' })).toBe('执行 git commit --author "Alice" -m ok');
    expect(summarizeToolDetail('bash', { command: 'redis-cli -u redis://:redispass123@127.0.0.1:6379' }))
      .toBe('执行 redis-cli -u redis://[REDACTED]@127.0.0.1:6379');

    // Enforces single-line <= 80 chars
    const longOut = summarizeToolDetail('bash', {
      command: `node scripts/very-long-command.mjs ${'--flag '.repeat(20)}`,
    });
    expect(longOut.length).toBeLessThanOrEqual(80);
    expect(longOut).not.toContain('\n');
  });

  it('summarizes file edit/write/read, search, swarm, invoke_subagent, messaging, and generic tools', () => {
    expect(summarizeToolDetail('edit_file', { Path: '/repo/plugins/ui/workbench.css' })).toBe('编辑 workbench.css');
    expect(summarizeToolDetail('replace_file_content', { TargetFile: '/repo/lib/agent-events.js' })).toBe('编辑 agent-events.js');
    expect(summarizeToolDetail('multi_replace_file_content', { file_path: 'C:\\repo\\src\\index.ts' })).toBe('编辑 index.ts');
    expect(summarizeToolDetail('write_file', { filePath: '/repo/.system_generated/swarm/plan.json' })).toBe('写入 plan.json');
    expect(summarizeToolDetail('read_file', { Path: '/repo/plugins/workbench/client/stage-view.js' })).toBe('读取 stage-view.js');
    expect(summarizeToolDetail('view_file', { AbsolutePath: '/repo/README.md' })).toBe('读取 README.md');

    expect(summarizeToolDetail('grep_search', { Query: 'formatChildRows' })).toBe('检索 formatChildRows');
    expect(summarizeToolDetail('glob', { pattern: '**/*.test.js' })).toBe('检索 **/*.test.js');
    expect(summarizeToolDetail('search_web', { query: 'vitest fake timers' })).toBe('检索 vitest fake timers');

    expect(summarizeToolDetail('swarm', { action: 'add', name: 'layout-fixer' })).toBe('派发 layout-fixer');
    expect(summarizeToolDetail('swarm', { action: 'kill', name: 'layout-fixer' })).toBe('结束 layout-fixer');
    expect(summarizeToolDetail('swarm', { action: 'status' })).toBe('');

    expect(summarizeToolDetail('invoke_subagent', { Role: 'Code Reviewer' })).toBe('派发 Code Reviewer');
    expect(summarizeToolDetail('invoke_subagent', { role: 'Swarm Worker (verifier)' })).toBe('派发 verifier');

    expect(summarizeToolDetail('post_message', { text: 'done' })).toBe('看板汇报');
    expect(summarizeToolDetail('send_message', { text: 'ping' })).toBe('发消息');

    expect(summarizeToolDetail('custom_tool', { toolSummary: 'Sync remote schema' })).toBe('Sync remote schema');
    expect(summarizeToolDetail('custom_tool', { description: 'Inspect metrics' })).toBe('Inspect metrics');
    expect(summarizeToolDetail('custom_tool', { foo: 'bar' })).toBe('');
  });
});

describe('extractSpawnedSubagent', () => {
  const childUuid = 'dfec22e6-1866-44d6-b39e-a76cc8ec5297';

  it('extracts normalized spawnedSubagent from swarm(add) and invoke_subagent responses', () => {
    expect(extractSpawnedSubagent(
      'swarm',
      { action: 'add', name: 'layout-fixer', brief: 'Fix sidebar\nlayout overlap' },
      { conversation_id: childUuid },
    )).toEqual({
      id: childUuid,
      name: 'layout-fixer',
      role: 'worker',
      task: 'Fix sidebar layout overlap',
    });

    expect(extractSpawnedSubagent(
      'swarm',
      { action: 'add', name: 'ui-verifier', brief: 'Run client checks' },
      { text_result_for_llm: `Added ui-verifier (conversation_id: ${childUuid})` },
    )).toEqual({
      id: childUuid,
      name: 'ui-verifier',
      role: 'worker',
      task: 'Run client checks',
    });

    expect(extractSpawnedSubagent(
      'invoke_subagent',
      { Role: 'Code Reviewer', Prompt: 'Audit edge cases in agent-events.js' },
      JSON.stringify({ conversationId: childUuid }),
    )).toEqual({
      id: childUuid,
      name: 'Code Reviewer',
      role: 'Code Reviewer',
      task: 'Audit edge cases in agent-events.js',
    });

    expect(extractSpawnedSubagent('swarm', { action: 'kill', name: 'layout-fixer' }, { conversation_id: childUuid })).toBeNull();
    expect(extractSpawnedSubagent('swarm', { action: 'add', name: 'layout-fixer' }, { ok: true })).toBeNull();
    expect(extractSpawnedSubagent('swarm', { action: 'add' }, { conversation_id: childUuid })).toBeNull();

    // Error tool responses (object or JSON string) must NOT register a spawned subagent
    expect(extractSpawnedSubagent(
      'swarm',
      { action: 'add', name: 'layout-fixer', brief: 'Should ignore' },
      { isError: true, conversation_id: childUuid },
    )).toBeNull();
    expect(extractSpawnedSubagent(
      'swarm',
      { action: 'add', name: 'layout-fixer', brief: 'Should ignore' },
      JSON.stringify({ is_error: true, conversation_id: childUuid }),
    )).toBeNull();
    expect(extractSpawnedSubagent(
      'invoke_subagent',
      { Role: 'Code Reviewer', Prompt: 'Should ignore' },
      { text_result_for_llm: JSON.stringify({ isError: true, conversationId: childUuid }) },
    )).toBeNull();
  });
});
