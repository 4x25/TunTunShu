import type { TransactionSql } from "postgres";

export const businessTables = [
  "sites",
  "accounts",
  "api_keys",
  "models",
  "upstream_models",
  "system_settings",
] as const;

export async function createBusinessTables(tx: TransactionSql) {
  await tx`create table public.sites (
      id bigserial primary key, origin text not null unique, name text not null, remark text,
      request_headers jsonb not null default '{}'::jsonb,
      request_headers_enabled boolean not null default false,
      custom_checkin_enabled boolean not null default false,
      custom_checkin_script text not null default '', custom_checkin_supported boolean,
      enabled boolean not null default true, status text not null default 'unknown',
      status_data jsonb, perf_metrics jsonb, last_checked_at timestamptz)`;
  await tx`create table public.accounts (
      id bigserial primary key, site_id bigint not null references public.sites on delete cascade,
      user_id text not null, name text not null, access_token text not null, enabled boolean not null default true,
      status text not null default 'unknown', auth_error text, quota bigint not null default 0,
      used_quota bigint not null default 0, profile jsonb, checkin_status text not null default 'unknown',
      checkin_date text, checkin_quota bigint, last_synced_at timestamptz, unique(site_id,user_id))`;
  await tx`create table public.api_keys (
      id bigserial primary key, account_id bigint not null references public.accounts on delete cascade,
      upstream_token_id bigint, name text not null, key text not null,
      upstream_status smallint check(upstream_status between 1 and 4), status text not null default 'unknown',
      unique(account_id,upstream_token_id), unique(account_id,key))`;
  await tx`create table public.models (id bigserial primary key,name text not null unique,enabled boolean not null default true)`;
  await tx`create table public.upstream_models (
      id bigserial primary key, api_key_id bigint not null references public.api_keys on delete cascade,
      model_id bigint references public.models on delete set null, name text not null,
      enabled boolean not null default true,status text not null default 'unknown',endpoint_type text not null default 'openai_chat',
      unique(api_key_id,name))`;
  await tx`create table public.system_settings (key text primary key,value text not null)`;
}

export async function createTaskLogs(tx: TransactionSql) {
  await tx`create table public.system_task_logs (id bigserial primary key,task_type text not null,status text not null,
      site_id bigint,account_id bigint,api_key_id bigint,message text,created_at timestamptz not null default now())`;
  await tx`create index on public.system_task_logs(account_id,task_type,id desc)`;
}

export async function createApplicationLogs(tx: TransactionSql) {
  await tx`create table public.application_logs (
    id uuid primary key, level text not null check(level in ('debug','info','warn','error')),
    source text not null, event text not null, message text not null,
    request_id text, browser_session_id text, task_id text,
    site_id bigint, account_id bigint, context jsonb not null default '{}'::jsonb)`;
  await addTimestamps(tx, ["application_logs"]);
  await tx`create index on public.application_logs(created_at desc, id desc)`;
  await tx`create index on public.application_logs(browser_session_id, created_at desc)`;
  await tx`create index on public.application_logs(request_id, created_at desc)`;
  await tx`create index on public.application_logs(task_id, created_at desc)`;
}

export async function addUpstreamTypes(tx: TransactionSql) {
  await tx`alter table public.sites add column site_type text not null default 'new_api'
    check (site_type in ('new_api', 'sub2api'))`;
  await tx`alter table public.accounts
    add column refresh_token text,
    add column access_token_expires_at timestamptz,
    add column token_refreshed_at timestamptz,
    add column refresh_retry_at timestamptz,
    add column credential_version bigint not null default 0`;
  // A submitted refresh token is consumed before /auth/me tells us which account owns it.
  await tx`create table public.sub2api_enrollments (
    site_id bigint not null references public.sites on delete cascade, fingerprint text not null,
    access_token text not null, refresh_token text not null,
    token_refreshed_at timestamptz not null, access_token_expires_at timestamptz not null,
    primary key(site_id,fingerprint))`;
  await addTimestamps(tx, ["sub2api_enrollments"]);
}

export async function addKeySnapshotVersion(tx: TransactionSql) {
  await tx`alter table public.accounts add column key_snapshot_version bigint not null default 0`;
}

export async function addSub2ApiLoginTickets(tx: TransactionSql) {
  await tx`create table public.sub2api_login_tickets (
    ticket_hash text primary key,
    account_id bigint not null references public.accounts on delete cascade,
    expires_at timestamptz not null
  )`;
  await addTimestamps(tx, ["sub2api_login_tickets"]);
}

export async function addTimestamps(
  tx: TransactionSql,
  tables: readonly string[],
) {
  for (const name of tables) {
    const table = tx.identifier("public", name);
    if (name === "system_task_logs") {
      await tx`alter table ${table} add column updated_at timestamptz not null default now()`;
      await tx`update ${table} set updated_at=created_at`;
    } else {
      await tx`alter table ${table}
        add column created_at timestamptz not null default now(),
        add column updated_at timestamptz not null default now()`;
      if (name === "legacy_import") {
        await tx`update ${table} set created_at=imported_at, updated_at=imported_at`;
      }
    }
    await tx`create trigger maintain_timestamps before update on ${table}
      for each row execute function public.maintain_timestamps()`;
  }
}
