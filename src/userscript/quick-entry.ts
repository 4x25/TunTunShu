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
import { currentSub2ApiAuth, currentSub2ApiRefreshToken, ensureSub2ApiKeys } from "./sub2api.ts";
import { toast } from "./toast.ts";
import { identifySite, type SiteInfo } from "../shared/upstream.ts";

export function detectUpstream() {
  return identifySite(async path => {
    const response = await fetch(location.origin + path, {
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    return response.ok ? response.json() : null;
  });
}

async function saveSite(site: SiteInfo) {
  return savedId(await tts("POST", "/api/sites", {
    origin: location.origin, siteType: site.siteType, detectedName: site.name,
  }), "保存站点");
}

let running = false;
export async function runQuickEntry(site: SiteInfo) {
  if (running) return;
  running = true;
  try {
    if (site.siteType === "sub2api") {
      capsule.progress("验证登录…", 5);
      const auth = await currentSub2ApiAuth();
      const previous = await findRecordedAccount(auth.userId);
      if (
        previous &&
        !confirm(
          "该账号已录入。继续将使用当前 Sub2API 登录态更新囤囤鼠保存的 Refresh Token，继续吗？",
        )
      )
        return;

      capsule.progress("检查 API Key…", 30);
      let keySummary = "";
      let keyWarning = "";
      try {
        const keys = await ensureSub2ApiKeys(auth);
        keySummary = keys.created
          ? `已创建 ${keys.created} 个 API Key`
          : `已有 ${keys.existing} 个 API Key`;
      } catch (error) {
        keyWarning = error instanceof Error ? error.message : "API Key 检查或创建失败";
      }

      capsule.progress("保存站点…", 60);
      const siteId = await saveSite(site);
      capsule.progress("保存账号…", 85);
      const refreshToken = currentSub2ApiRefreshToken(auth.userId);
      const accountId = savedId(
        await tts("POST", "/api/accounts", {
          siteId,
          siteOrigin: location.origin,
          refreshToken,
        }),
        "保存账号",
      );
      if (keyWarning) {
        toast(`${previous ? "已更新" : "已录入"}账号 ${accountId}；API Key 检查失败：${keyWarning}`, false);
      } else {
        toast(`${previous ? "已更新" : "已录入"} · ${keySummary}`, true);
      }
      return;
    }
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
    const siteId = await saveSite(site);
    capsule.progress("保存账号…", 80);
    const accountId = savedId(
      await tts("POST", "/api/accounts", { siteId, siteOrigin: location.origin, userId, accessToken }),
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
