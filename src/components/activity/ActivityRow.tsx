import { Link } from '@tanstack/react-router';
import { Avatar, Button, IconTile, Row, Stack, StatusDot, TableCell, TableRow, Text } from '../../ui';
import type { Id } from '../../../backend/_generated/dataModel';
import { runtimeConfig } from '../../lib/runtimeConfig';
import type {
  ActivityBucket,
  ActivityItem,
  ActivityKind,
} from '../../../backend/activity';

// The six-column desktop grid the mock uses:
//   tile | title+subtitle | eyebrow | status | cta | who
export const ACTIVITY_GRID =
  '40px minmax(0, 1fr) 172px 156px 150px 120px';

// Narrow: tile | title, status and time stacked.
export const ACTIVITY_GRID_NARROW = '36px minmax(0, 1fr)';

const RUN_ROUTE: Record<ActivityKind, string> = {
  'journey-import': '/w/$workspaceId/journey-import/$runId',
  'ds-import': '/w/$workspaceId/design-system-import/$runId',
  'figma-import': '/w/$workspaceId/figma-import/$runId',
  trace: '/w/$workspaceId/trace/$runId',
  proposal: '/w/$workspaceId/proposal/$runId',
  export: '/w/$workspaceId/export/$runId',
  'component-import': '/w/$workspaceId/component-import/$runId',
  'preview-build': '/w/$workspaceId/preview-build/$runId',
};

function relativeTime(ms: number): string {
  const diff = Date.now() - ms;
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  if (days === 1) return 'Yesterday';
  return `${days} days ago`;
}

function KindIcon({ kind }: { kind: ActivityKind }) {
  const common = {
    width: 17,
    height: 17,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  switch (kind) {
    case 'export':
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="2.4" />
          <circle cx="6" cy="18" r="2.4" />
          <path d="M6 8.5v7" />
          <circle cx="18" cy="18" r="2.4" />
          <path d="M18 15.5V10a3 3 0 0 0-3-3h-3" />
          <path d="M12.5 4.5L10 7l2.5 2.5" />
        </svg>
      );
    case 'journey-import':
      return (
        <svg {...common}>
          <path d="M12 3v10" />
          <path d="M8 9l4 4 4-4" />
          <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
        </svg>
      );
    case 'ds-import':
      return (
        <svg {...common} strokeWidth={1.7}>
          <rect x="3.5" y="3.5" width="7" height="7" rx="1.4" />
          <rect x="13.5" y="3.5" width="7" height="7" rx="1.4" />
          <rect x="3.5" y="13.5" width="7" height="7" rx="1.4" />
          <rect x="13.5" y="13.5" width="7" height="7" rx="1.4" />
        </svg>
      );
    // Figma's own silhouette reduced to strokes — three stacked lozenges with
    // the circle bottom-right. Instantly identifiable, and at 17px it reads
    // apart from ds-import's 2×2 grid and trace's viewfinder corners.
    case 'figma-import':
      return (
        <svg {...common} strokeWidth={1.7}>
          <path d="M8.5 3.5h3.5v5H8.5a2.5 2.5 0 0 1 0-5z" />
          <path d="M12 3.5h3.5a2.5 2.5 0 0 1 0 5H12z" />
          <path d="M8.5 8.5H12v5H8.5a2.5 2.5 0 0 1 0-5z" />
          <path d="M8.5 13.5H12v3a2.5 2.5 0 1 1-3.5-3z" />
          <circle cx="17" cy="11" r="2.5" />
        </svg>
      );
    // Viewfinder corners — "framing a region of a page". Deliberately not a
    // filled square, so it reads apart from ds-import's 2×2 grid at 17px.
    case 'trace':
      return (
        <svg {...common}>
          <path d="M4 9V5.6A1.6 1.6 0 0 1 5.6 4H9" />
          <path d="M15 4h3.4A1.6 1.6 0 0 1 20 5.6V9" />
          <path d="M20 15v3.4a1.6 1.6 0 0 1-1.6 1.6H15" />
          <path d="M9 20H5.6A1.6 1.6 0 0 1 4 18.4V15" />
          <path d="M8.5 12h7" />
        </svg>
      );
    // A component being opened up — the square with a corner lifted, distinct
    // from ds-import's 2x2 grid and trace's viewfinder at 17px.
    case 'component-import':
      return (
        <svg {...common}>
          <path d="M4 4h9v9H4z" />
          <path d="M13 13h7v7h-7z" />
          <path d="M13 8h4M15 6v4" />
        </svg>
      );
    // Layered sheets — the built bundle standing in front of the live one.
    case 'preview-build':
      return (
        <svg {...common}>
          <rect x="3.5" y="3.5" width="12" height="12" rx="1.6" />
          <path d="M8.5 20.5h10a2 2 0 0 0 2-2v-10" />
        </svg>
      );
    case 'proposal':
    default:
      return (
        <svg {...common}>
          <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 3v5h5" />
          <path d="M8 13h8M8 17h5" />
        </svg>
      );
  }
}

const STATUS_TONE: Record<ActivityBucket, 'neutral' | 'muted' | 'success' | 'warning' | 'error' | 'accent'> = {
  running: 'warning',
  awaiting: 'accent',
  done: 'success',
  failed: 'error',
  cancelled: 'muted',
};

function StatusChip({ item }: { item: ActivityItem }) {
  return (
    <StatusDot tone={STATUS_TONE[item.bucket]} emphasis={item.bucket === 'awaiting'} quiet={item.bucket === 'running'}>
      {item.statusLabel}
    </StatusDot>
  );
}

function Cta({ item }: { item: ActivityItem }) {
  // Empty means "no next action to preview" — a terminally-cancelled run has
  // nothing to offer, so leave the column blank rather than an empty span.
  if (!item.cta) return null;
  if (item.bucket === 'awaiting') {
    return (
      <Button asChild variant="primary" size="sm">
        <span>{item.cta}</span>
      </Button>
    );
  }
  return (
    <Text
      as="div"
      size="sm"
      tone={item.bucket === 'done' ? 'accent' : 'secondary'}
      weight="medium"
      truncate
    >
      {item.cta}
    </Text>
  );
}

function tileTone(item: ActivityItem): 'neutral' | 'accent' | 'muted' {
  if (item.bucket === 'cancelled') return 'muted';
  if (item.direction === 'out') return 'accent';
  return 'neutral';
}

export function ActivityRow({
  item,
  workspaceId,
  narrow,
}: {
  item: ActivityItem;
  workspaceId: Id<'workspaces'>;
  narrow: boolean;
}) {
  const rowTone =
    item.bucket === 'awaiting' ? 'accent' : item.bucket === 'cancelled' ? 'muted' : 'neutral';

  const tile = (
    <IconTile size={36} tone={tileTone(item)}>
      <KindIcon kind={item.kind} />
    </IconTile>
  );

  const titleRow = (
    <Row gap={2} align="baseline">
      <Text weight="medium" tight truncate>
        {item.title}
      </Text>
      <Text
        size="xs"
        tone={item.bucket === 'failed' ? 'error' : 'secondary'}
        truncate
      >
        {item.subtitle}
      </Text>
    </Row>
  );

  if (narrow) {
    return (
      <TableRow asChild tone={rowTone}>
        <Link to={RUN_ROUTE[item.kind]} params={{ workspaceId, runId: item.id }}>
          <TableCell>{tile}</TableCell>
          <TableCell>
            <Stack gap={1}>
              {titleRow}
              <Row gap={2}>
                <StatusChip item={item} />
                <Text size="xs" tone="secondary">·</Text>
                <Text size="xs" tone="secondary" truncate>
                  {relativeTime(item.createdAt)}
                </Text>
              </Row>
            </Stack>
          </TableCell>
        </Link>
      </TableRow>
    );
  }

  return (
    <TableRow asChild tone={rowTone}>
      <Link to={RUN_ROUTE[item.kind]} params={{ workspaceId, runId: item.id }}>
        <TableCell>{tile}</TableCell>
        <TableCell>{titleRow}</TableCell>
        <TableCell>
          <Text as="div" size="xs" weight="medium" tone="secondary" truncate>
            {item.eyebrow}
          </Text>
        </TableCell>
        <TableCell>
          <StatusChip item={item} />
        </TableCell>
        <TableCell>
          <Cta item={item} />
        </TableCell>
        <TableCell align="end">
          <Row gap={2}>
            {/* Local mode has one user, so the author is always the viewer. */}
            {!runtimeConfig().localMode && (
              <Avatar
                name={item.authorName}
                email={item.authorEmail}
                imageUrl={item.authorImageUrl}
                size={20}
              />
            )}
            <Text size="xs" tone="secondary" truncate>
              {relativeTime(item.createdAt)}
            </Text>
          </Row>
        </TableCell>
      </Link>
    </TableRow>
  );
}
