import { afterEach, expect, test, vi } from "vitest";
import { logger } from "./logging.ts";
import { closeLogStreams, logs } from "./logs.ts";

vi.mock("./db/client.ts", () => ({ database() { throw new Error("offline"); } }));

afterEach(closeLogStreams);

test("日志无效筛选和游标返回 400，存储不可用返回 503", async () => {
  for (const path of ["/?source=xyz", "/?level=verbose", "/?limit=999", "/?cursor=foo", "/export?cursor=foo"])
    expect((await logs.request(path)).status).toBe(400);
  for (const query of ["before=", "before=bad", "other=1"])
    expect((await logs.request(`/?${query}`, { method: "DELETE" })).status).toBe(400);
  expect((await logs.request("/")).status).toBe(503);
  expect((await logs.request("/export")).status).toBe(503);
  expect((await logs.request("/", { method: "DELETE" })).status).toBe(503);
});

test("HEAD 验证筛选并返回 SSE 响应头，跳过订阅和心跳", async () => {
  const timer = vi.spyOn(globalThis, "setInterval");
  try {
    const response = await logs.request("/stream", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(response.body).toBeNull();
    expect((await logs.request("/stream?level=wrong", { method: "HEAD" })).status).toBe(400);
    expect(timer).not.toHaveBeenCalled();
  } finally {
    timer.mockRestore();
  }
});

test("实时流按 ID、来源、时间和级别筛选，断开或关闭后释放订阅", async () => {
  const abort = new AbortController();
  const response = await logs.request("/stream?source=task&level=warn,error&q=ID-123&from=2020-01-01T08:00:00%2B08:00", { signal: abort.signal });
  const reader = response.body!.getReader();
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  await reader.read(); // initial SSE comment
  logger.error("api", "wrong.source", { taskId: "id-123" });
  logger.info("task", "wrong.level", { taskId: "id-123" });
  logger.error("task", "wrong.id", { taskId: "id-456" });
  const entry = logger.warn("task", "task.failed", { taskId: "id-123", password: "private-password" });
  const data = new TextDecoder().decode((await reader.read()).value);
  expect(data).toContain(entry.id);
  expect(data).not.toContain("private-password");
  abort.abort();
  expect((await reader.read()).done).toBe(true);
  const other = await logs.request("/stream");
  await other.body!.cancel();
  expect(closeLogStreams).not.toThrow();
});
