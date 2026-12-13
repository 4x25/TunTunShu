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

const clientDir = fileURLToPath(new URL("../client/", import.meta.url));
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

await migrate();
const env = readEnv();
const server = serve(
  { fetch: app.fetch, port: env.PORT, hostname: env.HOST },
  (info) => {
    console.log(`Listening on http://localhost:${info.port}`);
  },
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () =>
    server.close(() => {
      void database().end({ timeout: 5 });
    }),
  );
}
