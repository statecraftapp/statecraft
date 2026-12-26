import { useEffect, useMemo, useState } from 'react';
import { useAction } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { parseRepoPath } from '../../../backend/lib/repoPath';
import { RepoCombobox, type RepoComboboxEntry } from '../github/RepoCombobox';
import { Field } from '../../ui';
import type { FieldLabelLook } from './GitHostSourceFields';

// Branch/ref picker backed by git smart-HTTP ref advertisement
// (`backend/lib/refAdvertisement.ts`). Loads after a valid repo path is
// entered, works unauthenticated for public repos, and falls back to free-text
// input if listing fails.

export type RefFieldSource =
  | { kind: 'github'; repo: string }
  | { kind: 'git'; host: string; repoPath: string; connectionId: Id<'gitConnections'> | null };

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
  size?: 'regular' | 'lg';
}) {
  const listGitRefs = useAction(api.gitRefs.listGitRefs);
  const [refs, setRefs] = useState<RepoComboboxEntry[] | null>(null);
  const [defaultBranch, setDefaultBranch] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Only query once the path passes the same `parseRepoPath` check used
  // server-side. Serialized so the effect compares by value even though callers
  // recreate `source` each render.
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
          // Non-fatal: the field stays editable and blank means the default branch.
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
        // Shown when refs could not be listed rather than claiming the repo has none.
        emptyLabel="Could not list branches — type any branch, tag or SHA"
        // Filtering is client-side, so refs beyond the server cap must be typed in full.
        orderNote={truncated ? '(partial list — type a name in full to use it)' : ''}
      />
    </Field>
  );
}
