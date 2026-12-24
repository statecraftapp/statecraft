// Anthropic tools the agent uses to explore a repo and emit structured
// journey output. All tool definitions are constructed against the worker's
// `backend` + `runId` so their side-effects (turn appends, project mutations
// in Phase 1b-3) reach the right run.
//
// Phase 1b-2 scope: the commit_* tools persist their args to runTurns
// as `tool_use` entries. They do not yet mutate the project; that lands in
// 1b-3 once ProjectMutator is wired in.
//
// Tool inputs use zod/v4 to match the Anthropic SDK's betaZodTool helper. The
// v3 vs v4 mismatch was the spike's main gotcha; see Phase 0 findings.

import { z } from 'zod/v4';
import type { BackendClientWrapper } from './backendClient.js';
import type { Id } from '../../../backend/_generated/dataModel.js';
import type { ProjectMutator } from './projectMutator.js';
import type { ParsedDs } from './yamlScope.js';
import { validate as validateStateCode, fragmentWrapIfMultiRoot, type ValidateError } from '../../../scripts/stateValidatorCore.js';
import type { FileSource } from './fileSource.js';
import { log } from './log.js';

// Custom tool helper. Phase 1b used `@anthropic-ai/sdk/helpers/beta/zod`'s
// `betaZodTool`, which the SDK's `client.beta.messages.toolRunner` consumes
// directly. Phase 4 moved to a manual streaming loop that calls
// `client.beta.messages.create({ stream: true })` itself; that path needs a
// pre-computed JSON Schema rather than a zod schema on each tool's
// `input_schema`. We use `z.toJSONSchema` once at tool-definition time and
// stash both the zod schema (for input validation in run()) and the JSON
// Schema (for the API tool definition). The function shape matches the
// previous helper so the rest of this file is unchanged.
interface JourneyTool {
  name: string;
  description: string;
  // Pre-computed JSON Schema for the Anthropic API `tools[].input_schema`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jsonSchema: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any) => Promise<string>;
  // Kept for backward compat / debugging.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputSchema: any;
}

const betaZodTool = (opts: {
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputSchema: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any) => Promise<string>;
}): JourneyTool => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const jsonSchema = z.toJSONSchema(opts.inputSchema as any);
  return {
    name: opts.name,
    description: opts.description,
    inputSchema: opts.inputSchema,
    jsonSchema,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    run: async (args: any) => {
      // Zod-validate the model's JSON before calling the underlying handler.
      // Malformed inputs become surfaced tool_result errors rather than
      // runtime crashes inside the tool body.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parsed = (opts.inputSchema as any).parse(args);
      return opts.run(parsed);
    },
  };
};

export interface ProposedJourney {
  id: string;
  name: string;
  summary: string;
  keyFiles: string[];
  estStateCount: number;
}

export interface ToolContext {
  client: BackendClientWrapper;
  serviceToken: string;
  runId: Id<'runs'>;
  // Where the agent's file reads are served from. `LocalFsSource` for
  // github/local runs (identical to the old inline `fs` path); a remote
  // socket source for folder-import runs (issue #223). The three read tools
  // below are thin dispatchers over this.
  source: FileSource;
  // Mutable counter. Tools increment it before appending a turn so turn
  // indices are dense and ordered.
  turnIndex: { next: number };
  // Optional Y.Doc mutator. When present, commit_state / commit_transition
  // additionally mutate the live project so the frontend canvas re-renders
  // in real time. Phase 1b-2 ran without this; 1b-3 wires it through.
  mutator?: ProjectMutator;
  // Cumulative count of states committed in this run, used to assign
  // stable lowercase-alphanumeric ids for the y.js maps.
  stateCount: { current: number };
  // Separate counter for transition ids so transition ordinals don't drift
  // with state-count changes. Pre-Phase-4 both shared `stateCount`, which
  // could collide on same-label transitions at coincident counter values.
  transitionCount: { current: number };
  // Survey-mode only: tools push proposed journeys here. The worker drains
  // the collector after the agent finishes and writes the final array to
  // `journeys[]` via the `update` mutation.
  journeyCollector?: { entries: ProposedJourney[] };
  // Parsed design system. Supplies the in-loop validator (run inside
  // commit_state) with scope, scopeNamespaces, scopeAliases, and the
  // bundle's published export list. When absent, commit_state skips
  // validation and falls back to the v1 "always succeed" behavior.
  parsedDs?: ParsedDs;
  // PR-review render children only: the repo-relative paths the pull request
  // changed. commit_state intersects the agent-reported `sourceFiles` against
  // this set and, on a hit, stamps the frame with `prChange` so the canvas
  // highlights it. Absent on every non-PR run, where the flag is never set.
  prChangedFiles?: string[];
  // Every class name the DS's published stylesheet defines, from
  // `fetchDsClassNames`. commit_state warns on a static `class` token that
  // isn't in here. Absent ⇒ check skipped, which is what a Tailwind-in-frame
  // DS, a CSS-in-JS DS, and an unreachable stylesheet all get.
  dsCssClassNames?: string[];
}

/**
 * Record an exploration tool call in the run transcript.
 *
 * `list_files` / `read_file` / `grep` recorded nothing until 2026-09-01, since
 * only the commit/propose/delete tools appended turns. "Did the agent read the
 * repo?" was therefore unanswerable from a run, and every attempt to answer it
 * by counting `tool_use` turns returned zero no matter what the agent did. That
 * false zero matters historically: it is the stated reason `chromePreread.ts`
 * exists ("the trace showed zero read_file calls"), and `git log -S` shows no
 * commit ever wrote such a turn, so that observation was made the same way.
 *
 * Only the call is recorded, never the response. The response is untrusted repo
 * source, often 12 KB of it, and the transcript is rendered in the run page.
 * `chars` is enough to tell a real hit from `No matches.` without re-deriving
 * anything the FileSource already formatted.
 *
 * Best-effort on purpose. A read must not fail because a transcript write did.
 * `commit_state` differs, because there the append is the record of a persisted
 * change.
 */
async function recordRead(
  ctx: ToolContext,
  tool: 'list_files' | 'read_file' | 'grep',
  input: Record<string, unknown>,
  chars: number,
): Promise<void> {
  try {
    await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
      turnIndex: ctx.turnIndex.next++,
      role: 'tool',
      kind: 'tool_use',
      content: JSON.stringify({ tool, input, result: { chars } }),
    });
  } catch (err) {
    log.warn('could not record exploration turn', { tool, error: String(err) });
  }
}

export function makeTools(ctx: ToolContext) {
  const listFiles = betaZodTool({
    name: 'list_files',
    description:
      "List files in the repo matching a glob pattern (e.g. 'app/**/*.tsx', 'src/pages/**', 'package.json'). Returns up to 200 results. Globs are relative to the repo root. Use this for discovery — start broad ('package.json'), then narrow. When a listing says it was cut off, list a sub-folder (for example 'packages/ui/**/*.tsx') to see the rest.",
    inputSchema: z.object({
      pattern: z.string().describe('Glob pattern relative to repo root'),
    }),
    run: async ({ pattern }: { pattern: string }) => {
      const out = await ctx.source.listFiles(pattern);
      await recordRead(ctx, 'list_files', { pattern }, out.length);
      return out;
    },
  });

  const readFile = betaZodTool({
    name: 'read_file',
    description:
      'Read a file from the repo. Path is relative to repo root. Content is truncated at 12,000 characters — use grep or a follow-up read with an offset if you need more.',
    inputSchema: z.object({
      path: z.string(),
      offset: z.number().int().nonnegative().optional(),
    }),
    run: async ({ path: relPath, offset = 0 }: { path: string; offset?: number }) => {
      const out = await ctx.source.readFile(relPath, offset);
      await recordRead(ctx, 'read_file', offset ? { path: relPath, offset } : { path: relPath }, out.length);
      return out;
    },
  });

  const grepTool = betaZodTool({
    name: 'grep',
    description:
      "Search for a regex pattern in files matching a glob. Returns up to 80 matching lines as 'path:line: content'. Use this to find usages, routes, component imports, state transitions, etc.",
    inputSchema: z.object({
      pattern: z.string().describe('JavaScript regex pattern'),
      glob: z.string().optional(),
      flags: z.string().optional(),
    }),
    run: async ({ pattern, glob: globPat, flags }: { pattern: string; glob?: string; flags?: string }) => {
      const out = await ctx.source.grep({ pattern, glob: globPat, flags });
      await recordRead(ctx, 'grep', { pattern, ...(globPat ? { glob: globPat } : {}), ...(flags ? { flags } : {}) }, out.length);
      return out;
    },
  });

  const proposeJourney = betaZodTool({
    name: 'propose_journey',
    description:
      "Record a candidate user journey you've identified. Call once per journey. A journey is a coherent flow (signup, checkout, etc) at the granularity a designer would map — not every render state, not every page.",
    inputSchema: z.object({
      name: z.string(),
      summary: z.string(),
      keyFiles: z.array(z.string()),
      estStateCount: z.number().int().positive(),
    }),
    run: async (input: {
      name: string;
      summary: string;
      keyFiles: string[];
      estStateCount: number;
    }) => {
      await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({ tool: 'propose_journey', input }),
      });
      if (ctx.journeyCollector) {
        const id = mintJourneyId(input.name, ctx.journeyCollector.entries.length);
        ctx.journeyCollector.entries.push({
          id,
          name: input.name,
          summary: input.summary,
          keyFiles: input.keyFiles,
          estStateCount: input.estStateCount,
        });
        return `Recorded journey "${input.name}" (id: ${id}). ${ctx.journeyCollector.entries.length} proposed so far.`;
      }
      return `Recorded journey "${input.name}".`;
    },
  });

  const commitState = betaZodTool({
    name: 'commit_state',
    description:
      'Record a UI state in the journey you\'re extracting. Provide a name, description, and a JSX/template sketch. Use only components in the provided DS scope. The JSX is validated against the design system before recording — if it has parse errors, banned identifiers, or references unknown components, the tool returns an error and nothing is recorded; fix and retry.',
    inputSchema: z.object({
      name: z.string(),
      description: z.string(),
      jsx: z.string(),
      // PR-review mode only (see the system prompt). The repo-relative source
      // files this frame was built from, matched against the PR's changed
      // files to decide the "changed in this PR" flag. Ignored on non-PR runs.
      sourceFiles: z.array(z.string()).optional(),
      // PR-review mode only: a one-line note of what changed on this frame.
      // Only meaningful when one of `sourceFiles` is among the PR's changed set.
      changeSummary: z.string().optional(),
    }),
    run: async (input: {
      name: string;
      description: string;
      jsx: string;
      sourceFiles?: string[];
      changeSummary?: string;
    }) => {
      // ---- Validate first ----------------------------------------------------
      // Run the static checker (parse + banned-identifier + scope-known check)
      // before any write. On error, return a structured message the agent
      // can self-correct from, with no transcript entry and no yjs mutation.
      const ds = ctx.parsedDs;
      let validationWarnings: ValidateError[] = [];
      if (ds) {
        const result = validateStateCode({
          code: input.jsx,
          scope: ds.scope,
          scopeNamespaces: ds.scopeNamespaces,
          framework: ds.framework,
          scopeAliases: ds.scope,
          bundleExports: ds.bundleExports,
          tokens: ds.tokens,
          cssClassNames: ctx.dsCssClassNames,
        });
        const fatal = result.errors.filter((e) => (e.severity ?? 'error') === 'error');
        validationWarnings = result.errors.filter((e) => e.severity === 'warning');
        if (fatal.length > 0) {
          // Record the rejected attempt so debugging journeys is possible
          // (the user can see what the agent tried).
          await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
            turnIndex: ctx.turnIndex.next++,
            role: 'tool',
            kind: 'tool_use',
            content: JSON.stringify({
              tool: 'commit_state',
              input,
              rejected: { reason: 'validation_failed', errors: fatal },
            }),
          });
          return JSON.stringify({
            ok: false,
            stateId: null,
            errors: fatal.map(formatValidationError),
            hint:
              'The JSX did not pass the static check. Fix the issues above and call commit_state again. Available components are in the system prompt.',
          });
        }
      }

      // ---- Reject duplicate state names --------------------------------------
      // Two states with the same name → ambiguous lookup for any later
      // transition. Force the agent to pick a distinct name; the lookup
      // walks the live mutator body so it is always fresh.
      if (ctx.mutator) {
        const existing = findStatesByName(ctx, input.name);
        if (existing.length > 0) {
          return JSON.stringify({
            ok: false,
            stateId: null,
            errors: [
              {
                class: 'duplicate_state_name',
                message: `A state named "${input.name}" already exists (id: ${existing.map((s) => s.id).join(', ')}).`,
              },
            ],
            hint:
              'State names must be unique within a journey. Pick a more specific name (e.g. "${' + input.name + '}_after_validation") OR omit this commit if you already covered the same state earlier.',
          });
        }
      }

      // ---- Materialize, then log ---------------------------------------------
      // Order matters: append-to-yjs first, then write the success turn to
      // the transcript only after the Backend flush actually completes. This
      // way a flushPending failure surfaces as a tool error rather than a
      // silent "Recorded" message.
      if (ctx.mutator) {
        const stateId = mintStateId(input.name, ctx.stateCount.current);
        ctx.stateCount.current += 1;
        // React forces a single root; let the agent author N top-level elements
        // and persist them wrapped in a Fragment so stored source is single-root
        // like in-app-authored states (issue #91). Vue templates are natively
        // multi-root, so never wrap them.
        const jsxToStore =
          ds?.framework === 'react' ? fragmentWrapIfMultiRoot(input.jsx).code : input.jsx;
        // PR-review mode: the worker decides whether this frame changed, not
        // the agent, by intersecting the agent-reported source files against
        // the PR's changed-file set. Inert on every non-PR run, where
        // prChangedFiles is absent.
        const prChange = computePrChange(ctx.prChangedFiles, input.sourceFiles, input.changeSummary);
        try {
          await ctx.mutator.appendState({
            id: stateId,
            name: input.name,
            jsx: jsxToStore,
            prChange,
          });
        } catch (err: any) {
          // Real materialization failure. Surface it and do not log a success
          // turn. Roll back the state-count bump so the next commit does not
          // skip an id.
          ctx.stateCount.current -= 1;
          return JSON.stringify({
            ok: false,
            stateId: null,
            errors: [
              {
                class: 'materialization_failed',
                message: `Could not write state to the live project: ${err?.message ?? err}`,
              },
            ],
            hint: 'This is an infrastructure error, not a problem with your JSX. Try the same call once more; if it fails again, end your turn with a plain-text summary.',
          });
        }
        await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
          turnIndex: ctx.turnIndex.next++,
          role: 'tool',
          kind: 'tool_use',
          content: JSON.stringify({ tool: 'commit_state', input }),
        });
        const successPayload: Record<string, unknown> = {
          ok: true,
          stateId,
          message: `Recorded state "${input.name}" (id: ${stateId}).`,
        };
        const successAttn = buildWarningsAttention(validationWarnings);
        if (successAttn) {
          successPayload.warnings = validationWarnings.map(formatValidationError);
          successPayload.attention = successAttn;
        }
        return JSON.stringify(successPayload);
      }

      // No mutator (transcript-only mode), the old behavior: log the attempt.
      await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({ tool: 'commit_state', input }),
      });
      const transcriptPayload: Record<string, unknown> = {
        ok: true,
        stateId: null,
        message: `Recorded state "${input.name}" (transcript only — no live project).`,
      };
      const transcriptAttn = buildWarningsAttention(validationWarnings);
      if (transcriptAttn) {
        transcriptPayload.warnings = validationWarnings.map(formatValidationError);
        transcriptPayload.attention = transcriptAttn;
      }
      return JSON.stringify(transcriptPayload);
    },
  });

  const commitTransition = betaZodTool({
    name: 'commit_transition',
    description:
      'Record a transition between two states you\'ve already committed. Trigger is what the user does to move between them. Returns an error if either fromState or toState name doesn\'t exist or is ambiguous.',
    inputSchema: z.object({
      fromState: z.string(),
      toState: z.string(),
      label: z.string(),
      trigger: z.string(),
    }),
    run: async (input: { fromState: string; toState: string; label: string; trigger: string }) => {
      if (ctx.mutator) {
        const from = resolveStateRef(ctx, input.fromState);
        const to = resolveStateRef(ctx, input.toState);
        if (from.kind !== 'ok' || to.kind !== 'ok') {
          await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
            turnIndex: ctx.turnIndex.next++,
            role: 'tool',
            kind: 'tool_use',
            content: JSON.stringify({
              tool: 'commit_transition',
              input,
              rejected: { reason: 'state_lookup_failed', from, to },
            }),
          });
          return JSON.stringify({
            ok: false,
            errors: [
              from.kind !== 'ok' ? formatStateRef('fromState', input.fromState, from) : null,
              to.kind !== 'ok' ? formatStateRef('toState', input.toState, to) : null,
            ].filter(Boolean),
            hint:
              'Commit the missing states first, or — if a name is ambiguous — pass the specific stateId by using update_transition after the fact.',
          });
        }
        const transitionId = mintTransitionId(input.label, ctx.transitionCount.current);
        ctx.transitionCount.current += 1;
        try {
          await ctx.mutator.appendTransition({
            id: transitionId,
            fromStateId: from.id,
            toStateId: to.id,
            label: input.label,
          });
        } catch (err: any) {
          ctx.transitionCount.current -= 1;
          return JSON.stringify({
            ok: false,
            errors: [
              {
                class: 'materialization_failed',
                message: `Could not write transition to the live project: ${err?.message ?? err}`,
              },
            ],
            hint: 'Infrastructure error; try once more, then stop and summarize if it persists.',
          });
        }
        await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
          turnIndex: ctx.turnIndex.next++,
          role: 'tool',
          kind: 'tool_use',
          content: JSON.stringify({ tool: 'commit_transition', input }),
        });
        return JSON.stringify({ ok: true, transitionId, message: `Recorded transition ${input.fromState} -> ${input.toState}.` });
      }
      // No-mutator (transcript-only) path retained for backward compat.
      await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({ tool: 'commit_transition', input }),
      });
      return JSON.stringify({ ok: true, transitionId: null, message: `Recorded transition ${input.fromState} -> ${input.toState} (transcript only).` });
    },
  });

  const deleteState = betaZodTool({
    name: 'delete_state',
    description:
      "Remove a state by its id (e.g. `s-idle-00`). Any transitions touching the removed state are auto-deleted too. Only use on states that already exist in the project — listed in the system prompt for refinement runs.",
    inputSchema: z.object({
      stateId: z.string(),
    }),
    run: async (input: { stateId: string }) => {
      await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({ tool: 'delete_state', input }),
      });
      if (!ctx.mutator) {
        return `Recorded delete_state (transcript only) — no mutator wired.`;
      }
      try {
        const result = await ctx.mutator.removeState(input.stateId);
        if (!result.removed) {
          return `State ${input.stateId} not found. Check the system prompt for valid state ids.`;
        }
        const cascadeNote =
          result.cascadedTransitions.length > 0
            ? ` Also hid ${result.cascadedTransitions.length} transition(s) touching this state: ${result.cascadedTransitions.join(', ')}.`
            : '';
        return `Moved state ${input.stateId} to Trash.${cascadeNote}`;
      } catch (err) {
        return `Failed to remove state ${input.stateId}: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });

  const deleteTransition = betaZodTool({
    name: 'delete_transition',
    description:
      'Remove a transition by its id (e.g. `t-submit-00`). Use this to drop a transition without deleting the states it connects.',
    inputSchema: z.object({
      transitionId: z.string(),
    }),
    run: async (input: { transitionId: string }) => {
      await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({ tool: 'delete_transition', input }),
      });
      if (!ctx.mutator) {
        return `Recorded delete_transition (transcript only) — no mutator wired.`;
      }
      try {
        const removed = await ctx.mutator.removeTransition(input.transitionId);
        return removed
          ? `Removed transition ${input.transitionId}.`
          : `Transition ${input.transitionId} not found.`;
      } catch (err) {
        return `Failed to remove transition ${input.transitionId}: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });

  const updateTransition = betaZodTool({
    name: 'update_transition',
    description:
      'Patch a transition by its id. Provide any subset of `label`, `fromStateName`, `toStateName`. Pass state names (not ids) — the system resolves them.',
    inputSchema: z.object({
      transitionId: z.string(),
      label: z.string().optional(),
      fromStateName: z.string().optional(),
      toStateName: z.string().optional(),
    }),
    run: async (input: {
      transitionId: string;
      label?: string;
      fromStateName?: string;
      toStateName?: string;
    }) => {
      await ctx.client.appendTurn(ctx.serviceToken, ctx.runId, {
        turnIndex: ctx.turnIndex.next++,
        role: 'tool',
        kind: 'tool_use',
        content: JSON.stringify({ tool: 'update_transition', input }),
      });
      if (!ctx.mutator) {
        return `Recorded update_transition (transcript only) — no mutator wired.`;
      }
      const patch: { label?: string; fromStateId?: string; toStateId?: string } = {};
      if (input.label !== undefined) patch.label = input.label;
      if (input.fromStateName !== undefined) {
        const ref = resolveStateRef(ctx, input.fromStateName);
        if (ref.kind !== 'ok') {
          return JSON.stringify({
            ok: false,
            errors: [formatStateRef('fromStateName', input.fromStateName, ref)],
            hint: 'Use read_project to see existing state ids and names.',
          });
        }
        patch.fromStateId = ref.id;
      }
      if (input.toStateName !== undefined) {
        const ref = resolveStateRef(ctx, input.toStateName);
        if (ref.kind !== 'ok') {
          return JSON.stringify({
            ok: false,
            errors: [formatStateRef('toStateName', input.toStateName, ref)],
            hint: 'Use read_project to see existing state ids and names.',
          });
        }
        patch.toStateId = ref.id;
      }
      if (Object.keys(patch).length === 0) {
        return `Provide at least one of label / fromStateName / toStateName to update.`;
      }
      try {
        const found = await ctx.mutator.updateTransition(input.transitionId, patch);
        return found
          ? `Updated transition ${input.transitionId}.`
          : `Transition ${input.transitionId} not found.`;
      } catch (err) {
        return `Failed to update transition ${input.transitionId}: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });

  const readProject = betaZodTool({
    name: 'read_project',
    description:
      'Read the current state of the project — every committed state (id + name + JSX excerpt) and every committed transition. Use this to disambiguate state references before commit_transition / update_transition when you\'re unsure of the canonical name or id, or to confirm a previous commit landed before proceeding.',
    inputSchema: z.object({}),
    run: async () => {
      if (!ctx.mutator) {
        return JSON.stringify({ ok: false, message: 'No mutator wired — transcript-only mode.' });
      }
      const body = readMutatorBody(ctx);
      return JSON.stringify({
        ok: true,
        states: body.states.map((s) => ({
          id: s.id,
          name: s.name,
          jsxExcerpt: s.code.length > 240 ? s.code.slice(0, 240) + '…' : s.code,
        })),
        transitions: body.transitions.map((t) => ({
          id: t.id,
          fromStateId: t.fromStateId,
          toStateId: t.toStateId,
          label: t.label,
        })),
      });
    },
  });

  return {
    listFiles,
    readFile,
    grepTool,
    proposeJourney,
    commitState,
    commitTransition,
    deleteState,
    deleteTransition,
    updateTransition,
    readProject,
  };
}

// ---- id minting + name lookup ----

// ---- state-name resolution (fresh, no caching) -------------------------

type ProjectBody = {
  states: Array<{ id: string; name: string; code: string }>;
  transitions: Array<{ id: string; fromStateId: string; toStateId: string; label: string }>;
};

function readMutatorBody(ctx: ToolContext): ProjectBody {
  if (!ctx.mutator) return { states: [], transitions: [] };
  try {
    return JSON.parse(ctx.mutator.bodyJson()) as ProjectBody;
  } catch {
    return { states: [], transitions: [] };
  }
}

function findStatesByName(ctx: ToolContext, name: string): Array<{ id: string; name: string }> {
  return readMutatorBody(ctx).states.filter((s) => s.name === name);
}

type StateRef =
  | { kind: 'ok'; id: string }
  | { kind: 'not_found' }
  | { kind: 'ambiguous'; candidates: Array<{ id: string; name: string }> };

function resolveStateRef(ctx: ToolContext, nameOrId: string): StateRef {
  const body = readMutatorBody(ctx);
  // Accept ids verbatim too, because refinement prompts list stateIds and the
  // agent might pass one through. Try id-match first.
  const byId = body.states.find((s) => s.id === nameOrId);
  if (byId) return { kind: 'ok', id: byId.id };
  const matches = body.states.filter((s) => s.name === nameOrId);
  if (matches.length === 0) return { kind: 'not_found' };
  if (matches.length === 1) return { kind: 'ok', id: matches[0].id };
  return { kind: 'ambiguous', candidates: matches.map((s) => ({ id: s.id, name: s.name })) };
}

function formatStateRef(field: string, value: string, ref: StateRef): Record<string, unknown> {
  if (ref.kind === 'not_found') {
    return {
      class: 'state_not_found',
      field,
      value,
      message: `${field} "${value}" doesn't match any committed state.`,
    };
  }
  if (ref.kind === 'ambiguous') {
    return {
      class: 'state_name_ambiguous',
      field,
      value,
      candidates: ref.candidates,
      message: `${field} "${value}" matches ${ref.candidates.length} states: ${ref.candidates.map((c) => c.id).join(', ')}. Pass the stateId via read_project + update_transition to disambiguate.`,
    };
  }
  return { class: 'ok', field, value, id: ref.id };
}

function mintStateId(name: string, ordinal: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 28);
  const tail = String(ordinal).padStart(2, '0');
  return `s-${slug || 'state'}-${tail}`;
}

// Normalize a repo-relative path for comparison: strip a leading `./` or `/`
// and trailing slash. GitHub diff paths and the agent's reported source files
// live in the same repo-relative space, so a simple prefix-strip suffices.
function normRepoPath(p: string): string {
  return p.replace(/^\.?\//, '').replace(/\/+$/, '');
}

// PR-review only. Decide whether a committed frame was changed by the PR by
// intersecting the agent-reported `sourceFiles` against the PR's changed files.
// Returns the `prChange` payload to stamp on the frame, or undefined when this
// is not a PR run, no source files were reported, or none of them were touched.
// Exported for unit coverage of the attribution logic.
export function computePrChange(
  prChangedFiles: string[] | undefined,
  sourceFiles: string[] | undefined,
  changeSummary: string | undefined,
): { summary: string } | undefined {
  if (!prChangedFiles || prChangedFiles.length === 0) return undefined;
  if (!sourceFiles || sourceFiles.length === 0) return undefined;
  const changedSet = new Set(prChangedFiles.map(normRepoPath));
  const touched = sourceFiles.some((f) => changedSet.has(normRepoPath(f)));
  if (!touched) return undefined;
  return { summary: (changeSummary ?? '').trim() };
}

function mintJourneyId(name: string, ordinal: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 28);
  const tail = String(ordinal).padStart(2, '0');
  return `j-${slug || 'journey'}-${tail}`;
}

function mintTransitionId(label: string, ordinal: number): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 28);
  const tail = String(ordinal).padStart(2, '0');
  return `t-${slug || 'transition'}-${tail}`;
}

// ---- helpers ----
//
// The file-walking + glob helpers (safeResolve / walkAndGlob / globToRegex)
// moved to `fileSource.ts` alongside `LocalFsSource` when the read tools were
// hoisted behind the `FileSource` seam (issue #223).

// Builds a one-line "attention" string the agent will see attached to a
// successful commit_state response when the validator produced warnings.
// The phrasing names the specific swap so the agent can fix subsequent
// states without re-checking; the warning hits are also returned in
// `warnings:` for full detail. Returns null when there is nothing worth
// surfacing (no warnings at all).
function buildWarningsAttention(warnings: ValidateError[]): string | null {
  if (warnings.length === 0) return null;
  // Unknown class names come first: an unstyled element is visible damage, and
  // the near-miss is usually the whole fix. They are named individually rather
  // than counted, because `layout-main` → `layout-main-container` is actionable
  // where "3 unknown classes" is not.
  const classHits = warnings.filter((w) => w.class === 'unknownClassName');
  if (classHits.length > 0) {
    const named = classHits
      .slice(0, 8)
      .map((w) => {
        const near = /Did you mean `([^`]+)`/.exec(w.hintTitle ?? '');
        return near ? `${w.identifier} → ${near[1]}` : `${w.identifier} (no match)`;
      })
      .join(', ');
    const more = classHits.length > 8 ? `, …+${classHits.length - 8} more` : '';
    return `Recorded, but ${classHits.length} class name${classHits.length === 1 ? '' : 's'} on this state ${classHits.length === 1 ? 'is' : 'are'} not defined anywhere in the design system's stylesheet, so ${classHits.length === 1 ? 'it applies' : 'they apply'} no styling: ${named}${more}. Read the file that defines the class and use its exact name, or style the element inline. Fix this state and apply the same correction to the rest of the journey.`;
  }
  const colorHits = warnings.filter((w) => w.class === 'colorLiteralMatchesToken');
  if (colorHits.length === 0) {
    // Other warning classes (e.g. scopeUnknown) are returned but do not get
    // their own attention line, because the existing prompts already cover
    // them.
    return null;
  }
  const swaps = colorHits
    .map((w) => {
      const lit = /`([^`]+)` instead of `([^`]+)`/.exec(w.hintTitle ?? '');
      return lit ? `${lit[2]} → ${lit[1]}` : null;
    })
    .filter((s): s is string => !!s);
  const uniqueSwaps = Array.from(new Set(swaps));
  const sample = uniqueSwaps.slice(0, 6).join(', ');
  const more = uniqueSwaps.length > 6 ? `, …+${uniqueSwaps.length - 6} more` : '';
  return `Recorded, but this state uses ${colorHits.length} color literal${colorHits.length === 1 ? '' : 's'} that match design-system tokens (${sample}${more}). For the rest of this journey, prefer the listed \`var(--…)\` tokens over hex/rgb literals so the canvas follows design-system rebrands.`;
}

// Compact JSON shape returned to the agent for each validation error. We
// drop fields that do not help the model recover (severity, hint duplicates)
// and inline the hint into a single `hint` string when present.
function formatValidationError(e: ValidateError): Record<string, unknown> {
  const out: Record<string, unknown> = {
    class: e.class,
    line: e.line,
    column: e.column,
    message: e.message,
  };
  if (e.identifier) out.identifier = e.identifier;
  const hintParts = [e.hintTitle, e.hintSuggestion].filter((s): s is string => !!s);
  if (hintParts.length > 0) out.hint = hintParts.join(' — ');
  return out;
}
