import { useEffect, useState } from 'react';
import { useConvex } from '../../server/runtime/react';
import * as Y from 'yjs';
import { api } from '../../convex/_generated/api';
import { yDocToProject } from '../collab/yjsSchema';
import { chunk, YJS_BYTES_CHUNK_SIZE } from '../collab/chunk';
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
 * `shareSlug` (the opaque play-URL identifier; see `convex/play.ts`).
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
  const convex = useConvex();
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
        const bundle = await convex.query(api.play.getProjectByShareSlug, {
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
        const metas = await convex.query(api.play.listYjsIds, { shareSlug });
        if (cancelled) return;

        let project: Project;
        if (metas.length === 0) {
          // Empty yjs log. Since issue #196 every project is seeded with a
          // non-empty log at creation (and legacy projects were backfilled by
          // `migrateSeedYjsLog`), so this branch is effectively unreachable for
          // a persisted project. It is a graceful empty-render fallback rather
          // than a body read. `project.id` stays empty: the play wire format
          // deliberately omits the Convex `_id`, and every play action is
          // shareSlug-scoped, so the viewer never needs to address the project
          // by database key.
          project = {
            id: '',
            slug: bundle.project.slug,
            name: bundle.project.name,
            goal: bundle.project.goal,
            description: bundle.project.description,
            // The play viewer never re-resolves the design system from
            // `project.designSystemId` (we already have the resolved
            // payload). Leave the field empty rather than echoing the
            // editor-side id, which would re-leak what the share slug
            // exists to hide.
            designSystemId: '',
            version: bundle.project.version,
            states: [],
            transitions: [],
            snapshots: [],
            comments: [],
            stickyNotes: [],
            framework: bundle.project.framework,
          };
        } else {
          const byteRows: Array<{
            _id: (typeof metas)[number]['_id'];
            bytes: ArrayBuffer;
          }> = [];
          for (const slice of chunk(metas.map((m) => m._id), YJS_BYTES_CHUNK_SIZE)) {
            const part = await convex.query(api.play.getYjsBytes, {
              shareSlug,
              ids: slice,
            });
            if (cancelled) return;
            for (const r of part) byteRows.push(r);
          }
          if (cancelled) return;
          const byId = new Map(byteRows.map((r) => [r._id, r] as const));
          const doc = new Y.Doc();
          for (const meta of metas) {
            const row = byId.get(meta._id);
            if (!row) continue;
            try {
              Y.applyUpdate(doc, new Uint8Array(row.bytes));
            } catch (err) {
              console.error('[play] failed to apply yjs update', meta._id, err);
            }
          }
          project = yDocToProject(doc);
          doc.destroy();
          // yDocToProject is the source of truth for project content; the
          // wire-side `project.id` is intentionally empty (see above).
          project.id = '';
          if (!project.framework) project.framework = bundle.project.framework;
        }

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
        // Convex DS row id on the wire.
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
  }, [shareSlug, convex]);

  return state;
}
