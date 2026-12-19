# Folder-import relay

The rendezvous point for **folder import**. It lets a folder-import
run's journey worker and the folder server on the user's machine (the desktop
app, `statecraft local start` or the CLI) exchange files when neither can reach
the other directly. The folder server dials out (no public ingress), and the
worker has no fixed address. Both dial this relay, name
the same `runId`, authenticate, and the relay bridges their sockets.

## What it does

1. A socket connects and sends one `hello` frame:
   - **serve** (folder server): `{ type:'hello', role:'serve', runId, secret }`
   - **worker** (journey worker): `{ type:'hello', role:'worker', runId, serviceToken, attemptId }`
2. The relay POSTs the presented credentials to the Statecraft backend
   `POST /api/folder-relay/verify`. The backend checks the run is a `kind:'folder'`
   run and that:
   - **serve** — `secret` hashes to the run's stored `folderRendezvous` secret
     and hasn't expired (minted by `authorizeFolderServe`);
   - **worker** — the service token carries the `journey:run` scope and
     `attemptId` matches the run's current claim (fences out a stale worker).
3. When a verified **serve** and **worker** for the same `runId` are both
   present, the relay sends each `{ type:'paired' }` and forwards every
   subsequent frame verbatim between them. Closing either closes both.

The relay **stores nothing** and **holds no secrets**. File bytes pass through
but are never written to disk, and the only thing that ever touches the backend is
the one-time per-connection auth check — per-file traffic never does (that's the
whole reason a direct socket is used instead of the database as the message bus).

## The wire protocol (post-pairing)

Forwarded verbatim; the relay doesn't parse it. For reference, the frames the
worker (`services/journey-worker/src/remoteSource.ts`) and daemon
(`daemon/core/src/folder_serve.rs`) speak:

- daemon → worker, once after `paired`:
  `{ type:'manifest', files:[{path,size}], truncated? }`
- worker → daemon: `{ type:'read', id, rel, offset }` /
  `{ type:'grep', id, pattern, glob?, flags? }`
- daemon → worker:
  `{ type:'read_result', id, status:'ok'|'denied'|'not_found'|'not_file'|'too_large'|'error', content?, totalChars?, truncated?, size?, message? }` /
  `{ type:'grep_result', id, status:'ok'|'error', hits?, capped?, message? }`

## Config

| Env | Required | Default | Meaning |
|-----|----------|---------|---------|
| `CONVEX_SITE_URL` | yes | — | Statecraft backend HTTP-action origin where `/api/folder-relay/verify` lives |
| `PORT` | no | `8787` (`8080` in Docker) | Listen port |
| `PAIR_TIMEOUT_MS` | no | `120000` | How long a first-arriving side waits for its peer |

Also set, elsewhere, so the two ends know where to dial:
- Backend: `FOLDER_RELAY_URL=wss://<editor-host>/relay` (read by
  `authorizeFolderServe` and handed to the daemon).
- Worker: `FOLDER_RELAY_URL=ws://127.0.0.1:3212` inside the container (read by
  `config.ts`).

## Run

```bash
npm install
CONVEX_SITE_URL=https://editor.statecraft.example.com npm run dev
```

## Deploy

The relay runs as part of the one-machine stack (`npm run local`) and inside
the team-server container. Run one instance only.

Pairing is in-memory per process, so a run's serve (daemon) and worker sockets
must reach the same process. Two instances behind one host name split them
(`waiting for peer`, then `pair timeout`, and the import fails with "timed out
waiting for your machine to connect").
