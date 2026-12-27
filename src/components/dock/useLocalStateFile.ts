import { useCallback, useEffect, useState } from 'react';
import {
  canManageLocalMachine,
  detectInstalledEditors,
  resolveSyncedStateFile,
  type DetectedEditor,
  type LocalEditorApp,
} from '../../lib/localMachine';

const PREFERRED_EDITOR_KEY = 'statecraft:preferredLocalEditor';
const VALID_EDITORS = new Set<LocalEditorApp>([
  'cursor',
  'vscode',
  'zed',
  'windsurf',
  'default',
]);

function readPreferredEditor(): LocalEditorApp | null {
  try {
    const raw = localStorage.getItem(PREFERRED_EDITOR_KEY);
    if (raw && VALID_EDITORS.has(raw as LocalEditorApp)) {
      return raw as LocalEditorApp;
    }
  } catch {
    // Ignore storage access errors.
  }
  return null;
}

export function useLocalStateFile(
  projectId: string | undefined,
  stateId: string | undefined,
): {
  filePath: string | null;
  editors: DetectedEditor[];
  preferredEditor: LocalEditorApp;
  preferredLabel: string;
  setPreferredEditor: (editor: LocalEditorApp) => void;
} {
  const localMachine = canManageLocalMachine();
  const [filePath, setFilePath] = useState<string | null>(null);
  const [editors, setEditors] = useState<DetectedEditor[]>([]);
  const [storedEditor, setStoredEditor] = useState<LocalEditorApp | null>(readPreferredEditor);

  useEffect(() => {
    if (!localMachine) return;
    let cancelled = false;
    void detectInstalledEditors()
      .then((list) => {
        if (!cancelled) setEditors(list);
      })
      .catch(() => {
        if (!cancelled) setEditors([]);
      });
    return () => {
      cancelled = true;
    };
  }, [localMachine]);

  useEffect(() => {
    if (
      !localMachine ||
      !projectId ||
      projectId.startsWith('p-pending-') ||
      !stateId
    ) {
      setFilePath(null);
      return;
    }
    let cancelled = false;
    void resolveSyncedStateFile(projectId, stateId)
      .then((resolved) => {
        if (!cancelled) setFilePath(resolved);
      })
      .catch(() => {
        if (!cancelled) setFilePath(null);
      });
    return () => {
      cancelled = true;
    };
  }, [localMachine, projectId, stateId]);

  const setPreferredEditor = useCallback((editor: LocalEditorApp) => {
    setStoredEditor(editor);
    try {
      localStorage.setItem(PREFERRED_EDITOR_KEY, editor);
    } catch {
      // Ignore storage access errors.
    }
  }, []);

  const matchedStored =
    storedEditor && (storedEditor === 'default' || editors.some((e) => e.id === storedEditor))
      ? storedEditor
      : null;
  const preferredEditor: LocalEditorApp = matchedStored ?? editors[0]?.id ?? 'default';
  const preferredLabel =
    editors.find((e) => e.id === preferredEditor)?.label ?? 'Default editor';

  return {
    filePath,
    editors,
    preferredEditor,
    preferredLabel,
    setPreferredEditor,
  };
}
