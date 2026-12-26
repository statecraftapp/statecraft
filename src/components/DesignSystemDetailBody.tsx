import type React from 'react';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { DesignSystemAdapter } from '../types/designSystem';
import { componentTarget, type ComponentTarget } from './componentEditing/componentTarget';
import { LazyPaletteTilePreview } from './palette/PaletteTilePreview';
import { Card, Divider, Row, SectionHeader, Select, Stack, Tag, Text } from '../ui';
import { resolveTextStyles, type TextStyle } from '../utils/textRoles';

// Shared design-system detail body (live preview, tokens, component catalog).

// Parse a leading CSS length like "16px", "1rem", or "0.5em" into px.
function pxOf(value: string): number {
  const m = /^\s*(-?[\d.]+)\s*(px|rem|em)?/.exec(value);
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  if (Number.isNaN(n)) return NaN;
  return m[2] === 'rem' || m[2] === 'em' ? n * 16 : n;
}

function firstFamilyName(stack: string): string {
  const first = stack.split(',')[0]?.trim().replace(/['"]/g, '');
  return first || stack;
}

export function DesignSystemDetailBody({
  adapter,
  resolveError,
  resolvePending,
  resolveErrorMessage,
  renderComponentAction,
}: {
  adapter: DesignSystemAdapter | undefined;
  resolveError: boolean;
  resolvePending: boolean;
  resolveErrorMessage?: string;
  /** Optional per-component trailing action (e.g. edit button on workspace detail pages). */
  renderComponentAction?: (component: ComponentTarget) => React.ReactNode;
}) {
  const tokens = adapter?.tokens;
  const colors = tokens?.colors ?? [];
  const fontSizes = tokens?.fontSizes ?? [];
  const spacing = tokens?.spacing ?? [];
  const radii = tokens?.radii ?? [];
  const fontFamily = tokens?.fontFamilies?.[0]?.value;
  const components = adapter?.components ?? [];
  // Only use declared `typography:` styles here; otherwise fall back to `fontSizes`
  // tokens instead of `resolveTextStyles`'s plain-HTML defaults.
  const textStyles = adapter?.typography?.length ? resolveTextStyles(adapter) : [];

  return (
    <Stack gap={8}>
      {resolveError && resolveErrorMessage && (
        <Text as="p" size="sm" tone="error">
          {resolveErrorMessage}
        </Text>
      )}

      <Stack gap={10}>
        <PreviewSection
          adapter={adapter}
          resolveError={resolveError}
          resolvePending={resolvePending}
        />

        {(colors.length > 0 || textStyles.length > 0 || fontSizes.length > 0 || spacing.length > 0 || radii.length > 0) && (
          <Stack as="section" gap={8}>
            {colors.length > 0 && (
              <div>
                <SectionHeader title="Color" meta={<>{colors.length} tokens</>} />
                <Stack direction="row" gap={2} wrap>
                  {colors.map((c, i) => (
                    <Stack
                      key={i}
                      title={`${c.name} · ${c.value}`}
                      width={40}
                      height={40}
                      noShrink
                      style={{
                        borderRadius: 'var(--r-btn)',
                        background: c.value,
                        border: '1px solid var(--line-soft)',
                      }}
                    />
                  ))}
                </Stack>
              </div>
            )}

            {textStyles.length > 0 ? (
              <TypeScaleSection
                adapter={adapter}
                styles={textStyles}
                fontFamily={fontFamily}
              />
            ) : fontSizes.length > 0 && (
              <div>
                <SectionHeader
                  title="Typography"
                  meta={
                    <>
                      {fontFamily ? `${firstFamilyName(fontFamily)} · ` : ''}
                      {fontSizes.length} sizes
                    </>
                  }
                />
                <Stack gap={2.5}>
                  {fontSizes.map((s, i) => {
                    // Only literal lengths can be previewed in the editor document;
                    // CSS vars / `clamp(...)` require the design system's stylesheet.
                    const px = pxOf(s.value);
                    return (
                      <Stack key={i} gap={2}>
                        <Row align="baseline" gap={5}>
                          <Stack width={64} noShrink>
                            <Text size="2xs" tone="secondary" mono>
                              {s.name} · {s.value}
                            </Text>
                          </Stack>
                          {Number.isNaN(px) ? (
                            <Text size="xs" tone="secondary">
                              No preview. The size is set by the design system's CSS.
                            </Text>
                          ) : (
                            <span
                              style={{
                                fontSize: Math.min(px, 40),
                                fontFamily: fontFamily,
                                lineHeight: 1.1,
                                color: 'var(--text-0)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              The quick brown fox
                            </span>
                          )}
                        </Row>
                        <Divider />
                      </Stack>
                    );
                  })}
                </Stack>
              </div>
            )}

            {(spacing.length > 0 || radii.length > 0) && (
              <Row align="start" gap={8}>
                {spacing.length > 0 && (
                  <Stack grow>
                    <SectionHeader title="Spacing" meta={<>{spacing.length} steps</>} />
                    <Stack gap={2}>
                      {spacing.slice(0, 10).map((s, i) => {
                        const px = pxOf(s.value);
                        return (
                          <Row key={i} gap={3}>
                            <Stack width={28} noShrink>
                              <Text size="2xs" tone="secondary" mono>
                                {s.name}
                              </Text>
                            </Stack>
                            <Stack
                              height={12}
                              width={Number.isNaN(px) ? 4 : Math.min(px, 320)}
                              noShrink
                              style={{ background: 'var(--accent)', borderRadius: 3 }}
                            />
                            <Text size="2xs" tone="secondary" mono>
                              {s.value}
                            </Text>
                          </Row>
                        );
                      })}
                    </Stack>
                  </Stack>
                )}
                {radii.length > 0 && (
                  <Stack grow>
                    <SectionHeader title="Radius" meta={<>{radii.length} steps</>} />
                    <Stack direction="row" gap={4} align="end" wrap>
                      {radii.slice(0, 6).map((r, i) => {
                        const px = pxOf(r.value);
                        // Radii larger than the swatch (e.g. 9999px) render as a pill
                        // instead of clamping to the largest corner step.
                        const isPill = !Number.isNaN(px) && px > 44;
                        return (
                          <Stack key={i} gap={1} title={`${r.name} · ${r.value}`}>
                            {isPill ? (
                              <Stack direction="row" width={44} height={44} align="end">
                                <Stack
                                  width={44}
                                  height={22}
                                  style={{
                                    borderRadius: 999,
                                    background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                                    border: '2px solid var(--accent)',
                                  }}
                                />
                              </Stack>
                            ) : (
                              <Stack
                                width={44}
                                height={44}
                                style={{
                                  borderTopLeftRadius: Number.isNaN(px) ? 0 : Math.min(px, 22),
                                  borderTopRightRadius: Number.isNaN(px) ? 0 : Math.min(px, 22),
                                  background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                                  borderTop: '2px solid var(--accent)',
                                  borderRight: '2px solid var(--accent)',
                                }}
                              />
                            )}
                            <div>
                              <Text as="div" size="2xs" tone="secondary" mono align="center">
                                {r.name}
                              </Text>
                              <Text as="div" size="2xs" tone="tertiary" mono align="center">
                                {isPill ? 'full' : r.value}
                              </Text>
                            </div>
                          </Stack>
                        );
                      })}
                    </Stack>
                  </Stack>
                )}
              </Row>
            )}
          </Stack>
        )}

        <section>
          <SectionHeader title="Components" meta={<>{components.length} in scope</>} />
          {components.length === 0 ? (
            <Text as="p" size="sm" tone="secondary">
              {resolvePending
                ? 'Resolving the catalog…'
                : 'No components in scope yet — declare them in the YAML.'}
            </Text>
          ) : (
            <Stack>
              {components.map((c, i) => (
                <Stack key={i}>
                  <Row justify="between" gap={4} paddingY={3} paddingX={2}>
                    <Text as="div" size="base" weight="medium" tight>
                      {c.label}
                    </Text>
                    <Row gap={3}>
                      <Text as="div" size="xs" tone="secondary">
                        {c.category}
                      </Text>
                      {renderComponentAction?.(componentTarget(c))}
                    </Row>
                  </Row>
                  <Divider />
                </Stack>
              ))}
            </Stack>
          )}
        </section>
        {/* Empty last child: the gap above it is the 40px the page ends on. */}
        <div aria-hidden />
      </Stack>
    </Stack>
  );
}

// Measures an element's width via ResizeObserver using a callback ref so the
// observer attaches even when the element mounts after an async adapter load.
function useMeasuredWidth<T extends HTMLElement>(): [(node: T | null) => void, number] {
  const [width, setWidth] = useState(0);
  const roRef = useRef<ResizeObserver | null>(null);
  const setRef = useCallback((node: T | null) => {
    roRef.current?.disconnect();
    roRef.current = null;
    if (!node) return;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) setWidth(Math.floor(e.contentRect.width));
    });
    ro.observe(node);
    roRef.current = ro;
  }, []);
  return [setRef, width];
}

const PREVIEW_STAGE_HEIGHT = 420;

// Live single-component viewer using the palette iframe preview pipeline.
function PreviewSection({
  adapter,
  resolveError,
  resolvePending,
}: {
  adapter: DesignSystemAdapter | undefined;
  resolveError: boolean;
  resolvePending: boolean;
}) {
  const components = adapter?.components ?? [];
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [stageRef, stageWidth] = useMeasuredWidth<HTMLElement>();

  const selected =
    components.find((c) => c.tagName === selectedTag) ?? components[0] ?? null;
  const framework = adapter?.framework === 'vue' ? 'vue' : 'react';

  let body: React.ReactNode;
  if (resolveError) {
    body = <PreviewNote>Could not load this design system — fix the YAML to preview it.</PreviewNote>;
  } else if (!adapter || resolvePending) {
    body = <PreviewNote>Resolving the design system…</PreviewNote>;
  } else if (components.length === 0 || !selected) {
    body = <PreviewNote>No components in scope yet — declare them in the YAML to preview them.</PreviewNote>;
  } else {
    body = (
      <Card ref={stageRef} tone="quiet" padding={6}>
        <Stack align="center" minHeight={PREVIEW_STAGE_HEIGHT}>
          {stageWidth > 0 && (
            // Omit `key` so switching components hot-swaps the snippet inside the
            // existing iframe instead of tearing down and re-evaluating the DS bundle.
            <LazyPaletteTilePreview
              snippet={selected.snippet}
              adapter={adapter}
              framework={framework}
              scrollRoot={null}
              // ResizeObserver content-box width already excludes Card padding.
              width={Math.max(280, stageWidth)}
              height={PREVIEW_STAGE_HEIGHT}
              fit="scale"
            />
          )}
        </Stack>
      </Card>
    );
  }

  return (
    <section>
      {/* Labelled "Viewer" to distinguish from the pending-edits "Preview" build above. */}
      <SectionHeader
        title={
          <>
            Viewer{' '}
            <Text size="xs" tone="secondary" weight="regular">
              — rendered live in the system
            </Text>
          </>
        }
        meta={
          components.length > 1 && selected ? (
            <Select
              size="sm"
              value={selected.tagName}
              onChange={(e) => setSelectedTag(e.target.value)}
              aria-label="Preview component"
            >
              {components.map((c) => (
                <option key={c.tagName} value={c.tagName}>
                  {c.label}
                </option>
              ))}
            </Select>
          ) : undefined
        }
      />
      {body}
    </section>
  );
}

// Escapes braces and angle brackets so a label is safe inside JSX `{...}` and Vue `{{ ... }}`.
function labelLiteral(label: string): string {
  return JSON.stringify(label).replace(/[{}<>]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// Stacks all declared text styles in one snippet for React or Vue. Labels use
// inline styles with inherited color so they stay legible in light and dark
// frames; `min-width: 100vw` keeps rows at frame width.
function buildTypeScaleSnippet(styles: TextStyle[], framework: 'react' | 'vue'): string {
  const isVue = framework === 'vue';
  const css = (decl: Record<string, string>) =>
    isVue
      ? `style="${Object.entries(decl)
          .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: ${v}`)
          .join('; ')}"`
      : `style={${JSON.stringify(decl)}}`;
  const text = (label: string) => (isVue ? `{{ ${labelLiteral(label)} }}` : `{${labelLiteral(label)}}`);
  const rows = styles
    .map(
      (s) =>
        `<div ${css({ display: 'flex', alignItems: 'baseline', gap: '24px', padding: '12px 16px', borderBottom: '1px solid rgba(128, 128, 128, 0.25)' })}>` +
        `<div ${css({ width: '140px', flexShrink: '0', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px', lineHeight: '1.4', opacity: '0.6' })}>${text(s.label)}</div>` +
        `<div ${css({ minWidth: '0', flex: '1' })}>${s.snippet}</div>` +
        `</div>`,
    )
    .join('\n');
  return `<div ${css({ minWidth: '100vw' })}>\n${rows}\n</div>`;
}

// Initial height estimate per row before `onContentSize` reports actual height.
const TYPE_SCALE_ROW_ESTIMATE = 64;

// Renders all declared text styles in a single unscaled (`fit="clip"`) iframe
// so the design system's CSS/custom properties determine actual sizes, then
// resizes to fit via `onContentSize`.
function TypeScaleSection({
  adapter,
  styles,
  fontFamily,
}: {
  adapter: DesignSystemAdapter | undefined;
  styles: TextStyle[];
  fontFamily: string | undefined;
}) {
  const [stageRef, stageWidth] = useMeasuredWidth<HTMLElement>();
  const [contentHeight, setContentHeight] = useState<number | null>(null);
  const framework = adapter?.framework === 'vue' ? 'vue' : 'react';
  const snippet = useMemo(() => buildTypeScaleSnippet(styles, framework), [styles, framework]);
  const onContentSize = useCallback(
    ({ h }: { w: number; h: number }) => setContentHeight((prev) => (prev === h ? prev : h)),
    [],
  );
  const height = contentHeight ?? styles.length * TYPE_SCALE_ROW_ESTIMATE;

  return (
    <div>
      <SectionHeader
        title="Typography"
        meta={
          <>
            {fontFamily ? `${firstFamilyName(fontFamily)} · ` : ''}
            {styles.length} styles
          </>
        }
      />
      <Card ref={stageRef} tone="outline" padding={0}>
        <Stack style={{ overflow: 'hidden', borderRadius: 'calc(var(--r-card) - 1px)' }}>
          {adapter && stageWidth > 0 && (
            <LazyPaletteTilePreview
              snippet={snippet}
              adapter={adapter}
              framework={framework}
              scrollRoot={null}
              width={stageWidth}
              height={height}
              fit="clip"
              onContentSize={onContentSize}
            />
          )}
        </Stack>
      </Card>
    </div>
  );
}

function PreviewNote({ children }: { children: React.ReactNode }) {
  return (
    <Card tone="dashed" padding={8}>
      <Text as="div" size="sm" tone="secondary" align="center">
        {children}
      </Text>
    </Card>
  );
}

export function StatusPill({
  ok,
  label,
  warning = false,
}: {
  ok: boolean | undefined;
  label: string;
  /** Render failure state with warning tone instead of error tone. */
  warning?: boolean;
}) {
  return (
    <Tag tone={ok === true ? 'success' : ok === false ? (warning ? 'warning' : 'error') : 'neutral'}>
      {ok === true ? '✓ ' : ''}
      {label}
    </Tag>
  );
}
