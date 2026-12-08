#!/usr/bin/env node
// Logo asset pipeline. Reads master SVGs from ../assets/logo/ and writes:
//   - daemon/tray/src-tauri/icons/tray/{trayIcon,trayIcon@2x,trayIcon@3x}.png
//   - daemon/tray/src-tauri/icons/{icon.png,icon.ico,icon.icns,32x32.png,...}   (via @tauri-apps/cli)
//   - public/{favicon.svg,favicon.ico,apple-touch-icon.png,icon-192.png,icon-512.png,og-image.png,logo-wordmark.svg}
//
// Usage: npm run generate:icons   (from repo root)

import { promises as fs } from "node:fs";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import sharp from "sharp";
import { optimize as svgoOptimize } from "svgo";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const LOGO_DIR = path.join(REPO_ROOT, "assets", "logo");
const PUBLIC_DIR = path.join(REPO_ROOT, "public");
const TAURI_ICON_DIR = path.join(REPO_ROOT, "daemon", "tray", "src-tauri", "icons");
const TRAY_DIR = path.join(TAURI_ICON_DIR, "tray");
const BUILD_DIR = path.join(LOGO_DIR, ".build");

// Brand tokens (keep in sync with src/marketing/landing.css)
const MONO_DARK = "#121316";
const MONO_LIGHT = "#efe9dc";
const TEMPLATE_BLACK = "#000000";
const OG_BG = "#d8dbdf"; // Chalk `--ink-0`

// Source-SVG fill colors the tinter treats as "the logo color" (recolorable).
// Any fill in this set becomes the requested tint target.
const TINTABLE_FILLS = ["currentColor", MONO_DARK, "#000000", "#000", "black"];

async function main() {
  const sources = await resolveSources();

  await fs.mkdir(BUILD_DIR, { recursive: true });
  await fs.mkdir(PUBLIC_DIR, { recursive: true });
  await fs.mkdir(TAURI_ICON_DIR, { recursive: true });
  await fs.mkdir(TRAY_DIR, { recursive: true });

  console.log("→ optimizing source SVGs");
  const markSvg = await optimizeSvg(sources.mark);
  const monoSvg = sources.mono ? await optimizeSvg(sources.mono) : tintCurrentColor(markSvg, TEMPLATE_BLACK);
  const wordmarkSvg = await optimizeSvg(sources.wordmark);

  console.log("→ writing landing page logo wordmark");
  await fs.writeFile(path.join(PUBLIC_DIR, "logo-wordmark.svg"), wordmarkSvg);

  // 12.5% inset → ~2px padding at 16px favicon size.
  const FAVICON_INSET = 0.125;

  console.log("→ writing favicon.svg (mark, 12.5% inset, light/dark adaptive)");
  const faviconSvg = makeThemeAwareFavicon(padSvg(markSvg, FAVICON_INSET));
  await fs.writeFile(path.join(PUBLIC_DIR, "favicon.svg"), faviconSvg);

  console.log("→ rasterizing favicon.ico (16/32/48)");
  const favIcoBuffers = await Promise.all(
    [16, 32, 48].map((size) => rasterize(padSvg(markSvg, FAVICON_INSET), size)),
  );
  await fs.writeFile(path.join(PUBLIC_DIR, "favicon.ico"), pngBuffersToIco(favIcoBuffers));

  console.log("→ apple-touch-icon (180, 10% inset)");
  await fs.writeFile(
    path.join(PUBLIC_DIR, "apple-touch-icon.png"),
    await rasterize(padSvg(markSvg, 0.1), 180),
  );

  console.log("→ PWA icons (192, 512 maskable)");
  await fs.writeFile(
    path.join(PUBLIC_DIR, "icon-192.png"),
    await rasterize(padSvg(markSvg, 0.2), 192),
  );
  await fs.writeFile(
    path.join(PUBLIC_DIR, "icon-512.png"),
    await rasterize(padSvg(markSvg, 0.2), 512),
  );

  console.log("→ tray template icons (22/44/66, 5% inset)");
  const trayTemplateSvg = padSvg(tintCurrentColor(monoSvg, TEMPLATE_BLACK), 0.05);
  await fs.writeFile(path.join(TRAY_DIR, "trayIcon.png"), await rasterize(trayTemplateSvg, 22));
  await fs.writeFile(path.join(TRAY_DIR, "trayIcon@2x.png"), await rasterize(trayTemplateSvg, 44));
  await fs.writeFile(path.join(TRAY_DIR, "trayIcon@3x.png"), await rasterize(trayTemplateSvg, 66));

  console.log("→ mono-dark / mono-light wordmark PNGs (for embeds)");
  await fs.writeFile(
    path.join(BUILD_DIR, "wordmark-mono-dark.png"),
    await rasterize(tintCurrentColor(wordmarkSvg, MONO_DARK), 1024, { fit: "contain" }),
  );
  await fs.writeFile(
    path.join(BUILD_DIR, "wordmark-mono-light.png"),
    await rasterize(tintCurrentColor(wordmarkSvg, MONO_LIGHT), 1024, { fit: "contain" }),
  );

  console.log("→ staging 1024px bundle-icon source (white squircle + dark mark)");
  const bundleSrc = path.join(BUILD_DIR, "tauri-source-1024.png");
  await fs.writeFile(bundleSrc, await buildBundleSourcePng(markSvg));

  console.log("→ running `tauri icon` to generate .icns / .ico / PNG set");
  await runTauriIcon(bundleSrc, TAURI_ICON_DIR);

  console.log("→ OG image (1200×630, mark + wordmark on brand-color canvas)");
  await writeOgImage(wordmarkSvg, path.join(PUBLIC_DIR, "og-image.png"));

  console.log("✓ done");
}

// ── source resolution ────────────────────────────────────────────────────────

async function resolveSources() {
  const mark = path.join(LOGO_DIR, "logo-mark.svg");
  const wordmark = path.join(LOGO_DIR, "logo-wordmark.svg");
  const mono = path.join(LOGO_DIR, "logo-mark-mono.svg");

  const missing = [mark, wordmark].filter((p) => !existsSync(p));
  if (missing.length > 0) {
    console.error("Missing required source SVGs:");
    for (const p of missing) console.error("  - " + path.relative(REPO_ROOT, p));
    console.error("\nSee assets/logo/README.md for the file spec.");
    process.exit(1);
  }

  return {
    mark,
    wordmark,
    mono: existsSync(mono) ? mono : null,
  };
}

// ── SVG utilities ────────────────────────────────────────────────────────────

async function optimizeSvg(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  const result = svgoOptimize(raw, {
    multipass: true,
    plugins: [
      {
        name: "preset-default",
        params: { overrides: { removeViewBox: false, removeUnknownsAndDefaults: { keepCurrentColor: true } } },
      },
    ],
  });
  return result.data;
}

// Replace every "tintable" fill color (see TINTABLE_FILLS) with the target hex.
// Handles both `fill="..."` attributes and `currentColor` string references.
function tintCurrentColor(svg, hex) {
  let out = svg;
  for (const from of TINTABLE_FILLS) {
    if (from === "currentColor") {
      out = out.replace(/currentColor/g, hex);
    } else {
      // case-insensitive match on the hex value inside a fill="..." attribute
      const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`(fill\\s*=\\s*")${escaped}(")`, "gi"), `$1${hex}$2`);
    }
  }
  return out;
}

// Expand the viewBox so the original content sits inside `1 - 2*inset` of the new frame.
// inset=0.10 → content occupies central 80%, leaving 10% empty border on each side.
function padSvg(svg, inset) {
  if (inset <= 0) return svg;
  const match = svg.match(/viewBox\s*=\s*"([^"]+)"/);
  if (!match) return svg;
  const parts = match[1].trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some(Number.isNaN)) return svg;
  const [x, y, w, h] = parts;
  const scale = 1 / (1 - 2 * inset);
  const nw = w * scale;
  const nh = h * scale;
  const nx = x - (nw - w) / 2;
  const ny = y - (nh - h) / 2;
  const nb = `${round(nx)} ${round(ny)} ${round(nw)} ${round(nh)}`;
  return svg.replace(/viewBox\s*=\s*"[^"]+"/, `viewBox="${nb}"`);
}

function round(n) {
  return Math.round(n * 100) / 100;
}

// Inject a <style> block that swaps the fill based on prefers-color-scheme.
// CSS rules beat SVG presentation attributes, so the original `fill="#..."` on
// paths is overridden. Modern browsers (Chrome, Firefox, Safari 15.4+) honor
// prefers-color-scheme inside favicon SVGs.
function makeThemeAwareFavicon(svg) {
  const styleBlock = `<style>path{fill:${MONO_DARK}}@media(prefers-color-scheme:dark){path{fill:${MONO_LIGHT}}}</style>`;
  return svg.replace(/(<svg\b[^>]*>)/, `$1${styleBlock}`);
}

// ── rasterization ────────────────────────────────────────────────────────────

async function rasterize(svg, size, opts = {}) {
  const { fit = "contain" } = opts;
  const density = densityForTarget(svg, size);
  return sharp(Buffer.from(svg), { density })
    .resize(size, size, { fit, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

// Compute a DPI that renders the SVG's longest viewBox edge at >= `targetPx`
// pixels natural size, so sharp's subsequent resize() always scales DOWN (crisp)
// rather than up. Clamped to sharp's safe range [72, 10000].
function densityForTarget(svg, targetPx) {
  const match = svg.match(/viewBox\s*=\s*"([^"]+)"/);
  if (!match) return 384;
  const parts = match[1].trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some(Number.isNaN)) return 384;
  const [, , w, h] = parts;
  const longest = Math.max(w, h);
  if (longest <= 0) return 384;
  const density = Math.ceil((targetPx / longest) * 72);
  return Math.min(Math.max(density, 72), 10000);
}

// ── Bundle icon (white squircle background + centered dark mark) ─────────────

const BUNDLE_CANVAS = 1024;
// Pure flat white per the brand's light background (chalk `--ink-0` = #fff).
// No gradient/shadow/border — keeps the dock icon identical in feel to the
// favicon + apple-touch-icon (black `#121316` mark on white).
const BUNDLE_BG = "#ffffff";
// Apple's macOS app-icon grid: the rounded-square body fills only ~824px of the
// 1024px canvas (~80.5% of the slot), leaving a ~100px transparent safe-area
// margin on every side. `tauri icon` does NOT add this padding — it just resizes
// the source PNG into the .icns/.ico slots — so the source must carry it.
// Without the margin the dock renders the icon ~20-25% larger than its correctly
// inset native neighbours (i.e. it looks oversized).
const BUNDLE_BODY = 824;
const BUNDLE_BODY_OFFSET = Math.round((BUNDLE_CANVAS - BUNDLE_BODY) / 2); // 100
// Apple's macOS 11+ app-icon corner radius is ~22.37% of the body edge.
const BUNDLE_CORNER_RADIUS = Math.round(BUNDLE_BODY * 0.2237); // ~184
// Mark occupies this fraction of the *body* (not the full canvas); tuned for
// visual balance inside the squircle (too large looks cramped; too small looks
// like a floating dot).
const BUNDLE_MARK_FRACTION = 0.6;

async function buildBundleSourcePng(rawMarkSvg) {
  const bgSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BUNDLE_CANVAS} ${BUNDLE_CANVAS}"><rect x="${BUNDLE_BODY_OFFSET}" y="${BUNDLE_BODY_OFFSET}" width="${BUNDLE_BODY}" height="${BUNDLE_BODY}" rx="${BUNDLE_CORNER_RADIUS}" ry="${BUNDLE_CORNER_RADIUS}" fill="${BUNDLE_BG}"/></svg>`;
  const bg = await sharp(Buffer.from(bgSvg), { density: 72 })
    .resize(BUNDLE_CANVAS, BUNDLE_CANVAS)
    .png()
    .toBuffer();

  const markSize = Math.round(BUNDLE_BODY * BUNDLE_MARK_FRACTION);
  const markTinted = tintCurrentColor(rawMarkSvg, MONO_DARK);
  const mark = await rasterize(markTinted, markSize);

  return sharp(bg)
    .composite([{ input: mark, gravity: "center" }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

// ── OG image ─────────────────────────────────────────────────────────────────

async function writeOgImage(wordmarkSvg, outPath) {
  const W = 1200;
  const H = 630;
  const wordmarkTinted = tintCurrentColor(wordmarkSvg, MONO_DARK);
  const targetHeight = Math.round(H * 0.24);
  const wordmarkPng = await sharp(Buffer.from(wordmarkTinted), { density: 384 })
    .resize({ height: targetHeight })
    .png()
    .toBuffer();

  await sharp({
    create: {
      width: W,
      height: H,
      channels: 4,
      background: OG_BG,
    },
  })
    .composite([{ input: wordmarkPng, gravity: "center" }])
    .png({ compressionLevel: 9 })
    .toFile(outPath);
}

// Pack PNG buffers into a multi-resolution Windows .ico container (6-byte
// ICONDIR header + 16-byte ICONDIRENTRY table + raw PNG payloads).
function pngBuffersToIco(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6 + 16 * count);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = 1 (ICO)
  header.writeUInt16LE(count, 4);

  let offset = header.length;
  for (let i = 0; i < count; i++) {
    const png = pngBuffers[i];
    // PNG IHDR starts at byte 16 (big-endian uint32 width, uint32 height).
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    const entryOffset = 6 + i * 16;
    header.writeUInt8(width >= 256 ? 0 : width, entryOffset);
    header.writeUInt8(height >= 256 ? 0 : height, entryOffset + 1);
    header.writeUInt8(0, entryOffset + 2); // palette count
    header.writeUInt8(0, entryOffset + 3); // reserved
    header.writeUInt16LE(1, entryOffset + 4); // color planes
    header.writeUInt16LE(32, entryOffset + 6); // bits per pixel
    header.writeUInt32LE(png.length, entryOffset + 8);
    header.writeUInt32LE(offset, entryOffset + 12);
    offset += png.length;
  }
  return Buffer.concat([header, ...pngBuffers]);
}

// ── Tauri CLI shell-out ──────────────────────────────────────────────────────

function runTauriIcon(srcPng, outDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "npx",
      ["--yes", "@tauri-apps/cli@^2", "icon", srcPng, "--output", outDir],
      { stdio: "inherit", cwd: REPO_ROOT },
    );
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tauri icon exited with code ${code}`));
    });
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
