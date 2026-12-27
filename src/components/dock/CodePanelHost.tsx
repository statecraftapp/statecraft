import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from '@radix-ui/react-icons';
import { ExternalLink, FolderOpen, Sparkles, WrapText } from 'lucide-react';
import { useProject } from '../../store/ProjectContext';
import { findFrameSource } from '../../utils/frameSource';
import { stripPids } from '../../utils/strippedCode';
import { formatStateCode } from '../../utils/formatStateCode';
import {
  canManageLocalMachine,
  openInEditor,
  revealInFinder,
  type LocalEditorApp,
} from '../../lib/localMachine';
import { MenuItem, MenuLabel, MenuSeparator, Popover } from '../../ui';
import { IconButton } from '../../ui/Button/Button';
import { ClickAwayLayer } from '../../ui/Canvas/Canvas';
import { FloatingWindow } from './FloatingWindow';
import type { WindowRect } from './DockContext';
import { CodePanel } from '../CodePanel';
import { useLocalStateFile } from './useLocalStateFile';

const WORD_WRAP_KEY = 'statecraft:codePanelWordWrap';

function readInitialWordWrap(): boolean {
  try {
    return localStorage.getItem(WORD_WRAP_KEY) === 'true';
  } catch {
    return false;
  }
}

function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);
}

// Owns the Code floating window so always-visible titlebar actions (Wrap,
// Format, Copy, Open in IDE) live alongside CodePanel state without leaking into DockWindows.
export const CodePanelHost: React.FC<{ defaultRect: WindowRect }> = ({ defaultRect }) => {
  const { projects, activeProjectId, activeStateId, isReadOnly, updateStateCode } = useProject();
  const project = projects.find((p) => p.id === activeProjectId);
  const activeState = findFrameSource(project, activeStateId);
  const editorFramework = project?.framework ?? 'react';

  const [wordWrap, setWordWrap] = useState<boolean>(readInitialWordWrap);
  const [copied, setCopied] = useState(false);
  const [formatting, setFormatting] = useState(false);
  const [ideMenuOpen, setIdeMenuOpen] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const copiedPathTimerRef = useRef<number | null>(null);

  const localMachine = canManageLocalMachine();
  const { filePath, editors, preferredEditor, preferredLabel, setPreferredEditor } =
    useLocalStateFile(project?.id, activeState?.id);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
      if (copiedPathTimerRef.current) window.clearTimeout(copiedPathTimerRef.current);
    };
  }, []);

  const toggleWordWrap = () => {
    setWordWrap((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(WORD_WRAP_KEY, String(next));
      } catch {
        // Ignore storage errors (private browsing / sandbox).
      }
      return next;
    });
  };

  const latestStateRef = useRef<{ id: string | undefined; code: string }>({
    id: activeState?.id,
    code: activeState?.code ?? '',
  });
  useEffect(() => {
    latestStateRef.current = { id: activeState?.id, code: activeState?.code ?? '' };
  }, [activeState?.id, activeState?.code]);

  const handleFormat = useCallback(async () => {
    if (isReadOnly || !activeState || formatting) return;
    const targetId = activeState.id;
    const fullCode = activeState.code ?? '';
    if (!fullCode.trim()) return;
    setFormatting(true);
    try {
      const formatted = await formatStateCode(fullCode, editorFramework);
      if (
        formatted &&
        formatted !== fullCode &&
        latestStateRef.current.id === targetId &&
        latestStateRef.current.code === fullCode
      ) {
        updateStateCode(targetId, formatted);
      }
    } finally {
      setFormatting(false);
    }
  }, [isReadOnly, activeState, formatting, editorFramework, updateStateCode]);

  const handleCopy = () => {
    if (!activeState) return;
    const clean = stripPids(activeState.code ?? '');
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(clean).then(() => {
      setCopied(true);
      if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  const handleOpenInEditor = (editor: LocalEditorApp) => {
    if (!filePath) return;
    setPreferredEditor(editor);
    setIdeMenuOpen(false);
    void openInEditor(filePath, editor);
  };

  const handleRevealFile = () => {
    if (!filePath) return;
    setIdeMenuOpen(false);
    void revealInFinder(filePath);
  };

  const handleCopyPath = () => {
    if (!filePath || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(filePath).then(() => {
      setCopiedPath(true);
      if (copiedPathTimerRef.current) window.clearTimeout(copiedPathTimerRef.current);
      copiedPathTimerRef.current = window.setTimeout(() => setCopiedPath(false), 1500);
      setIdeMenuOpen(false);
    }).catch(() => {});
  };

  const title = activeState?.name ? `Code — ${activeState.name}` : 'Code';
  const revealLabel = isMacPlatform() ? 'Reveal in Finder' : 'Show in file manager';
  const otherEditors = editors.filter((e) => e.id !== preferredEditor);

  const actions = (
    <>
      {localMachine && filePath ? (
        <>
          {ideMenuOpen && <ClickAwayLayer onDismiss={() => setIdeMenuOpen(false)} />}
          <Popover
            open={ideMenuOpen}
            onOpenChange={setIdeMenuOpen}
            material="glass"
            align="end"
            side="bottom"
            label="Open local file"
            trigger={
              <IconButton
                size="sm"
                label="Open local file"
                title={`Open in ${preferredLabel}`}
                active={ideMenuOpen}
              >
                <ExternalLink size={13} />
              </IconButton>
            }
          >
            <MenuItem
              icon={<ExternalLink size={13} />}
              onClick={() => handleOpenInEditor(preferredEditor)}
            >
              Open in {preferredLabel}
            </MenuItem>
            <MenuItem icon={<FolderOpen size={13} />} onClick={handleRevealFile}>
              {revealLabel}
            </MenuItem>
            <MenuItem
              icon={copiedPath ? <CheckIcon /> : <CopyIcon />}
              onClick={handleCopyPath}
            >
              {copiedPath ? 'Copied file path' : 'Copy file path'}
            </MenuItem>
            {otherEditors.length > 0 ? (
              <>
                <MenuSeparator />
                <MenuLabel>Switch IDE</MenuLabel>
                {otherEditors.map((ed) => (
                  <MenuItem key={ed.id} onClick={() => handleOpenInEditor(ed.id)}>
                    {ed.label}
                  </MenuItem>
                ))}
              </>
            ) : null}
          </Popover>
        </>
      ) : null}
      <IconButton
        size="sm"
        label={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
        title={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
        active={wordWrap}
        onClick={toggleWordWrap}
      >
        <WrapText size={14} />
      </IconButton>
      {!isReadOnly && (
        <IconButton
          size="sm"
          label="Format code"
          title="Format code (Shift+Alt+F)"
          disabled={!activeState || formatting}
          onClick={() => void handleFormat()}
        >
          <Sparkles size={13} />
        </IconButton>
      )}
      <IconButton
        size="sm"
        label={copied ? 'Copied code' : 'Copy code'}
        title={copied ? 'Copied' : 'Copy code'}
        disabled={!activeState}
        onClick={handleCopy}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </IconButton>
    </>
  );

  return (
    <FloatingWindow
      panelId="code"
      title={title}
      actions={actions}
      defaultRect={defaultRect}
      minSize={{ w: 360, h: 200 }}
    >
      <CodePanel wordWrap={wordWrap} onFormat={() => void handleFormat()} />
    </FloatingWindow>
  );
};
