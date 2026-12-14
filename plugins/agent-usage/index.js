// Claude and Codex usage on this machine (/api/claude-usage, /api/codex-usage):
// tokens, sessions and rate-limit windows read from the agents' own files.

import createClaudeUsageRouter from '../../lib/api/claude-usage.js';
import createCodexUsageRouter from '../../lib/api/codex-usage.js';

export const name = 'agent-usage';

export const inject = ['launch', 'http'];

export function apply(ctx) {
  const claudeRouter = createClaudeUsageRouter();
  const codexRouter = createCodexUsageRouter({ configDir: ctx.launch.configDir });
  ctx.http.mount('/api/claude-usage', claudeRouter);
  ctx.http.mount('/api/codex-usage', codexRouter);
  ctx.effect(() => () => {
    claudeRouter.dispose?.();
    codexRouter.dispose?.();
  }, 'agent-usage.pollers');
}
