import React from 'react';
import {
  CircleIcon,
  ClipboardCopyIcon,
  FileTextIcon,
  LaptopIcon,
  TargetIcon,
} from '@radix-ui/react-icons';
import { GithubMark, GitlabMark } from '../icons/HostMarks';

// The Handoff model. One list of destinations; the *artifact* the agent produces
// falls out of which one you pick.
//
// This is the conceptual bet of the Handoff menu: "propose a plan" and "export a
// PR" were never two features. They're one outbound agent with two terminal
// actions — which is already how the backend is built (both run through
// `src/outbound/runOutboundAgent` and share their run lifecycle via
// `backend/lib/outboundRun.ts`). Only the UI insisted they were different.

export type HandoffKind =
  | 'local-folder'
  | 'pull-request'
  | 'merge-request'
  | 'github-issue'
  | 'linear'
  | 'notion'
  | 'markdown';

/** 'code' → the export agent writes production code and opens a PR (exportRuns).
 *  'plan' → the proposal agent writes Markdown and publishes it (proposalRuns). */
export type Artifact = 'code' | 'plan';

/** The kinds where the agent writes code. A list rather than a literal, so a
 *  future Gerrit change joins by being added here, which is how GitLab's merge
 *  request arrived in issue #207 Phase 2.
 *
 *  `local-folder` is a code kind that ends by writing into the user's own working
 *  tree instead of opening a change request (issue #244). It is still an
 *  `exportRuns` row and still the export agent; only the terminal action differs,
 *  which is why it belongs here rather than in its own category. */
export const CODE_KINDS = ['local-folder', 'pull-request', 'merge-request'] as const;
export type CodeKind = (typeof CODE_KINDS)[number];
export type PlanKind = Exclude<HandoffKind, CodeKind>;

/** A type guard, so `useHandoffRun` can narrow to the run table that accepts a
 *  given kind without a cast. */
export const isCodeKind = (kind: HandoffKind): kind is CodeKind =>
  (CODE_KINDS as readonly string[]).includes(kind);

export const artifactOf = (kind: HandoffKind): Artifact => (isCodeKind(kind) ? 'code' : 'plan');

/** What the handoff covers. `states` carries canvas frame ids, in canvas order. */
export type HandoffScope =
  | { kind: 'project' }
  | { kind: 'states'; ids: string[] }
  // Issue #164: every pending edit against one design system, handed off
  // together. Not a project scope — this run has no single source project.
  // Selective handoff is still the per-project Handoff in each component.
  | { kind: 'components'; designSystemId: string; componentCount: number };

/** Everything the run mutations need beyond the kind + scope. Collected by the
 *  per-destination modal; never persisted. */
export interface HandoffCoords {
  /** GitHub `owner/name`. Empty when the target is a non-GitHub host. */
  repo: string;
  /**
   * Set instead of `repo` when the target lives on a connected git host
   * (issue #207). Carries the coordinates the create mutations need; `repo`
   * then holds only a display string.
   */
  gitSource?: { connectionId: string; host: string; repoPath: string } | null;
  /** Grounding ref. For `pull-request` it doubles as the PR's base branch. */
  ref?: string;
  /** Optional "Context for the agent": what is going on in these frames, for
   *  example "an update to the existing OrderCard rather than a new page".
   *  Stored on the run and injected into the agent's first turn. */
  brief?: string;
  teamId?: string;
  parentId?: string;
  verifyCommand?: string;
  allowDependencyChanges?: boolean;
  /** The repository folder the design's images are copied into. Absent means
   *  statecraft.yaml's `handoff.assetsFolder`. */
  assetsFolder?: string;
}

/**
 * `local-folder` leads, and is rendered only when this handoff's design system
 * is folder-served — see `HandoffMenu`. It is not a replacement for the two
 * change-request rows: a folder is usually a checkout of a repo you could open a
 * pull request against just as well, and until this was a destination of its own
 * it silently ate both of them.
 */
export const KIND_ORDER: HandoffKind[] = [
  'local-folder',
  'pull-request',
  'merge-request',
  'github-issue',
  'linear',
  'notion',
  'markdown',
];

export const KIND_LABEL: Record<HandoffKind, string> = {
  'local-folder': 'This Mac',
  'pull-request': 'Pull request',
  'merge-request': 'Merge request',
  'github-issue': 'Issue',
  linear: 'Linear issue',
  notion: 'Notion page',
  markdown: 'Markdown',
};

/** The menu row's second line, short enough to scan five of them.
 *
 *  `local-folder`'s is a fallback; the menu names the actual folder when it has
 *  one. */
export const KIND_MENU_BLURB: Record<HandoffKind, string> = {
  'local-folder': 'Writes production code straight into your working tree',
  'pull-request': 'Writes production code and opens a PR',
  'merge-request': 'Writes production code and opens an MR on GitLab',
  'github-issue': 'Writes a plan and opens an issue on GitHub or GitLab',
  linear: 'Writes a plan and files it in a team',
  notion: 'Writes a plan as a page',
  markdown: 'Writes a plan you can copy anywhere',
};

/** The modal's header. Fixed per kind — and the kind can't change inside the
 *  modal, because the popover already chose it. That's what stops the header
 *  reflowing under the cursor the way ProposeModal's four-way ternary did. */
export const KIND_TITLE: Record<HandoffKind, string> = {
  'local-folder': 'Hand off to this Mac',
  'pull-request': 'Hand off to a pull request',
  'merge-request': 'Hand off to a merge request',
  'github-issue': 'Hand off to an issue',
  linear: 'Hand off to Linear',
  notion: 'Hand off to Notion',
  markdown: 'Hand off as Markdown',
};

export const KIND_SUBTITLE: Record<HandoffKind, string> = {
  'local-folder':
    'An agent reads this design, studies your repo, writes production code in your conventions, verifies it against your own typecheck and lint, and writes the result into your working tree.',
  'pull-request':
    'An agent reads this design, studies your repo, writes production code in your conventions, verifies it against your own typecheck and lint, and opens a pull request.',
  'merge-request':
    'An agent reads this design, studies your GitLab project, writes production code in your conventions, verifies it against your own typecheck and lint, and opens a merge request.',
  'github-issue':
    'An agent reads this design, studies your repo, and opens an issue on its tracker with an implementation plan. No code is written.',
  linear:
    'An agent reads this design, studies your repo, and files a Linear issue with an implementation plan. No code is written.',
  notion:
    'An agent reads this design, studies your repo, and creates a Notion page with an implementation plan. No code is written.',
  markdown:
    'An agent reads this design, studies your repo, and writes an implementation plan you can copy or download into any tool. No code is written.',
};

/** The primary button's verb — what actually happens when you press it. */
export const KIND_CTA: Record<HandoffKind, string> = {
  'local-folder': 'Write to my repo',
  'pull-request': 'Open pull request',
  'merge-request': 'Open merge request',
  'github-issue': 'Create issue',
  linear: 'File issue',
  notion: 'Create page',
  markdown: 'Write plan',
};

/** The quiet line beside the footer buttons — what this will and won't touch. */
export const KIND_FOOTER_NOTE: Record<HandoffKind, string> = {
  'local-folder':
    'Writes into your working tree on this Mac. Nothing is committed, and your existing files are backed up first.',
  'pull-request': 'Opens a pull request. Nothing lands on your base branch.',
  'merge-request': 'Opens a merge request. Nothing lands on your target branch.',
  'github-issue': 'Reads your repo to ground the plan. Nothing is written to it.',
  linear: 'Reads your repo to ground the plan. Nothing is written to it.',
  notion: 'Reads your repo to ground the plan. Nothing is written to it.',
  markdown: 'Reads your repo to ground the plan. Nothing is written to it.',
};

/**
 * The three code destinations wore the same `CommitIcon`, which was survivable
 * while only one of them could ever be offered at a time. They can now sit
 * adjacent, so they're told apart by where they go: the octocat, the tanuki, and
 * a laptop. (`size: 15` matches Radix's own icon box — the marks default to 20.)
 *
 * `github-issue` deliberately keeps the neutral circle: that row opens an issue
 * on whichever host the repo is on, so a brand mark there would name the wrong
 * one half the time.
 */
export function kindIcon(kind: HandoffKind): React.ReactNode {
  switch (kind) {
    case 'local-folder':
      return React.createElement(LaptopIcon);
    case 'pull-request':
      return React.createElement(GithubMark, { size: 15 });
    case 'merge-request':
      return React.createElement(GitlabMark, { size: 15 });
    case 'github-issue':
      return React.createElement(CircleIcon);
    case 'linear':
      return React.createElement(TargetIcon);
    case 'notion':
      return React.createElement(FileTextIcon);
    case 'markdown':
      return React.createElement(ClipboardCopyIcon);
  }
}

/**
 * Why this destination can't be picked right now — or null if it can.
 *
 * Only the credential-holding destinations have a precondition the *menu* can
 * know about: the GitHub App gate depends on the repo, which isn't chosen until
 * the modal, so `GithubRepoField` keeps owning that. A merge request is
 * different — it needs a GitLab connection regardless of which project you pick,
 * so the menu can and should grey it. Surfaced here so a dead row reads as dead
 * before you open a modal you can't submit.
 */
export function kindUnavailableReason(
  kind: HandoffKind,
  connectedProviders: Set<string>,
): string | null {
  if (kind === 'merge-request' && !connectedProviders.has('gitlab')) {
    return 'Connect GitLab under Account → Integrations';
  }
  if (kind === 'linear' && !connectedProviders.has('linear')) {
    return 'Connect Linear under Account → Integrations';
  }
  if (kind === 'notion' && !connectedProviders.has('notion')) {
    return 'Connect Notion under Account → Integrations';
  }
  return null;
}

/**
 * Why this destination can't take the current scope — or null if it can.
 *
 * The asymmetry is real, not an oversight: `exportRuns` filters the design to an
 * arbitrary set of frames (`export/processRun.ts` keeps transitions touching
 * them), while `proposalRuns.exportUnit` only models "the whole project" or "one
 * state". Rather than silently widening a multi-frame plan back to the whole
 * project, the popover greys the plan rows and says so — so choosing "3 frames"
 * visibly rules them out at the moment you choose it.
 *
 * Kept short: this renders as a menu row's subtitle, in place of its blurb.
 */
export function scopeConflict(kind: HandoffKind, scope: HandoffScope): string | null {
  if (artifactOf(kind) === 'plan' && scope.kind === 'states' && scope.ids.length > 1) {
    return 'A plan covers the whole project or one frame';
  }
  // A `components` scope conflicts with nothing: both run tables take it (issue
  // #164). A plan spanning every edited component is the useful artifact, not a
  // consolation — "here is the change across Badge and Button" beats two tickets
  // that each tell half the story.
  return null;
}
