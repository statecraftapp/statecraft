import React, { useEffect, useRef, useState } from 'react';
import { CssPropertyDef, unquoteStyleValueSource } from '../utils/cssProperties';
import { LengthInput } from './LengthInput';
import { Button, Eyebrow, Row, Stack } from '../ui';
import { Anchor, AnchoredPanel, ConstraintToggle, PropertyRow } from '../ui/Inspector/Inspector';

// Style keys grouped into the two SizeRow widgets (one per dimension).
// Used by the parent panel to partition them out of the regular Layout
// rendering before passing the trio to a single SizeRow.
const WIDTH_STYLE_KEYS: ReadonlySet<string> = new Set(['width', 'minWidth', 'maxWidth']);
const HEIGHT_STYLE_KEYS: ReadonlySet<string> = new Set(['height', 'minHeight', 'maxHeight']);
export const SIZING_STYLE_KEYS: ReadonlySet<string> = new Set([
    ...WIDTH_STYLE_KEYS,
    ...HEIGHT_STYLE_KEYS,
]);

export function isSizingDef(def: CssPropertyDef): boolean {
    return SIZING_STYLE_KEYS.has(def.styleKey);
}

interface SizeRowProps {
    dim: 'width' | 'height';
    mainDef: CssPropertyDef;
    minDef: CssPropertyDef | null;
    maxDef: CssPropertyDef | null;
    iconRegistry: Record<string, React.ReactNode>;
    styleEntries: Record<string, string>;
    computedValues: Record<string, string>;
    onChange: (styleKey: string, value: string) => void;
}

export const SizeRow: React.FC<SizeRowProps> = ({
    dim,
    mainDef,
    minDef,
    maxDef,
    iconRegistry,
    styleEntries,
    computedValues,
    onChange,
}) => {
    const declaredOf = (key: string) => {
        const src = styleEntries[key];
        return src !== undefined ? unquoteStyleValueSource(src) : '';
    };

    const mainDeclared = declaredOf(mainDef.styleKey);
    const mainComputed = computedValues[mainDef.cssName] || '';
    const minDeclared = minDef ? declaredOf(minDef.styleKey) : '';
    const maxDeclared = maxDef ? declaredOf(maxDef.styleKey) : '';
    const hasMin = minDeclared !== '';
    const hasMax = maxDeclared !== '';

    const [openPopover, setOpenPopover] = useState<'min' | 'max' | null>(null);
    const containerRef = useRef<HTMLDivElement | null>(null);

    // Close on outside click or Escape so the popover doesn't trap focus.
    useEffect(() => {
        if (!openPopover) return;
        const handleDown = (e: MouseEvent) => {
            if (!containerRef.current?.contains(e.target as Node)) setOpenPopover(null);
        };
        const handleKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setOpenPopover(null);
        };
        document.addEventListener('mousedown', handleDown);
        document.addEventListener('keydown', handleKey);
        return () => {
            document.removeEventListener('mousedown', handleDown);
            document.removeEventListener('keydown', handleKey);
        };
    }, [openPopover]);

    const prefixIcon = mainDef.iconKey ? iconRegistry[mainDef.iconKey] : null;
    const placeholder = mainComputed || `Add ${mainDef.label.toLowerCase()}...`;

    return (
        <Anchor ref={containerRef}>
            <PropertyRow label={mainDef.label}>
                <Row align="stretch" gap={1}>
                    <Stack grow minWidth={0}>
                        <LengthInput
                            value={mainDeclared}
                            placeholder={placeholder}
                            prefixIcon={prefixIcon}
                            onCommit={value => onChange(mainDef.styleKey, value)}
                        />
                    </Stack>
                    {minDef && (
                        <ConstraintToggle
                            set={hasMin}
                            open={openPopover === 'min'}
                            onClick={() => setOpenPopover(openPopover === 'min' ? null : 'min')}
                            title={hasMin ? `min-${dim}: ${minDeclared}` : `Set min-${dim}`}
                        >
                            Min
                        </ConstraintToggle>
                    )}
                    {maxDef && (
                        <ConstraintToggle
                            set={hasMax}
                            open={openPopover === 'max'}
                            onClick={() => setOpenPopover(openPopover === 'max' ? null : 'max')}
                            title={hasMax ? `max-${dim}: ${maxDeclared}` : `Set max-${dim}`}
                        >
                            Max
                        </ConstraintToggle>
                    )}
                </Row>
            </PropertyRow>

            {openPopover === 'min' && minDef && (
                <ConstraintPopover
                    def={minDef}
                    declared={minDeclared}
                    placeholder={computedValues[minDef.cssName] || `Add ${minDef.label.toLowerCase()}...`}
                    onChange={value => onChange(minDef.styleKey, value)}
                    onClose={() => setOpenPopover(null)}
                />
            )}
            {openPopover === 'max' && maxDef && (
                <ConstraintPopover
                    def={maxDef}
                    declared={maxDeclared}
                    placeholder={computedValues[maxDef.cssName] || `Add ${maxDef.label.toLowerCase()}...`}
                    onChange={value => onChange(maxDef.styleKey, value)}
                    onClose={() => setOpenPopover(null)}
                />
            )}
        </Anchor>
    );
};

const ConstraintPopover: React.FC<{
    def: CssPropertyDef;
    declared: string;
    placeholder: string;
    onChange: (value: string) => void;
    onClose: () => void;
}> = ({ def, declared, placeholder, onChange, onClose }) => {
    const [draft, setDraft] = useState(declared);
    useEffect(() => { setDraft(declared); }, [declared]);

    return (
        <AnchoredPanel
            stretch
            // Stop the document mousedown listener (registered by SizeRow)
            // from closing us when the user interacts inside the popover.
            onMouseDown={e => e.stopPropagation()}
        >
            <Stack gap={1.5}>
                <Eyebrow>{def.label}</Eyebrow>
                <Row align="stretch" gap={1}>
                    <Stack grow minWidth={0}>
                        <LengthInput
                            value={draft}
                            placeholder={placeholder}
                            autoFocus
                            onCommit={value => {
                                setDraft(value);
                                if (value !== declared) onChange(value);
                            }}
                        />
                    </Stack>
                    {declared !== '' && (
                        <Button
                            size="sm"
                            onClick={() => {
                                setDraft('');
                                if (declared !== '') onChange('');
                                onClose();
                            }}
                            title={`Clear ${def.label.toLowerCase()}`}
                        >
                            Clear
                        </Button>
                    )}
                </Row>
            </Stack>
        </AnchoredPanel>
    );
};
