import {
    parse,
    NodeTypes,
    ElementTypes,
    type RootNode,
    type ElementNode,
    type TemplateChildNode,
    type AttributeNode,
    type DirectiveNode,
} from '@vue/compiler-dom';
import { parseExpression } from '@babel/parser';
import { parseDeclarations, upsertDeclaration } from './cssDeclarations';
import { cssNameToStyleKey, styleKeyToCssName } from './cssProperties';
import { getLineIndent, reindentJsxBlock, getAncestorChain, injectMarkerIntoOpenTag } from './astUtils';
import {
    clearParseError,
    setBannedIdentifierError,
    getParseError,
} from './parseErrorStore';
import {
    adoptsStyleTag,
    isClassAttr,
    isStyleAttr,
    mergeStyleClassList,
    mergeStyleProps,
    snippetClassTokens,
    snippetStyleProps,
    type SnippetAttr,
    type SnippetOpening,
    type StylePropMap,
    type TextStyleGovernance,
} from './textRoles';

// Banned globals and member patterns for Vue templates (mirrors `astUtils.ts`
// and `scripts/stateValidatorCore.ts`). Embedded expressions in interpolations
// and directives are parsed via `parseExpression` and walked.
const BANNED_VUE_GLOBALS: ReadonlySet<string> = new Set([
    'window', 'globalThis', 'self', 'parent', 'top', 'frames', 'opener',
    'localStorage', 'sessionStorage', 'indexedDB', 'caches', 'cookieStore',
    'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource',
    'Worker', 'SharedWorker',
    'eval', 'Function',
]);

const BANNED_VUE_MEMBER_PATTERNS: ReadonlyArray<{ object: string; property: string }> = [
    { object: 'document', property: 'cookie' },
    { object: 'navigator', property: 'sendBeacon' },
    { object: 'navigator', property: 'clipboard' },
    { object: 'navigator', property: 'serviceWorker' },
];

// Edits splice source offsets right-to-left instead of re-emitting from the AST
// so user formatting is preserved in Y.Text.

type Edit = { start: number; end: number; text: string };

const generatePid = (): string => {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
        return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    }
    return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
};

function walkElements(
    node: TemplateChildNode | RootNode,
    visit: (el: ElementNode) => void,
): void {
    if (node.type === NodeTypes.ROOT) {
        for (const child of node.children) walkElements(child, visit);
        return;
    }
    if (node.type === NodeTypes.ELEMENT) {
        visit(node);
        for (const child of node.children) walkElements(child, visit);
        return;
    }
    if (node.type === NodeTypes.IF) {
        for (const branch of node.branches) {
            for (const child of branch.children) walkElements(child, visit);
        }
        return;
    }
    if (node.type === NodeTypes.FOR) {
        for (const child of node.children) walkElements(child, visit);
        return;
    }
}

// Vue `<template>` blocks expand into fragments and never render to DOM. Check
// tag name in addition to `ElementTypes.TEMPLATE` because top-level SFC
// `<template>` wrappers parse with `tagType === ELEMENT`.
function isTemplateWrapper(el: ElementNode): boolean {
    if (el.tagType === ElementTypes.TEMPLATE) return true;
    return el.tag === 'template';
}

function tagNameEnd(el: ElementNode): number {
    return el.loc.start.offset + 1 + el.tag.length;
}

function findAttr(el: ElementNode, name: string): AttributeNode | null {
    for (const p of el.props) {
        if (p.type === NodeTypes.ATTRIBUTE && p.name === name) return p;
    }
    return null;
}

/**
 * Mirrors `astUtils.ensurePersistentIds`: ensures every Vue element has a
 * unique `data-pid`, re-minting collisions with `taken` and mutating `taken`
 * with all observed/minted pids.
 */
export const ensurePersistentIds = (code: string, taken?: Set<string>): string => {
    const seen = taken ?? new Set<string>();
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return code;
    }
    const edits: Edit[] = [];
    walkElements(root, (el) => {
        if (isTemplateWrapper(el)) {
            // Strip any stray `data-pid` on `<template>` wrappers.
            const stray = findAttr(el, 'data-pid');
            if (stray) {
                let start = stray.loc.start.offset;
                while (start > 0 && /\s/.test(code[start - 1])) start--;
                edits.push({ start, end: stray.loc.end.offset, text: '' });
            }
            return;
        }
        const existing = findAttr(el, 'data-pid');
        if (existing) {
            const val = existing.value;
            if (val) {
                const pid = val.content;
                if (seen.has(pid)) {
                    const fresh = generatePid();
                    seen.add(fresh);
                    // `val.loc` is quote-inclusive; replace with a quoted literal.
                    edits.push({
                        start: val.loc.start.offset,
                        end: val.loc.end.offset,
                        text: `"${fresh}"`,
                    });
                } else {
                    seen.add(pid);
                }
            }
            return;
        }
        const fresh = generatePid();
        seen.add(fresh);
        const insertPos = tagNameEnd(el);
        edits.push({ start: insertPos, end: insertPos, text: ` data-pid="${fresh}"` });
    });
    return applyEdits(code, edits);
};

/**
 * Mirrors `astUtils.injectElementIds`: splices deterministic
 * `data-element-id="${stateId}-el-${index}"` attributes onto every Vue element.
 */
export const injectElementIds = (code: string, stateId: string): string => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        // Parse errors are owned by `useStateSourceValidation`.
        return code;
    }
    const edits: Edit[] = [];
    let elementIndex = 0;
    walkElements(root, (el) => {
        if (isTemplateWrapper(el)) return;
        if (findAttr(el, 'data-element-id')) return;
        const id = `${stateId}-el-${elementIndex++}`;
        const insertPos = tagNameEnd(el);
        edits.push({ start: insertPos, end: insertPos, text: ` data-element-id="${id}"` });
    });
    return applyEdits(code, edits);
};

/**
 * Pure parse check matching `injectElementIds`. Returns the caught error on
 * failure or `null` on success; does not write to `parseErrorStore`.
 */
export const checkVueParse = (code: string): unknown | null => {
    try {
        parse(code);
        return null;
    } catch (e) {
        return e;
    }
};

/**
 * Mirrors `astUtils.findElementAtPosition`. Returns the elementId of the
 * deepest element whose source span covers `position`.
 */
export const findElementAtPosition = (
    code: string,
    position: number,
    stateId: string,
): string | null => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return null;
    }
    let elementIndex = 0;
    let bestId: string | null = null;
    let bestSpan = Infinity;
    walkElements(root, (el) => {
        if (isTemplateWrapper(el)) return;
        const id = `${stateId}-el-${elementIndex++}`;
        const start = el.loc.start.offset;
        const end = el.loc.end.offset;
        if (position < start || position > end) return;
        const span = end - start;
        if (span < bestSpan) {
            bestSpan = span;
            bestId = id;
        }
    });
    return bestId;
};

export interface ElementTreeItem {
    id: string;
    name: string;
    children: ElementTreeItem[];
}

/**
 * Mirrors `astUtils.getElementTree`. Walks the Vue AST in `injectElementIds`
 * order, skipping `<template>` wrappers (their children are promoted).
 */
export const getElementTree = (code: string, stateId: string): ElementTreeItem[] => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return [];
    }
    const tree: ElementTreeItem[] = [];
    let elementIndex = 0;
    const walk = (node: TemplateChildNode | RootNode, parent: ElementTreeItem | null): void => {
        if (node.type === NodeTypes.ROOT) {
            for (const c of node.children) walk(c, parent);
            return;
        }
        if (node.type === NodeTypes.ELEMENT) {
            if (isTemplateWrapper(node)) {
                for (const c of node.children) walk(c, parent);
                return;
            }
            const item: ElementTreeItem = {
                id: `${stateId}-el-${elementIndex++}`,
                name: node.tag,
                children: [],
            };
            if (parent) parent.children.push(item);
            else tree.push(item);
            for (const c of node.children) walk(c, item);
            return;
        }
        if (node.type === NodeTypes.IF) {
            for (const branch of node.branches) {
                for (const c of branch.children) walk(c, parent);
            }
            return;
        }
        if (node.type === NodeTypes.FOR) {
            for (const c of node.children) walk(c, parent);
            return;
        }
    };
    walk(root, null);
    return tree;
};

/**
 * Mirrors `astUtils.getPidForElementId`. Returns `data-pid` for `targetId`, or null.
 */
export const getPidForElementId = (
    code: string,
    targetId: string,
    stateId: string,
): string | null => {
    if (!targetId) return null;
    const result = withVisitedElement<string>(code, targetId, stateId, (el) => {
        const attr = findAttr(el, 'data-pid');
        return attr?.value?.content ?? undefined;
    });
    return result ?? null;
};

/**
 * Mirrors `astUtils.getElementIdForPid`. Reverse lookup from `data-pid` to elementId.
 */
export const getElementIdForPid = (
    code: string,
    pid: string,
    stateId: string,
): string | null => {
    if (!pid) return null;
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return null;
    }
    let elementIndex = 0;
    let found: string | null = null;
    walkElements(root, (el) => {
        if (found) return;
        if (isTemplateWrapper(el)) return;
        const id = `${stateId}-el-${elementIndex++}`;
        const attr = findAttr(el, 'data-pid');
        if (attr?.value?.content === pid) found = id;
    });
    return found;
};

interface VueNodeBounds {
    start: number;
    end: number;
    selfClosing: boolean;
    name: string;
    closingStart?: number;
}

function findBoundsForIds(
    code: string,
    stateId: string,
    sourceId: string,
    targetId: string,
): { source: VueNodeBounds | null; target: VueNodeBounds | null } {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return { source: null, target: null };
    }
    let elementIndex = 0;
    let source: VueNodeBounds | null = null;
    let target: VueNodeBounds | null = null;
    walkElements(root, (el) => {
        if (isTemplateWrapper(el)) return;
        const id = `${stateId}-el-${elementIndex++}`;
        if (id !== sourceId && id !== targetId) return;
        const start = el.loc.start.offset;
        const end = el.loc.end.offset;
        const isSelf = !!el.isSelfClosing;
        const closingStart = isSelf ? undefined : end - (`</${el.tag}>`.length);
        const bounds: VueNodeBounds = { start, end, selfClosing: isSelf, name: el.tag, closingStart };
        if (id === sourceId) source = bounds;
        if (id === targetId) target = bounds;
    });
    return { source, target };
}

/**
 * Mirrors `astUtils.moveElement`. Moves `sourceId` relative to `targetId`
 * (`before`, `after`, or `inside`), preserving pids verbatim. Returns null if
 * the move is invalid or either id is missing.
 */
export const moveElement = (
    code: string,
    sourceId: string,
    targetId: string,
    position: 'before' | 'after' | 'inside',
    stateId: string,
): string | null => {
    if (sourceId === targetId) return null;
    const { source, target } = findBoundsForIds(code, stateId, sourceId, targetId);
    if (!source || !target) return null;

    if (source.start <= target.start && source.end >= target.end && position === 'inside') {
        return null;
    }

    const oldIndent = getLineIndent(code, source.start);
    const sourceStr = code.substring(source.start, source.end);

    // Eat leading same-line whitespace and one trailing newline to avoid blank gaps.
    let removeStart = source.start;
    while (removeStart > 0 && (code[removeStart - 1] === ' ' || code[removeStart - 1] === '\t')) {
        removeStart--;
    }
    let removeEnd = source.end;
    if (code[removeEnd] === '\n') removeEnd++;

    interface PlannedEdit { start: number; end: number; replacement: string; }
    const edits: PlannedEdit[] = [
        { start: removeStart, end: removeEnd, replacement: '' },
    ];

    if (position === 'before') {
        const targetIndent = getLineIndent(code, target.start);
        const reindented = reindentJsxBlock(sourceStr, oldIndent, targetIndent);
        edits.push({ start: target.start, end: target.start, replacement: `${reindented}\n${targetIndent}` });
    } else if (position === 'after') {
        const targetIndent = getLineIndent(code, target.start);
        const reindented = reindentJsxBlock(sourceStr, oldIndent, targetIndent);
        edits.push({ start: target.end, end: target.end, replacement: `\n${targetIndent}${reindented}` });
    } else if (position === 'inside') {
        const targetIndent = getLineIndent(code, target.start);
        const childIndent = targetIndent + '  ';
        const reindented = reindentJsxBlock(sourceStr, oldIndent, childIndent);
        if (target.selfClosing) {
            const originalTarget = code.substring(target.start, target.end);
            const tagWithoutSelfClose = originalTarget.replace(/\s*\/\s*>$/, '>');
            const replacement = `${tagWithoutSelfClose}\n${childIndent}${reindented}\n${targetIndent}</${target.name}>`;
            edits.push({ start: target.start, end: target.end, replacement });
        } else if (target.closingStart !== undefined) {
            // If the closing tag shares a line with content (`<button>Click</button>`),
            // split the line before `</tag>` instead of inserting before the line start.
            let probe = target.closingStart - 1;
            let inlineClose = false;
            while (probe > target.start && code[probe] !== '\n') {
                if (code[probe] !== ' ' && code[probe] !== '\t') { inlineClose = true; break; }
                probe--;
            }
            if (inlineClose) {
                edits.push({
                    start: target.closingStart,
                    end: target.closingStart,
                    replacement: `\n${childIndent}${reindented}\n${targetIndent}`,
                });
            } else {
                const closingLineIndent = getLineIndent(code, target.closingStart);
                const lineStart = target.closingStart - closingLineIndent.length;
                edits.push({ start: lineStart, end: lineStart, replacement: `${childIndent}${reindented}\n` });
            }
        }
    }

    edits.sort((a, b) => b.start === a.start ? (b.end - b.start) - (a.end - a.start) : b.start - a.start);
    let resultCode = code;
    for (const edit of edits) {
        resultCode = resultCode.substring(0, edit.start) + edit.replacement + resultCode.substring(edit.end);
    }
    return resultCode;
};

/**
 * Mirrors `astUtils.addMarkerToElement`. Inserts ` ${markerName}="true"` right
 * after the tag name. Returns null if not found, or `code` unchanged if already set.
 */
export const addMarkerToElement = (
    code: string,
    targetId: string,
    stateId: string,
    markerName: string,
): string | null => {
    if (!targetId) return null;
    let alreadyPresent = false;
    let insertPos: number | null = null;
    withVisitedElement<true>(code, targetId, stateId, (el) => {
        if (findAttr(el, markerName)) {
            alreadyPresent = true;
            return true;
        }
        insertPos = tagNameEnd(el);
        return true;
    });
    if (alreadyPresent) return code;
    if (insertPos === null) return null;
    return code.substring(0, insertPos) + ` ${markerName}="true"` + code.substring(insertPos);
};

/**
 * Mirrors `astUtils.findMarkedElementId`. Returns the current `${stateId}-el-N`
 * id of the first element carrying `markerName`, or null.
 */
export const findMarkedElementId = (
    code: string,
    stateId: string,
    markerName: string,
): string | null => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return null;
    }
    let elementIndex = 0;
    let found: string | null = null;
    walkElements(root, (el) => {
        if (found) return;
        if (isTemplateWrapper(el)) return;
        const id = `${stateId}-el-${elementIndex++}`;
        if (findAttr(el, markerName)) found = id;
    });
    return found;
};

/**
 * Mirrors `astUtils.removeMarker`. Strips every occurrence of `markerName`
 * along with one leading whitespace character.
 */
export const removeMarker = (code: string, markerName: string): string => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return code;
    }
    const edits: Edit[] = [];
    walkElements(root, (el) => {
        const attr = findAttr(el, markerName);
        if (!attr) return;
        let start = attr.loc.start.offset;
        const end = attr.loc.end.offset;
        if (start > 0 && /\s/.test(code[start - 1])) start--;
        edits.push({ start, end, text: '' });
    });
    return applyEdits(code, edits);
};

/**
 * Mirrors `astUtils.moveElements`: stamps sources and target with temporary
 * markers, then moves each source iteratively (forward for `before`/`inside`,
 * reverse for `after` to preserve relative order) and strips markers.
 */
export const moveElements = (
    code: string,
    sourceIds: string[],
    targetId: string,
    position: 'before' | 'after' | 'inside',
    stateId: string,
): { code: string; selectedIds: string[] } | null => {
    if (sourceIds.length === 0) return null;

    const uniqueSources = Array.from(new Set(sourceIds)).filter(id => id !== targetId);
    if (uniqueSources.length === 0) return null;

    const tree = getElementTree(code, stateId);
    const sourceSet = new Set(uniqueSources);

    // Drop sources whose ancestor is also selected.
    const filtered: string[] = [];
    for (const id of uniqueSources) {
        const chain = getAncestorChain(tree, id);
        const strictAncestors = chain.slice(0, -1);
        if (strictAncestors.some(anc => sourceSet.has(anc))) continue;
        filtered.push(id);
    }
    if (filtered.length === 0) return null;

    const targetChain = getAncestorChain(tree, targetId);
    const targetAncestors = targetChain.slice(0, -1);
    if (filtered.some(src => targetAncestors.includes(src))) return null;

    const idxOf = (id: string): number => {
        const m = /-el-(\d+)$/.exec(id);
        return m ? Number(m[1]) : -1;
    };
    const ordered = [...filtered].sort((a, b) => idxOf(a) - idxOf(b));

    const SRC_PREFIX = 'data-mvelsrc-';
    const TARGET_MARKER = 'data-mveltarget';

    let working: string = code;
    for (let i = 0; i < ordered.length; i++) {
        const next = addMarkerToElement(working, ordered[i], stateId, `${SRC_PREFIX}${i}`);
        if (next) working = next;
    }
    const targeted = addMarkerToElement(working, targetId, stateId, TARGET_MARKER);
    if (!targeted) {
        for (let i = 0; i < ordered.length; i++) working = removeMarker(working, `${SRC_PREFIX}${i}`);
        return null;
    }
    working = targeted;

    const indices = ordered.map((_, i) => i);
    const iteration = position === 'before' ? indices : indices.slice().reverse();

    for (const i of iteration) {
        const sourceCurrent = findMarkedElementId(working, stateId, `${SRC_PREFIX}${i}`);
        const targetCurrent = findMarkedElementId(working, stateId, TARGET_MARKER);
        if (!sourceCurrent || !targetCurrent) continue;
        if (sourceCurrent === targetCurrent) continue;
        const moved = moveElement(working, sourceCurrent, targetCurrent, position, stateId);
        if (moved) working = moved;
    }

    const selectedIds: string[] = [];
    for (let i = 0; i < ordered.length; i++) {
        const id = findMarkedElementId(working, stateId, `${SRC_PREFIX}${i}`);
        if (id) selectedIds.push(id);
        working = removeMarker(working, `${SRC_PREFIX}${i}`);
    }
    working = removeMarker(working, TARGET_MARKER);

    return { code: working, selectedIds };
};

/**
 * Mirrors `astUtils.regeneratePidsInCode`. Replaces every `data-pid` value in
 * `code` with a fresh pid.
 */
export const regeneratePidsInCode = (code: string): string => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return code;
    }
    const edits: Edit[] = [];
    walkElements(root, (el) => {
        const attr = findAttr(el, 'data-pid');
        if (!attr || !attr.value) return;
        edits.push({
            start: attr.value.loc.start.offset,
            end: attr.value.loc.end.offset,
            text: `"${generatePid()}"`,
        });
    });
    return applyEdits(code, edits);
};

/**
 * Mirrors `astUtils.getElementSource`. Returns the full source span of the
 * element (open tag through close tag), or null.
 */
export const getElementSource = (
    code: string,
    targetId: string,
    stateId: string,
): string | null => {
    if (!targetId) return null;
    return withVisitedElement<string>(code, targetId, stateId, (el) => {
        return code.substring(el.loc.start.offset, el.loc.end.offset);
    });
};

/**
 * Mirrors `astUtils.changeElementTag`. Renames a plain-HTML (lowercase) element's
 * opening and closing tags in place. Returns null for components or invalid tag names.
 */
export const changeElementTag = (
    code: string,
    targetId: string,
    stateId: string,
    newTagName: string,
): string | null => {
    if (!/^[a-z][a-z0-9-]*$/.test(newTagName)) return null;
    if (!targetId) return null;
    return withVisitedElement<string>(code, targetId, stateId, (el) => {
        if (/^[A-Z]/.test(el.tag) || el.tag.includes('.')) return undefined;

        const openStart = el.loc.start.offset + 1;
        const openEnd = openStart + el.tag.length;

        let closeStart: number | undefined;
        let closeEnd: number | undefined;
        if (!el.isSelfClosing) {
            // Locate the closing tag via the last `</` inside the element span
            // (handles optional whitespace like `</tag >`).
            const endOff = el.loc.end.offset;
            const ltSlash = code.lastIndexOf('</', endOff);
            if (ltSlash === -1) return undefined;
            let i = ltSlash + 2;
            while (i < endOff && /\s/.test(code[i])) i++;
            if (code.slice(i, i + el.tag.length) !== el.tag) return undefined;
            closeStart = i;
            closeEnd = i + el.tag.length;
        }

        let out = code;
        if (closeStart !== undefined && closeEnd !== undefined) {
            out = out.slice(0, closeStart) + newTagName + out.slice(closeEnd);
        }
        out = out.slice(0, openStart) + newTagName + out.slice(openEnd);
        return out;
    });
};

/** Reads a `:style` object body as `key -> value source`, or null when non-literal. */
const styleBodyEntries = (body: string): StylePropMap | null => {
    let parsed: ReturnType<typeof parseExpression>;
    try {
        parsed = parseExpression(body.trim());
    } catch {
        return null;
    }
    if (parsed.type !== 'ObjectExpression') return null;
    const entries: StylePropMap = {};
    for (const prop of parsed.properties) {
        if (prop.type !== 'ObjectProperty' || prop.computed) return null;
        let key: string | null = null;
        if (prop.key.type === 'Identifier') key = prop.key.name;
        else if (prop.key.type === 'StringLiteral') key = prop.key.value;
        if (!key) return null;
        if (typeof prop.value.start !== 'number' || typeof prop.value.end !== 'number') return null;
        entries[key] = body.trim().substring(prop.value.start, prop.value.end);
    }
    return entries;
};

/**
 * Classifies one Vue prop into `SnippetAttr`, matching `getElementInfo` below so
 * `matchTextStyle` can compare parsed snippets against parsed elements.
 * `boundLiteralValue` unwraps `:size="'lg'"` to string `'lg'`.
 */
const classifyVueProp = (p: AttributeNode | DirectiveNode, src: string): SnippetAttr => {
    const source = src.slice(p.loc.start.offset, p.loc.end.offset);
    const name = propDisplayName(p);
    if (p.type === NodeTypes.ATTRIBUTE) {
        const attr = p as AttributeNode;
        const content = attr.value?.content;
        return {
            name,
            kind: 'prop',
            source,
            value: content === undefined ? { kind: 'none' } : { kind: 'literal', value: content },
            literalText: content ?? null,
            styleProps:
                isStyleAttr(name) && content !== undefined
                    ? Object.fromEntries(
                          parseDeclarations(content).map(d => [cssNameToStyleKey(d.prop), d.value]),
                      )
                    : null,
        };
    }
    const d = p as DirectiveNode;
    const bound = bindArgName(d) !== null;
    const kind: SnippetAttr['kind'] = bound
        ? 'prop'
        : d.name === 'bind' && !d.arg
          ? 'spread'
          : 'directive';
    if (!d.exp || d.exp.type !== NodeTypes.SIMPLE_EXPRESSION) {
        return {
            name: kind === 'spread' ? null : name,
            kind,
            source,
            value: { kind: 'none' },
            literalText: null,
            styleProps: null,
        };
    }
    const body = d.exp.content;
    const literal = boundLiteralValue(body);
    return {
        name: kind === 'spread' ? null : name,
        kind,
        source,
        value: literal
            ? { kind: 'literal', value: literal.value as string | number | boolean }
            : { kind: 'expression', code: body },
        literalText: literal && literal.type === 'string' ? String(literal.value) : null,
        styleProps: isStyleAttr(name) ? styleBodyEntries(body) : null,
    };
};

const vueSnippetOpeningCache = new Map<string, SnippetOpening | null>();

/**
 * Parses a text-style snippet's root opening element (Vue counterpart to
 * `astUtils.parseSnippetOpening`). Keys `name` by normalized prop name.
 */
export const parseVueSnippetOpening = (snippet: string): SnippetOpening | null => {
    const cached = vueSnippetOpeningCache.get(snippet);
    if (cached !== undefined) return cached;
    const src = snippet.trim();
    let root: RootNode;
    try {
        root = parse(src);
    } catch {
        vueSnippetOpeningCache.set(snippet, null);
        return null;
    }
    let found: SnippetOpening | null = null;
    walkElements(root, (el) => {
        if (found) return;
        if (isTemplateWrapper(el)) return;
        found = {
            tagName: el.tag,
            attrs: el.props.map((p) => classifyVueProp(p, src)),
        };
    });
    vueSnippetOpeningCache.set(snippet, found);
    return found;
};

/**
 * Mirrors `astUtils.applyTextStyle`. Merges governed class tokens (`class`),
 * inline styles (`:style`), and style props into the element; declines when
 * `:class` is dynamic or when inline style is a static `style="..."` string.
 */
export const applyTextStyle = (
    code: string,
    targetId: string,
    stateId: string,
    opening: SnippetOpening,
    governance: TextStyleGovernance,
): string | null => {
    if (!targetId) return null;
    const { tagName } = opening;
    if (!/^[A-Za-z][\w.-]*$/.test(tagName)) return null;

    const snippetTokens = snippetClassTokens(opening);
    const snippetStyle = snippetStyleProps(opening);
    const snippetHasStyle = Object.keys(snippetStyle).length > 0;
    const snippetAttrs = opening.attrs.filter(
        a => a.kind !== 'spread' && !(a.name && (isClassAttr(a.name) || isStyleAttr(a.name))),
    );

    type Edit = { start: number; end: number; text: string };
    return withVisitedElement<string>(code, targetId, stateId, (el) => {
        const currentTag = el.tag;
        const nextTag = adoptsStyleTag(currentTag, governance) ? tagName : currentTag;
        const edits: Edit[] = [];
        let classSeen = false;
        let styleSeen = false;

        for (const p of el.props) {
            const name = propDisplayName(p);
            const start = p.loc.start.offset;
            const end = p.loc.end.offset;
            if (isClassAttr(name)) {
                classSeen = true;
                if (snippetTokens.length === 0) continue;
                // Dynamic `:class` / `v-bind:class` has no static token list to edit.
                if (p.type !== NodeTypes.ATTRIBUTE) return undefined;
                const attr = p as AttributeNode;
                const merged = mergeStyleClassList(
                    attr.value?.content ?? '',
                    snippetTokens,
                    governance.classTokens,
                );
                edits.push({ start, end, text: `${attr.name}="${escapeAttrValue(merged)}"` });
                continue;
            }
            if (isStyleAttr(name)) {
                styleSeen = true;
                if (!snippetHasStyle) continue;
                if (p.type !== NodeTypes.DIRECTIVE) return undefined;
                const d = p as DirectiveNode;
                if (!d.exp || d.exp.type !== NodeTypes.SIMPLE_EXPRESSION) return undefined;
                const existing = styleBodyEntries(d.exp.content);
                if (!existing) return undefined;
                const merged = mergeStyleProps(existing, snippetStyle, governance.styleProps);
                const body = merged
                    .map(([k, v]) => `${formatStyleBodyKey(k)}: ${v}`)
                    .join(', ');
                edits.push({ start, end, text: `:style="${escapeAttrValue(`{ ${body} }`)}"` });
                continue;
            }
            // Strip only governed style props; leave `@click`, `v-if`, `data-pid`, etc. intact.
            if (governance.propNames.has(name)) {
                let ws = start;
                while (ws > 0 && /\s/.test(code[ws - 1])) ws--;
                edits.push({ start: ws, end, text: '' });
            }
        }

        // Insert new attributes just before `>` / `/>` because Vue attribute merging
        // is last-wins (must sit after any existing `v-bind="attrs"`).
        const inserted = [
            ...(classSeen || snippetTokens.length === 0
                ? []
                : [`class="${escapeAttrValue(snippetTokens.join(' '))}"`]),
            ...(styleSeen || !snippetHasStyle
                ? []
                : [
                      `:style="${escapeAttrValue(
                          `{ ${Object.entries(snippetStyle)
                              .map(([k, v]) => `${formatStyleBodyKey(k)}: ${v}`)
                              .join(', ')} }`,
                      )}"`,
                  ]),
            ...snippetAttrs.map(a => a.source),
        ];
        if (nextTag !== currentTag) {
            const tagStart = el.loc.start.offset + 1;
            edits.push({
                start: tagStart,
                end: tagStart + currentTag.length,
                text: nextTag,
            });
        }
        if (inserted.length > 0) {
            const tagEnd = openingTagEnd(code, el);
            let insertPos = tagEnd - 1;
            if (el.isSelfClosing && code[insertPos - 1] === '/') insertPos--;
            const lead = /\s/.test(code[insertPos - 1]) ? '' : ' ';
            const trail = el.isSelfClosing ? ' ' : '';
            edits.push({
                start: insertPos,
                end: insertPos,
                text: lead + inserted.join(' ') + trail,
            });
        }

        if (!el.isSelfClosing && nextTag !== currentTag) {
            const endOff = el.loc.end.offset;
            const ltSlash = code.lastIndexOf('</', endOff);
            if (ltSlash === -1) return undefined;
            let i = ltSlash + 2;
            while (i < endOff && /\s/.test(code[i])) i++;
            if (code.slice(i, i + currentTag.length) !== currentTag) return undefined;
            edits.push({ start: i, end: i + currentTag.length, text: nextTag });
        }

        let out = code;
        for (const e of edits.slice().sort((a, b) => b.start - a.start)) {
            out = out.slice(0, e.start) + e.text + out.slice(e.end);
        }
        return out;
    });
};

/**
 * Mirrors `astUtils.removeElement`. Splices out the element plus leading
 * same-line whitespace and one trailing newline.
 */
export const removeElement = (
    code: string,
    targetId: string,
    stateId: string,
): string | null => {
    if (!targetId) return null;
    let bounds: { start: number; end: number } | null = null;
    withVisitedElement<true>(code, targetId, stateId, (el) => {
        bounds = { start: el.loc.start.offset, end: el.loc.end.offset };
        return true;
    });
    if (!bounds) return null;
    const b = bounds as { start: number; end: number };
    let start = b.start;
    while (start > 0 && (code[start - 1] === ' ' || code[start - 1] === '\t')) start--;
    let end = b.end;
    if (code[end] === '\n') end++;
    return code.substring(0, start) + code.substring(end);
};

/**
 * Mirrors `astUtils.removeElements`. Removes ids in descending document order
 * so remaining indices stay valid.
 */
export const removeElements = (
    code: string,
    sourceIds: string[],
    stateId: string,
): string | null => {
    const docOrderIdx = (id: string): number => {
        const m = /-el-(\d+)$/.exec(id);
        return m ? Number(m[1]) : -1;
    };
    const ordered = [...sourceIds].sort((a, b) => docOrderIdx(b) - docOrderIdx(a));
    let working = code;
    for (const id of ordered) {
        const next = removeElement(working, id, stateId);
        if (next == null) return null;
        working = next;
    }
    return working;
};

const wrapDocOrderIdx = (id: string): number => {
    const m = /-el-(\d+)$/.exec(id);
    return m ? Number(m[1]) : -1;
};

/**
 * Mirrors `astUtils.wrapSiblingsInContainer`. Moves selected sibling nodes into
 * `wrapperOpen`/`wrapperClose` (preserving pids) and assigns the wrapper a fresh pid.
 */
export const wrapSiblingsInContainer = (
    code: string,
    selectedElementIds: string[],
    stateId: string,
    wrapperOpen: string,
    wrapperClose: string,
): { code: string; wrapperElementId: string } | null => {
    if (selectedElementIds.length === 0) return null;

    const unique = Array.from(new Set(selectedElementIds));
    const topmost = filterToTopmost(code, unique, stateId);
    if (topmost.length === 0) return null;

    const tree = getElementTree(code, stateId);
    const ROOT = '__root__';
    const parentOf = (id: string): string => {
        const chain = getAncestorChain(tree, id);
        return chain.length >= 2 ? chain[chain.length - 2] : ROOT;
    };
    if (new Set(topmost.map(parentOf)).size !== 1) return null;

    const ordered = [...topmost].sort((a, b) => wrapDocOrderIdx(a) - wrapDocOrderIdx(b));

    const innerSources: string[] = [];
    for (const id of ordered) {
        const src = getElementSource(code, id, stateId);
        if (src == null) return null;
        innerSources.push(src);
    }

    const WRAP_MARKER = 'data-wrapgroup';
    const SRC_PREFIX = 'data-wrapsrc-';
    const markedOpen = injectMarkerIntoOpenTag(wrapperOpen, WRAP_MARKER);
    if (!markedOpen) return null;
    const wrapperSnippet = `${markedOpen}\n${innerSources.join('\n')}\n${wrapperClose}`;

    let working = code;
    for (let i = 0; i < ordered.length; i++) {
        const next = addMarkerToElement(working, ordered[i], stateId, `${SRC_PREFIX}${i}`);
        if (next) working = next;
    }

    const firstCurrent = findMarkedElementId(working, stateId, `${SRC_PREFIX}0`);
    if (!firstCurrent) return null;
    const inserted = insertSnippetAtPosition(working, firstCurrent, 'before', wrapperSnippet, stateId, { preservePids: true });
    if (!inserted) return null;
    working = inserted;

    const liveIds: string[] = [];
    for (let i = 0; i < ordered.length; i++) {
        const id = findMarkedElementId(working, stateId, `${SRC_PREFIX}${i}`);
        if (id) liveIds.push(id);
    }
    const removed = removeElements(working, liveIds, stateId);
    if (!removed) return null;
    working = removed;

    const wrapperElementId = findMarkedElementId(working, stateId, WRAP_MARKER);
    working = removeMarker(working, WRAP_MARKER);
    if (!wrapperElementId) return null;

    return { code: working, wrapperElementId };
};

/**
 * Mirrors `astUtils.unwrapContainer`. Lifts direct children into the container's
 * parent at its position, then removes the empty container.
 */
export const unwrapContainer = (
    code: string,
    containerElementId: string,
    stateId: string,
): { code: string; childElementIds: string[] } | null => {
    const tree = getElementTree(code, stateId);
    const findNode = (nodes: ElementTreeItem[], id: string): ElementTreeItem | null => {
        for (const n of nodes) {
            if (n.id === id) return n;
            const found = findNode(n.children, id);
            if (found) return found;
        }
        return null;
    };
    const container = findNode(tree, containerElementId);
    if (!container || container.children.length === 0) return null;
    const childIds = container.children.map(c => c.id);

    const CHILD_PREFIX = 'data-unwrap-';
    const CON_MARKER = 'data-unwrapcon';

    const cleanup = (c: string): string => {
        let out = removeMarker(c, CON_MARKER);
        for (let i = 0; i < childIds.length; i++) out = removeMarker(out, `${CHILD_PREFIX}${i}`);
        return out;
    };

    let working = code;
    for (let i = 0; i < childIds.length; i++) {
        const next = addMarkerToElement(working, childIds[i], stateId, `${CHILD_PREFIX}${i}`);
        if (next) working = next;
    }
    const conMarked = addMarkerToElement(working, containerElementId, stateId, CON_MARKER);
    if (!conMarked) return null;
    working = conMarked;

    for (let i = 0; i < childIds.length; i++) {
        const conCurrent = findMarkedElementId(working, stateId, CON_MARKER);
        const childCurrent = findMarkedElementId(working, stateId, `${CHILD_PREFIX}${i}`);
        if (!conCurrent || !childCurrent) continue;
        const moved = moveElement(working, childCurrent, conCurrent, 'before', stateId);
        if (moved) working = moved;
    }

    const conFinal = findMarkedElementId(working, stateId, CON_MARKER);
    if (conFinal) {
        const removed = removeElement(working, conFinal, stateId);
        if (removed) working = removed;
    }

    const childElementIds: string[] = [];
    for (let i = 0; i < childIds.length; i++) {
        const id = findMarkedElementId(working, stateId, `${CHILD_PREFIX}${i}`);
        if (id) childElementIds.push(id);
    }
    working = cleanup(working);
    if (childElementIds.length === 0) return null;

    return { code: working, childElementIds };
};

function hasInlineClose(code: string, el: ElementNode): boolean {
    if (el.isSelfClosing) return false;
    const closingStart = el.loc.end.offset - (`</${el.tag}>`.length);
    let probe = closingStart - 1;
    while (probe > el.loc.start.offset && code[probe] !== '\n') {
        if (code[probe] !== ' ' && code[probe] !== '\t') return true;
        probe--;
    }
    return false;
}

/**
 * Mirrors `astUtils.insertChildElement`. Inserts `snippet` as the last child of
 * `targetId` (expanding self-closing tags), regenerating pids and stripping `data-transition`.
 */
export const insertChildElement = (
    code: string,
    targetId: string,
    stateId: string,
    snippet: string,
): string | null => {
    snippet = regeneratePidsInCode(snippet);
    snippet = removeMarker(snippet, 'data-transition');

    let updated: string | null = null;
    withVisitedElement<true>(code, targetId, stateId, (el) => {
        const targetIndent = getLineIndent(code, el.loc.start.offset);
        const childIndent = targetIndent + '  ';
        if (el.isSelfClosing) {
            const openText = code.substring(el.loc.start.offset, el.loc.end.offset);
            const tag = openText.replace(/\s*\/\s*>$/, '>');
            const replacement = `${tag}\n${childIndent}${snippet}\n${targetIndent}</${el.tag}>`;
            updated = code.substring(0, el.loc.start.offset) + replacement + code.substring(el.loc.end.offset);
            return true;
        }
        const closingStart = el.loc.end.offset - (`</${el.tag}>`.length);
        if (hasInlineClose(code, el)) {
            updated = code.substring(0, closingStart)
                + `\n${childIndent}${snippet}\n${targetIndent}`
                + code.substring(closingStart);
            return true;
        }
        const closingLineIndent = getLineIndent(code, closingStart);
        const lineStart = closingStart - closingLineIndent.length;
        updated = code.substring(0, lineStart) + `${childIndent}${snippet}\n` + code.substring(lineStart);
        return true;
    });
    if (!updated) return null;
    return ensurePersistentIds(updated);
};

/**
 * Mirrors `astUtils.insertSnippetAtPosition`. Inserts `snippet` `before`, `after`,
 * or `inside` `targetId`. Set `preservePids: true` for cross-frame moves.
 */
export const insertSnippetAtPosition = (
    code: string,
    targetId: string,
    position: 'before' | 'after' | 'inside',
    snippet: string,
    stateId: string,
    options?: { preservePids?: boolean },
): string | null => {
    if (!options?.preservePids) snippet = regeneratePidsInCode(snippet);
    snippet = removeMarker(snippet, 'data-transition');

    let updated: string | null = null;
    withVisitedElement<true>(code, targetId, stateId, (el) => {
        const targetIndent = getLineIndent(code, el.loc.start.offset);
        const childIndent = targetIndent + '  ';

        if (position === 'before') {
            updated = code.substring(0, el.loc.start.offset)
                + `${snippet}\n${targetIndent}`
                + code.substring(el.loc.start.offset);
            return true;
        }
        if (position === 'after') {
            updated = code.substring(0, el.loc.end.offset)
                + `\n${targetIndent}${snippet}`
                + code.substring(el.loc.end.offset);
            return true;
        }
        if (el.isSelfClosing) {
            const openText = code.substring(el.loc.start.offset, el.loc.end.offset);
            const tag = openText.replace(/\s*\/\s*>$/, '>');
            const replacement = `${tag}\n${childIndent}${snippet}\n${targetIndent}</${el.tag}>`;
            updated = code.substring(0, el.loc.start.offset) + replacement + code.substring(el.loc.end.offset);
            return true;
        }
        const closingStart = el.loc.end.offset - (`</${el.tag}>`.length);
        if (hasInlineClose(code, el)) {
            updated = code.substring(0, closingStart)
                + `\n${childIndent}${snippet}\n${targetIndent}`
                + code.substring(closingStart);
            return true;
        }
        const closingLineIndent = getLineIndent(code, closingStart);
        const lineStart = closingStart - closingLineIndent.length;
        updated = code.substring(0, lineStart) + `${childIndent}${snippet}\n` + code.substring(lineStart);
        return true;
    });
    if (!updated) return null;
    return ensurePersistentIds(updated);
};

/**
 * Mirrors `astUtils.prepareFreshFrameCode`. Re-mints pids (unless `preservePids`),
 * strips `data-transition`, and backfills any missing pids.
 */
export const prepareFreshFrameCode = (
    snippet: string,
    options?: { preservePids?: boolean },
): string => {
    let out = snippet;
    if (!options?.preservePids) out = regeneratePidsInCode(out);
    out = removeMarker(out, 'data-transition');
    return ensurePersistentIds(out);
};

/**
 * Mirrors `astUtils.insertSnippetsAtPosition`. Tracks target by pid across
 * iterations (iterating in reverse for `after` to preserve input order).
 */
export const insertSnippetsAtPosition = (
    code: string,
    targetId: string,
    position: 'before' | 'after' | 'inside',
    snippets: string[],
    stateId: string,
    options?: { preservePids?: boolean },
): string | null => {
    if (snippets.length === 0) return code;
    const targetPid = getPidForElementId(code, targetId, stateId);
    if (!targetPid) return null;
    const ordered = position === 'after' ? [...snippets].reverse() : snippets;
    let working = code;
    for (const snippet of ordered) {
        const currentTargetId = getElementIdForPid(working, targetPid, stateId);
        if (!currentTargetId) return null;
        const next = insertSnippetAtPosition(working, currentTargetId, position, snippet, stateId, options);
        if (next == null) return null;
        working = next;
    }
    return working;
};

/**
 * Mirrors `astUtils.filterToTopmost`. Drops ids whose ancestor is also in `sourceIds`.
 */
export const filterToTopmost = (
    code: string,
    sourceIds: string[],
    stateId: string,
): string[] => {
    if (sourceIds.length === 0) return [];
    const tree = getElementTree(code, stateId);
    const set = new Set(sourceIds);
    return sourceIds.filter(id => {
        const chain = getAncestorChain(tree, id);
        const strict = chain.slice(0, -1);
        return !strict.some(anc => set.has(anc));
    });
};

export interface TextChildInfo {
    text: string;
    start: number;
    end: number;
}

/**
 * Mirrors `astUtils.getElementText`. Returns text and source range when all
 * children are `TextNode`s; returns null otherwise.
 */
export const getElementText = (
    code: string,
    targetId: string,
    stateId: string,
): TextChildInfo | null => {
    if (!targetId) return null;
    return withVisitedElement<TextChildInfo>(code, targetId, stateId, (el) => {
        if (el.isSelfClosing) return undefined;
        if (el.children.length === 0) return undefined;
        const allText = el.children.every(c => c.type === NodeTypes.TEXT);
        if (!allText) return undefined;
        const first = el.children[0];
        const last = el.children[el.children.length - 1];
        const text = el.children.map(c => (c as { content: string }).content).join('');
        return { text, start: first.loc.start.offset, end: last.loc.end.offset };
    });
};

/**
 * Mirrors `astUtils.updateElementText`. Replaces the text-children span with
 * `newText`; returns null if `newText` contains `<`, `{`, or `}`.
 */
export const updateElementText = (
    code: string,
    targetId: string,
    stateId: string,
    newText: string,
): string | null => {
    if (/[<{}]/.test(newText)) return null;
    const info = getElementText(code, targetId, stateId);
    if (!info) return null;
    return code.substring(0, info.start) + newText + code.substring(info.end);
};

export type TextOccurrenceKind = 'jsxText' | 'attrString' | 'objectPropString';

export interface TextOccurrence {
    text: string;
    start: number;
    end: number;
    kind: TextOccurrenceKind;
    sourceOrder: number;
}

function walkBabelStringLiterals(
    node: unknown,
    visit: (n: { start: number; end: number; value: string; extra?: { raw?: string } }) => void,
): void {
    if (!node || typeof node !== 'object') return;
    const n = node as { type?: string } & Record<string, unknown>;
    if (n.type === 'StringLiteral') {
        visit(n as never);
        return;
    }
    for (const key of Object.keys(n)) {
        if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
        const v = n[key];
        if (Array.isArray(v)) for (const item of v) walkBabelStringLiterals(item, visit);
        else if (v && typeof v === 'object') walkBabelStringLiterals(v, visit);
    }
}

/**
 * Mirrors `astUtils.findTextOccurrencesInSubtree`. Returns user-editable text
 * occurrences (`jsxText`, `attrString`, `objectPropString`) in source order.
 */
export const findTextOccurrencesInSubtree = (
    code: string,
    rootElementId: string,
    stateId: string,
): TextOccurrence[] => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return [];
    }

    let elementIndex = 0;
    let rootEl: ElementNode | null = null;
    walkElements(root, (el) => {
        if (rootEl) return;
        if (isTemplateWrapper(el)) return;
        const id = `${stateId}-el-${elementIndex++}`;
        if (id === rootElementId) rootEl = el;
    });
    if (!rootEl) return [];
    const rootStart = (rootEl as ElementNode).loc.start.offset;
    const rootEnd = (rootEl as ElementNode).loc.end.offset;

    const occurrences: Array<Omit<TextOccurrence, 'sourceOrder'>> = [];

    const visitTemplateChild = (node: TemplateChildNode): void => {
        if (node.type === NodeTypes.TEXT) {
            // Expose decoded text for DOM matching, but anchor start/end in raw
            // source so HTML entities (`&amp;`) aren't truncated mid-entity.
            const decoded = node.content ?? '';
            const trimmed = decoded.replace(/^[ \t]*\n\s*/, '').replace(/\s*\n[ \t]*$/, '');
            if (trimmed.length === 0) return;
            if (!/\S/.test(trimmed)) return;
            const rawSource = node.loc.source ?? code.slice(node.loc.start.offset, node.loc.end.offset);
            const rawTrimmed = rawSource.replace(/^[ \t]*\n\s*/, '').replace(/\s*\n[ \t]*$/, '');
            const offset = rawSource.indexOf(rawTrimmed);
            if (offset < 0) return;
            const start = node.loc.start.offset + offset;
            const end = start + rawTrimmed.length;
            occurrences.push({ text: trimmed, start, end, kind: 'jsxText' });
            return;
        }
        if (node.type === NodeTypes.ELEMENT) {
            for (const prop of node.props) visitProp(prop);
            for (const c of node.children) visitTemplateChild(c);
            return;
        }
        if (node.type === NodeTypes.IF) {
            for (const branch of node.branches) {
                for (const c of branch.children) visitTemplateChild(c);
            }
            return;
        }
        if (node.type === NodeTypes.FOR) {
            for (const c of node.children) visitTemplateChild(c);
            return;
        }
    };

    const visitProp = (prop: AttributeNode | DirectiveNode): void => {
        if (prop.type === NodeTypes.ATTRIBUTE) {
            if (prop.name === 'data-element-id' || prop.name === 'data-pid') return;
            const v = prop.value;
            if (!v) return;
            // `value.loc` is quote-inclusive; strip quotes so the span covers content only.
            const valStart = v.loc.start.offset;
            const valEnd = v.loc.end.offset;
            const firstChar = code[valStart];
            const isQuoted = firstChar === '"' || firstChar === "'";
            const start = isQuoted ? valStart + 1 : valStart;
            const end = isQuoted ? valEnd - 1 : valEnd;
            if (end <= start) return;
            occurrences.push({ text: v.content, start, end, kind: 'attrString' });
            return;
        }
        if (!prop.exp || prop.exp.type !== NodeTypes.SIMPLE_EXPRESSION) return;
        const body = prop.exp.content;
        const bodyStart = prop.exp.loc.start.offset;
        let parsed: ReturnType<typeof parseExpression>;
        try {
            parsed = parseExpression(body);
        } catch {
            return;
        }
        walkBabelStringLiterals(parsed, (sl) => {
            const rawQuote = sl.extra?.raw?.[0];
            if (rawQuote !== '"' && rawQuote !== "'") return;
            const start = bodyStart + sl.start + 1;
            const end = bodyStart + sl.end - 1;
            occurrences.push({ text: sl.value, start, end, kind: 'objectPropString' });
        });
    };

    visitTemplateChild(rootEl as ElementNode);
    const inSubtree = occurrences.filter(o => o.start >= rootStart && o.end <= rootEnd);
    inSubtree.sort((a, b) => a.start - b.start);
    return inSubtree.map((o, i) => ({ ...o, sourceOrder: i }));
};

/**
 * Mirrors `astUtils.updateTextOccurrence`. Replaces one occurrence by source
 * range, rejecting tag/interpolation delimiters in `jsxText` and newlines in strings.
 */
export const updateTextOccurrence = (
    code: string,
    start: number,
    end: number,
    newText: string,
    kind: TextOccurrenceKind,
): string | null => {
    let replacement: string;
    if (kind === 'jsxText') {
        if (/[<>{}]/.test(newText)) return null;
        replacement = newText;
    } else {
        if (/[\n\r]/.test(newText)) return null;
        replacement = newText.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }
    return code.slice(0, start) + replacement + code.slice(end);
};

function applyEdits(code: string, edits: Edit[]): string {
    if (edits.length === 0) return code;
    edits.sort((a, b) => b.start - a.start);
    let out = code;
    for (const e of edits) {
        out = out.substring(0, e.start) + e.text + out.substring(e.end);
    }
    return out;
}

export interface ExtractedProps {
    [key: string]: {
        value: unknown;
        type: 'string' | 'number' | 'boolean' | 'expression';
        start: number;
        end: number;
        /** True when written as `v-bind` (`:size="'lg'"`) rather than a static attribute. */
        bound?: boolean;
    };
}

export interface ElementInfo {
    name: string;
    props: ExtractedProps;
    start: number;
    end: number;
}

// Forward-scan for the opening tag's `>` after the last prop (`@vue/compiler-dom`'s
// bare `parse()` doesn't expose `innerLoc` reliably).
function openingTagEnd(code: string, el: ElementNode): number {
    if (el.isSelfClosing) return el.loc.end.offset;
    let scanFrom = el.loc.start.offset + 1 + el.tag.length;
    for (const p of el.props) {
        if (p.loc.end.offset > scanFrom) scanFrom = p.loc.end.offset;
    }
    const idx = code.indexOf('>', scanFrom);
    return idx === -1 ? el.loc.end.offset : idx + 1;
}

const kebabToCamel = (s: string): string =>
    s.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());

/** Returns the static `v-bind` argument name (`:size` -> `"size"`), or null. */
function bindArgName(p: AttributeNode | DirectiveNode | { type: number; name: string }): string | null {
    if (p.type !== NodeTypes.DIRECTIVE) return null;
    const d = p as DirectiveNode;
    if (d.name !== 'bind') return null;
    if (!d.arg || d.arg.type !== NodeTypes.SIMPLE_EXPRESSION) return null;
    if (!d.arg.isStatic) return null;
    return d.arg.content;
}

/**
 * Unwraps a `v-bind` body that is a bare JS literal (string, number, boolean),
 * or returns null for non-literal expressions.
 */
function boundLiteralValue(
    body: string,
): { value: unknown; type: 'string' | 'number' | 'boolean' } | null {
    const trimmed = body.trim();
    if (trimmed === '') return null;
    let parsed: ReturnType<typeof parseExpression>;
    try {
        parsed = parseExpression(trimmed);
    } catch {
        return null;
    }
    if (parsed.type === 'StringLiteral') return { value: parsed.value, type: 'string' };
    if (parsed.type === 'NumericLiteral') return { value: parsed.value, type: 'number' };
    if (parsed.type === 'BooleanLiteral') return { value: parsed.value, type: 'boolean' };
    // `-1` parses as a UnaryExpression rather than a NumericLiteral.
    if (
        parsed.type === 'UnaryExpression' &&
        (parsed.operator === '-' || parsed.operator === '+') &&
        parsed.argument.type === 'NumericLiteral'
    ) {
        const n = parsed.argument.value;
        return { value: parsed.operator === '-' ? -n : n, type: 'number' };
    }
    return null;
}

// Keys static `v-bind` arguments by camelCase name; keeps raw names for other directives and attributes.
function propDisplayName(p: AttributeNode | { type: number; name: string; rawName?: string }): string {
    const arg = bindArgName(p);
    if (arg !== null) return kebabToCamel(arg);
    if (p.type === NodeTypes.ATTRIBUTE) return (p as AttributeNode).name;
    return ((p as { rawName?: string; name: string }).rawName) || `v-${p.name}`;
}

function withVisitedElement<T>(
    code: string,
    targetId: string,
    stateId: string,
    visit: (el: ElementNode) => T | undefined,
): T | null {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return null;
    }
    let elementIndex = 0;
    let result: T | undefined;
    walkElements(root, (el) => {
        if (result !== undefined) return;
        if (isTemplateWrapper(el)) return;
        const currentId = `${stateId}-el-${elementIndex++}`;
        if (currentId === targetId) {
            result = visit(el);
        }
    });
    return result === undefined ? null : result;
}

/**
 * Mirrors `astUtils.getElementInfo`. Returns the element's tag name and prop map.
 */
export const getElementInfo = (
    code: string,
    targetId: string,
    stateId: string,
): ElementInfo | null => {
    if (!targetId) return null;
    return withVisitedElement<ElementInfo>(code, targetId, stateId, (el) => {
        const props: ExtractedProps = {};
        for (const p of el.props) {
            const displayName = propDisplayName(p);
            // If both static (`class`) and bound (`:class`) exist, keep the bound
            // entry so write paths refuse to overwrite runtime-merged bindings.
            if (props[displayName]?.bound && bindArgName(p) === null) continue;
            if (p.type === NodeTypes.ATTRIBUTE) {
                if (p.value) {
                    props[displayName] = {
                        value: p.value.content,
                        type: 'string',
                        start: p.value.loc.start.offset,
                        end: p.value.loc.end.offset,
                    };
                } else {
                    props[displayName] = {
                        value: true,
                        type: 'boolean',
                        start: p.loc.start.offset,
                        end: p.loc.end.offset,
                    };
                }
            } else if (p.type === NodeTypes.DIRECTIVE) {
                const bound = bindArgName(p) !== null;
                if (p.exp && p.exp.type === NodeTypes.SIMPLE_EXPRESSION) {
                    // Unwrap literal bindings (`:size="'lg'"` -> string `'lg'`); offsets
                    // still cover the full expression body so writes replace it cleanly.
                    const literal = boundLiteralValue(p.exp.content);
                    props[displayName] = {
                        value: literal ? literal.value : p.exp.content,
                        type: literal ? literal.type : 'expression',
                        start: p.exp.loc.start.offset,
                        end: p.exp.loc.end.offset,
                        bound,
                    };
                } else {
                    props[displayName] = {
                        value: true,
                        type: 'boolean',
                        start: p.loc.start.offset,
                        end: p.loc.end.offset,
                        bound,
                    };
                }
            }
        }
        return {
            name: el.tag,
            props,
            start: el.loc.start.offset,
            end: openingTagEnd(code, el),
        };
    });
};

function escapeAttrValue(s: string): string {
    return String(s).replace(/"/g, '&quot;');
}

function formatQuotedLiteral(
    newValue: unknown,
    valueType: 'string' | 'number' | 'boolean' | 'expression',
): string {
    if (valueType === 'boolean') return `"${newValue ? 'true' : 'false'}"`;
    return `"${escapeAttrValue(String(newValue))}"`;
}

// Formats an unquoted JS expression body for a directive (`exp.loc` excludes the
// surrounding attribute double quotes). Strings are single-quoted JS literals so
// they aren't evaluated as identifiers.
function formatExpressionBody(
    newValue: unknown,
    valueType: 'string' | 'number' | 'boolean' | 'expression',
): string {
    if (valueType === 'boolean') return newValue ? 'true' : 'false';
    if (valueType === 'string') {
        const escaped = String(newValue).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        return escapeAttrValue(`'${escaped}'`);
    }
    return escapeAttrValue(String(newValue));
}

type FoundProp = AttributeNode | { type: number; name: string; rawName?: string; loc: { start: { offset: number }; end: { offset: number } }; value?: { loc: { start: { offset: number }; end: { offset: number } } }; exp?: { loc: { start: { offset: number }; end: { offset: number } } } };

// Bound match wins over static match, matching `getElementInfo`.
function findPropByName(el: ElementNode, propName: string): FoundProp | null {
    let staticMatch: FoundProp | null = null;
    for (const p of el.props) {
        if (propDisplayName(p) !== propName) continue;
        if (bindArgName(p) !== null) return p;
        if (!staticMatch) staticMatch = p;
    }
    return staticMatch;
}

/**
 * Mirrors `astUtils.updateElementProp`. Splices the prop update in place without
 * re-emitting the AST. `propName === 'children'` rewrites the inner text (expanding
 * self-closing elements). Returns null if nothing changed.
 */
export const updateElementProp = (
    code: string,
    targetId: string,
    stateId: string,
    propName: string,
    newValue: unknown,
    valueType: 'string' | 'number' | 'boolean' | 'expression',
): string | null => {
    let updated: string | null = null;
    withVisitedElement<true>(code, targetId, stateId, (el) => {
        if (propName === 'children') {
            const openEnd = openingTagEnd(code, el);
            const elEnd = el.loc.end.offset;
            const newChildren = String(newValue);
            if (el.isSelfClosing) {
                const openingText = code.substring(el.loc.start.offset, elEnd);
                const rebuiltOpen = openingText.replace(/\s*\/\s*>$/, '>');
                updated = code.substring(0, el.loc.start.offset)
                    + rebuiltOpen
                    + newChildren
                    + `</${el.tag}>`
                    + code.substring(elEnd);
            } else {
                const closingTagStart = elEnd - (`</${el.tag}>`.length);
                updated = code.substring(0, openEnd)
                    + newChildren
                    + code.substring(closingTagStart);
            }
            return true;
        }

        const found = findPropByName(el, propName);
        if (found) {
            if (newValue === null) {
                let propStart = found.loc.start.offset;
                const propEnd = found.loc.end.offset;
                if (propStart > 0 && /\s/.test(code[propStart - 1])) propStart--;
                updated = code.substring(0, propStart) + code.substring(propEnd);
                return true;
            }

            if (valueType === 'boolean' && (newValue === false || newValue === 'false')) {
                // Drop boolean-false attributes (HTML/Vue absent-means-false).
                let propStart = found.loc.start.offset;
                const propEnd = found.loc.end.offset;
                if (propStart > 0 && /\s/.test(code[propStart - 1])) propStart--;
                updated = code.substring(0, propStart) + code.substring(propEnd);
                return true;
            }

            if (found.type === NodeTypes.ATTRIBUTE && found.value) {
                // Promote static attribute to `:prop` when writing non-string values
                // so Vue receives the typed JS value instead of a string.
                if (valueType !== 'string') {
                    const boundName = `:${(found as AttributeNode).name}`;
                    const body = formatExpressionBody(newValue, valueType);
                    updated = code.substring(0, found.loc.start.offset)
                        + `${boundName}="${body}"`
                        + code.substring(found.loc.end.offset);
                    return true;
                }
                const newLiteral = formatQuotedLiteral(newValue, valueType);
                updated = code.substring(0, found.value.loc.start.offset)
                    + newLiteral
                    + code.substring(found.value.loc.end.offset);
                return true;
            }
            if (found.type === NodeTypes.DIRECTIVE && found.exp) {
                const newBody = formatExpressionBody(newValue, valueType);
                updated = code.substring(0, found.exp.loc.start.offset)
                    + newBody
                    + code.substring(found.exp.loc.end.offset);
                return true;
            }
            const newLiteral = formatQuotedLiteral(newValue, valueType);
            updated = code.substring(0, found.loc.end.offset)
                + `=${newLiteral}`
                + code.substring(found.loc.end.offset);
            return true;
        }

        if (newValue === null) return true;
        if (valueType === 'boolean' && (newValue === false || newValue === 'false')) return true;
        const insertAt = openingTagEnd(code, el);
        let insertPos = insertAt - 1;
        if (el.isSelfClosing && code[insertPos - 1] === '/') insertPos--;
        const before = code[insertPos - 1];
        const leadingWs = before === ' ' || before === '\t' || before === '\n';
        const lead = leadingWs ? '' : ' ';
        const trail = el.isSelfClosing ? ' ' : '';
        // Non-string values insert as `:prop` bindings so Vue receives typed JS values.
        const [attrName, newLiteral] = valueType === 'string'
            ? [propName, formatQuotedLiteral(newValue, valueType)]
            : [`:${propName}`, `"${formatExpressionBody(newValue, valueType)}"`];
        updated = code.substring(0, insertPos)
            + `${lead}${attrName}=${newLiteral}${trail}`
            + code.substring(insertPos);
        return true;
    });
    return updated;
};

function findStyleDirective(el: ElementNode): DirectiveNode | null {
    for (const p of el.props) {
        if (p.type !== NodeTypes.DIRECTIVE) continue;
        if (p.name !== 'bind') continue;
        if (p.arg && p.arg.type === NodeTypes.SIMPLE_EXPRESSION && p.arg.content === 'style') {
            return p;
        }
    }
    return null;
}

function findStaticStyleAttr(el: ElementNode): AttributeNode | null {
    for (const p of el.props) {
        if (p.type === NodeTypes.ATTRIBUTE && p.name === 'style') return p;
    }
    return null;
}

/**
 * Mirrors `astUtils.getStyleObjectEntries`: returns inline styles as
 * `{styleKey: rawValueSource}` from `:style="{ ... }"` or static `style="..."`.
 * Returns `null` when non-literal or when both forms coexist; `{}` when absent.
 */
export const getStyleObjectEntries = (
    code: string,
    targetId: string,
    stateId: string,
): Record<string, string> | null => {
    if (!targetId) return null;
    const result = withVisitedElement<Record<string, string> | 'unparseable'>(code, targetId, stateId, (el) => {
        const directive = findStyleDirective(el);
        if (directive) {
            // Both forms present: Vue merges them at runtime, so treat as unreadable.
            if (findStaticStyleAttr(el)) return 'unparseable';
            if (!directive.exp || directive.exp.type !== NodeTypes.SIMPLE_EXPRESSION) {
                return 'unparseable';
            }
            const body = directive.exp.content;
            const bodyStartInFull = directive.exp.loc.start.offset;
            let parsed: ReturnType<typeof parseExpression>;
            try {
                parsed = parseExpression(body);
            } catch {
                return 'unparseable';
            }
            if (parsed.type !== 'ObjectExpression') return 'unparseable';
            const entries: Record<string, string> = {};
            for (const prop of parsed.properties) {
                if (prop.type !== 'ObjectProperty' || prop.computed) return 'unparseable';
                let keyName: string | null = null;
                if (prop.key.type === 'Identifier') keyName = prop.key.name;
                else if (prop.key.type === 'StringLiteral') keyName = prop.key.value;
                if (!keyName) return 'unparseable';
                if (typeof prop.value.start !== 'number' || typeof prop.value.end !== 'number') {
                    return 'unparseable';
                }
                entries[keyName] = code.substring(
                    bodyStartInFull + prop.value.start,
                    bodyStartInFull + prop.value.end,
                );
            }
            return entries;
        }
        const staticAttr = findStaticStyleAttr(el);
        if (staticAttr) {
            if (!staticAttr.value) return {};
            const entries: Record<string, string> = {};
            for (const d of parseDeclarations(staticAttr.value.content)) {
                entries[cssNameToStyleKey(d.prop)] = d.value;
            }
            return entries;
        }
        return {};
    });
    if (result === 'unparseable') return null;
    return result;
};

function formatStyleBodyValue(rawValue: string): string {
    const trimmed = rawValue.trim();
    if (trimmed === '') return "''";
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    const isQuoted =
        (first === '"' && last === '"') ||
        (first === "'" && last === "'") ||
        (first === '`' && last === '`');
    if (isQuoted) return trimmed;
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
    return `'${trimmed.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function formatStyleBodyKey(key: string): string {
    if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key)) return key;
    return `'${key.replace(/'/g, "\\'")}'`;
}

/**
 * Mirrors `astUtils.updateStyleObjectProperty`. Adds, updates, or removes one
 * key in `:style="{ ... }"` or static `style="..."` (creating `:style` when
 * neither exists). Returns null when `:style` is non-literal or both forms exist.
 * Removing the last key leaves `:style="{}"` / `style=""`.
 */
export const updateStyleObjectProperty = (
    code: string,
    targetId: string,
    stateId: string,
    styleKey: string,
    newValue: string | null,
): string | null => {
    let updated: string | null = null;
    withVisitedElement<true>(code, targetId, stateId, (el) => {
        const directive = findStyleDirective(el);
        const staticAttr = findStaticStyleAttr(el);

        if (directive && staticAttr) return true;

        if (staticAttr) {
            if (!staticAttr.value) return true;
            const current = staticAttr.value.content;
            const next = upsertDeclaration(current, styleKeyToCssName(styleKey), newValue);
            if (next === current) return true;
            // Preserve the original quote character (`style='...'` or `style="..."`).
            const litStart = staticAttr.value.loc.start.offset;
            const litEnd = staticAttr.value.loc.end.offset;
            const quote = code[litStart] === "'" || code[litStart] === '"' ? code[litStart] : '"';
            const body = quote === '"' ? escapeAttrValue(next) : next.replace(/'/g, '&#39;');
            updated = code.substring(0, litStart) + quote + body + quote + code.substring(litEnd);
            return true;
        }

        if (!directive) {
            if (newValue === null) return true;
            const literal = `{ ${formatStyleBodyKey(styleKey)}: ${formatStyleBodyValue(newValue)} }`;
            const result = updateElementProp(code, targetId, stateId, 'style', literal, 'expression');
            if (result) updated = result;
            return true;
        }

        if (!directive.exp || directive.exp.type !== NodeTypes.SIMPLE_EXPRESSION) {
            return true;
        }
        const body = directive.exp.content;
        const bodyStart = directive.exp.loc.start.offset;
        const bodyEnd = directive.exp.loc.end.offset;
        let parsed: ReturnType<typeof parseExpression>;
        try {
            parsed = parseExpression(body);
        } catch {
            return true;
        }
        if (parsed.type !== 'ObjectExpression') return true;

        let foundIdx = -1;
        for (let i = 0; i < parsed.properties.length; i++) {
            const prop = parsed.properties[i];
            if (prop.type !== 'ObjectProperty' || prop.computed) continue;
            let keyName: string | null = null;
            if (prop.key.type === 'Identifier') keyName = prop.key.name;
            else if (prop.key.type === 'StringLiteral') keyName = prop.key.value;
            if (keyName === styleKey) { foundIdx = i; break; }
        }

        if (foundIdx >= 0) {
            const prop = parsed.properties[foundIdx];
            if (prop.type !== 'ObjectProperty') return true;
            if (typeof prop.start !== 'number' || typeof prop.end !== 'number') return true;
            if (newValue === null) {
                let removeStart = bodyStart + prop.start;
                let removeEnd = bodyStart + prop.end;
                let p = removeEnd;
                while (p < bodyEnd && /\s/.test(code[p])) p++;
                if (code[p] === ',') {
                    removeEnd = p + 1;
                    if (code[removeEnd] === ' ') removeEnd++;
                } else {
                    let q = removeStart - 1;
                    while (q > bodyStart && /\s/.test(code[q])) q--;
                    if (code[q] === ',') {
                        removeStart = q;
                    } else {
                        // Last remaining property: collapse `{ color: 'red' }` to `{}`.
                        removeStart = bodyStart + 1;
                        removeEnd = bodyEnd - 1;
                    }
                }
                updated = code.substring(0, removeStart) + code.substring(removeEnd);
                return true;
            }
            if (typeof prop.value.start !== 'number' || typeof prop.value.end !== 'number') return true;
            const valueAbsStart = bodyStart + prop.value.start;
            const valueAbsEnd = bodyStart + prop.value.end;
            const literal = formatStyleBodyValue(newValue);
            updated = code.substring(0, valueAbsStart) + literal + code.substring(valueAbsEnd);
            return true;
        }

        if (newValue === null) return true;

        const closeBraceIdx = bodyEnd - 1;
        let prev = closeBraceIdx - 1;
        while (prev > bodyStart && /\s/.test(code[prev])) prev--;
        const isEmptyBody = code[prev] === '{';
        const insertion = isEmptyBody
            ? ` ${formatStyleBodyKey(styleKey)}: ${formatStyleBodyValue(newValue)} `
            : `, ${formatStyleBodyKey(styleKey)}: ${formatStyleBodyValue(newValue)} `;
        const insertPos = closeBraceIdx;
        let trimEnd = closeBraceIdx;
        while (trimEnd > bodyStart && /\s/.test(code[trimEnd - 1])) trimEnd--;
        updated = code.substring(0, trimEnd) + insertion + code.substring(insertPos);
        return true;
    });
    return updated;
};

/** Collects all `data-pid` values present in `code`. */
export const getPidsInCode = (code: string): Set<string> => {
    const pids = new Set<string>();
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return pids;
    }
    walkElements(root, (el) => {
        if (isTemplateWrapper(el)) return;
        const attr = findAttr(el, 'data-pid');
        if (attr?.value) pids.add(attr.value.content);
    });
    return pids;
};

/** Returns the `data-pid` of the outermost rendered element, or null. */
export const getOutermostPid = (code: string): string | null => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return null;
    }
    let found: string | null = null;
    walkElements(root, (el) => {
        if (found) return;
        if (isTemplateWrapper(el)) return;
        const attr = findAttr(el, 'data-pid');
        if (attr?.value) found = attr.value.content;
    });
    return found;
};

const INTERACTIVE_HTML_TAGS = new Set([
    'button', 'a', 'input', 'select', 'textarea', 'summary', 'label',
]);
const INTERACTIVE_COMPONENT_RE = /(?:^|[A-Z])(?:button|link|menuitem|anchor|pressable|chip|tab)$/i;

function isInteractiveEl(el: ElementNode): boolean {
    if (INTERACTIVE_HTML_TAGS.has(el.tag) || INTERACTIVE_COMPONENT_RE.test(el.tag)) return true;
    const href = findAttr(el, 'href');
    if (href) return true;
    const role = findAttr(el, 'role');
    if (role?.value && role.value.content === 'button') return true;
    for (const p of el.props) {
        if (
            p.type === NodeTypes.DIRECTIVE &&
            p.name === 'on' &&
            p.arg &&
            p.arg.type === NodeTypes.SIMPLE_EXPRESSION &&
            (p.arg.content === 'click' || p.arg.content === 'submit')
        ) {
            return true;
        }
        if (p.type === NodeTypes.ATTRIBUTE && (p.name === 'onClick' || p.name === 'onSubmit')) {
            return true;
        }
    }
    return false;
}

const TRIGGER_LABEL_STOPWORDS = new Set([
    'click', 'tap', 'press', 'select', 'choose', 'open', 'close', 'submit',
    'go', 'goes', 'then', 'the', 'and', 'for', 'your', 'our', 'this', 'that',
    'with', 'from', 'into', 'view', 'see', 'here', 'button', 'link',
]);

const labelTokens = (label: string | undefined): string[] => {
    if (!label) return [];
    return label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter((w) => w.length >= 3 && !TRIGGER_LABEL_STOPWORDS.has(w));
};

function elementText(el: ElementNode): string {
    return el.children
        .filter((c): c is typeof c & { content: string } =>
            c.type === NodeTypes.TEXT && typeof (c as { content?: unknown }).content === 'string')
        .map((c) => c.content)
        .join(' ')
        .toLowerCase();
}

/**
 * Mirrors `astUtils.getTriggerPid`: picks the interactive element whose visible
 * text best matches `label`, else the first interactive element, else the outermost element.
 */
export const getTriggerPid = (code: string, label?: string): string | null => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return null;
    }
    let outermost: string | null = null;
    const candidates: Array<{ pid: string; text: string }> = [];
    walkElements(root, (el) => {
        if (isTemplateWrapper(el)) return;
        const attr = findAttr(el, 'data-pid');
        if (!attr?.value) return;
        const pid = attr.value.content;
        if (!outermost) outermost = pid;
        if (isInteractiveEl(el)) candidates.push({ pid, text: elementText(el) });
    });
    if (candidates.length === 0) return outermost;
    const tokens = labelTokens(label);
    if (tokens.length > 0) {
        let best: { pid: string; text: string } | null = null;
        let bestScore = 0;
        for (const cand of candidates) {
            const score = tokens.reduce((n, tok) => (cand.text.includes(tok) ? n + 1 : n), 0);
            // `>=` so the last matching control wins on a tie (matches React `getTriggerPid`).
            if (score > 0 && score >= bestScore) {
                bestScore = score;
                best = cand;
            }
        }
        if (best) return best.pid;
    }
    return candidates[0].pid;
};

/** Returns `(pid, transitionId)` pairs for every element carrying both attributes. */
export const parseTransitionProps = (code: string): Array<{ pid: string; transitionId: string }> => {
    const out: Array<{ pid: string; transitionId: string }> = [];
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return out;
    }
    walkElements(root, (el) => {
        if (isTemplateWrapper(el)) return;
        const pidAttr = findAttr(el, 'data-pid');
        const txAttr = findAttr(el, 'data-transition');
        if (pidAttr?.value && txAttr?.value) {
            out.push({ pid: pidAttr.value.content, transitionId: txAttr.value.content });
        }
    });
    return out;
};

/**
 * Mirrors `astUtils.updateElementPropByPid`. Adds, updates, or removes a static
 * string attribute on the element carrying `pid` (`newValue === null` removes it).
 */
export const updateElementPropByPid = (
    code: string,
    pid: string,
    propName: string,
    newValue: string | null,
): string | null => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        return null;
    }
    let edit: Edit | null = null;
    walkElements(root, (el) => {
        if (edit) return;
        if (isTemplateWrapper(el)) return;
        const pidAttr = findAttr(el, 'data-pid');
        if (!pidAttr?.value || pidAttr.value.content !== pid) return;

        const existing = findAttr(el, propName);
        if (existing) {
            if (newValue === null) {
                let start = existing.loc.start.offset;
                const end = existing.loc.end.offset;
                if (start > 0 && /\s/.test(code[start - 1])) start--;
                edit = { start, end, text: '' };
            } else {
                const quoted = `"${String(newValue).replace(/"/g, '&quot;')}"`;
                if (existing.value) {
                    edit = {
                        start: existing.value.loc.start.offset,
                        end: existing.value.loc.end.offset,
                        text: quoted,
                    };
                } else {
                    edit = {
                        start: existing.loc.start.offset,
                        end: existing.loc.end.offset,
                        text: `${propName}=${quoted}`,
                    };
                }
            }
        } else {
            if (newValue === null) return;
            const quoted = `"${String(newValue).replace(/"/g, '&quot;')}"`;
            const insertPos = tagNameEnd(el);
            edit = { start: insertPos, end: insertPos, text: ` ${propName}=${quoted}` };
        }
    });
    if (!edit) return null;
    return applyEdits(code, [edit]);
};

interface VueBannedHit {
    name: string;
    line: number | null;
    column: number | null;
}

const collectVueBannedFromExpr = (
    exprAst: any,
    baseLine: number,
    baseColumn: number,
): VueBannedHit[] => {
    const hits: VueBannedHit[] = [];
    const visit = (node: any, parent: any) => {
        if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
        const locLine = node.loc?.start?.line;
        const locCol = node.loc?.start?.column;
        const adjLine = locLine != null ? baseLine + (locLine - 1) : baseLine;
        const adjCol = locLine === 1
            ? baseColumn + (locCol ?? 0)
            : (locCol ?? 0) + 1;

        if (node.type === 'CallExpression' && node.callee?.type === 'Import') {
            hits.push({ name: 'import', line: adjLine, column: adjCol });
        }
        if (node.type === 'MemberExpression' && !node.computed) {
            const o = node.object;
            const p = node.property;
            if (o?.type === 'Identifier' && p?.type === 'Identifier') {
                for (const pattern of BANNED_VUE_MEMBER_PATTERNS) {
                    if (pattern.object === o.name && pattern.property === p.name) {
                        hits.push({ name: `${o.name}.${p.name}`, line: adjLine, column: adjCol });
                        break;
                    }
                }
            }
        }
        if (node.type === 'Identifier' && BANNED_VUE_GLOBALS.has(node.name)) {
            const isPropName =
                parent?.type === 'MemberExpression' &&
                parent.property === node && !parent.computed;
            const isObjKey =
                (parent?.type === 'ObjectProperty' || parent?.type === 'Property') &&
                parent.key === node && !parent.computed;
            if (!isPropName && !isObjKey) {
                hits.push({ name: node.name, line: adjLine, column: adjCol });
            }
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
            const child = (node as any)[key];
            if (Array.isArray(child)) for (const c of child) visit(c, node);
            else if (child && typeof child === 'object' && typeof child.type === 'string') visit(child, node);
        }
    };
    visit(exprAst, null);
    return hits;
};

/**
 * Checks a Vue template's interpolation and directive expressions for banned
 * globals/member patterns and records the first hit in `parseErrorStore`.
 */
export const validateVueTemplate = (stateId: string, source: string): boolean => {
    let rootNode: RootNode;
    try {
        rootNode = parse(source, { comments: false });
    } catch {
        return true;
    }
    const allHits: VueBannedHit[] = [];
    const walkVue = (node: any): void => {
        if (!node || typeof node !== 'object') return;
        const t = node.type as number | undefined;
        if (t === 5 /* INTERPOLATION */) walkVue((node as any).content);
        else if (t === 4 /* SIMPLE_EXPRESSION */) {
            const src = typeof node.content === 'string' ? node.content : '';
            if (src.trim()) {
                try {
                    const ast = parseExpression(src, { plugins: [] });
                    const start = node.loc?.start;
                    const line = start?.line ?? 1;
                    const col = start?.column ?? 0;
                    allHits.push(...collectVueBannedFromExpr(ast as any, line, col));
                } catch {
                    // Unparsable expressions surface at render time.
                }
            }
        } else if (t === 7 /* DIRECTIVE */) {
            walkVue((node as any).exp);
        }
        if (Array.isArray((node as any).props)) for (const p of (node as any).props) walkVue(p);
        if (Array.isArray((node as any).children)) for (const c of (node as any).children) walkVue(c);
    };
    walkVue(rootNode);
    if (allHits.length === 0) {
        const existing = getParseError(stateId);
        if (existing?.kind === 'banned-identifier') clearParseError(stateId);
        return true;
    }
    const first = allHits[0];
    setBannedIdentifierError(stateId, first.name, first.line, first.column);
    return false;
};


/**
 * Replaces an element's static `class` attribute (Vue counterpart to
 * `astUtils.updateElementClassName`). Returns null when `:class` is bound.
 */
export const updateElementClassName = (
    code: string,
    targetId: string,
    stateId: string,
    next: string | null
): string | null => {
    const info = getElementInfo(code, targetId, stateId);
    if (!info) return null;
    const existing = info.props?.class;
    if (existing?.bound) return null;
    if (existing !== undefined && existing.type !== 'string') return null;
    const trimmed = next?.trim() ?? '';
    return updateElementProp(code, targetId, stateId, 'class', trimmed === '' ? null : trimmed, 'string');
};
