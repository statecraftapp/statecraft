import { useMemo } from 'react';
import dagre from 'dagre';
import { State, Transition } from '../types';

export interface FramePosition {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface GraphLayout {
    positions: Map<string, FramePosition>;
    bounds: { width: number; height: number };
}

const PADDING = 64;
const FRAME_HEIGHT_EST = 700;
const DEFAULT_WIDTH = 320;
const RANKSEP = 180;
const NODESEP = 96;

function frameWidth(state: State): number {
    const w = state.width;
    if (typeof w === 'number') return w;
    return DEFAULT_WIDTH;
}

function heightFor(id: string, measured?: Map<string, number>): number {
    const m = measured?.get(id);
    if (m && m > 0) return m;
    return FRAME_HEIGHT_EST;
}

export function useGraphLayout(
    states: State[],
    transitions: Transition[],
    measuredHeights?: Map<string, number>
): GraphLayout {
    const widthsKey = states.map(s => `${s.id}:${frameWidth(s)}`).join('|');
    const edgesKey = transitions.map(t => `${t.fromStateId}>${t.toStateId}`).join('|');
    const orderKey = states.map(s => s.id).join('|');
    const heightsKey = states
        .map(s => `${s.id}:${Math.round(heightFor(s.id, measuredHeights))}`)
        .join('|');
    // Manually-pinned frames (dragged by their name) carry persisted x/y;
    // changing a pin must invalidate the memo just like widths/edges do.
    const pinnedKey = states
        .map(s => (s.x != null && s.y != null ? `${s.id}:${s.x},${s.y}` : ''))
        .join('|');

    // eslint-disable-next-line react-hooks/exhaustive-deps
    return useMemo(() => computeGraphLayout(states, transitions, measuredHeights), [widthsKey, edgesKey, orderKey, heightsKey, pinnedKey]);
}

/**
 * Pure layout computation behind {@link useGraphLayout}. Exported so non-React
 * callers (e.g. the in-editor chat tool deciding where to drop a new canvas
 * draft) can recover the frame rects without a measured-height map. In the LR
 * layout the horizontal extent (right edge) depends only on widths and graph
 * structure, so a call with no `measuredHeights` still yields the exact right
 * edge; only the vertical spread is approximate.
 */
export function computeGraphLayout(
    states: State[],
    transitions: Transition[],
    measuredHeights?: Map<string, number>
): GraphLayout {
    const positions = new Map<string, FramePosition>();

        // A state with both x and y is "pinned": its persisted position wins
        // over the dagre/linear seed and dagre no longer reflows it.
        const isPinned = (s: State): boolean => s.x != null && s.y != null;
        // Right/bottom extent of every placed frame, so the canvas grows to
        // contain frames dragged past the auto-laid-out region.
        const extentsOf = (): { maxRight: number; maxBottom: number } => {
            let maxRight = 0;
            let maxBottom = 0;
            for (const p of positions.values()) {
                maxRight = Math.max(maxRight, p.x + p.width);
                maxBottom = Math.max(maxBottom, p.y + p.height);
            }
            return { maxRight, maxBottom };
        };

        if (states.length === 0) {
            return {
                positions,
                bounds: { width: 0, height: 0 },
            };
        }

        // No transitions: fall back to a linear row matching the old layout.
        if (transitions.length === 0) {
            let x = PADDING;
            let tallest = FRAME_HEIGHT_EST;
            for (const s of states) {
                const w = frameWidth(s);
                const h = heightFor(s.id, measuredHeights);
                if (isPinned(s)) {
                    // Pinned frames sit at their dragged position, but still
                    // reserve their row slot (we keep advancing `x`) so moving
                    // one frame never reflows the others; it just leaves a gap.
                    positions.set(s.id, { x: s.x!, y: s.y!, width: w, height: h });
                } else {
                    tallest = Math.max(tallest, h);
                    positions.set(s.id, { x, y: PADDING, width: w, height: h });
                }
                x += w + NODESEP;
            }
            const { maxRight, maxBottom } = extentsOf();
            return {
                positions,
                bounds: {
                    width: Math.max(x - NODESEP + PADDING, maxRight + PADDING),
                    height: Math.max(tallest + PADDING * 2, maxBottom + PADDING),
                },
            };
        }

        const g = new dagre.graphlib.Graph();
        g.setGraph({
            rankdir: 'LR',
            ranksep: RANKSEP,
            nodesep: NODESEP,
            marginx: PADDING,
            marginy: PADDING,
            ranker: 'network-simplex',
        });
        g.setDefaultEdgeLabel(() => ({}));

        for (const s of states) {
            g.setNode(s.id, { width: frameWidth(s), height: heightFor(s.id, measuredHeights) });
        }

        // Feed dagre only a forward DAG: pick one direction per pair (first seen
        // wins), skip self-loops, and skip edges that would close a cycle. The
        // TransitionOverlay re-derives all arrow paths from the final positions,
        // so omitting back-edges here doesn't hide them; it just prevents
        // dagre's cycle-breaking from jittering node Y positions.
        const validIds = new Set(states.map(s => s.id));
        const addedPairs = new Set<string>();
        const adjacency = new Map<string, Set<string>>();
        const hasPath = (from: string, to: string): boolean => {
            if (from === to) return true;
            const stack = [from];
            const seen = new Set<string>([from]);
            while (stack.length) {
                const cur = stack.pop()!;
                const nexts = adjacency.get(cur);
                if (!nexts) continue;
                for (const n of nexts) {
                    if (n === to) return true;
                    if (!seen.has(n)) { seen.add(n); stack.push(n); }
                }
            }
            return false;
        };
        for (const t of transitions) {
            if (!validIds.has(t.fromStateId) || !validIds.has(t.toStateId)) continue;
            if (t.fromStateId === t.toStateId) continue;
            const fwdKey = `${t.fromStateId}>${t.toStateId}`;
            const revKey = `${t.toStateId}>${t.fromStateId}`;
            if (addedPairs.has(fwdKey) || addedPairs.has(revKey)) continue;
            // Skip if adding from→to would create a cycle.
            if (hasPath(t.toStateId, t.fromStateId)) continue;
            addedPairs.add(fwdKey);
            if (!adjacency.has(t.fromStateId)) adjacency.set(t.fromStateId, new Set());
            adjacency.get(t.fromStateId)!.add(t.toStateId);
            g.setEdge(t.fromStateId, t.toStateId);
        }

        dagre.layout(g);

        for (const s of states) {
            // Pinned frames win over dagre's computed position; dagre still
            // laid out the unpinned frames around them.
            if (isPinned(s)) {
                const n = g.node(s.id);
                positions.set(s.id, {
                    x: s.x!,
                    y: s.y!,
                    width: n?.width ?? frameWidth(s),
                    height: n?.height ?? heightFor(s.id, measuredHeights),
                });
                continue;
            }
            const n = g.node(s.id);
            if (!n) continue;
            const w = n.width;
            const h = n.height;
            const x = n.x - w / 2;
            const y = n.y - h / 2;
            positions.set(s.id, { x, y, width: w, height: h });
        }

        const graph = g.graph();
        const { maxRight, maxBottom } = extentsOf();
        return {
            positions,
            bounds: {
                width: Math.max(maxRight + PADDING, graph.width ?? 0),
                height: Math.max(maxBottom + PADDING, graph.height ?? 0),
            },
        };
}
