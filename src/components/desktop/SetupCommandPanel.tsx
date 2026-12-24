// The command a failed build needs run first, such as the folder's install
// command, with a button that runs it. Nothing runs until the user clicks.
// The daemon checks the command again before running it. For a registered
// design system it starts the build again when the command succeeds. For a
// folder import the user publishes again. On a team server the command is
// shown for the user to run.

import { useEffect, useRef, useState, type MouseEvent } from 'react'
import type {
  SetupCommand,
  SetupCommandRun,
  SetupCommandTarget,
} from '../../lib/desktopTypes'
import {
  canRunSetupCommands,
  cancelSetupCommand,
  getRunningSetupCommand,
  getSetupCommand,
  startSetupCommand,
} from '../../lib/localMachine'
import { Button, CodeBlock, Row, Stack, Text } from '../../ui'
import {
  CANCELLED_MESSAGE,
  RUN_LOST_MESSAGE,
  afterPoll,
  canCancel,
  lastRunStorageKey,
  restoredRun,
  runButtonState,
  setupCommandFinishedText,
} from './setupCommandButton'

/** The run this tab started last for a command, kept across a page reload. */
function readLastRunId(key: string): string | undefined {
  try {
    return window.sessionStorage.getItem(key) ?? undefined
  } catch {
    return undefined
  }
}

function writeLastRunId(key: string, runId: string | null) {
  try {
    if (runId) window.sessionStorage.setItem(key, runId)
    else window.sessionStorage.removeItem(key)
  } catch {
    /* Storage can be off. The panel then shows Run after a reload. */
  }
}

const POLL_MS = 1000

export function SetupCommandPanel({
  command,
  target,
  canRetry = false,
  onFinished,
}: {
  command: SetupCommand
  /** The registered design system, or the folder import, the command is for. */
  target: SetupCommandTarget
  /** For a folder import: the page shows Retry, which builds and publishes again. */
  canRetry?: boolean
  /** Called once the command has run, to refresh the build status. */
  onFinished?: () => void
}) {
  const [run, setRun] = useState<SetupCommandRun | null>(null)
  const [lost, setLost] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished
  const storageKey = lastRunStorageKey(command)
  const allowed = canRunSetupCommands()

  // On load, ask for the command running in the folder, so a reload during
  // a run shows Running and Cancel in place of Run.
  useEffect(() => {
    if (!allowed) return
    let cancelled = false
    const lastId = readLastRunId(storageKey)
    void Promise.all([
      getRunningSetupCommand(command.cwd).catch(() => null),
      lastId ? getSetupCommand(lastId).catch(() => null) : Promise.resolve(undefined),
    ]).then(([running, last]) => {
      if (cancelled) return
      const restored = restoredRun(running, last)
      if (restored.kind === 'running' || restored.kind === 'finished') {
        setRun((current) => current ?? restored.run)
      } else if (restored.kind === 'lost') {
        setLost(true)
      }
      if (restored.kind !== 'running') writeLastRunId(storageKey, null)
    })
    return () => {
      cancelled = true
    }
  }, [allowed, command.cwd, storageKey])

  const runId = run?.runId
  const running = run?.state === 'running'
  useEffect(() => {
    if (!runId || !running) return
    let cancelled = false
    const timer = window.setInterval(() => {
      void getSetupCommand(runId)
        .then((next) => {
          if (cancelled) return
          const outcome = afterPoll(next)
          if (outcome.kind === 'lost') {
            setRun(null)
            setLost(true)
            writeLastRunId(storageKey, null)
            onFinishedRef.current?.()
            return
          }
          setRun(outcome.run)
          if (outcome.kind === 'finished') {
            writeLastRunId(storageKey, null)
            onFinishedRef.current?.()
          }
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(e instanceof Error ? e.message : String(e))
        })
    }, POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [runId, running, storageKey])

  const stop = (e: MouseEvent) => e.stopPropagation()
  const buttonState = runButtonState(run, starting)

  if (!allowed) {
    return (
      <Stack gap={1} onClick={stop}>
        <Text as="p" size="xs" tone="secondary">
          {command.reason} Run this command in {command.cwd}, then build again:
        </Text>
        <CodeBlock size="sm">{command.command}</CodeBlock>
      </Stack>
    )
  }

  const onCancel = async () => {
    if (!runId) return
    setError(null)
    setCancelling(true)
    try {
      const stopped = await cancelSetupCommand(runId)
      if (stopped) setRun(stopped)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setCancelling(false)
    }
  }

  const onRun = async () => {
    setError(null)
    setLost(false)
    setStarting(true)
    try {
      const started = await startSetupCommand({
        ...target,
        command: command.command,
        cwd: command.cwd,
      })
      writeLastRunId(storageKey, started.runId)
      setRun(started)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setStarting(false)
    }
  }

  return (
    <Stack gap={1.5} onClick={stop}>
      <Text as="p" size="xs" tone="secondary">
        {command.reason} Statecraft runs this command only if you choose to.
      </Text>
      {buttonState !== 'hidden' ? (
        <Row gap={2}>
          <Button size="sm" disabled={buttonState === 'running'} onClick={() => void onRun()}>
            {buttonState === 'running' ? (
              'Running…'
            ) : (
              <>
                Run <Text as="code" mono>{command.command}</Text> in {command.cwd}
              </>
            )}
          </Button>
          {canCancel(run) ? (
            <Button size="sm" variant="secondary" disabled={cancelling} onClick={() => void onCancel()}>
              {cancelling ? 'Cancelling…' : 'Cancel'}
            </Button>
          ) : null}
        </Row>
      ) : null}
      {run && run.output.length > 0 ? (
        <CodeBlock size="sm" maxHeight={200}>
          {run.output.join('\n')}
        </CodeBlock>
      ) : null}
      {run?.state === 'succeeded' ? (
        <Text as="p" size="xs" tone="secondary">
          {setupCommandFinishedText('importRunId' in target, canRetry)}
        </Text>
      ) : null}
      {run?.state === 'failed' ? (
        <Text as="p" size="xs" tone="error">
          {run.error ?? 'The command failed. Check its output, fix the problem, then try again.'}
        </Text>
      ) : null}
      {run?.state === 'cancelled' ? (
        <Text as="p" size="xs" tone="secondary">
          {CANCELLED_MESSAGE}
        </Text>
      ) : null}
      {lost ? (
        <Text as="p" size="xs" tone="error">
          {RUN_LOST_MESSAGE}
        </Text>
      ) : null}
      {error ? (
        <Text as="p" size="xs" tone="error">
          {error}
        </Text>
      ) : null}
    </Stack>
  )
}
