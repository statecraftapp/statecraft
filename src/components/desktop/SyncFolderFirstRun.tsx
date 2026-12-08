// Desktop-only first-run prompt (issue #221 Phase 2). A fresh desktop user
// with no sync folder set is, functionally, just using the web app in a window
// — nothing syncs to disk until a folder is chosen (the daemon's
// `load_sync_folder()` has no default). So the first time we see a signed-in
// daemon with `folder === null`, we surface a one-time modal nudging them to
// pick one. Shown once per user (localStorage, keyed by the daemon's
// email_hint for continuity with the old tray onboarding banner).
//
// Mounted next to DesktopDaemonSync in AuthGate's <Authenticated> tree, gated
// on isDesktop(). Returns null unless it has decided to show.

import { useEffect, useState } from 'react'
import { chooseFolder, getDaemonStatus, pickSyncFolder } from '../../lib/desktopBridge'
import { Button, Modal, Text } from '../../ui'

const dismissedKey = (email: string | null) =>
  `statecraft:desktop-sync-folder-dismissed:${email ?? 'unknown'}`

function alreadyDismissed(email: string | null): boolean {
  try {
    return window.localStorage.getItem(dismissedKey(email)) === '1'
  } catch {
    return false
  }
}
function markDismissed(email: string | null) {
  try {
    window.localStorage.setItem(dismissedKey(email), '1')
  } catch {
    /* ignore private-mode / disabled storage */
  }
}

export function SyncFolderFirstRun() {
  const [show, setShow] = useState(false)
  const [email, setEmail] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Wait out daemon provisioning (get_status reports signed_in:false until the
  // session is minted), then decide once. Poll a few times, then give up.
  useEffect(() => {
    let cancelled = false
    let tries = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = async () => {
      let status
      try {
        status = await getDaemonStatus()
      } catch {
        return // bridge unavailable — nothing to do
      }
      if (cancelled) return
      if (status.signed_in) {
        if (status.folder === null && !alreadyDismissed(status.email_hint)) {
          setEmail(status.email_hint)
          setShow(true)
        }
        return // signed in → decision made
      }
      if (++tries < 6) timer = setTimeout(() => void check(), 1500)
    }
    void check()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [])

  if (!show) return null

  const onChoose = async () => {
    setBusy(true)
    try {
      const path = await pickSyncFolder()
      if (!path) return // cancelled the native picker — keep the modal
      await chooseFolder(path)
      markDismissed(email)
      setShow(false)
    } catch {
      // leave the modal open so the user can retry or dismiss
    } finally {
      setBusy(false)
    }
  }

  const onNotNow = () => {
    markDismissed(email)
    setShow(false)
  }

  // Not dismissable: only Not now or a chosen folder closes it.
  return (
    <Modal
      layer="system"
      variant="sheet"
      title="Welcome to the desktop app"
      width={440}
      dismissable={false}
      onClose={onNotNow}
      footer={
        <>
          <Button disabled={busy} onClick={onNotNow}>
            Not now
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void onChoose()}>
            {busy ? 'Choosing…' : 'Choose folder…'}
          </Button>
        </>
      }
    >
      <Text as="p" size="base" tone="secondary" lineHeight="normal">
        Pick a folder where projects sync to disk, so Cursor, Claude Code and
        other coding agents can edit them locally. Change it anytime under{' '}
        <strong>App&nbsp;settings</strong>.
      </Text>
    </Modal>
  )
}
