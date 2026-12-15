/**
 * Build failures: cleaning the text before the server stores it, and deciding
 * which failure each page shows.
 *
 * Every member of a workspace can read a design system's `status` and
 * `lastBuild`, so the server removes home folders, credentials in URLs and
 * any secret values the caller names before it saves them
 * (`cleanStatus`, `cleanBuildError`). The daemon cleans the text before it
 * sends it as well.
 *
 * Two places show a failed build:
 *
 * - The "On this Mac" row shows this computer's own last build, which the
 *   daemon keeps (`currentBuildFailure`).
 * - The YAML and design system pages show the shared `lastBuild`, but only to
 *   the member whose computer ran it, only while the row still has the publish
 *   the failure followed, and never on a row published by CI
 *   (`sharedBuildFailure`). The server orders the failure and the publish.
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
  phase?: string;
  error?: BuildErrorFields;
};

/** What replaces a secret or a credential in stored text. */
export const REMOVED = '[removed]';

/**
 * The shortest value treated as a secret. Shorter values, such as `1` or
 * `true`, would remove ordinary text.
 */
export const MIN_SECRET_LENGTH = 8;

/** The most lines of detail the "On this Mac" row shows. */
export const DETAIL_MAX_LINES = 6;
/** The most characters of detail the "On this Mac" row shows. */
export const DETAIL_MAX_CHARS = 400;

// Characters that end a path in running text.
const STOP = `'"\`:;,()<>`;

/**
 * `text` with each home folder replaced by `~`: `/Users/<name>`,
 * `/home/<name>`, `/root` and `C:\Users\<name>`. A name may contain spaces
 * when a separator follows it, as in `/Users/Ana Smith/code`. The rest of the
 * path stays, so a reader can still find the file in their own copy of the
 * repo.
 */
export function redactHomePaths(text: string): string {
  const name = (sep: string, stop: string) =>
    `(?:[^${sep}\\n${stop}]*[^${sep}\\s${stop}](?=[${sep}])|[^${sep}\\s${stop}]+)`;
  const esc = STOP.replace(/[\\\]^-]/g, '\\$&');
  return text
    .replace(new RegExp(`(?:\\/Users|\\/home)\\/${name('/', esc)}`, 'g'), '~')
    .replace(/(?<![\w.~])\/root(?=\/)/g, '~')
    .replace(new RegExp(`\\b[A-Za-z]:[\\\\/]Users[\\\\/]${name('\\\\/', esc)}`, 'gi'), '~');
}

/**
 * `text` with the user name and password of each URL removed, as in
 * `https://x-access-token:<token>@github.com/…`. Install and git errors print
 * these.
 */
export function redactUrlCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"`<>]+@/gi, `$1${REMOVED}@`);
}

/** `text` with each of `secrets` replaced by `[removed]`. Short values are skipped. */
export function redactValues(text: string, secrets: readonly string[]): string {
  let out = text;
  const values = secrets
    .filter((s) => s.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  for (const value of values) out = out.split(value).join(REMOVED);
  return out;
}

/** Text every member may read: no secret values, URL credentials or home folders. */
export function cleanSharedText(text: string, secrets: readonly string[] = []): string {
  return redactHomePaths(redactUrlCredentials(redactValues(text, secrets)));
}

/** A build error with every text field cleaned by `cleanSharedText`. */
export function cleanBuildError<T extends BuildErrorFields>(error: T, secrets: readonly string[] = []): T {
  const clean = (s: string) => cleanSharedText(s, secrets);
  return {
    ...error,
    title: clean(error.title),
    detail: clean(error.detail),
    ...(error.suggestion !== undefined ? { suggestion: clean(error.suggestion) } : {}),
    ...(error.logPath !== undefined ? { logPath: clean(error.logPath) } : {}),
  };
}

type StatusLike = {
  errors: Array<{
    message: string;
    hintTitle?: string;
    hintSuggestion?: string;
    command?: { command: string; cwd: string; reason: string };
  }>;
  warnings?: Array<{ message: string }>;
};

/**
 * A design system status with every text field cleaned by `cleanSharedText`:
 * each error's message, hint and setup command, and each warning.
 */
export function cleanStatus<T extends StatusLike>(status: T, secrets: readonly string[] = []): T {
  const clean = (s: string) => cleanSharedText(s, secrets);
  return {
    ...status,
    errors: status.errors.map((e) => ({
      ...e,
      message: clean(e.message),
      ...(e.hintTitle !== undefined ? { hintTitle: clean(e.hintTitle) } : {}),
      ...(e.hintSuggestion !== undefined ? { hintSuggestion: clean(e.hintSuggestion) } : {}),
      ...(e.command !== undefined
        ? {
            command: {
              ...e.command,
              command: clean(e.command.command),
              cwd: clean(e.command.cwd),
              reason: clean(e.command.reason),
            },
          }
        : {}),
    })),
    ...(status.warnings !== undefined
      ? { warnings: status.warnings.map((w) => ({ ...w, message: clean(w.message) })) }
      : {}),
  };
}

export type CurrentBuildFailure = {
  title: string;
  /** The reason, cleaned and cut to length. `null` when there is none. */
  detail: string | null;
  suggestion: string | null;
  /** When the failed build finished, in epoch ms. */
  failedAtMs: number;
};

/**
 * The reason to show under a failed build's title. Removes the loader's
 * "manifest at <absolute path>:" opening, which an older daemon still writes,
 * and any home folder. Then cuts the text to `DETAIL_MAX_LINES` lines and
 * `DETAIL_MAX_CHARS` characters, ending with "…" when it was cut.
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
  // By code point, so an emoji is never split in half.
  const chars = Array.from(out);
  if (chars.length > DETAIL_MAX_CHARS) {
    out = chars.slice(0, DETAIL_MAX_CHARS - 1).join('').trimEnd();
    cut = true;
  }
  return cut ? `${out}…` : out;
}

/**
 * The failure of this computer's own last build, for the "On this Mac" row, or
 * `null` when it did not fail. A publish from elsewhere does not hide it:
 * the daemon replaces the record as soon as this computer builds again.
 */
export function currentBuildFailure(
  lastBuild: LastBuildLike | null | undefined,
): CurrentBuildFailure | null {
  if (!lastBuild || lastBuild.status !== 'failed' || !lastBuild.error) return null;
  const { title, detail, suggestion } = lastBuild.error;
  return {
    title: redactHomePaths(title),
    detail: cleanBuildDetail(detail),
    suggestion: suggestion ? redactHomePaths(suggestion) : null,
    failedAtMs: lastBuild.completedAtMs ?? lastBuild.startedAtMs,
  };
}

/** A failed build as the YAML and design system pages show it. */
export type SharedBuildFailure = {
  title: string;
  /** When the failed build finished, in epoch ms. */
  failedAtMs: number;
  /** `publish` when the build worked and the upload failed. */
  stage: 'build' | 'publish';
  /** A new build after the failure is running. */
  rebuilding: boolean;
};

type SharedRowLike = {
  lastBuild?: LastBuildLike & { userId?: string; basePublishedAt?: number };
  publishedBundle?: { publishedAt: number; publisherKind?: 'desktop' | 'ci' };
  manifestSource?: string;
};

/**
 * The failed build the YAML and design system pages show to `viewerUserId`,
 * or `null`. A failure is shown only:
 *
 * - to the member whose computer ran the build, because it may be an edit
 *   nobody else has
 * - while the row still has the publish the failure followed, as the server
 *   recorded it in `basePublishedAt`
 * - on a row not published by CI, because a member's computer says nothing
 *   about the CI build
 *
 * While a rebuild after the failure runs, the failure stays, marked
 * `rebuilding`.
 */
export function sharedBuildFailure(
  row: SharedRowLike,
  viewerUserId: string | null | undefined,
): SharedBuildFailure | null {
  const lb = row.lastBuild;
  if (!lb?.error || (lb.status !== 'failed' && lb.status !== 'building')) return null;
  if (!viewerUserId || lb.userId !== viewerUserId) return null;
  if (row.manifestSource === 'ci' || row.publishedBundle?.publisherKind === 'ci') return null;
  if (lb.basePublishedAt === undefined) return null;
  if ((row.publishedBundle?.publishedAt ?? 0) !== lb.basePublishedAt) return null;
  return {
    title: lb.error.title,
    failedAtMs: lb.completedAtMs ?? lb.startedAtMs,
    stage: lb.phase === 'publish' ? 'publish' : 'build',
    rebuilding: lb.status === 'building',
  };
}
