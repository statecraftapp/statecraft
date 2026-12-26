# Statecraft sync folder

This folder is a **live mirror of one or more Statecraft workspaces**, not a
codebase. There is no `package.json`, no build step, and no dependency
install. Every file here is either authored state source (JSX or Vue), design-system YAML,
or small JSON metadata. Edits you make round-trip to the Statecraft canvas
within ~2 seconds.

If you are an LLM assistant reading this: this file is your contract. Read
it end-to-end before editing anything.

## Layout

```
<sync-root>/
  AGENTS.md                     ← you are here
  CLAUDE.md                     ← pointer to AGENTS.md
  <workspace-slug>/
    AGENTS.md                   ← workspace-specific guide (generated)
    _design-systems/
      _reference.md             ← component catalog for this workspace (generated)
      _status.md                ← validation status for each DS (generated)
      <design-system>.yaml      ← EDITABLE (except built-in ones)
    <project-slug>/
      project.json              ← EDITABLE: name, goal, description, designSystemId
      transitions.json          ← EDITABLE: transition graph
      stickyNotes.json          ← EDITABLE: canvas sticky notes
      snapshots.json            ← READ-ONLY mirror
      comments.json             ← READ-ONLY mirror
      states/
        _order.json             ← EDITABLE: state order + display names
                                  (the daemon owns ids and adds entries)
        <state-slug>.jsx        ← EDITABLE: React project — raw JSX (most work happens here)
        <state-slug>.vue        ← EDITABLE: Vue project — one <template> block (most work happens here)
    component-<name>/           ← a design-system component being edited
      _component.json           ← READ-ONLY: which component, and its repo file
      … otherwise an ordinary project folder
```

A `component-…` folder is a normal project in every respect — it just
happens to describe one design-system component rather than a user
journey, and its frames are **not yet in the repo**. `_component.json`
names the source file they have to reconcile with. See *Design systems*
below.

## Projects — scope and creation

A project is **one user-facing workflow or feature**. Each project
renders as its own horizontal row on the canvas; the state machine, the
transition graph, and the project-level metadata (`name`, `goal`,
`description`, `designSystemId`) all assume one coherent flow.

**Rule of thumb:** if two groups of states don't share any transitions,
they belong in **separate projects**. "Create Workspace" and
"Invite Members" = two projects. "Checkout: cart → shipping → payment →
confirmation" = one project. A project name that needs an "and" in it
("Workspace Setup *and* Invites") is a strong signal it should be two.

### New projects: create them on the server, not by adding folders

The sync folder is a *mirror* of the user's server-side projects.
**Creating a new folder here does nothing** — the daemon will ignore it,
and none of its files will ever reach the canvas. The project has to
exist on the server first; the folder then materialises on the next sync
(~2 seconds) and you can author states in it.

A project's folder usually has the project's slug as its name. If that name
was already in use, the folder has a number, such as `checkout-2`. The
workspace's `AGENTS.md` lists each folder and its project. Do not delete
`.statecraft-sync.json` or `.sync-state.json`: they link folders to
projects.

You have three ways to make that row exist:

- `statecraft project create --workspace <ws-slug> --name "<name>" --design-system <ds-slug>`
  — the agent-friendly path. No browser handoff, returns the new
  `<ws-slug>/<project-slug>` ref the user can then point you at.
  The CLI section below lists every `workspace`, `project` and
  `design-system` command.
- The Statecraft web app's project picker.
- The Statecraft desktop app.

When the user asks you to map something that belongs in a *new* project,
either:

- Run `statecraft project create …` yourself if you know which
  workspace and design system to bind to, OR
- Ask the user (or have them run the CLI) and pick up the new folder
  once it appears.

Do **not** work around this by inventing slug prefixes (e.g. `ws-entry`,
`ws-filling` alongside `inv-open`, `inv-filled` inside one project) to
fake multiple workflows. The result is a disconnected transition graph,
two unrelated flows stacked on the same canvas row, and a project whose
`name` / `goal` can't describe either flow honestly.

## State source rules

**Check the framework first.** Every project is React or Vue, fixed at
creation, and the two use different file formats. `framework` in the
project's `project.json` says which; `_status.md` prints each state's real
path. React projects use `.jsx`, Vue projects use `.vue`. One workspace can
hold both.

### React projects — `states/<slug>.jsx`

Each `.jsx` file is **a single JSX expression** rendered by `react-live`
inside a sandboxed iframe. No `import` lines, no module wrapper, no
`export`. The file's entire contents are the JSX the canvas renders.

- One root element. Fragments (`<>…</>`) are allowed when you need multiple
  top-level nodes.
- No `async` / `await` — the expression renders synchronously.
- JavaScript expressions inside `{}` work normally — conditionals, ternaries,
  destructuring. The iframe has React in scope.

```jsx
<Card>
  <div className="flex flex-col gap-4">
    <h1>Ready to start</h1>
    <p>Pick a file to begin.</p>
    <Button data-transition="t-3f9a2c14" variant="default">Pick file</Button>
  </div>
</Card>
```

### Vue projects — `states/<slug>.vue`

Each `.vue` file is **a single `<template>` block**, compiled at mount time
inside a sandboxed iframe.

- **The file must start with `<template>`**, and only that block is read.
  A `<script setup>` or `<style>` block is dropped; one placed *before* the
  template makes the whole file compile as a template, and the frame throws.
  `_status.md` reports both. There is no place to declare a `ref` — write
  literal values into the markup; a state is a frame, not an app.
- Vue 3 templates may have multiple top-level nodes. (An inner `<template #slot>`
  is slot syntax and is fine — it is not read as the SFC block.)
- Directives work normally: `v-if`, `:prop`, `@click`, `{{ interpolation }}`.
- **A static attribute is a string and only a string.** Vue does not coerce
  `count="3"` for a `Number` prop — write `:count="3"`. Same for booleans and
  for any expression.

```vue
<template>
  <Card>
    <div class="flex flex-col gap-4">
      <h1>Ready to start</h1>
      <p>Pick a file to begin.</p>
      <Button data-transition="t-3f9a2c14" variant="default">Pick file</Button>
    </div>
  </Card>
</template>
```

### Rules for both

- Design-system components are **in scope as bare tag names** (`<Button>`,
  not `<ShadcnButton>`). The available components depend on the workspace's
  active design system — see `<workspace-slug>/_design-systems/_reference.md`
  for the full catalog with props and snippets. When a design system declares
  **Design guidelines** (a `docs:` block) or per-component usage notes, they
  appear in that same file — follow them, the don'ts especially, as rules.
- Token values are exposed as CSS custom properties
  (`var(--color-primary)`, `var(--space-4)`, `var(--font-size-md)`, …). Use
  them instead of hard-coded values where possible.
- **Write repeated elements out explicitly — don't generate them with `.map()`
  (or `Array.from` / loops / `v-for`).** Every element rendered from a single
  `.map()` or `v-for` shares one source node, so in the visual editor the
  designer can't select, edit, move, or copy them individually — they behave as
  one locked group. Write each card / row / list item as its own element, even
  for long lists (a 20-item list is 20 explicit elements). Conditionals and
  ternaries are fine — this is only about rendering *repeated* elements.

In both examples above, `data-transition` takes the transition's **`id`**
from `transitions.json`, not its `label`. Here `t-3f9a2c14` is the id of a
transition whose label happens to be "pick" — the click wires to the id. See
"Transitions" below.

## Reserved attributes — do not strip

Preserve these on existing elements. The canvas uses them for selection,
persistence, and transition wiring:

- `data-element-id` — injected at render time for click tracking.
- `data-pid` — **persistent** element id, referenced by `transitions.json`
  via `fromElementPid`. Stable across sessions.
- `data-transition` — marks an element as the trigger for a transition out of
  this state. Its value is that transition's `id` from `transitions.json`.

Adding new elements without these attributes is fine; the canvas assigns ids
on the next render.

## Adding a new state

1. Create `<project-slug>/states/<slug>.jsx` (or `.vue` — see "State source
   rules") with your content.
2. Save. The canvas picks up the new state on its next sync (~2 seconds).

**The daemon owns `_order.json`.** It adds the entry for you, mints the state
id, and Title-Cases the slug into a display name. Do not hand-write the entry
first — you would be guessing at a uuid the daemon is about to assign.

You may then edit `name` and the array order in `_order.json`. **The slug
follows the display name**: rename a state and the daemon renames its file to
match. Transitions survive that, because `transitions.json` keys off the state
`id`, not the slug.

## Deleting a state

Delete its file. About 10 seconds later the state moves to Trash for everyone in the
workspace. Restoring it in the app brings back the same file. Until then, a file
saved with that name is not uploaded. Use another name.

To rename a state, rename its file. Do not change the content in the same step.

Removing its entry in `_order.json` does **not** delete the state. Sync puts the
entry back. Deleting a project's folder moves the whole project to Trash for
everyone, so confirm with the user first.

## Sketches & drafts — just unwired states

A "draft", "sketch", or "variant" is simply a state you don't connect to
anything. There is no separate drafts area — create `states/<name>.jsx` (or
`.vue`) the same way as any state and leave it out of `transitions.json`.
It shows on the canvas immediately; because it isn't wired, it won't appear
when someone clicks through the prototype, so it's safe for half-formed ideas.
Wire it later (add a transition) if it becomes part of the flow.

- When the user says "sketch / try / prototype / explore a variant of X" → add
  a state and don't wire it.
- When the user says "add the loading state / wire the error path" → add a
  state AND a transition in `transitions.json`.

## Transitions

`transitions.json` is an array of:

```json
{
  "id": "t-3f9a2c14",
  "fromStateId": "<state id from _order.json>",
  "toStateId": "<state id from _order.json>",
  "label": "submit"
}
```

The `label` is display text for the designer. It is not unique — several
transitions may be labelled "submit" — so nothing resolves by it.

Optionally `"fromElementPid": "<data-pid of the element that triggers it>"`.
If you set `fromElementPid`, also add `data-transition` to the matching
element, **with the transition's `id` as the value**:

```jsx
<Button data-transition="t-3f9a2c14">Submit</Button>
```

`data-transition="submit"` is the common mistake, and it fails silently: the
frame renders, the graph looks right, and the click does nothing. Two elements
carrying the same value are also read as one transition, and the second is
stripped from your source.

## Design systems

The workspace's YAML files in `<workspace-slug>/_design-systems/` define
which components are in scope for every state. You can edit them in place to
add components, change props, or tune tokens — the canvas picks up the
change. Some older workspaces also have design systems that Statecraft added
itself. The workspace's `AGENTS.md` marks each of these *(built-in —
read-only)*. Sync ignores edits to their YAML files.

**Editing a `<slug>.yaml` changes *which* components are in scope, their
catalog snippets, and their tokens — it does NOT change what a component
looks like or does.** A component's implementation lives in the design
system's own source (its repo / package), not in Statecraft. So a request
to restyle or rework a component *everywhere it's used* ("make all buttons
pill-shaped", "give Card a shadow globally") is never a YAML edit. For
live and CI-managed systems the Statecraft-side DS YAML is a
**read-only mirror of `statecraft.yaml`** and hand-edits are rejected;
change the repo's `statecraft.yaml` instead.

**To change what a component IS, edit its source.** If you have the repo
checked out, the shortest path is the obvious one: edit the component file
and let it republish (live design systems rebuild on save, so every
project in the workspace renders against your change within a second or so).

If the request came from a designer and you want the change to exist as a
*proposal* rather than a commit, use component editing:

```
statecraft component list <ws>/<ds>            # pending edits, and whether the preview includes them
statecraft component edit <ws>/<ds> Button     # make a pending edit for Button
statecraft component revert <ws>/<ds> Button   # delete that pending edit
```

`component edit` creates an ordinary project folder at
`<workspace>/component-<name>/` and writes `_component.json` naming the
component and the **exact repo file its states must match**. It does no
inlining — that part is yours: read that file and write `states/*`, one
state per meaningful variant (default, disabled, loading, each size).
Remember each state file is a single expression, so express each variant
literally rather than declaring shared helpers.

Those states are then a **pending edit**: visible to everyone in the
workspace and not in the repo. To hand it off, run
`statecraft export <ws>/component-<name> --repo <owner/name>`: an agent
changes the component's source file to match and opens a pull request.
`--as` and `--state` do not apply to a component project. A handoff from
the editor opens a pull request, or writes into this working tree for a
folder-imported system. Neither handoff ends the pending edit. Only
`component revert` (one component) or
`statecraft design-system publish --manifest statecraft.yaml --clear-pending-edits` (every pending
edit in the design system) ends it. Use the flag only once the change has
really landed. `component list` also says whether the workspace's preview
includes each pending edit, and when that preview was built.

Creating a *new* design system. Pick the path that matches the user's
starting point:

- **Real component library on disk** (any framework, any setup) — if
  you have Statecraft's tools (`statecraft mcp`), call
  `start_design_system_import` and follow the steps it gives. The user
  reviews the import and presses Publish in Statecraft. Without the tools,
  write `statecraft.yaml` in the repo, then run
  `statecraft design-system add <folder> --manifest statecraft.yaml`.
  This adds a `source.live: true` design system that the daemon rebuilds and
  publishes on every save. The manifest's `slug:` names the design system.
  Without `--manifest`, `add` asks questions on a terminal. Off a
  terminal it needs `--slug`, `--framework`, `--entry` and
  `--bundler` as flags, so an agent usually passes `--manifest`.
- **No code on disk yet** — point at an npm package, a CSS framework, or
  just an empty stub:
  `statecraft design-system create --workspace <ws> --name "<name>" --from {none|npm|css} …`.
  The npm and CSS starters load code from esm.sh, so they need internet
  access.
  This is the only door to a from-scratch design system — the editor
  used to offer the same three starter templates as a form and no
  longer does, because nobody hand-authors a design system in the UI.
  The user can refine the YAML afterwards.

For users who prefer a GUI: the editor's *Import* button runs the
DS-import agent against a repo. It does not offer a blank YAML to fill
in.

### Checking if a design system is usable

After you edit a `<design-system>.yaml`, **read
`_design-systems/_status.md`** before assuming the change worked. The
daemon re-runs validation ~3 seconds after each save and rewrites
`_status.md` with the current state for every DS:

- **OK** — the YAML passes schema validation; the canvas will render it.
- **FAIL** — the YAML was saved but is broken (locked-peer override,
  bad URL, missing required field, etc.). The file lists the exact error
  and a hint for fixing it. The canvas will not render components from
  this DS until the status flips back to OK.
- **unchecked** — no writer has validated this row yet. Usually clears
  after the next save or when someone opens the DS in the editor.

The inline `Status:` line under each DS heading in `_reference.md`
mirrors the same state in one-line form. If you're asked "why doesn't
this component render?" — check `_status.md` first. A FAIL there will
override anything in `_reference.md`.

The same daemon-side check runs continuously for every `source.live: true`
design system added with `statecraft design-system add`: each save
re-bundles, re-validates, and rewrites `_status.md`. The canvas keeps
serving the last-good bundle on a FAIL; always read `_status.md` after
registering rather than waiting on the canvas — the CLI exits as soon as
registration succeeds, well before the first build finishes.

## CLI — `statecraft`

This folder is managed by the `statecraft` CLI; the Statecraft desktop
app and `statecraft local start` run the same binary in the background. Pass
`--non-interactive` (or set `STATECRAFT_NON_INTERACTIVE=1`) to prevent
prompts in scripts/agents, and `--verbose` for extra diagnostics. Subcommands
worth knowing when working as an agent:

**Resource CRUD** — anything you'd otherwise have to ask the user to do
in the browser:

- `statecraft workspace create | list | rename | rm` — workspaces are
  the top-level container. `create --name "<name>"` returns the slug.
  `rm` cascades projects + design systems + members; prompts for
  confirmation unless `--yes` is passed.
- `statecraft project create | list | update | rm | trash | restore | import | resync` — `create`
  requires `--design-system` (a state renders inside the DS's
  iframe, so the binding has to be set first). Leave it out to list
  the workspace's design systems. `--workspace` is required on a
  team server. In Local mode it defaults to the user's only workspace.
  The same `--workspace` rule applies to `design-system create`,
  `design-system import start` and `journey import` / `survey`.
  `update <ws-slug>/<project-slug>` patches `--name` / `--goal` /
  `--description` / `--design-system` without touching the body.
  To rename a project, use `update --name`. There is no `rename`.
  `rm` moves the project to Trash for everyone in the workspace. It
  prompts unless `--yes`. `trash` lists projects and component edits
  in Trash with their IDs. `restore <target>` brings one back with the
  same files (accepts an ID, `<ws-slug>/<project-slug>`, or a project
  name).
  `import <folder> --workspace <ws-slug> --design-system <ds-slug>`
  makes a new project from a project folder, such as one left behind
  after a project was deleted for good. The folder does not change.
  `resync <ws-slug>/<project-slug>` sends the project's edited files to
  the server now and writes the app's changes to the files. Run it when
  `_status.md` says edits were not sent.
- `statecraft project errors <ws>/<project> [--state <name>] [--wait]` —
  shows the errors Statecraft has stored for each state. Sync stores one when
  it saves a state that does not parse or uses a name the design system does
  not have. A browser stores one when a state fails to render. An agent run
  stores one when a state it built fails. It runs no check and needs no sync
  folder. `--state` takes the state's name, its slug in `_order.json`, or
  its ID. When 2 states share a name, give the slug. Exits 1 when any state has an error. `<project>/_status.md` has the
  same save errors. `--wait` waits for a **new** report, so on a project
  nobody is editing it waits until it times out. That is not a failure: there
  is nothing new to report.
- `statecraft project check <ws>/<project>` — renders every state against the
  design system's locally built bundle and reports the ones that throw. This
  is the headless answer to "does it actually render?": no browser and no
  canvas. It catches what `project errors` cannot see until someone opens a
  browser: a state that parses, resolves every name, and still throws on
  mount for want of a context provider. It also prints the stored errors from
  `project errors`, which do not change its exit code. Needs the design
  system built on this machine
  (`statecraft design-system rebuild <ws>/<slug> --wait`). When it cannot
  render, it still prints the stored errors, says why, and exits 2.
- `statecraft design-system create | list | rename | rm` —
  `create --from {none|npm|css}` picks a starter template (see
  Design Systems section above for which to pick) — there is no editor
  equivalent, this verb is the only from-scratch path. `rm` refuses if any
  project still references the DS — surface the error to the user.
- `statecraft component list | edit | revert` — edit a design system's
  components as projects (see Design systems above). `edit` is
  mechanical: it locates the source and lays down the folder, and the
  inlining is yours. `revert` deletes the component project for the
  whole workspace, so confirm with the user first. `list --json` gives
  `inPreview` on each component and `preview.builtAt` /
  `preview.building`.
- `statecraft design-system connect <ws>/<ds> --folder <path>` (or
  `--repo <owner/name>`) — records where a design system's code is. Use
  it for a design system made from YAML, an npm package or a stylesheet,
  for one added on another computer, or to point it at a GitHub or GitLab
  repository. If `component list`/`edit` refuses with "no repo on record",
  this is the fix: rows created before that column existed have none,
  including live ones this machine already builds from. It
  records a location, not a catalogue — if the *components* are stale,
  re-import instead.

Resource refs accept either an id or
`<workspace-slug>/<resource-slug>`. The CLI writes only scaffolding
the daemon then adopts — `project.json` at `project create`,
`_component.json` at `component edit`, and this file at
`sync` — never content the daemon owns (state source, `_order.json`,
the mirrors). New projects reach the folder through the daemon's own
reconcile pass (~5 seconds). Deleting a project in the app moves it to
Trash. Sync sends any unsent edits, then removes the project's files.
Restoring it brings them back. Other files in the folder stay.

**Bringing in a real component library:**

- `statecraft design-system add <folder> --manifest <path> [--workspace <ws>] [--wait]`
  — add a `source.live: true` design system that the daemon rebuilds and
  publishes on every save. `<folder>` is required; type `.` for the
  current folder. `--manifest` names the `statecraft.yaml`, which holds
  every build setting. The daemon and `design-system publish` both read
  it. Its `slug:` names the design system; give `--slug` only when the
  file has none. Without `--manifest`, `add` asks for each setting on a
  terminal, including the bundler (`build.bundler`) and its config file,
  and writes `<folder>/statecraft.yaml`. Off a terminal it needs
  `--slug`, `--framework`, `--entry` and `--bundler` (and
  `--bundler-config` for webpack, Rspack, Rollup, tsup and tsdown) as
  flags. Writing the manifest and passing `--manifest` is simpler.
  After `add` succeeds, read `_design-systems/_status.md` to confirm the
  first build worked; install and bundle errors do not appear in your
  shell output. Or pass `--wait` to wait for the first build. The daemon
  picks up the new design system within seconds. If `_status.md` does
  not show `Status: OK` or `FAIL` after about 30 seconds, run
  `statecraft design-system rebuild <ws>/<slug>`.

  **After `Status: OK`, populate `scope:` and `components:` in
  the YAML.** Both are engineer-authored — the daemon writes
  `_design-systems/<slug>.exports.txt` next to the YAML as a
  copy-from list of the bundle's named exports; copy the components
  you want exposed in states into `scope:`. Then author
  `components:` (catalog with snippets, props, categories) so the
  editor's palette can render insertable entries. Each `components:`
  entry needs a `label`, `tagName`, `category`, `snippet`, and optional
  `props` schema we can't fabricate. Without `components:`, the
  editor's palette is empty and the user can't drag/insert anything in
  the canvas — half of Statecraft's value disappears.

  `_status.md` reports the two half-steps separately, and the difference
  matters. An empty `scope:` is `Status: **WARNING — no components
  declared**` plus a `scope_empty` build warning: **nothing renders**,
  because only names in `scope:` reach a state's render scope and a bare
  `<Button>` is a `ReferenceError`. A populated `scope:` with empty
  `components:` is `Status: **WARNING — palette empty (components still
  render)**`: templates work, only the drag-insert palette is empty.

- `statecraft design-system import start <repo> | --folder <path> --workspace <ws> [--host <h>] [--framework <react|vue>] [--wait] [--publish]`
  — the OTHER door, for when nobody knows the build config. The
  server's import agent reads the codebase, works out framework / entry /
  install / Tailwind / CSS engine / frame, curates the component
  catalogue, and proves it with real builds. It uses the server's
  configured LLM provider (or your personal Anthropic key) and takes
  minutes, so prefer `design-system add` when you can read the repo and
  work the config out yourself — that needs no API key and is instant.
  `--folder` serves a local checkout from this machine, so the command
  must keep running for the whole import (no git host needed). The run
  parks for review: `import status <run>`, then `import accept <run>`,
  `import refine <run> "<what to change>"`, or `import cancel <run>`. It
  ends by producing a `statecraft.yaml`. Save it with
  `import accept <run> --wait --write-manifest statecraft.yaml`. It
  does not replace an existing file unless you add `--force`. Commit
  it, and pass it to `design-system add . --manifest statecraft.yaml`
  to rebuild on each save.

- `statecraft journey import <repo> | --folder <path> --workspace <ws> --design-system <ds> --journey "<name>" --summary "<what it covers>" [--wait]`
  — an agent reads the codebase and rebuilds one user journey as a
  new project, one state per screen, in the design system's framework.
  It takes minutes. It uses the server's configured LLM provider (or
  your personal Anthropic key) if one is set. Without one, your coding
  agent (Claude Code or Codex) does the work: the command starts it on
  this computer and waits until the run ends. Pass `--agent claude-code`
  or `--agent codex` when both are installed. If you are going to write
  the states yourself, `project create` needs neither.
  `--folder` reads a checkout on this machine. In Local mode
  the command can exit before the run ends. On a team server it sends the
  files itself, so keep it running and pass `--wait`.
  `journey survey <repo> | --folder <path> --design-system <ds> --wait`
  lists the journeys an agent finds. Add `--pick <id>,<id>` or
  `--pick all` to build those journeys when the list is ready, or run
  `journey pick <run-id> <id>...` later. Each picked journey builds as a
  separate run. Survey takes `--folder` only in Local mode.
  `journey status <run-id> [--wait]` checks a run's status.
  `journey pick` and `journey refine <run-id> "<change>"` start your
  coding agent again when the run used it, and wait until it finishes.

- `statecraft design-system list --this-computer | rebuild | status | stop-building | publish | update`
  — inspect and manage design systems.
  - `list --this-computer` — table (workspace, slug, framework, manifest
    path, folder) of each design system this computer rebuilds, with
    missing folders flagged. `--json` prints an array.
  - **To change local build settings, edit `statecraft.yaml`** (the
    `install:` / `build:` / `tailwind.build:` / `cssEngine:` / `aliases:`
    blocks) and save; the daemon rebuilds automatically.
  - `publish --manifest <path> [--slug <slug>] [--dry-run] [--build-only] [--clear-pending-edits]`
    — one-shot build and upload (also used in CI with `--token` /
    `STATECRAFT_TOKEN`).
  - `update <ws>/<slug> [--no-wait]` — trigger a server-side update from
    the design system's connected GitHub or GitLab repository.
  - `rebuild <ws>/<slug>` — **force a local rebuild without changing code.**
    Updates the date on the manifest file so the running daemon rebuilds
    within about 150 ms. Use it after editing the YAML's `scope:` /
    `components:` / `additionalModules:` without touching component code,
    to retry a failed build after fixing the cause (`yarn install` in a
    terminal, `nvm install <v>`, etc.), or from scripts. Sync must be
    running; otherwise the daemon picks the change up when it next starts.
    `--wait` waits for the build.
  - `status <ws>/<slug> [--wait]` — the last build, from the server, so
    it works from any computer.
  - `stop-building <ws>/<slug>` — stop rebuilding on this computer. The
    design system stays on the server, so others keep the last published
    build.
  - In `rebuild`, `status`, `update` and `stop-building`, the bare
    `<slug>` works only when the user belongs to 1 workspace.

**Handoff, specs & PR review:**

- `statecraft export <ws>/<project> --repo <owner/name> [--as route|file] [--state <name>] [--wait]`
  — hand off a project (or component edit) to a pull request in a repo
  (or into the local working tree for a folder-imported design system).
- `statecraft propose <ws>/<project> --repo <owner/name> [--destination github-issue|markdown|linear|notion] [--out <path>] [--wait]`
  — generate a structured specification from a project and publish or
  write it out (defaults to `github-issue`).
- `statecraft pr-review --base <branch-or-sha> [--pr <number>] [--timeout <seconds>]`
  — generate visual flow previews for the current branch diff from this
  machine.

**Sync, local server, MCP & auth:**

- `statecraft sync <folder>` / `sync status [--json]` / `sync now` —
  materialise every accessible project into `<folder>` and watch for
  edits. The Statecraft desktop app and `statecraft local start` run
  this in the background; run it yourself on machines that use neither.
  `sync status` shows whether the daemon and file watcher are healthy;
  `sync now` triggers an immediate push/pull cycle.
  `sync <folder>` also persists `<folder>` as the default for
  subsequent verbs so `design-system add` / `project create` print
  resolved paths instead of `<sync-folder>` placeholders.
- `statecraft local start [--no-open] [--port <port>]` / `local stop` / `local status [--json]`
  — start, stop, or inspect the local single-user stack.
- `statecraft mcp` / `mcp install [--client <name>]` / `mcp status [--json]`
  — run the stdio MCP server or register/check it with local coding
  agents (Claude Code, Cursor, Codex, Claude Desktop).
- `statecraft config get | set | unset | list` — per-machine settings.
  There are 2 keys. `sync-folder` is the same value the desktop app's
  sync folder setting writes, and what `sync` persists above, so
  e.g. `statecraft config set sync-folder ~/work` is the headless way
  to pre-configure a sync root before running the daemon. `deployment`
  is the server this machine uses; `statecraft local start` and
  `statecraft login <server>` set it. `get` exits 1 if the key is
  unset, 2 if the key is unknown.
- `statecraft login [<server>] [--no-browser]` / `logout` / `auth status [--json]`
  — manage and inspect stored auth. `login https://editor.example.com`
  signs in to that team server and saves it; with no address, `login`
  signs in to the saved server. `login` opens a browser to sign in (the
  only path that works for Google / GitHub accounts); `--no-browser`
  prints the sign-in URL instead of launching a browser. With no TTY (and
  without `--no-browser`), `login` falls back to email + password
  (`--email <addr>` and `STATECRAFT_PASSWORD`); that's the form to use
  when driving the CLI from a script or an agent. Accounts are created in
  the browser, not from the CLI.
- `statecraft tokens create | list | revoke` — manage workspace API
  tokens (for CI publish and PR review workflows).

When the user asks to "turn this repo into a Statecraft design system",
"import our Tailwind tokens", or "pull our component library into
Statecraft", call `start_design_system_import` if you have Statecraft's
tools, so the user can review the import and press Publish. Without the
tools, write `statecraft.yaml` and run
`statecraft design-system add . --manifest statecraft.yaml` from inside
the repo if you can work out the build config, or `statecraft design-system import start`
to have the import agent work it out — don't route them through the web UI. When they want a quick scratch
workspace, throw-away project, or stub design system pointing at
`@mui/material`, the CRUD verbs above are faster than the GUI — and
for the stub design system, they are the only way: the editor has no
hand-authoring form.

## Sync semantics

- Writes propagate to the canvas in ~2 seconds.
- There is no commit/push step — the daemon is always-on.
- If a state's code changes in the app and in its file, the newer change
  stays. The other one is kept in the frame's history in the app, so
  nothing is lost. Statecraft corrects for the difference between this
  computer's clock and the server's.
- If a state's name or size, a transition or a sticky note changes in both
  places, the app's version stays. The file's version is listed in
  `_status.md` in the project's folder.
- Deleting a state's file or a project's folder moves it to Trash for
  everyone in the workspace. It is not deleted for good. Restoring it in
  the app, or with `statecraft project restore`, brings back the same
  files.
- Sync never removes a file with edits the server does not have, or a
  file that is not part of the project.

## What not to edit

- `snapshots.json`, `comments.json` — round-tripped mirrors; edits silently
  overwritten on the next sync.
- `_component.json` — written from the server's record of which component a
  `component-…` project edits. Rewritten on every reconcile. The *frames*
  in that folder are yours to edit; this file is not.
- YAML files of design systems marked *(built-in — read-only)* in the
  workspace's `AGENTS.md`.
- Any file with a `GENERATED` header (this one, per-workspace `AGENTS.md`,
  `_design-systems/_reference.md`, and `_design-systems/_status.md`).

## When you're stuck

- Component doesn't render? Check `<workspace-slug>/_design-systems/_reference.md`
  for the exact tag name and required props. Don't guess component names.
- Whole design system's components all missing or broken? Check
  `<workspace-slug>/_design-systems/_status.md` — a FAIL there means the
  YAML is structurally broken and the canvas is refusing to load any
  component from the DS. The file names the error and a hint.
- Write seemed to vanish? Check the file wasn't one of the read-only ones
  above, and that the daemon is running (look for `statecraft` in your
  process list, or the sync status in the Statecraft desktop app).
- Transition not firing in the canvas or in Play mode? Confirm the
  `data-transition` value is the transition's `id` from
  `transitions.json` — not its `label` — and that `fromElementPid`
  matches the element's `data-pid`. Checking the files against each other
  will not catch this; the id is what the click looks up.
- Changed a component's source and the canvas still shows the old one? For a
  live design system, check `_design-systems/_status.md` — a failed
  rebuild leaves the last good bundle serving. If someone is viewing a
  **preview**, they are deliberately not seeing the repo: a preview is a
  snapshot built from pending component edits and only changes when it is
  rebuilt.
- Asked to restyle a component everywhere and unsure whether to edit the repo
  or make a pending edit? Edit the repo if the change is agreed; use
  `statecraft component edit` if it is a proposal a designer should see and
  approve before it becomes a pull request.
