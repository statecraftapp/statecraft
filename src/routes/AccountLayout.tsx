import { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { AppShell } from '../components/AppShell';
import { canManageLocalMachine, localSettingsLabel } from '../lib/localMachine';
import { Stack, TabLink, TabLinks, TabStrip } from '../ui';

export type AccountTab = 'profile' | 'integrations' | 'desktop';

// Shared chrome for the account "parallel root" (user-global settings, not
// workspace-scoped). Renders AppShell in detail chrome (breadcrumb, no section
// tabs) plus a horizontal sub-tab nav. The /account/* routes keep their
// own URLs and each render their body inside <AccountLayout active="…">.
export function AccountLayout({
  active,
  children,
}: {
  active: AccountTab;
  children: ReactNode;
}) {
  return (
    <AppShell chrome="detail" breadcrumb={[{ label: 'Account' }]}>
      <Stack noShrink>
        <TabStrip>
          <Stack paddingX={6}>
            <TabLinks size="nav" label="Account sections">
              <AccountTabLink to="/account/profile" label="Profile" active={active === 'profile'} />
              <AccountTabLink
                to="/account/integrations"
                label="Integrations"
                active={active === 'integrations'}
              />
              {canManageLocalMachine() && (
                <AccountTabLink
                  to="/account/desktop"
                  label={localSettingsLabel()}
                  active={active === 'desktop'}
                />
              )}
            </TabLinks>
          </Stack>
        </TabStrip>
      </Stack>
      {children}
    </AppShell>
  );
}

function AccountTabLink({
  to,
  label,
  active,
}: {
  to: '/account/profile' | '/account/integrations' | '/account/desktop';
  label: string;
  active: boolean;
}) {
  return (
    <TabLink active={active}>
      <Link to={to}>{label}</Link>
    </TabLink>
  );
}
