import type { ReactNode } from 'react';
import { Divider, IconTile, Row, Stack, Text } from '../../ui';

// Shared row primitive for the Account → Integrations page, modelled on the
// Profile page's "Connected accounts" list (`AccountProfileRoute`): a light list
// of hairline-divided rows — an optional icon chip, name + subtitle on the left,
// action on the right — rather than a stack of filled cards. One shape for
// GitHub installs, git-host connections, connect actions, and publish
// destinations, so actions line up in the same place everywhere.
//
// The chip is reserved for an *established connection* — a real, live thing gets
// a brand mark that identifies it. A connect/add affordance passes no icon and
// reads as the plainer row it is, which also stops a section from becoming the
// same glyph repeated down every row.

export function IntegrationChip({ children }: { children: ReactNode }) {
  return <IconTile size={34}>{children}</IconTile>;
}

export function IntegrationRow({
  icon,
  title,
  tag,
  badge,
  subtitle,
  actions,
  divider,
  children,
}: {
  icon?: ReactNode;
  title: ReactNode;
  tag?: ReactNode;
  badge?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  divider?: boolean;
  children?: ReactNode;
}) {
  return (
    <>
      <Stack gap={3} paddingX={2} paddingY={3}>
        <Row gap={3}>
          {icon ? <IntegrationChip>{icon}</IntegrationChip> : null}
          <Stack grow gap={0.5}>
            <Row gap={2} align="baseline" wrap>
              <Text size="base" weight="medium">{title}</Text>
              {tag ? (
                <Text size="xs" tone="secondary" weight="regular">
                  {tag}
                </Text>
              ) : null}
              {badge}
            </Row>
            {subtitle ? (
              <Text as="div" size="xs" tone="secondary" lineHeight="normal">
                {subtitle}
              </Text>
            ) : null}
          </Stack>
          {actions ? (
            <Row gap={2} noShrink>
              {actions}
            </Row>
          ) : null}
        </Row>
        {children ? <div>{children}</div> : null}
      </Stack>
      {divider ? <Divider /> : null}
    </>
  );
}

// Monochrome brand marks, sized to sit inside a 34px chip and inherit the chip's
// text colour (so they read the same as the Profile page's GitHub glyph).

export function GitHubGlyph() {
  return (
    <svg width="17" height="17" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38l-.01-1.35c-2.22.48-2.69-1.07-2.69-1.07-.36-.92-.89-1.17-.89-1.17-.72-.5.06-.49.06-.49.8.06 1.22.82 1.22.82.71 1.22 1.87.87 2.33.67.07-.52.28-.87.5-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48l-.01 2.2c0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

export function GitLabGlyph() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="m23.6 9.59-.03-.08-3.24-8.46a.84.84 0 0 0-.33-.4.87.87 0 0 0-1 .05.87.87 0 0 0-.29.45L16.53 7.5H7.47L5.29 1.15a.87.87 0 0 0-.29-.45.87.87 0 0 0-1-.05.85.85 0 0 0-.33.4L.43 9.51l-.03.08a6 6 0 0 0 2 6.95l.01.01.03.02 4.95 3.71 2.45 1.86 1.5 1.13a1 1 0 0 0 1.2 0l1.5-1.13 2.45-1.86 4.98-3.73.03-.02a6 6 0 0 0 1.99-6.94Z" />
    </svg>
  );
}

// A neutral "git server" mark (Lucide git-branch) for connected hosts that
// aren't a known brand — Gitea, Bitbucket, or anything self-hosted.
export function GitServerGlyph() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <line x1="6" y1="3" x2="6" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </svg>
  );
}

// A quiet monogram chip for publish destinations (Linear, Notion) — matching the
// Profile page's lettered chips rather than pulling in each brand's full logo.
export function MonogramGlyph({ letter }: { letter: string }) {
  return (
    <Text size="md" weight="semibold" tone="secondary">
      {letter}
    </Text>
  );
}
