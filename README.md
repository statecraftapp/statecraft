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
with **Docker Compose**. Optionally set `SIGN_UP_EMAILS` (for example
`@example.com`) before sharing the address; without it, anyone who can reach
the server can sign up. To connect the command line, run
`statecraft login --server <editor URL>`.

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
`https://<app>.fly.dev:8443` (port `8443` requires a dedicated IPv4 on Fly):

```sh
fly launch --from https://github.com/statecraftapp/statecraft --ha=false
fly ips allocate-v4 --yes
# Optional: restrict sign-ups to specific emails or @domains
fly secrets set SIGN_UP_EMAILS=@example.com
```

#### Docker Compose (your own server and domain)

1. Point 2 DNS names at the server: `editor` and `canvas` (for example
   `editor.statecraft.example.com` and `canvas.statecraft.example.com`). No
   wildcard DNS record is needed.
2. Copy the settings file with `cp .env.example .env`.
3. Set `STATECRAFT_DOMAIN` and `SIGN_UP_EMAILS` in `.env` (or set
   `STATECRAFT_EDITOR_URL` and `STATECRAFT_CANVAS_URL` if your host assigns its
   own URLs).
4. Run `docker compose up -d`.
5. Open `https://editor.<your domain>` and create an account.

## Connect your coding agent

Run this once to add Statecraft's tools to every coding agent on your computer:

```sh
statecraft mcp install
```

When Statecraft runs on your computer, it uses your coding agent to import
design systems and journeys, write component edits back to your code, hand off
designs, and power the AI chat.

A few features use an agent built into Statecraft instead, and need an
Anthropic API key. These include imports from GitHub, GitLab or Figma, pull
request previews, and every agent feature in a team server's editor. See
[When you need an Anthropic API key](https://statecraftapp.com/docs/anthropic-api-key).

Agents run the code of the repositories they import, on the machine that runs
Statecraft. Read [`SECURITY.md`](https://github.com/statecraftapp/statecraft/blob/main/SECURITY.md) before you import a repository
you do not trust.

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
