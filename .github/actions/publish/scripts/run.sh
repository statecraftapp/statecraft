#!/usr/bin/env bash
# Run `statecraft publish` with the action's inputs.
#
# Thin on purpose. `statecraft.yaml` is the single source of truth for the
# build (issue #49), so this script's whole job is turning a handful of action
# inputs into flags and reporting a clean outcome — not making build decisions
# the manifest already owns.

set -euo pipefail

repo_root="${STATECRAFT_REPO_ROOT:-$PWD}"
manifest_rel="${INPUT_MANIFEST:-statecraft.yaml}"
manifest_path="$repo_root/$manifest_rel"

if [[ ! -f "$manifest_path" ]]; then
  echo "::error::Manifest not found at $manifest_rel. Statecraft publishes from your repo's statecraft.yaml — check the \`manifest\` input, and that the repo is checked out before this step."
  exit 1
fi

# Booleans arrive as strings from the composite-action inputs, and GitHub does
# not coerce them. Accept the shapes a workflow author can plausibly write
# (`true`, `yes`, `1`) and reject anything else loudly — a silently-ignored
# `clear-pending-edits` would be a destructive flag that looks enabled.
as_bool() {
  local name="$1" raw
  # Lowercased via `tr`, not `${x,,}` — that expansion is bash 4+, and macOS
  # still ships 3.2, so it made this script impossible to exercise locally
  # before pushing it to a runner.
  raw="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
  case "$raw" in
    true | yes | 1) return 0 ;;
    false | no | 0 | '') return 1 ;;
    *)
      echo "::error::Input \`$name\` must be true or false, got '$raw'."
      exit 1
      ;;
  esac
}

args=(--manifest "$manifest_path" --non-interactive)

if [[ -n "${INPUT_SLUG:-}" ]]; then
  args+=(--slug "$INPUT_SLUG")
fi
if as_bool skip-install "${INPUT_SKIP_INSTALL:-false}"; then
  args+=(--skip-install)
fi
dry_run=false
if as_bool dry-run "${INPUT_DRY_RUN:-false}"; then
  args+=(--dry-run)
  dry_run=true
fi
# Without a URL the CLI falls back to a local address, which a CI runner can
# never reach. A dry run only reads the manifest, so it can go without.
if [[ -n "${INPUT_STATECRAFT_URL:-}" ]]; then
  args+=(--url "$INPUT_STATECRAFT_URL")
elif [[ "$dry_run" != true ]]; then
  echo "::error::Set \`statecraft-url\` to your Statecraft server's editor URL, for example https://editor.statecraft.example.com."
  exit 1
fi
if as_bool clear-pending-edits "${INPUT_CLEAR_PENDING_EDITS:-false}"; then
  # Say it out loud in the log. This deletes component projects across the
  # whole workspace, including edits this publish didn't contain, and the run
  # log is the only place that decision is visible after the fact.
  echo "::warning::clear-pending-edits is on — this publish will resolve ALL of this design system's pending component edits, deleting their component projects."
  args+=(--clear-pending-edits)
fi

status_file="$(mktemp)"
trap 'rm -f "$status_file"' EXIT
args+=(--status-file "$status_file")

echo "::group::statecraft publish"
set +e
statecraft publish "${args[@]}"
publish_exit=$?
set -e
echo "::endgroup::"

# Prefer the status file's structured error over the exit code alone: the CLI
# writes a clean JSON outcome there regardless of how noisy its logs were.
status="$(jq -r '.status // ""' "$status_file" 2>/dev/null || echo "")"

if [[ $publish_exit -ne 0 ]]; then
  detail="$(jq -r '.error.detail // .error.title // ""' "$status_file" 2>/dev/null || echo "")"
  [[ -z "$detail" ]] && detail="statecraft publish exited $publish_exit (no status-file detail)"
  echo "::error::Publish failed: $detail"
  exit 1
fi

# `published` = a new bundle went up. `nochange` = the build was identical to
# what the workspace already had, which is a success: it means a re-run of the
# same commit is a no-op rather than a pointless bundle rotation. A dry run
# never reaches either — it reports `dryrun_ok` and exits before install, so
# gating it on the publish statuses failed every dry run the input allowed
# anyone to ask for.
if [[ "$dry_run" == true ]]; then
  expected="dryrun_ok"
else
  expected="published nochange"
fi
if [[ " $expected " != *" ${status:-} "* ]]; then
  echo "::error::statecraft publish reported unexpected status: ${status:-<none>} (expected ${expected// / or })"
  exit 1
fi

echo "publish status: $status"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "status=$status" >>"$GITHUB_OUTPUT"
fi
