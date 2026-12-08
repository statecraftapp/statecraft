// Canvas-side capture layer for dropping/pasting image files onto the canvas
// (issue #198).
//
// Native drag-drop and clipboard-paste fire INSIDE the cross-origin canvas
// iframe, which has no Convex auth and can't upload anything. So this hook
// catches the `File`, ships it up to the editor over the command port
// (`request-image-upload`), and waits for the editor to upload it and reply
// with a ready-to-insert `<img>` snippet (`image-upload-result`). The snippet
// then commits through `commitSnippetAtTarget` — the exact same drop machinery
// the component palette uses (intra-frame / cross-frame / empty-canvas-spawns-
// a-frame).
//
// Native DnD (`dragover`/`drop`/`paste`) is a disjoint event family from the
// canvas's pointer-based drag, so there's no collision with frame/element drag.
// The sandbox (`allow-scripts allow-same-origin`) does not block reading
// `dataTransfer.files` / `clipboardData`.

import { useEffect, useRef } from 'react';
import { useProject } from './contexts/CanvasProjectContext';
import { subscribeCanvasPortsCanvasSide } from '../bridge/canvasBridge';
import {
    onPortMessage,
    postOnPort,
    type CommandPortMessage,
    type RequestImageUploadCommand,
    type ImageUploadResultCommand,
} from '../bridge/protocol';
import {
    findStateFrameAtPoint,
    clientToCanvas,
    setCanvasDropPreview,
    getStateFrame,
    commitSnippetAtTarget,
    markImagePasteHandled,
    type CommitTarget,
} from '../utils/canvasDragRegistry';
import { showHint } from '../utils/transientHintStore';

// Where a pending upload will land once its result returns. The frame is held
// by id (not the live API object) so it re-resolves correctly across the async
// upload gap — a frame may unmount/re-register meanwhile. `canvasTarget` is
// always a viable fallback point: if the target frame is gone by the time the
// upload returns, we spawn a fresh frame there instead of silently dropping the
// (already-recorded, quota-consuming) image.
interface PendingDrop {
    frameId: string | null;
    target: CommitTarget | null;
    canvasTarget: { x: number; y: number } | null;
}

export function useImageDrop(): void {
    const { addFrame, isReadOnly, isVue, enteredFrameId, activeStateId } = useProject();

    const depsRef = useRef({ addFrame, isReadOnly, isVue, enteredFrameId, activeStateId });
    depsRef.current = { addFrame, isReadOnly, isVue, enteredFrameId, activeStateId };

    // requestId → drop target, resolved at drop/paste time and consumed on result.
    const pendingRef = useRef<Map<string, PendingDrop>>(new Map());
    // Frame currently showing a drop indicator during a drag-over.
    const hoverFrameRef = useRef<ReturnType<typeof findStateFrameAtPoint>>(null);

    useEffect(() => {
        const portRef: { current: MessagePort | null } = { current: null };

        const measure = (file: File): Promise<{ w: number | null; h: number | null }> =>
            new Promise((resolve) => {
                const url = URL.createObjectURL(file);
                const img = new Image();
                img.onload = () => {
                    URL.revokeObjectURL(url);
                    resolve({ w: img.naturalWidth || null, h: img.naturalHeight || null });
                };
                img.onerror = () => {
                    URL.revokeObjectURL(url);
                    resolve({ w: null, h: null });
                };
                img.src = url;
            });

        const clearIndicator = () => {
            hoverFrameRef.current?.setIndicator(null);
            hoverFrameRef.current = null;
            setCanvasDropPreview(null);
        };

        // dragover/drop carry no File metadata, but `types` reports 'Files' when
        // OS files are being dragged — enough to know to take over.
        const isFileDrag = (dt: DataTransfer | null): boolean =>
            !!dt && Array.from(dt.types).includes('Files');

        const onDragOver = (e: DragEvent) => {
            if (!isFileDrag(e.dataTransfer)) return;
            // Cancel the browser default for ANY file drag — otherwise the drop
            // (below) falls through to the browser opening the file, replacing
            // the canvas iframe. Must happen before the read-only bail.
            e.preventDefault();
            if (depsRef.current.isReadOnly) {
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                clearIndicator();
                return;
            }
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';

            const frame = findStateFrameAtPoint(e.clientX, e.clientY);
            if (frame !== hoverFrameRef.current) {
                hoverFrameRef.current?.setIndicator(null);
                hoverFrameRef.current = frame;
            }
            if (!frame) {
                // Empty canvas → drop spawns a new frame. Show a plain dashed
                // placeholder box at the cursor (no URL yet to render, and a
                // framework-specific snippet would break in the other runtime,
                // so empty `code` renders just the ghost box).
                const pt = clientToCanvas(e.clientX, e.clientY);
                if (pt) setCanvasDropPreview({ x: pt.x, y: pt.y, width: 240, height: 160, code: '' });
                else setCanvasDropPreview(null);
                return;
            }
            setCanvasDropPreview(null);
            const slot = frame.resolveExternalDropSlot?.(e.clientX, e.clientY) ?? null;
            if (!slot) {
                frame.setIndicator(null);
                return;
            }
            frame.setIndicator({ rect: slot.indicatorRect, position: slot.position, valid: true, axis: slot.axis });
        };

        const onDragLeave = (e: DragEvent) => {
            // Fires for inner-element boundaries too; only clear when the pointer
            // has actually left the document (no related target).
            if (e.relatedTarget) return;
            clearIndicator();
        };

        const dispatchUpload = async (file: File, pending: PendingDrop) => {
            const port = portRef.current;
            if (!port) return;
            const { w, h } = await measure(file);
            const requestId =
                typeof crypto !== 'undefined' && crypto.randomUUID
                    ? crypto.randomUUID()
                    : `img-${Date.now()}-${Math.random().toString(36).slice(2)}`;
            pendingRef.current.set(requestId, pending);
            const msg: RequestImageUploadCommand = {
                kind: 'request-image-upload',
                requestId,
                file,
                fileName: file.name || 'image',
                mime: file.type,
                naturalWidth: w,
                naturalHeight: h,
            };
            // The File is structured-CLONED across the port — never transferred.
            postOnPort<CommandPortMessage>(port, msg);
        };

        // Stagger empty-canvas multi-file drops so new frames don't stack exactly.
        const dispatchAll = (files: File[], base: PendingDrop) => {
            files.forEach((file, i) => {
                let pending = base;
                if (!base.frameId && base.canvasTarget) {
                    pending = { ...base, canvasTarget: { x: base.canvasTarget.x + i * 24, y: base.canvasTarget.y + i * 24 } };
                }
                void dispatchUpload(file, pending);
            });
        };

        const onDrop = (e: DragEvent) => {
            // Cancel the browser default for ANY file drag first (even read-only
            // or non-image) — an un-cancelled file drop navigates the iframe to
            // the file and blanks the canvas.
            if (!isFileDrag(e.dataTransfer)) return;
            e.preventDefault();
            clearIndicator();
            if (depsRef.current.isReadOnly) return;

            const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'));
            if (files.length === 0) {
                // A non-image file (PDF/zip/folder) or a tab-drag with no File —
                // nothing to place, but we already stopped the navigation.
                showHint('Only image files can be dropped onto the canvas.');
                return;
            }

            // Canvas point under the cursor is the drop target for an empty-canvas
            // drop AND the fallback if a targeted frame vanishes mid-upload.
            const canvasTarget = clientToCanvas(e.clientX, e.clientY);
            const frame = findStateFrameAtPoint(e.clientX, e.clientY);
            let base: PendingDrop;
            if (frame) {
                const slot = frame.resolveExternalDropSlot?.(e.clientX, e.clientY) ?? null;
                base = {
                    frameId: frame.stateId,
                    target: slot ? { kind: slot.kind, targetId: slot.targetId, position: slot.position } : null,
                    canvasTarget,
                };
            } else {
                base = { frameId: null, target: null, canvasTarget };
            }
            dispatchAll(files, base);
        };

        const onPaste = (e: ClipboardEvent) => {
            if (depsRef.current.isReadOnly) return;
            const items = e.clipboardData?.items;
            if (!items) return;
            const files: File[] = [];
            for (const item of Array.from(items)) {
                if (item.kind === 'file' && item.type.startsWith('image/')) {
                    const f = item.getAsFile();
                    if (f) files.push(f);
                }
            }
            // Not an image paste (plain text / internal element copy) — let the
            // canvas's own Cmd-V element-paste keydown handler deal with it.
            if (files.length === 0) return;
            e.preventDefault();
            // Tell the keydown element-paste (deferred a frame) to stand down, so
            // an image paste doesn't ALSO re-paste a stale copied element (#198).
            markImagePasteHandled();

            // No pointer position → target the entered/active frame, else a new
            // frame at viewport center. The viewport-center point is also the
            // fallback if the targeted frame vanishes during upload.
            const canvasTarget = clientToCanvas(window.innerWidth / 2, window.innerHeight / 2);
            const frameId = depsRef.current.enteredFrameId || depsRef.current.activeStateId || null;
            const frame = frameId ? getStateFrame(frameId) : null;
            let base: PendingDrop;
            if (frame) {
                const rootId = frame.getRootElementId();
                const empty = !frame.getCode()?.trim();
                const target: CommitTarget | null = empty
                    ? { kind: 'replace-empty', targetId: rootId ?? '', position: 'inside' }
                    : rootId
                        ? { kind: 'normal', targetId: rootId, position: 'inside' }
                        : null;
                base = { frameId: frame.stateId, target, canvasTarget };
            } else {
                base = { frameId: null, target: null, canvasTarget };
            }
            dispatchAll(files, base);
        };

        const onResult = (cmd: ImageUploadResultCommand) => {
            const pending = pendingRef.current.get(cmd.requestId);
            if (!pending) return;
            pendingRef.current.delete(cmd.requestId);
            if (cmd.error || !cmd.snippet) {
                showHint(cmd.error || 'Could not add image.');
                return;
            }
            // Re-resolve the frame now (it may have unmounted/re-registered
            // during upload). If it's gone, `frame` is null and
            // commitSnippetAtTarget falls back to spawning a fresh frame at the
            // stashed canvasTarget — so a recorded image is never silently lost.
            const frame = pending.frameId ? getStateFrame(pending.frameId) : null;
            const committed = commitSnippetAtTarget({
                snippet: cmd.snippet,
                isVue: depsRef.current.isVue,
                frame,
                target: frame ? pending.target : null,
                canvasTarget: pending.canvasTarget,
                addFrame: depsRef.current.addFrame,
            });
            if (!committed) showHint('Could not place the image — please try again.');
        };

        window.addEventListener('dragover', onDragOver);
        window.addEventListener('dragleave', onDragLeave);
        window.addEventListener('drop', onDrop);
        window.addEventListener('paste', onPaste);

        let stopPort: (() => void) | null = null;
        const unsub = subscribeCanvasPortsCanvasSide((ports) => {
            stopPort?.();
            stopPort = null;
            portRef.current = ports?.commandPort ?? null;
            if (!ports) return;
            stopPort = onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
                if (msg.kind === 'image-upload-result') onResult(msg);
            });
        });

        return () => {
            window.removeEventListener('dragover', onDragOver);
            window.removeEventListener('dragleave', onDragLeave);
            window.removeEventListener('drop', onDrop);
            window.removeEventListener('paste', onPaste);
            stopPort?.();
            unsub();
            clearIndicator();
        };
    }, []);
}
