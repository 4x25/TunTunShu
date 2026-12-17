import { scriptVersion, upstreamLoginFragment } from "../shared/script.ts";
import { completeSub2ApiLogin } from "./sub2api-login.ts";
import { errorMessage, responseMessage } from "./utils.ts";

interface LoginUser {
  id: number | string;
  username: string;
  role: number;
}
interface LoginSession {
  version: 1;
  phase: "active";
  origin: string;
  accessToken: string;
  userId: string;
  user: LoginUser;
  tabNonce: string;
  createdAt: number;
}
interface LoginUI {
  progress(label: string, percent: number): void;
  fail(message: string): void;
  activate(user: LoginUser, exit: () => void): void;
}
type SessionEndpoint = "passkey" | "sessions" | "access_tokens";
type PageRealm = typeof globalThis &
  Window & {
    __TTS_UPSTREAM_LOGIN_SCRIPT__?: string;
    __TTS_UPSTREAM_LOGIN_PATCHED__?: boolean;
  };
interface XhrState {
  api: boolean;
  method?: string;
  refresh?: boolean;
  logout?: boolean;
  blocked?: boolean;
  sessionOnly?: SessionEndpoint | null;
}
type Listener = EventListenerOrEventListenerObject;

export function installUpstreamLogin(ui: LoginUI | null) {
  // 页面 realm:Violentmonkey 的 @inject-into page 下 unsafeWindow === window;
  // Tampermonkey 等沙箱环境下 unsafeWindow 才指向真正的页面 window。
  const PAGE = (
    typeof unsafeWindow !== "undefined" ? unsafeWindow : globalThis
  ) as PageRealm;

  const SCRIPT_VERSION = scriptVersion;
  const MARKER = "__TTS_UPSTREAM_LOGIN_SCRIPT__";
  const PATCHED = "__TTS_UPSTREAM_LOGIN_PATCHED__";
  var SESSION_KEY = "tts-upstream-login";
  var NEVER_EXPIRES = 253402300799;
  var AUTHORIZATION = "authorization";
  var NEW_API_USER = "new-api-user";
  var AUTH_SESSION = "x-auth-session";

  PAGE[MARKER] = SCRIPT_VERSION;

  function stopPage() {
    PAGE.stop();
    // document-start 时可能还没有可挂载进度胶囊的节点。
    if (!document.documentElement) document.appendChild(document.createElement("html"));
  }

  const fragment = location.hash;
  const isLogin = fragment.startsWith(upstreamLoginFragment);
  if (isLogin) {
    history.replaceState(null, "", location.pathname + location.search);
    stopPage();
  }

  var nativeFetch = PAGE.fetch && PAGE.fetch.bind(PAGE);
  var NativeXHR = PAGE.XMLHttpRequest;
  var NativeStorage = PAGE.Storage;
  if (!nativeFetch || !NativeXHR || !NativeStorage) {
    if (isLogin) renderFailure("当前浏览器环境无法完成免登");
    return isLogin;
  }

  var storageProto = NativeStorage.prototype;
  var nativeStorageGet = storageProto.getItem;
  var nativeStorageSet = storageProto.setItem;
  var nativeStorageRemove = storageProto.removeItem;
  var nativeStorageClear = storageProto.clear;

  function sessionGet() {
    try {
      return nativeStorageGet.call(sessionStorage, SESSION_KEY);
    } catch {
      return null;
    }
  }

  function sessionSet(
    value:
      | { siteType: "sub2api"; origin: string }
      | LoginSession
      | (Omit<LoginSession, "phase" | "user"> & {
          phase: "pending";
          user: null;
        }),
  ) {
    nativeStorageSet.call(sessionStorage, SESSION_KEY, JSON.stringify(value));
  }

  function sessionRemove() {
    try {
      nativeStorageRemove.call(sessionStorage, SESSION_KEY);
    } catch {}
  }

  function parseJson(text: string): Record<string, unknown> | null {
    try {
      const value: unknown = JSON.parse(text);
      return asRecord(value);
    } catch {
      return null;
    }
  }

  function readStoredSession() {
    var raw = sessionGet();
    if (!raw) return null;
    var value = parseJson(raw);
    if (!value || typeof value !== "object") return null;
    return value;
  }

  function validUserId(value: unknown): value is string {
    return typeof value === "string" && /^[1-9][0-9]*$/.test(value);
  }

  function validToken(value: unknown): value is string {
    return (
      typeof value === "string" && value.trim().length > 0 && !/[\r\n]/.test(value)
    );
  }

  function asRecord(value: unknown) {
    return value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : null;
  }

  function validUser(
    candidate: unknown,
    userId: string,
  ): candidate is LoginUser {
    const value = asRecord(candidate);
    return (
      !!value &&
      String(value.id) === userId &&
      typeof value.username === "string" &&
      typeof value.role === "number"
    );
  }

  function validActive(candidate: unknown): candidate is LoginSession {
    const value = asRecord(candidate);
    return (
      !!value &&
      value.version === 1 &&
      value.phase === "active" &&
      value.origin === location.origin &&
      validToken(value.accessToken) &&
      validUserId(value.userId) &&
      validUser(value.user, value.userId) &&
      typeof value.tabNonce === "string" &&
      value.tabNonce.length > 0 &&
      typeof value.createdAt === "number"
    );
  }

  function makeNonce() {
    if (PAGE.crypto && typeof PAGE.crypto.randomUUID === "function") {
      return PAGE.crypto.randomUUID();
    }
    return String(Date.now()) + "-" + Math.random().toString(36).slice(2);
  }

  function renderFailure(message: string) {
    const body = document.createElement("body");
    document.documentElement.replaceChildren(document.createElement("head"), body);
    document.title = "免登失败";
    body.style.cssText = "font:14px/1.7 system-ui;padding:40px;max-width:720px;margin:auto";
    const heading = document.createElement("h1");
    heading.textContent = "囤囤鼠免登失败";
    const detail = document.createElement("p");
    detail.textContent = message;
    body.append(heading, detail, "请返回囤囤鼠重新点击登录。");
  }

  function logoutResponseOk(
    response: Response,
    body: Record<string, unknown> | null,
  ) {
    return (
      response.status === 204 || (response.ok && body && body.success === true)
    );
  }

  async function clearServerLogin() {
    var modern = await nativeFetch(location.origin + "/api/user/auth/logout", {
      redirect: "error",
      method: "POST",
      credentials: "include",
      headers: { "Cache-Control": "no-store" },
    });
    var modernBody = parseJson(await modern.text());
    if (modern.status === 404 || modern.status === 405) {
      var legacy = await nativeFetch(location.origin + "/api/user/logout", {
        redirect: "error",
        method: "GET",
        credentials: "include",
        headers: { "Cache-Control": "no-store" },
      });
      var legacyBody = parseJson(await legacy.text());
      if (!logoutResponseOk(legacy, legacyBody)) {
        throw new Error(
          responseMessage(
            legacyBody,
            `无法清除旧版登录状态 (HTTP ${legacy.status})`,
          ),
        );
      }
      return;
    }
    if (!logoutResponseOk(modern, modernBody)) {
      throw new Error(
        responseMessage(modernBody, `无法清除登录状态 (HTTP ${modern.status})`),
      );
    }
  }

  async function requestSelf(accessToken: string, userId: string) {
    var response = await nativeFetch(location.origin + "/api/user/self", {
      redirect: "error",
      method: "GET",
      credentials: "omit",
      headers: {
        Authorization: "Bearer " + accessToken,
        "New-Api-User": userId,
        "Cache-Control": "no-store",
      },
    });
    var text = await response.text();
    var body = parseJson(text);
    if (
      !response.ok ||
      !body ||
      body.success !== true ||
      !validUser(body.data, userId)
    ) {
      throw new Error(
        responseMessage(body, "AccessToken 无效或用户 ID 不匹配"),
      );
    }
    return body.data;
  }

  async function completeNewApiLogin(accessToken: string, userId: string) {
    const pending = {
      version: 1,
      phase: "pending",
      origin: location.origin,
      accessToken: accessToken,
      userId: userId,
      user: null,
      tabNonce: "",
      createdAt: Date.now(),
    } as const;
    try {
      sessionSet(pending);
    } catch {
      throw new Error("浏览器拒绝使用 sessionStorage");
    }

    ui?.progress("退出登录态…", 20);
    await clearServerLogin();
    nativeStorageRemove.call(localStorage, "user");
    nativeStorageRemove.call(localStorage, "uid");
    ui?.progress("验证令牌…", 60);
    const user = await requestSelf(accessToken, userId);
    sessionSet({ ...pending, phase: "active", user, tabNonce: makeNonce() });
  }

  async function loginFromFragment(params: URLSearchParams) {
    const accessToken = params.get("accessToken");
    const userId = params.get("userId");
    const siteType = params.get("siteType") ?? "new_api";
    if (!validToken(accessToken) || !validUserId(userId)) throw new Error("登录参数无效");
    if (siteType === "sub2api") {
      if (params.get("origin") !== location.origin) throw new Error("登录凭据与当前站点不匹配");
      ui?.progress("验证令牌…", 60);
      await completeSub2ApiLogin(accessToken, userId);
      sessionSet({ siteType, origin: location.origin });
    } else if (siteType === "new_api") {
      await completeNewApiLogin(accessToken, userId);
    } else {
      throw new Error("站点类型无效");
    }
    ui?.progress("免登完成", 100);
    location.replace(location.origin + (siteType === "sub2api" ? "/dashboard" : "/profile"));
  }

  const stored = readStoredSession();
  const sub2ApiTab = stored?.siteType === "sub2api" && stored.origin === location.origin;
  if (isLogin) {
    const params = new PAGE.URLSearchParams(fragment.slice(upstreamLoginFragment.length));
    void loginFromFragment(params).catch(error => {
      if (!sub2ApiTab) sessionRemove();
      const message = errorMessage(error, "未知错误");
      ui?.fail(message);
      renderFailure(message);
    });
    return true;
  }
  if (sub2ApiTab) {
    // 在上游启动前隔离整个标签页。退出或 401 清掉令牌后，刷新仍保持隔离。
    try {
      Object.defineProperty(PAGE, "localStorage", {
        configurable: true,
        enumerable: true,
        value: PAGE.sessionStorage,
      });
    } catch {
      stopPage();
      renderFailure("当前浏览器无法隔离此标签页的登录状态");
    }
    return true;
  }
  if (PAGE.opener) {
    sessionRemove();
    return;
  }
  if (!validActive(stored)) {
    if (sessionGet()) sessionRemove();
    return;
  }
  if (PAGE[PATCHED]) return;
  PAGE[PATCHED] = true;
  const login: LoginSession = stored;

  let shadowUser: string | null = JSON.stringify(login.user);
  let shadowUid: string | null = login.userId;
  var loginEnabled = true;

  function deactivateLogin() {
    if (!loginEnabled) return;
    loginEnabled = false;
    shadowUser = null;
    shadowUid = null;
    sessionRemove();
    try {
      nativeStorageRemove.call(localStorage, "user");
      nativeStorageRemove.call(localStorage, "uid");
    } catch {}
    try {
      var bar =
        document.getElementById &&
        document.getElementById("__tts_upstream_login_bar");
      if (bar) bar.remove();
    } catch {}
  }

  function persistShadowUser(value: string) {
    var parsed = parseJson(value);
    if (validUser(parsed, login.userId)) {
      shadowUser = value;
      login.user = parsed;
      {
        try {
          sessionSet(login);
        } catch {}
      }
      return;
    }
    deactivateLogin();
    nativeStorageSet.call(localStorage, "user", value);
  }

  storageProto.getItem = function (key) {
    var name = String(key);
    if (!loginEnabled) return nativeStorageGet.call(this, name);
    if (this === localStorage && name === "user") return shadowUser;
    if (this === localStorage && name === "uid") return shadowUid;
    return nativeStorageGet.call(this, name);
  };
  storageProto.setItem = function (key, value) {
    var name = String(key);
    var stringValue = String(value);
    if (!loginEnabled) return nativeStorageSet.call(this, name, stringValue);
    if (this === localStorage && name === "user") {
      persistShadowUser(stringValue);
      return;
    }
    if (this === localStorage && name === "uid") {
      var nextUid = String(value);
      if (nextUid !== login.userId) {
        deactivateLogin();
        return nativeStorageSet.call(this, name, nextUid);
      }
      shadowUid = nextUid;
      return;
    }
    return nativeStorageSet.call(this, name, stringValue);
  };
  storageProto.removeItem = function (key) {
    var name = String(key);
    if (!loginEnabled) return nativeStorageRemove.call(this, name);
    if (this === localStorage && name === "user") {
      deactivateLogin();
      return;
    }
    if (this === localStorage && name === "uid") {
      deactivateLogin();
      return;
    }
    return nativeStorageRemove.call(this, name);
  };
  storageProto.clear = function () {
    if (loginEnabled && (this === localStorage || this === sessionStorage)) {
      deactivateLogin();
    }
    return nativeStorageClear.call(this);
  };

  function isSameOriginApi(url: URL) {
    return (
      url.origin === location.origin &&
      (url.pathname === "/api" || url.pathname.indexOf("/api/") === 0)
    );
  }

  function isRefresh(url: URL) {
    return url.pathname === "/api/user/auth/refresh";
  }

  function isLogout(url: URL) {
    return (
      url.pathname === "/api/user/auth/logout" ||
      url.pathname === "/api/user/logout"
    );
  }

  function isPatRotation(url: URL) {
    return url.pathname.replace(/\/+$/, "") === "/api/user/token";
  }

  function stripTrailingSlash(path: string) {
    var end = path.length;
    while (end > 1 && path.charAt(end - 1) === "/") end--;
    return path.slice(0, end);
  }

  // PAT 免登没有上游浏览器 Session。Passkey 状态/管理、登录会话管理与访问令牌
  // 列表属于「Session 专属」端点:上游会对 PAT 返回 401/403或业务级拒绝,而上游
  // 前端可能把鉴权失败当成登录过期,连带清掉 localStorage.user 与免登状态。这里
  // 对这些端点做响应兜底:成功响应(新版 new-api 的 passkey 接受 PAT)原样透传,
  // 鉴权失败则改写成合成结果。注意 access_tokens 只兜底列表端点本身:其子路径
  // (/catalog、/scopes、/:id)返回形状不同,合成列表会破坏上游安全页渲染。
  function sessionOnlyKind(url: URL): SessionEndpoint | null {
    var path = stripTrailingSlash(url.pathname);
    if (
      path === "/api/user/passkey" ||
      path.indexOf("/api/user/passkey/") === 0
    ) {
      return "passkey";
    }
    if (
      path === "/api/user/sessions" ||
      path.indexOf("/api/user/sessions/") === 0
    ) {
      return "sessions";
    }
    if (path === "/api/user/access_tokens") {
      return "access_tokens";
    }
    return null;
  }

  function isSessionAuthFailure(
    status: number,
    body: Record<string, unknown> | null,
  ) {
    if (status === 401 || status === 403) return true;
    return !!(
      body &&
      typeof body.code === "string" &&
      body.code.indexOf("AUTH_") === 0
    );
  }

  function sessionOnlyBody(kind: SessionEndpoint, method: string) {
    if (String(method || "GET").toUpperCase() !== "GET") {
      return {
        success: false,
        message:
          kind === "access_tokens"
            ? "囤囤鼠 PAT 免登模式不支持管理访问令牌"
            : "囤囤鼠 PAT 免登模式不支持该 Passkey / 会话操作",
      };
    }
    if (kind === "passkey") {
      return { success: true, message: "", data: { enabled: false } };
    }
    if (kind === "access_tokens") {
      return { success: true, message: "", data: { items: [], legacy: null } };
    }
    return { success: true, message: "", data: [] };
  }

  function sessionOnlyResponse(kind: SessionEndpoint, method: string) {
    return new PAGE.Response(JSON.stringify(sessionOnlyBody(kind, method)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  function guardSessionOnlyFetch(
    response: Response,
    kind: SessionEndpoint,
    method: string,
  ) {
    if (!response) return response;
    var clone;
    try {
      clone = response.clone();
    } catch {
      return response;
    }
    return clone
      .text()
      .then(function (text) {
        var body = text ? parseJson(text) : null;
        if (!isSessionAuthFailure(response.status, body)) return response;
        return sessionOnlyResponse(kind, method);
      })
      .catch(function () {
        return response;
      });
  }

  function authHeaders(input?: HeadersInit) {
    var headers = new PAGE.Headers(input);
    headers.set("Authorization", "Bearer " + login.accessToken);
    headers.set("New-Api-User", login.userId);
    return headers;
  }

  function stripAuthHeaders(input?: HeadersInit) {
    var headers = new PAGE.Headers(input);
    headers.delete("Authorization");
    headers.delete("New-Api-User");
    headers.delete("X-Auth-Session");
    return headers;
  }

  function createAuthBundle(user: LoginUser) {
    var now = Math.floor(Date.now() / 1000);
    return {
      success: true,
      message: "",
      data: {
        access_token: login.accessToken,
        token_type: "Bearer",
        access_expires_at: NEVER_EXPIRES,
        user: user,
        session: {
          sid: "tts-pat:" + login.tabNonce,
          current: true,
          login_method: "tuntunshu_pat",
          ip: "",
          user_agent: String(navigator.userAgent || ""),
          created_at: Math.floor(login.createdAt / 1000) || now,
          last_active_at: now,
          expires_at: NEVER_EXPIRES,
        },
      },
    };
  }

  function blockedPatResponse() {
    return new PAGE.Response(
      JSON.stringify({
        success: false,
        message: "囤囤鼠 PAT 免登模式禁止旋转 AccessToken",
      }),
      {
        status: 403,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  async function virtualRefreshFetch() {
    try {
      var user = await requestSelf(login.accessToken, login.userId);
      login.user = user;
      shadowUser = JSON.stringify(user);
      sessionSet(login);
      return new PAGE.Response(JSON.stringify(createAuthBundle(user)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      deactivateLogin();
      return new PAGE.Response(
        JSON.stringify({
          success: false,
          code: "AUTH_UNAUTHORIZED",
          message: errorMessage(error, "AccessToken 无效"),
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
  }

  PAGE.fetch = function (input, init) {
    if (!loginEnabled) return nativeFetch(input, init);
    var request = input instanceof PAGE.Request ? input : null;
    var target = new PAGE.URL(
      request ? request.url : String(input),
      document.baseURI,
    );
    if (!isSameOriginApi(target)) return nativeFetch(input, init);

    if (isPatRotation(target)) return Promise.resolve(blockedPatResponse());
    if (isRefresh(target)) return virtualRefreshFetch();

    var sourceHeaders =
      init && init.headers !== undefined
        ? init.headers
        : request
          ? request.headers
          : undefined;
    var next = Object.assign({}, init || {});
    if (isLogout(target)) {
      deactivateLogin();
      next.headers = stripAuthHeaders(sourceHeaders);
      next.credentials = "include";
    } else {
      next.headers = authHeaders(sourceHeaders);
      next.credentials = "omit";
      next.redirect = "error";
    }

    var pending = request
      ? nativeFetch(new PAGE.Request(request, next))
      : nativeFetch(target.href, next);
    const sessionOnly = sessionOnlyKind(target);
    if (!sessionOnly) return pending;
    var method = (init && init.method) || (request && request.method) || "GET";
    return pending.then(function (response) {
      return guardSessionOnlyFetch(response, sessionOnly, method);
    });
  };

  var xhrProto = NativeXHR.prototype;
  var nativeXhrOpen = xhrProto.open;
  var nativeXhrSend = xhrProto.send;
  var nativeXhrSetHeader = xhrProto.setRequestHeader;
  var nativeXhrAddListener = xhrProto.addEventListener;
  var nativeXhrRemoveListener = xhrProto.removeEventListener;
  var responseTextGetter = Object.getOwnPropertyDescriptor(
    xhrProto,
    "responseText",
  );
  var responseGetter = Object.getOwnPropertyDescriptor(xhrProto, "response");
  var statusGetter = Object.getOwnPropertyDescriptor(xhrProto, "status");
  var statusTextGetter = Object.getOwnPropertyDescriptor(
    xhrProto,
    "statusText",
  );
  const xhrState = new WeakMap<XMLHttpRequest, XhrState>();
  const xhrListeners = new WeakMap<
    XMLHttpRequest,
    Record<string, Listener[]>
  >();

  function clearOwnResponse(xhr: XMLHttpRequest) {
    [
      "readyState",
      "status",
      "statusText",
      "responseText",
      "response",
      "responseURL",
      "getAllResponseHeaders",
      "getResponseHeader",
    ].forEach(function (name) {
      try {
        Reflect.deleteProperty(xhr, name);
      } catch {}
    });
  }

  xhrProto.addEventListener = function (
    type: string,
    listener: Listener | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (!listener) return;
    var listeners = xhrListeners.get(this);
    if (!listeners) {
      listeners = {};
      xhrListeners.set(this, listeners);
    }
    if (!listeners[type]) listeners[type] = [];
    listeners[type].push(listener);
    return nativeXhrAddListener.call(this, type, listener, options);
  };
  xhrProto.removeEventListener = function (
    type: string,
    listener: Listener | null,
    options?: boolean | EventListenerOptions,
  ) {
    if (!listener) return;
    var listeners = xhrListeners.get(this);
    if (listeners && listeners[type]) {
      listeners[type] = listeners[type].filter(function (item) {
        return item !== listener;
      });
    }
    return nativeXhrRemoveListener.call(this, type, listener, options);
  };

  xhrProto.open = function (method, url) {
    clearOwnResponse(this);
    var target = new PAGE.URL(String(url), document.baseURI);
    if (!loginEnabled) {
      xhrState.set(this, { api: false });
      return Reflect.apply(nativeXhrOpen, this, arguments);
    }
    xhrState.set(this, {
      method: String(method || "GET").toUpperCase(),
      api: isSameOriginApi(target),
      refresh: isSameOriginApi(target) && isRefresh(target),
      logout: isSameOriginApi(target) && isLogout(target),
      blocked: isSameOriginApi(target) && isPatRotation(target),
      sessionOnly: isSameOriginApi(target) ? sessionOnlyKind(target) : null,
    });
    return Reflect.apply(nativeXhrOpen, this, arguments);
  };

  xhrProto.setRequestHeader = function (name, value) {
    var state = xhrState.get(this);
    var normalized = String(name).toLowerCase();
    if (
      state &&
      state.api &&
      (normalized === AUTHORIZATION ||
        normalized === NEW_API_USER ||
        (state.logout && normalized === AUTH_SESSION))
    )
      return;
    return nativeXhrSetHeader.call(this, name, value);
  };

  function callSyntheticListeners(xhr: XMLHttpRequest, type: string) {
    const event = new PAGE.Event(type);
    const property: unknown = Reflect.get(xhr, "on" + type);
    if (typeof property === "function") {
      try {
        property.call(xhr, event);
      } catch (error) {
        queueMicrotask(function () {
          throw error;
        });
      }
    }
    var listeners = xhrListeners.get(xhr);
    var current = listeners && listeners[type] ? listeners[type].slice() : [];
    current.forEach(function (listener) {
      try {
        if (typeof listener === "function") listener.call(xhr, event);
        else listener.handleEvent(event);
      } catch (error) {
        queueMicrotask(function () {
          throw error;
        });
      }
    });
  }

  function syntheticXhr(
    xhr: XMLHttpRequest,
    status: number,
    body: unknown,
    statusText: string,
  ) {
    var text = JSON.stringify(body);
    clearOwnResponse(xhr);
    Object.defineProperties(xhr, {
      readyState: {
        configurable: true,
        get: function () {
          return 4;
        },
      },
      status: {
        configurable: true,
        get: function () {
          return status;
        },
      },
      statusText: {
        configurable: true,
        get: function () {
          return statusText;
        },
      },
      responseText: {
        configurable: true,
        get: function () {
          return text;
        },
      },
      response: {
        configurable: true,
        get: function () {
          return xhr.responseType === "json" ? body : text;
        },
      },
      responseURL: {
        configurable: true,
        get: function () {
          return "";
        },
      },
      getAllResponseHeaders: {
        configurable: true,
        value: function () {
          return "content-type: application/json\r\n";
        },
      },
      getResponseHeader: {
        configurable: true,
        value: function (name: string) {
          return String(name).toLowerCase() === "content-type"
            ? "application/json"
            : null;
        },
      },
    });
    queueMicrotask(function () {
      callSyntheticListeners(xhr, "readystatechange");
      callSyntheticListeners(xhr, "load");
      callSyntheticListeners(xhr, "loadend");
    });
  }

  function installSessionOnlyGuard(
    xhr: XMLHttpRequest,
    kind: SessionEndpoint,
    method: string,
  ) {
    let inspected: { status: number; statusText: string; text: string } | null =
      null;
    function nativeText() {
      try {
        if (
          xhr.responseType === "json" &&
          responseGetter &&
          responseGetter.get
        ) {
          var value = responseGetter.get.call(xhr);
          return value == null ? "" : JSON.stringify(value);
        }
        return responseTextGetter && responseTextGetter.get
          ? responseTextGetter.get.call(xhr)
          : "";
      } catch {
        return "";
      }
    }
    function nativeStatus() {
      return statusGetter && statusGetter.get ? statusGetter.get.call(xhr) : 0;
    }
    function nativeStatusText() {
      return statusTextGetter && statusTextGetter.get
        ? statusTextGetter.get.call(xhr)
        : "";
    }
    function inspect() {
      if (inspected) return inspected;
      // 请求未完成时不缓存,避免把中间态当成最终结果。
      if (xhr.readyState !== 4) {
        return {
          status: nativeStatus(),
          statusText: nativeStatusText(),
          text: "",
        };
      }
      var text = nativeText();
      var body = text ? parseJson(text) : null;
      if (isSessionAuthFailure(nativeStatus(), body)) {
        inspected = {
          status: 200,
          statusText: "OK",
          text: JSON.stringify(sessionOnlyBody(kind, method)),
        };
      } else {
        inspected = {
          status: nativeStatus(),
          statusText: nativeStatusText(),
          text: text,
        };
      }
      return inspected;
    }
    Object.defineProperties(xhr, {
      status: {
        configurable: true,
        get: function () {
          return inspect().status;
        },
      },
      statusText: {
        configurable: true,
        get: function () {
          return inspect().statusText;
        },
      },
      responseText: {
        configurable: true,
        get: function () {
          return inspect().text;
        },
      },
      response: {
        configurable: true,
        get: function () {
          var result = inspect();
          return xhr.responseType === "json"
            ? parseJson(result.text)
            : result.text;
        },
      },
    });
  }

  function installRefreshTransform(xhr: XMLHttpRequest) {
    let cached: string | null = null;
    function transformedText() {
      if (cached !== null) return cached;
      var raw = "";
      try {
        if (
          xhr.responseType === "json" &&
          responseGetter &&
          responseGetter.get
        ) {
          var nativeJson = responseGetter.get.call(xhr);
          raw = nativeJson == null ? "" : JSON.stringify(nativeJson);
        } else {
          raw =
            responseTextGetter && responseTextGetter.get
              ? responseTextGetter.get.call(xhr)
              : "";
        }
      } catch {
        return "";
      }
      if (!raw) return raw;
      var body = parseJson(raw);
      if (body && body.success === true && validUser(body.data, login.userId)) {
        login.user = body.data;
        shadowUser = JSON.stringify(body.data);
        {
          try {
            sessionSet(login);
          } catch {}
        }
        cached = JSON.stringify(createAuthBundle(body.data));
      } else {
        deactivateLogin();
        cached = raw;
      }
      return cached;
    }
    Object.defineProperty(xhr, "responseText", {
      configurable: true,
      get: transformedText,
    });
    Object.defineProperty(xhr, "response", {
      configurable: true,
      get: function () {
        var text = transformedText();
        if (xhr.responseType === "json") return parseJson(text);
        return text;
      },
    });
    nativeXhrAddListener.call(xhr, "loadend", transformedText, { once: true });
  }

  xhrProto.send = function (body) {
    var state = xhrState.get(this);
    if (!loginEnabled) return nativeXhrSend.call(this, body);
    if (!state || !state.api) return nativeXhrSend.call(this, body);
    if (state.blocked) {
      syntheticXhr(
        this,
        403,
        {
          success: false,
          message: "囤囤鼠 PAT 免登模式禁止旋转 AccessToken",
        },
        "Forbidden",
      );
      return;
    }
    if (state.sessionOnly) {
      nativeXhrSetHeader.call(
        this,
        "Authorization",
        "Bearer " + login.accessToken,
      );
      nativeXhrSetHeader.call(this, "New-Api-User", login.userId);
      installSessionOnlyGuard(this, state.sessionOnly, state.method ?? "GET");
      return nativeXhrSend.call(this, body);
    }
    if (state.logout) {
      deactivateLogin();
      return nativeXhrSend.call(this, body);
    }
    if (state.refresh) {
      nativeXhrOpen.call(this, "GET", location.origin + "/api/user/self", true);
      nativeXhrSetHeader.call(
        this,
        "Authorization",
        "Bearer " + login.accessToken,
      );
      nativeXhrSetHeader.call(this, "New-Api-User", login.userId);
      nativeXhrSetHeader.call(this, "Cache-Control", "no-store");
      installRefreshTransform(this);
      return nativeXhrSend.call(this, null);
    }
    nativeXhrSetHeader.call(
      this,
      "Authorization",
      "Bearer " + login.accessToken,
    );
    nativeXhrSetHeader.call(this, "New-Api-User", login.userId);
    return nativeXhrSend.call(this, body);
  };

  function exitLogin() {
    deactivateLogin();
    (async function () {
      try {
        await clearServerLogin();
      } catch {}
      // 旧版登录页是 /login;新版会把该兼容路径重定向到 /sign-in。
      location.replace("/login");
    })();
  }

  // 合并脚本下,免登状态由页面小胶囊按钮呈现:先展示「注入免登拦截…」步骤,
  // 再切为「免登中(用户名)」,点击后 confirm 确认再退出。
  if (ui) {
    ui.progress("注入免登拦截…", 80);
    setTimeout(function () {
      if (loginEnabled) ui.activate(login.user, exitLogin);
    }, 0);
  }
}
