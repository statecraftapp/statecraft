import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { FirstUseShell } from './FirstUseShell';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { Button, CodeBlock, Eyebrow, Row, Stack, Text } from '../../ui';

/**
 * Local folder, from a browser. A browser cannot read the disk, but anyone
 * using the editor in a browser on their own machine started it with the
 * `statecraft` CLI, and the CLI serves a folder to the import agent itself.
 * So this screen gives the command rather than a download.
 */
export function FolderFromTheTerminal({
  workspaceId,
  onBack,
  onConnectRepo,
  onUsePlainHtml,
}: {
  workspaceId: Id<'workspaces'>;
  onBack: () => void;
  onConnectRepo: () => void;
  onUsePlainHtml: () => void;
}) {
  const workspaces = useQuery(api.workspaces.list);
  // The CLI takes an id or a slug, so the id works before the list resolves.
  const workspaceRef = workspaces?.find((w) => w._id === workspaceId)?.slug ?? workspaceId;
  const importCmd = `statecraft design-system import start --folder . --workspace ${workspaceRef} --wait`;
  // On a team server the CLI must sign in to this server before it can import.
  const command = runtimeConfig().localMode
    ? importCmd
    : `statecraft login --server ${window.location.origin}\n${importCmd}`;

  return (
    <FirstUseShell
      heading="Import a folder from the terminal"
      lede="A browser cannot read files on your computer. Run this in the folder that holds your components. Keep the terminal open until the import finishes."
      onBack={onBack}
    >
      <Stack gap={8}>
        <CodeBlock wrap>{command}</CodeBlock>

        <Stack gap={3}>
          <Eyebrow>Or carry on here</Eyebrow>
          <Row gap={2} wrap>
            <Button onClick={onConnectRepo}>Connect a repository</Button>
            <Button onClick={onUsePlainHtml}>Start with plain HTML</Button>
          </Row>
          <Text size="xs" tone="secondary">
            On a Mac, the Statecraft desktop app can read a folder without the terminal.
          </Text>
        </Stack>
      </Stack>
    </FirstUseShell>
  );
}
