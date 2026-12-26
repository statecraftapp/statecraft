import React from 'react';
import {
  CircleIcon,
  ClipboardCopyIcon,
  FileTextIcon,
  LaptopIcon,
  TargetIcon,
} from '@radix-ui/react-icons';
import { GithubMark, GitlabMark } from '../icons/HostMarks';

// Handoff destinations and metadata. Code and plan destinations share the
// outbound agent (`src/outbound/runOutboundAgent`, `backend/lib/outboundRun.ts`)
// and differ only in their terminal action.

export type HandoffKind =
  | 'local-folder'
  | 'pull-request'
  | 'merge-request'
  | 'github-issue'
  | 'linear'
  | 'notion'
  | 'markdown';

/**
 * 'code': export agent writes production code (`exportRuns`).
 * 'plan': proposal agent writes a Markdown plan (`proposalRuns`).
 */
export type Artifact = 'code' | 'plan';

/**
 * Kinds handled by the code export agent (`exportRuns`).
 * `local-folder` writes into the user's working tree instead of opening a PR/MR.
 */
export const CODE_KINDS = ['local-folder', 'pull-request', 'merge-request'] as const;
export type CodeKind = (typeof CODE_KINDS)[number];
export type PlanKind = Exclude<HandoffKind, CodeKind>;

export const isCodeKind = (kind: HandoffKind): kind is CodeKind =>
  (CODE_KINDS as readonly string[]).includes(kind);

export const artifactOf = (kind: HandoffKind): Artifact => (isCodeKind(kind) ? 'code' : 'plan');

/** What the handoff covers. `states` carries canvas frame ids in canvas order. */
export type HandoffScope =
  | { kind: 'project' }
  | { kind: 'states'; ids: string[] }
  // All pending component edits for one design system (no single source project).
  | { kind: 'components'; designSystemId: string; componentCount: number };

/** Run mutation parameters beyond kind and scope. Collected by the modal; never persisted. */
export interface HandoffCoords {
  /** GitHub `owner/name`. Empty when the target is a non-GitHub host. */
  repo: string;
  /**
   * Set instead of `repo` when targeting a connected git host.
   * `repo` then holds only a display string.
   */
  gitSource?: { connectionId: string; host: string; repoPath: string } | null;
  /** Grounding ref. For `pull-request` this also serves as the PR base branch. */
  ref?: string;
  /** Optional context for the agent, stored on the run and injected into the first turn. */
  brief?: string;
  teamId?: string;
  parentId?: string;
  verifyCommand?: string;
  allowDependencyChanges?: boolean;
  /** Repository folder to copy design images into. Defaults to statecraft.yaml's `handoff.assetsFolder`. */
  assetsFolder?: string;
}

/**
 * Display order in `HandoffMenu`. `local-folder` is shown only when the design
 * system is folder-served, alongside PR/MR options for the same repo.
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

/** Menu row subtitle. For `local-folder`, the menu substitutes the folder name when known. */
export const KIND_MENU_BLURB: Record<HandoffKind, string> = {
  'local-folder': 'Writes production code straight into your working tree',
  'pull-request': 'Writes production code and opens a PR',
  'merge-request': 'Writes production code and opens an MR on GitLab',
  'github-issue': 'Writes a plan and opens an issue on GitHub or GitLab',
  linear: 'Writes a plan and files it in a team',
  notion: 'Writes a plan as a page',
  markdown: 'Writes a plan you can copy anywhere',
};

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

export const KIND_CTA: Record<HandoffKind, string> = {
  'local-folder': 'Write to my repo',
  'pull-request': 'Open pull request',
  'merge-request': 'Open merge request',
  'github-issue': 'Create issue',
  linear: 'File issue',
  notion: 'Create page',
  markdown: 'Write plan',
};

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
 * Icon per destination. `size: 15` matches Radix's default icon box (brand
 * marks default to 20). `github-issue` uses a neutral circle because it can
 * target either GitHub or GitLab.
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
 * Returns why this destination cannot be picked in the menu, or null if available.
 * GitHub App access depends on the repo chosen inside the modal, so `GithubRepoField`
 * handles that check; provider-level connections are gated here.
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
 * Returns why this destination cannot accept the current scope, or null if valid.
 * `exportRuns` supports arbitrary frame subsets, while `proposalRuns.exportUnit`
 * only supports the whole project or a single state. Kept short because it
 * replaces the menu row's subtitle.
 */
export function scopeConflict(kind: HandoffKind, scope: HandoffScope): string | null {
  if (artifactOf(kind) === 'plan' && scope.kind === 'states' && scope.ids.length > 1) {
    return 'A plan covers the whole project or one frame';
  }
  // Both `exportRuns` and `proposalRuns` accept the `components` scope.
  return null;
}
