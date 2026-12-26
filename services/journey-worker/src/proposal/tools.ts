// Proposal-family tools: read_design (hand the trusted Statecraft design to the
// model) + the terminal publish_proposal. The publish step is destination-
// agnostic — it assembles the finished Markdown and hands it to a PublishTarget
// (GitHub issue / copyable Markdown / …); see ../outbound/publishTargets.
// Repo-exploration tools (list_files/read_file/grep/read_package_json) come from
// ../outbound/repoTools.

import { z } from 'zod/v4';
import { betaZodTool, makeRepoReadTools } from '../outbound/repoTools.js';
import type { OutboundToolDef } from '../outbound/agentLoop.js';
import type { ProjectReadout } from '../outbound/readProject.js';
import type { ParsedDs } from '../yamlScope.js';
import type { PublishTarget, PublishOutcome } from '../outbound/publishTargets.js';
import { buildStatecraftBanner, prependStatecraftBanner } from '../outbound/appUrl.js';
import { log } from '../log.js';

const MAX_PUBLISH_ATTEMPTS = 3;
const MAX_PLAN_BODY = 60_000; // comfortably under GitHub's 65,536 issue-body cap

export interface ProposalToolContext {
  repoRoot: string;
  exportUnit: { kind: 'project' } | { kind: 'state'; stateId: string } | { kind: 'components' };
  design: ProjectReadout;
  parsedDs: ParsedDs | null;
  // Prototype identity, surfaced to the model (read_design) so it can orient an
  // unfamiliar reader, and used to build the deterministic prototype link that
  // is prepended to the published plan body.
  projectUrl: string;
  projectName?: string;
  projectGoal?: string;
  // Where the finished plan is published (GitHub issue / Markdown / …).
  target: PublishTarget;
  // Persist the finished plan (title + final Markdown body) back to the run row.
  // Stored for EVERY destination so the run view can offer copy/download; the
  // processRun envelope also records the external coords (issue number / native
  // record id + url) from `url`/`ref`.
  recordPublished: (args: {
    title: string;
    planMarkdown: string;
    url?: string;
    ref?: string;
  }) => Promise<void>;
  // Outcome the processRun envelope inspects after the loop.
  outcome: { published?: PublishOutcome; fatalError?: string };
  attempts: { count: number };
}

export function makeProposalTools(ctx: ProposalToolContext): OutboundToolDef[] {
  const repo = makeRepoReadTools(ctx.repoRoot);

  const readDesign = betaZodTool({
    name: 'read_design',
    description:
      'Return the Statecraft design you are planning for: its states (screens) with their source, the transitions between them, and the design-system component scope to reconcile against the repo. Trusted Statecraft data — call this first.',
    inputSchema: z.object({}),
    run: async () => {
      return JSON.stringify(
        {
          project: {
            name: ctx.projectName ?? null,
            goal: ctx.projectGoal ?? null,
            url: ctx.projectUrl,
          },
          exportUnit: ctx.exportUnit,
          framework: ctx.parsedDs?.framework ?? 'react',
          states: ctx.design.states.map((s) => ({ id: s.id, name: s.name, source: s.code })),
          transitions: ctx.design.transitions.map((t) => ({
            from: t.fromStateId,
            to: t.toStateId,
            label: t.label,
          })),
          designSystem: ctx.parsedDs
            ? {
                scope: ctx.parsedDs.scope,
                scopeNamespaces: ctx.parsedDs.scopeNamespaces,
                bundleExports: ctx.parsedDs.bundleExports,
                components: ctx.parsedDs.components,
              }
            : null,
        },
        null,
        2,
      );
    },
  });

  const publishDescription =
    ctx.target.kind === 'github-issue'
      ? 'Publish the finished implementation plan as a GitHub issue. Call once when the plan is complete. On a refinement turn this updates the SAME issue rather than opening a new one. The owner/repo are fixed by the run — you only supply title + body (Markdown).'
      : ctx.target.kind === 'linear'
        ? 'Publish the finished implementation plan as a Linear issue. Call once when the plan is complete. On a refinement turn this updates the SAME issue rather than creating a new one. You only supply title + body (Markdown).'
        : ctx.target.kind === 'notion'
          ? 'Publish the finished implementation plan as a Notion page. Call once when the plan is complete. On a refinement turn this updates the SAME page rather than creating a new one. You only supply title + body (Markdown).'
          : 'Publish the finished implementation plan. Call once when it is complete — it is saved as Markdown the designer can copy or download into whatever tool their team plans in (Notion, Jira, Linear, Confluence, …). On a refinement turn, call it again with the revised plan. You only supply title + body (Markdown).';

  const publishProposal = betaZodTool({
    name: 'publish_proposal',
    description: publishDescription,
    inputSchema: z.object({
      title: z.string().min(1).max(256),
      body: z.string().min(1),
    }),
    run: async ({ title, body }: { title: string; body: string }) => {
      if (body.length > MAX_PLAN_BODY) {
        return JSON.stringify({
          ok: false,
          error: 'body_too_long',
          hint: `The plan body is ${body.length} chars; keep it under ${MAX_PLAN_BODY}. Trim illustrative code — this is a plan, not an implementation.`,
        });
      }
      if (ctx.attempts.count >= MAX_PUBLISH_ATTEMPTS) {
        return JSON.stringify({
          ok: false,
          error: 'attempt_cap_reached',
          hint: 'You have already tried to publish several times. Stop and report the blocker in your final message.',
        });
      }
      ctx.attempts.count++;
      // Prepend the deterministic prototype-link banner. Done here — after the
      // model returns `body` — so the link is guaranteed regardless of what the
      // model wrote. The MAX_PLAN_BODY check above stays on the model body (its
      // "trim your plan" hint describes what the model controls); the banner
      // (~≤600 chars) keeps finalBody well under the cap. Only GitHub hides the
      // sentinel HTML comments — every other destination gets a clean banner.
      const useSentinels = ctx.target.kind === 'github-issue';
      const finalBody = prependStatecraftBanner(
        body,
        buildStatecraftBanner(
          { url: ctx.projectUrl, name: ctx.projectName, goal: ctx.projectGoal },
          useSentinels,
        ),
        useSentinels,
      );
      try {
        const out = await ctx.target.publish({ title, body: finalBody });
        ctx.outcome.published = out;
        // Store the plan itself (all destinations) + the external coords the
        // target returned (issue number / native record id + url).
        await ctx.recordPublished({ title, planMarkdown: finalBody, url: out.url, ref: out.ref });
        return JSON.stringify({
          ok: true,
          destination: ctx.target.kind,
          ...(out.url ? { url: out.url } : {}),
          ...(out.ref ? { ref: out.ref } : {}),
        });
      } catch (err) {
        const classified = ctx.target.classifyError(err);
        log.error('publish_proposal failed', {
          destination: ctx.target.kind,
          code: classified.code,
          error: classified.message,
        });
        if (classified.fatal) {
          // Retrying won't help (e.g. the App lacks Issues: Write). Mark fatal so
          // the run fails with an actionable message instead of looping.
          ctx.outcome.fatalError = classified.message;
        }
        return JSON.stringify({ ok: false, error: classified.code, hint: classified.message });
      }
    },
  });

  return [repo.readPackageJson, repo.listFiles, repo.readFile, repo.grepTool, readDesign, publishProposal];
}
