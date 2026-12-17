import { config } from "./config.ts";

interface Reply {
  status: number;
  json: unknown;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

export function tts(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method,
      url: config.baseUrl + path,
      headers: {
        Authorization: `Bearer ${config.key}`,
        "Content-Type": "application/json",
      },
      data: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      timeout: 15_000,
      onload(response) {
        let data: unknown;
        try {
          data = JSON.parse(response.responseText);
        } catch {
          data = null;
        }
        resolve({ status: response.status, json: data });
      },
      onerror: () => reject(new Error("无法连接囤囤鼠")),
      ontimeout: () => reject(new Error("连接囤囤鼠超时")),
    });
  });
}

function expectSuccess(reply: Reply, action: string) {
  if (reply.status === 401)
    throw new Error("鉴权失败，请从囤囤鼠后台重新安装脚本");
  const data = object(reply.json);
  if (reply.status < 200 || reply.status >= 300) {
    const detail = data.error ?? data.message;
    throw new Error(
      `${action}失败：${typeof detail === "string" ? detail : `HTTP ${reply.status}`}`,
    );
  }
  return data;
}

async function find(
  path: string,
  filter: Record<string, string>,
  matches: (row: Record<string, unknown>) => boolean,
) {
  const query = new URLSearchParams(filter);
  query.set("pageSize", "50");
  for (let pageIndex = 1; ; pageIndex++) {
    query.set("pageIndex", String(pageIndex));
    const data = expectSuccess(
      await tts("GET", `${path}?${query}`),
      "查询记录",
    );
    if (
      !Array.isArray(data.items) ||
      data.pageIndex !== pageIndex ||
      typeof data.pageSize !== "number" ||
      data.pageSize < 1 ||
      typeof data.totalCount !== "number"
    ) {
      throw new Error("查询记录失败：分页响应错误");
    }
    const found = data.items.map(object).find(matches);
    if (found) return found;
    if (!data.items.length || pageIndex * data.pageSize >= data.totalCount)
      return null;
  }
}

export async function findRecordedAccount(userId: string) {
  const origin = location.origin;
  const site = await find(
    "/api/sites",
    { siteQ: origin },
    (row) => row.origin === origin,
  );
  if (!site) return null;
  const siteId = String(site.id);
  const account = await find(
    "/api/accounts",
    { siteId, accountQ: userId },
    (row) => String(row.user_id) === userId,
  );
  return account ? { id: String(account.id), userId } : null;
}

export async function recordedToken(
  account: { id: string; userId: string } | null,
) {
  if (!account) return null;
  const result = expectSuccess(
    await tts(
      "GET",
      `/api/accounts/${encodeURIComponent(account.id)}/credentials`,
    ),
    "读取账号凭据",
  );
  if (
    typeof result.access_token !== "string" ||
    result.site_type !== "new_api" ||
    result.origin !== location.origin ||
    String(result.user_id) !== account.userId
  ) {
    throw new Error("账号凭据与当前上游不匹配");
  }
  return result.access_token;
}

export function savedId(reply: Reply, action: string) {
  const { id } = expectSuccess(reply, action);
  if (typeof id !== "string" && typeof id !== "number")
    throw new Error(`${action}失败：缺少记录 ID`);
  return String(id);
}

export async function checkin(accountId: string) {
  try {
    const data = expectSuccess(
      await tts(
        "POST",
        `/api/accounts/${encodeURIComponent(accountId)}/checkin`,
      ),
      "签到",
    );
    if (data.ok) return "签到成功";
    return typeof data.message === "string" ? data.message : "签到失败";
  } catch {
    return "签到失败";
  }
}
