import {
  checkin,
  findRecordedAccount,
  recordedToken,
  savedId,
  tts,
} from "./tts-client.ts";
import { TTS_UPSTREAM_UI as capsule } from "./capsule.ts";
import { resolveAuth } from "./auth.ts";
import { ensureAccessToken } from "./access-token.ts";
import { ensureApiKeys } from "./api-keys.ts";
import { toast } from "./toast.ts";

export async function detectNewApi() {
  try {
    const response = await fetch(`${location.origin}/api/status`, {
      credentials: "include",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return false;
    const body = await response.json();
    const data: unknown = body?.data ?? body;
    return (
      !!data &&
      typeof data === "object" &&
      ["system_name", "version", "start_time", "quota_per_unit"].filter(
        (key) => key in data,
      ).length >= 2
    );
  } catch {
    return false;
  }
}

let running = false;
export async function runQuickEntry() {
  if (running) return;
  running = true;
  try {
    capsule.progress("验证登录…", 5);
    const auth = await resolveAuth();
    const userId = String(auth.userId);
    const previous = await findRecordedAccount(userId);
    if (
      previous &&
      !confirm(
        "该账号已录入。重新保存会复用现有令牌；令牌不可用时会创建并覆盖，继续吗？",
      )
    )
      return;
    capsule.progress("获取令牌…", 20);
    const accessToken = await ensureAccessToken(
      auth,
      await recordedToken(previous),
    );
    capsule.progress("检查密钥…", 45);
    await ensureApiKeys(auth);
    capsule.progress("保存站点…", 60);
    const siteId = savedId(
      await tts("POST", "/api/sites", { origin: location.origin }),
      "保存站点",
    );
    capsule.progress("保存账号…", 80);
    const accountId = savedId(
      await tts("POST", "/api/accounts", { siteId, userId, accessToken }),
      "保存账号",
    );
    capsule.progress("签到中…", 90);
    const outcome = await checkin(accountId);
    toast(`${previous ? "已更新" : "已录入"} · ${outcome}`, true);
  } catch (error) {
    if (
      !(error instanceof Error && "kind" in error && error.kind === "cancelled")
    ) {
      toast(error instanceof Error ? error.message : "录入失败", false);
    }
  } finally {
    running = false;
    capsule.showIdle();
  }
}
