#!/usr/bin/env bash
# Statecraft PR review composite-action entry point.
#
# Reads PR context from $GITHUB_EVENT_PATH, POSTs to /api/pr-reviews/run,
# polls /api/pr-reviews/run?runId=… until terminal, then posts a sticky PR
# comment with one preview link per affected journey.
#
# Required env (set by action.yml):
#   STATECRAFT_TOKEN          sck_… workspace API token, scope pr-review:run
#   STATECRAFT_BASE_URL       Convex site URL
#   STATECRAFT_WEB_ORIGIN     used for preview links posted to the PR
#   STATECRAFT_POLL_TIMEOUT   seconds before we give up polling
#   STATECRAFT_POLL_INTERVAL  seconds between polls
#   GH_TOKEN                  token for posting the sticky PR comment
# Optional env:
#   STATECRAFT_SCOPE          free-text narrowing hint for the survey agent
#   STATECRAFT_DESIGN_SYSTEM  slug, if the workspace has multiple DSes

set -euo pipefail

require() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    echo "::error::$name is empty (action input or required env)"
    exit 1
  fi
}
# Adapters call this too, and they run on hosts where `::error::` is just noise.
sc_require() { require "$1"; }

# ---------- Host adapter (issue #207 Phase 3) ----------
# Everything host-shaped — reading the change's coordinates off the trigger, and
# posting the sticky comment — lives in an adapter. The mint → publish → POST →
# poll → build-body spine below is shared, so a fix to the polling loop can't
# land on one host and not the other.
SC_ADAPTER="${STATECRAFT_CI_ADAPTER:-github}"
SC_ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/adapters"
if [[ ! -f "$SC_ADAPTER_DIR/$SC_ADAPTER.sh" ]]; then
  echo "ERROR: unknown STATECRAFT_CI_ADAPTER '$SC_ADAPTER' (expected github or gitlab)." >&2
  exit 1
fi
# shellcheck source=/dev/null
source "$SC_ADAPTER_DIR/$SC_ADAPTER.sh"

require STATECRAFT_TOKEN
# There is no hosted Statecraft service, so statecraft-base-url has no default.
if [[ -z "${STATECRAFT_BASE_URL:-}" ]]; then
  echo "::error::Set statecraft-base-url to your Statecraft server's editor URL, for example https://editor.statecraft.example.com."
  exit 1
fi

sc_validate_trigger
sc_read_change_context

base_url="${STATECRAFT_BASE_URL%/}"
web_origin="${STATECRAFT_WEB_ORIGIN:-$base_url}"
web_origin="${web_origin%/}"

echo "::group::Submitting PR-review run"
echo "Repository: $repo_path"
echo "PR #$pr_number  base=$base_sha  head=$head_sha"
echo "Statecraft: $base_url"
echo "::endgroup::"

# DS slug resolution: action input wins, then `slug:` from the repo's
# statecraft.yaml, then fail. The Statecraft side requires an explicit slug
# now (no more "auto-pick the workspace's single DS" — too implicit, broke
# when workspaces grew a second DS). The grep is intentionally strict so
# YAML quoting variations don't slip through silently:
#   `slug: foo`        → foo
#   `slug: "foo-bar"`  → foo-bar
#   `slug: 'foo'`      → foo
# Indented `slug:` keys (nested under another block) are ignored — only
# top-level `slug:` is the source of truth.
design_system="${STATECRAFT_DESIGN_SYSTEM:-}"
manifest_path="${STATECRAFT_REPO_ROOT:-$PWD}/statecraft.yaml"
if [[ -z "$design_system" && -f "$manifest_path" ]]; then
  raw_slug=$(grep -E '^slug:[[:space:]]+[^[:space:]]' "$manifest_path" | head -n 1 || true)
  if [[ -n "$raw_slug" ]]; then
    # Strip `slug:` prefix, surrounding whitespace, optional quotes.
    design_system=$(printf '%s' "$raw_slug" \
      | sed -E 's/^slug:[[:space:]]+//; s/[[:space:]]+$//; s/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/')
    echo "Resolved design-system slug from statecraft.yaml: $design_system"
  fi
fi
if [[ -z "$design_system" ]]; then
  echo "::error::No design-system slug. Either add 'slug: <ds-slug>' to your repo's statecraft.yaml or pass design-system: <slug> as an action input."
  exit 1
fi

# ---------- v2: diff-detect on the runner + optional DS build ----------
# Mirrors the journey-worker's `detectDsSourceChange` so we can skip the
# 1-3 min install + publish on the (majority) PRs that don't touch DS
# source. When the diff DOES touch DS source, we build the ephemeral DS
# right here on the runner — using the customer's toolchain (their pnpm
# version, their lockfile, their `.npmrc`) instead of our worker's
# corepack-bundled pnpm 10. That's the structural fix for the runtime
# mismatch class of bug.

repo_root="${STATECRAFT_REPO_ROOT:-$PWD}"
diff_output=$(mktemp)
needs_build=false
diff_reason=""
# On GitHub the scripts live under $GITHUB_ACTION_PATH/scripts; other CI
# (issue #207 Phase 3) fetches them somewhere of its own choosing and says
# where via STATECRAFT_ACTION_PATH.
diff_check="${STATECRAFT_ACTION_PATH:+$STATECRAFT_ACTION_PATH/diff-check.js}"
diff_check="${diff_check:-$GITHUB_ACTION_PATH/scripts/diff-check.js}"
if node "$diff_check" "$base_sha" "$head_sha" "$repo_root" >"$diff_output" 2>&1; then
  needs_build=$(grep -E '^needs_build=' "$diff_output" | head -n 1 | sed -E 's/^needs_build=//')
  diff_reason=$(grep -E '^reason=' "$diff_output" | head -n 1 | sed -E 's/^reason=//')
else
  echo "::warning::diff-check exited non-zero; failing safe to build"
  cat "$diff_output"
  needs_build=true
  diff_reason="diff-check errored"
fi
rm -f "$diff_output"
echo "::group::Runner-side diff check"
echo "needs_build=$needs_build"
echo "reason=$diff_reason"
echo "::endgroup::"

ephemeral_ds_id=""
ephemeral_ds_slug=""

if [[ "$needs_build" == "true" ]]; then
  echo "::group::Minting ephemeral publish token"
  mint_body=$(jq -n \
    --arg repo "$repo_path" \
    --arg provider "$sc_provider" \
    --arg host "$sc_host" \
    --argjson prNumber "$pr_number" \
    --arg headSha "$head_sha" \
    --arg designSystem "$design_system" \
    '{repo: $repo, prNumber: $prNumber, headSha: $headSha, designSystem: $designSystem}
     + (if $provider == "" then {} else {provider: $provider, host: $host} end)')
  mint_response=$(mktemp)
  http_status=$(curl -sS -o "$mint_response" -w '%{http_code}' \
    -X POST "$base_url/api/pr-reviews/mint-ephemeral-publish-token" \
    -H "Authorization: Bearer $STATECRAFT_TOKEN" \
    -H 'Content-Type: application/json' \
    -d "$mint_body" || true)
  if [[ "$http_status" != "200" ]]; then
    echo "::error::Statecraft refused to mint ephemeral publish token (HTTP $http_status):"
    cat "$mint_response"
    echo
    exit 1
  fi
  ephemeral_token=$(jq -r '.token' "$mint_response")
  ephemeral_ds_slug=$(jq -r '.slug' "$mint_response")
  ephemeral_ds_id=$(jq -r '.designSystemId' "$mint_response")
  rm -f "$mint_response"
  echo "Ephemeral DS: $ephemeral_ds_slug ($ephemeral_ds_id)"
  echo "::endgroup::"

  # The package manager comes from statecraft.yaml or package.json, never a
  # default. It is empty when `install.installCommand` installs the packages
  # and nothing declares a package manager. Then `statecraft publish` runs
  # that command itself.
  pushd "$repo_root" >/dev/null
  publish_install=()
  if [[ -n "${STATECRAFT_PKG_MANAGER:-}" ]]; then
    echo "::group::Installing dependencies ($STATECRAFT_PKG_MANAGER)"
    case "$STATECRAFT_PKG_MANAGER" in
      pnpm) pnpm install --frozen-lockfile ;;
      npm)  npm ci ;;
      yarn) yarn install --immutable ;;
      *)
        echo "::error::Unknown package manager: ${STATECRAFT_PKG_MANAGER}"
        exit 1
        ;;
    esac
    echo "::endgroup::"
    # The install above has run, so the CLI does not install again.
    publish_install=(--skip-install)
  fi

  echo "::group::Building + publishing ephemeral design system"
  status_file=$(mktemp)
  # `--status-file` lets us read a clean JSON outcome regardless of the
  # CLI's textual log output.
  if ! STATECRAFT_TOKEN="$ephemeral_token" statecraft publish \
        --url "$base_url" \
        --slug "$ephemeral_ds_slug" \
        --manifest "$repo_root/statecraft.yaml" \
        ${publish_install[@]+"${publish_install[@]}"} \
        --status-file "$status_file"; then
    publish_error=$(jq -r '.error.detail // .error.title // ""' "$status_file" 2>/dev/null || echo "")
    if [[ -z "$publish_error" ]]; then
      publish_error="statecraft publish exited non-zero (no status-file detail)"
    fi
    echo "::error::Design system build failed: $publish_error"
    # Post the sticky comment so the PR shows the failure inline, then
    # exit. No prReviewRuns row exists yet (we haven't POSTed /run), so
    # this is the only place the failure surfaces in the PR thread.
    SC_MARKER='<!-- statecraft-pr-review -->'
    comment_body="$SC_MARKER
**Statecraft preview · design system build failed.**

The runner-side build of your design system failed before the PR-review run could start. The error from \`statecraft publish\`:

\`\`\`
$publish_error
\`\`\`

_Run \`statecraft publish --build-only\` locally to reproduce the build failure._"
    sc_post_comment "$comment_body"
    rm -f "$status_file"
    exit 1
  fi
  publish_status=$(jq -r '.status' "$status_file" 2>/dev/null || echo "")
  rm -f "$status_file"
  if [[ "$publish_status" != "published" && "$publish_status" != "nochange" ]]; then
    echo "::error::statecraft publish reported unexpected status: $publish_status"
    exit 1
  fi
  echo "publish status: $publish_status"
  popd >/dev/null
  echo "::endgroup::"
fi

# ---------- POST the run-create with v2 fields ----------
if [[ -n "$ephemeral_ds_id" ]]; then
  request_body=$(jq -n \
    --arg repo "$repo_path" \
    --arg provider "$sc_provider" \
    --arg host "$sc_host" \
    --argjson prNumber "$pr_number" \
    --arg baseSha "$base_sha" \
    --arg headSha "$head_sha" \
    --arg scope "${STATECRAFT_SCOPE:-}" \
    --arg designSystem "$design_system" \
    --arg ephemeralDsId "$ephemeral_ds_id" \
    --arg ephemeralDsSlug "$ephemeral_ds_slug" \
    '{repo: $repo, prNumber: $prNumber, baseSha: $baseSha, headSha: $headSha,
      designSystem: $designSystem,
      buildMode: "runner",
      ephemeralDesignSystemId: $ephemeralDsId,
      ephemeralDesignSystemSlug: $ephemeralDsSlug}
     + (if $scope == "" then {} else {scope: $scope} end)
     + (if $provider == "" then {} else {provider: $provider, host: $host} end)')
else
  request_body=$(jq -n \
    --arg repo "$repo_path" \
    --arg provider "$sc_provider" \
    --arg host "$sc_host" \
    --argjson prNumber "$pr_number" \
    --arg baseSha "$base_sha" \
    --arg headSha "$head_sha" \
    --arg scope "${STATECRAFT_SCOPE:-}" \
    --arg designSystem "$design_system" \
    '{repo: $repo, prNumber: $prNumber, baseSha: $baseSha, headSha: $headSha,
      designSystem: $designSystem}
     + (if $scope == "" then {} else {scope: $scope} end)
     + (if $provider == "" then {} else {provider: $provider, host: $host} end)')
fi

create_response=$(mktemp)
http_status=$(curl -sS -o "$create_response" -w '%{http_code}' \
  -X POST "$base_url/api/pr-reviews/run" \
  -H "Authorization: Bearer $STATECRAFT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "$request_body" || true)

if [[ "$http_status" != "202" ]]; then
  echo "::error::Statecraft rejected the run (HTTP $http_status):"
  cat "$create_response"
  echo
  exit 1
fi

run_id=$(jq -r '.runId' "$create_response")
reused=$(jq -r '.reused' "$create_response")
if [[ -z "$run_id" || "$run_id" == "null" ]]; then
  echo "::error::Response missing runId:"
  cat "$create_response"
  exit 1
fi
rm -f "$create_response"

echo "Run: $run_id  (reused: $reused)"
echo "run-id=$run_id" >>"$GITHUB_OUTPUT"

# ---------- Workflow-cancel propagation ----------
# GitHub Actions kills run.sh with SIGTERM when a user clicks "Cancel" in
# the workflow UI. Without a trap, the script just dies — but the actual
# work happens on the Statecraft worker which has no idea the user gave
# up, so the run keeps churning (and may still post the sticky comment).
# Trap and POST a cancel before exiting so the worker's turn-boundary
# check picks it up and exits cleanly, including cascading to the
# spawned journey-import children.
cancel_on_signal() {
  local sig="$1"
  echo "::warning::Received $sig — requesting Statecraft to cancel run $run_id"
  curl -sS -o /dev/null \
    -X DELETE "$base_url/api/pr-reviews/run?runId=$run_id" \
    -H "Authorization: Bearer $STATECRAFT_TOKEN" \
    --max-time 10 || true
  exit 130
}
trap 'cancel_on_signal SIGINT' INT
trap 'cancel_on_signal SIGTERM' TERM

# ---------- Poll ----------
deadline=$(( $(date +%s) + STATECRAFT_POLL_TIMEOUT ))
poll_response=$(mktemp)
status=""
current_phase=""
last_logged_phase=""

while :; do
  http_status=$(curl -sS -o "$poll_response" -w '%{http_code}' \
    -G "$base_url/api/pr-reviews/run" \
    --data-urlencode "runId=$run_id" \
    -H "Authorization: Bearer $STATECRAFT_TOKEN" || true)

  if [[ "$http_status" != "200" ]]; then
    echo "::warning::Poll returned HTTP $http_status"
    cat "$poll_response"
    echo
    # Don't fail on transient errors; just retry until the timeout.
  else
    status=$(jq -r '.status // ""' "$poll_response")
    current_phase=$(jq -r '.currentPhase // ""' "$poll_response")
    if [[ "$current_phase" != "$last_logged_phase" && -n "$current_phase" ]]; then
      echo "[$status] phase: $current_phase"
      last_logged_phase="$current_phase"
    fi
    case "$status" in
      done|failed|cancel_requested) break ;;
    esac
  fi

  if (( $(date +%s) >= deadline )); then
    status="timeout"
    break
  fi
  sleep "$STATECRAFT_POLL_INTERVAL"
done

echo "status=$status" >>"$GITHUB_OUTPUT"

# Build the preview-links JSON enriched with full URLs the comment can link to.
preview_links_json='[]'
not_rendered=''
last_error=''
ds_build_status=''
if [[ "$status" == "done" || "$status" == "failed" || "$status" == "cancel_requested" ]]; then
  workspace_id=$(jq -r '.workspaceId // ""' "$poll_response")
  last_error=$(jq -r '.lastError // ""' "$poll_response")
  # When the PR's diff touched DS source files the worker spawns a DS-build
  # child first; on failure the parent run's `lastError` gets a "Design
  # system build failed: ..." prefix and `dsBuildStatus` is set to 'failed'.
  # We render that case with a distinct sticky-comment body so the user
  # knows it's a build problem rather than a render problem.
  ds_build_status=$(jq -r '.dsBuildStatus // ""' "$poll_response")
  preview_links_json=$(jq --arg origin "$web_origin" --arg ws "$workspace_id" \
    '[.previewLinks[] | . + {url: ($origin + "/w/" + $ws + "/p/" + (.projectId|tostring))}]' \
    "$poll_response")
  # Affected journeys the review did not render, because the component-use
  # check found more than it renders. Older servers do not send the field.
  not_rendered=$(jq -r '[(.notRenderedJourneys // [])[] | .name] | join(", ")' "$poll_response")
fi
rm -f "$poll_response"

# Use a heredoc + delimiter so we can set a multi-line GITHUB_OUTPUT value.
{
  echo "preview-links-json<<__END_PREVIEW_LINKS__"
  echo "$preview_links_json"
  echo "__END_PREVIEW_LINKS__"
} >>"$GITHUB_OUTPUT"

# ---------- Build & post the sticky comment ----------
SC_MARKER='<!-- statecraft-pr-review -->'

build_body() {
  local body=""
  body+="$SC_MARKER"$'\n'
  case "$status" in
    done)
      local count
      count=$(jq 'length' <<<"$preview_links_json")
      if [[ "$count" -eq 0 ]]; then
        body+="**Statecraft preview** · this PR doesn't appear to touch any user journeys the survey agent recognised."$'\n'
      else
        body+="**Statecraft preview** · $count journey$( [[ $count == 1 ]] || echo s ) affected by this PR:"$'\n\n'
        body+=$(jq -r '.[] | "- [" + .journeyName + "](" + .url + ")"' <<<"$preview_links_json")
        body+=$'\n'
      fi
      if [[ -n "$not_rendered" ]]; then
        body+=$'\n'"Also affected, but not rendered: $not_rendered. Statecraft renders at most 10 of the journeys that use a changed component."$'\n'
      fi
      ;;
    failed)
      if [[ "$ds_build_status" == "failed" ]]; then
        body+="**Statecraft preview · design system build failed.**"$'\n\n'
        body+="This PR modifies the design system, so we tried to rebuild it from the PR's checkout before rendering. The build failed:"$'\n\n'
      else
        body+="**Statecraft preview failed.**"$'\n\n'
      fi
      if [[ -n "$last_error" ]]; then
        body+='```'$'\n'"$last_error"$'\n''```'$'\n'
      fi
      ;;
    cancel_requested)
      body+="**Statecraft preview cancelled.**"$'\n'
      ;;
    timeout)
      body+="**Statecraft preview still running** after ${STATECRAFT_POLL_TIMEOUT}s. The agent may still complete; check the workspace's PR Reviews surface for the latest status."$'\n'
      ;;
    *)
      body+="**Statecraft preview** ended with unexpected status: \`$status\`."$'\n'
      ;;
  esac
  body+=$'\n'"_Run \`$run_id\`_"
  printf '%s' "$body"
}

comment_body=$(build_body)

sc_post_sticky "$comment_body"

case "$status" in
  done)
    exit 0
    ;;
  failed)
    echo "::error::Statecraft run failed: $last_error"
    exit 1
    ;;
  cancel_requested)
    echo "::error::Statecraft run was cancelled."
    exit 1
    ;;
  timeout)
    echo "::error::Statecraft run did not reach a terminal status within ${STATECRAFT_POLL_TIMEOUT}s."
    exit 1
    ;;
  *)
    echo "::error::Statecraft run ended with unexpected status: $status"
    exit 1
    ;;
esac
