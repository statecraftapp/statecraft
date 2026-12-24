// Assertions for the two modules that stand between user-supplied repo
// coordinates and something dangerous:
//
//   - `backend/lib/ssrfGuard.ts` — a host that becomes a `fetch` or a `git clone`
//     on the Fly worker's network, where cloud metadata and internal `.flycast`
//     services are reachable.
//   - `backend/lib/repoPath.ts` — a path that becomes `git` argv and REST URL
//     segments.
//
// Both are dependency-free so the worker can import them across the package
// boundary; both are imported here from their real location, so these
// assertions cover exactly the code that ships.
//
// There is no test framework in this repo, so this follows the
// `scripts/check-*.ts` convention: `npm run check-repo-guards`, non-zero exit on
// any failure.

import fs from 'node:fs';
import path from 'node:path';

import {
  checkGitHostForSsrf,
  checkUrlForSsrf,
  gitHostBaseUrl,
  gitHostName,
  gitHostOptions,
  isPrivateHost,
  normalizeGitHost,
  privateHostsAllowed,
} from '../backend/lib/ssrfGuard';
import {
  githubOwnerOf,
  parseOwnerRepo,
  parseRepoPath,
} from '../backend/lib/repoPath';
import {
  buildCloneUrl,
  describeGitlabPermissions,
  gitlabPermissionsFor,
  missingGitlabPermissions,
  parseGitlabTokenSelf,
  userinfoUserFor,
} from '../backend/lib/repoCredential';
import {
  parseLsRefs,
  parseRefAdvertisement,
  speaksV2,
} from '../backend/lib/refAdvertisement';
import { prReviewProviderKey } from '../backend/lib/prReviewKey';

let failures = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) return;
  failures++;
  console.error(`  ✗ ${label}\n      expected ${e}\n      got      ${a}`);
}

function blocked(label: string, host: string, reason: string): void {
  const res = checkGitHostForSsrf(host);
  check(`${label} (${host})`, { ok: res.ok, reason: res.reason }, { ok: false, reason });
}

function allowed(host: string): void {
  const res = checkGitHostForSsrf(host);
  check(`allows ${host}`, { ok: res.ok, reason: res.reason }, { ok: true, reason: undefined });
}

console.log('checkGitHostForSsrf — must block:');
// Cloud metadata: the single highest-value SSRF target on any cloud host.
blocked('AWS/GCP metadata IP', '169.254.169.254', 'private_host');
blocked('GCP metadata name', 'metadata.google.internal', 'private_host');
blocked('bare metadata name', 'metadata', 'private_host');
// Loopback + internal names.
blocked('loopback name', 'localhost', 'private_host');
blocked('loopback subdomain', 'foo.localhost', 'private_host');
blocked('mDNS', 'printer.local', 'private_host');
blocked('internal TLD', 'redis.internal', 'private_host');
blocked('Fly internal', '169.254.0.1', 'private_host');
// RFC1918 + CGNAT + loopback literals.
blocked('10/8', '10.0.0.1', 'private_host');
blocked('172.16/12', '172.20.1.1', 'private_host');
blocked('192.168/16', '192.168.1.1', 'private_host');
blocked('127/8', '127.0.0.1', 'private_host');
blocked('0/8', '0.0.0.0', 'private_host');
blocked('CGNAT', '100.64.0.1', 'private_host');
// IPv6, including the mapped forms `new URL()` normalizes to hex.
blocked('IPv6 loopback', '[::1]', 'private_host');
blocked('IPv6 unspecified', '[::]', 'private_host');
blocked('IPv6 ULA', '[fd00::1]', 'private_host');
blocked('IPv6 link-local', '[fe80::1]', 'private_host');
blocked('IPv4-mapped loopback', '[::ffff:127.0.0.1]', 'private_host');
blocked('IPv4-mapped RFC1918', '[::ffff:10.0.0.1]', 'private_host');
// Scheme and shape.
blocked('ftp scheme', 'ftp://gitlab.com', 'bad_scheme');
blocked('ssh without allowSsh', 'ssh://git@gitlab.com', 'bad_scheme');
blocked('credentials smuggled in', 'user@gitlab.com', 'not_a_url');
blocked('credentials smuggled into http', 'http://user@gitlab.com', 'not_a_url');
blocked('path smuggled in', 'gitlab.com/foo', 'not_a_url');
blocked('empty', '   ', 'no_host');

console.log('checkGitHostForSsrf — must allow:');
allowed('gitlab.com');
allowed('git.acme.com');
allowed('GitLab.com'); // case is normalized, not rejected
allowed('gitlab.example.com:443'); // explicit default port is fine
allowed('gitlab.example.com:8443'); // any port: self-hosted servers use them
allowed('http://gitlab.example.com'); // http: a self-hosted server may have no TLS
allowed('https://gitlab.example.com/'); // a typed scheme and trailing slash
allowed('192.0.2.10'); // TEST-NET-1 is public address space, so not ours to block
check(
  'allows ssh with allowSsh',
  checkGitHostForSsrf('ssh://git@github.com', { allowSsh: true }).ok,
  true,
);

console.log('normalizeGitHost:');
check('strips https', normalizeGitHost('https://GitLab.com'), 'gitlab.com');
check('strips trailing slash', normalizeGitHost('gitlab.com/'), 'gitlab.com');
check('strips trailing dot', normalizeGitHost('gitlab.com.'), 'gitlab.com');
check('drops :443', normalizeGitHost('gitlab.com:443'), 'gitlab.com');
check('keeps another port', normalizeGitHost('https://git.corp:8443'), 'git.corp:8443');
check('keeps http', normalizeGitHost('HTTP://Localhost:3000/'), 'http://localhost:3000');
check('drops http :80', normalizeGitHost('http://git.corp:80'), 'http://git.corp');
check('keeps ssh and its user', normalizeGitHost('ssh://git@GitHub.com:22'), 'ssh://git@github.com');
check('keeps an ssh port', normalizeGitHost('ssh://git@git.corp:2222'), 'ssh://git@git.corp:2222');
check('rejects empty', normalizeGitHost('  '), null);

console.log('stored git hosts:');
check('base URL, plain host', gitHostBaseUrl('gitlab.com'), 'https://gitlab.com');
check('base URL, port', gitHostBaseUrl('git.corp:8443'), 'https://git.corp:8443');
check('base URL, http', gitHostBaseUrl('http://localhost:3000'), 'http://localhost:3000');
check('base URL, ssh', gitHostBaseUrl('ssh://git@github.com'), 'ssh://git@github.com');
check('hostname of http host', gitHostName('http://localhost:3000'), 'localhost');
check('hostname of ssh host', gitHostName('ssh://git@git.corp:2222'), 'git.corp');

console.log('isPrivateHost (shared by both guards, and by the worker on resolved IPs):');
check('public IPv4', isPrivateHost('8.8.8.8'), false);
check('public host', isPrivateHost('gitlab.com'), false);
check('resolved private IPv4', isPrivateHost('10.1.2.3'), true);
check('unparseable IPv6 fails closed', isPrivateHost('[not:a:v6]'), true);

console.log('checkUrlForSsrf (Trace path) still behaves:');
check('blocks metadata URL', checkUrlForSsrf('http://169.254.169.254/latest/meta-data/').ok, false);
check('blocks redis port', checkUrlForSsrf('http://example.com:6379/').ok, false);
check('allows a normal site', checkUrlForSsrf('https://example.com/pricing').ok, true);
check('allows an odd public port', checkUrlForSsrf('https://example.com:8080/').ok, true);
check('rejects a non-http scheme', checkUrlForSsrf('file:///etc/passwd').ok, false);

console.log('allowPrivate (Local mode, or STATECRAFT_ALLOW_PRIVATE_HOSTS=true):');
const ALLOW = { allowPrivate: true };
check('trace allows localhost dev server', checkUrlForSsrf('http://localhost:3000/', ALLOW).ok, true);
check('trace allows a LAN address', checkUrlForSsrf('http://192.168.1.20:8080/', ALLOW).ok, true);
check('trace still blocks metadata IP', checkUrlForSsrf('http://169.254.169.254/latest/meta-data/', ALLOW).ok, false);
check('trace still blocks mapped metadata IP', checkUrlForSsrf('http://[::ffff:169.254.169.254]/', ALLOW).ok, false);
check('trace still blocks GCP metadata name', checkUrlForSsrf('http://metadata.google.internal/', ALLOW).ok, false);
check('trace still blocks redis port', checkUrlForSsrf('http://localhost:6379/', ALLOW).ok, false);
check('git allows an internal GitLab', checkGitHostForSsrf('gitlab.internal', ALLOW).ok, true);
check('git allows a private IP', checkGitHostForSsrf('10.0.0.5', ALLOW).ok, true);
check('git still blocks metadata IP', checkGitHostForSsrf('169.254.169.254', ALLOW).ok, false);
check('default still blocks localhost', checkUrlForSsrf('http://localhost:3000/').ok, false);
check('env: local mode allows', privateHostsAllowed({ LOCAL_SINGLE_USER: '1' }), true);
check('env: operator opt-in allows', privateHostsAllowed({ STATECRAFT_ALLOW_PRIVATE_HOSTS: 'true' }), true);
check('env: default blocks', privateHostsAllowed({}), false);
check(
  'env: block wins over opt-in',
  privateHostsAllowed({ STATECRAFT_ALLOW_PRIVATE_HOSTS: 'true', STATECRAFT_BLOCK_PRIVATE_HOSTS: 'true' }),
  false,
);

console.log('gitHostOptions (git clones):');
check('team server allows private git hosts', gitHostOptions({}), { allowPrivate: true, allowSsh: false });
check('local mode also allows ssh', gitHostOptions({ LOCAL_SINGLE_USER: '1' }), { allowPrivate: true, allowSsh: true });
check(
  'operator block',
  gitHostOptions({ STATECRAFT_BLOCK_PRIVATE_HOSTS: 'true' }),
  { allowPrivate: false, allowSsh: false },
);
check('default git options allow a local Gitea', checkGitHostForSsrf('http://localhost:3000', gitHostOptions({})).ok, true);
check('default git options block metadata', checkGitHostForSsrf('169.254.169.254', gitHostOptions({})).ok, false);
check(
  'blocked git options refuse a private IP',
  checkGitHostForSsrf('10.0.0.5', gitHostOptions({ STATECRAFT_BLOCK_PRIVATE_HOSTS: 'true' })).ok,
  false,
);

console.log('parseRepoPath — accepts nested groups, rejects traversal:');
const nested = parseRepoPath('group/subgroup/project');
check('nested path parses', nested?.path, 'group/subgroup/project');
check('nested namespace', nested?.namespace, 'group/subgroup');
check('nested name', nested?.name, 'project');
check('two segments still fine', parseRepoPath('acme/web')?.namespace, 'acme');
check('strips .git', parseRepoPath('acme/web.git')?.path, 'acme/web');
check('trims whitespace', parseRepoPath('  acme/web  ')?.path, 'acme/web');
check('rejects single segment', parseRepoPath('acme'), null);
check('rejects leading slash', parseRepoPath('/acme/web'), null);
check('rejects trailing slash', parseRepoPath('acme/web/'), null);
check('rejects empty segment', parseRepoPath('acme//web'), null);
check('rejects traversal segment', parseRepoPath('acme/../etc'), null);
check('rejects a lone ..', parseRepoPath('../etc'), null);
check('rejects space', parseRepoPath('acme/we b'), null);
check('rejects semicolon', parseRepoPath('acme/web;rm -rf'), null);
check('rejects shell expansion', parseRepoPath('acme/$(whoami)'), null);
check('rejects backtick', parseRepoPath('acme/`id`'), null);
check('rejects a URL', parseRepoPath('https://gitlab.com/acme/web'), null);
check('rejects over-deep nesting', parseRepoPath('a/b/c', 2), null);

console.log('parseOwnerRepo — GitHub stays strictly two segments:');
check('accepts owner/name', parseOwnerRepo('acme/web'), { owner: 'acme', repo: 'web' });
check('tolerates .git', parseOwnerRepo('acme/web.git'), { owner: 'acme', repo: 'web' });
check('REJECTS a nested path', parseOwnerRepo('group/subgroup/project'), null);
check('rejects one segment', parseOwnerRepo('acme'), null);

console.log('githubOwnerOf — the split("/")[0] replacement:');
check('owner of a GitHub path', githubOwnerOf('acme/web'), 'acme');
// The old `spec.split('/')[0]` returned "group" here, which matched no
// installation and produced a CTA naming an account nobody typed.
check('null for a nested path, not a wrong guess', githubOwnerOf('group/subgroup/project'), null);

// -----------------------------------------------------------------------------
// GitLab fine-grained permissions (GA in GitLab 19.2).
//
// These are the mapping the credential resolver refuses on, so a wrong entry is
// either a run blocked on a permission it never needed or a mid-run 403 the
// gate was supposed to catch. Every name below was read out of GitLab's
// `config/authz/permissions/<resource>/<action>.yml`, and every mapping traced
// to a call site in `outbound/gitlabApi.ts` or `prReview/prApi.ts`.
// -----------------------------------------------------------------------------

console.log('gitlabPermissionsFor — the maps each run family actually passes:');
// journey import, DS import: clone and nothing else.
check(
  'read import',
  gitlabPermissionsFor({ contents: 'read', metadata: 'read' }),
  ['download_code'],
);
// component import, DS preview build.
check('read clone', gitlabPermissionsFor({ contents: 'read' }), ['download_code']);
// export: commit onto a branch, then open or update the MR.
check(
  'export (PR write)',
  gitlabPermissionsFor({ contents: 'write', pull_requests: 'write' }),
  [
    'create_commit',
    'create_merge_request',
    'download_code',
    'read_branch',
    'read_merge_request',
    'read_repository',
    'update_merge_request',
  ],
);
// proposal → github-issue, which on a GitLab repo files a GitLab issue.
check(
  'proposal (issue write)',
  gitlabPermissionsFor({ issues: 'write', contents: 'read' }),
  ['create_work_item', 'download_code', 'read_work_item', 'update_work_item'],
);
// proposal → markdown/Linear/Notion: grounding clone only.
check('proposal (plan only)', gitlabPermissionsFor({ contents: 'read' }), ['download_code']);
// PR review: read the MR and its raw_diffs, clone to build.
check(
  'pr review',
  gitlabPermissionsFor({ contents: 'read', pull_requests: 'read', metadata: 'read' }),
  ['download_code', 'read_merge_request'],
);
// `metadata` is a GitHub-App-shaped key with no GitLab counterpart. It must map
// to nothing rather than to a permission nobody can grant.
check('metadata alone maps to nothing', gitlabPermissionsFor({ metadata: 'read' }), []);

console.log('parseGitlabTokenSelf — two response shapes, and silence:');
// The exact shape from GitLab's documented example response for
// `GET /personal_access_tokens`, trimmed to the fields we read.
check(
  'fine-grained token, unioned across scopes',
  parseGitlabTokenSelf({
    scopes: [],
    granular_scopes: [
      { access: 'selected_memberships', permissions: ['download_code'], project_id: 6, group_id: null },
      { access: 'selected_memberships', permissions: ['create_merge_request', 'download_code'], project_id: 7, group_id: null },
    ],
  }),
  { scope: 'write', permissions: ['create_merge_request', 'download_code'] },
);
check(
  'a genuinely read-only fine-grained token',
  parseGitlabTokenSelf({
    granular_scopes: [{ access: 'selected_memberships', permissions: ['download_code', 'read_merge_request'] }],
  }),
  { scope: 'read', permissions: ['download_code', 'read_merge_request'] },
);
// `update_` counts as write on its own: a token that can edit an existing MR
// but not open one still changes the user's project.
check(
  'update alone is a write',
  parseGitlabTokenSelf({ granular_scopes: [{ permissions: ['update_work_item'] }] })?.scope,
  'write',
);
check(
  'legacy api scope',
  parseGitlabTokenSelf({ scopes: ['api', 'read_user'] }),
  { scope: 'write', permissions: [] },
);
// `write_repository` is git-push only and documented as not supporting API
// authentication, so it cannot open a merge request.
check(
  'legacy write_repository is NOT an API write',
  parseGitlabTokenSelf({ scopes: ['read_api', 'write_repository'] }),
  { scope: 'read', permissions: [] },
);
// Every "we learned nothing" shape must be null, so the caller falls back to
// its default instead of storing a token as having no permissions at all.
check('null body', parseGitlabTokenSelf(null), null);
check('empty object', parseGitlabTokenSelf({}), null);
check('empty scopes', parseGitlabTokenSelf({ scopes: [] }), null);
check('empty granular scopes', parseGitlabTokenSelf({ granular_scopes: [] }), null);
check(
  'granular scopes carrying no permissions',
  parseGitlabTokenSelf({ granular_scopes: [{ access: 'user', permissions: [] }] }),
  null,
);

// The shapes gitlab.com actually returns, captured 2026-07-22 while running
// TEST_REGISTRY row N1b. The documented `granular_scopes` on
// `GET /personal_access_tokens/self` does not appear there at all; it appears
// on `/personal_access_tokens/:id` and on the list endpoint. Both are pinned
// here because the difference between them silently inverted a write token
// into a read-only one.
check(
  'REAL /self body for a fine-grained token — unknown, never read',
  parseGitlabTokenSelf({
    name: 'sc-write',
    scopes: ['granular'],
    granular: true,
    active: true,
  }),
  null,
);
check(
  'REAL /:id body for the same token — the full grant',
  parseGitlabTokenSelf({
    name: 'sc-write',
    scopes: ['granular'],
    granular: true,
    granular_scopes: [
      {
        access: 'selected_memberships',
        permissions: [
          'download_code',
          'create_commit',
          'read_branch',
          'read_merge_request',
          'create_merge_request',
          'read_repository',
          'update_merge_request',
          'read_work_item',
          'create_work_item',
          'update_work_item',
        ],
        project_id: null,
        group_id: 137995742,
      },
    ],
  })?.scope,
  'write',
);
check(
  'REAL /:id body spanning two boundaries (project grant + user grant)',
  parseGitlabTokenSelf({
    scopes: ['granular'],
    granular: true,
    granular_scopes: [
      { access: 'selected_memberships', permissions: ['download_code'], project_id: 84697739, group_id: null },
      { access: 'user', permissions: ['read_personal_access_token'], project_id: null, group_id: null },
    ],
  }),
  { scope: 'read', permissions: ['download_code', 'read_personal_access_token'] },
);
// A legacy token is `granular: false` and must still take the legacy branch.
check(
  'REAL list body for a legacy token',
  parseGitlabTokenSelf({ name: 'sc-legacy-api', scopes: ['api'], granular: false, granular_scopes: null }),
  { scope: 'write', permissions: [] },
);

console.log('missingGitlabPermissions — absent is not empty:');
check(
  'names only what is missing',
  missingGitlabPermissions(['download_code'], ['download_code', 'create_merge_request']),
  ['create_merge_request'],
);
check(
  'nothing missing when fully granted',
  missingGitlabPermissions(['download_code', 'create_merge_request'], ['download_code']),
  [],
);
// The resolver must never call this with an empty grant. An un-introspected
// token has no list, which means "unknown" rather than "has nothing". Asserted
// here so the trap is written down next to the function it applies to.
check(
  'an empty grant would refuse everything',
  missingGitlabPermissions([], ['download_code']),
  ['download_code'],
);

console.log('describeGitlabPermissions — GitLab\'s own labels, not our wire names:');
check('single-word resource', describeGitlabPermissions(['download_code']), 'Code: Download');
check(
  'multi-word resource',
  describeGitlabPermissions(['create_merge_request']),
  'Merge Request: Create',
);
check(
  'joins a list',
  describeGitlabPermissions(['create_work_item', 'read_branch']),
  'Work Item: Create, Branch: Read',
);

console.log('userinfoUserFor — the probe and the clone must agree:');
// The connect-time smart-HTTP probe is only meaningful if it sends the same
// Basic credentials the clone will. These two lines assert that.
check('gitlab PAT and OAuth alike', userinfoUserFor('oauth2'), 'oauth2');
check('github App', userinfoUserFor('x-access-token'), 'x-access-token');
check('token-as-password', userinfoUserFor('bearer'), 'x-token-auth');
check('basic uses the given username', userinfoUserFor('basic', 'dom'), 'dom');
check('basic falls back to git', userinfoUserFor('basic'), 'git');
check(
  'buildCloneUrl derives its user from the same function',
  buildCloneUrl({
    host: 'gitlab.com',
    repoPath: 'group/subgroup/project',
    credential: { accessToken: 'glpat-x', scheme: 'oauth2' },
  }),
  `https://${userinfoUserFor('oauth2')}:glpat-x@gitlab.com/group/subgroup/project.git`,
);
check(
  'buildCloneUrl keeps http and the port',
  buildCloneUrl({
    host: 'http://localhost:3000',
    repoPath: 'acme/ui',
    credential: { accessToken: 'tok', scheme: 'basic', username: 'dom' },
  }),
  'http://dom:tok@localhost:3000/acme/ui.git',
);
check(
  'buildCloneUrl keeps an https port',
  buildCloneUrl({ host: 'git.corp:8443', repoPath: 'acme/ui' }),
  'https://git.corp:8443/acme/ui.git',
);
check(
  'buildCloneUrl never puts a token in an ssh URL',
  buildCloneUrl({
    host: 'ssh://git@github.com',
    repoPath: 'acme/ui',
    credential: { accessToken: 'tok', scheme: 'x-access-token' },
  }),
  'ssh://git@github.com/acme/ui.git',
);

// -----------------------------------------------------------------------------
// The smart-HTTP ref advertisement (issue #207).
//
// The branch pickers list from this on every host, because it is the one "what
// refs exist?" endpoint that works with only clone permission and with no
// credential at all. A parse bug here does not error; it returns a short list,
// which reads as "this repo has three branches". So the shapes are pinned
// rather than smoke-tested.
// -----------------------------------------------------------------------------

// Verbatim from git's own `Documentation/gitprotocol-http.adoc`, with the pkt
// lengths recomputed for the capability string we actually care about.
// Length counts bytes, including its own four hex digits. `payload.length`
// would count characters, which is the bug the UTF-8 block below pins. A
// fixture builder that gets this wrong produces malformed packets and "proves"
// a broken parser correct.
function pkt(payload: string): string {
  return (new TextEncoder().encode(payload).length + 4).toString(16).padStart(4, '0') + payload;
}
const ADVERT =
  pkt('# service=git-upload-pack\n') +
  '0000' +
  pkt('95dcfa3633004da0049d3d0fa03f80589cbcaf31 refs/heads/maint\0multi_ack symref=HEAD:refs/heads/master agent=git/2.40.0\n') +
  pkt('d049f6c27a2244e12041955e262a404c7faba355 refs/heads/master\n') +
  pkt('2cb58b79488a98d2721cea644875a8dd0026b115 refs/tags/v1.0\n') +
  pkt('a3c2e2402b99163d1d59756e5f207ae21cccba4c refs/tags/v1.0^{}\n') +
  '0000';

console.log('parseRefAdvertisement — the branch list every host can answer:');
const advert = parseRefAdvertisement(ADVERT);
check('branches first, then tags', advert.refs, [
  { name: 'maint', kind: 'branch' },
  { name: 'master', kind: 'branch' },
  { name: 'v1.0', kind: 'tag' },
]);
// The only statement of the default branch this endpoint makes. Guessing `main`
// instead would be wrong on every repo older than 2020.
check('default branch from the symref capability', advert.defaultBranch, 'master');
// A peeled tag is the commit an annotated tag points at, advertised next to the
// tag itself. Keeping it lists every annotated tag twice.
check('peeled tag dropped', advert.refs.filter((r) => r.name.includes('^')), []);

// An empty repository advertises no refs at all.
check(
  'empty repo',
  parseRefAdvertisement(pkt('# service=git-upload-pack\n') + '0000' + '0000'),
  { refs: [], defaultBranch: null, truncated: false },
);
// Truncated mid-packet: return what we read rather than throwing. The field this
// feeds stays free-typeable, so a partial list is still usable.
check(
  'truncated body keeps what parsed',
  parseRefAdvertisement(
    pkt('# service=git-upload-pack\n') +
      '0000' +
      pkt('d049f6c27a2244e12041955e262a404c7faba355 refs/heads/master\n') +
      '00a4beef',
  ).refs,
  [{ name: 'master', kind: 'branch' }],
);
check('garbage in, empty out', parseRefAdvertisement('<!DOCTYPE html><html>404'), {
  refs: [],
  defaultBranch: null,
  truncated: false,
});
// GitLab advertises one `refs/merge-requests/<iid>/head` per MR, thousands on a
// busy project. None of them is importable, and left in they would crowd out
// the branches inside the cap.
check(
  'non-branch non-tag refs dropped',
  parseRefAdvertisement(
    pkt('# service=git-upload-pack\n') +
      '0000' +
      pkt('d049f6c27a2244e12041955e262a404c7faba355 HEAD\0symref=HEAD:refs/heads/main\n') +
      pkt('2cb58b79488a98d2721cea644875a8dd0026b115 refs/merge-requests/42/head\n') +
      pkt('a3c2e2402b99163d1d59756e5f207ae21cccba4c refs/heads/main\n') +
      '0000',
  ),
  { refs: [{ name: 'main', kind: 'branch' }], defaultBranch: 'main', truncated: false },
);

// -----------------------------------------------------------------------------
// Protocol v2, preferred because it can filter.
//
// v0 has no filter: the server streams every ref it holds. GitLab's stream
// includes one ref per environment and one per merge request, sorted before
// `refs/heads/`, and on `gitlab-org/gitlab-runner` that alone exceeds the 1 MB
// read bound before the first branch. The v0 path parses that cleanly to zero
// branches, so a 300-branch project reports as empty. v2's `ref-prefix` is the
// fix, so anything that quietly sends us back to v0 is a real regression.
// -----------------------------------------------------------------------------

console.log('speaksV2 — the negotiation that decides which parser runs:');
// Captured from github.com. The pkt length is four hex digits: `000e`, not
// `0014`. A `\d{4}` here matches nothing, every host falls back to v0, and
// because v0 is a legitimate path the whole thing still "works". It just
// returns no branches on the hosts that needed v2 most.
check(
  'REAL github v2 head, banner and flush and all',
  speaksV2(
    '001e# service=git-upload-pack\n0000000eversion 2\n0028agent=git/github-cda1d7094a30-Linux\n0013ls-refs=unborn\n',
  ),
  true,
);
check('bare v2 head, no banner', speaksV2('000eversion 2\n0013ls-refs=unborn\n'), true);
// A v0 advertisement must not be mistaken for v2, or we would POST ls-refs at a
// server that does not implement it.
check('a v0 advertisement is not v2', speaksV2(ADVERT), false);
check('empty body is not v2', speaksV2(''), false);

console.log('parseLsRefs — the v2 response shape:');
// Captured verbatim from github.com/statecraftapp/pr-review-action.
const LS_REFS =
  pkt('e325b9a1449faac2810d2f4619f029db6b71d0c0 HEAD symref-target:refs/heads/main\n') +
  pkt('e325b9a1449faac2810d2f4619f029db6b71d0c0 refs/heads/main\n') +
  pkt('4592256fa26ea47162f92f0473e33b8c5eb7efeb refs/tags/v1\n') +
  pkt('e03a3f741846fb716e90ce47b08de8c137efe741 refs/tags/v1.0.0\n') +
  '0000';
check('branches and tags, in order', parseLsRefs(LS_REFS), {
  refs: [
    { name: 'main', kind: 'branch' },
    { name: 'v1', kind: 'tag' },
    { name: 'v1.0.0', kind: 'tag' },
  ],
  defaultBranch: 'main',
  truncated: false,
});
// HEAD is requested only for this attribute. It is the sole statement of the
// default branch that either protocol version makes.
check(
  'HEAD contributes its symref target and nothing else',
  parseLsRefs(LS_REFS).refs.some((r) => r.name === 'HEAD'),
  false,
);
// `peel` isn't requested, but a server may answer with peeled attributes anyway.
check(
  'a peeled attribute is not mistaken for a ref',
  parseLsRefs(
    pkt('aaa refs/tags/v2 peeled:bbb\n') + '0000',
  ).refs,
  [{ name: 'v2', kind: 'tag' }],
);
// The delimiter packet (`0001`) is length 1, which is neither a flush nor a
// readable payload. Treating it as a length would walk off into the middle of
// the next packet.
check(
  'delimiter packet is skipped, not parsed',
  parseLsRefs('0001' + pkt('aaa refs/heads/main\n') + '0000').refs,
  [{ name: 'main', kind: 'branch' }],
);

console.log('pkt-line lengths are BYTES, and ref names are UTF-8:');
// The bug this pins: git counts a pkt-line's length in bytes, ref names carry
// no ASCII restriction, and walking a decoded JS string makes every offset after
// the first multi-byte character wrong. It does not error. The walk lands
// mid-packet and stops, so the list ends early.
//
// Measured on gitlab-org/gitlab before the fix: 654 KB of a 2.9 MB response
// parsed, 400 branches, and zero of its 2,606 tags.
const UTF8_REFS =
  pkt('aaa refs/heads/feature/café\n') +
  pkt('bbb refs/heads/日本語ブランチ\n') +
  pkt('ccc refs/heads/after-the-multibyte\n') +
  pkt('ddd refs/tags/v1.0\n') +
  '0000';
check('every ref after a multi-byte name still parses', parseLsRefs(UTF8_REFS).refs, [
  { name: 'feature/café', kind: 'branch' },
  { name: '日本語ブランチ', kind: 'branch' },
  { name: 'after-the-multibyte', kind: 'branch' },
  { name: 'v1.0', kind: 'tag' },
]);
// And the same on the v0 side, where the capability line is also byte-counted.
check(
  'v0 advertisement too',
  parseRefAdvertisement(
    pkt('# service=git-upload-pack\n') +
      '0000' +
      pkt('aaa refs/heads/naïve\0symref=HEAD:refs/heads/main\n') +
      pkt('bbb refs/heads/main\n') +
      '0000',
  ),
  {
    refs: [
      { name: 'naïve', kind: 'branch' },
      { name: 'main', kind: 'branch' },
    ],
    defaultBranch: 'main',
    truncated: false,
  },
);

console.log('the two ref budgets are separate:');
// One shared cap filled branches-first returned zero tags for any repo with
// enough branches, measured on vercel/next.js, which has 500+.
const many =
  Array.from({ length: 450 }, (_, i) => pkt(`aaa refs/heads/b${i}\n`)).join('') +
  Array.from({ length: 20 }, (_, i) => pkt(`bbb refs/tags/v${i}\n`)).join('') +
  '0000';
const budgeted = parseLsRefs(many);
check('branches capped at 400', budgeted.refs.filter((r) => r.kind === 'branch').length, 400);
check('tags survive a branch flood', budgeted.refs.filter((r) => r.kind === 'tag').length, 20);
// The caller filters client-side, so a ref cut here is unreachable by typing
// part of its name. Reporting the truncation tells the user to type it in full
// rather than that the branch does not exist.
check('and it says it truncated', budgeted.truncated, true);

console.log('pr-review upsert key — github is undefined, not "github":');
// #207 put `provider` into `by_workspace_provider_repo_pr`. Every prReviewRuns
// row written before that predates the column, so it stores no provider at all,
// verified against prod 2026-07-22, where the live demo-northwind-pay rows
// (PRs #6/#7/#8) have no `provider` field. If a GitHub run ever keys on the
// string 'github', none of those rows match and every in-flight PR forks onto a
// second row, losing its slug mapping and sticky-comment continuity.
check('omitted provider (what the action sends) keys as undefined', prReviewProviderKey(undefined), undefined);
check('explicit "github" keys the SAME as omitted', prReviewProviderKey('github'), undefined);
check('gitlab keys as itself', prReviewProviderKey('gitlab'), 'gitlab');
// Stated as a property: the two ways of saying "GitHub" are one key, and GitLab
// is a different one. That is what stops a GitHub PR #42 and a GitLab MR !42
// sharing a row.
check(
  'both spellings of github agree',
  prReviewProviderKey(undefined) === prReviewProviderKey('github'),
  true,
);
check(
  'and gitlab does not collide with either',
  prReviewProviderKey('gitlab') === prReviewProviderKey(undefined),
  false,
);

// ---------------------------------------------------------------------------
// daemon: no `.lock().unwrap()` on a std::sync::Mutex
//
// A `std::sync::Mutex` poisons when a thread panics while holding it, and
// `.lock().unwrap()` then panics for every later caller, forever. In a daemon
// that runs for days that turns one transient panic into permanently dead file
// sync: the "the tray is alive but its watcher died, relaunch it" bug. All 70
// sites were swept onto `locks::lock_recover`, which recovers instead; this
// keeps them swept.
//
// A source scan rather than an import-time assertion, because the property is
// about code that must not exist. `daemon/core/src/locks.rs` is exempt, since
// the raw lock is the subject under test there.
{
  const roots = [
    'daemon/core/src',
    'daemon/cli/src',
    'daemon/tray/src-tauri/src',
  ];
  const EXEMPT = new Set(['daemon/core/src/locks.rs']);
  const offenders: string[] = [];

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.rs') && !EXEMPT.has(full)) {
        const src = fs.readFileSync(full, 'utf8');
        // Matches both the single-line form and the rustfmt-wrapped
        // `.lock()\n    .unwrap()` chain.
        const re = /\.lock\(\)\s*\.unwrap\(\)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(src)) !== null) {
          const line = src.slice(0, m.index).split('\n').length;
          offenders.push(`${full}:${line}`);
        }
      }
    }
  };
  for (const root of roots) {
    if (fs.existsSync(root)) walk(root);
  }

  if (offenders.length > 0) {
    failures++;
    console.error(
      `  ✗ daemon: ${offenders.length} \`.lock().unwrap()\` site(s) — use ` +
        `\`locks::lock_recover(&m)\` so a poisoned mutex degrades instead of ` +
        `killing sync permanently:\n      ${offenders.join('\n      ')}`,
    );
  } else {
    console.log('  ✓ daemon: no .lock().unwrap() outside locks.rs');
  }
}

// Dockerfile: every file outside `daemon/` that the CLI compiles in via
// `include_str!` / `include_bytes!` must be copied into the `cli` stage, and
// worker node_modules live at `/app/worker/node_modules` (not `/app/node_modules`).
{
  const dockerfile = fs.readFileSync('Dockerfile', 'utf8');
  const cliStage =
    dockerfile.split(/^FROM\s+/m).find((stage) => /^\S+\s+AS\s+cli\b/i.test(stage)) ?? '';
  const roots = ['daemon/core/src', 'daemon/cli/src'];
  const missing: string[] = [];

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.rs')) {
        const src = fs.readFileSync(full, 'utf8');
        const re = /include_(?:str|bytes)!\(\s*"([^"]+)"\s*\)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(src)) !== null) {
          const target = path.posix.normalize(
            path.posix.join(path.dirname(full).split(path.sep).join('/'), m[1]),
          );
          if (!target.startsWith('daemon/')) {
            const copyLine = `COPY ${target} ${target}`;
            if (!cliStage.includes(copyLine)) {
              missing.push(`${full} includes ${target} (missing \`${copyLine}\` in Dockerfile)`);
            }
          }
        }
      }
    }
  };
  for (const root of roots) {
    if (fs.existsSync(root)) walk(root);
  }

  if (dockerfile.includes('/app/node_modules/')) {
    missing.push(
      'Dockerfile references `/app/node_modules/` — `scripts/local/build.mjs` installs worker packages at `/app/worker/node_modules/`',
    );
  }

  if (missing.length > 0) {
    failures++;
    console.error(`  ✗ Dockerfile staging:\n      ${missing.join('\n      ')}`);
  } else {
    console.log('  ✓ Dockerfile: CLI external includes and worker node_modules path match');
  }
}

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed.`);
  process.exit(1);
}
console.log('\nAll repo-guard assertions passed.');
