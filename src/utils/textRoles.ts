/**
 * Role↔tag table and snippet helpers for the Text and Div tools.
 * Kept parser-free so editor and canvas bundles can import it cheaply; each
 * framework's AST module exports a `SnippetParser` that classifies attribute
 * values identically to its own `getElementInfo` so `matchTextStyle` stays exact.
 */

import { parseClassName } from './tailwind/classStyles';

export type TextRole =
    | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
    | 'p' | 'small' | 'label' | 'blockquote' | 'span';

export interface TextRoleDef {
    role: TextRole;
    tag: string;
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

export const TEXT_TAGS: ReadonlySet<string> = new Set(TEXT_ROLES.map(r => r.tag));

export const isTextTag = (tagName: string): boolean => TEXT_TAGS.has(tagName);

export const roleLabelForTag = (tagName: string): string =>
    TEXT_ROLES.find(r => r.tag === tagName)?.label ?? tagName;

/**
 * Option in the Text tool dropdown and inspector text-style switcher: either a
 * declared `typography:` style or a plain-HTML role fallback.
 */
export interface TextStyle {
    /** Role name or `decl:<index>`. */
    id: string;
    label: string;
    snippet: string;
}

/** Minimal adapter shape so this module stays parser-free and importable from the canvas bundle. */
interface TextStyleAdapter {
    typography?: { label: string; snippet: string }[];
}

/**
 * Returns declared `typography:` styles when non-empty, otherwise plain-HTML
 * roles mapped to `<tag>Text</tag>` snippets.
 */
export const resolveTextStyles = (adapter: TextStyleAdapter | null | undefined): TextStyle[] => {
    const declared = adapter?.typography;
    if (declared && declared.length > 0) {
        return declared.map((t, i) => ({ id: `decl:${i}`, label: t.label, snippet: t.snippet }));
    }
    return TEXT_ROLES.map(r => ({ id: r.role, label: r.label, snippet: `<${r.tag}>Text</${r.tag}>` }));
};

/**
 * Attribute value classification matching each framework's `getElementInfo`
 * so `matchTextStyle` can compare snippets against live elements.
 */
export type SnippetAttrValue =
    /** Valueless (`<input disabled>`, `v-else`). Only presence is comparable. */
    | { kind: 'none' }
    /** Parse-time scalar, compared via `String()`. */
    | { kind: 'literal'; value: string | number | boolean }
    /** Expression source, compared whitespace-insensitively. */
    | { kind: 'expression'; code: string };

/**
 * Only `prop` attributes are governed by text styles. Directives and spreads
 * are excluded so e.g. `{...props}` does not govern an attribute named `props`.
 */
export type SnippetAttrKind = 'prop' | 'directive' | 'spread';

/** Inline style object entries as `property -> value source`. */
export type StylePropMap = Record<string, string>;

export interface SnippetAttr {
    /** JSX attribute name (React) or `propDisplayName` (Vue, normalizing `:size` to `size`). Null for spreads. */
    name: string | null;
    kind: SnippetAttrKind;
    /** Verbatim source written back by `applyTextStyle`. */
    source: string;
    value: SnippetAttrValue;
    /** Plain text for literal values (`class="a b"`, `className={"a b"}`, `:class="'a b'"`), or null if computed. Used only for class lists. */
    literalText: string | null;
    /** Inline style properties in source order for per-property merging, or null if not a literal object. */
    styleProps: StylePropMap | null;
}

export interface SnippetOpening {
    tagName: string;
    attrs: SnippetAttr[];
}

/** Exported by `astUtils` and `vueAstUtils`. Returns null if the snippet fails to parse. */
export type SnippetParser = (snippet: string) => SnippetOpening | null;

/** Why a style cannot be applied to a given element. See `textStyleProblem`. */
export type TextStyleProblem =
    /** Snippet failed to parse (usually authored for the other framework). */
    | 'unparsed'
    /** Snippet's own class list is computed. */
    | 'computed-class'
    /** Snippet's root tag is not a valid element name for `applyTextStyle`. */
    | 'bad-tag'
    /** Element's class list is an expression and this style sets classes. */
    | 'class-edit-blocked'
    /** Element's inline style is an expression and this style sets inline styles. */
    | 'style-edit-blocked';

/** Declared style with its snippet parsed once. `opening` is null on parse failure. */
export interface ParsedTextStyle extends TextStyle {
    opening: SnippetOpening | null;
}

export const parseTextStyles = (
    styles: readonly TextStyle[],
    parse: SnippetParser,
): ParsedTextStyle[] => styles.map(s => ({ ...s, opening: parse(s.snippet) }));

/** Root tag names across a style list; gates the inspector switcher for custom text components. */
export const textStyleRootTags = (styles: readonly ParsedTextStyle[]): ReadonlySet<string> => {
    const out = new Set<string>();
    for (const s of styles) {
        if (s.opening) out.add(s.opening.tagName);
    }
    return out;
};

/** Both spellings of the class attribute, folded together during comparison. */
export const CLASS_ATTR_NAMES: ReadonlySet<string> = new Set(['class', 'className']);

export const isClassAttr = (name: string): boolean => CLASS_ATTR_NAMES.has(name);

/** Matches `style` on both frameworks (Vue's `:style` normalizes to `style` via `propDisplayName`). */
export const isStyleAttr = (name: string): boolean => name === 'style';

/** Splits a class list in source order using `parseClassName` so arbitrary values and variant prefixes match the Properties panel. */
export const classTokensOf = (className: string): string[] => {
    const { base, passthrough } = parseClassName(className);
    return [...base, ...passthrough].sort((a, b) => a.index - b.index).map(t => t.raw);
};

/** Class tokens on a snippet's root element in source order, or empty if the class list is computed. */
export const snippetClassTokens = (opening: SnippetOpening | null): string[] => {
    const attr = opening?.attrs.find(a => a.name && isClassAttr(a.name));
    return attr?.literalText ? classTokensOf(attr.literalText) : [];
};

/** Inline style properties on a snippet's root element in source order, or `{}` if absent or non-literal. */
export const snippetStyleProps = (opening: SnippetOpening | null): StylePropMap => {
    const attr = opening?.attrs.find(a => a.name && isStyleAttr(a.name));
    return attr?.styleProps ?? {};
};

/**
 * Union of tokens, style properties, props, and root tags across all declared
 * styles. Used to strip outgoing style attributes without needing to identify
 * which style was previously active.
 */
export interface TextStyleGovernance {
    classTokens: ReadonlySet<string>;
    styleProps: ReadonlySet<string>;
    /** Governed prop names (excludes directives and spreads). */
    propNames: ReadonlySet<string>;
    /** Declared root tags; non-text tags (e.g. `<div>`) keep their own tag on re-style. */
    rootTags: ReadonlySet<string>;
}

/**
 * Collects governed sets across a style list. `class` and `style` are governed
 * per token / per property so switching text styles preserves user classes and
 * inline styles (e.g. padding, border-radius).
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

/** True when the element's tag is part of the text scale and should be replaced on re-style. */
export const adoptsStyleTag = (tagName: string, governance: TextStyleGovernance): boolean =>
    isTextTag(tagName) || governance.rootTags.has(tagName);

export interface TextElementDescriptor {
    tagName: string;
    /** Empty when the element has no classes or its class list is a computed expression. */
    classTokens: readonly string[];
    /** Inline style entries from `getStyleObjectEntries`, or null if non-literal. */
    styleProps: StylePropMap | null;
    props: Record<string, { value: unknown } | undefined>;
}

/**
 * Strip whitespace so hand-written or Prettier-wrapped inline expressions
 * (e.g. multi-line `style={{ ... }}`) match the snippet's expression source.
 */
const normaliseExpr = (code: string): string => code.replace(/\s+/g, '');

/**
 * Return the id of the declared style `el` is wearing, or `''` for none.
 * Uses subset matching on class tokens and inline style properties so extra
 * user classes/styles (like color or padding) don't break matching.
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
        // Subset check so extra user inline styles (padding, margin) don't break matching.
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
        // Tag-only match for styles that set no classes or inline styles (plain-HTML fallback).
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
 * Replaces governed class tokens with `snippetTokens` while leaving all other
 * tokens in their original positions.
 */
export const mergeStyleClassList = (
    existing: string,
    snippetTokens: readonly string[],
    governed: ReadonlySet<string>,
): string => {
    const incoming = new Set(snippetTokens);
    const out: string[] = [];
    // Insert incoming tokens at the first outgoing governed slot to keep diffs minimal.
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
 * Replaces governed inline style properties with `incoming` while preserving
 * user-defined properties in place.
 */
export const mergeStyleProps = (
    existing: StylePropMap,
    incoming: StylePropMap,
    governed: ReadonlySet<string>,
): Array<[string, string]> => {
    const out: Array<[string, string]> = [];
    const incomingEntries = Object.entries(incoming);
    // Insert incoming properties at the first outgoing governed slot to keep diffs minimal.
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
 * Why a declared style cannot be applied to `el`, or null when it can.
 * Evaluated per style so prop-based styles remain available when an element's
 * class list is computed. Advisory for disabling UI rows; `applyTextStyle` enforces independently.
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
 * Default snippet for the Text tool: first declared `typography:` style, then
 * `configuredTagName` if present in the adapter, else `<p>Text</p>`.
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
 * Recognizes a Text-tool snippet (single root element with text `"Text"`).
 * Used by the canvas to distinguish Text placement (auto-edit, frame-spawn)
 * from palette-component placement without an extra bridge flag.
 */
export const isTextToolSnippet = (snippet: string): boolean => {
    // Match tag name and closing tail instead of `[^>]*` because attribute values
    // in declared `typography:` snippets can contain `>` (e.g. Tailwind `[&>*]:mt-2`).
    const src = snippet.trim();
    const tag = src.match(/^<([A-Za-z][\w.-]*)(?=[\s/>])/)?.[1];
    if (!tag) return false;
    return src.endsWith(`>Text</${tag}>`);
};

/**
 * Default snippet for the Div tool: empty container with a minimum size.
 * Vue's `:style` requires explicit `px` units; React accepts numbers.
 */
export const buildDivSnippet = (opts: { isVue: boolean }): string =>
    opts.isVue
        ? `<div :style="{ minWidth: '120px', minHeight: '80px' }"></div>`
        : `<div style={{ minWidth: 120, minHeight: 80 }}></div>`;

/**
 * Recognizes an empty `<div>` from `buildDivSnippet` so the canvas auto-selects
 * it instead of entering text edit mode. Safe as a simple regex because
 * `buildDivSnippet` is its only producer.
 */
export const isDivToolSnippet = (snippet: string): boolean =>
    /^<div(\s[^>]*)?>\s*<\/div>$/.test(snippet.trim());
