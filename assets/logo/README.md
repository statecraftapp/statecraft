# Logo source files

Drop your master SVGs here. The generation pipeline (`npm run generate:icons`) reads from this directory and writes platform assets into `public/` and `daemon/tray/src-tauri/icons/`.

## Required files

| File | Used for |
|---|---|
| `logo-mark.svg` | Square sigil — favicons, Tauri bundle icon, PWA icons, apple-touch-icon, OG image composition |
| `logo-wordmark.svg` | Horizontal lockup (mark + "statecraft") — landing page logo file |

## Optional files

| File | Used for |
|---|---|
| `logo-mark-mono.svg` | Single-color square mark used for macOS tray (template image) and mono-dark / mono-light web variants. If missing, the pipeline tries to derive a mono version by replacing `currentColor` in `logo-mark.svg`. If `logo-mark.svg` doesn't use `currentColor`, provide this file explicitly. |
| `logo-wordmark-mono.svg` | Same idea for the wordmark. |

## Authoring rules

- **No baked-in padding.** Use a tight `viewBox`. The pipeline adds safe areas per target.
- **`viewBox` required.** Omit hardcoded `width` / `height`, or make them match the viewBox proportionally.
- **Convert wordmark text to paths.** `<text>` + web fonts won't rasterize into PNGs.
- **Mono SVGs: single flat fill, no gradients/filters/masks.** macOS template mode flattens by alpha — anything non-solid looks wrong.
- **Use `fill="currentColor"` in mono SVGs** so the pipeline can tint them to any color via string replacement.
- **Integer path coordinates** where possible — smaller post-svgo files.

## Workflow

1. Drop `logo-mark.svg` and `logo-wordmark.svg` (and optionally `logo-mark-mono.svg`) into this directory.
2. Run `npm run generate:icons` from the repo root. The script installs its own deps under `scripts/node_modules`, then writes every platform asset.
3. Apply the follow-up config edits below.

## Follow-up config edits (after first successful run)

These edits are held back from automation because they reference files that don't exist until generation runs — applying them early would leave the site with 404ing favicons.

- **`index.html`** — replace `<link rel="icon" type="image/svg+xml" href="/vite.svg" />` with:
  ```html
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="alternate icon" href="/favicon.ico" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  <link rel="manifest" href="/site.webmanifest" />
  <meta name="theme-color" content="#121316" />
  <meta property="og:image" content="/og-image.png" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content="/og-image.png" />
  ```
- **`daemon/tray/src-tauri/tauri.conf.json`** — expand `bundle.icon` to:
  ```json
  "icon": [
    "icons/32x32.png",
    "icons/128x128.png",
    "icons/128x128@2x.png",
    "icons/icon.icns",
    "icons/icon.ico"
  ]
  ```
- **`src/marketing/Landing.tsx`** — optional: swap the inline `Logo()` component for `<img src="/logo-wordmark.svg" alt="statecraft" />` so the wordmark lives in one place.
- **Cleanup** — delete `public/vite.svg` and `src/assets/react.svg` once nothing references them.

## Safe-area insets the pipeline applies

| Target | Inset per side |
|---|---|
| macOS `.icns` bundle icon | ~10% (Apple icon grid) |
| Windows `.ico` | ~5% |
| `apple-touch-icon.png` | ~10% |
| PWA `icon-512.png` maskable | 20% |
| `favicon.svg` / `favicon.ico` | 2–4% |
| macOS tray template (22 / 44 / 66) | ~5% |
| OG image (1200×630) | mark sized at ~40% of height, centered |
