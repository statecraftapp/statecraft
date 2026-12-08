import React from 'react';
import type { ParseError } from '../utils/parseErrorStore';
import { Callout, Stack, Text } from '../ui';

interface ParseErrorNoticeProps {
    error: ParseError;
    // Leading sentence shown above the error message, e.g.
    // "Fix the syntax error to edit properties."
    preamble?: string;
    // Accepted for existing callers; the notice is always the compact Callout.
    compact?: boolean;
}

// Warning tone, not error: the user's JSX has a fixable mistake rather than the
// whole system being broken. Keeps the app's "error severity" vocabulary
// consistent with AdapterStatusCard's `missing` branch.
export const ParseErrorNotice: React.FC<ParseErrorNoticeProps> = ({ error, preamble }) => {
    const locationLabel = error.line
        ? `Line ${error.line}${error.column ? `:${error.column}` : ''}`
        : null;

    return (
        <Callout
            tone="warning"
            size="sm"
            title={
                <>
                    {error.kind === 'banned-identifier' ? 'Disallowed identifier' : 'Syntax error'}
                    {locationLabel ? ` — ${locationLabel}` : ''}
                </>
            }
            note={
                <Stack gap={1.5}>
                    {preamble && <Text lineHeight="normal">{preamble}</Text>}
                    <Text mono size="2xs" preWrap>
                        {error.message}
                    </Text>
                </Stack>
            }
        />
    );
};
