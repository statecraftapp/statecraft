import React, { useEffect, useRef, useState } from 'react';
import { runtimeConfig } from '../lib/runtimeConfig';
import { useParams } from '@tanstack/react-router';
import { useProject } from '../store/ProjectContext';
import { useDesignSystem } from '../store/DesignSystemContext';
import { isDesktop } from '../lib/desktop';
import { modKey } from '../lib/platformKeys';
import { openExternalUrl } from '../lib/desktopBridge';
import {
    CheckIcon,
    ChatBubbleIcon,
    PlayIcon,
    CounterClockwiseClockIcon,
    MagicWandIcon,
    ResetIcon,
    TrashIcon,
    PlusIcon,
    CodeIcon,
    UpdateIcon,
    Link2Icon,
} from '@radix-ui/react-icons';
import { AvatarStack } from '../collab/AvatarStack';
import { SyncIndicator } from '../collab/SyncIndicator';
import { ProjectJsonModal } from './ProjectJsonModal';
import { InAppPlay } from '../play/InAppPlay';
import { ErrorBanner } from './ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import type { Id } from '../../backend/_generated/dataModel';
import { Row, Stack } from '../ui/Stack/Stack';
import { Text } from '../ui/Text/Text';
import { IconButton } from '../ui/Button/Button';
import { Input } from '../ui/Field/Field';
import { MenuItem, MenuSeparator } from '../ui/Menu/Menu';
import { Popover } from '../ui/Popover/Popover';
import { Spinning } from '../ui/Spinner/Spinner';
import { StatusDot } from '../ui/Tag/Tag';
import { ToolbarButton, ToolbarCluster, ZoomControl } from '../ui/Editor/Editor';

interface ToolbarProps {
    zoomPercent?: number;
    onResetZoom?: () => void;
    onZoomIn?: () => void;
    onZoomOut?: () => void;
    onShowShortcuts?: () => void;
}

export const Toolbar: React.FC<ToolbarProps> = ({ zoomPercent, onResetZoom, onZoomIn, onZoomOut, onShowShortcuts }) => {
    const {
        projects,
        activeProjectId,
        activeSnapshotId,
        activeStateId,
        setActiveSnapshotId,
        createSnapshot,
        restoreSnapshot,
        deleteSnapshot,
        renameSnapshot,
        resolveAllComments,
        showCommentsInEdit,
        setShowCommentsInEdit,
        replaceProjectContent,
    } = useProject();
    const activeProject = projects.find(b => b.id === activeProjectId);
    const { workspaceId } = useParams({ strict: false }) as { workspaceId?: string };
    const { themeMode, activeAdapter, isPreviewing } = useDesignSystem();

    // Local mode plays inside the app (`InAppPlay`), with the editor's own
    // project and design system, so it works during a preview too. The frame
    // still runs on the canvas origin, never the editor's.
    //
    // A team server opens Play on a separate address, so a shared preview
    // cannot read the editor's sign-in. Play URLs are keyed on the project's
    // opaque `shareSlug` (see `backend/play.ts` + schema comment), not the row
    // id, and the button stays disabled on rows without one. Play is disabled
    // while previewing (issue #164, decision 6): the separate address resolves
    // the design system on the server, so it would show the live version
    // behind the same button. The button says why it is disabled.
    const localMode = runtimeConfig().localMode;
    const [inAppPlayStateId, setInAppPlayStateId] = useState<string | null>(null);
    const hasActiveState = !!(activeProjectId && activeStateId && activeProject?.states.find(s => s.id === activeStateId));
    const canPlay = hasActiveState && (localMode || (!!workspaceId && !!activeProject?.shareSlug && !isPreviewing));
    const handlePlay = () => {
        if (!canPlay) return;
        if (localMode) {
            setInAppPlayStateId(activeStateId);
            return;
        }
        const state = activeProject?.states.find(s => s.id === activeStateId);
        const rawWidth = state?.width;
        const width = typeof rawWidth === 'number' ? rawWidth : 1024;
        const height = Math.min(900, Math.round(width * (width < 500 ? 2 : 0.7)));
        // Play is served from its own origin, distinct from the editor so
        // previews are shareable without leaking editor auth. The launcher
        // says which; `npm run dev` falls back to `play.{domain}`.
        const { protocol, hostname, port } = window.location;
        const playHost = hostname.startsWith('editor.')
            ? `play.${hostname.slice('editor.'.length)}`
            : `play.${hostname}`;
        const playOrigin = runtimeConfig().playOrigin ?? `${protocol}//${playHost}${port ? `:${port}` : ''}`;
        // Carry the editor's current themeMode across origins via the URL.
        // `play.*` and `editor.*` don't share localStorage, so without this a
        // designer previewing in dark mode would open Play in light. Skipped
        // for light-only DSes — the clamp inside Play would no-op it anyway,
        // and the URL stays clean.
        const supportsDark = (activeAdapter.themeModes?.length ?? 0) > 1;
        const themeQuery = supportsDark ? `?theme=${themeMode}` : '';
        const url = `${playOrigin}/p/${activeProject!.shareSlug}/s/${activeStateId}${themeQuery}`;
        const features = `popup=yes,width=${width},height=${height},noopener`;
        if (isDesktop()) {
            // Inside the desktop shell the WKWebView silently swallows
            // `window.open` popups (no navigation event fires, so the nav guard
            // never gets to redirect it) — Play would appear to do nothing.
            // Open the public preview in the system browser instead, which is
            // also where the nav guard sends any cross-origin link.
            void openExternalUrl(url);
        } else {
            window.open(url, `statecraft-play-${activeStateId}`, features);
        }
    };

    const [snapshotMenuOpen, setSnapshotMenuOpen] = useState(false);
    const [jsonModalOpen, setJsonModalOpen] = useState(false);
    const [renamingSnapshotId, setRenamingSnapshotId] = useState<string | null>(null);
    const [renameDraft, setRenameDraft] = useState('');
    const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
    const restoreErr = useErrorState();
    const renameInputRef = useRef<HTMLInputElement>(null);
    const saveTimerRef = useRef<number | null>(null);

    const defaultTimestampName = (ts: number = Date.now()) =>
        new Date(ts).toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
        });

    const sortedSnapshots = activeProject
        ? [...(activeProject.snapshots || [])].sort((a, b) => b.timestamp - a.timestamp)
        : [];

    // Closing the menu (outside click, Escape, the trigger) also abandons a rename.
    const onSnapshotMenuOpenChange = (open: boolean) => {
        setSnapshotMenuOpen(open);
        if (!open) setRenamingSnapshotId(null);
    };

    useEffect(() => {
        if (renamingSnapshotId && renameInputRef.current) {
            renameInputRef.current.focus();
            renameInputRef.current.select();
        }
    }, [renamingSnapshotId]);

    const activeSnapshot = activeSnapshotId
        ? activeProject?.snapshots?.find(s => s.id === activeSnapshotId)
        : null;

    const hasUnresolvedComments = (activeProject?.snapshots || []).some(snap =>
        (activeProject?.comments || []).some(c => c.snapshotId === snap.id && !c.resolved)
    );

    const isViewMode = !!activeSnapshotId;
    // Snapshots can't be taken while previewing (issue #164, decision 6). A
    // snapshot records how something WAS; one taken against pending component
    // edits that are later reverted would be a record of a state that never
    // shipped — and the snapshot bridge carries no design system, so it
    // couldn't reproduce the preview anyway.
    const canSaveSnapshot = !isViewMode && !isPreviewing;

    const handleSaveSnapshot = () => {
        if (!canSaveSnapshot || saveState !== 'idle') return;
        // Two-phase feedback so the click feels acknowledged even though the
        // Y.js write itself is synchronous: 'Saving…' with a spinning icon
        // briefly, then '✓ Saved' before reverting. The dropdown stays open
        // so the user can also see the new row appear at the top of the list.
        setSaveState('saving');
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
        window.setTimeout(() => {
            createSnapshot(defaultTimestampName());
            setSaveState('saved');
            saveTimerRef.current = window.setTimeout(() => {
                setSaveState('idle');
                saveTimerRef.current = null;
            }, 900);
        }, 350);
    };

    useEffect(() => {
        return () => {
            if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
        };
    }, []);

    // The editor link, not a public one (Play is the public one), so it opens
    // only for workspace members. Built from parts so a snapshot sub-path or
    // query string doesn't ride along. The desktop shell loads the editor at
    // its real address, so `origin` is right there too.
    const [linkCopied, setLinkCopied] = useState(false);
    // Local mode serves the editor on a loopback address nobody else can open,
    // so there is no link worth copying.
    const canCopyLink =
        !runtimeConfig().localMode &&
        !!(workspaceId && activeProjectId && !activeProjectId.startsWith('p-pending-'));
    const handleCopyLink = () => {
        if (!canCopyLink) return;
        const url = `${window.location.origin}/w/${workspaceId}/p/${activeProjectId}`;
        // writeText must run synchronously in the handler: WebKit revokes clipboard permission across an await.
        navigator.clipboard.writeText(url).then(() => {
            setLinkCopied(true);
        }).catch(() => {});
    };
    useEffect(() => {
        if (!linkCopied) return;
        const t = window.setTimeout(() => setLinkCopied(false), 2000);
        return () => window.clearTimeout(t);
    }, [linkCopied]);

    const startRename = (id: string, currentName: string | undefined, fallback: string) => {
        setRenamingSnapshotId(id);
        setRenameDraft(currentName || fallback);
    };

    const commitRename = () => {
        if (!renamingSnapshotId) return;
        renameSnapshot(renamingSnapshotId, renameDraft.trim());
        setRenamingSnapshotId(null);
    };

    const cancelRename = () => {
        setRenamingSnapshotId(null);
        setRenameDraft('');
    };

    // A fixed-width slot for the check, so labels line up whether or not a row is ticked.
    const tick = (on: boolean) => (
        <Stack width={14} align="center" noShrink>
            {on && <CheckIcon width={14} height={14} />}
        </Stack>
    );

    const zoomCanReset = !!onResetZoom && zoomPercent !== 100;

    return (
        <>
            <Row as="header" gap={2} paddingY={1} paddingX={2.5}>
                {/* Left — sync status */}
                <Row gap={2}>
                    <SyncIndicator
                        kind="project"
                        projectId={
                            activeProjectId && !activeProjectId.startsWith('p-pending-')
                                ? (activeProjectId as Id<'projects'>)
                                : null
                        }
                    />
                </Row>

                {/* Right — Presence + History + Comments + Zoom + Play + JSON */}
                <Row gap={2}>
                    <AvatarStack />

                    {/* Version history dropdown */}
                    <ToolbarCluster
                        notice={restoreErr.error ? (
                            <ErrorBanner error={restoreErr.error} onDismiss={restoreErr.clearError} compact />
                        ) : null}
                    >
                        <Popover
                            open={snapshotMenuOpen}
                            onOpenChange={onSnapshotMenuOpenChange}
                            align="end"
                            material="glass"
                            width="18rem"
                            label="Version history"
                            trigger={
                                <ToolbarButton
                                    icon={<CounterClockwiseClockIcon width={14} height={14} />}
                                    active={isViewMode}
                                    dot={hasUnresolvedComments ? 'Unresolved comments' : undefined}
                                    title={isViewMode && activeSnapshot ? `Viewing ${activeSnapshot.name || `v${activeSnapshot.version}`}` : 'Version history'}
                                />
                            }
                        >
                            {/* Save snapshot — only in live mode */}
                            {canSaveSnapshot && (
                                <>
                                    <MenuItem
                                        onClick={handleSaveSnapshot}
                                        disabled={saveState !== 'idle'}
                                        icon={
                                            <Text tone={saveState === 'saved' ? 'success' : 'accent'}>
                                                {saveState === 'saving' ? (
                                                    <Spinning><UpdateIcon width={14} height={14} /></Spinning>
                                                ) : saveState === 'saved' ? (
                                                    <CheckIcon width={14} height={14} />
                                                ) : (
                                                    <PlusIcon width={14} height={14} />
                                                )}
                                            </Text>
                                        }
                                    >
                                        <Text tone={saveState === 'saved' ? 'success' : 'accent'}>
                                            {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved' : 'Save snapshot'}
                                        </Text>
                                    </MenuItem>
                                    <MenuSeparator />
                                </>
                            )}

                            {/* Live row */}
                            <MenuItem
                                icon={tick(!activeSnapshotId)}
                                onClick={() => {
                                    setActiveSnapshotId(null);
                                    setSnapshotMenuOpen(false);
                                }}
                            >
                                Live
                            </MenuItem>

                            {sortedSnapshots.length > 0 && <MenuSeparator />}

                            {/* Snapshot rows */}
                            {sortedSnapshots.map(snap => {
                                const selected = snap.id === activeSnapshotId;
                                const fallbackLabel = defaultTimestampName(snap.timestamp);
                                const label = snap.name || fallbackLabel;
                                const isRenaming = renamingSnapshotId === snap.id;
                                const snapHasComments = (activeProject?.comments || []).some(
                                    c => c.snapshotId === snap.id && !c.resolved
                                );
                                return (
                                    <Row key={snap.id} gap={1}>
                                        <MenuItem
                                            icon={tick(selected && !isRenaming)}
                                            trailing={snapHasComments && !isRenaming ? (
                                                <span title="Unresolved comments"><StatusDot tone="error" /></span>
                                            ) : undefined}
                                            onClick={() => {
                                                if (isRenaming) return;
                                                setActiveSnapshotId(snap.id);
                                                setSnapshotMenuOpen(false);
                                            }}
                                            onDoubleClick={(e) => {
                                                e.stopPropagation();
                                                startRename(snap.id, snap.name, fallbackLabel);
                                            }}
                                        >
                                            {isRenaming ? (
                                                <Input
                                                    ref={renameInputRef}
                                                    size="sm"
                                                    type="text"
                                                    value={renameDraft}
                                                    placeholder={fallbackLabel}
                                                    onChange={(e) => setRenameDraft(e.target.value)}
                                                    onClick={(e) => e.stopPropagation()}
                                                    onKeyDown={(e) => {
                                                        e.stopPropagation();
                                                        if (e.key === 'Enter') commitRename();
                                                        else if (e.key === 'Escape') cancelRename();
                                                    }}
                                                    onBlur={commitRename}
                                                />
                                            ) : (
                                                <Row gap={2}>
                                                    {snap.source === 'agent' && (
                                                        <Text tone="accent" title="Saved by the AI chat">
                                                            <MagicWandIcon width={12} height={12} />
                                                        </Text>
                                                    )}
                                                    <Text truncate title="Double-click to rename">{label}</Text>
                                                </Row>
                                            )}
                                        </MenuItem>
                                        {!isRenaming && (
                                            <IconButton
                                                size="sm"
                                                label="Restore this version"
                                                onClick={() => {
                                                    if (confirm(`Restore "${label}"? This will overwrite your current working state.`)) {
                                                        setSnapshotMenuOpen(false);
                                                        // Body may be fetched from Backend; surface failures.
                                                        restoreSnapshot(snap.id).catch((err) => {
                                                            restoreErr.handleError(err, 'This version could not be restored.');
                                                        });
                                                    }
                                                }}
                                            >
                                                <ResetIcon width={14} height={14} />
                                            </IconButton>
                                        )}
                                        {!isRenaming && (
                                            <IconButton
                                                size="sm"
                                                label="Delete this version"
                                                onClick={() => {
                                                    if (confirm(`Delete "${label}"? This cannot be undone.`)) {
                                                        deleteSnapshot(snap.id);
                                                    }
                                                }}
                                            >
                                                <TrashIcon width={14} height={14} />
                                            </IconButton>
                                        )}
                                    </Row>
                                );
                            })}

                            {/* Footer: bulk-resolve comments */}
                            {hasUnresolvedComments && (
                                <>
                                    <MenuSeparator />
                                    <MenuItem
                                        tone="muted"
                                        icon={<CheckIcon width={14} height={14} />}
                                        onClick={() => {
                                            resolveAllComments();
                                            setSnapshotMenuOpen(false);
                                        }}
                                    >
                                        Mark all comments as resolved
                                    </MenuItem>
                                </>
                            )}
                        </Popover>
                        {isViewMode && activeSnapshot && (
                            <Text size="xs" tone="secondary" truncate maxWidth="10rem" title={activeSnapshot.name || `v${activeSnapshot.version}`}>
                                {activeSnapshot.name || `v${activeSnapshot.version}`}
                            </Text>
                        )}
                    </ToolbarCluster>

                    {!isViewMode && (
                        <ToolbarButton
                            icon={<ChatBubbleIcon width={14} height={14} />}
                            active={showCommentsInEdit}
                            onClick={() => setShowCommentsInEdit(!showCommentsInEdit)}
                            title={showCommentsInEdit ? 'Hide comments' : 'Show comments'}
                        />
                    )}

                    {/* Zoom controls: [-] {%} [+] — click % to reset */}
                    {zoomPercent != null && (
                        <ZoomControl
                            percent={zoomPercent}
                            onZoomOut={onZoomOut}
                            onZoomIn={onZoomIn}
                            onReset={zoomCanReset ? onResetZoom : undefined}
                        />
                    )}

                    <ToolbarButton
                        icon={<PlayIcon width={14} height={14} />}
                        label="Play"
                        onClick={handlePlay}
                        disabled={!canPlay}
                        title={canPlay ? (localMode ? 'Play current state' : 'Play current state in a new window') : isPreviewing && !localMode ? 'Not available while viewing a preview. Switch back to Live to play.' : 'Select a state to play'}
                    />

                    {canCopyLink && (
                        <ToolbarButton
                            icon={linkCopied ? <CheckIcon width={14} height={14} /> : <Link2Icon width={14} height={14} />}
                            label={linkCopied ? 'Copied' : 'Copy link'}
                            onClick={handleCopyLink}
                            title="Copy link to this project"
                        />
                    )}

                    {/* Project JSON — raw data view + replace */}
                    {activeProject && (
                        <ToolbarButton
                            icon={<CodeIcon width={14} height={14} />}
                            onClick={() => setJsonModalOpen(true)}
                            title="View project JSON"
                        />
                    )}

                    {onShowShortcuts && (
                        <ToolbarButton
                            square
                            icon="?"
                            onClick={onShowShortcuts}
                            title={`Keyboard shortcuts (${modKey()}/)`}
                            aria-label="Keyboard shortcuts"
                        />
                    )}
                </Row>
            </Row>

            {inAppPlayStateId && activeProject && (
                <InAppPlay
                    project={activeProject}
                    startStateId={inAppPlayStateId}
                    adapter={activeAdapter}
                    onClose={() => setInAppPlayStateId(null)}
                />
            )}

            {jsonModalOpen && activeProject && (
                <ProjectJsonModal
                    project={activeProject}
                    onClose={() => setJsonModalOpen(false)}
                    onReplace={replaceProjectContent}
                />
            )}
        </>
    );
};
