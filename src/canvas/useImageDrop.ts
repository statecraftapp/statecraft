// Canvas-side handler for image drag-and-drop and clipboard paste.
// Ships the `File` to the editor over `commandPort` (`request-image-upload`)
// since the cross-origin canvas has no Backend auth, then commits the returned
// `<img>` snippet via `commitSnippetAtTarget`.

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
import { IFRAME_PASTE_EVENT, type IframePasteEvent } from '../utils/externalPaste';

// Target captured at drop/paste time. Holds `frameId` rather than the live
// frame object so it re-resolves after the async upload, falling back to
// `canvasTarget` if the frame unmounted in the meantime.
interface PendingDrop {
    frameId: string | null;
    target: CommitTarget | null;
    canvasTarget: { x: number; y: number } | null;
}

export function useImageDrop(): void {
    const { addFrame, isReadOnly, isVue, enteredFrameId, activeStateId } = useProject();

    const depsRef = useRef({ addFrame, isReadOnly, isVue, enteredFrameId, activeStateId });
    depsRef.current = { addFrame, isReadOnly, isVue, enteredFrameId, activeStateId };

    // requestId -> drop target, resolved at drop/paste time.
    const pendingRef = useRef<Map<string, PendingDrop>>(new Map());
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

        // `dragover` doesn't expose File objects, only `types` containing `'Files'`.
        const isFileDrag = (dt: DataTransfer | null): boolean =>
            !!dt && Array.from(dt.types).includes('Files');

        const onDragOver = (e: DragEvent) => {
            if (!isFileDrag(e.dataTransfer)) return;
            // Prevent default on any file drag before the read-only check so the browser doesn't navigate to the file.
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
                // Empty canvas: show a ghost drop box (empty `code` avoids framework-specific markup).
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
            // Only clear when leaving the document (ignore child element boundaries).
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
            // Structured-cloned across the port (Blobs are not transferable).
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
            // Cancel default navigation for any file drop, even when read-only or non-image.
            if (!isFileDrag(e.dataTransfer)) return;
            e.preventDefault();
            clearIndicator();
            if (depsRef.current.isReadOnly) return;

            const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'));
            if (files.length === 0) {
                showHint('Only image files can be dropped onto the canvas.');
                return;
            }

            // Used for empty-canvas drops and as fallback if the target frame unmounts mid-upload.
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

        const handleImageFiles = (files: File[]): boolean => {
            if (depsRef.current.isReadOnly) return false;
            const imageFiles = files.filter((f) => f.type.startsWith('image/'));
            if (imageFiles.length === 0) return false;
            // Suppress element/external-text paste handlers so a stale copied element isn't also pasted.
            markImagePasteHandled();

            // Target the entered/active frame, or spawn a new frame at viewport center.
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
            dispatchAll(imageFiles, base);
            return true;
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
            if (handleImageFiles(files)) {
                e.preventDefault();
            }
        };

        const onIframePaste = (e: Event) => {
            const detail = (e as IframePasteEvent).detail;
            if (!detail?.files?.length) return;
            handleImageFiles(detail.files);
        };

        const onResult = (cmd: ImageUploadResultCommand) => {
            const pending = pendingRef.current.get(cmd.requestId);
            if (!pending) return;
            pendingRef.current.delete(cmd.requestId);
            if (cmd.error || !cmd.snippet) {
                showHint(cmd.error || 'Could not add image.');
                return;
            }
            // Re-resolve frame after async upload; if gone, commitSnippetAtTarget falls back to canvasTarget.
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
        window.addEventListener(IFRAME_PASTE_EVENT, onIframePaste);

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
            window.removeEventListener(IFRAME_PASTE_EVENT, onIframePaste);
            stopPort?.();
            unsub();
            clearIndicator();
        };
    }, []);
}
