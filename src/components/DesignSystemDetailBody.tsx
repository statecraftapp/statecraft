import type React from 'react';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { DesignSystemAdapter } from '../types/designSystem';
import { componentTarget, type ComponentTarget } from './componentEditing/componentTarget';
import { LazyPaletteTilePreview } from './palette/PaletteTilePreview';
import { Card, Divider, Row, SectionHeader, Select, Stack, Tag, Text } from '../ui';
import { resolveTextStyles, type TextStyle } from '../utils/textRoles';

// The shared body of a design-system detail page — a live component preview, a
// token fingerprint (colour / type / spacing / radius), and the component
// catalog. Rendered identically by the installed-DS detail route
// (DesignSystemDetailRoute) and the gallery template preview
// (DesignSystemGalleryDetailRoute); each supplies its own header/actions. Takes
// an already-resolved adapter — resolution lives with the caller.

// Parse the leading length off a CSS value like "16px" / "1rem" / "0.5em".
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
  /**
   * Per-component trailing control. Supplied by the workspace detail page to
   * add component editing (issue #164); omitted by the gallery template
   * preview, whose components have no reachable source to edit. Gets the
   * component's name in the code and its catalog label.
   */
  renderComponentAction?: (component: ComponentTarget) => React.ReactNode;
}) {
  const tokens = adapter?.tokens;
  const colors = tokens?.colors ?? [];
  const fontSizes = tokens?.fontSizes ?? [];
  const spacing = tokens?.spacing ?? [];
  const radii = tokens?.radii ?? [];
  const fontFamily = tokens?.fontFamilies?.[0]?.value;
  const components = adapter?.components ?? [];
  // Declared `typography:` styles only. resolveTextStyles falls back to the
  // plain-HTML roles when none are declared, which would say nothing about this
  // design system, so the fallback here is the `fontSizes` token list instead.
  const textStyles = adapter?.typography?.length ? resolveTextStyles(adapter) : [];

  return (
    <Stack gap={8}>
      {resolveError && resolveErrorMessage && (
        <Text as="p" size="sm" tone="error">
          {resolveErrorMessage}
        </Text>
      )}

      <Stack gap={10}>
        {/* Live preview — the customer's own components rendered literally */}
        <PreviewSection
          adapter={adapter}
          resolveError={resolveError}
          resolvePending={resolvePending}
        />

        {/* Token fingerprint */}
        {(colors.length > 0 || textStyles.length > 0 || fontSizes.length > 0 || spacing.length > 0 || radii.length > 0) && (
          <Stack as="section" gap={8}>
            {colors.length > 0 && (
              <div>
                <SectionHeader title="Color" meta={<>{colors.length} tokens</>} />
                <Stack direction="row" gap={2} wrap>
                  {colors.map((c, i) => (
                    // The swatch is the design system's own colour: runtime data.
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
                    // Only a literal length can be drawn here, in the editor's
                    // own document. Anything else (`var(--bs-font-size-lg)`,
                    // `clamp(…)`) resolves against the design system's CSS, which
                    // is not loaded on this page. Rendering it at the inherited
                    // size would show every step the same, so say so instead.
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
                            // Drawn at the design system's own size and family.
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
                            {/* The step's own length: runtime data. */}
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
                        // A radius larger than the swatch (9999px "full" pills)
                        // can't render as a corner — any clamp collapses it onto
                        // the largest finite step. Draw an actual pill instead.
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
                              // The step's own radius: runtime data.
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

        {/* Component catalog */}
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

// Tracks the live pixel width of an element (the preview stage) so the preview
// iframe can be sized to fill it responsively.
//
// Uses a *callback ref* (not useRef + useEffect) on purpose: the stage div is
// rendered only once the adapter has resolved, so on a page that resolves the
// adapter asynchronously (the gallery template preview) the stage isn't mounted
// on first render. A `useEffect([], …)` would run while `ref.current` is still
// null and never re-attach when the stage later mounts, leaving width stuck at
// 0 and the preview silently blank. A callback ref fires whenever the node
// mounts/unmounts, so the observer attaches at the right moment either way.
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

// The "Preview" hero: one component from the catalog rendered live in the
// design system itself, with a picker to switch. Reuses the same iframe preview
// pipeline as the components palette (issue #231). Mirrors ComponentsPanel's
// adapter-status guards (error / missing / pending / catalog-empty) so a broken
// or still-resolving DS reads as a state, not an empty box.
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
            // Deliberately NO `key` on the preview: keeping the same element
            // identity across a picker change lets the new snippet hot-swap into
            // the already-booted iframe (react-live / the in-iframe runtime
            // recompile the source in place — the srcdoc doesn't depend on the
            // snippet), instead of tearing down the realm and re-evaluating the
            // whole DS bundle. A `key={selected.tagName}` here forced a full
            // iframe reboot on every switch, which is what made this page crawl
            // on component-heavy design systems.
            <LazyPaletteTilePreview
              snippet={selected.snippet}
              adapter={adapter}
              framework={framework}
              scrollRoot={null}
              // `stageWidth` is the ResizeObserver content-box width, which already
              // excludes the stage padding — so it's the exact space to fill.
              width={Math.max(280, stageWidth)}
              height={PREVIEW_STAGE_HEIGHT}
              // Scale a tall component down to fit rather than clipping it.
              fit="scale"
            />
          )}
        </Stack>
      </Card>
    );
  }

  return (
    <section>
      {/* "Viewer", not "Preview": the pending-edits card above owns the word
          "Preview" for its build (which feeds the canvas Live⇄Preview switcher).
          This section is just the design system's own components rendered live —
          a viewer, nothing built. The component picker rides SectionHeader's
          meta slot, where every other section on this page seats its right-hand
          control. */}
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

// A label as a JS string literal that is safe inside a JSX `{…}` container
// and a Vue `{{ … }}` interpolation alike: JSON quoting, plus braces and angle
// brackets escaped so no label can close the container or open a tag.
function labelLiteral(label: string): string {
  return JSON.stringify(label).replace(/[{}<>]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// One snippet that stacks every declared text style, each row its label then
// the style's own snippet verbatim. Written per framework because the two
// spell an inline style differently. The label is styled inline so the design
// system's type does not restyle it; its colour is inherited, so it reads on a
// dark frame as well as a light one. `min-width: 100vw` holds the rows at the
// frame's width, since the preview stylesheet sizes the root to its content.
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

// First guess at the frame's height, before the content has been measured:
// roughly one row per style. The real height replaces it on first paint.
const TYPE_SCALE_ROW_ESTIMATE = 64;

// The Typography section for a design system that declares text styles. Every
// style renders in ONE frame, through the same iframe pipeline as the Viewer
// hero, so the design system's own CSS decides each size: a size set by a
// custom property or a media query is exactly what the canvas shows at this
// width. One frame rather than one per style, because each frame boots the
// whole bundle. The frame is unscaled (`fit="clip"`) and grows to fit its
// content via `onContentSize`, since scaling it down would misstate every size.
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
        {/* Clips the design system's frame to the card's rounded inner edge. */}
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
  /** Shows a failure in the warning tone, for one that leaves frames working. */
  warning?: boolean;
}) {
  // ok === true → success, false → error (or warning), undefined → neutral (resolving).
  return (
    <Tag tone={ok === true ? 'success' : ok === false ? (warning ? 'warning' : 'error') : 'neutral'}>
      {ok === true ? '✓ ' : ''}
      {label}
    </Tag>
  );
}
