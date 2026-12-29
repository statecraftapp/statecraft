import { useState } from 'react'
import {
  pickManifestFile,
  readManifestSlug,
  registerLiveManifest,
} from '../../lib/localMachine'
import { initialSlug } from './manifestSlug'
import { Button, Card, Field, Input, Row, Stack, Text } from '../../ui'

// --- slug rules (mirror daemon/core/src/live_source/init.rs validate_slug) --
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/

export function validateManifestSlug(slug: string): string | null {
  if (!slug) return 'Required.'
  if (slug.length < 3) return 'Too short — minimum 3 characters.'
  if (slug.length > 32) return 'Too long — maximum 32 characters.'
  if (!SLUG_RE.test(slug))
    return 'Lower-case letters, digits and dashes only; cannot start or end with a dash.'
  return null
}

// --- path helpers (POSIX `/` and Windows `\` separators) --------------------
export function manifestDirname(p: string): string {
  const trimmed = p.replace(/[/\\]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (idx < 0) return '/'
  const dir = trimmed.slice(0, idx)
  if (/^[A-Za-z]:$/.test(dir)) return `${dir}${trimmed[idx]}`
  return dir || '/'
}

export interface SelectedManifest {
  manifestPath: string
  repoRoot: string
  slug: string
}

export async function pickLocalManifest(): Promise<{
  manifest: SelectedManifest
  error: string | null
} | null> {
  const manifestPath = await pickManifestFile()
  if (!manifestPath) return null
  const repoRoot = manifestDirname(manifestPath)
  const { slug, error } = await initialSlug(manifestPath, readManifestSlug)
  return { manifest: { manifestPath, repoRoot, slug }, error }
}

/**
 * Shared card for registering an existing local `statecraft.yaml` manifest.
 * Used both on the Design Systems "On this Mac" shelf and inline during first-use
 * onboarding (`/start?view=manifest`).
 */
export function LocalManifestRegisterCard({
  workspaceId,
  manifest,
  initialError = null,
  submitLabel = 'Register',
  submittingLabel = 'Registering…',
  cancelLabel = 'Cancel',
  onCancel,
  onRegistered,
}: {
  workspaceId: string
  manifest: SelectedManifest
  initialError?: string | null
  submitLabel?: string
  submittingLabel?: string
  cancelLabel?: string
  onCancel: () => void
  onRegistered: (slug: string) => void | Promise<void>
}) {
  const [slug, setSlug] = useState(manifest.slug)
  const [registering, setRegistering] = useState(false)
  const [error, setError] = useState<string | null>(initialError)

  const handleSubmit = async () => {
    const slugErr = validateManifestSlug(slug)
    if (slugErr) {
      setError(slugErr)
      return
    }
    setRegistering(true)
    setError(null)
    try {
      await registerLiveManifest({
        repoRoot: manifest.repoRoot,
        workspaceId,
        slug,
        manifestPath: manifest.manifestPath,
      })
      await onRegistered(slug)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRegistering(false)
    }
  }

  return (
    <Card tone="quiet" paddingY={4} paddingX={4.5}>
      <Stack gap={3}>
        <Text as="div" size="xs" tone="secondary">
          Registering{' '}
          <Text as="code" mono tone="primary">
            {manifest.manifestPath}
          </Text>
          <br />
          Repo root:{' '}
          <Text as="code" mono tone="primary">
            {manifest.repoRoot}
          </Text>
        </Text>
        <Stack maxWidth={320}>
          <Field
            label="Slug"
            id="ds-slug"
            hint={
              slug ? undefined : (
                <>
                  Enter a slug, such as acme-ui, or add <code>slug:</code> to statecraft.yaml
                </>
              )
            }
            error={error ?? undefined}
          >
            <Input
              // The visible label is linked through `id`. The name is also
              // set on the input, so tools that read only the input's own
              // attributes find it.
              name="slug"
              aria-label="Slug"
              value={slug}
              autoFocus
              required
              onChange={(e) => setSlug(e.target.value)}
              placeholder="acme-ui"
            />
          </Field>
        </Stack>
        <Row gap={2}>
          <Button
            variant="primary"
            disabled={registering || validateManifestSlug(slug) !== null}
            onClick={() => void handleSubmit()}
          >
            {registering ? submittingLabel : submitLabel}
          </Button>
          <Button disabled={registering} onClick={onCancel}>
            {cancelLabel}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}
