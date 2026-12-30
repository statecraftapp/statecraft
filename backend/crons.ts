// Scheduled Backend jobs.
//
// Each export ties an `internal.*` handler to a cron expression. Keep this
// file lean — long-running logic belongs in the referenced internal function,
// not inline here.

import { cronJobs } from '../server/runtime/server';
import { internal } from './_generated/api';

const crons = cronJobs();

// Catches ephemeral PR-review-scoped DS rows whose worker died before the
// finally-block cleanup ran. Conservative: only sweeps rows whose parent
// has been terminal for over an hour, so a 30-min cadence is plenty. Worst
// case latency for a leak is one sweep interval after the hour-old threshold
// is hit. (Was 5 min; the sweep now reads only via the `by_is_ephemeral`
// index so each run is cheap, but the hour tolerance makes frequent polling
// pointless anyway.)
crons.interval(
  'pr-review ephemeral DS cleanup',
  { minutes: 30 },
  internal.prReviewRuns._cleanupEphemeralDsSweep,
  {},
);

// Backstop for the sampled append-time compaction trigger (issue #266).
//
// `appendYjsRow` checks roughly one append in 64 and schedules a compaction if
// the log is over the threshold, which keeps the check off the hot editing path.
// A project that stops being edited just under that sample would otherwise sit
// over target indefinitely, so sweep periodically as well.
//
// Half-hourly is often enough. An over-target log costs storage and load time
// but stays correct, so nothing breaks while it waits.
crons.interval(
  'yjs log compaction sweep',
  { minutes: 30 },
  internal.yjsCompaction.sweepAll,
  {},
);

// Reaps `_storage` blobs whose caller uploaded bytes and never called `record`
// (or whose `record` threw, rolling back its inline delete). Watermark-bounded
// so idle ticks read only the single cursor row.
crons.interval(
  'unrecorded storage blob sweep',
  { minutes: 15 },
  internal.storageSweep.sweepUnrecorded,
  {},
);

// Reaps expired or consumed PKCE desktop auth tickets so `desktopAuthTickets`
// stays bounded.
crons.interval(
  'desktop auth ticket sweep',
  { minutes: 30 },
  internal.desktopAuth.sweepExpired,
  {},
);

export default crons;
