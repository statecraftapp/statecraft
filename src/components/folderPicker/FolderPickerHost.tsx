import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from 'react';
import {
  checkLocalFolder,
  checkLocalManifestFile,
  checkLocalSyncFolder,
  getPendingBrowserApply,
  listLocalFolders,
  pickNativeLocalPath,
  respondBrowserApply,
  subscribeBrowserApply,
  type FolderPickMode,
  type LocalFolderEntry,
  type LocalFolderListing,
  type PendingBrowserApply,
} from '../../lib/folderImport';
import {
  finishFolderPick,
  getFolderPickMode,
  subscribeFolderPick,
} from '../../lib/folderPickRequest';
import {
  Button,
  Card,
  Checkbox,
  Icon,
  Input,
  ListRow,
  Modal,
  Row,
  Stack,
  Tag,
  Text,
} from '../../ui';

function pathBasename(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  if (!trimmed) return '/';
  const parts = trimmed.split('/');
  return parts[parts.length - 1] || '/';
}

function buildBreadcrumbs(
  currentPath: string,
  homePath: string,
): { label: string; path: string }[] {
  if (!currentPath) return [];
  if (currentPath === homePath || currentPath.startsWith(`${homePath}/`)) {
    const rest = currentPath.slice(homePath.length).split('/').filter(Boolean);
    const crumbs: { label: string; path: string }[] = [{ label: '~', path: homePath }];
    let acc = homePath;
    for (const seg of rest) {
      acc = `${acc}/${seg}`;
      crumbs.push({ label: seg, path: acc });
    }
    return crumbs;
  }
  const segs = currentPath.split('/').filter(Boolean);
  const crumbs: { label: string; path: string }[] = [{ label: '/', path: '/' }];
  let acc = '';
  for (const seg of segs) {
    acc = `${acc}/${seg}`;
    crumbs.push({ label: seg, path: acc });
  }
  return crumbs;
}

/**
 * Browser-mode local filesystem dialogs on one machine:
 *
 * 1. `FolderPickerDialog` (`pickImportFolder()`, `pickSyncFolder()`,
 *    `pickManifestFile()`), backed by `/local/folders` + optional macOS Finder.
 * 2. `ApplyConfirmDialog` (`startComponentApply()`), mirroring the desktop
 *    app's non-suppressible file-write approval dialog before writing into the
 *    user's working tree.
 *
 * Mounted once in `AuthGate` so both survive route navigation inside the editor.
 */
export function FolderPickerHost() {
  const pickMode = useSyncExternalStore(subscribeFolderPick, getFolderPickMode);
  const pendingApply = useSyncExternalStore(subscribeBrowserApply, getPendingBrowserApply);
  return (
    <>
      {pickMode ? <FolderPickerDialog mode={pickMode} /> : null}
      {pendingApply ? <ApplyConfirmDialog pending={pendingApply} /> : null}
    </>
  );
}

function ApplyConfirmDialog({ pending }: { pending: PendingBrowserApply }) {
  const [submitting, setSubmitting] = useState(false);
  const newFiles = useMemo(() => new Set(pending.newFiles ?? []), [pending.newFiles]);

  const respond = async (approved: boolean) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await respondBrowserApply(pending.runId, approved);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title="Apply changes to working tree?"
      headerAccessory={
        <Tag tone="accent">
          {pending.files.length} {pending.files.length === 1 ? 'file' : 'files'}
        </Tag>
      }
      onClose={() => void respond(false)}
      width={560}
      footer={
        <>
          <Button onClick={() => void respond(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void respond(true)} disabled={submitting}>
            {submitting ? 'Applying…' : `Apply ${pending.files.length} ${pending.files.length === 1 ? 'file' : 'files'}`}
          </Button>
        </>
      }
    >
      <Stack gap={3.5}>
        <Text as="p" size="sm" lineHeight="normal">
          Statecraft is ready to write {pending.files.length}{' '}
          {pending.files.length === 1 ? 'file' : 'files'} into{' '}
          <Text as="strong" weight="semibold">
            {pending.label}
          </Text>
          :
        </Text>

        <Card tone="raised" maxHeight={280}>
          {pending.files.map((file) => (
            <ListRow key={file} paddingX={3.5}>
              <Icon name="fileCode" size={14} tone="secondary" />
              <Text as="code" mono size="xs" truncate>
                {file}
              </Text>
              {newFiles.has(file) ? <Tag tone="accent">New</Tag> : null}
            </ListRow>
          ))}
        </Card>

        <Text as="p" size="xs" tone="secondary" lineHeight="normal">
          Existing files are backed up before writing, and nothing is committed automatically —
          inspect changes afterwards with <code>git diff</code>.
        </Text>
      </Stack>
    </Modal>
  );
}

function FolderPickerDialog({ mode }: { mode: FolderPickMode }) {
  const includeManifestFiles = mode === 'manifest-file';
  const [listing, setListing] = useState<LocalFolderListing | null>(null);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [editingPath, setEditingPath] = useState(false);
  const [typed, setTyped] = useState('');
  const [filter, setFilter] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [nativeBusy, setNativeBusy] = useState(false);

  const load = useCallback(
    async (nextPath: string, hidden: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const next = await listLocalFolders(nextPath, hidden, includeManifestFiles);
        setListing(next);
        setTyped(next.path);
        setFilter('');
        // In manifest-file mode, pre-select statecraft.yaml if present in the folder.
        const defaultManifest = includeManifestFiles
          ? next.entries.find((e) => e.kind === 'file' && e.isStatecraftYaml)?.name ?? null
          : null;
        setSelectedName(defaultManifest);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [includeManifestFiles],
  );

  useEffect(() => {
    void load('', false);
  }, [load]);

  const current = listing?.path ?? '';
  const join = useCallback(
    (name: string) => (current.endsWith('/') ? `${current}${name}` : `${current}/${name}`),
    [current],
  );

  const selectedEntry = useMemo(
    () => listing?.entries.find((e) => e.name === selectedName) ?? null,
    [listing, selectedName],
  );

  const targetPath = useMemo(() => {
    if (!listing) return '';
    if (selectedEntry) return join(selectedEntry.name);
    return listing.path;
  }, [listing, selectedEntry, join]);

  const targetCanChoose = useMemo(() => {
    if (!listing) return false;
    if (mode !== 'manifest-file') return true;
    if (selectedEntry) {
      return selectedEntry.kind === 'file' || Boolean(selectedEntry.hasManifest);
    }
    return Boolean(listing.currentHints?.hasManifest);
  }, [listing, mode, selectedEntry]);

  const targetLabel = useMemo(() => {
    if (!listing) return 'Choose';
    if (mode === 'manifest-file') {
      if (selectedEntry?.kind === 'file') return `Choose "${selectedEntry.name}"`;
      if (selectedEntry?.hasManifest) return `Choose "${selectedEntry.name}/statecraft.yaml"`;
      if (listing.currentHints?.hasManifest) {
        return `Choose "${pathBasename(listing.path)}/statecraft.yaml"`;
      }
      return 'Select a statecraft.yaml';
    }
    const chosenName = selectedEntry ? selectedEntry.name : pathBasename(listing.path);
    return `Choose "${chosenName}"`;
  }, [listing, mode, selectedEntry]);

  const filteredEntries = useMemo(() => {
    if (!listing) return [];
    const q = filter.trim().toLowerCase();
    if (!q) return listing.entries;
    return listing.entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [listing, filter]);

  const breadcrumbs = useMemo(
    () => (listing ? buildBreadcrumbs(listing.path, listing.home) : []),
    [listing],
  );

  const goTyped = (e: FormEvent) => {
    e.preventDefault();
    setEditingPath(false);
    void load(typed, showHidden);
  };

  const validateAndFinish = async (candidatePath: string) => {
    setChoosing(true);
    setError(null);
    try {
      const canonical =
        mode === 'manifest-file'
          ? await checkLocalManifestFile(candidatePath)
          : mode === 'sync-folder'
            ? await checkLocalSyncFolder(candidatePath)
            : await checkLocalFolder(candidatePath);
      finishFolderPick(canonical);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setChoosing(false);
    }
  };

  const choose = async () => {
    if (!targetPath || !targetCanChoose) return;
    await validateAndFinish(targetPath);
  };

  const openNativeFinder = async () => {
    if (nativeBusy) return;
    setNativeBusy(true);
    setError(null);
    try {
      const res = await pickNativeLocalPath(mode);
      if (!res.cancelled && res.path) {
        finishFolderPick(res.path);
        return;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setNativeBusy(false);
    }
  };

  const handleRowClick = (entry: LocalFolderEntry) => {
    setSelectedName((prev) => (prev === entry.name ? null : entry.name));
  };

  const handleRowDoubleClick = (entry: LocalFolderEntry) => {
    if (entry.kind === 'file') {
      void validateAndFinish(join(entry.name));
    } else {
      void load(join(entry.name), showHidden);
    }
  };

  const title =
    mode === 'manifest-file'
      ? 'Choose a statecraft.yaml'
      : mode === 'sync-folder'
        ? 'Choose sync folder'
        : 'Choose a project folder';

  const description =
    mode === 'manifest-file'
      ? 'Select a statecraft.yaml file (or a folder containing one), or double-click a folder to open it.'
      : mode === 'sync-folder'
        ? 'Select the folder where projects mirror to disk, or double-click a folder to open it.'
        : 'Click a folder once to select it, or double-click (or press Open) to look inside.';

  return (
    <Modal
      title={title}
      description={description}
      headerAccessory={
        listing?.platform === 'darwin' ? (
          <Button
            size="sm"
            onClick={() => void openNativeFinder()}
            disabled={nativeBusy || choosing}
          >
            {nativeBusy ? 'Opening Finder…' : 'Finder…'}
          </Button>
        ) : undefined
      }
      onClose={() => finishFolderPick(null)}
      width={620}
      align="top"
      footer={
        <>
          <Stack grow minWidth={0}>
            <Text size="xs" tone="secondary" mono truncate>
              {targetPath}
            </Text>
          </Stack>
          <Row gap={2} noShrink>
            <Button onClick={() => finishFolderPick(null)} disabled={choosing}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => void choose()}
              disabled={!listing || loading || choosing || !targetCanChoose}
            >
              {choosing ? 'Checking…' : targetLabel}
            </Button>
          </Row>
        </>
      }
    >
      <Stack gap={3.5}>
        {/* Quick-jump locations + raw path toggle */}
        <Row gap={1.5} wrap justify="between">
          <Row gap={1.5} wrap>
            {listing?.parent ? (
              <Button
                size="sm"
                onClick={() => void load(listing.parent as string, showHidden)}
                disabled={loading}
              >
                <Icon name="arrowUp" size={13} />
                Up
              </Button>
            ) : null}
            {(listing?.roots ?? []).map((root) => (
              <Button
                key={root.path}
                size="sm"
                variant={listing?.path === root.path && !selectedName ? 'primary' : 'secondary'}
                onClick={() => void load(root.path, showHidden)}
                disabled={loading}
              >
                {root.label}
              </Button>
            ))}
          </Row>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setTyped(listing?.path ?? '');
              setEditingPath((v) => !v);
            }}
          >
            {editingPath ? 'Breadcrumbs' : 'Type path…'}
          </Button>
        </Row>

        {/* Path bar: clickable breadcrumbs by default, raw path input on demand */}
        {editingPath ? (
          <form onSubmit={goTyped}>
            <Row gap={2}>
              <Stack grow>
                <Input
                  aria-label="Folder path"
                  mono
                  onPanel
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  placeholder="~/code/my-app"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoFocus
                />
              </Stack>
              <Button type="submit" variant="primary" disabled={loading}>
                Go
              </Button>
            </Row>
          </form>
        ) : (
          <Card tone="quiet" paddingX={3} paddingY={2}>
            <Row gap={1} wrap align="center" justify="between">
              <Row gap={1} wrap align="center">
                {breadcrumbs.map((crumb, idx) => {
                  const isCurrent = idx === breadcrumbs.length - 1;
                  return (
                    <Row key={crumb.path} gap={1} align="center">
                      {idx > 0 ? (
                        <Text size="xs" tone="tertiary">
                          /
                        </Text>
                      ) : null}
                      <Button
                        size="sm"
                        variant={isCurrent && !selectedName ? 'secondary' : 'ghost'}
                        onClick={() => {
                          if (isCurrent) setSelectedName(null);
                          else void load(crumb.path, showHidden);
                        }}
                        disabled={loading}
                      >
                        {crumb.label}
                      </Button>
                    </Row>
                  );
                })}
              </Row>
              {listing?.currentHints ? (
                <Row gap={1.5}>
                  {listing.currentHints.hasManifest ? (
                    <Tag tone="accent">statecraft.yaml</Tag>
                  ) : null}
                  {listing.currentHints.hasPackageJson ? <Tag>package.json</Tag> : null}
                  {listing.currentHints.hasGit ? <Tag>git</Tag> : null}
                </Row>
              ) : null}
            </Row>
          </Card>
        )}

        {/* Filter input + hidden folders toggle */}
        <Row gap={3} align="center">
          <Stack grow>
            <Input
              aria-label="Filter folders"
              onPanel
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={
                includeManifestFiles
                  ? 'Filter folders or YAML files…'
                  : 'Filter folders in this location…'
              }
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
          </Stack>
          <Checkbox
            label={
              listing && listing.hiddenCount > 0 && !showHidden
                ? `Hidden (${listing.hiddenCount})`
                : 'Hidden'
            }
            checked={showHidden}
            onChange={(e) => {
              const nextHidden = e.target.checked;
              setShowHidden(nextHidden);
              if (listing) void load(listing.path, nextHidden);
            }}
          />
        </Row>

        {error ? (
          <Text as="p" size="sm" tone="error">
            {error}
          </Text>
        ) : null}

        {/* Directory & manifest list */}
        {listing === null ? (
          <Card tone="quiet" padding={4}>
            <Text as="p" size="sm" tone="secondary">
              {loading ? 'Loading folders…' : ''}
            </Text>
          </Card>
        ) : filteredEntries.length === 0 ? (
          <Card tone="quiet" padding={4}>
            <Text as="p" size="sm" tone="secondary">
              {filter.trim()
                ? `No entries matching “${filter.trim()}”.`
                : 'No subfolders in this folder. Click Choose below to select this folder.'}
            </Text>
          </Card>
        ) : (
          <Card tone="raised" maxHeight={340}>
            {filteredEntries.map((entry) => {
              const isSelected = selectedName === entry.name;
              const isFile = entry.kind === 'file';
              const highlight = Boolean(entry.hasManifest || entry.isStatecraftYaml);
              return (
                <ListRow
                  key={`${entry.kind ?? 'dir'}:${entry.name}`}
                  paddingX={3.5}
                  selected={isSelected}
                  onClick={() => handleRowClick(entry)}
                  onDoubleClick={() => handleRowDoubleClick(entry)}
                  role="option"
                  aria-selected={isSelected}
                >
                  <Icon
                    name={isFile ? 'fileCode' : 'folder'}
                    size={16}
                    tone={highlight ? 'accent' : 'secondary'}
                  />
                  <Stack grow minWidth={0}>
                    <Text
                      size="sm"
                      weight={isSelected || highlight ? 'medium' : 'regular'}
                      truncate
                    >
                      {entry.name}
                    </Text>
                  </Stack>
                  <Row gap={1.5} noShrink align="center">
                    {entry.hasManifest || entry.isStatecraftYaml ? (
                      <Tag tone="accent">statecraft.yaml</Tag>
                    ) : null}
                    {entry.hasPackageJson ? <Tag>package.json</Tag> : null}
                    {entry.hasGit ? <Tag>git</Tag> : null}
                    {!isFile ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={loading}
                        onClick={(e) => {
                          e.stopPropagation();
                          void load(join(entry.name), showHidden);
                        }}
                      >
                        Open
                        <Icon name="chevronRight" size={13} />
                      </Button>
                    ) : null}
                  </Row>
                </ListRow>
              );
            })}
          </Card>
        )}

        {listing?.truncated ? (
          <Text as="p" size="xs" tone="secondary">
            Showing the first 2,000 folders. Use Type path… above to jump to an unlisted folder.
          </Text>
        ) : null}
      </Stack>
    </Modal>
  );
}
