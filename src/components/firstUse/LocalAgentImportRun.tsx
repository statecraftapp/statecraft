import { useState } from 'react';
import {
  cancelLocalAgentImport,
  getLocalAgentImport,
  type LocalAgentRunSnapshot,
} from '../../lib/localMachine';
import { Button, Row } from '../../ui';
import { FirstUseShell } from './FirstUseShell';
import { localAgentImportCopy } from './localAgentImportCopy';
import { LocalAgentImportRunBody } from './LocalAgentImportRunBody';

export function LocalAgentImportRun({
  initialSnapshot,
  onBack,
  onRetry,
  onOpenProjects,
  onSnapshotChange,
}: {
  initialSnapshot: LocalAgentRunSnapshot;
  onBack: () => void;
  onRetry: (clientId: string, folder: string) => void;
  onOpenProjects?: () => void;
  onSnapshotChange?: (snap: LocalAgentRunSnapshot) => void;
}) {
  const [snap, setSnap] = useState<LocalAgentRunSnapshot>(initialSnapshot);
  const { heading, lede, succeededStatusText } = localAgentImportCopy(
    snap,
    undefined,
    Boolean(onOpenProjects),
  );

  const handleSnapshotChange = (next: LocalAgentRunSnapshot) => {
    setSnap(next);
    onSnapshotChange?.(next);
  };

  return (
    <FirstUseShell
      heading={heading}
      lede={lede}
      width={640}
      onBack={snap.state === 'running' ? undefined : onBack}
    >
      <LocalAgentImportRunBody
        initialSnapshot={initialSnapshot}
        pollRun={getLocalAgentImport}
        cancelRun={cancelLocalAgentImport}
        onSnapshotChange={handleSnapshotChange}
        onBack={onBack}
        onRetry={onRetry}
        succeededStatusText={succeededStatusText}
        succeededActions={
          onOpenProjects ? (
            <Row gap={2}>
              <Button size="sm" variant="primary" onClick={onOpenProjects}>
                Open Projects
              </Button>
            </Row>
          ) : undefined
        }
      />
    </FirstUseShell>
  );
}
