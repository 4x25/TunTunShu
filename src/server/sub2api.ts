import { z } from "zod";
import { defaultKeyName } from "../shared/newapi.ts";
import { subSettings, subSettingsPath } from "../shared/upstream.ts";
import { parseJson, upstream, UpstreamError, type AccountAuth } from "./newapi.ts";

export const quotaPerUnit = 1_000_000;
const hour = 3_600_000;
const refreshPath = "/api/v1/auth/refresh";
const envelope = z.object({
  // Handlers use numeric codes + reason; JWT middleware sends the reason as code.
  code: z.union([z.number(), z.string()]),
  data: z.unknown().optional(),
  reason: z.string().nullish(),
});
const positiveId = z.number().int().positive();
const money = z.number().transform(value => Math.round(value * quotaPerUnit)).pipe(z.int());

export function loginFailed() {
  return new UpstreamError(401, "manual_required", "登录失败，需人工处理");
}

async function request(
  origin: string, path: string, accessToken?: string, method = "GET", payload?: unknown,
) {
  const headers = new Headers({ Accept: "application/json" });
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  if (payload !== undefined) headers.set("Content-Type", "application/json");
  if (method === "POST" && path === "/api/v1/keys") headers.set("Idempotency-Key", crypto.randomUUID());
  const { response, body } = await upstream(origin, path, {
    method, headers, body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const result = envelope.safeParse(parseJson(body)).data;
  const reason = result?.reason || (typeof result?.code === "string" ? result.code : "");
  if (response.status === 429 || response.status >= 500)
    throw new UpstreamError(response.status, "unavailable", `上游暂不可用（HTTP ${response.status}）`);
  if (response.ok && result?.code === 0) return result.data;
  if (path !== refreshPath && response.status === 401 && reason === "TOKEN_EXPIRED")
    throw new UpstreamError(401, "jwt_expired", "上游登录已过期");
  // Never echo a response body: an upstream error can contain the submitted token.
  if (response.status === 401 || (path === refreshPath && [400, 403].includes(response.status)) ||
      /CAPTCHA|TURNSTILE|2FA|TOTP|SESSION_BINDING|REFRESH_TOKEN|TOKEN_REVOKED/i.test(reason))
    throw loginFailed();
  throw new UpstreamError(response.status, "sub2api_error", `Sub2API 请求失败（HTTP ${response.status}）`);
}

export async function siteStatus(origin: string) {
  const [health, value] = await Promise.all([
    upstream(origin, "/health"), request(origin, subSettingsPath),
  ]);
  const settings = subSettings(value);
  if (!health.response.ok || !z.object({ status: z.literal("ok") }).safeParse(parseJson(health.body)).success || !settings)
    throw new Error("上游健康检查或站点信息异常");
  return { ...settings, quota_per_unit: quotaPerUnit, checkin_enabled: false };
}

export function renewalDue(expires: Date | null, refreshed: Date | null, now = Date.now()) {
  if (!expires || !refreshed) return true;
  const lifetime = expires.getTime() - refreshed.getTime();
  return now - refreshed.getTime() >= 22 * hour ||
    expires.getTime() - now <= Math.min(2 * hour, lifetime / 2);
}

export async function rotate(origin: string, refreshToken: string) {
  const refreshed = new Date();
  const data = await request(origin, refreshPath, undefined, "POST", { refresh_token: refreshToken });
  if (z.union([
    z.object({ requires_2fa: z.literal(true) }),
    z.object({ requires_captcha: z.literal(true) }),
  ]).safeParse(data).success) throw loginFailed();
  const pair = z.object({
    access_token: z.string().trim().min(1), refresh_token: z.string().trim().min(1),
    expires_in: z.number().int().positive(),
  }).safeParse(data).data;
  if (!pair) throw new UpstreamError(502, "invalid_payload", "上游返回的登录凭据不完整");
  return {
    access_token: pair.access_token, refresh_token: pair.refresh_token,
    token_refreshed_at: refreshed,
    access_token_expires_at: new Date(refreshed.getTime() + pair.expires_in * 1000),
  };
}

export async function profile(origin: string, token: string, expectedUser?: string) {
  const user = z.object({
    id: positiveId.transform(String), username: z.string().trim().nullish(),
    email: z.string().trim().nullish(), balance: money,
  }).parse(await request(origin, "/api/v1/auth/me", token));
  if (expectedUser && user.id !== expectedUser) throw loginFailed();
  return { id: user.id, username: user.username || user.email || user.id, quota: user.balance };
}

export async function usage(auth: AccountAuth) {
  const result = await request(auth.origin, "/api/v1/usage/dashboard/stats", auth.access_token);
  return z.object({ total_actual_cost: money }).parse(result).total_actual_cost;
}

const statuses = { active: 1, inactive: 2, disabled: 2, expired: 3, quota_exhausted: 4 } as const;
const key = z.object({
  id: positiveId, name: z.string(), user_id: positiveId.optional(),
  key: z.string().trim().min(1).refine(value => !/[*…•]/.test(value)),
  group_id: positiveId.nullable(),
  status: z.enum(["active", "inactive", "disabled", "expired", "quota_exhausted"])
    .transform(value => statuses[value]),
});
const keyPage = z.object({
  items: z.array(key), total: z.int().nonnegative(), page: positiveId,
  pages: z.int().nonnegative(), page_size: positiveId,
});

function checkedKey(auth: AccountAuth, item: z.infer<typeof key>, expectedId?: string) {
  if ((item.user_id != null && String(item.user_id) !== auth.user_id) ||
      (expectedId && String(item.id) !== expectedId))
    throw new UpstreamError(409, "token_mismatch", "上游 Key 归属或编号不匹配，请重新检测账号");
  return { ...item, group: String(item.group_id ?? "") };
}

export async function listTokens(auth: AccountAuth) {
  const entries = new Map<number, ReturnType<typeof checkedKey>>();
  const secrets = new Set<string>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const result = keyPage.safeParse(await request(
      auth.origin, `/api/v1/keys?page=${page}&page_size=100`, auth.access_token,
    )).data;
    if (!result || result.page !== page || (total !== undefined && total !== result.total))
      throw new Error("上游 Key 列表不完整或已变更");
    total ??= result.total;
    for (const item of result.items) {
      if (entries.has(item.id) || secrets.has(item.key)) throw new Error("上游 Key 列表有重复条目");
      entries.set(item.id, checkedKey(auth, item));
      secrets.add(item.key);
    }
    if (page === Math.max(1, result.pages) && entries.size === total) return [...entries.values()];
    if (!result.items.length || entries.size >= total || page >= result.pages)
      throw new Error("上游 Key 列表不完整");
  }
}

export async function keyGroups(auth: AccountAuth) {
  const data = await request(auth.origin, "/api/v1/groups/available", auth.access_token);
  return z.array(z.object({ id: positiveId, name: z.string().trim().min(1), status: z.string().optional() }))
    .parse(data).filter(group => !group.status || group.status === "active")
    .map(({ id, name }) => ({ id: String(id), name }));
}

async function keySettings(auth: AccountAuth, form: { group: string; name?: string }) {
  const group = (await keyGroups(auth)).find(item => item.id === form.group);
  if (!group) throw new UpstreamError(400, "invalid_group", "请选择账号可用的分组");
  return { name: form.name?.trim() || defaultKeyName(group.name), group_id: Number(group.id) };
}

export async function keyDetail(auth: AccountAuth, id: string) {
  const value = await request(auth.origin, `/api/v1/keys/${id}`, auth.access_token);
  return checkedKey(auth, key.parse(value), id);
}

export async function createKey(auth: AccountAuth, form: { group: string; name?: string }) {
  const settings = await keySettings(auth, form);
  const data = await request(auth.origin, "/api/v1/keys", auth.access_token, "POST", settings);
  const item = key.safeParse(data).data;
  return item ? checkedKey(auth, item) : null;
}

export async function createDefaultKeys(auth: AccountAuth) {
  const groups = await keyGroups(auth);
  let failure: UpstreamError | undefined;
  for (const { id, name } of groups) {
    try {
      await request(auth.origin, "/api/v1/keys", auth.access_token, "POST", {
        name: defaultKeyName(name), group_id: Number(id),
      });
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      failure = error;
      // Only a rejected group's input is local to that group. Never replay a write.
      if (error.status !== 400) break;
    }
  }
  return failure;
}

export async function updateKey(auth: AccountAuth, id: string, form: { enabled: boolean } | { group: string; name?: string }) {
  const patch = "enabled" in form
    ? { status: form.enabled ? "active" : "inactive" } : await keySettings(auth, form);
  const data = await request(auth.origin, `/api/v1/keys/${id}`, auth.access_token, "PUT", patch);
  const item = checkedKey(auth, key.parse(data), id);
  if ("enabled" in form && item.status !== (form.enabled ? 1 : 2))
    throw new UpstreamError(409, "unexpected_token_status", "上游返回了不同的 Key 状态，请重新同步");
  return item;
}

export async function deleteKey(auth: AccountAuth, id: string) {
  await request(auth.origin, `/api/v1/keys/${id}`, auth.access_token, "DELETE");
}
