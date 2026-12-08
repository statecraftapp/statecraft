#!/usr/bin/env bash
set -euo pipefail

# Stand up the GitLab-side fixtures that TEST_REGISTRY.md §2.0 P-D and §2.3
# depend on, so "run the #207 registry" starts from one command instead of
# forty minutes of clicking.
#
# Everything here is `glab api` + `git`. There is deliberately nothing
# Statecraft-shaped in it: the registry rows are *triggered* from Statecraft
# (or its CLI) and only *asserted* against GitLab, so this script builds the
# half a terminal can build and stops.
#
# What it cannot do, and why — both are one-time browser acts on gitlab.com:
#
#   * The `api`-scoped personal access token (P-C). `glab token create
#     --user @me` and `POST /user/personal_access_tokens` are both capped at
#     the `k8s_proxy` / `self_rotate` scopes for non-administrators; the
#     unrestricted create endpoint is admin-only, which nobody is on
#     gitlab.com. User Settings → Access tokens.
#   * The OAuth application (P-E). The Applications API is documented
#     instance-wide and admin-only — "you cannot use this API to manage group
#     applications or individual user applications". User Settings →
#     Applications.
#
# This script refuses to start without the first of those, and never touches
# the second.
#
# Usage:
#   scripts/gitlab-fixtures.sh                    # create everything
#   scripts/gitlab-fixtures.sh --dry-run          # print, change nothing
#   scripts/gitlab-fixtures.sh --only groups --only projects
#   scripts/gitlab-fixtures.sh --teardown         # delete the root group
#
# Options:
#   --namespace <path>   Root group path (default: statecraft-test). May be
#                        nested — `--namespace statecraftapp/statecraft-test`
#                        creates the fixtures as a subtree of a group you
#                        already own, which is what gitlab.com's cap on
#                        top-level groups for unverified accounts requires.
#   --host <hostname>    GitLab host (default: gitlab.com)
#   --source <dir>       Repo to seed the projects from
#                        (default: ~/statecraft-demos/demo-bazaar)
#   --only <fixture>     Repeatable. One of:
#                          groups projects seed mr-rename mr-truncation
#                          divergence variables
#   --dry-run            Print what would happen.
#   --teardown           Delete the root group (cascades every project).
#
# Environment:
#   GITLAB_TOKEN                    Used for `git push`. Falls back to the
#                                   token glab has stored for --host.
#   STATECRAFT_GITLAB_TOKEN_VALUE   Written as the masked CI variable of the
#                                   same name. Omit to skip that one variable
#                                   (P10 wants the missing-variable case too).

HOST="${GITLAB_HOST:-gitlab.com}"
ROOT_GROUP="statecraft-test"
SUB_GROUP="nested"
SOURCE_REPO="${HOME}/statecraft-demos/demo-bazaar"
DRY_RUN=0
TEARDOWN=0
# Space-delimited rather than an array: macOS still ships bash 3.2, where
# ${#arr[@]} on an empty array trips `set -u`.
ONLY=""

# The truncation fixture has to make `raw_diffs` come back genuinely incomplete
# — files silently absent — which is the case `assessDiffCoverage` exists to
# catch and P16 exists to prove.
#
# **120 one-line files does not do it, measured 2026-07-22.** gitlab.com
# returned all 120 with `changes_count: "120"` (a string, but an exact one), so
# the fixture proved the opposite of what it was written for.
#
# **The docs predicted this wrongly twice. These numbers are measured.**
# `/development/merge_request_concepts/diffs/` documents two tiers — soft
# (`safe_max_files` 100 / `safe_max_lines` 5,000 / `safe_max_bytes` 500 KB,
# which collapse files in the UI) and hard (`max_files` 1,000 / `max_lines`
# 50,000 / `max_bytes` 5 MB, past which "no more files are rendered at all").
# Neither tier describes what gitlab.com actually did, 2026-07-22:
#
#   120 files x 1 line       changes_count "120"    raw_diffs: 120 files, whole
#   1,001 files x 1 line     changes_count "1001"   raw_diffs: 1,001, whole
#                                                   ^ past max_files. Still exact.
#   120 files x 2,500 lines  changes_count "39+"    raw_diffs: 120 files, whole
#   (11.5 MB)                                       ^ 11.5 MB of diff returned
#
# Two things fall out, and both contradict what was written here before:
#
#   1. The `"<n>+"` suffix keys on diff SIZE, not on a file count, and the
#      number is how many files GitLab persisted before the stored diff
#      overflowed — 39, not 100. Nothing in the pipeline may key on 100.
#   2. `raw_diffs` NEVER truncated. Not past 1,000 files, not at 11.5 MB. It
#      recomputes from git; `changes_count` reports the persisted MR diff. They
#      are different sources and they disagree, which is the whole reason
#      `assessDiffCoverage` treats an approximate count as "cannot confirm"
#      rather than as "truncated".
#
# So the defaults below are the smallest shape that reproduces the case the
# code actually has a branch for — an approximate `changes_count` — and P16
# is that assertion. A genuinely truncated `raw_diffs` remains unreproduced;
# if you go looking for it, bisect from here rather than from the docs:
#   TRUNCATION_FILES=1001 TRUNCATION_LINES=500 scripts/gitlab-fixtures.sh --only mr-truncation
TRUNCATION_FILES="${TRUNCATION_FILES:-120}"
TRUNCATION_LINES="${TRUNCATION_LINES:-2500}"
# GitLab's default CI clone depth is 20 — not 1, which is what the registry
# used to assume. Diverging by more than that is what actually puts the merge
# base outside a default shallow clone (P11).
DIVERGENCE_COMMITS=25

# A 1x1 PNG. The point is only that git sees NUL bytes and reports it as
# `Binary files differ`, which is the arm of parseDiffFiles P7 is betting on.
PNG_B64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

log()  { printf '\033[36m▸\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*" >&2; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --namespace) ROOT_GROUP="$2"; shift 2 ;;
    --host)      HOST="$2"; shift 2 ;;
    --source)    SOURCE_REPO="$2"; shift 2 ;;
    --only)      ONLY="$ONLY $2"; shift 2 ;;
    --dry-run)   DRY_RUN=1; shift ;;
    --teardown)  TEARDOWN=1; shift ;;
    -h|--help)   sed -n '3,60p' "$0"; exit 0 ;;
    *)           die "unknown option: $1" ;;
  esac
done

wants() {
  [[ -z "$ONLY" ]] && return 0
  case " $ONLY " in *" $1 "*) return 0 ;; esac
  return 1
}

# glab resolves --repo against its default host; pinning it here lets every
# call below pass a bare group/subgroup/project path.
export GITLAB_HOST="$HOST"

api() {
  if [[ $DRY_RUN -eq 1 && "${1:-}" == "--method" ]]; then
    echo "    would: glab api --hostname $HOST $*" >&2
    echo '{}'
    return 0
  fi
  glab api --hostname "$HOST" "$@"
}

# Read-only probes must run even under --dry-run, or every ensure_* below
# reports "would create" for things that already exist.
probe() { glab api --hostname "$HOST" "$@" 2>/dev/null; }

enc() { printf '%s' "$1" | sed 's|/|%2F|g'; }

run() {
  if [[ $DRY_RUN -eq 1 ]]; then echo "    would: $*"; return 0; fi
  "$@"
}

# ---------------------------------------------------------------- preflight

preflight() {
  command -v glab >/dev/null || die "glab not installed — brew install glab"
  command -v jq   >/dev/null || die "jq not installed — brew install jq"
  command -v git  >/dev/null || die "git not installed"
  command -v openssl >/dev/null || die "openssl not installed"

  glab auth status --hostname "$HOST" >/dev/null 2>&1 \
    || die "not authenticated — run: glab auth login --hostname $HOST"

  local me
  me="$(probe user | jq -r '.username // empty')" \
    || die "GET /user failed against $HOST"
  [[ -n "$me" ]] || die "GET /user returned no username — is the token valid?"

  # If glab is holding a PAT we can check the scope directly, which is worth
  # doing: every write below fails halfway through without `api`, and the
  # first failure looks like a permissions bug in Statecraft rather than a
  # setup mistake. An OAuth-authenticated glab has no such endpoint, so a
  # miss here is a warning, not a stop.
  #
  # A **fine-grained** token (GitLab 19.2+) reports `granular_scopes` instead of
  # `scopes` and would read as an empty scope list here. This script isn't the
  # place for one — it creates groups, projects, merge requests and CI variables
  # across a whole namespace, which is what `api` is for — so say that rather
  # than dying with "token scopes are []", which points at nothing.
  local self scopes
  self="$(probe personal_access_tokens/self 2>/dev/null || true)"
  scopes="$(printf '%s' "$self" | jq -r '.scopes // [] | join(",")' 2>/dev/null || true)"
  if [[ -n "$scopes" ]]; then
    [[ ",$scopes," == *",api,"* ]] \
      || die "token scopes are [$scopes] — this script needs 'api'. Mint one at https://$HOST/-/user_settings/personal_access_tokens (P-C; it cannot be minted from a terminal)."
  elif [[ "$(printf '%s' "$self" | jq -r 'has("granular_scopes")' 2>/dev/null || echo false)" == "true" ]]; then
    die "this looks like a fine-grained token. The fixture script needs a classic 'api'-scoped one — it creates groups, projects, merge requests and CI variables. Save the fine-grained tokens for connecting Statecraft itself (P-C)."
  else
    warn "couldn't read token scopes (OAuth session?) — assuming 'api'"
  fi

  ok "authenticated to $HOST as $me"
}

push_token() {
  if [[ -n "${GITLAB_TOKEN:-}" ]]; then printf '%s' "$GITLAB_TOKEN"; return 0; fi
  local t
  t="$(glab config get --host "$HOST" auth_token 2>/dev/null || true)"
  [[ -z "$t" ]] && t="$(glab config get --host "$HOST" token 2>/dev/null || true)"
  [[ -n "$t" ]] || die "no token for git push — set GITLAB_TOKEN"
  printf '%s' "$t"
}

# ------------------------------------------------------------------- groups

ensure_group() {   # ensure_group <full/path> <name> [parent-full-path]
  local full="$1" name="$2" parent="${3:-}"
  local existing
  existing="$(probe "groups/$(enc "$full")" | jq -r '.id // empty' || true)"
  if [[ -n "$existing" ]]; then ok "group $full ($existing)"; return 0; fi

  local args=(--method POST groups -f "name=$name" -f "path=${full##*/}" -f visibility=public)
  if [[ -n "$parent" ]]; then
    local pid
    # `|| true`, like the probe above: `set -o pipefail` turns a 404 from a
    # not-yet-created parent into a script-killing exit rather than an empty
    # id, which under --dry-run (where nothing gets created) killed every run
    # after the first group.
    pid="$(probe "groups/$(enc "$parent")" | jq -r '.id // empty' || true)"
    if [[ -z "$pid" ]]; then
      # Real runs create parents before children, so an unresolvable parent
      # means the group genuinely isn't there — say which one, rather than
      # POSTing `parent_id=` and letting GitLab answer with a top-level group
      # nobody asked for (or a 403 from the top-level cap).
      if [[ $DRY_RUN -eq 1 ]]; then
        echo "    would: resolve parent $parent (doesn't exist yet)"
      else
        die "parent group $parent doesn't exist — create it first, or drop it from --namespace"
      fi
    fi
    args+=(-F "parent_id=$pid")
  fi
  log "creating group $full"
  api "${args[@]}" >/dev/null
}

# The root group may itself be nested (`statecraftapp/statecraft-test`), and on
# gitlab.com it usually has to be: GitLab caps how many TOP-LEVEL groups an
# unverified account can create, and refuses past the cap with a bare
# `{"message":"403 Forbidden"}` while `GET /user` still reports
# `can_create_group: true`. That is indistinguishable from a token-permissions
# problem, and it sent this script's first run chasing the wrong thing.
# Subgroups are not capped, so nesting under a group that already exists
# sidesteps it without verifying an identity.
#
# Teardown stays safe under nesting: `DELETE /groups/<parent>%2F<root>` removes
# the fixture subtree and leaves the parent — which is what makes it fine for
# the parent to also own the OAuth application.
fixture_groups() {
  local root_parent=""
  [[ "$ROOT_GROUP" == */* ]] && root_parent="${ROOT_GROUP%/*}"
  ensure_group "$ROOT_GROUP" "${ROOT_GROUP##*/}" "$root_parent"
  ensure_group "$ROOT_GROUP/$SUB_GROUP" "$SUB_GROUP" "$ROOT_GROUP"
}

# ----------------------------------------------------------------- projects

# P-D wants three shapes, and the nesting is the point: `group/subgroup/project`
# is what exercises the URL-encoded project id (a%2Fb%2Fc) through every
# parser at once — N6, G15, P5.
PROJ_PUB="$ROOT_GROUP/pub-demo"
PROJ_PRIV=""
PROJ_BAZAAR=""

resolve_paths() {
  PROJ_PUB="$ROOT_GROUP/pub-demo"
  PROJ_PRIV="$ROOT_GROUP/$SUB_GROUP/priv-demo"
  PROJ_BAZAAR="$ROOT_GROUP/$SUB_GROUP/bazaar-mirror"
}

ensure_project() {  # ensure_project <full/path> <visibility>
  local full="$1" vis="$2"
  local existing
  existing="$(probe "projects/$(enc "$full")" | jq -r '.id // empty' || true)"
  if [[ -n "$existing" ]]; then ok "project $full ($existing)"; return 0; fi

  local ns="${full%/*}" leaf="${full##*/}" nsid
  nsid="$(probe "groups/$(enc "$ns")" | jq -r '.id // empty' || true)"
  if [[ -z "$nsid" ]]; then
    # Under --dry-run the groups above were never actually created, so this is
    # the expected state rather than a mistake — reporting it as a failure made
    # a clean dry-run impossible on a namespace that doesn't exist yet, which
    # is the only time anyone dry-runs this.
    [[ $DRY_RUN -eq 1 ]] && { echo "    would: create project $full (namespace $ns pending)"; return 0; }
    die "namespace $ns doesn't exist — run --only groups first"
  fi

  log "creating project $full ($vis)"
  api --method POST projects \
    -f "name=$leaf" -f "path=$leaf" -F "namespace_id=$nsid" -f "visibility=$vis" >/dev/null
}

fixture_projects() {
  resolve_paths
  ensure_project "$PROJ_PUB"    public
  ensure_project "$PROJ_PRIV"   private
  ensure_project "$PROJ_BAZAAR" private
}

# --------------------------------------------------------------------- seed

WORK=""
cleanup() { [[ -n "$WORK" && -d "$WORK" ]] && rm -rf "$WORK"; }
trap cleanup EXIT

# One seed tree, three pushes. The projects need real content or a journey
# import against them reads nothing and every §2.1 row is vacuous; demo-bazaar
# carries statecraft.yaml + a design system, which is also what G23 and P15
# want.
build_seed_tree() {
  [[ -d "$SOURCE_REPO" ]] || die "source repo not found: $SOURCE_REPO (pass --source)"
  WORK="$(mktemp -d)"
  local seed="$WORK/seed"
  log "building seed tree from $SOURCE_REPO"
  if [[ $DRY_RUN -eq 1 ]]; then echo "    would: copy $SOURCE_REPO → $seed, git init, commit"; mkdir -p "$seed"; return 0; fi

  mkdir -p "$seed"
  # Tracked files only, one commit: node_modules stays out, and the
  # divergence fixture's arithmetic stays legible.
  git -C "$SOURCE_REPO" archive --format=tar HEAD | tar -x -C "$seed"
  git -C "$seed" init -q -b main
  git -C "$seed" add -A
  git -C "$seed" -c user.email=fixtures@statecraft.test -c user.name=fixtures \
    commit -qm "Seed from demo-bazaar"
}

has_commits() {   # has_commits <project/full/path>
  local full="$1"
  [[ -n "$(probe "projects/$(enc "$full")/repository/commits?per_page=1" \
    | jq -r '.[0].id // empty' 2>/dev/null || true)" ]]
}

# Once a project is seeded, the REMOTE is the source of truth. `build_seed_tree`
# makes a fresh root commit every time it runs, so a second seeding push shares
# no history with what's already there — a genuine force push, which GitLab
# refuses on `main` because seeding it created a protected branch. Cloning
# instead keeps the branch fixtures' merge base real, which is what the MRs need
# to show a diff at all.
clone_seed() {   # clone_seed <project/full/path>
  local full="$1" token
  token="$(push_token)"
  WORK="$(mktemp -d)"
  log "cloning $full (already seeded)"
  if [[ $DRY_RUN -eq 1 ]]; then echo "    would: git clone $full → $WORK/seed"; mkdir -p "$WORK/seed"; return 0; fi
  git clone -q "https://oauth2:${token}@${HOST}/${full}.git" "$WORK/seed"
}

# The one entry point: clone what exists, build what doesn't.
ensure_seed_tree() {
  [[ -n "${WORK:-}" && -d "${WORK}/seed" ]] && return 0
  resolve_paths
  if has_commits "$PROJ_BAZAAR"; then clone_seed "$PROJ_BAZAAR"; else build_seed_tree; fi
}

push_seed() {   # push_seed <project/full/path>
  local full="$1" token
  # Seeding is a one-time act. Re-pushing an unrelated tree over a protected
  # `main` is both rejected and wrong, so skip a project that already has
  # history rather than trying to overwrite it.
  if has_commits "$full"; then ok "$full already seeded"; return 0; fi
  token="$(push_token)"
  log "seeding $full"
  if [[ $DRY_RUN -eq 1 ]]; then echo "    would: git push → $full"; return 0; fi
  git -C "$WORK/seed" push -q \
    "https://oauth2:${token}@${HOST}/${full}.git" main:main
}

fixture_seed() {
  resolve_paths
  ensure_seed_tree
  push_seed "$PROJ_PUB"
  push_seed "$PROJ_PRIV"
  push_seed "$PROJ_BAZAAR"
}

# ------------------------------------------------------------- merge requests

ensure_seed_clone() { ensure_seed_tree; }

open_mr() {   # open_mr <project> <source-branch> <title>
  local full="$1" branch="$2" title="$3"
  local existing
  existing="$(probe "projects/$(enc "$full")/merge_requests?source_branch=$branch&state=opened" \
    | jq -r '.[0].iid // empty' || true)"
  if [[ -n "$existing" ]]; then ok "MR !$existing already open from $branch"; return 0; fi
  log "opening MR from $branch"
  # REST, not `glab mr create`. The porcelain command resolves the project from
  # the *local* repository's git remotes even when given --repo, so run from
  # inside this checkout it reports "None of the git remotes ... point to a
  # known GitLab host. Configured remotes: github.com" and stops. The endpoint
  # takes the project explicitly, which is what every other call here does.
  api --method POST "projects/$(enc "$full")/merge_requests" \
    -f "source_branch=$branch" \
    -f "target_branch=main" \
    -f "title=$title" \
    -f "description=Fixture for TEST_REGISTRY.md §2.3." >/dev/null
}

push_branch() {   # push_branch <project> <branch>
  local full="$1" branch="$2" token
  token="$(push_token)"
  if [[ $DRY_RUN -eq 1 ]]; then echo "    would: git push $branch → $full"; return 0; fi
  git -C "$WORK/seed" push -q --force \
    "https://oauth2:${token}@${HOST}/${full}.git" "$branch:$branch"
}

# P7 is the bet the whole of Phase 3 rests on: GitLab's /raw_diffs must parse
# to the same shape GitHub's diff does. A diff that parses to zero files
# surveys nothing and reports "no journeys affected", which reads exactly like
# a correct answer — so the fixture deliberately includes the two file kinds
# most likely to break a unified-diff parser.
fixture_mr_rename() {
  resolve_paths; ensure_seed_clone
  local br=fixture/diff-shapes
  if [[ $DRY_RUN -eq 0 ]]; then
    local s="$WORK/seed"
    git -C "$s" checkout -q -B "$br" main
    # Rename something build-inert. The parser doesn't care what kind of file
    # moved, but P4/P15 build this same MR head — renaming src/App.tsx out
    # from under the manifest would fail those rows for an unrelated reason.
    local victim
    victim="$(git -C "$s" ls-files 'README.md' '*.md' 'public/*' | head -1)"
    [[ -n "$victim" ]] || die "no build-inert file found in the seed tree to rename"
    git -C "$s" mv "$victim" "${victim%.*}.renamed.${victim##*.}"
    # Two ordinary modifications, so the parser has plain hunks either side
    # of the awkward ones.
    local i=0 f
    while read -r f; do
      printf '\n// fixture: TEST_REGISTRY P7\n' >> "$s/$f"
      i=$((i + 1)); [[ $i -ge 2 ]] && break
    done < <(git -C "$s" ls-files '*.tsx' '*.ts' | tail -n +2)
    mkdir -p "$s/assets"
    printf '%s' "$PNG_B64" | openssl base64 -d -A > "$s/assets/fixture-binary.png"
    git -C "$s" add -A
    git -C "$s" -c user.email=fixtures@statecraft.test -c user.name=fixtures \
      commit -qm "Rename, modify and add a binary — diff-shape fixture"
  fi
  push_branch "$PROJ_BAZAAR" "$br"
  open_mr "$PROJ_BAZAAR" "$br" "Diff shapes: rename + binary + plain hunks"
}

# P16: past GitLab's MR diff limits /raw_diffs "returns limited results" — a
# well-formed, cleanly-parsing, *partial* diff. assessDiffCoverage catches it
# by comparing parsed files against the reported count and by treating the
# "100+" changes_count suffix as proof on its own; neither can be exercised
# without an MR that actually crosses the limit.
fixture_mr_truncation() {
  resolve_paths; ensure_seed_clone
  local br=fixture/truncated-diff
  if [[ $DRY_RUN -eq 0 ]]; then
    local s="$WORK/seed" i
    git -C "$s" checkout -q -B "$br" main
    mkdir -p "$s/src/fixture-bulk"
    local j
    for ((i = 1; i <= TRUNCATION_FILES; i++)); do
      # Each file is TRUNCATION_LINES long so the collection blows GitLab's
      # 50,000-line hard limit rather than only its 100-file *soft* one — see
      # the two-tier note beside TRUNCATION_FILES. One line per statement, all
      # distinct, so nothing dedupes or compresses the diff down again.
      {
        for ((j = 1; j <= TRUNCATION_LINES; j++)); do
          printf 'export const bulk%03d_%04d = %d;\n' "$i" "$j" "$((i * 100000 + j))"
        done
      } > "$s/src/fixture-bulk/bulk$i.ts"
    done
    git -C "$s" add -A
    git -C "$s" -c user.email=fixtures@statecraft.test -c user.name=fixtures \
      commit -qm "Add $TRUNCATION_FILES files x $TRUNCATION_LINES lines — diff-limit fixture"
  fi
  push_branch "$PROJ_BAZAAR" "$br"
  open_mr "$PROJ_BAZAAR" "$br" \
    "Diff limits: ${TRUNCATION_FILES} files x ${TRUNCATION_LINES} lines ($((TRUNCATION_FILES * TRUNCATION_LINES)) lines)"
}

# P11, rewritten: GitLab's default GIT_DEPTH is 20, so a merge base further
# back than that is missing from the clone and `git diff` *errors* — it does
# not quietly return empty. The row is confirming run.sh fails safe (warns,
# builds anyway), which needs a genuinely diverged target branch.
fixture_divergence() {
  resolve_paths; ensure_seed_clone
  local br=fixture/diverged
  if [[ $DRY_RUN -eq 0 ]]; then
    local s="$WORK/seed" i
    git -C "$s" checkout -q -B "$br" main
    # The commits go on the SOURCE branch, not main. What has to fall outside a
    # depth-20 clone is the MR's *merge base* — and the merge base is reachable
    # from the source ref GitLab checks out. Advancing main leaves the base as
    # the source's direct parent (1 commit back), always in the clone; the diff
    # then computes fine and the fail-safe never fires. Proven 2026-07-23: a
    # target-advanced fixture gave `needs_build=false`, a source-diverged one
    # gave `fatal: Invalid symmetric difference` → `failing safe to build`. So
    # put >20 commits ON THE SOURCE, and leave main where it is.
    for ((i = 1; i <= DIVERGENCE_COMMITS; i++)); do
      printf 'divergence %d\n' "$i" >> "$s/DIVERGENCE.md"
      git -C "$s" add DIVERGENCE.md
      git -C "$s" -c user.email=fixtures@statecraft.test -c user.name=fixtures \
        commit -qm "Diverge source ($i/$DIVERGENCE_COMMITS)"
    done
  fi
  push_branch "$PROJ_BAZAAR" "$br"
  open_mr "$PROJ_BAZAAR" "$br" "Diverged >${DIVERGENCE_COMMITS} commits from target"
}

# ---------------------------------------------------------------- variables

fixture_variables() {
  resolve_paths
  # P-J: stage the adapter on a branch of the public mirror rather than moving
  # the v2 tag, which would hand the refactored run.sh to every existing
  # GitHub consumer before P3 has been run.
  log "setting STATECRAFT_SCRIPTS_REF on $PROJ_BAZAAR"
  if [[ $DRY_RUN -eq 0 ]]; then
    glab variable set STATECRAFT_SCRIPTS_REF --repo "$PROJ_BAZAAR" \
      --value gitlab-test >/dev/null 2>&1 \
      || glab variable update STATECRAFT_SCRIPTS_REF --repo "$PROJ_BAZAAR" \
         --value gitlab-test >/dev/null
  fi

  if [[ -n "${STATECRAFT_GITLAB_TOKEN_VALUE:-}" ]]; then
    log "setting STATECRAFT_GITLAB_TOKEN (masked) on $PROJ_BAZAAR"
    if [[ $DRY_RUN -eq 0 ]]; then
      glab variable set STATECRAFT_GITLAB_TOKEN --repo "$PROJ_BAZAAR" \
        --masked --value "$STATECRAFT_GITLAB_TOKEN_VALUE" >/dev/null 2>&1 \
        || glab variable update STATECRAFT_GITLAB_TOKEN --repo "$PROJ_BAZAAR" \
           --masked --value "$STATECRAFT_GITLAB_TOKEN_VALUE" >/dev/null
    fi
  else
    warn "STATECRAFT_GITLAB_TOKEN_VALUE unset — leaving the variable absent (this IS row P10's setup)"
  fi
}

# ----------------------------------------------------------------- teardown

do_teardown() {
  log "deleting group $ROOT_GROUP and everything under it"
  if [[ $DRY_RUN -eq 1 ]]; then echo "    would: DELETE /groups/$(enc "$ROOT_GROUP")"; return 0; fi
  glab api --hostname "$HOST" --method DELETE "groups/$(enc "$ROOT_GROUP")" >/dev/null
  ok "requested deletion — GitLab may schedule rather than remove immediately"
}

# --------------------------------------------------------------------- main

preflight

if [[ $TEARDOWN -eq 1 ]]; then do_teardown; exit 0; fi

# `wants X && fixture_X` would trip `set -e` on every skipped fixture.
if wants groups;        then fixture_groups;        fi
if wants projects;      then fixture_projects;      fi
if wants seed;          then fixture_seed;          fi
if wants mr-rename;     then fixture_mr_rename;     fi
if wants mr-truncation; then fixture_mr_truncation; fi
if wants divergence;    then fixture_divergence;    fi
if wants variables;     then fixture_variables;     fi

resolve_paths
echo
ok "fixtures ready on $HOST"
cat <<EOF

  public          https://$HOST/$PROJ_PUB
  private nested  https://$HOST/$PROJ_PRIV
  bazaar mirror   https://$HOST/$PROJ_BAZAAR

Next, and neither can be scripted (see the header):

  P-C  an api-scoped PAT      https://$HOST/-/user_settings/personal_access_tokens
  P-E  an OAuth application   https://$HOST/-/user_settings/applications

Check the P7 bet before spending a single agent credit — the diff must carry
the rename and the binary:

  glab api "projects/$(enc "$PROJ_BAZAAR")/merge_requests/<iid>/raw_diffs" | grep '^diff --git'
EOF
