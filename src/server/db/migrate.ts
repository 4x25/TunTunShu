import { database } from "./client.ts";

export async function migrate() {
  await database().begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(87623015)`;
    await tx`create schema if not exists tts`;
    await tx`create table if not exists tts.schema_migrations(version integer primary key)`;
    if (
      !(await tx`select version from tts.schema_migrations where version=1`)
        .length
    ) {
      await tx`create table tts.sites (
      id bigserial primary key, origin text not null unique, name text not null, remark text,
      enabled boolean not null default true, status text not null default 'unknown',
      status_data jsonb, perf_metrics jsonb, last_checked_at timestamptz)`;
      await tx`create table tts.accounts (
      id bigserial primary key, site_id bigint not null references tts.sites on delete cascade,
      user_id text not null, name text not null, access_token text not null, enabled boolean not null default true,
      status text not null default 'unknown', auth_error text, quota bigint not null default 0,
      used_quota bigint not null default 0, profile jsonb, checkin_status text not null default 'unknown',
      checkin_date text, checkin_quota bigint, last_synced_at timestamptz, unique(site_id,user_id))`;
      await tx`create table tts.api_keys (
      id bigserial primary key, account_id bigint not null references tts.accounts on delete cascade,
      upstream_token_id bigint, name text not null, key text not null,
      upstream_status smallint check(upstream_status between 1 and 4), status text not null default 'unknown',
      unique(account_id,upstream_token_id), unique(account_id,key))`;
      await tx`create table tts.models (id bigserial primary key,name text not null unique,enabled boolean not null default true)`;
      await tx`create table tts.upstream_models (
      id bigserial primary key, api_key_id bigint not null references tts.api_keys on delete cascade,
      model_id bigint references tts.models on delete set null, name text not null,
      enabled boolean not null default true,status text not null default 'unknown',endpoint_type text not null default 'openai_chat',
      unique(api_key_id,name))`;
      await tx`create table tts.system_task_logs (id bigserial primary key,task_type text not null,status text not null,
      site_id bigint,account_id bigint,api_key_id bigint,message text,created_at timestamptz not null default now())`;
      await tx`create index on tts.system_task_logs(account_id,task_type,id desc)`;
      await tx`create table tts.system_settings (key text primary key,value text not null)`;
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
