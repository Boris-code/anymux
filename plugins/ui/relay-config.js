// One-time migration for legacy relay-config.js files that older setups placed
// inside the repository tree (`public/js/relay-config.js` or
// `plugins/ui/client/js/relay-config.js`). Extracts any valid HTTPS relay URL
// into `configDir/roaming.json` (or desktop `settings.json`) and removes the
// legacy files from the repository so personal URLs never remain in the repo.

import { existsSync, readFileSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { extractRelayPageFromLegacyJs, readRoamingConfig, writeRoamingConfig } from '../../lib/roaming-config.js';

/** Legacy helper retained for unit-test compatibility. */
export function moveLegacyRelayConfig(root, target) {
  const legacy = join(root, 'public', 'js', 'relay-config.js');
  if (!existsSync(legacy) || existsSync(target)) return false;
  renameSync(legacy, target);
  // Nothing else of public/ is left untracked; drop the directories once empty.
  for (const dir of [join(root, 'public', 'js'), join(root, 'public')]) {
    try {
      rmdirSync(dir);
    } catch {
      break;
    }
  }
  return true;
}

/**
 * Migrates any legacy repo-tree `relay-config.js` files out of `repoRoot` into
 * `configDir/roaming.json` (unless already configured) and deletes them.
 */
export function migrateLegacyRelayConfigOutOfRepo({
  repoRoot,
  configDir,
  settingsPath = null,
  managedRuntime = false,
  env = process.env,
} = {}) {
  if (!repoRoot || !configDir) {
    return { migrated: false, removedFiles: [], pagesUrl: '' };
  }
  const candidates = [
    join(repoRoot, 'plugins', 'ui', 'client', 'js', 'relay-config.js'),
    join(repoRoot, 'public', 'js', 'relay-config.js'),
  ];
  const existing = candidates.filter((filePath) => existsSync(filePath));
  if (existing.length === 0) {
    return { migrated: false, removedFiles: [], pagesUrl: '' };
  }

  let extractedUrl = '';
  for (const filePath of existing) {
    try {
      const url = extractRelayPageFromLegacyJs(readFileSync(filePath, 'utf8'));
      if (url && !extractedUrl) extractedUrl = url;
    } catch { /* ignore unreadable legacy file */ }
  }

  let migrated = false;
  if (extractedUrl) {
    const current = readRoamingConfig({ configDir, settingsPath, managedRuntime, env });
    if (!current.relay.pagesUrl) {
      writeRoamingConfig(
        { configDir, settingsPath, managedRuntime, env },
        { relay: { pagesUrl: extractedUrl } },
      );
      migrated = true;
    }
  }

  const removedFiles = [];
  for (const filePath of existing) {
    try {
      unlinkSync(filePath);
      removedFiles.push(filePath);
    } catch { /* best-effort cleanup */ }
  }

  for (const dir of [join(repoRoot, 'public', 'js'), join(repoRoot, 'public')]) {
    try {
      rmdirSync(dir);
    } catch {
      break;
    }
  }

  return { migrated, removedFiles, pagesUrl: extractedUrl };
}
