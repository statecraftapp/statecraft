import { useEffect, useRef } from 'react';
import { checkJsxParse } from '../utils/astUtils';
import { checkVueParse } from '../utils/vueAstUtils';
import { setParseError, clearParseError, getParseError } from '../utils/parseErrorStore';
import type { Project } from '../types';

/**
 * Root-level source validator.
 *
 * Makes a frame's `parse`-kind error a pure function of its
 * committed source, rather than a side-effect of whichever render/click-time
 * AST helper (`injectElementIds`, `getElementTree`, `getElementInfo`) happened
 * to run. Those helpers don't reliably re-run when the source changes, because
 * canvas frames are lazy-mounted (issue #158) and editor panels only run their
 * helper while open. A parse error captured during a transient mid-typing
 * keystroke could then get stranded in the module-level store and only clear on
 * a full page reload (which wipes the Map).
 *
 * Mounted once at the editor root (always while a project is open), this hook
 * re-parses every state/element whose source changed and reconciles the store:
 *   - parse fails → `setParseError` (which preserves an existing ban).
 *   - parse OK    → clear, but never clobber a `banned-identifier` error
 *     (that flow, `validateStateJsx` / `validateVueTemplate`, owns its own
 *     set/clear and is the security gate read by the canvas iframe).
 * Errors for deleted states/elements are cleared so nothing leaks.
 *
 * Lives in `services/` (not `utils/`) to stay downstream of the AST utils and
 * the store, avoiding an import cycle. Same placement as
 * `stateRenderStatusReporter.ts`.
 */
export function useStateSourceValidation(project: Project | null | undefined): void {
    const lastSource = useRef(new Map<string, string>()); // id -> last-parsed code
    const knownIds = useRef(new Set<string>());
    const trackedProjectId = useRef<string | null>(null);

    useEffect(() => {
        if (!project) return;

        // Reset trackers on project switch so a stale "unchanged" cache entry
        // can't skip a needed re-parse in the new project.
        if (trackedProjectId.current !== project.id) {
            trackedProjectId.current = project.id;
            lastSource.current.clear();
            knownIds.current.clear();
        }

        const check = (project.framework ?? 'react') === 'vue' ? checkVueParse : checkJsxParse;

        // Every frame is a state now (canvas drafts were unified into states).
        const frames: Array<{ id: string; code: string }> = project.states.map((s) => ({
            id: s.id,
            code: s.code ?? '',
        }));

        const seen = new Set<string>();
        for (const { id, code } of frames) {
            seen.add(id);
            knownIds.current.add(id);
            if (lastSource.current.get(id) === code) continue; // unchanged, skip re-parse
            lastSource.current.set(id, code);

            // A blank artboard is valid (renders an empty frame, never an error).
            const err = code.trim() === '' ? null : check(code);
            if (err) {
                setParseError(id, err); // preserves an existing banned-identifier
            } else if (getParseError(id)?.kind !== 'banned-identifier') {
                clearParseError(id); // don't clobber a ban
            }
        }

        // Clear-on-delete: a removed state/element must not strand its error.
        for (const id of Array.from(knownIds.current)) {
            if (!seen.has(id)) {
                clearParseError(id);
                knownIds.current.delete(id);
                lastSource.current.delete(id);
            }
        }
    }, [project]);
}
