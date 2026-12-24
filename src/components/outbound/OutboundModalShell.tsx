import type { ReactNode } from 'react';
import { Modal, Row, Stack, Text } from '../../ui';

// The outbound surfaces' dialog: Handoff, Trace, Connect a repository / folder.
// Composes the library `Modal`, which already keeps the footer fixed while only
// the body scrolls (a tall form, such as picking a Notion parent page, no longer
// pushes the primary button below the fold).
//
// What it adds is `footerNote`: a quiet left-aligned line, mirroring the import
// page's footer, that says what this action will and won't touch, next to the
// buttons that do it. `Modal`'s footer only right-aligns actions, so the note
// and the buttons are composed into it here.
export function OutboundModalShell({
  title,
  subtitle,
  onClose,
  children,
  footer,
  footerNote,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  footerNote?: ReactNode;
}) {
  return (
    <Modal
      variant="sheet"
      closeButton
      title={title}
      description={subtitle}
      onClose={onClose}
      width={560}
      footer={
        footer ? (
          <Row justify="between" gap={4} wrap width="100%">
            <Text size="xs" tone="secondary">
              {footerNote}
            </Text>
            {/* Grows into the rest of the line, so the buttons stay right-aligned
                when a long note wraps them onto a line of their own. */}
            <Row gap={2} justify="end" grow minWidth="max-content">
              {footer}
            </Row>
          </Row>
        ) : undefined
      }
    >
      <Stack gap={4}>{children}</Stack>
    </Modal>
  );
}
