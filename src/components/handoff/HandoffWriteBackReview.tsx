import React from 'react';
import {
  answersWriteBackInEditor,
  respondLocalAgentWriteBack,
  type LocalAgentRunSnapshot,
  type LocalAgentWriteBack,
} from '../../lib/localMachine';
import { Button, Card, Checkbox, Icon, ListRow, Row, Stack, Tag, Text } from '../../ui';

// The approval screen for a coding-agent handoff to a local folder. The agent
// worked on a copy of the folder, and nothing reaches the folder until the
// user approves here (browser) or in the native dialog (desktop app). See
// `daemon/core/src/handoff_copy.rs`.

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function HandoffWriteBackReview({
  run,
  writeBack,
}: {
  run: LocalAgentRunSnapshot;
  writeBack: LocalAgentWriteBack;
}) {
  const [overwrite, setOverwrite] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const conflicts = writeBack.files.filter((f) => f.conflict).length;
  const inEditor = answersWriteBackInEditor();

  const respond = async (approve: boolean) => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      await respondLocalAgentWriteBack(
        run.runId,
        approve ? (overwrite && conflicts > 0 ? 'approve-overwrite' : 'approve') : 'decline',
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send your answer.');
      setSending(false);
    }
  };

  return (
    <Stack gap={3}>
      <Text as="p" size="sm" lineHeight="normal">
        {run.clientLabel} changed {plural(writeBack.files.length, 'file')} in a copy of{' '}
        <Text as="strong" weight="semibold">
          {run.repoName}
        </Text>
        . Statecraft writes them to your folder only if you approve.
      </Text>

      <Card tone="raised" maxHeight={280}>
        {writeBack.files.map((file) => (
          <ListRow key={file.rel} paddingX={3.5}>
            <Icon name="fileCode" size={14} tone="secondary" />
            <Text as="code" mono size="xs" truncate>
              {file.rel}
            </Text>
            {file.conflict ? (
              <Tag tone="warning">You changed this file since the copy was made</Tag>
            ) : file.newFile ? (
              <Tag tone="accent">New</Tag>
            ) : null}
          </ListRow>
        ))}
      </Card>

      {writeBack.rejected.length > 0 ? (
        <Stack gap={1}>
          <Text as="p" size="xs" tone="secondary">
            Statecraft will not write {plural(writeBack.rejected.length, 'file')}:
          </Text>
          {writeBack.rejected.map((r) => (
            <Text key={`${r.rel}:${r.reason}`} as="p" size="xs" tone="secondary" mono>
              {r.rel ? `${r.rel}: ${r.reason}` : r.reason}
            </Text>
          ))}
        </Stack>
      ) : null}

      {inEditor ? (
        <>
          {conflicts > 0 ? (
            <Checkbox
              checked={overwrite}
              onChange={(e) => setOverwrite(e.target.checked)}
              label={`Overwrite ${conflicts === 1 ? 'the file' : `the ${conflicts} files`} you changed with the agent's version`}
            />
          ) : null}
          <Text as="p" size="xs" tone="secondary" lineHeight="normal">
            Your existing files are backed up first, and nothing is committed.
          </Text>
          {error ? (
            <Text as="p" size="sm" tone="error">
              {error}
            </Text>
          ) : null}
          <Row gap={2}>
            <Button variant="primary" onClick={() => void respond(true)} disabled={sending}>
              {sending ? 'Sending…' : 'Write changes'}
            </Button>
            <Button onClick={() => void respond(false)} disabled={sending}>
              Decline
            </Button>
          </Row>
        </>
      ) : (
        <Text as="p" size="sm" tone="secondary">
          Approve or decline the changes in the Statecraft dialog.
        </Text>
      )}
    </Stack>
  );
}
