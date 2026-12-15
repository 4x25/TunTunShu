import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll } from "vitest";

export const pgBin = process.env.TTS_TEST_PG_BIN;

// Each suite gets a private Unix socket. Never use the application's DATABASE_DSN.
export function isolatedPostgres() {
  let db: Sql;
  let directory: string | undefined;
  let started = false;
  const role = "tts_test";

  function pg(command: string, args: string[]) {
    return execFileSync(join(pgBin!, command), args, {
      encoding: "utf8",
      timeout: 15_000,
    });
  }

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "tts-test-"));
    const data = join(directory, "data");
    pg("initdb", ["-D", data, "--auth=trust", "--no-locale", "--encoding=UTF8", "-U", role]);
    pg("pg_ctl", [
      "start", "-D", data, "-w", "-l", join(directory, "postgres.log"),
      "-o", `-h '' -p 5432 -k '${directory}'`,
    ]);
    started = true;
    db = postgres({
      host: directory,
      port: 5432,
      database: "postgres",
      username: role,
      ssl: false,
      max: 5,
      onnotice: () => {},
    });
  }, 30_000);

  afterAll(async () => {
    await db?.end({ timeout: 1 });
    if (directory) {
      if (started) pg("pg_ctl", ["stop", "-D", join(directory, "data"), "-w", "-m", "fast"]);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);
  return () => db;
}
