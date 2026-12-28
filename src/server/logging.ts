import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ApplicationLog, LogLevel, LogSource } from "../shared/logs.ts";
import { database } from "./db/client.ts";

export type LogInput = {
  level: LogLevel;
  source: LogSource;
  event: string;
  message?: string;
  requestId?: string;
  browserSessionId?: string;
  taskId?: string;
  siteId?: string;
  accountId?: string;
  context?: unknown;
};

type Subscriber = (entry: ApplicationLog) => void;
export const requestLogId = new AsyncLocalStorage<string>();
type LoggerState = {
  queue: ApplicationLog[];
  subscribers: Set<Subscriber>;
  persistenceEnabled: boolean;
  flushing?: Promise<boolean>;
  flushTimer?: ReturnType<typeof setTimeout>;
  retentionTimer?: ReturnType<typeof setInterval>;
  persistenceFailureReported: boolean;
};

const state = globalThis as typeof globalThis & { ttsLogger?: LoggerState };
const loggerState: LoggerState = (state.ttsLogger ??= {
  queue: [],
  subscribers: new Set(),
  persistenceEnabled: false,
  persistenceFailureReported: false,
});

// Call sites pass only event metadata. Sanitize again before handing the same
// record to subscribers, the persistence queue and the emergency stderr sink.
const secretKey = /token|password|passwd|secret|authorization|cookie|credential|storage|headers?|body|payload|post[-_]?data|clipboard|keyboard|(?:api|auth|private)[-_]?key|^(?:key|keyCode|codePoint|text|input|unmodifiedText|line|value|dsn|raw|data|paste|query|request|response|params)$/i;
const sensitiveText = /(?:\b(?:bearer|basic)\s+|\b(?:local|session)Storage\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+|(?:authorization|cookie|token|password|passwd|secret|key|storage|body|payload|dsn)["']?\s*[:=])/i;
const levelRank: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const MEMORY_QUEUE_LIMIT = 1_000;

function safeString(value: unknown, max = 2000) {
  const text = String(value);
  return (text.length > max ? `${text.slice(0, max)}…` : text).replaceAll("\0", "�").replace(/[\uD800-\uDFFF]/gu, "�");
}

function redact(value: unknown, key = "", depth = 0): unknown {
  if (depth > 5) return "[truncated]";
  if (secretKey.test(key)) return "[redacted]";
  if (typeof value === "string") {
    if (sensitiveText.test(value)) return "[redacted]";
    return safeString(value).replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s]+/gi, raw => {
      try {
        const url = new URL(raw);
        return url.origin === "null" ? "[redacted]" : url.origin;
      } catch {
        return "[redacted]";
      }
    });
  }
  if (value instanceof Error || ArrayBuffer.isView(value)) return "[redacted]";
  if (Array.isArray(value)) return value.slice(0, 100).map(item => redact(item, key, depth + 1));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = Object.create(null);
    for (const [childKey, childValue] of Object.entries(value).slice(0, 100)) {
      const keyboardCode = childKey === "code" && ("key" in value || typeof childValue === "string" && /^(Key|Digit)/.test(childValue));
      result[safeString(childKey, 100)] = keyboardCode ? "[redacted]" : redact(childValue, childKey, depth + 1);
    }
    return result;
  }
  if (typeof value === "bigint") return String(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  return value === undefined ? undefined : safeString(value);
}

function contextObject(value: unknown): Record<string, unknown> {
  const safe = redact(value);
  return safe && typeof safe === "object" && !Array.isArray(safe)
    ? safe as Record<string, unknown>
    : { value: safe };
}

function contextId(value: unknown) {
  return typeof value === "string" && /^[\w.:-]{1,100}$/.test(value) ? value : null;
}

function databaseId(value: unknown) {
  return typeof value === "string" && /^\d{1,19}$/.test(value) && BigInt(value) <= 9223372036854775807n ? value : null;
}

async function persistBatch() {
  const batch = loggerState.queue.slice(0, 100);
  try {
    const db = database();
    await db`insert into public.application_logs ${db(batch.map(entry => ({
      ...entry,
      context: db.json(entry.context),
    })))} on conflict (id) do nothing`;
    // During an outage the queue may have evicted some rows in this batch.
    const written = new Set(batch.map(entry => entry.id));
    loggerState.queue = loggerState.queue.filter(entry => !written.has(entry.id));
    if (loggerState.persistenceFailureReported) {
      loggerState.persistenceFailureReported = false;
      logger.info("database", "logs.persistence_restored");
    }
    return true;
  } catch {
    if (!loggerState.persistenceFailureReported) {
      loggerState.persistenceFailureReported = true;
      process.stderr.write(`${JSON.stringify(logger.error("database", "logs.persistence_failed"))}\n`);
    }
    return false;
  }
}

function flush() {
  if (loggerState.flushing) return loggerState.flushing;
  if (!loggerState.persistenceEnabled || !loggerState.queue.length) return Promise.resolve(true);
  loggerState.flushing = persistBatch().finally(() => {
    loggerState.flushing = undefined;
    if (loggerState.queue.length) scheduleFlush(loggerState.persistenceFailureReported ? 5_000 : 100);
  });
  return loggerState.flushing;
}

function scheduleFlush(delay = 100) {
  if (loggerState.flushTimer || loggerState.flushing) return;
  loggerState.flushTimer = setTimeout(() => {
    loggerState.flushTimer = undefined;
    void flush();
  }, delay);
  loggerState.flushTimer.unref?.();
}

export function enableLogPersistence() {
  if (loggerState.persistenceEnabled) return;
  loggerState.persistenceEnabled = true;
  void flush();
  if (!loggerState.retentionTimer) {
    loggerState.retentionTimer = setInterval(() => {
      void pruneApplicationLogs();
    }, 60 * 60 * 1_000);
    loggerState.retentionTimer.unref?.();
  }
  void pruneApplicationLogs();
}

export async function flushLogs() {
  if (!loggerState.persistenceEnabled) return true;
  for (let attempt = 0; attempt < 100 && loggerState.queue.length; attempt++) {
    clearTimeout(loggerState.flushTimer);
    loggerState.flushTimer = undefined;
    if (!await flush()) return false;
  }
  return !loggerState.queue.length;
}

export async function pruneApplicationLogs() {
  try {
    const retentionDays = Math.max(1, Math.floor(Number(process.env.TTS_LOG_RETENTION_DAYS) || 7));
    const maxRows = Math.max(1, Math.floor(Number(process.env.TTS_LOG_MAX_ROWS) || 50_000));
    const db = database();
    await db`delete from public.application_logs where created_at < now() - (${retentionDays}::text || ' days')::interval`;
    await db`delete from public.application_logs where id in (
      select id from public.application_logs order by created_at desc, id desc offset ${maxRows}
    )`;
  } catch {
    // Retention is best effort and must not affect request handling.
  }
}

export function subscribeLogs(subscriber: Subscriber) {
  loggerState.subscribers.add(subscriber);
  return () => loggerState.subscribers.delete(subscriber);
}

export function pendingLogs(): readonly ApplicationLog[] {
  return loggerState.queue;
}

export function log(input: LogInput): ApplicationLog {
  const context = contextObject(input.context ?? {});
  const entry: ApplicationLog = {
    id: randomUUID(),
    created_at: new Date().toISOString(),
    level: input.level,
    source: input.source,
    event: safeString(redact(input.event), 120),
    message: safeString(redact(input.message ?? input.event)),
    request_id: contextId(input.requestId ?? context.requestId ?? context.request_id ?? requestLogId.getStore()),
    browser_session_id: contextId(input.browserSessionId ?? context.browserSessionId ?? context.browser_session_id),
    task_id: contextId(input.taskId ?? context.taskId ?? context.task_id),
    site_id: databaseId(input.siteId ?? context.siteId ?? context.site_id),
    account_id: databaseId(input.accountId ?? context.accountId ?? context.account_id),
    context,
  };
  const configuredLevel = process.env.TTS_LOG_LEVEL as LogLevel | undefined;
  const minimum = configuredLevel && Object.hasOwn(levelRank, configuredLevel) ? configuredLevel : "info";
  if (levelRank[input.level] < levelRank[minimum]) return entry;
  loggerState.queue.push(entry);
  if (loggerState.queue.length > MEMORY_QUEUE_LIMIT) loggerState.queue.shift();
  for (const subscriber of loggerState.subscribers) {
    try { subscriber(entry); } catch { /* A log subscriber must never break the application. */ }
  }
  if (loggerState.persistenceEnabled) scheduleFlush();
  return entry;
}

export const logger = {
  debug: (source: LogSource, event: string, context?: unknown, message?: string) =>
    log({ level: "debug", source, event, context, message }),
  info: (source: LogSource, event: string, context?: unknown, message?: string) =>
    log({ level: "info", source, event, context, message }),
  warn: (source: LogSource, event: string, context?: unknown, message?: string) =>
    log({ level: "warn", source, event, context, message }),
  error: (source: LogSource, event: string, context?: unknown, message?: string) =>
    log({ level: "error", source, event, context, message }),
};

export function pendingLogCount() {
  return loggerState.queue.length;
}
