import { createApp } from "./app.ts";
import { buildUserscript } from "./buildUserscript.ts";
import { migrate } from "./db/migrate.ts";
import { readdir, stat } from "node:fs/promises";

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

await migrate();
const app = createApp(
  { script: "/src/client/index.tsx", styles: [] },
  loadScript,
);
export default app;
