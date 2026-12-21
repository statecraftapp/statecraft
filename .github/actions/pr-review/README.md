# Statecraft PR review action

Generate a visual preview of the user journeys touched by a pull request. On
PR open / synchronize, this action checks out the PR head, runs a diff-check
on the runner, and — if the PR touches design-system source — installs your
repo's dependencies and runs `statecraft design-system publish` against an ephemeral DS
snapshot using the Node and package manager your repo declares. It then POSTs the PR's coordinates + the ephemeral
DS id to a Statecraft workspace; a server-side worker runs a survey agent
that proposes affected journeys, spawns one render run per journey, and
posts a sticky PR comment with preview links.

## Prerequisites

1. **Workspace API token** with the `pr-review:run` scope. Mint via the
   editor's Workspace Settings → API tokens UI (check the `pr-review:run`
   box), or via the CLI:

   ```
   statecraft tokens create \
     --workspace <slug> \
     --name pr-review-ci \
     --scope pr-review:run
   ```

   The plaintext value is shown once. Store it as a GitHub repository
   secret named `STATECRAFT_PR_REVIEW_TOKEN` (or whatever you reference
   from your workflow's `with:` block).

2. **`slug:` field at the top of your repo's `statecraft.yaml`.** The
   action reads it to decide which design system in your workspace the
   preview should render against. Example:

   ```yaml
   slug: my-design-system
   ```

   If you'd rather not put the slug in the manifest, pass `design-system:`
   explicitly in the workflow's `with:` block — the input takes
   precedence over the yaml.

3. **GitHub access.** The person who created the API token needs GitHub
   access to the repo in Statecraft. Connect it under Account → Integrations
   with either:

   - a GitHub personal access token that can read the repo
   - the server's GitHub App, installed on the repo's owner, if the server
     has one

## Example workflow

Place at `.github/workflows/pr-review.yml`:

```yaml
name: Statecraft PR review
on:
  pull_request:
    types: [opened, synchronize, reopened]

jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      pull-requests: write   # for the sticky comment
      contents: read
    steps:
      - uses: statecraftapp/statecraft/.github/actions/pr-review@v1
        with:
          statecraft-token: ${{ secrets.STATECRAFT_PR_REVIEW_TOKEN }}
          statecraft-base-url: https://editor.statecraft.example.com
          # Optional: narrow what the survey agent considers.
          # scope: "checkout flow"
          # Optional: override slug if your statecraft.yaml doesn't have one.
          # design-system: my-ds-slug
```

## Where the build runs

The action builds your design system on the GitHub Actions runner. Most pull requests do not touch design-system source, so they skip the build.

The action sets up only the Node and package manager your repo declares. The Statecraft desktop app and CLI read the same places, so every build uses the same tools.

- **Node**: the `node:` block in `statecraft.yaml`, for example `node: { version: "22.12.0" }`. With no block, the build uses the runner's Node.
- **Package manager**: `install.packageManager` in `statecraft.yaml`, for example `pnpm@9.15.0`, or the `packageManager` field in the install folder's `package.json`. With neither, the run fails with "Package manager not set". pnpm needs a version.

The action does not read `.nvmrc`, `.node-version`, `engines.node` or lockfiles. It sets up npm, pnpm or Yarn. A repo that declares Bun fails with "Bun is not supported here". When `install.installCommand` installs the packages and nothing declares a package manager, `statecraft design-system publish` runs that command.

## Inputs

| Name | Required | Default | Notes |
|------|----------|---------|-------|
| `statecraft-token` | yes | — | `sck_…` workspace token with `pr-review:run` scope. |
| `node-version` | no | not used | The run fails if this is set. Use the `node:` block in `statecraft.yaml`. |
| `package-manager` | no | not used | The run fails if this is set. Use `install.packageManager` in `statecraft.yaml`, or `packageManager` in `package.json`. |
| `statecraft-cli-version` | no | `latest` | Statecraft CLI version installed for the DS-build step. Pin to lock against breaking changes between minor action releases. |
| `statecraft-base-url` | yes | - | Your Statecraft server's editor URL, for example `https://editor.statecraft.example.com`. |
| `statecraft-web-origin` | no | `statecraft-base-url` | Optional override for the editor URL used to build preview links in the PR comment. |
| `scope` | no | `""` | Free-text hint passed to the survey agent to narrow what it enumerates. |
| `manifest` | no | `statecraft.yaml` | Path to `statecraft.yaml`, relative to the repo root (for monorepos). |
| `design-system` | no | (read from `statecraft.yaml`) | DS slug override. |
| `poll-timeout-seconds` | no | `1800` | Max seconds to wait for the run to reach a terminal status. |
| `poll-interval-seconds` | no | `5` | Seconds between status polls. |
| `github-token` | no | `${{ github.token }}` | Token used to post the sticky comment. Supply a PAT only to comment from a bot account. |

## Outputs

| Name | Notes |
|------|-------|
| `run-id` | The `prReviewRuns` id created (or reused) for this PR. |
| `status` | Terminal status of the run (`done`, `failed`, `cancel_requested`). |
| `preview-links-json` | JSON array of `{projectId, slug, journeyName, url}` per affected journey. |

## Event support

Only the `pull_request` event is supported. We intentionally do **not**
accept `pull_request_target`: it exposes secrets to fork PRs while
defaulting to a base-branch checkout, and is a common security footgun.
If you need a fork-PR variant, wrap your own workflow around the action
with informed consent.

## Cancellation

Clicking "Cancel" on the workflow run in the GitHub Actions UI propagates
back to the Statecraft worker via a `DELETE /api/pr-reviews/run` from the
script's `SIGTERM` / `SIGINT` trap. The worker's turn-boundary check
picks up the cancel and exits cleanly, including cascading to any
journey-import children the run had already spawned.

## Re-runs

The Statecraft side upserts on `(workspace, repo, prNumber)`. Pushing a
new commit to the same PR re-queues the same row with a bumped
`attemptId` — older in-flight workers detect the change and exit
cleanly without clobbering the new attempt's state. Per-journey project
URLs are stable across pushes when the survey agent reuses the previous
push's slug (see the `previousJourneys` plumbing in `prReviewRuns`).

## Common errors

| Server response | What it means |
|---|---|
| `400 Design system with slug "…" not found in this workspace.` | The slug resolved (from input or `statecraft.yaml`) doesn't match a DS in the workspace your token is scoped to. `statecraft design-system ls` shows what exists where. Align the slug, override it via the workflow input, or import the DS into the right workspace. |
| `401 Missing/invalid Authorization` | The `statecraft-token` secret is empty, malformed, or was minted on a different server from the one in `statecraft-base-url`. Mint a fresh token with the `pr-review:run` scope in the target workspace. |
| `404` | The action is not reaching your Statecraft server. Check that `statecraft-base-url` points at your Statecraft editor URL (for example `https://editor.statecraft.example.com`). |
