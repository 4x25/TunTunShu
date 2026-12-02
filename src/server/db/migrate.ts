import type { Sql } from "postgres";
import { database } from "./client.ts";
import { createBusinessTables, createTaskLogs } from "./business-tables.ts";

export async function migrate(db: Sql = database()) {
  await db.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(87623015)`;
    await tx`create schema if not exists tts`;
    await tx`create table if not exists tts.schema_migrations(version integer primary key)`;
    if (
      !(await tx`select version from tts.schema_migrations where version=1`)
        .length
    ) {
      await createBusinessTables(tx);
      await createTaskLogs(tx);
      await tx`insert into tts.schema_migrations values (1)`;
    }
    if (
      !(await tx`select version from tts.schema_migrations where version=2`)
        .length
    ) {
      await tx`create table tts.legacy_import (snapshot text primary key, imported_at timestamptz not null default now())`;
      await tx`insert into tts.schema_migrations values (2)`;
    }
  });
}
