// Assertions for the Text-style switcher: the path that reads a design system's
// declared `typography:` snippets and writes one onto an element on the canvas.
//
//   - `src/utils/textRoles.ts`    — the policy. What a style governs, which one
//                                   an element is wearing, how a class list and
//                                   an inline-style object merge.
//   - `src/utils/astUtils.ts`     — the React parser + writer.
//   - `src/utils/vueAstUtils.ts`  — the Vue parser + writer.
//
// All three are imported from their real location, so these assertions cover
// exactly the code that ships. Hermetic: no network, no DOM, no build step.
//
// There is no test framework in this repo (see CLAUDE.md), so this follows the
// `scripts/check-*.ts` convention: `npm run check-text-styles`, non-zero exit on
// any failure.
//
// Why this file exists. Until 2026-09-12 the snippets were read with a regex,
// and it was wrong in two ways that a fixture table would have caught on the way
// in. `[^>]*?` truncated the attribute region at the first `>` *inside* a value,
// so a Tailwind arbitrary variant (`class="[&>*]:mt-2"`) made the whole style a
// silent no-op and turned `prose` into a governed prop name. `\{([^}]*)\}`
// stopped at the first `}`, so a scale declared as `style={{ … }}` — which is
// what the Bazaar demo ships — never matched the element it was already on, and
// every text element in that design system read "Custom…". Neither failure
// raised anything anywhere. The round-trip assertion below (apply a style, then
// ask which style the result is wearing) is the one that catches this class.

import {
  applyTextStyle as reactApplyTextStyle,
  getElementInfo as reactGetElementInfo,
  getStyleObjectEntries as reactGetStyleObjectEntries,
  parseSnippetOpening,
} from '../src/utils/astUtils';
import {
  applyTextStyle as vueApplyTextStyle,
  getElementInfo as vueGetElementInfo,
  getStyleObjectEntries as vueGetStyleObjectEntries,
  parseVueSnippetOpening,
} from '../src/utils/vueAstUtils';
import {
  classTokensOf,
  isTextToolSnippet,
  matchTextStyle,
  mergeStyleClassList,
  mergeStyleProps,
  parseTextStyles,
  resolveTextStyles,
  snippetClassTokens,
  snippetStyleProps,
  textStyleGovernance,
  textStyleProblem,
  type SnippetParser,
  type TextStyle,
} from '../src/utils/textRoles';

let failures = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) return;
  failures++;
  console.error(`  ✗ ${label}\n      expected ${e}\n      got      ${a}`);
}

const STATE_ID = 'S';

type Framework = 'react' | 'vue';

const parserFor = (f: Framework): SnippetParser =>
  f === 'vue' ? parseVueSnippetOpening : parseSnippetOpening;

const applyFor = (f: Framework) => (f === 'vue' ? vueApplyTextStyle : reactApplyTextStyle);
const elementInfoFor = (f: Framework) => (f === 'vue' ? vueGetElementInfo : reactGetElementInfo);
const styleEntriesFor = (f: Framework) =>
  f === 'vue' ? vueGetStyleObjectEntries : reactGetStyleObjectEntries;

/** The element as `matchTextStyle` reads it, assembled the way the panel does. */
function descriptorOf(framework: Framework, code: string, targetId: string) {
  const info = elementInfoFor(framework)(code, targetId, STATE_ID);
  if (!info) return null;
  const classProp = framework === 'vue' ? info.props.class : info.props.className;
  const className =
    classProp && classProp.type === 'string' && !(classProp as { bound?: boolean }).bound
      ? String(classProp.value)
      : '';
  return {
    tagName: info.name,
    classTokens: classTokensOf(className),
    styleProps: styleEntriesFor(framework)(code, targetId, STATE_ID),
    props: info.props as Record<string, { value: unknown } | undefined>,
  };
}

interface Fixture {
  name: string;
  framework: Framework;
  styles: TextStyle[];
  source: string;
  /** Which element in `source` to re-style. Defaults to the root. */
  targetId?: string;
  /** Style id to apply. */
  apply: string;
  /** Exact expected source, or null when the write must decline. */
  expect: string | null;
  /** `matchTextStyle` before the edit. */
  matchBefore?: string;
  /** Governance assertions, as sorted arrays. Only the keys given are checked. */
  governance?: {
    classTokens?: string[];
    styleProps?: string[];
    propNames?: string[];
    rootTags?: string[];
  };
  /** Skip the round-trip assertion (for fixtures whose expected output is a
   *  decline, or where the applied style is deliberately not re-matchable). */
  noRoundTrip?: boolean;
}

function runFixture(f: Fixture): void {
  const targetId = f.targetId ?? `${STATE_ID}-el-0`;
  const parsed = parseTextStyles(f.styles, parserFor(f.framework));
  const gov = textStyleGovernance(parsed);

  if (f.governance) {
    const g = f.governance;
    if (g.classTokens) {
      check(`${f.name}: governance.classTokens`, [...gov.classTokens].sort(), g.classTokens);
    }
    if (g.styleProps) {
      check(`${f.name}: governance.styleProps`, [...gov.styleProps].sort(), g.styleProps);
    }
    if (g.propNames) {
      check(`${f.name}: governance.propNames`, [...gov.propNames].sort(), g.propNames);
    }
    if (g.rootTags) {
      check(`${f.name}: governance.rootTags`, [...gov.rootTags].sort(), g.rootTags);
    }
  }

  const before = descriptorOf(f.framework, f.source, targetId);
  if (!before) {
    failures++;
    console.error(`  ✗ ${f.name}: could not read element ${targetId} from source`);
    return;
  }
  if (f.matchBefore !== undefined) {
    check(`${f.name}: matchTextStyle before`, matchTextStyle(parsed, before), f.matchBefore);
  }

  const style = parsed.find(s => s.id === f.apply);
  if (!style) {
    failures++;
    console.error(`  ✗ ${f.name}: no style with id ${f.apply}`);
    return;
  }
  const out = style.opening
    ? applyFor(f.framework)(f.source, targetId, STATE_ID, style.opening, gov)
    : null;
  check(`${f.name}: applyTextStyle`, out, f.expect);

  if (out === null || f.expect === null || f.noRoundTrip) return;
  // The round trip. An element that has just been given a style must report
  // that style — the single assertion that ties the writer and the matcher
  // together, and the one the regex parser could never have passed.
  const after = descriptorOf(f.framework, out, targetId);
  if (!after) {
    failures++;
    console.error(`  ✗ ${f.name}: could not re-read element after apply`);
    return;
  }
  check(`${f.name}: matchTextStyle after (round trip)`, matchTextStyle(parsed, after), f.apply);
}

// ---------------------------------------------------------------------------
// The real Bazaar scale, copied verbatim from
// statecraft-demos/demo-bazaar/statecraft.yaml. A design system whose whole type
// scale is an inline-style object, which is the shape the old brace capture
// truncated.
// ---------------------------------------------------------------------------

const BAZAAR: TextStyle[] = [
  {
    id: 'decl:0',
    label: 'Page title',
    snippet:
      "<h1 style={{ fontSize: 'var(--font-size-2xl)', fontWeight: 600, letterSpacing: '-0.015em', color: 'var(--color-text)', margin: 0 }}>Text</h1>",
  },
  {
    id: 'decl:1',
    label: 'Section heading',
    snippet:
      "<h2 style={{ fontSize: 'var(--font-size-xl)', fontWeight: 600, color: 'var(--color-text)', margin: 0 }}>Text</h2>",
  },
  {
    id: 'decl:2',
    label: 'Card title',
    snippet:
      "<h3 style={{ fontSize: 'var(--font-size-lg)', fontWeight: 600, color: 'var(--color-text)', margin: 0 }}>Text</h3>",
  },
  {
    id: 'decl:3',
    label: 'Body',
    snippet:
      "<p style={{ fontSize: 'var(--font-size-md)', color: 'var(--color-text)', margin: 0 }}>Text</p>",
  },
  {
    id: 'decl:4',
    label: 'Body muted',
    snippet:
      "<p style={{ fontSize: 'var(--font-size-md)', color: 'var(--color-textMuted)', margin: 0 }}>Text</p>",
  },
];

// A Tailwind scale, northwind-pay's shape.
const TAILWIND: TextStyle[] = [
  { id: 'decl:0', label: 'Page title', snippet: '<h1 className="text-2xl font-bold text-ink">Text</h1>' },
  { id: 'decl:1', label: 'Eyebrow', snippet: '<p className="text-xs font-medium uppercase">Text</p>' },
];

// A Vue class scale, frappe-ui's shape.
const VUE_TAILWIND: TextStyle[] = [
  { id: 'decl:0', label: 'Body', snippet: '<span class="text-base">Text</span>' },
  { id: 'decl:1', label: 'Paragraph', snippet: '<p class="text-p-base">Text</p>' },
];

// The plain-HTML roles, which is what `resolveTextStyles` falls back to when a
// design system declares no `typography:` — by far the commonest configuration.
const PLAIN_ROLES: TextStyle[] = resolveTextStyles(null);

const FIXTURES: Fixture[] = [
  // -- D1: a `>` inside a class value --------------------------------------
  {
    name: 'D1 arbitrary variant: a `>` in a class value does not truncate the parse',
    framework: 'react',
    styles: [
      { id: 'a', label: 'Prose base', snippet: '<p className="prose [&>*]:mt-2 text-base">Text</p>' },
      { id: 'b', label: 'Prose small', snippet: '<p className="prose [&>*]:mt-1 text-sm">Text</p>' },
    ],
    // `prose` must NOT appear in propNames: under the old regex the truncated
    // attribute region left it looking like a valueless attribute.
    governance: {
      classTokens: ['[&>*]:mt-1', '[&>*]:mt-2', 'prose', 'text-base', 'text-sm'],
      propNames: [],
      styleProps: [],
      rootTags: ['p'],
    },
    source: '<div className="prose [&>*]:mt-1 text-sm text-red-500" data-pid="p1">Hi</div>',
    apply: 'a',
    // A `<div>` carrying the scale's classes reports the scale, colour class and
    // all. That subset match is the whole point of the `<div>` clause.
    matchBefore: 'b',
    // The `<div>` keeps its tag (it is not a declared root tag and not a text
    // tag), the colour class survives, and the type classes swap in place.
    expect: '<div className="prose [&>*]:mt-2 text-base text-red-500" data-pid="p1">Hi</div>',
  },
  {
    name: 'D1 collateral: a junk name from a truncated parse cannot govern an attribute',
    framework: 'react',
    styles: [{ id: 'a', label: 'Prose', snippet: '<p className="prose [&>*]:mt-2">Text</p>' }],
    source: '<p prose="keep" data-pid="p1">Hi</p>',
    apply: 'a',
    // `prose` is a class token, never a prop name, so the element's `prose`
    // attribute is the user's and survives.
    expect: '<p prose="keep" data-pid="p1" className="prose [&>*]:mt-2">Hi</p>',
    noRoundTrip: true,
  },

  // -- D1b: the real Bazaar scale ------------------------------------------
  {
    name: 'D1b Bazaar: an element wearing the scale reports its style, not "Custom…"',
    framework: 'react',
    styles: BAZAAR,
    governance: {
      styleProps: ['color', 'fontSize', 'fontWeight', 'letterSpacing', 'margin'],
      propNames: [],
      rootTags: ['h1', 'h2', 'h3', 'p'],
    },
    source:
      "<h1 style={{ fontSize: 'var(--font-size-2xl)', fontWeight: 600, letterSpacing: '-0.015em', color: 'var(--color-text)', margin: 0 }} data-pid=\"p1\">Title</h1>",
    apply: 'decl:1',
    matchBefore: 'decl:0',
    expect:
      "<h2 style={{ fontSize: 'var(--font-size-xl)', fontWeight: 600, color: 'var(--color-text)', margin: 0 }} data-pid=\"p1\">Title</h2>",
  },
  {
    name: 'D1b Bazaar: a Prettier-wrapped multi-line style object still matches',
    framework: 'react',
    styles: BAZAAR,
    source: `<h1
  style={{
    fontSize: 'var(--font-size-2xl)',
    fontWeight: 600,
    letterSpacing: '-0.015em',
    color: 'var(--color-text)',
    margin: 0,
  }}
  data-pid="p1"
>Title</h1>`,
    apply: 'decl:0',
    matchBefore: 'decl:0',
    // Applying the style it already wears rewrites the object onto one line and
    // changes nothing else.
    expect: `<h1
  style={{ fontSize: 'var(--font-size-2xl)', fontWeight: 600, letterSpacing: '-0.015em', color: 'var(--color-text)', margin: 0 }}
  data-pid="p1"
>Title</h1>`,
  },
  {
    name: 'D1b Bazaar tie-break: two styles differing only inside the object stay distinct',
    framework: 'react',
    styles: BAZAAR,
    source:
      "<p style={{ fontSize: 'var(--font-size-md)', color: 'var(--color-textMuted)', margin: 0 }} data-pid=\"p1\">Hi</p>",
    apply: 'decl:3',
    // `Body muted`, not `Body`: the colour distinguishes them.
    matchBefore: 'decl:4',
    expect:
      "<p style={{ fontSize: 'var(--font-size-md)', color: 'var(--color-text)', margin: 0 }} data-pid=\"p1\">Hi</p>",
  },

  // -- D8: inline style merges per property --------------------------------
  {
    name: "D8: the user's own padding survives a type-size switch",
    framework: 'react',
    styles: BAZAAR,
    source:
      "<h1 style={{ fontSize: 'var(--font-size-2xl)', fontWeight: 600, letterSpacing: '-0.015em', color: 'var(--color-text)', margin: 0, padding: 16, borderRadius: 8 }} data-pid=\"p1\">Title</h1>",
    apply: 'decl:2',
    matchBefore: 'decl:0',
    expect:
      "<h3 style={{ fontSize: 'var(--font-size-lg)', fontWeight: 600, color: 'var(--color-text)', margin: 0, padding: 16, borderRadius: 8 }} data-pid=\"p1\">Title</h3>",
  },
  {
    name: 'D8 Vue: the same, through a `:style` binding',
    framework: 'vue',
    styles: [
      { id: 'a', label: 'Big', snippet: `<p :style="{ fontSize: '24px' }">Text</p>` },
      { id: 'b', label: 'Small', snippet: `<p :style="{ fontSize: '12px' }">Text</p>` },
    ],
    source: `<p :style="{ fontSize: '24px', padding: '16px' }" data-pid="p1">Hi</p>`,
    apply: 'b',
    matchBefore: 'a',
    expect: `<p :style="{ fontSize: '12px', padding: '16px' }" data-pid="p1">Hi</p>`,
  },

  // -- D2: a brace-wrapped class value --------------------------------------
  {
    name: 'D2: `className={"…"}` tokenises without its quote characters',
    framework: 'react',
    styles: [
      { id: 'a', label: 'Base', snippet: '<span className={"text-base"}>Text</span>' },
      { id: 'b', label: 'Small', snippet: '<span className={"text-sm"}>Text</span>' },
    ],
    governance: { classTokens: ['text-base', 'text-sm'], propNames: [], styleProps: [] },
    source: '<span className="text-sm keep" data-pid="p1">Hi</span>',
    apply: 'a',
    matchBefore: 'b',
    expect: '<span className="text-base keep" data-pid="p1">Hi</span>',
  },

  // -- D3: Vue prop keying ---------------------------------------------------
  {
    name: 'D3 Vue: a bound prop is cleared, not duplicated beside the new one',
    framework: 'vue',
    styles: [
      { id: 'a', label: 'Small', snippet: `<VText :size="'sm'">Text</VText>` },
      { id: 'b', label: 'Large', snippet: `<VText :size="'lg'">Text</VText>` },
    ],
    // The name must be the normalised `size`, never the raw `:size`.
    governance: { propNames: ['size'], classTokens: [], styleProps: [], rootTags: ['VText'] },
    source: `<VText :size="'sm'" data-pid="p1">Hi</VText>`,
    apply: 'b',
    matchBefore: 'a',
    expect: `<VText data-pid="p1" :size="'lg'">Hi</VText>`,
  },
  {
    name: 'D3 Vue: a `:class` snippet is read as a class list, not dropped',
    framework: 'vue',
    styles: [
      { id: 'a', label: 'Base', snippet: `<span :class="'text-base'">Text</span>` },
      { id: 'b', label: 'Small', snippet: `<span :class="'text-sm'">Text</span>` },
    ],
    governance: { classTokens: ['text-base', 'text-sm'], propNames: [] },
    source: `<span class="text-sm text-red-500" data-pid="p1">Hi</span>`,
    apply: 'a',
    matchBefore: 'b',
    expect: `<span class="text-base text-red-500" data-pid="p1">Hi</span>`,
  },

  // -- D4: insertion point relative to a spread ------------------------------
  {
    name: 'D4 React: the style lands after `{...rest}`, so the spread cannot override it',
    framework: 'react',
    styles: [
      { id: 'a', label: 'One', snippet: '<Text size="1">Text</Text>' },
      { id: 'b', label: 'Two', snippet: '<Text size="2">Text</Text>' },
    ],
    governance: { propNames: ['size'], rootTags: ['Text'] },
    source: '<Text {...rest} size="1" data-pid="p1">Hi</Text>',
    apply: 'b',
    expect: '<Text {...rest} data-pid="p1" size="2">Hi</Text>',
  },
  {
    name: 'D4 Vue: the style lands after `v-bind="attrs"`',
    framework: 'vue',
    styles: [
      { id: 'a', label: 'One', snippet: '<VText size="1">Text</VText>' },
      { id: 'b', label: 'Two', snippet: '<VText size="2">Text</VText>' },
    ],
    governance: { propNames: ['size'], rootTags: ['VText'] },
    source: '<VText v-bind="attrs" size="1" data-pid="p1">Hi</VText>',
    apply: 'b',
    expect: '<VText v-bind="attrs" data-pid="p1" size="2">Hi</VText>',
  },
  {
    name: 'D4 React: a spread in the *snippet* is never written onto the element',
    framework: 'react',
    styles: [{ id: 'a', label: 'Spready', snippet: '<Text {...props} size="2">Text</Text>' }],
    // `props` must not be a governed name — a spread names no fixed attribute.
    governance: { propNames: ['size'] },
    source: '<Text props="mine" data-pid="p1">Hi</Text>',
    apply: 'a',
    expect: '<Text props="mine" data-pid="p1" size="2">Hi</Text>',
    noRoundTrip: true,
  },

  {
    name: 'D4 Vue: a directive in the *snippet* never governs the element\u2019s own',
    framework: 'vue',
    styles: [
      { id: 'a', label: 'One', snippet: `<VText @click="noop" size="1">Text</VText>` },
      { id: 'b', label: 'Two', snippet: '<VText size="2">Text</VText>' },
    ],
    // `@click` is the author's behaviour, not part of a type scale. Governing it
    // would delete the element's own handler on every switch — the
    // `data-transition` loss this merge design exists to prevent.
    governance: { propNames: ['size'], rootTags: ['VText'] },
    source: '<VText @click="go" size="1" data-pid="p1">Hi</VText>',
    apply: 'b',
    expect: '<VText @click="go" data-pid="p1" size="2">Hi</VText>',
  },

  // -- Escaping --------------------------------------------------------------
  {
    name: 'Escaping: a quote the element already carries is written back as an entity',
    framework: 'react',
    styles: [
      { id: 'a', label: 'Base', snippet: '<p className="text-base">Text</p>' },
      { id: 'b', label: 'Small', snippet: '<p className="text-sm">Text</p>' },
    ],
    // Babel hands back the *decoded* class value, so the `"` inside this
    // arbitrary value arrives as a bare quote and has to be re-encoded on the
    // way out or it ends the attribute.
    source: `<p className="before:content-['&quot;'] text-sm" data-pid="p1">Hi</p>`,
    apply: 'a',
    matchBefore: 'b',
    expect: `<p className="before:content-['&quot;'] text-base" data-pid="p1">Hi</p>`,
  },
  {
    name: 'Escaping: a Tailwind arbitrary variant is not rewritten as an entity',
    framework: 'react',
    styles: [
      { id: 'a', label: 'Base', snippet: '<p className="text-base">Text</p>' },
      { id: 'b', label: 'Small', snippet: '<p className="text-sm">Text</p>' },
    ],
    source: '<p className="[&>*]:mt-2 text-sm" data-pid="p1">Hi</p>',
    apply: 'a',
    matchBefore: 'b',
    expect: '<p className="[&>*]:mt-2 text-base" data-pid="p1">Hi</p>',
  },
  {
    name: 'Escaping: a literal entity normalises to its character, idempotently',
    framework: 'react',
    styles: [
      { id: 'a', label: 'Base', snippet: '<p className="text-base">Text</p>' },
      { id: 'b', label: 'Small', snippet: '<p className="text-sm">Text</p>' },
    ],
    // `&amp;` and `&` are the same class at runtime — Babel decodes the source
    // either way — so writing the decoded form back is a normalisation, not a
    // corruption, and re-reading it yields the same thing again. The narrow
    // escape is what keeps `[&>*]` above intact, and this is its price.
    source: `<p className="before:content-['&amp;'] text-sm" data-pid="p1">Hi</p>`,
    apply: 'a',
    matchBefore: 'b',
    expect: `<p className="before:content-['&'] text-base" data-pid="p1">Hi</p>`,
  },

  // -- Tag adoption ----------------------------------------------------------
  {
    name: 'Tag adoption: a plain text tag takes the style tag, and the closing tag follows',
    framework: 'react',
    styles: TAILWIND,
    source: '<span className="text-xs font-medium uppercase" data-pid="p1">Hi</span>',
    apply: 'decl:0',
    matchBefore: 'decl:1',
    expect: '<h1 className="text-2xl font-bold text-ink" data-pid="p1">Hi</h1>',
  },
  {
    name: 'Tag adoption: a `<div>` carrying a type class stays a `<div>`',
    framework: 'react',
    styles: TAILWIND,
    source: '<div className="text-xs font-medium uppercase" data-pid="p1">Hi</div>',
    apply: 'decl:0',
    matchBefore: 'decl:1',
    expect: '<div className="text-2xl font-bold text-ink" data-pid="p1">Hi</div>',
  },

  // -- The element's own work survives ---------------------------------------
  {
    name: 'Survival React: data-pid, data-transition, onClick and id are untouched',
    framework: 'react',
    styles: TAILWIND,
    source:
      '<span className="text-xs font-medium uppercase" id="x" onClick={go} data-pid="p1" data-transition="t1">Hi</span>',
    apply: 'decl:0',
    matchBefore: 'decl:1',
    expect:
      '<h1 className="text-2xl font-bold text-ink" id="x" onClick={go} data-pid="p1" data-transition="t1">Hi</h1>',
  },
  {
    name: 'Survival Vue: @click, v-if, data-pid and data-transition are untouched',
    framework: 'vue',
    styles: VUE_TAILWIND,
    source:
      '<span class="text-p-base" @click="go" v-if="ready" data-pid="p1" data-transition="t1">Hi</span>',
    apply: 'decl:0',
    expect:
      '<span class="text-base" @click="go" v-if="ready" data-pid="p1" data-transition="t1">Hi</span>',
  },

  // -- Formatting preservation ----------------------------------------------
  {
    name: 'Multi-line: an untouched attribute keeps its own indentation',
    framework: 'react',
    styles: TAILWIND,
    source: `<span
  className="text-xs font-medium uppercase"
  onClick={go}
  data-pid="p1"
>Hi</span>`,
    apply: 'decl:0',
    expect: `<h1
  className="text-2xl font-bold text-ink"
  onClick={go}
  data-pid="p1"
>Hi</h1>`,
  },
  {
    name: 'Nested same-tag: only the targeted element is edited',
    framework: 'react',
    styles: TAILWIND,
    source:
      '<p className="text-xs font-medium uppercase"><p className="text-xs font-medium uppercase" data-pid="inner">Hi</p></p>',
    targetId: 'S-el-1',
    apply: 'decl:0',
    expect:
      '<p className="text-xs font-medium uppercase"><h1 className="text-2xl font-bold text-ink" data-pid="inner">Hi</h1></p>',
  },
  {
    name: 'Self-closing React: no closing tag to rename, attributes still land',
    framework: 'react',
    styles: [
      { id: 'a', label: 'One', snippet: '<Text size="1" />' },
      { id: 'b', label: 'Two', snippet: '<Text size="2" />' },
    ],
    governance: { propNames: ['size'] },
    source: '<Text size="1" data-pid="p1" />',
    apply: 'b',
    matchBefore: 'a',
    expect: '<Text data-pid="p1" size="2" />',
  },
  {
    name: 'Self-closing Vue: the space before `/>` is preserved',
    framework: 'vue',
    styles: [
      { id: 'a', label: 'One', snippet: '<VText size="1" />' },
      { id: 'b', label: 'Two', snippet: '<VText size="2" />' },
    ],
    governance: { propNames: ['size'] },
    source: '<VText size="1" data-pid="p1" />',
    apply: 'b',
    matchBefore: 'a',
    expect: '<VText data-pid="p1" size="2" />',
  },
  {
    name: 'Vue `<template>` wrapper does not shift element indices',
    framework: 'vue',
    styles: VUE_TAILWIND,
    source: '<template><span class="text-p-base" data-pid="p1">Hi</span></template>',
    apply: 'decl:0',
    matchBefore: 'decl:1',
    expect: '<template><span class="text-base" data-pid="p1">Hi</span></template>',
  },

  // -- The plain-HTML fallback, which is what a DS with no `typography:` gets --
  {
    name: 'Plain roles: the tag swaps and everything else survives',
    framework: 'react',
    styles: PLAIN_ROLES,
    source: '<p className="mt-4" onClick={go} data-pid="a" data-transition="t1">Hello</p>',
    apply: 'h1',
    matchBefore: 'p',
    expect: '<h1 className="mt-4" onClick={go} data-pid="a" data-transition="t1">Hello</h1>',
  },
  {
    name: 'Plain roles: a role declares no style props, so inline style is untouched',
    framework: 'react',
    styles: PLAIN_ROLES,
    // The governance sets are empty for the fallback, so nothing is governed and
    // nothing can be cleared — the switch is a pure tag rename.
    governance: { classTokens: [], styleProps: [], propNames: [] },
    source: '<h2 style={{ margin: 0 }} data-pid="c">Hi</h2>',
    apply: 'small',
    matchBefore: 'h2',
    expect: '<small style={{ margin: 0 }} data-pid="c">Hi</small>',
  },
  {
    name: 'Plain roles Vue: the same, on a Vue frame',
    framework: 'vue',
    styles: PLAIN_ROLES,
    source: '<span class="mt-4" @click="go" data-pid="a">Hi</span>',
    apply: 'h3',
    matchBefore: 'span',
    expect: '<h3 class="mt-4" @click="go" data-pid="a">Hi</h3>',
  },

  // -- Declines ---------------------------------------------------------------
  {
    name: 'Decline: a style that sets classes cannot edit a computed class list',
    framework: 'react',
    styles: TAILWIND,
    source: `<p className={cn('text-sm', x)} data-pid="p1">Hi</p>`,
    apply: 'decl:0',
    expect: null,
  },
  {
    name: 'Decline: a style that sets inline styles cannot edit a computed `style`',
    framework: 'react',
    styles: BAZAAR,
    source: '<p style={mine} data-pid="p1">Hi</p>',
    apply: 'decl:3',
    expect: null,
  },
];

console.log('\nText-style fixtures');
for (const f of FIXTURES) runFixture(f);

// ---------------------------------------------------------------------------
// D6 — a mixed scale blocks per style, not per list.
// ---------------------------------------------------------------------------

console.log('\nPer-style blocking (D6)');
{
  const mixed = parseTextStyles(
    [
      { id: 'cls', label: 'Class-based', snippet: '<p className="text-2xl">Text</p>' },
      { id: 'prop', label: 'Prop-based', snippet: '<Text size="2">Text</Text>' },
    ],
    parseSnippetOpening,
  );
  const el = { classListIsExpression: true, styleIsExpression: false };
  check('class-based style is blocked on a computed class list', textStyleProblem(mixed[0], el), 'class-edit-blocked');
  check('prop-based style is NOT blocked on the same element', textStyleProblem(mixed[1], el), null);

  // And it really does apply, which is the point of not reporting it blocked.
  const gov = textStyleGovernance(mixed);
  const out = reactApplyTextStyle(
    `<p className={cn('a')} data-pid="p1">Hi</p>`,
    'S-el-0',
    STATE_ID,
    mixed[1].opening!,
    gov,
  );
  check(
    'the prop-based style applies over a computed class list',
    out,
    // `<p>` is a plain text tag, so it adopts the style's root tag.
    `<Text className={cn('a')} data-pid="p1" size="2">Hi</Text>`,
  );
}

// ---------------------------------------------------------------------------
// D7 — an unparsed snippet is a reportable value, not an empty result.
// ---------------------------------------------------------------------------

console.log('\nUnparsed snippets (D7)');
{
  // These snippets are *meant* to fail, and the React parser reports a failure
  // by logging. Silence just that, so a real unexpected log still stands out.
  const realError = console.error;
  console.error = () => {};
  const broken = parseTextStyles(
    [{ id: 'x', label: 'Broken', snippet: '<p className=>Text</p>' }],
    parseSnippetOpening,
  );

  const vueUnderReact = parseTextStyles(
    [{ id: 'x', label: 'Vue snippet', snippet: `<VText :size="'lg'">Text</VText>` }],
    parseSnippetOpening,
  );

  // A style that fails to parse governs nothing, so it cannot delete anything.
  const gov = textStyleGovernance(broken);
  console.error = realError;
  check('a syntactically broken snippet parses to null', broken[0].opening, null);
  check(
    'and is reported as unparsed',
    textStyleProblem(broken[0], { classListIsExpression: false, styleIsExpression: false }),
    'unparsed',
  );
  check('a Vue snippet under the React parser parses to null', vueUnderReact[0].opening, null);
  check('an unparsed style governs no class tokens', [...gov.classTokens], []);
  check('an unparsed style governs no prop names', [...gov.propNames], []);
}

// ---------------------------------------------------------------------------
// The tool-snippet recognisers.
// ---------------------------------------------------------------------------

console.log('\nTool-snippet recognisers');
check(
  'isTextToolSnippet: a plain role snippet',
  isTextToolSnippet('<p>Text</p>'),
  true,
);
check(
  'isTextToolSnippet: an arbitrary variant with a `>` in the class value',
  isTextToolSnippet('<p class="prose [&>*]:mt-2">Text</p>'),
  true,
);
check(
  'isTextToolSnippet: a DS component snippet with props',
  isTextToolSnippet('<Heading size="7">Text</Heading>'),
  true,
);
check(
  'isTextToolSnippet: rejects a non-Text body',
  isTextToolSnippet('<p>Other</p>'),
  false,
);
check(
  'isTextToolSnippet: rejects a mismatched closing tag',
  isTextToolSnippet('<p>Text</span>'),
  false,
);

// ---------------------------------------------------------------------------
// The merge primitives, in isolation.
// ---------------------------------------------------------------------------

console.log('\nMerge primitives');
check(
  'mergeStyleClassList: the incoming tokens take the outgoing style’s slot',
  mergeStyleClassList('a text-sm b', ['text-lg'], new Set(['text-sm', 'text-lg'])),
  'a text-lg b',
);
check(
  'mergeStyleClassList: an ungoverned token is never moved or dropped',
  mergeStyleClassList('text-red-500 text-sm', ['text-lg'], new Set(['text-sm', 'text-lg'])),
  'text-red-500 text-lg',
);
check(
  'mergeStyleClassList: appends when the element carries none of the scale',
  mergeStyleClassList('p-4', ['text-lg'], new Set(['text-lg'])),
  'p-4 text-lg',
);
check(
  'mergeStyleProps: the incoming properties take the outgoing style’s slot',
  mergeStyleProps(
    { fontSize: "'12px'", padding: '16', color: "'red'" },
    { fontSize: "'24px'" },
    new Set(['fontSize', 'color']),
  ),
  [['fontSize', "'24px'"], ['padding', '16']],
);
check(
  'mergeStyleProps: an ungoverned property keeps its position',
  mergeStyleProps({ padding: '16', fontSize: "'12px'" }, { fontSize: "'24px'" }, new Set(['fontSize'])),
  [['padding', '16'], ['fontSize', "'24px'"]],
);

// ---------------------------------------------------------------------------
// Cross-framework parity: the same authored scale, read by both parsers.
// ---------------------------------------------------------------------------

console.log('\nCross-framework parity');
{
  const reactParsed = parseTextStyles(
    [{ id: 'a', label: 'Base', snippet: '<p className="text-base font-medium">Text</p>' }],
    parseSnippetOpening,
  );
  const vueParsed = parseTextStyles(
    [{ id: 'a', label: 'Base', snippet: '<p class="text-base font-medium">Text</p>' }],
    parseVueSnippetOpening,
  );
  check(
    'both spellings of the class attribute yield the same tokens',
    snippetClassTokens(reactParsed[0].opening),
    snippetClassTokens(vueParsed[0].opening),
  );
  check(
    'both frameworks read the same root tag',
    reactParsed[0].opening?.tagName,
    vueParsed[0].opening?.tagName,
  );

  const reactStyle = parseTextStyles(
    [{ id: 'a', label: 'Big', snippet: "<p style={{ fontSize: '24px' }}>Text</p>" }],
    parseSnippetOpening,
  );
  const vueStyle = parseTextStyles(
    [{ id: 'a', label: 'Big', snippet: `<p :style="{ fontSize: '24px' }">Text</p>` }],
    parseVueSnippetOpening,
  );
  check(
    'both frameworks read the same inline-style properties',
    snippetStyleProps(reactStyle[0].opening),
    snippetStyleProps(vueStyle[0].opening),
  );
}

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed.`);
  process.exit(1);
}
console.log('\nAll text-style assertions passed.');
