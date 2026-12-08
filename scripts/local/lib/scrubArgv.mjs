// Removes a secret from a running child's command line, on Linux.
//
// `convex-local-backend` takes its instance secret only as `--instance-secret`
// (no environment variable, no file; checked against the pinned binary), and
// a command line is world-readable: `ps`, or `/proc/<pid>/cmdline`. Anyone who
// reads the instance secret can mint an admin key offline (adminKey.mjs).
//
// `/proc/<pid>/cmdline` is read from the process's own memory, between
// `arg_start` and `arg_end` in `/proc/<pid>/stat`. The backend copies its
// arguments when it parses them at start, so once it answers requests the
// original bytes are never read again, and the parent can overwrite them
// through `/proc/<pid>/mem`. That needs ptrace access, which the parent has
// over its own child under the default Yama setting, and in Docker's default
// profile.
//
// macOS has no equivalent: another process cannot write a child's memory
// without an entitlement. There the secret stays visible to `ps` for the
// backend's lifetime.
import fs from 'node:fs';

/**
 * Overwrites every copy of `secret` in `pid`'s argument area with `x`.
 *
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function scrubArgv(pid, secret) {
  if (process.platform !== 'linux') return { ok: false, reason: 'not Linux' };
  let fd;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Fields after the parenthesised command name start at field 3.
    // arg_start and arg_end are fields 48 and 49 (Linux 3.5 and later).
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const start = Number(fields[48 - 3]);
    const end = Number(fields[49 - 3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) {
      return { ok: false, reason: 'no argument range in /proc/<pid>/stat' };
    }
    fd = fs.openSync(`/proc/${pid}/mem`, 'r+');
    const area = Buffer.alloc(end - start);
    fs.readSync(fd, area, 0, area.length, start);
    const needle = Buffer.from(secret);
    const mask = Buffer.alloc(needle.length, 'x');
    for (let i = area.indexOf(needle); i !== -1; i = area.indexOf(needle, i + needle.length)) {
      fs.writeSync(fd, mask, 0, mask.length, start + i);
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const after = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  return after.includes(secret) ? { ok: false, reason: 'still present after writing' } : { ok: true };
}
