/**
 * Whether a design system's latest build failed, read from `lastBuild`.
 *
 * Only build attempts write `lastBuild` (the desktop daemon's build loop), so
 * the browser's resolve pass and the health checks cannot turn a failure into
 * "ok". A failure counts as current only when it is newer than the last
 * publish: a later publish, from CI or from any computer, means frames use a
 * newer bundle than the one that failed.
 *
 * Used by the "On this Mac" row, the YAML page and the design system page, so
 * the three cannot disagree.
 */

export type BuildErrorFields = {
  title: string;
  detail: string;
  suggestion?: string;
  logPath?: string;
};

export type LastBuildLike = {
  status: string;
  startedAtMs: number;
  completedAtMs?: number;
  error?: BuildErrorFields;
};

/** The most lines of detail the "On this Mac" row shows. */
export const DETAIL_MAX_LINES = 6;
/** The most characters of detail the "On this Mac" row shows. */
export const DETAIL_MAX_CHARS = 400;

export type CurrentBuildFailure = {
  title: string;
  /** The reason, cleaned and cut to length. `null` when there is none. */
  detail: string | null;
  suggestion: string | null;
  /** When the failed build finished, in epoch ms. */
  failedAtMs: number;
};

/**
 * `text` with each home folder replaced by `~`: `/Users/<name>`,
 * `/home/<name>`, `/root` and `C:\Users\<name>`. The rest of the path stays,
 * so a reader can still find the file in their own copy of the repo.
 */
export function redactHomePaths(text: string): string {
  return text
    .replace(/(?:\/Users|\/home)\/[^/\s'"`:;,()<>]+/g, '~')
    .replace(/(?<![\w.~])\/root(?=\/)/g, '~')
    .replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s'"`:;,()<>]+/gi, '~');
}

/**
 * `lastBuild` as every member of the workspace may read it: no home folder in
 * any text. A daemon from before this change wrote absolute paths, so the
 * server removes them as well as the daemon.
 */
export function shareableLastBuild<T extends LastBuildLike>(lastBuild: T | undefined): T | undefined {
  if (!lastBuild?.error) return lastBuild;
  const { title, detail, suggestion, logPath } = lastBuild.error;
  return {
    ...lastBuild,
    error: {
      ...lastBuild.error,
      title: redactHomePaths(title),
      detail: redactHomePaths(detail),
      ...(suggestion !== undefined ? { suggestion: redactHomePaths(suggestion) } : {}),
      ...(logPath !== undefined ? { logPath: redactHomePaths(logPath) } : {}),
    },
  };
}

/**
 * The reason to show under a failed build's title. Removes the loader's
 * "manifest at <absolute path>:" opening, which a daemon from before this
 * change still writes, and any home folder. Then cuts the text to
 * `DETAIL_MAX_LINES` lines and `DETAIL_MAX_CHARS` characters, ending with "…"
 * when it was cut.
 */
export function cleanBuildDetail(detail: string): string | null {
  const text = redactHomePaths(
    detail.replace(/^manifest at (?:\/|~|[A-Za-z]:)[^\n]*?\.ya?ml: /, ''),
  );
  const lines = text
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l, i, all) => l !== '' || (i > 0 && all[i - 1] !== ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return null;

  let out = lines.slice(0, DETAIL_MAX_LINES).join('\n');
  let cut = lines.length > DETAIL_MAX_LINES;
  if (out.length > DETAIL_MAX_CHARS) {
    out = out.slice(0, DETAIL_MAX_CHARS - 1).trimEnd();
    cut = true;
  }
  return cut ? `${out}…` : out;
}

/**
 * The failure of the latest build, or `null` when the latest build did not
 * fail, or a publish has happened since.
 *
 * @param publishedAtMs `publishedBundle.publishedAt`, when the row has one.
 */
export function currentBuildFailure(
  lastBuild: LastBuildLike | null | undefined,
  publishedAtMs?: number | null,
): CurrentBuildFailure | null {
  if (!lastBuild || lastBuild.status !== 'failed' || !lastBuild.error) return null;
  const failedAtMs = lastBuild.completedAtMs ?? lastBuild.startedAtMs;
  if (publishedAtMs != null && publishedAtMs >= failedAtMs) return null;
  const { title, detail, suggestion } = lastBuild.error;
  return {
    title: redactHomePaths(title),
    detail: cleanBuildDetail(detail),
    suggestion: suggestion ? redactHomePaths(suggestion) : null,
    failedAtMs,
  };
}
