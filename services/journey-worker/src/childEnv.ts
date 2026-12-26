// The environment every subprocess that runs repository code gets.
//
// Design-system builds, preview builds, publishes and export verification all
// execute code the repository controls: bundler and lint configs, install
// commands, `workspaceBuildCommand`, package scripts. The worker's own
// environment carries its service token, so a child must never inherit it. Each child is built from this allow-list of
// non-secret variables plus the few values it is handed explicitly.
//
// Toolchain variables matter, not just incidentally. `pnpm`/`yarn` are corepack
// shims whose versions are pinned through COREPACK_HOME, and a repository that
// names a version manager in `node:` runs through fnm / nvm / volta, which find
// their installs through FNM_DIR / NVM_DIR / VOLTA_HOME. Proxy and CA variables let installs
// work behind a corporate proxy.

const ALLOWLIST = [
  'PATH', 'HOME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'TERM', 'USER', 'LOGNAME', 'NODE_PATH',
  'COREPACK_HOME', 'COREPACK_DEFAULT_TO_LATEST',
  'FNM_DIR', 'NVM_DIR', 'VOLTA_HOME',
  // Lets the `statecraft` CLI fetch an exact pinned Node through Volta in the
  // team-server image (see daemon/core/src/node_manager.rs).
  'STATECRAFT_NODE_AUTO_FETCH',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
] as const;

// A key surviving the allow-list that still smells like a credential means
// someone widened the list carelessly, so this fails closed rather than leak.
const SECRET_KEY_RE = /(TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)/i;
export const MUST_BE_ABSENT = [
  'BACKEND_SERVICE_TOKEN',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'OLLAMA_API_KEY',
  'LLM_API_KEY',
  'BACKEND_URL',
];

/**
 * @param explicit  values this child needs, such as the narrow publish token
 *                  `statecraft publish` reads. Named here, so a reader can see
 *                  every credential a child holds.
 */
export function buildChildEnv(explicit: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ALLOWLIST) {
    const v = process.env[k];
    if (typeof v === 'string') env[k] = v;
  }
  for (const k of Object.keys(env)) {
    if (SECRET_KEY_RE.test(k)) throw new Error(`child env allow-list leaked a secret-looking key: ${k}`);
  }
  for (const k of MUST_BE_ABSENT) {
    if (k in explicit) throw new Error(`child env must not be handed ${k}`);
  }
  return { ...env, ...explicit };
}
