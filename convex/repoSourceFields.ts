// The `git` arm of every `repoSource` (issue #207), factored out so the run
// kinds and design systems that carry one can't drift apart.
//
// `kind` grows an arm instead of gaining a `provider` sibling. `kind` is
// already the source discriminator (`github` | `folder` | `local`) and it is
// what every consumer switches on (five worker files, both import forms, the
// credential resolvers). Bolting an orthogonal `provider` onto the github arm
// would mean a row reading `kind: 'github', provider: 'gitlab'`, and every
// existing `kind === 'github'` check would silently start meaning two different
// things depending on which file you're in. So:
//
//   'github' → the GitHub App installation path. Meaning unchanged. Every
//              pre-#207 row is still exactly this, still validates, still takes
//              the identical code path. No migration.
//   'git'    → a credential-holding remote host (gitConnections). GitLab,
//              self-hosted GitLab, Gitea, Bitbucket, anything HTTPS.
//   'folder' → served from the user's machine over the #223 relay.
//   'local'  → the dormant daemon-resident-agent arm.
//
// All fields here are optional, so adding them to a table's existing
// `v.object({...})` validates every stored row unchanged.

import { v } from '../server/runtime/values';

export const gitRepoSourceFields = {
  // Set only for kind: 'git'. Canonical host: `host`, `host:port`,
  // `http://host[:port]`, or in Local mode `ssh://user@host[:port]`.
  // `lib/ssrfGuard.normalizeGitHost` produces it, `checkGitHostForSsrf`
  // authorizes it, and the worker re-checks it with DNS before spawning `git`.
  host: v.optional(v.string()),
  // Set only for kind: 'git'. The repo path on that host. Unlike the `repo`
  // field on the github arm, this may contain slashes: a GitLab nested group is
  // `group/subgroup/project`. Parsed by `lib/repoPath.parseRepoPath`.
  repoPath: v.optional(v.string()),
  // Set only for kind: 'git'. Which API dialect the host speaks, when it speaks
  // one at all. 'generic' is clone-only.
  gitProvider: v.optional(v.union(v.literal('gitlab'), v.literal('generic'))),
  // Set only for kind: 'git'. The credential to resolve. Held by id rather than
  // re-derived from (userId, host) so that deleting a connection can't silently
  // re-point an in-flight run at a different one.
  connectionId: v.optional(v.id('gitConnections')),
} as const;
