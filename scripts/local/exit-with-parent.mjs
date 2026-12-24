// Preloaded into the worker and relay (`node --import <this file> …`) by
// stack.mjs. If the launcher dies without stopping them (SIGKILL, a crash),
// they are reparented, and this stops them rather than leaving them running
// on the stack's ports. Copied into the bundle by build.mjs.
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.kill(process.pid, 'SIGTERM');
}, 2000).unref();
