import { errorMessage, responseMessage, taggedError, wait } from "./utils.ts";
import type {
  DashboardAuth,
  DashboardBundle,
  UpstreamReply,
  UpstreamUser,
} from "./types.ts";

interface Reply<T> {
  status: number;
  ok: boolean;
  json: UpstreamReply<T> | null;
}

function request(path: string, init: RequestInit) {
  return fetch(location.origin + path, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
}

async function readReply<T>(response: Response): Promise<Reply<T>> {
  const data: unknown = await response.json().catch(() => null);
  return {
    status: response.status,
    ok: response.ok,
    json: data && typeof data === "object" ? (data as UpstreamReply<T>) : null,
  };
}

export async function napiRequest<T = unknown>(
  method: string,
  path: string,
  auth: DashboardAuth,
  body?: unknown,
  extraHeaders?: Record<string, string>,
  retried = false,
): Promise<Reply<T>> {
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    "New-Api-User": auth.userId,
    ...extraHeaders,
  };
  if (auth.dashboardToken)
    headers.Authorization = `Bearer ${auth.dashboardToken}`;
  if (body != null) headers["Content-Type"] = "application/json";
  const response = await request(path, {
    method,
    headers,
    credentials: "include",
    body: body == null ? undefined : JSON.stringify(body),
  }).catch((error) => {
    throw new Error(`连接 new-api 失败:${errorMessage(error, "网络错误")}`);
  });
  if (response.status !== 401 || retried || !auth.dashboardToken) {
    return readReply<T>(response);
  }
  void response.body?.cancel().catch(() => undefined);
  const fresh = await refreshModernAuth();
  if (fresh.userId !== auth.userId)
    throw taggedError("登录账号已变化,请刷新页面后重试", "not_logged_in");
  Object.assign(auth, fresh);
  return napiRequest<T>(method, path, auth, body, extraHeaders, true);
}

export function tokenRequest<T = unknown>(
  method: string,
  path: string,
  token: string,
  userId: string,
): Promise<Reply<T>> {
  return request(path, {
    method,
    credentials: "omit",
    headers: {
      Authorization: `Bearer ${token}`,
      "New-Api-User": userId,
      "Cache-Control": "no-store",
    },
  })
    .then(readReply<T>)
    .catch(() => ({ status: 0, ok: false, json: null }));
}

const refreshRaceDelays = [80, 200, 500];

async function refreshModernAttempt(attempt: number): Promise<DashboardAuth> {
  const response = await request("/api/user/auth/refresh", {
    method: "POST",
    credentials: "include",
    headers: { "Cache-Control": "no-store" },
  });
  if ([401, 404, 405, 429].includes(response.status)) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 429)
      throw new Error("new-api 登录校验请求过于频繁,请稍后重试");
    throw taggedError("请先登录 new-api", "not_logged_in");
  }
  const reply = await readReply<DashboardBundle>(response);
  if (
    reply.status === 409 &&
    reply.json?.code === "AUTH_REFRESH_RACE" &&
    attempt < refreshRaceDelays.length
  ) {
    await wait(refreshRaceDelays[attempt]);
    return refreshModernAttempt(attempt + 1);
  }
  if (!reply.ok)
    throw new Error(
      responseMessage(reply.json, `验证新版登录状态失败(${reply.status})`),
    );
  const data = reply.json?.success === true ? reply.json.data : undefined;
  const expiresAt = Number(data?.access_expires_at);
  if (
    !data ||
    !validUser(data.user) ||
    typeof data.access_token !== "string" ||
    !data.access_token ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= 0
  ) {
    throw new Error("new-api 返回了无效的登录状态");
  }
  return {
    mode: "modern",
    userId: String(data.user.id),
    user: data.user,
    dashboardToken: data.access_token,
    accessExpiresAt: expiresAt,
  };
}

function refreshModernAuth() {
  const run = () => refreshModernAttempt(0);
  return navigator.locks
    ? navigator.locks.request("new-api:auth-refresh", run)
    : run();
}

function validUser(user: unknown): user is UpstreamUser {
  return (
    !!user &&
    typeof user === "object" &&
    "id" in user &&
    /^(?:[1-9]\d*)$/.test(String(user.id))
  );
}

function legacyUser() {
  try {
    const user: unknown = JSON.parse(localStorage.getItem("user") ?? "null");
    return validUser(user) ? user : null;
  } catch {
    return null;
  }
}

export async function resolveAuth(): Promise<DashboardAuth> {
  const user = legacyUser();
  if (!user) return refreshModernAuth();
  const auth: DashboardAuth = {
    mode: "legacy",
    userId: String(user.id),
    user,
    dashboardToken: null,
    accessExpiresAt: null,
  };
  const reply = await napiRequest<UpstreamUser>("GET", "/api/user/self", auth);
  if (reply.status === 401) return refreshModernAuth();
  const current = reply.json?.data;
  if (!reply.ok || reply.json?.success !== true || !validUser(current)) {
    throw new Error(
      responseMessage(reply.json, `验证旧版登录状态失败(${reply.status})`),
    );
  }
  return String(current.id) === auth.userId
    ? { ...auth, user: current }
    : refreshModernAuth();
}
