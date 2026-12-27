import React, { useMemo, useState } from 'react';
import type { LocalAgentWriteBackFileDiff } from '../../lib/desktopTypes';
import { cx } from '../cx';
import { computeLineDiff, type DiffLine } from './computeLineDiff';
import s from './DiffViewer.module.css';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export interface DiffViewerProps {
  diff?: LocalAgentWriteBackFileDiff | null;
  loading?: boolean;
  error?: string | null;
}

export function DiffViewer({ diff, loading, error }: DiffViewerProps) {
  const [showFull, setShowFull] = useState(false);

  const computed = useMemo(() => {
    if (!diff || diff.binary) return null;
    return computeLineDiff(diff.before, diff.after);
  }, [diff]);

  if (loading) {
    return (
      <div className={s.root}>
        <div className={s.stateBox}>Loading diff…</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={s.root}>
        <div className={cx(s.stateBox, s.stateError)}>{error}</div>
      </div>
    );
  }

  if (!diff) {
    return null;
  }

  if (diff.binary) {
    return (
      <div className={s.root}>
        <div className={s.stateBox}>
          Binary file — text preview unavailable ({formatBytes(diff.beforeBytes)} → {formatBytes(diff.afterBytes)}).
        </div>
      </div>
    );
  }

  const truncated = diff.truncated || !!computed?.truncated;
  const hunks = computed?.hunks ?? [];
  const allLines = computed?.allLines ?? [];
  const hunkLineCount = hunks.reduce((sum, h) => sum + h.lines.length, 0);
  const canToggleFull = allLines.length > hunkLineCount && hunks.length > 0;

  const renderRows = (lines: DiffLine[], keyPrefix: string) =>
    lines.map((line, idx) => (
      <tr
        key={`${keyPrefix}-${idx}`}
        className={cx(
          s.lineRow,
          line.kind === 'add' && s.lineAdd,
          line.kind === 'del' && s.lineDel,
        )}
      >
        <td className={s.gutter}>{line.oldLine ?? ''}</td>
        <td className={s.gutter}>{line.newLine ?? ''}</td>
        <td className={s.sign}>
          {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
        </td>
        <td className={s.code}>{line.text || ' '}</td>
      </tr>
    ));

  return (
    <div className={s.root}>
      <div className={s.header}>
        <div className={s.meta}>
          <span className={s.statAdd}>+{computed?.additions ?? 0}</span>
          <span className={s.statDel}>-{computed?.deletions ?? 0}</span>
          {diff.conflict ? (
            <span className={cx(s.badge, s.badgeConflict)}>
              Conflict — comparing against current file on disk
            </span>
          ) : diff.newFile ? (
            <span className={cx(s.badge, s.badgeNew)}>New file</span>
          ) : null}
          {truncated ? <span className={s.badge}>Truncated preview</span> : null}
        </div>
        {canToggleFull ? (
          <button
            type="button"
            className={s.toggle}
            onClick={() => setShowFull((v) => !v)}
          >
            {showFull ? 'Show changes only' : 'Show full file'}
          </button>
        ) : null}
      </div>

      {allLines.length === 0 ? (
        <div className={s.stateBox}>No textual differences.</div>
      ) : (
        <div className={s.scroll}>
          <table className={s.table}>
            <tbody>
              {showFull || hunks.length === 0
                ? renderRows(allLines, 'full')
                : hunks.map((hunk, hIdx) => (
                    <React.Fragment key={`hunk-${hIdx}`}>
                      <tr className={s.hunkRow}>
                        <td colSpan={4} className={s.hunkCell}>
                          @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
                        </td>
                      </tr>
                      {renderRows(hunk.lines, `h${hIdx}`)}
                    </React.Fragment>
                  ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
