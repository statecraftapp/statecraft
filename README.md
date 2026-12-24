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
  <img alt="React 18 & 19 and Vue 3" src="https://img.shields.io/badge/works%20with-React%2018%20%26%2019%20%7C%20Vue%203-4f46e5.svg">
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
infinite canvas mounted directly against the React (18 or 19) or Vue 3
components your engineers already ship.

Statecraft runs locally on your computer or on a self-hosted server you run for
your team. There is no hosted service. On your own computer, you do not need an
account or an API key.

Statecraft's own code is under the MIT licence. Projects are stored in SQLite
(Node's built-in `node:sqlite`) and in plain files, on your own machine or
server. Statecraft sends no telemetry. It does use the network for the packages,
repositories and AI providers you use, and some design systems load packages
from `esm.sh`.

## How Statecraft compares

- **Storybook** (including **play functions**) shows and tests one component or
  story at a time. Statecraft puts whole screens built from your components side
  by side on a canvas and links them into branching flows you can click through,
  including validation guards and recovery screens.
- **Figma** draws pictures of components. Statecraft renders your real
  components with their real props, so every screen is one your engineers can
  build. You can also hand the screens off as code.
- **Visual code editors** such as **Onlook** and **Tempo** edit your app's code.
  Statecraft keeps each screen in its own file and links the screens into a
  flow, including edge cases and failure branches. Your app's code changes when
  you hand the work off.
- **Visual builders** such as **Plasmic**, **Subframe** and **UXPin Merge** also
  work with React components. Statecraft builds the components in your
  repository with your own bundler, keeps every screen as a plain `.jsx` or
  `.vue` file, and runs on your computer or your server.
- **Coding agents** such as **Claude Code**, **Cursor**, and **Codex** can build
  screens, but you review them one route at a time in a browser. Statecraft
  connects to your agent over MCP, shows its work as a map of the whole journey,
  and lets you edit it visually or in code.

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
  repository or open a pull request. Statecraft checks the change with the
  `install.verifyCommand` you set. You can also export a structured spec to
  Linear, GitHub Issues, Notion or Markdown.
- **Team server.** Run one Docker server to share projects, pin comments to
  exact components, and post previews of the flows a pull request affects.

## How it works on disk

Statecraft mirrors every project to a plain folder in `~/Statecraft`:

```text
~/Statecraft/acme/transfer-flow/
  project.json
  transitions.json
  states/
    _order.json
    enter-amount.jsx
    confirm-transfer.jsx
    transfer-sent.jsx
    insufficient-funds.jsx
```

Each state in a React project is a single JSX expression in `states/<slug>.jsx`
(or a single `<template>` block in `states/<slug>.vue` for Vue 3). Components
declared under `scope:` in `statecraft.yaml` are available directly by name,
with no imports, module boilerplate or custom AST:

```jsx
<Card>
  <Stack gap={4}>
    <Heading size="md">Confirm transfer</Heading>
    <Text>Send £1,250.00 to Northwind Supplies?</Text>
    <Row gap={2}>
      <Button data-transition="t-send" variant="primary">Send transfer</Button>
      <Button data-transition="t-edit" variant="secondary">Change amount</Button>
    </Row>
  </Stack>
</Card>
```

`transitions.json` links states into happy paths, validation guards and failure
branches. `data-transition` names the element that triggers a link:

```json
[
  { "id": "t-send", "fromStateId": "s-confirm", "toStateId": "s-sent", "label": "send" },
  { "id": "t-low-balance", "fromStateId": "s-confirm", "toStateId": "s-insufficient", "label": "insufficient funds" }
]
```

- **App context and providers:** set `build.frame` in `statecraft.yaml` (for
  example `frame: ./src/StatecraftFrame.tsx`) to wrap every frame in your app's
  theme, router, query client or mock providers.
- **Sandboxed frames:** every frame mounts on an isolated `canvas` origin, and
  the state validator checks tags against `scope:` while rejecting globals such
  as `fetch`, `window` and `localStorage` so states stay pure views.

## Delete and restore

Deleting a project or frame moves it to **Trash**. You can delete it in the app, or
delete its folder or file in your sync folder. In a team, it moves to Trash for
everyone.

- **Restore** brings back the same project or frame, with the same files.
- **Undo** brings back everything from 1 delete.
- **Delete for good** removes it from the app and from every computer that syncs. A
  computer that is off removes its files when it next connects. If you delete only
  a frame for good, the project's saved versions still contain it.

If a frame's code changes in the app and in its file, Statecraft keeps the newer
change. The other one is in **Frame history**. If a frame's name or size, a
transition or a sticky note changes in both, Statecraft keeps the app's version. The
file's version is in `_status.md` in the project's folder.

Statecraft never removes:

- a file with changes that the server does not have
- a file that is not part of the project
- a folder it does not recognise, which you can import as a new project

Deleting a workspace is permanent. Its folders stay on your computers.

If your whole sync folder is missing, syncing pauses and nothing is deleted.

## Get started

| Run it with | For | Guide |
| --- | --- | --- |
| The desktop app | a Mac with Apple silicon | [Install the desktop app](https://statecraftapp.com/docs/desktop-app) |
| The command line | macOS or Linux (or Windows via WSL2), with the editor in your browser | [Run Statecraft from the command line](https://statecraftapp.com/docs/command-line) |
| Docker | a team that shares projects | [Set up a server for your team](https://statecraftapp.com/docs/team-server) |

> **Windows:** Native Windows binaries are not yet shipped. Run the Linux CLI
> inside **WSL2** (with `editor.localhost:6310` forwarded automatically to the
> Windows browser) or deploy the Docker image.

### Desktop app

Download `Statecraft-macos-arm64.dmg` from the
[latest release](https://github.com/statecraftapp/statecraft/releases/latest),
drag `Statecraft.app` to `Applications` and open it.

### Command line

1. Download the prebuilt `statecraft` archive for your platform
   (`statecraft-darwin-arm64.tar.gz`, `statecraft-darwin-x64.tar.gz`,
   `statecraft-linux-x86_64.tar.gz` or `statecraft-linux-arm64.tar.gz`) from the
   [latest release](https://github.com/statecraftapp/statecraft/releases/latest),
   unpack it into an install directory (keeping `statecraft` and its `local/`
   folder together), and add that directory to `PATH` or symlink `statecraft`
   onto `PATH`:

   ```sh
   mkdir -p ~/.local/statecraft ~/.local/bin
   tar -xzf statecraft-*.tar.gz -C ~/.local/statecraft
   ln -sf ~/.local/statecraft/statecraft ~/.local/bin/statecraft
   ```

1. Start Statecraft locally from any folder (needs Node.js 22.13+, 24 or 26):

   ```sh
   statecraft local start
   ```

   The editor opens at <http://editor.localhost:6310>. Your projects sync to
   `~/Statecraft`, and local data is kept in `~/.statecraft/local/`.

To build from source instead, see [`CONTRIBUTING.md`](./CONTRIBUTING.md).

### Team server

Run a shared server on **Railway**, **Render**, **Fly.io**, or any Linux host
with **Docker Compose** using `ghcr.io/statecraftapp/statecraft:3`. The first
person to sign up becomes the server admin; after that, sign-up requires an
invite, a join link, or an email address that matches `SIGN_UP_EMAILS`.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/statecraft)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/statecraftapp/statecraft)

With Docker Compose on your own domain (`editor.<domain>` and
`canvas.<domain>` pointed at the host):

```sh
git clone https://github.com/statecraftapp/statecraft && cd statecraft
cp .env.example .env   # set STATECRAFT_DOMAIN
docker compose up -d
```

See [`deploy/README.md`](./deploy/README.md) and
[`.env.example`](./.env.example) for Fly.io, reverse-proxy setups, private
GitHub Enterprise and GitLab servers, usage limits, health checks, backups and
upgrades.

## Move from version 1

Statecraft does not read the version 1 database. Your version 1 projects are
still saved as files in your sync folder, which is `~/Statecraft` unless you
changed it. You can import each one as a new project.

1. Import your design systems.
2. Go to **Projects**, select **Import**, then **Project folder**.
3. Select **Import** beside a project, then choose its design system.

On a team server, do this in the Mac app. You can also use the command line:

```sh
statecraft project import ~/Statecraft/acme/checkout --workspace acme --design-system acme-ui
```

Import brings a project's name, goal, description, frames, transitions, sticky
notes and comments. It does not change the old folder. The new project gets its
own folder.

Saved versions, images, frame positions, accounts and members do not come
across. They are still in the version 1 database, which Statecraft does not
change. To open it, stop Statecraft and run
[version 1.1.2](https://github.com/statecraftapp/statecraft/releases/tag/v1.1.2).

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
statecraft login https://editor.statecraft.example.com && statecraft mcp install
```

The server needs no Anthropic API key for these imports. In the macOS desktop
app, editor chat, handoffs, component edits, Trace and Figma imports also run
through Claude Code or Codex on your computer, without an Anthropic API key.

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
frames use your own React (18 or 19) or Vue 3. Name the bundler in `statecraft.yaml`:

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
`nuxt`, `astro`, `rollup`, `tsup` or `tsdown`. To keep builds repeatable across
local machines, CI and team servers, Statecraft reads these settings explicitly
rather than guessing from lockfiles, `.nvmrc` or `engines` (your coding agent or
`statecraft design-system import` can generate `statecraft.yaml` for you):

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
server running. A class typed in a frame is styled without a new build. A
component edit shows in the frame without a page reload, except in Next.js
frames, which reload.

Run `statecraft mcp install`, then ask your coding agent to call
`design_system_guide`. It lists every `statecraft.yaml` field.

## Contributing

Bug reports and pull requests are welcome.
[`ARCHITECTURE.md`](./ARCHITECTURE.md) maps the runtime processes and source
layout, [`CONTRIBUTING.md`](./CONTRIBUTING.md) explains how to run Statecraft
from source and send a change, and [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)
sets community standards. To report a security problem, follow
[`SECURITY.md`](./SECURITY.md).

## Licence

Statecraft is released under the [MIT licence](https://github.com/statecraftapp/statecraft/blob/main/LICENSE).
[`TRADEMARK.md`](https://github.com/statecraftapp/statecraft/blob/main/TRADEMARK.md) covers use of the Statecraft name and logo.
[`THIRD_PARTY_NOTICES.md`](https://github.com/statecraftapp/statecraft/blob/main/THIRD_PARTY_NOTICES.md) lists third-party software
that Statecraft includes or downloads.
