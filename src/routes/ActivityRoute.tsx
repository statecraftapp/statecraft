import { useMemo, useState } from 'react';
import { useQuery } from '../../server/runtime/react';
import { useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import type { ActivityItem } from '../../backend/activity';
import { AppShell } from '../components/AppShell';
import {
  ACTIVITY_GRID,
  ACTIVITY_GRID_NARROW,
  ActivityRow,
} from '../components/activity/ActivityRow';
import { useIsNarrow } from '../hooks/useMediaQuery';
import {
  Card, Eyebrow, Page, PageHeader, Row, SegmentedControl, Stack, Table, Text,
} from '../ui';

type Segment = 'all' | 'in' | 'out';

const SEGMENTS: { id: Segment; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'in', label: 'Imports' },
  { id: 'out', label: 'Exports' },
];

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

// Bucket items into Today / Yesterday / Earlier by local calendar day. Items
// arrive already sorted newest-first from the backend, so each group stays
// ordered without a re-sort.
function groupByDay(items: ActivityItem[]) {
  const todayStart = startOfDay(new Date());
  const yesterdayStart = todayStart - 86_400_000;
  const today: ActivityItem[] = [];
  const yesterday: ActivityItem[] = [];
  const earlier: ActivityItem[] = [];
  for (const it of items) {
    if (it.createdAt >= todayStart) today.push(it);
    else if (it.createdAt >= yesterdayStart) yesterday.push(it);
    else earlier.push(it);
  }
  return [
    { key: 'today', label: 'Today', items: today },
    { key: 'yesterday', label: 'Yesterday', items: yesterday },
    { key: 'earlier', label: 'Earlier', items: earlier },
  ].filter((g) => g.items.length > 0);
}

export function ActivityRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/activity' });
  const wsId = workspaceId as Id<'workspaces'>;
  const isNarrow = useIsNarrow();
  const [segment, setSegment] = useState<Segment>('all');

  const data = useQuery(api.activity.listWorkspaceActivity, { workspaceId: wsId });
  const items = data?.items;

  const filtered = useMemo(() => {
    if (!items) return [];
    if (segment === 'all') return items;
    return items.filter((i) => i.direction === segment);
  }, [items, segment]);

  const groups = useMemo(() => groupByDay(filtered), [filtered]);

  return (
    <AppShell>
      <Page>
        <PageHeader spaceBelow={6}
          title="Activity"
          description="All the imports and exports in and out of this workspace."
        />

        <Stack gap={6}>
          {/* Segmented All / Imports / Exports filter */}
          <Row gap={3}>
            <SegmentedControl
              label="Filter activity by direction"
              value={segment}
              options={SEGMENTS.map((s) => ({ value: s.id, label: s.label }))}
              onChange={setSegment}
            />
          </Row>

          {items === undefined ? (
            <Stack paddingY={6}>
              <Text size="sm" tone="secondary">Loading activity…</Text>
            </Stack>
          ) : groups.length === 0 ? (
            <EmptyState segment={segment} />
          ) : (
            <Stack gap={6} paddingY={6}>
              {groups.map((g) => (
                <Stack key={g.key} gap={1}>
                  <Stack paddingX={2}>
                    <Eyebrow tone="tertiary">{g.label}</Eyebrow>
                  </Stack>
                  <Table
                    columns={isNarrow ? ACTIVITY_GRID_NARROW : ACTIVITY_GRID}
                    label={g.label}
                  >
                    {g.items.map((it) => (
                      <ActivityRow
                        key={it.id}
                        item={it}
                        workspaceId={wsId}
                        narrow={isNarrow}
                      />
                    ))}
                  </Table>
                </Stack>
              ))}
            </Stack>
          )}
        </Stack>
      </Page>
    </AppShell>
  );
}

function EmptyState({ segment }: { segment: Segment }) {
  const noun =
    segment === 'in' ? 'imports' : segment === 'out' ? 'exports' : 'activity';
  return (
    <Card tone="dashed" padding={10}>
      <Stack gap={2} align="center">
        <Text as="div" size="md" tone="secondary" align="center">
          No {noun} yet.
        </Text>
        <Text as="div" size="base" tone="secondary" align="center" maxWidth={420}>
          Journey imports, design-system imports, traces, proposals, and
          pull-request exports all show up here as they run.
        </Text>
      </Stack>
    </Card>
  );
}
