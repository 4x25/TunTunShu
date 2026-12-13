import { Hono } from "hono";
import type { TransactionSql } from "postgres";
import { stream } from "hono/streaming";
import { z } from "zod";
import { database } from "./db/client.ts";
import {
  createKey,
  deleteKey,
  keyDetail,
  keyGroups,
  keySettings,
  updateKey,
  newApi,
  listTokens,
  originInput,
  parseJson,
  revealKeys,
  setUpstreamKeyEnabled,
  upstream,
  UpstreamError,
  type AccountAuth,
  type AccountCredential,
} from "./newapi.ts";
import { checkinSnapshot, directCheckin, today } from "./checkin.ts";
import { fetchPerf, rowPerf } from "./perf.ts";
import { endpointTypes, fingerprintStreamType, type FingerprintEvent } from "../shared/model-diagnostics.ts";
import { isScopedAccessToken, selectableGroup } from "../shared/newapi.ts";
import { loadModelTarget } from "./model-target.ts";
import { testUpstreamModel } from "./model-test.ts";
import { fingerprintUpstreamModel } from "./model-fingerprint.ts";
import { findTask, startTask, withSite, type TaskStatus } from "./tasks.ts";

const names = ["sites", "accounts", "api-keys", "upstream-models"] as const;
const tables = ["sites", "accounts", "api_keys", "upstream_models"] as const;
const id = z
  .union([z.string(), z.number()])
  .transform(String)
  .pipe(
    z
      .string()
      .refine((value) => /^[1-9]\d{0,18}$/.test(value), { abort: true })
      .refine((value) => BigInt(value) <= 9223372036854775807n),
  );
const text = z.string().trim().min(1).max(500);
const enabled = z.boolean().optional();
const siteForm = z.object({
  origin: originInput,
  name: text.nullish(),
  remark: z.string().trim().max(2000).nullish(),
  enabled,
});
const accountForm = z.object({
  siteId: id,
  userId: id.optional(),
  accessToken: text,
  name: text.nullish(),
  enabled,
});
const modelForm = z.object({ name: text });
const defaultEndpointType = (modelId: string) => {
  const normalized = modelId.toLowerCase();
  if (normalized.includes("gpt")) return "openai_responses";
  if (
    ["claude", "anthropic", "opus", "fable", "sonnet", "haiku"].some(
      (name) => normalized.includes(name),
    )
  )
    return "claude_messages";
  if (normalized.includes("gemini")) return "gemini_generate";
  return "openai_chat";
};
const modelPatch = z.object({
  modelId: id.nullable().optional(),
  enabled,
  endpointType: z.enum(endpointTypes).optional(),
});
const pageQuery = z.object({
  pageIndex: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(50),
  siteId: id.optional(),
  accountId: id.optional(),
  apiKeyId: id.optional(),
  siteQ: text.optional(),
  accountQ: text.optional(),
  apiKeyQ: text.optional(),
  modelQ: text.optional(),
});
const profile = z.object({
  id,
  username: text,
  quota: z.number().int(),
  used_quota: z.number().int(),
});
const keyForm = z.strictObject({
  group: z.string().refine(selectableGroup),
  name: z.string().trim().optional(),
});
const keyPatch = z.union([z.strictObject({ enabled: z.boolean() }), keyForm]);

class Missing extends Error {}
class Conflict extends Error {}
class Invalid extends Error {}
async function json(request: Request): Promise<unknown> {
  return request.json().catch(() => null);
}

async function accountAuth(accountId: string) {
  const [row] = await database()<
    (AccountAuth & { site_id: string; checkin_enabled: boolean | null })[]
  >`select s.origin,a.user_id,a.access_token,a.site_id,s.status_data->'checkin_enabled' as checkin_enabled from tts.accounts a join tts.sites s on s.id=a.site_id where a.id=${accountId}`;
  if (!row) throw new Missing("账号不存在");
  return row;
}

async function findUpstreamToken(auth: AccountAuth, secret: string) {
  const tokens = await listTokens(auth);
  let couldNotVerify = false;
  for (const token of tokens) {
    if (token.key === secret) return token.id;
    if (token.key && !token.key.includes("*")) continue;
    if (token.key) {
      const [prefix, suffix = ""] = token.key.split(/\*+/);
      if (!secret.startsWith(prefix) || !secret.endsWith(suffix)) continue;
    }
    try {
      if ((await revealKeys(auth, [token.id])).get(token.id) === secret)
        return token.id;
    } catch (error) {
      if (
        !(error instanceof UpstreamError) ||
        ![404, 405].includes(error.status)
      )
        throw error;
      couldNotVerify = true;
    }
  }
  if (couldNotVerify) throw new Conflict("无法确认上游 Key 编号，请先检测账号");
  throw new Missing("上游 Key 已不存在");
}

async function syncKeys(accountId: string, auth: AccountAuth) {
  const db = database();
  const local = await db<
    { id: string; upstream_token_id: string | null; key: string }[]
  >`select id,upstream_token_id,key from tts.api_keys where account_id=${accountId}`;
  const known = new Map(local.map((row) => [row.upstream_token_id, row.key]));
  const existingIds = new Set(local.map((row) => row.id));
  const tokens = await listTokens(auth);
  const values = tokens.map((token) => ({
    ...token,
    key:
      token.key && !token.key.includes("*")
        ? token.key
        : known.get(String(token.id)),
  }));
  const revealed = await revealKeys(
    auth,
    values.filter((token) => !token.key).map((token) => token.id),
  );
  const { newKeys, removedKeys } = await db.begin(async (tx) => {
    const [current] = await tx<
      { access_token: string; user_id: string; origin: string }[]
    >`select a.access_token,a.user_id,s.origin from tts.accounts a join tts.sites s on s.id=a.site_id where a.id=${accountId} for update of a`;
    if (
      !current ||
      current.access_token !== auth.access_token ||
      current.user_id !== auth.user_id ||
      current.origin !== auth.origin
    )
      throw new Error("账号已变更，请重新同步");
    const retained: string[] = [];
    const added: string[] = [];
    for (const token of values) {
      const key = token.key ?? revealed.get(token.id);
      if (!key) throw new Error("上游 Key 列表不完整");
      const [row] = await tx<
        { id: string }[]
      >`insert into tts.api_keys(account_id,upstream_token_id,name,key,upstream_status)
        values (${accountId},${token.id},${token.name},${key},${token.status}) on conflict(account_id,key) do update
        set upstream_token_id=excluded.upstream_token_id,name=excluded.name,upstream_status=excluded.upstream_status returning id`;
      retained.push(row.id);
      if (!existingIds.has(row.id) && token.status === 1) added.push(row.id);
    }
    const removed =
      await tx`delete from tts.api_keys where account_id=${accountId} and not(id=any(${retained}::bigint[]))`;
    return { newKeys: added, removedKeys: removed.count };
  });
  return { count: values.length, newKeys, removedKeys };
}

async function modelSync(keyId: string) {
  const db = database();
  const [key] = await db<
    {
      key: string;
      origin: string;
      upstream_status: number | null;
      site_id: string;
      account_id: string;
    }[]
  >`select k.key,s.origin,k.upstream_status,a.site_id,k.account_id from tts.api_keys k join tts.accounts a on a.id=k.account_id join tts.sites s on s.id=a.site_id where k.id=${keyId}`;
  if (!key) throw new Missing("Key 不存在");
  if (key.upstream_status !== 1) throw new Error("只能拉取已启用 Key 的模型");
  const result = await (async () => {
    const { response, body } = await upstream(key.origin, "/v1/models", {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    const parsed = z
      .object({ data: z.array(z.object({ id: text })) })
      .safeParse(parseJson(body));
    if (!response.ok || !parsed.success) {
      const payload = parseJson(body);
      const detail =
        z.object({ message: z.string() }).safeParse(payload).data?.message ??
        z
          .object({ error: z.object({ message: z.string() }) })
          .safeParse(payload).data?.error.message ??
        z.object({ error: z.string() }).safeParse(payload).data?.error ??
        (body ? body.replace(/\s+/g, " ").trim().slice(0, 500) : "响应为空");
      throw new UpstreamError(
        response.status,
        "model_sync",
        `HTTP ${response.status}：${detail.replaceAll(key.key, "[已隐藏]").slice(0, 600)}`,
      );
    }
    return parsed;
  })().catch(async (error) => {
    await db.begin(async (tx) => {
      if (error instanceof UpstreamError && [401, 403].includes(error.status)) {
        await tx`update tts.api_keys set status='invalid' where id=${keyId} and key=${key.key}`;
      }
      await tx`insert into tts.system_task_logs(task_type,status,site_id,account_id,api_key_id,message)
        values ('api_key_model_sync','failed',${key.site_id},${key.account_id},${keyId},'上游模型列表同步失败')`;
    });
    throw error;
  });
  const modelNames = [...new Set(result.data.data.map((item) => item.id))];
  await db.begin(async (tx) => {
    const [current] = await tx<
      { key: string; upstream_status: number | null }[]
    >`select key,upstream_status from tts.api_keys where id=${keyId} for update`;
    if (current?.key !== key.key || current.upstream_status !== 1)
      throw new Error("Key 已变更，请重试");
    for (const name of modelNames)
      await tx`insert into tts.upstream_models(api_key_id,name,status,endpoint_type) values (${keyId},${name},'healthy',${defaultEndpointType(name)}) on conflict(api_key_id,name) do update set status='healthy'`;
    await tx`delete from tts.upstream_models where api_key_id=${keyId} and not(name=any(${modelNames}::text[]))`;
    await tx`update tts.api_keys set status='healthy' where id=${keyId}`;
    await tx`insert into tts.system_task_logs(task_type,status,site_id,account_id,api_key_id,message)
      values ('api_key_model_sync','success',${key.site_id},${key.account_id},${keyId},${`models=${modelNames.length}`})`;
  });
  return { count: modelNames.length, models: modelNames.toSorted() };
}

function detectionError(error: unknown, secret?: string) {
  const message = error instanceof Error ? error.message : String(error);
  return (secret ? message.replaceAll(secret, "[已隐藏]") : message).slice(
    0,
    600,
  );
}

async function detectSite(siteId: string) {
  const db = database();
  const [site] = await db<
    { origin: string }[]
  >`select origin from tts.sites where id=${siteId}`;
  if (!site) throw new Missing("站点不存在");
  const [auth] = await db<
    AccountAuth[]
  >`select ${site.origin}::text as origin,user_id,access_token from tts.accounts where site_id=${siteId} order by enabled desc,id limit 1`;
  const [probe, perf] = await Promise.all([
    newApi(site.origin, "/api/status")
      .then((data) => ({ data }) as const)
      .catch((error: unknown) => ({ error }) as const),
    fetchPerf(site.origin, auth),
  ]);
  const data = "data" in probe ? probe.data : null;
  const fields = z
    .object({
      version: z.string().optional(),
      system_name: z.string().optional(),
      quota_per_unit: z.number().positive().optional(),
      checkin_enabled: z.boolean().optional(),
      start_time: z.number().optional(),
      email_verification: z.boolean().optional(),
    })
    .safeParse(data).data;
  const healthy =
    fields &&
    Object.keys(fields).filter((key) => key !== "checkin_enabled").length >= 2;
  const status = healthy ? "healthy" : "down";
  const error = healthy
    ? undefined
    : "error" in probe
      ? detectionError(probe.error)
      : "上游状态接口未返回足够的有效信息";
  await db.begin(async (tx) => {
    await tx`update tts.sites set status=${status},status_data=${healthy ? db.json(fields) : null},perf_metrics=${db.json(perf)},last_checked_at=now() where id=${siteId} and origin=${site.origin}`;
    await tx`insert into tts.system_task_logs(task_type,status,site_id,message) values ('site_health_check',${healthy ? "success" : "failed"},${siteId},${error ?? `perf=${perf.state}`})`;
  });
  return { ok: !!healthy, status, error };
}

export const resources = new Hono();
resources.onError((error, c) => {
  if (error instanceof Missing) return c.json({ error: error.message }, 404);
  if (error instanceof Conflict) return c.json({ error: error.message }, 409);
  if (error instanceof Invalid) return c.json({ error: error.message }, 400);
  if (error instanceof z.ZodError)
    return c.json({ error: "参数或响应格式不正确" }, 400);
  if (error instanceof UpstreamError && error.status === 400 && ["invalid_name", "invalid_group"].includes(error.code))
    return c.json({ error: error.message }, 400);
  if (error instanceof UpstreamError)
    return c.json({ error: error.message, code: error.code }, 502);
  if ("code" in error && error.code === "23505")
    return c.json({ error: "记录已存在" }, 409);
  return c.json({ error: "操作失败，请重试" }, 500);
});

for (const [index, route] of names.entries()) {
  resources.get(`/${route}`, async (c) => {
    const q = pageQuery.parse(c.req.query());
    const db = database();
    const aliases = ["s", "a", "k", "u"];
    const columns = [
      db`s.id,s.name,s.origin,s.enabled,s.status,s.remark`,
      db`a.id,a.site_id,a.user_id,a.name,a.enabled,a.status,a.auth_error,a.quota,a.used_quota,a.checkin_status,a.checkin_date,a.checkin_quota,
        coalesce(a.checkin_status='checked' and a.checkin_date=${today()},false) as checked_today,
        (select message from tts.system_task_logs where account_id=a.id and task_type='account_checkin' order by id desc limit 1) as checkin_message,
        s.name as site_name,s.origin as site_origin,s.status_data->'checkin_enabled' as site_checkin_enabled,s.status_data->'quota_per_unit' as quota_per_unit`,
      db`k.id,k.account_id,a.name as account_name,a.site_id,s.name as site_name,k.name,k.status,k.upstream_status,coalesce(k.upstream_status=1,false) as enabled,case when length(k.key)>12 then left(k.key,4)||'…'||right(k.key,4) else '••••' end as masked_key`,
      db`u.*,k.name as api_key_name,k.account_id,a.name as account_name,a.site_id,s.name as site_name,m.name as mapped_name,s.id as perf_site_id`,
    ];
    const joins = [
      db``,
      db`left join tts.accounts a on a.site_id=s.id`,
      db`left join tts.api_keys k on k.account_id=a.id`,
      db`left join tts.upstream_models u on u.api_key_id=k.id left join tts.models m on m.id=u.model_id`,
    ];
    const pattern = (value: string) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;
    const depth = Math.max(
      index,
      q.modelQ ? 3 : q.apiKeyQ ? 2 : q.accountQ ? 1 : 0,
    );
    const from = db`from tts.sites s ${db` `.join(joins.slice(1, depth + 1))} where ${db(aliases[index])}.id is not null
      ${q.siteId && index >= 1 ? db`and s.id=${q.siteId}` : db``}
      ${q.accountId && index >= 2 ? db`and a.id=${q.accountId}` : db``}
      ${q.apiKeyId && index >= 3 ? db`and k.id=${q.apiKeyId}` : db``}
      ${q.siteQ ? db`and (s.name ilike ${pattern(q.siteQ)} or s.origin ilike ${pattern(q.siteQ)})` : db``}
      ${q.accountQ ? db`and (a.name ilike ${pattern(q.accountQ)} or a.user_id ilike ${pattern(q.accountQ)})` : db``}
      ${q.apiKeyQ ? db`and k.name ilike ${pattern(q.apiKeyQ)}` : db``}
      ${q.modelQ ? db`and (u.name ilike ${pattern(q.modelQ)} or m.name ilike ${pattern(q.modelQ)})` : db``}`;
    const [count] = await db<
      { count: number }[]
    >`select count(distinct ${db(aliases[index])}.id)::int as count ${from}`;
    const order =
      index === 3 ? db`enabled desc, lower(name), id desc` : db`id desc`;
    const items =
      await db`select * from (select distinct ${columns[index]} ${from}) rows order by ${order} limit ${q.pageSize} offset ${(q.pageIndex - 1) * q.pageSize}`;
    const caches =
      index === 3 && items.length
        ? await db<
            { id: string; perf_metrics: unknown }[]
          >`select id,perf_metrics from tts.sites where id=any(${[...new Set(items.map((item) => item.perf_site_id))]}::bigint[])`
        : [];
    const bySite = new Map(caches.map((row) => [row.id, row.perf_metrics]));
    const output =
      index === 3
        ? items.map(({ perf_site_id, ...item }) => ({
            ...item,
            perf: rowPerf(bySite.get(perf_site_id), String(item.name)),
          }))
        : items;
    return c.json({
      items: output,
      pageIndex: q.pageIndex,
      pageSize: q.pageSize,
      totalCount: count.count,
    });
  });
}

resources.post("/sites/probe-name", async (c) => {
  const { origin } = siteForm
    .pick({ origin: true })
    .parse(await json(c.req.raw));
  const data = await newApi(origin, "/api/status");
  return c.json({
    name:
      z.object({ system_name: text }).safeParse(data).data?.system_name ?? null,
  });
});
resources.post("/sites", async (c) => {
  const form = siteForm.parse(await json(c.req.raw));
  const original = form.name
    ? null
    : await newApi(form.origin, "/api/status").catch(() => null);
  const name =
    form.name ??
    z.object({ system_name: text }).safeParse(original).data?.system_name ??
    new URL(form.origin).host;
  const [row] =
    await database()`insert into tts.sites(origin,name,remark) values(${form.origin},${name},${form.remark ?? null}) on conflict(origin) do update set name=coalesce(${form.name ?? null},tts.sites.name),remark=coalesce(${form.remark ?? null},tts.sites.remark) returning id`;
  void withSite(row.id, () => detectSite(row.id)).catch(() => undefined);
  return c.json({ success: true, id: row.id });
});
resources.post("/sites/:id/health-check", async (c) => {
  const siteId = id.parse(c.req.param("id"));
  return c.json(await withSite(siteId, () => detectSite(siteId)));
});
resources.patch("/sites/:id", async (c) => {
  const siteId = id.parse(c.req.param("id"));
  const form = siteForm.partial().parse(await json(c.req.raw));
  const changes = {
    origin: form.origin,
    name: form.name ?? undefined,
    enabled: form.enabled,
    remark: form.remark,
  };
  const row = await withSite(siteId, async () => {
    const db = database();
    return db.begin(async (tx) => {
      const [locked] =
        await tx`select id from tts.sites where id=${siteId} for update`;
      if (!locked) throw new Missing("站点不存在");
      const fields = Object.fromEntries(
        Object.entries(changes).filter(([, value]) => value !== undefined),
      ) as Record<string, string | boolean | null>;
      if (Object.keys(fields).length)
        await tx`update tts.sites set ${tx(fields)} where id=${siteId}`;
      return { id: siteId };
    });
  });
  if (form.origin)
    void withSite(siteId, () => detectSite(siteId)).catch(() => undefined);
  return c.json(row);
});

resources.post("/accounts", async (c) => {
  const form = accountForm.parse(await json(c.req.raw));
  const db = database();
  const [site] = await db<
    { origin: string }[]
  >`select origin from tts.sites where id=${form.siteId}`;
  if (!site) throw new Missing("站点不存在");
  let userId = form.userId;
  let inferredName: string | null = null;
  if (!userId) {
    if (!isScopedAccessToken(form.accessToken))
      throw new Invalid("旧版访问令牌需要填写用户 ID");
    const identity = await accountIdentity({
      origin: site.origin,
      access_token: form.accessToken,
    });
    userId = identity.id;
    inferredName = identity.username;
  }
  const auth = {
    origin: site.origin,
    user_id: userId,
    access_token: form.accessToken,
  };
  const name =
    form.name ??
    inferredName ??
    (await probeAccount(auth).catch(() => null)) ??
    userId;
  const row = await withSite(form.siteId, () =>
    db.begin(async (tx) => {
      const [locked] = await tx<
        { origin: string }[]
      >`select origin from tts.sites where id=${form.siteId} for update`;
      if (locked?.origin !== auth.origin)
        throw new Conflict("站点已变更，请重新选择后提交");
      const [row] =
        await tx`insert into tts.accounts(site_id,user_id,access_token,name) values (${form.siteId},${userId},${form.accessToken},${name}) on conflict(site_id,user_id) do update set name=coalesce(${form.name ?? null},tts.accounts.name),access_token=excluded.access_token returning id`;
      return row;
    }),
  );
  void withSite(form.siteId, () => accountSync(row.id, true)).catch(
    () => undefined,
  );
  return c.json({ success: true, id: row.id });
});
resources.patch("/accounts/:id", async (c) => {
  const accountId = id.parse(c.req.param("id"));
  const form = accountForm
    .omit({ siteId: true })
    .partial()
    .parse(await json(c.req.raw));
  const auth = await accountAuth(accountId);
  const row = await withSite(auth.site_id, async () => {
    const current = await accountAuth(accountId);
    let userId = form.userId;
    if (!userId && form.accessToken) {
      if (!isScopedAccessToken(form.accessToken))
        throw new Invalid("旧版访问令牌需要填写用户 ID");
      userId = (
        await accountIdentity({
          origin: current.origin,
          access_token: form.accessToken,
        })
      ).id;
    }
    if (userId && userId !== current.user_id) {
      const [key] =
        await database()`select id from tts.api_keys where account_id=${accountId} limit 1`;
      if (key)
        throw new Conflict(
          "该账号已有上游 Key，请新增账号以保留正确的用户归属",
        );
      if (!form.accessToken)
        throw new Conflict("修改用户 ID 时请同时提供对应的访问令牌");
      await probeAccount({
        ...current,
        user_id: userId,
        access_token: form.accessToken,
      });
    }
    const row = await patch("accounts", accountId, {
      name: form.name ?? undefined,
      user_id: userId,
      access_token: form.accessToken,
      enabled: form.enabled,
    });
    if (
      (userId && userId !== current.user_id) ||
      (form.accessToken && form.accessToken !== current.access_token)
    ) {
      void withSite(auth.site_id, () => accountSync(accountId, true)).catch(
        () => undefined,
      );
    }
    return row;
  });
  return c.json(row);
});
resources.get("/accounts/:id/credentials", async (c) =>
  c.json(await accountAuth(id.parse(c.req.param("id")))),
);

async function accountIdentity(auth: AccountCredential) {
  const data = z
    .object({ id, username: text })
    .parse(await newApi(auth.origin, "/api/user/self", auth));
  if (auth.user_id && data.id !== auth.user_id)
    throw new UpstreamError(401, "token_invalid", "令牌所属用户不匹配");
  return data;
}

async function probeAccount(auth: AccountCredential) {
  return (await accountIdentity(auth)).username;
}
resources.post("/accounts/probe-name", async (c) => {
  const form = accountForm
    .pick({ siteId: true, userId: true, accessToken: true })
    .parse(await json(c.req.raw));
  const [site] = await database()<
    { origin: string }[]
  >`select origin from tts.sites where id=${form.siteId}`;
  if (!site) throw new Missing("站点不存在");
  if (!form.userId && !isScopedAccessToken(form.accessToken))
    throw new Invalid("旧版访问令牌需要填写用户 ID");
  return c.json({
    name: await probeAccount({
      origin: site.origin,
      user_id: form.userId,
      access_token: form.accessToken,
    }),
  });
});
resources.post("/accounts/:id/probe-name", async (c) => {
  const auth = await accountAuth(id.parse(c.req.param("id")));
  const form = accountForm
    .pick({ userId: true, accessToken: true })
    .partial()
    .parse(await json(c.req.raw));
  if (
    form.accessToken &&
    !form.userId &&
    !isScopedAccessToken(form.accessToken)
  )
    throw new Invalid("旧版访问令牌需要填写用户 ID");
  return c.json({
    name: await probeAccount({
      ...auth,
      user_id: form.accessToken ? form.userId : auth.user_id,
      access_token: form.accessToken ?? auth.access_token,
    }),
  });
});

async function accountSync(accountId: string, allModels = false) {
  const auth = await accountAuth(accountId);
  const db = database();
  const verified = newApi(auth.origin, "/api/user/self", auth).then((value) => {
    const data = profile.parse(value);
    if (data.id !== auth.user_id)
      throw new UpstreamError(401, "token_invalid", "令牌所属用户不匹配");
    return data;
  });
  const result = await Promise.allSettled([
    (async () => {
      try {
        const data = await verified;
        await db`update tts.accounts set status='healthy',auth_error=null,quota=${data.quota},used_quota=${data.used_quota},profile=${db.json({ username: data.username })},last_synced_at=now() where id=${accountId} and access_token=${auth.access_token} and user_id=${auth.user_id}`;
        const snapshot = await checkinSnapshot(auth);
        if (snapshot)
          await db.begin(async (tx) => {
            const updated = await tx`update tts.accounts set
            checkin_status=case when ${snapshot.state}::text='unchecked' and checkin_status in ('manual_required','failed') then checkin_status else ${snapshot.state} end,
            checkin_date=${snapshot.record?.checkin_date ?? (snapshot.state === "checked" ? today() : null)},checkin_quota=${snapshot.record?.quota_awarded ?? null}
            where id=${accountId} and access_token=${auth.access_token} and user_id=${auth.user_id}`;
            if (updated.count && snapshot.state === "disabled")
              await tx`update tts.sites set status_data=coalesce(status_data,'{}'::jsonb)||'{"checkin_enabled":false}'::jsonb where id=${auth.site_id} and origin=${auth.origin}`;
          });
      } catch (error) {
        const code =
          error instanceof UpstreamError ? error.code : "invalid_payload";
        await db`update tts.accounts set status=case when ${code}::text='network' then status else 'invalid' end,auth_error=${code} where id=${accountId} and access_token=${auth.access_token} and user_id=${auth.user_id}`;
        throw error;
      }
    })(),
    verified.then(() => syncKeys(accountId, auth)),
  ]);
  const keySync = result[1].status === "fulfilled" ? result[1].value : null;
  // Removed keys can cascade to their models.
  let modelsMayHaveChanged = !!keySync?.removedKeys;
  if (keySync) {
    const keys = allModels
      ? (
          await db<
            { id: string }[]
          >`select id from tts.api_keys where account_id=${accountId} and upstream_status=1`
        ).map((row) => row.id)
      : keySync.newKeys;
    for (const key of keys) {
      const count = (await modelSync(key).catch(() => null))?.count ?? null;
      if (count !== null && (allModels || count > 0))
        modelsMayHaveChanged = true;
    }
  }
  const ok = result.every((part) => part.status === "fulfilled");
  const failures = new Map<string, string[]>();
  for (const [phase, part] of [
    ["账号资料", result[0]],
    ["Key 同步", result[1]],
  ] as const) {
    if (part.status !== "rejected") continue;
    const detail = detectionError(part.reason, auth.access_token);
    const phases = failures.get(detail) ?? [];
    phases.push(phase);
    failures.set(detail, phases);
  }
  const error = [...failures]
    .map(([detail, phases]) => `${phases.join(" / ")}：${detail}`)
    .join("\n") || undefined;
  await db`insert into tts.system_task_logs(task_type,status,site_id,account_id,message)
    values ('account_quota_sync',${ok ? "success" : "failed"},${auth.site_id},${accountId},${`profile=${result[0].status} keys=${result[1].status}${error ? `; ${error}` : ""}`})`;
  return {
    ok,
    error,
    profileOk: result[0].status === "fulfilled",
    keys: keySync?.count ?? null,
    modelsMayHaveChanged,
  };
}
resources.post("/accounts/:id/sync", async (c) => {
  const accountId = id.parse(c.req.param("id"));
  const auth = await accountAuth(accountId);
  return c.json(await withSite(auth.site_id, () => accountSync(accountId)));
});
async function keySite(keyId: string) {
  const [row] = await database()<
    { site_id: string }[]
  >`select a.site_id from tts.api_keys k join tts.accounts a on a.id=k.account_id where k.id=${keyId}`;
  if (!row) throw new Missing("Key 不存在");
  return row.site_id;
}
resources.post("/api-keys/:id/sync-models", async (c) => {
  const keyId = id.parse(c.req.param("id"));
  const { count, models } = await withSite(await keySite(keyId), () =>
    modelSync(keyId),
  );
  return c.json({ ok: true, count, models });
});
resources.get("/api-keys/:id/secret", async (c) => {
  const [row] =
    await database()`select key from tts.api_keys where id=${id.parse(c.req.param("id"))}`;
  if (!row) throw new Missing("Key 不存在");
  return c.json(row);
});
resources.get("/accounts/:id/groups", async (c) => {
  const auth = await accountAuth(id.parse(c.req.param("id")));
  return c.json({ groups: await keyGroups(auth) });
});

async function refreshKeyModels(keyId: string, status: number) {
  if (status !== 1) return "Key 已保存，请在启用后拉取模型";
  try {
    await modelSync(keyId);
  } catch {
    return "Key 已保存，模型同步失败，请重新拉取模型";
  }
}

resources.post("/api-keys", async (c) => {
  const form = keyForm.extend({ accountId: id }).parse(await json(c.req.raw));
  const { accountId } = form;
  const { site_id } = await accountAuth(accountId);
  const result = await withSite(site_id, async () => {
    const auth = await accountAuth(accountId);
    await probeAccount(auth);
    const settings = await keySettings(auth, form);
    const item = await createKey(auth, settings);
    const warning = "上游已创建 Key，本地同步失败，请检测账号，勿重复创建";
    if (!item) return { warning };
    // Only import the new token. Account-wide reconciliation belongs to syncKeys.
    const [row] = await database()<{ id: string }[]>`
      insert into tts.api_keys(account_id,upstream_token_id,name,key,upstream_status)
      select a.id,${item.id},${item.name},${item.key},${item.status}
      from tts.accounts a join tts.sites s on s.id=a.site_id
      where a.id=${accountId} and a.user_id=${auth.user_id} and a.access_token=${auth.access_token} and s.origin=${auth.origin}
      returning id`.catch(() => []);
    if (!row) return { warning };
    return { id: row.id, warning: await refreshKeyModels(row.id, item.status) };
  });
  return c.json(result, 201);
});

async function withKey<T>(
  keyId: string,
  work: (auth: AccountAuth, tokenId: string, tx: TransactionSql) => Promise<T>,
) {
  return withSite(await keySite(keyId), () =>
    database().begin(async (tx) => {
      const [current] = await tx<
        (AccountAuth & { upstream_token_id: string | null; key: string })[]
      >`select s.origin,a.user_id,a.access_token,k.upstream_token_id,k.key from tts.api_keys k join tts.accounts a on a.id=k.account_id join tts.sites s on s.id=a.site_id where k.id=${keyId} for update of a,k`;
      if (!current) throw new Missing("上游 Key 已不存在");
      await probeAccount(current);
      const tokenId =
        current.upstream_token_id ??
        String(await findUpstreamToken(current, current.key));
      return work(current, tokenId, tx);
    }),
  );
}

resources.get("/api-keys/:id", async (c) => {
  const keyId = id.parse(c.req.param("id"));
  return c.json(await withKey(keyId, async (auth, tokenId) => {
    const { name, group } = await keyDetail(auth, tokenId);
    return { id: keyId, name, group };
  }));
});

resources.patch("/api-keys/:id", async (c) => {
  const keyId = id.parse(c.req.param("id"));
  const form = keyPatch.parse(await json(c.req.raw));
  let written = false;
  const result = await withKey(keyId, async (auth, tokenId, tx) => {
    if ("enabled" in form) {
      const status = await setUpstreamKeyEnabled(auth, tokenId, form.enabled);
      written = true;
      await tx`update tts.api_keys set upstream_token_id=${tokenId},upstream_status=${status} where id=${keyId}`;
      return { ok: true, enabled: form.enabled };
    }
    const settings = await keySettings(auth, form);
    const current = await keyDetail(auth, tokenId);
    await updateKey(auth, current, settings);
    written = true;
    const updated = await keyDetail(auth, tokenId);
    await tx`update tts.api_keys set name=${updated.name},upstream_token_id=${tokenId},upstream_status=${updated.status} where id=${keyId}`;
    return { id: keyId, refreshModels: updated.group !== current.group, status: updated.status };
  }).catch((error) => {
    if (!written) throw error;
    throw new Conflict("上游已更新 Key，本地同步失败，请检测账号");
  });
  if ("enabled" in result) return c.json(result);
  const warning = result.refreshModels
    ? await withSite(await keySite(keyId), () => refreshKeyModels(keyId, result.status))
    : undefined;
  return c.json({ id: keyId, warning });
});

resources.delete("/api-keys/:id", async (c) => {
  const keyId = id.parse(c.req.param("id"));
  let deleted = false;
  await withKey(keyId, async (auth, tokenId, tx) => {
    await deleteKey(auth, tokenId);
    deleted = true;
    await tx`delete from tts.api_keys where id=${keyId}`;
  }).catch((error) => {
    if (!deleted) throw error;
    throw new Conflict("上游已删除 Key，本地同步失败，请检测账号");
  });
  return c.json({ success: true });
});

resources.get("/models", async (c) =>
  c.json(
    await database()`select id,name,enabled from tts.models order by name`,
  ),
);
resources.post("/models", async (c) => {
  const { name } = modelForm.parse(await json(c.req.raw));
  const [row] =
    await database()`insert into tts.models(name) values (${name}) returning id`;
  return c.json(row, 201);
});
resources.post("/upstream-models/:id/test", async (c) => {
  const { kind } = z.object({ kind: z.enum(["chat", "vision", "tool"]) })
    .parse(await json(c.req.raw));
  const target = await loadModelTarget(id.parse(c.req.param("id")));
  if (!target) throw new Missing("上游模型不存在");
  return c.json(await testUpstreamModel(target, kind, c.req.raw.signal));
});
resources.post("/upstream-models/:id/fingerprint", async (c) => {
  const target = await loadModelTarget(id.parse(c.req.param("id")));
  if (!target) throw new Missing("上游模型不存在");
  c.header("Vary", "Accept", { append: true });
  if (c.req.header("Accept") === fingerprintStreamType) {
    c.header("Content-Type", `${fingerprintStreamType}; charset=utf-8`);
    c.header("Cache-Control", "no-store, no-transform");
    c.header("X-Accel-Buffering", "no");
    return stream(c, async (output) => {
      const disconnect = new AbortController();
      output.onAbort(() => disconnect.abort());
      const signal = AbortSignal.any([c.req.raw.signal, disconnect.signal]);
      const send = (event: FingerprintEvent) => output.writeln(JSON.stringify(event));
      try {
        const result = await fingerprintUpstreamModel(target, signal, (sample) => {
          void send({ type: "sample", sample });
        });
        if (!signal.aborted) await send({ type: "result", result });
      } catch {
        if (!signal.aborted) await send({ type: "error", message: "指纹验证失败，请重试" });
      }
    });
  }
  return c.json(await fingerprintUpstreamModel(target, c.req.raw.signal));
});
resources.patch("/upstream-models/:id", async (c) => {
  const form = modelPatch.parse(await json(c.req.raw));
  return c.json(
    await patch("upstream_models", id.parse(c.req.param("id")), {
      enabled: form.enabled,
      model_id: form.modelId,
      endpoint_type: form.endpointType,
    }),
  );
});
resources.post("/upstream-models/:id/create-mapping", async (c) => {
  const upstreamId = id.parse(c.req.param("id"));
  const { name } = modelForm.parse(await json(c.req.raw));
  const row = await database().begin(async (tx) => {
    const [model] =
      await tx`insert into tts.models(name) values (${name}) returning id`;
    const updated =
      await tx`update tts.upstream_models set model_id=${model.id} where id=${upstreamId}`;
    if (!updated.count) throw new Missing("上游模型不存在");
    return model;
  });
  return c.json(row, 201);
});

async function patch(
  table: (typeof tables)[number],
  itemId: string,
  values: Record<string, string | boolean | null | undefined>,
) {
  const db = database();
  const fields = Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as Record<string, string | boolean | null>;
  const [row] = Object.keys(fields).length
    ? await db`update ${db.identifier("tts", table)} set ${db(fields)} where id=${itemId} returning id`
    : await db`select id from ${db.identifier("tts", table)} where id=${itemId}`;
  if (!row) throw new Missing("记录不存在");
  return row;
}

for (const table of ["sites", "accounts"])
  resources.delete(`/${table}/:id`, async (c) => {
    const db = database();
    const result =
      await db`delete from ${db.identifier("tts", table)} where id=${id.parse(c.req.param("id"))}`;
    if (!result.count) throw new Missing("记录不存在");
    return c.json({ success: true });
  });

async function checkinAccount(accountId: string) {
  const auth = await accountAuth(accountId);
  const db = database();
  const result =
    auth.checkin_enabled === false
      ? { state: "disabled" as const }
      : await directCheckin(auth);
  const quota =
    result.state === "checked"
      ? await newApi(auth.origin, "/api/user/self", auth)
          .then((value) => profile.safeParse(value).data)
          .catch(() => undefined)
      : undefined;
  const record = result.state === "checked" ? result.record : undefined;
  const status =
    result.state === "checked"
      ? "success"
      : result.state === "failed"
        ? "failed"
        : "skipped";
  const messages = {
    checked: "已签到",
    disabled: "站点未开放签到",
    manual_required: "上游要求人机验证，请前往上游完成签到",
    failed: "上游签到失败",
  };
  const message =
    result.state === "failed" && result.message
      ? `上游签到失败：${result.message}`
      : messages[result.state];
  await db.begin(async (tx) => {
    const updated =
      await tx`update tts.accounts set checkin_status=${result.state},
      checkin_date=coalesce(${record?.checkin_date ?? null},checkin_date),
      checkin_quota=case when ${result.state}::text='checked' then ${record?.quota_awarded ?? null} else checkin_quota end,
      quota=coalesce(${quota?.id === auth.user_id ? quota.quota : null},quota),
      used_quota=coalesce(${quota?.id === auth.user_id ? quota.used_quota : null},used_quota)
      where id=${accountId} and user_id=${auth.user_id} and access_token=${auth.access_token}`;
    if (updated.count && result.state === "disabled")
      await tx`update tts.sites set status_data=coalesce(status_data,'{}'::jsonb)||'{"checkin_enabled":false}'::jsonb where id=${auth.site_id} and origin=${auth.origin}`;
    await tx`insert into tts.system_task_logs(task_type,status,site_id,account_id,message) values ('account_checkin',${status},${auth.site_id},${accountId},${message})`;
  });
  return {
    ok: status === "success",
    skipped: status === "skipped",
    checkinStatus: result.state,
    message,
  };
}

resources.post("/accounts/:id/checkin", async (c) => {
  const accountId = id.parse(c.req.param("id"));
  const auth = await accountAuth(accountId);
  return c.json(await withSite(auth.site_id, () => checkinAccount(accountId)));
});

const kinds = z.enum([
  "site-check",
  "account-sync",
  "account-checkin",
  "key-model-sync",
]);
resources.post("/tasks/:kind", async (c) => {
  const kind = kinds.parse(c.req.param("kind"));
  const db = database();
  type Item = { id: string; siteId: string };
  const items: Item[] =
    kind === "site-check"
      ? await db<Item[]>`select id,id as "siteId" from tts.sites where enabled`
      : kind === "key-model-sync"
        ? await db<
            Item[]
          >`select k.id,s.id as "siteId" from tts.api_keys k join tts.accounts a on a.id=k.account_id join tts.sites s on s.id=a.site_id where s.enabled and a.enabled and k.upstream_status=1`
        : await db<
            Item[]
          >`select a.id,s.id as "siteId" from tts.accounts a join tts.sites s on s.id=a.site_id where s.enabled and a.enabled`;
  const checkedSites = new Set<string>();
  const taskId = startTask(
    kind,
    items,
    async ({ id: itemId, siteId }): Promise<TaskStatus> => {
      switch (kind) {
        case "site-check":
          return (await detectSite(itemId)).ok ? "success" : "failed";
        case "account-sync":
          return (await accountSync(itemId)).ok ? "success" : "failed";
        case "key-model-sync":
          await modelSync(itemId);
          return "success";
        case "account-checkin": {
          if (!checkedSites.has(siteId)) {
            checkedSites.add(siteId);
            const [site] =
              await db`select status_data from tts.sites where id=${siteId}`;
            if (!site?.status_data) await detectSite(siteId);
          }
          const result = await checkinAccount(itemId);
          return result.ok ? "success" : result.skipped ? "skipped" : "failed";
        }
      }
    },
  );
  return c.json({ taskId }, 202);
});
resources.get("/tasks/:id", (c) => {
  const task = findTask(z.uuid().parse(c.req.param("id")));
  if (!task) throw new Missing("任务不存在或已过期");
  return c.json(task);
});
