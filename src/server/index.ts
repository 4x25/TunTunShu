import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { clientAssets } from "./document.ts";
import { migrate } from "./db/migrate.ts";
import { database } from "./db/client.ts";
import { readEnv } from "./env.ts";
import { enableLogPersistence, flushLogs, logger } from "./logging.ts";
import { browserManager } from "./browser.ts";
import { closeLogStreams } from "./logs.ts";

const clientDir = fileURLToPath(new URL("../client/", import.meta.url));
logger.info("server", "process.start", { pid: process.pid, node: process.version });
const manifest = await readFile(join(clientDir, "client-manifest.json"), "utf8");
const app = createApp(
  clientAssets(JSON.parse(manifest)),
  () =>
    readFile(new URL("../userscript/tuntunshu.js", import.meta.url), "utf8"),
);

app.use("*", async (c, next) => {
  if (c.req.path.split("/").some((part) => part.startsWith("."))) {
    return c.notFound();
  }
  await next();
});
app.use("*", serveStatic({ root: clientDir }));

try {
  logger.info("database", "migration.started");
  await migrate();
  enableLogPersistence();
  logger.info("database", "migration.completed");
} catch {
  // The log table may not exist yet. Database errors can include query parameters.
  process.stderr.write(`${JSON.stringify(logger.error("database", "migration.failed"))}\n`);
  process.exit(1);
}
const env = readEnv();
browserManager.enable();
const server = serve(
  { fetch: app.fetch, port: env.PORT, hostname: env.HOST },
  (info) => {
    logger.info("server", "http.listening", { host: env.HOST, port: info.port });
    console.log(`Listening on http://localhost:${info.port}`);
  },
);

let shuttingDown = false;
async function shutdown(reason: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(1), 15_000).unref();
  const drained = new Promise<void>(resolve => server.close(() => resolve()));
  closeLogStreams();
  await Promise.all([drained, browserManager.stop("shutdown")]);
  logger.info("server", "process.stopped", { reason });
  await flushLogs();
  await database().end({ timeout: 5 });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    logger.info("server", "process.signal", { signal });
    void shutdown(signal);
  });
}
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, () => {
    process.exitCode = 1;
    process.stderr.write(`${JSON.stringify(logger.error("server", `process.${event}`))}\n`);
    void shutdown(event);
  });
}
