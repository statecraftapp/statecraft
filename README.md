<p align="center">
  <a href="https://statecraftapp.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/wordmark-dark.svg">
      <img alt="Statecraft" src=".github/assets/wordmark.svg" width="220">
    </picture>
  </a>
</p>

<h3 align="center">Design with the components you ship.</h3>

<p align="center">
  An open-source design tool that draws every screen with your team's real React or Vue components.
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
  <img alt="macOS and Linux" src="https://img.shields.io/badge/runs%20on-macOS%20%7C%20Linux%20%7C%20Docker-555.svg">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/canvas-dark.png">
    <img alt="A payment journey on the Statecraft canvas: six screens built with the app's own components, joined by arrows" src=".github/assets/canvas.png" width="100%">
  </picture>
</p>

Statecraft is a design tool for product teams. You design screens and flows on
a canvas with the components your engineers already ship, so every design
matches production and stays connected to your code.

Statecraft runs on your computer or on a server you run for your team. There is
no hosted service and no account to create.

## Features

- **Your real components.** Drag in your own Button or DataTable, with the
  props your engineers use. Colours, type and spacing come from your design
  system.
- **Import from your code.** An agent reads your app and rebuilds a user
  journey on the canvas, so you start from what is already shipped.
- **Bring your own coding agent.** Claude Code, Codex, Cursor or Claude Desktop
  does the agent work, using its own sign-in. You need no extra API key.
- **Files on disk.** Every state is a `.jsx` or `.vue` file in a folder on your
  computer. Edit it in any editor and the canvas updates.
- **Clickable prototypes.** Join screens together and click through the flow.
- **Hand off code.** An agent writes the design into your repository or a pull
  request, and checks it with your own typecheck and lint.
- **Team server.** Run one Docker server to share projects, edit together
  live and preview every pull request.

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

You need a server with Docker and a domain you control.

1. Point 6 DNS names at the server: `editor`, `canvas`, `play`, `api`, `site`
   and `relay`. A wildcard record such as `*.example.com` covers all 6.
2. Copy the settings file with `cp .env.example .env`.
3. Set `STATECRAFT_DOMAIN` in `.env`.
4. Run `docker compose up -d`.
5. Open `https://editor.<your domain>` and create an account.

Set `SIGN_UP_EMAILS` in `.env` before you share the address. Without it,
anyone who can reach the server can sign up. To connect the command line, run
`statecraft login --server https://editor.<your domain>`.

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
