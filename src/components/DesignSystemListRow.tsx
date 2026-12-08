import type { ReactNode } from "react";
import { IconTile, ListRow, Stack, Tag, Text } from "../ui";

// A 44×44 chip built from the design system's own colours (up to 5 bands), or a
// neutral initial chip when there are no colour tokens. Shared by the workspace
// design-systems list and the Template Gallery so both read as one system.
export function DsPaletteChip({
  colors,
  name,
}: {
  colors: string[];
  name: string;
}) {
  const bands = colors.slice(0, 5);
  if (bands.length === 0) {
    return (
      <Stack title={name} noShrink>
        <IconTile size={44} tone="muted">
          <Text size="md" weight="semibold">
            {(name || "?").charAt(0).toUpperCase()}
          </Text>
        </IconTile>
      </Stack>
    );
  }
  // The bands are the design system's own colours: runtime data.
  return (
    <Stack
      direction="row"
      title={`${name} palette`}
      width={44}
      height={44}
      noShrink
      style={{
        borderRadius: "var(--r-btn)",
        overflow: "hidden",
        border: "1px solid var(--line-soft)",
      }}
    >
      {bands.map((c, i) => (
        <Stack key={i} grow style={{ background: c }} />
      ))}
    </Stack>
  );
}

// Small pill describing how a design system loads. Mirrors `source.*` in the
// YAML: npm (with the package as the title), css, host, live, or plain HTML.
export function LoadKindBadge({
  kind,
  npmPackage,
}: {
  kind: string;
  npmPackage?: string;
}) {
  const label =
    kind === "npm"
      ? "npm"
      : kind === "css"
        ? "CSS"
        : kind === "host"
          ? "Host"
          : kind === "live"
            ? "Live"
            : "HTML";
  // Tag takes no title, so the npm package tooltip rides a wrapper.
  return (
    <Stack as="span" noShrink title={kind === "npm" ? npmPackage : undefined}>
      <Tag outline>{label}</Tag>
    </Stack>
  );
}

// The shared presentational row used by both the workspace design-systems list
// (right = actions menu, onClick = open detail) and the Template Gallery
// (right = Install button). Callers pass already-computed display props — this
// component resolves no adapters/queries itself.
export function DsListRow({
  paletteColors,
  name,
  subline,
  badge,
  right,
  onClick,
}: {
  paletteColors: string[];
  name: string;
  subline?: ReactNode;
  badge?: ReactNode;
  right?: ReactNode;
  onClick?: () => void;
}) {
  return (
    <ListRow onClick={onClick}>
      <DsPaletteChip colors={paletteColors} name={name} />
      <Stack grow gap={0.5}>
        <Text as="div" size="md" weight="medium">
          {name}
        </Text>
        {subline != null && (
          <Text as="div" size="xs" tone="secondary">
            {subline}
          </Text>
        )}
      </Stack>
      {badge}
      {right}
    </ListRow>
  );
}
