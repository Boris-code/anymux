// Claude, Codex, and unified Agent Quota on this machine:
// /api/claude-usage, /api/codex-usage, and /api/agent-quota.

import createClaudeUsageRouter from '../../lib/api/claude-usage.js';
import createCodexUsageRouter from '../../lib/api/codex-usage.js';
import { createAgentQuotaRouter } from '../../lib/api/agent-quota.js';
import { createAgentQuotaService } from '../../lib/agent-quota/service.js';
import { createClaudeStatusLineManager } from '../../lib/agent-hooks/claude-statusline.js';

export const name = 'agent-usage';

export const inject = ['launch', 'http'];

export function apply(ctx) {
  const claudeRouter = createClaudeUsageRouter();
  const codexRouter = createCodexUsageRouter({ configDir: ctx.launch.configDir });
  const statusLineManager = createClaudeStatusLineManager({ configDir: ctx.launch.configDir });
  const quotaService = createAgentQuotaService({
    configDir: ctx.launch.configDir,
    getAgentHub: () => ctx.get('agentHub') ?? null,
    getEnterpriseService: () => ctx.get('enterpriseAi') ?? null,
    getClaudeUsage: () => claudeRouter.getLatestSnapshot?.() ?? null,
    getCodexUsage: () => codexRouter.getLatestSnapshot?.() ?? null,
    getVaultSummary: () => ctx.get('sessionVaultSummary')?.() ?? null,
  });

  ctx.http.mount('/api/claude-usage', claudeRouter);
  ctx.http.mount('/api/codex-usage', codexRouter);
  ctx.http.mount('/api/agent-quota', createAgentQuotaRouter(quotaService, {
    statusLineManager,
  }));

  ctx.provide('claudeStatusLine', statusLineManager);
  ctx.provide('agentQuota', quotaService);
  ctx.effect(() => () => {
    claudeRouter.dispose?.();
    codexRouter.dispose?.();
    void quotaService.dispose?.();
  }, 'agent-usage.pollers');
}
