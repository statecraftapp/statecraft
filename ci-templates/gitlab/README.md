# Statecraft PR review on GitLab

The GitLab counterpart to the `statecraftapp/statecraft/.github/actions/pr-review` GitHub Action.
Same feature, same server, same sticky-comment behaviour — a preview link per
journey your merge request touches.

## Setup

1. **Mint a workspace API token** in Statecraft (workspace Settings → API
   tokens) with the `pr-review:run` scope. Add it as a **masked** CI/CD variable
   named `STATECRAFT_TOKEN`.

2. **Create a token that can write merge-request notes** and add it as a masked
   CI/CD variable named `STATECRAFT_GITLAB_TOKEN`.

   On **GitLab 19.2 or later**, generate a **fine-grained personal access
   token**: set *Group and project access* to this project alone, and give it
   exactly

   ```
   Work Item: Read, Create, Update
   ```

   That is the whole of what the job does — list the notes on the merge request,
   then create or edit one. It needs no repository access at all; the clone is
   the runner's own `CI_JOB_TOKEN`.

   On **older GitLab**, fine-grained tokens are beta (18.10–19.1) or absent, and
   the narrowest thing that works is a token with the `api` scope — account-wide
   on a personal token, so prefer a machine/bot account. Project and group access
   tokens are scoped properly but are Premium/Ultimate on gitlab.com.

   This step has no GitHub equivalent, and it isn't an oversight: GitLab's
   built-in `CI_JOB_TOKEN` can clone the repository but **cannot post
   merge-request notes** — even with fine-grained job-token permissions, which
   expose merge requests read-only. GitHub's `${{ github.token }}` can comment
   out of the box. So the sticky note needs a real token, and the job fails
   loudly at startup rather than silently skipping the comment if one isn't set.

3. **Connect GitLab to Statecraft** under Account → Integrations, as the same
   user who minted the workspace token. The server resolves that user's
   credential to clone the project and read the MR, so a fine-grained token
   there needs `Code: Download` and `Merge Request: Read` — and nothing more.
   This is a *separate* credential from step 2's: that one is the CI job's, this
   one is Statecraft's.

4. **Add your server's address** as a CI/CD variable named
   `STATECRAFT_BASE_URL`. Use the editor address, for example
   `https://editor.statecraft.example.com`. It has no default, so the job
   stops at startup without it.

5. **Include the template** in `.gitlab-ci.yml`:

   ```yaml
   include:
     - remote: 'https://raw.githubusercontent.com/statecraftapp/statecraft/v3/ci-templates/gitlab/statecraft-pr-review.yml'
   ```

6. Set `slug:` and `install.packageManager` (for example `pnpm@9.15.0`, `npm`,
   or `yarn`, unless `package.json` already sets `packageManager`) in
   `statecraft.yaml`. Override the slug with `STATECRAFT_DESIGN_SYSTEM` if
   preferred, or set `STATECRAFT_MANIFEST` (for example
   `packages/ui/statecraft.yaml`) when `statecraft.yaml` sits in a subfolder.

## Things worth knowing

- **`GIT_DEPTH: 0` is strongly recommended, and it saves time rather than
  preventing wrong answers.** The runner computes `git diff base...head` locally
  to decide whether the design system needs rebuilding. GitLab gives new
  projects a default depth of 20, so a merge request that has diverged further
  than that won't have the base commit in the clone — `git diff` then *errors*
  rather than returning nothing, and the runner fails safe by building the
  design system anyway. The cost is a few needless minutes per pipeline, not a
  stale preview.
- **Only `merge_request_event` pipelines work.** A branch pipeline carries no
  `CI_MERGE_REQUEST_*` variables at all.
- **Self-managed GitLab works.** The host is derived from `CI_API_V4_URL`, so
  there's no second variable to keep in sync. Your Statecraft server must be
  able to reach it over HTTPS.
- This template and the scripts it fetches are served directly from
  `statecraftapp/statecraft` at `STATECRAFT_SCRIPTS_REF` (default `v3`, or pin
  a release tag). Both hosts run the identical mint → publish → POST → poll →
  comment spine; only the host adapter differs.
