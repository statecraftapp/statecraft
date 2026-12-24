// Which files in a user's folder the agent may see.
//
// The daemon applies these rules when it serves a folder over the relay
// (`daemon/core/src/folder_serve.rs`). In Local mode the worker reads the
// folder itself, so it applies the same rules here. Both copies are tested
// against `daemon/core/src/folder_filter_cases.json`, which keeps them in step:
// change a rule in both places and add a case there.
//
// A path is hidden when any of these is true:
//   - it matches the secret deny-list (`isSensitiveRel`);
//   - it sits under a pruned directory (`isPrunedRel`);
//   - git ignores it (see `localFolder.ts`).

/**
 * Directory names never served. Mirrors
 * `daemon/core/src/workspace_watcher.rs:IGNORED_DIR_NAMES`, in the same order.
 */
export const IGNORED_DIR_NAMES: readonly string[] = [
  'node_modules',
  '.git',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.nx',
  '.output',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  '.husky',
  '.yarn',
  '.pnpm-store',
  '.statecraft',
  '.statecraft-import-scratch',
  '.statecraft-live-build',
  '.statecraft-ci-build',
  '.statecraft-local-build',
  'styled-system',
  'styled-system-studio',
];

/** Children of `.yarn/` that are committed and needed for an install. */
export const YARN_SERVED_SUBDIRS: readonly string[] = ['releases', 'patches', 'plugins', 'versions'];

/** Children of `.nx/` that are derived state. Everything else under `.nx/` is served. */
export const NX_PRUNED_SUBDIRS: readonly string[] = ['cache', 'workspace-data', 'installation'];

const CODE_EXTENSIONS = new Set([
  'tsx', 'jsx', 'ts', 'js', 'mjs', 'cjs', 'vue', 'svelte', 'css', 'scss', 'sass', 'less',
]);

const KEY_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.p8', '.ppk', '.jks', '.keystore'];

const CREDENTIAL_DOTFILES = new Set([
  '.npmrc', '.netrc', '.git', '.pgpass', '.dockercfg', '.htpasswd',
]);

function hasCodeExtension(lowerRel: string): boolean {
  const base = lowerRel.split('/').pop() ?? lowerRel;
  const dot = base.lastIndexOf('.');
  if (dot < 0) return false;
  return CODE_EXTENSIONS.has(base.slice(dot + 1));
}

/**
 * True for a path that may hold a credential. Port of
 * `folder_serve.rs:is_sensitive_rel`. Takes a forward-slashed relative path.
 */
export function isSensitiveRel(rel: string): boolean {
  const lower = rel.replace(/\\/g, '/').toLowerCase();
  if (lower.includes('.tfstate')) return true;
  if (
    !hasCodeExtension(lower) &&
    (lower.includes('secret') ||
      lower.includes('credential') ||
      lower.includes('password') ||
      lower.includes('service-account') ||
      lower.includes('serviceaccount'))
  ) {
    return true;
  }
  if (KEY_SUFFIXES.some((suf) => lower.endsWith(suf))) return true;
  for (const seg of lower.split('/')) {
    if (seg === '.env' || seg.startsWith('.env.')) return true;
    if (
      seg.startsWith('id_rsa') ||
      seg.startsWith('id_ed25519') ||
      seg.startsWith('id_ecdsa') ||
      seg.startsWith('id_dsa')
    ) {
      return true;
    }
    if (CREDENTIAL_DOTFILES.has(seg)) return true;
  }
  return false;
}

/**
 * True for a path under a directory that is never served. Port of
 * `folder_serve.rs:is_pruned_rel`. `.yarn` and `.nx` are judged by their child
 * directory, not as a whole.
 */
export function isPrunedRel(rel: string): boolean {
  const segs = rel.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.');
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg === '.yarn') {
      const next = segs[i + 1];
      return next === undefined ? false : !YARN_SERVED_SUBDIRS.includes(next);
    }
    if (seg === '.nx') {
      const next = segs[i + 1];
      return next === undefined ? false : NX_PRUNED_SUBDIRS.includes(next);
    }
    if (IGNORED_DIR_NAMES.includes(seg)) return true;
  }
  return false;
}

/**
 * Canonical relative form of an agent-supplied path, or null when it is
 * absolute, escapes with `..`, or is empty. Port of
 * `folder_serve.rs:normalize_rel`.
 */
export function normalizeRel(rel: string): string | null {
  let s = rel.replace(/\\/g, '/').trim();
  while (s.startsWith('./')) s = s.slice(2);
  if (s.startsWith('/')) return null;
  const segs: string[] = [];
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return null;
    segs.push(seg);
  }
  return segs.length ? segs.join('/') : null;
}
