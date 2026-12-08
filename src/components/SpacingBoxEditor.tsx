import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
    ArrowUpIcon,
    ArrowRightIcon,
    ArrowDownIcon,
    ArrowLeftIcon,
} from '@radix-ui/react-icons';
import { PropSchema, LengthToken } from '../types/designSystem';
import { CssPropertyDef, unquoteStyleValueSource } from '../utils/cssProperties';
import { LengthInput } from './LengthInput';
import { Checkbox, Stack } from '../ui';
import {
    BreakpointTabs,
    ChipRow,
    FieldGrid,
    PropertyRow,
    TokenChip,
    ToggleIconButton,
} from '../ui/Inspector/Inspector';
import {
    BreakpointEntry,
    parseBreakpointObject,
    serializeBreakpointObject,
} from '../utils/responsiveProps';

// Component-prop names that map 1:1 onto a box-model side. Axis props (px,
// py, mx, my) and shorthand-only props (p, m) are not absorbed by this
// widget: axis props have no axis-scoped cell, and shorthands are scalar
// values the widget can't split into 4 editable sides. Those stay in the
// component-props list.
const ABSORBED_PROP_NAMES: ReadonlySet<string> = new Set([
    'pt', 'pr', 'pb', 'pl',
    'mt', 'mr', 'mb', 'ml',
]);

const PROP_TO_STYLE_KEY: Record<string, string> = {
    p: 'padding',
    pt: 'paddingTop',
    pr: 'paddingRight',
    pb: 'paddingBottom',
    pl: 'paddingLeft',
    m: 'margin',
    mt: 'marginTop',
    mr: 'marginRight',
    mb: 'marginBottom',
    ml: 'marginLeft',
};

const STYLE_KEY_TO_PROP: Record<string, string> = Object.fromEntries(
    Object.entries(PROP_TO_STYLE_KEY).map(([propName, styleKey]) => [styleKey, propName]),
);

// Map side-specific style keys to their shorthand parent + index in the
// CSS shorthand value order (top, right, bottom, left).
const SIDE_KEY_TO_SHORTHAND: Record<string, { shorthand: string; sideIndex: 0 | 1 | 2 | 3 }> = {
    paddingTop: { shorthand: 'padding', sideIndex: 0 },
    paddingRight: { shorthand: 'padding', sideIndex: 1 },
    paddingBottom: { shorthand: 'padding', sideIndex: 2 },
    paddingLeft: { shorthand: 'padding', sideIndex: 3 },
    marginTop: { shorthand: 'margin', sideIndex: 0 },
    marginRight: { shorthand: 'margin', sideIndex: 1 },
    marginBottom: { shorthand: 'margin', sideIndex: 2 },
    marginLeft: { shorthand: 'margin', sideIndex: 3 },
};

const PADDING_SIDE_KEYS = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'];
const MARGIN_SIDE_KEYS = ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'];

// Split a CSS shorthand value into its 4 side values, following the
// standard 1/2/3/4-token expansion rules. Returns null if the value can't
// be split cleanly (e.g. fewer than 1 token or more than 4 top-level
// tokens; `calc(...)` and other parenthesised values count as one token).
export function parseSpacingShorthand(value: string): [string, string, string, string] | null {
    const tokens: string[] = [];
    let depth = 0;
    let current = '';
    for (const ch of value) {
        if (ch === '(') { depth++; current += ch; }
        else if (ch === ')') { depth--; current += ch; }
        else if (depth === 0 && /\s/.test(ch)) {
            if (current) { tokens.push(current); current = ''; }
        } else {
            current += ch;
        }
    }
    if (current) tokens.push(current);

    if (tokens.length === 1) return [tokens[0], tokens[0], tokens[0], tokens[0]];
    if (tokens.length === 2) return [tokens[0], tokens[1], tokens[0], tokens[1]];
    if (tokens.length === 3) return [tokens[0], tokens[1], tokens[2], tokens[1]];
    if (tokens.length === 4) return [tokens[0], tokens[1], tokens[2], tokens[3]];
    return null;
}

// Used by PropertiesPanel to partition `allProps`. Absorbed schemas are
// hidden from the regular props list because this widget covers them.
export function isAbsorbedSpacingSchema(s: PropSchema): boolean {
    if (!ABSORBED_PROP_NAMES.has(s.name)) return false;
    if (s.type === 'string') return true;
    if (s.type === 'token' && s.tokenKind === 'spacing') return true;
    return false;
}

// Used by PropertiesPanel to partition the CSS spacing defs out of the
// layout group so they can be passed into this widget instead.
const CSS_SPACING_STYLE_KEYS: ReadonlySet<string> = new Set(Object.keys(STYLE_KEY_TO_PROP));
export function isCssSpacingDef(def: CssPropertyDef): boolean {
    return CSS_SPACING_STYLE_KEYS.has(def.styleKey);
}

type ExtractedProps = Record<string, { value: unknown; type: 'string' | 'number' | 'boolean' | 'expression' }>;

type PropWriteType = 'string' | 'expression' | 'boolean' | 'number';

interface SpacingBoxProps {
    // Component-prop side
    spacingSchemas: PropSchema[];
    elementProps: ExtractedProps;
    breakpoints: LengthToken[];
    onPropChange: (name: string, value: string, type: PropWriteType) => void;
    onPropClear: (name: string) => void;
    // Atomic multi-prop writer, needed when one axis edit (e.g. compact
    // "vertical") writes two side props (`pt` + `pb`) in one tick. Sequential
    // onPropChange calls would race on the shared working source. Mirrors
    // onCssChangeMany on the CSS side. `value: null` clears the prop.
    onPropChangeMany: (
        updates: Array<{ name: string; value: string | null; type: PropWriteType }>,
    ) => void;

    // CSS side
    cssDefs: CssPropertyDef[];
    styleEntries: Record<string, string>;
    computedValues: Record<string, string>;
    onCssChange: (styleKey: string, value: string) => void;
    onCssChangeMany: (updates: Array<{ styleKey: string; value: string | null }>) => void;

    // Shared
    lengthTokens: LengthToken[];
    // Identity of the selected element; resets the per-section compact/expanded
    // override when the selection changes.
    elementId?: string | null;
}

type CellRole = 'top' | 'right' | 'bottom' | 'left';
type SideCells = Record<CellRole, CellContext>;
type SectionMode = 'compact' | 'expanded';

export const SpacingBox: React.FC<SpacingBoxProps> = ({
    spacingSchemas,
    elementProps,
    breakpoints,
    onPropChange,
    onPropClear,
    onPropChangeMany,
    cssDefs,
    styleEntries,
    computedValues,
    onCssChange,
    onCssChangeMany,
    lengthTokens,
    elementId,
}) => {
    const schemaByName = useMemo(() => {
        const map = new Map<string, PropSchema>();
        for (const s of spacingSchemas) map.set(s.name, s);
        return map;
    }, [spacingSchemas]);

    const defByStyleKey = useMemo(() => {
        const map = new Map<string, CssPropertyDef>();
        for (const d of cssDefs) map.set(d.styleKey, d);
        return map;
    }, [cssDefs]);

    // A breakpoint tab strip only makes sense when at least one cell writes
    // to a responsive prop. Pure-CSS spacing isn't responsive at this layer.
    const anyResponsive = spacingSchemas.some(s => s.responsive === true);
    const baseName = breakpoints[0]?.name ?? null;
    const showBreakpointTabs = anyResponsive && baseName !== null && breakpoints.length > 0;
    const [activeBreakpoint, setActiveBreakpoint] = useState<string>(baseName ?? '');

    useEffect(() => {
        if (baseName && !breakpoints.some(bp => bp.name === activeBreakpoint)) {
            setActiveBreakpoint(baseName);
        }
    }, [baseName, breakpoints, activeBreakpoint]);

    // Per-section compact/expanded override. Null means derive it from
    // symmetry (asymmetric sides auto-expand so existing values stay visible).
    // Reset whenever the selected element changes.
    const [modeOverride, setModeOverride] = useState<{ padding?: SectionMode; margin?: SectionMode }>({});
    useEffect(() => {
        setModeOverride({});
    }, [elementId]);

    // Resolve what each cell should read/write, given the current schema.
    const resolveCell = (styleKey: string): CellContext => {
        const propName = STYLE_KEY_TO_PROP[styleKey];
        const schema = propName ? schemaByName.get(propName) ?? null : null;
        const def = defByStyleKey.get(styleKey) ?? null;
        if (schema) {
            return {
                enabled: true,
                target: 'prop',
                propName: schema.name,
                schema,
                isResponsive: schema.responsive === true && baseName !== null,
                tokenKind: schema.type === 'token' ? schema.tokenKind ?? null : null,
                styleKey,
                cssName: def?.cssName ?? '',
                label: def?.label ?? schema.label ?? styleKey,
            };
        }
        if (def) {
            return {
                enabled: true,
                target: 'css',
                styleKey,
                cssName: def.cssName,
                label: def.label,
                aliasName: null,
            };
        }
        return { enabled: false, styleKey };
    };

    // Read the displayed value for a cell. For prop targets, responsive
    // props parse the breakpoint object and return the active tab's value;
    // non-responsive just return the raw prop value. CSS targets read the
    // declared style entry.
    const readCell = (ctx: CellContext): CellRead => {
        if (!ctx.enabled) return { declared: '', placeholder: '', hasDeclared: false, source: 'none' };
        if (ctx.target === 'prop') {
            const data = elementProps[ctx.propName];
            if (!data) {
                // If no prop set but the computed style shows something, use
                // that as a muted placeholder so users can tell Radix/etc.
                // defaulted.
                const placeholder = computedValues[ctx.cssName] || '';
                return { declared: '', placeholder, hasDeclared: false, source: 'none' };
            }
            const raw = String(data.value);
            if (ctx.isResponsive && data.type === 'expression') {
                const parsed = parseBreakpointObject(raw);
                if (parsed) {
                    const entry = parsed[activeBreakpoint];
                    return {
                        declared: entry?.raw ?? '',
                        placeholder: '',
                        hasDeclared: !!entry?.raw,
                        source: entry?.raw ? 'direct' : 'none',
                    };
                }
            }
            if (ctx.isResponsive && activeBreakpoint !== baseName && data.type !== 'expression') {
                return { declared: '', placeholder: `= ${raw}`, hasDeclared: false, source: 'none' };
            }
            return {
                declared: raw,
                placeholder: '',
                hasDeclared: raw !== '',
                source: raw !== '' ? 'direct' : 'none',
            };
        }
        // CSS target. Cascade: direct declaration > shorthand parse >
        // computed value (as a placeholder). Showing shorthand-parsed values
        // in the side cells lets users immediately see the effect of a
        // shorthand like `margin: "2rem auto"` rather than an empty row.
        const declaredSrc = styleEntries[ctx.styleKey];
        const direct = declaredSrc !== undefined ? unquoteStyleValueSource(declaredSrc) : '';
        if (direct !== '') {
            return { declared: direct, placeholder: '', hasDeclared: true, source: 'direct' };
        }
        const shorthandEntry = SIDE_KEY_TO_SHORTHAND[ctx.styleKey];
        if (shorthandEntry) {
            const shorthandSrc = styleEntries[shorthandEntry.shorthand];
            if (shorthandSrc !== undefined) {
                const shorthandValue = unquoteStyleValueSource(shorthandSrc);
                const parts = parseSpacingShorthand(shorthandValue);
                if (parts) {
                    return {
                        declared: parts[shorthandEntry.sideIndex],
                        placeholder: '',
                        hasDeclared: true,
                        source: 'shorthand',
                    };
                }
            }
        }
        const placeholder = computedValues[ctx.cssName] || '—';
        return { declared: '', placeholder, hasDeclared: false, source: 'none' };
    };

    // Compute the prop write for a single side without applying it. Returns
    // `{ name, value, type }` (value `null` = clear). Pulled out of writeCell
    // so an axis edit can compute two side writes and hand them to
    // onPropChangeMany atomically.
    const computePropWrite = (
        ctx: Extract<CellContext, { enabled: true; target: 'prop' }>,
        next: string,
    ): { name: string; value: string | null; type: PropWriteType } => {
        const trimmed = next.trim();
        if (ctx.isResponsive) {
            const data = elementProps[ctx.propName];
            let current: Record<string, BreakpointEntry> = {};
            if (data) {
                const raw = String(data.value);
                if (data.type === 'expression') {
                    const parsed = parseBreakpointObject(raw);
                    if (parsed) current = parsed;
                    else if (raw !== '') current = { [baseName!]: { raw, type: 'expression' } };
                } else if (raw !== '') {
                    current = {
                        [baseName!]: {
                            raw,
                            type: data.type as Exclude<BreakpointEntry['type'], 'expression'>,
                        },
                    };
                }
            }
            const nextMap = { ...current };
            if (trimmed === '') delete nextMap[activeBreakpoint];
            else nextMap[activeBreakpoint] = { raw: trimmed, type: 'string' };

            const keys = Object.keys(nextMap);
            if (keys.length === 0) {
                return { name: ctx.propName, value: null, type: 'string' };
            }
            if (keys.length === 1 && keys[0] === baseName) {
                const only = nextMap[baseName!];
                return {
                    name: ctx.propName,
                    value: only.raw,
                    type: only.type === 'string' ? 'string' : 'expression',
                };
            }
            return { name: ctx.propName, value: serializeBreakpointObject(nextMap), type: 'expression' };
        }
        if (trimmed === '') return { name: ctx.propName, value: null, type: 'string' };
        return { name: ctx.propName, value: trimmed, type: 'string' };
    };

    // Write `next` into one or more CSS side keys atomically. When the
    // matching shorthand (`padding` / `margin`) is declared on the style
    // object, writing a side while the shorthand coexists yields a messy
    // style (`{ margin: "2rem auto", marginTop: "3rem" }`). Expand the
    // shorthand into 4 explicit side declarations, override the target
    // side(s), drop the shorthand, and apply in one onCssChangeMany call.
    const writeCssSides = (styleKeys: string[], next: string) => {
        if (styleKeys.length === 0) return;
        const trimmed = next.trim();
        const valueOrNull = trimmed === '' ? null : trimmed;
        const shorthandEntry = SIDE_KEY_TO_SHORTHAND[styleKeys[0]];
        if (shorthandEntry) {
            const shorthandSrc = styleEntries[shorthandEntry.shorthand];
            if (shorthandSrc !== undefined) {
                const shorthandValue = unquoteStyleValueSource(shorthandSrc);
                const parts = parseSpacingShorthand(shorthandValue);
                if (parts) {
                    const sideKeys = shorthandEntry.shorthand === 'padding' ? PADDING_SIDE_KEYS : MARGIN_SIDE_KEYS;
                    const targetSet = new Set(styleKeys);
                    const updates: Array<{ styleKey: string; value: string | null }> = [];
                    for (let i = 0; i < 4; i++) {
                        const key = sideKeys[i];
                        if (targetSet.has(key)) {
                            updates.push({ styleKey: key, value: valueOrNull });
                        } else if (styleEntries[key] === undefined) {
                            // Only fill in sides that weren't already declared
                            // directly; a direct side override stays as-is.
                            updates.push({ styleKey: key, value: parts[i] });
                        }
                    }
                    updates.push({ styleKey: shorthandEntry.shorthand, value: null });
                    onCssChangeMany(updates);
                    return;
                }
            }
        }
        // No shorthand to expand. One key takes a single write; multiple keys
        // are batched so they don't race.
        if (styleKeys.length === 1) {
            onCssChange(styleKeys[0], trimmed);
        } else {
            onCssChangeMany(styleKeys.map(styleKey => ({ styleKey, value: valueOrNull })));
        }
    };

    // Write the same value into every cell of a field (1 cell for an
    // expanded side, 2 for a compact axis). Prop-backed and CSS-backed cells
    // are applied through their respective atomic writers. In practice a
    // field's cells are homogeneous (a side is prop-backed or CSS-backed for
    // the whole property), so this never produces a cross-target write.
    const writeField = (cells: CellContext[], next: string) => {
        const enabled = cells.filter((c): c is Extract<CellContext, { enabled: true }> => c.enabled);
        if (enabled.length === 0) return;
        const propCtxs = enabled.filter(
            (c): c is Extract<CellContext, { enabled: true; target: 'prop' }> => c.target === 'prop',
        );
        const cssKeys = enabled.filter(c => c.target === 'css').map(c => c.styleKey);

        if (propCtxs.length > 0) {
            const writes = propCtxs.map(c => computePropWrite(c, next));
            if (writes.length === 1) {
                const w = writes[0];
                if (w.value === null) onPropClear(w.name);
                else onPropChange(w.name, w.value, w.type);
            } else {
                onPropChangeMany(writes);
            }
        }
        if (cssKeys.length > 0) {
            writeCssSides(cssKeys, next);
        }
    };

    const marginCells: SideCells = {
        top: resolveCell('marginTop'),
        right: resolveCell('marginRight'),
        bottom: resolveCell('marginBottom'),
        left: resolveCell('marginLeft'),
    };
    const paddingCells: SideCells = {
        top: resolveCell('paddingTop'),
        right: resolveCell('paddingRight'),
        bottom: resolveCell('paddingBottom'),
        left: resolveCell('paddingLeft'),
    };

    // A side's "display" value: its declared value, or empty when nothing is
    // set directly. Drives both the Mixed check and auto-expand.
    const sideDisplay = (ctx: CellContext): string => {
        const r = readCell(ctx);
        return r.hasDeclared ? r.declared : '';
    };

    // Combine a field's cells into a single read. Equal cells give that value,
    // mixed cells give a "Mixed" placeholder, and nothing set gives the
    // computed-style placeholder.
    const readField = (cells: CellContext[]): FieldRead => {
        const enabled = cells.filter(c => c.enabled);
        if (enabled.length === 0) return { value: '', placeholder: '', mixed: false, source: 'none' };
        const reads = enabled.map(c => readCell(c));
        const display = reads.map(r => (r.hasDeclared ? r.declared : ''));
        const allSame = display.every(d => d === display[0]);
        if (!allSame) return { value: '', placeholder: 'Mixed', mixed: true, source: 'direct' };
        if (display[0] !== '') {
            return { value: display[0], placeholder: '', mixed: false, source: reads[0].source };
        }
        return { value: '', placeholder: reads[0].placeholder, mixed: false, source: 'none' };
    };

    const isAsymmetric = (cells: SideCells): boolean =>
        sideDisplay(cells.top) !== sideDisplay(cells.bottom) ||
        sideDisplay(cells.left) !== sideDisplay(cells.right);

    const effectiveMode = (kind: 'padding' | 'margin', cells: SideCells): SectionMode =>
        modeOverride[kind] ?? (isAsymmetric(cells) ? 'expanded' : 'compact');

    // Track the focused field so the shared token-chip row knows where to
    // write. We hold the focused field's write closure in a ref (set on
    // focus, kept alive across the chip's preventDefault'd mousedown).
    const [focusedKey, setFocusedKey] = useState<string | null>(null);
    const focusedFieldRef = useRef<{ writeToken: (token: LengthToken) => void } | null>(null);

    // Token picks on a prop-backed spacing field use the token name
    // (Radix `p="3"`); CSS picks use the token value.
    const makeTokenWriter = (cells: CellContext[]) => (token: LengthToken) => {
        const first = cells.find(c => c.enabled) as Extract<CellContext, { enabled: true }> | undefined;
        const useName = !!first && first.target === 'prop' && first.tokenKind === 'spacing';
        writeField(cells, useName ? token.name : token.value);
    };

    const handleChipPick = (token: LengthToken) => {
        focusedFieldRef.current?.writeToken(token);
    };

    // Inline overflow / box-sizing toggles. State reflects the inline
    // declaration only (this widget edits inline styles rather than the
    // computed cascade): checked when the style object declares the target
    // value.
    const overflowValue = unquoteStyleValueSource(styleEntries['overflow']);
    const boxSizingValue = unquoteStyleValueSource(styleEntries['boxSizing']);
    const clipChecked = overflowValue === 'hidden';
    const borderBoxChecked = boxSizingValue === 'border-box';

    // Breakpoint-dot logic: a tab gets a dot when any responsive prop has a
    // value for that breakpoint.
    const bpHasAnyValue = (bpName: string): boolean => {
        for (const schema of spacingSchemas) {
            if (schema.responsive !== true) continue;
            const data = elementProps[schema.name];
            if (!data) continue;
            const raw = String(data.value);
            if (data.type === 'expression') {
                const parsed = parseBreakpointObject(raw);
                if (parsed && parsed[bpName]?.raw) return true;
                if (!parsed && bpName === baseName && raw !== '') return true;
            } else if (raw !== '' && bpName === baseName) {
                return true;
            }
        }
        return false;
    };

    const renderSection = (kind: 'padding' | 'margin', cells: SideCells) => {
        const mode = effectiveMode(kind, cells);
        const fields: SpacingFieldDef[] =
            mode === 'compact'
                ? [
                      { key: `${kind}:y`, icon: <AxisVerticalIcon />, title: `${cap(kind)} top & bottom`, cells: [cells.top, cells.bottom] },
                      { key: `${kind}:x`, icon: <AxisHorizontalIcon />, title: `${cap(kind)} left & right`, cells: [cells.left, cells.right] },
                  ]
                : [
                      { key: `${kind}:top`, icon: <ArrowUpIcon />, title: `${cap(kind)} top`, cells: [cells.top] },
                      { key: `${kind}:right`, icon: <ArrowRightIcon />, title: `${cap(kind)} right`, cells: [cells.right] },
                      { key: `${kind}:bottom`, icon: <ArrowDownIcon />, title: `${cap(kind)} bottom`, cells: [cells.bottom] },
                      { key: `${kind}:left`, icon: <ArrowLeftIcon />, title: `${cap(kind)} left`, cells: [cells.left] },
                  ];

        const toggle = () =>
            setModeOverride(prev => ({ ...prev, [kind]: mode === 'compact' ? 'expanded' : 'compact' }));

        return (
            <PropertyRow
                label={cap(kind)}
                gap={1.5}
                action={
                    <ToggleIconButton
                        size="sm"
                        tone="tint"
                        label={mode === 'expanded' ? 'Collapse to vertical / horizontal' : 'Expand to all four sides'}
                        pressed={mode === 'expanded'}
                        onClick={toggle}
                    >
                        <FourSidesIcon />
                    </ToggleIconButton>
                }
            >
                <FieldGrid>
                    {fields.map(field => {
                        const read = readField(field.cells);
                        return (
                            <Stack key={field.key} title={field.title} minWidth={0}>
                                <LengthInput
                                    value={read.value}
                                    placeholder={read.mixed ? 'Mixed' : read.placeholder || '0'}
                                    prefixIcon={field.icon}
                                    onFocus={() => {
                                        setFocusedKey(field.key);
                                        focusedFieldRef.current = { writeToken: makeTokenWriter(field.cells) };
                                    }}
                                    onBlur={() => {
                                        setFocusedKey(null);
                                        focusedFieldRef.current = null;
                                    }}
                                    onCommit={value => writeField(field.cells, value)}
                                    // Tighter than the full-width length rows so two
                                    // (or four) fit per row; the icon sits closer in.
                                    compact
                                />
                            </Stack>
                        );
                    })}
                </FieldGrid>
            </PropertyRow>
        );
    };

    return (
        <Stack gap={3}>
            {showBreakpointTabs && (
                <BreakpointTabs
                    value={activeBreakpoint}
                    onChange={setActiveBreakpoint}
                    breakpoints={breakpoints.map(bp => ({
                        name: bp.name,
                        title: `${bp.name}${bp.value ? ` (${bp.value})` : ''}`,
                        marked: bp.name !== activeBreakpoint && bpHasAnyValue(bp.name),
                    }))}
                />
            )}

            {renderSection('padding', paddingCells)}

            <ToggleRow
                label="Clip content"
                title="overflow: hidden — clip anything overflowing this element"
                checked={clipChecked}
                onChange={() => onCssChange('overflow', clipChecked ? '' : 'hidden')}
            />

            {renderSection('margin', marginCells)}

            <ToggleRow
                label="Border box"
                title="box-sizing: border-box — include padding & border inside width/height"
                checked={borderBoxChecked}
                onChange={() => onCssChange('boxSizing', borderBoxChecked ? '' : 'border-box')}
            />

            {lengthTokens.length > 0 && (
                <ChipRow
                    onMouseDown={e => e.preventDefault()}
                    dimmed={!focusedKey}
                    title={focusedKey ? 'Click a token to set the focused field' : 'Focus a field to use tokens'}
                >
                    {lengthTokens.map(token => (
                        <TokenChip
                            key={`${token.name}-${token.value}`}
                            disabled={!focusedKey}
                            title={`${token.name} — ${token.value}`}
                            onClick={() => handleChipPick(token)}
                        >
                            {token.name}
                        </TokenChip>
                    ))}
                </ChipRow>
            )}
        </Stack>
    );
};

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

type CellContext =
    | { enabled: false; styleKey: string }
    | {
          enabled: true;
          target: 'prop';
          propName: string;
          schema: PropSchema;
          isResponsive: boolean;
          tokenKind: string | null;
          styleKey: string;
          cssName: string;
          label: string;
      }
    | {
          enabled: true;
          target: 'css';
          styleKey: string;
          cssName: string;
          label: string;
          aliasName: string | null;
      };

type CellRead = {
    declared: string;
    placeholder: string;
    hasDeclared: boolean;
    // `shorthand` when the displayed value was derived from a CSS shorthand
    // (e.g. side cell read from `margin: "2rem auto"`). Lets the field render
    // it semi-muted so users can tell it is not a direct side declaration.
    source: 'direct' | 'shorthand' | 'none';
};

type FieldRead = {
    value: string;
    placeholder: string;
    mixed: boolean;
    source: 'direct' | 'shorthand' | 'none';
};

interface SpacingFieldDef {
    key: string;
    icon: React.ReactNode;
    title: string;
    cells: CellContext[];
}

const ToggleRow: React.FC<{
    label: string;
    title: string;
    checked: boolean;
    onChange: () => void;
}> = ({ label, title, checked, onChange }) => (
    // The tooltip covers the whole row, as it did when the row was the label.
    <span title={title}>
        <Checkbox label={label} checked={checked} onChange={onChange} />
    </span>
);

// --- Inline glyphs (currentColor) -------------------------------------------

// Vertical axis: top & bottom bars with an up/down arrow between them.
const AxisVerticalIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
        <line x1="3" y1="3" x2="13" y2="3" />
        <line x1="3" y1="13" x2="13" y2="13" />
        <line x1="8" y1="5.5" x2="8" y2="10.5" />
        <path d="M6.6 7 L8 5.5 L9.4 7" />
        <path d="M6.6 9 L8 10.5 L9.4 9" />
    </svg>
);

// Horizontal axis: left & right bars with a left/right arrow between them.
const AxisHorizontalIcon: React.FC = () => (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
        <line x1="3" y1="3" x2="3" y2="13" />
        <line x1="13" y1="3" x2="13" y2="13" />
        <line x1="5.5" y1="8" x2="10.5" y2="8" />
        <path d="M7 6.6 L5.5 8 L7 9.4" />
        <path d="M9 6.6 L10.5 8 L9 9.4" />
    </svg>
);

// Detached-corner square: the "expand to four sides" affordance.
const FourSidesIcon: React.FC = () => (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 6 L3 3 L6 3" />
        <path d="M10 3 L13 3 L13 6" />
        <path d="M13 10 L13 13 L10 13" />
        <path d="M6 13 L3 13 L3 10" />
    </svg>
);
