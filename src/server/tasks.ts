import { randomUUID } from "node:crypto";

export type TaskStatus = "success" | "failed" | "skipped";
type Item = { id: string; siteId: string };
type Result = { id: string; status: TaskStatus };
type Task = {
  id: string;
  kind: string;
  total: number;
  success: number;
  failed: number;
  skipped: number;
  done: boolean;
  results: Result[];
};

const tasks = new Map<string, Task>();
const activeKinds = new Map<string, string>();
const siteQueues = new Map<string, Promise<void>>();
const waiters: (() => void)[] = [];
let active = 0;

async function withSlot(work: () => Promise<void>) {
  if (active < 4) active++;
  else await new Promise<void>((resolve) => waiters.push(resolve));
  try {
    await work();
  } finally {
    const next = waiters.shift();
    if (next) next();
    else active--;
  }
}

export function withSite<T>(
  siteId: string,
  work: () => Promise<T>,
): Promise<T> {
  let result: T;
  const queued = (siteQueues.get(siteId) ?? Promise.resolve()).then(() =>
    withSlot(async () => {
      result = await work();
    }),
  );
  const tail = queued.then(
    () => undefined,
    () => undefined,
  );
  siteQueues.set(siteId, tail);
  return queued
    .then(() => result)
    .finally(() => {
      if (siteQueues.get(siteId) === tail) siteQueues.delete(siteId);
    });
}

export function startTask(
  kind: string,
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
  void Promise.all(
    items.map((item) =>
      withSite(item.siteId, async () => {
        const status = await run(item).catch(() => "failed" as const);
        task[status]++;
        task.results.push({ id: item.id, status });
      }),
    ),
  ).finally(() => {
    task.done = true;
    activeKinds.delete(kind);
    setTimeout(() => tasks.delete(id), 3_600_000).unref();
  });
  return id;
}

export function findTask(id: string) {
  return tasks.get(id);
}
