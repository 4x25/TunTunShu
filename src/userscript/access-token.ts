import type { DashboardAuth, UpstreamUser } from "./types.ts";

interface StoredTokens {
  items: Array<{ token_ref: string; scopes: string[]; expires_at: number }>;
}
type TokenCheck = { ok: true } | { ok: false; message: string };

import { napiRequest, tokenRequest } from "./auth.ts";
import { taggedError, responseMessage } from "./utils.ts";
import { withVerification, legacyAccessTokenFlow } from "./verification.ts";
import { catalogScopes, tokenFingerprint } from "./catalog.ts";

// ── 新版 new-api 的 scoped access token 参数 ────────────────────────
const PAT_NAME = "囤囤鼠";
const PAT_EXPIRES_AT = 0;
// ── 令牌探测 / 复用 / 新建 ─────────────────────────────────────────
function probeScopedSupport(auth: DashboardAuth) {
  if (!auth.dashboardToken)
    return Promise.resolve({
      supported: false,
    });
  return napiRequest("GET", "/api/user/access_tokens", auth).then(function (r) {
    if (r.status === 401) {
      throw taggedError("登录状态已失效,请刷新页面后重试", "not_logged_in");
    }
    if (r.status === 429) {
      throw new Error("上游请求过于频繁,请稍后重试");
    }
    if (r.status >= 500) {
      throw new Error("上游服务暂时不可用(" + r.status + "),请稍后重试");
    }
    var json = r.json;
    if (
      r.status >= 200 &&
      r.status < 300 &&
      json &&
      json.success === true &&
      json.data
    ) {
      return {
        supported: true,
      };
    }
    return {
      supported: false,
    };
  });
}

// 只读探测:令牌可登录、可读 APIKey(可选读签到);403 视为缺权限。
function probeToken(userId: string, token: string): Promise<TokenCheck> {
  return tokenRequest<UpstreamUser>(
    "GET",
    "/api/user/self",
    token,
    userId,
  ).then(function (self): TokenCheck | Promise<TokenCheck> {
    if (
      !self.ok ||
      !self.json ||
      self.json.success !== true ||
      !self.json.data
    ) {
      return {
        ok: false,
        message: "访问令牌无效或与当前账号不匹配",
      };
    }
    if (String(self.json.data.id) !== String(userId)) {
      return {
        ok: false,
        message: "访问令牌属于其他账号",
      };
    }
    return tokenRequest(
      "GET",
      "/api/token/?p=1&page_size=10",
      token,
      userId,
    ).then(function (list) {
      if (!list.ok || list.json?.success !== true) {
        return {
          ok: false,
          message: "令牌缺少查看 APIKey 的权限(api_key:read)",
        };
      }
      return tokenRequest("GET", "/api/user/checkin", token, userId).then(
        function (checkin) {
          if (checkin.status === 403) {
            return {
              ok: false,
              message: "令牌缺少签到相关权限(wallet:read)",
            };
          }
          return {
            ok: true,
          };
        },
      );
    });
  });
}

async function scopedTokenCheck(
  auth: DashboardAuth,
  token: string,
  expectedScopes: string[],
): Promise<TokenCheck> {
  const ref = tokenFingerprint(token);
  return napiRequest<StoredTokens>("GET", "/api/user/access_tokens", auth).then(
    function (r) {
      if (r.status === 429) {
        return {
          ok: false,
          message: "上游请求过于频繁,请稍后重试",
        };
      }
      if (r.status >= 500) {
        return {
          ok: false,
          message: "上游服务暂时不可用(" + r.status + "),请稍后重试",
        };
      }
      var data = r.json && r.json.success === true ? r.json.data : null;
      if (!data || !Array.isArray(data.items))
        return {
          ok: false,
          message: "无法验证访问令牌的权限",
        };
      var item = null;
      for (var i = 0; i < data.items.length; i++) {
        if (data.items[i] && data.items[i].token_ref === ref) {
          item = data.items[i];
          break;
        }
      }
      if (!item) {
        return {
          ok: false,
          message: "该令牌已不在访问令牌列表中,请重新创建",
        };
      }
      var scopes = Array.isArray(item.scopes) ? item.scopes : [];
      const missing = expectedScopes.filter((scope) => !scopes.includes(scope));
      if (missing.length) {
        return {
          ok: false,
          message: "令牌缺少权限:" + missing.join("、"),
        };
      }
      if (item.expires_at !== 0) {
        return {
          ok: false,
          message: "令牌不是「永不过期」,请重新创建",
        };
      }
      return {
        ok: true,
      };
    },
  );
}
function reuseWhenPossible(
  auth: DashboardAuth,
  storedToken: string | null,
  scopes: string[] | null,
) {
  var token = storedToken == null ? "" : String(storedToken).trim();
  if (!token) return Promise.resolve(null);
  var isScopedToken = token.indexOf("nap_") === 0;
  if (scopes && !isScopedToken) return Promise.resolve(null);
  return probeToken(auth.userId, token).then(function (probe) {
    if (!probe.ok) return null;
    if (!scopes) return token;
    return scopedTokenCheck(auth, token, scopes).then(function (check) {
      return check.ok ? token : null;
    });
  });
}
function createScopedToken(
  auth: DashboardAuth,
  proof: string,
  scopes: string[],
) {
  return napiRequest<{ token: string }>(
    "POST",
    "/api/user/access_tokens",
    auth,
    {
      name: PAT_NAME,
      scopes,
      expires_at: PAT_EXPIRES_AT,
    },
    {
      "X-Security-Proof": proof,
    },
  ).then(function (r) {
    var json = r.json;
    var token =
      json && json.success === true && json.data ? json.data.token : null;
    if (
      r.status >= 200 &&
      r.status < 300 &&
      typeof token === "string" &&
      token.trim()
    ) {
      return token.trim();
    }
    if (json && json.code === "ACCESS_TOKEN_LIMIT") {
      throw new Error(
        "上游访问令牌数量已达上限(20 个),请先在「安全」页面删除旧令牌",
      );
    }
    throw new Error(
      responseMessage(json, "创建访问令牌失败(" + r.status + ")"),
    );
  });
}

// 旧版(≤ rc.33)直接 GET 明文;rc.34–40 该端点要求 X-Security-Proof。

async function ensureAccessToken(
  auth: DashboardAuth,
  storedToken: string | null,
) {
  const scoped = await probeScopedSupport(auth);
  if (!scoped.supported)
    return (
      (await reuseWhenPossible(auth, storedToken, null)) ??
      legacyAccessTokenFlow(auth)
    );
  const catalog = await napiRequest(
    "GET",
    "/api/user/access_tokens/catalog",
    auth,
  );
  if (catalog.status !== 200 || catalog.json?.success !== true)
    throw new Error("无法读取上游访问令牌权限目录");
  const scopes = catalogScopes(catalog.json.data);
  const reused = await reuseWhenPossible(auth, storedToken, scopes);
  if (reused) return reused;
  return withVerification(
    auth,
    { supported: true, context: { scopes, expires_at: PAT_EXPIRES_AT } },
    (proof) => createScopedToken(auth, proof, scopes),
  );
}

// 确保该用户在 new-api 下至少有 1 个 APIKey;没有则按可用分组各建一个无限额度 DEFAULT 密钥。
// 尽力而为:任何环节失败只 console.warn,不抛错(不阻断账号保存)。

export { probeToken, scopedTokenCheck, ensureAccessToken };
