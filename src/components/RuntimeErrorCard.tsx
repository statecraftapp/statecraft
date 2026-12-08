import React from 'react';
import type { ResolveErrorHint } from '../adapters/resolver';
import { Callout, CodeBlock, Disclosure, Stack, Text } from '../ui';

interface RuntimeErrorCardProps {
    message: string;
    hint?: ResolveErrorHint;
    // The component name extracted from the error (e.g. "Card" from
    // "Card is not defined"). Used to lead the title when present so the
    // user sees *which* thing is broken before reading the fine print.
    offendingComponent?: string | null;
}

// Renders in place of the broken LivePreview: on the canvas, on Play routes and
// in the admin design system. Sits centred in the space the state would fill.
export const RuntimeErrorCard: React.FC<RuntimeErrorCardProps> = ({ message, hint, offendingComponent }) => {
    const title = offendingComponent
        ? `\`<${offendingComponent}>\` cannot render`
        : "This state cannot render";

    return (
        <Stack minHeight="100%" justify="center">
            <Callout
                tone="error"
                size="sm"
                title={title}
                note={
                    <Stack gap={2}>
                        {hint && (
                            <Stack gap={1}>
                                <Text weight="medium" tone="primary">{hint.title}</Text>
                                <Text lineHeight="normal">{hint.suggestion}</Text>
                            </Stack>
                        )}
                        <Disclosure summary="Technical details">
                            <CodeBlock wrap>{message}</CodeBlock>
                        </Disclosure>
                    </Stack>
                }
            />
        </Stack>
    );
};
