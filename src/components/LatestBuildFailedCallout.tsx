import { Fragment } from 'react';
import type { CurrentBuildFailure } from '../../convex/lib/buildFailure';
import { Callout, Text } from '../ui';

/** The label for a design system whose latest build failed. */
export const LATEST_BUILD_FAILED = 'Latest change did not build';

/** `text` with each `backticked` part shown as code. */
function withCode(text: string) {
  return text.split('`').map((part, i) =>
    i % 2 === 1 ? <code key={i}>{part}</code> : <Fragment key={i}>{part}</Fragment>,
  );
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Says that the latest build of a design system failed, on the pages every
 * member of the workspace can see. It shows the failure's title and when it
 * happened. It leaves out the detail, which is on the "On this Mac" row of the
 * computer that ran the build.
 *
 * When an older version is published, frames still use it, so the callout is
 * a warning. With nothing published it is an error.
 */
export function LatestBuildFailedCallout({
  failure,
  publishedAtMs,
}: {
  failure: CurrentBuildFailure;
  publishedAtMs?: number;
}) {
  const published = publishedAtMs !== undefined;
  const tone = published ? 'warning' : 'error';
  return (
    <Callout
      tone={tone}
      size="sm"
      title={
        <Text weight="semibold" tone={tone}>
          {LATEST_BUILD_FAILED}
        </Text>
      }
      note={
        <Text tone="primary">
          {withCode(failure.title)}. The build ran {formatTime(failure.failedAtMs)}.{' '}
          {published
            ? `Frames use the version published ${formatTime(publishedAtMs)}. This page shows that version.`
            : 'No version has been published yet.'}
        </Text>
      }
    />
  );
}
