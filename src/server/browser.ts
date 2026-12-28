import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { VIEWPORT, type BrowserAction, type BrowserStatus, type NetworkCheck } from "../shared/browser.ts";
import { Obscura, type CdpEvent } from "./browser-cdp.ts";
import { BrowserError, browserUrl, validateBrowserUrl } from "./browser-url.ts";
import { logger } from "./logging.ts";
import { FIXED_USER_AGENT } from "./request-headers.ts";

type History = { entries: { url: string; title: string }[]; currentIndex: number };
const traceUrl = "https://www.cloudflare.com/cdn-cgi/trace";

function readTrace(value: unknown) {
  const text = typeof value === "string" ? value.slice(0, 4096) : "";
  const ip = /^ip=(.+)$/m.exec(text)?.[1]?.trim();
  const agent = /^uag=(.+)$/m.exec(text)?.[1]?.trim();
  if (!ip || !isIP(ip) || !agent) throw new BrowserError("未取得出口 IP 或 User-Agent，请稍后重试", 502);
  return { ip, agent };
}

class BrowserSession {
  readonly id = randomUUID();
  private readonly startedAt = new Date().toISOString();
  private lastUsedAt = Date.now();
  private readonly cdp: Obscura = new Obscura(this.id, event => this.onEvent(event), reason => void this.stop(reason));
  private readonly closed = new AbortController();
  private targetId = "";
  private attached = "";
  private pageVersion = 0;
  private networkCheck?: NetworkCheck;
  private operation: Promise<void> = Promise.resolve();
  private pending = 0;
  private idleTimer?: NodeJS.Timeout;
  private memoryTimer?: NodeJS.Timeout;
  private lastMemoryLog = 0;
  private peakCombinedRssKb = 0;
  private stopPromise?: Promise<void>;
  private readonly onClosed: () => void;

  constructor(onClosed: () => void) {
    this.onClosed = onClosed;
  }

  async start() {
    const browserSessionId = this.id;
    logger.info("browser", "session.starting", { browserSessionId });
    try {
      await this.cdp.start(() => {
        if (process.platform === "linux") void this.monitorMemory();
      });
      const { targetId } = await this.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      this.targetId = targetId;
      const { sessionId } = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      this.attached = sessionId;
      await this.cdp.send("Target.setDiscoverTargets", { discover: true });
      await this.page("Page.enable");
      await this.page("Emulation.setDeviceMetricsOverride", { ...VIEWPORT, deviceScaleFactor: 1, mobile: false });
      await this.page("Emulation.setUserAgentOverride", { userAgent: FIXED_USER_AGENT });
      await this.page("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] });
      this.ensureRunning();
      this.touch();
      logger.info("browser", "session.started", { browserSessionId, pid: this.cdp.pid, viewport: VIEWPORT });
      return this;
    } catch (error) {
      if (!this.stopPromise) logger.error("browser", "session.start_failed", { browserSessionId });
      await this.stop("startup_failed");
      if (error instanceof BrowserError) throw error;
      throw new BrowserError("Obscura 启动失败，请检查云机上的版本及 CDP 配置", 503);
    }
  }

  private page<T = Record<string, unknown>>(method: string, params?: object) {
    return this.cdp.send<T>(method, params, this.attached);
  }

  private async onEvent({ method, sessionId, params }: CdpEvent): Promise<void> {
    if (this.stopPromise) return;
    if (method === "Target.targetCreated") {
      const target = params?.targetInfo as { type: string; targetId: string };
      if (this.targetId && target?.type === "page" && target.targetId !== this.targetId) {
        await this.cdp.send("Target.closeTarget", { targetId: target.targetId });
        logger.info("browser", "page.popup_closed", { browserSessionId: this.id });
      }
    }
    if (method === "Target.targetDestroyed" && params?.targetId === this.targetId) return this.stop("target_closed");
    if (sessionId !== this.attached) return;
    if (method === "Fetch.requestPaused") {
      // Dispatch independently: Page.navigate waits for this response. Obscura also
      // enforces its private-network policy at DNS resolution, including subresources.
      const requestId = params?.requestId;
      const request = params?.request as { url: string };
      try {
        await validateBrowserUrl(request.url);
      } catch {
        logger.warn("browser", "navigation.blocked", { browserSessionId: this.id });
        await this.page("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        return;
      }
      await this.page("Fetch.continueRequest", { requestId });
    } else if (method === "Page.navigatedWithinDocument") {
      this.pageVersion++;
    } else if (method === "Page.frameNavigated") {
      const frame = params?.frame as { parentId?: string; url?: string };
      if (!frame?.parentId && frame?.url) {
        this.pageVersion++;
        if (frame.url !== "about:blank") browserUrl(frame.url);
        logger.info("browser", "navigation.frame", { browserSessionId: this.id });
      }
    }
  }

  private async status(): Promise<BrowserStatus> {
    const { currentIndex, entries } = await this.page<History>("Page.getNavigationHistory");
    const current = entries[currentIndex];
    if (current.url !== "about:blank") {
      try { browserUrl(current.url); } catch {
        await this.stop("invalid_navigation");
        throw new BrowserError("页面地址不符合访问限制，浏览器已停止", 409);
      }
    }
    return {
      sessionId: this.id,
      pageVersion: this.pageVersion,
      status: this.stopPromise ? "stopping" : "running",
      pid: this.cdp.pid ?? null,
      currentUrl: current.url,
      title: current.title.slice(0, 300),
      canGoBack: currentIndex > 0 && entries[currentIndex - 1].url !== "about:blank",
      canGoForward: currentIndex + 1 < entries.length,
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
    const { errorText } = await this.page<{ errorText?: string }>("Page.navigate", { url });
    if (errorText) throw new BrowserError("网页加载失败，请检查地址或网络", 502);
  }

  navigate(input: string) {
    return this.run("navigate", async () => {
      await this.open(input);
      return this.status();
    });
  }

  checkNetwork() {
    return this.run("network_check", async () => {
      // Only use a new session so diagnostic requests never carry a previous page's data.
      const { entries } = await this.page<History>("Page.getNavigationHistory");
      if (entries.length !== 1 || entries[0].url !== "about:blank") throw new BrowserError("请在新会话中检查出口", 409);
      await this.open(traceUrl);
      if ((await this.status()).currentUrl !== traceUrl) throw new BrowserError("出口检测页面异常", 502);
      const { result } = await this.page<{ result: { value?: unknown } }>("Runtime.evaluate", {
        expression: `location.href === ${JSON.stringify(traceUrl)} && document.body.textContent.slice(0, 4096)`,
        returnByValue: true,
      });
      const remote = readTrace(result.value);
      const response = await fetch(traceUrl, {
        headers: { "User-Agent": FIXED_USER_AGENT }, credentials: "omit", redirect: "error", cache: "no-store",
        signal: AbortSignal.any([this.closed.signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) throw new BrowserError("服务端出口检测失败", 502);
      const local = readTrace(await response.text());
      this.networkCheck = {
        sameIp: remote.ip === local.ip,
        sameUserAgent: remote.agent === local.agent && local.agent === FIXED_USER_AGENT,
        checkedAt: new Date().toISOString(),
      };
      logger.info("browser", "network.checked", { browserSessionId: this.id, ...this.networkCheck });
      return this.status();
    });
  }

  private ensurePage(version: string | undefined) {
    if (version !== String(this.pageVersion)) throw new BrowserError("网页已切换，请等待新画面并重新点击目标位置", 409);
  }

  action(input: BrowserAction, version: string | undefined) {
    return this.run(input.action, async () => {
      // A queued input belongs to the page the administrator actually saw.
      this.ensurePage(version);
      switch (input.action) {
        case "back":
        case "forward": {
          const { currentIndex, entries } = await this.page<History>("Page.getNavigationHistory");
          const target = entries[currentIndex + (input.action === "back" ? -1 : 1)];
          if (target && target.url !== "about:blank") {
            await validateBrowserUrl(target.url);
            // Obscura services Fetch.requestPaused during page-initiated navigation.
            // Its synchronous navigateToHistoryEntry waits inside the CDP dispatcher.
            const { exceptionDetails } = await this.page("Runtime.evaluate", {
              expression: input.action === "back" ? "history.back()" : "history.forward()",
              returnByValue: true,
            });
            if (exceptionDetails) throw new BrowserError("历史导航失败", 502);
          }
          break;
        }
        case "reload": {
          await validateBrowserUrl((await this.status()).currentUrl);
          const { errorText } = await this.page("Page.reload");
          if (errorText) throw new BrowserError("网页刷新失败，请检查地址或网络", 502);
          break;
        }
        case "click":
          for (const type of ["mousePressed", "mouseReleased"]) {
            if (version !== String(this.pageVersion)) break;
            await this.page("Input.dispatchMouseEvent", { type, x: input.x, y: input.y, button: "left", clickCount: 1 });
          }
          break;
        case "scroll": {
          const { x, y, deltaX, deltaY } = input;
          await this.page("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
          break;
        }
        case "text":
          await this.page("Input.insertText", { text: input.text });
          break;
        case "key": {
          const { key, code, modifiers = 0 } = input;
          const text = [...key].length === 1 && !(modifiers & 7) ? key : undefined;
          await this.page("Input.dispatchKeyEvent", { type: "keyDown", key, code, modifiers, text });
          if (version === String(this.pageVersion)) await this.page("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers });
          break;
        }
      }
      return this.status();
    });
  }

  screenshot(version: string | undefined) {
    return this.run("screenshot", async () => {
      this.ensurePage(version);
      const { data } = await this.page<{ data: string }>("Page.captureScreenshot", {
        format: "jpeg", quality: 70, captureBeyondViewport: false,
      });
      this.ensurePage(version);
      if (!data) throw new BrowserError("截图失败，请检查 Obscura 的渲染支持", 502);
      return Buffer.from(data, "base64");
    });
  }

  stop(reason: string) {
    if (this.stopPromise) return this.stopPromise;
    clearTimeout(this.idleTimer);
    clearTimeout(this.memoryTimer);
    this.closed.abort();
    logger.info("browser", "session.stopping", { browserSessionId: this.id, reason });
    this.stopPromise = this.cdp.stop().finally(() => {
      logger.info("browser", "session.stopped", {
        browserSessionId: this.id, reason, peakCombinedRssKb: this.peakCombinedRssKb || undefined,
      });
      this.onClosed();
    });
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
    if (!this.cdp.pid) return;
    const status = await readFile(`/proc/${this.cdp.pid}/status`, "utf8").catch(() => "");
    if (this.stopPromise) return;
    const rssKb = Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]);
    const peakKb = Number(/^VmHWM:\s+(\d+)/m.exec(status)?.[1]);
    const nodeRssKb = Math.round(process.memoryUsage.rss() / 1024);
    if (rssKb) this.peakCombinedRssKb = Math.max(this.peakCombinedRssKb, rssKb + nodeRssKb);
    const context = { browserSessionId: this.id, rssKb, peakKb, nodeRssKb, peakCombinedRssKb: this.peakCombinedRssKb };
    // The V8 heap cap does not include raster surfaces or native allocations.
    const limit = Number(process.env.TTS_BROWSER_RSS_LIMIT_MB);
    const limitMb = Number.isSafeInteger(limit) && limit > 0 ? limit : 400;
    if (rssKb && rssKb + nodeRssKb >= limitMb * 1024) {
      logger.warn("obscura", "process.memory_limit", { ...context, limitMb });
      return this.stop("memory_limit");
    }
    if (rssKb && Date.now() - this.lastMemoryLog >= 60_000) {
      logger.info("obscura", "process.memory", context);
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
  return c.json({ error: "浏览器操作失败，请检查 Obscura 版本和渲染支持" }, 502);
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
  return c.body(new Uint8Array(image.buffer, image.byteOffset, image.byteLength));
});
