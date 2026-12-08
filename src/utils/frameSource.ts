import type { Project, Snapshot } from '../types';

/**
 * Unified "frame identity" resolver. Every canvas object is a state now
 * (free-floating canvas drafts were unified into ordinary frames), so this
 * resolves an id in `states`. It keeps edit surfaces from hard-coding
 * `project.states.find(...)` and leaves room for future frame kinds.
 *
 * `source` can be the live project (`project`) or a snapshot's `data`.
 * Returns null if the id matches no state. Callers typically treat that as
 * "no active frame" and render a placeholder.
 */
export type FrameSource =
    | { kind: 'state'; id: string; code: string; width?: number | 'auto'; height?: number; name: string };

export function findFrameSource(
    source: Pick<Project, 'states'> | Snapshot['data'] | null | undefined,
    id: string | null | undefined,
): FrameSource | null {
    if (!source || !id) return null;
    const state = source.states?.find((s) => s.id === id);
    if (state) {
        return {
            kind: 'state',
            id: state.id,
            code: state.code ?? '',
            width: state.width,
            height: state.height,
            name: state.name,
        };
    }
    return null;
}
