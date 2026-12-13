import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBusinessTables, createTaskLogs } from "./business-tables.ts";
import { importLegacy } from "./import-legacy.ts";
import { migrate } from "./migrate.ts";

const pgBin = process.env.TTS_TEST_PG_BIN;

describe.skipIf(!pgBin)("legacy import against isolated PostgreSQL", () => {
  let db: Sql | undefined;
  let directory: string | undefined;
  let started = false;
  const role = "tts_import_test";

  function pg(command: string, args: string[]) {
    return execFileSync(join(pgBin!, command), args, {
      encoding: "utf8",
      timeout: 15_000,
    });
  }

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "tts-import-"));
    const data = join(directory, "data");
    pg("initdb", [
      "-D",
      data,
      "--auth=trust",
      "--no-locale",
      "--encoding=UTF8",
      "-U",
      role,
    ]);
    pg("pg_ctl", [
      "start",
      "-D",
      data,
      "-w",
      "-l",
      join(directory, "postgres.log"),
      "-o",
      `-h '' -p 5432 -k '${directory}'`,
    ]);
    started = true;
    // Always target this fixture's socket; never use DATABASE_DSN.
    db = postgres({
      host: directory,
      port: 5432,
      database: "postgres",
      username: role,
      ssl: false,
      max: 3,
      onnotice: () => {},
    });
    await createLegacyTables(db);
  }, 30_000);

  beforeEach(async () => {
    await db!`drop schema if exists tts cascade`;
  });

  afterAll(async () => {
    await db?.end({ timeout: 1 });
    if (directory) {
      if (started)
        pg("pg_ctl", [
          "stop",
          "-D",
          join(directory, "data"),
          "-w",
          "-m",
          "fast",
        ]);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it("upgrades populated v2 tables once and preserves existing times", async () => {
    const sql = db!;
    await sql.begin(async (tx) => {
      await tx`create schema tts`;
      await tx`create table tts.schema_migrations(version integer primary key)`;
      await tx`insert into tts.schema_migrations values (1),(2)`;
      await createBusinessTables(tx);
      await createTaskLogs(tx);
      await tx`create table tts.legacy_import(snapshot text primary key, imported_at timestamptz not null default now())`;
      await tx`insert into tts.legacy_import values ('preview','2020-01-01Z')`;
      await tx`insert into tts.system_task_logs(task_type,status,created_at) values ('check','success','2021-01-01Z')`;
      await tx`insert into tts.models(name) values ('existing')`;
    });
    await migrate(sql);
    const [model] = await sql`select created_at,updated_at from tts.models`;
    expect(model.created_at).toBeInstanceOf(Date);
    expect(model.updated_at).toEqual(model.created_at);
    await migrate(sql);
    expect(await sql`select created_at,updated_at from tts.models`).toEqual([
      model,
    ]);
    expect(
      await sql`select created_at=imported_at and updated_at=imported_at as preserved from tts.legacy_import`,
    ).toEqual([{ preserved: true }]);
    expect(
      await sql`select created_at='2021-01-01Z' and updated_at=created_at as preserved from tts.system_task_logs`,
    ).toEqual([{ preserved: true }]);
    await checkTimestamps(sql);
  });

  it("archives the preview, imports the final snapshot exactly and skips retries", async () => {
    const sql = db!;
    await migrate(sql);
    for (const id of [1, 2, 3, 4, 5])
      await seed(sql, id, `https://site-${id}.example`, `model-${id}`);
    await sql`insert into public.system_settings values ('removed','preview'), ('updated','preview')`;
    await sql`alter table public.upstream_models add column created_at timestamptz default '2020-01-01Z', add column updated_at timestamptz default '2021-01-01Z'`;
    await sql`alter table public.system_settings add column updated_at timestamptz default '2022-01-01Z'`;
    expect(await importLegacy(sql)).toMatchObject({
      skipped: false,
      sites: 5,
      accounts: 5,
      keys: 5,
      models: 5,
      upstreamModels: 5,
    });
    expect(await importLegacy(sql)).toEqual({ skipped: true });
    await sql`insert into tts.system_task_logs(task_type,status,account_id,message) values ('account_checkin','success',1,'preview-only-log')`;

    await sql`insert into tts.legacy_import(snapshot) values ('final')`;
    await expect(importLegacy(sql, true)).rejects.toThrow("旧版合并导入");
    await sql`delete from tts.legacy_import where snapshot='final'`;

    // Delete at each level after the preview; the older schema has no foreign keys.
    await sql`delete from public.upstream_models where id in (2,3,4,5)`;
    await sql`delete from public.api_keys where id in (2,3,4)`;
    await sql`delete from public.accounts where id in (2,3)`;
    await sql`delete from public.sites where id=2`;
    await sql`delete from public.models where id=5`;
    await sql`delete from public.system_settings where key='removed'`;
    await sql`update public.sites set name='updated-site' where id=1`;
    await sql`update public.accounts set access_token='updated-pat', quota=42 where id=1`;
    await sql`update public.api_keys set enabled=false where id=1`;
    await sql`update public.models set name='updated-model' where id=1`;
    await sql`update public.upstream_models set endpoint_type='openai_responses' where id=1`;
    await sql`update public.upstream_models set updated_at='2023-01-01Z' where id=1`;
    await sql`update public.system_settings set value='final' where key='updated'`;
    await sql`insert into public.system_settings values ('added','final')`;
    // A newly inserted site and model reuse unique values of deleted rows.
    await seed(sql, 9, "https://site-2.example", "model-5");

    // Deliberately fail late during the import. Moving tables and the completion receipt must roll back.
    await sql`update public.upstream_models set model_id=999 where id=9`;
    await expect(importLegacy(sql, true)).rejects.toMatchObject({
      code: "23503",
    });
    expect(await sql`select snapshot from tts.legacy_import`).toEqual([
      { snapshot: "preview" },
    ]);
    expect(
      await sql`select to_regnamespace('tts_legacy_preview') as archive`,
    ).toEqual([{ archive: null }]);
    expect(await ids(sql, "tts", "sites")).toEqual(["1", "2", "3", "4", "5"]);
    expect(await sql`select message from tts.system_task_logs`).toEqual([
      { message: "preview-only-log" },
    ]);
    await sql`update public.upstream_models set model_id=9 where id=9`;
    const legacyRows = await publicSnapshot(sql);

    const results = await Promise.all([
      importLegacy(sql, true),
      importLegacy(sql, true),
    ]);
    expect(results).toContainEqual({
      skipped: false,
      sites: 5,
      accounts: 4,
      keys: 3,
      models: 5,
      upstreamModels: 2,
    });
    expect(results).toContainEqual({ skipped: true });
    for (const [table, active] of Object.entries({
      sites: ["1", "3", "4", "5", "9"],
      accounts: ["1", "4", "5", "9"],
      api_keys: ["1", "5", "9"],
      models: ["1", "2", "3", "4", "9"],
      upstream_models: ["1", "9"],
    })) {
      expect(await ids(sql, "tts", table)).toEqual(active);
      expect(await ids(sql, "public", table)).toEqual(active);
      expect(await ids(sql, "tts_legacy_preview", table)).toEqual([
        "1",
        "2",
        "3",
        "4",
        "5",
      ]);
    }
    expect(await sql`select name from tts.sites where id=1`).toEqual([
      { name: "updated-site" },
    ]);
    expect(
      await sql`select access_token,quota from tts.accounts where id=1`,
    ).toEqual([{ access_token: "updated-pat", quota: "42" }]);
    expect(
      await sql`select upstream_status from tts.api_keys where id=1`,
    ).toEqual([{ upstream_status: 2 }]);
    expect(await sql`select name from tts.models where id=1`).toEqual([
      { name: "updated-model" },
    ]);
    expect(
      await sql`select endpoint_type from tts.upstream_models where id=1`,
    ).toEqual([{ endpoint_type: "openai_responses" }]);
    expect(
      await sql`select key,value from tts.system_settings order by key`,
    ).toEqual([
      { key: "added", value: "final" },
      { key: "updated", value: "final" },
    ]);
    expect(
      await sql`select value from tts_legacy_preview.system_settings where key='removed'`,
    ).toEqual([{ value: "preview" }]);
    expect(
      await sql`select name from tts_legacy_preview.sites where id=1`,
    ).toEqual([{ name: "site-1" }]);
    expect(
      await sql`select snapshot from tts.legacy_import order by snapshot`,
    ).toEqual([{ snapshot: "final_snapshot" }, { snapshot: "preview" }]);
    expect(await sql`select message from tts.system_task_logs`).toEqual([]);
    expect(
      await sql`select message from tts_legacy_preview.system_task_logs`,
    ).toEqual([{ message: "preview-only-log" }]);
    expect(await publicSnapshot(sql)).toEqual(legacyRows);
    await checkTimestamps(sql);
    expect(
      await sql`select created_at='2022-01-01Z' and updated_at=created_at as preserved from tts.system_settings where key='updated'`,
    ).toEqual([{ preserved: true }]);
    expect(
      await sql`select updated_at='2021-01-01Z' as preserved from tts_legacy_preview.upstream_models where id=1`,
    ).toEqual([{ preserved: true }]);
    expect(
      await sql`insert into tts.upstream_models(api_key_id,name,status) values (1,'upstream','healthy')
      on conflict(api_key_id,name) do update set status=excluded.status
      returning created_at='2020-01-01Z' and updated_at='2023-01-01Z' as preserved`,
    ).toEqual([{ preserved: true }]);
    expect(
      await sql`update tts.upstream_models set enabled=false, created_at=now() where id=1
      returning created_at='2020-01-01Z' and updated_at>='2023-01-02Z' as changed`,
    ).toEqual([{ changed: true }]);

    // A retry must not erase writes made by the new application after cutover.
    expect(
      await sql`insert into tts.sites(origin,name) values ('https://new-only.example','new-only') returning id`,
    ).toEqual([{ id: "10" }]);
    await sql`update tts.sites set name='edited-after-cutover' where id=1`;
    expect(await importLegacy(sql, true)).toEqual({ skipped: true });
    expect(
      await sql`select name from tts.sites where id in (1,10) order by id`,
    ).toEqual([{ name: "edited-after-cutover" }, { name: "new-only" }]);
  });
});

async function checkTimestamps(db: Sql) {
  const tables = await db`select table_name from information_schema.columns
    where table_schema='tts' and column_name in ('created_at','updated_at')
      and data_type='timestamp with time zone' and is_nullable='NO' and column_default is not null
    group by table_name having count(*)=2 order by table_name`;
  const triggers =
    await db`select event_object_table as table_name from information_schema.triggers
    where trigger_schema='tts' and event_manipulation='UPDATE' order by table_name`;
  const expected =
    await db`select table_name from information_schema.tables where table_schema='tts' order by table_name`;
  expect(tables).toEqual(expected);
  expect(triggers).toEqual(expected);
}

async function ids(db: Sql, schema: string, table: string) {
  const rows = await db<
    { id: string }[]
  >`select id from ${db.identifier(schema, table)} order by id`;
  return rows.map((row) => row.id);
}

async function publicSnapshot(db: Sql) {
  const tables = [
    "sites",
    "accounts",
    "api_keys",
    "models",
    "upstream_models",
    "system_settings",
  ];
  return Promise.all(
    tables.map(
      (table) => db`select * from ${db.identifier("public", table)} order by 1`,
    ),
  );
}

async function createLegacyTables(db: Sql) {
  await db`create table public.sites(id bigint primary key,origin text,name text,remark text,enabled boolean,status text,status_data jsonb,perf_metrics jsonb)`;
  await db`create table public.accounts(id bigint primary key,site_id bigint,user_id text,name text,access_token text,enabled boolean,status text,quota bigint,used_quota bigint,user_data jsonb,checkin_status text,checkin_date text,checkin_quota bigint)`;
  await db`create table public.api_keys(id bigint primary key,account_id bigint,name text,key text,enabled boolean,status text)`;
  await db`create table public.models(id bigint primary key,name text,enabled boolean)`;
  await db`create table public.upstream_models(id bigint primary key,api_key_id bigint,model_id bigint,name text,enabled boolean,status text,endpoint_type text)`;
  await db`create table public.system_settings(key text primary key,value text)`;
}

async function seed(db: Sql, id: number, origin: string, model: string) {
  await db`insert into public.sites values (${id},${origin},${`site-${id}`},null,true,'healthy',null,null)`;
  await db`insert into public.accounts values (${id},${id},${String(id)},'account','preview-pat',true,'healthy',0,0,null,'unknown',null,null)`;
  await db`insert into public.api_keys values (${id},${id},'key',${`key-${id}`},true,'healthy')`;
  await db`insert into public.models values (${id},${model},true)`;
  await db`insert into public.upstream_models values (${id},${id},${id},'upstream',true,'healthy','openai_chat')`;
}
