import { SshStore } from '../../lib/ssh-store.js';
import { connectSsh } from '../../lib/ssh-connect.js';
import { createSshRouter } from '../../lib/api/ssh.js';

export const name = 'ssh-manager';
export const inject = ['http', 'ui', 'workspace'];

export function apply(ctx) {
  ctx.ui.contribute(new URL('./client/page.json', import.meta.url));
  ctx.http.mount('/api/ssh', createSshRouter(new SshStore(), {
    connect: async (store, id) => {
      const result = await connectSsh(store, id);
      ctx.emit('status/workspace-changed');
      return result;
    },
  }), { json: false });
}
