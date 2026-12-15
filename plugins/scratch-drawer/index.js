// `ctx.scratchDrawer`: Hub-persisted scratchpad/snippets/clip-ring/dictionary (`/api/scratch-hub`)
// and Node-scoped lazy `_anymux-internal/_scratch` shell (`/api/scratch-drawer`).

import { join } from 'node:path';
import { ScratchDrawerStore } from '../../lib/scratch-drawer/store.js';
import { ScratchDictService } from '../../lib/scratch-drawer/dict.js';
import { createScratchShellService } from '../../lib/scratch-drawer/shell.js';
import { createScratchHubRouter, createScratchNodeRouter } from '../../lib/scratch-drawer/router.js';

export const name = 'scratch-drawer';

export const inject = ['launch', 'http', 'tmux'];

export async function apply(ctx) {
  const nodeOnly = Boolean(ctx.launch?.nodeOnly);
  const shell = createScratchShellService({ tmux: ctx.tmux });

  let store = null;
  let dict = null;
  let disposed = false;
  ctx.effect(() => () => { disposed = true; }, 'scratch-drawer.dispose');

  if (!nodeOnly) {
    store = new ScratchDrawerStore(join(ctx.launch.configDir, 'scratch-drawer.json'));
    await store.load();

    dict = new ScratchDictService({
      configPath: join(ctx.launch.configDir, 'scratch-dict-config.json'),
    });
    await dict.loadConfig();

    const emitChanged = (payload) => {
      if (!disposed) ctx.emit('status/event', payload);
    };

    ctx.on('session-protection/restored', ({ instanceId, mappings } = {}) => {
      if (!instanceId || !Array.isArray(mappings) || !mappings.length) return;
      store.migrateRestoredWindows('local', instanceId, mappings).then((res) => {
        if (res && res.migrated > 0) {
          emitChanged({ type: 'scratch-drawer-changed', revision: res.revision });
        }
      }).catch(() => {});
    });

    ctx.http.mount('/api/scratch-hub', createScratchHubRouter({
      store,
      dict,
      onChange: emitChanged,
    }), { json: { limit: '1mb' } });
  }

  ctx.http.mount('/api/scratch-drawer', createScratchNodeRouter({ shell }));

  ctx.provide('scratchDrawer', Object.freeze({ store, dict, shell }));
  ctx.inject(['ui'], (innerCtx) => innerCtx.ui.contribute(new URL('./client/page.json', import.meta.url)));
}
