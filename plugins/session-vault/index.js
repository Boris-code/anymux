import { join } from 'node:path';
import { createSessionVaultRouter } from '../../lib/api/session-vault.js';
import { openSessionVaultDb } from '../../lib/session-vault/db.js';
import { summarizeVault } from '../../lib/session-vault/scanner.js';

export const name = 'session-vault';

export const inject = ['http', 'launch'];

const SUMMARY_TTL_MS = 60_000;

export function apply(ctx) {
  let vaultDb = null;
  let summaryCache = null;
  let summaryAt = 0;
  let summaryInFlight = null;

  ctx.effect(() => {
    vaultDb = openSessionVaultDb(join(ctx.launch.configDir, 'session-vault.sqlite'));
    return () => {
      vaultDb?.close();
      vaultDb = null;
    };
  }, 'session-vault.db');

  async function getSessionVaultSummary() {
    const now = Date.now();
    if (summaryCache && (now - summaryAt) < SUMMARY_TTL_MS) return summaryCache;
    if (summaryInFlight) return summaryInFlight;
    summaryInFlight = summarizeVault()
      .then((res) => {
        summaryCache = res;
        summaryAt = Date.now();
        return res;
      })
      .catch(() => summaryCache)
      .finally(() => { summaryInFlight = null; });
    return summaryInFlight;
  }

  ctx.provide('sessionVaultSummary', getSessionVaultSummary);
  ctx.http.mount('/api/session-vault', createSessionVaultRouter({
    getVaultDb: () => vaultDb,
  }));
  ctx.inject(['ui'], (ctx) => ctx.ui.contribute(new URL('./client/page.json', import.meta.url)));
}
