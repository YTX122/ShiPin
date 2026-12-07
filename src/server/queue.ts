import { config } from './config';
import { db, now } from './db';
import { processTask, recoverStale, reconcileUncertain, type TaskRow } from './tasks';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
const g = globalThis as unknown as {
  zomioQueues?: Map<string, Queue>;
  zomioLoop?: ReturnType<typeof setInterval>;
  zomioActive?: Map<string, string>;
  zomioDispatching?: boolean;
  zomioDispatchFn?: () => Promise<void>;
  zomioLoopVersion?: number;
};
export function connection() {
  return new Redis(config.redisUrl, { maxRetriesPerRequest: null });
}
export function jobQueue(kind: 'generation' | 'export') {
  const queues = (g.zomioQueues ??= new Map());
  if (!queues.has(kind)) queues.set(kind, new Queue('zomio-' + kind, { connection: connection() }));
  return queues.get(kind)!;
}
export async function dispatch() {
  if (g.zomioDispatching) return;
  g.zomioDispatching = true;
  try {
    await recoverStale();
    await reconcileUncertain().catch(() => {});
    const rows = await (
      await db()
    ).query<TaskRow>(
      "SELECT * FROM tasks WHERE status IN ('queued','running','cancelling') AND (lease_until IS NULL OR lease_until<$1) ORDER BY created_at LIMIT 40",
      [now()],
    );
    if (config.mode === 'production') {
      for (const t of rows)
        await jobQueue(t.kind).add(
          t.kind,
          { taskId: t.id },
          { jobId: t.id, attempts: 1, removeOnComplete: true, removeOnFail: true },
        );
    } else {
      const active = (g.zomioActive ??= new Map());
      for (const t of rows) {
        if (
          active.has(t.id) ||
          [...active.values()].filter((k) => k === t.kind).length >=
            (t.kind === 'generation' ? config.generationConcurrency : config.exportConcurrency)
        )
          continue;
        active.set(t.id, t.kind);
        void processTask(t.id)
          .catch(() =>
            console.error(
              'Task processor interrupted; lease recovery will check the existing task',
            ),
          )
          .finally(() => active.delete(t.id));
      }
    }
  } finally {
    g.zomioDispatching = false;
  }
}
export function ensureLocalWorkers() {
  if (process.env.NODE_ENV === 'test' || config.mode !== 'local') return;
  // Point the loop at the newest dispatch so dev hot reloads take effect without a restart.
  g.zomioDispatchFn = dispatch;
  // A loop started by older code calls a stale dispatch; replace it once after hot reload.
  if (g.zomioLoop && g.zomioLoopVersion !== 2) {
    clearInterval(g.zomioLoop);
    g.zomioLoop = undefined;
  }
  if (g.zomioLoop) return;
  g.zomioLoopVersion = 2;
  g.zomioLoop = setInterval(() => {
    void (g.zomioDispatchFn ?? dispatch)().catch(() => {});
  }, 2500);
  g.zomioLoop.unref();
  void dispatch().catch(() => {});
}
export async function wakeWorkers() {
  if (process.env.NODE_ENV === 'test') return;
  ensureLocalWorkers();
  await dispatch();
}
