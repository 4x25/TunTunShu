import { useEffect, useState } from "react";
import { logCursor, logPageSize, type ApplicationLog, type LogPage } from "../../../shared/logs";
import { api, apiResponse } from "../../lib/api";

function orderKey(item: ApplicationLog) {
  // PostgreSQL uses six decimal places, JS uses three. Both dates are UTC.
  return item.created_at.slice(0, -1).padEnd(26, "0") + item.id;
}

export function mergeEvents(page: LogPage, incoming: ApplicationLog[]): LogPage {
  const unique = new Map(page.items.map(row => [row.id, row]));
  for (const row of incoming) if (!unique.has(row.id)) unique.set(row.id, row);
  if (unique.size === page.items.length) return page;
  const items = [...unique.values()].sort((a, b) => orderKey(a) > orderKey(b) ? -1 : 1).slice(0, logPageSize);
  const more = unique.size > items.length || page.nextCursor;
  return { items, nextCursor: more ? logCursor(items[items.length - 1]) : null };
}

async function readEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal, receive: (items: ApplicationLog[]) => void) {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      const frames = (buffer + decoder.decode(chunk.value, { stream: true })).split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      const items: ApplicationLog[] = [];
      for (const frame of frames) {
        const line = frame.split("\n").find(value => value.startsWith("data:"));
        if (!line) continue;
        const item = JSON.parse(line.slice(5)) as ApplicationLog | { type: string };
        if ("id" in item) items.push(item);
      }
      if (items.length) receive(items);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
  }
}

// The caller mounts a new feed for each filter/page. Only the newest page follows SSE.
export function useLogFeed(query: string, live: boolean) {
  const [page, setPage] = useState<LogPage>({ items: [], nextCursor: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let connection: AbortController | undefined;
    let retry = 1_000;
    let timer: ReturnType<typeof setTimeout>;
    async function connect() {
      const current = new AbortController();
      connection = current;
      const { signal } = current;
      let historyRetry: ReturnType<typeof setTimeout> | undefined;
      try {
        // Subscribe before reading the snapshot: entries flushed while the SELECT
        // runs will arrive through the stream as well and are deduplicated by ID.
        const stream = live ? await apiResponse(`/logs/stream?${query}`, { signal }).catch(() => undefined) : undefined;
        if (signal.aborted) return;
        let buffered: LogPage | undefined = { items: [], nextCursor: null };
        async function loadHistory() {
          try {
            const snapshot = await api<LogPage>(`/logs?${query}`, { signal });
            if (signal.aborted) return;
            const merged = mergeEvents(snapshot, buffered?.items ?? []);
            setPage(buffered?.nextCursor && !merged.nextCursor ? { ...merged, nextCursor: buffered.nextCursor } : merged);
            buffered = undefined;
            setLoading(false);
            setError("");
          } catch (reason) {
            if (signal.aborted) return;
            if (!stream?.body) throw reason;
            setLoading(false);
            setError("历史日志暂时不可用，正在接收实时日志并重试查询…");
            historyRetry = setTimeout(loadHistory, 5_000);
          }
        }
        if (!stream?.body) {
          await loadHistory();
          if (!live) return;
          throw new Error("实时日志暂时不可用");
        }
        // The in-process stream keeps working during a database outage. Buffer at
        // most one page while history is pending, and keep rendering live entries.
        void loadHistory();
        await readEvents(stream.body, signal, items => {
          if (signal.aborted) return;
          retry = 1_000;
          if (buffered) buffered = mergeEvents(buffered, items);
          setPage(previous => mergeEvents(previous, items));
        });
        throw new Error("实时连接已断开");
      } catch (reason) {
        if (signal.aborted) return;
        const message = reason instanceof Error ? reason.message : "日志读取失败";
        setLoading(false);
        setError(live ? `${message}，正在重连…` : message);
        if (live) {
          timer = setTimeout(connect, retry);
          retry = Math.min(retry * 2, 15_000);
        }
      } finally {
        clearTimeout(historyRetry);
        current.abort();
      }
    }
    timer = setTimeout(connect, query && live ? 250 : 0);
    return () => {
      connection?.abort();
      clearTimeout(timer);
    };
  }, [query, live]);
  return { ...page, loading, error };
}
