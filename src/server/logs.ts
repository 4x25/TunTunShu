import { Hono } from "hono";
import { z } from "zod";
import { logCursor, logLevels, logPageSize, logSources, newestLogFirst, type ApplicationLog } from "../shared/logs.ts";
import { database } from "./db/client.ts";
import { flushLogs, logger, pendingLogs, subscribeLogs } from "./logging.ts";

const cursorData = z.object({
  createdAt: z.string().datetime({ offset: true }),
  id: z.string().uuid(),
});

const cursorSchema = z.string().min(1).max(500).regex(/^[\w-]+$/).transform(value => {
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
}).pipe(cursorData);

const querySchema = z.object({
  cursor: cursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(logPageSize),
  level: z.string().max(80).transform(value => value.split(",")).pipe(z.array(z.enum(logLevels))).optional(),
  source: z.string().max(100).transform(value => value.split(",")).pipe(z.array(z.enum(logSources))).optional(),
  browserSessionId: z.string().trim().max(100).optional(),
  requestId: z.string().trim().max(100).optional(),
  taskId: z.string().trim().max(100).optional(),
  q: z.string().trim().max(200).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

async function listLogs(query: z.infer<typeof querySchema>) {
  const db = database();
  const filters = [];
  const { cursor, level, source } = query;
  if (cursor) filters.push(db`and (created_at,id) < (${cursor.createdAt}::timestamptz,${cursor.id}::uuid)`);
  if (level) filters.push(db`and level in ${db(level)}`);
  if (source) filters.push(db`and source in ${db(source)}`);
  if (query.browserSessionId) filters.push(db`and browser_session_id=${query.browserSessionId}`);
  if (query.requestId) filters.push(db`and request_id=${query.requestId}`);
  if (query.taskId) filters.push(db`and task_id=${query.taskId}`);
  if (query.from) filters.push(db`and created_at >= ${query.from}`);
  if (query.to) filters.push(db`and created_at <= ${query.to}`);
  if (query.q) {
    const pattern = `%${query.q.replace(/[\\%_]/g, "\\$&")}%`;
    filters.push(db`and (
      message ilike ${pattern} escape '\\' or event ilike ${pattern} escape '\\' or
      coalesce(request_id, '') ilike ${pattern} escape '\\' or
      coalesce(browser_session_id, '') ilike ${pattern} escape '\\' or
      coalesce(task_id, '') ilike ${pattern} escape '\\'
    )`);
  }
  const where = filters.length ? db`where true ${db` `.join(filters)}` : db``;
  return db<ApplicationLog[]>`
    select id,to_char(created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at,
      level,source,event,message,request_id,browser_session_id,
      task_id,site_id::text,account_id::text,context
    from public.application_logs as logs ${where}
    order by logs.created_at desc,id desc limit ${query.limit}`;
}

export const logs = new Hono();
const streams = new Set<() => void>();

export function closeLogStreams() {
  for (const close of streams) close();
}

logs.get("/", async c => {
  const parsed = querySchema.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: "日志查询参数不正确" }, 400);
  try {
    const { limit } = parsed.data;
    const rows = await listLogs({ ...parsed.data, limit: limit + 1 });
    const items = rows.slice(0, limit);
    return c.json({ items, nextCursor: rows.length > limit ? logCursor(items[limit - 1]) : null });
  } catch {
    return c.json({ error: "日志暂时不可用" }, 503);
  }
});

logs.get("/stream", c => {
  const parsed = querySchema.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: "日志查询参数不正确" }, 400);
  const query = parsed.data;
  const keyword = query.q?.toLowerCase();
  const matches = (entry: ApplicationLog) => {
    if (query.level && !query.level.includes(entry.level)) return false;
    if (query.source && !query.source.includes(entry.source)) return false;
    if (query.browserSessionId && entry.browser_session_id !== query.browserSessionId) return false;
    if (query.requestId && entry.request_id !== query.requestId) return false;
    if (query.taskId && entry.task_id !== query.taskId) return false;
    if (query.from && Date.parse(entry.created_at) < Date.parse(query.from)) return false;
    if (query.to && Date.parse(entry.created_at) > Date.parse(query.to)) return false;
    if (keyword && ![entry.event, entry.message, entry.request_id, entry.browser_session_id, entry.task_id]
      .some(value => value?.toLowerCase().includes(keyword))) return false;
    return true;
  };
  c.header("Content-Type", "text/event-stream");
  c.header("Cache-Control", "no-store, no-transform");
  c.header("X-Accel-Buffering", "no");
  // Hono routes HEAD to GET and discards its body without cancelling the stream.
  if (c.req.method === "HEAD") return c.body(null);
  const encoder = new TextEncoder();
  const signal = c.req.raw.signal;
  let cleanup: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));
      const close = () => {
        cleanup();
        controller.close();
      };
      const send = (entry: unknown) => {
        // Reconnecting clients refresh the snapshot. Never silently skip events
        // or accumulate an unbounded backlog for a slow reader.
        if ((controller.desiredSize ?? 0) <= 0) return close();
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(entry)}\n\n`));
      };
      const unsubscribe = subscribeLogs(entry => {
        if (matches(entry)) send(entry);
      });
      const keepAlive = setInterval(() => send({ type: "keepalive" }), 15_000);
      cleanup = () => {
        unsubscribe();
        clearInterval(keepAlive);
        streams.delete(close);
        signal.removeEventListener("abort", close);
      };
      streams.add(close);
      if (signal.aborted) close();
      else {
        signal.addEventListener("abort", close, { once: true });
        // Use the database's tie-breaker for simultaneous entries. One extra row
        // keeps pagination available even if the snapshot precedes the first flush.
        const replay = pendingLogs().filter(matches).sort(newestLogFirst).slice(0, logPageSize + 1);
        for (const entry of replay) {
          send(entry);
          if (!streams.has(close)) break;
        }
      }
    },
    cancel() { cleanup(); },
  }, new ByteLengthQueuingStrategy({ highWaterMark: 512 * 1024 }));
  return c.body(stream);
});

logs.get("/export", async c => {
  const parsed = querySchema.extend({ limit: z.coerce.number().int().min(1).max(5000).default(5000) }).safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: "日志查询参数不正确" }, 400);
  try {
    const items = await listLogs(parsed.data);
    c.header("Content-Type", "application/x-ndjson; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="tuntunshu-logs-${new Date().toISOString().slice(0, 10)}.jsonl"`);
    return c.body(items.map(item => `${JSON.stringify(item)}\n`).join(""));
  } catch {
    return c.json({ error: "日志暂时不可用" }, 503);
  }
});

logs.delete("/", async c => {
  const parsed = z.object({ before: z.string().datetime({ offset: true }).optional() }).strict().safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: "清理时间不正确" }, 400);
  try {
    const db = database();
    const { before } = parsed.data;
    if (!await flushLogs()) return c.json({ error: "日志暂时不可用" }, 503);
    const result = before ? await db`delete from public.application_logs where created_at < ${before}`
      : await db`delete from public.application_logs`;
    logger.info("server", "logs.cleared", { before, deleted: result.count });
    return c.json({ deleted: result.count });
  } catch {
    return c.json({ error: "日志暂时不可用" }, 503);
  }
});
