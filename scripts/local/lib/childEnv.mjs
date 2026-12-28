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

const WINDOWS_INHERITED_ENV = [
  'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATHEXT', 'COMSPEC',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'SystemDrive',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'OS',
];

function lookupEnv(source, key, caseInsensitive) {
  if (source[key] !== undefined) return source[key];
  if (!caseInsensitive) return undefined;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(source)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return undefined;
}

/** The variables every child inherits, on a team server and in Local mode. */
export function baseEnv(source = process.env, { platform = process.platform } = {}) {
  const isWin = platform === 'win32';
  const keys = isWin ? [...INHERITED_ENV, ...WINDOWS_INHERITED_ENV] : INHERITED_ENV;
  const env = {};
  for (const k of keys) {
    const val = lookupEnv(source, k, isWin);
    if (val !== undefined) env[k] = val;
  }
  return env;
}

/**
 * The user's sign-ins and tools for a child that runs agents or handoffs.
 * Empty on a team server.
 */
export function localUserEnv({ server }, source = process.env, { platform = process.platform } = {}) {
  if (server) return {};
  const isWin = platform === 'win32';
  const env = {};
  for (const k of LOCAL_USER_ENV) {
    const val = lookupEnv(source, k, isWin);
    if (val) env[k] = val;
  }
  return env;
}
