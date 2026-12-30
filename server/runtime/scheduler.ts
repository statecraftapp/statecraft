// MIT-licensed transactional job scheduler (`ctx.scheduler.runAfter`) and interval cron runner.

import type { DatabaseSync } from 'node:sqlite';
import type { WriteSet } from './sqliteEngine.js';
import {
  backendToJson,
  jsonToBackend,
  mintDocumentId,
  type GenericId,
} from './values.js';
import {
  getFunctionName,
  type CronJobSpec,
  type OptionalRestArgs,
  type SchedulableFunctionReference,
  type Scheduler,
} from './server.js';

export interface SchedulerEngineHooks {
  nextCreationTime: () => number;
  runExclusiveWrite: <T>(
    fn: (writerDb: DatabaseSync, postCommitUnlinks: string[], writeSet: WriteSet) => T,
  ) => Promise<T>;
  executeScheduledFunction: (
    fnName: string,
    args: Record<string, unknown>,
  ) => Promise<void>;
  onError?: (label: string, err: unknown) => void;
}

const SCHEDULED_HISTORY_TTL_MS = 24 * 60 * 60_000;
const SCHEDULED_PRUNE_INTERVAL_MS = 30 * 60_000;

function recordJobWrite(writeSet: WriteSet, jobId?: string): void {
  writeSet.tables.add('_scheduled_functions');
  if (jobId) writeSet.docs.add(`_scheduled_functions:${jobId}`);
}

export class JobScheduler {
  private readonly hooks: SchedulerEngineHooks;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private readonly cronTimers: Array<ReturnType<typeof setInterval>> = [];
  private readonly inFlightCrons = new Set<string>();
  private readonly inFlightCronPromises = new Set<Promise<void>>();
  private activeDrainPromise: Promise<void> | null = null;
  private processing = false;
  private dirty = false;
  private stopped = false;

  constructor(hooks: SchedulerEngineHooks) {
    this.hooks = hooks;
  }

  initSchema(writerDb: DatabaseSync): void {
    writerDb.exec(`
      CREATE TABLE IF NOT EXISTS "_scheduled_functions" (
        _id TEXT PRIMARY KEY,
        _creationTime REAL NOT NULL,
        name TEXT NOT NULL,
        argsJson TEXT NOT NULL,
        scheduledTime REAL NOT NULL,
        completedTime REAL,
        stateKind TEXT NOT NULL,
        errorText TEXT
      );
      CREATE INDEX IF NOT EXISTS "idx__scheduled_functions__by_creation_time"
        ON "_scheduled_functions" (_creationTime);
      CREATE INDEX IF NOT EXISTS "idx__scheduled_functions__pending_due"
        ON "_scheduled_functions" (stateKind, scheduledTime);
    `);
    // Reset any job interrupted mid-flight by a previous process exit back to pending.
    writerDb
      .prepare(
        `UPDATE "_scheduled_functions" SET stateKind = 'pending' WHERE stateKind = 'inProgress'`,
      )
      .run();

    // Periodically prune terminal `_scheduled_functions` rows older than 24h.
    if (!this.pruneTimer) {
      this.pruneTimer = setInterval(() => {
        if (this.stopped) return;
        const cutoff = Date.now() - SCHEDULED_HISTORY_TTL_MS;
        void this.hooks
          .runExclusiveWrite((db, _unlinks, writeSet) => {
            const res = db.prepare(
              `DELETE FROM "_scheduled_functions"
               WHERE stateKind IN ('success', 'failed', 'canceled')
                 AND completedTime IS NOT NULL
                 AND completedTime < ?`,
            ).run(cutoff);
            if (Number(res.changes) > 0) recordJobWrite(writeSet);
          })
          .catch(() => {});
      }, SCHEDULED_PRUNE_INTERVAL_MS);
      this.pruneTimer.unref?.();
    }
  }

  insertJobInTransaction(
    writerDb: DatabaseSync,
    scheduledTimeMs: number,
    fnName: string,
    args: Record<string, unknown>,
  ): GenericId<'_scheduled_functions'> {
    const id = mintDocumentId('_scheduled_functions');
    const creationTime = this.hooks.nextCreationTime();
    const argsJson = JSON.stringify(backendToJson(args) ?? {});
    writerDb
      .prepare(
        `INSERT INTO "_scheduled_functions" (_id, _creationTime, name, argsJson, scheduledTime, stateKind)
         VALUES (?, ?, ?, ?, ?, 'pending')`,
      )
      .run(id, creationTime, fnName, argsJson, scheduledTimeMs);
    return id;
  }

  createMutationScheduler(
    writerDb: DatabaseSync,
    onScheduled: (jobId: string) => void,
  ): Scheduler {
    return {
      runAfter: async <FuncRef extends SchedulableFunctionReference>(
        delayMs: number,
        functionReference: FuncRef,
        ...args: OptionalRestArgs<FuncRef>
      ) => {
        const fnName = getFunctionName(functionReference);
        const scheduledTime = Date.now() + Math.max(0, delayMs);
        const id = this.insertJobInTransaction(
          writerDb,
          scheduledTime,
          fnName,
          (args[0] as Record<string, unknown>) ?? {},
        );
        onScheduled(id);
        return id;
      },
      runAt: async <FuncRef extends SchedulableFunctionReference>(
        timestamp: number | Date,
        functionReference: FuncRef,
        ...args: OptionalRestArgs<FuncRef>
      ) => {
        const fnName = getFunctionName(functionReference);
        const ts = timestamp instanceof Date ? timestamp.getTime() : timestamp;
        const id = this.insertJobInTransaction(
          writerDb,
          ts,
          fnName,
          (args[0] as Record<string, unknown>) ?? {},
        );
        onScheduled(id);
        return id;
      },
    };
  }

  createActionScheduler(): Scheduler {
    return {
      runAfter: async <FuncRef extends SchedulableFunctionReference>(
        delayMs: number,
        functionReference: FuncRef,
        ...args: OptionalRestArgs<FuncRef>
      ) => {
        const fnName = getFunctionName(functionReference);
        const scheduledTime = Date.now() + Math.max(0, delayMs);
        const id = await this.hooks.runExclusiveWrite((writerDb, _unlinks, writeSet) => {
          const jobId = this.insertJobInTransaction(
            writerDb,
            scheduledTime,
            fnName,
            (args[0] as Record<string, unknown>) ?? {},
          );
          recordJobWrite(writeSet, jobId);
          return jobId;
        });
        this.notifyCommitted();
        return id;
      },
      runAt: async <FuncRef extends SchedulableFunctionReference>(
        timestamp: number | Date,
        functionReference: FuncRef,
        ...args: OptionalRestArgs<FuncRef>
      ) => {
        const fnName = getFunctionName(functionReference);
        const ts = timestamp instanceof Date ? timestamp.getTime() : timestamp;
        const id = await this.hooks.runExclusiveWrite((writerDb, _unlinks, writeSet) => {
          const jobId = this.insertJobInTransaction(
            writerDb,
            ts,
            fnName,
            (args[0] as Record<string, unknown>) ?? {},
          );
          recordJobWrite(writeSet, jobId);
          return jobId;
        });
        this.notifyCommitted();
        return id;
      },
    };
  }

  startCrons(specs: readonly CronJobSpec[]): void {
    for (const spec of specs) {
      if (this.stopped) return;
      const t = setInterval(() => {
        if (this.stopped) return;
        // Prevent overlapping executions of the same cron job if a run exceeds `intervalMs`.
        if (this.inFlightCrons.has(spec.identifier)) return;
        this.inFlightCrons.add(spec.identifier);
        const p = this.hooks
          .executeScheduledFunction(spec.fnName, spec.args)
          .catch((err) => this.hooks.onError?.(`cron:${spec.identifier}`, err))
          .finally(() => {
            this.inFlightCrons.delete(spec.identifier);
            this.inFlightCronPromises.delete(p);
          });
        this.inFlightCronPromises.add(p);
      }, spec.intervalMs);
      t.unref?.();
      this.cronTimers.push(t);
    }
  }

  notifyCommitted(): void {
    if (this.stopped) return;
    this.dirty = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduleNextTick(0);
  }

  private scheduleNextTick(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    const bounded = Math.min(Math.max(0, delayMs), 60_000);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drainDueJobs();
    }, bounded);
    this.timer.unref?.();
  }

  async drainDueJobs(): Promise<void> {
    if (this.stopped) return;
    if (this.processing) {
      this.dirty = true;
      if (this.activeDrainPromise) await this.activeDrainPromise;
      return;
    }
    this.processing = true;
    const run = async () => {
      try {
        while (!this.stopped) {
          this.dirty = false;
          const now = Date.now();
          const claimed = await this.hooks.runExclusiveWrite((writerDb, _unlinks, writeSet) => {
            const row = writerDb
              .prepare(
                `SELECT _id, name, argsJson, scheduledTime
                 FROM "_scheduled_functions"
                 WHERE stateKind = 'pending'
                 ORDER BY scheduledTime ASC, _creationTime ASC
                 LIMIT 1`,
              )
              .get() as
              | {
                  _id: string;
                  name: string;
                  argsJson: string;
                  scheduledTime: number;
                }
              | undefined;
            if (!row) return { kind: 'empty' as const };
            if (row.scheduledTime > now) {
              return {
                kind: 'future' as const,
                waitMs: row.scheduledTime - now,
              };
            }
            writerDb
              .prepare(
                `UPDATE "_scheduled_functions" SET stateKind = 'inProgress' WHERE _id = ?`,
              )
              .run(row._id);
            recordJobWrite(writeSet, row._id);
            return { kind: 'claimed' as const, row };
          });

          if (claimed.kind === 'empty') {
            if (!this.dirty) break;
            continue;
          }
          if (claimed.kind === 'future') {
            if (!this.dirty) {
              this.scheduleNextTick(claimed.waitMs);
              break;
            }
            continue;
          }

          const { row } = claimed;
          let args: Record<string, unknown> = {};
          try {
            args = (jsonToBackend(JSON.parse(row.argsJson)) as Record<string, unknown>) ?? {};
          } catch (err) {
            await this.hooks.runExclusiveWrite((writerDb, _unlinks, writeSet) => {
              writerDb
                .prepare(
                  `UPDATE "_scheduled_functions" SET stateKind = 'failed', completedTime = ?, errorText = ? WHERE _id = ?`,
                )
                .run(Date.now(), String(err), row._id);
              recordJobWrite(writeSet, row._id);
            });
            continue;
          }

          try {
            await this.hooks.executeScheduledFunction(row.name, args);
            await this.hooks.runExclusiveWrite((writerDb, _unlinks, writeSet) => {
              writerDb
                .prepare(
                  `UPDATE "_scheduled_functions" SET stateKind = 'success', completedTime = ? WHERE _id = ?`,
                )
                .run(Date.now(), row._id);
              recordJobWrite(writeSet, row._id);
            });
          } catch (err) {
            this.hooks.onError?.(`scheduled:${row.name}`, err);
            await this.hooks.runExclusiveWrite((writerDb, _unlinks, writeSet) => {
              writerDb
                .prepare(
                  `UPDATE "_scheduled_functions" SET stateKind = 'failed', completedTime = ?, errorText = ? WHERE _id = ?`,
                )
                .run(
                  Date.now(),
                  err instanceof Error ? err.message : String(err),
                  row._id,
                );
              recordJobWrite(writeSet, row._id);
            });
          }
        }
      } finally {
        this.processing = false;
        this.activeDrainPromise = null;
      }
    };
    this.activeDrainPromise = run();
    await this.activeDrainPromise;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    for (const ct of this.cronTimers) clearInterval(ct);
    this.cronTimers.length = 0;
  }

  async stopAsync(): Promise<void> {
    this.stop();
    if (this.activeDrainPromise) {
      await this.activeDrainPromise.catch(() => {});
    }
    if (this.inFlightCronPromises.size > 0) {
      await Promise.allSettled([...this.inFlightCronPromises]);
    }
  }
}
