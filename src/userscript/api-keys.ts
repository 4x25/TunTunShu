import { defaultKeyName } from "../shared/newapi.ts";
import { napiRequest } from "./auth.ts";
import type { DashboardAuth } from "./types.ts";

// 只有成功且明确为空的列表才触发默认 Key 创建。录入账号不依赖创建结果。
export async function ensureApiKeys(auth: DashboardAuth) {
  try {
    const reply = await napiRequest<{ total?: number; items?: unknown[] }>(
      "GET",
      "/api/token/?p=1&page_size=10",
      auth,
    );
    const data = reply.json?.data;
    if (!reply.ok || reply.json?.success !== true || !data) return;
    const items = Array.isArray(data.items) ? data.items : null;
    const total = data.total ?? items?.length;
    if (total !== 0 || items?.length) return;

    const groupsReply = await napiRequest<Record<string, unknown>>(
      "GET",
      "/api/user/self/groups",
      auth,
    );
    const groupData =
      groupsReply.ok && groupsReply.json?.success === true
        ? groupsReply.json.data
        : null;
    const groups =
      groupData && typeof groupData === "object" ? Object.keys(groupData) : [];
    for (const group of groups.length ? groups : [""]) {
      const result = await napiRequest("POST", "/api/token/", auth, {
        name: defaultKeyName(group),
        unlimited_quota: true,
        remain_quota: 0,
        expired_time: -1, // 0 会被 new-api 当作过期。
        group,
      });
      if (!result.ok || result.json?.success !== true)
        console.warn(`[囤囤鼠] 创建密钥失败: ${group}`);
    }
  } catch {
    console.warn("[囤囤鼠] 检查或创建密钥失败");
  }
}
