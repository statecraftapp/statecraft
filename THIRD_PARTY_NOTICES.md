# Third-party notices

Statecraft's own code is under the MIT licence in [`LICENSE`](./LICENSE). This
file lists the third-party software that Statecraft downloads, bundles or
keeps in this repository, and the licence each one is under. It does not
repeat every npm package and Rust crate. See
[Full dependency lists](#full-dependency-lists) for how to generate those.

## Convex backend

- **What:** `convex-local-backend`, the database and function runtime behind
  every Statecraft install.
- **Source:** <https://github.com/get-convex/convex-backend>. The version is
  pinned in [`scripts/local/backend.lock.json`](./scripts/local/backend.lock.json)
  (tag and sha256 digest for each platform).
- **Licence:** Functional Source License 1.1, Apache 2.0 Future License
  (FSL-1.1-Apache-2.0), copyright Convex, Inc. Full text:
  <https://github.com/get-convex/convex-backend/blob/main/LICENSE.md>.
- **How it reaches you:**
  - It is not in this repository.
  - The desktop app and `statecraft local start` download it from the
    project's GitHub releases on first start, check its digest, and keep it in
    `~/.statecraft/local/bin/`.
  - The Docker image built from [`Dockerfile`](./Dockerfile) downloads it at
    build time and copies it into the image, with the licence text from the
    same tag beside it at `/opt/statecraft/backend/<tag>/LICENSE.md`.
- The FSL is not an open-source licence. It governs your use of the backend,
  not your use of Statecraft's code. Read it before you build a commercial
  product or service on it.

`scripts/local/lib/adminKey.mjs` reimplements the backend's admin-key format
(`crates/keybroker`) so a local install can mint its own admin key without a
network connection. It is written for this repository and contains no code
copied from the backend.

## Node.js

- **What:** the Node.js runtime inside the macOS desktop app, so the app runs
  on a Mac with no Node installed.
- **Version:** pinned in [`scripts/local/node.lock.json`](./scripts/local/node.lock.json).
- **Licence:** MIT, plus the licences of the components Node.js bundles. The
  desktop app keeps Node's own `LICENSE` file beside the runtime
  (`scripts/local/fetch-node.mjs`). Full text:
  <https://github.com/nodejs/node/blob/main/LICENSE>.
- Not in this repository. It is downloaded when the desktop app is built.

## Software in the Docker image

[`.github/workflows/docker.yml`](./.github/workflows/docker.yml) builds
[`Dockerfile`](./Dockerfile) and publishes `ghcr.io/statecraftapp/statecraft`.
The image is based on `node:24-bookworm-slim` (Debian) and includes:

- **Statecraft** under the MIT licence in [`LICENSE`](./LICENSE).
- **`convex-local-backend`** under FSL-1.1-Apache-2.0, with its licence text at
  `/opt/statecraft/backend/<tag>/LICENSE.md` in the image.
- **fnm** (<https://github.com/Schniz/fnm>, pinned by `FNM_VERSION` in
  `Dockerfile`) under GPL-3.0 (text at `/usr/share/common-licenses/GPL-3` in the
  Debian base image, source at the matching tag on GitHub). It is a separate
  program that design-system builds call to install a repository's pinned Node
  version. Statecraft does not link to it.
- **Node.js, corepack (pnpm and Yarn), and Debian packages** (`git`, `curl`,
  `unzip`, `python3`, `make`, `g++`, `tini`), which carry their own licences
  under `/usr/share/doc/*/copyright` in the image.

If you redistribute `ghcr.io/statecraftapp/statecraft` or publish an image built
from `Dockerfile`, the licence terms of each included component apply to you.

## Fonts

Fonts committed in this repository are not under the MIT licence.

| File | Font | Licence |
| --- | --- | --- |
| `extension/vendor/fonts/jetbrains-mono-500.woff2` | JetBrains Mono | SIL Open Font License 1.1. Text in `extension/vendor/fonts/LICENSE-JetBrainsMono.txt`. |
| `extension/vendor/fonts/switzer-{400,500,600}.woff2` (not in this repository; downloaded by `extension/build.mjs` and embedded in the built extension) | Switzer, from Fontshare | ITF Free Font License: <https://www.fontshare.com/licenses/itf-ffl>. The licence does not allow the font files in a public repository, so each build fetches its own copy. |
| `public/fonts/inter-latin-*-normal.woff2`, `public/fonts/inter-latin-ext-*-normal.woff2` | Inter, weights 300 to 700, from `@fontsource/inter` 5.2.8 (Google Fonts v20) | SIL Open Font License 1.1, copyright 2016 The Inter Project Authors. Text in `public/fonts/LICENSE-Inter.txt`. |
| `public/fonts/JetBrainsMono-*.woff2` | JetBrains Mono, weights 300 to 700 | SIL Open Font License 1.1, copyright 2020 The JetBrains Mono Project Authors. Text in `public/fonts/LICENSE-JetBrainsMono.txt`. |

The editor and every preview frame load these fonts from their own origin
through `public/fonts/fonts.css`. The editor does not ship Switzer, because
its licence does not allow redistribution. The interface font stack
(`--font-sans` in `src/ui/Root/chalk-tokens.css`) names Switzer first and uses
Inter when Switzer is not installed.

## Code and build output in this repository

| Path | Origin | Licence |
| --- | --- | --- |
| `src/components/shadcn-ui/` | Components based on shadcn/ui (<https://github.com/shadcn-ui/ui>) | MIT, copyright (c) 2023 shadcn |
| `public/builtin-css/heroui.css` | Tailwind output of the HeroUI plugin (`@heroui/react` 2.8.6), built by `scripts/regen-plugin-css.sh` | MIT (HeroUI, Tailwind CSS) |
| `public/builtin-css/konsta.css` | Tailwind output of Konsta UI (`konsta` 3.1.4), built by `scripts/regen-plugin-css.sh` | MIT (Konsta UI, Tailwind CSS) |
| `public/vendor/tailwindcss-play-3.4.17.js` | The Tailwind CSS Play CDN script, version 3.4.17, from `https://cdn.tailwindcss.com/3.4.17`. Preview frames load it from their own origin when a design system turns Tailwind on. | MIT (Tailwind CSS, copyright Tailwind Labs, Inc.), plus the licences of the packages it bundles, such as PostCSS (MIT) |
| `daemon/core/src/*_embedded/*.mjs` | Bundles built from this repository's own scripts, including npm dependencies such as Babel | MIT (Statecraft), plus the licences of the bundled packages |

`public/builtin-bundles/` is built by `npm run build:shadcn-bundle` and is not
committed. It bundles shadcn/ui-based components with Radix UI (MIT) and Lucide
icons (ISC).

`/vendor/react@18.3.1/`, `/vendor/react-dom@18.3.1/`,
`/vendor/react-router-dom@7.18.7/` and `/vendor/wouter@3.5.0/` are built from
the installed npm packages by `vite.vendor-modules.ts` during every editor and
canvas build, and are not committed. React and ReactDOM are MIT, copyright
Facebook, Inc. and its affiliates. React Router is MIT, copyright React
Training LLC, Remix Software Inc. and Shopify Inc. wouter is under the Unlicense.

Built-in design systems listed in `convex/builtin/` load their packages from
`esm.sh` at runtime. Statecraft does not redistribute them.

## Full dependency lists

The editor, worker, relay, CLI release archives and desktop app bundle their
npm and Rust dependencies. To list every package and its licence:

```sh
# npm: run in the repo root, services/journey-worker, services/relay,
# daemon/tray and extension, after npm ci in each
npx license-checker --production --summary
npx license-checker --production --csv > licences.csv

# Rust: the daemon workspace (CLI, sync core, desktop app)
cd daemon
cargo metadata --format-version 1 --locked \
  | jq -r '.packages[] | "\(.name) \(.version) \(.license)"' | sort -u
```

`cargo install cargo-about` gives a formatted report if you need one.

### Summary of the last check (26 November 2026)

- **npm production trees** (root, worker, relay, desktop app, extension): MIT,
  ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, 0BSD, MIT-0, Unlicense. One
  data package, `caniuse-lite`, is CC-BY-4.0, which needs attribution and is
  met by its own licence file. No GPL, LGPL, AGPL or MPL packages.
- **Rust crates:** mostly MIT, Apache-2.0 or both, with BSD, ISC, Zlib,
  Unicode-3.0, CC0-1.0 and CDLA-Permissive-2.0 (`webpki-roots`). `r-efi` offers
  LGPL-2.1 as one of three options and is used under MIT or Apache-2.0.
  Five crates are MPL-2.0: `option-ext` (used by `directories`, linked into
  the CLI and sync core) and `cssparser`, `cssparser-macros`, `dtoa-short` and
  `selectors` (used by Tauri's `tauri-utils`). MPL-2.0 applies file by file.
  These crates are used unmodified and their source is on crates.io.
