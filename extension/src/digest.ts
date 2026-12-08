// Computed-DOM digest builder, run in the page by the content script over the
// element the user selected. It deliberately mirrors the shape of the worker's
// headless in-page serializer (`inPageDigest` in services/journey-worker/src/
// trace/capture.ts) so the extract agent sees one consistent format regardless
// of capture path. The difference, and the reason the extension exists, is that
// `getComputedStyle` here resolves the real colors/typography/layout from the
// user's own browser (external stylesheets, media queries, CSS variables,
// logged-in state), which the worker's jsdom fallback cannot.

const SKIP = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "LINK",
  "META",
  "HEAD",
  "SVG",
  "PATH",
]);

function short(s: string, n = 160): string {
  const flat = (s || "").replace(/\s+/g, " ").trim();
  return flat.length > n ? flat.slice(0, n) + "…" : flat;
}

function isVisible(el: Element): boolean {
  const cs = getComputedStyle(el);
  if (
    cs.display === "none" ||
    cs.visibility === "hidden" ||
    Number(cs.opacity) === 0
  )
    return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

// Per-node styling is deliberately not emitted as literals. See the long note
// on `styleBitsOf` in the worker's trace/capture.ts. In short: stamping
// `bg:rgb(255,102,0)` onto every node turns the digest into a paint-by-numbers
// sheet, and the agent then clones the source instead of translating it into
// the user's design system. Measured on the headless path: removing these
// literals took a page from 1 DS component and 2 hardcoded hex values to 74
// components and zero.
//
// This file must stay in step with that one. It is a deliberate second copy
// (the extension bundle cannot import from the worker), so a change there needs
// the same change here or the extension silently reintroduces the bug.
const palette = {
  bg: new Map<string, number>(),
  fg: new Map<string, number>(),
};
const bump = (m: Map<string, number>, k: string) =>
  m.set(k, (m.get(k) ?? 0) + 1);

function styleBitsOf(el: Element): string {
  const cs = getComputedStyle(el);
  const bits: string[] = [];
  const bg = cs.backgroundColor;
  if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent")
    bump(palette.bg, bg);
  if (cs.color) bump(palette.fg, cs.color);

  // Record type as a hierarchy level rather than a px size.
  const fs = parseFloat(cs.fontSize);
  if (fs >= 30) bits.push("type:display");
  else if (fs >= 22) bits.push("type:heading");
  else if (fs >= 18) bits.push("type:subheading");
  else if (fs && fs < 13) bits.push("type:fine");

  if (parseFloat(cs.fontWeight) >= 600) bits.push("emphasis:strong");

  // Layout intent is kept, because it is structural rather than cosmetic.
  if (cs.display && ["flex", "grid", "inline-flex"].includes(cs.display))
    bits.push(`display:${cs.display}`);
  if (cs.display === "flex" || cs.display === "inline-flex") {
    if (cs.flexDirection && cs.flexDirection !== "row")
      bits.push(`dir:${cs.flexDirection}`);
  }
  if (cs.borderRadius && cs.borderRadius !== "0px") bits.push("rounded");
  return bits.join(" ");
}

// The source's look, described qualitatively and never as values. An earlier
// version listed the top colors here labelled "do not reproduce", and the model
// used 6 of the 9 it was shown. The only reliable fix is to withhold them.
function renderPalette(): string {
  const parse = (c: string) => (c.match(/\d+/g) ?? []).slice(0, 3).map(Number);
  const luma = (c: string) => {
    const [r, g, b] = parse(c);
    return r === undefined ? null : (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  };
  const sat = (c: string) => {
    const [r, g, b] = parse(c);
    if (r === undefined) return 0;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    return mx === 0 ? 0 : (mx - mn) / mx;
  };
  let domBg: string | null = null;
  let domCount = -1;
  for (const [c, n] of palette.bg) {
    if (n > domCount) {
      domCount = n;
      domBg = c;
    }
  }
  const bgLuma = domBg ? luma(domBg) : null;
  const accented = Array.from(palette.bg.entries()).some(
    ([c, n]) => n >= 3 && sat(c) > 0.5,
  );

  const notes = [
    bgLuma === null
      ? null
      : bgLuma < 0.5
        ? "The source renders on a DARK surface."
        : "The source renders on a LIGHT surface.",
    accented ? "It leans on a saturated brand accent for emphasis." : null,
  ].filter(Boolean);
  if (!notes.length) return "";

  return [
    "# The source's look, described (no values given, by design)",
    ...notes,
    "Reproduce the light/dark INTENT using the design system's own tokens — pick the",
    "token that plays each role. The source's actual color values are deliberately",
    "not provided: they belong to another brand, and this is a translation.",
    "",
    "# Structure",
    "",
  ].join("\n");
}

export interface BuiltDigest {
  digest: string;
  title: string;
  url: string;
}

/**
 * Serialize `root` (and its subtree) into the bounded text digest. `maxChars`
 * bounds the payload the extension uploads; the worker re-clips to the model's
 * budget.
 */
export function buildDigest(
  root: Element,
  maxNodes = 1400,
  maxChars = 400_000,
): BuiltDigest {
  const lines: string[] = [];
  let count = 0;

  const walk = (el: Element, depth: number) => {
    if (count >= maxNodes || depth > 26) return;
    const tag = el.tagName.toUpperCase();
    if (SKIP.has(tag)) return;
    if (!isVisible(el)) return;
    count++;
    const indent = "  ".repeat(Math.min(depth, 18));
    const attrs: string[] = [];
    const id = el.getAttribute("id");
    const cls = el.getAttribute("class");
    const role = el.getAttribute("role");
    const href = el.getAttribute("href");
    const src = (el as HTMLImageElement).currentSrc || el.getAttribute("src");
    const alt = el.getAttribute("alt");
    const type = el.getAttribute("type");
    const placeholder = el.getAttribute("placeholder");
    const ariaLabel = el.getAttribute("aria-label");
    if (id) attrs.push(`#${id}`);
    if (cls && typeof cls === "string")
      attrs.push(`.${cls.trim().split(/\s+/).slice(0, 8).join(".")}`);
    if (role) attrs.push(`role=${role}`);
    if (type) attrs.push(`type=${type}`);
    if (ariaLabel) attrs.push(`aria=${JSON.stringify(short(ariaLabel, 60))}`);
    if (placeholder) attrs.push(`ph=${JSON.stringify(short(placeholder, 60))}`);
    if (href) attrs.push(`href=${JSON.stringify(short(href, 80))}`);
    if (src) attrs.push(`src=${JSON.stringify(short(src, 100))}`);
    if (alt) attrs.push(`alt=${JSON.stringify(short(alt, 80))}`);
    const styleBits = styleBitsOf(el);
    if (styleBits) attrs.push(`{${styleBits}}`);

    const directText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => (n.textContent || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(" ");
    const textPart = directText ? `  "${short(directText)}"` : "";

    lines.push(
      `${indent}<${tag.toLowerCase()}${attrs.length ? " " + attrs.join(" ") : ""}>${textPart}`,
    );
    for (const child of Array.from(el.children)) walk(child, depth + 1);
  };

  palette.bg.clear();
  palette.fg.clear();
  walk(root, 0);
  let digest = renderPalette() + lines.join("\n");
  if (digest.length > maxChars)
    digest = digest.slice(0, maxChars) + "\n…(digest truncated)";

  return { digest, title: document.title || "", url: location.href };
}
