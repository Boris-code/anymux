// Detect direct ancestor merge or squash/rebase patch equivalence against a base branch.
// Strictly read-only: never invokes mutating git commands like `commit-tree`.

import { runGit as defaultRunGit } from '../api/git.js';

const SQUASH_LOG_COMMIT_LIMIT = 100;
const SQUASH_DIFF_BYTE_LIMIT = 4 * 1024 * 1024;

export async function resolveDefaultBase(repoRoot, runGit = defaultRunGit) {
  for (const candidate of ['main', 'master', 'HEAD']) {
    try {
      await runGit(repoRoot, ['rev-parse', '--verify', candidate], { env: { GIT_OPTIONAL_LOCKS: '0' } });
      return candidate;
    } catch { /* try next */ }
  }
  return 'HEAD';
}

export async function checkMergedEquivalence({
  repoRoot,
  branch,
  head = null,
  baseBranch = null,
  runGit = defaultRunGit,
} = {}) {
  const ref = head || branch;
  if (!repoRoot || !ref) return { merged: false, method: 'none', baseRef: baseBranch || '' };
  const baseRef = baseBranch || await resolveDefaultBase(repoRoot, runGit);
  if (ref === baseRef) return { merged: false, method: 'same_ref', baseRef };

  const roEnv = { env: { GIT_OPTIONAL_LOCKS: '0' } };

  // 1. Direct commit ancestor check
  try {
    await runGit(repoRoot, ['merge-base', '--is-ancestor', ref, baseRef], roEnv);
    return { merged: true, method: 'ancestor', baseRef };
  } catch { /* not a fast-forward/merge ancestor */ }

  // 2. Tree equality check (fast, read-only — handles direct squash merges onto base)
  let mergeBase = '';
  try {
    const treesRaw = String(await runGit(repoRoot, ['rev-parse', `${ref}^{tree}`, `${baseRef}^{tree}`], roEnv) || '').trim();
    const [refTree, baseTree] = treesRaw.split('\n');
    if (refTree && baseTree && refTree === baseTree) {
      return { merged: true, method: 'tree_equal', baseRef };
    }
  } catch { /* ignore */ }

  // 3. Patch equivalence via git cherry (+ vs -) — all commits equivalent to base patches
  try {
    const cherryOut = String(await runGit(repoRoot, ['cherry', baseRef, ref], { ...roEnv, allowExit: [128] }) || '').trim();
    if (cherryOut) {
      const lines = cherryOut.split('\n').filter(Boolean);
      const unmerged = lines.filter((line) => line.startsWith('+'));
      if (lines.length > 0 && unmerged.length === 0) {
        return { merged: true, method: 'cherry', baseRef };
      }
    }
  } catch { /* ignore */ }

  // 4. Read-only squash equivalence via patch-id comparison (never mutates .git/objects)
  try {
    mergeBase = String(await runGit(repoRoot, ['merge-base', baseRef, ref], roEnv) || '').trim();
    if (mergeBase) {
      const branchDiff = String(await runGit(
        repoRoot,
        ['diff', '--no-ext-diff', '--no-color', `${mergeBase}..${ref}`],
        { ...roEnv, outputLimit: SQUASH_DIFF_BYTE_LIMIT },
      ) || '');
      if (branchDiff.trim()) {
        const branchPatchOut = String(await runGit(repoRoot, ['patch-id', '--stable'], { ...roEnv, input: branchDiff }) || '').trim();
        const branchPatchId = branchPatchOut.split(/\s+/)[0] || '';
        if (branchPatchId) {
          const baseLogDiff = String(await runGit(
            repoRoot,
            ['log', '-p', '--no-ext-diff', '--no-color', '-n', String(SQUASH_LOG_COMMIT_LIMIT), `${mergeBase}..${baseRef}`],
            { ...roEnv, outputLimit: SQUASH_DIFF_BYTE_LIMIT * 2 },
          ) || '');
          if (baseLogDiff.trim()) {
            const basePatchOut = String(await runGit(repoRoot, ['patch-id', '--stable'], { ...roEnv, input: baseLogDiff }) || '');
            for (const line of basePatchOut.split('\n')) {
              const id = line.trim().split(/\s+/)[0];
              if (id && id === branchPatchId) {
                return { merged: true, method: 'squash_equivalent', baseRef };
              }
            }
          }
        }
      }
    }
  } catch { /* ignore */ }

  return { merged: false, method: 'none', baseRef };
}
