export const logLevels = ["debug", "info", "warn", "error"] as const;
export const logSources = ["server", "api", "database", "task", "gateway", "browser", "obscura"] as const;

export type LogLevel = (typeof logLevels)[number];
export type LogSource = (typeof logSources)[number];
export type ApplicationLog = {
  id: string;
  created_at: string;
  level: LogLevel;
  source: LogSource;
  event: string;
  message: string;
  request_id: string | null;
  browser_session_id: string | null;
  task_id: string | null;
  site_id: string | null;
  account_id: string | null;
  context: Record<string, unknown>;
};

export type LogPage = { items: ApplicationLog[]; nextCursor: string | null };
export const logPageSize = 200;

function orderKey(item: ApplicationLog) {
  // PostgreSQL uses six decimal places, JS uses three. Both dates are UTC.
  return item.created_at.slice(0, -1).padEnd(26, "0") + item.id;
}

export function newestLogFirst(a: ApplicationLog, b: ApplicationLog) {
  const left = orderKey(a);
  const right = orderKey(b);
  return left === right ? 0 : left > right ? -1 : 1;
}

// Live inserts can move the last visible row. Retain the original microseconds
// and use the same cursor as the database, even when several events share a time.
export function logCursor(row: ApplicationLog) {
  return btoa(JSON.stringify({ createdAt: row.created_at, id: row.id }))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
