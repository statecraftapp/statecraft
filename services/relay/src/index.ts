// Statecraft folder-import relay (issue #223).
//
// The daemon on the user's machine dials OUT and the ephemeral Fly worker has
// no fixed address, so neither can connect to the other directly. This tiny
// always-on service is the meeting point: both sides dial it, name the same
// `runId` in a `hello` frame, and — once each authenticates — it bridges their
// two sockets and forwards frames verbatim. File bytes flow worker⇄daemon
// through here but are NEVER stored (this process keeps nothing on disk) and
// NEVER touch Convex (only the one-time per-connection auth check does).
//
// Auth is asymmetric and verified against Convex, so the relay itself holds no
// secrets and trusts neither side blindly:
//   - the SERVE side (daemon) proves it owns the run's serve grant with a
//     short-lived rendezvous secret minted by `authorizeFolderServe`;
//   - the WORKER side (Fly) proves it with its `journey:run` service token +
//     the run's current `attemptId` (fencing a stale worker out).
// Both must name the SAME runId and each verify, so one user's worker can
// never be paired to another user's daemon socket.
//
// Deliberately minimal: no framework, no persistence, no fan-out. One run =
// one serve socket + one worker socket. A second connection for a role that's
// already occupied is rejected.
//
// ⚠️ MUST run as a SINGLE instance. Pairing state lives in this process's
// memory (the `waiting` map below), so a run's serve + worker sockets have to
// reach the SAME machine. Across 2+ Fly machines the proxy can split them and
// neither ever pairs (`fly scale count 1` — see fly.toml). HA would need
// runId-sticky routing or a shared backplane; not worth it for a tiny relay.

import http from 'node:http';
import { WebSocketServer, WebSocket, type RawData } from 'ws';

const PORT = Number(process.env.PORT ?? 8787);
// Unset on Fly (all interfaces). A local install sets 127.0.0.1 so the relay
// is not reachable from the network the laptop is on.
const HOST = process.env.HOST || undefined;
// Convex HTTP Actions origin (the `.site` domain), e.g.
// https://<deployment>.convex.site — where /api/folder-relay/verify lives.
const CONVEX_SITE_URL = (process.env.CONVEX_SITE_URL ?? '').replace(/\/+$/, '');
// How long a first-arriving side waits for its peer before we give up and
// close it. The daemon usually connects a beat before the worker (it kicks the
// serve loop right after creating the run), but an ephemeral Fly machine can
// take a little while to boot and claim.
const PAIR_TIMEOUT_MS = Number(process.env.PAIR_TIMEOUT_MS ?? 120_000);

// Shared secret proving a `verify` request came from THIS relay, not an
// arbitrary internet caller. Sent as a bearer to Convex's public
// `/api/folder-relay/verify` route; Convex enforces it when its own
// FOLDER_RELAY_VERIFY_SECRET is set. Without this the route is an anonymous
// run-state enumeration oracle + cost amplifier. Set the SAME value on both
// this relay and the Convex deployment.
const VERIFY_SECRET = process.env.FOLDER_RELAY_VERIFY_SECRET ?? '';

// Control-frame ceiling. `hello` frames are tiny; file bytes flow only AFTER a
// pair is authenticated, and the only paired peer is the user's own daemon,
// which self-caps reads at 2 MB — so a 100 MB (ws default) pre-auth frame has
// no legitimate use and would let an anonymous socket OOM this 256 MB box.
const MAX_FRAME_BYTES = Number(process.env.RELAY_MAX_FRAME_BYTES ?? 8 * 1024 * 1024);
// DoS bounds: every accepted socket triggers one Convex verify, so cap the
// blast radius. These are generous vs. real usage (one daemon + one worker per
// run) but stop an anonymous flood from amplifying into Convex.
const MAX_TOTAL_SOCKETS = Number(process.env.RELAY_MAX_SOCKETS ?? 500);
const MAX_CONN_PER_IP_PER_MIN = Number(process.env.RELAY_MAX_CONN_PER_IP ?? 60);

if (!CONVEX_SITE_URL) {
  console.error('[relay] CONVEX_SITE_URL is required (the Convex .site origin)');
  process.exit(1);
}
if (!VERIFY_SECRET) {
  console.warn(
    '[relay] FOLDER_RELAY_VERIFY_SECRET is unset — the Convex verify route ' +
      'cannot distinguish this relay from an anonymous caller. Set it on both ' +
      'the relay and the Convex deployment before production.',
  );
}

// Per-IP connection rate limit (sliding 1-minute window) + a global socket cap.
let openSockets = 0;
const ipHits = new Map<string, { count: number; resetAt: number }>();
function ipConnAllowed(ip: string): boolean {
  const now = Date.now();
  // Bound the map: drop expired buckets whenever it grows.
  if (ipHits.size > 10_000) {
    for (const [k, v] of ipHits) if (v.resetAt < now) ipHits.delete(k);
  }
  const e = ipHits.get(ip);
  if (!e || e.resetAt < now) {
    ipHits.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  e.count += 1;
  return e.count <= MAX_CONN_PER_IP_PER_MIN;
}

type Role = 'serve' | 'worker';

interface HelloFrame {
  type: 'hello';
  role: Role;
  runId: string;
  secret?: string; // serve
  serviceToken?: string; // worker
  attemptId?: string; // worker
}

interface Waiting {
  ws: WebSocket;
  role: Role;
  timer: ReturnType<typeof setTimeout>;
}

// runId → the first side that arrived and is waiting for its peer.
const waiting = new Map<string, Waiting>();

const log = (msg: string, meta?: Record<string, unknown>) =>
  console.log(`[relay] ${msg}${meta ? ' ' + JSON.stringify(meta) : ''}`);

// A bare HTTP server so we can answer health checks (Fly needs a listener) and
// upgrade WS on the same port.
const server = http.createServer((req, res) => {
  if (req.url === '/healthz' || req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, maxPayload: MAX_FRAME_BYTES });

wss.on('connection', (ws, req) => {
  // Behind Fly's proxy the real client is in x-forwarded-for; fall back to the
  // socket peer for a direct connection.
  const xff = req.headers['x-forwarded-for'];
  const ip =
    (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim() ||
    req.socket.remoteAddress ||
    'unknown';

  // Global + per-IP admission control BEFORE we do any work (esp. the Convex
  // verify fetch each socket triggers).
  if (openSockets >= MAX_TOTAL_SOCKETS) {
    return closeWith(ws, 'relay at capacity');
  }
  if (!ipConnAllowed(ip)) {
    log('rate limited', { ip });
    return closeWith(ws, 'rate limited');
  }
  openSockets += 1;
  ws.once('close', () => {
    openSockets -= 1;
  });

  // Each socket must send a single `hello` before anything else. Until then it
  // is a stranger; ignore everything but the first parseable frame.
  let greeted = false;
  const helloTimer = setTimeout(() => {
    if (!greeted) closeWith(ws, 'no hello frame');
  }, 15_000);

  ws.once('message', async (data) => {
    clearTimeout(helloTimer);
    greeted = true;
    let hello: HelloFrame;
    try {
      hello = JSON.parse(data.toString()) as HelloFrame;
    } catch {
      return closeWith(ws, 'malformed hello');
    }
    if (hello.type !== 'hello' || (hello.role !== 'serve' && hello.role !== 'worker')) {
      return closeWith(ws, 'bad hello');
    }
    if (typeof hello.runId !== 'string' || !hello.runId.trim()) {
      return closeWith(ws, 'missing runId');
    }
    const runId = hello.runId.trim();

    const ok = await verifyWithConvex(hello, runId);
    if (!ok) {
      return closeWith(ws, 'unauthorized');
    }

    pair(ws, hello.role, runId);
  });

  ws.on('error', () => {
    /* handled by close */
  });
});

// Ask Convex whether this side is who it claims to be for this run. The relay
// holds no secrets — it just proxies the presented credentials.
async function verifyWithConvex(hello: HelloFrame, runId: string): Promise<boolean> {
  try {
    const res = await fetch(`${CONVEX_SITE_URL}/api/folder-relay/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(VERIFY_SECRET ? { authorization: `Bearer ${VERIFY_SECRET}` } : {}),
      },
      body: JSON.stringify({
        runId,
        role: hello.role,
        secret: hello.secret,
        serviceToken: hello.serviceToken,
        attemptId: hello.attemptId,
      }),
    });
    if (!res.ok) {
      log('verify http error', { runId, role: hello.role, status: res.status });
      return false;
    }
    const body = (await res.json()) as { ok?: boolean; reason?: string };
    if (!body.ok) log('verify rejected', { runId, role: hello.role, reason: body.reason });
    return body.ok === true;
  } catch (err) {
    log('verify threw', { runId, role: hello.role, error: String(err) });
    return false;
  }
}

// Register this authenticated side. If its peer is already waiting, bridge the
// two; otherwise park it until the peer arrives (or the timeout fires).
function pair(ws: WebSocket, role: Role, runId: string): void {
  let existing = waiting.get(runId);
  // A parked socket that has since closed is not a peer. Normally the close
  // handler below has already evicted it; this covers a close still in flight.
  // Bridging to it would leave the newcomer "paired" with nobody, and treating
  // it as an incumbent would reject a legitimate retry as a duplicate.
  if (existing && existing.ws.readyState !== WebSocket.OPEN) {
    clearTimeout(existing.timer);
    waiting.delete(runId);
    existing = undefined;
  }
  if (existing) {
    if (existing.role === role) {
      // Two of the same role for one run — the second is bogus (or a retry
      // after the first wedged). Reject the newcomer; keep the incumbent.
      log('duplicate role rejected', { runId, role });
      return closeWith(ws, `a ${role} side is already connected for this run`);
    }
    clearTimeout(existing.timer);
    waiting.delete(runId);
    bridge(runId, role === 'serve' ? ws : existing.ws, role === 'worker' ? ws : existing.ws);
    return;
  }
  const timer = setTimeout(() => {
    if (waiting.get(runId)?.ws === ws) {
      waiting.delete(runId);
      closeWith(ws, 'peer did not connect in time');
      log('pair timeout', { runId, role });
    }
  }, PAIR_TIMEOUT_MS);
  waiting.set(runId, { ws, role, timer });
  // Evict on close, not only on timeout. A worker gives up after 90 s and a
  // retry often follows within seconds; with the entry held for the full
  // 120 s, the retry was rejected as "a worker side is already connected".
  ws.once('close', () => {
    const entry = waiting.get(runId);
    if (entry?.ws === ws) {
      clearTimeout(entry.timer);
      waiting.delete(runId);
      log('parked side closed', { runId, role });
    }
  });
  log('waiting for peer', { runId, role });
}

// Transparent forward: everything either side sends after `paired` goes to the
// other, verbatim. Closing one closes the other.
function bridge(runId: string, serve: WebSocket, worker: WebSocket): void {
  log('paired', { runId });
  for (const ws of [serve, worker]) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'paired' }));
  }

  const forward = (to: WebSocket) => (data: RawData, isBinary: boolean) => {
    if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary });
  };
  serve.on('message', forward(worker));
  worker.on('message', forward(serve));

  let torndown = false;
  const teardown = (why: string) => {
    if (torndown) return;
    torndown = true;
    log('bridge closed', { runId, why });
    try {
      serve.close();
    } catch {
      /* ignore */
    }
    try {
      worker.close();
    } catch {
      /* ignore */
    }
  };
  serve.on('close', () => teardown('serve closed'));
  worker.on('close', () => teardown('worker closed'));
  serve.on('error', () => teardown('serve error'));
  worker.on('error', () => teardown('worker error'));
}

function closeWith(ws: WebSocket, reason: string): void {
  try {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'error', reason }));
    }
  } catch {
    /* ignore */
  }
  try {
    ws.close();
  } catch {
    /* ignore */
  }
}

server.listen(PORT, HOST, () => {
  log(`listening on ${HOST ?? ''}:${PORT}`, { convexSite: CONVEX_SITE_URL, pairTimeoutMs: PAIR_TIMEOUT_MS });
});
