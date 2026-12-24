import { useNavigate, useParams } from '@tanstack/react-router';
import { useQuery } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { useDesignSystem } from '../store/DesignSystemContext';
import { downloadStatecraftYaml } from './DesignSystemsRoute';
import { DesignSystemDetailBody, StatusPill } from '../components/DesignSystemDetailBody';
import { ComponentEditControl } from '../components/componentEditing/ComponentsEditList';
import { PendingEditsSection } from '../components/componentEditing/PendingEditsSection';
import { ConnectSourceButton } from '../components/componentEditing/ConnectSourceButton';
import { componentPackage } from '../components/componentEditing/componentTarget';
import { RepoSourceStatus, RepoUpdateStatus, UpdateFromRepoButton } from '../components/UpdateFromRepo';
import { Button, Page, PageHeader, Row, Stack, Text } from '../ui';
import { runtimeConfig } from '../lib/runtimeConfig';
import { LatestBuildFailedCallout } from '../components/LatestBuildFailedCallout';
import { DevServerStatusCallout } from '../components/DevServerStatusCallout';
import { RebuildLoopCallout } from '../components/RebuildLoopCallout';
import { rebuildLoopNotice } from '../lib/rebuildLoopText';
import { buildFailureLabel } from '../components/buildFailureText';

// Per-design-system detail page (redesign): a live look at a workspace design
// system, covering its status, a token fingerprint (colour / type / rhythm),
// and the component catalog. The preview / tokens / catalog body is
// `DesignSystemDetailBody`. Editing
// still happens in the YAML editor, reached via the "Edit YAML" action (the
// child `design-systems/$dsId/yaml` route).

export function DesignSystemDetailRoute() {
  const { workspaceId, dsId } = useParams({
    from: '/w/$workspaceId/design-systems/$dsId',
  });
  const wsId = workspaceId as Id<'workspaces'>;
  const navigate = useNavigate();

  const { adapters, customErrors, customPending } = useDesignSystem();
  const customs = useQuery(api.designSystems.listSlimForWorkspace, { workspaceId: wsId });
  const row = customs?.find((c) => c._id === dsId);
  // Only a team server updates design systems from their repos. In Local mode
  // the folder on this computer is the source. `runtimeConfig().localMode` is
  // the signal the rest of the page's text uses, so the two always agree.
  const repoUpdates = !runtimeConfig().localMode;
  // Only the "Download statecraft.yaml" action needs body text here, and only
  // for this one row. Everything else on the page comes from the row or from
  // the already-resolved adapter.
  const bodies = useQuery(
    api.designSystems.getBodiesByIds,
    row ? { ids: [row._id] } : 'skip',
  );
  const body = bodies?.[0];
  const adapter = adapters.find((a) => a.id === dsId);
  const resolveError = customErrors.find((e) => e.id === dsId);
  const resolvePending = customPending.find((p) => p.id === dsId);

  const name = adapter?.name ?? row?.name ?? 'Design system';
  const framework = adapter?.framework === 'vue' ? 'Vue' : 'React';
  const components = adapter?.components ?? [];
  const tokens = adapter?.tokens;
  const tokenCount = tokens
    ? Object.values(tokens).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0)
    : 0;

  // Validity comes from the context's resolve pass, which already parsed this
  // row's YAML to build its adapter, so there is no second parse here. This
  // page used to re-run the schema validator itself, which meant it needed the
  // yaml body and, before it was memoised, re-validated a component-heavy
  // design system on every unrelated render.
  const yamlValid = !resolveError;
  // The stored YAML is the last version that built, so it resolves even when
  // the repo's current file was refused. Whether the caller's latest change
  // failed comes from the server. See `sharedBuildFailure`.
  const publishedAtMs = row?.publishedBundle?.publishedAt;
  const buildFailure = row?.buildFailure ?? null;
  const devServer =
    row?.devServerStartedAtMs !== undefined || row?.personalDevServerStartedAtMs !== undefined;
  const rebuildLoop = rebuildLoopNotice(row?.status);

  const breadcrumb = [
    { label: 'Design systems', to: `/w/${workspaceId}/design-systems` },
    { label: name },
  ];

  // Loading / not-found guards.
  if (customs === undefined) {
    return (
      <AppShell chrome="detail" breadcrumb={breadcrumb}>
        <Page>
          <Stack paddingY={6}>
            <Text as="p" size="sm" tone="secondary">
              Loading…
            </Text>
          </Stack>
        </Page>
      </AppShell>
    );
  }
  if (!row) {
    return (
      <AppShell chrome="detail" breadcrumb={breadcrumb}>
        <Page>
          <Stack paddingY={6}>
            <Text as="p" size="sm" tone="secondary">
              This design system does not exist in this workspace.
            </Text>
          </Stack>
        </Page>
      </AppShell>
    );
  }

  const canDownload = !!(body?.manifestYaml || body?.generatedStatecraftYaml);

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      <Page>
        <PageHeader
          align="start"
          title={
            <Row as="span" gap={2.5}>
              {name}
              <StatusPill
                ok={
                  resolveError || buildFailure ? false : resolvePending ? undefined : yamlValid
                }
                warning={!resolveError && !!buildFailure && publishedAtMs !== undefined}
                label={
                  resolveError
                    ? 'Failed to load'
                    : buildFailure
                      ? buildFailureLabel(buildFailure)
                      : resolvePending
                        ? 'Resolving…'
                        : yamlValid
                          ? 'Valid'
                          : 'Invalid YAML'
                }
              />
            </Row>
          }
          description={
            <Text as="span" size="sm">
            <Row as="span" gap={2} wrap>
              <Text as="code" size="xs" mono>
                {row.slug}.yaml
              </Text>
              <Text tone="tertiary">·</Text> {framework}
              {row.builtinKey && (
                <>
                  <Text tone="tertiary">·</Text> Gallery
                </>
              )}
              {components.length > 0 && (
                <>
                  <Text tone="tertiary">·</Text> {components.length} components
                </>
              )}
              {tokenCount > 0 && (
                <>
                  <Text tone="tertiary">·</Text> {tokenCount} tokens
                </>
              )}
            </Row>
            </Text>
          }
          actions={
            <>
              {canDownload && body && (
                <Button onClick={() => downloadStatecraftYaml({ slug: row.slug, ...body })}>
                  Download statecraft.yaml
                </Button>
              )}
              <Button
                onClick={() =>
                  navigate({
                    to: '/w/$workspaceId/design-systems/$dsId/yaml',
                    params: { workspaceId: wsId, dsId },
                  })
                }
              >
                Edit YAML
              </Button>
              {/* Connect is offered until there is a repository: with no source,
                  or with only a folder. A repository set in statecraft.yaml is
                  changed there. Built-ins live in Statecraft, not in a repo. */}
              {repoUpdates && row?.repoSource && row.repoSource.kind !== 'folder' && (
                <UpdateFromRepoButton designSystemId={row._id} repoUpdate={row.repoUpdate} />
              )}
              {row && (!row.repoSource || row.repoSource.kind === 'folder') && !row.builtinKey && (
                <ConnectSourceButton
                  workspaceId={wsId}
                  designSystemId={dsId}
                  designSystemName={name}
                />
              )}
            </>
          }
        />

        {buildFailure && (
          <Stack paddingBottom={6}>
            <LatestBuildFailedCallout
              failure={buildFailure}
              publishedAtMs={publishedAtMs}
              devServer={devServer}
            />
          </Stack>
        )}

        {row.devServerNotice && (
          <Stack paddingBottom={6}>
            <DevServerStatusCallout
              notice={row.devServerNotice}
              personalRunning={row.personalDevServerStartedAtMs !== undefined}
              teamRunning={row.devServerStartedAtMs !== undefined}
            />
          </Stack>
        )}

        {rebuildLoop && (
          <Stack paddingBottom={6}>
            <RebuildLoopCallout notice={rebuildLoop} />
          </Stack>
        )}

        {/* Gallery libraries come from Statecraft, so a missing repo is expected. */}
        {row && !row.builtinKey && !row.installedFromBuiltinKey && (
          <Stack paddingBottom={6} gap={3}>
            <RepoSourceStatus
              workspaceId={wsId}
              designSystemId={row._id}
              designSystemName={name}
              repoSource={row.repoSource}
              fromManifest={row.repoSourceFromManifest}
            />
            {repoUpdates && row.repoUpdate && <RepoUpdateStatus repoUpdate={row.repoUpdate} />}
          </Stack>
        )}

        <PendingEditsSection
          workspaceId={wsId}
          designSystemId={dsId as Id<'designSystems'>}
          designSystemName={name}
          repoSourceKind={row?.repoSource?.kind}
          folderLabel={row?.repoSource?.label}
        />

        <DesignSystemDetailBody
          adapter={adapter}
          resolveError={!!resolveError}
          resolvePending={!!resolvePending}
          resolveErrorMessage={resolveError?.message}
          renderComponentAction={(component) => (
            <ComponentEditControl
              workspaceId={wsId}
              designSystemId={dsId as Id<'designSystems'>}
              componentName={component.name}
              componentLabel={component.label}
              repoSourceKind={row?.repoSource?.kind}
              fromPackage={componentPackage(row?.packageExports, component.name)}
              // Built-in and gallery systems have no reachable source: their
              // components live in Statecraft, not in a repository.
              editable={
                !row?.builtinKey &&
                !row?.installedFromBuiltinKey &&
                Boolean(row?.repoSource || row?.publishedBundle)
              }
            />
          )}
        />
      </Page>
    </AppShell>
  );
}
