// The command a failed build needs run first, such as the folder's install
// command, with a button that runs it. Nothing runs until the user clicks.
// The daemon checks the command again before running it, and starts the
// build again when it succeeds. On a team server the command is shown for the
// user to run.

import { useEffect, useRef, useState, type MouseEvent } from 'react'
import type { SetupCommand, SetupCommandRun } from '../../lib/desktopTypes'
import {
  canRunSetupCommands,
  getSetupCommand,
  startSetupCommand,
} from '../../lib/localMachine'
import { Button, CodeBlock, Row, Stack, Text } from '../../ui'

const POLL_MS = 1000

export function SetupCommandPanel({
  command,
  workspaceId,
  slug,
  onFinished,
}: {
  command: SetupCommand
  workspaceId: string
  slug: string
  /** Called once the command has run, to refresh the build status. */
  onFinished?: () => void
}) {
  const [run, setRun] = useState<SetupCommandRun | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished

  const runId = run?.runId
  const running = run?.state === 'running'
  useEffect(() => {
    if (!runId || !running) return
    let cancelled = false
    const timer = window.setInterval(() => {
      void getSetupCommand(runId)
        .then((next) => {
          if (cancelled || !next) return
          setRun(next)
          if (next.state !== 'running') onFinishedRef.current?.()
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(e instanceof Error ? e.message : String(e))
        })
    }, POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [runId, running])

  const stop = (e: MouseEvent) => e.stopPropagation()

  if (!canRunSetupCommands()) {
    return (
      <Stack gap={1} onClick={stop}>
        <Text as="p" size="xs" tone="secondary">
          {command.reason} Run this command in {command.cwd}, then build again:
        </Text>
        <CodeBlock size="sm">{command.command}</CodeBlock>
      </Stack>
    )
  }

  const onRun = async () => {
    setError(null)
    setStarting(true)
    try {
      setRun(
        await startSetupCommand({
          workspaceId,
          slug,
          command: command.command,
          cwd: command.cwd,
        }),
      )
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
      <Row gap={2}>
        <Button size="sm" disabled={starting || running} onClick={() => void onRun()}>
          {running || starting ? (
            'Running…'
          ) : (
            <>
              Run <Text as="code" mono>{command.command}</Text> in {command.cwd}
            </>
          )}
        </Button>
      </Row>
      {run && run.output.length > 0 ? (
        <CodeBlock size="sm" maxHeight={200}>
          {run.output.join('\n')}
        </CodeBlock>
      ) : null}
      {run?.state === 'succeeded' ? (
        <Text as="p" size="xs" tone="secondary">
          The command finished. Statecraft is building again.
        </Text>
      ) : null}
      {run?.state === 'failed' ? (
        <Text as="p" size="xs" tone="error">
          {run.error ?? 'The command failed. Check its output, fix the problem, then try again.'}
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
