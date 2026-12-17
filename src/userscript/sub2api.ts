import { defaultKeyName } from "../shared/newapi.ts";

type Sub2ApiAuth = {
  accessToken: string;
  refreshToken: string;
  userId: string;
};

type Sub2ApiKey = {
  id: number;
  user_id?: number;
  group_id: number | null;
  key: string;
};

type Sub2ApiGroup = { id: number; name: string };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function request(
  auth: Pick<Sub2ApiAuth, "accessToken">,
  path: string,
  method = "GET",
  body?: unknown,
) {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${auth.accessToken}`,
    "Cache-Control": "no-store",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method === "POST" && path === "/api/v1/keys")
    headers["Idempotency-Key"] = crypto.randomUUID();

  let response: Response;
  try {
    response = await fetch(location.origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("连接 Sub2API 失败，请检查站点网络后重试");
  }

  const envelope = record(await response.json().catch(() => null));
  if (response.status === 401 || envelope?.code === 401)
    throw new Error("Sub2API 登录态已失效，请刷新页面并重新登录");
  if (!response.ok || envelope?.code !== 0)
    throw new Error(`Sub2API 请求失败（HTTP ${response.status}）`);
  return envelope.data;
}

function readSub2ApiAuth(): Sub2ApiAuth {
  let storedUser: unknown;
  try {
    storedUser = JSON.parse(localStorage.getItem("auth_user") ?? "null");
  } catch {
    storedUser = null;
  }
  const userId = record(storedUser)?.id;
  const accessToken = localStorage.getItem("auth_token")?.trim() ?? "";
  const refreshToken = localStorage.getItem("refresh_token")?.trim() ?? "";
  if (
    typeof userId !== "number" && typeof userId !== "string" ||
    !/^[1-9]\d*$/.test(String(userId)) || !accessToken || !refreshToken ||
    /[\r\n]/.test(accessToken) || /[\r\n]/.test(refreshToken)
  )
    throw new Error("请先登录 Sub2API，再使用快捷录入");

  return { accessToken, refreshToken, userId: String(userId) };
}

export function currentSub2ApiRefreshToken(userId: string) {
  const auth = readSub2ApiAuth();
  if (auth.userId !== userId)
    throw new Error("Sub2API 登录账号已变化，请重新开始快捷录入");
  return auth.refreshToken;
}

export async function verifySub2ApiUser(auth: Pick<Sub2ApiAuth, "accessToken" | "userId">) {
  const data = record(await request(auth, "/api/v1/auth/me"));
  if (!data || (typeof data.id !== "number" && typeof data.id !== "string") || String(data.id) !== auth.userId)
    throw new Error("Sub2API 登录账号信息不匹配");
  return data;
}

export async function currentSub2ApiAuth(): Promise<Sub2ApiAuth> {
  const auth = readSub2ApiAuth();
  await verifySub2ApiUser(auth);
  return auth;
}

async function listKeys(auth: Sub2ApiAuth): Promise<Sub2ApiKey[]> {
  const keys = new Map<number, Sub2ApiKey>();
  const secrets = new Set<string>();
  let total: number | undefined;
  let pages: number | undefined;
  for (let page = 1; ; page++) {
    const data = record(await request(
      auth,
      `/api/v1/keys?page=${page}&page_size=100`,
    ));
    if (!data || !Array.isArray(data.items) ||
        !Number.isSafeInteger(data.total) || Number(data.total) < 0 ||
        data.page !== page || !Number.isSafeInteger(data.pages) || Number(data.pages) < 0 ||
        !Number.isSafeInteger(data.page_size) || Number(data.page_size) < 1)
      throw new Error("Sub2API API Key 列表响应不完整，已停止自动创建");
    total ??= Number(data.total);
    pages ??= Number(data.pages);
    if (total !== data.total || pages !== data.pages)
      throw new Error("Sub2API API Key 列表在读取期间发生变化，请重试");

    for (const value of data.items) {
      const item = record(value);
      if (!item || !positiveId(item.id) ||
          (item.user_id != null && (!positiveId(item.user_id) || String(item.user_id) !== auth.userId)) ||
          !("group_id" in item) || (item.group_id != null && !positiveId(item.group_id)) ||
          typeof item.name !== "string" || typeof item.key !== "string" || !item.key.trim() ||
          /[*…•]/.test(item.key) ||
          !["active", "inactive", "disabled", "expired", "quota_exhausted"].includes(String(item.status)) ||
          keys.has(item.id) || secrets.has(item.key))
        throw new Error("Sub2API API Key 列表内容无效，已停止自动创建");
      keys.set(item.id, {
        id: item.id,
        user_id: item.user_id as number | undefined,
        group_id: item.group_id as number | null,
        key: item.key,
      });
      secrets.add(item.key);
    }

    if (page === Math.max(1, pages) && keys.size === total)
      return [...keys.values()];
    if (!data.items.length || page >= pages || keys.size >= total)
      throw new Error("Sub2API API Key 列表不完整，已停止自动创建");
  }
}

async function availableGroups(auth: Sub2ApiAuth): Promise<Sub2ApiGroup[]> {
  const data = await request(auth, "/api/v1/groups/available");
  if (!Array.isArray(data)) throw new Error("无法读取 Sub2API 可用分组");
  const groups = new Map<number, Sub2ApiGroup>();
  for (const value of data) {
    const group = record(value);
    if (!group || !positiveId(group.id) || typeof group.name !== "string" ||
        (group.status != null && typeof group.status !== "string"))
      throw new Error("Sub2API 可用分组列表无效");
    if (group.status && group.status !== "active") continue;
    const name = group.name.trim();
    if (!name) throw new Error("Sub2API 可用分组列表无效");
    groups.set(group.id, { id: group.id, name });
  }
  return [...groups.values()];
}

export async function ensureSub2ApiKeys(auth: Sub2ApiAuth) {
  const existing = await listKeys(auth);
  if (existing.length) return { created: 0, existing: existing.length };

  const groups = await availableGroups(auth);
  if (!groups.length)
    throw new Error("当前 Sub2API 账号没有可用分组，无法创建默认 API Key");

  const failures: string[] = [];
  for (const group of groups) {
    try {
      await request(auth, "/api/v1/keys", "POST", {
        name: defaultKeyName(group.name),
        group_id: group.id,
      });
    } catch (error) {
      failures.push(`${group.name}: ${error instanceof Error ? error.message : "创建失败"}`);
    }
  }

  const created = await listKeys(auth);
  const missing = groups.filter(group => !created.some(key => key.group_id === group.id));
  if (missing.length)
    throw new Error(`默认 API Key 未能全部创建：${missing.map(group => group.name).join("、")}${failures.length ? `（${failures.join("；")}）` : ""}`);
  return { created: created.length, existing: 0 };
}
