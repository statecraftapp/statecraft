# Bundled webfonts

Four `.woff2` files, shipped inside the extension package and registered at
runtime — by `popup.html` via `@font-face`, and by the content script via the
`FontFace` API (it injects into someone else's page, so it can rely on neither
that page's connectivity nor its CSP).

JetBrains Mono is committed. The three Switzer files are not: `build.mjs`
downloads them from Fontshare on the first build and reuses them after that.
The ITF Free Font License does not allow the font files to be distributed
through a public repository, but does allow embedding them in an application.
See the `VENDOR_DIR` comment in `build.mjs`.

| File | Family | Weight | Source |
| --- | --- | --- | --- |
| `switzer-400.woff2` | Switzer | 400 | [Fontshare](https://www.fontshare.com/fonts/switzer) |
| `switzer-500.woff2` | Switzer | 500 | Fontshare |
| `switzer-600.woff2` | Switzer | 600 | Fontshare |
| `jetbrains-mono-500.woff2` | JetBrains Mono | 500 | [Google Fonts](https://fonts.google.com/specimen/JetBrains+Mono) |

Only the weights the extension actually uses are bundled (`--fw-regular` /
`-medium` / `-semibold` for Switzer; `--fw-medium` for the mono eyebrows and the
overlay's tag chip). The Google copy is the `latin` subset, which covers ASCII
plus the `↑ ↓ ·` glyphs in the overlay hint bar.

## Licences

- **JetBrains Mono** — SIL Open Font Licence 1.1. Full text committed here as
  `LICENSE-JetBrainsMono.txt`. Embedding and redistribution are permitted; the
  font is not sold on its own and the reserved name is unchanged.
- **Switzer** — Indian Type Foundry Free Font Licence, via Fontshare:
  <https://www.fontshare.com/licenses/itf-ffl>. Free for personal and commercial
  use, including embedding in applications. Section 02 forbids making the font
  files available through a repository or publicly accessible server, so they
  are not committed. Each build fetches its own copy from Fontshare.
