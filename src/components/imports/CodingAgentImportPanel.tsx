import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { isSelectableDesignSystem } from '../../adapters/designSystemVisibility';
import { desktopImportComponentsLink } from '../../lib/desktop';
import { buildMcpImportOneLiner, buildMcpJourneyImportOneLiner } from '../../lib/localMachine';
import { isMacPlatform } from '../../lib/platformKeys';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { RepoUrlFields } from '../git/RepoUrlFields';
import { EMPTY_REPO_URL, isRepoUrl } from '../git/repoUrl';
import {
  Button,
  Card,
  CodeBlock,
  Disclosure,
  Field,
  Input,
  Row,
  Select,
  Spinner,
  Stack,
  StatusIcon,
  Text,
  TextLink,
} from '../../ui';

export type CodingAgentImportKind = 'designSystem' | 'journey';

/** The command that signs the CLI in to this server and connects coding agents to it. */
function teamServerSetupCommand(): string {
  if (runtimeConfig().localMode) return 'statecraft mcp install';
  return `statecraft login --server ${window.location.origin} && statecraft mcp install`;
}

/**
 * Import with the user's own coding agent, from a browser on a team server.
 *
 * The agent runs on the user's computer, signed in to this server through
 * `statecraft mcp`. It starts the import's run itself (`start_design_system_import`
 * or `start_journey_import` in `convex/mcp.ts`), so this panel only says how to
 * start it, then watches for the run and opens its page. The server needs no
 * Anthropic key. See `convex/agentRuns.ts`.
 *
 * `watch: false` leaves opening the run to the caller (first use resumes onto
 * it through `resumableForFirstUse`).
 */
export function CodingAgentImportPanel({
  workspaceId,
  kind,
  watch = true,
}: {
  workspaceId: Id<'workspaces'>;
  kind: CodingAgentImportKind;
  watch?: boolean;
}) {
  const navigate = useNavigate();
  const workspaces = useQuery(api.workspaces.list);
  const designSystems = useQuery(
    api.designSystems.listSlimForWorkspace,
    kind === 'journey' ? { workspaceId } : 'skip',
  );
  const selectable = useMemo(
    () => (designSystems ?? []).filter(isSelectableDesignSystem),
    [designSystems],
  );

  // Someone whose agent has connected before skips the set-up command.
  const connection = useQuery(api.agentRuns.myConnection, {});
  const [repo, setRepo] = useState(EMPTY_REPO_URL);
  const [journeyName, setJourneyName] = useState('');
  const [designSystemId, setDesignSystemId] = useState('');
  const repoArg = isRepoUrl(repo.url)
    ? { url: repo.url.trim(), branch: repo.branch.trim() || undefined }
    : undefined;

  // Runs started before this panel opened belong to some earlier attempt.
  const [since] = useState(() => Date.now());
  const latest = useQuery(
    api.agentRuns.latestForMe,
    watch ? { workspaceId, kind: kind === 'designSystem' ? 'dsImport' : 'journeyImport', since } : 'skip',
  );
  useEffect(() => {
    if (!latest) return;
    void navigate(
      kind === 'designSystem'
        ? {
            to: '/w/$workspaceId/design-system-import/$runId',
            params: { workspaceId, runId: latest.runId },
          }
        : {
            to: '/w/$workspaceId/journey-import/$runId',
            params: { workspaceId, runId: latest.runId },
          },
    );
  }, [latest, kind, navigate, workspaceId]);

  const workspace = workspaces?.find((w) => w._id === workspaceId);
  const workspaceRef = workspace?.slug ?? workspaceId;
  const workspaceCount = workspaces?.length ?? 1;
  const chosenDs = selectable.find((d) => d._id === designSystemId) ?? (selectable.length === 1 ? selectable[0] : undefined);

  const prompt =
    kind === 'designSystem'
      ? buildMcpImportOneLiner(workspaceRef, workspaceCount, repoArg)
      : buildMcpJourneyImportOneLiner({
          workspaceRef,
          workspaceCount,
          designSystemName: chosenDs?.name,
          designSystemCount: selectable.length,
          journeyName,
          repo: repoArg,
        });

  const noDesignSystem = kind === 'journey' && designSystems !== undefined && selectable.length === 0;
  const desktopLink = desktopImportComponentsLink(window.location.origin, workspaceRef, {
    task: kind === 'journey' ? 'journey' : undefined,
    repoUrl: repoArg?.url,
    branch: repoArg?.branch,
    designSystemId: kind === 'journey' ? chosenDs?._id : undefined,
  });
  const setupCommand = teamServerSetupCommand();

  return (
    <Stack gap={3}>
      <Card tone="raised" padding={4.5}>
        <Stack gap={5}>
          <Stack gap={1.5}>
            <Text as="h2" size="md" weight="semibold">
              Import with your coding agent
            </Text>
            <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
              {kind === 'designSystem'
                ? 'Claude Code, Codex or Cursor does the import on your computer. You review it here before it is published.'
                : 'Claude Code, Codex or Cursor builds the journey on your computer. You follow it here.'}
            </Text>
          </Stack>

          {noDesignSystem ? (
            <Text as="p" size="sm" tone="secondary">
              This workspace has no design system. Import one before you import journeys.
            </Text>
          ) : null}

          {connection === undefined ? null : connection ? (
            <Step number={1} title="Connect your coding agent">
              <Row gap={2} align="center">
                <StatusIcon status="ok" size={15} label="Connected" />
                <Text size="sm">Your coding agent is connected to this server.</Text>
              </Row>
              <Disclosure summary="Set up another computer">
                <Stack gap={2.5} paddingTop={2}>
                  <SetupCommand command={setupCommand} />
                </Stack>
              </Disclosure>
            </Step>
          ) : (
            <Step number={1} title="Connect your coding agent">
              <SetupCommand command={setupCommand} />
              <Row gap={2} align="center">
                <Spinner size={12} label="Waiting" />
                <Text size="sm" tone="secondary">
                  Waiting for your agent to connect.
                </Text>
              </Row>
            </Step>
          )}

          <Step number={2} title="Ask your agent to import">
            {kind === 'journey' && selectable.length > 1 ? (
              <Field label="Design system" labelStyle="sentence">
                <Select value={chosenDs?._id ?? ''} onChange={(e) => setDesignSystemId(e.target.value)}>
                  <option value="">Choose a design system</option>
                  {selectable.map((d) => (
                    <option key={d._id} value={d._id}>
                      {d.name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {kind === 'journey' ? (
              <Field
                label="Journey (optional)"
                labelStyle="sentence"
                hint="Leave blank to choose from the journeys your agent finds."
              >
                <Input
                  autoComplete="off"
                  placeholder="Checkout"
                  value={journeyName}
                  onChange={(e) => setJourneyName(e.target.value)}
                />
              </Field>
            ) : null}
            <Text as="p" size="sm" tone="secondary">
              {repoArg
                ? 'In Claude Code, Codex or Cursor, send:'
                : 'Open the repository in Claude Code, Codex or Cursor and send:'}
            </Text>
            <CopyBlock value={prompt} />
            <Disclosure summary="The code is not on this computer">
              <Stack gap={3} paddingTop={2}>
                <Text as="p" size="sm" tone="secondary">
                  Give the repository address. Your agent downloads the code first.
                </Text>
                <RepoUrlFields value={repo} onChange={setRepo} />
              </Stack>
            </Disclosure>
          </Step>

          <Step number={3} title={kind === 'designSystem' ? 'Review the import here' : 'Follow the import here'}>
            <Row gap={2} align="center">
              {connection ? <Spinner size={12} label="Waiting" /> : null}
              <Text size="sm" tone="secondary">
                This page opens the import when your agent starts it.
              </Text>
            </Row>
          </Step>
        </Stack>
      </Card>

      {isMacPlatform() ? (
        <Text as="p" size="sm" tone="secondary">
          Using Statecraft Desktop on this Mac?{' '}
          <TextLink href={desktopLink}>Import with Statecraft Desktop</TextLink>
        </Text>
      ) : null}
    </Stack>
  );
}

function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <Stack gap={2.5}>
      <Text as="h3" size="sm" weight="semibold">
        {`${number}. ${title}`}
      </Text>
      {children}
    </Stack>
  );
}

function SetupCommand({ command }: { command: string }) {
  return (
    <>
      <Text as="p" size="sm" tone="secondary">
        Run this in a terminal, then start or restart Claude Code, Codex or Cursor. You only need to do this
        once on each computer.
      </Text>
      <CopyBlock value={command} />
    </>
  );
}

/** A value shown in full, wrapped if long, with a Copy button. */
function CopyBlock({ value }: { value: string }) {
  return (
    <Row gap={2} align="center">
      <Stack grow minWidth={0}>
        <CodeBlock size="sm" wrap>
          {value}
        </CodeBlock>
      </Stack>
      <CopyButton value={value} />
    </Row>
  );
}

/** A Copy button for a value shown in full beside it. */
function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <Button
      size="sm"
      // writeText must run synchronously in the handler: WebKit revokes clipboard permission across an await.
      onClick={() => {
        navigator.clipboard.writeText(value).then(() => setCopied(true)).catch(() => {});
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </Button>
  );
}
