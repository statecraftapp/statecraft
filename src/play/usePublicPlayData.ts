import { useEffect, useState } from 'react';
import { useBackend } from '../../server/runtime/react';
import * as Y from 'yjs';
import { api } from '../../backend/_generated/api';
import { yDocToProject } from '../collab/yjsSchema';
import { parseDesignSystemYaml } from '../adapters/yamlSchema';
import { resolveCustomAdapter, type BundleUrlFetcher } from '../adapters/resolver';
import type { DesignSystemAdapter } from '../types/designSystem';
import type { Project } from '../types';

/**
 * Which of the loader's three round trips is in flight. Surfaced so the play
 * overlay can name the step the visitor is waiting on rather than spinning
 * anonymously (issue #264).
 */
export type PublicPlayLoadingPhase = 'project' | 'history' | 'design-system';

export type PublicPlayState =
  | { kind: 'loading'; phase: PublicPlayLoadingPhase }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; project: Project; adapter: DesignSystemAdapter };

/**
 * One-shot loader for the public play viewer, keyed on the project's
 * `shareSlug` (the opaque play-URL identifier; see `backend/play.ts`).
 * Fetches the bundled project+designSystem payload, replays the project's
 * yjs update log into a Y.Doc, materialises the `Project`, then resolves
 * the design system into a ready adapter.
 *
 * No reactive subscriptions and no writes: this is a read-only render
 * against whatever is persisted at load time. If the original project is
 * edited after the viewer loads, the preview does not update until the
 * visitor reloads.
 *
 * `yDocToProject` returns `canvasElements` and `stickyNotes` too, but
 * `PublicPlayRoute` deliberately renders only the requested state frame.
 * Canvas elements and sticky notes are studio-only annotations and do not
 * surface here. Do not add them to the public render without considering
 * the privacy implications (Play URLs are public; floating drafts may be
 * WIP).
 */
export function usePublicPlayData(shareSlug: string | null): PublicPlayState {
  const backend = useBackend();
  const [state, setState] = useState<PublicPlayState>({
    kind: 'loading',
    phase: 'project',
  });

  useEffect(() => {
    if (!shareSlug) {
      setState({ kind: 'not-found' });
      return;
    }
    let cancelled = false;
    setState({ kind: 'loading', phase: 'project' });

    (async () => {
      try {
        const bundle = await backend.query(api.play.getProjectByShareSlug, {
          shareSlug,
        });
        if (cancelled) return;
        if (!bundle) {
          setState({ kind: 'not-found' });
          return;
        }
        if (!bundle.designSystem) {
          setState({ kind: 'error', message: 'Design system not found.' });
          return;
        }

        setState({ kind: 'loading', phase: 'history' });
        const bytes = await backend.query(api.play.getSharedDoc, { shareSlug });
        if (cancelled) return;
        if (!bytes) {
          setState({ kind: 'not-found' });
          return;
        }
        const doc = new Y.Doc();
        Y.applyUpdate(doc, new Uint8Array(bytes));
        const project: Project = yDocToProject(doc);
        doc.destroy();
        if (!project.framework) project.framework = bundle.project.framework;

        const ds = bundle.designSystem;
        const parsedYaml = parseDesignSystemYaml(ds.yaml);
        if (!parsedYaml.ok) {
          const msg = parsedYaml.errors
            .map((e) => (e.path ? `${e.path}: ${e.message}` : e.message))
            .join('; ');
          setState({
            kind: 'error',
            message: `Design system YAML invalid: ${msg}`,
          });
          return;
        }

        const fetchBundleUrls: BundleUrlFetcher = async () => ({
          js: ds.bundleJsUrl,
          css: ds.bundleCssUrl,
          peers: ds.bundlePeers,
        });
        // Adapter id is only used as a stable cache/label key inside the
        // resolver runtime; deriving it from the share slug keeps it
        // stable across renders without ever naming the underlying
        // Backend DS row id on the wire.
        const adapterId = ds.builtinKey ?? `play-${shareSlug}`;
        setState({ kind: 'loading', phase: 'design-system' });
        const adapter = await resolveCustomAdapter(
          parsedYaml.data,
          adapterId,
          ds.name,
          ds.builtinKey ?? undefined,
          fetchBundleUrls,
          // Mirrors `useSyncWorkspaceDesignSystems` in
          // DesignSystemContext.tsx. Without this the default 'react' kicks
          // the Vue `kind: live` path into the React resolver branch, which
          // tries to dynamic-import the Vue bundle in the parent realm and
          // throws (`vue` is not in the parent importmap).
          ds.framework ?? bundle.project.framework,
        );
        if (cancelled) return;
        setState({ kind: 'ready', project, adapter });
      } catch (err) {
        if (cancelled) return;
        setState({
          kind: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [shareSlug, backend]);

  return state;
}
