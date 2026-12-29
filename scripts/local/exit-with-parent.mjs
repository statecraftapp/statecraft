// Preloaded into the worker and relay (`node --import <this file> …`) by
// stack.mjs. If the launcher dies without stopping them (SIGKILL, a crash),
// they are reparented, and this stops them rather than leaving them running
// on the stack's ports. Copied into the bundle by build.mjs.
const parent = process.ppid;
function parentExited() {
  if (process.platform !== 'win32') return process.ppid !== parent;
  if (!parent) return false;
  try {
    process.kill(parent, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}
setInterval(() => {
  if (parentExited()) {
    if (process.platform === 'win32') process.exit(0);
    process.kill(process.pid, 'SIGTERM');
  }
}, 2000).unref();
