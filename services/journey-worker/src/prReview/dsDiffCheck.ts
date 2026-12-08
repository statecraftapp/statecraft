// Deterministic check: did this PR touch design-system source?
//
// Used by `processRun.ts` after the survey but before render-spawn. When
// this returns `true`, the PR-review worker spawns a DS-build child that
// rebuilds the DS bundle from the PR's checkout into an ephemeral DS row;
// journey-import children then render against the ephemeral row instead
// of the workspace's canonical (last-published) DS. When `false`, render
// children point at the canonical row and skip the build entirely.
//
// LLM-free by design. "Did any file under this directory change" is the
// kind of question diff agents get wrong, and a false negative here means
// the agent silently renders the wrong UI. The check parses the repo's
// `statecraft.yaml`, extracts the entry directories, intersects with the
// changed-files list, and returns a boolean.
//
// Over-detection is acceptable: it costs 1–3 extra minutes building the DS
// for a no-op PR, against the cost of shipping a broken preview.
// Under-detection is not acceptable, which is also why the lockfile
// heuristic is intentionally broad.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { log } from '../log.js';
import type { ParsedDiffFile } from './prApi.js';

const LOCKFILE_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);

interface ManifestShape {
  build?: { entry?: unknown };
  additionalModules?: unknown;
}

export interface DsDiffCheckResult {
  needsBuild: boolean;
  // For logging: which file(s) tripped the detector.
  reason: string;
  // The entry-directory roots derived from the manifest, exposed for
  // tests / diagnostics. Empty when the manifest couldn't be parsed.
  entryDirs: string[];
}

export async function detectDsSourceChange(args: {
  repoRoot: string;
  parsedDiff: ParsedDiffFile[];
  // Fallback used when the PR's checkout has no `statecraft.yaml` at the
  // root (rare: the repo had one when canonical was published, now doesn't?).
  // Comes from `designSystems.generatedStatecraftYaml` on the parent run's
  // canonical row.
  canonicalGeneratedStatecraftYaml: string | null;
}): Promise<DsDiffCheckResult> {
  const { repoRoot, parsedDiff, canonicalGeneratedStatecraftYaml } = args;

  // 1. Manifest file. Conventional location is the repo root; we don't
  //    currently support manifests elsewhere in the PR-review flow.
  const manifestRel = 'statecraft.yaml';
  const manifestAbs = path.join(repoRoot, manifestRel);

  let manifestText: string | null = null;
  try {
    manifestText = await fs.readFile(manifestAbs, 'utf8');
  } catch {
    manifestText = null;
  }
  if (!manifestText && canonicalGeneratedStatecraftYaml) {
    manifestText = canonicalGeneratedStatecraftYaml;
  }
  if (!manifestText) {
    // No manifest at all means we can't know which files matter. Fail
    // safe: trigger a DS build so the bundle reflects whatever the PR
    // shipped (even if the rebuild then fails for a different reason,
    // that's still better than a silent stale render).
    return {
      needsBuild: true,
      reason: 'no manifest available to scope the diff check',
      entryDirs: [],
    };
  }

  // 2. Direct hit on the manifest itself.
  for (const f of parsedDiff) {
    if (f.path === manifestRel || f.oldPath === manifestRel) {
      return {
        needsBuild: true,
        reason: `manifest file changed: ${f.path}`,
        entryDirs: [],
      };
    }
  }

  // 3. Parse manifest to discover entry directories.
  let parsed: ManifestShape | null = null;
  try {
    parsed = parseYaml(manifestText) as ManifestShape;
  } catch (err) {
    log.warn('dsDiffCheck: failed to parse statecraft.yaml; failing safe', {
      error: String(err),
    });
    return {
      needsBuild: true,
      reason: `manifest parse failed: ${err instanceof Error ? err.message : String(err)}`,
      entryDirs: [],
    };
  }

  const entryDirs: string[] = [];
  const pushEntry = (entry: unknown) => {
    if (typeof entry !== 'string') return;
    const trimmed = entry.replace(/^\.\/+/, '').replace(/^\/+/, '');
    if (!trimmed) return;
    const dir = path.posix.dirname(trimmed);
    entryDirs.push(dir === '.' ? '' : `${dir}/`);
  };
  pushEntry(parsed?.build?.entry);
  if (Array.isArray(parsed?.additionalModules)) {
    for (const m of parsed.additionalModules) {
      if (m && typeof m === 'object') {
        pushEntry((m as { entry?: unknown }).entry);
      }
    }
  }

  // 4. Any changed file under an entry dir?
  for (const f of parsedDiff) {
    const candidate = f.path;
    for (const dir of entryDirs) {
      if (dir === '' || candidate.startsWith(dir)) {
        return {
          needsBuild: true,
          reason: `file under DS entry directory ${dir || '<repo root>'} changed: ${candidate}`,
          entryDirs,
        };
      }
    }
  }

  // 5. Lockfile / package.json: intentionally broad. A dep bump anywhere
  //    in the repo can pull in transitive changes that affect the bundle.
  for (const f of parsedDiff) {
    const base = path.posix.basename(f.path);
    if (LOCKFILE_BASENAMES.has(base)) {
      return {
        needsBuild: true,
        reason: `dependency manifest changed: ${f.path}`,
        entryDirs,
      };
    }
  }

  return {
    needsBuild: false,
    reason: 'no DS source files touched',
    entryDirs,
  };
}
