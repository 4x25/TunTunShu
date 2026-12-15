import type { Sql } from "postgres";
import { originInput } from "../newapi.ts";
import {
  addTimestamps,
  addKeySnapshotVersion,
  addSub2ApiLoginTickets,
  addUpstreamTypes,
  businessTables,
  createBusinessTables,
  createTaskLogs,
} from "./business-tables.ts";

const targetTables = [...businessTables, "system_task_logs", "sub2api_enrollments", "sub2api_login_tickets"];
const finalSnapshot = "final_snapshot";

export function importLegacy(db: Sql, final = false) {
  return db.begin("isolation level repeatable read", async (tx) => {
    // Serialize import attempts and block target writes before establishing the snapshot.
    await tx`lock table tts.legacy_import in exclusive mode`;
    await tx`lock table ${tx`, `.join(targetTables.map((table) => tx.identifier("tts", table)))} in share row exclusive mode`;
    const receipts = await tx<
      { snapshot: string }[]
    >`select snapshot from tts.legacy_import`;
    const snapshot = final ? finalSnapshot : "preview";
    if (receipts.some((receipt) => receipt.snapshot === "final")) {
      throw new Error(
        "检测到旧版合并导入的完成标记，无法自动覆盖切换后可能已写入的数据",
      );
    }
    if (
      receipts.some(
        (receipt) =>
          receipt.snapshot === snapshot || receipt.snapshot === finalSnapshot,
      )
    ) {
      return { skipped: true as const };
    }
    if (!receipts.length) {
      for (const table of targetTables) {
        if (
          (await tx`select 1 from ${tx.identifier("tts", table)} limit 1`)
            .length
        ) {
          throw new Error(
            `目标表 tts.${table} 已有数据且没有导入记录，无法安全导入`,
          );
        }
      }
    }
    if (final && receipts.some((receipt) => receipt.snapshot === "preview")) {
      await tx`create schema tts_legacy_preview`;
      // SET SCHEMA carries indexes and owned sequences with each table. Foreign keys still
      // point at the same archived tables; the new active tables get their own constraints.
      for (const table of targetTables) {
        await tx`alter table ${tx.identifier("tts", table)} set schema tts_legacy_preview`;
      }
      await createBusinessTables(tx);
      await createTaskLogs(tx);
      await addTimestamps(tx, [...businessTables, "system_task_logs"]);
      await addUpstreamTypes(tx);
      await addKeySnapshotVersion(tx);
      await addSub2ApiLoginTickets(tx);
    }
    // Older snapshots may have only updated_at (settings) or neither timestamp.
    const columns = await tx<{ table_name: string; column_name: string }[]>`
      select table_name,column_name from information_schema.columns
      where table_schema='public' and table_name=any(${businessTables}::text[])
        and column_name in ('created_at','updated_at')`;
    function timestamps(table: (typeof businessTables)[number]) {
      const names = columns
        .filter((column) => column.table_name === table)
        .map((column) => column.column_name);
      const created = names.includes("created_at") ? tx`created_at` : tx`null`;
      const updated = names.includes("updated_at") ? tx`updated_at` : tx`null`;
      return tx`coalesce(${created},${updated},now()),coalesce(${updated},${created},now())`;
    }
    const origins = await tx<
      { id: string; origin: string }[]
    >`select id, origin from public.sites`;
    const normalized = origins.map((row) => {
      const value = originInput.safeParse(row.origin);
      if (!value.success) throw new Error(`旧站点 #${row.id} 的 Origin 无效`);
      return value.data;
    });
    const sites =
      await tx`insert into tts.sites(id,origin,name,remark,enabled,status,status_data,perf_metrics,created_at,updated_at)
      select public.sites.id,normalized.origin,name,remark,enabled,status,
        (select jsonb_object_agg(k,v) from jsonb_each(case when jsonb_typeof(status_data)='object' then status_data else '{}' end) x(k,v)
         where k in ('quota_per_unit','checkin_enabled','system_name','version')),perf_metrics,${timestamps("sites")} from public.sites
      join unnest(${origins.map((row) => row.id)}::bigint[],${normalized}::text[]) as normalized(id,origin) on normalized.id=public.sites.id
      `;
    const accounts =
      await tx`insert into tts.accounts(id,site_id,user_id,name,access_token,enabled,status,quota,used_quota,profile,checkin_status,checkin_date,checkin_quota,created_at,updated_at)
      select id,site_id,user_id,name,access_token,enabled,status,quota,used_quota,
        (select jsonb_object_agg(k,v) from jsonb_each(case when jsonb_typeof(user_data)='object' then user_data else '{}' end) x(k,v)
         where k in ('username','display_name','role','group')),checkin_status,checkin_date,checkin_quota,${timestamps("accounts")} from public.accounts`;
    const keys =
      await tx`insert into tts.api_keys(id,account_id,name,key,upstream_status,status,created_at,updated_at)
       select id,account_id,name,key,case when status='quota_empty' then 4 when enabled then 1 else 2 end,status,${timestamps("api_keys")} from public.api_keys`;
    const models =
      await tx`insert into tts.models(id,name,enabled,created_at,updated_at) select id,name,enabled,${timestamps("models")} from public.models`;
    const upstreamModels =
      await tx`insert into tts.upstream_models(id,api_key_id,model_id,name,enabled,status,endpoint_type,created_at,updated_at)
       select id,api_key_id,model_id,name,enabled,status,endpoint_type,${timestamps("upstream_models")} from public.upstream_models`;
    await tx`insert into tts.system_settings(key,value,created_at,updated_at)
      select key,value,${timestamps("system_settings")} from public.system_settings where key not like 'browser%'`;
    for (const table of businessTables.filter(
      (name) => name !== "system_settings",
    )) {
      await tx`select setval(pg_get_serial_sequence(${`tts.${table}`}, 'id'),coalesce(max(id),1),max(id) is not null) from ${tx.identifier("tts", table)}`;
    }
    await tx`insert into tts.legacy_import(snapshot) values (${snapshot})`;
    return {
      skipped: false as const,
      sites: sites.count,
      accounts: accounts.count,
      keys: keys.count,
      models: models.count,
      upstreamModels: upstreamModels.count,
    };
  });
}
