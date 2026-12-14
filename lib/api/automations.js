import { Router } from 'express';
import { handle } from '../servers/errors.js';
import { requireSameOrigin } from './same-origin.js';

function redactJob(job) {
  if (!job || typeof job !== 'object') return job;
  const { webhookSecret, ...rest } = job;
  return {
    ...rest,
    webhookSecret: webhookSecret ? '***' : null,
    hasWebhookSecret: Boolean(webhookSecret),
  };
}

export function createAutomationsRouter(service) {
  const router = Router();

  router.get('/', handle(() => ({ jobs: service.list().map(redactJob) })));

  router.post('/', requireSameOrigin, handle(async (req, res) => {
    const job = await service.create(req.body);
    res.status(201);
    return { job: redactJob(job) };
  }));

  router.patch('/:id', requireSameOrigin, handle(async (req) => ({
    job: redactJob(await service.update(req.params.id, req.body)),
  })));

  router.delete('/:id', requireSameOrigin, handle(async (req) => service.remove(req.params.id)));

  router.post('/:id/run', requireSameOrigin, handle(async (req) => ({
    run: await service.runNow(req.params.id),
  })));

  router.get('/:id/runs', handle((req) => ({
    runs: service.runs(req.params.id),
  })));

  const extractRawBody = (req) => {
    if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
    if (typeof req.rawBody === 'string' && req.rawBody.length > 0) return req.rawBody;
    if (String(req.headers['content-length'] || '').trim() === '0') return Buffer.alloc(0);
    return undefined;
  };

  router.post('/webhook/:id', handle(async (req) => {
    const signature = String(req.headers['x-anymux-signature'] || req.headers['x-hub-signature-256'] || '');
    return service.triggerWebhook({
      id: req.params.id,
      event: String(req.headers['x-anymux-event'] || req.body?.event || ''),
      payload: req.body,
      rawBody: extractRawBody(req),
      signature,
    });
  }));

  router.post('/webhook', handle(async (req) => {
    const signature = String(req.headers['x-anymux-signature'] || req.headers['x-hub-signature-256'] || '');
    return service.triggerWebhook({
      event: String(req.headers['x-anymux-event'] || req.body?.event || ''),
      payload: req.body,
      rawBody: extractRawBody(req),
      signature,
    });
  }));

  return router;
}
