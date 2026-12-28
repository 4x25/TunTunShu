import { afterEach, expect, test, vi } from "vitest";
import { scriptUrl } from "../shared/script.ts";
import type { ApplicationLog } from "../shared/logs.ts";
import { createApp } from "./app.ts";
import { clientAssets } from "./document.ts";
import { subscribeLogs } from "./logging.ts";

const query = vi.hoisted(() => vi.fn());
vi.mock("./db/client.ts", () => ({ database: () => query }));
vi.mock("./env.ts", () => ({ readEnv: () => ({ AUTH_KEY: "test-admin" }) }));

const upstreamFetch = vi.fn<typeof fetch>();

function app(dev = false) {
  vi.stubEnv("AUTH_KEY", "test-admin");
  vi.stubGlobal("fetch", upstreamFetch);
  return createApp(
    dev ? { script: "/src/client/index.tsx", styles: [], dev } : clientAssets({
      "src/client/index.tsx": {
        isEntry: true,
        file: "assets/index-a123.js",
        css: ["assets/index-b456.css"],
      },
    }),
    async () => "console.log('synthetic-userscript');",
  );
}

afterEach(() => {
  query.mockReset();
  upstreamFetch.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("管理模型接口优先于网关端点匹配，整个 /api 命名空间保留管理鉴权", async () => {
  const server = app();
  expect((await server.request("/api/models")).status).toBe(401);
  expect((await server.request("/api/models", {
    headers: { Authorization: "Bearer synthetic-upstream-key" },
  })).status).toBe(401);
  expect(query).not.toHaveBeenCalled();

  const models = [{ id: "9223372036854775806", name: "mapped-model", enabled: true }];
  query.mockResolvedValueOnce(models);
  const headers = { Authorization: "Bearer test-admin" };
  const response = await server.request("/api/models", { headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(models);
  expect(response.headers.get("x-request-id")).toBeNull();
  expect(response.headers.get("access-control-allow-origin")).toBeNull();

  const missing = await server.request("/api/videos/missing", { headers });
  expect(missing.status).toBe(404);
  expect(await missing.text()).toBe("404 Not Found");
  expect(upstreamFetch).not.toHaveBeenCalled();
});

test("站点列表和详情需要管理鉴权，非法请求头在读写数据库或访问上游前被拒绝", async () => {
  const server = app();
  expect((await server.request("/api/sites?includeRequestHeaders=true")).status).toBe(401);
  expect((await server.request("/api/sites/1")).status).toBe(401);
  const headers = { Authorization: "Bearer test-admin", "Content-Type": "application/json" };
  for (const requestHeaders of [null, [], { "X-Key": 1 }, { "bad name": "v" }, { X: "a", x: "b" },
    { "X-Key": "test\r\nInjected: value" }, { "X-Key": "\0" }, { "X-Key": "\u007f" }, { "X-Key": "中文" }]) {
    for (const [method, path] of [["PATCH", "/api/sites/1"], ["POST", "/api/sites"], ["POST", "/api/sites/probe-name"]]) {
      const response = await server.request(path, {
        method, headers, body: JSON.stringify({ origin: "https://site.example", requestHeaders }),
      });
      expect(response.status, `${method} ${path} ${JSON.stringify(requestHeaders)}`).toBe(400);
    }
  }
  expect(query).not.toHaveBeenCalled();
  expect(upstreamFetch).not.toHaveBeenCalled();
});

test("免登只向已鉴权的请求返回所选账号的访问令牌，过期时提示检测账号", async () => {
  const server = app();
  const path = "/api/accounts/23/credentials";
  const headers = { Authorization: "Bearer test-admin" };
  expect((await server.request(path)).status).toBe(401);
  expect(query).not.toHaveBeenCalled();

  const account = { origin: "https://sub.example", site_type: "sub2api", user_id: "7", access_token: "synthetic-access" };
  query.mockResolvedValueOnce([{ ...account, refresh_token: "private-refresh", access_token_expires_at: new Date(Date.now() + 60_000) }]);
  const response = await server.request(path, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual(account);
  expect(query).toHaveBeenCalledTimes(1);

  query.mockResolvedValueOnce([{ ...account, access_token_expires_at: new Date(0) }]);
  const expired = await server.request(path, { headers });
  expect(expired.status).toBe(409);
  expect(await expired.json()).toEqual({ error: expect.stringContaining("检测账号") });
  expect(upstreamFetch).not.toHaveBeenCalled();
});

test("首页、跳转和油猴脚本由主应用处理", async () => {
  const server = app();
  const home = await server.request("/");
  expect(home.status).toBe(200);
  expect(home.headers.get("cache-control")).toBe("no-cache");
  const html = await home.text();
  expect(html).toContain('<script type="module" src="/assets/index-a123.js">');
  expect(html).toContain('<link rel="stylesheet" href="/assets/index-b456.css"');
  expect((await server.request("/login")).headers.get("location")).toBe("/#/login");
  expect((await server.request("/upstream?site=1")).headers.get("location"))
    .toBe("/#/upstream?site=1");
  expect((await server.request("/browser")).headers.get("location")).toBe("/#/browser");
  expect((await server.request("/logs?browserSessionId=123")).headers.get("location"))
    .toBe("/#/logs?browserSessionId=123");
  expect((await server.request("/tuntunshu.user.js")).status).toBe(403);
  const script = await server.request("/tuntunshu.user.js?key=test-admin");
  expect(script.status).toBe(200);
  const scriptText = await script.text();
  expect(scriptText).toContain("synthetic-userscript");
  expect(scriptText).not.toMatch(/^\/\/ @noframes\s*$/m);
  expect((await server.request("/unrelated/path")).status).toBe(404);
  expect(upstreamFetch).not.toHaveBeenCalled();
});

test("管理请求使用服务端请求 ID 和路由模板，任务保留发起请求的关联", async () => {
  const server = app();
  vi.stubEnv("TTS_LOG_LEVEL", "debug");
  const entries: ApplicationLog[] = [];
  const remove = subscribeLogs(row => entries.push(row));
  const headers = { Authorization: "Bearer test-admin", "X-TTS-Request-Id": "private-client-id", Cookie: "private-cookie" };
  try {
    query.mockResolvedValueOnce([]);
    const response = await server.request("/api/tasks/site-check?q=private-query", { method: "POST", headers });
    const requestId = response.headers.get("x-tts-request-id");
    const { taskId } = await response.json();
    expect(requestId).toMatch(/^[\da-f-]{36}$/);
    expect(response.status).toBe(202);
    const progress = await server.request(`/api/tasks/${taskId}`, { headers });
    expect(progress.status).toBe(200);
    expect(progress.headers.get("x-tts-request-id")).not.toBe(requestId);
    expect(entries.filter(entry => entry.task_id === taskId))
      .toMatchObject([{ request_id: requestId, event: "task.started" }, { request_id: requestId, event: "task.completed" }]);
    expect(entries.filter(entry => entry.source === "api")).toMatchObject([
      { level: "info", request_id: requestId, context: { path: "/api/tasks/:kind", status: 202 } },
      { level: "debug", context: { path: "/api/tasks/:id", status: 200 } },
    ]);
    for (const path of ["/api/browser/session", "/api/logs", "/api/logs/stream", "/api/logs/export"])
      expect((await server.request(path)).status).toBe(401);
    const input = await server.request("/api/browser/session/action", {
      method: "POST", headers, body: JSON.stringify({ action: "text", text: "private-typed" }),
    });
    expect(input.status).toBe(409);
    expect(entries.at(-1)).toMatchObject({ level: "warn", context: { status: 409 } });
    await server.request("/tuntunshu.user.js?key=test-admin");
    await server.request("/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ authKey: "private-login" }),
    });
    expect(JSON.stringify(entries)).not.toMatch(/private-|test-admin/);
    expect(upstreamFetch).not.toHaveBeenCalled();
  } finally {
    remove();
  }
});

test("网关日志只记录已注册的供应商和端点，透传响应保留上游请求 ID", async () => {
  const server = app();
  vi.stubEnv("TTS_LOG_LEVEL", "debug");
  const entries: ApplicationLog[] = [];
  const remove = subscribeLogs(row => entries.push(row));
  try {
    upstreamFetch.mockResolvedValueOnce(new Response("private-response", {
      headers: { "x-request-id": "private-upstream", "x-tts-request-id": "private-other" },
    }));
    const response = await server.request("/_/https://private-site.test/private-path?q=private-query", {
      method: "POST", headers: { Authorization: "Bearer private-token" }, body: "private-body",
    });
    expect(response.headers.get("x-request-id")).toBe("private-upstream");
    const id = response.headers.get("x-tts-request-id");
    expect(id).toMatch(/^gw-/);
    expect((await server.request("/private-provider/v1/models")).status).toBe(404);
    expect(entries).toMatchObject([
      { source: "gateway", request_id: id, context: { provider: "_", endpoint: "passthrough", status: 200 } },
      { source: "gateway", level: "warn", context: { endpoint: "models", status: 404 } },
    ]);
    expect(JSON.stringify(entries)).not.toContain("private-");
  } finally {
    remove();
  }
});

test.each([
  ["https://admin.example", "http://admin.example:443"],
  ["https://admin.example:8443", "http://admin.example:8443"],
  ["http://admin.example:4025", "http://admin.example:4025"],
])("脚本 API 和后续更新沿用后台地址 %s", async (origin, serverOrigin) => {
  const install = scriptUrl(origin, "test-admin");
  const response = await app().request(serverOrigin + install.pathname + install.search);
  expect(response.status).toBe(200);
  const script = await response.text();
  expect(script).toContain(`"baseUrl":"${origin}"`);
  expect(script).toMatch(/^\/\/ @connect\s+admin\.example$/m);
  expect(script).toContain(`// @updateURL    ${install}`);
  expect(script).toContain(`// @downloadURL  ${install}`);
});

test("本地开发脚本使用独立标识并保留开发更新地址", async () => {
  const origin = "http://localhost:5173";
  const install = new URL(scriptUrl(origin, "test-admin"));
  install.searchParams.set("dev", "1");
  const response = await app().request(install);
  expect(response.status).toBe(200);
  const script = await response.text();
  expect(script).toContain("// @name         囤囤鼠脚本（本地开发）");
  expect(script).toContain("// @namespace    tuntunshu.development");
  expect(script).toContain(`// @updateURL    ${install}`);
  expect(script).toContain(`// @downloadURL  ${install}`);
  expect(script).toContain(`"baseUrl":"${origin}"`);
});

test("远程安装地址拒绝本地开发脚本标识", async () => {
  const url = new URL(scriptUrl("https://admin.example", "test-admin"));
  url.searchParams.set("dev", "1");
  expect((await app().request(url)).status).toBe(404);
});

test("旧版脚本经 HTTP 反向代理更新时迁移到同主机 HTTPS", async () => {
  const response = await app().request("http://admin.example/tuntunshu.user.js?key=test-admin");
  const script = await response.text();
  expect(script).toContain('"baseUrl":"https://admin.example"');
  const url = scriptUrl("https://admin.example", "test-admin");
  expect(script).toContain(`// @updateURL    ${url}`);
  expect(script).toContain(`// @downloadURL  ${url}`);
});

test.each(["https://other.example", "http://admin.example", "https://admin.example/path"])(
  "脚本安装拒绝不匹配的 origin %s",
  async (origin) => {
    const query = new URLSearchParams({ key: "test-admin", origin });
    const response = await app().request(`https://admin.example/tuntunshu.user.js?${query}`);
    expect(response.status).toBe(400);
  },
);

test.each(["inception", "ifm", "agnes"])("/%s/v1/models 交给网关并提供 CORS", async (provider) => {
  const response = await app().request(`/${provider}/v1/models`);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ object: "list", data: expect.any(Array) });
  expect(response.headers.get("x-request-id")).toMatch(/^gw-/);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect(query).not.toHaveBeenCalled();
  expect(upstreamFetch).not.toHaveBeenCalled();
});

test("自定义上游 URL、凭据和流式响应经过网关适配", async () => {
  const server = app();
  const completion = {
    id: "chatcmpl-synthetic",
    choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  };
  upstreamFetch.mockResolvedValueOnce(Response.json(completion));
  const response = await server.request("/ifm/https://upstream.example/custom/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": "synthetic-upstream-key" },
    body: JSON.stringify({
      model: "IFM/K2-Horizon-375B-A23B",
      messages: [{ role: "developer", content: "Reply hello." }],
      stream: true,
    }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const events = await response.text();
  expect(events).toContain('"content":"hello"');
  expect(events).toContain("data: [DONE]");
  expect(upstreamFetch).toHaveBeenCalledTimes(1);
  const [url, init] = upstreamFetch.mock.calls[0];
  expect(url).toBe("https://upstream.example/custom/chat/completions");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-upstream-key");
  expect(JSON.parse(String(init?.body)).messages).toEqual([{ role: "system", content: "Reply hello." }]);
});

test("预检与结构化错误由网关处理", async () => {
  const server = app();
  const preflight = await server.request("/agnes/v1/images/edits", {
    method: "OPTIONS",
    headers: { Origin: "https://client.example", "Access-Control-Request-Method": "POST" },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  const method = await server.request("/agnes/v1/chat/completions");
  expect(method.status).toBe(405);
  expect(method.headers.get("allow")).toContain("POST");
  expect(await method.json()).toMatchObject({ error: { code: "method_not_allowed" } });
  const unknown = await server.request("/unknown-provider/v1/models");
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({ error: { code: "unknown_provider" } });
  expect(upstreamFetch).not.toHaveBeenCalled();
});

test("/_ 任意路径、文件后缀和 OPTIONS 原样转发", async () => {
  const server = app();
  upstreamFetch.mockResolvedValueOnce(new Response("synthetic-media", {
    status: 206,
    headers: { "content-type": "video/mp4", "content-range": "bytes 0-14/30" },
  }));
  const path = "/_/https://media.example/video.mp4?download=1";
  const response = await server.request(path, { headers: { Range: "bytes=0-14" } });
  expect(response.status).toBe(206);
  expect(await response.text()).toBe("synthetic-media");
  expect(response.headers.get("content-range")).toBe("bytes 0-14/30");
  expect(response.headers.get("content-security-policy")).toBe("sandbox");
  expect(upstreamFetch.mock.calls[0][0]).toBe("https://media.example/video.mp4?download=1");
  expect(new Headers(upstreamFetch.mock.calls[0][1]?.headers).get("range")).toBe("bytes=0-14");

  upstreamFetch.mockResolvedValueOnce(new Response(null, { status: 204, headers: { "x-upstream": "preflight" } }));
  const preflight = await server.request(path, { method: "OPTIONS" });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("x-upstream")).toBe("preflight");
  expect(upstreamFetch.mock.calls[1][1]?.method).toBe("OPTIONS");
});

test("开发客户端脚本仅注入管理页面 HTML 外壳", async () => {
  const server = app(true);
  const home = await server.request("/");
  expect(await home.text()).toContain('<script type="module" src="/@vite/client"></script>');
  const html = "<!doctype html><title>Synthetic upstream</title>";
  upstreamFetch.mockResolvedValueOnce(new Response(html, { headers: { "Content-Type": "text/html" } }));
  const response = await server.request("/_/https://upstream.example/index.html");
  expect(await response.text()).toBe(html);
});

test("透传文档追加独立 sandbox 策略，即使上游允许同源执行", async () => {
  const server = app();
  const html = "<!doctype html><script>localStorage.getItem('tts-auth')</script>";
  upstreamFetch.mockResolvedValueOnce(new Response(html, {
    headers: {
      "Content-Type": "text/html",
      "Content-Security-Policy": "sandbox allow-scripts allow-same-origin",
    },
  }));
  const response = await server.request("/_/https://upstream.example/index.html");
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(html);
  // Each policy is enforced independently; the added one cannot be relaxed upstream.
  expect(response.headers.get("content-security-policy"))
    .toBe("sandbox allow-scripts allow-same-origin, sandbox");
  expect((await server.request("/")).headers.get("content-security-policy")).toBeNull();
});
