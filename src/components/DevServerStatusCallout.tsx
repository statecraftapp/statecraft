import type { DevServerNotice } from '../../backend/lib/devServerAccess';
import { devServerCalloutContent } from '../lib/devServerStatusText';
import { Callout, Stack, Text } from '../ui';
import { withCode } from './buildFailureText';

/**
 * Shows live-server startup failures and warnings on a design system's
 * settings and YAML pages. When the dev server fails, frames still render from
 * the published bundle (or another active dev server), so this renders as a
 * warning naming the reason and the `statecraft.yaml` field that fixes it.
 */
export function DevServerStatusCallout({
  notice,
  personalRunning = false,
  teamRunning = false,
}: {
  notice: DevServerNotice;
  personalRunning?: boolean;
  teamRunning?: boolean;
}) {
  const { title, blocks } = devServerCalloutContent(notice, { personalRunning, teamRunning });
  return (
    <Callout
      tone="warning"
      size="sm"
      role="status"
      headingLevel={2}
      title={
        <Text weight="semibold" tone="warning">
          {withCode(title)}
        </Text>
      }
      note={
        <Stack gap={1.5}>
          {blocks.map((block, idx) => (
            <Text key={idx} as="p" tone="primary" preWrap={block.preWrap}>
              {withCode(block.text)}
            </Text>
          ))}
        </Stack>
      }
    />
  );
}
