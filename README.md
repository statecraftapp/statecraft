<p align="center">
  <a href="https://statecraftapp.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/wordmark-dark.svg">
      <img alt="Statecraft" src=".github/assets/wordmark.svg" width="220">
    </picture>
  </a>
</p>

<h3 align="center">Prototype real flows with the components you ship.</h3>

<p align="center">
  An open-source, local-first design tool that maps user journeys from your codebase onto an infinite canvas, rendered live with your team's real React or Vue components, synced to files on disk, and wired to your own coding agent.
</p>

<p align="center">
  <a href="https://statecraftapp.com"><b>Website</b></a> ·
  <a href="https://statecraftapp.com/docs"><b>Docs</b></a> ·
  <a href="https://github.com/statecraftapp/statecraft/releases/latest"><b>Download</b></a> ·
  <a href="https://github.com/statecraftapp/statecraft/issues"><b>Issues</b></a>
</p>

<p align="center">
  <a href="https://github.com/statecraftapp/statecraft/blob/main/LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-blue.svg"></a>
  <img alt="React and Vue 3" src="https://img.shields.io/badge/works%20with-React%20%7C%20Vue%203-4f46e5.svg">
  <img alt="Claude Code, Cursor, and Codex via MCP" src="https://img.shields.io/badge/MCP-Claude%20Code%20%7C%20Cursor%20%7C%20Codex-d97757.svg">
  <img alt="macOS, Linux, and Docker" src="https://img.shields.io/badge/runs%20on-macOS%20%7C%20Linux%20%7C%20Docker-555.svg">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/canvas-dark.png">
    <img alt="Statecraft canvas showing a four-state branching user flow built from real React components, with transitions into confirmation and error-recovery screens" src=".github/assets/canvas.png" width="100%">
  </picture>
</p>

Statecraft is an open-source design tool for product teams. Prototype
multi-screen flows, including validation guards and failure branches, on an
infinite canvas mounted directly against the React or Vue components your
engineers already ship.

Statecraft runs locally on your computer or on a self-hosted server you run for
your team. There is no hosted service, no account to create, and no extra API
key required on your own machine.

Statecraft stores projects in the open-source
[Convex backend](https://github.com/get-convex/convex-backend), running on your
own machine or server. The first time you start Statecraft, it downloads a
pinned release of the backend from GitHub and checks its SHA-256 hash before
running it. Statecraft turns off the backend's usage reporting, so it sends
nothing to Convex.

## How Statecraft compares

- **Storybook** shows each component on its own, one state at a time.
  Statecraft puts whole screens built from those components on a canvas and
  links them into flows you can click through, including error and recovery
  branches.
- **Figma** draws pictures of components. Statecraft renders your real
  components with their real props, so every screen is one your engineers can
  build. You can also hand the screens off as code.
- **Coding agents** such as Claude Code can build screens, but you review them
  one at a time in a browser. Statecraft shows the agent's work as a map of the
  whole journey, and lets you edit it visually.

## Features

- **Start from flows you've already shipped.** Point your coding agent at a
  local repository to rebuild real user journeys, edge cases, and failure
  branches on the canvas.
- **Edit visually or in code.** Drag live components from your library, adjust
  typed props in the inspector, or edit concise React JSX or Vue template markup
  beside any frame, all backed by the same source of truth.
- **Bring your own coding agent.** Connect Claude Code, Cursor, Codex, or Claude
  Desktop over `statecraft mcp` to import flows, explore side-by-side layout
  alternatives, and hand off changes using your existing sign-in.
- **Files on disk.** Every state is a `.jsx` or `.vue` file in a folder on your
  computer. Edit it in any IDE and the canvas updates immediately.
- **Interactive Play mode.** Wire transitions between components and click
  through happy paths, confirmation steps, and error states end to end.
- **Hand off working code.** Apply production code straight to a local
  repository or open a pull request, verified against your own typecheck and
  lint, or export a structured spec to Linear, GitHub Issues, Notion, or
  Markdown.
- **Team server.** Run one Docker server to share projects, pin comments to
  exact components, and post affected flow previews on every pull request.

## Get started

| Run it with | For | Guide |
| --- | --- | --- |
| The desktop app | a Mac with Apple silicon | [Install the desktop app](https://statecraftapp.com/docs/desktop-app) |
| The command line | macOS or Linux, with the editor in your browser | [Run Statecraft from the command line](https://statecraftapp.com/docs/command-line) |
| Docker | a team that shares projects | [Set up a server for your team](https://statecraftapp.com/docs/team-server) |

### Desktop app

Download `Statecraft-macos-arm64.dmg` from the
[latest release](https://github.com/statecraftapp/statecraft/releases/latest),
drag `Statecraft.app` to `Applications` and open it.

### Command line

You need Node.js 22, 24 or 26, Rust and `unzip`. From the repository root:

```sh
npm ci
npm run build:local
(cd daemon && cargo build --release -p statecraft)
```

Put `daemon/target/release/statecraft` on your `PATH`, then run:

```sh
statecraft local start
```

The editor opens at <http://editor.localhost:6310>. Your projects are copied to
`~/Statecraft`, and your data is kept in `~/.statecraft/local/`.

Prebuilt binaries for macOS and Linux are on the
[release page](https://github.com/statecraftapp/statecraft/releases/latest).
They can join a team server or publish a design system from CI.

### Team server

Run a shared server on **Railway**, **Fly.io**, **Render**, or any Linux host
with **Docker Compose**. The first person to sign up becomes the server admin.
After that, people need an email invite or a join link to create an account.
To let your whole company sign up without one, set `SIGN_UP_EMAILS` (for
example `@yourcompany.com`). To connect the command line, run
`statecraft login --server <editor URL>`.

[`.env.example`](https://github.com/statecraftapp/statecraft/blob/main/.env.example)
lists every setting, including email, sign-in with GitHub or Google, and the
GitHub App.

A team server can import from git servers inside your network, over https or
http and on any port. Settings for your own git servers:

- `GITLAB_URL`: the GitLab that GitLab sign-in uses, if it is not gitlab.com.
- `GITHUB_URL` and `GITHUB_API_URL`: your GitHub Enterprise Server.
- `STATECRAFT_BLOCK_PRIVATE_HOSTS=true`: stop imports from reaching private
  addresses.

A team server limits what each person can use. Settings for the limits:

- `STATECRAFT_IMAGE_UPLOADS_PER_HOUR` and `STATECRAFT_IMAGE_UPLOADS_PER_DAY`:
  images each person can add to the canvas. The defaults are 60 and 300.
- `STATECRAFT_COMMENT_NOTIFICATIONS_PER_HOUR` and
  `STATECRAFT_COMMENT_NOTIFICATIONS_PER_DAY`: comments that send
  notifications. The defaults are 60 and 300.
- `STATECRAFT_BUNDLE_JS_MAX_MB`, `STATECRAFT_BUNDLE_CSS_MAX_MB` and
  `STATECRAFT_BUNDLE_TOTAL_MAX_MB`: the largest design system bundle. The
  defaults are 30, 16 and 40.

The desktop app on its own has none of these limits.

On a team server, a GitHub App installation serves everyone on the server, not
only the person who installed it. Each token it gives is limited to one
repository.

#### Railway (one click, no custom domain)

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/statecraft)

Provisions the `statecraft` server (with a persistent `/data` volume) and the
isolated `canvas` origin on two `*.up.railway.app` HTTPS domains. For manual or
custom-domain setups, see
[`deploy/railway/README.md`](https://github.com/statecraftapp/statecraft/blob/main/deploy/railway/README.md).

#### Render (one click + custom domain)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/statecraftapp/statecraft)

[`render.yaml`](https://github.com/statecraftapp/statecraft/blob/main/render.yaml)
provisions the prebuilt container and a persistent `/data` disk; enter
`STATECRAFT_DOMAIN` during setup, then attach `editor.<your domain>` and
`canvas.<your domain>` under **Settings -> Custom Domains** in Render.

#### Fly.io (no custom domain)

[`fly.toml`](https://github.com/statecraftapp/statecraft/blob/main/fly.toml)
runs one Machine with a persistent `/data` volume and exposes the editor on
`https://<app>.fly.dev` and the sandboxed canvas on
`https://<app>.fly.dev:8443`. Port `8443` needs a dedicated IPv4 address on
Fly. Some company networks block port `8443`, so people on them cannot see the
canvas. Add a custom domain if that happens.

```sh
fly launch --from https://github.com/statecraftapp/statecraft --ha=false
fly ips allocate-v4 --yes
# Optional: let anyone at your company sign up without an invite
fly secrets set SIGN_UP_EMAILS=@yourcompany.com
```

#### Docker Compose (your own server and domain)

1. Point 2 DNS names at the server: `editor` and `canvas` (for example
   `editor.statecraft.yourcompany.com` and `canvas.statecraft.yourcompany.com`).
   No wildcard DNS record is needed.
2. Download the repository with
   `git clone https://github.com/statecraftapp/statecraft && cd statecraft`.
3. Copy the settings file with `cp .env.example .env`.
4. Set `STATECRAFT_DOMAIN` in `.env`.
5. Run `docker compose up -d`.
6. Run `docker compose logs statecraft` and look for lines that start with
   `Setup check:`. Each one names a setting to fix.
7. Open `https://editor.<your domain>` and create an account. The first
   account is the server admin.

If something else already handles HTTPS on your server, remove the `caddy`
service from `docker-compose.yml`. Then send both names to port `8080` of the
`statecraft` container. The container must be able to open its own editor
address, because sign-in depends on it.

#### Check a running server

- The first account on the server opens **Server setup** (`/server`) after it
  signs in. Server admins also find it in the workspace menu. It shows which settings are set up, with the
  URLs to paste into GitHub, Google, GitLab and Figma. Add more admins with
  `ADMIN_EMAILS`.
- The server logs a `Setup check:` line for each problem it finds when it
  starts. Examples are a missing setting, an email server it cannot reach, or
  an address that does not point at it.
- `/healthz` answers `ok` while the server accepts requests. Platforms use it
  to restart a stuck server.
- `/healthz?deep=1` also checks the database, the worker that runs imports, and
  the folder relay. It answers `503` and names the part that is down.

#### Back up and upgrade

Everything is in the `/data` volume: the database, uploaded files and
`secrets.json`. Back them up together. Without `secrets.json`, the server
cannot read the tokens it has stored.

To back up with Docker Compose:

```sh
docker compose stop statecraft
docker compose cp statecraft:/data ./statecraft-backup-$(date +%F)
docker compose start statecraft
```

On Railway, Render and Fly, use the platform's volume snapshots.

The deploy files use the `ghcr.io/statecraftapp/statecraft:1` image, which
moves to each 1.x release. To upgrade, back up, then pull the new image and
restart (`docker compose pull && docker compose up -d`). The server updates
its database on start. Read the
[release notes](https://github.com/statecraftapp/statecraft/releases) before
moving to a new release: **1.1.0** requires repositories to declare their
package manager in `statecraft.yaml` (`install.packageManager`) or
`package.json` (`packageManager`) instead of guessing from lockfiles, reads Node
versions only from `node:` in `statecraft.yaml` (never `.nvmrc` or `engines`),
and removes the `node-version` and `package-manager` inputs from the `publish`
and `pr-review` GitHub Actions. To stay on one release, use its full tag, such
as `ghcr.io/statecraftapp/statecraft:1.0.4`.

## Connect your coding agent

Run this once to add Statecraft's tools to every coding agent on your computer:

```sh
statecraft mcp install
```

When Statecraft runs on your computer, it uses your coding agent to import
design systems and journeys, write component edits back to your code, hand off
designs, and power the AI chat.

On a team server, people import design systems and journeys with their own
coding agent too. Each person runs this once, with the server's editor address:

```sh
statecraft login --server https://editor.statecraft.example.com && statecraft mcp install
```

The server needs no Anthropic API key for these imports. When connected through
the macOS desktop app (or `statecraft pr-review` in a local checkout), the other
AI features — editor chat, handoffs, component edits, Trace and Figma imports —
also run through local Claude Code or Codex without an Anthropic API key.

Features that run on the server without a local coding agent need an Anthropic
API key: pull request previews in CI, repository imports started with **Import
on this server instead**, and AI features started in a web browser (such as
chat, handoffs, Trace and Figma import). See
[When you need an Anthropic API key](https://statecraftapp.com/docs/anthropic-api-key).

Agents run the code of the repositories they import, on the machine that runs
Statecraft. Read [`SECURITY.md`](https://github.com/statecraftapp/statecraft/blob/main/SECURITY.md) before you import a repository
you do not trust.

## Build a design system with your own bundler

Statecraft can build your components with the bundler your app already uses.
Your config, plugins, aliases and CSS tools run as they do in the app, and
frames use your own React or Vue. Name the bundler in `statecraft.yaml`:

```yaml
build:
  framework: react
  bundler: vite
  entry: ./src/components/index.ts
  styles:
    - ./src/index.css
  classScanner: tailwind4
install:
  packageManager: pnpm@9.15.0
  verifyCommand: pnpm run typecheck
node:
  version: "22.12.0"
```

`build.bundler` takes `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`,
`nuxt`, `astro`, `rollup`, `tsup` or `tsdown`. Statecraft does not work out
the bundler, package manager or Node version from lockfiles, `.nvmrc` or
`engines`:

- **Package manager:** set `install.packageManager` (`npm`, `pnpm`, `yarn` or
  `bun`, with an optional `@version` such as `pnpm@9.15.0`) or
  `install.installCommand` in `statecraft.yaml`, or set `packageManager` in
  `package.json`.
- **Node version:** optional `node:` block with `version` in quotes (and
  optional `manager: fnm`, `nvm` or `volta`). Without `node:`, builds use the
  `node` on `PATH`.
- **Handoff verification:** optional `install.verifyCommand` declares the
  typecheck or build command that coding-agent handoffs run to check changes.

Without `build.bundler`, Statecraft uses its own built-in bundler.

On a computer with the repository, Statecraft also keeps your bundler's dev
server running. A class typed in a frame is styled within 10 to 330 ms,
depending on the bundler. A component edit shows in the frame without a page
reload. Next.js frames still
reload on a component edit.

Run `statecraft mcp`, then ask your coding agent to call
`design_system_guide`. It lists every `statecraft.yaml` field.

## Contributing

Bug reports and pull requests are welcome.
[`CONTRIBUTING.md`](https://github.com/statecraftapp/statecraft/blob/main/CONTRIBUTING.md) explains how to run Statecraft from
source and send a change. To report a security problem, follow
[`SECURITY.md`](https://github.com/statecraftapp/statecraft/blob/main/SECURITY.md).

## Licence

Statecraft is released under the [MIT licence](https://github.com/statecraftapp/statecraft/blob/main/LICENSE).
[`TRADEMARK.md`](https://github.com/statecraftapp/statecraft/blob/main/TRADEMARK.md) covers use of the Statecraft name and logo.
[`THIRD_PARTY_NOTICES.md`](https://github.com/statecraftapp/statecraft/blob/main/THIRD_PARTY_NOTICES.md) lists third-party software
that Statecraft includes or downloads.
