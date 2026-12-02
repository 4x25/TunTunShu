import { taggedError, responseMessage, wait } from "./utils.js";

// 旧版 new-api 会把完整用户对象放在 localStorage.user。仅接受正整数 id,
// 避免损坏/无关数据阻止新版鉴权兜底。
function getLegacyUser() {
  try {
    var user = JSON.parse(localStorage.getItem("user") || "null");
    var id = user && Number(user.id);
    return Number.isInteger(id) && id > 0 ? user : null;
  } catch {
    return null;
  }
}
// 同源调 new-api。旧模式只带 session cookie + New-Api-User;新版模式额外带
// 短期 Dashboard Bearer token(TTL 15 分钟,OAuth 授权等长流程可能过期,收到
// 401 时自动刷新一次再重试)。extraHeaders 用于 X-Security-Proof 等。
// 返回 HTTP 状态与解析后的 JSON,供鉴权分支判断。
function napiRequest(method, path, auth, body, extraHeaders, skipRefreshRetry) {
  var headers = {
    "Cache-Control": "no-store",
    "New-Api-User": String(auth.userId),
  };
  if (auth.dashboardToken) {
    headers.Authorization = "Bearer " + auth.dashboardToken;
  }
  if (body) headers["Content-Type"] = "application/json";
  if (extraHeaders) {
    Object.keys(extraHeaders).forEach(function (key) {
      headers[key] = extraHeaders[key];
    });
  }
  return fetch(location.origin + path, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    method: method,
    credentials: "include",
    headers: headers,
    body: body ? JSON.stringify(body) : undefined,
  }).then(
    function (r) {
      if (r.status === 401 && !skipRefreshRetry && auth.dashboardToken) {
        return refreshModernAuth().then(
          function (fresh) {
            if (String(fresh.userId) !== String(auth.userId)) {
              // 浏览器里的 refresh cookie 可能已切换到另一个账号(同站多标签登录),
              // 身份不一致时立即中止,避免以错误账号执行后续请求。
              throw taggedError(
                "登录账号已变化,请刷新页面后重试",
                "not_logged_in",
              );
            }
            auth.dashboardToken = fresh.dashboardToken;
            auth.accessExpiresAt = fresh.accessExpiresAt;
            if (fresh.user) auth.user = fresh.user;
            return napiRequest(method, path, auth, body, extraHeaders, true);
          },
          function (refreshError) {
            if (refreshError && refreshError.kind === "not_logged_in") {
              throw taggedError(
                "登录状态已失效,请刷新页面后重试",
                "not_logged_in",
              );
            }
            throw refreshError;
          },
        );
      }
      return r
        .json()
        .catch(function () {
          return null;
        })
        .then(function (json) {
          return {
            status: r.status,
            json: json,
          };
        });
    },
    function (e) {
      throw new Error("连接 new-api 失败:" + ((e && e.message) || "网络错误"));
    },
  );
}
function napi(method, path, auth, body) {
  return napiRequest(method, path, auth, body).then(function (r) {
    return r.json;
  });
}

// 用某个 accessToken 做同源请求(不带 dashboard token/cookie),返回状态与 JSON。
function tokenRequest(method, path, token, userId) {
  return fetch(location.origin + path, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    method: method,
    credentials: "omit",
    headers: {
      Authorization: "Bearer " + token,
      "New-Api-User": String(userId),
      "Cache-Control": "no-store",
    },
  }).then(
    function (r) {
      return r
        .json()
        .catch(function () {
          return null;
        })
        .then(function (json) {
          return {
            status: r.status,
            ok: r.ok,
            json: json,
          };
        });
    },
    function () {
      return {
        status: 0,
        ok: false,
        json: null,
      };
    },
  );
}

// 验证旧 localStorage 用户确实仍有有效 session。最新版不接受这组凭据时返回 401,
// 此时才允许切换到 refresh 鉴权;普通服务错误不误触发模式切换。
function validateLegacyAuth(user) {
  var auth = {
    mode: "legacy",
    userId: String(user.id),
    user: user,
    dashboardToken: null,
    accessExpiresAt: null,
  };
  return napiRequest("GET", "/api/user/self", auth).then(function (r) {
    if (r.status === 401) {
      throw taggedError("旧版登录状态已失效", "legacy_unauthorized");
    }
    if (r.status < 200 || r.status >= 300) {
      throw new Error(
        responseMessage(r.json, "验证旧版登录状态失败(" + r.status + ")"),
      );
    }
    var current = r.json && r.json.success === true && r.json.data;
    if (!current || current.id == null) {
      throw new Error(responseMessage(r.json, "验证旧版登录状态失败"));
    }
    if (String(current.id) !== String(user.id)) {
      throw taggedError("旧版登录用户已变化", "legacy_unauthorized");
    }
    auth.user = current;
    return auth;
  });
}
var refreshRaceDelays = [80, 200, 500];
function refreshModernAttempt(attempt) {
  return fetch(location.origin + "/api/user/auth/refresh", {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    method: "POST",
    credentials: "include",
    headers: {
      "Cache-Control": "no-store",
    },
  })
    .then(
      function (r) {
        return r
          .json()
          .catch(function () {
            return null;
          })
          .then(function (json) {
            return {
              status: r.status,
              json: json,
            };
          });
      },
      function (e) {
        throw new Error(
          "连接 new-api 失败:" + ((e && e.message) || "网络错误"),
        );
      },
    )
    .then(function (r) {
      var code = r.json && r.json.code;
      if (
        r.status === 409 &&
        code === "AUTH_REFRESH_RACE" &&
        attempt < refreshRaceDelays.length
      ) {
        return wait(refreshRaceDelays[attempt]).then(function () {
          return refreshModernAttempt(attempt + 1);
        });
      }
      if (r.status === 401 || r.status === 404 || r.status === 405) {
        throw taggedError("请先登录 new-api", "not_logged_in");
      }
      if (r.status === 429) {
        throw new Error("new-api 登录校验请求过于频繁,请稍后重试");
      }
      if (r.status < 200 || r.status >= 300) {
        throw new Error(
          responseMessage(r.json, "验证新版登录状态失败(" + r.status + ")"),
        );
      }
      var data = r.json && r.json.success === true && r.json.data;
      var user = data && data.user;
      var expiresAt = data && Number(data.access_expires_at);
      if (
        !user ||
        !Number.isInteger(Number(user.id)) ||
        Number(user.id) <= 0 ||
        !data.access_token ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= 0
      ) {
        throw new Error("new-api 返回了无效的登录状态");
      }
      return {
        mode: "modern",
        userId: String(user.id),
        user: user,
        dashboardToken: String(data.access_token),
        accessExpiresAt: expiresAt,
      };
    });
}
function refreshModernAuth() {
  var run = function () {
    return refreshModernAttempt(0);
  };
  if (
    typeof navigator !== "undefined" &&
    navigator.locks &&
    typeof navigator.locks.request === "function"
  ) {
    return navigator.locks.request("new-api:auth-refresh", run);
  }
  return run();
}

// 鉴权顺序是有意的:有效的旧版 localStorage + session 永远优先;只有取不到或
// 明确验证失效时才访问新版 refresh 端点。
function resolveAuth() {
  var legacyUser = getLegacyUser();
  if (!legacyUser) return refreshModernAuth();
  return validateLegacyAuth(legacyUser).catch(function (e) {
    if (e && e.kind === "legacy_unauthorized") return refreshModernAuth();
    throw e;
  });
}

// ── accessToken 获取:探测 → 复用 → 验证新建 → 旧版回退 ─────────────
// 新版 new-api(≥ rc.41)用 scoped access token 取代单 PAT;创建令牌必须提供
// 一次性 step-up proof。这里复刻上游前端的「验证方式 → proof → 建令牌」链路,
// 并保留旧版(GET /api/user/token)与过渡版(rc.34–40,POST + proof)的回退。

export { napiRequest, tokenRequest, resolveAuth, napi };
