import { EventEmitter } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserHeaders, type BrowserStatus } from "../shared/browser.ts";
import type { ApplicationLog } from "../shared/logs.ts";
import { browser, browserManager } from "./browser.ts";
import { validateBrowserUrl } from "./browser-url.ts";
import { subscribeLogs } from "./logging.ts";
import { FIXED_USER_AGENT } from "./request-headers.ts";

const { spawn, lookup } = vi.hoisted(() => ({ spawn: vi.fn(), lookup: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("node:dns/promises", () => ({ lookup }));

const trace = `ip=203.0.113.7\nuag=${FIXED_USER_AGENT}\n`;
type Command = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };

// Exercise the real CDP transport, session manager and HTTP handlers without
// launching a browser, resolving domains or contacting a diagnostic service.
class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = Socket.OPEN;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  messages: Command[] = [];
  history = ["about:blank"];
  currentIndex = 0;
  pause?: string;
  redirect?: string;

  constructor(url: string, options: { headers: { Authorization: string } }) {
    expect(url).toBe("ws://127.0.0.1:30001/devtools/browser");
    expect(options.headers.Authorization).toBe(`Bearer ${env.OBSCURA_CDP_TOKEN}`);
    Socket.current = this;
    queueMicrotask(() => this.onopen?.());
  }

  receive(data: object) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  close() { this.onclose?.(); }

  send(data: string) {
    const command: Command = JSON.parse(data);
    this.messages.push(command);
    const { id, method, params } = command;
    if (method === this.pause) return;
    let result: object = {};
    if (method === "Target.createTarget") result = { targetId: "main" };
    if (method === "Target.attachToTarget") result = { sessionId: "page" };
    if (method === "Page.navigate") this.history.splice(++this.currentIndex, Infinity, this.redirect ?? String(params.url));
    if (method === "Page.getNavigationHistory") result = {
      currentIndex: this.currentIndex, entries: this.history.map((url, id) => ({ id, url, title: "private-title" })),
    };
    if (method === "Page.captureScreenshot") result = { data: Buffer.from("jpeg").toString("base64") };
    if (method === "Runtime.evaluate") {
      if (params.expression === "history.back()") this.currentIndex--;
      else if (params.expression === "history.forward()") this.currentIndex++;
      else result = { result: { value: trace } };
    }
    if (method === "Page.navigate" || method === "Page.reload" ||
      (method === "Runtime.evaluate" && String(params.expression).startsWith("history."))) {
      this.receive({ method: "Page.frameNavigated", sessionId: "page", params: { frame: { url: this.history[this.currentIndex] } } });
    }
    this.receive({ id, result });
  }
}

let pid: number;
let directory: string;
let env: Record<string, string>;
let entries: ApplicationLog[];
let unsubscribe: () => void;
let child: ReturnType<typeof fakeProcess>;
function fakeProcess() {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), pid, exitCode: null, signalCode: null,
    kill: vi.fn((signal: string) => queueMicrotask(() => proc.emit("exit", null, signal))),
  });
  return proc;
}

beforeEach(() => {
  pid = 9999999;
  entries = [];
  unsubscribe = subscribeLogs(entry => entries.push(entry));
  vi.stubEnv("TTS_LOG_LEVEL", "debug");
  vi.stubEnv("TTS_BROWSER_IDLE_MS", "60000");
  vi.stubEnv("OBSCURA_BIN", "synthetic-obscura");
  vi.stubEnv("OBSCURA_FONT_DIR", "/opt/synthetic-fonts");
  vi.stubEnv("OBSCURA_ALLOW_PRIVATE_NETWORK", "1");
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(trace)));
  lookup.mockResolvedValue([{ address: "1.1.1.1" }]);
  spawn.mockImplementation((_file, args: string[], options) => {
    env = options.env;
    const ready = args[args.indexOf("--ready-file") + 1];
    directory = dirname(ready);
    child = fakeProcess();
    writeFileSync(ready, JSON.stringify({ pid: child.pid, host: "127.0.0.1", port: 30001, websocket_path: "/devtools/browser" }));
    return child;
  });
});

afterEach(async () => {
  vi.useRealTimers();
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
  it("导航只接受无凭据的 HTTP(S) 公网地址，检查所有 DNS 结果", async () => {
    for (const url of ["file:///etc/passwd", "data:,test", "javascript:void(0)", "https://user:password@example.com",
      "http://127.0.0.1:4025", "http://169.254.169.254/", "http://[::1]", "https://[fc00::123]", "http://app.localhost."])
      await expect(validateBrowserUrl(url)).rejects.toThrow();
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockResolvedValueOnce([{ address: "1.1.1.1" }, { address: "10.1.2.3" }]);
    await expect(validateBrowserUrl("https://example.test")).rejects.toThrow("内网");
    lookup.mockRejectedValueOnce(new Error("unavailable"));
    await expect(validateBrowserUrl("https://example.test")).rejects.toThrow("无法解析");
    await expect(validateBrowserUrl("https://example.test")).resolves.toBe("https://example.test/");
  });

  it("仅按需启动一个隔离进程，拒绝过期会话，停止时清理工作目录", async () => {
    expect((await request("/start")).status).toBe(503);
    expect(spawn).not.toHaveBeenCalled();
    const [a, b] = await Promise.all([start(), start()]);
    expect(a.sessionId).toBe(b.sessionId);
    const socket = Socket.current;
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0][1]).toEqual(expect.arrayContaining([
      "--host", "127.0.0.1", "--max-connections", "1", FIXED_USER_AGENT, "--font-dir", "/opt/synthetic-fonts",
    ]));
    expect(spawn.mock.calls[0][2].cwd).toBe(directory);
    expect(env.HOME).toBe(directory);
    expect(env.OBSCURA_NETWORK_BODY_BUFFER_ENTRIES).toBe("0");
    expect(env.OBSCURA_CDP_TOKEN.length).toBeGreaterThanOrEqual(32);
    for (const key of ["AUTH_KEY", "DATABASE_DSN", "OBSCURA_ALLOW_PRIVATE_NETWORK", "HTTP_PROXY"]) expect(env).not.toHaveProperty(key);
    expect(socket.messages).toContainEqual(expect.objectContaining({ method: "Emulation.setUserAgentOverride", params: { userAgent: FIXED_USER_AGENT } }));
    expect((await request("/screenshot", "stale")).status).toBe(409);
    expect((await request("", "stale")).status).toBe(409);
    expect((await browser.request("/session", { method: "DELETE" })).status).toBe(409);
    const token = env.OBSCURA_CDP_TOKEN;
    child.stderr.emit("data", Buffer.from("private-stderr"));
    expect((await request("", a.sessionId)).status).toBe(200);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(existsSync(directory)).toBe(false);
    expect(JSON.stringify(entries)).not.toContain("private-stderr");
    expect(JSON.stringify(entries)).not.toContain(token);
    expect((await start()).sessionId).not.toBe(a.sessionId);
    expect(env.OBSCURA_CDP_TOKEN).not.toBe(token);
  });

  it("串行处理导航、历史和输入，日志仅包含操作类别", async () => {
    const { sessionId: id } = await start();
    const socket = Socket.current;
    const first = "https://one.test/private-path?code=private-query";
    const second = "https://two.test/";
    let pageVersion = 0;
    const action = (body: object) => request("/action", id, body, pageVersion);
    async function changePage(response: Response) {
      expect(response.status).toBe(200);
      const { session } = await response.json();
      expect(session.pageVersion).toBe(++pageVersion);
      return session;
    }
    expect((await request("/navigate", id, { url: "https://localhost" })).status).toBe(400);
    for (const url of [first, second]) await changePage(await request("/navigate", id, { url }));
    expect(await changePage(await action({ action: "back" }))).toMatchObject({ currentUrl: first, canGoForward: true });
    expect(await changePage(await action({ action: "forward" }))).toMatchObject({ currentUrl: second, canGoBack: true });
    await changePage(await action({ action: "reload" }));
    expect((await action({ action: "click", x: 1024, y: 10 })).status).toBe(400);
    const input = await Promise.all([
      action({ action: "click", x: 12, y: 34 }), action({ action: "scroll", x: 12, y: 34, deltaY: 123 }),
      action({ action: "key", key: "A", code: "KeyA", modifiers: 8 }), action({ action: "text", text: "private-input" }),
    ]);
    expect(input.map(response => response.status)).toEqual([200, 200, 200, 200]);
    expect(socket.messages.filter(m => m.method.startsWith("Input.")).map(m => m.params)).toMatchObject([
      { type: "mousePressed", x: 12, y: 34 }, { type: "mouseReleased" }, { type: "mouseWheel", deltaY: 123 },
      { type: "keyDown", text: "A", modifiers: 8 }, { type: "keyUp" }, { text: "private-input" },
    ]);
    const response = await request("/screenshot", id, undefined, pageVersion);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("jpeg");
    expect(entries.some(entry => entry.event === "operation.text" && entry.browser_session_id === id)).toBe(true);
    expect(JSON.stringify(entries)).not.toMatch(/private-|one\.test|two\.test|KeyA/);
  });

  it("页面切换使在途截图和排队输入失效，子框架加载保留主画面版本", async () => {
    const { sessionId: id } = await start();
    const socket = Socket.current;
    socket.receive({ method: "Page.frameNavigated", sessionId: "page", params: { frame: { parentId: "root", url: "https://frame.test/" } } });
    expect((await request("/screenshot", id)).status).toBe(200);
    socket.pause = "Page.captureScreenshot";
    const image = request("/screenshot", id);
    await vi.waitFor(() => expect(socket.messages.filter(m => m.method === "Page.captureScreenshot")).toHaveLength(2));
    const command = socket.messages.at(-1)!;
    const input = request("/action", id, { action: "text", text: "private-text" });
    socket.receive({ method: "Page.frameNavigated", sessionId: "page", params: { frame: { url: "https://new.test/" } } });
    socket.receive({ id: command.id, result: { data: Buffer.from("jpeg").toString("base64") } });
    expect((await image).status).toBe(409);
    expect((await input).status).toBe(409);
    expect(socket.messages.some(message => message.method === "Input.insertText")).toBe(false);
    socket.pause = undefined;
    socket.receive({ method: "Page.navigatedWithinDocument", sessionId: "page", params: { url: "https://new.test/#next" } });
    expect((await request("/screenshot", id, undefined, 1)).status).toBe(409);
    expect((await browser.request("/session/screenshot", { headers: { "X-TTS-Browser-Session": id } })).status).toBe(409);
    expect((await request("/screenshot", id, undefined, 2)).status).toBe(200);
    expect(JSON.stringify(entries)).not.toContain("private-text");
  });

  it("导航等待期间仍处理文档拦截和弹窗", async () => {
    const { sessionId: id } = await start();
    const socket = Socket.current;
    socket.pause = "Page.navigate";
    const navigation = request("/navigate", id, { url: "https://example.test" });
    await vi.waitFor(() => expect(socket.messages.at(-1)?.method).toBe("Page.navigate"));
    const command = socket.messages.at(-1)!;
    for (const [requestId, url] of [["1", "http://localhost/"], ["2", "https://example.test/"]]) {
      socket.receive({ method: "Fetch.requestPaused", sessionId: "page", params: { requestId, request: { url } } });
    }
    socket.receive({ method: "Target.targetCreated", params: { targetInfo: { type: "page", targetId: "popup" } } });
    await vi.waitFor(() => expect(socket.messages.map(m => m.method)).toEqual(expect.arrayContaining([
      "Fetch.failRequest", "Fetch.continueRequest", "Target.closeTarget",
    ])));
    expect(socket.messages.find(m => m.method === "Fetch.failRequest")?.params.requestId).toBe("1");
    expect(socket.messages.find(m => m.method === "Fetch.continueRequest")?.params.requestId).toBe("2");
    socket.receive({ id: command.id, result: { errorText: "private-site-error" } });
    const response = await navigation;
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("private-site-error");
  });

  it.each([true, false])("新会话出口检测（IP、UA 一致：%s），日志只保留比较结果", async same => {
    const { sessionId: id } = await start();
    if (!same) vi.mocked(fetch).mockResolvedValueOnce(new Response("ip=192.0.2.1\nuag=other"));
    const result = await request("/network-check", id);
    expect(await result.json()).toMatchObject({ session: { networkCheck: { sameIp: same, sameUserAgent: same } } });
    expect(fetch).toHaveBeenCalledWith("https://www.cloudflare.com/cdn-cgi/trace", expect.objectContaining({
      headers: { "User-Agent": FIXED_USER_AGENT }, credentials: "omit", redirect: "error",
    }));
    expect((await request("/network-check", id)).status).toBe(409);
    expect(JSON.stringify(entries)).not.toMatch(/203\.0\.113|192\.0\.2|Mozilla/);
  });

  it("出口检测遇到异常跳转时停止读取，避免将其他页面作为检测结果", async () => {
    const { sessionId } = await start();
    Socket.current.redirect = "https://other.test/private-redirect";
    const result = await request("/network-check", sessionId);
    expect(result.status).toBe(502);
    expect(Socket.current.messages.some(command => command.method === "Runtime.evaluate")).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect((await (await request()).json()).session).not.toHaveProperty("networkCheck");
    expect(JSON.stringify(entries)).not.toMatch(/private-redirect|network\.checked/);
  });

  it("停止可取消启动，异常断开后可以重启", async () => {
    browserManager.enable();
    const pending = browserManager.start();
    const failure = expect(pending).rejects.toThrow();
    await browserManager.stop();
    await failure;
    expect(spawn).not.toHaveBeenCalled();
    const session = await start();
    const first = directory;
    Socket.current.close();
    await browserManager.stop();
    expect(existsSync(first)).toBe(false);
    expect((await start()).sessionId).not.toBe(session.sessionId);
  });

  it("进程未就绪就退出时立即结束启动，清理目录并允许重试", async () => {
    browserManager.enable();
    spawn.mockImplementationOnce((_binary, _args, options) => {
      directory = options.cwd;
      child = fakeProcess();
      queueMicrotask(() => {
        Object.assign(child, { exitCode: 1 });
        child.emit("exit", 1, null);
      });
      return child;
    });
    expect((await request("/start")).status).toBe(503);
    expect(existsSync(directory)).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
    expect(entries.filter(entry => entry.event === "process.exit")).toMatchObject([
      { level: "warn", context: { code: 1 } },
    ]);
    expect(entries.filter(entry => entry.event === "session.stopped")).toHaveLength(1);
    await start();
  });

  it("记录 Obscura 创建失败的系统错误码且不记录原始错误消息", async () => {
    browserManager.enable();
    spawn.mockImplementationOnce((_binary, _args, options) => {
      directory = options.cwd;
      child = fakeProcess();
      queueMicrotask(() => {
        const error = Object.assign(new Error("spawn synthetic-obscura ENOENT"), {
          code: "ENOENT", errno: -2, syscall: "spawn synthetic-obscura",
        });
        child.emit("error", error);
      });
      return child;
    });
    expect((await request("/start")).status).toBe(503);
    expect(entries.find(entry => entry.event === "process.error")).toMatchObject({
      context: { code: "ENOENT", errno: -2, syscall: "spawn synthetic-obscura" },
    });
    expect(JSON.stringify(entries)).not.toContain("synthetic-obscura ENOENT");
    expect(existsSync(directory)).toBe(false);
    await start();
  });

  it("意外退出时取消在途和排队的操作，新会话不受旧进程回调影响", async () => {
    const { sessionId: id } = await start();
    const previous = Socket.current;
    previous.pause = "Page.navigate";
    const navigation = request("/navigate", id, { url: "https://example.test/" });
    const queued = request("/action", id, { action: "text", text: "private-text" });
    await vi.waitFor(() => expect(previous.messages.at(-1)?.method).toBe("Page.navigate"));
    Object.assign(child, { signalCode: "SIGKILL" });
    child.emit("exit", null, "SIGKILL");
    expect((await navigation).status).toBe(409);
    expect((await queued).status).toBe(409);
    await browserManager.stop();
    expect(existsSync(directory)).toBe(false);
    expect(previous.messages.some(command => command.method.startsWith("Input."))).toBe(false);
    const next = await start();
    previous.close();
    expect(await (await request()).json()).toMatchObject({ session: { sessionId: next.sessionId } });
    expect(entries).toContainEqual(expect.objectContaining({ event: "process.exit", level: "warn", browser_session_id: id }));
    expect(JSON.stringify(entries)).not.toContain("private-text");
  });

  it("CDP 超时会终止进程并拒绝剩余的输入", async () => {
    const { sessionId: id } = await start();
    vi.useFakeTimers();
    const socket = Socket.current;
    socket.pause = "Page.captureScreenshot";
    const image = request("/screenshot", id);
    const text = request("/action", id, { action: "text", text: "discard" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await image).status).toBe(502);
    expect((await text).status).toBe(409);
    expect(socket.messages.some(command => command.method === "Input.insertText")).toBe(false);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(entries.some(row => row.context.reason === "cdp_timeout")).toBe(true);
  });

  it.runIf(process.platform === "linux")("RSS 达到保护阈值时仅停止浏览器，清理临时目录", async () => {
    // The mocked child reports the test runner's readable /proc metrics.
    pid = process.pid;
    vi.stubEnv("TTS_BROWSER_RSS_LIMIT_MB", "1");
    browserManager.enable();
    // Keep the process in the pre-ready phase to cover initialization spikes.
    spawn.mockImplementationOnce((_binary, _args, options) => {
      directory = options.cwd;
      child = fakeProcess();
      return child;
    });
    expect((await request("/start")).status).toBe(503);
    const sample = entries.find(row => row.event === "process.memory_limit")!.context;
    expect(sample.peakCombinedRssKb).toBe(Number(sample.rssKb) + Number(sample.nodeRssKb));
    await browserManager.stop();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(entries.some(row => row.event === "session.stopped" && row.context.reason === "memory_limit")).toBe(true);
    expect(existsSync(directory)).toBe(false);
  });

  it("状态和截图轮询不延长空闲期限", async () => {
    vi.useFakeTimers();
    const { sessionId } = await start();
    await vi.advanceTimersByTimeAsync(59_000);
    expect((await request()).status).toBe(200);
    expect((await request("/screenshot", sessionId)).status).toBe(200);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(entries.some(row => row.context.reason === "idle")).toBe(true);
    await browserManager.stop();
    expect(await (await request()).json()).toEqual({ session: null });
  });
});
