import { useState } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { runtimeConfig } from '../lib/runtimeConfig';
import { ciPublishCommand } from '../lib/ciPublishCommand';
import {
  Button, Callout, Checkbox, CodeBlock, CopyField, Disclosure, List, ListItem, Field, FieldLabel, Input, Row, Stack, Table, TableCell, TableRow, Text,
} from '../ui';

const TOKEN_COLS = 'minmax(0, 1fr) 108px 84px 84px 56px';

interface Props {
  workspaceId: Id<'workspaces'>;
  workspaceSlug: string;
  isEditor: boolean;
}

export function WorkspaceTokensPanel({ workspaceId, workspaceSlug: _workspaceSlug, isEditor }: Props) {
  const tokens = useQuery(api.workspaceApiTokens.list, { workspaceId });
  const createToken = useMutation(api.workspaceApiTokens.create);
  const revoke = useMutation(api.workspaceApiTokens.revoke);

  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  // At least one scope is required server-side; default the publish scope on
  // so the form's first-run shape matches the old "always bundle:publish"
  // behaviour.
  const [scopePublish, setScopePublish] = useState(true);
  const [scopePrReview, setScopePrReview] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createdPlaintext, setCreatedPlaintext] = useState<string | null>(null);
  const createErr = useErrorState();
  const revokeErr = useErrorState();

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || creating) return;
    const scopes: Array<'bundle:publish' | 'pr-review:run'> = [];
    if (scopePublish) scopes.push('bundle:publish');
    if (scopePrReview) scopes.push('pr-review:run');
    if (scopes.length === 0) {
      createErr.setError({
        code: 'VALIDATION',
        title: 'Pick at least one scope',
        message: 'A token must grant at least one of bundle:publish or pr-review:run.',
      });
      return;
    }
    setCreating(true);
    createErr.clearError();
    try {
      const { token } = await createToken({
        workspaceId,
        name: newName.trim(),
        scopes,
      });
      setCreatedPlaintext(token);
      setNewName('');
      setScopePublish(true);
      setScopePrReview(false);
      setShowCreate(false);
    } catch (err) {
      createErr.handleError(err, 'Failed to create token');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (tokenId: Id<'workspaceApiTokens'>, name: string) => {
    if (!confirm(`Revoke API token "${name}"? CI runs using it will start failing.`)) return;
    revokeErr.clearError();
    try {
      await revoke({ tokenId });
    } catch (err) {
      revokeErr.handleError(err, 'Failed to revoke token');
    }
  };

  const serverAddress = runtimeConfig().editorOrigin ?? window.location.origin;
  const activeTokens = tokens?.filter((t) => t.revokedAt === null) ?? [];
  const revokedTokens = tokens?.filter((t) => t.revokedAt !== null) ?? [];

  return (
    <Stack gap={4}>
      <Row gap={3} align="start" justify="between" wrap>
        <Text as="p" size="sm" tone="secondary" lineHeight="normal" maxWidth={460}>
          CI uses a token to publish a <code>source.live: true</code> design system. Save the token as a secret
          named <code>STATECRAFT_TOKEN</code> in your CI, then run{' '}
          <code>{ciPublishCommand(serverAddress)}</code>.
        </Text>
        {isEditor && !showCreate && createdPlaintext === null && (
          <Stack noShrink>
            <Button variant="secondary" onClick={() => setShowCreate(true)}>
              Create token
            </Button>
          </Stack>
        )}
      </Row>

      {createdPlaintext && (
        <Callout
          tone="warning"
          title="Save this token now — it will not be shown again."
          note={
            <CopyField
              value={createdPlaintext}
              label="API token"
              actions={
                <Button variant="primary" onClick={() => setCreatedPlaintext(null)}>
                  I've saved it
                </Button>
              }
            />
          }
        />
      )}

      {showCreate && (
        <Stack as="form" gap={4} onSubmit={handleCreate}>
          <Field label="Token name">
            <Input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. ci-production"
              autoFocus
              maxLength={64}
            />
          </Field>
          <Stack gap={1.5}>
            <FieldLabel>Scopes</FieldLabel>
            <Stack gap={2}>
              <Checkbox
                checked={scopePublish}
                onChange={(e) => setScopePublish(e.target.checked)}
                label={
                  <span>
                    <code>bundle:publish</code> — publish a <code>source.live: true</code>{' '}
                    design system from CI via <code>statecraft design-system publish</code>.
                  </span>
                }
              />
              <Checkbox
                checked={scopePrReview}
                onChange={(e) => setScopePrReview(e.target.checked)}
                label={
                  <span>
                    <code>pr-review:run</code> — let the PR-review GitHub Action
                    generate visual previews for pull requests.
                  </span>
                }
              />
            </Stack>
          </Stack>
          <Stack gap={3}>
            <Row gap={2}>
              <Button
                type="submit"
                variant="primary"
                disabled={
                  !newName.trim() ||
                  creating ||
                  (!scopePublish && !scopePrReview)
                }
              >
                {creating ? 'Creating…' : 'Create token'}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setShowCreate(false);
                  setNewName('');
                  setScopePublish(true);
                  setScopePrReview(false);
                  createErr.clearError();
                }}
              >
                Cancel
              </Button>
            </Row>
            {createErr.error && (
              <ErrorBanner error={createErr.error} onDismiss={createErr.clearError} />
            )}
          </Stack>
        </Stack>
      )}
      {revokeErr.error && (
        <ErrorBanner error={revokeErr.error} onDismiss={revokeErr.clearError} />
      )}

      {tokens === undefined ? (
        <Text as="p" size="base" tone="secondary">Loading…</Text>
      ) : tokens.length === 0 ? (
        <Stack gap={2}>
          <Text as="p" size="sm" tone="secondary">
            No API tokens yet. Create one above, then use it in your CI workflow:
          </Text>
          <CodeBlock>
{`- uses: statecraftapp/statecraft/.github/actions/publish@v3
  with:
    statecraft-token: \${{ secrets.STATECRAFT_TOKEN }}
    statecraft-url: ${serverAddress}
    manifest: packages/ds/statecraft.yaml`}
          </CodeBlock>
        </Stack>
      ) : (
        <>
          {activeTokens.length > 0 && (
            <Table columns={TOKEN_COLS} gap={2} label="API tokens">
              <TableRow header>
                <TableCell header>Name</TableCell>
                <TableCell header>Scopes</TableCell>
                <TableCell header>Created</TableCell>
                <TableCell header>Last used</TableCell>
                <TableCell header align="end">Actions</TableCell>
              </TableRow>
              {activeTokens.map((t) => (
                <TableRow key={t._id}>
                  <TableCell>
                    <Text as="code" size="base">{t.name}</Text>
                  </TableCell>
                  <TableCell>
                    <Row gap={1} wrap>
                      {t.scopes.map((s) => (
                        <Text key={s} as="code" size="xs" tone="secondary">
                          {s}
                        </Text>
                      ))}
                    </Row>
                  </TableCell>
                  <TableCell>
                    <Text size="base" tone="secondary">{formatRelative(t.createdAt)}</Text>
                  </TableCell>
                  <TableCell>
                    <Text size="base" tone="secondary">
                      {t.lastUsedAt ? formatRelative(t.lastUsedAt) : 'never'}
                    </Text>
                  </TableCell>
                  <TableCell align="end">
                    {isEditor && (
                      <Button variant="secondary" size="sm" onClick={() => handleRevoke(t._id, t.name)}>
                        Revoke
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </Table>
          )}
          {revokedTokens.length > 0 && (
            <Disclosure summary={<Text size="base">Revoked tokens ({revokedTokens.length})</Text>}>
              <List size="base" tone="secondary">
                {revokedTokens.map((t) => (
                  <ListItem key={t._id}>
                    <code>{t.name}</code> — revoked {t.revokedAt ? formatRelative(t.revokedAt) : '?'}
                  </ListItem>
                ))}
              </List>
            </Disclosure>
          )}
        </>
      )}
    </Stack>
  );
}

function formatRelative(ts: number): string {
  const delta = Date.now() - ts;
  if (delta < 60_000) return 'just now';
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
  if (delta < 30 * 86_400_000) return `${Math.floor(delta / 86_400_000)}d ago`;
  return new Date(ts).toISOString().slice(0, 10);
}
