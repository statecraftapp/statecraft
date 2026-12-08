import React from 'react';
import type { AdapterStatus } from '../store/DesignSystemContext';
import { Callout, Card, CodeBlock, Disclosure, Stack, Text } from '../ui';

interface AdapterStatusCardProps {
    status: AdapterStatus;
    /**
     * When true, render a compact variant suited to inline previews (a snippet
     * thumbnail in the component picker, for example). Default layout is tuned
     * for full state-frame replacement.
     */
    compact?: boolean;
}

// Renders an error/pending/missing state in place of a preview when the
// active design system isn't actually ready. Never shown when status is
// `ready` or `none` — callers should render their real content in those
// cases.
export const AdapterStatusCard: React.FC<AdapterStatusCardProps> = ({ status, compact }) => {
    if (status.kind === 'ready' || status.kind === 'none') return null;

    let card: React.ReactNode;
    if (status.kind === 'pending') {
        card = (
            <Card tone="dashed" padding={compact ? 3 : 5}>
                <Text as="div" size={compact ? 'xs' : 'base'} tone="secondary" align="center">
                    Loading <strong>{status.name}</strong>…
                </Text>
            </Card>
        );
    } else if (status.kind === 'missing') {
        card = (
            <Callout
                tone="warning"
                size="sm"
                title="Design system not found"
                note={
                    <>
                        This project references <code>{status.requestedId}</code>, which is not in the
                        workspace. Pick a different design system in the sidebar, or restore the
                        original from the Design Systems page.
                    </>
                }
            />
        );
    } else {
        // kind === 'error'
        card = (
            <Callout
                tone="error"
                size="sm"
                title={<>{status.name} failed to load</>}
                note={
                    <Stack gap={2}>
                        {status.hint && (
                            <Stack gap={1}>
                                <Text as="div" weight="medium">{status.hint.title}</Text>
                                <Text as="div">{status.hint.suggestion}</Text>
                            </Stack>
                        )}
                        <Disclosure summary="Technical details">
                            <CodeBlock size={compact ? 'sm' : 'regular'} wrap>
                                {status.message}
                            </CodeBlock>
                        </Disclosure>
                    </Stack>
                }
            />
        );
    }

    // Full size fills the state frame it replaces; the card sits centred in it.
    if (compact) return <>{card}</>;
    return (
        <Stack minHeight="100%" justify="center">
            {card}
        </Stack>
    );
};
