# shellcheck shell=bash
# GitLab host adapter for the PR-review runner (issue #207 Phase 3).
#
# Same contract as `github.sh`; see that file for what an adapter owes the
# shared spine in `run.sh`.
#
# **The one place GitLab's UX is strictly worse than GitHub's, and it can't be
# fixed from here:** `CI_JOB_TOKEN` cannot post merge-request notes. GitHub's
# `${{ github.token }}` can comment out of the box; GitLab's job token can clone
# and little else — and its fine-grained permissions (GA 18.3) don't change
# that: the merge-request endpoints they expose are all `READ_MERGE_REQUESTS`,
# with no note-create among them. So the job needs a real token in
# `STATECRAFT_GITLAB_TOKEN`, and the failure is loud rather than a silently
# skipped note.
#
# What that token has to be got much better in GitLab 19.2. A **fine-grained
# personal access token** scoped to this one project with `Work Item: Read,
# Create, Update` is all three calls below need — which is the whole of what the
# job does. Before that, the narrowest option was `api`: account-wide on Free,
# where project access tokens are a Premium feature.

# `run.sh` records step outputs by appending to `$GITHUB_OUTPUT` — a GitHub
# Actions concept with no GitLab equivalent. Under the spine's `set -u` an unset
# `GITHUB_OUTPUT` aborts the job the instant the first output is written, which
# is immediately AFTER the run has been submitted: the review runs server-side
# but the job goes red and never polls or posts the note. Point it at a sink so
# those writes are harmless. This is exactly the kind of host-shaped detail the
# adapter exists to absorb, keeping the writes in `run.sh` host-agnostic. The
# GitHub adapter needs no equivalent — there the variable is always set.
export GITHUB_OUTPUT="${GITHUB_OUTPUT:-/dev/null}"

sc_validate_trigger() {
  # `merge_request_event` is the only pipeline source that carries MR context.
  # A branch pipeline has no CI_MERGE_REQUEST_* at all, so it would fail later
  # and more confusingly.
  local source="${CI_PIPELINE_SOURCE:-}"
  if [[ "$source" != "merge_request_event" ]]; then
    echo "ERROR: this job only supports merge_request_event pipelines (got: ${source:-none})." >&2
    echo "       Add 'rules: - if: \$CI_PIPELINE_SOURCE == \"merge_request_event\"' to the job." >&2
    exit 1
  fi
  sc_require CI_PROJECT_PATH
  sc_require CI_API_V4_URL
  sc_require CI_MERGE_REQUEST_IID
  if [[ -z "${STATECRAFT_GITLAB_TOKEN:-}" ]]; then
    echo "ERROR: STATECRAFT_GITLAB_TOKEN is required." >&2
    echo "       GitLab's CI_JOB_TOKEN cannot post merge-request notes, so the sticky" >&2
    echo "       comment needs a real token." >&2
    echo "       On GitLab 19.2+: a fine-grained personal access token limited to" >&2
    echo "       this project, with 'Work Item: Read, Create, Update'. Nothing else." >&2
    echo "       Older GitLab: a token with 'api' scope." >&2
    echo "       Add it as a masked CI/CD variable named STATECRAFT_GITLAB_TOKEN." >&2
    exit 1
  fi
}

sc_read_change_context() {
  pr_number="$CI_MERGE_REQUEST_IID"
  # `:-` (empty-OR-unset), not `-` (unset only), and that distinction is
  # load-bearing: GitLab documents CI_MERGE_REQUEST_SOURCE_BRANCH_SHA and
  # CI_MERGE_REQUEST_TARGET_BRANCH_SHA as **set but empty** in an ordinary merge
  # request pipeline — they carry a SHA only in a merged results pipeline. With
  # `-` both would win while holding "", and we'd POST an empty head SHA.
  #
  # The fallbacks are correct in both pipeline types:
  #   - MR pipeline:      SOURCE_BRANCH_SHA empty  → CI_COMMIT_SHA is the source
  #                       branch head, which is what we want.
  #   - Merged results:   SOURCE_BRANCH_SHA set    → wins, and it must, because
  #                       CI_COMMIT_SHA there is the internal merged-result
  #                       commit, not anything on the source branch.
  base_sha="${CI_MERGE_REQUEST_DIFF_BASE_SHA:-${CI_MERGE_REQUEST_TARGET_BRANCH_SHA:-}}"
  head_sha="${CI_MERGE_REQUEST_SOURCE_BRANCH_SHA:-$CI_COMMIT_SHA}"
  repo_path="$CI_PROJECT_PATH"
  sc_provider="gitlab"
  # Derived from CI_API_V4_URL (`https://gitlab.example.com/api/v4`) so a
  # self-managed instance works without a second variable to keep in sync.
  sc_host=$(printf '%s' "$CI_API_V4_URL" | sed -E 's#^https?://##; s#/api/v4/?$##')

  if [[ -z "$base_sha" ]]; then
    # Deliberately does NOT suggest GIT_DEPTH here. CI_MERGE_REQUEST_DIFF_BASE_SHA
    # is computed by GitLab and handed to the job; clone depth cannot affect
    # whether it is set. If it's empty, the MR context is missing entirely.
    echo "ERROR: could not determine the merge request's base SHA." >&2
    echo "       CI_MERGE_REQUEST_DIFF_BASE_SHA was empty, which means this job" >&2
    echo "       did not run with merge request context. Check the job's rules:" >&2
    echo "       it must run on a merge_request_event pipeline for an open MR." >&2
    exit 1
  fi
  if [[ -z "$head_sha" ]]; then
    echo "ERROR: could not determine the merge request's head SHA." >&2
    exit 1
  fi
}

_sc_gl_notes_url() {
  echo "$CI_API_V4_URL/projects/$(_sc_urlencode "$CI_PROJECT_PATH")/merge_requests/$pr_number/notes"
}

# GitLab addresses a project by its URL-encoded path, so a nested group
# (`group/subgroup/project`) has to become `group%2Fsubgroup%2Fproject`.
_sc_urlencode() {
  printf '%s' "$1" | jq -sRr @uri
}

_sc_gl_curl() {
  local method="$1" url="$2" payload="${3:-}"
  if [[ -n "$payload" ]]; then
    curl -sS -X "$method" \
      -H "PRIVATE-TOKEN: $STATECRAFT_GITLAB_TOKEN" \
      -H 'Content-Type: application/json' \
      "$url" -d "$payload"
  else
    curl -sS -X "$method" \
      -H "PRIVATE-TOKEN: $STATECRAFT_GITLAB_TOKEN" \
      "$url"
  fi
}

sc_post_comment() {
  local body="$1" payload
  payload=$(jq -n --arg body "$body" '{body: $body}')
  _sc_gl_curl POST "$(_sc_gl_notes_url)" "$payload" >/dev/null || true
}

sc_post_sticky() {
  local body="$1"
  local notes_url list_response http_status existing_id payload
  notes_url=$(_sc_gl_notes_url)
  list_response=$(mktemp)
  http_status=$(curl -sS -o "$list_response" -w '%{http_code}' \
    -H "PRIVATE-TOKEN: $STATECRAFT_GITLAB_TOKEN" \
    "$notes_url?per_page=100" || true)

  if [[ "$http_status" != "200" ]]; then
    echo "WARNING: could not list MR notes (HTTP $http_status); skipping sticky update." >&2
    cat "$list_response" >&2
    echo >&2
    rm -f "$list_response"
    return 0
  fi

  # Same marker + same `startswith` match as the GitHub adapter, so the two
  # produce an identical-looking comment and neither can orphan the other's.
  existing_id=$(jq -r --arg m "$SC_MARKER" \
    '[.[] | select(.body != null and (.body | startswith($m))) | .id] | first // empty' \
    "$list_response")
  rm -f "$list_response"
  payload=$(jq -n --arg body "$body" '{body: $body}')

  if [[ -n "$existing_id" ]]; then
    echo "Editing existing MR note $existing_id"
    _sc_gl_curl PUT "$notes_url/$existing_id" "$payload" >/dev/null
  else
    echo "Creating new MR note"
    _sc_gl_curl POST "$notes_url" "$payload" >/dev/null
  fi
}
