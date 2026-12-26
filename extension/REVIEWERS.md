# Build instructions (AMO source code review)

This archive is the complete source for **Statecraft Trace**. The submitted
package is produced by a single esbuild pass; there is no minification, no
obfuscation and no remotely-hosted code.

## Requirements

- Node.js 20 or newer (no other system tooling)
- Network access for `npm ci` only — the build itself is offline

## Build

```sh
npm ci
STATECRAFT_BACKEND_URL=<backend URL> STATECRAFT_SITE_URL=<editor URL> \
  node build.mjs --release --target=firefox
```

`--release` matters: it is how the submitted package was built. It refuses to
build unless `STATECRAFT_BACKEND_URL` and `STATECRAFT_SITE_URL` name the server
the package is for, and it drops the development `key` from `manifest.json`.

The output is `dist/firefox/`, which corresponds file-for-file to the submitted
package.

## What the build does

1. Bundles `src/background.ts`, `src/content.ts` and `src/popup.ts` with esbuild
   (`format: 'iife'`, no minify, no source maps). Version and the backend URLs
   are substituted in via esbuild `define` — see the `define` block in
   `build.mjs`.
2. Substitutes the design tokens and `@font-face` rules into `src/popup.html`,
   which is a template, not a static file.
3. Copies `manifest.firefox.json` to `manifest.json`, stamping `version` from
   `package.json` and the backend host permission from `STATECRAFT_BACKEND_URL`.
4. Generates `icons/icon{16,32,48,128}.png` from the vector geometry in
   `build.mjs` (a small hand-written rasterizer plus PNG encoder — the repo
   ships no prebuilt icon binaries).
5. Copies the four webfonts from `vendor/fonts/`.

## Determinism notes

- `package-lock.json` is included. Please use `npm ci` rather than `npm install`
  — a different esbuild patch release produces different bytes.
- `vendor/` holds the only two build inputs originating outside this folder: the
  design-token CSS (copied from the main Statecraft app) and the webfonts. They
  are included in this archive precisely so it rebuilds standalone and offline.
- The zip writer pins entry timestamps to a fixed date, so archive bytes do not
  depend on the clock.

## Font licences

See `vendor/fonts/README.md` for provenance and licensing of the four bundled
`.woff2` files (SIL OFL 1.1 and the ITF Free Font Licence).

## Data handling

The extension transmits captured page content (a computed-DOM digest and a
screenshot of the tab the user explicitly invoked it on) to Statecraft's own
backend, associated with the user's signed-in Statecraft account. This is the
extension's entire purpose. Nothing is collected in the background: a capture
happens only on an explicit user gesture in the popup. Declared in the manifest
as `data_collection_permissions.required: ["websiteContent"]`.
