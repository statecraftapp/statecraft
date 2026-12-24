/**
 * Reading and writing a CSS declaration list: the string inside a
 * `style="color: red; padding: 8px"` attribute.
 *
 * Framework-neutral. It knows nothing about the Vue AST, only about CSS text.
 * `vueAstUtils.getStyleObjectEntries` / `updateStyleObjectProperty` splice its
 * output back into the attribute's quoted slot, the same way they splice a
 * `:style="{ ... }"` object body.
 *
 * There is no CSS parser dependency here. A declaration list is `name: value`
 * pairs separated by `;`, and the only real subtlety is that neither separator
 * is meaningful inside parentheses (`rgb(0, 0, 0)`, `url(data:…;base64,…)`) or
 * inside a quoted string (`font-family: 'a;b'`). Both functions below apply
 * that one rule.
 */

export interface CssDeclaration {
    /** Property name as written, e.g. `min-width`. Lowercased, trimmed. */
    prop: string;
    /** Value as written, trimmed. Not unquoted: `'Inter', sans-serif` stays whole. */
    value: string;
    /** Span of the whole declaration within the input, excluding separators. */
    start: number;
    end: number;
    /** Span of just the value, so a write can replace it and leave the name alone. */
    valueStart: number;
    valueEnd: number;
}

/**
 * Split a declaration list at top-level `;` and return one entry per
 * well-formed `name: value` pair. Malformed fragments (no colon, empty name,
 * empty value) are skipped rather than guessed at. They survive byte-for-byte,
 * because `upsertDeclaration` only ever edits spans this function reported.
 */
export const parseDeclarations = (css: string): CssDeclaration[] => {
    const out: CssDeclaration[] = [];
    let depth = 0;
    let quote: string | null = null;
    let segStart = 0;

    const flush = (segEnd: number) => {
        const raw = css.slice(segStart, segEnd);
        if (raw.trim() === '') return;
        // The colon that separates name from value is the first one at depth 0
        // and outside quotes. `background: url(a:b)` must not split at `a:b`.
        let d = 0;
        let q: string | null = null;
        let colon = -1;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (q) {
                if (ch === q && raw[i - 1] !== '\\') q = null;
                continue;
            }
            if (ch === '"' || ch === "'") { q = ch; continue; }
            if (ch === '(') { d++; continue; }
            if (ch === ')') { if (d > 0) d--; continue; }
            if (ch === ':' && d === 0) { colon = i; break; }
        }
        if (colon === -1) return;

        const nameRaw = raw.slice(0, colon);
        const valueRaw = raw.slice(colon + 1);
        const name = nameRaw.trim();
        const value = valueRaw.trim();
        if (name === '' || value === '') return;

        const declStart = segStart + nameRaw.indexOf(name);
        const valueStart = segStart + colon + 1 + valueRaw.indexOf(value);
        out.push({
            prop: name.startsWith('--') ? name : name.toLowerCase(),
            value,
            start: declStart,
            end: valueStart + value.length,
            valueStart,
            valueEnd: valueStart + value.length,
        });
    };

    for (let i = 0; i < css.length; i++) {
        const ch = css[i];
        if (quote) {
            if (ch === quote && css[i - 1] !== '\\') quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '(') { depth++; continue; }
        if (ch === ')') { if (depth > 0) depth--; continue; }
        if (ch === ';' && depth === 0) {
            flush(i);
            segStart = i + 1;
        }
    }
    flush(css.length);
    return out;
};

/** Read a declaration list as `prop → value`, last wins (CSS's own rule). */
export const declarationMap = (css: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const d of parseDeclarations(css)) out[d.prop] = d.value;
    return out;
};

/**
 * Add, replace, or remove one declaration, editing the input by span so
 * everything the author wrote around it (spacing, comments, ordering)
 * survives. Pass `value = null` to remove.
 *
 * Removing the last declaration returns `''` rather than dropping the
 * attribute; the caller owns that decision, and leaving `style=""` matches
 * what the `:style` writer already does with `:style="{}"`.
 */
export const upsertDeclaration = (
    css: string,
    cssName: string,
    value: string | null,
): string => {
    const decls = parseDeclarations(css);
    // Last wins on a duplicate, so that's the one an edit has to land on.
    let target: CssDeclaration | null = null;
    for (const d of decls) if (d.prop === cssName) target = d;

    if (target) {
        if (value === null) {
            // Remove the declaration and exactly one adjacent separator, so we
            // never leave `;;` or a leading `; `. Prefer the trailing one.
            let removeStart = target.start;
            let removeEnd = target.end;
            let p = removeEnd;
            while (p < css.length && /\s/.test(css[p])) p++;
            if (css[p] === ';') {
                removeEnd = p + 1;
                if (css[removeEnd] === ' ') removeEnd++;
            } else {
                let q = removeStart - 1;
                while (q >= 0 && /\s/.test(css[q])) q--;
                if (css[q] === ';') removeStart = q;
            }
            return (css.slice(0, removeStart) + css.slice(removeEnd)).trim();
        }
        return css.slice(0, target.valueStart) + value + css.slice(target.valueEnd);
    }

    if (value === null) return css;

    // Append. Reuse the list's own trailing semicolon if it has one, so a
    // source authored `color: red;` stays consistently terminated.
    const trimmed = css.trimEnd();
    if (trimmed === '') return `${cssName}: ${value}`;
    const sep = trimmed.endsWith(';') ? ' ' : '; ';
    return `${trimmed}${sep}${cssName}: ${value}`;
};
