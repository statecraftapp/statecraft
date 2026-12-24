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

// Banned globals + member patterns for Vue templates. Mirrors
// `src/utils/astUtils.ts` and `scripts/validate-state.ts`. Templates can
// reference these via mustache interpolations (`{{ window.localStorage }}`)
// or directive expressions (`:title="document.cookie"`,
// `@click="eval('alert(1)')"`), so we parse each embedded expression with
// `parseExpression` and walk the AST.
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

// Source-position splice approach: parse with @vue/compiler-dom, walk
// ElementNodes, collect (offset, replacement) edits, apply right-to-left.
// We never re-emit from the AST, because Vue's compiler does not preserve
// formatting and the result is written back to the yjs Y.Text where
// formatting matters.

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
    // TEXT, INTERPOLATION, COMMENT, COMPOUND_EXPRESSION and TEXT_CALL have no
    // children that hold ElementNodes, so skip them.
}

// Vue <template> blocks never render to DOM — Vue 3 expands them into
// fragments. Skip every <template> regardless of tagType: a top-level SFC
// wrapper parses with tagType=ELEMENT (the parser doesn't know it's the SFC
// shell), while inline `<template v-if>` parses with tagType=TEMPLATE. Tag
// name is the only universal signal.
function isTemplateWrapper(el: ElementNode): boolean {
    if (el.tagType === ElementTypes.TEMPLATE) return true;
    return el.tag === 'template';
}

// Position of the first character after the tag name. Vue/HTML doesn't allow
// whitespace between `<` and the tag name in valid markup, so this is safe.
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
 * `data-pid` attribute. Existing pids are preserved unless they collide with
 * `taken`, in which case the second occurrence is re-minted. Mutates `taken`
 * with every pid observed/minted so callers can thread one set across all
 * states for project-wide uniqueness.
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
            // A `<template>` never renders, so it never gets a pid. Remove
            // one that a React-path backfill put there, with the space
            // before it. The first element inside gets its own pid below.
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
                    // val.loc covers the literal value including quotes when
                    // present. Replace the whole span with a quoted form so
                    // unquoted source still ends up valid.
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
 * Mirrors `astUtils.injectElementIds`: stamps `data-element-id` on every
 * Vue element so click-to-select can map DOM nodes back to AST positions.
 * IDs are deterministic per render: `${stateId}-el-${index}`.
 *
 * Unlike React's version (which round-trips through Babel codegen), this one
 * uses source-position splicing. The output is fed straight to the in-iframe
 * Vue runtime, which compiles it as-is.
 */
export const injectElementIds = (code: string, stateId: string): string => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        // Parse errors are owned by `useStateSourceValidation` (root-level).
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
 * Pure parse check mirroring the Vue render path (`injectElementIds` calls
 * `parse(code)` directly, with no multi-root wrapping). Returns the caught error
 * on failure, `null` on success. Writes nothing to the parse-error store; the
 * root-level `useStateSourceValidation` hook owns that lifecycle.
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
 * Mirrors `astUtils.findElementAtPosition`. Walks the Vue AST in document
 * order (same skip rule as injectElementIds) and returns the elementId of
 * the deepest element whose source span covers `position`. Used by the code
 * editor to sync cursor → canvas selection on click/keyup.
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

// --- Tree + bidirectional pid lookups ----------------------------------
//
// LayersPanel + selection-resolution logic in FrameBody both consume
// `getElementTree` (hierarchical) and the pid<->elementId pair. The Vue
// versions walk the AST in the same document order as injectElementIds so
// the produced ids line up with what's stamped onto the rendered DOM.

export interface ElementTreeItem {
    id: string;
    name: string;
    children: ElementTreeItem[];
}

/**
 * Mirrors `astUtils.getElementTree`. Walks Vue AST in document order, builds
 * the same `{id, name, children}` shape. Skips `<template>` wrappers (they
 * don't render to DOM and would confuse the layers panel).
 */
export const getElementTree = (code: string, stateId: string): ElementTreeItem[] => {
    let root: RootNode;
    try {
        root = parse(code);
    } catch {
        // Parse errors are surfaced by `useStateSourceValidation`, not here.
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
                // <template> wrapper itself isn't a layer, but its children are.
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
        // TEXT / INTERPOLATION / COMMENT / COMPOUND_EXPRESSION are not layers.
    };
    walk(root, null);
    return tree;
};

/**
 * Mirrors `astUtils.getPidForElementId`. Returns the `data-pid` value on the
 * element identified by `${stateId}-el-${N}`, or null if missing / unknown.
 * Pid backfill (`ensurePersistentIds`) runs at project mount, so most
 * elements should have one. Elements newly typed in the editor may not have
 * one until the next reload, in which case this returns null.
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
 * Mirrors `astUtils.getElementIdForPid`. Reverse lookup: given a pid, find
 * the elementId whose AST position currently carries it. Used by LayersPanel
 * to remap selection across reorders.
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

// --- Reorder ----------------------------------------------------------
//
// Mirrors astUtils.moveElement. Element bounds come from `el.loc` directly:
// Vue's parser gives us the whole-element span (open tag through close tag)
// in one shot, which is simpler than React's parent-JSXElement lookup.
//
// Same indentation handling as the React side: extract source verbatim,
// splice it out (eating leading same-line whitespace + one trailing newline),
// reinsert at the target position with reindentJsxBlock to renormalise the
// continuation lines to the target's indent depth.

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
        // For non-self-closing elements, the closing `</tag>` starts
        // `</${tag}>`.length back from the element's end offset.
        const closingStart = isSelf ? undefined : end - (`</${el.tag}>`.length);
        const bounds: VueNodeBounds = { start, end, selfClosing: isSelf, name: el.tag, closingStart };
        if (id === sourceId) source = bounds;
        if (id === targetId) target = bounds;
    });
    return { source, target };
}

/**
 * Mirrors `astUtils.moveElement`. Repositions the source element relative to
 * the target: `before`, `after`, or `inside`. Returns the new source string,
 * or null if the move can't be performed (source === target, target enclosed
 * in source for an `inside` move, parse failure, or either id missing).
 *
 * Pids in the source subtree are preserved verbatim, since moveElement is just
 * an extract-and-reinsert string operation.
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

    // Reject parent-into-child for "inside", which would orphan the subtree.
    if (source.start <= target.start && source.end >= target.end && position === 'inside') {
        return null;
    }

    const oldIndent = getLineIndent(code, source.start);
    const sourceStr = code.substring(source.start, source.end);

    // Eat leading same-line whitespace + one trailing newline so the source
    // line doesn't turn into a blank gap after the move (mirrors React's
    // moveElement / removeElement behaviour).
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
            // Expand `<Foo ... />` → `<Foo ...>\n  child\n</Foo>` so the
            // moved element has somewhere to land.
            const originalTarget = code.substring(target.start, target.end);
            const tagWithoutSelfClose = originalTarget.replace(/\s*\/\s*>$/, '>');
            const replacement = `${tagWithoutSelfClose}\n${childIndent}${reindented}\n${targetIndent}</${target.name}>`;
            edits.push({ start: target.start, end: target.end, replacement });
        } else if (target.closingStart !== undefined) {
            // Detect the "inline-closing-tag" form, `<button>Click me</button>`,
            // where the closing tag shares a line with content. The "insert
            // before the closing-tag line" path would corrupt that line by
            // walking the line indent back into the middle of the content. Fall
            // back to splitting the line: insert `\n  ${child}\n` before
            // `</tag>`, moving the closing tag onto its own indented line.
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
                // Closing tag on its own line. Insert just before it so the
                // existing closing-tag indent is preserved.
                const closingLineIndent = getLineIndent(code, target.closingStart);
                const lineStart = target.closingStart - closingLineIndent.length;
                edits.push({ start: lineStart, end: lineStart, replacement: `${childIndent}${reindented}\n` });
            }
        }
    }

    // Apply right-to-left so earlier offsets stay valid.
    edits.sort((a, b) => b.start === a.start ? (b.end - b.start) - (a.end - a.start) : b.start - a.start);
    let resultCode = code;
    for (const edit of edits) {
        resultCode = resultCode.substring(0, edit.start) + edit.replacement + resultCode.substring(edit.end);
    }
    return resultCode;
};

// --- Marker helpers + multi-element reorder ---------------------------
//
// Markers are throwaway boolean attributes (`data-mvelsrc-N="true"`,
// `data-mveltarget="true"`) that travel with an element through structural
// edits. moveElements iteratively shifts a marker-stamped source onto a
// marker-stamped target, re-resolving each iteration's element ids from the
// markers. Element-index numbering shifts after every move, while the marker
// attribute persists. Strip all markers at the end.

/**
 * Mirrors `astUtils.addMarkerToElement`. Inserts ` ${markerName}="true"`
 * right after the tag name. Returns null if the element id can't be located,
 * or the original code unchanged if the marker is already present.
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
 * Mirrors `astUtils.findMarkedElementId`. Walks elements in document order
 * (same skip rule as injectElementIds) and returns the current `${stateId}-el-N`
 * id of the element carrying `markerName`, or null if not found.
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
 * Mirrors `astUtils.removeMarker`. Strips every occurrence of the named
 * attribute from the source. Consumes one leading whitespace char so adjacent
 * attributes don't end up double-spaced.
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
 * Mirrors `astUtils.moveElements`. Multi-element reorder via the marker
 * pattern: stamp every source + the target, then iteratively call moveElement
 * re-resolving ids from markers each pass (element-indexes shift after every
 * move). Iteration order matches the React side:
 *  - 'before' / 'inside': forward (top-down) so earliest source ends up first
 *  - 'after': reverse (bottom-up) so sources stack after target in original order
 *
 * Filters: dedupes; drops descendants of other selected sources; drops the
 * target if present in sources; returns null if the target is itself a
 * descendant of any source (would orphan the target).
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

    // Drop sources that are descendants of other selected sources, since the
    // ancestor's move carries them along.
    const filtered: string[] = [];
    for (const id of uniqueSources) {
        const chain = getAncestorChain(tree, id);
        const strictAncestors = chain.slice(0, -1);
        if (strictAncestors.some(anc => sourceSet.has(anc))) continue;
        filtered.push(id);
    }
    if (filtered.length === 0) return null;

    // Reject if target is enclosed in any surviving source.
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

// --- Insert / remove / extract -----------------------------------------

/**
 * Mirrors `astUtils.regeneratePidsInCode`. Walks every `data-pid` attribute
 * in `code` and replaces its value with a fresh pid. Used at clipboard /
 * tray-app boundaries so a pasted subtree doesn't collide with existing
 * pids in the destination.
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
 * element (open tag through close tag), or null if not found.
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
 * Mirrors `astUtils.changeElementTag`. Changes a plain-HTML element's tag name
 * in place (e.g. `<p>` → `<h1>`) by splicing the opening (and closing) tag-name
 * tokens. Attributes, children, `data-pid`, and formatting survive untouched.
 *
 * Only operates on lowercase tags (plain HTML); returns null for components
 * (capitalized / dotted tags) and for an invalid `newTagName`.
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
        // Tag-swap is for plain HTML only, so skip components (PascalCase / dotted).
        if (/^[A-Z]/.test(el.tag) || el.tag.includes('.')) return undefined;

        // Opening tag name: no whitespace is allowed between `<` and the name.
        const openStart = el.loc.start.offset + 1;
        const openEnd = openStart + el.tag.length;

        let closeStart: number | undefined;
        let closeEnd: number | undefined;
        if (!el.isSelfClosing) {
            // The closing tag is the last `</…>` run inside the element span.
            // Resolve it robustly (HTML permits `</tag >` whitespace) by locating
            // the final `</`, then skipping whitespace to the identifier.
            const endOff = el.loc.end.offset;
            const ltSlash = code.lastIndexOf('</', endOff);
            if (ltSlash === -1) return undefined;
            let i = ltSlash + 2;
            while (i < endOff && /\s/.test(code[i])) i++;
            if (code.slice(i, i + el.tag.length) !== el.tag) return undefined;
            closeStart = i;
            closeEnd = i + el.tag.length;
        }

        // Splice right-to-left so the opening offsets stay valid.
        let out = code;
        if (closeStart !== undefined && closeEnd !== undefined) {
            out = out.slice(0, closeStart) + newTagName + out.slice(closeEnd);
        }
        out = out.slice(0, openStart) + newTagName + out.slice(openEnd);
        return out;
    });
};

/** Reads a `:style` object body as `key -> value source`, or null when it is not
 *  a literal object. Mirrors the directive arm of `getStyleObjectEntries`. */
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
 * Classifies one Vue prop into the framework-neutral `SnippetAttr` shape.
 *
 * The classification mirrors `getElementInfo` below, prop for prop, because
 * `matchTextStyle` compares a parsed snippet against a parsed element. Note the
 * one deliberate asymmetry with React: `boundLiteralValue` unwraps
 * `:size="'lg'"` to the string `lg`, where React reports `size={'lg'}` as an
 * expression. Each parser mirrors *its own* `getElementInfo`, and that is
 * precisely what keeps the two comparable.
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
    // `v-bind="attrs"` names no fixed prop, so it can never belong to a scale.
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

/** Snippets are stable strings and the panel re-reads them on every render, so
 *  the parse is memoised by content. */
const vueSnippetOpeningCache = new Map<string, SnippetOpening | null>();

/**
 * Parses a text-style snippet's root opening element. The Vue half of
 * `textRoles.SnippetParser`; `astUtils.parseSnippetOpening` is the other.
 *
 * `name` is the key the panel looks a prop up by, so `:size` and `size` both
 * read as `size` and `:class` reads as `class`. Keying by the raw spelling is
 * what made a declared style's `:size` invisible to every name-based consumer
 * while `applyTextStyle` wrote a second one beside it (issue #306).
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
 * Mirrors `astUtils.applyTextStyle` — see that function for why this merges into
 * the element's attributes rather than replacing them, what `governance` decides,
 * and when it declines. The Vue-specific halves: the class list is `class`, and a
 * `:class` binding is an expression, so it declines the same way a React
 * `className={cn(…)}` does; inline style is edited through `:style`, so a static
 * `style="…"` string declines for the same reason a bound class list does.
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
                // `:class` / `v-bind:class` is computed at runtime; there is no
                // token list to edit.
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
            // Inline style is a bag, so it merges per property rather than being
            // replaced whole: the padding and border-radius the panel's own CSS
            // editors wrote live in here too.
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
            // The outgoing style's own props, and only those. Everything else —
            // `@click`, `v-if`, `data-pid`, `data-transition` — is left alone.
            if (governance.propNames.has(name)) {
                let ws = start;
                while (ws > 0 && /\s/.test(code[ws - 1])) ws--;
                edits.push({ start: ws, end, text: '' });
            }
        }

        // The incoming style's attributes go in last, just before the closing
        // `>`, because Vue's attribute merge is last-wins: inserted after the tag
        // name they would sit before an existing `v-bind="attrs"`, which would
        // then override the style the user just picked. `updateElementProp`
        // anchors here for the same reason.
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
        // The rename is its own edit now that the insert has moved away from the
        // tag name.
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
            // Vue convention puts a space before `/>`.
            const trail = el.isSelfClosing ? ' ' : '';
            edits.push({
                start: insertPos,
                end: insertPos,
                text: lead + inserted.join(' ') + trail,
            });
        }

        if (!el.isSelfClosing && nextTag !== currentTag) {
            // Same robust closing-tag resolution as `changeElementTag`.
            const endOff = el.loc.end.offset;
            const ltSlash = code.lastIndexOf('</', endOff);
            if (ltSlash === -1) return undefined;
            let i = ltSlash + 2;
            while (i < endOff && /\s/.test(code[i])) i++;
            if (code.slice(i, i + currentTag.length) !== currentTag) return undefined;
            edits.push({ start: i, end: i + currentTag.length, text: nextTag });
        }

        // Apply right-to-left so earlier offsets stay valid.
        let out = code;
        for (const e of edits.slice().sort((a, b) => b.start - a.start)) {
            out = out.slice(0, e.start) + e.text + out.slice(e.end);
        }
        return out;
    });
};

/**
 * Mirrors `astUtils.removeElement`. Splices out the targeted element plus
 * one leading run of same-line whitespace and one trailing newline so the
 * source line doesn't become a blank gap.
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
 * Mirrors `astUtils.removeElements`. Iterates source ids in descending
 * document order so each remaining id stays valid (removing index N only
 * shifts indices > N, which we've already processed).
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
 * Vue mirror of `astUtils.wrapSiblingsInContainer`. Same marker-based move
 * pattern, Vue parser. `wrapperOpen`/`wrapperClose` use Vue template syntax
 * (`<div :style="{ display: 'flex', gap: '8px' }">` / `</div>`). Selected nodes
 * are moved into the wrapper (pids preserved); the wrapper gets a fresh pid.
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
 * Vue mirror of `astUtils.unwrapContainer`. Lifts the container's direct
 * children into its parent at its position, then removes the empty container.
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

// Same inline-closing-tag detection used by moveElement. Returns true if the
// closing tag of `el` shares its line with the element's content (e.g.,
// `<button>Click me</button>`).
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
 * Mirrors `astUtils.insertChildElement`. Inserts `snippet` as the last child
 * of the target element. Self-closing targets are expanded to an open/close
 * pair to host the snippet. Returns null if the target isn't found.
 *
 * Pids on the inbound snippet are regenerated (clipboard / cross-frame
 * boundary) and any `data-transition` carrier attribute is stripped — same
 * cleanup the React side does.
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
            // Expand `<Foo />` → `<Foo>\n  snippet\n</Foo>`.
            const openText = code.substring(el.loc.start.offset, el.loc.end.offset);
            const tag = openText.replace(/\s*\/\s*>$/, '>');
            const replacement = `${tag}\n${childIndent}${snippet}\n${targetIndent}</${el.tag}>`;
            updated = code.substring(0, el.loc.start.offset) + replacement + code.substring(el.loc.end.offset);
            return true;
        }
        const closingStart = el.loc.end.offset - (`</${el.tag}>`.length);
        if (hasInlineClose(code, el)) {
            // `<button>Text</button>`: insert `\n  snippet\n` before
            // `</button>` and re-indent the closing tag.
            updated = code.substring(0, closingStart)
                + `\n${childIndent}${snippet}\n${targetIndent}`
                + code.substring(closingStart);
            return true;
        }
        // Closing tag on its own line: insert before that line.
        const closingLineIndent = getLineIndent(code, closingStart);
        const lineStart = closingStart - closingLineIndent.length;
        updated = code.substring(0, lineStart) + `${childIndent}${snippet}\n` + code.substring(lineStart);
        return true;
    });
    if (!updated) return null;
    return ensurePersistentIds(updated);
};

/**
 * Mirrors `astUtils.insertSnippetAtPosition`. Inserts `snippet` as a sibling
 * (`before` / `after`) or child (`inside`) of the target. Self-closing
 * targets are expanded for `inside` insertions. `preservePids` keeps the
 * snippet's existing pids (used for a cross-frame move so comments + selection
 * remap stay valid); default false re-mints pids at the boundary.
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
        // inside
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
 * Mirrors `astUtils.prepareFreshFrameCode`. Used when a snippet replaces a
 * frame's entire content (palette tile dropped onto an empty state, paste-
 * into-empty). Re-mints pids (unless `preservePids`), strips data-transition
 * markers, then runs ensurePersistentIds to fill in any missing pids.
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
 * Mirrors `astUtils.insertSnippetsAtPosition`. Inserts multiple snippets at a
 * single drop slot, preserving their input order. The target is tracked by
 * pid across iterations because `before` inserts shift element-index counts;
 * pid lookups rebind to the post-shift element each pass. `after` iterates in
 * reverse so each snippet lands directly adjacent to the target while the
 * resulting sequence stays in original order.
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
 * Mirrors `astUtils.filterToTopmost`. Returns the topmost selection: ids in
 * `sourceIds` that don't have an ancestor also in `sourceIds`. Used by copy
 * (don't copy a child if its ancestor is also selected, because the ancestor's
 * subtree already contains it) and other multi-element flows that need a
 * "minimum covering set."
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

// --- Inline text editing -----------------------------------------------
//
// Two surfaces:
//   1. getElementText / updateElementText — single-text-child shortcut for
//      the simple double-click flow (`<button>Click me</button>`).
//   2. findTextOccurrencesInSubtree / updateTextOccurrence — multi-occurrence
//      walker for elements whose subtree mixes text + nested elements +
//      directive expressions with embedded string literals.

export interface TextChildInfo {
    text: string;
    start: number;
    end: number;
}

/**
 * Mirrors `astUtils.getElementText`. Returns the text + range when all
 * children of the targeted element are TextNodes (no interpolation, no
 * nested elements, no `v-if` / `v-for` blocks). Returns null otherwise so
 * the caller can fall back to the multi-occurrence editor.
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
 * `newText`. Refuses text containing `<` (would parse as a new tag) or `{`
 * (Vue's `{{ }}` interpolation delimiter). Returns null on those cases or
 * when the element doesn't qualify for single-text editing.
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

// Walk a Babel-parsed expression tree, calling `visit` on every StringLiteral
// node we find. Recursive descent over the nodes we care about (object/array
// literals, calls, members, conditionals); skips identifiers + binary ops where
// no string literal can hide. Good enough for typical `:items="[{ ... }]"` use.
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
 * Mirrors `astUtils.findTextOccurrencesInSubtree`. Walks the AST subtree
 * rooted at `rootElementId` and returns every user-editable string in source
 * order:
 *   - `jsxText` — TextNode children (whitespace-only runs collapsed, leading/
 *     trailing whitespace-around-newlines trimmed to match Vue's render)
 *   - `attrString` — quoted AttributeNode values (`class="foo"`, `placeholder="..."`)
 *   - `objectPropString` — string literals inside DirectiveNode expression
 *     bodies (e.g., `:items="[{ title: 'Placed' }]"`), parsed via
 *     @babel/parser parseExpression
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

    // Locate the subtree root by walking in the same document order as
    // injectElementIds so the `${stateId}-el-N` indexing matches.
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

    // Recursive descent on the subtree's template children. Visit text + every
    // attribute (static + directive) on every contained element.
    const visitTemplateChild = (node: TemplateChildNode): void => {
        if (node.type === NodeTypes.TEXT) {
            // `content` is decoded (`&amp;` → `&`) while `loc` spans the raw
            // source. Mixing them truncates the replacement span mid-entity.
            // Expose the decoded text (callers match it against rendered DOM
            // text) but anchor start/end in raw source. Mirrors
            // astUtils.findTextOccurrencesInSubtree.
            const decoded = node.content ?? '';
            // Same trimming as React: collapse "leading whitespace+newline+more
            // whitespace" and the trailing equivalent. Skip pure-whitespace.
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
        // INTERPOLATION, COMMENT, COMPOUND_EXPRESSION and TEXT_CALL hold no
        // editable text we want to surface.
    };

    const visitProp = (prop: AttributeNode | DirectiveNode): void => {
        if (prop.type === NodeTypes.ATTRIBUTE) {
            // Skip our own plumbing attributes, which are not user-editable.
            if (prop.name === 'data-element-id' || prop.name === 'data-pid') return;
            const v = prop.value;
            if (!v) return;
            // value.loc covers the literal including quotes; strip the quote
            // chars from the range so the editable span is just the content.
            const valStart = v.loc.start.offset;
            const valEnd = v.loc.end.offset;
            // Quote detection: peek at the source. If quoted, the content range
            // is [valStart+1, valEnd-1].
            const firstChar = code[valStart];
            const isQuoted = firstChar === '"' || firstChar === "'";
            const start = isQuoted ? valStart + 1 : valStart;
            const end = isQuoted ? valEnd - 1 : valEnd;
            if (end <= start) return;
            occurrences.push({ text: v.content, start, end, kind: 'attrString' });
            return;
        }
        // DirectiveNode: parse the expression body for embedded string literals.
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
            // sl.start/end are quote-inclusive (Babel convention). Strip the
            // surrounding quote chars to get the editable content range.
            // Reject single-quoted literals since updateTextOccurrence emits
            // double-quoted replacements; mixing would corrupt the body.
            const rawQuote = sl.extra?.raw?.[0];
            if (rawQuote !== '"' && rawQuote !== "'") return;
            const start = bodyStart + sl.start + 1;
            const end = bodyStart + sl.end - 1;
            occurrences.push({ text: sl.value, start, end, kind: 'objectPropString' });
        });
    };

    visitTemplateChild(rootEl as ElementNode);
    // Subtree-bound check: every collected occurrence's range must lie inside
    // the root element. (visitTemplateChild already only walks the rootEl
    // subtree, so this is belt-and-braces against any future bug.)
    const inSubtree = occurrences.filter(o => o.start >= rootStart && o.end <= rootEnd);
    inSubtree.sort((a, b) => a.start - b.start);
    return inSubtree.map((o, i) => ({ ...o, sourceOrder: i }));
};

/**
 * Mirrors `astUtils.updateTextOccurrence`. Replaces a single occurrence by
 * source range. Validates per kind:
 *   - jsxText: refuse `<`, `>`, `{`, `}` (would parse as tag / interpolation)
 *   - attrString / objectPropString: refuse newlines; escape backslash + `"`
 *
 * This implementation is byte-identical to the React side because the
 * validation rules are the same: Vue's text parsing uses the same delimiters
 * (`<`, `{{`). It is kept as a separate export so consumers can dispatch by
 * framework without an extra branch.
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

// --- Element introspection / mutation by `data-element-id` ---------------
//
// `injectElementIds` stamps `${stateId}-el-${i}` onto each visited element in
// document order, skipping <template> wrappers. The functions below walk the
// AST in the same order and use the same skip rule, so an `id-of-N` indexed
// here matches the `id-of-N` rendered into the iframe DOM.

export interface ExtractedProps {
    [key: string]: {
        value: unknown;
        type: 'string' | 'number' | 'boolean' | 'expression';
        start: number;
        end: number;
        /**
         * True when the author wrote this as a `v-bind` (`:size="'lg'"`) rather
         * than a static attribute (`size="lg"`). The key is the same either way,
         * because the Properties panel knows a prop by its plain name and the
         * design system declares `size` rather than `:size`. This flag tells a
         * write which syntactic slot to go back into.
         */
        bound?: boolean;
    };
}

export interface ElementInfo {
    name: string;
    props: ExtractedProps;
    start: number;
    end: number;
}

// Where the opening tag of a Vue element ends in source. Self-closing elements
// (parser flag) end at el.loc.end.offset; regular elements need a forward scan
// from after the last prop for the first `>`. (Vue's parser doesn't expose
// innerLoc reliably from a bare parse(), so we can't use that.)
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

/**
 * The prop name a `v-bind` binds, or null if this prop isn't one.
 *
 * `:size` / `v-bind:size` → `"size"`. A dynamic argument (`:[key]="v"`) and an
 * arg-less spread (`v-bind="attrs"`) both return null: neither names a fixed
 * prop, so neither can be keyed by one.
 */
function bindArgName(p: AttributeNode | DirectiveNode | { type: number; name: string }): string | null {
    if (p.type !== NodeTypes.DIRECTIVE) return null;
    const d = p as DirectiveNode;
    if (d.name !== 'bind') return null;
    if (!d.arg || d.arg.type !== NodeTypes.SIMPLE_EXPRESSION) return null;
    if (!d.arg.isStatic) return null;
    return d.arg.content;
}

/**
 * A `v-bind` body that is a bare JS literal, read as its value. Mirrors how
 * React's `getElementInfo` sub-cases a `JSXExpressionContainer` into
 * number / boolean / raw expression, so a Vue project's Properties panel shows
 * the same thing a React one does for the same authored value.
 *
 * Anything that isn't a literal (an identifier, a call, a ternary, an object)
 * returns null and stays an opaque `expression`, so the panel never offers to
 * overwrite logic it can't read.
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
    // `-1` parses as a unary expression, not a NumericLiteral.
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

// Display name for a prop: the key the Properties panel looks a prop up by.
//
// A `v-bind` with a static argument is Vue's spelling of a component prop, so
// it keys by the camelCased argument: `:size` and `size` both land on `size`,
// which is the name the design system's schema declares and the name the panel
// searches for. `:my-prop` keys as `myProp`, matching how Vue itself resolves a
// kebab-cased binding against a camelCased prop declaration. Which syntax the
// author used is still recorded: `getElementInfo` reports it as `bound`, and
// `updateElementProp` writes back into the same slot.
//
// Everything else keeps its raw name. `@click`, `v-if`, `v-for`, `v-model` and
// `v-bind="attrs"` are not design-system props, and the raw spelling is the
// only meaningful label for them. Plain HTML attributes use their attribute
// name verbatim.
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
        // Parse errors are surfaced by `useStateSourceValidation`, not here.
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
 * Mirrors `astUtils.getElementInfo`. Returns the targeted element's name plus
 * a flat `{propName: {value, type, start, end}}` map. Prop names preserve the
 * directive form the user wrote (`:foo`, `@click`, `v-if`) so writing back
 * via `updateElementProp` lands in the same syntactic slot.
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
            // `class="a" :class="b"` collapses two props onto one key now that
            // bindings are keyed by their argument. Vue merges both at runtime.
            // We report the bound one, because its value is not predictable
            // from source and every write path has to refuse to clobber it.
            if (props[displayName]?.bound && bindArgName(p) === null) continue;
            if (p.type === NodeTypes.ATTRIBUTE) {
                if (p.value) {
                    // value.loc covers the literal including its surrounding
                    // quotes, matching React's StringLiteral start/end.
                    props[displayName] = {
                        value: p.value.content,
                        type: 'string',
                        start: p.value.loc.start.offset,
                        end: p.value.loc.end.offset,
                    };
                } else {
                    // HTML boolean shorthand like `<input disabled>`.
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
                    // Classify a literal binding by what it holds, the way
                    // React reads inside a JSXExpressionContainer: `:size="'lg'"`
                    // is the string "lg" rather than an opaque expression.
                    // Without this the panel renders `'lg'`, quotes included,
                    // into a text field and writes the quotes back on the next
                    // edit. Offsets stay the whole expression body either way,
                    // so a write replaces the literal wholesale.
                    const literal = boundLiteralValue(p.exp.content);
                    props[displayName] = {
                        value: literal ? literal.value : p.exp.content,
                        type: literal ? literal.type : 'expression',
                        start: p.exp.loc.start.offset,
                        end: p.exp.loc.end.offset,
                        bound,
                    };
                } else {
                    // Directive without expression (e.g., `v-else`, `v-pre`).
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

// Build a quoted Vue attribute literal: `"foo"` for `class="foo"` /
// `:foo="bar"` / `@click="go"`. Used for fresh inserts and for replacing the
// full quoted slot of an AttributeNode.
function formatQuotedLiteral(
    newValue: unknown,
    valueType: 'string' | 'number' | 'boolean' | 'expression',
): string {
    if (valueType === 'boolean') return `"${newValue ? 'true' : 'false'}"`;
    return `"${escapeAttrValue(String(newValue))}"`;
}

// Build an unquoted expression body for replacing the inside of an existing
// directive's quoted slot. The surrounding quotes are still in the source;
// `exp.loc` covers only the expression text (e.g., `bar` in `:foo="bar"`).
//
// A string has to arrive as a quoted JS string literal. The body is JavaScript,
// so writing `large` into `:size="…"` doesn't set the prop to "large". It reads
// a binding called `large` that doesn't exist, and the component gets
// undefined. Single quotes, because the body already sits inside the
// attribute's double ones.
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

// Resolve a plain prop name to whichever slot holds it: `size="lg"` or
// `:size="'lg'"`. A bound match wins over a static one, matching what
// `getElementInfo` reported, so a write never edits the attribute the panel
// wasn't showing.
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
 * Mirrors `astUtils.updateElementProp`. Returns the updated source, or null if
 * nothing changed (including the null-clear case when the attribute wasn't
 * present). Same offset-splice approach as the React version: the AST is
 * never re-emitted, so user formatting survives.
 *
 * `propName === 'children'` rewrites the text between the opening and closing
 * tags (Vue's analog of JSX's `children` prop). Self-closing elements expand
 * to opening+closing form to host the new children.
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
                // Expand `<Foo ... />` → `<Foo ...>${newChildren}</Foo>`.
                const openingText = code.substring(el.loc.start.offset, elEnd);
                const rebuiltOpen = openingText.replace(/\s*\/\s*>$/, '>');
                updated = code.substring(0, el.loc.start.offset)
                    + rebuiltOpen
                    + newChildren
                    + `</${el.tag}>`
                    + code.substring(elEnd);
            } else {
                // Replace everything between `>` and `</tag>`.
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
                // Remove. Consume one leading whitespace so the tag stays tidy.
                let propStart = found.loc.start.offset;
                const propEnd = found.loc.end.offset;
                if (propStart > 0 && /\s/.test(code[propStart - 1])) propStart--;
                updated = code.substring(0, propStart) + code.substring(propEnd);
                return true;
            }

            if (valueType === 'boolean' && (newValue === false || newValue === 'false')) {
                // Boolean false → drop the attribute entirely (Vue/HTML have
                // no expressive way to say "absent").
                let propStart = found.loc.start.offset;
                const propEnd = found.loc.end.offset;
                if (propStart > 0 && /\s/.test(code[propStart - 1])) propStart--;
                updated = code.substring(0, propStart) + code.substring(propEnd);
                return true;
            }

            // Replace the value span.
            // - AttributeNode value.loc covers the literal with its surrounding
            //   quotes, so replace the whole quoted slot.
            // - DirectiveNode exp.loc covers only the expression body inside
            //   the existing quotes, so replace just the body and keep the
            //   quotes.
            // - Boolean shorthand (no value, no exp): append `=${quoted}`
            //   after the name.
            if (found.type === NodeTypes.ATTRIBUTE && found.value) {
                // A static attribute can only hold a string. Asked to write a
                // number, a boolean or an expression, keeping that form would
                // set the prop to the text "3", and for a component prop
                // declared Number or Boolean Vue does not coerce it back, so
                // the value silently ends up the wrong type. Promote the
                // attribute to a binding, the only form that can hold what we
                // were asked to write.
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
            // Shorthand: append `=${quoted}` right after the prop name span.
            const newLiteral = formatQuotedLiteral(newValue, valueType);
            updated = code.substring(0, found.loc.end.offset)
                + `=${newLiteral}`
                + code.substring(found.loc.end.offset);
            return true;
        }

        // Prop not present. Null-clear is a no-op.
        if (newValue === null) return true;
        // A boolean false has no attribute form, since absent means false, so
        // there is nothing to insert. (The found-branch above removes for the
        // same reason.)
        if (valueType === 'boolean' && (newValue === false || newValue === 'false')) return true;
        const insertAt = openingTagEnd(code, el);
        // Step back past the closing `>` (and possibly `/`) so we land just
        // before it: `<Foo|>` or `<Foo |/>`.
        let insertPos = insertAt - 1;
        if (el.isSelfClosing && code[insertPos - 1] === '/') insertPos--;
        // Leading separator: skip if the char before our insert point is
        // already whitespace.
        const before = code[insertPos - 1];
        const leadingWs = before === ' ' || before === '\t' || before === '\n';
        const lead = leadingWs ? '' : ' ';
        // Self-closing tags always want a space between the last prop and
        // `/>` (Vue convention `<Foo bar="x" />`). Non-self-closing tags do
        // not: the `>` sits flush against the prop.
        const trail = el.isSelfClosing ? ' ' : '';
        // Only a string can be written as a static attribute. Everything else
        // inserts as a binding, for the same reason the promotion above exists:
        // `count="3"` hands a component the string "3". React's equivalent
        // writes `count={3}`; `:count="3"` is the Vue spelling of that.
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

// --- Inline-style read / write -----------------------------------------
//
// Vue idiom for editable inline styles is the `:style="{ ... }"` directive
// whose body is a JS object literal. Same shape as React's `style={{...}}`,
// so the Properties panel's CSS editors can be reused unchanged once these
// two functions plug in.
//
// Static `style="color: red"` (a CSS string) is edited in place, through
// `cssDeclarations.ts`. A template routinely carries one, since it is the
// shortest thing to write and what most agents emit, and treating it as
// unreadable greyed the whole CSS panel out on the most ordinary element
// there is. Declarations are keyed camelCase on the way out so the panel's
// rows, which are keyed off `cssProperties.ts`, consume both forms unchanged.
//
// An element carrying both forms stays unreadable: Vue merges them at
// runtime, so editing one while the other silently overrides it would be
// misleading.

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
 * Mirrors `astUtils.getStyleObjectEntries`. Returns an element's declared
 * inline styles as `{styleKey: rawValueSource}`, from either a
 * `:style="{ ... }"` directive or a static `style="..."` string.
 *
 * Returns `null` when there is nothing safely editable: a `:style` body that
 * isn't a literal object (Identifier, ArrayExpression, spread, computed key),
 * or both a `:style` and a `style` on the same element. Returns `{}` when the
 * element has neither (the panel creates one on first edit).
 *
 * Values are raw source either way: `'red'` from an object body, bare `red`
 * from a CSS string. Both flow through `unquoteStyleValueSource`, which leaves
 * unquoted input alone, so the panel's rows read them identically.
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
            // Both forms present: Vue merges them, so we can only edit one.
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
                // Property value source, read off the full source by
                // translating the body-relative offsets via the directive
                // expression's start position. Spike confirmed body-source and
                // full-source slices match exactly.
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

// Format a value source literal for insertion into a `:style` body. The panel
// passes raw value strings — sometimes already quoted (`"red"`), sometimes
// bare (`16px`). Wrap unquoted strings in single quotes so the body stays
// valid JS.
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
    // Numeric literal: leave bare so `padding: 0` doesn't become `padding: '0'`.
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
    return `'${trimmed.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

// Choose how to wrap the key in a Vue style body. Identifiers stay bare;
// kebab-case (e.g., `background-color`) needs quoting.
function formatStyleBodyKey(key: string): string {
    if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key)) return key;
    return `'${key.replace(/'/g, "\\'")}'`;
}

/**
 * Mirrors `astUtils.updateStyleObjectProperty`. Adds, edits, or removes one key
 * in the element's inline styles, whichever form they're in: a `:style="{ ... }"`
 * object body, or a static `style="..."` CSS string. Creates a fresh `:style`
 * directive when the element has neither. Returns null when the reader refused
 * the element, meaning a non-literal `:style` body or both forms at once.
 *
 * Pass `newValue = null` to remove the key. Removing the last remaining one
 * leaves `:style="{}"` / `style=""` rather than dropping the attribute;
 * collapsing it would diverge from the React equivalent for no gain.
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

        // Both present. The reader refuses to show these, so the writer refuses
        // to touch them.
        if (directive && staticAttr) return true;

        if (staticAttr) {
            // Edit the CSS string in place. Only the one span moves, so the
            // spacing, ordering and comments the author wrote around the
            // declaration all survive.
            if (!staticAttr.value) return true;
            const current = staticAttr.value.content;
            const next = upsertDeclaration(current, styleKeyToCssName(styleKey), newValue);
            if (next === current) return true;
            // `value.loc` spans the literal with its quotes, and `style='...'`
            // is legal, so take the quote character from the source rather than
            // assuming one.
            const litStart = staticAttr.value.loc.start.offset;
            const litEnd = staticAttr.value.loc.end.offset;
            const quote = code[litStart] === "'" || code[litStart] === '"' ? code[litStart] : '"';
            const body = quote === '"' ? escapeAttrValue(next) : next.replace(/'/g, '&#39;');
            updated = code.substring(0, litStart) + quote + body + quote + code.substring(litEnd);
            return true;
        }

        if (!directive) {
            // Neither form yet. Null-clear is a no-op; otherwise insert fresh.
            if (newValue === null) return true;
            const literal = `{ ${formatStyleBodyKey(styleKey)}: ${formatStyleBodyValue(newValue)} }`;
            const result = updateElementProp(code, targetId, stateId, 'style', literal, 'expression');
            if (result) updated = result;
            return true;
        }

        if (!directive.exp || directive.exp.type !== NodeTypes.SIMPLE_EXPRESSION) {
            return true; // unparseable — leave as null
        }
        const body = directive.exp.content;
        const bodyStart = directive.exp.loc.start.offset;
        const bodyEnd = directive.exp.loc.end.offset;
        let parsed: ReturnType<typeof parseExpression>;
        try {
            parsed = parseExpression(body);
        } catch {
            return true; // unparseable
        }
        if (parsed.type !== 'ObjectExpression') return true;

        // Find existing property with matching key.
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
                // Remove. Trim the surrounding comma so the body stays valid
                // JS. Trailing comma preferred (matches `a, b, c` middle/last
                // removal); leading comma if this is the only property.
                let removeStart = bodyStart + prop.start;
                let removeEnd = bodyStart + prop.end;
                // Look for a trailing `,` (skip whitespace).
                let p = removeEnd;
                while (p < bodyEnd && /\s/.test(code[p])) p++;
                if (code[p] === ',') {
                    removeEnd = p + 1;
                    // Eat one trailing space to keep formatting tidy.
                    if (code[removeEnd] === ' ') removeEnd++;
                } else {
                    // No trailing comma, so this must be the last property. Eat
                    // the leading comma + whitespace instead.
                    let q = removeStart - 1;
                    while (q > bodyStart && /\s/.test(code[q])) q--;
                    if (code[q] === ',') {
                        removeStart = q;
                    } else {
                        // Only property, so leave `{}`. Trim back to body start
                        // so we collapse `{ color: 'red' }` → `{}`.
                        removeStart = bodyStart + 1;       // past `{`
                        removeEnd = bodyEnd - 1;           // before `}`
                    }
                }
                updated = code.substring(0, removeStart) + code.substring(removeEnd);
                return true;
            }
            // Replace the value span only.
            if (typeof prop.value.start !== 'number' || typeof prop.value.end !== 'number') return true;
            const valueAbsStart = bodyStart + prop.value.start;
            const valueAbsEnd = bodyStart + prop.value.end;
            const literal = formatStyleBodyValue(newValue);
            updated = code.substring(0, valueAbsStart) + literal + code.substring(valueAbsEnd);
            return true;
        }

        // Key not present. Null-clear is a no-op.
        if (newValue === null) return true;

        // Insert before the closing `}` of the body. If the body has any
        // existing properties, prefix with `, `; if it's empty (`{}` or
        // `{ }`), drop the comma. Either way leave a space inside the braces
        // so we emit `{ key: 'val' }` not `{key: 'val'}`.
        const closeBraceIdx = bodyEnd - 1;
        // Walk back over whitespace inside the body to find what's just
        // before `}`. If it's `{`, the body is effectively empty.
        let prev = closeBraceIdx - 1;
        while (prev > bodyStart && /\s/.test(code[prev])) prev--;
        const isEmptyBody = code[prev] === '{';
        const insertion = isEmptyBody
            ? ` ${formatStyleBodyKey(styleKey)}: ${formatStyleBodyValue(newValue)} `
            : `, ${formatStyleBodyKey(styleKey)}: ${formatStyleBodyValue(newValue)} `;
        // Insert just before the `}`.
        const insertPos = closeBraceIdx;
        // Trim trailing whitespace already sitting before `}` — we'll rebuild it.
        let trimEnd = closeBraceIdx;
        while (trimEnd > bodyStart && /\s/.test(code[trimEnd - 1])) trimEnd--;
        updated = code.substring(0, trimEnd) + insertion + code.substring(insertPos);
        return true;
    });
    return updated;
};

// --- Pid-keyed helpers (transitions + comments) ---------------------------
//
// Mirrors of `astUtils.getPidsInCode` / `getOutermostPid` / `parseTransitionProps`
// / `updateElementPropByPid`. These power transition source-element pinning
// and element-targeted comments — both keyed by data-pid so they survive
// element-id renumbering across edits.

/**
 * Walk every element in `code` and collect its `data-pid` value (when set).
 * Used by the comments tab to compute live-vs-orphaned and by the FrameBody
 * comment-pin layer to decide which dots have a corresponding source element.
 */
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

/**
 * Pid of the outermost rendered element. Used as the default
 * transition.fromElementPid when the user hasn't picked a specific element
 * (so the data-transition attribute still has somewhere to live).
 */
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

// Interactive-trigger detection: mirror of the React `getTriggerPid` heuristic.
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
    // Event bindings: `@click` / `v-on:click` / `@submit` parse as `on`
    // directives; a plain `onClick` would be an attribute.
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

// Filler words stripped from a transition label before matching. Mirror of
// the React `TRIGGER_LABEL_STOPWORDS`.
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

// Concatenated visible text of a Vue element's direct children, lowercased.
function elementText(el: ElementNode): string {
    return el.children
        .filter((c): c is typeof c & { content: string } =>
            c.type === NodeTypes.TEXT && typeof (c as { content?: unknown }).content === 'string')
        .map((c) => c.content)
        .join(' ')
        .toLowerCase();
}

/**
 * Vue mirror of `astUtils.getTriggerPid`: prefers the interactive element whose
 * visible text best matches `label`, else the first interactive element (button
 * / link / form control / `@click` binding), else the outermost element. Keeps
 * `data-transition` off the root wrapper and onto the control the user activates.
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
            // `>=` so that on a tie the last matching control wins; see the
            // React `getTriggerPid` for the rationale.
            if (score > 0 && score >= bestScore) {
                bestScore = score;
                best = cand;
            }
        }
        if (best) return best.pid;
    }
    return candidates[0].pid;
};

/**
 * For each element carrying both `data-pid` and `data-transition`, return
 * the (pid, transitionId) pair. Used by the transition migration pass and by
 * the on-load consistency check in ProjectContext.
 */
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
 * Add, update, or remove a static attribute on the element identified by
 * `pid`. `newValue === null` removes the attribute. Returns the new code or
 * null if nothing changed. Vue analog of `astUtils.updateElementPropByPid`.
 *
 * Only handles plain string-valued static attributes, which is sufficient for
 * the `data-transition` use case that is the only caller. Doesn't write
 * directives (`:foo`, `@click`, `v-if`) since those don't make sense as
 * transition / comment markers.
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
                // Remove the attribute. Consume one leading whitespace so we
                // don't leave a double space behind.
                let start = existing.loc.start.offset;
                const end = existing.loc.end.offset;
                if (start > 0 && /\s/.test(code[start - 1])) start--;
                edit = { start, end, text: '' };
            } else {
                const quoted = `"${String(newValue).replace(/"/g, '&quot;')}"`;
                if (existing.value) {
                    // Replace the literal value (loc covers the value including quotes).
                    edit = {
                        start: existing.value.loc.start.offset,
                        end: existing.value.loc.end.offset,
                        text: quoted,
                    };
                } else {
                    // Bare attribute (no value): replace the whole attr with name=value.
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
 * Editor-side ban check for a Vue template's embedded JS expressions.
 * Walks the @vue/compiler-dom AST for INTERPOLATION (`{{ ... }}`) and
 * DIRECTIVE (`:foo="..."` / `@click="..."`) nodes; parses each
 * `SIMPLE_EXPRESSION.content` with @babel/parser, then walks for banned
 * globals + member patterns. Writes the first hit to `parseErrorStore`
 * with kind `banned-identifier`; the iframe gate substitutes a safe
 * placeholder so untrusted code never reaches the Vue runtime.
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
                    // Skip unparsable expressions; the browser would
                    // surface that at render time.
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
 * Replace an element's static `class` attribute — the Vue counterpart of
 * `updateElementClassName` in astUtils.
 *
 * Refuses (returns null) when the element's class is a binding (`:class` or
 * `v-bind:class`) whose value is computed at runtime: there is nothing static
 * to rewrite, and overwriting it with a literal would drop the logic. Mirrors
 * how `getStyleObjectEntries` already treats a non-literal `:style`.
 *
 * The refusal reads the `bound` flag rather than probing for particular
 * spellings, so `v-bind:class` and any other form that resolves to the same
 * prop are covered by one check.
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
