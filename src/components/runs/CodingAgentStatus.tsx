import { useEffect, useState } from 'react';
import type { Id } from '../../../backend/_generated/dataModel';
import { CopyField, Notice, Stack, Text } from '../../ui';

/** How long a waiting agent may go without calling Statecraft. It calls `wait_for_user` about every 20 seconds. */
const WAITING_STALE_MS = 2 * 60_000;
/** How long a working agent may go without calling Statecraft. A check can install and build for several minutes. */
const WORKING_STALE_MS = 10 * 60_000;

/** The prompt that resumes an import in a new agent session (`resume_import` in `backend/mcp.ts`). */
function resumeImportPrompt(runId: Id<'runs'>): string {
  return `Continue the Statecraft import ${runId}`;
}

/**
 * Who is carrying out an import that the user's own coding agent runs, and
 * whether it is still there. Renders nothing for a worker run or a finished one.
 *
 * `waitingForUser` is true while the agent should be waiting on the user (a
 * staged design system, a journey list to pick from, or a Publish press it has
 * not picked up yet). The agent checks in often then, so silence means sooner
 * that it has stopped.
 */
export function CodingAgentStatus({
  runId,
  status,
  codingAgent,
  waitingForUser,
  detail,
}: {
  runId: Id<'runs'>;
  status: string;
  codingAgent?: { name: string; lastSeenAt: number };
  waitingForUser: boolean;
  /** Replaces the sentence under the title, when the default does not fit. */
  detail?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  if (!codingAgent || status === 'done' || status === 'failed') return null;

  const silentMs = now - codingAgent.lastSeenAt;
  const stale = silentMs > (waitingForUser ? WAITING_STALE_MS : WORKING_STALE_MS);
  const minutes = Math.max(1, Math.round(silentMs / 60_000));

  if (stale) {
    return (
      <Notice tone="warning" title={`${codingAgent.name} has stopped responding.`}>
        <Stack gap={2.5} paddingTop={1}>
          <Text as="span" size="sm" tone="secondary">
            {`It last checked in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago. To carry on, ask your coding agent on the computer that has the code:`}
          </Text>
          <CopyField size="sm" label="Ask your coding agent" value={resumeImportPrompt(runId)} />
        </Stack>
      </Notice>
    );
  }

  return (
    <Notice tone="accent" icon="laptop" title={`${codingAgent.name} is working on this import.`}>
      {detail ??
        (waitingForUser
          ? 'It runs on the computer where it was started, and is waiting for you here.'
          : 'It runs on the computer where it was started. This page updates as it works.')}
    </Notice>
  );
}
