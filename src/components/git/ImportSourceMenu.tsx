import React from 'react';
import { ChevronDownIcon } from '@radix-ui/react-icons';
import { Button, MenuItem, MenuLabel, MenuSeparator, Popover, Stack } from '../../ui';
import {
  IMPORT_SOURCE_LABEL,
  importSourceMark,
  useImportSources,
  type ImportSource,
} from './importSources';

// Import-source popover anchored to an "Import" or "Change" button so the
// source is chosen before the import form opens. Unconnected hosts remain
// selectable (picking one opens the connect prompt). Callers may append
// non-git entries via `extraGroup` while keeping `ImportSource` a code-host union.

const MENU_WIDTH = 330;

/** A row the caller supplies, for an import that isn't a git source. */
export interface ExtraImportRow {
  key: string;
  label: string;
  status: string;
  mark: React.ReactNode;
  disabled?: boolean;
  onPick: () => void;
}

export interface ExtraImportGroup {
  eyebrow: string;
  rows: ExtraImportRow[];
}

/**
 * The menu as a `Popover` anchored to `trigger`. Escape and outside-click come
 * from Radix, so there is no backdrop to manage.
 */
export const ImportSourceMenu: React.FC<{
  /** The button that opens the menu. It receives the ref. */
  trigger: React.ReactElement;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Which way the popover opens. Page-level buttons drop down. */
  placement?: 'up' | 'down';
  /** Which edge it aligns to. */
  align?: 'left' | 'right';
  /** Appended below the code sources, under its own eyebrow. */
  extraGroup?: ExtraImportGroup;
  onPick: (source: ImportSource) => void;
}> = ({ trigger, open, onOpenChange, placement = 'down', align = 'right', extraGroup, onPick }) => {
  const { rows } = useImportSources();

  return (
    <Popover
      trigger={trigger}
      open={open}
      onOpenChange={onOpenChange}
      side={placement === 'up' ? 'top' : 'bottom'}
      align={align === 'right' ? 'end' : 'start'}
      sideOffset={6}
      width={MENU_WIDTH}
      label="Import sources"
    >
      <Stack role="menu" aria-label="Import sources">
        <MenuLabel>Import from</MenuLabel>

        {/* One row renderer for both groups. Label and status are passed in
            rather than looked up, so a caller-supplied row is the same object
            as a source row — `HandoffMenu`'s destination rows are the same
            call, made for the same reason. */}
        {rows.map((row) => (
          <MenuItem
            key={row.source}
            icon={importSourceMark(row.source)}
            description={row.status}
            disabled={row.disabled}
            onClick={() => onPick(row.source)}
          >
            {IMPORT_SOURCE_LABEL[row.source]}
          </MenuItem>
        ))}

        {extraGroup && extraGroup.rows.length > 0 ? (
          <>
            <MenuSeparator />
            <MenuLabel>{extraGroup.eyebrow}</MenuLabel>
            {extraGroup.rows.map((row) => (
              <MenuItem
                key={row.key}
                icon={row.mark}
                description={row.status}
                disabled={row.disabled}
                onClick={row.onPick}
              >
                {row.label}
              </MenuItem>
            ))}
          </>
        ) : null}
      </Stack>
    </Popover>
  );
};

/**
 * The trigger and its popover together, for a page-level "start an import"
 * button. Owns the open state, so callers stay a one-liner.
 */
export const ImportSourceMenuButton: React.FC<{
  label: string;
  variant?: 'primary' | 'secondary';
  size?: 'regular' | 'sm';
  disabled?: boolean;
  title?: string;
  align?: 'left' | 'right';
  extraGroup?: ExtraImportGroup;
  onPick: (source: ImportSource) => void;
}> = ({
  label,
  variant = 'secondary',
  size = 'regular',
  disabled,
  title,
  align = 'right',
  extraGroup,
  onPick,
}) => {
  const [open, setOpen] = React.useState(false);

  return (
    <ImportSourceMenu
      open={open}
      onOpenChange={setOpen}
      align={align}
      extraGroup={extraGroup}
      onPick={(source) => {
        setOpen(false);
        onPick(source);
      }}
      trigger={
        <Button
          variant={variant}
          size={size}
          disabled={disabled}
          title={title}
          aria-haspopup="menu"
          aria-expanded={open}
        >
          {label}
          {/* The label alone gave no sign there was a menu behind it — which is
              how "Import from Figma" came to sit beside it as a second button. */}
          <ChevronDownIcon />
        </Button>
      }
    />
  );
};
