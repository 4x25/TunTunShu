import type { Sql } from "postgres";
import { database } from "./client.ts";
import {
  addTimestamps,
  addKeySnapshotVersion,
  addSub2ApiLoginTickets,
  addUpstreamTypes,
  businessTables,
  createBusinessTables,
  createApplicationLogs,
  createTaskLogs,
} from "./business-tables.ts";

export async function migrate(db: Sql = database()) {
  await db.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(87623015)`;
    await tx`create table if not exists public.schema_migrations(version integer primary key)`;
    if (
      !(await tx`select version from public.schema_migrations where version=1`)
        .length
    ) {
      await createBusinessTables(tx);
      await createTaskLogs(tx);
      await tx`insert into public.schema_migrations(version) values (1)`;
    }
    if (
      !(await tx`select version from public.schema_migrations where version=2`)
        .length
    ) {
      await tx`create table public.legacy_import (snapshot text primary key, imported_at timestamptz not null default now())`;
      await tx`insert into public.schema_migrations(version) values (2)`;
    }
    if (
      !(await tx`select version from public.schema_migrations where version=3`)
        .length
    ) {
      await tx`create function public.maintain_timestamps() returns trigger
        language plpgsql as $$
        begin
          new.created_at := old.created_at;
          new.updated_at := old.updated_at;
          if new is distinct from old then
            new.updated_at := clock_timestamp();
          end if;
          return new;
        end;
        $$`;
      await addTimestamps(tx, [
        ...businessTables,
        "system_task_logs",
        "schema_migrations",
        "legacy_import",
      ]);
      await tx`insert into public.schema_migrations(version) values (3)`;
    }
    if (!(await tx`select version from public.schema_migrations where version=4`).length) {
      await addUpstreamTypes(tx);
      await tx`insert into public.schema_migrations(version) values (4)`;
    }
    if (!(await tx`select version from public.schema_migrations where version=5`).length) {
      await addKeySnapshotVersion(tx);
      await tx`insert into public.schema_migrations(version) values (5)`;
    }
    if (!(await tx`select version from public.schema_migrations where version=6`).length) {
      await addSub2ApiLoginTickets(tx);
      await tx`insert into public.schema_migrations(version) values (6)`;
    }
    if (!(await tx`select version from public.schema_migrations where version=7`).length) {
      await createApplicationLogs(tx);
      await tx`insert into public.schema_migrations(version) values (7)`;
    }
  });
}
