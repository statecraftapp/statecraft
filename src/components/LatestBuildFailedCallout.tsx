import type { SharedBuildFailure } from '../../convex/lib/buildFailure';
import { formatDateTime } from '../lib/relativeTime';
import { Callout, Text } from '../ui';
import { asSentence, buildFailureLabel, withCode } from './buildFailureText';

/**
 * Tells the member whose computer ran the build that their latest change did
 * not build, on the YAML and design system pages. It shows the failure's
 * title and when it happened. The detail is on that computer's "On this Mac"
 * row.
 *
 * When an older version is published, frames still use it, so the callout is
 * a warning. With nothing published it is an error. When a dev server is
 * running, frames use it before the published version, so the callout does
 * not say which version frames use.
 */
export function LatestBuildFailedCallout({
  failure,
  publishedAtMs,
  devServer = false,
}: {
  failure: SharedBuildFailure;
  publishedAtMs?: number;
  /** A dev server is registered for this design system. */
  devServer?: boolean;
}) {
  const published = publishedAtMs !== undefined;
  const tone = published ? 'warning' : 'error';
  const when = failure.rebuilding
    ? 'Statecraft is building it again.'
    : failure.stage === 'publish'
      ? `Your computer tried to publish it on ${formatDateTime(failure.failedAtMs)}.`
      : `Your computer tried to build it on ${formatDateTime(failure.failedAtMs)}.`;
  const inUse = devServer
    ? null
    : published
      ? `Statecraft is using the version published on ${formatDateTime(publishedAtMs)}.`
      : 'No version has been published yet.';
  return (
    <Callout
      tone={tone}
      size="sm"
      role="status"
      headingLevel={2}
      title={
        <Text weight="semibold" tone={tone}>
          {buildFailureLabel(failure)}
        </Text>
      }
      note={
        <Text tone="primary">
          {withCode(asSentence(failure.title))} {when}
          {inUse ? ` ${inUse}` : null}
        </Text>
      }
    />
  );
}
