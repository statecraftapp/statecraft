# shellcheck shell=bash
# GitHub host adapter for the PR-review runner (issue #207 Phase 3).
#
# `run.sh` is 470 lines of which exactly two parts are host-shaped: reading the
# change's coordinates off the trigger, and posting the sticky comment. Those
# two live here; the whole mint → publish → POST → poll → build-body spine is
# shared with the GitLab adapter. Splitting it this way rather than forking
# run.sh means a fix to the polling loop can't land on one host and not the
# other.
#
# The contract an adapter implements:
#   sc_validate_trigger        — refuse an event we don't support
#   sc_read_change_context     — set pr_number / base_sha / head_sha / repo_path
#                                / sc_provider / sc_host
#   sc_post_sticky <body>      — find-or-create the marker comment
#   sc_post_comment <body>     — unconditional new comment (early build failure)

sc_validate_trigger() {
  # Only meaningful on `pull_request`. We intentionally do NOT accept
  # `pull_request_target`: that event runs with secrets exposed but defaults to
  # the base-branch checkout, a well-known footgun for untrusted PRs. A user who
  # really wants that can wire it themselves with informed consent — we won't
  # bless it from the composite action.
  local event_name="${GITHUB_EVENT_NAME:-}"
  case "$event_name" in
    pull_request) ;;
    *)
      echo "::error::This action only supports pull_request events (got: $event_name)."
      exit 1
      ;;
  esac
  sc_require GH_TOKEN
  sc_require GITHUB_EVENT_PATH
  sc_require GITHUB_REPOSITORY
}

sc_read_change_context() {
  pr_number=$(jq -r '.pull_request.number' "$GITHUB_EVENT_PATH")
  base_sha=$(jq -r '.pull_request.base.sha' "$GITHUB_EVENT_PATH")
  head_sha=$(jq -r '.pull_request.head.sha' "$GITHUB_EVENT_PATH")
  repo_path="$GITHUB_REPOSITORY"
  # Omitted from the POST body entirely — the server defaults to github, so the
  # existing Action's request stays byte-for-byte what it always was.
  sc_provider=""
  sc_host=""

  if [[ -z "$pr_number" || "$pr_number" == "null" ]]; then
    echo "::error::Could not read .pull_request.number from event payload"
    exit 1
  fi
  if [[ -z "$base_sha" || "$base_sha" == "null" ]]; then
    echo "::error::Could not read .pull_request.base.sha from event payload"
    exit 1
  fi
  if [[ -z "$head_sha" || "$head_sha" == "null" ]]; then
    echo "::error::Could not read .pull_request.head.sha from event payload"
    exit 1
  fi
}

_sc_gh_api_base() {
  echo "${GITHUB_API_URL:-https://api.github.com}"
}

_sc_gh_curl() {
  local method="$1" url="$2" payload="${3:-}"
  if [[ -n "$payload" ]]; then
    curl -sS -X "$method" \
      -H "Authorization: Bearer $GH_TOKEN" \
      -H 'Accept: application/vnd.github+json' \
      -H 'X-GitHub-Api-Version: 2022-11-28' \
      "$url" -d "$payload"
  else
    curl -sS -X "$method" \
      -H "Authorization: Bearer $GH_TOKEN" \
      -H 'Accept: application/vnd.github+json' \
      -H 'X-GitHub-Api-Version: 2022-11-28' \
      "$url"
  fi
}

sc_post_comment() {
  local body="$1"
  local api_base payload
  api_base=$(_sc_gh_api_base)
  payload=$(jq -n --arg body "$body" '{body: $body}')
  _sc_gh_curl POST \
    "$api_base/repos/$GITHUB_REPOSITORY/issues/$pr_number/comments" \
    "$payload" >/dev/null || true
}

sc_post_sticky() {
  local body="$1"
  local api_base list_response http_status existing_id payload
  api_base=$(_sc_gh_api_base)
  list_response=$(mktemp)
  http_status=$(curl -sS -o "$list_response" -w '%{http_code}' \
    -H "Authorization: Bearer $GH_TOKEN" \
    -H 'Accept: application/vnd.github+json' \
    -H 'X-GitHub-Api-Version: 2022-11-28' \
    "$api_base/repos/$GITHUB_REPOSITORY/issues/$pr_number/comments?per_page=100" || true)

  if [[ "$http_status" != "200" ]]; then
    echo "::warning::Could not list PR comments (HTTP $http_status); skipping sticky update."
    cat "$list_response"
    echo
    rm -f "$list_response"
    return 0
  fi
  command -v jq >/dev/null || { rm -f "$list_response"; return 0; }

  existing_id=$(jq -r --arg m "$SC_MARKER" \
    '[.[] | select(.body != null and (.body | startswith($m))) | .id] | first // empty' \
    "$list_response")
  rm -f "$list_response"
  payload=$(jq -n --arg body "$body" '{body: $body}')

  if [[ -n "$existing_id" ]]; then
    echo "Editing existing PR comment $existing_id"
    _sc_gh_curl PATCH "$api_base/repos/$GITHUB_REPOSITORY/issues/comments/$existing_id" "$payload" >/dev/null
  else
    echo "Creating new PR comment"
    _sc_gh_curl POST "$api_base/repos/$GITHUB_REPOSITORY/issues/$pr_number/comments" "$payload" >/dev/null
  fi
}
