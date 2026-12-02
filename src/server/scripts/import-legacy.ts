import { database } from "../db/client.ts";
import { importLegacy } from "../db/import-legacy.ts";
import { migrate } from "../db/migrate.ts";

const db = database();
try {
  await migrate(db);
  const result = await importLegacy(
    db,
    process.argv.slice(2).includes("--final"),
  );
  if (result.skipped) console.log("该阶段已导入，跳过");
  else console.log(result);
} finally {
  await db.end();
}
