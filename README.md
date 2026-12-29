<p align="center">
  <a href="https://statecraftapp.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/wordmark-dark.svg">
      <img alt="Statecraft" src=".github/assets/wordmark.svg" width="220">
    </picture>
  </a>
</p>

<h3 align="center">Design and review real user flows with the components you ship.</h3>

<p align="center">
  An open-source, local-first canvas that renders your team's real React (18 or 19) or Vue 3 components as clickable, multi-screen flows — synced to plain <code>.jsx</code> / <code>.vue</code> files on disk.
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
  <img alt="Claude Code, Cursor, Codex, and Claude Desktop via MCP" src="https://img.shields.io/badge/MCP-Claude%20Code%20%7C%20Cursor%20%7C%20Codex-d97757.svg">
  <img alt="macOS, Linux, Windows, and Docker" src="https://img.shields.io/badge/runs%20on-macOS%20%7C%20Linux%20%7C%20Windows%20%7C%20Docker-555.svg">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/canvas-dark.png">
    <img alt="Statecraft canvas showing a four-state branching user flow built from real React components, with transitions into confirmation and error-recovery screens" src=".github/assets/canvas.png" width="100%">
  </picture>
</p>

- **For engineers:** Use your coding agent (Claude Code, Cursor, Codex) over MCP
  to prototype, explore alternatives, and inspect entire multi-step flows at
  once — instead of clicking through routes and edge cases one screen at a time
  in a browser — then hand off straight to a PR. Run it locally or self-host it
  for your team in a single Docker container.
- **For designers:** Drag real components, adjust props, and tweak layouts
  visually like you do in Figma, with every change backed by real code and your
  team's own bundler.
- **For PMs:** See the whole user journey — happy paths, validation guards, and
  error states — on one canvas, review pull requests as visual flow previews
  instead of code diffs, and export structured specs to Linear, GitHub Issues,
  Notion, or Markdown.
- **For the whole team:** Click through branching flows in Play mode,
  collaborate in real time over Yjs sync, and pin comments to exact components —
  with no account or API key required locally.

MIT-licensed, zero telemetry, and stored in embedded SQLite (`node:sqlite`) and
plain files on disk — run locally or self-hosted. The editor, built-in peers,
fonts, and repo-backed design systems run completely offline with zero public
CDN requests (`npm run check-no-cdn`); `esm.sh` is only used if you explicitly
opt into an npm-only design system (`source.npm` / `peers:` /
`additionalModules:` / custom `vueVersion:`). Everything works without AI — or connect your local
coding agent over MCP, or point a team server at Anthropic, OpenAI, OpenRouter,
or local Ollama.

## Get started

| Run it with | For | Guide |
| --- | --- | --- |
| The desktop app | macOS (Apple silicon or Intel), Linux (`.deb` / `.AppImage`), and Windows (`.exe`) | [Install the desktop app](https://statecraftapp.com/docs/desktop-app) |
| The command line | macOS, Linux, or Windows, with the editor in your browser | [Run Statecraft from the command line](https://statecraftapp.com/docs/command-line) |
| Docker | a team that shares projects | [Set up a server for your team](https://statecraftapp.com/docs/team-server) |

### Desktop app (macOS, Linux, Windows)

On **macOS** with Homebrew:

```sh
brew install --cask statecraftapp/tap/statecraft
```

Or download the installer for your platform from the
[latest release](https://github.com/statecraftapp/statecraft/releases/latest):

- **macOS (Apple silicon):** `Statecraft-macos-arm64.dmg` — drag `Statecraft.app` to `Applications` and open it.
- **macOS (Intel):** `Statecraft-macos-x64.dmg` — drag `Statecraft.app` to `Applications` and open it.
- **Linux (`x86_64`):** `Statecraft-linux-x86_64.deb` (Debian/Ubuntu) or `Statecraft-linux-x86_64.AppImage` (portable).
- **Windows (`x86_64`):** `Statecraft-windows-x86_64-setup.exe` *(unsigned installer — if Windows SmartScreen prompts, click **More info → Run anyway**; verify integrity against `SHA256SUMS.txt`).*

### Command line (macOS, Linux, Windows)

On **macOS or Linux** with Homebrew:

```sh
brew install statecraftapp/tap/statecraft
```

Or download the prebuilt `statecraft` archive for your platform
(`statecraft-darwin-arm64.tar.gz`, `statecraft-darwin-x64.tar.gz`,
`statecraft-linux-x86_64.tar.gz`, `statecraft-linux-arm64.tar.gz`, or
`statecraft-windows-x86_64.zip`) from the
[latest release](https://github.com/statecraftapp/statecraft/releases/latest),
unpack it into an install directory (keeping `statecraft` and its `local/`
folder together), and put `statecraft` on your `PATH`:

   ```sh
   mkdir -p ~/.local/statecraft ~/.local/bin
   tar -xzf statecraft-*.tar.gz -C ~/.local/statecraft
   ln -sf ~/.local/statecraft/statecraft ~/.local/bin/statecraft
   ```

2. Start Statecraft locally from any folder (requires Node.js 22.13+, 24, or 26):

   ```sh
   statecraft local start
   ```

   The editor opens at <http://editor.localhost:6310>. Projects sync to
   `~/Statecraft`, and local data is stored in `~/.statecraft/local/`.

To build from source instead, see [`CONTRIBUTING.md`](./CONTRIBUTING.md).

### Team server (Docker, Railway, Render, Fly.io)

Run a shared server with one image, one volume, and one port using
`ghcr.io/statecraftapp/statecraft:3`. The first person to sign up becomes the
server admin; after that, sign-up requires an invite, a join link, or an email
address matching `SIGN_UP_EMAILS`.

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
[`.env.example`](./.env.example) for Fly.io, reverse-proxy setups, decoupled
build runners (`deploy/docker-compose.runner.yml`), per-build resource caps,
private GitHub Enterprise / GitLab servers, backups, and upgrades.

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
with no imports or module boilerplate:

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

`transitions.json` links states into happy paths, validation guards, and failure
branches. `data-transition` names the element that triggers a link:

```json
[
  { "id": "t-send", "fromStateId": "s-confirm", "toStateId": "s-sent", "label": "send" },
  { "id": "t-edit", "fromStateId": "s-confirm", "toStateId": "s-amount", "label": "edit amount" },
  { "id": "t-low-balance", "fromStateId": "s-confirm", "toStateId": "s-insufficient", "label": "insufficient funds" }
]
```

- **App context and providers:** set `build.frame` in `statecraft.yaml` (for
  example `frame: ./src/StatecraftFrame.tsx`) to wrap every frame in your app's
  theme, router, query client, or mock providers. Statecraft dogfoods this for
  its own UI library in [`statecraft.yaml`](./statecraft.yaml).
- **Sandboxed frames:** every frame mounts on a separate `canvas` origin with no
  auth session, communicating with the editor strictly over `MessageChannel`.
  The state validator checks tags against `scope:` and rejects globals such as
  `fetch`, `window`, and `localStorage` so states stay pure views.

## Connect your coding agent & LLM options

Statecraft separates **interactive local work via MCP** from **server-side /
headless agent runs**, so you can use whichever setup fits your team — or no AI
at all.

### Local MCP (no API key needed)

Run this once to register Statecraft's stdio MCP server (`statecraft mcp`) with
your local coding agents (**Claude Code**, **Cursor**, **Codex**, and **Claude
Desktop**, or any MCP client):

```sh
statecraft mcp install
```

Against a team server, sign in once with the server's editor address first:

```sh
statecraft login https://editor.statecraft.example.com && statecraft mcp install
```

Over MCP, your coding agent can read and edit projects, import design systems
and journeys from your local repository, explore side-by-side layout
alternatives, and hand off changes back to code using your existing sign-in.

In local mode and the desktop app, in-app AI features (editor chat,
handoffs, component edits, Trace, Figma import, and `statecraft pr-review`) can
also invoke **Claude Code** or **Codex** directly on your machine with no API
key.

### LLM providers (Anthropic, OpenAI, Google Gemini, OpenRouter, Ollama, Custom)

In-browser editor chat and server-side worker runs (CI pull request previews,
server-side repository imports, handoffs, Trace, Figma import, and component
edits) all share Statecraft's multi-provider LLM registry
([`.env.example`](./.env.example)).

| Provider | Env var | Default model | API key required |
| --- | --- | --- | --- |
| **Anthropic** (default) | `ANTHROPIC_API_KEY` | Latest active Claude Opus (`claude-opus-5-5` fallback) | Yes |
| **OpenAI** | `OPENAI_API_KEY` | `gpt-4.1` | Yes |
| **Google Gemini** | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | `gemini-2.5-pro` | Yes |
| **OpenRouter** | `OPENROUTER_API_KEY` | `anthropic/claude-sonnet-4` | Yes |
| **Ollama** (local / self-hosted) | `OLLAMA_BASE_URL` | `qwen2.5-coder:32b` | No |
| **Custom** (OpenAI-compatible) | `LLM_BASE_URL` + `LLM_MODEL` | *(required)* | Optional |

Set `LLM_PROVIDER` (`anthropic`, `openai`, `gemini`, `openrouter`, `ollama`, or
`custom`), `LLM_MODEL`, and `LLM_BASE_URL` in `.env`, or let Statecraft
auto-select from the provider key you supply. Users can also configure their own
personal provider and API key in **Account → Integrations**, which takes
precedence over the server's shared provider for both editor chat and background
runs.

> **Security note:** Agents execute the build and verification commands of the
> repositories they import on the machine running the worker. Read
> [`SECURITY.md`](./SECURITY.md) before importing a repository you do not trust.

## Build a design system with your own bundler

Statecraft can build your components with the bundler your app already uses.
Your config, plugins, aliases, and CSS tools run as they do in the app, and
frames use your own React (18 or 19) or Vue 3. Declare the bundler in
`statecraft.yaml`:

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

`build.bundler` accepts `vite`, `webpack`, `rspack`, `rsbuild`, `nextjs`,
`nuxt`, `astro`, `rollup`, `tsup`, or `tsdown`. Without `build.bundler`,
Statecraft uses its own built-in bundler.

To keep builds repeatable across local machines, CI, and team servers,
Statecraft reads these settings explicitly rather than guessing from lockfiles
or `.nvmrc` (your coding agent or `statecraft design-system import start` can
generate `statecraft.yaml` for you):

- **Package manager:** `install.packageManager` (`npm`, `pnpm`, `yarn`, or
  `bun`, with optional `@version`), `install.installCommand`, or `packageManager`
  in `package.json`.
- **Node version:** optional `node:` block with `version` in quotes (and
  optional `manager: fnm`, `nvm`, or `volta`). Without `node:`, builds use the
  `node` on `PATH`.
- **Handoff verification:** optional `install.verifyCommand` sets the typecheck
  or build command that coding-agent handoffs run to verify changes.

On a machine with the repository, Statecraft keeps your bundler's dev server
running: typing a utility class styles immediately without a rebuild, and
component edits update in place without a page reload (falling back to a frame
reload for Next.js, webpack setups that cannot emit ESM hot updates, or peer
changes).

Run `statecraft mcp install`, then ask your coding agent to call
`design_system_guide` for the complete `statecraft.yaml` schema.

## How Statecraft compares

- **Storybook** (including **play functions**) shows and tests one component or
  story at a time. Statecraft puts whole screens built from your components side
  by side on a canvas and links them into branching flows you can click through,
  including validation guards and recovery screens.
- **Figma** draws pictures of components. Statecraft renders your real
  components with their real props, so every screen is one your engineers can
  build — and you can hand screens off as code.
- **Visual code editors** such as **Onlook** and **Tempo** edit your app's code
  directly. Statecraft keeps each screen in its own file and links screens into
  a flow, including edge cases and failure branches; your app's code changes
  when you hand the work off.
- **Visual builders** such as **Plasmic**, **Subframe**, and **UXPin Merge**
  also work with React components. Statecraft builds the components in your
  repository with your own bundler, keeps every screen as a plain `.jsx` or
  `.vue` file, and runs locally or on your own server.
- **Coding agents** such as **Claude Code**, **Cursor**, and **Codex** can build
  screens, but you review them one route at a time in a browser. Statecraft
  connects to your agent over MCP, shows its work as a map of the whole journey,
  and lets you edit it visually or in code.

## Security, architecture, and contributing

- [`SECURITY.md`](./SECURITY.md) documents the threat model for local mode and
  team servers (including cross-origin canvas isolation, per-workspace build
  UIDs, `prlimit` caps, and the decoupled build-runner container).
- [`ARCHITECTURE.md`](./ARCHITECTURE.md) maps the runtime processes, embedded
  SQLite + Yjs backend, and source layout.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) explains how to run from source
  (including a frontend/backend workflow that does not require Rust) and how to
  open a pull request.
- [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) sets community standards.

## Licence

Statecraft is released under the [MIT licence](./LICENSE).
[`TRADEMARK.md`](./TRADEMARK.md) covers use of the Statecraft name and logo.
[`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) lists third-party software
that Statecraft includes or downloads.

---

<details>
<summary><strong>File sync, delete/restore, and conflict rules</strong></summary>

Deleting a project or frame moves it to **Trash** (whether deleted in the app or
in your sync folder; on a team server, it moves to Trash for everyone).

- **Restore** brings back the same project or frame, with the same files.
- **Undo** brings back everything from one delete.
- **Delete for good** removes it from the app and from every synced computer
  (offline machines remove their files when they next connect). Deleting a
  single frame for good still preserves it in the project's saved versions.

If a frame's code changes in both the app and its file, Statecraft keeps the
newer change and saves the other in **Frame history**. If metadata (name, size,
transitions, or sticky notes) changes in both, Statecraft keeps the app's
version and writes the file's version to `_status.md`.

Statecraft never removes files with unsynced local changes, files that are not
part of the project, or unrecognised folders (which you can import as new
projects). If your whole sync folder is missing, syncing pauses and nothing is
deleted. Deleting a workspace is permanent, while leaving its folders on your
computers.

</details>

<a id="moving-from-version-1"></a><a id="move-from-version-1"></a>
<details>
<summary><strong>Moving from version 1</strong></summary>

Statecraft does not read the version 1 database. Your version 1 projects remain
as plain files in your sync folder (`~/Statecraft` by default) and can be
imported as new projects:

1. Import your design systems.
2. Go to **Projects**, select **Import**, then **Project folder**.
3. Select **Import** beside a project and choose its design system.

Or from the command line:

```sh
statecraft project import ~/Statecraft/acme/checkout --workspace acme --design-system acme-ui
```

Import preserves project metadata, frames, transitions, sticky notes, and
comments without modifying the old folder. Saved versions, images, frame
positions, accounts, and members remain untouched in the version 1 database; to
open it, stop Statecraft and run
[version 1.1.2](https://github.com/statecraftapp/statecraft/releases/tag/v1.1.2).

</details>
