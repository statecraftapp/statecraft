# Statecraft publish action

Build and publish a `source.live: true` design-system bundle to Statecraft from CI.

Your repo's `statecraft.yaml` is the source of truth for the build — entry,
framework, install command, Tailwind, CSS engine and aliases all come from it.
That's why this action has so few inputs: anything the manifest already decides
is deliberately not exposed here, so CI and your desktop daemon can't disagree
about how the same repo builds.

## Usage

The whole job:

```yaml
name: Publish design system
on:
  push:
    branches: [main]
    paths: ['packages/ui/**']

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: statecraftapp/statecraft/.github/actions/publish@v3
        with:
          statecraft-token: ${{ secrets.STATECRAFT_TOKEN }}
          statecraft-url: https://editor.statecraft.example.com
          manifest: packages/ui/statecraft.yaml
```

It checks out your repo, sets up the Node and package manager your repo
declares, installs the CLI, and publishes. Dependencies are installed by the CLI using the
manifest's own `install:` config — so CI and your desktop daemon run the
identical build rather than two that merely resemble each other.

If your job needs to own its own setup — a specific ref, a sparse checkout, or
a build step before publishing — turn the relevant half off:

```yaml
      - uses: actions/checkout@v4
        with: { ref: ${{ github.event.release.tag_name }} }
      - run: pnpm install --frozen-lockfile

      - uses: statecraftapp/statecraft/.github/actions/publish@v3
        with:
          statecraft-token: ${{ secrets.STATECRAFT_TOKEN }}
          statecraft-url: https://editor.statecraft.example.com
          checkout: false
          skip-install: true
```

Before reaching for that, check whether the manifest already covers it:
`installCommand` takes a verbatim shell-out, and `workspaceBuildCommand` runs
between install and build — for monorepos whose siblings need building first.
Those belong in `statecraft.yaml`, because a step you add to the workflow
instead is a step your desktop daemon never runs.

## Node and package manager

The action sets up only what the repo declares. The Statecraft desktop app and
CLI read the same places, so every build uses the same tools.

- **Node**: the `node:` block in `statecraft.yaml`, for example
  `node: { version: "22.12.0" }`. With no block, the build uses the runner's
  Node.
- **Package manager**: `install.packageManager` in `statecraft.yaml`, for
  example `pnpm@9.15.0`, or the `packageManager` field in the install
  folder's `package.json`. With neither, the run fails with "Package manager
  not set". pnpm needs a version.

The action does not read `.nvmrc`, `.node-version`, `engines.node` or
lockfiles. It sets up npm, pnpm or Yarn. A repo that declares Bun fails with
"Bun is not supported here".

Mint the token in the Statecraft workspace under **Settings → API tokens**. It
needs the `bundle:publish` scope, and it is workspace-scoped — store it as a
repository secret.

The first publish into a workspace bootstraps the design-system row from your
manifest; later publishes rotate its bundle.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `statecraft-token` | *(required)* | Workspace API token with `bundle:publish`. |
| `slug` | manifest's `slug:` | Publish to a differently-named row than the manifest declares. Rarely needed. |
| `manifest` | `statecraft.yaml` | Path to the manifest, relative to the repo root. |
| `clear-pending-edits` | `false` | Resolve this design system's pending component edits. **Destructive — see below.** |
| `checkout` | `true` | Check out the repo at the triggering ref. Turn off if the job already did. |
| `skip-install` | `false` | Skip the manifest's install because the job already installed. |
| `node-version` | not used | The run fails if this is set. Use the `node:` block in `statecraft.yaml`. |
| `package-manager` | not used | The run fails if this is set. Use `install.packageManager` in `statecraft.yaml`, or `packageManager` in `package.json`. |
| `dry-run` | `false` | Validate the manifest and stop — no install, no build, no upload. |
| `statecraft-url` | required | Address of your Statecraft server, for example `https://editor.statecraft.example.com`. The server must serve the editor and its backend at this address, as a standard Statecraft server does. Only a dry run can leave it empty. |
| `statecraft-cli-version` | `latest` | Pin the CLI version. |

### Output

`status` — `published` when a new bundle was uploaded, or `nochange` when the
build was identical to what the workspace already had. Both are success;
`nochange` means re-running the same commit is a no-op rather than a pointless
bundle rotation. A `dry-run` job reports `dryrun_ok` instead.

## `clear-pending-edits`

Statecraft can edit a design-system component as a project — a designer
redesigns `Button` on the canvas, and it shows as a **pending edit** on the
design system until it reaches the repo. Publish is the moment
`statecraft.yaml` and its bundle become true, so it's also the natural moment a
landed edit stops being pending.

It is off by default, and should stay off unless you mean it:

- It clears **all** of that design system's pending edits, not only the ones
  this publish contained. Pending edits are workspace-wide, and nothing ties
  one to a particular commit.
- Clearing an edit **deletes its component project** — frames, version history
  and comments.

So turn it on only in a job that runs after the component changes have actually
merged (a `push` to your default branch), never on pull requests. When it's on,
the run log carries a warning naming what it did.

If you'd rather resolve edits deliberately, leave this off and use
`statecraft component revert <ws>/<ds> <Component>` per component, or the
Discard control in the workspace UI.

## Notes

- Only the CLI's `--status-file` output is trusted for the outcome, so a noisy
  build log can't be mistaken for a failure (or vice versa).
- `scripts/install-cli.sh` mirrors `.github/actions/pr-review/scripts/install-cli.sh`
  so each action directory remains self-contained; if you change one, change
  both. The same goes for `scripts/resolve-toolchain.sh` and
  `scripts/read-toolchain.cjs`, and a test checks that those copies match.
