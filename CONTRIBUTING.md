# Contributing to Statecraft

Read [`ARCHITECTURE.md`](./ARCHITECTURE.md) for a map of the runtime processes,
directories, and data flow before making structural changes. Participation is
governed by [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md).

## What you need

- Node.js 22.13 or later (22.13+, 24 or 26), for built-in `node:sqlite`.
- Rust (stable), for the `statecraft` CLI, the sync daemon and the desktop app.
  **Not required** for frontend-only or backend-only changes (see
  [Work on the editor without Rust](#work-on-the-editor-without-rust) below).
- macOS or Linux. The desktop app builds on both macOS and Linux. On Windows, develop
  inside WSL2 (Ubuntu 24.04 recommended).

## Run from source

Install dependencies from the repo root:

```sh
npm ci
npm --prefix services/journey-worker ci
npm --prefix services/relay ci
npm --prefix daemon/tray ci
```

Build the embedded JS bundles and the CLI. The worker calls it to build design
systems:

```sh
npm run build:embedded
cd daemon
cargo build --release -p statecraft
# put daemon/target/release/statecraft on your PATH, or set STATECRAFT_BIN
```

### Run the whole stack

```sh
npm run build:local   # builds dist-local/
npm run local         # runs the backend, worker and editor
```

Open the editor at <http://editor.localhost:6310>. Data is kept in
`~/.statecraft/local/`.

### Work on the editor with hot reload

Build the bundle once with `npm run build:local`. Then start only the backend,
with its own data folder:

```sh
npm run local -- --backend-only --data-dir ~/.statecraft-hot-reload
```

Then, in `.env.local`:

```sh
VITE_BACKEND_URL=http://127.0.0.1:3290
```

And in two more terminals:

```sh
npm run dev          # editor
npm run dev:canvas   # the canvas iframe bundle
```

Open <http://editor.localhost:4200> and create an account with any email and
password. The canvas does not connect from `127.0.0.1:4200`. Sign-up is refused
if the data folder already has a user, which is why this setup has its own.

### Work on the editor without Rust

Changes confined to `src/`, `backend/`, `server/`, or `services/` do not require
a Rust toolchain:

1. Install only the Node dependencies (`npm ci`, plus `services/journey-worker`
   and `services/relay` if touching those services).
2. Download a prebuilt `statecraft` binary from the
   [latest release](https://github.com/statecraftapp/statecraft/releases/latest)
   and place it on `PATH` (or set `STATECRAFT_BIN`) if design-system builds are
   needed; skip this step for pure editor/canvas UI work.
3. Run `npm run build:local`, start the backend with
   `npm run local -- --backend-only --data-dir ~/.statecraft-hot-reload`, and
   run `npm run dev` and `npm run dev:canvas` as above.

### Regenerate backend types

After changing exported functions or schema in `backend/`:

```sh
node scripts/local/codegen.mjs
```

This regenerates `backend/_generated/` offline.

## Check your change

Run the full check suite from the repository root:

```sh
npm run check
```

`npm run check` runs ESLint, every TypeScript check, the TypeScript test
suite, the repository guard scripts, and the Rust tests together. (If you used
the no-Rust setup above without installing every subpackage, run the relevant
individual checks below instead.)

To run individual checks while working:

```sh
npx tsc -b                                                  # src, backend and vite.config.ts
npx tsc --noEmit -p server/tsconfig.json                    # server runtime
npx tsc --noEmit -p backend/tsconfig.json                    # backend
npx tsc --noEmit -p services/journey-worker/tsconfig.json   # worker (pass --noEmit)
npx tsc --noEmit -p services/build-driver/tsconfig.json     # build driver
npx tsc --noEmit -p services/relay/tsconfig.json            # folder relay
npx tsc --noEmit -p daemon/tray/tsconfig.json               # desktop app UI
npm test                                                    # Node test runner (tsx --test)
npm run lint                                                # ESLint
npm run check-rust                                          # cargo test (core, CLI, and tray)
```

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep each pull request to one change.
3. Write commit messages that say what the change does.
4. Sign off every commit (see below).
5. Open a pull request against `main`. Say what you changed, why, and how you
   checked it.

Report security problems privately. Do not open a pull request or issue for
them. See [`SECURITY.md`](./SECURITY.md).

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
