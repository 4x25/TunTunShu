import { z } from "zod";
import { defaultKeyName, selectableGroup } from "../shared/newapi.ts";
import { parseSiteOrigin } from "../shared/upstream.ts";
import { applyRequestHeaders, redactUpstream, type SiteRequest } from "./request-headers.ts";

export const originInput = z.string().transform((value, context) => {
  const origin = parseSiteOrigin(value);
  if (origin) return origin;
  context.addIssue({ code: "custom", message: "请输入纯 HTTP(S) Origin" });
  return z.NEVER;
});

export type AccountCredential = SiteRequest & {
  user_id?: string;
  access_token: string;
};
export type AccountAuth = AccountCredential & { user_id: string };

const envelope = z.object({
  success: z.boolean(),
  data: z.unknown().optional(),
  message: z.string().optional(),
  code: z.string().optional(),
  message_key: z.string().optional(),
});

export const checkinDisabled =
  /签到功能未启用|签到未启用|签到功能已关闭|check-in (?:feature )?is not enabled/i;

export class UpstreamError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// An identity inferred from a fixed Authorization header belongs to that header's
// owner, who may be different from the owner of the token being enrolled.
export function requireTokenIdentity(site: Pick<SiteRequest, "request_headers">, token?: string) {
  const override = new Headers(site.request_headers).get("authorization");
  if (override === null || (token && /^Bearer\s+(.+)$/i.exec(override)?.[1] === token)) return;
  throw new UpstreamError(409, "identity_overridden", "无法核对令牌所属账号，请先关闭站点的请求头覆盖或移除 Authorization 再录入");
}

export async function upstream(
  site: SiteRequest,
  path: string,
  init: RequestInit = {},
) {
  const url = originInput.parse(site.origin) + path;
  const headers = new Headers(init.headers);
  headers.set(
    "User-Agent",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
  );
  try {
    const response = await fetch(url, {
      ...init,
      headers: applyRequestHeaders(headers, site.request_headers),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    return { response, body: await response.text() };
  } catch {
    throw new UpstreamError(0, "network", "上游连接失败或超时");
  }
}

export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

export async function newApi(
  site: SiteRequest & { access_token?: string; user_id?: string },
  path: string,
  method = "GET",
  payload?: unknown,
) {
  const headers = new Headers({ Accept: "application/json" });
  if (site.access_token) {
    headers.set("Authorization", `Bearer ${site.access_token}`);
    if (site.user_id) headers.set("New-Api-User", site.user_id);
  }
  if (payload !== undefined) headers.set("Content-Type", "application/json");
  const { response, body } = await upstream(site, path, {
    headers,
    method,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const parsed = envelope.safeParse(parseJson(body)).data;
  if (response.ok && parsed?.success) return parsed.data;
  const message =
    parsed?.message_key ??
    parsed?.message ??
    `上游请求失败（HTTP ${response.status}）`;
  if (path === "/api/user/checkin" && checkinDisabled.test(message))
    throw new UpstreamError(response.status, "checkin_disabled", "签到功能未启用");
  const code = parsed?.code ? redactUpstream(parsed.code, site.request_headers, site.access_token)
    : response.status === 401 ? "token_invalid" : "business_error";
  const safe = redactUpstream(message, site.request_headers, site.access_token);
  throw new UpstreamError(response.status, code, safe.slice(0, 300));
}

const token = z.object({
  id: z.number().int().positive(),
  group: z.string().optional(),
  name: z.string(),
  status: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  key: z.string().optional(),
});
const tokenPage = z.object({
  items: z.array(token),
  total: z.number().int().nonnegative(),
});
const usableKey = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes("*"));

export async function listTokens(auth: AccountAuth) {
  const entries = new Map<number, z.infer<typeof token>>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const result = tokenPage.parse(
      await newApi(auth, `/api/token/?p=${page}&page_size=100&size=100`),
    );
    total ??= result.total;
    if (total !== result.total) throw new Error("上游 Key 列表有变动，请重试");
    for (const item of result.items) {
      if (entries.has(item.id))
        throw new Error("上游 Key 列表有重复条目，请重试");
      entries.set(item.id, item);
    }
    if (entries.size === total) return [...entries.values()];
    if (!result.items.length || entries.size > total)
      throw new Error("上游 Key 列表不完整");
  }
}

export async function revealKeys(auth: AccountAuth, ids: number[]) {
  const keys = new Map<number, string>();
  const missingRoute = (error: unknown) =>
    error instanceof UpstreamError && [404, 405].includes(error.status);
  for (let offset = 0; offset < ids.length; offset += 100) {
    const group = ids.slice(offset, offset + 100);
    try {
      const batch = z
        .object({ keys: z.record(z.string(), usableKey) })
        .parse(
          await newApi(auth, "/api/token/batch/keys", "POST", {
            ids: group,
          }),
        );
      for (const id of group) keys.set(id, usableKey.parse(batch.keys[id]));
    } catch (error) {
      if (!missingRoute(error)) throw error;
      for (const id of group) {
        const path = `/api/token/${id}/key`;
        const data = await newApi(auth, path, "POST").catch(
          (error) => {
            if (!missingRoute(error)) throw error;
            return newApi(auth, path);
          },
        );
        keys.set(id, z.object({ key: usableKey }).parse(data).key);
      }
    }
  }
  return keys;
}

export async function keyGroups(auth: AccountAuth) {
  const groups = z.record(z.string(), z.unknown()).parse(
    await newApi(auth, "/api/user/self/groups"),
  );
  return Object.keys(groups).filter(selectableGroup);
}

export async function keySettings(auth: AccountAuth, form: { group: string; name?: string }) {
  const { group } = form;
  if (!selectableGroup(group) || !(await keyGroups(auth)).includes(group))
    throw new UpstreamError(400, "invalid_group", "请选择账号可用的分组");
  const name = form.name?.trim() || defaultKeyName(group);
  if (new TextEncoder().encode(name).length > 50)
    throw new UpstreamError(400, "invalid_name", "名称超过 50 字节，请填写较短的名称");
  return { name, group, expired_time: -1, unlimited_quota: true, remain_quota: 0, allow_user_quota_query: true };
}

const detail = token.extend({
  group: z.string(),
  model_limits_enabled: z.boolean(),
  model_limits: z.string(),
  allow_ips: z.string().nullable(),
});

export async function keyDetail(auth: AccountAuth, tokenId: string) {
  const data = detail.parse(await newApi(auth, `/api/token/${tokenId}`));
  if (String(data.id) !== tokenId)
    throw new UpstreamError(409, "token_mismatch", "上游 Key 编号不匹配，请重新检测账号");
  return data;
}

type KeySettings = Awaited<ReturnType<typeof keySettings>>;

export async function createKey(auth: AccountAuth, settings: KeySettings) {
  const before = new Set((await listTokens(auth)).map(({ id }) => id));
  await newApi(auth, "/api/token/", "POST", settings);
  // new-api returns success without an ID. Never guess between concurrent creations.
  try {
    const matches = (await listTokens(auth)).filter((item) =>
      !before.has(item.id) && item.name === settings.name &&
      (item.group === undefined || item.group === settings.group),
    );
    if (matches.length !== 1) return null;
    const item = matches[0];
    const key = item.key && !item.key.includes("*") ? item.key : (await revealKeys(auth, [item.id])).get(item.id);
    return key ? { ...item, key } : null;
  } catch {
    return null;
  }
}

export async function updateKey(auth: AccountAuth, current: z.infer<typeof detail>, settings: KeySettings) {
  const { id, model_limits, model_limits_enabled, allow_ips } = current;
  return newApi(auth, "/api/token/", "PUT", {
    id, model_limits, model_limits_enabled, allow_ips, ...settings,
  });
}

export async function deleteKey(auth: AccountAuth, tokenId: string) {
  await newApi(auth, `/api/token/${tokenId}`, "DELETE");
}

export async function setUpstreamKeyEnabled(
  auth: AccountAuth,
  tokenId: string,
  enabled: boolean,
) {
  const id = z.coerce.number().int().positive().parse(tokenId);
  const status = enabled ? 1 : 2;
  // The modern response contains the token; older versions may only return success.
  const result = await newApi(auth, "/api/token/?status_only=true", "PUT", { id, status });
  if (
    result &&
    typeof result === "object" &&
    "status" in result &&
    result.status !== status
  ) {
    throw new UpstreamError(
      200,
      "unexpected_token_status",
      "上游返回了不同的 Key 状态，请重新同步",
    );
  }
  return status;
}
