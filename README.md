# Statecraft

Statecraft is a design tool for stateful user interfaces. You make a project
out of states, such as an empty form, a loading screen and an error, and the
transitions between them. Each state is rendered live with the components of
your own design system, in React or Vue. You pick the framework when you create
a project.

Statecraft runs on your own computer, or on a server you run for your team.
There is no hosted service.

## Get started

You can run Statecraft in 3 ways:

- the desktop app, on a Mac
- the `statecraft` command line tool, with the editor in your browser
- a team server, with Docker

### Desktop app (macOS)

Download `Statecraft-macos-arm64.dmg` from the
[latest release](https://github.com/statecraftapp/statecraft/releases/latest),
open it, drag `Statecraft.app` to `Applications`, and open it. It starts
Statecraft when it opens and stops it when you quit.

To build the app from source instead, you need Node.js, Rust and the Tauri CLI
(`cargo install tauri-cli --version "^2"`). From the repo root:

```sh
npm ci
cd daemon/tray
npm ci
npm run build:local
```

The app is written to `daemon/target/release/bundle/`.

The first start downloads the Convex backend (about 60 MB) from GitHub. Later
starts use the downloaded copy.

### Command line

Prebuilt `statecraft` binaries for macOS and Linux are attached to the
[latest release](https://github.com/statecraftapp/statecraft/releases/latest)
(`statecraft-darwin-arm64.tar.gz`, `statecraft-darwin-x64.tar.gz`,
`statecraft-linux-x86_64.tar.gz`, `statecraft-linux-arm64.tar.gz`). A prebuilt
binary can connect to a team server or publish from CI on its own; to run the
one-machine stack from a checkout, build `dist-local/` below (skipping `cargo
build` if you already installed the prebuilt CLI).

To run the one-machine stack from source, you need:

- Node.js 22, 24 or 26 on your `PATH`
- Rust, to build the CLI
- `unzip`

Build the CLI and the editor bundle from the repo root:

```sh
npm ci
npm run build:local
(cd daemon && cargo build --release -p statecraft)
```

Put `daemon/target/release/statecraft` on your `PATH`. Then, from the repo
root:

```sh
statecraft local start
```

This opens the editor at <http://editor.localhost:6310>. It also syncs your
projects to `~/Statecraft`, so you can edit states in your own editor.

To stop Statecraft, press Ctrl-C or run `statecraft local stop`.

Your data is kept in `~/.statecraft/local/`.

### Team server (Docker)

You need a server with Docker and a domain you control.

1. Point 6 DNS names at the server: `editor`, `canvas`, `play`, `api`, `site`
   and `relay` under one domain. A wildcard record such as `*.example.com`
   covers all 6.
2. Copy the settings file:

   ```sh
   cp .env.example .env
   ```

3. Set `STATECRAFT_DOMAIN` in `.env`. The other settings are optional and are
   explained in the file.
4. Start the server:

   ```sh
   docker compose up -d
   ```

5. Open `https://editor.<your domain>` and create an account.

Caddy gets the HTTPS certificates. Set `SIGN_UP_EMAILS` if you do not want
everyone who can reach the server to be able to sign up.

To connect the CLI to the server:

```sh
statecraft login --server https://editor.<your domain>
```

## Connect your coding agent

If you already use Claude Code, Codex, Cursor or Claude Desktop on the same
computer, Statecraft runs local workflows through `statecraft mcp` without an
Anthropic API key:

- **Import design systems and user journeys:** pick a local React or Vue
  repository folder in the app to bundle its components (`statecraft.yaml`) or
  rebuild an existing user flow as an interactive multi-state project.
- **Component editing and Handoff:** open any design-system component to edit
  variants on the canvas, apply pending component edits back to repository
  source files and republish Live, generate Markdown implementation plans, or
  write verified handoff changes directly into a local repository checkout.
- **In-editor AI chat:** when Claude Code or Codex CLI is installed locally,
  the canvas chat panel uses it automatically whenever no Anthropic API key is
  configured.
- To add Statecraft's MCP tools (`statecraft mcp`) to every detected coding
  agent on your machine:

  ```sh
  statecraft mcp install
  ```

- Your projects also sync to `~/Statecraft` as JSX or Vue files, so any editor
  or agent can read and edit states on disk while the canvas updates live.

## When an Anthropic API key is needed

Statecraft's hosted worker and cloud integrations use an Anthropic API key for
features that run without a local coding agent:

- importing a design system or user journey directly from a remote GitHub or
  GitLab repository
- importing a Figma file
- Trace, which rebuilds a web page with your design system
- Handoff runs that open a remote pull request, merge request, GitHub/GitLab
  issue, Linear issue, or Notion page
- the AI chat in the web editor on a remote team server

Each person adds their own key in **Account → Integrations**. On a team
server you can also set a shared `ANTHROPIC_API_KEY` in `.env`. A person's own
key is used first.

Importing local components or journeys with your own coding agent, editing
components and applying changes locally, local Handoff plans and code updates,
local in-editor chat via Claude Code or Codex, connecting an existing
`statecraft.yaml`, editing on the canvas or in `~/Statecraft`, and using
`statecraft mcp` all work without an Anthropic API key.

Agents run the code of the repositories they import, on the machine that runs
Statecraft. Read [`SECURITY.md`](./SECURITY.md) before you import a repository
you do not trust.

## More information

- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — run from source and send changes
- [`SECURITY.md`](./SECURITY.md) — report a vulnerability and read the
  security model
- [`LICENSE`](./LICENSE) — MIT
- [`TRADEMARK.md`](./TRADEMARK.md) — use of the Statecraft name and logo
- [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) — third-party software
  Statecraft downloads or includes
