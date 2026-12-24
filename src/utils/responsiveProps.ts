// Responsive prop-value parsing / serialization.
//
// Responsive props accept either a scalar value (`p="4"`) or an object literal
// whose keys match declared breakpoint names (`p={{ initial: "4", md: "8" }}`).
// The editor treats the first declared breakpoint as the implicit base, so
// assigning only that breakpoint collapses back to scalar form on save.

export type BreakpointValueType = 'string' | 'number' | 'boolean' | 'expression';
export type BreakpointEntry = { raw: string; type: BreakpointValueType };

/**
 * Parses an object-literal source like `{ initial: "4", md: "8" }` into a
 * breakpoint-keyed map. Returns null for anything else. Callers treat null as
 * "scalar value, goes into the base breakpoint slot".
 *
 * It avoids a full JSX parse by hand-walking a small, well-defined subset:
 * key-value pairs separated by top-level commas, with values that are either
 * string literals, numbers, booleans, or raw expressions copied verbatim. It
 * tracks paren/brace/bracket depth and string boundaries so `{ sx: { ... } }`
 * and `{ fn: (a, b) => a+b }` in value position don't split incorrectly.
 */
export function parseBreakpointObject(src: string): Record<string, BreakpointEntry> | null {
    const trimmed = src.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
    const inner = trimmed.slice(1, -1);

    const entries: string[] = [];
    let depth = 0;
    let current = '';
    let inString: '"' | "'" | '`' | null = null;
    for (let i = 0; i < inner.length; i++) {
        const c = inner[i];
        const prev = i > 0 ? inner[i - 1] : '';
        if (inString) {
            current += c;
            if (c === inString && prev !== '\\') inString = null;
        } else if (c === '"' || c === "'" || c === '`') {
            inString = c;
            current += c;
        } else if (c === '{' || c === '[' || c === '(') {
            depth++;
            current += c;
        } else if (c === '}' || c === ']' || c === ')') {
            depth--;
            current += c;
        } else if (c === ',' && depth === 0) {
            if (current.trim()) entries.push(current);
            current = '';
        } else {
            current += c;
        }
    }
    if (current.trim()) entries.push(current);

    const result: Record<string, BreakpointEntry> = {};
    for (const entry of entries) {
        const colonIdx = entry.indexOf(':');
        if (colonIdx === -1) return null;
        const keyRaw = entry.slice(0, colonIdx).trim();
        const key = /^['"].*['"]$/.test(keyRaw) ? keyRaw.slice(1, -1) : keyRaw;
        if (!/^[A-Za-z_][\w$]*$/.test(key)) return null;
        const valueSrc = entry.slice(colonIdx + 1).trim();

        let type: BreakpointValueType = 'expression';
        let raw = valueSrc;
        if (/^"([^"\\]|\\.)*"$/.test(valueSrc)) {
            type = 'string';
            raw = valueSrc.slice(1, -1).replace(/\\"/g, '"');
        } else if (/^'([^'\\]|\\.)*'$/.test(valueSrc)) {
            type = 'string';
            raw = valueSrc.slice(1, -1).replace(/\\'/g, "'");
        } else if (/^-?\d+(?:\.\d+)?$/.test(valueSrc)) {
            type = 'number';
            raw = valueSrc;
        } else if (valueSrc === 'true' || valueSrc === 'false') {
            type = 'boolean';
            raw = valueSrc;
        }
        result[key] = { raw, type };
    }
    return result;
}

export function serializeBreakpointObject(entries: Record<string, BreakpointEntry>): string {
    const parts: string[] = [];
    for (const [key, { raw, type }] of Object.entries(entries)) {
        if (raw === '') continue;
        if (type === 'string') {
            parts.push(`${key}: "${raw.replace(/"/g, '\\"')}"`);
        } else {
            parts.push(`${key}: ${raw}`);
        }
    }
    return `{ ${parts.join(', ')} }`;
}
