import React from 'react';

// Shared panel-tab button. Used by the right properties panel
// (Properties / Components / Comments) and the left sidebar
// (Details / Agents) so the two panels share one navigation idiom:
// a quiet underline tab — label only, no pill — where the active tab
// carries a 2px accent underline that sits on the strip's shared bottom
// rule. An optional trailing count chip is shown when `count` is passed
// (only the Comments tab does).
export const TabButton: React.FC<{
    active: boolean;
    onClick: () => void;
    children: React.ReactNode;
    count?: number;
}> = ({ active, onClick, children, count }) => (
    <button
        onClick={onClick}
        style={{
            padding: 'var(--space-1-5) 0',
            background: 'transparent',
            color: active ? 'var(--text-0)' : 'var(--text-3)',
            border: 'none',
            borderBottom: `2px solid ${active ? 'var(--accent)' : 'transparent'}`,
            marginBottom: -1,
            cursor: 'pointer',
            fontSize: 'var(--fs-sm)',
            fontWeight: active ? 600 : 500,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 'var(--space-1-5)',
            transition: 'color 0.15s ease, border-color 0.15s ease',
        }}
    >
        {children}
        {count !== undefined && count > 0 && (
            <span style={{
                fontSize: 'var(--fs-2xs)',
                fontWeight: 'var(--fw-semibold)',
                fontVariantNumeric: 'tabular-nums',
                background: active ? 'var(--accent)' : 'var(--ink-2)',
                color: active ? 'var(--accent-on)' : 'var(--text-2)',
                border: `1px solid ${active ? 'var(--accent)' : 'var(--border-muted)'}`,
                borderRadius: 'var(--r-chip)',
                padding: '0.0625rem var(--space-1-5)',
            }}>{count}</span>
        )}
    </button>
);
