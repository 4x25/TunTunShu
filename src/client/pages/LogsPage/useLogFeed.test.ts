// @vitest-environment happy-dom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { logCursor, logPageSize, type ApplicationLog } from "../../../shared/logs";
import { api, apiResponse } from "../../lib/api";
import { mergeEvents, useLogFeed } from "./useLogFeed";

vi.mock("../../lib/api", () => ({ api: vi.fn(), apiResponse: vi.fn() }));

const history = vi.mocked(api);
const stream = vi.mocked(apiResponse);
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
let root: Root;
let feed: ReturnType<typeof useLogFeed>;

function Feed({ query = "", live = true }: { query?: string; live?: boolean }) {
  const value = useLogFeed(query, live);
  useEffect(() => { feed = value; });
  return null;
}

function row(index: number, fraction = "123"): ApplicationLog {
  return {
    id: String(index).padStart(10, "0"), created_at: `2026-01-02T03:04:05.${fraction}Z`,
    source: "server", level: "info", event: "test", message: "日志", context: {},
    site_id: null, account_id: null, task_id: null, request_id: null, browser_session_id: null,
  };
}

function connect() {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; }, cancel });
  stream.mockResolvedValueOnce(new Response(body));
  return {
    cancel,
    close() { writer.close(); },
    publish(...items: ApplicationLog[]) {
      const raw = `: connected\n\ndata: {"type":"keepalive"}\n\n${items.map(item => `data: ${JSON.stringify(item)}\r\n\r\n`).join("")}`;
      const bytes = new TextEncoder().encode(raw);
      const split = bytes.indexOf(0xe6) + 1;
      writer.enqueue(bytes.slice(0, split));
      writer.enqueue(bytes.slice(split));
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("合并毫秒和微秒事件，按时间与 ID 倒序更新游标，不改变原快照", () => {
  const original = { items: Array.from({ length: logPageSize }, (_, i) => row(logPageSize - i, "123000")), nextCursor: null };
  expect(mergeEvents(original, [row(1)])).toBe(original);
  const page = mergeEvents(original, [row(201), row(202, "123001"), row(201), row(200)]);
  expect(page.items.slice(0, 3)).toEqual([row(202, "123001"), row(201), row(200, "123000")]);
  expect(page.items).toHaveLength(logPageSize);
  expect(page.nextCursor).toBe(logCursor(row(3, "123000")));
  expect(original.items.at(-1)).toEqual(row(1, "123000"));
});

it("先订阅再读取快照，合并分片消息，断线后重连并重新拉取，切换历史页关闭实时流", async () => {
  const first = connect();
  let finish!: (value: unknown) => void;
  history.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(createElement(Feed, { query: "source=server" })));
  await advance(250);
  expect(stream).toHaveBeenCalledBefore(history);
  expect(stream.mock.calls[0][0]).toBe("/logs/stream?source=server");
  await act(async () => first.publish(row(2), row(3)));
  expect(feed.items).toEqual([row(3), row(2)]);
  await act(async () => finish({ items: [row(2), row(1)], nextCursor: null }));
  expect(feed.items).toEqual([row(3), row(2), row(1)]);
  expect(feed.loading).toBe(false);
  await act(async () => first.close());
  expect(feed.error).toContain("重连");
  const second = connect();
  history.mockResolvedValueOnce({ items: [row(4)], nextCursor: null });
  await advance(999);
  expect(stream).toHaveBeenCalledOnce();
  await advance(1);
  expect(stream).toHaveBeenCalledTimes(2);
  expect(feed.items).toEqual([row(4)]);
  expect(feed.error).toBe("");
  history.mockResolvedValueOnce({ items: [row(1)], nextCursor: null });
  await act(async () => root.render(createElement(Feed, { key: "older", query: "cursor=old", live: false })));
  await advance(0);
  expect(second.cancel).toHaveBeenCalledOnce();
  expect(feed.items).toEqual([row(1)]);
  expect(history.mock.calls.at(-1)?.[0]).toBe("/logs?cursor=old");
  await advance(20_000);
  expect(stream).toHaveBeenCalledTimes(2);
});

it("历史查询短暂失败时仍能接收实时记录，恢复后补齐旧记录", async () => {
  const connection = connect();
  history.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ items: [row(1)], nextCursor: null });
  await act(async () => root.render(createElement(Feed)));
  await advance(0);
  await act(async () => connection.publish(row(2)));
  expect(feed.items).toEqual([row(2)]);
  expect(feed.error).toContain("历史日志");
  await advance(5_000);
  expect(feed.items).toEqual([row(2), row(1)]);
  expect(feed.error).toBe("");
  expect(stream).toHaveBeenCalledOnce();
});

it("数据库快照仍为空时，超过一页的实时重放仍保留历史入口", async () => {
  const connection = connect();
  let finish!: (value: unknown) => void;
  history.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(createElement(Feed)));
  await advance(0);
  await act(async () => connection.publish(...Array.from({ length: logPageSize + 1 }, (_, i) => row(i))));
  await act(async () => finish({ items: [], nextCursor: null }));
  expect(feed.items).toHaveLength(logPageSize);
  expect(feed.nextCursor).toBe(logCursor(row(1)));
});
