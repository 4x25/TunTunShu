import type { DashboardAuth, TokenGrant } from "./types.ts";

interface OAuthStatus {
  github_client_id?: string;
  discord_client_id?: string;
  oidc_authorization_endpoint?: string;
  oidc_client_id?: string;
  linuxdo_client_id?: string;
  custom_oauth_providers?: {
    slug: string;
    authorization_endpoint: string;
    client_id: string;
    scopes?: string;
  }[];
}

import { napiRequest } from "./auth.ts";
import { taggedError, responseMessage } from "./utils.ts";

// OAuth 弹窗的等待上限与轮询间隔(同时承担「用户关窗」检测)。
var OAUTH_POPUP_DEADLINE_MS = 10 * 60 * 1000;
var OAUTH_POPUP_POLL_MS = 500;

// ── 小胶囊按钮:免登与快捷录入唯一的页面入口 ─────────────────────
// 状态机: hidden(未识别 new-api) / idle(快捷录入) / busy(进行中)
//         / active(免登中) / failed(免登失败)

// ── OAuth 授权验证(无密码账号设置密码时使用)──────────────────────
function fetchStatusData(): Promise<OAuthStatus> {
  return fetch(location.origin + "/api/status", {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    credentials: "include",
    headers: {
      "Cache-Control": "no-store",
    },
  })
    .then(function (r) {
      return r.ok ? r.json() : null;
    })
    .then(function (body) {
      return (body && (body.data || body)) || {};
    })
    .catch(function () {
      return {};
    });
}

// 与上游前端 buildOAuthAuthorizationUrl 保持一致。
function buildOAuthAuthorizationUrl(
  provider: string,
  state: string,
  status: OAuthStatus,
) {
  if (provider === "github" && status.github_client_id) {
    return (
      "https://github.com/login/oauth/authorize?client_id=" +
      encodeURIComponent(status.github_client_id) +
      "&state=" +
      encodeURIComponent(state) +
      "&scope=user:email"
    );
  }
  if (provider === "discord" && status.discord_client_id) {
    var discord = new URL("https://discord.com/oauth2/authorize");
    discord.searchParams.set("client_id", status.discord_client_id);
    discord.searchParams.set(
      "redirect_uri",
      location.origin + "/oauth/discord",
    );
    discord.searchParams.set("response_type", "code");
    discord.searchParams.set("scope", "identify+openid");
    discord.searchParams.set("state", state);
    return discord.toString();
  }
  if (
    provider === "oidc" &&
    status.oidc_authorization_endpoint &&
    status.oidc_client_id
  ) {
    var oidc = new URL(status.oidc_authorization_endpoint);
    oidc.searchParams.set("client_id", status.oidc_client_id);
    oidc.searchParams.set("redirect_uri", location.origin + "/oauth/oidc");
    oidc.searchParams.set("response_type", "code");
    oidc.searchParams.set("scope", "openid profile email");
    oidc.searchParams.set("state", state);
    return oidc.toString();
  }
  if (provider === "linuxdo" && status.linuxdo_client_id) {
    return (
      "https://connect.linux.do/oauth2/authorize?response_type=code" +
      "&client_id=" +
      encodeURIComponent(status.linuxdo_client_id) +
      "&state=" +
      encodeURIComponent(state)
    );
  }
  var customProviders = Array.isArray(status.custom_oauth_providers)
    ? status.custom_oauth_providers
    : [];
  for (var i = 0; i < customProviders.length; i++) {
    var custom = customProviders[i];
    if (custom && custom.slug === provider && custom.authorization_endpoint) {
      var url = new URL(custom.authorization_endpoint);
      url.searchParams.set("client_id", custom.client_id);
      url.searchParams.set(
        "redirect_uri",
        location.origin + "/oauth/" + provider,
      );
      url.searchParams.set("response_type", "code");
      url.searchParams.set("state", state);
      if (custom.scopes) url.searchParams.set("scope", custom.scopes);
      return url.toString();
    }
  }
  throw new Error("未找到可用的第三方登录方式");
}
function oauthAuthorize(
  auth: DashboardAuth,
  scope: string,
  context: TokenGrant | null,
  provider: string,
) {
  return fetchStatusData().then(function (status) {
    const payload: Record<string, unknown> = {
      provider: provider,
      intent: "verify",
      scope: scope,
    };
    if (context) payload.context = context;
    return napiRequest<{ flow_token: string; authorization_url?: string }>(
      "POST",
      "/api/oauth/state",
      auth,
      payload,
    ).then(function (r) {
      if (r.status === 401) {
        throw taggedError("登录状态已失效,请刷新页面后重试", "not_logged_in");
      }
      var data = r.json && r.json.success === true ? r.json.data : null;
      if (!data || typeof data.flow_token !== "string" || !data.flow_token) {
        throw new Error(
          responseMessage(r.json, "初始化 OAuth 授权失败(" + r.status + ")"),
        );
      }
      var url =
        typeof data.authorization_url === "string" && data.authorization_url
          ? data.authorization_url
          : buildOAuthAuthorizationUrl(provider, data.flow_token, status);
      return {
        state: data.flow_token,
        url: url,
      };
    });
  });
}

// 同步打开弹窗(此时还持有用户手势,避免异步等待后被拦截),拿到 state 后
// 再写标记并跳转;关窗即取消,超时兜底。
function openOAuthPopupWindow() {
  var popup = window.open("about:blank", "_blank");
  if (!popup) {
    return {
      error: new Error("OAuth 弹窗被浏览器拦截,请允许弹窗后重试"),
    };
  }
  return {
    popup: popup,
  };
}
function waitForOAuthCallback(
  auth: DashboardAuth,
  popup: Window,
  provider: string,
  state: string,
  url: string,
): Promise<string> {
  if (popup.closed) {
    return Promise.reject(new Error("已取消 OAuth 授权"));
  }
  try {
    var storage = popup.sessionStorage;
    var key = "oauth_popup_flow:" + provider;
    var marker = JSON.stringify({
      state: state,
      intent: "verify",
    });
    storage.setItem(key, marker);
    if (storage.getItem(key) !== marker) throw new Error("storage unavailable");
  } catch {
    try {
      popup.close();
    } catch {}
    return Promise.reject(
      new Error("浏览器拒绝 OAuth 弹窗临时存储,请检查隐私设置"),
    );
  }
  try {
    popup.location.replace(url);
  } catch {}
  return new Promise<string>(function (resolve, reject) {
    var done = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    var startedAt = Date.now();
    function cleanup() {
      window.removeEventListener("message", onMessage);
      clearInterval(poll);
    }
    function finish(error: Error | null, code?: string) {
      if (done) return;
      done = true;
      cleanup();
      try {
        popup.postMessage(
          {
            type: "oauth:popup:result",
            intent: "verify",
            provider: provider,
            state: state,
            success: !error,
            message: error ? String(error.message || error) : "",
          },
          location.origin,
        );
      } catch {}
      try {
        popup.close();
      } catch {}
      if (error) reject(error);
      else if (code) resolve(code);
    }
    function onMessage(event: MessageEvent) {
      if (
        !event ||
        event.origin !== location.origin ||
        event.source !== popup
      ) {
        return;
      }
      var data = event.data;
      if (
        !data ||
        data.type !== "oauth:popup:callback" ||
        data.intent !== "verify" ||
        data.provider !== provider ||
        data.state !== state
      ) {
        return;
      }
      if (typeof data.error === "string" && data.error) {
        var description =
          typeof data.errorDescription === "string" && data.errorDescription
            ? data.errorDescription
            : "";
        // 把 provider 的拒绝回传给上游回调端点消费掉这次 flow(与上游前端一致),
        // 避免遗留待过期的授权记录;失败也不影响本地报错。
        var errorQuery =
          "state=" +
          encodeURIComponent(state) +
          "&error=" +
          encodeURIComponent(data.error) +
          (description
            ? "&error_description=" + encodeURIComponent(description)
            : "");
        napiRequest(
          "GET",
          "/api/oauth/" + encodeURIComponent(provider) + "?" + errorQuery,
          auth,
        ).catch(function () {});
        finish(new Error(description || "OAuth 授权失败: " + data.error));
        return;
      }
      if (typeof data.code !== "string" || !data.code) return;
      finish(null, data.code);
    }
    window.addEventListener("message", onMessage);
    poll = setInterval(function () {
      if (popup.closed) {
        finish(new Error("已取消 OAuth 授权"));
        return;
      }
      if (Date.now() - startedAt > OAUTH_POPUP_DEADLINE_MS) {
        finish(new Error("OAuth 授权超时,请重试"));
      }
    }, OAUTH_POPUP_POLL_MS);
  });
}
function verifyOAuth(
  auth: DashboardAuth,
  scope: string,
  context: TokenGrant | null,
  provider: string,
) {
  var opened = openOAuthPopupWindow();
  if (opened.error) return Promise.reject(opened.error);
  var popup = opened.popup;
  return oauthAuthorize(auth, scope, context, provider)
    .then(function (authorization) {
      return waitForOAuthCallback(
        auth,
        popup,
        provider,
        authorization.state,
        authorization.url,
      )
        .then(function (code) {
          var query =
            "state=" +
            encodeURIComponent(authorization.state) +
            "&code=" +
            encodeURIComponent(code);
          return napiRequest<{ proof_token: string }>(
            "GET",
            "/api/oauth/" + encodeURIComponent(provider) + "?" + query,
            auth,
          );
        })
        .then(function (r) {
          if (r.status === 401) {
            throw taggedError(
              "登录状态已失效,请刷新页面后重试",
              "not_logged_in",
            );
          }
          var json = r.json;
          var proof =
            json && json.success === true && json.data
              ? json.data.proof_token
              : null;
          if (
            r.status >= 200 &&
            r.status < 300 &&
            typeof proof === "string" &&
            proof
          ) {
            return proof;
          }
          throw new Error(
            responseMessage(json, "OAuth 验证失败(" + r.status + ")"),
          );
        });
    })
    .catch(function (error) {
      try {
        popup.close();
      } catch {}
      throw error;
    });
}

// ── 令牌探测 / 复用 / 新建 ─────────────────────────────────────────

export { verifyOAuth };
