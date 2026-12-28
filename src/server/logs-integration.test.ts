import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logCursor, logPageSize, type ApplicationLog } from "../shared/logs.ts";
import { database } from "./db/client.ts";
import { migrate } from "./db/migrate.ts";
import { isolatedPostgres, pgBin } from "./db/test-postgres.ts";
import { enableLogPersistence, flushLogs, logger, pendingLogCount, pruneApplicationLogs } from "./logging.ts";
import { logs } from "./logs.ts";

vi.mock("./db/client.ts", () => ({ database: vi.fn() }));

describe.skipIf(!pgBin)("应用日志与 PostgreSQL", () => {
  const db = isolatedPostgres();
  beforeAll(async () => {
    vi.mocked(database).mockReturnValue(db());
    await migrate(db());
    enableLogPersistence();
  });
  beforeEach(async () => {
    await flushLogs();
    await db()`truncate public.application_logs`;
  });
  afterEach(() => vi.unstubAllEnvs());

  it("批量写入和并发刷新，联合筛选、导出、按时间清理", async () => {
    const start = new Date().toISOString();
    const context = { taskId: "task-1", browserSessionId: "session-1", requestId: "req-1", siteId: "9007199254740993" };
    for (let i = 0; i < 220; i++) logger.info("task", "task.completed", { ...context, i });
    const one = logger.warn("task", "task.partial", { ...context, cookie: "synthetic-secret" }, "50%_\\done");
    expect(await Promise.all([flushLogs(), flushLogs()])).toEqual([true, true]);
    expect(pendingLogCount()).toBe(0);
    expect(await db()`select count(*)::int as total from public.application_logs`).toEqual([{ total: 221 }]);
    const filter = new URLSearchParams({
      level: "error,warn", source: "task,api", browserSessionId: "session-1", requestId: "req-1", taskId: "task-1",
      q: "%_\\done", from: start, to: new Date().toISOString(),
    });
    const list = await logs.request(`/?${filter}`);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ items: [{ id: one.id, site_id: context.siteId, context: { cookie: "[redacted]" } }], nextCursor: null });
    const exported = await logs.request(`/export?${filter}`);
    expect(exported.headers.get("content-type")).toContain("ndjson");
    expect(JSON.parse(await exported.text())).toMatchObject({ id: one.id });
    expect(await (await logs.request(`/?q=req-1&limit=1`)).json()).toMatchObject({ nextCursor: expect.any(String) });
    const before = new Date(Date.parse(start) - 1).toISOString();
    expect(await (await logs.request(`/?before=${before}`, { method: "DELETE" })).json()).toEqual({ deleted: 0 });
    expect(await (await logs.request("/", { method: "DELETE" })).json()).toEqual({ deleted: 222 });
    await flushLogs();
    expect(await db()`select event from public.application_logs`).toEqual([{ event: "logs.cleared" }]);
  });

  it("相同时间戳与微秒时间戳的分页不遗漏、不重复，按天和条数清理", async () => {
    const rows = await db()`insert into public.application_logs (id,created_at,level,source,event,message)
      select gen_random_uuid(),now() - case when n=1 then interval '10 days' else interval '1 microsecond' end,
        'info','server','event','message' from generate_series(1,7) n returning id`;
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await logs.request(`/?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(page.status).toBe(200);
      const data = await page.json();
      ids.push(...data.items.map((item: { id: string }) => item.id));
      cursor = data.nextCursor;
      expect(ids.length).toBeLessThanOrEqual(7);
    } while (cursor);
    expect(ids.sort()).toEqual(rows.map(row => row.id).sort());
    vi.stubEnv("TTS_LOG_RETENTION_DAYS", "7");
    await pruneApplicationLogs();
    expect(await db()`select id from public.application_logs`).toHaveLength(6);
    vi.stubEnv("TTS_LOG_MAX_ROWS", "3");
    await pruneApplicationLogs();
    expect(await db()`select id from public.application_logs`).toHaveLength(3);
  });

  it("SSE 重放保留额外一行，补写后可按同一游标取回全部更早日志", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let i = 0; i < logPageSize + 8; i++) logger.info("task", "queued", { taskId: "burst", i });
      logger.info("task", "other", { taskId: "other" });
      const abort = new AbortController();
      const response = await logs.request("/stream?taskId=burst", { signal: abort.signal });
      abort.abort();
      const replay: ApplicationLog[] = (await response.text()).split("\n").filter(line => line.startsWith("data:"))
        .map(line => JSON.parse(line.slice(5)));
      expect(replay).toHaveLength(logPageSize + 1);
      await flushLogs();
      const first = await (await logs.request("/?taskId=burst")).json();
      const cursor = logCursor(replay[logPageSize - 1]);
      expect(first.items.map((item: ApplicationLog) => item.id)).toEqual(replay.slice(0, -1).map(item => item.id));
      expect(first.nextCursor).toBeTruthy();
      const older = await (await logs.request(`/?taskId=burst&cursor=${cursor}`)).json();
      expect(older.items).toHaveLength(8);
      expect(older.items[0].id).toEqual(replay.at(-1)?.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("日志表临时不可用时继续收集，恢复后补写且避免重复", async () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await db()`alter table public.application_logs rename to offline_logs`;
    try {
      logger.info("server", "offline");
      expect(await flushLogs()).toBe(false);
      expect(pendingLogCount()).toBe(2);
      expect((await logs.request("/")).status).toBe(503);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      await db()`alter table public.offline_logs rename to application_logs`;
      warn.mockRestore();
    }
    logger.info("server", "online");
    expect(await flushLogs()).toBe(true);
    expect((await db()`select event from public.application_logs order by event`).map(row => row.event))
      .toEqual(["logs.persistence_failed", "logs.persistence_restored", "offline", "online"]);
  });
});
