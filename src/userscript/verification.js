import { taggedError, responseMessage } from "./utils.js";
import { napiRequest } from "./auth.js";
import {
  readPasswordEncryptionKey,
  encryptPasswordValue,
  hasSubtleCrypto,
} from "./crypto.js";
import { ttsDialog } from "./dialogs.js";
import { verifyOAuth } from "./oauth.js";
import { probeToken, scopedTokenCheck } from "./access-token.js";

var ACCESS_TOKEN_SCOPE = "access_token.generate";
var PASSWORD_SET_SCOPE = "account.password.set";
// OAuth 弹窗的等待上限与轮询间隔(同时承担「用户关窗」检测)。

// ── accessToken 获取:探测 → 复用 → 验证新建 → 旧版回退 ─────────────
// 新版 new-api(≥ rc.41)用 scoped access token 取代单 PAT;创建令牌必须提供
// 一次性 step-up proof。这里复刻上游前端的「验证方式 → proof → 建令牌」链路,
// 并保留旧版(GET /api/user/token)与过渡版(rc.34–40,POST + proof)的回退。

function findMethod(methods, name) {
  for (var i = 0; i < methods.length; i++) {
    var method = methods[i];
    if (method && method.method === name && method.available === true) {
      return method;
    }
  }
  return null;
}
function unavailableReason(methods) {
  for (var i = 0; i < methods.length; i++) {
    var method = methods[i];
    if (
      method &&
      method.available === false &&
      typeof method.reason === "string" &&
      method.reason
    ) {
      return method.reason;
    }
  }
  return "";
}

// 用户取消弹窗:抛 cancelled 标记,由 runQuickEntry 静默中止。
function cancelledOrValue(value) {
  if (value == null) throw taggedError("", "cancelled");
  return value;
}
function fetchVerificationMethods(auth, scope) {
  return napiRequest(
    "GET",
    "/api/verify/methods?scope=" + encodeURIComponent(scope),
    auth,
  ).then(function (r) {
    if (r.status === 401) {
      throw taggedError("登录状态已失效,请刷新页面后重试", "not_logged_in");
    }
    var data = r.json && r.json.success === true ? r.json.data : null;
    if (!data) {
      throw new Error(
        responseMessage(r.json, "读取验证方式失败(" + r.status + ")"),
      );
    }
    return data;
  });
}

// 业务失败是 HTTP 200 + success:false;返回 {ok:false, code, message} 供弹窗重试。
function postVerify(auth, body) {
  return napiRequest("POST", "/api/verify", auth, body).then(function (r) {
    if (r.status === 401) {
      throw taggedError("登录状态已失效,请刷新页面后重试", "not_logged_in");
    }
    var json = r.json;
    if (r.status >= 200 && r.status < 300 && json && json.success === false) {
      return {
        ok: false,
        code: typeof json.code === "string" ? json.code : "",
        message: responseMessage(json, "验证失败"),
      };
    }
    var proof =
      json && json.success === true && json.data ? json.data.proof_token : null;
    if (
      r.status >= 200 &&
      r.status < 300 &&
      typeof proof === "string" &&
      proof
    ) {
      return {
        ok: true,
        proof: proof,
      };
    }
    throw new Error(responseMessage(json, "验证失败(" + r.status + ")"));
  });
}

// ── 密码加密传输(PASSWORD_LOGIN_ENCRYPTION_ENABLED 站点)────────────

function verifyPassword(auth, scope, context, password, encryptionEnabled) {
  var encrypted = encryptionEnabled
    ? readPasswordEncryptionKey().then(function (key) {
        return encryptPasswordValue(password, key);
      })
    : Promise.resolve(null);
  return encrypted.then(function (payload) {
    var body = {
      method: "password",
      scope: scope,
    };
    if (context) body.context = context;
    if (payload) {
      body.password_encrypted = payload.password_encrypted;
      body.encryption_key_id = payload.encryption_key_id;
    } else {
      body.password = password;
    }
    return postVerify(auth, body);
  });
}
function verifyTwoFactor(auth, scope, context, code) {
  var body = {
    method: "2fa",
    scope: scope,
    code: String(code).trim(),
  };
  if (context) body.context = context;
  return postVerify(auth, body);
}

// ── OAuth 授权验证(无密码账号设置密码时使用)──────────────────────

// 旧版(≤ rc.33)直接 GET 明文;rc.34–40 该端点要求 X-Security-Proof。
function legacyAccessTokenFlow(auth) {
  return napiRequest("GET", "/api/user/token", auth).then(function (r) {
    var json = r.json;
    if (
      r.status >= 200 &&
      r.status < 300 &&
      json &&
      json.success === true &&
      typeof json.data === "string" &&
      json.data.trim()
    ) {
      return json.data.trim();
    }
    if (r.status === 401) {
      throw taggedError("登录状态已失效,请刷新页面后重试", "not_logged_in");
    }
    var code = json && json.code;
    if (
      r.status === 403 &&
      typeof code === "string" &&
      code.indexOf("SECURITY_PROOF") === 0
    ) {
      return withVerification(
        auth,
        {
          supported: false,
          context: null,
        },
        function (proof) {
          return napiRequest("POST", "/api/user/token", auth, null, {
            "X-Security-Proof": proof,
          }).then(function (r2) {
            var json2 = r2.json;
            var token = json2 && json2.success === true ? json2.data : null;
            if (
              r2.status >= 200 &&
              r2.status < 300 &&
              typeof token === "string" &&
              token.trim()
            ) {
              return token.trim();
            }
            throw new Error(
              responseMessage(
                json2,
                "生成 accessToken 失败(" + r2.status + ")",
              ),
            );
          });
        },
      );
    }
    throw new Error(
      responseMessage(json, "获取 accessToken 失败(" + r.status + ")"),
    );
  });
}
function passwordDialog(auth, request, initialError) {
  var username =
    auth.user && auth.user.username ? String(auth.user.username) : "";
  return ttsDialog({
    title: "安全验证",
    desc: "new-api 要求验证身份后才能创建访问令牌。",
    note: username ? "账号:" + username : "",
    error: initialError || "",
    input: {
      type: "password",
      label: "登录密码",
      value: "",
    },
    submitText: "验证",
    action: function (values) {
      var password = String(values.input || "");
      if (!password)
        return Promise.resolve({
          error: "请输入登录密码",
        });
      return verifyPassword(
        auth,
        request.scope,
        request.context,
        password,
        request.encryptionEnabled,
      ).then(function (result) {
        if (result.ok) {
          return request.complete(result.proof).then(function (token) {
            return {
              done: true,
              value: token,
            };
          });
        }
        if (result.code === "SECURITY_VERIFICATION_FAILED") {
          return {
            error: "密码不正确,请重试",
          };
        }
        if (result.code === "SECURITY_VERIFICATION_LOCKED") {
          return {
            error: result.message || "验证暂时锁定,请稍后再试",
          };
        }
        return {
          error: result.message || "验证失败,请重试",
        };
      });
    },
  }).then(cancelledOrValue);
}
function passwordFlow(auth, request) {
  var username =
    auth.user && auth.user.username ? String(auth.user.username) : "";
  // 静默候选:优先重复补齐后的用户名(通过 8–128 位密码策略的默认值);
  // 再试原始用户名——上游验证接口不施加长度策略,存量「密码=短用户名」
  // 的账号仍靠原值命中。两者都失败才弹窗。
  var candidates = [];
  var repeated = defaultPasswordFromUsername(username);
  if (repeated) candidates.push(repeated);
  if (username && candidates.indexOf(username) === -1) {
    candidates.push(username);
  }
  var index = 0;
  function tryNext(result) {
    if (result && result.ok) return request.complete(result.proof);
    if (
      result &&
      result.code !== "SECURITY_VERIFICATION_FAILED" &&
      result.code !== "NO_USERNAME" &&
      result.message
    ) {
      return passwordDialog(auth, request, result.message);
    }
    if (index < candidates.length) {
      return verifyPassword(
        auth,
        request.scope,
        request.context,
        candidates[index++],
        request.encryptionEnabled,
      ).then(tryNext);
    }
    return passwordDialog(auth, request, "");
  }
  return tryNext(null);
}
function twoFactorFlow(auth, request) {
  return ttsDialog({
    title: "安全验证",
    desc: "该账号启用了两步验证,请输入动态验证码后继续。",
    input: {
      type: "text",
      label: "动态验证码",
      value: "",
      placeholder: "6 位动态码或备用码",
    },
    submitText: "验证",
    action: function (values) {
      var code = String(values.input || "").trim();
      if (!code)
        return Promise.resolve({
          error: "请输入动态验证码",
        });
      return verifyTwoFactor(auth, request.scope, request.context, code).then(
        function (result) {
          if (result.ok) {
            return request.complete(result.proof).then(function (token) {
              return {
                done: true,
                value: token,
              };
            });
          }
          if (result.code === "SECURITY_VERIFICATION_FAILED") {
            return {
              error: "验证码不正确,请重试",
            };
          }
          if (result.code === "SECURITY_VERIFICATION_LOCKED") {
            return {
              error: result.message || "验证失败次数过多,已临时锁定,请稍后再试",
            };
          }
          return {
            error: result.message || "验证失败,请重试",
          };
        },
      );
    },
  }).then(cancelledOrValue);
}
function setAccountPassword(auth, proof, password) {
  return napiRequest(
    "PUT",
    "/api/user/self",
    auth,
    {
      password: password,
    },
    {
      "X-Security-Proof": proof,
    },
  ).then(function (r) {
    if (r.status === 401) {
      throw taggedError("登录状态已失效,请刷新页面后重试", "not_logged_in");
    }
    var json = r.json;
    if (r.status >= 200 && r.status < 300 && json && json.success === true) {
      // 设置密码会提升 auth_version 并轮换当前会话,采用响应里的新 dashboard token。
      var data = json.data || null;
      if (data && typeof data.access_token === "string" && data.access_token) {
        auth.dashboardToken = data.access_token;
        var expiresAt = Number(data.access_expires_at);
        if (isFinite(expiresAt) && expiresAt > 0)
          auth.accessExpiresAt = expiresAt;
      }
      return;
    }
    var code = json && json.code;
    if (code === "PASSWORD_POLICY_REJECTED") {
      throw new Error(responseMessage(json, "密码不符合要求(8–128 个字符)"));
    }
    if (
      code === "SECURITY_PROOF_EXPIRED" ||
      code === "SECURITY_PROOF_CONSUMED" ||
      code === "SECURITY_PROOF_INVALID"
    ) {
      throw new Error("验证已过期,请重试");
    }
    throw new Error(responseMessage(json, "设置密码失败(" + r.status + ")"));
  });
}

// 无密码(OAuth-only)账号:设置密码需要一次 account.password.set 的 OAuth
// 授权;设置成功后立即用新密码静默验证并创建令牌。
function setPasswordFlow(auth, request) {
  var username =
    auth.user && auth.user.username ? String(auth.user.username) : "";
  var defaultPassword = defaultPasswordFromUsername(username);
  var providerOptions = request.providers.map(function (provider) {
    return {
      value: String(provider.slug),
      label: String(provider.name || provider.slug),
    };
  });
  var firstProvider = providerOptions.length ? providerOptions[0] : null;
  // 设置密码成功后账号已具备密码:重试时不能再走 account.password.set
  // (上游会对已有密码的账号直接拒绝),改为直接用该密码验证并建令牌。
  var passwordSet = false;
  return ttsDialog({
    title: "设置账号密码",
    desc:
      "该账号未设置密码,且 new-api 要求先完成一次第三方登录授权验证。\n" +
      "脚本将为该账号设置密码(默认使用用户名,不足 8 位时自动重复补齐),随后创建访问令牌并保存。",
    note: "密码需为 8–128 个字符;设置密码会登出该账号的其他浏览器会话。",
    input: {
      type: "password",
      label: "新密码",
      value: defaultPassword,
      placeholder: "8–128 个字符",
    },
    select:
      providerOptions.length > 1
        ? {
            label: "使用授权方式",
            options: providerOptions,
          }
        : null,
    submitText: "授权并继续",
    action: function (values) {
      var password = String(values.input || "");
      var passwordLength = Array.from(password).length;
      if (passwordSet) {
        return verifyPassword(
          auth,
          request.scope,
          request.context,
          password,
          request.encryptionEnabled,
        )
          .then(function (result) {
            if (!result.ok) {
              throw new Error(
                "密码已设置成功;请使用刚才设置的密码继续验证:" +
                  (result.message || "验证失败"),
              );
            }
            return request.complete(result.proof);
          })
          .then(function (token) {
            return {
              done: true,
              value: token,
            };
          });
      }
      if (passwordLength < 8 || passwordLength > 128) {
        return Promise.resolve({
          error: "密码需为 8–128 个字符",
        });
      }
      var provider =
        values.select || (firstProvider ? firstProvider.value : "");
      if (!provider) {
        return Promise.resolve({
          error: "未找到可用的第三方登录方式",
        });
      }
      return verifyOAuth(auth, PASSWORD_SET_SCOPE, null, provider)
        .then(function (proof) {
          return setAccountPassword(auth, proof, password);
        })
        .then(function () {
          passwordSet = true;
          return verifyPassword(
            auth,
            request.scope,
            request.context,
            password,
            request.encryptionEnabled,
          );
        })
        .then(function (result) {
          if (!result.ok) {
            throw new Error(result.message || "密码验证失败,请重试");
          }
          return request.complete(result.proof);
        })
        .then(function (token) {
          return {
            done: true,
            value: token,
          };
        });
    },
  }).then(cancelledOrValue);
}
function manualFlow(auth, request, scopedSupported, extraReason) {
  var lines = [];
  if (extraReason) lines.push(extraReason);
  var reason = unavailableReason(request.methods);
  if (reason) lines.push("提示:" + reason);
  if (scopedSupported) {
    lines.push(
      "该账号需要用 Passkey 或脚本尚未支持的验证方式,无法自动创建访问令牌。",
    );
    lines.push("请在上游「安全」页面手动创建访问令牌:");
    lines.push("1. 名称任意，勾选当前账号可授予的全部权限");
    lines.push("2. 过期时间选择「永不过期」;");
    lines.push("3. 复制生成的令牌(nap_ 开头)粘贴到下方。");
  } else {
    lines.push("该账号需要用脚本尚未支持的验证方式,请先在 new-api 安全设置中");
    lines.push("生成访问令牌(可能需要完成验证),然后粘贴到下方。");
  }
  return ttsDialog({
    title: "手动创建访问令牌",
    desc: lines.join("\n"),
    link: {
      label: "打开上游安全页面(新标签)",
      href: location.origin + "/security",
    },
    input: {
      type: "text",
      label: "访问令牌",
      value: "",
      placeholder: "nap_...",
    },
    submitText: "使用该令牌",
    action: function (values) {
      var token = String(values.input || "").trim();
      if (!token)
        return Promise.resolve({
          error: "请粘贴访问令牌",
        });
      if (scopedSupported && token.indexOf("nap_") !== 0) {
        return Promise.resolve({
          error: "请粘贴新版访问令牌(nap_ 开头);旧版 accessToken 即将失效",
        });
      }
      return probeToken(auth.userId, token).then(function (probe) {
        if (!probe.ok)
          return {
            error: probe.message,
          };
        if (!scopedSupported)
          return {
            done: true,
            value: token,
          };
        return scopedTokenCheck(auth, token, request.context.scopes).then(
          function (check) {
            if (!check.ok)
              return {
                error: check.message,
              };
            return {
              done: true,
              value: token,
            };
          },
        );
      });
    },
  }).then(cancelledOrValue);
}
// new-api 密码策略要求 8–128 个字符;用户名不足 8 位时,静默验证与
// 「默认密码 = 用户名」都会因长度不达标必然失败。这里把用户名重复拼接
// 到 ≥8 个字符(如 "abc" → "abcabcabc"),仍保持「无需用户输入」的体验。
function defaultPasswordFromUsername(username) {
  if (!username) return "";
  var units = Array.from(username);
  if (units.length >= 8) return username;
  var repeated = [];
  while (repeated.length < 8) repeated = repeated.concat(units);
  return repeated.join("");
}

// HTTP 明文页面无法用 WebCrypto 做 RSA-OAEP;加密站点只能走手动粘贴。
var ENCRYPTION_HTTP_REASON =
  "提示:该站点启用了密码加密传输,当前 HTTP 页面无法完成加密;";
function withVerification(auth, options, complete) {
  return fetchVerificationMethods(auth, ACCESS_TOKEN_SCOPE).then(
    function (data) {
      var methods = Array.isArray(data.methods) ? data.methods : [];
      var providers = Array.isArray(data.oauth_providers)
        ? data.oauth_providers
        : [];
      var request = {
        scope: ACCESS_TOKEN_SCOPE,
        context: options.context,
        encryptionEnabled: data.password_encryption_enabled === true,
        complete: complete,
        methods: methods,
        providers: providers,
      };
      var passwordNeeded =
        Boolean(findMethod(methods, "password")) ||
        (!findMethod(methods, "2fa") && providers.length > 0);
      if (passwordNeeded && request.encryptionEnabled && !hasSubtleCrypto()) {
        return manualFlow(
          auth,
          request,
          options.supported === true,
          ENCRYPTION_HTTP_REASON,
        );
      }
      if (findMethod(methods, "password")) return passwordFlow(auth, request);
      if (findMethod(methods, "2fa")) return twoFactorFlow(auth, request);
      if (providers.length) return setPasswordFlow(auth, request);
      return manualFlow(auth, request, options.supported === true);
    },
  );
}

export { withVerification, legacyAccessTokenFlow };
