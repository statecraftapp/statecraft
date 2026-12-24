// A free TCP port on 127.0.0.1, found by listening on port 0 and closing.
//
// Vite and the repo's own plugins may set `server.port`. Statecraft passes a
// real port number with `strictPort`, so the server never falls back to the
// repo's port or Vite's 5173.

import net from 'node:net';

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error('No free port found'))));
    });
  });
}
