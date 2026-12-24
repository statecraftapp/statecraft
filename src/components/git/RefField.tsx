import { useEffect, useMemo, useState } from 'react';
import { useAction } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { parseRepoPath } from '../../../backend/lib/repoPath';
import { RepoCombobox, type RepoComboboxEntry } from '../github/RepoCombobox';
import { Field } from '../../ui';
import type { FieldLabelLook } from './GitHostSourceFields';

// "Branch or ref", as a picker rather than a text box (issue #207).
//
// Both import forms already collected a `ref` and already sent it — but only
// rendered the input for the GitHub source, so every import from a connected git
// host silently got the default branch and the value was thrown away. Fixing
// that by un-hiding the text box was the small version; this is the one worth
// having, because a branch you have to spell exactly is a clone failure you find
// out about on the run page.
//
// It lists from the git smart-HTTP ref advertisement, which is why one component
// serves every host — see `backend/lib/refAdvertisement.ts`. Three consequences
// that shape this component:
//
//   - It needs a repo path first, so the list loads AFTER the repo field is
//     answered, and reloads when it changes.
//   - It works with no credential, so the list populates for a public repo with
//     nothing connected.
//   - It can legitimately fail (private repo, no credential yet, host down) and
//     that must never block the form. A failure leaves a plain, free-typeable
//     field — which is exactly what the field used to be.

export type RefFieldSource =
  | { kind: 'github'; repo: string }
  | { kind: 'git'; host: string; repoPath: string; connectionId: Id<'gitConnections'> | null };

/** The user is still typing; don't ask the host about a half-written path. */
const DEBOUNCE_MS = 400;

export function RefField({
  source,
  value,
  onChange,
  labelStyle,
  size,
}: {
  source: RefFieldSource | null;
  value: string;
  onChange: (v: string) => void;
  labelStyle?: FieldLabelLook;
  /** The input's size. `lg` on the import forms' raised card. */
  size?: 'regular' | 'lg';
}) {
  const listGitRefs = useAction(api.gitRefs.listGitRefs);
  const [refs, setRefs] = useState<RepoComboboxEntry[] | null>(null);
  const [defaultBranch, setDefaultBranch] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The path is only worth asking about once it parses. `parseRepoPath` is the
  // same gate the action applies server-side, so this skips exactly the requests
  // that would have come back empty.
  //
  // Serialized rather than kept as an object because the caller rebuilds
  // `source` every render; a string dep compares by value, so the effect below
  // re-runs when the repo actually changes and not merely when the form redraws.
  const key = useMemo(() => {
    if (!source) return null;
    const path = source.kind === 'github' ? source.repo : source.repoPath;
    if (!parseRepoPath(path ?? '')) return null;
    return JSON.stringify(source);
  }, [source]);

  useEffect(() => {
    if (!key) {
      setRefs(null);
      setDefaultBranch(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    const timer = setTimeout(() => {
      listGitRefs({ source: JSON.parse(key) })
        .then((res) => {
          if (cancelled) return;
          setDefaultBranch(res.defaultBranch);
          setTruncated(res.truncated);
          setRefs(
            res.refs.map((r) => ({
              fullName: r.name,
              private: false,
              badge:
                r.kind === 'tag' ? 'tag' : r.name === res.defaultBranch ? 'default' : null,
            })),
          );
          // A failure here is informational, never fatal — the field below stays
          // typeable, and an empty branch means "the default branch" anyway.
          setError(
            res.error === 'unauthorized'
              ? "this credential cannot read that repo"
              : res.error === 'not_found'
                ? 'no repo at that path'
                : res.error
                  ? "could not reach the host"
                  : null,
          );
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load branches');
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, listGitRefs]);

  const filtered = useMemo(() => {
    if (!refs) return [] as RepoComboboxEntry[];
    const q = value.trim().toLowerCase();
    if (!q) return refs;
    return refs.filter((r) => r.fullName.toLowerCase().includes(q));
  }, [refs, value]);

  return (
    <Field label="Branch or ref" labelStyle={labelStyle ?? 'sentence'} hint="Leave blank for the default branch.">
      <RepoCombobox
        value={value}
        onChange={onChange}
        size={size}
        ghReady={!!key}
        repos={filtered}
        totalCount={refs?.length ?? 0}
        loading={loading}
        error={error}
        placeholder={defaultBranch ? `${defaultBranch} (default)` : '(default branch)'}
        manageRepoAccessUrl={null}
        noun={{ singular: 'branch', plural: 'branches' }}
        // NOT "this repo has no branches" — every repo with a commit has one.
        // Landing here means we couldn't read them, and saying so keeps the
        // empty field from looking like a broken picker.
        emptyLabel="Could not list branches — type any branch, tag or SHA"
        // Filtering happens client-side, so a ref cut by the cap can't be
        // reached by typing more of its name. Saying the list is partial is the
        // difference between "type it in full" and "that branch doesn't exist".
        orderNote={truncated ? '(partial list — type a name in full to use it)' : ''}
      />
    </Field>
  );
}
