// Read N component projects into ONE design readout plus per-component briefs.
//
// Three run families need this identically: the preview build (one bundle
// covering every edited component) and the two collective handoffs (one PR, one
// plan). They hand the same facts to the same agent, so any difference between
// them could only be a bug — and the failure mode is quiet, since a drifted
// prompt still produces plausible output. Hence one implementation.
//
// The Y.Doc reads themselves stay family-specific (each run table has its own
// service-token-gated queries), so the caller passes a `hydrate` callback that
// binds the right pair for a given projectId.

import { readProjectFromYjs, type ProjectReadout, type YjsHydrationSource } from './readProject.js';

export interface ComponentBrief {
  componentName: string;
  componentSourcePath: string;
  /** The component's file as it was when the designer started editing. */
  baseSource?: string;
  /** The edited frames, as committed on that component's canvas. */
  frames: Array<{ name: string; code: string }>;
}

/** What the run's Backend context query returns for each covered component. */
export interface ComponentSetMeta {
  projectId: string;
  componentName: string;
  componentSourcePath: string;
  baseSource: string | null;
}

export async function readComponentSet(opts: {
  covered: Array<{ projectId: string; componentName: string }>;
  meta: ComponentSetMeta[];
  hydrate: (projectId: string) => YjsHydrationSource;
  /** Called for a covered component whose canvas is empty — logged, not fatal. */
  onEmpty?: (componentName: string) => void;
}): Promise<{ design: ProjectReadout; briefs: ComponentBrief[] }> {
  const design: ProjectReadout = { states: [], transitions: [], meta: {} };
  const briefs: ComponentBrief[] = [];

  for (const covered of opts.covered) {
    const meta = opts.meta.find((m) => m.projectId === covered.projectId);
    const readout = await readProjectFromYjs(opts.hydrate(covered.projectId));
    // A component with no frames contributes nothing to describe. Skipping it
    // beats failing the whole run: the other components' edits are still real,
    // and an empty canvas is a user state, not an error.
    if (readout.states.length === 0) {
      opts.onEmpty?.(covered.componentName);
      continue;
    }
    design.states.push(...readout.states);
    briefs.push({
      componentName: covered.componentName,
      componentSourcePath: meta?.componentSourcePath ?? '(unknown)',
      baseSource: meta?.baseSource ?? undefined,
      frames: readout.states.map((s) => ({ name: s.name, code: s.code })),
    });
  }

  return { design, briefs };
}
