import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Divider, Input, MenuItem, PopoverSurface, Row, Stack, Text, TextLink } from '../../ui';

// Page size for internal pagination. Parents pass the full filtered list so
// "Show more" and the header total count stay accurate.
const PAGE = 50;

export interface RepoComboboxEntry {
  fullName: string;
  private: boolean;
  language?: string | null;
  description?: string | null;
  /** Short qualifier rendered like `private` (e.g. "default" for HEAD branch, "tag" for a tag). */
  badge?: string | null;
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  // When false, the dropdown stays closed even if focused (e.g. no GitHub installation).
  ghReady: boolean;
  // Full filtered match set; paginated internally so "Show more" can reveal the rest.
  repos: RepoComboboxEntry[];
  // Total count before filtering, for the "N of M" header label.
  totalCount: number;
  loading: boolean;
  error: string | null;
  placeholder?: string;
  // Deep-link to the GitHub installation config page rendered in the dropdown header.
  manageRepoAccessUrl?: string | null;
  // Item noun for the header label (defaults to repo/repos; overridden for GitLab projects and branches).
  noun?: { singular: string; plural: string };
  // Replaces the default empty-list message.
  emptyLabel?: string;
  // Replaces "(sorted by recent activity)".
  orderNote?: string;
  // Focus input and open dropdown on mount. Off by default so modal forms aren't covered on open.
  autoFocus?: boolean;
  /** Input size (`lg` on raised import cards). */
  size?: 'regular' | 'lg';
}

/**
 * Pick-or-type combobox for GitHub repos, GitLab projects, and git branches.
 * Free-typing is supported for repos/refs not listed by the host API.
 *
 * - Suggestions render in a `document.body` portal (`position: fixed`) so
 *   scrolling ancestors like `OutboundModalShell` (`overflowY: auto`) don't clip them.
 * - Row picks fire on `mousedown` to beat the input's `blur` handler.
 * - Keyboard: arrows move highlight, Enter picks, Escape closes.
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

  // Reset pagination when the query or list changes (parents memoize `repos`).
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
  // Show "Showing X of Y" only when truncated by pagination.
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

  /** Position the dropdown below the input, or above if space below is too tight. */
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

  // Capture scroll events so scrolling inside a modal body also repositions the dropdown.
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
        // Above modal shells (zIndex 1000).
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
            {/* Subtract PopoverSurface's 1px top + bottom borders. */}
            <Stack style={{ maxHeight: anchor.maxHeight - 2 }}>
              <Row justify="between" gap={3} paddingX={2.5} paddingY={1.5}>
                <Text size="2xs" tone="secondary" truncate>
                  {headerLabel}
                </Text>
                {manageRepoAccessUrl ? (
                  <Stack as="span" noShrink>
                    <Text size="2xs" tone="secondary">
                      {/* Stop mousedown before input.blur closes the dropdown. */}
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
              {rendered.length > 0 ? (
                <Stack scroll padding={1}>
                  {rendered.map((r, i) => {
                    const active = i === highlight;
                    return (
                      <MenuItem
                        key={r.fullName}
                        // Input owns keyboard focus, so rows stay plain buttons rather than ARIA menu items.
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
                    // Uses onMouseDown to beat input.blur.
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
