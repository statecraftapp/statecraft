// Canvas-bundle sticky-notes layer. The color palette is shared with the
// editor's PropertiesPanel via `src/utils/stickyNoteColors.ts`.
import React, { useEffect, useRef, useState } from 'react';
import { shallowEqual, useProjectSelector } from './contexts/CanvasProjectContext';
import { StickyNote } from '../types';
import { COLORS } from '../utils/stickyNoteColors';
import { runtimeConfig } from '../lib/runtimeConfig';
import {
    StickyNoteCard,
    StickyNoteResizeHandle,
    StickyNoteSignature,
    StickyNoteText,
    StickyNoteTextarea,
} from '../ui/Canvas/StickyNote';

interface Props {
    notes: StickyNote[];
    scale: number;
    isViewerMode: boolean;
}

export const StickyNotesLayer: React.FC<Props> = React.memo(({ notes, scale, isViewerMode }) => {
    const {
        updateStickyNote,
        removeStickyNote,
        selectedStickyNoteId,
        setSelectedStickyNoteId,
    } = useProjectSelector(
        (s) => ({
            updateStickyNote: s.updateStickyNote,
            removeStickyNote: s.removeStickyNote,
            selectedStickyNoteId: s.selectedStickyNoteId,
            setSelectedStickyNoteId: s.setSelectedStickyNoteId,
        }),
        shallowEqual,
    );
    const [editingId, setEditingId] = useState<string | null>(null);

    useEffect(() => {
        if (!selectedStickyNoteId) return;
        const onPointerDown = (e: PointerEvent) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest(`[data-sticky-note-id="${selectedStickyNoteId}"]`)) return;
            // Clicks on the sticky-note editor in the properties panel
            // should not deselect the note either.
            if (target?.closest('[data-sticky-note-editor]')) return;
            setSelectedStickyNoteId(null);
            setEditingId(null);
        };
        window.addEventListener('pointerdown', onPointerDown);
        return () => window.removeEventListener('pointerdown', onPointerDown);
    }, [selectedStickyNoteId, setSelectedStickyNoteId]);

    useEffect(() => {
        if (!selectedStickyNoteId || editingId) return;
        const onKey = (e: KeyboardEvent) => {
            const t = e.target;
            if (t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
            if (e.key === 'Backspace' || e.key === 'Delete') {
                e.preventDefault();
                removeStickyNote(selectedStickyNoteId);
                setSelectedStickyNoteId(null);
            } else if (e.key === 'Escape') {
                setSelectedStickyNoteId(null);
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [selectedStickyNoteId, editingId, removeStickyNote, setSelectedStickyNoteId]);

    return (
        <>
            {notes.map(note => (
                <StickyNoteView
                    key={note.id}
                    note={note}
                    scale={scale}
                    selected={selectedStickyNoteId === note.id}
                    editing={editingId === note.id}
                    isViewerMode={isViewerMode}
                    onSelect={() => setSelectedStickyNoteId(note.id)}
                    onStartEdit={() => { setSelectedStickyNoteId(note.id); setEditingId(note.id); }}
                    onEndEdit={() => setEditingId(null)}
                    onMove={(x, y) => updateStickyNote(note.id, { x, y })}
                    onResize={(width, height) => updateStickyNote(note.id, { width, height })}
                    onTextChange={(text) => updateStickyNote(note.id, { text })}
                />
            ))}
        </>
    );
});

interface ViewProps {
    note: StickyNote;
    scale: number;
    selected: boolean;
    editing: boolean;
    isViewerMode: boolean;
    onSelect: () => void;
    onStartEdit: () => void;
    onEndEdit: () => void;
    onMove: (x: number, y: number) => void;
    onResize: (width: number, height: number) => void;
    onTextChange: (text: string) => void;
}

const StickyNoteView: React.FC<ViewProps> = ({
    note, scale, selected, editing, isViewerMode,
    onSelect, onStartEdit, onEndEdit, onMove, onResize, onTextChange,
}) => {
    const palette = COLORS[note.color] ?? COLORS.yellow;
    const [dragPos, setDragPos] = useState<{ x: number; y: number } | null>(null);
    const [dragSize, setDragSize] = useState<{ width: number; height: number } | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    useEffect(() => {
        if (editing && textareaRef.current) {
            textareaRef.current.focus();
            textareaRef.current.select();
        }
    }, [editing]);

    const handlePointerDown = (e: React.PointerEvent) => {
        if (isViewerMode || editing) return;
        if ((e.target as HTMLElement).closest('[data-sticky-control]')) return;
        e.stopPropagation();
        onSelect();
        const startClientX = e.clientX;
        const startClientY = e.clientY;
        const startX = note.x;
        const startY = note.y;
        let moved = false;
        const onMoveEv = (ev: PointerEvent) => {
            const dx = (ev.clientX - startClientX) / scale;
            const dy = (ev.clientY - startClientY) / scale;
            if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
            setDragPos({ x: startX + dx, y: startY + dy });
        };
        const onUp = (ev: PointerEvent) => {
            window.removeEventListener('pointermove', onMoveEv);
            window.removeEventListener('pointerup', onUp);
            if (moved) {
                const dx = (ev.clientX - startClientX) / scale;
                const dy = (ev.clientY - startClientY) / scale;
                onMove(startX + dx, startY + dy);
            }
            setDragPos(null);
        };
        window.addEventListener('pointermove', onMoveEv);
        window.addEventListener('pointerup', onUp);
    };

    const handleResizeDown = (e: React.PointerEvent) => {
        if (isViewerMode) return;
        e.stopPropagation();
        e.preventDefault();
        const startX = e.clientX;
        const startY = e.clientY;
        const startW = note.width;
        const startH = note.height;
        const onMoveEv = (ev: PointerEvent) => {
            const dw = (ev.clientX - startX) / scale;
            const dh = (ev.clientY - startY) / scale;
            setDragSize({
                width: Math.max(80, startW + dw),
                height: Math.max(80, startH + dh),
            });
        };
        const onUp = (ev: PointerEvent) => {
            window.removeEventListener('pointermove', onMoveEv);
            window.removeEventListener('pointerup', onUp);
            const dw = (ev.clientX - startX) / scale;
            const dh = (ev.clientY - startY) / scale;
            onResize(Math.max(80, startW + dw), Math.max(80, startH + dh));
            setDragSize(null);
        };
        window.addEventListener('pointermove', onMoveEv);
        window.addEventListener('pointerup', onUp);
    };

    const x = dragPos?.x ?? note.x;
    const y = dragPos?.y ?? note.y;
    const width = dragSize?.width ?? note.width;
    const height = dragSize?.height ?? note.height;

    // Local mode has one user, so a signature would always name them.
    const signature =
        !runtimeConfig().localMode && note.showSignature && note.author ? note.author : null;

    return (
        <StickyNoteCard
            data-sticky-note-id={note.id}
            x={x}
            y={y}
            width={width}
            height={height}
            paper={palette.bg}
            edge={palette.border}
            selected={selected}
            editing={editing}
            onPointerDown={handlePointerDown}
            onDoubleClick={(e) => {
                if (isViewerMode) return;
                e.stopPropagation();
                onStartEdit();
            }}
        >
            {editing ? (
                <StickyNoteTextarea
                    ref={textareaRef}
                    value={note.text}
                    onChange={(e) => onTextChange(e.target.value)}
                    onBlur={onEndEdit}
                    onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                            e.preventDefault();
                            (e.target as HTMLTextAreaElement).blur();
                        }
                        e.stopPropagation();
                    }}
                />
            ) : (
                <StickyNoteText placeholder="Double-click to edit">{note.text}</StickyNoteText>
            )}
            {signature && !editing && <StickyNoteSignature>— {signature}</StickyNoteSignature>}
            {selected && !isViewerMode && (
                <StickyNoteResizeHandle data-sticky-control onPointerDown={handleResizeDown} />
            )}
        </StickyNoteCard>
    );
};
