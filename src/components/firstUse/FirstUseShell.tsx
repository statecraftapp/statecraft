import type { ReactNode } from 'react';
import { AppShell } from '../AppShell';
import { FirstUseStep } from '../../ui/FirstUse/FirstUse';

/**
 * The frame every first-use screen sits in.
 *
 * `AppShell chrome="minimal"` rather than a header of its own. First use runs
 * before the workspace has a design system, so the section tabs, the disabled
 * Import button and the "New project" button would all be chrome for a product
 * the user cannot reach yet — but the workspace switcher and the user menu have
 * to stay. Without them, creating a second workspace drops you in here with no
 * route back to the workspaces you already had and no exit but the URL bar,
 * which is a trap rather than a focused screen.
 *
 * That is also why there is no Skip: the way out leads to a workspace that
 * already works, or out of the account, not to an empty Projects page.
 */
export function FirstUseShell({
  heading,
  lede,
  onBack,
  width = 560,
  children,
}: {
  /** Omit when the body carries its own — the library preview does. */
  heading?: string;
  lede?: ReactNode;
  onBack?: () => void;
  width?: number;
  children: ReactNode;
}) {
  return (
    <AppShell chrome="minimal">
      <FirstUseStep heading={heading} lede={lede} onBack={onBack} width={width}>
        {children}
      </FirstUseStep>
    </AppShell>
  );
}
