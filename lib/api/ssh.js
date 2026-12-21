import express, { Router } from 'express';
import { SshStoreError } from '../ssh-store.js';
import { connectSsh } from '../ssh-connect.js';

export function createSshRouter(store, { connect = connectSsh } = {}) {
  const router = Router();
  let migrating = false;
  const connecting = new Set();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    const origin = req.get('origin');
    if (req.get('sec-fetch-site') === 'cross-site' || (origin && origin !== `${req.protocol}://${req.get('host')}`)) {
      return res.status(403).json({ success: false, data: null, error: 'SSH 管理仅允许同源访问' });
    }
    if (['POST', 'PUT'].includes(req.method) && !req.is('application/json')) {
      return res.status(415).json({ success: false, data: null, error: '请使用 JSON 请求' });
    }
    next();
  });
  router.use(express.json({ limit: '9mb' }));
  const route = (fn, status = 200) => async (req, res, next) => {
    try { res.status(status).json({ success: true, data: (await fn(req)) ?? null, error: null }); }
    catch (err) { next(err); }
  };
  const migrate = fn => async req => {
    if (migrating) throw new SshStoreError('已有导入 / 导出正在处理，请稍后重试', 429);
    migrating = true;
    try { return await fn(req); } finally { migrating = false; }
  };
  router.get('/', route(() => store.list()));
  router.post('/keychains', route(req => store.saveKeychain(req.body || {}), 201));
  router.put('/keychains/:id', route(req => store.saveKeychain(req.body || {}, req.params.id)));
  router.post('/keychains/:id/credentials', route(req => store.getKeychain(req.params.id)));
  router.delete('/keychains/:id', route(req => store.deleteKeychain(req.params.id)));
  router.post('/connections', route(req => store.saveConnection(req.body || {}), 201));
  router.put('/connections/:id', route(req => store.saveConnection(req.body || {}, req.params.id)));
  router.post('/connections/:id/credentials', route(req => store.getConnection(req.params.id)));
  router.delete('/connections/:id', route(req => store.deleteConnection(req.params.id)));
  router.post('/connections/:id/connect', route(async req => {
    const id = req.params.id;
    if (connecting.has(id)) throw new SshStoreError('正在打开此连接', 429);
    connecting.add(id);
    try { await store.getConnection(id); return await connect(store, id); }
    finally { connecting.delete(id); }
  }));
  router.post('/export', route(migrate(async req => ({ path: await store.exportToFile(req.body?.path, req.body?.password) }))));
  router.post('/import', route(migrate(req => store.importEncrypted(req.body?.backup, req.body?.password, req.body?.replace === true))));
  router.use((err, _req, res, _next) => {
    const status = err instanceof SshStoreError ? err.status : err.type === 'entity.too.large' ? 413 : err.type === 'entity.parse.failed' ? 400 : 500;
    res.status(status).json({ success: false, data: null,
      error: err instanceof SshStoreError ? err.message : status === 413 ? '备份文件过大' : status === 400 ? 'JSON 格式无效' : 'SSH 操作失败，请检查本地文件权限及服务状态' });
  });
  return router;
}
