import { EventEmitter } from "node:events";
import type { Browser, BrowserContext, BrowserServer, Page, Route } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserHeaders, type BrowserStatus } from "../shared/browser.ts";
import type { ApplicationLog } from "../shared/logs.ts";
import { browser, browserManager } from "./browser.ts";
import { validateBrowserUrl } from "./browser-url.ts";
import { subscribeLogs } from "./logging.ts";

const { launchServer, connect, buildLaunchOptions, guardBrowser, licenseErrorFrom, lookup, fetchMock } = vi.hoisted(() => ({
  launchServer: vi.fn(), connect: vi.fn(), buildLaunchOptions: vi.fn(), guardBrowser: vi.fn(),
  licenseErrorFrom: vi.fn(),
  lookup: vi.fn(), fetchMock: vi.fn(),
}));

vi.mock("playwright-core", () => ({ chromium: { launchServer, connect } }));
vi.mock("cloakbrowser", () => ({
  buildLaunchOptions,
  guardBrowser,
  licenseErrorFrom,
  CloakBrowserLicenseError: class CloakBrowserLicenseError extends Error {},
}));
vi.mock("node:dns/promises", () => ({ lookup }));

const traceUrl = "https://www.cloudflare.com/cdn-cgi/trace";
const trace = "ip=203.0.113.7\nuag=Mozilla/5.0 CloakBrowser\n";
let page: Page;
let context: BrowserContext;
let browserProcess: EventEmitter & { pid: number; exitCode: null; signalCode: null };
let server: EventEmitter & BrowserServer;
let browserInstance: EventEmitter & Browser;
let serverPid: number;
let routeHandler: ((route: Route) => Promise<void>) | undefined;
let currentUrl: string;
let pageTitle: string;
let history: string[];
let historyIndex: number;
let entries: ApplicationLog[];
let unsubscribe: () => void;

function fakePage(): Page {
  const frame = { url: () => currentUrl };
  const pageInstance = Object.assign(new EventEmitter(), {
    url: () => currentUrl,
    title: async () => pageTitle,
    mainFrame: () => frame,
    goto: vi.fn(async (url: string) => {
      history.splice(++historyIndex, Infinity, url);
      currentUrl = url;
      pageInstance.emit("framenavigated", frame);
      return {};
    }),
    goBack: vi.fn(async () => {
      if (historyIndex <= 0) return null;
      currentUrl = history[--historyIndex];
      pageInstance.emit("framenavigated", frame);
      return {};
    }),
    goForward: vi.fn(async () => {
      if (historyIndex + 1 >= history.length) return null;
      currentUrl = history[++historyIndex];
      pageInstance.emit("framenavigated", frame);
      return {};
    }),
    reload: vi.fn(async () => {
      pageInstance.emit("framenavigated", frame);
      return {};
    }),
    screenshot: vi.fn(async () => Buffer.from("jpeg")),
    mouse: { click: vi.fn(), move: vi.fn(), wheel: vi.fn() },
    keyboard: { press: vi.fn(), insertText: vi.fn() },
    locator: vi.fn(() => ({ innerText: async () => trace })),
    evaluate: vi.fn(async () => "Mozilla/5.0 CloakBrowser"),
  });
  return pageInstance as unknown as Page;
}

function fakeContext(): BrowserContext {
  return Object.assign(new EventEmitter(), {
    route: vi.fn(async (_pattern: string, handler: (route: Route) => Promise<void>) => { routeHandler = handler; }),
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => undefined),
  }) as unknown as BrowserContext;
}

function fakeBrowser(): EventEmitter & Browser {
  const instance = Object.assign(new EventEmitter(), {
    newContext: vi.fn(async () => context),
    close: vi.fn(async () => { instance.emit("disconnected"); }),
  });
  return instance as unknown as EventEmitter & Browser;
}

function fakeServer(): EventEmitter & BrowserServer {
  browserProcess = Object.assign(new EventEmitter(), { pid: serverPid, exitCode: null, signalCode: null });
  const instance = Object.assign(new EventEmitter(), {
    process: () => browserProcess,
    wsEndpoint: () => "ws://127.0.0.1:40000/playwright",
    close: vi.fn(async () => { instance.emit("close"); }),
    kill: vi.fn(async () => { instance.emit("close"); }),
  });
  return instance as unknown as EventEmitter & BrowserServer;
}

beforeEach(() => {
  serverPid = 9_999_999;
  currentUrl = "about:blank";
  pageTitle = "private-title";
  history = [currentUrl];
  historyIndex = 0;
  page = fakePage();
  context = fakeContext();
  browserInstance = fakeBrowser();
  server = fakeServer();
  routeHandler = undefined;
  entries = [];
  unsubscribe = subscribeLogs(entry => entries.push(entry));
  vi.stubEnv("CLOAKBROWSER_LICENSE_KEY", "cb_private-test-key");
  vi.stubEnv("CLOAKBROWSER_CACHE_DIR", "/tmp/opencode/tuntunshu-cloak-test");
  vi.stubEnv("TTS_BROWSER_IDLE_MS", "60000");
  vi.stubEnv("TTS_LOG_LEVEL", "debug");
  vi.stubEnv("AUTH_KEY", "private-admin-key");
  vi.stubEnv("DATABASE_DSN", "postgres://private-user:private-password@db/private");
  vi.stubEnv("HTTP_PROXY", "http://private-proxy");
  lookup.mockResolvedValue([{ address: "1.1.1.1", family: 4 }]);
  buildLaunchOptions.mockResolvedValue({ executablePath: "/synthetic/cloakbrowser", args: [], env: {} });
  licenseErrorFrom.mockReturnValue(null);
  launchServer.mockResolvedValue(server);
  connect.mockResolvedValue(browserInstance);
  fetchMock.mockResolvedValue(new Response(trace));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await browserManager.stop("shutdown");
  unsubscribe();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function request(route = "", id?: string, body?: object, pageVersion = 0) {
  return browser.request(`/session${route}`, {
    headers: id ? browserHeaders({ sessionId: id, pageVersion }) : {},
    method: route === "" ? (id ? "DELETE" : "GET") : route === "/screenshot" ? "GET" : "POST",
    body: body && JSON.stringify(body),
  });
}

async function start() {
  browserManager.enable();
  const response = await request("/start");
  expect(response.status).toBe(200);
  return (await response.json()).session as BrowserStatus;
}

describe("云端浏览器", () => {
  it("只接受无凭据的 HTTP(S) 公网地址，并检查域名的所有 DNS 结果", async () => {
    for (const url of ["file:///etc/passwd", "data:,test", "javascript:void(0)", "https://user:password@example.com",
      "http://127.0.0.1:4025", "http://169.254.169.254/", "http://[::1]", "https://[fc00::123]", "http://app.localhost."])
      await expect(validateBrowserUrl(url)).rejects.toThrow();
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockResolvedValueOnce([{ address: "1.1.1.1", family: 4 }, { address: "10.1.2.3", family: 4 }]);
    await expect(validateBrowserUrl("https://example.test")).rejects.toThrow("内网");
    lookup.mockRejectedValueOnce(new Error("unavailable"));
    await expect(validateBrowserUrl("https://example.test")).rejects.toThrow("无法解析");
    await expect(validateBrowserUrl("https://example.test")).resolves.toBe("https://example.test/");
  });

  it("按需启动一个 CloakBrowser 会话，隔离进程环境并拒绝过期会话", async () => {
    expect((await request("/start")).status).toBe(503);
    expect(launchServer).not.toHaveBeenCalled();
    const [first, second] = await Promise.all([start(), start()]);
    expect(first.sessionId).toBe(second.sessionId);
    expect(launchServer).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledWith("ws://127.0.0.1:40000/playwright", { timeout: 15_000 });
    expect(guardBrowser).toHaveBeenCalledOnce();
    expect(context.route).toHaveBeenCalledWith("**/*", expect.any(Function));
    expect(buildLaunchOptions).toHaveBeenCalledWith(expect.objectContaining({
      licenseKey: "cb_private-test-key",
      proxy: { server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), bypass: "<-loopback>" },
      args: expect.arrayContaining([
        "--window-size=1440,900", "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ]),
    }));
    const browserEnv = buildLaunchOptions.mock.calls[0][0].launchOptions.env;
    expect(browserEnv).toMatchObject({ HOME: expect.stringContaining("tts-cloakbrowser-"), TMPDIR: expect.stringContaining("tts-cloakbrowser-") });
    for (const key of ["AUTH_KEY", "DATABASE_DSN", "HTTP_PROXY"]) expect(browserEnv).not.toHaveProperty(key);
    expect((await request("/screenshot", "stale")).status).toBe(409);
    expect((await request("", "stale")).status).toBe(409);

    let aborted = false;
    const route = {
      request: () => ({ url: () => "http://127.0.0.1:4025/private" }),
      abort: async () => { aborted = true; },
      continue: vi.fn(),
    } as unknown as Route;
    await routeHandler?.(route);
    expect(aborted).toBe(true);
    expect(route.continue).not.toHaveBeenCalled();
    expect(JSON.stringify(entries)).not.toContain("cb_private-test-key");

    await browserManager.stop("manual");
    expect(context.close).toHaveBeenCalledOnce();
    expect(browserInstance.close).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
    expect((await start()).sessionId).not.toBe(first.sessionId);
  });

  it("没有授权 Key 时返回配置错误且不尝试下载或启动二进制", async () => {
    vi.stubEnv("CLOAKBROWSER_LICENSE_KEY", "");
    browserManager.enable();
    const response = await request("/start");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("CLOAKBROWSER_LICENSE_KEY") });
    expect(buildLaunchOptions).not.toHaveBeenCalled();
    expect(launchServer).not.toHaveBeenCalled();
  });

  it("识别授权服务写入的并发额度拒绝并返回可理解错误", async () => {
    const denial = new Error("license denied");
    licenseErrorFrom.mockReturnValueOnce(denial);
    buildLaunchOptions.mockResolvedValueOnce({
      executablePath: "/synthetic/cloakbrowser", args: [],
      env: { CLOAKBROWSER_LICENSE_STATUS_FILE: "/private/license-status.json" },
    });
    connect.mockRejectedValueOnce(new Error("browser server closed"));
    browserManager.enable();
    const response = await request("/start");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("授权失败或会话额度") });
    expect(licenseErrorFrom).toHaveBeenCalledWith(expect.any(Error), "/private/license-status.json");
    expect(JSON.stringify(entries)).not.toContain("license-status.json");
  });

  it("启动尚未完成时停止会等待并清理刚创建的进程", async () => {
    let resolveLaunch!: (value: BrowserServer) => void;
    launchServer.mockImplementationOnce(() => new Promise<BrowserServer>(resolve => { resolveLaunch = resolve; }));
    browserManager.enable();
    const starting = browserManager.start();
    await vi.waitFor(() => expect(launchServer).toHaveBeenCalledOnce());
    const stopping = browserManager.stop("manual");
    resolveLaunch(server);
    await expect(starting).rejects.toThrow();
    await stopping;
    expect(server.close).toHaveBeenCalledOnce();
    expect(entries.filter(entry => entry.event === "session.stopped")).toHaveLength(1);
  });

  it("串行处理导航、历史、输入和截图，日志不包含地址、标题、Key 或输入内容", async () => {
    const { sessionId: id } = await start();
    let version = 0;
    const action = (body: object) => request("/action", id, body, version);
    async function changePage(response: Response) {
      expect(response.status).toBe(200);
      const { session } = await response.json();
      version = session.pageVersion;
      return session as BrowserStatus;
    }
    const first = "https://one.test/private-path?code=private-query";
    const second = "https://two.test/";
    expect((await request("/navigate", id, { url: "https://localhost" })).status).toBe(400);
    await changePage(await request("/navigate", id, { url: first }));
    await changePage(await request("/navigate", id, { url: second }));
    expect(await changePage(await action({ action: "back" }))).toMatchObject({ currentUrl: first, canGoForward: true });
    expect(await changePage(await action({ action: "forward" }))).toMatchObject({ currentUrl: second, canGoBack: true });
    await changePage(await action({ action: "reload" }));
    expect((await action({ action: "click", x: 1440, y: 10 })).status).toBe(400);
    const responses = await Promise.all([
      action({ action: "click", x: 12, y: 34 }), action({ action: "scroll", x: 12, y: 34, deltaY: 123 }),
      action({ action: "key", key: "A", code: "KeyA", modifiers: 8 }), action({ action: "text", text: "private-input" }),
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200]);
    expect(page.mouse.click).toHaveBeenCalledWith(12, 34);
    expect(page.mouse.wheel).toHaveBeenCalledWith(0, 123);
    expect(page.keyboard.press).toHaveBeenCalledWith("Shift+A");
    expect(page.keyboard.insertText).toHaveBeenCalledWith("private-input");

    const screenshot = await request("/screenshot", id, undefined, version);
    expect(screenshot.headers.get("content-type")).toBe("image/jpeg");
    expect(screenshot.headers.get("cache-control")).toBe("no-store");
    expect(await screenshot.text()).toBe("jpeg");
    expect(entries.some(entry => entry.event === "operation.text" && entry.browser_session_id === id)).toBe(true);
    expect(JSON.stringify(entries)).not.toMatch(/private-|one\.test|two\.test|KeyA|cb_private-test-key/);
  });

  it("页面版本变化使过期截图和输入失效", async () => {
    const { sessionId: id } = await start();
    const current = await request("/navigate", id, { url: "https://example.test" });
    expect((await current.json()).session.pageVersion).toBe(1);
    expect((await request("/screenshot", id, undefined, 0)).status).toBe(409);
    expect((await request("/action", id, { action: "text", text: "stale-input" }, 0)).status).toBe(409);
    expect(page.keyboard.insertText).not.toHaveBeenCalled();
  });

  it.each([true, false])("新会话出口检测比较出口 IP 和 User-Agent：%s", async same => {
    const { sessionId: id } = await start();
    if (!same) fetchMock.mockResolvedValueOnce(new Response("ip=192.0.2.1\nuag=Other-Agent"));
    const response = await request("/network-check", id);
    expect(await response.json()).toMatchObject({ session: { networkCheck: { sameIp: same, sameUserAgent: same } } });
    expect(fetchMock).toHaveBeenCalledWith(traceUrl, expect.objectContaining({
      headers: { "User-Agent": "Mozilla/5.0 CloakBrowser" }, credentials: "omit", redirect: "error",
    }));
    expect((await request("/network-check", id)).status).toBe(409);
    expect(JSON.stringify(entries)).not.toMatch(/203\.0\.113|192\.0\.2|Mozilla|network\.checked.*ip/);
  });

  it("浏览器断开后清理会话，可重新启动", async () => {
    const previous = await start();
    browserInstance.emit("disconnected");
    await browserManager.stop();
    expect(server.close).toHaveBeenCalledOnce();
    expect(await (await request()).json()).toMatchObject({ session: null });
    const next = await start();
    expect(next.sessionId).not.toBe(previous.sessionId);
  });

  it("浏览器子进程异常时只记录系统错误码并释放会话", async () => {
    const { sessionId } = await start();
    const error = Object.assign(new Error("secret browser launch detail"), { code: "EIO", errno: -5 });
    browserProcess.emit("error", error);
    await browserManager.stop();
    expect(entries.find(entry => entry.event === "process.error")).toMatchObject({
      browser_session_id: sessionId, context: { code: "EIO", errno: -5 },
    });
    expect(JSON.stringify(entries)).not.toContain("secret browser launch detail");
    expect(server.close).toHaveBeenCalledOnce();
  });

  it.runIf(process.platform === "linux")("浏览器进程树达到 RSS 阈值时结束会话", async () => {
    serverPid = process.pid;
    server = fakeServer();
    launchServer.mockResolvedValueOnce(server);
    vi.stubEnv("TTS_BROWSER_RSS_LIMIT_MB", "1");
    browserManager.enable();
    const response = await request("/start");
    expect([200, 409]).toContain(response.status);
    await vi.waitFor(() => expect(entries.some(entry => entry.event === "process.memory_limit")).toBe(true));
    expect(entries.find(entry => entry.event === "process.memory_limit")?.context).toMatchObject({
      measuredMemoryKb: expect.any(Number), memorySource: expect.stringMatching(/^(cgroup|process_rss)$/),
    });
    await browserManager.stop();
    expect(entries.some(entry => entry.event === "session.stopped" && entry.context.reason === "memory_limit")).toBe(true);
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("状态和画面轮询不延长空闲期限", async () => {
    vi.useFakeTimers();
    const { sessionId } = await start();
    await vi.advanceTimersByTimeAsync(59_000);
    expect((await request()).status).toBe(200);
    expect((await request("/screenshot", sessionId)).status).toBe(200);
    await vi.advanceTimersByTimeAsync(1_000);
    await browserManager.stop();
    expect(entries.some(entry => entry.event === "session.stopped" && entry.context.reason === "idle")).toBe(true);
    expect(await (await request()).json()).toEqual({ session: null });
  });
});
