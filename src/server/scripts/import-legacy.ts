import { migrate } from "../db/migrate.ts";
import { database } from "../db/client.ts";
import { originInput } from "../newapi.ts";

const db = database();
const final = process.argv.slice(2).includes("--final");
try {
  await migrate();
  await db.begin("isolation level repeatable read", async (tx) => {
    await tx`select pg_advisory_xact_lock(87623015)`;
    const receipts = await tx<
      { snapshot: string }[]
    >`select snapshot from tts.legacy_import`;
    const snapshot = final ? "final" : "preview";
    if (
      receipts.some(
        (receipt) =>
          receipt.snapshot === snapshot || receipt.snapshot === "final",
      )
    ) {
      console.log("该阶段已导入，跳过");
      return;
    }
    if (
      !receipts.length &&
      (await tx`select 1 from tts.sites limit 1`).length
    ) {
      throw new Error("目标已有站点且没有导入记录，无法安全地按 ID 合并");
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
      await tx`insert into tts.sites(id,origin,name,remark,enabled,status,status_data,perf_metrics)
      select public.sites.id,normalized.origin,name,remark,enabled,status,
        (select jsonb_object_agg(k,v) from jsonb_each(case when jsonb_typeof(status_data)='object' then status_data else '{}' end) x(k,v)
         where k in ('quota_per_unit','checkin_enabled','system_name','version')),perf_metrics from public.sites
      join unnest(${origins.map((row) => row.id)}::bigint[],${normalized}::text[]) as normalized(id,origin) on normalized.id=public.sites.id
      on conflict(id) do update set origin=excluded.origin,name=excluded.name,remark=excluded.remark,enabled=excluded.enabled,
        status=excluded.status,status_data=excluded.status_data,perf_metrics=excluded.perf_metrics`;
    const accounts =
      await tx`insert into tts.accounts(id,site_id,user_id,name,access_token,enabled,status,quota,used_quota,profile,checkin_status,checkin_date,checkin_quota)
      select id,site_id,user_id,name,access_token,enabled,status,quota,used_quota,
        (select jsonb_object_agg(k,v) from jsonb_each(case when jsonb_typeof(user_data)='object' then user_data else '{}' end) x(k,v)
         where k in ('username','display_name','role','group')),checkin_status,checkin_date,checkin_quota from public.accounts
      on conflict(id) do update set site_id=excluded.site_id,user_id=excluded.user_id,name=excluded.name,access_token=excluded.access_token,
        enabled=excluded.enabled,status=excluded.status,quota=excluded.quota,used_quota=excluded.used_quota,profile=excluded.profile,
        checkin_status=excluded.checkin_status,checkin_date=excluded.checkin_date,checkin_quota=excluded.checkin_quota`;
    const keys =
      await tx`insert into tts.api_keys(id,account_id,name,key,upstream_status,status)
      select id,account_id,name,key,case when status='quota_empty' then 4 when enabled then 1 else 2 end,status from public.api_keys
      on conflict(id) do update set account_id=excluded.account_id,name=excluded.name,key=excluded.key,upstream_status=excluded.upstream_status,status=excluded.status,
        upstream_token_id=case when tts.api_keys.key=excluded.key and tts.api_keys.account_id=excluded.account_id then tts.api_keys.upstream_token_id else null end`;
    await tx`insert into tts.models(id,name,enabled) select id,name,enabled from public.models
      on conflict(id) do update set name=excluded.name,enabled=excluded.enabled`;
    const models =
      await tx`insert into tts.upstream_models(id,api_key_id,model_id,name,enabled,status,endpoint_type)
      select id,api_key_id,model_id,name,enabled,status,endpoint_type from public.upstream_models
      on conflict(id) do update set api_key_id=excluded.api_key_id,model_id=excluded.model_id,name=excluded.name,
        enabled=excluded.enabled,status=excluded.status,endpoint_type=excluded.endpoint_type`;
    await tx`insert into tts.system_settings select key,value from public.system_settings where key not like 'browser%'
      on conflict(key) do update set value=excluded.value`;
    for (const table of [
      "sites",
      "accounts",
      "api_keys",
      "models",
      "upstream_models",
    ]) {
      await tx`select setval(pg_get_serial_sequence(${`tts.${table}`}, 'id'),coalesce(max(id),1),max(id) is not null) from ${tx.identifier("tts", table)}`;
    }
    await tx`insert into tts.legacy_import(snapshot) values (${snapshot})`;
    console.log({
      sites: sites.count,
      accounts: accounts.count,
      keys: keys.count,
      upstreamModels: models.count,
    });
  });
} finally {
  await db.end();
}
