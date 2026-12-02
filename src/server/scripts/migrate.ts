import { migrate } from "../db/migrate.ts";
import { database } from "../db/client.ts";
try {
  await migrate();
} finally {
  await database().end();
}
