import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Exercise the defaults independently of the developer's .env.
vi.mock("./env.ts", () => ({}));

beforeEach(() => {
  vi.resetModules();
  for (const name of [
    "TASK_CONCURRENCY", "SITE_CHECK_CONCURRENCY", "ACCOUNT_SYNC_CONCURRENCY",
    "ACCOUNT_CHECKIN_CONCURRENCY", "KEY_MODEL_SYNC_CONCURRENCY", "DATABASE_POOL_SIZE",
  ]) vi.stubEnv(name, undefined);
});
afterEach(() => vi.unstubAllEnvs());

const item = (id: string) => ({ id, siteId: id });

it.each([
  ["site-check", 32], ["account-sync", 16], ["account-checkin", 32], ["key-model-sync", 8],
] as const)("%s 在 75 个站点间按默认上限并发，同类任务去重", async (kind, limit) => {
  const { startTask, findTask } = await import("./tasks.ts");
  const sites = Array.from({ length: 75 }, (_, i) => item(String(i)));
  let running = 0;
  let peak = 0;
  const id = startTask(kind, sites, async () => {
    peak = Math.max(peak, ++running);
    await Promise.resolve();
    running--;
    return "success";
  });
  expect(startTask(kind, [], async () => "failed")).toBe(id);
  await setImmediate();
  expect(peak).toBe(limit);
  expect(findTask(id)).toMatchObject({ total: 75, success: 75, failed: 0, done: true });
  expect(startTask(kind, [], async () => "failed")).not.toBe(id);
});

it("等待同类任务的站点让出全局名额，批量和单项操作共享总上限", async () => {
  vi.stubEnv("TASK_CONCURRENCY", "3");
  vi.stubEnv("KEY_MODEL_SYNC_CONCURRENCY", "1");
  const { startTask, findTask, withSite } = await import("./tasks.ts");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started: string[] = [];
  async function run({ id }: { id: string }) {
    started.push(id);
    await gate;
    return "success" as const;
  }
  const models = startTask("key-model-sync", ["a", "b", "c"].map(item), run);
  const sites = startTask("site-check", [item("d"), item("e")], run);
  const manual = withSite("f", () => run(item("f")));
  await setImmediate();
  expect(started).toEqual(["a", "d", "e"]);
  release();
  await expect(manual).resolves.toBe("success");
  await setImmediate();
  expect(findTask(models)).toMatchObject({ success: 3, done: true });
  expect(findTask(sites)).toMatchObject({ success: 2, done: true });
});

it("同一站点跨任务串行，失败后继续执行，排队时不占用其他站点的名额", async () => {
  vi.stubEnv("TASK_CONCURRENCY", "2");
  vi.stubEnv("ACCOUNT_SYNC_CONCURRENCY", "1");
  const { startTask, findTask, withSite } = await import("./tasks.ts");
  const order: string[] = [];
  const manual = withSite("a", async () => {
    await setImmediate();
    order.push("manual");
    throw new Error("manual failed");
  });
  const sync = startTask("account-sync", [
    { siteId: "a", id: "first" }, { siteId: "a", id: "second" }, item("b"),
  ], ({ id }) => {
    order.push(id);
    if (id === "first") throw new Error("sync failed");
    return Promise.resolve(id === "second" ? "skipped" : "success");
  });
  const checkin = startTask("account-checkin", [item("a")], async () => {
    order.push("checkin");
    return "success";
  });
  await expect(manual).rejects.toThrow("manual failed");
  await setImmediate();
  expect(order).toEqual(["b", "manual", "first", "second", "checkin"]);
  expect(findTask(sync)).toMatchObject({ success: 1, failed: 1, skipped: 1, done: true });
  expect(findTask(checkin)).toMatchObject({ success: 1, done: true });
});

it.each(["0", "-1", "1.5", "invalid"])("启动时拒绝无效并发数 %s", async (value) => {
  vi.stubEnv("TASK_CONCURRENCY", value);
  await expect(import("./tasks.ts")).rejects.toThrow("TASK_CONCURRENCY");
});
