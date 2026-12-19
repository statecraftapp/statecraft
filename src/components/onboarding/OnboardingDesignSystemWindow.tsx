import React, { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "../../../server/runtime/react";
import { isDesktop } from "../../lib/desktop";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { useDesignSystem } from "../../store/DesignSystemContext";
import type { OnboardingDsChoice } from "../../store/projectContextValue";
import { useErrorState } from "../../hooks/useErrorState";
import { Button, FieldLabel, Modal, Row, Select, Stack, Text } from "../../ui";
import { ErrorBanner } from "../ErrorBanner";
import { isSelectableDesignSystem } from '../../adapters/designSystemVisibility';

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
  const gallery = useQuery(api.designSystemGallery.listGallery, { workspaceId });
  const [busy, setBusy] = useState(false);
  // Selected dropdown value: "adapter:<id>" for a workspace DS, "builtin:<key>"
  // for a gallery template, or "" for the placeholder.
  // null until the person picks something. Until then the dropdown shows the
  // design system imported most recently, so most new projects need one click.
  const [picked, setSelected] = useState<string | null>(null);
  const err = useErrorState();

  // "Your design systems" — only what the user actually created/imported.
  // Excludes PR-review ephemerals, the project's current design system (at
  // onboarding the auto-installed Plain HTML scratch baseline), and installed
  // built-ins (those belong under the "Library" groups, not here — keeping the
  // two cleanly separated). Oldest-first so a workspace's first DS stays on top.
  //
  // Installed clones are identified by the explicit `installedFromBuiltinKey`
  // provenance field, not a name heuristic — an honest import literally named
  // "Grommet" has no such key and stays under "Your design systems", whereas a
  // gallery clone "Grommet (Jun 2026)" carries the key and is filtered out
  // (issue #182).
  const yourDs = useMemo(
    () =>
      adapters
        .filter(
          (a) =>
            isSelectableDesignSystem(a) &&
            a.id !== activeAdapter.id &&
            a.installedFromBuiltinKey === undefined,
        )
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)),
    [adapters, activeAdapter.id],
  );
  const newest = yourDs[yourDs.length - 1];
  const selected = picked ?? (newest ? `adapter:${newest.id}` : "");

  // Gallery templates grouped by section, minus Plain HTML (that's the
  // "Start from scratch" path).
  const galleryGroups = useMemo(() => {
    const entries = (gallery ?? []).filter((t) => t.key !== "plain-html");
    const groups = new Map<string, typeof entries>();
    for (const t of entries) {
      const arr = groups.get(t.group) ?? [];
      arr.push(t);
      groups.set(t.group, arr);
    }
    return Array.from(groups.entries());
  }, [gallery]);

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
    if (selected.startsWith("builtin:")) {
      run({ kind: "builtin", key: selected.slice("builtin:".length) });
    } else if (selected.startsWith("adapter:")) {
      const id = selected.slice("adapter:".length);
      const a = yourDs.find((x) => x.id === id);
      if (a) {
        run({ kind: "adapter", adapterId: a.id, framework: a.framework ?? "react" });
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
        <Text as="p" size="sm" tone="secondary" lineHeight="normal">
          Choose a design system to pull components from, or start from scratch
          with plain JSX. This is set when the project is created.
        </Text>

        {/* Design-system picker: one dropdown spanning the user's own systems
            and the built-in gallery, applied with the button beside it. A
            dropdown (vs. a long card list) keeps workspaces with many systems
            manageable. */}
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
                {yourDs.length > 0 && (
                  <optgroup label="Your design systems">
                    {yourDs.map((a) => (
                      <option key={a.id} value={`adapter:${a.id}`}>
                        {a.name}
                        {(a.framework ?? "react") === "vue" ? " (Vue)" : ""}
                      </option>
                    ))}
                  </optgroup>
                )}
                {gallery === undefined ? (
                  <option value="__loading" disabled>
                    Loading built-ins…
                  </option>
                ) : (
                  galleryGroups.map(([group, entries]) => (
                    <optgroup key={group} label={`Library · ${group}`}>
                      {entries.map((t) => (
                        <option key={t.key} value={`builtin:${t.key}`}>
                          {t.name}
                        </option>
                      ))}
                    </optgroup>
                  ))
                )}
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
