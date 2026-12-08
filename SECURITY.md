# Security policy

## Report a vulnerability

Report it privately through GitHub:

1. Go to the repository's **Security** tab.
2. Select **Report a vulnerability**.
3. Say what the problem is, how to reproduce it, and what an attacker could do
   with it.

Do not open a public issue or pull request for a security problem.

## Supported versions

Only the latest release gets security fixes.

## Security model

Read this before you run a team server.

### Agents run repository code

Design-system imports, journey imports, previews and handoff to a pull request
run the repository's own code. That includes its install, its build
configuration, its workspace build command and, for a pull request, its type
check and lint. This code runs on the machine that runs the worker, with no
sandbox.

Only import repositories and folders you would be willing to build on that
machine yourself.

What limits it:

- Every process that runs repository code gets an allow-listed environment.
  The deployment's secrets are not passed to it
  (`services/journey-worker/src/childEnv.ts`, `INHERITED_ENV` in
  `scripts/local/stack.mjs`).
- No secret is passed on a command line, except the one described under
  [Known limitations](#known-limitations).
- An agent can only save state code that passes the validator. The validator
  rejects unknown components and globals such as `fetch`, `window` and
  `localStorage` (`scripts/stateValidatorCore.ts`).
- A pull request is opened on a new branch. Agents cannot write to `.github/`
  or, unless you allow it, to lockfiles, `package.json` or tool configuration.

### One machine

In single-user mode Statecraft trusts the local machine and the account that
runs it. There is no password. Everything listens on `127.0.0.1`. Requests
need a per-install secret, because any website can send requests to
`127.0.0.1`. The editor's servers refuse unknown `Host` headers, which stops
DNS rebinding.

Data and secrets are in `~/.statecraft/local/`. Anyone who can read your files
as you can read them.

### Team server

- The worker (`statecraft-worker`, uid 1500) and relay (`statecraft-relay`,
  uid 1501) run as separate unprivileged users. The data directory is readable
  only by root, so a build cannot read `secrets.json`, the database or the
  relay's verify secret.
- A build runs as the same user as the worker. On Linux a build can read the
  worker's own environment through `/proc`. That includes the worker's service
  token and any shared `ANTHROPIC_API_KEY`. Closing this needs each build to
  run under a separate user or in a sandbox.
- Design-system bundles, `additionalModules` and state code never run in the
  editor's origin (`editor.<domain>`). The canvas, single-frame previews
  (Play, the component palette and the design-system viewer/gallery) and public
  `/p/...` share links all run on `canvas.<domain>`, which holds no Convex auth
  session.
- Sign-up is invite-only. After the first account, a new account needs an
  email invite, a join link, or an address that matches `SIGN_UP_EMAILS`.
  Setting `SIGN_UP_EMAILS=*` lets anyone who can reach the server sign up and
  start agent runs.

### Known limitations

- **The backend's instance secret is on its command line.** The Convex backend
  accepts this secret only as a command-line argument. On Linux the launcher
  overwrites it in the backend's memory once the backend starts. On macOS it
  cannot, so another account on the same Mac can read the secret with `ps`.
