// The environment the stack hands each child process.
//
// Every child gets the variables in INHERITED_ENV and nothing else from the
// launcher. On a team server the launcher's environment holds the operator's
// OAuth secrets, the GitHub App's private key and the email key, and the
// worker runs code from the repositories it builds, so each child is handed
// what it needs by name.

export const INHERITED_ENV = [
  'PATH', 'HOME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'TERM', 'USER', 'LOGNAME', 'NODE_PATH',
  'COREPACK_HOME', 'COREPACK_DEFAULT_TO_LATEST', 'FNM_DIR', 'NVM_DIR', 'VOLTA_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // Where the Docker image keeps Chromium when built with WITH_CHROMIUM=1.
  'PLAYWRIGHT_BROWSERS_PATH',
  // Set by the Docker image, so messages can name its build arguments.
  'STATECRAFT_DOCKER_IMAGE',
  // Set by the Docker image: builds may fetch an exact pinned Node via Volta.
  'STATECRAFT_NODE_AUTO_FETCH',
  // Set by a parent that already enriched PATH, so `statecraft sync` skips
  // the login-shell probe on every restart.
  'STATECRAFT_PATH_ENRICHED',
];

// The user's own sign-ins and tools, passed to the worker and the local API
// in Local mode only. Agent runs and handoffs use them to run gh, glab, git
// over SSH and the user's chosen Claude Code binary. A team server never
// passes these: there they would be the operator's, not the user's.
export const LOCAL_USER_ENV = [
  'GH_TOKEN', 'GH_HOST', 'GH_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR',
  'GLAB_CONFIG_DIR', 'GITLAB_TOKEN',
  'XDG_CONFIG_HOME',
  'SSH_AUTH_SOCK', 'GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL',
  'STATECRAFT_CLAUDE_BIN',
];

/** The variables every child inherits, on a team server and in Local mode. */
export function baseEnv(source = process.env) {
  const env = {};
  for (const k of INHERITED_ENV) if (source[k] !== undefined) env[k] = source[k];
  return env;
}

/**
 * The user's sign-ins and tools for a child that runs agents or handoffs.
 * Empty on a team server.
 */
export function localUserEnv({ server }, source = process.env) {
  if (server) return {};
  const env = {};
  for (const k of LOCAL_USER_ENV) if (source[k]) env[k] = source[k];
  return env;
}
