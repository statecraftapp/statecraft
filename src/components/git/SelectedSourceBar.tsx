import React from 'react';
import { Link } from '@tanstack/react-router';
import { ErrorBanner } from '../ErrorBanner';
import { ImportSourceMenu } from './ImportSourceMenu';
import { useGitlabConnect } from './useGitlabConnect';
import { Button, GroupedList, GroupedRow, Notice, Stack } from '../../ui';
import {
  IMPORT_SOURCE_LABEL,
  importSourceTile,
  useImportSources,
  type ImportSource,
} from './importSources';

// The chosen source, shown at the top of an import form, with a "Change" that
// reopens the same menu the choice was made in.
//
// It reads as a heading rather than a control on purpose: the decision is
// already made by the time this page exists, and re-litigating it is the rare
// path. What it must NOT be is a picker — that's what made the form reflow.

export function SelectedSourceBar({
  source,
  onChange,
}: {
  source: ImportSource;
  onChange: (source: ImportSource) => void;
}) {
  const [menuOpen, setMenuOpen] = React.useState(false);
  const { byId } = useImportSources();
  const row = byId[source];

  return (
    <GroupedList>
      <GroupedRow
        lead={importSourceTile(source)}
        title={IMPORT_SOURCE_LABEL[source]}
        status={row?.status ?? ''}
        trailing={
          <ImportSourceMenu
            open={menuOpen}
            onOpenChange={setMenuOpen}
            onPick={(next) => {
              setMenuOpen(false);
              if (next !== source) onChange(next);
            }}
            trigger={
              <Button size="sm" aria-haspopup="menu" aria-expanded={menuOpen}>
                Change
              </Button>
            }
          />
        }
      />
    </GroupedList>
  );
}

/**
 * What sits where the fields would be when the chosen source has no credential.
 *
 * The old form put this decision in the source list itself, which meant an
 * unconnected row could not be selected without the fields below it collapsing
 * into a sentence. Here it is simply this source's *state* — one panel, in the
 * place the fields will occupy once it's connected.
 */
export function SourceConnectPanel({ source }: { source: ImportSource }) {
  const gitlab = useGitlabConnect();

  return (
    <Stack gap={3}>
      <Notice
        tone="accent"
        icon={source === 'gitlab' ? 'gitBranch' : 'globe'}
        title={source === 'gitlab' ? 'Connect GitLab to import from it.' : 'No git hosts connected.'}
        action={
          source === 'gitlab' ? (
            <Button
              variant="primary"
              size="sm"
              onClick={() => void gitlab.connect('read')}
              disabled={gitlab.busy}
            >
              {gitlab.busy ? 'Opening GitLab…' : 'Connect GitLab'}
            </Button>
          ) : (
            <Button asChild variant="primary" size="sm">
              <Link to="/account/integrations">Connect a host</Link>
            </Button>
          )
        }
      >
        {source === 'gitlab'
          ? 'Read access covers imports and implementation plans — opening merge requests needs a wider authorization, which we ask for separately.'
          : 'Add an access token for Gitea, Bitbucket, a self-hosted GitLab, or any other HTTPS git host.'}
      </Notice>
      {gitlab.error ? (
        <ErrorBanner error={gitlab.error} onDismiss={gitlab.clearError} compact />
      ) : null}
    </Stack>
  );
}
