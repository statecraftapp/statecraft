import React from 'react';
import {
  answersWriteBackInEditor,
  declineLocalAgentWriteBack,
  getLocalAgentWriteBackDiff,
  requestDesktopWriteBackConfirm,
  respondLocalAgentWriteBack,
  type LocalAgentRunSnapshot,
  type LocalAgentWriteBack,
  type LocalAgentWriteBackFileDiff,
} from '../../lib/localMachine';
import { Button, Card, Checkbox, Icon, ListRow, Row, Stack, Tag, Text } from '../../ui';
import { DiffViewer } from '../../ui/DiffViewer/DiffViewer';

// The approval screen for a coding-agent handoff to a local folder. The agent
// worked on a copy of the folder, and nothing reaches the folder until the
// user approves here (browser) or confirms in the native OS dialog (desktop app).
// See `daemon/core/src/handoff_copy.rs`.

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

type DiffCacheEntry =
  | { status: 'loading' }
  | { status: 'loaded'; diff: LocalAgentWriteBackFileDiff }
  | { status: 'error'; error: string };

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
  const [expandedRel, setExpandedRel] = React.useState<string | null>(null);
  const [diffCache, setDiffCache] = React.useState<Record<string, DiffCacheEntry>>({});
  const conflicts = writeBack.files.filter((f) => f.conflict).length;
  const inEditor = answersWriteBackInEditor();

  const toggleFile = (rel: string) => {
    if (expandedRel === rel) {
      setExpandedRel(null);
      return;
    }
    setExpandedRel(rel);
    const cacheKey = `${run.runId}:${rel}`;
    const existing = diffCache[cacheKey];
    if (existing && (existing.status === 'loading' || existing.status === 'loaded')) {
      return;
    }
    setDiffCache((prev) => ({ ...prev, [cacheKey]: { status: 'loading' } }));
    void getLocalAgentWriteBackDiff(run.runId, rel)
      .then((diff) => {
        setDiffCache((prev) => ({ ...prev, [cacheKey]: { status: 'loaded', diff } }));
      })
      .catch((e) => {
        setDiffCache((prev) => ({
          ...prev,
          [cacheKey]: {
            status: 'error',
            error: e instanceof Error ? e.message : 'Could not load diff.',
          },
        }));
      });
  };

  const respond = async (approve: boolean) => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      if (inEditor) {
        await respondLocalAgentWriteBack(
          run.runId,
          approve ? (overwrite && conflicts > 0 ? 'approve-overwrite' : 'approve') : 'decline',
        );
      } else if (approve) {
        const confirmed = await requestDesktopWriteBackConfirm(run.runId);
        if (!confirmed) {
          // User cancelled the native dialog; stay on the review screen.
          setSending(false);
        }
      } else {
        await declineLocalAgentWriteBack(run.runId);
      }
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
        . Select a file to inspect its diff before approving.
      </Text>

      <Card tone="raised" maxHeight={expandedRel ? 420 : 280}>
        {writeBack.files.map((file) => {
          const isExpanded = expandedRel === file.rel;
          const cacheKey = `${run.runId}:${file.rel}`;
          const entry = diffCache[cacheKey];
          return (
            <React.Fragment key={file.rel}>
              <ListRow asChild paddingX={3.5} selected={isExpanded}>
                <button
                  type="button"
                  onClick={() => toggleFile(file.rel)}
                  aria-expanded={isExpanded}
                >
                  <Icon
                    name={isExpanded ? 'chevronDown' : 'chevronRight'}
                    size={13}
                    tone="secondary"
                  />
                  <Icon name="fileCode" size={14} tone="secondary" />
                  <Text as="code" mono size="xs" truncate>
                    {file.rel}
                  </Text>
                  {file.conflict ? (
                    <Tag tone="warning">You changed this file since the copy was made</Tag>
                  ) : file.newFile ? (
                    <Tag tone="accent">New</Tag>
                  ) : null}
                </button>
              </ListRow>
              {isExpanded ? (
                <DiffViewer
                  diff={entry?.status === 'loaded' ? entry.diff : null}
                  loading={!entry || entry.status === 'loading'}
                  error={entry?.status === 'error' ? entry.error : null}
                />
              ) : null}
            </React.Fragment>
          );
        })}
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

      {inEditor && conflicts > 0 ? (
        <Checkbox
          checked={overwrite}
          onChange={(e) => setOverwrite(e.target.checked)}
          label={`Overwrite ${conflicts === 1 ? 'the file' : `the ${conflicts} files`} you changed with the agent's version`}
        />
      ) : null}

      <Text as="p" size="xs" tone="secondary" lineHeight="normal">
        {inEditor
          ? 'Your existing files are backed up first, and nothing is committed.'
          : 'Clicking Write changes opens a Statecraft confirmation dialog. Your existing files are backed up first, and nothing is committed.'}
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
    </Stack>
  );
}
