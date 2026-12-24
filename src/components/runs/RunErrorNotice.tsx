import type { ReactNode } from 'react';
import { Notice, Stack, Text } from '../../ui';

/**
 * A failed run's full error, under the run card. The card's status line has
 * room for the first line only; this carries the whole text and, where the
 * worker classified the failure, what to do about it.
 */
export function RunErrorNotice({ message, hint }: { message: string; hint?: ReactNode }) {
  return (
    <Notice tone="error" title="Error.">
      <Text preWrap>{message}</Text>
      {hint ? (
        <Stack paddingTop={1.5}>
          <Text as="div" size="sm" tone="secondary">
            {hint}
          </Text>
        </Stack>
      ) : null}
    </Notice>
  );
}
