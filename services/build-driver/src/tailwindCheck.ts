// Tailwind removes its own at-rules when it runs. If they are still in the
// built stylesheet, Tailwind did not run, and the components are unstyled.
// This reads the build's output only.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { BundlerId, DriverWarning } from './types';

const LEFT_OVER: { pattern: RegExp; shown: string }[] = [
  { pattern: /@import\s*(?:url\(\s*)?["']?tailwindcss(?:\/[^"')\s;]*)?["']?/, shown: '@import "tailwindcss"' },
  { pattern: /@tailwind\s+[a-z]/, shown: '@tailwind' },
  { pattern: /@theme\b/, shown: '@theme' },
];

/** The Tailwind rules left in `css`, as written in a stylesheet. */
export function unprocessedTailwind(css: string): string[] {
  return LEFT_OVER.filter((r) => r.pattern.test(css)).map((r) => r.shown);
}

/** Where the bundler's config adds Tailwind. */
function tailwindAdvice(bundler: BundlerId): string {
  if (bundler === 'tsdown') {
    return (
      "tsdown runs PostCSS only when its config sets `css: { transformer: 'postcss' }`. " +
      'Without that, the Tailwind plugin in `postcss.config` does not run. Check that the tsdown config sets it.'
    );
  }
  return (
    'Check that the bundler config adds Tailwind: its Vite plugin, or its PostCSS plugin in `postcss.config`. ' +
    'For an Astro app, set `build.bundler: astro` in statecraft.yaml.'
  );
}

/** A warning when the bundle's stylesheet still has Tailwind's own rules. */
export function tailwindWarning(outDir: string, bundler: BundlerId): DriverWarning | null {
  const file = path.join(outDir, 'bundle.css');
  if (!existsSync(file)) return null;
  const found = unprocessedTailwind(readFileSync(file, 'utf8'));
  if (found.length === 0) return null;
  return {
    code: 'tailwind_not_run',
    message:
      `The bundle's stylesheet still contains ${found.map((f) => `\`${f}\``).join(' and ')}, so Tailwind did not run and Tailwind classes have no styles. ` +
      tailwindAdvice(bundler),
  };
}
