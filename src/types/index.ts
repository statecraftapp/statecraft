export interface UINode {
    id: string;
    type: 'Modal' | 'TextField' | 'Button' | 'Heading' | 'Text' | 'Container';
    props: Record<string, any>;
    children?: UINode[];
}

export interface State {
    id: string; // e.g. "idle"
    name: string; // e.g. "Idle"
    nodes: UINode[];
    code?: string; // The raw JSX code for this state
    width?: number | 'auto'; // Device width for the frame; 'auto' sizes to content
    height?: number; // Device height in px (default 600). Frames always have a fixed height; drag the bottom-right corner to resize.
    x?: number; // Manual canvas position (pinned by dragging the frame name). Absent => dagre seeds the position.
    y?: number;
    // Z-stacking order when frames overlap on the free canvas (higher = on top).
    // Absent => treated as 0. Carried over from the former CanvasElement model
    // when state frames and free-floating canvas elements were unified into one
    // frame type.
    order?: number;
    // Set by the PR-review render agent when this frame was built from a file the
    // pull request changed. Presence == "changed in this PR"; `summary` is a
    // one-line note of what changed. Never set on manual / journey-import projects.
    // The canvas renders a highlight ring + header badge + the note when present.
    prChange?: { summary: string };
}

export interface Transition {
    id: string;
    fromStateId: string;
    toStateId: string;
    label: string; // e.g. "on submit"
    fromElementPid?: string; // persistent pid (data-pid) of the source element; undefined => outermost
}

export interface Snapshot {
    id: string;
    version: number;
    timestamp: number;
    name?: string;
    description?: string;
    // Provenance. Absent = a manual "Save snapshot". 'agent' = created by an
    // in-editor chat turn; `agentPhase` says whether it's the canvas captured
    // before the turn's edits ('before', the turn's restore point) or the
    // result after ('after'). Lets the Versions menu tag agent entries.
    source?: 'manual' | 'agent';
    agentPhase?: 'before' | 'after';
    // Content hash of `data`, kept in the synced doc so dedupe (and migration)
    // can compare versions without fetching the externalized body. Absent on
    // legacy snapshots taken before externalization.
    dataHash?: string;
    // The full project copy for this version. As of the snapshot-externalization
    // change this lives in Backend (`projectSnapshots` + `_storage`) rather than
    // in the synced doc, so `data` is `undefined` on freshly-read snapshots and
    // restore fetches it from Backend by `id`. Legacy snapshots (and the live
    // in-memory object during creation) still carry it inline.
    data?: {
        states: State[];
        transitions: Transition[];
        goal: string;
        description: string;
    }
}

export interface Comment {
    id: string;
    text: string;
    author: string;
    createdBy?: string;      // Backend user _id of the author (undefined for legacy comments)
    timestamp: number;
    targetType: 'project' | 'state' | 'element';
    stateId?: string;        // which state frame the element belongs to
    targetId?: string;       // persistent element ID (data-pid) for element targets
    resolved: boolean;
    snapshotId: string | null; // null = authored in live edit mode

    parentId?: string;       // undefined = root comment, set = threaded reply

    /**
     * Component names in view when this was written, if it was written while
     * previewing pending component edits (issue #164, decision 6).
     *
     * The preview is session-scoped and is deleted the moment the last pending
     * edit clears, so only the comment survives. Without this field, "this new
     * Button breaks our header" would read a week later as a claim about the
     * shipped design, to someone with no way to know it wasn't. Undefined on
     * every ordinary comment.
     */
    previewComponents?: string[];

    /** Set on a comment from an imported project folder. A file can name any
     *  author, so the name is shown as a claim. */
    imported?: boolean;
}

export interface StickyNote {
    id: string;
    x: number;
    y: number;
    width: number;
    height: number;
    text: string;
    color: string;
    author?: string;
    showSignature?: boolean;
}

export interface Project {
    id: string;
    slug: string;
    name: string;
    goal: string;
    description: string;
    designSystemId: string;
    // High-entropy opaque identifier used in public play URLs
    // (`play.{domain}/p/<shareSlug>/...`). Server-generated at project
    // creation; backfilled idempotently for legacy rows by
    // `projects:migrateAddShareSlug`. Optional in TS to ride out the
    // backfill window. `Toolbar.handlePlay` disables the Play button when
    // it's missing rather than constructing a useless URL.
    shareSlug?: string;
    states: State[];
    transitions: Transition[];
    version: number;
    snapshots?: Snapshot[];
    comments?: Comment[];
    stickyNotes?: StickyNote[];
    // Visual styling shared by every state frame on the canvas. Lets the
    // designer differentiate frames from the canvas background when frames
    // have intentional empty space around their content. Empty string / unset
    // means "no override", so the frame uses the editor's default chrome.
    frameBackground?: string;
    frameBorderColor?: string;
    // Which design-system component backs the canvas "Group" (Cmd/Ctrl+G),
    // "Flex Group" (Cmd/Ctrl+Shift+G), and "Text" (T) actions. Stored as a
    // component tagName, re-resolved against the live adapter at use time. Unset
    // → fall back to the workspace default, then the built-in `<div>` /
    // inline-flex `<div>` / `<p>`.
    groupComponent?: string;
    flexGroupComponent?: string;
    textComponent?: string;
    // Authoring framework — determines which live runtime renders state.code
    // (react-live for JSX, the Vue SFC compiler for `<template>` + `<script
    // setup>` sources). Optional for back-compat with projects that predate
    // Vue support; consumers must treat absent as 'react'.
    framework?: 'react' | 'vue';
    // Provenance: 'manual' for Home-page "Create" projects, 'journey-import'
    // for projects materialised by the journey-import worker, 'pr-review'
    // for projects spawned by a PR-review run, 'figma-import' for frames
    // recreated from a Figma file (issue #243), 'trace' for a page rebuilt via
    // Trace (issue #225), 'component-import' for a DS component opened for
    // editing (issue #164). Absent on rows that predate the tag; readers treat
    // absent as "unknown" and render no badge.
    source?: 'manual' | 'journey-import' | 'pr-review' | 'figma-import' | 'trace' | 'component-import';
    // Change-request coordinates, only set when `source === 'pr-review'`. The
    // editor's project card uses this to render a small "PR #N" / "MR !N" badge
    // linking out to the originating pull or merge request. `provider` absent ⇒
    // github.com (issue #207 Phase 3).
    prContext?: {
        repo: string;
        prNumber: number;
        provider?: 'github' | 'gitlab';
        host?: string;
    };
    // Only set when `source === 'component-import'` (issue #164). Binds the
    // project to the component it is the pending edit for, and drives the
    // editor's component banner. Its presence carries the whole status: a
    // component either has a pending edit or it doesn't.
    componentContext?: {
        designSystemId: string;
        componentName: string;
        componentSourcePath: string;
    };
}

/**
 * Where a design system's or a run's source tree comes from (issue #207).
 *
 * `github` and `git` are both remote: cloned over HTTPS, handed off as a pull
 * request or merge request. They differ only in how the credential is resolved,
 * which is a Backend concern, so UI never needs to tell them apart. `folder` is
 * the user's own working tree over the #223 relay, and it differs in that the
 * handoff writes to disk instead of opening a PR. Every consumer therefore
 * tests `=== 'folder'` rather than `=== 'github'`, since the local arm is the
 * odd one out.
 */
export type RepoSourceKind = 'github' | 'git' | 'folder';
