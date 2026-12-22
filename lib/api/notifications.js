import { Router } from 'express';

/**
 * Create notification API routes.
 * @param {import('../notifications.js').NotificationStore} store
 * @returns {Router}
 */
export function createNotificationsRouter(store) {
  const router = Router();

  // GET /api/notifications — list all notifications
  router.get('/', (_req, res) => {
    res.json({
      success: true,
      data: store.getAll(),
      error: null,
    });
  });

  // POST /api/notifications/:id/read — mark one as read
  router.post('/:id/read', (req, res) => {
    const found = store.markRead(req.params.id);
    if (!found) {
      res.status(404).json({ success: false, data: null, error: 'Notification not found' });
      return;
    }
    res.json({ success: true, data: null, error: null });
  });

  // POST /api/notifications/read-by-window — clear non-blocking notices for a window
  router.post('/read-by-window', (req, res) => {
    const { session, windowIndex, windowId, includeBlocking } = req.body || {};
    if (!windowId && (!session || windowIndex === undefined)) {
      res.status(400).json({ success: false, data: null, error: 'windowId or (session and windowIndex) required' });
      return;
    }
    if (typeof store.removeByWindow === 'function') {
      const removedIds = store.removeByWindow(
        { windowId, session, windowIndex },
        { excludeBlocking: !includeBlocking, reason: 'window-viewed' },
      );
      res.json({ success: true, data: { count: removedIds.length, removedIds }, error: null });
      return;
    }
    const count = store.markReadByWindow(session, windowIndex);
    res.json({ success: true, data: { count }, error: null });
  });

  // POST /api/notifications/dismiss — targeted removal by id(s), paneId(s), or window
  router.post('/dismiss', (req, res) => {
    const body = req.body || {};
    const removedSet = new Set();
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'dismissed';
    const onlyBlocking = Boolean(body.onlyBlocking);
    const excludeBlocking = Boolean(body.excludeBlocking);

    const ids = [];
    if (body.id) ids.push(String(body.id));
    if (Array.isArray(body.ids)) {
      for (const id of body.ids) {
        if (id) ids.push(String(id));
      }
    }
    if (ids.length > 0 && typeof store.removeIds === 'function') {
      for (const id of store.removeIds(ids, { reason })) removedSet.add(id);
    }

    const paneIds = [];
    if (body.paneId) paneIds.push(String(body.paneId));
    if (Array.isArray(body.paneIds)) {
      for (const pid of body.paneIds) {
        if (pid) paneIds.push(String(pid));
      }
    }
    if (paneIds.length > 0 && typeof store.removeByPanes === 'function') {
      for (const id of store.removeByPanes(paneIds, { onlyBlocking, excludeBlocking, reason })) removedSet.add(id);
    }

    if ((body.windowId || (body.session && body.windowIndex !== undefined)) && typeof store.removeByWindow === 'function') {
      const winRemoved = store.removeByWindow(
        { windowId: body.windowId, session: body.session, windowIndex: body.windowIndex },
        { onlyBlocking, excludeBlocking, reason },
      );
      for (const id of winRemoved) removedSet.add(id);
    }

    const removedIds = [...removedSet];
    res.json({ success: true, data: { count: removedIds.length, removedIds }, error: null });
  });

  // DELETE /api/notifications/:id — remove a single notification
  router.delete('/:id', (req, res) => {
    if (typeof store.removeById !== 'function') {
      res.status(501).json({ success: false, data: null, error: 'Single notification removal not supported' });
      return;
    }
    const removed = store.removeById(req.params.id, { reason: 'dismissed' });
    if (!removed) {
      res.status(404).json({ success: false, data: null, error: 'Notification not found' });
      return;
    }
    res.json({ success: true, data: { removed: true, id: req.params.id }, error: null });
  });

  // DELETE /api/notifications — clear all
  router.delete('/', (_req, res) => {
    store.clearAll();
    res.json({ success: true, data: null, error: null });
  });

  return router;
}
