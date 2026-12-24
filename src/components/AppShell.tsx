import { Fragment, ReactNode, useRef, useState } from 'react';
import { runtimeConfig } from '../lib/runtimeConfig';
import { Link, useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import { useMutation, useQuery } from '../../server/runtime/react';
import { useUnifiedSignOut } from '../lib/useUnifiedSignOut';
import { isDesktop } from '../lib/desktop';
import { localSettingsLabel } from '../lib/localMachine';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { useIsNarrow } from '../hooks/useMediaQuery';
import { useErrorState } from '../hooks/useErrorState';
import { ErrorBanner } from './ErrorBanner';
import type { FunctionReturnType } from '../../server/runtime/server';
import { SyncIndicator } from '../collab/SyncIndicator';
import {
  AccountAvatar,
  Badge,
  Button,
  CountBadge,
  Divider,
  IconButton,
  Input,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  Popover,
  TextLink,
  Row,
  ShellLogo,
  ShellNavBar,
  Stack,
  StatusDot,
  TabLink,
  TabLinks,
  TabStrip,
  Text,
  TopBar,
  WorkspaceChip,
} from '../ui';

// A single crumb in the detail-chrome breadcrumb trail. `to` is a fully
// resolved path string (e.g. `/w/<id>/design-systems`); the last crumb is
// rendered as plain text regardless of `to`.
export type BreadcrumbItem = { label: string; to?: string };

interface AppShellProps {
  children: ReactNode;
  // 'tabs' (default) shows the section-nav tabs; 'detail' replaces them with a
  // breadcrumb trail for drill-in pages (DS detail, run screens, account root);
  // 'minimal' keeps only the workspace switcher, the user menu, and the bell
  // when there is a notification.
  //
  // 'minimal' exists for first use (`FirstUseShell`), which runs before the
  // workspace has a design system. Every section behind those tabs renders
  // nothing yet, so offering them advertises a product the user can't reach.
  // It deliberately keeps the switcher and the user menu, because without them
  // a new workspace leaves no way back to the workspaces that do work and no
  // way to sign out.
  chrome?: 'tabs' | 'detail' | 'minimal';
  breadcrumb?: BreadcrumbItem[];
}

type NavTab = 'projects' | 'members' | 'design-systems' | 'activity' | 'settings';

export function AppShell({ children, chrome = 'tabs', breadcrumb }: AppShellProps) {
  const minimal = chrome === 'minimal';
  const { workspaceId } = useParams({ strict: false }) as { workspaceId?: string };
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  // Custom design systems are resolved by WorkspaceLayout (router.tsx), which
  // wraps every workspace route, not just the ones that mount AppShell.

  const activeTab: NavTab = pathname.endsWith('/members')
    ? 'members'
    : // Matches the list (/design-systems), any detail page, and the DS-import
      // run route (/design-system-import/<id>): all belong under this tab.
      pathname.includes('/design-system')
      ? 'design-systems'
      : pathname.endsWith('/activity')
        ? 'activity'
        : pathname.endsWith('/settings')
          ? 'settings'
          : 'projects';

  const isNarrow = useIsNarrow();

  return (
    <Stack minHeight="100vh">
      <TopBar
        narrow={isNarrow}
        end={
          <>
            {!minimal && workspaceId && (
              <SyncIndicator
                kind="workspace"
                workspaceId={workspaceId as Id<'workspaces'>}
              />
            )}
            <NotificationBell hideWhenEmpty={minimal || runtimeConfig().localMode} />
            <UserMenu />
          </>
        }
      >
        <ShellLogo />
        {/* The narrow-screen hamburger exists to hold the section tabs, so
            'minimal' has nothing to put in it and shows the switcher instead. */}
        {isNarrow && !minimal ? (
          workspaceId ? (
            <MobileNavMenu workspaceId={workspaceId} activeTab={activeTab} />
          ) : (
            <WorkspaceSwitcher currentId={workspaceId} />
          )
        ) : (
          <>
            <WorkspaceSwitcher currentId={workspaceId} />
            {chrome === 'detail' && breadcrumb && breadcrumb.length > 0 && (
              <WorkspaceBreadcrumb items={breadcrumb} />
            )}
          </>
        )}
      </TopBar>
      {/* Section tabs live in their own row below the top bar (redesign). On
          narrow screens the tabs collapse into MobileNavMenu's sheet instead. */}
      {chrome === 'tabs' && workspaceId && !isNarrow && (
        <WorkspaceNav workspaceId={workspaceId} activeTab={activeTab} />
      )}
      <Stack as="main" grow minHeight={0}>
        {children}
      </Stack>
    </Stack>
  );
}

// Narrow-screen header: a hamburger button that opens a sheet containing the
// workspace switcher and the vertical nav links.
function MobileNavMenu({
  workspaceId,
  activeTab,
}: {
  workspaceId: string;
  activeTab: NavTab;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="start"
      sideOffset={8}
      width="15rem"
      label="Menu"
      trigger={
        <IconButton label="Menu" active={open}>
          <Text size="lg" lineHeight="none">
            {open ? '✕' : '☰'}
          </Text>
        </IconButton>
      }
    >
      <Stack gap={3}>
        <WorkspaceSwitcher currentId={workspaceId} />
        <WorkspaceNav
          workspaceId={workspaceId}
          activeTab={activeTab}
          vertical
          onNavigate={() => setOpen(false)}
        />
      </Stack>
    </Popover>
  );
}

function WorkspaceSwitcher({ currentId }: { currentId: string | undefined }) {
  const workspaces = useQuery(api.workspaces.list);
  // Server admins reach the server's settings from here, the menu that already
  // spans every workspace on the server.
  const serverAdmin = useQuery(api.serverSetup.viewer, runtimeConfig().localMode ? 'skip' : {});
  const createWorkspace = useMutation(api.workspaces.create);
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const wasOpenRef = useRef(false);
  // The panel hangs from the whole name + chevron group, not from the chevron.
  const anchorRef = useRef<HTMLElement>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const createErr = useErrorState();

  const current = workspaces?.find((w) => w._id === currentId);
  const currentInitial = (current?.name ?? '?').charAt(0).toUpperCase();

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    createErr.clearError();
    try {
      const id = await createWorkspace({ name: trimmed });
      setCreating(false);
      setNewName('');
      setOpen(false);
      navigate({ to: '/w/$workspaceId', params: { workspaceId: id } });
    } catch (err) {
      createErr.handleError(err, 'Create failed');
    }
  };

  return (
    <Row ref={anchorRef}>
      {/* The name goes to the workspace's Projects page; only the chevron opens
          the switcher. With no workspace in scope there's nowhere to go, so the
          label falls back to opening the menu itself. */}
      <Button
        variant="ghost"
        size="sm"
        // Radix closes the switcher on pointer-down outside it, which this button
        // is. Remember whether it was open before that, so the click toggles
        // rather than closing and immediately reopening.
        onPointerDown={() => {
          wasOpenRef.current = open;
        }}
        onClick={() => {
          if (currentId) {
            navigate({ to: '/w/$workspaceId', params: { workspaceId: currentId as Id<'workspaces'> } });
          } else {
            setOpen(!wasOpenRef.current);
          }
        }}
        aria-expanded={currentId ? undefined : open}
      >
        {current && <WorkspaceChip size="sm" current>{currentInitial}</WorkspaceChip>}
        <Text size="base" weight="medium" tone="primary">
          {current?.name ?? 'Workspaces'}
        </Text>
      </Button>
      <Popover
        open={open}
        onOpenChange={setOpen}
        align="start"
        sideOffset={6}
        width={288}
        anchorRef={anchorRef}
        label="Switch workspace"
        trigger={
          <IconButton label="Switch workspace" size="sm" active={open}>
            <Text size="xs" lineHeight="none">
              ▾
            </Text>
          </IconButton>
        }
      >
        <MenuLabel>Switch workspace</MenuLabel>
        <Stack scroll maxHeight="min(60vh, 440px)">
          {(workspaces ?? []).map((w) => {
            const isCurrent = w._id === currentId;
            const role = w.role ? w.role.charAt(0).toUpperCase() + w.role.slice(1) : w.role;
            return (
              <MenuItem
                key={w._id}
                onClick={() => {
                  setOpen(false);
                  navigate({ to: '/w/$workspaceId', params: { workspaceId: w._id } });
                }}
                // The current workspace keeps the row's hover fill.
                data-highlighted={isCurrent ? '' : undefined}
                icon={<WorkspaceChip current={isCurrent}>{(w.name ?? '?').charAt(0).toUpperCase()}</WorkspaceChip>}
                description={runtimeConfig().localMode ? undefined : role}
                trailing={
                  isCurrent ? (
                    <Text aria-hidden tone="accent" size="base">
                      ✓
                    </Text>
                  ) : undefined
                }
              >
                <Text weight="medium" truncate>
                  {w.name}
                </Text>
              </MenuItem>
            );
          })}
        </Stack>
        <MenuSeparator />
        {creating ? (
          <Stack as="form" onSubmit={handleCreate} padding={1} gap={2}>
            <Stack gap={1.5}>
              <Input
                autoFocus
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Workspace name"
              />
              <Row gap={1}>
                <Button
                  size="sm"
                  fullWidth
                  onClick={() => {
                    setCreating(false);
                    setNewName('');
                    createErr.clearError();
                  }}
                >
                  Cancel
                </Button>
                <Button type="submit" variant="primary" size="sm" fullWidth disabled={!newName.trim()}>
                  Create
                </Button>
              </Row>
            </Stack>
            {createErr.error && (
              <ErrorBanner error={createErr.error} onDismiss={createErr.clearError} compact />
            )}
          </Stack>
        ) : (
          <MenuItem
            tone="muted"
            onClick={() => setCreating(true)}
            icon={
              <Stack as="span" width={24} align="center" aria-hidden>
                +
              </Stack>
            }
          >
            New workspace
          </MenuItem>
        )}
        {serverAdmin?.isAdmin && (
          <>
            <MenuSeparator />
            <MenuItem
              tone="muted"
              onClick={() => {
                setOpen(false);
                navigate({ to: '/server' });
              }}
              icon={<Stack as="span" width={24} aria-hidden />}
            >
              Server setup
            </MenuItem>
          </>
        )}
      </Popover>
    </Row>
  );
}

const NAV_ITEMS = [
  { tab: 'projects', label: 'Projects', to: '/w/$workspaceId' },
  { tab: 'design-systems', label: 'Design systems', to: '/w/$workspaceId/design-systems' },
  { tab: 'members', label: 'Members', to: '/w/$workspaceId/members' },
  { tab: 'activity', label: 'Activity', to: '/w/$workspaceId/activity' },
  { tab: 'settings', label: 'Settings', to: '/w/$workspaceId/settings' },
] as const satisfies ReadonlyArray<{ tab: NavTab; label: string; to: string }>;

// On one machine there is nobody to invite, so Members is not offered.
function navItems() {
  return runtimeConfig().localMode ? NAV_ITEMS.filter((i) => i.tab !== 'members') : NAV_ITEMS;
}

function WorkspaceNav({
  workspaceId,
  activeTab,
  vertical = false,
  onNavigate,
}: {
  workspaceId: string;
  activeTab: NavTab;
  vertical?: boolean;
  onNavigate?: () => void;
}) {
  const params = { workspaceId: workspaceId as Id<'workspaces'> };
  // Vertical (mobile sheet) is a menu list with the current section filled;
  // the horizontal row uses the underline-tab treatment.
  if (vertical) {
    return (
      <Stack as="nav" gap={1}>
        {navItems().map((item) => (
          <MenuItem
            key={item.tab}
            asChild
            role="link"
            data-highlighted={activeTab === item.tab ? '' : undefined}
          >
            <Link to={item.to} params={params} onClick={onNavigate}>
              {item.label}
            </Link>
          </MenuItem>
        ))}
      </Stack>
    );
  }
  return (
    <ShellNavBar>
      <TabStrip>
        <Stack paddingX={6}>
          <TabLinks size="nav">
            {navItems().map((item) => (
              <TabLink key={item.tab} active={activeTab === item.tab}>
                {/* Exact match for Projects: its path prefixes every other tab's,
                    and the router would otherwise mark it aria-current on them. */}
                <Link
                  to={item.to}
                  params={params}
                  activeOptions={item.tab === 'projects' ? { exact: true } : undefined}
                  onClick={onNavigate}
                >
                  {item.label}
                </Link>
              </TabLink>
            ))}
          </TabLinks>
        </Stack>
      </TabStrip>
    </ShellNavBar>
  );
}

// Detail-chrome breadcrumb trail, replacing the section tabs on drill-in pages.
// Non-last crumbs with a `to` are clickable; the last crumb is the current page.
function WorkspaceBreadcrumb({ items }: { items: BreadcrumbItem[] }) {
  const navigate = useNavigate();
  return (
    <Row as="nav" aria-label="Breadcrumb" gap={2}>
      {items.map((item, i) => {
        const isLast = i === items.length - 1;
        return (
          <Fragment key={i}>
            {i > 0 && (
              <Text aria-hidden size="base" tone="tertiary">
                /
              </Text>
            )}
            {item.to && !isLast ? (
              <Text size="base">
                <TextLink tone="subtle" asChild>
                  <button type="button" onClick={() => navigate({ to: item.to as string })}>
                    {item.label}
                  </button>
                </TextLink>
              </Text>
            ) : (
              <Text
                size="base"
                tone={isLast ? 'primary' : 'secondary'}
                weight={isLast ? 'medium' : 'regular'}
                truncate
              >
                {item.label}
              </Text>
            )}
          </Fragment>
        );
      })}
    </Row>
  );
}

type Notification = FunctionReturnType<typeof api.notifications.listRecent>[number];

/**
 * Most notifications come from other members, so first use and Local mode
 * usually have none. `hideWhenEmpty` leaves the bell out until there is one.
 */
function NotificationBell({ hideWhenEmpty }: { hideWhenEmpty: boolean }) {
  const unread = useQuery(api.notifications.unreadCount) ?? 0;
  const list = useQuery(api.notifications.listRecent);
  const markRead = useMutation(api.notifications.markRead);
  const markAllRead = useMutation(api.notifications.markAllRead);
  // Notification settings are about email, so they only exist where the server sends email.
  const serverOptions = useQuery(api.signInOptions.get, {});
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  const handleClick = async (n: Notification) => {
    setOpen(false);
    // Opened before the wait below, or the browser blocks it as a pop-up.
    const external = n.href.startsWith('https://');
    if (external) window.open(n.href, '_blank', 'noopener');
    if (!n.read) {
      try {
        await markRead({ id: n._id });
      } catch {
        // Ignore: navigation is the main action.
      }
    }
    if (!external) navigate({ to: n.href });
  };

  const handleMarkAll = async () => {
    try {
      await markAllRead({});
    } catch (err) {
      // Mark-all is a convenience, so log but don't block the user with a banner.
      console.error('[app error] markAllRead', err);
    }
  };

  if (hideWhenEmpty && !list?.length) return null;

  const bellActive = open || unread > 0;
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();
  const items = list ?? [];
  const todayItems = items.filter((n) => n._creationTime >= todayMs);
  const earlierItems = items.filter((n) => n._creationTime < todayMs);

  const renderRow = (n: Notification) => (
    <MenuItem
      key={n._id}
      onClick={() => handleClick(n)}
      icon={n.read ? <Stack as="span" width={6} /> : <StatusDot tone="accent" />}
      description={
        <Stack as="span" gap={0.5}>
          {n.body && <Text as="span" clamp={n.kind === 'upgrade' || n.kind === 'oldSync' ? undefined : 2}>{n.body}</Text>}
          <Text size="2xs" tone="tertiary">
            {formatRelative(n._creationTime)}
          </Text>
        </Stack>
      }
    >
      <Text size="sm" weight={n.read ? 'regular' : 'semibold'}>
        {n.title}
      </Text>
    </MenuItem>
  );

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      sideOffset={6}
      flush
      width={384}
      label="Notifications"
      trigger={
        <button
          title="Notifications"
          aria-label="Notifications"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 32,
            height: 32,
            borderRadius: '50%',
            border: `1px solid ${bellActive ? 'var(--accent)' : 'var(--line-soft)'}`,
            background: 'var(--ink-1)',
            color: bellActive ? 'var(--accent)' : 'var(--text-2)',
            cursor: 'pointer',
            position: 'relative',
            padding: 0,
          }}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
            <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </svg>
          {unread > 0 && (
            // Overlay geometry: the count sits on the bell's corner.
            <span aria-hidden style={{ position: 'absolute', top: -4, right: -4 }}>
              <CountBadge count={unread} active />
            </span>
          )}
        </button>
      }
    >
      <Row gap={2} paddingY={3} paddingX={4}>
        <Text as="strong" size="base" weight="semibold">
          Notifications
        </Text>
        {unread > 0 && <Badge tone="accent">{unread > 99 ? '99+' : unread} new</Badge>}
      </Row>
      <Divider />
      <Stack padding={1} scroll maxHeight={520}>
        {list === undefined && (
          <Stack paddingY={4} paddingX={3}>
            <Text size="sm" tone="secondary">
              Loading…
            </Text>
          </Stack>
        )}
        {list && items.length === 0 && (
          <Stack paddingY={6} paddingX={3}>
            <Text size="sm" tone="secondary" align="center">
              You're all caught up.
            </Text>
          </Stack>
        )}
        {todayItems.length > 0 && (
          <>
            <MenuLabel>Today</MenuLabel>
            {todayItems.map(renderRow)}
          </>
        )}
        {earlierItems.length > 0 && (
          <>
            <MenuLabel>Earlier</MenuLabel>
            {earlierItems.map(renderRow)}
          </>
        )}
      </Stack>
      <Divider />
      <Row justify="between" paddingY={2} paddingX={3}>
        <Button variant="link" size="sm" onClick={handleMarkAll} disabled={unread === 0}>
          Mark all read
        </Button>
        {serverOptions?.email === true && (
          <Button
            variant="link"
            size="sm"
            onClick={() => {
              setOpen(false);
              navigate({ to: '/account/profile' });
            }}
          >
            Email settings
          </Button>
        )}
      </Row>
    </Popover>
  );
}

function formatRelative(ts: number): string {
  const diff = Date.now() - ts;
  const s = Math.floor(diff / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ts).toLocaleDateString();
}

function UserMenu() {
  const me = useQuery(api.users.me);
  const signOut = useUnifiedSignOut();
  const [open, setOpen] = useState(false);

  const label = me?.name || me?.email || '…';
  const initial = (me?.name || me?.email || '?').charAt(0).toUpperCase();

  const close = () => setOpen(false);

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      sideOffset={6}
      width={256}
      label="Account"
      trigger={
        <button
          title={label}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 32,
            height: 32,
            borderRadius: '50%',
            border: '1px solid var(--line-soft)',
            background: 'var(--ink-1)',
            color: 'var(--text-0)',
            cursor: 'pointer',
            fontSize: 'var(--fs-base)',
            fontWeight: 'var(--fw-semibold)',
            position: 'relative',
            overflow: 'hidden',
            padding: 0,
          }}
        >
          {me?.imageUrl ? (
            <img
              src={me.imageUrl}
              alt=""
              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
            />
          ) : (
            initial
          )}
        </button>
      }
    >
      <Row gap={2.5} paddingX={2.5} paddingY={2}>
        <AccountAvatar imageUrl={me?.imageUrl} initial={initial} />
        <Stack>
          <Text size="base" weight="semibold" lineHeight="tight" truncate>
            {me?.name || '—'}
          </Text>
          {/* Local mode signs in a placeholder user whose email is not real. */}
          {me?.email && !runtimeConfig().localMode && (
            <Text size="xs" tone="tertiary" lineHeight="tight" truncate>
              {me.email}
            </Text>
          )}
        </Stack>
      </Row>

      <MenuSeparator />

      <MenuItem asChild>
        <Link to="/account/profile" onClick={close}>
          Profile
        </Link>
      </MenuItem>
      <MenuItem asChild>
        <Link to="/account/integrations" onClick={close}>
          Integrations
        </Link>
      </MenuItem>
      <MenuItem asChild>
        <Link to="/account/desktop" onClick={close}>
          {localSettingsLabel()}
        </Link>
      </MenuItem>

      {isDesktop() && runtimeConfig().localMode && (
        <>
          <MenuSeparator />
          <MenuItem
            onClick={() => {
              close();
              void import('../lib/desktopBridge').then((m) => m.showJoinTeamServer());
            }}
          >
            Join a team server…
          </MenuItem>
        </>
      )}

      {/* A local install signs straight back in, so Sign out would do nothing. */}
      {!runtimeConfig().localMode && (
        <>
          <MenuSeparator />
          <MenuItem
            tone="muted"
            onClick={() => {
              close();
              signOut();
            }}
          >
            Sign out
          </MenuItem>
        </>
      )}
    </Popover>
  );
}
