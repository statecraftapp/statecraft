import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import {
  Button,
  Card,
  CopyField,
  Field,
  FirstUseStep,
  GroupedList,
  GroupedRow,
  Icon,
  IconTile,
  Input,
  KeyValueGrid,
  Notice,
  OptionCard,
  Page,
  PageHeader,
  Row,
  SettingsSection,
  ShellLogo,
  Spinner,
  Stack,
  StatusDot,
  Tag,
  Text,
  TopBar,
} from '../../../src/ui'
import { localAgentImportCopy } from '../../../src/components/firstUse/localAgentImportCopy'
import { LocalAgentImportRunBody } from '../../../src/components/firstUse/LocalAgentImportRunBody'
import { ClaudeMark, CursorMark } from '../../../src/components/icons/AgentMarks'
import type { LocalAgentRunSnapshot } from '../../../src/lib/desktopTypes'
import { SplashOffline } from './SplashOffline'

// The main window's local bundle. Decides where Statecraft runs:
//
// - On this Mac: starts the local stack and hands the window to its editor
//   (`SplashOffline`).
// - On a team server: stays on this Chalk companion view. The team server's
//   editor opens in the default browser (its origin is chosen at run time, and
//   native commands are only granted to compiled-in origins), while this
//   window manages sign-in, folder sync, and the `statecraft` CLI symlink.
// - On first launch, with nothing chosen, prompts for the deployment mode.
//
// The menu bar can navigate back here on a screen named by the URL hash
// (`#join`, `#this-mac`, `#choose`).

type Mode = 'unchosen' | 'thisMac' | 'teamServer'

type ModeInfo = {
  mode: Mode
  server: string | null
  serverHost: string | null
  signedIn: boolean
  authExpired: boolean
  waitingForAuth?: boolean
  folder: string | null
  projects: number
  workspaces: number
  projectsLoaded: boolean
}

type DaemonSnapshot = {
  signed_in: boolean
  email_hint: string | null
  folder: string | null
  projects_loaded: boolean
  startup?:
    | { phase: 'starting' }
    | { phase: 'watching'; done: number; total: number }
    | { phase: 'ready' }
  projects_error: string | null
}

type CliInstallStatus = {
  targetPath: string
  sourcePath: string | null
  installed: boolean
  otherTarget: string | null
}

type McpClientStatus = {
  id: string
  label: string
  configPath: string
  detected: boolean
  installed: boolean
  configuredCommand: string | null
  canRunInApp?: boolean
  canOpenApp?: boolean
}

type McpSetupStatus = {
  command: string
  clients: McpClientStatus[]
}

type PendingImportRequest = {
  server: string | null
  workspaceRef: string | null
}

function normalizeOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null
  return raw.trim().replace(/\/+$/, '').toLowerCase() || null
}

function compactHomePath(raw: string): string {
  const macMatch = /^\/Users\/[^/]+(\/.*)$/.exec(raw)
  if (macMatch) return `~${macMatch[1]}`
  return raw
}

function mcpClientTile(id: string) {
  if (id === 'claude-code' || id === 'claude-desktop') {
    return (
      <IconTile size={36} tone="well">
        <ClaudeMark size={18} />
      </IconTile>
    )
  }
  if (id === 'cursor') {
    return (
      <IconTile size={36} tone="well">
        <CursorMark size={17} />
      </IconTile>
    )
  }
  return (
    <IconTile size={36} tone="well">
      <Icon name="terminal" size={16} />
    </IconTile>
  )
}

type Screen = 'loading' | 'choose' | 'join' | 'thisMac' | 'team' | 'import' | 'confirmThisMac'

function screenFor(info: ModeInfo, hash: string): Screen {
  if (hash === '#join') return 'join'
  if (hash === '#import') return info.mode === 'teamServer' ? 'import' : 'join'
  if (hash === '#this-mac') return info.mode === 'teamServer' ? 'confirmThisMac' : 'thisMac'
  if (hash === '#choose') return 'choose'
  if (info.mode === 'teamServer') return 'team'
  if (info.mode === 'thisMac') return 'thisMac'
  return 'choose'
}

function DesktopChrome({
  end,
  children,
}: {
  end?: ReactNode
  children: ReactNode
}) {
  return (
    <Stack minHeight="100%">
      <TopBar end={end}>
        <Row gap={2}>
          <ShellLogo />
          <Text size="sm" weight="semibold">
            Statecraft
          </Text>
        </Row>
      </TopBar>
      <Stack grow>{children}</Stack>
    </Stack>
  )
}

function ControlRow({ children }: { children: ReactNode }) {
  return (
    <Card tone="quiet" paddingX={4} paddingY={3}>
      <Row gap={3} wrap>
        {children}
      </Row>
    </Card>
  )
}

export function App() {
  const [info, setInfo] = useState<ModeInfo | null>(null)
  const [screen, setScreen] = useState<Screen>('loading')
  const [joinPrefill, setJoinPrefill] = useState<string>('')
  const [importWorkspaceRef, setImportWorkspaceRef] = useState<string | null>(null)
  const openImportAfterSignInRef = useRef(false)

  const refresh = useCallback(async () => {
    const next = await invoke<ModeInfo>('get_mode')
    setInfo(next)
    return next
  }, [])

  const applyPendingImport = useCallback(
    async (currentInfo?: ModeInfo) => {
      const pending = await invoke<PendingImportRequest | null>('take_pending_import_request').catch(
        () => null,
      )
      if (!pending) return false
      const next = currentInfo ?? (await refresh())
      if (pending.workspaceRef) {
        setImportWorkspaceRef(pending.workspaceRef)
      }
      const reqOrigin = normalizeOrigin(pending.server)
      const curOrigin = normalizeOrigin(next.server)
      if (next.mode !== 'teamServer' || (reqOrigin && reqOrigin !== curOrigin)) {
        if (pending.server) setJoinPrefill(pending.server)
        openImportAfterSignInRef.current = true
        if (window.location.hash) history.replaceState(null, '', window.location.pathname)
        setScreen('join')
        return true
      }
      if (!next.signedIn || next.authExpired) {
        openImportAfterSignInRef.current = true
        if (window.location.hash) history.replaceState(null, '', window.location.pathname)
        setScreen('team')
        return true
      }
      openImportAfterSignInRef.current = false
      if (window.location.hash) history.replaceState(null, '', window.location.pathname)
      setScreen('import')
      return true
    },
    [refresh],
  )

  const route = useCallback(async () => {
    const next = await refresh()
    const handled = await applyPendingImport(next)
    if (!handled) {
      setScreen(screenFor(next, window.location.hash))
    }
  }, [applyPendingImport, refresh])

  useEffect(() => {
    void route()
    const onHash = () => {
      void route()
    }
    window.addEventListener('hashchange', onHash)
    const unlistenImport = listen('import-components-requested', () => {
      void applyPendingImport()
    })
    const unlistenAuth = listen('auth-changed', () => {
      void refresh().then((next) => {
        if (next.mode === 'teamServer' && next.signedIn && !next.authExpired) {
          if (openImportAfterSignInRef.current) {
            openImportAfterSignInRef.current = false
            setScreen('import')
          }
        }
      })
    })
    return () => {
      window.removeEventListener('hashchange', onHash)
      void unlistenImport.then((f) => f())
      void unlistenAuth.then((f) => f())
    }
  }, [applyPendingImport, refresh, route])

  const go = (next: Screen) => {
    // Clear the hash so a subsequent menu click targeting the same screen still fires.
    if (window.location.hash) history.replaceState(null, '', window.location.pathname)
    setScreen(next)
  }

  if (screen === 'loading' || !info) {
    return (
      <Stack align="center" justify="center" minHeight="100%">
        <Spinner size={16} label="Loading Statecraft" />
      </Stack>
    )
  }

  switch (screen) {
    case 'choose':
      return (
        <Choose
          onThisMac={async () => {
            await invoke('use_this_mac')
            go('thisMac')
          }}
          onTeam={() => {
            setJoinPrefill('')
            go('join')
          }}
        />
      )
    case 'join':
      return (
        <Join
          initialAddress={joinPrefill}
          leavingThisMac={info.mode === 'thisMac'}
          onJoined={async () => {
            await refresh()
            setJoinPrefill('')
            go('team')
          }}
          onBack={async () => {
            setJoinPrefill('')
            openImportAfterSignInRef.current = false
            const next = await refresh()
            go(
              next.mode === 'unchosen'
                ? 'choose'
                : next.mode === 'teamServer'
                  ? 'team'
                  : 'thisMac',
            )
          }}
        />
      )
    case 'thisMac':
      return <SplashOffline onChangeMode={() => go('join')} />
    case 'confirmThisMac':
      return (
        <ConfirmThisMac
          info={info}
          onConfirm={async () => {
            await invoke('use_this_mac')
            go('thisMac')
          }}
          onCancel={() => go('team')}
        />
      )
    case 'import':
      return (
        <TeamAgentImport
          info={info}
          workspaceRef={importWorkspaceRef}
          onBack={() => go('team')}
        />
      )
    case 'team':
      return (
        <Team
          info={info}
          refresh={refresh}
          onImportComponents={() => go('import')}
          onUseThisMac={() => go('confirmThisMac')}
          onJoinOther={() => {
            setJoinPrefill('')
            go('join')
          }}
        />
      )
  }
}

function Choose({
  onThisMac,
  onTeam,
}: {
  onThisMac: () => Promise<void>
  onTeam: () => void
}) {
  const [choice, setChoice] = useState<'thisMac' | 'team'>('thisMac')
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (choice === 'thisMac') {
      setBusy(true)
      try {
        await onThisMac()
      } finally {
        setBusy(false)
      }
    } else {
      onTeam()
    }
  }

  return (
    <DesktopChrome>
      <FirstUseStep
        heading="Choose where Statecraft runs"
        lede="Run everything locally on this Mac, or connect to a Statecraft server hosted by a team."
      >
        <Stack as="form" onSubmit={submit} gap={5}>
          <Stack gap={3} role="radiogroup" aria-label="Deployment mode">
            <OptionCard
              selected={choice === 'thisMac'}
              onSelect={() => setChoice('thisMac')}
              indicator="radio"
            >
              <Stack gap={1}>
                <Text as="div" size="base" weight="medium">
                  Use Statecraft on this Mac
                </Text>
                <Text as="div" size="sm" tone="secondary" lineHeight="normal">
                  Database, agent worker, and synced project files stay on this Mac. Works
                  offline with no account setup.
                </Text>
              </Stack>
            </OptionCard>
            <OptionCard
              selected={choice === 'team'}
              onSelect={() => setChoice('team')}
              indicator="radio"
            >
              <Stack gap={1}>
                <Text as="div" size="base" weight="medium">
                  Join a team server
                </Text>
                <Text as="div" size="sm" tone="secondary" lineHeight="normal">
                  Connect to a shared Statecraft server using its editor URL, while syncing
                  workspace files to a local folder.
                </Text>
              </Stack>
            </OptionCard>
          </Stack>
          <Row>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? 'Starting…' : 'Continue'}
            </Button>
          </Row>
        </Stack>
      </FirstUseStep>
    </DesktopChrome>
  )
}

function Join({
  initialAddress = '',
  leavingThisMac,
  onJoined,
  onBack,
}: {
  initialAddress?: string
  leavingThisMac: boolean
  onJoined: () => Promise<void>
  onBack: () => Promise<void>
}) {
  const [address, setAddress] = useState(initialAddress)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (initialAddress) setAddress(initialAddress)
  }, [initialAddress])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!address.trim()) {
      setError('Enter the server address.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await invoke('join_team_server', { address })
      await onJoined()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <DesktopChrome>
      <FirstUseStep
        heading="Join a team server"
        lede="Enter the editor address for the team server. Sign-in completes in the default browser."
        onBack={() => void onBack()}
      >
        <Stack as="form" onSubmit={submit} gap={5}>
          {leavingThisMac ? (
            <Notice tone="accent" title="Local Statecraft pauses while connected.">
              Projects and databases stored on this Mac remain intact and resume when switching
              back.
            </Notice>
          ) : null}

          <Card
            tone="raised"
            padding={5}
            footer={
              <>
                <span aria-hidden />
                <Row gap={2}>
                  <Button onClick={() => void onBack()} disabled={busy}>
                    Back
                  </Button>
                  <Button type="submit" variant="primary" disabled={busy}>
                    {busy ? 'Opening browser…' : 'Connect & sign in'}
                  </Button>
                </Row>
              </>
            }
          >
            <Field
              id="address"
              label="Server address"
              labelStyle="sentence"
              hint="For example, https://editor.example.com"
              error={error ?? undefined}
            >
              <Input
                id="address"
                size="lg"
                type="text"
                inputMode="url"
                autoComplete="url"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="https://editor.example.com"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                disabled={busy}
                autoFocus
              />
            </Field>
          </Card>
        </Stack>
      </FirstUseStep>
    </DesktopChrome>
  )
}

function ConfirmThisMac({
  info,
  onConfirm,
  onCancel,
}: {
  info: ModeInfo
  onConfirm: () => Promise<void>
  onCancel: () => void
}) {
  const [busy, setBusy] = useState(false)

  return (
    <DesktopChrome>
      <FirstUseStep
        heading="Use Statecraft on this Mac?"
        lede="Stops syncing with the team server and launches the local Statecraft stack on this Mac."
        onBack={onCancel}
      >
        <Card
          tone="raised"
          padding={5}
          footer={
            <>
              <span aria-hidden />
              <Row gap={2}>
                <Button onClick={onCancel} disabled={busy}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true)
                    try {
                      await onConfirm()
                    } finally {
                      setBusy(false)
                    }
                  }}
                >
                  {busy ? 'Switching…' : 'Use Statecraft on this Mac'}
                </Button>
              </Row>
            </>
          }
        >
          <Stack gap={2.5}>
            <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
              This Mac will sign out of{' '}
              <Text as="strong" weight="medium" tone="primary">
                {info.serverHost ?? 'the team server'}
              </Text>
              .
            </Text>
            {info.folder ? (
              <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                Existing synced files in <Text as="code" mono>{info.folder}</Text> stay on disk
                untouched.
              </Text>
            ) : null}
          </Stack>
        </Card>
      </FirstUseStep>
    </DesktopChrome>
  )
}

function TeamAgentImport({
  info,
  workspaceRef,
  onBack,
}: {
  info: ModeInfo
  workspaceRef: string | null
  onBack: () => void
}) {
  const [mcp, setMcp] = useState<McpSetupStatus | null>(null)
  const [installingId, setInstallingId] = useState<string | null>(null)
  const [busyClientId, setBusyClientId] = useState<string | null>(null)
  const [activeRun, setActiveRun] = useState<LocalAgentRunSnapshot | null>(null)
  const [liveSnap, setLiveSnap] = useState<LocalAgentRunSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void invoke<McpSetupStatus>('mcp_install_status')
      .then(setMcp)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
  }, [])

  const startWithFolder = async (clientId: string, folder: string) => {
    setError(null)
    setBusyClientId(clientId)
    try {
      const snap = await invoke<LocalAgentRunSnapshot>('start_local_agent_import', {
        client: clientId,
        folder,
        workspaceRef: workspaceRef ?? null,
      })
      setActiveRun(snap)
      setLiveSnap(snap)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyClientId(null)
    }
  }

  const pickAndRun = async (client: McpClientStatus) => {
    setError(null)
    setBusyClientId(client.id)
    try {
      const folder = await invoke<string | null>('pick_import_folder')
      if (!folder) {
        setBusyClientId(null)
        return
      }
      await startWithFolder(client.id, folder)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusyClientId(null)
    }
  }

  const connectMcpClient = async (clientId: string) => {
    setError(null)
    setInstallingId(clientId)
    try {
      const next = await invoke<McpSetupStatus>('install_mcp', { client: clientId })
      setMcp(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setInstallingId(null)
    }
  }

  if (activeRun) {
    const current = liveSnap ?? activeRun
    const { heading, lede, succeededStatusText } = localAgentImportCopy(
      current,
      info.serverHost,
    )
    return (
      <DesktopChrome>
        <FirstUseStep
          heading={heading}
          lede={lede}
          width={640}
          onBack={
            current.state === 'running'
              ? undefined
              : () => {
                  setActiveRun(null)
                  setLiveSnap(null)
                }
          }
        >
          <LocalAgentImportRunBody
            initialSnapshot={activeRun}
            pollRun={(runId) =>
              invoke<LocalAgentRunSnapshot | null>('get_local_agent_import', { runId })
            }
            cancelRun={(runId) =>
              invoke<LocalAgentRunSnapshot | null>('cancel_local_agent_import', { runId })
            }
            onSnapshotChange={setLiveSnap}
            onBack={() => {
              setActiveRun(null)
              setLiveSnap(null)
            }}
            onRetry={(clientId, folder) => void startWithFolder(clientId, folder)}
            succeededStatusText={succeededStatusText}
            succeededActions={
              <Row gap={2}>
                <Button size="sm" variant="secondary" onClick={onBack}>
                  Done
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => void invoke('open_editor_in_browser')}
                >
                  Open editor in browser
                </Button>
              </Row>
            }
          />
        </FirstUseStep>
      </DesktopChrome>
    )
  }

  const clients = mcp
    ? [...mcp.clients].sort((a, b) => {
        const score = (c: McpClientStatus) =>
          c.canRunInApp ? 4 : c.canOpenApp ? 3 : c.installed ? 2 : c.detected ? 1 : 0
        return score(b) - score(a)
      })
    : []
  const hasInAppCli = clients.some((c) => Boolean(c.canRunInApp))
  const anyBusy = installingId !== null || busyClientId !== null

  return (
    <DesktopChrome>
      <FirstUseStep
        heading="Import your components"
        lede={`Choose a React or Vue repository on this Mac and let your coding agent bundle and publish its real components to ${info.serverHost ?? 'the team server'} — reusing existing dependencies with no extra API key.`}
        onBack={onBack}
      >
        <Stack gap={4}>
          {error ? (
            <Notice tone="error" title="Could not start component import.">
              {error}
            </Notice>
          ) : null}

          <GroupedList>
            {mcp === null ? (
              <GroupedRow
                lead={mcpClientTile('codex')}
                title="Checking coding agents…"
                status="Inspecting installed coding agents on this Mac"
                chevron={false}
              />
            ) : (
              clients.map((client) => {
                const pathLabel = compactHomePath(client.configPath)
                if (client.canRunInApp || client.canOpenApp) {
                  const isBusy = busyClientId === client.id
                  const statusLine = client.canRunInApp
                    ? `Runs directly in Statecraft using existing ${client.label} sign-in`
                    : client.id === 'cursor'
                      ? 'Opens folder in Cursor Composer with prompt pre-filled'
                      : 'Opens Claude Desktop with prompt pre-filled'
                  const buttonLabel = isBusy
                    ? 'Choosing folder…'
                    : client.canRunInApp
                      ? 'Choose folder & import…'
                      : `Open in ${client.label}…`
                  const primary = Boolean(client.canRunInApp) || !hasInAppCli
                  return (
                    <GroupedRow
                      key={client.id}
                      lead={mcpClientTile(client.id)}
                      title={client.label}
                      status={statusLine}
                      chevron={false}
                      trailing={
                        <Button
                          size="sm"
                          variant={primary ? 'primary' : 'secondary'}
                          disabled={anyBusy}
                          onClick={() => void pickAndRun(client)}
                        >
                          {buttonLabel}
                        </Button>
                      }
                    />
                  )
                }

                return (
                  <GroupedRow
                    key={client.id}
                    lead={mcpClientTile(client.id)}
                    title={client.label}
                    status={
                      client.installed
                        ? pathLabel
                        : client.detected
                          ? `Detected · ${pathLabel}`
                          : `Not installed · ${pathLabel}`
                    }
                    chevron={false}
                    trailing={
                      client.installed ? (
                        <Tag tone="success" pill>
                          MCP connected
                        </Tag>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={anyBusy}
                          onClick={() => void connectMcpClient(client.id)}
                        >
                          {installingId === client.id ? 'Connecting…' : 'Connect MCP'}
                        </Button>
                      )
                    }
                  />
                )
              })
            )}
          </GroupedList>
        </Stack>
      </FirstUseStep>
    </DesktopChrome>
  )
}

function Team({
  info,
  refresh,
  onImportComponents,
  onUseThisMac,
  onJoinOther,
}: {
  info: ModeInfo
  refresh: () => Promise<ModeInfo>
  onImportComponents: () => void
  onUseThisMac: () => void
  onJoinOther: () => void
}) {
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<DaemonSnapshot | null>(null)
  const [cli, setCli] = useState<CliInstallStatus | null>(null)
  const [mcp, setMcp] = useState<McpSetupStatus | null>(null)
  const [installingMcpId, setInstallingMcpId] = useState<string | null>(null)
  const [busy, setBusy] = useState<'folder' | 'sync' | 'cli' | 'logout' | null>(null)

  const refreshDetails = useCallback(async () => {
    try {
      const [snap, cliStatus, mcpStatus] = await Promise.all([
        invoke<DaemonSnapshot>('get_status'),
        invoke<CliInstallStatus>('cli_install_status'),
        invoke<McpSetupStatus>('mcp_install_status'),
      ])
      setSnapshot(snap)
      setCli(cliStatus)
      setMcp(mcpStatus)
    } catch {
      // Transient IPC / startup race; next poll retries.
    }
  }, [])

  useEffect(() => {
    void refreshDetails()
    const unlisten = [
      listen('auth-changed', () => {
        setWaiting(false)
        setError(null)
        void refresh()
        void refreshDetails()
      }),
      listen<string>('auth-handoff-failed', (e) => {
        setWaiting(false)
        setError(e.payload)
      }),
    ]
    const timer = setInterval(() => {
      void refresh()
      void refreshDetails()
    }, 2000)
    return () => {
      clearInterval(timer)
      unlisten.forEach((p) => {
        void p.then((f) => f())
      })
    }
  }, [refresh, refreshDetails])

  const signIn = async () => {
    setError(null)
    try {
      await invoke('begin_browser_auth')
      setWaiting(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const changeFolder = async () => {
    setError(null)
    setBusy('folder')
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: 'Choose Statecraft sync folder',
      })
      const picked = Array.isArray(selected) ? (selected[0] ?? null) : selected
      if (picked) {
        await invoke('choose_folder', { path: picked })
        await Promise.all([refresh(), refreshDetails()])
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const triggerSyncNow = async () => {
    setError(null)
    setBusy('sync')
    try {
      await invoke('sync_now')
      await Promise.all([refresh(), refreshDetails()])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const toggleCli = async (install: boolean) => {
    setError(null)
    setBusy('cli')
    try {
      const next = await invoke<CliInstallStatus>(install ? 'install_cli' : 'uninstall_cli')
      setCli(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const connectMcpClient = async (clientId: string) => {
    setError(null)
    setInstallingMcpId(clientId)
    try {
      const next = await invoke<McpSetupStatus>('install_mcp', { client: clientId })
      setMcp(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setInstallingMcpId(null)
    }
  }

  const signOut = async () => {
    setError(null)
    setBusy('logout')
    try {
      await invoke('logout')
      await Promise.all([refresh(), refreshDetails()])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const signedIn = info.signedIn && !info.authExpired
  const waitingForBrowser = !signedIn && (waiting || Boolean(info.waitingForAuth))
  const startup = snapshot?.startup
  const syncStatusText = !signedIn
    ? waitingForBrowser
      ? 'Waiting for browser sign-in…'
      : 'Signed out'
    : !info.folder
      ? 'Choose a sync folder below'
      : snapshot?.projects_error
        ? 'Retrying after a sync error'
        : info.projectsLoaded
          ? 'Synced and watching for changes'
          : startup?.phase === 'watching' && startup.total > 0
            ? `Setting up sync (${startup.done} of ${startup.total} projects)…`
            : 'Setting up sync…'

  const projectsText = !signedIn
    ? 'Not syncing'
    : info.projectsLoaded
      ? `${info.projects} project${info.projects === 1 ? '' : 's'} across ${info.workspaces} workspace${info.workspaces === 1 ? '' : 's'}`
      : 'Loading…'

  const statusTone = signedIn
    ? snapshot?.projects_error
      ? 'warning'
      : 'success'
    : waitingForBrowser
      ? 'warning'
      : info.authExpired
        ? 'warning'
        : 'muted'

  const statusLabel = signedIn
    ? info.projectsLoaded
      ? 'Connected'
      : 'Syncing…'
    : waitingForBrowser
      ? 'Waiting for sign-in…'
      : info.authExpired
        ? 'Session expired'
        : 'Signed out'

  return (
    <DesktopChrome
      end={<StatusDot tone={statusTone}>{statusLabel}</StatusDot>}
    >
      <Page>
        <PageHeader
          title={info.serverHost ?? 'Team server'}
          description="The team editor opens in the default browser. This app syncs workspace files to disk and manages the statecraft CLI on this Mac."
          actions={
            signedIn ? (
              <Row gap={2}>
                <Button variant="secondary" onClick={onImportComponents}>
                  Import components…
                </Button>
                <Button
                  variant="primary"
                  onClick={() => void invoke('open_editor_in_browser')}
                >
                  Open editor in browser
                </Button>
              </Row>
            ) : (
              <Button variant="primary" onClick={() => void signIn()}>
                {waitingForBrowser ? 'Open browser again' : 'Sign in'}
              </Button>
            )
          }
        />

        <Stack gap={5}>
          {error ? (
            <Notice tone="error" title="Action failed.">
              {error}
            </Notice>
          ) : null}

          {!signedIn ? (
            <Notice
              tone={info.authExpired ? 'warning' : 'accent'}
              title={
                waitingForBrowser
                  ? 'Finish signing in in the browser.'
                  : info.authExpired
                    ? 'Session expired.'
                    : 'Sign in to start syncing.'
              }
              action={
                <Button size="sm" variant="primary" onClick={() => void signIn()}>
                  {waitingForBrowser ? 'Open browser again' : 'Sign in'}
                </Button>
              }
            >
              {waitingForBrowser
                ? 'Once sign-in finishes, this app connects automatically and the browser opens the team editor.'
                : 'Sign-in opens in the default browser and hands a dedicated sync session back to this Mac.'}
            </Notice>
          ) : null}

          <Card tone="raised">
            <KeyValueGrid
              columns={2}
              items={[
                { label: 'Server', value: info.server ?? '—', mono: true },
                {
                  label: 'Account',
                  value:
                    snapshot?.email_hint ||
                    (signedIn
                      ? 'Signed in'
                      : info.authExpired
                        ? 'Session expired'
                        : 'Not signed in'),
                },
                { label: 'Background sync', value: syncStatusText },
                { label: 'Projects on disk', value: projectsText },
              ]}
            />
          </Card>

          <Stack>
            <SettingsSection
              title="Sync folder"
              help="Statecraft mirrors accessible team projects to this folder as editable files, so Cursor, Claude Code, and other coding agents can work on them locally."
            >
              <ControlRow>
                {info.folder ? (
                  <>
                    <Stack grow minWidth={200}>
                      <Text as="code" mono size="sm" tone="primary" truncate>
                        {info.folder}
                      </Text>
                    </Stack>
                    <Row gap={2}>
                      <Button
                        variant="secondary"
                        onClick={() => void invoke('open_folder', { path: info.folder })}
                      >
                        Open
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy === 'folder'}
                        onClick={() => void changeFolder()}
                      >
                        {busy === 'folder' ? 'Choosing…' : 'Change…'}
                      </Button>
                      {signedIn ? (
                        <Button
                          variant="secondary"
                          disabled={busy === 'sync'}
                          onClick={() => void triggerSyncNow()}
                        >
                          {busy === 'sync' ? 'Syncing…' : 'Sync now'}
                        </Button>
                      ) : null}
                    </Row>
                  </>
                ) : (
                  <>
                    <Stack grow>
                      <Text size="sm" tone="secondary">
                        No sync folder configured yet — nothing is syncing to disk.
                      </Text>
                    </Stack>
                    <Button
                      variant="primary"
                      disabled={busy === 'folder'}
                      onClick={() => void changeFolder()}
                    >
                      {busy === 'folder' ? 'Choosing…' : 'Choose folder…'}
                    </Button>
                  </>
                )}
              </ControlRow>
            </SettingsSection>

            <SettingsSection
              title="Coding agents (MCP)"
              help={
                <>
                  Connect <Text as="code" mono size="2xs">statecraft mcp</Text> so Claude Code,
                  Cursor, Claude Desktop, and Codex can publish local component bundles directly
                  to this team server.
                </>
              }
            >
              <GroupedList>
                {mcp === null ? (
                  <GroupedRow
                    lead={mcpClientTile('codex')}
                    title="Checking coding agents…"
                    status="Inspecting local MCP configurations"
                    chevron={false}
                  />
                ) : (
                  [...mcp.clients]
                    .sort((a, b) => {
                      const sA = a.installed ? 2 : a.detected ? 1 : 0
                      const sB = b.installed ? 2 : b.detected ? 1 : 0
                      return sB - sA
                    })
                    .map((client) => {
                      const pathLabel = compactHomePath(client.configPath)
                      return (
                        <GroupedRow
                          key={client.id}
                          lead={mcpClientTile(client.id)}
                          title={client.label}
                          status={
                            client.installed
                              ? pathLabel
                              : client.detected
                                ? `Detected · ${pathLabel}`
                                : pathLabel
                          }
                          chevron={false}
                          trailing={
                            client.installed ? (
                              <Tag tone="success" pill>
                                Connected
                              </Tag>
                            ) : (
                              <Button
                                size="sm"
                                variant={client.detected ? 'primary' : 'secondary'}
                                disabled={installingMcpId !== null}
                                onClick={() => void connectMcpClient(client.id)}
                              >
                                {installingMcpId === client.id ? 'Connecting…' : 'Connect'}
                              </Button>
                            )
                          }
                        />
                      )
                    })
                )}
              </GroupedList>
            </SettingsSection>

            <SettingsSection
              title="Command line"
              help={
                <>
                  Install the <Text as="code" mono size="2xs">statecraft</Text> command to
                  import local folders to the team server or drive workspaces from a terminal.
                </>
              }
            >
              <Stack gap={3}>
                <ControlRow>
                  <Row grow gap={2}>
                    {cli?.installed ? <StatusDot tone="success">{null}</StatusDot> : null}
                    <Stack grow minWidth={200}>
                      <Text size="sm" truncate>
                        {cli === null ? (
                          'Checking…'
                        ) : cli.installed ? (
                          <>
                            Installed ·{' '}
                            <Text as="code" mono size="xs" tone="secondary">
                              {cli.targetPath}
                            </Text>
                          </>
                        ) : cli.otherTarget ? (
                          `A different "statecraft" exists at ${cli.targetPath} (${cli.otherTarget})`
                        ) : (
                          'Not installed'
                        )}
                      </Text>
                    </Stack>
                  </Row>
                  {cli?.installed ? (
                    <Button
                      variant="secondary"
                      disabled={busy === 'cli'}
                      onClick={() => void toggleCli(false)}
                    >
                      {busy === 'cli' ? 'Working…' : 'Uninstall'}
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      disabled={busy === 'cli' || (cli !== null && cli.sourcePath === null)}
                      title={
                        cli && cli.sourcePath === null
                          ? 'Bundled CLI binary not found (run cargo tauri build)'
                          : undefined
                      }
                      onClick={() => void toggleCli(true)}
                    >
                      {busy === 'cli'
                        ? 'Installing…'
                        : cli?.otherTarget
                          ? 'Replace'
                          : 'Install'}
                    </Button>
                  )}
                </ControlRow>

                <Stack gap={1.5}>
                  <Text size="xs" tone="secondary">
                    To import a local checkout to {info.serverHost ?? 'this team server'}, run
                    from the repository root:
                  </Text>
                  <CopyField
                    size="sm"
                    label="CLI folder import command"
                    value="statecraft design-system import start --folder . --workspace <workspace> --wait"
                  />
                </Stack>
              </Stack>
            </SettingsSection>

            <SettingsSection
              title="Deployment"
              help="Switch servers, return to running Statecraft locally on this Mac, or sign out."
            >
              <ControlRow>
                <Row gap={2} wrap grow justify="between">
                  <Row gap={2} wrap>
                    <Button variant="secondary" onClick={onJoinOther}>
                      Join a different server…
                    </Button>
                    <Button variant="secondary" onClick={onUseThisMac}>
                      Use Statecraft on this Mac…
                    </Button>
                  </Row>
                  {signedIn ? (
                    <Button
                      variant="ghost"
                      disabled={busy === 'logout'}
                      onClick={() => void signOut()}
                    >
                      {busy === 'logout' ? 'Signing out…' : 'Sign out'}
                    </Button>
                  ) : null}
                </Row>
              </ControlRow>
            </SettingsSection>
          </Stack>
        </Stack>
      </Page>
    </DesktopChrome>
  )
}
