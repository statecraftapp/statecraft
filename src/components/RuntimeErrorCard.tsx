import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ResolveErrorHint } from '../adapters/resolver';
import { Button, Callout, CodeBlock, Disclosure, Row, Stack, Text } from '../ui';
import {
    DEFAULT_VISIBLE_STACK_FRAMES,
    filterStackFrames,
    formatErrorForCopy,
    sanitizeComponentStack,
    sanitizeStack,
} from '../utils/stackTrace';

interface RuntimeErrorCardProps {
    message: string;
    hint?: ResolveErrorHint;
    // The component name extracted from the error (e.g. "Card" from
    // "Card is not defined"). Used to lead the title when present so the
    // user sees *which* thing is broken before reading the fine print.
    offendingComponent?: string | null;
    stack?: string | null;
    componentStack?: string | null;
}

// Renders in place of the broken LivePreview: on the canvas, on Play routes and
// in the admin design system. Sits centred in the space the state would fill.
export const RuntimeErrorCard: React.FC<RuntimeErrorCardProps> = ({
    message,
    hint,
    offendingComponent,
    stack,
    componentStack,
}) => {
    const [showFullStack, setShowFullStack] = useState(false);
    const [copied, setCopied] = useState(false);
    const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        return () => {
            if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        };
    }, []);

    const cleanStack = useMemo(() => sanitizeStack(stack), [stack]);
    const cleanComponentStack = useMemo(
        () => sanitizeComponentStack(componentStack),
        [componentStack],
    );
    const filtered = useMemo(
        () => filterStackFrames(cleanStack, DEFAULT_VISIBLE_STACK_FRAMES),
        [cleanStack],
    );

    const displayedStack = useMemo(() => {
        if (filtered.all.length === 0) return null;
        const frames = showFullStack ? filtered.all : filtered.visible;
        return frames.map((f) => f.display).join('\n');
    }, [filtered, showFullStack]);

    const handleCopy = () => {
        const text = formatErrorForCopy({
            message,
            hintTitle: hint?.title,
            hintSuggestion: hint?.suggestion,
            componentStack: cleanComponentStack,
            stack: cleanStack,
        });
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(text).then(() => {
                setCopied(true);
                if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
                copiedTimerRef.current = setTimeout(() => setCopied(false), 1800);
            }).catch(() => {});
        }
    };

    const title = offendingComponent
        ? `\`<${offendingComponent}>\` cannot render`
        : 'This state cannot render';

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
                            <Stack gap={2}>
                                <CodeBlock wrap>{message}</CodeBlock>
                                {cleanComponentStack && (
                                    <Stack gap={1}>
                                        <Text size="xs" weight="medium" tone="secondary">
                                            Component tree
                                        </Text>
                                        <CodeBlock wrap>{cleanComponentStack}</CodeBlock>
                                    </Stack>
                                )}
                                {displayedStack && (
                                    <Stack gap={1}>
                                        <Row justify="between" align="center">
                                            <Text size="xs" weight="medium" tone="secondary">
                                                Call stack
                                            </Text>
                                            {filtered.hiddenCount > 0 && (
                                                <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    onClick={() => setShowFullStack((v) => !v)}
                                                >
                                                    {showFullStack
                                                        ? 'Show fewer frames'
                                                        : `Show full stack (${filtered.all.length} frames)`}
                                                </Button>
                                            )}
                                        </Row>
                                        <CodeBlock wrap>{displayedStack}</CodeBlock>
                                    </Stack>
                                )}
                                <Row justify="end">
                                    <Button variant="ghost" size="sm" onClick={handleCopy}>
                                        {copied ? 'Copied' : 'Copy details'}
                                    </Button>
                                </Row>
                            </Stack>
                        </Disclosure>
                    </Stack>
                }
            />
        </Stack>
    );
};
