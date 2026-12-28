import type { Sql } from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { businessTables, createBusinessTables, createTaskLogs } from "./business-tables.ts";
import { migrate } from "./migrate.ts";
import { isolatedPostgres, pgBin } from "./test-postgres.ts";

const tables = [
  ...businessTables,
  "application_logs",
  "system_task_logs",
  "schema_migrations",
  "legacy_import",
  "sub2api_enrollments",
  "sub2api_login_tickets",
].sort();

describe.skipIf(!pgBin)("public schema migrations on isolated PostgreSQL", () => {
  const getDb = isolatedPostgres();

  beforeEach(async () => {
    const db = getDb();
    await db`drop schema public cascade`;
    await db`create schema public`;
    await db`set search_path=pg_catalog`;
  });

  it("initializes all tables, foreign keys and timestamp triggers in public", async () => {
    const db = getDb();
    await Promise.all([migrate(db), migrate(db)]);
    expect(await db`select nspname from pg_namespace
      where nspname not like 'pg_%' and nspname <> 'information_schema' order by nspname`)
      .toEqual([{ nspname: "public" }]);
    expect(await db`select version from public.schema_migrations order by version`)
      .toEqual([1, 2, 3, 4, 5, 6, 7].map(version => ({ version })));
    const references = await db`select s.relnamespace='public'::regnamespace as source_public,
      t.relnamespace='public'::regnamespace as target_public, convalidated from pg_constraint c
      join pg_class s on s.oid=c.conrelid join pg_class t on t.oid=c.confrelid
      where connamespace='public'::regnamespace and contype='f'`;
    expect(references).toHaveLength(6);
    for (const reference of references) {
      expect(reference.source_public).toBe(true);
      expect(reference.target_public).toBe(true);
      expect(reference.convalidated).toBe(true);
    }
    await checkTimestamps(db);
  });

  it("upgrades populated v2 tables once and preserves existing timestamps", async () => {
    const db = getDb();
    await db.begin(async tx => {
      await tx`create table public.schema_migrations(version integer primary key)`;
      await tx`insert into public.schema_migrations values (1),(2)`;
      await createBusinessTables(tx);
      await createTaskLogs(tx);
      await tx`create table public.legacy_import(snapshot text primary key, imported_at timestamptz not null default now())`;
      await tx`insert into public.legacy_import values ('preview','2020-01-01Z')`;
      await tx`insert into public.system_task_logs(task_type,status,created_at) values ('check','success','2021-01-01Z')`;
      await tx`insert into public.models(name) values ('existing')`;
      await tx`insert into public.sites(origin,name) values ('https://existing.example','previous')`;
    });
    await migrate(db);
    expect(await db`select site_type from public.sites`).toEqual([{ site_type: "new_api" }]);
    expect(await db`select key_snapshot_version from public.accounts`).toEqual([]);
    expect(await db`select column_name from information_schema.columns where table_schema='public'
      and table_name='accounts' and column_name='key_snapshot_version'`)
      .toEqual([{ column_name: "key_snapshot_version" }]);
    const [model] = await db`select created_at,updated_at from public.models`;
    expect(model.created_at).toBeInstanceOf(Date);
    expect(model.updated_at).toEqual(model.created_at);
    await migrate(db);
    expect(await db`select created_at,updated_at from public.models`).toEqual([model]);
    expect(await db`select created_at=imported_at and updated_at=imported_at as preserved from public.legacy_import`)
      .toEqual([{ preserved: true }]);
    expect(await db`select created_at='2021-01-01Z' and updated_at=created_at as preserved from public.system_task_logs`)
      .toEqual([{ preserved: true }]);
    await checkTimestamps(db);
  });

  it("preserves current data, sequence positions and object identities on repeated startup", async () => {
    const db = getDb();
    await migrate(db);
    await db`insert into public.sites(origin,name,site_type) values ('https://sub.example','Sub','sub2api')`;
    await db`insert into public.accounts(site_id,user_id,name,access_token,refresh_token)
      values (1,'7','Account','synthetic-access','synthetic-refresh')`;
    await db`insert into public.api_keys(account_id,upstream_token_id,name,key,upstream_status)
      values (1,20,'Key','synthetic-key',1)`;
    await db`insert into public.models(name) values ('mapped')`;
    await db`insert into public.upstream_models(api_key_id,model_id,name,enabled,endpoint_type)
      values (1,1,'model',false,'claude_messages')`;
    await db`insert into public.system_settings(key,value) values ('setting','value')`;
    await db`insert into public.system_task_logs(task_type,status,message) values ('check','success','preserve')`;

    const snapshot = () => Promise.all(tables.map(table =>
      db`select * from ${db.identifier("public", table)} order by 1`));
    const identities = () => db`select c.oid,relname,relkind,relfilenode
      from pg_class c where relnamespace='public'::regnamespace order by c.oid`;
    const sequences = () => db`select sequencename,last_value from pg_sequences
      where schemaname='public' order by sequencename`;
    const before = await snapshot();
    const objects = await identities();
    const positions = await sequences();
    await Promise.all([migrate(db), migrate(db)]);
    expect(await snapshot()).toEqual(before);
    expect(await identities()).toEqual(objects);
    expect(await sequences()).toEqual(positions);

    const [site] = await db`select created_at::text,updated_at::text from public.sites where id=1`;
    expect(await db`update public.sites set name=name,created_at=now(),updated_at=now()
      where id=1 returning created_at::text,updated_at::text`).toEqual([site]);
    expect(await db`update public.sites set name='Edited',created_at=now() where id=1
      returning created_at=${site.created_at}::timestamptz as preserved,updated_at>${site.updated_at}::timestamptz as changed`)
      .toEqual([{ preserved: true, changed: true }]);
    expect(await db`insert into public.sites(origin,name) values ('https://next.example','Next') returning id`)
      .toEqual([{ id: "2" }]);
  });
});

async function checkTimestamps(db: Sql) {
  const expected = tables.map(table_name => ({ table_name }));
  expect(await db`select table_name from information_schema.tables where table_schema='public' order by table_name`)
    .toEqual(expected);
  expect(await db`select table_name from information_schema.columns
    where table_schema='public' and column_name in ('created_at','updated_at')
      and data_type='timestamp with time zone' and is_nullable='NO' and column_default is not null
    group by table_name having count(*)=2 order by table_name`).toEqual(expected);
  expect(await db`select c.relname as table_name from pg_trigger t
    join pg_class c on c.oid=t.tgrelid join pg_proc p on p.oid=t.tgfoid
    where c.relnamespace='public'::regnamespace and not t.tgisinternal
      and t.tgenabled='O' and p.pronamespace='public'::regnamespace
      and p.proname='maintain_timestamps' order by c.relname`).toEqual(expected);
}
