import type { ActivityEntry } from '../../ui';
import { summariseTool } from './toolSummary';

/** A transcript turn as every run table stores it. */
export interface ActivityTurn {
  _id?: string;
  _creationTime?: number;
  /** Set by tables that record their own write time. */
  ts?: number;
  role: string;
  kind: string; // 'message' | 'tool_use' | 'tool_result' | 'phase'
  content: string;
}

function phaseLabel(content: string): { label: string; detail?: string } {
  try {
    const v = JSON.parse(content) as { phase?: unknown; label?: unknown };
    const phase = typeof v.phase === 'string' ? v.phase : undefined;
    const label = typeof v.label === 'string' ? v.label : undefined;
    if (phase) return { label: humanise(phase), detail: label };
    if (label) return { label };
  } catch {
    /* plain text */
  }
  return { label: content.trim() || 'Phase' };
}

/** `connecting_folder` → `Connecting folder`. Leaves prose alone. */
function humanise(slug: string): string {
  if (!/^[a-z0-9_:-]+$/.test(slug)) return slug;
  const words = slug.replace(/[_:-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Turn a run's transcript into ActivityLog entries. Each `tool_result` folds
 * into the `detail` of the `tool_use` before it, so a call and its answer read
 * as one line that expands.
 */
export function toActivityEntries(turns: ActivityTurn[]): ActivityEntry[] {
  const out: ActivityEntry[] = [];
  turns.forEach((t, i) => {
    const id = t._id ?? `turn-${i}`;
    const at = t.ts ?? t._creationTime ?? 0;
    if (t.kind === 'phase') {
      out.push({ kind: 'phase', id, at, ...phaseLabel(t.content) });
      return;
    }
    if (t.kind === 'tool_use') {
      const s = summariseTool(t.content);
      out.push({
        kind: 'tool',
        id,
        at,
        summary: s?.summary ?? (t.content.split('\n')[0]?.slice(0, 120) || 'Tool call'),
        icon: s?.icon ?? 'terminal',
        detail: t.content,
      });
      return;
    }
    if (t.kind === 'tool_result') {
      const prev = out[out.length - 1];
      if (prev && prev.kind === 'tool') {
        prev.detail = `${prev.detail ?? ''}\n\n${t.content}`.trim();
      } else {
        out.push({ kind: 'tool', id, at, summary: t.content.split('\n')[0]?.slice(0, 120) || 'Tool result', icon: 'terminal', detail: t.content });
      }
      return;
    }
    const text = t.content.trim();
    if (!text) return;
    out.push({
      kind: 'message',
      id,
      at,
      text,
      from: t.role === 'assistant' ? 'agent' : t.role === 'user' ? 'person' : 'system',
    });
  });
  return out;
}
