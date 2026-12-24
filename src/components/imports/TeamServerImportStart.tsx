import type { Id } from '../../../backend/_generated/dataModel';
import { useAnthropicKeyReady } from '../account/useAnthropicKeyReady';
import {
  IMPORT_SOURCE_LABEL,
  importSourceTile,
  importSourceTrailing,
  useImportSources,
  type ImportSource,
} from '../git/importSources';
import { Button, Disclosure, GroupedList, PageHeader, Row, Stack, Text } from '../../ui';
import { ChoiceRow } from '../../ui/FirstUse/FirstUse';
import { CodingAgentImportPanel, type CodingAgentImportKind } from './CodingAgentImportPanel';

/**
 * The start of a design-system or journey import in a browser on a team
 * server. The user's own coding agent comes first, because it needs no
 * Anthropic key on the server. The imports that run on the server follow.
 */
export function TeamServerImportStart({
  workspaceId,
  kind,
  onPickSource,
  onCancel,
}: {
  workspaceId: Id<'workspaces'>;
  kind: CodingAgentImportKind;
  onPickSource: (source: ImportSource) => void;
  onCancel: () => void;
}) {
  const { rows } = useImportSources();
  const { loading, ready } = useAnthropicKeyReady();
  const serverRows = rows.filter((r) => r.source !== 'folder');

  return (
    <Stack align="center">
      <Stack gap={6} width="100%" maxWidth={680}>
        <PageHeader
          title={kind === 'designSystem' ? 'Import a design system' : 'Import a journey'}
          description={
            kind === 'designSystem'
              ? 'Bring in the real components from a React or Vue repository.'
              : 'Rebuild a user journey from your code as an editable Statecraft project.'
          }
          spaceBelow={0}
        />

        <CodingAgentImportPanel workspaceId={workspaceId} kind={kind} />

        {serverRows.length > 0 ? (
          <Disclosure summary="Import on this server instead">
            <Stack gap={3} paddingTop={2}>
              <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                {!loading && !ready
                  ? 'Statecraft reads the repository and does the import on this server. This needs an Anthropic API key.'
                  : 'Statecraft reads the repository and does the import on this server.'}
              </Text>
              <GroupedList>
                {serverRows.map((row) => (
                  <ChoiceRow
                    key={row.source}
                    mark={importSourceTile(row.source)}
                    title={IMPORT_SOURCE_LABEL[row.source]}
                    status={row.detail}
                    trailing={importSourceTrailing(row)}
                    onClick={() => onPickSource(row.source)}
                  />
                ))}
              </GroupedList>
            </Stack>
          </Disclosure>
        ) : null}

        <Row>
          <Button onClick={onCancel}>Cancel</Button>
        </Row>
      </Stack>
    </Stack>
  );
}
