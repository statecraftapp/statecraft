import React, { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { isDesktop } from "../../lib/desktop";
import type { Id } from "../../../backend/_generated/dataModel";
import { useDesignSystem } from "../../store/DesignSystemContext";
import type { OnboardingDsChoice } from "../../store/projectContextValue";
import { useErrorState } from "../../hooks/useErrorState";
import { Button, FieldLabel, Modal, Row, Select, Stack, Text } from "../../ui";
import { ErrorBanner } from "../ErrorBanner";
import { newProjectDesignSystemChoices } from '../../adapters/designSystemVisibility';

interface Props {
  workspaceId: Id<"workspaces">;
  /** Dismiss the window — also the "Start from scratch" action (the project is
   *  already a blank Plain HTML / React scratch project). */
  onClose: () => void;
  onSelect: (choice: OnboardingDsChoice) => Promise<void>;
}

export const OnboardingDesignSystemWindow: React.FC<Props> = ({
  workspaceId,
  onClose,
  onSelect,
}) => {
  const { adapters, activeAdapter } = useDesignSystem();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  // Selected dropdown value: "adapter:<id>" for a workspace DS, or ""
  // for the placeholder.
  // null until the person picks something. Until then the dropdown shows the
  // design system imported most recently, so most new projects need one click.
  const [picked, setSelected] = useState<string | null>(null);
  const err = useErrorState();

  // Every design system a person can choose in this workspace, except the one
  // the project already uses. Oldest first, so the workspace's first design
  // system stays on top.
  const yourDs = useMemo(
    () => newProjectDesignSystemChoices(adapters, activeAdapter.id),
    [adapters, activeAdapter.id],
  );
  const newest = yourDs[yourDs.length - 1];
  const selected = picked ?? (newest ? `adapter:${newest.id}` : "");

  const run = async (choice: OnboardingDsChoice) => {
    if (busy) return;
    setBusy(true);
    err.clearError();
    try {
      await onSelect(choice);
      // On success the window is dismissed (or the page reloads) by the caller.
    } catch (e) {
      err.handleError(e, "Could not apply that design system");
      setBusy(false);
    }
  };

  const applySelected = () => {
    if (!selected) return;
    if (selected.startsWith("adapter:")) {
      const id = selected.slice("adapter:".length);
      const a = yourDs.find((x) => x.id === id);
      if (a) {
        run({ adapterId: a.id, framework: a.framework ?? "react" });
      }
    }
  };

  const openImport = () => {
    if (isDesktop()) {
      // The desktop shell's WKWebView swallows `window.open`, so navigate to
      // the import screen inside the app instead. This is a same-origin editor
      // route (unlike Play), so we stay in the app rather than the browser.
      // Dismiss onboarding first so the modal doesn't hang over the new route.
      onClose();
      void navigate({
        to: "/w/$workspaceId/design-system-import/new",
        params: { workspaceId },
      });
    } else {
      window.open(
        `/w/${workspaceId}/design-system-import/new`,
        "_blank",
        "noopener",
      );
    }
  };

  return (
    <Modal
      title="Add a design system"
      onClose={onClose}
      width={520}
      dismissable={false}
    >
      <Stack gap={4}>
        {yourDs.length === 0 ? (
          <Text as="p" size="sm" tone="secondary" lineHeight="normal">
            This workspace has no other design systems. Import one from your
            frontend, or start from scratch with plain JSX.
          </Text>
        ) : (
          <>
            <Text as="p" size="sm" tone="secondary" lineHeight="normal">
              Choose a design system to pull components from, or start from
              scratch with plain JSX. This is set when the project is created.
            </Text>

            {/* One dropdown of the workspace's design systems, applied with
                the button beside it. */}
            <Stack gap={2}>
              <FieldLabel>Design system</FieldLabel>
              <Row gap={2} align="stretch">
                <Stack grow>
                  <Select
                    value={selected}
                    onChange={(e) => setSelected(e.target.value)}
                    disabled={busy}
                  >
                    <option value="">Select a design system…</option>
                    <optgroup label="Your design systems">
                      {yourDs.map((a) => (
                        <option key={a.id} value={`adapter:${a.id}`}>
                          {a.name}
                          {(a.framework ?? "react") === "vue" ? " (Vue)" : ""}
                        </option>
                      ))}
                    </optgroup>
                  </Select>
                </Stack>
                <Button
                  variant="primary"
                  onClick={applySelected}
                  disabled={busy || !selected}
                >
                  {busy ? "Applying…" : "Use"}
                </Button>
              </Row>
            </Stack>
          </>
        )}

        {/* Alternative starting points. */}
        <Row gap={2} wrap>
          <Stack grow>
            <Button onClick={onClose} disabled={busy}>
              Start from scratch
            </Button>
          </Stack>
          <Stack grow>
            <Button onClick={openImport} disabled={busy}>
              Import from your frontend ↗
            </Button>
          </Stack>
        </Row>

        {err.error && <ErrorBanner error={err.error} onDismiss={err.clearError} />}
      </Stack>
    </Modal>
  );
};
