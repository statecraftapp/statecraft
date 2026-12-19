import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useQuery } from '../../server/runtime/react'
import { api } from '../../convex/_generated/api'
import type { Id } from '../../convex/_generated/dataModel'
import { isDesktop } from '../lib/desktop'
import { runtimeConfig } from '../lib/runtimeConfig'
import {
  Button,
  CodeBlock,
  Divider,
  List,
  ListItem,
  PopoverSurface,
  Row,
  Stack,
  StatusDot,
  Tag,
  Text,
} from '../ui'

type SyncIndicatorProps =
  | { kind: 'project'; projectId: Id<'projects'> | null }
  | { kind: 'workspace'; workspaceId: Id<'workspaces'> }

// Tooltip flips to right-anchored when the left-anchored default would
// overflow the viewport. Margin keeps it off the very edge.
const VIEWPORT_EDGE_MARGIN = 16
const TOOLTIP_ESTIMATED_WIDTH = 336 // 21rem ≈ 336px

// Where a tip hangs from its trigger: below it, flipped to the right edge when
// the measured left-anchored position would overflow the viewport.
// `bridged` pads the gap instead of leaving it empty, so the pointer can cross
// into the tip without it closing.
function tipPosition(alignRight: boolean, bridged = false): CSSProperties {
  return {
    position: 'absolute',
    top: bridged ? '100%' : 'calc(100% + 6px)',
    paddingTop: bridged ? 'var(--space-1-5)' : undefined,
    left: alignRight ? 'auto' : 0,
    right: alignRight ? 0 : 'auto',
    zIndex: 50,
  }
}

function useTooltipAlignment(active: boolean, estimatedWidth: number) {
  const anchorRef = useRef<HTMLElement | null>(null)
  const [alignRight, setAlignRight] = useState(false)
  useLayoutEffect(() => {
    if (!active || !anchorRef.current) return
    const rect = anchorRef.current.getBoundingClientRect()
    setAlignRight(
      rect.left + estimatedWidth > window.innerWidth - VIEWPORT_EDGE_MARGIN,
    )
  }, [active, estimatedWidth])
  return { anchorRef, alignRight }
}

function resolveServerHost(editorOrigin?: string): string | null {
  if (editorOrigin) {
    try {
      return new URL(editorOrigin).host
    } catch {
      // Fall back to current location host below.
    }
  }
  if (typeof window !== 'undefined' && window.location.host) {
    return window.location.host
  }
  return null
}

export function SyncIndicator(props: SyncIndicatorProps) {
  const projectArg =
    props.kind === 'project' && props.projectId ? { projectId: props.projectId } : 'skip'
  const workspaceArg =
    props.kind === 'workspace' ? { workspaceId: props.workspaceId } : 'skip'

  const projectDaemons = useQuery(api.attendance.daemonsForProject, projectArg)
  const workspaceDaemons = useQuery(api.attendance.daemonsForWorkspace, workspaceArg)
  const daemons = props.kind === 'project' ? projectDaemons : workspaceDaemons

  const viewer = useQuery(api.users.me)
  const [hover, setHover] = useState(false)
  const tip = useTooltipAlignment(hover, TOOLTIP_ESTIMATED_WIDTH)

  if (props.kind === 'project' && !props.projectId) return null
  if (!viewer) return null

  const cfg = runtimeConfig()
  const localMode = cfg.localMode
  const desktop = isDesktop()
  const daemonList = daemons ?? []
  const viewerSyncActive = daemonList.some((d) => d.userId === viewer._id)
  const serverHost = localMode ? null : resolveServerHost(cfg.editorOrigin)

  return (
    <Stack
      ref={tip.anchorRef}
      align="start"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ position: 'relative' }}
    >
      <Tag outline>
        <StatusDot tone={localMode ? 'neutral' : 'success'}>
          {localMode ? 'Local mode' : 'Team mode'}
        </StatusDot>
      </Tag>
      {hover && (
        <Stack style={tipPosition(tip.alignRight, true)}>
          <PopoverSurface flush width="21rem">
            {localMode ? (
              <Stack paddingY={3} paddingX={3.5} gap={2.5}>
                <Stack gap={1}>
                  <Row justify="between" gap={2}>
                    <Text as="div" size="xs" weight="semibold" lineHeight="normal">
                      Local mode
                    </Text>
                    <Text as="div" size="2xs" mono tone="tertiary">
                      This computer
                    </Text>
                  </Row>
                  <Text as="div" size="xs" tone="secondary" lineHeight="normal">
                    Projects and design systems live only on this machine:
                  </Text>
                </Stack>

                <List size="xs" tone="secondary" gap={1.5}>
                  <ListItem>
                    <Text weight="medium" tone="strong">
                      No shareable links:
                    </Text>{' '}
                    Play previews and project URLs only open on this computer.
                  </ListItem>
                  <ListItem>
                    <Text weight="medium" tone="strong">
                      No comments from others:
                    </Text>{' '}
                    single-user workspace with no invites or multiplayer presence.
                  </ListItem>
                  <ListItem>
                    <Text weight="medium" tone="strong">
                      No CI previews:
                    </Text>{' '}
                    GitHub Actions cannot publish design systems or pull-request previews here.
                  </ListItem>
                </List>

                <Divider />

                <Stack gap={2}>
                  {daemons !== undefined && (
                    <StatusDot tone={viewerSyncActive ? 'success' : 'muted'} quiet>
                      {viewerSyncActive
                        ? 'Syncing project files to a local folder'
                        : 'Local folder sync is off'}
                    </StatusDot>
                  )}
                  {desktop ? (
                    <Row>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setHover(false)
                          void import('../lib/desktopBridge').then((m) =>
                            m.showJoinTeamServer(),
                          )
                        }}
                      >
                        Join a team server…
                      </Button>
                    </Row>
                  ) : (
                    <Text as="div" size="2xs" tone="tertiary" lineHeight="normal">
                      Deploy a team server when you need shared links, comments from teammates,
                      or CI previews.
                    </Text>
                  )}
                </Stack>
              </Stack>
            ) : (
              <Stack paddingY={3} paddingX={3.5} gap={2.5}>
                <Stack gap={1}>
                  <Row justify="between" gap={2}>
                    <Text as="div" size="xs" weight="semibold" lineHeight="normal">
                      Team mode
                    </Text>
                    {serverHost && (
                      <Text
                        as="div"
                        size="2xs"
                        mono
                        tone="tertiary"
                        truncate
                        maxWidth="12rem"
                      >
                        {serverHost}
                      </Text>
                    )}
                  </Row>
                  <Text as="div" size="xs" tone="secondary" lineHeight="normal">
                    Connected to a shared workspace server:
                  </Text>
                </Stack>

                <List size="xs" tone="secondary" gap={1.5}>
                  <ListItem>
                    <Text weight="medium" tone="strong">
                      Shareable links:
                    </Text>{' '}
                    anyone with a Play link can open interactive prototypes in their browser.
                  </ListItem>
                  <ListItem>
                    <Text weight="medium" tone="strong">
                      Multiplayer &amp; comments:
                    </Text>{' '}
                    invite teammates, see live presence, and leave comments on states.
                  </ListItem>
                  <ListItem>
                    <Text weight="medium" tone="strong">
                      CI &amp; PR previews:
                    </Text>{' '}
                    publish design-system updates and pull-request previews from GitHub Actions.
                  </ListItem>
                </List>

                {daemons !== undefined && (
                  <>
                    <Divider />
                    {daemonList.length > 0 ? (
                      <Stack gap={1.5}>
                        <Text as="div" size="2xs" tone="tertiary">
                          {daemonList.length === 1
                            ? 'Folder sync active on 1 computer'
                            : `Folder sync active on ${daemonList.length} computers`}
                        </Text>
                        <List marker="none" gap={0} size="xs">
                          {daemonList.map((d) => (
                            <ListItem key={d.sessionId}>
                              <Row gap={2} paddingY={0.5}>
                                <StatusDot tone="success" />
                                <Text weight="medium" truncate>
                                  {d.name}
                                </Text>
                                {d.email && d.name !== d.email && (
                                  <Text tone="secondary" truncate>
                                    {d.email}
                                  </Text>
                                )}
                              </Row>
                            </ListItem>
                          ))}
                        </List>
                      </Stack>
                    ) : (
                      <Stack gap={1.5}>
                        <Text as="div" size="2xs" tone="tertiary" lineHeight="normal">
                          Optional: sign in to this server, then mirror projects to a local
                          folder for coding agents:
                        </Text>
                        <CodeBlock wrap>
                          {`statecraft login --server ${cfg.editorOrigin ?? window.location.origin}\nstatecraft sync ~/Statecraft`}
                        </CodeBlock>
                      </Stack>
                    )}
                  </>
                )}
              </Stack>
            )}
          </PopoverSurface>
        </Stack>
      )}
    </Stack>
  )
}
