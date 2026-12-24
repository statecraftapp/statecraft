import { useEffect, useState, type ReactNode } from 'react';
import { ClaudeMark, CursorMark } from '../icons/AgentMarks';
import type {
  LocalAgentActivity,
  LocalAgentRunSnapshot,
} from '../../lib/desktopTypes';
import {
  ActivityLog,
  CodeBlock,
  Button,
  Icon,
  IconTile,
  Notice,
  Row,
  RunCard,
  Stack,
  type ActivityEntry,
  type IconName,
} from '../../ui';
import {
  buildCheckFailedNotice,
  buildCheckSkipNotice,
  derivePhases,
  deriveRunStatus,
  errorTitleFor,
} from './localAgentRunStatus';

const VALID_ICONS = new Set<string>([
  'check',
  'x',
  'circleCheck',
  'circleX',
  'triangleAlert',
  'clock',
  'play',
  'fileCode',
  'folder',
  'package',
  'gitBranch',
  'chevronRight',
  'chevronDown',
  'arrowUp',
  'globe',
  'laptop',
  'route',
  'layers',
  'download',
  'terminal',
]);

function toIconName(raw?: string): IconName | undefined {
  return raw && VALID_ICONS.has(raw) ? (raw as IconName) : undefined;
}

function compactHomePath(raw: string): string {
  const macMatch = /^\/Users\/[^/]+(\/.*)$/.exec(raw);
  if (macMatch) return `~${macMatch[1]}`;
  const linuxMatch = /^\/home\/[^/]+(\/.*)$/.exec(raw);
  if (linuxMatch) return `~${linuxMatch[1]}`;
  return raw;
}

function agentLargeTile(clientId: string) {
  if (clientId === 'claude-code' || clientId === 'claude-desktop') {
    return (
      <IconTile size={52} tone="well">
        <ClaudeMark size={24} />
      </IconTile>
    );
  }
  if (clientId === 'cursor') {
    return (
      <IconTile size={52} tone="well">
        <CursorMark size={22} />
      </IconTile>
    );
  }
  return (
    <IconTile size={52} tone="well">
      <Icon name="terminal" size={22} />
    </IconTile>
  );
}

function mapActivities(items: LocalAgentActivity[]): ActivityEntry[] {
  return items.map((item) => {
    if (item.kind === 'phase') {
      return {
        kind: 'phase',
        id: item.id,
        at: item.at,
        label: item.text,
        detail: item.detail,
      };
    }
    if (item.kind === 'message') {
      return {
        kind: 'message',
        id: item.id,
        at: item.at,
        text: item.text,
        from: 'agent',
      };
    }
    return {
      kind: 'tool',
      id: item.id,
      at: item.at,
      summary: item.text,
      detail: item.detail,
      icon: toIconName(item.icon),
    };
  });
}

export function LocalAgentImportRunBody({
  initialSnapshot,
  pollRun,
  cancelRun,
  onSnapshotChange,
  onBack,
  onRetry,
  backLabel = 'Choose another folder',
  succeededStatusText = 'Opening Projects…',
  succeededActions,
}: {
  initialSnapshot: LocalAgentRunSnapshot;
  pollRun: (runId: string) => Promise<LocalAgentRunSnapshot | null>;
  cancelRun: (runId: string) => Promise<LocalAgentRunSnapshot | null>;
  onSnapshotChange?: (snap: LocalAgentRunSnapshot) => void;
  onBack: () => void;
  onRetry: (clientId: string, folder: string) => void;
  backLabel?: string;
  succeededStatusText?: string;
  succeededActions?: ReactNode;
}) {
  const [snap, setSnap] = useState<LocalAgentRunSnapshot>(initialSnapshot);
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    setSnap(initialSnapshot);
    onSnapshotChange?.(initialSnapshot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSnapshot]);

  const isRunning = snap.state === 'running';

  useEffect(() => {
    if (!isRunning) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void pollRun(snap.runId)
        .then((next) => {
          if (!cancelled && next) {
            setSnap(next);
            onSnapshotChange?.(next);
          }
        })
        .catch(() => {
          // Transient poll glitch; next tick retries.
        });
    }, 600);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isRunning, onSnapshotChange, pollRun, snap.runId]);

  const handleCancel = async () => {
    setCancelling(true);
    try {
      const updated = await cancelRun(snap.runId);
      if (updated) {
        setSnap(updated);
        onSnapshotChange?.(updated);
      }
    } finally {
      setCancelling(false);
    }
  };

  const isScratchFolder = snap.folder.endsWith('/agent-scratch') || snap.folder.endsWith('\\agent-scratch');
  const footerActions =
    snap.state === 'failed' || snap.state === 'cancelled' ? (
      <Row gap={2}>
        <Button size="sm" variant="secondary" onClick={onBack}>
          {snap.repoUrl && backLabel === 'Choose another folder' ? 'Change the repository' : backLabel}
        </Button>
        <Button
          size="sm"
          variant="primary"
          onClick={() => onRetry(snap.clientId, snap.folder)}
        >
          Try again
        </Button>
      </Row>
    ) : snap.state === 'succeeded' && succeededActions ? (
      succeededActions
    ) : undefined;

  return (
    <Stack gap={5}>
      <RunCard
        mark={agentLargeTile(snap.clientId)}
        title={snap.repoName}
        facts={
          isScratchFolder
            ? [{ label: snap.clientLabel }]
            : [
                { label: snap.clientLabel },
                { label: compactHomePath(snap.folder), mono: true, icon: 'folder' },
              ]
        }
        phases={derivePhases(snap)}
        isLive={isRunning}
        elapsedSinceMs={snap.startedAtMs}
        status={deriveRunStatus(snap, succeededStatusText)}
        cancel={
          isRunning ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={cancelling}
              onClick={() => void handleCancel()}
            >
              {cancelling ? 'Stopping…' : 'Cancel'}
            </Button>
          ) : undefined
        }
        actions={footerActions}
      />

      {snap.importRunUrl && (isRunning || snap.state === 'launched_external') ? (
        <Notice
          tone="accent"
          icon="layers"
          title={
            snap.taskKind === 'journey_import'
              ? 'Follow the import in Statecraft.'
              : 'Review the import in Statecraft.'
          }
          action={
            <Button asChild size="sm" variant="primary">
              <a href={snap.importRunUrl}>Review in Statecraft</a>
            </Button>
          }
        >
          {snap.taskKind === 'journey_import'
            ? `If ${snap.clientLabel} lists several journeys, pick the ones to import there.`
            : `${snap.clientLabel} publishes the design system after you review it there and press Publish.`}
        </Notice>
      ) : null}

      {snap.taskKind === 'handoff_code' && snap.buildCheckSkipped && snap.state !== 'failed' ? (
        <BuildCheckSkipped skip={snap.buildCheckSkipped} />
      ) : null}

      {snap.taskKind === 'handoff_code' && snap.buildCheck && !snap.buildCheck.passed ? (
        <BuildCheckFailed check={snap.buildCheck} />
      ) : null}

      {snap.error ? (
        <Notice tone="error" title={errorTitleFor(snap.taskKind)}>
          {snap.error}
        </Notice>
      ) : null}

      <ActivityLog
        entries={mapActivities(snap.activities)}
        startedAt={snap.startedAtMs}
        isLive={isRunning}
        defaultCollapsed={false}
        emptyText={`Waiting for ${snap.clientLabel}…`}
      />
    </Stack>
  );
}

function BuildCheckFailed({ check }: { check: NonNullable<LocalAgentRunSnapshot['buildCheck']> }) {
  const notice = buildCheckFailedNotice(check);
  return (
    <Notice tone="error" title={notice.title}>
      {notice.text}
      {notice.output ? <CodeBlock size="sm" wrap maxHeight={240}>{notice.output}</CodeBlock> : null}
    </Notice>
  );
}

function BuildCheckSkipped({ skip }: { skip: NonNullable<LocalAgentRunSnapshot['buildCheckSkipped']> }) {
  const notice = buildCheckSkipNotice(skip);
  return (
    <Notice tone="warning" title={notice.title}>
      {notice.text}
      {notice.command ? (
        <>
          {' '}
          <code>{notice.command}</code>
        </>
      ) : null}
    </Notice>
  );
}
