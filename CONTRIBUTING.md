# Contributing to Statecraft

## What you need

- Node.js 22 or later, on an even-numbered major version (22, 24 or 26). The
  Convex backend refuses odd-numbered versions for its Node actions.
- Rust (stable), for the `statecraft` CLI, the sync daemon and the desktop app.
- `unzip`, to unpack the Convex backend on first start.
- macOS or Linux. The desktop app builds on macOS only.

## Run from source

Install dependencies from the repo root:

```sh
npm ci
```

Build the CLI. The worker calls it to build design systems:

```sh
cd daemon
cargo build --release -p statecraft
# put daemon/target/release/statecraft on your PATH, or set STATECRAFT_BIN
```

### Run the whole stack

```sh
npm run build:local   # builds dist-local/
npm run local         # runs the backend, worker, relay and editor
```

Open the editor at <http://editor.localhost:6310>. Data is kept in
`~/.statecraft/local/`. The first start downloads the Convex backend (about
60 MB) from GitHub.

### Work on the editor with hot reload

Start only the backend:

```sh
npm run local -- --backend-only
```

Then, in `.env.local`:

```sh
VITE_CONVEX_URL=http://127.0.0.1:3290
```

And in two more terminals:

```sh
npm run dev          # editor, http://127.0.0.1:4200
npm run dev:canvas   # the canvas iframe bundle
```

### Regenerate Convex types

After you change anything in `convex/`:

```sh
node scripts/local/codegen.mjs
```

This regenerates `convex/_generated/` against a throwaway local backend.

Never point codegen or `convex dev` at a shared deployment. Pushing functions
to a deployment replaces the functions that are already there.

## Check your change

There is no test framework for the TypeScript code. Run all four type checks:

```sh
npx tsc --noEmit -p tsconfig.app.json                       # src and convex
npx tsc --noEmit -p convex/tsconfig.json                    # convex
npx tsc --noEmit -p services/journey-worker/tsconfig.json   # worker
npx tsc --noEmit -p services/relay/tsconfig.json            # relay
```

The worker and relay need `npm ci` in their own folders first.

Do not use `npx tsc -p tsconfig.json`. The root config has no files, so it
checks nothing. Do not use `tsc -b` on its own. It writes `.js` files into
`convex/`.

Then:

```sh
npm run lint
(cd daemon && cargo build --workspace)
npm run check-rust   # cargo test for the sync core, CLI and desktop app
```

`npm run check` runs lint, type checks, the repository guards and the Rust
tests together.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep each pull request to one change.
3. Write commit messages that say what the change does.
4. Sign off every commit (see below).
5. Open a pull request against `main`. Say what you changed, why, and how you
   checked it.

Report security problems privately. Do not open a pull request or issue for
them. See [`SECURITY.md`](./SECURITY.md).

## Publish the Railway template

The **Deploy on Railway** button in `README.md` opens a Railway template. To
publish a new one:

1. Create a Railway project with the `statecraft` and `canvas` services, set up
   as [`deploy/railway/README.md`](deploy/railway/README.md) describes (leave `SIGN_UP_EMAILS` and
   `ANTHROPIC_API_KEY` as optional template prompts).
2. In Railway **Project Settings -> Convert to Template** (or **Workspace
   Settings -> Templates -> New Template**), publish the template and copy its
   template URL (`https://railway.com/new/template/<TEMPLATE_ID>`).
3. Add the badge to `README.md`:
   ```markdown
   [![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template/<TEMPLATE_ID>)
   ```

## Developer Certificate of Origin

There is no contributor licence agreement. Instead, every commit must be
signed off under the Developer Certificate of Origin 1.1. A sign-off means you
agree to the text below.

Add the sign-off with `-s`:

```sh
git commit -s -m "Fix the frame resize handle on Vue projects"
```

This adds a line to the commit message:

```
Signed-off-by: Your Name <you@example.com>
```

Use your real name and an email address you can be contacted at. Pull requests
with unsigned commits cannot be merged. To sign off commits you have already
made, run `git rebase --signoff main`.

Contributions are accepted under the MIT licence in [`LICENSE`](./LICENSE).

```
Developer Certificate of Origin
Version 1.1

Copyright (C) 2004, 2006 The Linux Foundation and its contributors.

Everyone is permitted to copy and distribute verbatim copies of this
license document, but changing it is not allowed.


Developer's Certificate of Origin 1.1

By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```

Source: <https://developercertificate.org>
