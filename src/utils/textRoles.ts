/**
 * Shared role↔tag table for the Smart Text tool, plus the snippet helpers for
 * the Text and Div placement tools.
 *
 * A "text role" is the designer-facing semantic name (Heading 1, Paragraph,
 * Quote…) that maps to a plain HTML element. The role switcher in the inspector
 * uses this to re-tag a text element via `changeElementTag`, and the Text tool
 * uses `isTextTag` to decide when a selected element is re-roleable.
 *
 * This module is deliberately parser-free (no Babel / @vue/compiler-dom) so both
 * the editor bundle and the cross-origin canvas bundle can import it cheaply. It
 * holds the *policy* — what a style governs, which one an element is wearing, how
 * a class list or a style object merges — while each AST module exports the
 * `SnippetParser` for its own framework. That split is not only about bundle
 * size: a snippet's attribute values have to be classified exactly as that
 * framework's own `getElementInfo` classifies the same syntax on a real element,
 * or `matchTextStyle` is comparing unlike things. Only the parser next to
 * `getElementInfo` can promise that.
 */

import { parseClassName } from './tailwind/classStyles';

export type TextRole =
    | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
    | 'p' | 'small' | 'label' | 'blockquote' | 'span';

export interface TextRoleDef {
    /** Stable role key (also the HTML tag). */
    role: TextRole;
    /** The HTML element this role renders as. */
    tag: string;
    /** Designer-facing label shown in the role switcher. */
    label: string;
}

export const TEXT_ROLES: readonly TextRoleDef[] = [
    { role: 'h1', tag: 'h1', label: 'Heading 1' },
    { role: 'h2', tag: 'h2', label: 'Heading 2' },
    { role: 'h3', tag: 'h3', label: 'Heading 3' },
    { role: 'h4', tag: 'h4', label: 'Heading 4' },
    { role: 'h5', tag: 'h5', label: 'Heading 5' },
    { role: 'h6', tag: 'h6', label: 'Heading 6' },
    { role: 'p', tag: 'p', label: 'Paragraph' },
    { role: 'small', tag: 'small', label: 'Caption / Small' },
    { role: 'label', tag: 'label', label: 'Label' },
    { role: 'blockquote', tag: 'blockquote', label: 'Quote' },
    { role: 'span', tag: 'span', label: 'Inline' },
];

/** Every HTML tag that counts as "text" for the role switcher. */
export const TEXT_TAGS: ReadonlySet<string> = new Set(TEXT_ROLES.map(r => r.tag));

/** True when `tagName` is a plain-HTML text element the role switcher applies to. */
export const isTextTag = (tagName: string): boolean => TEXT_TAGS.has(tagName);

/** Look up the role label for a tag (falls back to the tag itself). */
export const roleLabelForTag = (tagName: string): string =>
    TEXT_ROLES.find(r => r.tag === tagName)?.label ?? tagName;

/**
 * One option in the Text tool's style dropdown + the inspector's text-style
 * switcher. Either a design-system-declared style (from `typography:`) or, when
 * none are declared, a plain-HTML role (Heading 1, Paragraph, …).
 */
export interface TextStyle {
    /** Stable key for React lists (role name or `decl:<index>`). */
    id: string;
    /** Designer-facing label. */
    label: string;
    /** JSX dropped on insert / applied on re-style. */
    snippet: string;
}

/** Minimal adapter shape these helpers read. It keeps the module parser-free
 *  and importable by both the editor and the cross-origin canvas bundle. */
interface TextStyleAdapter {
    typography?: { label: string; snippet: string }[];
}

/**
 * The effective text styles for an adapter: its declared `typography:` list when
 * non-empty, otherwise the plain-HTML roles mapped to bare `<tag>Text</tag>`
 * snippets. Both the Add-text dropdown and the inspector switcher read this one
 * source, so each gets the plain-HTML fallback.
 */
export const resolveTextStyles = (adapter: TextStyleAdapter | null | undefined): TextStyle[] => {
    const declared = adapter?.typography;
    if (declared && declared.length > 0) {
        return declared.map((t, i) => ({ id: `decl:${i}`, label: t.label, snippet: t.snippet }));
    }
    return TEXT_ROLES.map(r => ({ id: r.role, label: r.label, snippet: `<${r.tag}>Text</${r.tag}>` }));
};

/**
 * How an attribute's value was written, classified the way the framework's own
 * `getElementInfo` classifies the same syntax on a real element. `matchTextStyle`
 * compares a snippet against an element, so the two have to agree about what a
 * value *is* before they can agree about whether two values are equal.
 */
export type SnippetAttrValue =
    /** Valueless: `<input disabled>`, `v-else`. Only presence is comparable. */
    | { kind: 'none' }
    /** A scalar the framework resolves at parse time. Compared by `String()`. */
    | { kind: 'literal'; value: string | number | boolean }
    /** Anything else. Compared as source, whitespace-insensitively. */
    | { kind: 'expression'; code: string };

/**
 * What kind of thing an attribute is, which decides whether a style may govern
 * it. Only a `prop` is ever governed: a directive is the author's behaviour and
 * a spread names no fixed attribute at all, so neither can belong to a type
 * scale. Without this a snippet containing `{...props}` would make `props` a
 * governed name and delete an element attribute that happened to share it.
 */
export type SnippetAttrKind = 'prop' | 'directive' | 'spread';

/** One CSS property inside an inline-style object, as `key -> value source`. */
export type StylePropMap = Record<string, string>;

/** A snippet's root attribute, as its framework's parser reads it. */
export interface SnippetAttr {
    /** The key the panel looks a prop up by: the JSX attribute name on React,
     *  `propDisplayName` on Vue, so `:size` and `size` both read `size`. Null
     *  for a spread, which names no fixed prop and can never be governed. */
    name: string | null;
    kind: SnippetAttrKind;
    /** Byte-for-byte source. `applyTextStyle` writes this back verbatim. */
    source: string;
    value: SnippetAttrValue;
    /** The value as plain text when the snippet states one literally.
     *  `class="a b"`, `className={"a b"}` and `:class="'a b'"` all read `a b`.
     *  Null when the value is computed. Only the class list reads this — every
     *  other consumer reads `value`, which mirrors `getElementInfo` instead. */
    literalText: string | null;
    /** For the inline-style attribute only: its properties in source order, so
     *  a switch can merge per property rather than replacing the whole bag.
     *  Null when the value is not a literal object. */
    styleProps: StylePropMap | null;
}

/** A parsed snippet's root opening element. */
export interface SnippetOpening {
    tagName: string;
    attrs: SnippetAttr[];
}

/** `astUtils` and `vueAstUtils` each export one; the panel picks by framework,
 *  exactly as it picks `getElementInfo`. Null when the snippet does not parse. */
export type SnippetParser = (snippet: string) => SnippetOpening | null;

/** Why a style cannot be applied to a given element. See `textStyleProblem`. */
export type TextStyleProblem =
    /** The snippet did not parse — most often authored for the other framework. */
    | 'unparsed'
    /** The snippet's own class list is computed, so there is nothing to copy. */
    | 'computed-class'
    /** The snippet's root is not an element name `applyTextStyle` will write. */
    | 'bad-tag'
    /** The element's class list is an expression and this style sets classes. */
    | 'class-edit-blocked'
    /** The element's inline style is an expression and this style sets one. */
    | 'style-edit-blocked';

/** A declared style with its snippet parsed once. Parsing is the expensive part
 *  and every consumer needs the same result, so it is carried rather than
 *  repeated — and a snippet that failed to parse stays a value the panel can
 *  render, instead of an empty result indistinguishable from a style that
 *  governs nothing. */
export interface ParsedTextStyle extends TextStyle {
    opening: SnippetOpening | null;
}

/** Parses every style's snippet with the framework's parser. */
export const parseTextStyles = (
    styles: readonly TextStyle[],
    parse: SnippetParser,
): ParsedTextStyle[] => styles.map(s => ({ ...s, opening: parse(s.snippet) }));

/**
 * The set of root tags across a style list. Used to gate the inspector switcher:
 * a design-system text element (`<Text>` / `<Heading>`) counts as "text-like",
 * and so gets the switcher, when its tag is the root of a declared style.
 */
export const textStyleRootTags = (styles: readonly ParsedTextStyle[]): ReadonlySet<string> => {
    const out = new Set<string>();
    for (const s of styles) {
        if (s.opening) out.add(s.opening.tagName);
    }
    return out;
};

/**
 * `class` and `className` are one attribute wearing two spellings. A snippet is
 * authored in its design system's framework and the element lives in the
 * project's, so every comparison here folds them together; only the AST writers
 * care which spelling goes back into source.
 */
export const CLASS_ATTR_NAMES: ReadonlySet<string> = new Set(['class', 'className']);

/** True for the class-list attribute under either spelling. */
export const isClassAttr = (name: string): boolean => CLASS_ATTR_NAMES.has(name);

/** True for the inline-style attribute. One spelling on both frameworks: React
 *  writes `style`, and Vue's `:style` normalises to `style` through
 *  `propDisplayName`, the same way `:class` normalises to `class`. */
export const isStyleAttr = (name: string): boolean => name === 'style';

/** A class list's tokens in source order. Tokenised by the Properties panel's
 *  own `parseClassName`, so an arbitrary value (`text-[13px]`) and a variant
 *  prefix (`md:text-lg`) split here exactly as they do everywhere else. */
export const classTokensOf = (className: string): string[] => {
    const { base, passthrough } = parseClassName(className);
    return [...base, ...passthrough].sort((a, b) => a.index - b.index).map(t => t.raw);
};

/** The class tokens a style snippet's root element carries, in source order.
 *  Reads `literalText`, so `class="a b"`, `className={"a b"}` and
 *  `:class="'a b'"` all yield the same three-token list and no quote character
 *  can reach a token. Empty when the snippet's own class list is computed —
 *  there is nothing to copy onto an element. */
export const snippetClassTokens = (opening: SnippetOpening | null): string[] => {
    const attr = opening?.attrs.find(a => a.name && isClassAttr(a.name));
    return attr?.literalText ? classTokensOf(attr.literalText) : [];
};

/** The inline-style properties a style snippet's root element sets, in source
 *  order. Empty when it sets none or when its `style` is not a literal object. */
export const snippetStyleProps = (opening: SnippetOpening | null): StylePropMap => {
    const attr = opening?.attrs.find(a => a.name && isStyleAttr(a.name));
    return attr?.styleProps ?? {};
};

/**
 * What a text style is allowed to take away when another one is applied.
 *
 * A type scale is declared either as props (`<Text size="1">`) or as classes
 * (`<span class="text-base-medium">`), and switching style has to clear the
 * outgoing style's half without touching the element's own work. Collecting the
 * names across the *whole* declared list rather than the style being replaced
 * means the answer does not depend on correctly identifying what the element was
 * before: an attribute is either part of the type scale or it is the user's.
 */
export interface TextStyleGovernance {
    /** Every class token any declared style sets. */
    classTokens: ReadonlySet<string>;
    /** Every CSS property any declared style sets inline. */
    styleProps: ReadonlySet<string>;
    /** Every other prop name any declared style sets. Directives and spreads are
     *  excluded: neither can be part of a type scale, and a spread names nothing. */
    propNames: ReadonlySet<string>;
    /** Every declared style's root tag. An element already wearing one of these
     *  (or a plain text tag) takes the new style's tag; anything else keeps its
     *  own, so a `<div>` carrying a type class does not become a `<span>`. */
    rootTags: ReadonlySet<string>;
}

/**
 * Collects the governance sets across a style list.
 *
 * `class` and `style` are *bags*, and are governed per token and per property
 * rather than whole. Taking `style` as one atomic prop would mean a switch
 * deletes the element's entire `style={{ … }}` attribute — which is the same
 * attribute the panel's own CSS editors write into, so the user's padding and
 * border-radius would disappear when they changed type size. That is the
 * `data-transition` loss this merge design exists to prevent, one attribute over.
 */
export const textStyleGovernance = (styles: readonly ParsedTextStyle[]): TextStyleGovernance => {
    const classTokens = new Set<string>();
    const styleProps = new Set<string>();
    const propNames = new Set<string>();
    for (const s of styles) {
        for (const t of snippetClassTokens(s.opening)) classTokens.add(t);
        for (const k of Object.keys(snippetStyleProps(s.opening))) styleProps.add(k);
        for (const a of s.opening?.attrs ?? []) {
            if (a.kind !== 'prop' || !a.name) continue;
            if (isClassAttr(a.name) || isStyleAttr(a.name)) continue;
            propNames.add(a.name);
        }
    }
    return { classTokens, styleProps, propNames, rootTags: textStyleRootTags(styles) };
};

/** True when the element's tag is part of the declared scale, and so should be
 *  replaced by the tag of the style being applied. */
export const adoptsStyleTag = (tagName: string, governance: TextStyleGovernance): boolean =>
    isTextTag(tagName) || governance.rootTags.has(tagName);

/** The element as the matcher reads it. `props` is `getElementInfo`'s map;
 *  only the values are compared, so any `{ value }` shape will do. */
export interface TextElementDescriptor {
    tagName: string;
    /** The element's class tokens. Empty when it has none, or when its class
     *  list is an expression the panel cannot read. */
    classTokens: readonly string[];
    /** The element's inline-style properties, from `getStyleObjectEntries`.
     *  Null when its `style` is not a literal object. */
    styleProps: StylePropMap | null;
    props: Record<string, { value: unknown } | undefined>;
}

/**
 * Canonical form for comparing two expression sources: all whitespace removed.
 *
 * The round trip is exact by construction — `applyTextStyle` splices the
 * snippet's attribute source byte-for-byte — so an element that got its style
 * from the switcher matches without this. It earns its keep on the other side:
 * a hand-written or Prettier-wrapped multi-line `style={{ … }}` on an imported
 * screen, which is the common case on a design system whose scale is inline
 * objects. Canonicalising *both* sides can only produce false positives
 * (`'a b'` colliding with `'ab'`), never false negatives, and the output only
 * decides which row of a dropdown is highlighted — so a cosmetic collision is
 * strictly cheaper than failing to recognise the style the element is wearing.
 */
const normaliseExpr = (code: string): string => code.replace(/\s+/g, '');

/**
 * Which declared style a selected element is currently wearing, as a `TextStyle`
 * id — or `''` for none, which the switcher shows as "Custom…".
 *
 * Class tokens identify a style when it has them and the tag identifies it when
 * it does not. That is what makes a class-based type scale work: a design system
 * whose whole scale is `text-base` / `text-base-medium` on the same tag puts the
 * colour in the same attribute as the type, so the element's class list is a
 * superset of the snippet's and never equal to it. A subset test also lets a
 * `<div>` carrying a type class report its style, which matters because in a
 * real screen most text sits in one.
 */
export const matchTextStyle = (
    styles: readonly ParsedTextStyle[],
    el: TextElementDescriptor,
): string => {
    const have = new Set(el.classTokens);
    const haveStyle = el.styleProps;
    let best: { id: string; tagOk: boolean; specificity: number } | null = null;
    for (const s of styles) {
        if (!s.opening) continue;
        const tokens = snippetClassTokens(s.opening);
        if (!tokens.every(t => have.has(t))) continue;
        // Inline style is a subset test for the same reason the class list is:
        // the element carries the scale's properties alongside its own padding
        // and margin, so it is a superset of the snippet and never equal to it.
        const styleProps = snippetStyleProps(s.opening);
        const styleKeys = Object.keys(styleProps);
        if (styleKeys.length > 0) {
            if (!haveStyle) continue;
            const styleOk = styleKeys.every(
                k =>
                    haveStyle[k] !== undefined &&
                    normaliseExpr(haveStyle[k]) === normaliseExpr(styleProps[k]),
            );
            if (!styleOk) continue;
        }
        const attrsOk = s.opening.attrs.every(a => {
            if (a.kind !== 'prop' || !a.name) return true;
            if (isClassAttr(a.name) || isStyleAttr(a.name)) return true;
            const got = el.props[a.name];
            if (got == null) return false;
            if (a.value.kind === 'none') return true;
            if (a.value.kind === 'literal') return String(got.value) === String(a.value.value);
            return normaliseExpr(String(got.value)) === normaliseExpr(a.value.code);
        });
        if (!attrsOk) continue;
        const tagOk = s.opening.tagName === el.tagName;
        // A style that sets nothing readable is identified by its tag alone,
        // which is the plain-HTML `TEXT_ROLES` fallback.
        const specificity = tokens.length + styleKeys.length;
        if (!tagOk && specificity === 0) continue;
        const cand = { id: s.id, tagOk, specificity };
        if (
            !best ||
            (cand.tagOk && !best.tagOk) ||
            (cand.tagOk === best.tagOk && cand.specificity > best.specificity)
        ) {
            best = cand;
        }
    }
    return best?.id ?? '';
};

/**
 * The class list an element should carry after a style is applied: the outgoing
 * style's tokens removed, the incoming style's added, and every other token left
 * exactly where the author put it. This is `applyUtility.ts`'s invariant — a
 * write never reorders, rewrites or drops a token it was not asked to change —
 * applied to the type class, so the colour class travelling in the same
 * attribute survives the switch.
 */
export const mergeStyleClassList = (
    existing: string,
    snippetTokens: readonly string[],
    governed: ReadonlySet<string>,
): string => {
    const incoming = new Set(snippetTokens);
    const out: string[] = [];
    // The new style's tokens take the slot the outgoing style's held, so the
    // type class stays where the author put it and the diff reads as a swap.
    let placed = false;
    const place = () => {
        if (placed) return;
        out.push(...snippetTokens);
        placed = true;
    };
    for (const token of classTokensOf(existing)) {
        if (incoming.has(token) || governed.has(token)) place();
        else out.push(token);
    }
    place();
    return out.join(' ');
};

/**
 * The inline-style properties an element should carry after a style is applied.
 * The class-list rule one attribute over: the outgoing style's properties
 * replaced, the incoming style's added, and every property the user set left
 * exactly where they put it. `style` is a bag, so governing it whole would throw
 * away the padding and border-radius the panel's own CSS editors wrote into the
 * same attribute.
 */
export const mergeStyleProps = (
    existing: StylePropMap,
    incoming: StylePropMap,
    governed: ReadonlySet<string>,
): Array<[string, string]> => {
    const out: Array<[string, string]> = [];
    const incomingEntries = Object.entries(incoming);
    // The new style's properties take the slot the outgoing style's held, so the
    // type declarations stay where the author put them and the diff reads as a
    // swap rather than a move.
    let placed = false;
    const place = () => {
        if (placed) return;
        out.push(...incomingEntries);
        placed = true;
    };
    for (const [key, value] of Object.entries(existing)) {
        if (key in incoming || governed.has(key)) place();
        else out.push([key, value]);
    }
    place();
    return out;
};

/**
 * Why a declared style cannot be applied to this element, or null when it can.
 *
 * Asked per style rather than per list, because a design system may declare a
 * class-based scale and a prop-based one side by side: the prop-based styles
 * apply perfectly well to an element whose class list is computed, and reporting
 * the whole switcher as blocked hides them. Asked *before* the click, so the
 * dropdown can disable the row and say why instead of accepting the choice and
 * silently doing nothing.
 *
 * `applyTextStyle` still refuses on its own — this predicate is what the panel
 * shows, not what enforces it.
 */
export const textStyleProblem = (
    style: ParsedTextStyle,
    el: { classListIsExpression: boolean; styleIsExpression: boolean },
): TextStyleProblem | null => {
    const opening = style.opening;
    if (!opening) return 'unparsed';
    if (!/^[A-Za-z][\w.-]*$/.test(opening.tagName)) return 'bad-tag';
    const classAttr = opening.attrs.find(a => a.name && isClassAttr(a.name));
    if (classAttr && classAttr.literalText === null) return 'computed-class';
    if (el.classListIsExpression && snippetClassTokens(opening).length > 0) {
        return 'class-edit-blocked';
    }
    if (el.styleIsExpression && Object.keys(snippetStyleProps(opening)).length > 0) {
        return 'style-edit-blocked';
    }
    return null;
};

/** Designer-facing explanation for each problem, shown under the switcher and as
 *  the disabled row's tooltip. */
export const textStyleProblemMessage = (problem: TextStyleProblem): string => {
    switch (problem) {
        case 'unparsed':
            return 'This style could not be read. Check the design system\u2019s typography snippet.';
        case 'bad-tag':
            return 'This style\u2019s snippet does not start with an element.';
        case 'computed-class':
            return 'This style\u2019s own class list is set by an expression, so it cannot be copied.';
        case 'class-edit-blocked':
            return 'This element\u2019s class list is set by an expression. A style that sets classes cannot be applied to it.';
        case 'style-edit-blocked':
            return 'This element\u2019s inline style is set by an expression. A style that sets inline styles cannot be applied to it.';
    }
};

/**
 * Builds the default snippet the Text tool drops on a plain click / `T` press.
 * Resolution order: the first declared `typography:` style → a configured DS
 * text component (resolved tagName, if it still exists in the adapter) → a plain
 * `<p>`. The dropdown (when there's more than one style) lets the user pick a
 * non-default style; this is just what a no-choice insert uses. The placeholder
 * text is "Text" so the element renders something immediately selectable and
 * editable. React and Vue share the same markup here.
 */
export const buildTextSnippet = (opts: {
    configuredTagName?: string;
    adapter: { components: { tagName: string }[]; typography?: { snippet: string }[] };
}): string => {
    const { configuredTagName, adapter } = opts;
    if (adapter.typography && adapter.typography.length > 0) {
        return adapter.typography[0].snippet;
    }
    if (configuredTagName && adapter.components.some(c => c.tagName === configuredTagName)) {
        return `<${configuredTagName}>Text</${configuredTagName}>`;
    }
    return `<p>Text</p>`;
};

/**
 * Recognises a snippet produced by the Text tool: a single root element whose
 * text is exactly "Text" (attributes allowed, so declared `typography:` snippets
 * like `<Heading size="7">Text</Heading>` still match). Lets the canvas
 * distinguish a Text placement (spawn-a-frame on empty canvas, auto-edit on
 * drop) from a palette-component placement, without threading a flag through
 * the editor→canvas projection.
 */
export const isTextToolSnippet = (snippet: string): boolean => {
    // Anchored on the tag name and the tail rather than scanning the attribute
    // region, because a `>` inside an attribute value ends a `[^>]*` scan early.
    // Its input is not always a string we generated: `buildTextSnippet` returns
    // a declared `typography:` snippet verbatim, so a design system whose scale
    // uses a Tailwind arbitrary variant (`class="[&>*]:mt-2"`) would otherwise
    // lose auto-edit-on-place and empty-canvas frame-spawning.
    const src = snippet.trim();
    const tag = src.match(/^<([A-Za-z][\w.-]*)(?=[\s/>])/)?.[1];
    if (!tag) return false;
    return src.endsWith(`>Text</${tag}>`);
};

/**
 * Builds the snippet the Div tool drops on a plain click / `D` press: an empty
 * generic container with just a min-size, so it is a visible, grabbable target
 * with no layout opinions baked in. A div is intentionally a framework-agnostic
 * primitive (no DS-component override, unlike the Text tool), but the style
 * attribute differs: React takes a `style={{ … }}` object with numeric px,
 * whereas Vue's `:style` object does not auto-append `px`, so the values are
 * strings with units. The snippet carries no `data-pid`; the insert primitives
 * mint one.
 */
export const buildDivSnippet = (opts: { isVue: boolean }): string =>
    opts.isVue
        ? `<div :style="{ minWidth: '120px', minHeight: '80px' }"></div>`
        : `<div style={{ minWidth: 120, minHeight: 80 }}></div>`;

/**
 * Recognises a snippet produced by the Div tool: an empty `<div>` (attributes
 * allowed, no children). Palette components are never bare empty `<div>`s, so
 * this unambiguously flags a Div placement. Unlike `isTextToolSnippet` this may
 * stay a structural match: `buildDivSnippet` is its only producer (the Div tool
 * deliberately takes no design-system override), so no authored attribute value
 * ever reaches it. The canvas can then auto-select the
 * new element (rather than auto-edit it like text) without threading a flag
 * through the editor→canvas projection.
 */
export const isDivToolSnippet = (snippet: string): boolean =>
    /^<div(\s[^>]*)?>\s*<\/div>$/.test(snippet.trim());
