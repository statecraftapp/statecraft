import React, { useMemo, useState } from 'react';
import { useMutation, useQuery } from '../../../server/runtime/react';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { useDesignSystem } from '../../store/DesignSystemContext';
import { useErrorState } from '../../hooks/useErrorState';
import { ErrorBanner } from '../ErrorBanner';
import { ServerAgentKeyNotice } from '../account/ServerAgentKeyNotice';
import { useCodingAgentRoute } from '../runs/useCodingAgentRoute';
import { Button, Card, Divider, Field, Input, PageHeader, Row, Select, Stack, Text } from '../../ui';

interface Props {
  workspaceId: Id<'workspaces'>;
  onCancel: () => void;
}

/**
 * Kickoff form for an Import-from-Figma run. Sits behind a Figma-connection
 * gate (the worker fetches the OAuth token by run): if the user hasn't
 * connected Figma, the form shows a "Connect Figma" CTA pointing at the
 * Account → Integrations page. Otherwise it takes a Figma file URL + a design
 * system (the project's framework is inferred from the DS, like the repo form),
 * creates the run, and navigates to the run route where the frame picker lives.
 */
export function ImportFromFigmaForm({ workspaceId, onCancel }: Props) {
  const { adapters } = useDesignSystem();
  const connection = useQuery(api.figma.getFigmaConnection, {});
  const create = useMutation(api.figmaImports.create);
  const agentRoute = useCodingAgentRoute();
  const navigate = useNavigate();

  const [designSystemId, setDesignSystemId] = useState<string>('');
  const [figmaUrl, setFigmaUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  // PR-review ephemerals aren't pickable DSes (mirrors the repo form).
  const selectableAdapters = useMemo(
    () => adapters.filter((a) => a.prReviewRunId === undefined),
    [adapters],
  );
  const userAdapters = selectableAdapters
    .filter((a) => !a.builtinKey)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const defaultAdapters = selectableAdapters
    .filter((a) => !!a.builtinKey)
    .sort((a, b) => a.name.localeCompare(b.name));

  const selectedAdapter = selectableAdapters.find((a) => a.id === designSystemId) ?? null;
  const framework: 'react' | 'vue' = selectedAdapter?.framework === 'vue' ? 'vue' : 'react';

  React.useEffect(() => {
    if (designSystemId && !selectableAdapters.some((a) => a.id === designSystemId)) {
      setDesignSystemId('');
    }
  }, [selectableAdapters, designSystemId]);

  const connectionLoading = connection === undefined;
  const connected = !!connection;
  const needsKey = !agentRoute.loading && agentRoute.route === 'needsKey';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    clearError();
    if (!designSystemId || !figmaUrl.trim()) return;
    setSubmitting(true);
    try {
      const { runId } = await create({
        workspaceId,
        designSystemId: designSystemId as Id<'designSystems'>,
        framework,
        figmaUrl: figmaUrl.trim(),
        codingAgent: agentRoute.codingAgentName,
      });
      navigate({ to: '/w/$workspaceId/figma-import/$runId', params: { workspaceId, runId } });
    } catch (err) {
      handleError(err, 'Failed to start Figma import');
      setSubmitting(false);
    }
  };

  return (
    <Stack as="form" onSubmit={handleSubmit} gap={6} maxWidth={720}>
      <PageHeader
        title="Import from Figma"
        description="Point at a Figma file and Statecraft recreates its frames on the canvas using your design system where it can — a best-effort starting point you then refine."
        spaceBelow={2}
      />

      {/* Connection gate */}
      {connectionLoading ? (
        <Text as="div" size="base" tone="secondary">Loading…</Text>
      ) : !connected ? (
        <Card tone="quiet" paddingY={4} paddingX={5}>
          <Row justify="between" gap={4} wrap>
            <Text as="div" size="base">
              <strong>Connect Figma to continue.</strong> Statecraft needs read-only
              access to your Figma files to import them.
            </Text>
            <Button asChild variant="primary">
              <a href="/account/integrations">Connect Figma</a>
            </Button>
          </Row>
        </Card>
      ) : (
        <Text as="div" size="sm" tone="secondary">
          Connected to Figma as <strong>{connection.handle}</strong>.
        </Text>
      )}

      {connected && needsKey ? (
        <ServerAgentKeyNotice
          featureLabel="importing from Figma"
          desktopPath={window.location.pathname}
        />
      ) : null}

      {/* Figma file URL */}
      <Field
        label="Figma file URL"
        labelStyle="sentence"
        hint="In Figma: Share → Copy link. You'll pick which frames to import on the next screen."
      >
        <Input
          type="text"
          onPanel
          value={figmaUrl}
          onChange={(e) => setFigmaUrl(e.target.value)}
          placeholder="https://www.figma.com/design/…"
          disabled={!connected}
        />
      </Field>

      {/* design system — framework inferred from the choice */}
      <Field
        label="Design system"
        labelStyle="sentence"
        hint={
          selectedAdapter
            ? `Imported as a ${framework === 'vue' ? 'Vue' : 'React'} project — inferred from this design system.`
            : 'The project framework (React or Vue) is set by the design system you pick.'
        }
      >
        <Select
          onPanel
          value={designSystemId}
          onChange={(e) => setDesignSystemId(e.target.value)}
          disabled={selectableAdapters.length === 0}
        >
          {selectableAdapters.length === 0 ? (
            <option value="">No design systems in this workspace</option>
          ) : (
            <>
              <option value="">Select a design system…</option>
              {(['react', 'vue'] as const).map((fw) => {
                const items = [
                  ...userAdapters.filter((a) => (a.framework ?? 'react') === fw),
                  ...defaultAdapters.filter((a) => (a.framework ?? 'react') === fw),
                ];
                if (items.length === 0) return null;
                return (
                  <optgroup key={fw} label={fw === 'vue' ? 'Vue' : 'React'}>
                    {items.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </optgroup>
                );
              })}
            </>
          )}
        </Select>
      </Field>
      {error && <ErrorBanner error={error} onDismiss={clearError} />}

      {/* footer */}
      <Stack gap={5}>
        <Divider />
        <Row justify="between" gap={3} wrap>
          <Text size="xs" tone="secondary">
            Read-only — your Figma file is never modified.
          </Text>
          <Row gap={2}>
            <Button variant="secondary" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={
                submitting ||
                !connected ||
                agentRoute.loading ||
                needsKey ||
                !figmaUrl.trim() ||
                !designSystemId ||
                selectableAdapters.length === 0
              }
            >
              {submitting ? 'Starting…' : 'Find frames'}
            </Button>
          </Row>
        </Row>
      </Stack>
    </Stack>
  );
}
