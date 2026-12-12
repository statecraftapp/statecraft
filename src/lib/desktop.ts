// Desktop (Tauri) host detection (issue #221, "One Statecraft").
//
// The Statecraft editor is the same web bundle whether it loads in a browser
// or inside the macOS desktop shell. When it runs inside the Tauri webview,
// Tauri injects `window.__TAURI_INTERNALS__` on every page, including remote
// content like the hosted editor at its real origin. We detect the desktop
// host off that global. All native IPC goes through the typed bridge in
// `desktopBridge.ts` (which dynamic-imports `@tauri-apps/api`), so web callers
// stay tree-shaken out behind `isDesktop()`.

function internals(): object | null {
  const w = window as unknown as { __TAURI_INTERNALS__?: object }
  return w.__TAURI_INTERNALS__ ?? null
}

/** True when the editor is running inside the Tauri desktop shell. Cheap and
 * synchronous: the internals global is present before page scripts run. */
export function isDesktop(): boolean {
  return internals() !== null
}

/** A link that opens the desktop app on `path`, an editor path such as
 * `/w/<id>/design-system-import/<id>`. The tray's deep-link handler
 * (`open_editor_path`) shows its main window on that page. The dev tray
 * registers `statecraft-dev://` and loads the local editor, so a page served
 * from localhost links to that one. */
export function desktopAppLink(path: string): string {
  const scheme = window.location.hostname.endsWith('localhost') ? 'statecraft-dev' : 'statecraft'
  return `${scheme}://open?path=${encodeURIComponent(path)}`
}

/** A link that opens the desktop app's coding-agent importer for a team-server
 * workspace (`statecraft://import-components?server=…&workspace=…`). `task`
 * picks a journey import over a design-system import; `repoUrl` and `branch`
 * fetch a repository instead of asking for a folder. */
export function desktopImportComponentsLink(
  serverOrigin: string,
  workspaceRef: string,
  opts: { task?: 'journey'; repoUrl?: string; branch?: string; designSystemId?: string } = {},
): string {
  const scheme = window.location.hostname.endsWith('localhost') ? 'statecraft-dev' : 'statecraft'
  const params = new URLSearchParams({ server: serverOrigin, workspace: workspaceRef })
  if (opts.task) params.set('task', opts.task)
  if (opts.repoUrl) params.set('repo', opts.repoUrl)
  if (opts.repoUrl && opts.branch) params.set('branch', opts.branch)
  if (opts.task === 'journey' && opts.designSystemId) params.set('designSystem', opts.designSystemId)
  return `${scheme}://import-components?${params.toString()}`
}
