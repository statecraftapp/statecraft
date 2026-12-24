import { useCallback, useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import {
  Button,
  Card,
  CodeBlock,
  Row,
  ShellLogo,
  Spinner,
  Stack,
  Text,
} from '../../../src/ui'

// The desktop shell's main window paints this local bundle at first paint,
// then hands off to the editor served by the local stack. On mount Rust starts
// the stack (or finds it running) and returns the editor URL; on success the
// window navigates away and this bundle unloads. First launch downloads the
// local database binary (~60 MB), so after a few seconds a status line notes
// the initial setup time. If the stack fails to start, `load_editor` rejects
// with the reason and this screen surfaces an actionable Chalk error card.
export function SplashOffline({ onChangeMode }: { onChangeMode?: () => void }) {
  const [offline, setOffline] = useState(false)
  const [reason, setReason] = useState<string | null>(null)
  const [slow, setSlow] = useState(false)

  const load = useCallback(async () => {
    setOffline(false)
    setReason(null)
    setSlow(false)
    const slowTimer = setTimeout(() => setSlow(true), 4000)
    try {
      const url = await Promise.race([
        invoke<string>('load_editor'),
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error('Starting Statecraft took too long.')), 300000),
        ),
      ])
      clearTimeout(slowTimer)
      window.location.replace(url)
    } catch (err) {
      clearTimeout(slowTimer)
      setReason(err instanceof Error ? err.message : String(err))
      setOffline(true)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <Stack align="center" justify="center" gap={5} padding={6} minHeight="100%">
      {!offline ? (
        <Stack align="center" gap={4}>
          <ShellLogo />
          <Row gap={2.5}>
            <Spinner size={14} label="Starting Statecraft" />
            <Text size="sm" tone="secondary">
              {slow
                ? 'Starting local database and editor — first launch takes about a minute…'
                : 'Starting Statecraft…'}
            </Text>
          </Row>
        </Stack>
      ) : (
        <Stack width="100%" maxWidth={480} gap={4}>
          <Row gap={2}>
            <ShellLogo />
            <Text size="sm" weight="semibold">
              Statecraft
            </Text>
          </Row>
          <Card tone="raised" padding={5} title="Statecraft could not start">
            <Stack gap={3.5}>
              <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
                The local database or editor process stopped before becoming reachable.
                Check the message below and retry, or connect to a team server instead.
              </Text>
              {reason && reason !== 'offline' ? (
                <CodeBlock wrap>{reason}</CodeBlock>
              ) : null}
              <Row gap={2} wrap>
                <Button variant="primary" onClick={() => void load()}>
                  Retry
                </Button>
                {onChangeMode ? (
                  <Button variant="secondary" onClick={onChangeMode}>
                    Join a team server…
                  </Button>
                ) : null}
              </Row>
            </Stack>
          </Card>
        </Stack>
      )}
    </Stack>
  )
}
