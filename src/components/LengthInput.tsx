import React, { useEffect, useState } from 'react';
import { Row } from '../ui';
import { InspectorInput, UnitSelect } from '../ui/Inspector/Inspector';

// Common CSS units we want one-click access to. Order matches the dropdown
// (px first because it's the most common literal; rem next for typography
// rhythms, then em, percent, viewport, ch, fr). Anything else the user can
// still type by hand — we detect "unknown unit" and fall through to plain
// text mode.
export const COMMON_LENGTH_UNITS = ['px', 'rem', 'em', '%', 'vh', 'vw', 'ch', 'fr'] as const;
type LengthUnit = (typeof COMMON_LENGTH_UNITS)[number];

const NUMBER_UNIT_RE = /^(-?\d*\.?\d+)\s*([a-zA-Z%]*)$/;

export type LengthParts =
    | { mode: 'split'; number: string; unit: string }
    | { mode: 'plain'; text: string };

export function parseLengthValue(value: string): LengthParts {
    const trimmed = value.trim();
    if (trimmed === '') return { mode: 'split', number: '', unit: '' };
    const m = trimmed.match(NUMBER_UNIT_RE);
    if (!m) return { mode: 'plain', text: trimmed };
    const num = m[1];
    const unit = m[2];
    // 0 with no unit is valid CSS — keep split mode so the dropdown still
    // shows the user's last choice.
    if (unit === '' || (COMMON_LENGTH_UNITS as readonly string[]).includes(unit)) {
        return { mode: 'split', number: num, unit };
    }
    return { mode: 'plain', text: trimmed };
}

interface LengthInputProps {
    value: string;
    placeholder?: string;
    prefixIcon?: React.ReactNode;
    /** Unit applied when the user types a bare number and commits. */
    defaultUnit?: LengthUnit;
    onCommit: (value: string) => void;
    /** Narrower unit dropdown and a tighter icon inset, so two or four fit per
        row (the cells in SpacingBoxEditor). */
    compact?: boolean;
    onFocus?: () => void;
    onBlur?: () => void;
    autoFocus?: boolean;
}

/**
 * Length-style input split into a numeric field + unit dropdown. If the
 * incoming value isn't `${number}${unit}` (e.g. `"auto"`, `"calc(...)"`,
 * `"min-content"`), it falls back to a single plain text input so users
 * can still type those freely.
 */
export const LengthInput: React.FC<LengthInputProps> = ({
    value,
    placeholder,
    prefixIcon,
    defaultUnit = 'px',
    onCommit,
    compact,
    onFocus,
    onBlur,
    autoFocus,
}) => {
    const parsed = parseLengthValue(value);

    // Local draft tracks the visible number text. Unit lives in its own
    // state so an empty value can still remember "user picked rem last
    // time" until they commit a number.
    const [numberDraft, setNumberDraft] = useState(
        parsed.mode === 'split' ? parsed.number : '',
    );
    const [unit, setUnit] = useState<string>(
        parsed.mode === 'split' ? parsed.unit || defaultUnit : defaultUnit,
    );
    const [plainDraft, setPlainDraft] = useState(
        parsed.mode === 'plain' ? parsed.text : '',
    );

    // Sync drafts when the underlying value changes from outside (token
    // pick, code edit, breakpoint switch). Don't overwrite a remembered
    // unit choice when value is empty — the dropdown should stay where
    // the user left it.
    useEffect(() => {
        if (parsed.mode === 'split') {
            setNumberDraft(parsed.number);
            if (parsed.unit) setUnit(parsed.unit);
            setPlainDraft('');
        } else {
            setPlainDraft(parsed.text);
            setNumberDraft('');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [value]);

    const commitFromSplit = (nextNumber: string, nextUnit: string) => {
        const trimmed = nextNumber.trim();
        if (trimmed === '') {
            if (value !== '') onCommit('');
            return;
        }
        // If the number field already contains a unit suffix (user typed
        // `12rem` themselves), respect it and update the dropdown.
        const inline = trimmed.match(NUMBER_UNIT_RE);
        if (inline && inline[2]) {
            const inlineUnit = inline[2];
            if (
                inlineUnit !== unit
                && (COMMON_LENGTH_UNITS as readonly string[]).includes(inlineUnit)
            ) {
                setUnit(inlineUnit);
            }
            const next = `${inline[1]}${inlineUnit}`;
            if (next !== value) onCommit(next);
            setNumberDraft(inline[1]);
            return;
        }
        const next = `${trimmed}${nextUnit}`;
        if (next !== value) onCommit(next);
    };

    const commitFromPlain = (text: string) => {
        const trimmed = text.trim();
        // If they typed something that now parses as a number+unit, swap
        // back into split mode by re-emitting the canonical form.
        const reparsed = parseLengthValue(trimmed);
        if (reparsed.mode === 'split' && reparsed.number !== '') {
            const nextUnit = reparsed.unit || unit || defaultUnit;
            const next = `${reparsed.number}${nextUnit}`;
            if (next !== value) onCommit(next);
            return;
        }
        if (trimmed !== value) onCommit(trimmed);
    };

    if (parsed.mode === 'plain') {
        return (
            <Row align="stretch" gap={1}>
                <InspectorInput
                    grow
                    icon={prefixIcon}
                    compact={compact}
                    muted={!value}
                    autoFocus={autoFocus}
                    placeholder={placeholder}
                    value={plainDraft}
                    onChange={(e) => setPlainDraft(e.target.value)}
                    onFocus={onFocus}
                    onBlur={() => {
                        commitFromPlain(plainDraft);
                        onBlur?.();
                    }}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    }}
                />
            </Row>
        );
    }

    return (
        <Row align="stretch" gap={1}>
            <InspectorInput
                grow
                icon={prefixIcon}
                compact={compact}
                muted={!value}
                inputMode="decimal"
                autoFocus={autoFocus}
                placeholder={placeholder}
                value={numberDraft}
                onChange={(e) => setNumberDraft(e.target.value)}
                onFocus={onFocus}
                onBlur={() => {
                    commitFromSplit(numberDraft, unit);
                    onBlur?.();
                }}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                }}
            />
            <UnitSelect
                compact={compact}
                value={(COMMON_LENGTH_UNITS as readonly string[]).includes(unit) ? unit : defaultUnit}
                onChange={(e) => {
                    const nextUnit = e.target.value;
                    setUnit(nextUnit);
                    // Only commit if we already have a number — picking a
                    // unit on an empty field shouldn't write anything.
                    if (numberDraft.trim() !== '') {
                        commitFromSplit(numberDraft, nextUnit);
                    }
                }}
                onFocus={onFocus}
                onBlur={onBlur}
                title="Unit"
            >
                {COMMON_LENGTH_UNITS.map((u) => (
                    <option key={u} value={u}>
                        {u}
                    </option>
                ))}
            </UnitSelect>
        </Row>
    );
};
