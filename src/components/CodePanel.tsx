import React, { useRef, useState, useEffect } from 'react';
import { useProject } from '../store/ProjectContext';
import {
    findElementAtPosition,
    getElementInfo as reactGetElementInfo,
    ensurePersistentIds,
    getPidsInCode,
    validateStateJsx,
    wrapMultiRootJsx,
} from '../utils/astUtils';
import {
    findElementAtPosition as vueFindElementAtPosition,
    getElementInfo as vueGetElementInfo,
    ensurePersistentIds as vueEnsurePersistentIds,
    getPidsInCode as vueGetPidsInCode,
    validateVueTemplate,
} from '../utils/vueAstUtils';
import { findFrameSource } from '../utils/frameSource';
import { useParseError } from '../utils/parseErrorStore';
import { stripPids, mergeStrippedEdit } from '../utils/strippedCode';
import Editor from 'react-simple-code-editor';
import Prism from 'prismjs';
import 'prismjs/components/prism-jsx';
import { Stack } from '../ui/Stack/Stack';
import { Text } from '../ui/Text/Text';
import { CodeErrorBar, CodeFlash, CodeScroll } from '../ui/Editor/Panels';

// The Code editor, lifted out of the old in-iframe bottom drawer into an
// editor-side floating window (issue #154). It binds to the editor-side
// ProjectContext exactly as PropertiesPanel does: `updateStateCode`,
// `setActiveElementId` and the rest round-trip to the canvas over the existing
// selection/sync bridge. Renders to fill its FloatingWindow body; the window
// provides positioning, resize and header.
export const CodePanel: React.FC = () => {
    const {
        projects,
        activeProjectId,
        activeStateId,
        updateStateCode,
        setActiveElementId,
        activeElementId,
        isReadOnly,
    } = useProject();
    const project = projects.find((b) => b.id === activeProjectId);
    // Resolves against states OR canvasElements so the editor edits a floating
    // draft the same way it edits a state.
    const activeState = findFrameSource(project, activeStateId);
    // Editor-side React-AST conveniences (cursor↔element sync, debounced pid
    // backfill, flash-on-select) are React-only. On Vue projects we type freely
    // without these; the canvas still does its own pid backfill via
    // vueAstUtils.
    const editorFramework = project?.framework ?? 'react';
    const parseError = useParseError(activeState?.id);
    const [localCode, setLocalCode] = useState(() => stripPids(activeState?.code || ''));

    // Sync external changes (Canvas/Properties/agent edits). Compare in stripped
    // space so pid-only changes (backfills, inserts) don't fight the cursor.
    useEffect(() => {
        const stripped = stripPids(activeState?.code || '');
        if (stripped !== localCode) {
            setLocalCode(stripped);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeState?.code]);

    const scrollWrapRef = useRef<HTMLDivElement>(null);
    const bannerRef = useRef<HTMLDivElement>(null);
    const skipNextScrollRef = useRef(false);
    const [flashRect, setFlashRect] = useState<{ top: number; height: number; key: number } | null>(null);
    const flashTimerRef = useRef<number | null>(null);

    // Flash + scroll the editor to the selected element when selection changes
    // from elsewhere (a canvas click). Suppressed when the change originated
    // from this editor's own cursor (skipNextScrollRef) so typing doesn't
    // ping-pong: cursor → setActiveElementId → (this effect) bails.
    useEffect(() => {
        if (skipNextScrollRef.current) {
            skipNextScrollRef.current = false;
            return;
        }
        if (!activeElementId || !activeState) return;
        const wrap = scrollWrapRef.current;
        if (!wrap) return;
        const info = editorFramework === 'vue'
            ? vueGetElementInfo(localCode, activeElementId, activeState.id)
            : reactGetElementInfo(localCode, activeElementId, activeState.id);
        if (!info) return;

        // Line metrics are pinned in CSS on `.code-editor-textarea`
        // (14px font, 1.5 line-height, no wrap), so the rendered text and this
        // math agree exactly. No getComputedStyle guessing, and no wrapping to
        // desync logical from visual lines. paddingTop matches the Editor's
        // `padding={16}`.
        const lineHeight = 14 * 1.5;
        const paddingTop = 16;

        let startLine = 0;
        for (let i = 0; i < info.start; i++) {
            if (localCode.charCodeAt(i) === 10) startLine++;
        }
        let endLine = startLine;
        for (let i = info.start; i < info.end; i++) {
            if (localCode.charCodeAt(i) === 10) endLine++;
        }
        // A visible parse-error banner sits in normal flow above the Editor and
        // pushes it down by its own height; the flash is positioned from the top
        // of scrollWrapRef, so add the banner's height to stay aligned. 0 when
        // no error is showing (banner unmounted).
        const bannerH = bannerRef.current?.offsetHeight ?? 0;
        const targetY = startLine * lineHeight + paddingTop + bannerH;
        const flashHeight = (endLine - startLine + 1) * lineHeight;

        const margin = lineHeight * 2;
        const viewTop = wrap.scrollTop;
        const viewBottom = viewTop + wrap.clientHeight;
        if (targetY < viewTop + margin || targetY > viewBottom - margin) {
            wrap.scrollTop = Math.max(0, targetY - wrap.clientHeight / 2);
        }

        setFlashRect({ top: targetY, height: flashHeight, key: Date.now() });
        if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = window.setTimeout(() => setFlashRect(null), 600);
    }, [activeElementId, localCode, activeState?.id]);

    useEffect(() => {
        return () => {
            if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
        };
    }, []);

    // Ref tracking the latest full source so the debounced pid backfill reads fresh data.
    const latestFullRef = useRef<string>(activeState?.code || '');
    useEffect(() => {
        latestFullRef.current = activeState?.code || '';
    }, [activeState?.code]);
    const pidBackfillTimerRef = useRef<number | null>(null);
    useEffect(() => () => {
        if (pidBackfillTimerRef.current) window.clearTimeout(pidBackfillTimerRef.current);
    }, []);

    if (!activeState) {
        return (
            <Stack grow align="center" justify="center" padding={4}>
                <Text size="sm" tone="secondary">Select a state to edit its code.</Text>
            </Stack>
        );
    }

    const handleCodeChange = (newCode: string) => {
        setLocalCode(newCode);
        const merged = mergeStrippedEdit(latestFullRef.current, newCode);
        updateStateCode(activeStateId, merged);
        // Defer the pid backfill until the user pauses typing. Seed `seen` with
        // pids from every other state so raw pasted source carrying pids gets
        // deduped instead of colliding with another state's comments/transitions.
        if (pidBackfillTimerRef.current) window.clearTimeout(pidBackfillTimerRef.current);
        const isVue = editorFramework === 'vue';
        const ensureFn = isVue ? vueEnsurePersistentIds : ensurePersistentIds;
        const pidsFn = isVue ? vueGetPidsInCode : getPidsInCode;
        pidBackfillTimerRef.current = window.setTimeout(() => {
            pidBackfillTimerRef.current = null;
            const current = latestFullRef.current;
            const seen = new Set<string>();
            const proj = projects.find((p) => p.id === activeProjectId);
            if (proj) {
                for (const s of proj.states) {
                    if (s.id === activeStateId) continue;
                    if (!s.code) continue;
                    for (const pid of pidsFn(s.code)) seen.add(pid);
                }
            }
            const withPids = ensureFn(current, seen);
            // React: tidy 2+ top-level elements into a `<>…</>` Fragment so stored
            // source stays single-root (issue #91). Vue templates are natively
            // multi-root, so never wrap them.
            const normalized = isVue ? withPids : wrapMultiRootJsx(withPids);
            if (normalized !== current) updateStateCode(activeStateId, normalized);
            // Security: run the banned-identifier walker after pid backfill so it
            // sees stable source. Writes `banned-identifier` to parseErrorStore;
            // the canvas IframeStateFrame independently gates render on it too.
            if (activeStateId) {
                if (isVue) validateVueTemplate(activeStateId, latestFullRef.current);
                else validateStateJsx(activeStateId, latestFullRef.current);
            }
        }, 400);
    };

    const handleSelect = (e: React.SyntheticEvent) => {
        const target = e.target as HTMLTextAreaElement;
        const cursorPos = target.selectionStart;
        if (cursorPos != null && activeState?.id) {
            const elId = editorFramework === 'vue'
                ? vueFindElementAtPosition(localCode, cursorPos, activeState.id)
                : findElementAtPosition(localCode, cursorPos, activeState.id);
            if (elId !== activeElementId) {
                skipNextScrollRef.current = true;
                setActiveElementId(elId);
            }
        }
    };

    return (
        <CodeScroll ref={scrollWrapRef}>
            {parseError && (
                <CodeErrorBar
                    ref={bannerRef}
                    title={parseError.message}
                    location={parseError.line
                        ? `Line ${parseError.line}${parseError.column ? `:${parseError.column}` : ''}`
                        : 'Syntax error'}
                    message={parseError.message}
                />
            )}
            {flashRect && (
                <CodeFlash key={flashRect.key} top={flashRect.top} height={flashRect.height} />
            )}
            <Editor
                value={localCode}
                onValueChange={isReadOnly ? () => {} : handleCodeChange}
                highlight={(code) => Prism.highlight(code, Prism.languages.jsx, 'jsx')}
                padding={16}
                disabled={isReadOnly}
                style={{
                    fontFamily: '"Fira Code", monospace, "JetBrains Mono", Consolas',
                    fontSize: 'var(--fs-base)',
                    minHeight: '100%',
                    // Grow to the widest line so the outer scrollWrapRef provides
                    // horizontal scroll and no-wrap lines stay reachable. Stays
                    // full-width for short content so end-of-line clicks register.
                    minWidth: 'max-content',
                }}
                preClassName="code-editor-pre"
                textareaClassName="code-editor-textarea"
                onClick={handleSelect}
                onKeyUp={handleSelect}
            />
        </CodeScroll>
    );
};
