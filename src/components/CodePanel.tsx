import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useProject } from '../store/ProjectContext';
import { useDesignSystem } from '../store/DesignSystemContext';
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
import {
    buildCompletionData,
    createDesignSystemCompletionSource,
} from '../utils/codeCompletions';
import { Stack } from '../ui/Stack/Stack';
import { Text } from '../ui/Text/Text';
import { CodeErrorBar, CodeScroll } from '../ui/Editor/Panels';
import { CodeMirrorEditor } from '../ui/Editor/CodeMirrorEditor';

// The Code editor, lifted out of the old in-iframe bottom drawer into an
// editor-side floating window (issue #154). Backed by a minimal, Chalk-native
// CodeMirror 6 instance (`CodeMirrorEditor`) with unified Yjs undo/redo,
// cursor-preserving external sync, native selection flash, DS autocomplete,
// and JSX/Vue support.
export const CodePanel: React.FC<{ wordWrap?: boolean; onFormat?: () => void }> = ({
    wordWrap = false,
    onFormat,
}) => {
    const {
        projects,
        activeProjectId,
        activeStateId,
        updateStateCode,
        setActiveElementId,
        activeElementId,
        isReadOnly,
        undo,
        redo,
    } = useProject();
    const { activeAdapter, activeAdapterStatus } = useDesignSystem();
    const project = projects.find((b) => b.id === activeProjectId);
    const activeState = findFrameSource(project, activeStateId);
    const editorFramework = project?.framework ?? 'react';
    const parseError = useParseError(activeState?.id);

    const completionData = useMemo(
        () => (activeAdapterStatus.kind === 'ready' ? buildCompletionData(activeAdapter) : null),
        [activeAdapter, activeAdapterStatus.kind],
    );
    const completionDataRef = useRef(completionData);
    const editorFrameworkRef = useRef(editorFramework);
    useEffect(() => {
        completionDataRef.current = completionData;
        editorFrameworkRef.current = editorFramework;
    }, [completionData, editorFramework]);
    const completionSource = useMemo(
        () =>
            createDesignSystemCompletionSource(
                () => completionDataRef.current,
                () => editorFrameworkRef.current,
            ),
        [],
    );

    const [prevStateId, setPrevStateId] = useState(activeState?.id);
    const [localCode, setLocalCode] = useState(() => stripPids(activeState?.code || ''));
    const localCodeRef = useRef(localCode);

    // When switching states, update localCode on the same render as the new
    // docKey so CodeMirrorEditor initializes directly with the target state's
    // document instead of diffing across two unrelated states.
    if (activeState?.id !== prevStateId) {
        const nextStripped = stripPids(activeState?.code || '');
        setPrevStateId(activeState?.id);
        setLocalCode(nextStripped);
        localCodeRef.current = nextStripped;
    } else {
        localCodeRef.current = localCode;
    }

    // Sync external changes (Canvas/Properties/agent edits). Compare in stripped
    // space so pid-only changes (backfills, inserts) don't fight the cursor.
    useEffect(() => {
        const stripped = stripPids(activeState?.code || '');
        if (stripped !== localCodeRef.current) {
            setLocalCode(stripped);
            localCodeRef.current = stripped;
        }
    }, [activeState?.code]);

    const skipNextFlashRef = useRef(false);
    const [flashRange, setFlashRange] = useState<{ from: number; to: number; key: number } | null>(null);
    const [jumpToLine, setJumpToLine] = useState<{ line: number; key: number } | null>(null);

    // Flash + scroll the editor to the selected element when selection changes
    // from elsewhere (e.g. a canvas click). Triggered ONLY by activeElementId /
    // activeState.id changes — never by local typing edits — and suppressed when
    // the selection originated from this editor's own cursor.
    useEffect(() => {
        if (skipNextFlashRef.current) {
            skipNextFlashRef.current = false;
            return;
        }
        if (!activeElementId || !activeState) return;
        const code = localCodeRef.current;
        const info = editorFramework === 'vue'
            ? vueGetElementInfo(code, activeElementId, activeState.id)
            : reactGetElementInfo(code, activeElementId, activeState.id);
        if (!info) return;
        setFlashRange({ from: info.start, to: info.end, key: Date.now() });
    }, [activeElementId, activeState?.id, editorFramework]);

    // Refs tracking the latest full source and active state ID so the debounced
    // pid backfill reads fresh data and never writes across a state switch.
    const latestFullRef = useRef<string>(activeState?.code || '');
    const activeStateIdRef = useRef<string>(activeStateId);
    useEffect(() => {
        latestFullRef.current = activeState?.code || '';
    }, [activeState?.code]);
    const pidBackfillTimerRef = useRef<number | null>(null);
    useEffect(() => {
        activeStateIdRef.current = activeStateId;
        if (pidBackfillTimerRef.current) {
            window.clearTimeout(pidBackfillTimerRef.current);
            pidBackfillTimerRef.current = null;
        }
    }, [activeStateId]);
    useEffect(() => () => {
        if (pidBackfillTimerRef.current) window.clearTimeout(pidBackfillTimerRef.current);
    }, []);

    const handleCodeChange = useCallback((newCode: string) => {
        if (isReadOnly) return;
        const targetStateId = activeStateId;
        setLocalCode(newCode);
        localCodeRef.current = newCode;
        const merged = mergeStrippedEdit(latestFullRef.current, newCode);
        latestFullRef.current = merged;
        updateStateCode(targetStateId, merged);

        // Defer the pid backfill until the user pauses typing. Seed `seen` with
        // pids from every other state so raw pasted source carrying pids gets
        // deduped instead of colliding with another state's comments/transitions.
        if (pidBackfillTimerRef.current) window.clearTimeout(pidBackfillTimerRef.current);
        const isVue = editorFramework === 'vue';
        const ensureFn = isVue ? vueEnsurePersistentIds : ensurePersistentIds;
        const pidsFn = isVue ? vueGetPidsInCode : getPidsInCode;
        pidBackfillTimerRef.current = window.setTimeout(() => {
            pidBackfillTimerRef.current = null;
            if (activeStateIdRef.current !== targetStateId) return;
            const current = latestFullRef.current;
            const seen = new Set<string>();
            const proj = projects.find((p) => p.id === activeProjectId);
            if (proj) {
                for (const s of proj.states) {
                    if (s.id === targetStateId) continue;
                    if (!s.code) continue;
                    for (const pid of pidsFn(s.code)) seen.add(pid);
                }
            }
            const withPids = ensureFn(current, seen);
            // React: tidy 2+ top-level elements into a `<>…</>` Fragment so stored
            // source stays single-root (issue #91). Vue templates are natively
            // multi-root, so never wrap them.
            const normalized = isVue ? withPids : wrapMultiRootJsx(withPids);
            if (normalized !== current) {
                latestFullRef.current = normalized;
                updateStateCode(targetStateId, normalized);
            }
            // Security: run the banned-identifier walker after pid backfill so it
            // sees stable source. Writes `banned-identifier` to parseErrorStore;
            // the canvas IframeStateFrame independently gates render on it too.
            if (targetStateId) {
                if (isVue) validateVueTemplate(targetStateId, latestFullRef.current);
                else validateStateJsx(targetStateId, latestFullRef.current);
            }
        }, 400);
    }, [isReadOnly, activeStateId, editorFramework, projects, activeProjectId, updateStateCode]);

    const handleCursorChange = useCallback((cursorPos: number) => {
        if (!activeState?.id) return;
        const code = localCodeRef.current;
        const elId = editorFramework === 'vue'
            ? vueFindElementAtPosition(code, cursorPos, activeState.id)
            : findElementAtPosition(code, cursorPos, activeState.id);
        if (elId !== activeElementId) {
            skipNextFlashRef.current = true;
            setActiveElementId(elId);
        }
    }, [activeState?.id, editorFramework, activeElementId, setActiveElementId]);

    if (!activeState) {
        return (
            <Stack grow align="center" justify="center" padding={4}>
                <Text size="sm" tone="secondary">Select a state to edit its code.</Text>
            </Stack>
        );
    }

    const errorLine = parseError?.line ?? null;
    const errorLocation = parseError?.kind === 'banned-identifier'
        ? (errorLine ? `Blocked · Line ${errorLine}` : 'Blocked')
        : errorLine
            ? `Line ${errorLine}`
            : 'Syntax error';

    return (
        <CodeScroll>
            {parseError && (
                <CodeErrorBar
                    title={parseError.message}
                    location={errorLocation}
                    message={parseError.message}
                    onClick={errorLine ? () => setJumpToLine({ line: errorLine, key: Date.now() }) : undefined}
                />
            )}
            <CodeMirrorEditor
                docKey={activeState.id}
                value={localCode}
                language={editorFramework === 'vue' ? 'vue' : 'jsx'}
                wordWrap={wordWrap}
                readOnly={isReadOnly}
                onChange={handleCodeChange}
                onCursorChange={handleCursorChange}
                onUndo={undo}
                onRedo={redo}
                onFormat={onFormat}
                completionSource={completionSource}
                flashRange={flashRange}
                jumpToLine={jumpToLine}
                errorLine={errorLine}
            />
        </CodeScroll>
    );
};
