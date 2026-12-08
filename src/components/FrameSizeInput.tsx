import React, { useState, useRef, useEffect } from 'react';
import { MenuItem } from '../ui';
import { Anchor, AnchoredPanel, DimensionInput } from '../ui/Inspector/Inspector';

export interface FrameSizePreset {
    label: string;
    value: number | 'auto';
}

interface FrameSizeInputProps {
    /** Single-letter prefix shown in the field ("W" / "H"). */
    dim: 'W' | 'H';
    value: number | 'auto';
    presets: FrameSizePreset[];
    /** Width allows the responsive 'auto' keyword; height does not. */
    allowAuto?: boolean;
    /** Floor any typed number to this (matches the corner-resize minimum). */
    min?: number;
    title?: string;
    /** Show a "Mixed" placeholder instead of a value (e.g. a global picker
        over states with differing sizes). Typing / picking a preset applies
        to all and clears the mixed state. */
    mixed?: boolean;
    /** Stretch to fill the parent's width instead of the compact fixed width
        used in the frame header. */
    fullWidth?: boolean;
    /** Line the preset menu up with the field's right edge, for a field at
        the right of a narrow container. */
    menuAlign?: 'start' | 'end';
    onChange: (value: number | 'auto') => void;
}

const formatValue = (v: number | 'auto'): string => (v === 'auto' ? 'auto' : String(v));

/**
 * Free-text size field with a preset dropdown (issue #51). Type any value —
 * a number, or `auto` for width — or pick a common screen size from the menu
 * that opens on focus. Empty / non-numeric / below-minimum input clamps to
 * `min` on commit, the same floor drag-resize enforces.
 */
export const FrameSizeInput: React.FC<FrameSizeInputProps> = ({
    dim, value, presets, allowAuto = false, min = 200, title, mixed = false, fullWidth = false, menuAlign = 'start', onChange,
}) => {
    const [text, setText] = useState(mixed ? '' : formatValue(value));
    const [focused, setFocused] = useState(false);
    const [open, setOpen] = useState(false);
    const wrapRef = useRef<HTMLDivElement>(null);

    // Reflect external changes (e.g. drag-resize) only while the user isn't
    // mid-edit, so typing is never clobbered. When mixed, leave the field
    // blank so the "Mixed" placeholder shows through.
    useEffect(() => {
        if (!focused) setText(mixed ? '' : formatValue(value));
    }, [value, focused, mixed]);

    useEffect(() => {
        if (!open) return;
        const onDocDown = (e: MouseEvent) => {
            if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
                setOpen(false);
            }
        };
        document.addEventListener('mousedown', onDocDown);
        return () => document.removeEventListener('mousedown', onDocDown);
    }, [open]);

    const commit = (raw: string) => {
        const t = raw.trim().toLowerCase();
        if (allowAuto && t === 'auto') {
            onChange('auto');
            setText('auto');
            return;
        }
        const n = parseInt(t.replace(/px$/, ''), 10);
        const next = Number.isFinite(n) ? Math.max(min, n) : min;
        onChange(next);
        setText(String(next));
    };

    const selectPreset = (v: number | 'auto') => {
        onChange(v);
        setText(formatValue(v));
        setOpen(false);
    };

    return (
        <Anchor ref={wrapRef} fullWidth={fullWidth}>
            <DimensionInput
                prefix={dim}
                fullWidth={fullWidth}
                value={text}
                title={title}
                placeholder={mixed ? 'Mixed' : undefined}
                onToggleMenu={() => setOpen(o => !o)}
                onChange={(e) => setText(e.target.value)}
                onFocus={(e) => { setFocused(true); setOpen(true); e.target.select(); }}
                onBlur={() => { setFocused(false); commit(text); }}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                        commit(text);
                        setOpen(false);
                        (e.target as HTMLInputElement).blur();
                    } else if (e.key === 'Escape') {
                        setText(formatValue(value));
                        setOpen(false);
                        (e.target as HTMLInputElement).blur();
                    }
                }}
            />
            {open && (
                <AnchoredPanel align={menuAlign}>
                    {presets.map(opt => {
                        const selected = !mixed && formatValue(opt.value) === formatValue(value);
                        return (
                            <MenuItem
                                key={String(opt.value)}
                                // The current size keeps the row's hover fill.
                                data-highlighted={selected ? '' : undefined}
                                onMouseDown={(e) => { e.preventDefault(); selectPreset(opt.value); }}
                                trailing={opt.value === 'auto' ? 'Auto' : opt.value + 'px'}
                            >
                                {opt.label}
                            </MenuItem>
                        );
                    })}
                </AnchoredPanel>
            )}
        </Anchor>
    );
};
