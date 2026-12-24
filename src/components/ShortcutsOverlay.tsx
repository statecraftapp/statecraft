import React from "react";
import { ModalShell } from "./ModalShell";
import { Row } from "../ui/Stack/Stack";
import { Text } from "../ui/Text/Text";
import { Kbd } from "../ui/Kbd/Kbd";
import { ShortcutGroup, ShortcutRow, ShortcutSheet } from "../ui/Editor/Panels";

/**
 * The keyboard-shortcut cheat sheet, opened with Cmd+/ or the ? button in the
 * status toolbar.
 *
 * This used to be a docs page (/docs/keyboard-shortcuts). A shortcut list is
 * the canonical thing you want *while your hands are on the keyboard*, not on
 * a marketing subdomain in another tab — the page existed only because the
 * editor had nowhere to put it.
 */

interface Shortcut {
  keys: string[];
  /** Rendered between key chips, e.g. "Alt" + "drag". */
  then?: string;
  action: string;
}

const GROUPS: { title: string; shortcuts: Shortcut[] }[] = [
  {
    title: "Elements",
    shortcuts: [
      { keys: ["Cmd", "C"], action: "Copy the selected element's JSX" },
      { keys: ["Cmd", "V"], action: "Paste as a sibling of the selection" },
      { keys: ["Delete"], action: "Delete the selection" },
      { keys: ["Shift"], then: "click", action: "Add to the selection" },
      {
        keys: ["Alt"],
        then: "drag",
        action: "Copy while dragging, instead of moving",
      },
      {
        keys: ["↑", "↓"],
        action: "Reorder within a vertical container",
      },
      {
        keys: ["←", "→"],
        action: "Reorder within a horizontal container",
      },
      { keys: ["Cmd", "G"], action: "Group the selection in a container" },
      { keys: ["Cmd", "Shift", "G"], action: "Group in a flex container" },
      { keys: ["Cmd", "Shift", "U"], action: "Ungroup" },
    ],
  },
  {
    title: "Frames",
    shortcuts: [
      { keys: ["Drag"], then: "a frame's name", action: "Move the frame" },
      {
        keys: ["Drag"],
        then: "on empty canvas",
        action: "Marquee-select every frame the box touches",
      },
      {
        keys: ["Shift"],
        then: "click a frame name",
        action: "Add or remove that frame from the selection",
      },
      { keys: ["Esc"], action: "Cancel a move or marquee" },
      {
        keys: ["Double-click"],
        action: "Step into a frame to edit its elements",
      },
    ],
  },
  {
    title: "Tools",
    shortcuts: [
      { keys: ["T"], action: "Text — then click a frame to add text" },
      { keys: ["D"], action: "Div — then click a frame to add a container" },
      { keys: ["Enter"], action: "Confirm an inline text edit" },
      {
        keys: ["Esc"],
        action: "Cancel an inline edit, or close a comment thread",
      },
      { keys: ["Cmd", "Enter"], action: "Submit a comment" },
    ],
  },
  {
    title: "View",
    shortcuts: [
      { keys: ["Cmd", "="], action: "Zoom in" },
      { keys: ["Cmd", "-"], action: "Zoom out" },
      { keys: ["Cmd", "0"], action: "Reset zoom to 100%" },
      { keys: ["Cmd", "1"], action: "Zoom to fit every frame" },
      { keys: ["Cmd"], then: "scroll", action: "Zoom at the cursor" },
      { keys: ["Space"], then: "drag", action: "Pan the canvas" },
      { keys: ["Cmd", "Z"], action: "Undo" },
      { keys: ["Cmd", "Shift", "Z"], action: "Redo" },
    ],
  },
];

const Keys: React.FC<{ shortcut: Shortcut }> = ({ shortcut }) => (
  <Row as="span" gap={1} wrap>
    {shortcut.keys.map((k) => (
      <Kbd key={k}>{k}</Kbd>
    ))}
    {shortcut.then && (
      <Text size="xs" tone="tertiary">
        {shortcut.then}
      </Text>
    )}
  </Row>
);

export const ShortcutsOverlay: React.FC<{ onClose: () => void }> = ({ onClose }) => (
  <ModalShell title="Keyboard shortcuts" onClose={onClose} width="min(720px, 92vw)">
    {/* ModalShell pads its header but hands `children` through raw, so the body
        owns its own padding — and its own scroll, since the shell caps at 85vh. */}
    <ShortcutSheet footnote="Cmd is Ctrl on Windows and Linux — both work everywhere.">
      {GROUPS.map((group) => (
        <ShortcutGroup key={group.title} title={group.title}>
          {group.shortcuts.map((s) => (
            <ShortcutRow
              key={`${group.title}-${s.action}`}
              keys={<Keys shortcut={s} />}
              action={s.action}
            />
          ))}
        </ShortcutGroup>
      ))}
    </ShortcutSheet>
  </ModalShell>
);
