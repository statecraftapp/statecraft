import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Divider, Input, MenuItem, PopoverSurface, Row, Stack, Text, TextLink } from '../../ui';

// How many rows the dropdown reveals at a time. The parent hands us the FULL
// (query-filtered) match set; capping the render here — rather than each caller
// slicing before it passes — is what lets "Show more" reveal the rest and lets
// the header count the hidden ones honestly (issue #207, N18).
const PAGE = 50;

export interface RepoComboboxEntry {
  fullName: string;
  private: boolean;
  language?: string | null;
  description?: string | null;
  /**
   * A short qualifier rendered exactly like `private` is — "default" on a
   * repo's HEAD branch, "tag" on a tag. Kept generic because the list is no
   * longer only repos.
   */
  badge?: string | null;
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  // When false, the dropdown stays closed even if focused — typically gated on
  // "GitHub installation exists for this user".
  ghReady: boolean;
  // The already-filtered match set; the parent handles substring matching. Pass
  // the whole set rather than a page: this control paginates internally and
  // reveals more via the "Show more" footer, so a caller that pre-slices caps
  // that footer.
  repos: RepoComboboxEntry[];
  // Total count before filter, used for the "N of M" header label.
  totalCount: number;
  loading: boolean;
  error: string | null;
  placeholder?: string;
  // When set, render a "Manage on GitHub" link in the dropdown header that
  // deep-links to the installation's config page (where the user can add or
  // remove repos from the install's scope).
  manageRepoAccessUrl?: string | null;
  // What the rows ARE, for the header line. This control started GitHub-only and
  // its copy said so; it now also lists GitLab projects and git branches, where
  // "12 repos (sorted by recent activity)" is simply untrue. Defaults keep every
  // GitHub call site rendering the exact words it always did.
  noun?: { singular: string; plural: string };
  // Replaces the "No repos in this installation — type any owner/name" line.
  // The empty case means different things per caller: for a branch list it means
  // the branches could not be read, not that the repo has none.
  emptyLabel?: string;
  // Replaces "(sorted by recent activity)", which is a GitHub API guarantee.
  orderNote?: string;
  // Focus the field on mount, which also opens the dropdown. Off by default:
  // inside a modal this is one field among several and an unasked-for list
  // covers the rest of the form. First use passes it because the field is the
  // whole screen.
  autoFocus?: boolean;
  /** The input's size. `lg` on the import forms' raised card. */
  size?: 'regular' | 'lg';
}

/**
 * The pick-or-type control behind every repo-shaped field: GitHub repos, GitLab
 * projects, and (since #207) branches. Input exposes a dropdown of suggestions
 * on focus and filters as the user types. Picking a row populates the input. The
 * user can also free-type any value, which is a first-class path rather than a
 * fallback: it is how you reach a repo before installing the App on its org, and
 * how you reach a ref on a host that will not list them.
 *
 * Implementation notes:
 *   - Suggestions render in a PORTAL on `document.body`, positioned `fixed`
 *     against the input's measured rect. They used to be an absolutely
 *     positioned child, which meant any ancestor with `overflow` clipped them
 *     and `OutboundModalShell`'s body is `overflowY: auto`, which clips even
 *     when it is not scrolling. In the Connect-a-design-system modal the field
 *     is the last element, so the whole list landed outside the body box and the
 *     control read as a plain text input with no picker. Anchoring to the
 *     viewport is the only fix that does not depend on what a given caller
 *     renders underneath the field.
 *   - Row picks fire on `mousedown` rather than click, so they win the race
 *     against the input's `blur` event, which would otherwise hide the list
 *     before the click registers.
 *   - Keyboard nav: arrow keys move highlight, Enter picks, Escape closes.
 */
export function RepoCombobox({
  value,
  onChange,
  ghReady,
  repos,
  totalCount,
  loading,
  error,
  placeholder = 'owner/name',
  manageRepoAccessUrl,
  noun = { singular: 'repo', plural: 'repos' },
  emptyLabel = 'No repos in this installation — type any owner/name',
  orderNote = '(sorted by recent activity)',
  autoFocus = false,
  size,
}: Props) {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const [anchor, setAnchor] = useState<{
    left: number;
    width: number;
    top: number;
    maxHeight: number;
  } | null>(null);

  // The dropdown shows one PAGE at a time; "Show more" grows it. Reset to the
  // first page whenever the query or the underlying list changes — parents
  // memoize `repos`, so this doesn't fire on unrelated re-renders (and never on
  // a "Show more" click, which changes neither dep).
  const [visibleCount, setVisibleCount] = useState(PAGE);
  useEffect(() => {
    setVisibleCount(PAGE);
  }, [value, repos]);

  const rendered = repos.slice(0, visibleCount);
  const hasMore = repos.length > visibleCount;

  useEffect(() => {
    if (highlight >= rendered.length) setHighlight(Math.max(0, rendered.length - 1));
  }, [rendered.length, highlight]);

  const q = value.trim();
  const nounLabel = totalCount === 1 ? noun.singular : noun.plural;
  const orderSuffix = orderNote ? ` ${orderNote}` : '';
  // "Showing X of Y" only when a page is actually hidden; otherwise the original
  // copy, unchanged. Y is the match count under a query, the full count without.
  const headerLabel = loading
    ? `Loading ${noun.plural}…`
    : error
      ? `Could not load ${noun.plural}: ${error}`
      : totalCount === 0
        ? emptyLabel
        : q
          ? hasMore
            ? `Showing ${rendered.length} of ${repos.length} matching "${q}"`
            : `${repos.length} of ${totalCount} match "${q}"`
          : hasMore
            ? `Showing ${rendered.length} of ${totalCount} ${nounLabel}${orderSuffix}`
            : `${totalCount} ${nounLabel}${orderSuffix}`;

  const showDropdown = ghReady && open;

  /**
   * Measure the input and decide where the floating list goes. Below it by
   * default; above when the space below can't hold a usable list, which is the
   * common case for a field near the bottom of a modal. Either way the height
   * is capped to what's actually on screen, so the list scrolls itself rather
   * than running off the viewport.
   */
  const measure = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const GAP = 4;
    const MIN_BELOW = 180;
    const below = window.innerHeight - r.bottom - GAP;
    const above = r.top - GAP;
    const openUp = below < MIN_BELOW && above > below;
    setAnchor({
      left: r.left,
      width: r.width,
      top: openUp ? Math.max(GAP, r.top - GAP - Math.min(above, 320)) : r.bottom + GAP,
      maxHeight: Math.max(120, Math.min(320, openUp ? above : below)),
    });
  }, []);

  // Re-measure while open. `scroll` is captured so it also fires for the modal
  // body scrolling, not just the window — without capture the list detaches
  // from its input the moment the user scrolls the form.
  useLayoutEffect(() => {
    if (!showDropdown) return;
    measure();
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
    };
  }, [showDropdown, measure]);

  const pick = (fullName: string) => {
    onChange(fullName);
    setOpen(false);
  };

  return (
    <div>
      <Input
        ref={inputRef}
        size={size}
        type="text"
        value={value}
        autoComplete="off"
        spellCheck={false}
        autoFocus={autoFocus}
        onChange={(e) => {
          onChange(e.target.value);
          if (!open) setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          setTimeout(() => setOpen(false), 120);
        }}
        onKeyDown={(e) => {
          if (!showDropdown || rendered.length === 0) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setHighlight((h) => Math.min(rendered.length - 1, h + 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setHighlight((h) => Math.max(0, h - 1));
          } else if (e.key === 'Enter') {
            const row = rendered[highlight];
            if (row) {
              e.preventDefault();
              pick(row.fullName);
            }
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
        placeholder={placeholder}
      />
      {showDropdown && anchor
        ? createPortal(
        // Runtime geometry: pinned to the input's measured rect. Above the
        // modal shells, which sit at 1000. Anything that can open this field is
        // itself inside one of them.
        <Stack
          style={{
            position: 'fixed',
            top: anchor.top,
            left: anchor.left,
            width: anchor.width,
            zIndex: 1100,
          }}
        >
          <PopoverSurface flush>
            {/* The surface's 1px border sits outside this box, so the cap is
                the measured height less the two borders. */}
            <Stack style={{ maxHeight: anchor.maxHeight - 2 }}>
              <Row justify="between" gap={3} paddingX={2.5} paddingY={1.5}>
                <Text size="2xs" tone="secondary" truncate>
                  {headerLabel}
                </Text>
                {manageRepoAccessUrl ? (
                  <Stack as="span" noShrink>
                    <Text size="2xs" tone="secondary">
                      {/* mousedown beats input.blur so the dropdown stays open
                          long enough for the navigation to happen. */}
                      <TextLink
                        tone="quiet"
                        href={manageRepoAccessUrl}
                        target="_blank"
                        rel="noreferrer"
                        onMouseDown={(e) => e.stopPropagation()}
                      >
                        Manage on GitHub
                      </TextLink>
                    </Text>
                  </Stack>
                ) : null}
              </Row>
              <Divider />
              {/* The list fills whatever the measured anchor allows and scrolls
                  inside it, rather than a fixed 240 that could overhang the
                  viewport now that the dropdown is positioned against it. */}
              {rendered.length > 0 ? (
                <Stack scroll padding={1}>
                  {rendered.map((r, i) => {
                    const active = i === highlight;
                    return (
                      <MenuItem
                        key={r.fullName}
                        // A plain button, as before: the input owns the
                        // keyboard, so these are not menu items to AT.
                        role="button"
                        data-highlighted={active ? '' : undefined}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          pick(r.fullName);
                        }}
                        onMouseEnter={() => setHighlight(i)}
                      >
                        <Text size="sm">
                          <Row as="span" gap={2} align="baseline">
                            <Text mono weight="medium">
                              {r.fullName}
                            </Text>
                            {r.private ? (
                              <Text size="2xs" tone="secondary">private</Text>
                            ) : null}
                            {r.badge ? (
                              <Text size="2xs" tone="secondary">{r.badge}</Text>
                            ) : null}
                            {r.language ? (
                              <Text size="2xs" tone="secondary">· {r.language}</Text>
                            ) : null}
                            {r.description ? (
                              <Text size="xs" tone="secondary" truncate>
                                — {r.description}
                              </Text>
                            ) : null}
                          </Row>
                        </Text>
                      </MenuItem>
                    );
                  })}
                  {hasMore ? (
                    // Sits at the END of the scrolled list, not pinned — you reach it
                    // by scrolling to the bottom. mousedown (not click) beats the
                    // input's blur, same as the rows, so the reveal lands.
                    <Row justify="center" padding={2}>
                      <Button
                        size="sm"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setVisibleCount((c) => c + PAGE);
                        }}
                      >
                        Show {Math.min(PAGE, repos.length - visibleCount)} more
                      </Button>
                    </Row>
                  ) : null}
                </Stack>
              ) : null}
            </Stack>
          </PopoverSurface>
        </Stack>,
            document.body,
          )
        : null}
    </div>
  );
}
