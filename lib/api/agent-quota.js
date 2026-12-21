// HTTP router for /api/agent-quota.
// Uses unified `handle()` envelopes, `requireSameOrigin` for browser-initiated
// mutations, and zod validation for payloads.

import { Router } from 'express';
import { z } from 'zod';

import { AppError, ErrorCode, handle } from '../servers/errors.js';
import { requireSameOrigin } from './same-origin.js';

const CredentialInputSchema = z.object({
  apiKey: z.string().trim().min(1).max(4096),
  site: z.string().trim().max(32).optional(),
});

const StatusLineToggleSchema = z.object({
  enabled: z.boolean(),
});

const PreferencesInputSchema = z.object({
  disabledProviders: z.array(z.string().trim().min(1).max(64)).max(64),
});

const LiveClaudePayloadSchema = z.object({}).passthrough();

export function createAgentQuotaRouter(service, { statusLineManager = null } = {}) {
  if (!service) throw new TypeError('agentQuota service is required');
  const router = Router();

  router.get('/summary', handle(async (req) => {
    const force = req.query.force === '1' || req.query.force === 'true';
    const provider = typeof req.query.provider === 'string' ? req.query.provider.trim() : '';
    return service.getSummary({ force, provider });
  }));

  router.post('/refresh', requireSameOrigin, handle(async (req) => {
    const provider = typeof req.body?.provider === 'string' ? req.body.provider.trim() : '';
    return service.refresh({ force: true, provider });
  }));

  router.get('/readings', handle(async (req) => {
    const provider = typeof req.query.provider === 'string' ? req.query.provider.trim() : '';
    const days = req.query.days ? Number(req.query.days) : 14;
    return service.queryReadings({ provider, days });
  }));

  router.get('/credentials', handle(async () => ({
    providers: await service.getCredentialsStatus(),
  })));

  router.post('/credentials/:provider', requireSameOrigin, handle(async (req) => {
    const parsed = CredentialInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, '凭据参数格式无效');
    }
    const updated = await service.setCredential(req.params.provider, parsed.data);
    return { provider: req.params.provider, credential: updated };
  }));

  router.delete('/credentials/:provider', requireSameOrigin, handle(async (req) => {
    const updated = await service.deleteCredential(req.params.provider);
    return { provider: req.params.provider, credential: updated };
  }));

  router.get('/preferences', handle(async () => service.getPreferences()));

  router.post('/preferences', requireSameOrigin, handle(async (req) => {
    const parsed = PreferencesInputSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, '偏好参数格式无效');
    }
    return service.setDisabledProviders(parsed.data.disabledProviders);
  }));

  router.get('/claude-statusline', handle(async () => {
    if (!statusLineManager) {
      return { supported: false, enabled: false, managed: false, conflict: false, existingCommand: null };
    }
    return { supported: true, ...(await statusLineManager.inspect()) };
  }));

  router.post('/claude-statusline', requireSameOrigin, handle(async (req) => {
    if (!statusLineManager) {
      throw new AppError(ErrorCode.UNSUPPORTED, '当前运行环境不支持 Claude statusLine 管理');
    }
    const parsed = StatusLineToggleSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, '参数 enabled 必须为布尔值');
    }
    const result = await statusLineManager.setEnabled(parsed.data.enabled);
    if (result?.status === 'conflict') {
      throw new AppError(
        ErrorCode.SERVER_IN_USE,
        '检测到 ~/.claude/settings.json 已配置其他 statusLine（可能为 Orca 或自定义脚本），已自动退让不覆盖',
        { status: 409, details: result },
      );
    }
    return result;
  }));

  // Loopback passive hook endpoint (invoked by scripts/claude-statusline-hook.js).
  // Protected by auth plugin's local/token guard; does not require browser Origin header.
  router.post('/live/claude', handle(async (req) => {
    const parsed = LiveClaudePayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'JSON object body required');
    }
    return service.ingestClaudeLiveStatusLine(parsed.data);
  }));

  return router;
}
