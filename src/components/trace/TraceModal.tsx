import { useMemo, useState } from 'react';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { useMutation } from '../../../server/runtime/react';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import type { Project } from '../../types';
import { useDesignSystem } from '../../store/DesignSystemContext';
import { useErrorState } from '../../hooks/useErrorState';
import { ErrorBanner } from '../ErrorBanner';
import { OutboundModalShell } from '../outbound/OutboundModalShell';
import { Button, Field, FieldLabel, Input, Row, Select, Stack, Text, Textarea } from '../../ui';
import { isSelectableDesignSystem } from '../../adapters/designSystemVisibility';
import { ServerAgentKeyNotice } from '../account/ServerAgentKeyNotice';
import { useCodingAgentRoute } from '../runs/useCodingAgentRoute';

// Trace (issue #225): capture any live web page and rebuild it as a frame in
// the user's design system — not a clone of the source's look. Opened from the
// editor dock; when an active project is present the default destination is
// "add a frame to this project", otherwise the user mints a new project.
type SourceKind = 'url' | 'html';
type Destination = 'existing' | 'new';

export function TraceModal({
  workspaceId,
  project,
  onClose,
}: {
  workspaceId: Id<'workspaces'>;
  // The currently-open project, if any. When present, "add to this project" is
  // offered; otherwise only "new project" is available.
  project?: Project;
  onClose: () => void;
}) {
  const create = useMutation(api.traceRuns.create);
  const agentRoute = useCodingAgentRoute();
  const navigate = useNavigate();
  const { adapters } = useDesignSystem();

  const canAddToProject = !!project && !project.id.startsWith('p-pending-');

  const [sourceKind, setSourceKind] = useState<SourceKind>('url');
  const [url, setUrl] = useState('');
  const [html, setHtml] = useState('');
  const [note, setNote] = useState('');
  const [destination, setDestination] = useState<Destination>(canAddToProject ? 'existing' : 'new');

  // New-project DS picker. There is no framework to choose: `traceRuns.create`
  // resolves it from the chosen design system and never trusts a client value,
  // so asking first and then filtering this list by the answer only added a
  // step — and could bottom out in "No react design systems" when every system
  // in the workspace was Vue. The framework is shown per option instead.
  const pickableAdapters = useMemo(
    () =>
      adapters
        .filter(isSelectableDesignSystem)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [adapters],
  );
  const [designSystemId, setDesignSystemId] = useState<string>('');
  const effectiveDsId =
    designSystemId && pickableAdapters.some((a) => a.id === designSystemId)
      ? designSystemId
      : pickableAdapters[0]?.id ?? '';

  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const needsKey = !agentRoute.loading && agentRoute.route === 'needsKey';
  const urlValid = /^https?:\/\/\S+$/i.test(url.trim());
  const sourceReady = sourceKind === 'url' ? urlValid : html.trim().length > 0;
  const destinationReady = destination === 'existing' ? canAddToProject : !!effectiveDsId;
  const canSubmit =
    sourceReady && destinationReady && !agentRoute.loading && !needsKey && !submitting;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    clearError();
    try {
      const { runId } = await create({
        workspaceId,
        capture: {
          kind: sourceKind,
          url: sourceKind === 'url' ? url.trim() : undefined,
          html: sourceKind === 'html' ? html : undefined,
          note: note.trim() || undefined,
        },
        destination:
          destination === 'existing' && project
            ? { kind: 'existing-project', projectId: project.id as Id<'projects'> }
            : { kind: 'new-project', designSystemId: effectiveDsId as Id<'designSystems'> },
        codingAgent: agentRoute.codingAgentName,
      });
      if (agentRoute.codingAgentName) await agentRoute.startAgent(runId, 'trace');
      navigate({ to: '/w/$workspaceId/trace/$runId', params: { workspaceId, runId } });
    } catch (err) {
      handleError(err, 'Failed to start trace');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <OutboundModalShell
      title="Trace a live page"
      subtitle="Capture any web page and rebuild it as a frame in your design system — your components and tokens, not a clone of the source's look. It lands as a real frame you can wire states onto."
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" form="trace-form" variant="primary" disabled={!canSubmit}>
            {submitting ? 'Starting…' : 'Trace page'}
          </Button>
        </>
      }
    >
      <Stack as="form" id="trace-form" onSubmit={handleSubmit} gap={4}>
        {needsKey ? (
          <ServerAgentKeyNotice
            featureLabel="tracing a page"
            desktopPath={window.location.pathname}
          />
        ) : null}
        {/* Source */}
        <Stack gap={2}>
          <FieldLabel>What to capture</FieldLabel>
          <Row gap={4}>
            <Row as="label" gap={2}>
              <input type="radio" checked={sourceKind === 'url'} onChange={() => setSourceKind('url')} />
              <span>A URL</span>
            </Row>
            <Row as="label" gap={2}>
              <input type="radio" checked={sourceKind === 'html'} onChange={() => setSourceKind('html')} />
              <span>Pasted HTML</span>
            </Row>
          </Row>
          {sourceKind === 'url' ? (
            <>
              <Input
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com/pricing"
                autoFocus
              />
              <Text size="xs" tone="secondary">
                {runtimeConfig().localMode
                  ? 'Statecraft opens the page in a headless browser and records a screenshot and its structure. Addresses on this computer, such as localhost:3000, work.'
                  : 'Statecraft opens the page in a headless browser and records a screenshot and its structure. Private network addresses only work if the person who runs this server allows them.'}
              </Text>
            </>
          ) : (
            <>
              <Textarea
                mono
                value={html}
                onChange={(e) => setHtml(e.target.value)}
                rows={6}
                placeholder="Paste a page's HTML (View Source or DevTools → Copy outerHTML)…"
              />
              <Text size="xs" tone="secondary">
                For logged-in / private pages. No screenshot (degraded) — the rebuild works from the
                markup structure, text, and styles.
              </Text>
            </>
          )}
        </Stack>

        {/* Focus note */}
        <Field label="Focus (optional)">
          <Input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. just the pricing table, ignore the footer"
          />
        </Field>

        {/* Destination */}
        <Stack gap={2}>
          <FieldLabel>Where should the frame go?</FieldLabel>
          <Stack gap={1.5}>
            <Row as="label" gap={2} align="baseline">
              <input
                type="radio"
                checked={destination === 'existing'}
                onChange={() => setDestination('existing')}
                disabled={!canAddToProject}
              />
              <Stack>
                <Text tone={canAddToProject ? undefined : 'tertiary'}>Add a frame to this project</Text>
                <Text size="xs" tone={canAddToProject ? 'secondary' : 'tertiary'}>
                  {project ? `Appends to "${project.name}" (its DS + framework).` : 'Open a project first.'}
                </Text>
              </Stack>
            </Row>
            <Row as="label" gap={2} align="baseline">
              <input
                type="radio"
                checked={destination === 'new'}
                onChange={() => setDestination('new')}
              />
              <Stack>
                <Text>New project</Text>
                <Text size="xs" tone="secondary">
                  Mints a fresh project against a design system you pick.
                </Text>
              </Stack>
            </Row>
          </Stack>
        </Stack>

        {destination === 'new' ? (
          <Field label="Design system">
            <Select
              value={effectiveDsId}
              onChange={(e) => setDesignSystemId(e.target.value)}
              disabled={pickableAdapters.length === 0}
            >
              {pickableAdapters.length === 0 ? (
                <option value="">No design systems in this workspace</option>
              ) : (
                pickableAdapters.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.framework ?? 'react'})
                  </option>
                ))
              )}
            </Select>
          </Field>
        ) : null}

        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}
      </Stack>
    </OutboundModalShell>
  );
}
