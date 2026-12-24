import { useEffect, useState } from 'react';
import { Spinner } from '../ui';

/** Matches the opacity transition below; the overlay unmounts once it ends. */
const FADE_MS = 200;

interface CanvasLoadingOverlayProps {
    hidden?: boolean;
    label?: string;
}

export function CanvasLoadingOverlay({ hidden = false, label = 'Preparing canvas…' }: CanvasLoadingOverlayProps) {
    // Fade out, then leave the DOM entirely. A permanently-mounted overlay at
    // `opacity: 0` keeps its label in the page's text content and its spinner
    // keyframes running for the life of the page — which is what made a Play
    // page that had long since rendered still read as "Preparing preview…" to
    // anything probing the document (issue #264).
    const [present, setPresent] = useState(!hidden);
    useEffect(() => {
        if (!hidden) {
            setPresent(true);
            return;
        }
        const t = setTimeout(() => setPresent(false), FADE_MS);
        return () => clearTimeout(t);
    }, [hidden]);

    if (hidden && !present) return null;

    return (
        <div
            // Stable hook for harnesses (scripts/shoot.mjs) that need to know
            // the frame has been revealed; its absence is the ready signal.
            data-sc="loading-overlay"
            aria-hidden={hidden}
            style={{
                position: 'absolute',
                inset: 0,
                zIndex: 500,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 'var(--space-3)',
                backgroundColor: 'var(--ink-0)',
                color: 'var(--text-2)',
                fontSize: 'var(--fs-sm)',
                opacity: hidden ? 0 : 1,
                pointerEvents: hidden ? 'none' : 'auto',
                transition: `opacity ${FADE_MS}ms ease`,
            }}
        >
            <Spinner size={16} />
            <span>{label}</span>
        </div>
    );
}
