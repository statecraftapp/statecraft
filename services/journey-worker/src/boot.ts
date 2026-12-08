// Worker entry point. Registers the process-level backstops before the module
// graph loads, then reaches `index.ts` through a dynamic import so a module
// that fails to resolve is reported rather than killing the process silently.
//
// Registering an `unhandledRejection` listener SUPPRESSES Node's default
// crash-on-unhandled-rejection. That is the right trade here: every claimed run
// goes through `runEnvelope.startTrackedRun`, which catches its own rejections,
// so anything arriving here is unexpected, and a worker carrying other
// in-flight runs is better served by surviving one stray rejection than by
// taking them all down with it. An `uncaughtException` still exits, because
// process state after one is untrustworthy.
process.on('unhandledRejection', (reason) => {
  console.error('[boot] unhandled rejection', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[boot] uncaught exception', err);
  process.exit(1);
});

try {
  await import('./index.js');
} catch (err) {
  // console.error rather than `log`: the log substrate lives in the graph that
  // just failed to load.
  console.error('[boot] worker failed to start', err);
  process.exit(1);
}

export {};
