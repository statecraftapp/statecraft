import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useQuery } from 'convex/react'
import { api } from '../../convex/_generated/api'
import type { Id } from '../../convex/_generated/dataModel'
import { CodeBlock, List, ListItem, PopoverSurface, Row, Stack, StatusDot, Tag, Text } from '../ui'

type SyncIndicatorProps =
  | { kind: 'project'; projectId: Id<'projects'> | null }
  | { kind: 'workspace'; workspaceId: Id<'workspaces'> }

// Tooltip flips to right-anchored when the left-anchored default would
// overflow the viewport. Margin keeps it off the very edge.
const VIEWPORT_EDGE_MARGIN = 16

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

export function SyncIndicator(props: SyncIndicatorProps) {
  const projectArg =
    props.kind === 'project' && props.projectId ? { projectId: props.projectId } : 'skip'
  const workspaceArg =
    props.kind === 'workspace' ? { workspaceId: props.workspaceId } : 'skip'

  const projectDaemons = useQuery(api.attendance.daemonsForProject, projectArg)
  const workspaceDaemons = useQuery(api.attendance.daemonsForWorkspace, workspaceArg)
  const daemons = props.kind === 'project' ? projectDaemons : workspaceDaemons

  const me = useQuery(api.users.me)
  const [hover, setHover] = useState(false)
  const syncedTip = useTooltipAlignment(hover, 224) // 14rem ≈ 224px min width
  const disabledTip = useTooltipAlignment(hover, 320) // 20rem ≈ 320px fixed width

  if (props.kind === 'project' && !props.projectId) return null
  if (daemons === undefined || me === undefined) return null
  if (me === null) return null

  const myDaemons = daemons.filter((d) => d.userId === me._id)
  const mySyncActive = myDaemons.length > 0

  if (mySyncActive) {
    const count = daemons.length
    return (
      <Stack
        ref={syncedTip.anchorRef}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        style={{ position: 'relative' }}
      >
        <Tag outline>
          <StatusDot tone="success">
            Synced
            {count > 1 && <Text tone="tertiary">&middot; {count}</Text>}
          </StatusDot>
        </Tag>
        {hover && (
          <Stack style={tipPosition(syncedTip.alignRight)}>
            <PopoverSurface width="max-content">
              <Stack minWidth="14rem" gap={1.5}>
                <Text as="div" size="xs" tone="secondary">
                  {count === 1
                    ? 'Synced to 1 computer'
                    : `Synced to ${count} computers`}
                </Text>
                <List marker="none" gap={0} size="xs">
                  {daemons.map((d) => (
                    <ListItem key={d.sessionId}>
                      <Row gap={2} paddingY={0.5}>
                        <StatusDot tone="success" />
                        <Text weight="medium">{d.name}</Text>
                        {d.email && d.name !== d.email && (
                          <Text tone="secondary">{d.email}</Text>
                        )}
                      </Row>
                    </ListItem>
                  ))}
                </List>
              </Stack>
            </PopoverSurface>
          </Stack>
        )}
      </Stack>
    )
  }

  return (
    <Stack
      ref={disabledTip.anchorRef}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ position: 'relative' }}
    >
      <Tag outline>
        <StatusDot tone="warning" quiet>Local sync disabled</StatusDot>
      </Tag>
      {hover && (
        <Stack style={tipPosition(disabledTip.alignRight, true)}>
          <PopoverSurface flush width="20rem">
            <Stack paddingY={3} paddingX={3.5} gap={2.5} align="start">
              <Stack gap={1.5}>
                <Text as="div" size="xs" weight="semibold" lineHeight="normal">
                  Local sync disabled
                </Text>
                <Text as="div" size="xs" tone="secondary" lineHeight="normal">
                  Your project changes are not being written to your computer.
                  To write them to a folder, run this in a terminal, or open the
                  desktop app.
                </Text>
              </Stack>
              <CodeBlock wrap>statecraft sync ~/Statecraft</CodeBlock>
            </Stack>
          </PopoverSurface>
        </Stack>
      )}
    </Stack>
  )
}
