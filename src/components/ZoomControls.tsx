import React from 'react';
import { CanvasTransform } from '../hooks/useCanvasTransform';

interface ZoomControlsProps {
    transform: CanvasTransform;
    onZoomIn: () => void;
    onZoomOut: () => void;
    onReset: () => void;
    onFit: () => void;
}

export const ZoomControls: React.FC<ZoomControlsProps> = ({
    transform,
    onZoomIn,
    onZoomOut,
    onReset,
    onFit,
}) => {
    const pct = Math.round(transform.scale * 100);

    return (
        <div
            style={{
                position: 'absolute',
                bottom: '0.75rem',
                left: '0.75rem',
                zIndex: 6,
                display: 'flex',
                alignItems: 'center',
                gap: 'var(--space-0-5)',
                background: 'var(--color-surface)',
                border: '1px solid var(--gray-6)',
                borderRadius: 'var(--radius-2)',
                padding: 'var(--space-0-5)',
                fontSize: 'var(--fs-xs)',
                userSelect: 'none',
            }}
        >
            <button
                onClick={onZoomOut}
                title="Zoom out (Cmd -)"
                style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: 'var(--space-1) var(--space-1-5)',
                    color: 'inherit',
                    borderRadius: 'var(--radius-1)',
                    display: 'flex',
                    alignItems: 'center',
                }}
            >
                &minus;
            </button>
            <button
                onClick={onReset}
                title="Reset zoom (Cmd 0)"
                style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: 'var(--space-1) var(--space-1-5)',
                    color: 'inherit',
                    minWidth: '3.5em',
                    textAlign: 'center',
                    borderRadius: 'var(--radius-1)',
                }}
            >
                {pct}%
            </button>
            <button
                onClick={onZoomIn}
                title="Zoom in (Cmd +)"
                style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: 'var(--space-1) var(--space-1-5)',
                    color: 'inherit',
                    borderRadius: 'var(--radius-1)',
                    display: 'flex',
                    alignItems: 'center',
                }}
            >
                +
            </button>
            <div style={{ width: 1, height: 16, background: 'var(--gray-6)' }} />
            <button
                onClick={onFit}
                title="Zoom to fit (Cmd 1)"
                style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: 'var(--space-1) var(--space-1-5)',
                    color: 'inherit',
                    borderRadius: 'var(--radius-1)',
                    fontSize: 'var(--fs-2xs)',
                }}
            >
                Fit
            </button>
        </div>
    );
};
