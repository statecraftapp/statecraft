// Shared "⋮ More actions" kebab menu for design-system list rows. Used by both
// the cloud "Your design systems" / "Installed from gallery" rows
// (`DesignSystemsRoute` → `CustomRowItem`) and the desktop "On this Mac" rows
// (`OnThisMacDesignSystems`), so the two lists share one interaction model: a
// clickable row that opens the DS preview, with every other action tucked
// behind this menu. Extracting it keeps them from drifting apart (issue #221).

import { useState, type ReactNode } from "react";
import { IconButton, MenuItem, MenuSeparator, Popover, Stack } from "../ui";

export function RowMenuItem({
  label,
  danger,
  disabled,
  title,
  onClick,
}: {
  label: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
}) {
  return (
    <MenuItem
      tone={danger ? "danger" : "neutral"}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      {label}
    </MenuItem>
  );
}

export function RowMenuDivider() {
  return <MenuSeparator />;
}

// The kebab trigger + dropdown. `children` is a render-prop receiving `close`
// so each item can dismiss the menu after firing its action. The wrapper stops
// click propagation so opening the menu / picking an item never triggers the
// row's own onClick (which navigates to the preview). React events bubble
// through the popover's portal, so the wrapper still catches clicks inside it.
// The panel mounts only while open.
export function RowActionsMenu({
  width = 210,
  children,
}: {
  width?: number;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Stack noShrink onClick={(e) => e.stopPropagation()}>
      <Popover
        open={open}
        onOpenChange={setOpen}
        width={width}
        label="More actions"
        trigger={
          <IconButton label="More actions">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <circle cx="8" cy="3" r="1.4" />
              <circle cx="8" cy="8" r="1.4" />
              <circle cx="8" cy="13" r="1.4" />
            </svg>
          </IconButton>
        }
      >
        <div role="menu">{children(() => setOpen(false))}</div>
      </Popover>
    </Stack>
  );
}
