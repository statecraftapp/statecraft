import type { RebuildLoopNotice } from '../lib/rebuildLoopText';
import { Callout, Text } from '../ui';
import { withCode } from './buildFailureText';

/**
 * Tells the user that sync stopped starting builds for changes made during
 * builds, on a design system's settings and YAML pages. The message names
 * the files the builds changed and the `statecraft.yaml` setting to change.
 */
export function RebuildLoopCallout({ notice }: { notice: RebuildLoopNotice }) {
  return (
    <Callout
      tone="warning"
      size="sm"
      role="status"
      headingLevel={2}
      title={
        <Text weight="semibold" tone="warning">
          {notice.title}
        </Text>
      }
      note={
        <Text as="p" tone="primary">
          {withCode(notice.message)}
        </Text>
      }
    />
  );
}
