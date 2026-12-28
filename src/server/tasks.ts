import { randomUUID } from "node:crypto";
import { createLimiter, limits } from "./concurrency.ts";
import { logger } from "./logging.ts";

const withGlobalSlot = createLimiter(limits.TASK_CONCURRENCY);
const batchSlots = {
  "site-check": createLimiter(limits.SITE_CHECK_CONCURRENCY),
  "account-sync": createLimiter(limits.ACCOUNT_SYNC_CONCURRENCY),
  "account-checkin": createLimiter(limits.ACCOUNT_CHECKIN_CONCURRENCY),
  "key-model-sync": createLimiter(limits.KEY_MODEL_SYNC_CONCURRENCY),
};

export type TaskStatus = "success" | "failed" | "skipped";
type TaskKind = keyof typeof batchSlots;
type Item = { id: string; siteId: string };
type Result = { id: string; status: TaskStatus };
type Task = {
  id: string;
  kind: TaskKind;
  total: number;
  success: number;
  failed: number;
  skipped: number;
  done: boolean;
  results: Result[];
};

const tasks = new Map<string, Task>();
const activeKinds = new Map<TaskKind, string>();
const siteQueues = new Map<string, Promise<void>>();

export function withSite<T>(
  siteId: string,
  work: () => Promise<T>,
  kind?: TaskKind,
): Promise<T> {
  // Wait for the site and batch kind first so neither queue holds a global slot.
  const run = () => withGlobalSlot(work);
  const queued = (siteQueues.get(siteId) ?? Promise.resolve()).then(() =>
    kind ? batchSlots[kind](run) : run(),
  );
  const tail = queued.then(
    () => undefined,
    () => undefined,
  );
  siteQueues.set(siteId, tail);
  return queued.finally(() => {
    if (siteQueues.get(siteId) === tail) siteQueues.delete(siteId);
  });
}

export function startTask(
  kind: TaskKind,
  items: Item[],
  run: (item: Item) => Promise<TaskStatus>,
) {
  const existing = activeKinds.get(kind);
  if (existing) return existing;
  const id = randomUUID();
  const task: Task = {
    id,
    kind,
    total: items.length,
    success: 0,
    failed: 0,
    skipped: 0,
    done: false,
    results: [],
  };
  tasks.set(id, task);
  activeKinds.set(kind, id);
  logger.info("task", "task.started", { taskId: id, kind, total: items.length });
  void Promise.all(
    items.map((item) =>
      withSite(item.siteId, async () => {
        let status: TaskStatus;
        try {
          status = await run(item);
        } catch {
          status = "failed";
        }
        if (status === "failed") {
          logger.warn("task", "task.item_failed", {
            taskId: id,
            kind,
            itemId: item.id,
            siteId: item.siteId,
            accountId: kind.startsWith("account-") ? item.id : undefined,
          });
        }
        task[status]++;
        task.results.push({ id: item.id, status });
      }, kind),
    ),
  ).finally(() => {
    task.done = true;
    activeKinds.delete(kind);
    logger.info("task", "task.completed", {
      taskId: id,
      kind,
      total: task.total,
      success: task.success,
      failed: task.failed,
      skipped: task.skipped,
    });
    setTimeout(() => tasks.delete(id), 3_600_000).unref();
  });
  return id;
}

export function findTask(id: string) {
  return tasks.get(id);
}
