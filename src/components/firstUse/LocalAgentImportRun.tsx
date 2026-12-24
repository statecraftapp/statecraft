import { useState } from 'react';
import {
  cancelLocalAgentImport,
  getLocalAgentImport,
  type LocalAgentRunSnapshot,
} from '../../lib/localMachine';
import { FirstUseShell } from './FirstUseShell';
import { localAgentImportCopy } from './localAgentImportCopy';
import { LocalAgentImportRunBody } from './LocalAgentImportRunBody';

export function LocalAgentImportRun({
  initialSnapshot,
  onBack,
  onRetry,
}: {
  initialSnapshot: LocalAgentRunSnapshot;
  onBack: () => void;
  onRetry: (clientId: string, folder: string) => void;
}) {
  const [snap, setSnap] = useState<LocalAgentRunSnapshot>(initialSnapshot);
  const { heading, lede, succeededStatusText } = localAgentImportCopy(snap);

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
        onSnapshotChange={setSnap}
        onBack={onBack}
        onRetry={onRetry}
        succeededStatusText={succeededStatusText}
      />
    </FirstUseShell>
  );
}
