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
configuration, its workspace build command and, for a pull request, its
`install.verifyCommand`. Statecraft also runs the built components to check that they
render. This code runs on the machine that runs the worker, with no container
or virtual machine around it. It can use the network.

Only import repositories and folders you would be willing to build on that
machine yourself.

What limits it:

- Each install, build, dev server, render check and package check runs in its
  own process with an allow-listed environment. The deployment's secrets are
  not passed to it (`services/journey-worker/src/childEnv.ts`, `INHERITED_ENV`
  in `scripts/local/lib/childEnv.mjs`). A build that publishes gets a token that
  expires after 45 minutes or less.
- In the Docker image these processes run under their own account. See
  [Team server](#team-server).
- Tokens are passed in the environment. They are never on a command line,
  where other accounts could read them.
- An agent can only save state code that passes the validator. The validator
  rejects unknown components and globals such as `fetch`, `window` and
  `localStorage` (`scripts/stateValidatorCore.ts`).
- A pull request is opened on a new branch. Follow-up requests push to that
  branch. The server's agents cannot write to `.github/` or, unless you allow
  it, to lockfiles, `package.json` or tool configuration.

### Local mode

In local (single-user) mode Statecraft trusts the local machine and the account
that runs it. There is no password. Everything listens on loopback
(`127.0.0.1` / `::1`). Requests need a per-install secret, because any website
can send requests to `127.0.0.1`. The editor's servers refuse unknown `Host`
headers, which stops DNS rebinding.

Data and secrets are in `~/.statecraft/local/`. Anyone who can read your files
as you can read them.

### Team server

- In the Docker image, the worker, the relay and repository code run as
  separate unprivileged users:

  | User | uid | Runs |
  | --- | --- | --- |
  | `statecraft-worker` | 1500 | agents and git |
  | `statecraft-relay` | 1501 | connections to people's folders |
  | `build-<uid>` | 20000 to 21999, one for each workspace | installs, builds, dev servers, and render, verify and package checks |

- A build account cannot read another workspace's build files, the worker's or
  relay's environment, `secrets.json`, the database or the worker's clones. The
  worker sends it a copy of each repository to build.
- The launcher, the backend and the build runner run as root. The build runner
  starts each command as the workspace's build account. When a command ends, it
  kills the processes that command left behind.
- A team server does not start without these separate accounts. To run without
  them, set `STATECRAFT_ALLOW_SHARED_ACCOUNT=true`. Code from any repository
  can then read the server's secrets.
- Agents' file tools, and the files the worker writes to a repository, refuse
  paths and symbolic links that lead outside the repository.
- A publish token made for a run or an "Update from repo" works for one design
  system only.
- The worker gets a separate token for each run. It works for that run only.
  The worker deletes it when the run finishes or times out. A run that has ended
  cannot get an API key or repository access. The token expires after 3 hours.
- Shared server LLM API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
  `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENROUTER_API_KEY`, `OLLAMA_API_KEY`,
  `LLM_API_KEY`) are not in the worker's environment; the worker asks the
  backend for the run's resolved provider config using its short-lived run
  token. User-supplied custom LLM base URLs are validated with socket-level DNS
  pinning and redirect blocking to prevent SSRF.
- Design-system bundles, `additionalModules` and state code never run in the
  editor's origin (`editor.<domain>`). The canvas, single-frame previews
  (Play, the component palette and the design-system pages) and public
  `/p/...` share links all run on `canvas.<domain>`, which holds no auth
  session.
- Sign-up is invite-only. After the first account, a new account needs an
  email invite, a join link, or an address that matches `SIGN_UP_EMAILS`.
  Setting `SIGN_UP_EMAILS=*` lets anyone who can reach the server sign up and
  start agent runs.

These limits remain on a team server:

- Builds in one workspace share an account, so they can read and change each
  other's files. Use separate workspaces for teams that must not see each
  other's code.
- In the base image, builds have no memory, processor or disk limits by default.
  On Linux/Docker, set `STATECRAFT_BUILD_MAX_MEMORY_MB`,
  `STATECRAFT_BUILD_MAX_CPU_SECONDS`, `STATECRAFT_BUILD_MAX_FILE_MB`, and
  `STATECRAFT_BUILD_MAX_PROCS` to enforce per-process `prlimit` caps, or deploy
  the decoupled runner overlay (`deploy/docker-compose.runner.yml`) to isolate
  builds in a separate container with default `prlimit` and Docker cgroup limits
  and no access to `/data`.
- A publish token that a person creates works for every design system in its
  workspace.
- The worker also has a token that claims queued runs, reads every design
  system's YAML for the health check, and gets repository access for "Update
  from repo".
- Builds can reach the server's network, including addresses only that machine
  can reach. This includes the dev servers of other workspaces.
