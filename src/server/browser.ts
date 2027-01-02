import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildLaunchOptions, CloakBrowserLicenseError, guardBrowser, licenseErrorFrom } from "cloakbrowser";
import { chromium, type Browser, type BrowserContext, type BrowserServer, type Page, type Route } from "playwright-core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { VIEWPORT, type BrowserAction, type BrowserStatus, type NetworkCheck } from "../shared/browser.ts";
import { BrowserError, browserUrl, validateBrowserUrl } from "./browser-url.ts";
import { createBrowserEgressProxy, type BrowserEgressProxy } from "./browser-proxy.ts";
import { logger } from "./logging.ts";

type History = { url: string; title: string }[];
const traceUrl = "https://www.cloudflare.com/cdn-cgi/trace";

function readTrace(value: unknown) {
  const text = typeof value === "string" ? value.slice(0, 4096) : "";
  const ip = /^ip=(.+)$/m.exec(text)?.[1]?.trim();
  const agent = /^uag=(.+)$/m.exec(text)?.[1]?.trim();
  if (!ip || !isIP(ip) || !agent) throw new BrowserError("未取得出口 IP 或 User-Agent，请稍后重试", 502);
  return { ip, agent };
}

async function processTreeMemory(rootPid: number) {
  const visited = new Set<number>();
  let rssKb = 0;
  let peakKb = 0;
  async function visit(pid: number): Promise<void> {
    if (visited.has(pid)) return;
    visited.add(pid);
    const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
    if (!status) return;
    rssKb += Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]) || 0;
    peakKb += Number(/^VmHWM:\s+(\d+)/m.exec(status)?.[1]) || 0;
    const children = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => "");
    for (const child of children.trim().split(/\s+/).filter(Boolean)) await visit(Number(child));
  }
  await visit(rootPid);
  return { rssKb, peakKb, processCount: visited.size };
}

async function containerMemoryKb() {
  const bytes = Number((await readFile("/sys/fs/cgroup/memory.current", "utf8").catch(() => "")).trim());
  return Number.isSafeInteger(bytes) && bytes > 0 ? Math.round(bytes / 1024) : undefined;
}

class BrowserSession {
  readonly id = randomUUID();
  private readonly startedAt = new Date().toISOString();
  private lastUsedAt = Date.now();
  private readonly closed = new AbortController();
  private readonly history: History = [{ url: "about:blank", title: "" }];
  private historyIndex = 0;
  private historyMoveTarget?: number;
  private browserServer?: BrowserServer;
  private browser?: Browser;
  private context?: BrowserContext;
  private pageRef?: Page;
  private proxy?: BrowserEgressProxy;
  private launchPromise?: Promise<BrowserServer>;
  private pageVersion = 0;
  private networkCheck?: NetworkCheck;
  private operation: Promise<void> = Promise.resolve();
  private pending = 0;
  private idleTimer?: NodeJS.Timeout;
  private memoryTimer?: NodeJS.Timeout;
  private lastMemoryLog = 0;
  private peakCombinedRssKb = 0;
  private stopPromise?: Promise<void>;
  private directory?: string;
  private readonly onClosed: () => void;

  constructor(onClosed: () => void) {
    this.onClosed = onClosed;
  }

  get pid() { return this.browserServer?.process().pid; }

  async start() {
    const browserSessionId = this.id;
    let launchOptions: Awaited<ReturnType<typeof buildLaunchOptions>> | undefined;
    logger.info("browser", "session.starting", { browserSessionId });
    try {
      const licenseKey = process.env.CLOAKBROWSER_LICENSE_KEY?.trim();
      if (!licenseKey) throw new BrowserError("云机未设置 CLOAKBROWSER_LICENSE_KEY", 503);

      const cacheHome = process.env.XDG_CACHE_HOME?.trim() || join(process.env.HOME?.trim() || tmpdir(), ".cache");
      const cloakCache = process.env.CLOAKBROWSER_CACHE_DIR?.trim() || join(cacheHome, "tuntunshu", "cloakbrowser");
      process.env.CLOAKBROWSER_CACHE_DIR = resolve(cloakCache);
      const directory = await mkdtemp(join(tmpdir(), "tts-cloakbrowser-"));
      this.directory = directory;
      this.closed.signal.throwIfAborted();

      this.proxy = await createBrowserEgressProxy(() => {
        logger.warn("browser", "network.blocked", { browserSessionId });
      });
      this.closed.signal.throwIfAborted();

      const browserEnv = {
        PATH: process.env.PATH,
        LANG: process.env.LANG,
        LC_ALL: process.env.LC_ALL,
        TZ: process.env.TZ,
        HOME: directory,
        TMPDIR: directory,
        CLOAKBROWSER_CACHE_DIR: process.env.CLOAKBROWSER_CACHE_DIR,
      };
      launchOptions = await buildLaunchOptions({
        licenseKey,
        proxy: { server: this.proxy.server, bypass: "<-loopback>" },
        args: [
          `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
          "--disable-quic",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ],
        launchOptions: { env: browserEnv, timeout: 120_000 },
      });
      this.closed.signal.throwIfAborted();

      const launching = chromium.launchServer(launchOptions);
      this.launchPromise = launching;
      const browserServer = await launching;
      this.browserServer = browserServer;
      if (this.launchPromise === launching) this.launchPromise = undefined;
      this.closed.signal.throwIfAborted();
      const child = browserServer.process();
      if (child.pid) logger.info("browser", "process.spawned", { browserSessionId, pid: child.pid });
      for (const stream of [child.stdout, child.stderr])
        stream?.on("data", (chunk: Buffer) => logger.debug("browser", "process.output", { browserSessionId, bytes: chunk.byteLength }));
      child.once("error", error => {
        const spawnError = error as NodeJS.ErrnoException;
        logger.error("browser", "process.error", { browserSessionId, code: spawnError.code, errno: spawnError.errno });
        void this.stop("process_error");
      });
      child.once("exit", (code, signal) => {
        const record = this.stopPromise ? logger.info : logger.warn;
        record("browser", "process.exit", { browserSessionId, code, signal });
        if (!this.stopPromise) void this.stop("process_exit");
      });
      browserServer.once("close", () => {
        if (!this.stopPromise) void this.stop("process_exit");
      });
      if (!child.pid) throw new BrowserError("CloakBrowser 无法创建浏览器进程", 503);
      if (process.platform === "linux") void this.monitorMemory();

      const browser = await chromium.connect(browserServer.wsEndpoint(), { timeout: 15_000 });
      this.browser = browser;
      guardBrowser(browser, launchOptions);
      browser.once("disconnected", () => { if (!this.stopPromise) void this.stop("browser_disconnected"); });
      const context = await browser.newContext({ viewport: null, serviceWorkers: "block", acceptDownloads: false });
      this.context = context;
      await context.route("**/*", route => this.routeRequest(route));
      const page = await context.newPage();
      this.pageRef = page;
      page.on("framenavigated", frame => {
        if (frame === page.mainFrame()) this.recordNavigation(frame.url());
      });
      page.on("popup", popup => {
        void popup.close().catch(() => undefined);
        logger.info("browser", "page.popup_closed", { browserSessionId });
      });
      page.once("close", () => { if (!this.stopPromise) void this.stop("page_closed"); });
      this.ensureRunning();
      this.touch();
      logger.info("browser", "session.started", { browserSessionId, pid: this.pid, viewport: VIEWPORT });
      return this;
    } catch (error) {
      if (!this.stopPromise) logger.error("browser", "session.start_failed", { browserSessionId });
      await this.stop("startup_failed");
      if (error instanceof BrowserError) throw error;
      const licenseError = error instanceof CloakBrowserLicenseError
        ? error
        : launchOptions && licenseErrorFrom(error, launchOptions.env?.CLOAKBROWSER_LICENSE_STATUS_FILE);
      if (licenseError)
        throw new BrowserError("CloakBrowser 授权失败或会话额度已用完，请检查授权 Key", 503);
      throw new BrowserError("CloakBrowser 启动失败，请检查云机网络和授权配置", 503);
    }
  }

  private async routeRequest(route: Route) {
    try {
      if (this.stopPromise) throw new Error("Session stopping");
      browserUrl(route.request().url());
      await route.continue();
    } catch {
      logger.warn("browser", "network.blocked", { browserSessionId: this.id });
      await route.abort("blockedbyclient").catch(() => undefined);
    }
  }

  private recordNavigation(url: string) {
    this.pageVersion++;
    if (this.historyMoveTarget !== undefined && this.history[this.historyMoveTarget]?.url === url) {
      this.historyIndex = this.historyMoveTarget;
    } else if (url !== this.history[this.historyIndex]?.url) {
      this.history.splice(this.historyIndex + 1);
      this.history.push({ url, title: "" });
      this.historyIndex = this.history.length - 1;
    }
    this.historyMoveTarget = undefined;
    if (url !== "about:blank") logger.info("browser", "navigation.frame", { browserSessionId: this.id });
  }

  private async status(): Promise<BrowserStatus> {
    const page = this.pageRef;
    if (!page) throw new BrowserError("浏览器页面尚未就绪", 409);
    const currentUrl = page.url();
    if (currentUrl !== "about:blank") {
      try { browserUrl(currentUrl); } catch {
        await this.stop("invalid_navigation");
        throw new BrowserError("页面地址不符合访问限制，浏览器已停止", 409);
      }
    }
    const title = await page.title().catch(() => "");
    this.history[this.historyIndex] = { url: currentUrl, title };
    return {
      sessionId: this.id,
      pageVersion: this.pageVersion,
      status: this.stopPromise ? "stopping" : "running",
      pid: this.pid ?? null,
      currentUrl,
      title: title.slice(0, 300),
      canGoBack: this.historyIndex > 0 && this.history[this.historyIndex - 1]?.url !== "about:blank",
      canGoForward: this.historyIndex + 1 < this.history.length,
      startedAt: this.startedAt,
      lastUsedAt: new Date(this.lastUsedAt).toISOString(),
      networkCheck: this.networkCheck,
    };
  }

  refreshStatus() {
    return this.run("status", () => this.status());
  }

  private async open(input: string) {
    const url = await validateBrowserUrl(input);
    try {
      await this.requirePage().goto(url, { waitUntil: "commit", timeout: 30_000 });
    } catch {
      throw new BrowserError("网页加载失败，请检查地址或网络", 502);
    }
  }

  navigate(input: string) {
    return this.run("navigate", async () => {
      await this.open(input);
      return this.status();
    });
  }

  checkNetwork() {
    return this.run("network_check", async () => {
      // Keep the diagnostic isolated from any cookies or storage from a site.
      if (this.history.length !== 1 || this.requirePage().url() !== "about:blank")
        throw new BrowserError("请在新会话中检查出口", 409);
      await this.open(traceUrl);
      if ((await this.status()).currentUrl !== traceUrl) throw new BrowserError("出口检测页面异常", 502);
      const page = this.requirePage();
      const [remoteText, browserAgent] = await Promise.all([
        page.locator("body").innerText({ timeout: 10_000 }),
        page.evaluate(() => navigator.userAgent),
      ]);
      const remote = readTrace(remoteText);
      const response = await fetch(traceUrl, {
        headers: { "User-Agent": browserAgent }, credentials: "omit", redirect: "error", cache: "no-store",
        signal: AbortSignal.any([this.closed.signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) throw new BrowserError("服务端出口检测失败", 502);
      const local = readTrace(await response.text());
      this.networkCheck = {
        sameIp: remote.ip === local.ip,
        sameUserAgent: remote.agent === local.agent && remote.agent === browserAgent,
        checkedAt: new Date().toISOString(),
      };
      logger.info("browser", "network.checked", { browserSessionId: this.id, ...this.networkCheck });
      return this.status();
    });
  }

  private requirePage() {
    if (!this.pageRef || this.stopPromise) throw new BrowserError("浏览器会话已结束", 409);
    return this.pageRef;
  }

  private ensurePage(version: string | undefined) {
    if (version !== String(this.pageVersion)) throw new BrowserError("网页已切换，请等待新画面并重新点击目标位置", 409);
  }

  action(input: BrowserAction, version: string | undefined) {
    return this.run(input.action, async () => {
      this.ensurePage(version);
      const page = this.requirePage();
      switch (input.action) {
        case "back":
        case "forward": {
          const targetIndex = this.historyIndex + (input.action === "back" ? -1 : 1);
          const target = this.history[targetIndex];
          if (target && target.url !== "about:blank") {
            await validateBrowserUrl(target.url);
            this.historyMoveTarget = targetIndex;
            try {
              const previousUrl = page.url();
              const response = input.action === "back"
                ? await page.goBack({ waitUntil: "commit", timeout: 30_000 })
                : await page.goForward({ waitUntil: "commit", timeout: 30_000 });
              if (!response && page.url() === previousUrl) throw new BrowserError("历史导航失败", 502);
              if (this.historyIndex !== targetIndex && page.url() === target.url) {
                this.historyIndex = targetIndex;
                this.pageVersion++;
              }
            } finally {
              this.historyMoveTarget = undefined;
            }
          }
          break;
        }
        case "reload":
          await validateBrowserUrl(page.url());
          await page.reload({ waitUntil: "commit", timeout: 30_000 });
          break;
        case "click":
          await page.mouse.click(input.x, input.y);
          break;
        case "scroll":
          await page.mouse.move(input.x, input.y);
          await page.mouse.wheel(input.deltaX, input.deltaY);
          break;
        case "text":
          await page.keyboard.insertText(input.text);
          break;
        case "key": {
          const modifiers = [
            input.modifiers && input.modifiers & 2 ? "Control" : "",
            input.modifiers && input.modifiers & 1 ? "Alt" : "",
            input.modifiers && input.modifiers & 4 ? "Meta" : "",
            input.modifiers && input.modifiers & 8 ? "Shift" : "",
          ].filter(Boolean);
          await page.keyboard.press([...modifiers, input.key].join("+"));
          break;
        }
      }
      return this.status();
    });
  }

  screenshot(version: string | undefined) {
    return this.run("screenshot", async () => {
      this.ensurePage(version);
      const image = await this.requirePage().screenshot({ type: "jpeg", quality: 70, animations: "disabled", fullPage: false });
      this.ensurePage(version);
      if (!image.length) throw new BrowserError("截图失败，请检查 CloakBrowser 的渲染支持", 502);
      return image;
    });
  }

  stop(reason: string) {
    if (this.stopPromise) return this.stopPromise;
    clearTimeout(this.idleTimer);
    clearTimeout(this.memoryTimer);
    this.closed.abort();
    logger.info("browser", "session.stopping", { browserSessionId: this.id, reason });
    this.stopPromise = (async () => {
      const launching = this.launchPromise;
      if (launching) {
        const server = await launching.catch(() => undefined);
        if (server && !this.browserServer) this.browserServer = server;
      }
      await this.context?.close().catch(() => undefined);
      await this.browser?.close().catch(() => undefined);
      if (this.browserServer) {
        await this.browserServer.close().catch(async () => this.browserServer?.kill().catch(() => undefined));
      }
      await this.proxy?.close().catch(() => undefined);
      if (this.directory) await rm(this.directory, { recursive: true, force: true }).catch(() => {
        logger.warn("browser", "process.cleanup_failed", { browserSessionId: this.id });
      });
      logger.info("browser", "session.stopped", {
        browserSessionId: this.id, reason, peakCombinedRssKb: this.peakCombinedRssKb || undefined,
      });
      this.onClosed();
    })();
    return this.stopPromise;
  }

  private touch() {
    this.lastUsedAt = Date.now();
    const idleMs = Number(process.env.TTS_BROWSER_IDLE_MS);
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.stop("idle"),
      Number.isSafeInteger(idleMs) && idleMs >= 60_000 && idleMs <= 2_147_483_647 ? idleMs : 30 * 60_000);
    this.idleTimer.unref();
  }

  private async monitorMemory() {
    const pid = this.pid;
    if (!pid) return;
    const memory = await processTreeMemory(pid);
    if (this.stopPromise) return;
    const { rssKb, peakKb, processCount } = memory;
    const nodeRssKb = Math.round(process.memoryUsage.rss() / 1024);
    if (rssKb) this.peakCombinedRssKb = Math.max(this.peakCombinedRssKb, rssKb + nodeRssKb);
    const cgroupMemoryKb = await containerMemoryKb();
    const measuredMemoryKb = cgroupMemoryKb ?? rssKb + nodeRssKb;
    const memorySource = cgroupMemoryKb === undefined ? "process_rss" : "cgroup";
    const context = {
      browserSessionId: this.id, rssKb, peakKb, processCount, nodeRssKb,
      cgroupMemoryKb, measuredMemoryKb, memorySource, peakCombinedRssKb: this.peakCombinedRssKb,
    };
    const limit = Number(process.env.TTS_BROWSER_RSS_LIMIT_MB);
    const limitMb = Number.isSafeInteger(limit) && limit > 0 ? limit : 400;
    if (measuredMemoryKb && measuredMemoryKb >= limitMb * 1024) {
      logger.warn("browser", "process.memory_limit", { ...context, limitMb });
      return this.stop("memory_limit");
    }
    if (rssKb && Date.now() - this.lastMemoryLog >= 60_000) {
      logger.info("browser", "process.memory", context);
      this.lastMemoryLog = Date.now();
    }
    this.memoryTimer = setTimeout(() => void this.monitorMemory(), 2_000);
    this.memoryTimer.unref();
  }

  ensureRunning() {
    if (this.stopPromise) throw new BrowserError("浏览器正在停止", 409);
  }

  private run<T>(name: string, work: () => Promise<T>): Promise<T> {
    this.ensureRunning();
    if (this.pending >= 32) throw new BrowserError("等待操作过多，请稍后重试", 409);
    this.pending++;
    const result = this.operation.then(async () => {
      const started = performance.now();
      const interactive = name !== "status" && name !== "screenshot";
      try {
        this.ensureRunning();
        if (interactive) this.touch();
        const value = await work();
        if (interactive) logger.info("browser", `operation.${name}`, {
          browserSessionId: this.id, durationMs: Math.round(performance.now() - started),
        });
        return value;
      } catch (error) {
        if (!this.stopPromise) logger.warn("browser", `operation.${name}.failed`, { browserSessionId: this.id });
        throw error;
      } finally {
        this.pending--;
      }
    });
    this.operation = result.then(() => {}, () => {});
    return result;
  }
}

let enabled = false;
let active: BrowserSession | undefined;
let starting: Promise<BrowserSession> | undefined;

export const browserManager = {
  // Only the production Node entry point enables process creation.
  enable() { enabled = true; },
  async start() {
    if (!enabled) throw new BrowserError("浏览器仅在部署服务上可用", 503);
    if (starting) return starting;
    if (active) {
      active.ensureRunning();
      return active;
    }
    const session = new BrowserSession(() => { if (active === session) active = undefined; });
    active = session;
    starting = session.start().finally(() => { starting = undefined; });
    return starting;
  },
  async stop(reason = "manual") {
    if (reason === "shutdown") enabled = false;
    await Promise.all([active?.stop(reason), starting?.catch(() => undefined)]);
  },
};

const point = { x: z.number().min(0).lt(VIEWPORT.width), y: z.number().min(0).lt(VIEWPORT.height) };
const delta = z.number().min(-10_000).max(10_000);
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("click"), ...point }),
  z.object({ action: z.literal("scroll"), ...point, deltaX: delta.default(0), deltaY: delta }),
  z.object({ action: z.literal("key"), key: z.string().min(1).max(40), code: z.string().max(40).optional(), modifiers: z.number().int().min(0).max(15).optional() }),
  z.object({ action: z.literal("text"), text: z.string().min(1).max(2048) }),
  z.object({ action: z.enum(["back", "forward", "reload"]) }),
]);

function session(id?: string) {
  if (!active || starting) throw new BrowserError("浏览器尚未启动", 409);
  if (active.id !== id) throw new BrowserError("浏览器会话已变更，请刷新后重试", 409);
  return active;
}

export const browser = new Hono();
browser.use("*", bodyLimit({ maxSize: 16_384, onError: c => c.json({ error: "浏览器请求过大" }, 413) }));
browser.onError((error, c) => {
  if (error instanceof BrowserError) return c.json({ error: error.message }, error.status);
  if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: "浏览器请求格式不正确" }, 400);
  return c.json({ error: "浏览器操作失败，请检查 CloakBrowser 状态和网页地址" }, 502);
});

browser.get("/session", async c => c.json({ session: active && !starting ? await active.refreshStatus() : null }));
browser.post("/session/start", async c => c.json({ session: await (await browserManager.start()).refreshStatus() }));
browser.delete("/session", async c => {
  const id = c.req.header("X-TTS-Browser-Session");
  if ((id || (active && !starting)) && active?.id !== id) throw new BrowserError("浏览器会话已变更", 409);
  await browserManager.stop();
  return c.json({ success: true });
});
browser.post("/session/navigate", async c => {
  const { url } = z.object({ url: z.string().min(1).max(2_048) }).parse(await c.req.json());
  return c.json({ session: await session(c.req.header("X-TTS-Browser-Session")).navigate(url) });
});
browser.post("/session/network-check", async c => {
  return c.json({ session: await session(c.req.header("X-TTS-Browser-Session")).checkNetwork() });
});
browser.post("/session/action", async c => {
  const action = actionSchema.parse(await c.req.json());
  return c.json({ session: await session(c.req.header("X-TTS-Browser-Session")).action(action, c.req.header("X-TTS-Browser-Page")) });
});
browser.get("/session/screenshot", async c => {
  const image = await session(c.req.header("X-TTS-Browser-Session")).screenshot(c.req.header("X-TTS-Browser-Page"));
  c.header("Cache-Control", "no-store");
  c.header("Content-Type", "image/jpeg");
  const body = new ArrayBuffer(image.byteLength);
  new Uint8Array(body).set(image);
  return c.body(body);
});
