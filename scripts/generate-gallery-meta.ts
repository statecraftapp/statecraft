/**
 * Generates `convex/builtinGalleryMeta.generated.ts` — the Template Gallery's
 * per-template display record (framework / load kind / component + token counts
 * / palette), derived from each built-in design system's YAML.
 *
 * Why a generator rather than deriving at runtime: the derivation is a
 * `YAML.parse` of 1.58 MB across 35 templates (~455 ms measured locally, more in
 * Convex's isolate). It used to run at the top level of
 * `convex/builtinDesignSystems.ts`, which `convex/designSystems.ts` imports — so
 * every `designSystems:*` query paid it on a cold isolate, before its handler
 * started, against Convex's 1 s budget. That is what was timing out
 * `listForWorkspace`. See `convex/lib/galleryMeta.ts`.
 *
 * Runs automatically from `predev` / `prebuild`; the output is checked in so a
 * plain `npx convex dev` (which doesn't go through npm scripts) always has it.
 * Run by hand with `npm run generate:gallery-meta`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN_YAML_TEMPLATES } from '../convex/builtinDesignSystems.ts';
import { deriveGalleryMeta } from '../convex/lib/galleryMeta.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(__dirname, '../convex/builtinGalleryMeta.generated.ts');

const meta = Object.fromEntries(
  BUILTIN_YAML_TEMPLATES.map((t) => [t.key, deriveGalleryMeta(t.yaml)]),
);

const body = `// GENERATED FILE — DO NOT EDIT.
// Regenerate with \`npm run generate:gallery-meta\` (also runs from predev/prebuild).
// Source: convex/builtin/**  →  deriveGalleryMeta() in convex/lib/galleryMeta.ts
//
// Checked in so nothing parses YAML at module load. See the note in
// convex/lib/galleryMeta.ts for what that cost us.

import type { GalleryDisplayMeta } from './lib/galleryMeta';

export const GALLERY_DISPLAY_META: Record<string, GalleryDisplayMeta> = ${JSON.stringify(
  meta,
  null,
  2,
)};
`;

const previous = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : null;
if (previous === body) {
  console.log(`gallery meta up to date (${BUILTIN_YAML_TEMPLATES.length} templates)`);
} else {
  fs.writeFileSync(outPath, body);
  console.log(
    `wrote ${path.relative(process.cwd(), outPath)} (${BUILTIN_YAML_TEMPLATES.length} templates)`,
  );
}
