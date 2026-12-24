// Project a raw Figma node subtree down to a compact shape the agent can
// reason about without drowning in geometry. Raw Figma nodes carry
// absoluteBoundingBox, fills, strokes, effects, constraints, styleOverrideTable,
// and vector geometry on every node, so a real frame is easily hundreds of KB
// of JSON. We keep only what maps to UI structure: box, text, fills→hex, type,
// basic auto-layout, and children (recursively). This is the single biggest
// lever on both context size and node→component mapping quality.

import type { RawFigmaNode } from '../outbound/figmaApi.js';

export interface NormalizedNode {
  id: string;
  name: string;
  type: string;
  box: { x: number; y: number; w: number; h: number };
  text?: string;
  fill?: string; // top solid fill as #rrggbb
  fontSize?: number;
  fontWeight?: number;
  cornerRadius?: number;
  // Auto-layout hints (Figma's flexbox analog), when present.
  layout?: { mode: 'row' | 'column'; gap?: number; padding?: number };
  children?: NormalizedNode[];
}

// Total serialized-char budget for one frame's normalized tree fed to the
// model. Beyond this we stop recursing into deeper children (the agent can
// pull more via read_figma_node). Keeps a rich frame from blowing the context.
const CHAR_BUDGET = 24_000;

function rgbToHex(c: { r: number; g: number; b: number }): string {
  const to2 = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  return `#${to2(c.r)}${to2(c.g)}${to2(c.b)}`;
}

function topSolidFill(node: RawFigmaNode): string | undefined {
  const fills = node.fills as Array<{ type?: string; visible?: boolean; color?: { r: number; g: number; b: number } }> | undefined;
  if (!Array.isArray(fills)) return undefined;
  for (const f of fills) {
    if (f?.visible === false) continue;
    if (f?.type === 'SOLID' && f.color) return rgbToHex(f.color);
  }
  return undefined;
}

function textStyle(node: RawFigmaNode): { fontSize?: number; fontWeight?: number } {
  const style = node.style as { fontSize?: number; fontWeight?: number } | undefined;
  if (!style) return {};
  return { fontSize: style.fontSize, fontWeight: style.fontWeight };
}

function autoLayout(node: RawFigmaNode): NormalizedNode['layout'] {
  const mode = node.layoutMode as string | undefined;
  if (mode !== 'HORIZONTAL' && mode !== 'VERTICAL') return undefined;
  return {
    mode: mode === 'HORIZONTAL' ? 'row' : 'column',
    gap: typeof node.itemSpacing === 'number' ? node.itemSpacing : undefined,
    padding: typeof node.paddingLeft === 'number' ? node.paddingLeft : undefined,
  };
}

// Round to whole pixels: sub-pixel precision is noise for our purposes and
// bloats the JSON.
function box(node: RawFigmaNode): NormalizedNode['box'] {
  const b = node.absoluteBoundingBox;
  if (!b) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
}

interface Budget {
  used: number;
}

function projectOne(node: RawFigmaNode, budget: Budget): NormalizedNode {
  const n: NormalizedNode = {
    id: node.id,
    name: typeof node.name === 'string' ? node.name.slice(0, 120) : '',
    type: node.type,
    box: box(node),
  };
  const characters = node.characters as string | undefined;
  if (typeof characters === 'string' && characters.length > 0) {
    n.text = characters.slice(0, 500);
    const ts = textStyle(node);
    if (ts.fontSize) n.fontSize = ts.fontSize;
    if (ts.fontWeight) n.fontWeight = ts.fontWeight;
  }
  const fill = topSolidFill(node);
  if (fill) n.fill = fill;
  if (typeof node.cornerRadius === 'number') n.cornerRadius = node.cornerRadius;
  const layout = autoLayout(node);
  if (layout) n.layout = layout;

  // Rough running char count so we can stop recursing when the budget is spent.
  budget.used += n.name.length + (n.text?.length ?? 0) + 80;

  const kids = Array.isArray(node.children) ? node.children : [];
  if (kids.length > 0 && budget.used < CHAR_BUDGET) {
    const projected: NormalizedNode[] = [];
    for (const k of kids) {
      if (budget.used >= CHAR_BUDGET) break;
      // Skip fully off-canvas / zero-size decorative nodes.
      projected.push(projectOne(k, budget));
    }
    if (projected.length > 0) n.children = projected;
  }
  return n;
}

export function normalizeNode(node: RawFigmaNode): NormalizedNode {
  return projectOne(node, { used: 0 });
}

// Enumerate the top-level frame-like children of a page/document node. A
// "frame" for our purposes is a FRAME / COMPONENT / SECTION / INSTANCE with a
// bounding box: the artboards a designer would think of as screens.
const FRAME_TYPES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'SECTION', 'INSTANCE']);

export interface EnumeratedFrame {
  nodeId: string;
  name: string;
  type: string;
  box: { x: number; y: number; w: number; h: number };
}

export function enumerateFrames(root: RawFigmaNode): EnumeratedFrame[] {
  const out: EnumeratedFrame[] = [];
  // Walk one level of pages (CANVAS) then collect their frame children; if the
  // root is itself a frame/section (a node-scoped fetch), collect it directly.
  const collectFrom = (node: RawFigmaNode) => {
    const kids = Array.isArray(node.children) ? node.children : [];
    for (const k of kids) {
      if (FRAME_TYPES.has(k.type) && k.absoluteBoundingBox) {
        out.push({ nodeId: k.id, name: k.name, type: k.type, box: box(k) });
      }
    }
  };
  if (root.type === 'DOCUMENT') {
    for (const page of root.children ?? []) collectFrom(page);
  } else if (root.type === 'CANVAS') {
    collectFrom(root);
  } else if (FRAME_TYPES.has(root.type)) {
    // Node-scoped fetch that landed directly on a frame: treat its children as
    // candidates, but also include the frame itself if it has no frame kids.
    const before = out.length;
    collectFrom(root);
    if (out.length === before && root.absoluteBoundingBox) {
      out.push({ nodeId: root.id, name: root.name, type: root.type, box: box(root) });
    }
  } else {
    collectFrom(root);
  }
  return out;
}
