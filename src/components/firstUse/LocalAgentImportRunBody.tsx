import { useEffect, useState, type ReactNode } from 'react';
import { ClaudeMark, CursorMark } from '../icons/AgentMarks';
import type {
  LocalAgentActivity,
  LocalAgentPhase,
  LocalAgentRunSnapshot,
  LocalAgentTaskKind,
} from '../../lib/desktopTypes';
import {
  ActivityLog,
  Button,
  Icon,
  IconTile,
  Notice,
  Row,
  RunCard,
  Stack,
  type ActivityEntry,
  type IconName,
  type ImportPhase,
  type RunCardProps,
} from '../../ui';

function phaseOrderFor(
  taskKind?: LocalAgentTaskKind,
  fetchesRepo = false,
): Array<{ key: LocalAgentPhase; label: string }> {
  const fetch = fetchesRepo ? [{ key: 'fetch' as const, label: 'Fetch repo' }] : [];
  switch (taskKind) {
    case 'journey_import':
      return [
        { key: 'survey', label: 'Survey flow' },
        { key: 'manifest', label: 'Create project' },
        { key: 'check', label: 'Author states' },
        { key: 'publish', label: 'Ready' },
      ];
    case 'handoff_plan':
      return [
        { key: 'survey', label: 'Read design' },
        { key: 'manifest', label: 'Survey codebase' },
        { key: 'check', label: 'Draft plan' },
        { key: 'publish', label: 'Plan ready' },
      ];
    case 'handoff_code':
      return [
        { key: 'survey', label: 'Read design' },
        { key: 'manifest', label: 'Implement code' },
        { key: 'check', label: 'Verify build' },
        { key: 'publish', label: 'Applied' },
      ];
    case 'component_edits':
      return [
        { key: 'survey', label: 'Read edits' },
        { key: 'manifest', label: 'Update source' },
        { key: 'check', label: 'Check bundle' },
        { key: 'publish', label: 'Publish' },
      ];
    default:
      return [
        ...fetch,
        { key: 'survey', label: 'Survey repo' },
        { key: 'manifest', label: 'Write manifest' },
        { key: 'check', label: 'Check bundle' },
        { key: 'publish', label: 'Publish' },
      ];
  }
}

function succeededLeadFor(taskKind?: LocalAgentTaskKind): string {
  switch (taskKind) {
    case 'journey_import':
      return 'Imported.';
    case 'handoff_plan':
      return 'Plan ready.';
    case 'handoff_code':
      return 'Applied.';
    case 'component_edits':
      return 'Republished.';
    default:
      return 'Published.';
  }
}

function errorTitleFor(taskKind?: LocalAgentTaskKind): string {
  switch (taskKind) {
    case 'journey_import':
      return 'Could not complete journey import.';
    case 'handoff_plan':
      return 'Could not generate implementation plan.';
    case 'handoff_code':
      return 'Could not complete code handoff.';
    case 'component_edits':
      return 'Could not apply component edits.';
    default:
      return 'Could not complete component import.';
  }
}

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

function derivePhases(snap: LocalAgentRunSnapshot): ImportPhase[] {
  const order = phaseOrderFor(snap.taskKind, Boolean(snap.repoUrl));
  const activeIdx = order.findIndex((p) => p.key === snap.phase);
  return order.map((item, idx) => {
    if (snap.state === 'succeeded') {
      return { key: item.key, label: item.label, state: 'done' };
    }
    if (snap.state === 'launched_external') {
      if (idx < order.length - 1) {
        return { key: item.key, label: item.label, state: 'done' };
      }
      return {
        key: item.key,
        label: item.label,
        state: 'current',
        awaitingUser: true,
      };
    }
    if (idx < activeIdx) {
      return { key: item.key, label: item.label, state: 'done' };
    }
    if (idx === activeIdx) {
      if (snap.state === 'failed' || snap.state === 'cancelled') {
        return { key: item.key, label: item.label, state: 'failed' };
      }
      return { key: item.key, label: item.label, state: 'current' };
    }
    return { key: item.key, label: item.label, state: 'pending' };
  });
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

function deriveRunStatus(
  snap: LocalAgentRunSnapshot,
  succeededText: string,
): RunCardProps['status'] {
  if (snap.state === 'succeeded') {
    return {
      tone: 'success',
      lead: succeededLeadFor(snap.taskKind),
      text: succeededText,
    };
  }
  if (snap.state === 'launched_external') {
    return {
      tone: 'turn',
      lead: snap.headline,
      text: snap.detail,
    };
  }
  if (snap.state === 'failed') {
    return {
      tone: 'error',
      lead: snap.headline,
      text: snap.detail,
    };
  }
  if (snap.state === 'cancelled') {
    return {
      tone: 'neutral',
      lead: 'Cancelled.',
      text: snap.repoUrl
        ? 'Change the repository, or try again.'
        : 'Choose another folder, or try again.',
    };
  }
  return {
    tone: 'live',
    lead: snap.headline,
    text: snap.detail,
  };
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
