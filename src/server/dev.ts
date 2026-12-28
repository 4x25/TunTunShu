import { createApp } from "./app.ts";
import { buildUserscript } from "./buildUserscript.ts";
import { migrate } from "./db/migrate.ts";
import { readdir, stat } from "node:fs/promises";
import { serveStatic } from "@hono/node-server/serve-static";
import { enableLogPersistence, logger } from "./logging.ts";

let cached: { stamp: string; script: Promise<string> } | undefined;
async function loadScript() {
  const paths = ["src/userscript", "src/shared"];
  const times = await Promise.all(
    paths.map(async (path) => {
      const files = (await readdir(path)).toSorted();
      return Promise.all(
        files.map(
          async (name) =>
            `${path}/${name}:${(await stat(`${path}/${name}`)).mtimeMs}`,
        ),
      );
    }),
  );
  const stamp = times.flat().join("|");
  if (cached?.stamp === stamp) return cached.script;
  cached = {
    stamp,
    script: buildUserscript().catch((error) => {
      cached = undefined;
      throw error;
    }),
  };
  return cached.script;
}

logger.info("server", "process.start", { pid: process.pid, mode: "development", node: process.version });
logger.info("database", "migration.started");
try {
  await migrate();
} catch {
  process.stderr.write(`${JSON.stringify(logger.error("database", "migration.failed"))}\n`);
  throw new Error("数据库迁移失败，请检查数据库连接与迁移权限");
}
enableLogPersistence();
logger.info("database", "migration.completed");
const app = createApp(
  { script: "/src/client/index.tsx", styles: [], dev: true },
  loadScript,
);
// The Vite dev plugin's public-file bypass misses URLs with query strings.
app.use("*", serveStatic({ root: "public" }));
export default app;
