// Which journeys use a component the change touched.
//
// The survey agent judges which journeys a change affects, and it can miss
// one. A change that reshapes every Button affects every journey with a
// Button in it, whatever the agent says. This module makes that check
// without a model:
//
//   1. Read the component tag names from the design system's YAML.
//   2. Take a component as changed when a changed file is named after it:
//      `Button.tsx`, `button.vue`, or `button/index.ts` for `Button`.
//   3. Take a journey as affected when one of its frames uses a changed
//      component's tag, such as `<Button` or, in Vue, `<my-button`.
//
// Over-detection is acceptable here for the same reason as in
// `dsDiffCheck.ts`: an extra render costs minutes, and a missed journey
// ships a change nobody looked at.

import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { AffectedJourney } from './surveyAgent.js';

/** The most changed files listed as a forced journey's key files. */
const MAX_KEY_FILES = 10;

/** The tag names of the components a design system's YAML lists. */
export function componentTagNames(dsYaml: string): string[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(dsYaml);
  } catch {
    return [];
  }
  const components = (parsed as { components?: unknown } | null)?.components;
  if (!Array.isArray(components)) return [];
  const names = new Set<string>();
  for (const c of components) {
    const tag = (c as { tagName?: unknown } | null)?.tagName;
    if (typeof tag === 'string' && tag.trim()) names.add(tag.trim());
  }
  return [...names];
}

function squash(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Second extensions that mark a file as part of a component rather than a
 * component of its own: `Button.stories.tsx`, `Button.module.css`,
 * `Button.styled.ts`, `Button.css.ts`.
 */
const PART_SUFFIX = /\.(stories|story|test|spec|styles?|module|styled|css)$/i;

/** The name a changed file stands for: its base name, or its folder's for `index.*`. */
function fileComponentName(file: string): string {
  let base = path.posix.basename(file).replace(/\.[^.]+$/, '');
  while (PART_SUFFIX.test(base)) base = base.replace(PART_SUFFIX, '');
  if (base.toLowerCase() === 'index') return squash(path.posix.basename(path.posix.dirname(file)));
  return squash(base);
}

/**
 * The components whose files the change touched, each with the files that
 * matched it. A dotted tag such as `Card.Header` matches on `Card` and on
 * `CardHeader`.
 */
export function changedComponents(tagNames: string[], changedFiles: string[]): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  const fileNames = changedFiles.map((f) => ({ file: f, name: fileComponentName(f) }));
  for (const tag of tagNames) {
    const keys = new Set([squash(tag.split('.')[0] ?? tag), squash(tag)].filter(Boolean));
    if (keys.size === 0) continue;
    const files = fileNames.filter((f) => keys.has(f.name)).map((f) => f.file);
    if (files.length > 0) byName.set(tag, files);
  }
  return byName;
}

function kebab(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

/** Vue's own `hyphenate`: a hyphen before every capital but the first. `DSButton` is `d-s-button`. */
function vueHyphenate(name: string): string {
  return name.replace(/\B([A-Z])/g, '-$1').toLowerCase();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The tags from `tagNames` that the frame code uses as elements. */
export function componentsUsedIn(code: string, tagNames: string[]): string[] {
  return tagNames.filter((tag) => {
    const forms = new Set([tag, kebab(tag), vueHyphenate(tag)]);
    return [...forms].some((form) => new RegExp(`<${escapeRe(form)}(?=[\\s/>])`).test(code));
  });
}

export interface JourneyFrames {
  name: string;
  slug: string;
  states: Array<{ code: string }>;
}

/**
 * The most journeys the component-use check adds to the renders. The same
 * limit as the survey agent's `MAX_PROPOSED_JOURNEYS`. Each render is a full
 * journey-import run, so 60 journeys that use a changed Button would
 * otherwise start 60 runs and outlast the review's wait for them.
 */
export const MAX_ADDED_RENDERS = 10;

/**
 * Split the journeys the component-use check found into the ones to render
 * and the rest. `added` must already be ordered with the most affected first,
 * as `journeysUsingChangedComponents` returns it. Every journey stays in the
 * review's list of affected journeys. Only the renders are limited.
 */
export function limitAddedRenders(
  added: AffectedJourney[],
  limit = MAX_ADDED_RENDERS,
): { render: AffectedJourney[]; notRendered: AffectedJourney[] } {
  return { render: added.slice(0, limit), notRendered: added.slice(limit) };
}

/**
 * A journey for each one whose frames use a changed component. Journeys the
 * survey already proposed, by slug, are left out. The journeys that use the
 * most changed components come first. Journeys that use the same number keep
 * their order.
 */
export function journeysUsingChangedComponents(
  journeys: JourneyFrames[],
  changed: Map<string, string[]>,
  proposedSlugs: Set<string>,
): AffectedJourney[] {
  if (changed.size === 0) return [];
  const tags = [...changed.keys()];
  const out: Array<AffectedJourney & { usedCount: number }> = [];
  for (const j of journeys) {
    if (proposedSlugs.has(j.slug)) continue;
    const used = new Set<string>();
    for (const s of j.states) for (const tag of componentsUsedIn(s.code, tags)) used.add(tag);
    if (used.size === 0) continue;
    const names = [...used];
    const keyFiles = [...new Set(names.flatMap((n) => changed.get(n) ?? []))].slice(0, MAX_KEY_FILES);
    out.push({
      slug: j.slug,
      name: j.name,
      summary: `"${j.name}" uses ${names.join(', ')}, which this change modifies. Render the journey's frames with the changed ${names.length === 1 ? 'component' : 'components'}.`,
      keyFiles,
      estStateCount: j.states.length,
      usedCount: names.length,
    });
  }
  // `sort` is stable, so equal counts keep the workspace's order.
  return out.sort((a, b) => b.usedCount - a.usedCount).map(({ usedCount: _usedCount, ...journey }) => journey);
}
