// Entry point for the embedded MIT Statecraft backend (`dist-local/backend/backend.mjs`).
// Must be dynamically imported AFTER `stack.mjs` configures `process.env` so
// module-level config checks (e.g. `emailConfigured()` in `backend/auth.ts`)
// observe the active operator settings.

import http from 'node:http';
import {
  backendModules,
  crons,
  http as httpRoutes,
  schema,
} from '../backend/_generated/modules.js';
import { createJwtVerifier } from './auth/index.js';
import { StatecraftSqliteEngine } from './runtime/sqliteEngine.js';
import { StatecraftHttpBackend } from './runtime/httpServer.js';
import { YDocRoomManager } from './runtime/ydocRooms.js';
import type { UserIdentity } from './runtime/server.js';

/**
 * Backend modules whose functions read the Yjs log (`backend/lib/yjsLog.ts`,
 * `backend/lib/yjsRunReads.ts`). RPCs into these flush pending room edits
 * first. `scripts/check-yjs-log-guard.ts` keeps this list complete.
 */
export const YJS_LOG_READER_MODULES: ReadonlySet<string> = new Set([
  'componentEdits',
  'componentImports',
  'designSystemPreviewRuns',
  'designSystems',
  'exportRuns',
  'figmaImports',
  'journeyImports',
  'mcpWrite',
  'play',
  'prReviewRuns',
  'projects',
  'proposalRuns',
  'frames',
  'sync',
  'traceRuns',
  'trash',
  'yjsUpdates',
]);

export interface StartBackendOptions {
  dbPath: string;
  storageDir: string;
  port: number;
  sitePort?: number;
  host?: string;
  adminSecret: string;
  backendOrigin: string;
  version?: string;
  log?: (msg: string) => void;
}

export interface RunningBackend {
  readonly engine: StatecraftSqliteEngine;
  readonly httpBackend: StatecraftHttpBackend;
  readonly ydocRooms: YDocRoomManager;
  runMutation: <T = unknown>(
    fnPath: string,
    args?: Record<string, unknown>,
  ) => Promise<T>;
  runQuery: <T = unknown>(
    fnPath: string,
    args?: Record<string, unknown>,
  ) => Promise<T>;
  runAction: <T = unknown>(
    fnPath: string,
    args?: Record<string, unknown>,
  ) => Promise<T>;
  close: () => Promise<void>;
}

function listenServer(
  server: http.Server,
  port: number,
  host: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

export async function startBackendServer(
  opts: StartBackendOptions,
): Promise<RunningBackend> {
  const host = opts.host ?? '127.0.0.1';
  const onError = (label: string, err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    opts.log?.(`[backend:${label}] ${msg}`);
  };

  let jwtVerifier: (token: string | null) => Promise<UserIdentity | null> = async () => null;
  const engine = new StatecraftSqliteEngine({
    dbPath: opts.dbPath,
    storageDir: opts.storageDir,
    signingSecret: opts.adminSecret,
    getPublicBaseUrl: () => opts.backendOrigin,
    schema,
    modules: backendModules,
    httpRouter: httpRoutes,
    crons,
    resolveAuthIdentity: (token) => jwtVerifier(token),
    onError,
  });
  jwtVerifier = createJwtVerifier(engine);

  const ydocRooms = new YDocRoomManager({
    engine,
    verifyJwt: jwtVerifier,
    onError,
  });

  const httpBackend = new StatecraftHttpBackend({
    engine,
    adminSecret: opts.adminSecret,
    verifyJwt: jwtVerifier,
    version: opts.version ?? 'statecraft-mit-1.0.0',
    onUpgrade: (req, socket, head) => ydocRooms.tryHandleUpgrade(req, socket, head),
    // Functions that read the Yjs log from SQLite must see edits still held
    // in a room's flush window, so those rooms are flushed first.
    beforeRpc: async (_kind, path, args) => {
      if (!ydocRooms.hasPendingEdits()) return;
      const moduleName = path.split(':')[0] ?? '';
      if (!YJS_LOG_READER_MODULES.has(moduleName)) return;
      if (typeof args.projectId === 'string') {
        await ydocRooms.flushProject(args.projectId);
      } else {
        await ydocRooms.flushAll();
      }
    },
    beforeHttpAction: async () => {
      if (ydocRooms.hasPendingEdits()) await ydocRooms.flushAll();
    },
    onOldSync: async (identity) => {
      await engine.runMutation('notifications:oldSyncRefused', {}, { allowInternal: true, identity });
    },
    onError,
  });

  // Before the server answers anyone, so sync always finds an ID.
  await engine.runMutation('sync:ensureServerIdentity', {}, { allowInternal: true });

  const servers: http.Server[] = [];

  const apiServer = http.createServer();
  httpBackend.attachToServer(apiServer, opts.backendOrigin);
  await listenServer(apiServer, opts.port, host);
  servers.push(apiServer);

  if (opts.sitePort && opts.sitePort !== opts.port) {
    const siteServer = http.createServer();
    httpBackend.attachToServer(siteServer, process.env.BACKEND_SITE_URL || opts.backendOrigin);
    await listenServer(siteServer, opts.sitePort, host);
    servers.push(siteServer);
  }

  return {
    engine,
    httpBackend,
    ydocRooms,
    runMutation: <T = unknown>(fnPath: string, args?: Record<string, unknown>) =>
      engine.runMutation<T>(fnPath, args ?? {}, { allowInternal: true }),
    runQuery: <T = unknown>(fnPath: string, args?: Record<string, unknown>) =>
      engine.runQuery<T>(fnPath, args ?? {}, { allowInternal: true }),
    runAction: <T = unknown>(fnPath: string, args?: Record<string, unknown>) =>
      engine.runAction<T>(fnPath, args ?? {}, { allowInternal: true }),
    close: async () => {
      await ydocRooms.close();
      httpBackend.close();
      await Promise.all(servers.map((s) => closeServer(s)));
      await engine.close();
    },
  };
}
