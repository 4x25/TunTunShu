import { existsSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { BrowserError } from "./browser-url.ts";
import { logger } from "./logging.ts";
import { FIXED_USER_AGENT } from "./request-headers.ts";

export type CdpEvent = {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
};

const readyRecord = z.object({
  pid: z.number().int().positive(),
  host: z.literal("127.0.0.1"),
  port: z.number().int().min(1).max(65535),
  websocket_path: z.literal("/devtools/browser"),
});

// Obscura publishes this file atomically, after binding a port and initializing V8.
async function endpoint(file: string, pid: number, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (text) {
      const record = readyRecord.parse(JSON.parse(text));
      if (record.pid !== pid) throw new Error("Unexpected Obscura process");
      return `ws://${record.host}:${record.port}${record.websocket_path}`;
    }
    await delay(100, undefined, { signal });
  }
}

export class Obscura {
  private readonly id: string;
  private readonly onEvent: (event: CdpEvent) => Promise<void>;
  private readonly onClose: (reason: string) => void;
  private readonly controller = new AbortController();
  private child?: ChildProcess;
  private exited?: Promise<void>;
  private directory?: string;
  private socket?: WebSocket;
  private sequence = 0;
  private readonly pending = new Map<number, {
    resolve: (result: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();

  constructor(id: string, onEvent: (event: CdpEvent) => Promise<void>, onClose: (reason: string) => void) {
    this.id = id;
    this.onEvent = onEvent;
    this.onClose = onClose;
  }

  get pid() { return this.child?.pid; }

  async start(onSpawn: () => void) {
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(15_000)]);
    const directory = await mkdtemp(join(tmpdir(), "tts-obscura-"));
    if (signal.aborted) {
      await rm(directory, { recursive: true, force: true });
      signal.throwIfAborted();
    }
    this.directory = directory;
    const file = join(directory, "ready.json");
    const token = randomBytes(32).toString("base64url");
    const args = [
      "--v8-flags", process.env.OBSCURA_V8_FLAGS?.trim() || "--max-old-space-size=256 --max-semi-space-size=4 --optimize-for-size",
      "serve", "--host", "127.0.0.1", "--port", "0", "--ready-file", file,
      "--max-connections", "1", "--user-agent", FIXED_USER_AGENT, "--quiet",
    ];
    const fonts = process.env.OBSCURA_FONT_DIR?.trim();
    if (fonts) args.push("--font-dir", resolve(fonts));
    const configuredBinary = process.env.OBSCURA_BIN?.trim();
    const cache = process.env.XDG_CACHE_HOME?.trim() || join(process.env.HOME?.trim() || tmpdir(), ".cache");
    const version = "v0.3.0";
    const managedBinary = resolve(process.env.TTS_OBSCURA_INSTALL_DIR?.trim() || join(cache, "tuntunshu", "obscura"), version, "obscura");
    const binary = configuredBinary && (configuredBinary !== "obscura" || !existsSync(managedBinary))
      ? configuredBinary
      : managedBinary;
    const child = spawn(binary.includes("/") ? resolve(binary) : binary, args, {
      cwd: directory,
      stdio: ["ignore", "pipe", "pipe"],
      // Never inherit application secrets, proxy variables or private-network opt-ins.
      env: {
        PATH: process.env.PATH, LANG: process.env.LANG, TZ: process.env.TZ, HOME: directory, TMPDIR: directory,
        // We never use Network.getResponseBody. Avoid keeping extra copies for CDP.
        OBSCURA_CDP_TOKEN: token, OBSCURA_COMPACT_CDP: "1", OBSCURA_NETWORK_BODY_BUFFER_ENTRIES: "0",
        OBSCURA_MAX_LIVE_FRAMES: "32",
      },
    });
    this.child = child;
    const browserSessionId = this.id;
    if (child.pid) logger.info("obscura", "process.spawned", { browserSessionId, pid: child.pid });
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (chunk: Buffer) => {
        logger.debug("obscura", `process.${stream}`, { browserSessionId, bytes: chunk.byteLength });
      });
    }
    this.exited = new Promise(resolve => {
      child.once("error", error => {
        const spawnError = error as NodeJS.ErrnoException;
        logger.error("obscura", "process.error", {
          browserSessionId,
          code: spawnError.code,
          errno: spawnError.errno,
          syscall: spawnError.syscall,
        });
        if (!child.pid) resolve();
        this.onClose("process_error");
      });
      child.once("exit", (code, signal) => {
        resolve();
        const record = this.controller.signal.aborted ? logger.info : logger.warn;
        record("obscura", "process.exit", { browserSessionId, code, signal });
        this.onClose("process_exit");
      });
    });
    if (!child.pid) throw new BrowserError("无法启动 Obscura，请检查云机上的 OBSCURA_BIN 和执行权限", 503);
    // V8 and fonts can consume memory before the ready file is published.
    onSpawn();
    const url = await endpoint(file, child.pid, signal);
    signal.throwIfAborted();
    // Node's built-in WebSocket accepts Undici's header options; DOM types only expose protocols.
    const NodeSocket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
    const socket = new NodeSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      const closed = () => {
        reject(new Error("CDP disconnected"));
        if (!this.controller.signal.aborted) this.onClose("cdp_disconnected");
      };
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      socket.onopen = () => {
        signal.removeEventListener("abort", abort);
        resolve();
      };
      socket.onclose = closed;
      socket.onerror = closed;
      socket.onmessage = event => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id !== undefined) {
            const pending = this.pending.get(message.id);
            if (!pending) return;
            this.pending.delete(message.id);
            clearTimeout(pending.timer);
            if (message.error) pending.reject(new Error("CDP command failed"));
            else pending.resolve(message.result ?? {});
          } else if (message.method) {
            void this.onEvent(message).catch(() => this.onClose("cdp_event_failed"));
          }
        } catch {
          this.onClose("cdp_invalid_message");
        }
      };
    });
  }

  send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN || this.controller.signal.aborted)
      return Promise.reject(new BrowserError("浏览器会话已结束", 409));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserError("浏览器响应超时，会话已关闭", 502));
        this.onClose("cdp_timeout");
      }, 30_000);
      timer.unref();
      this.pending.set(id, { resolve: result => resolve(result as T), reject, timer });
      try {
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  async stop() {
    this.controller.abort();
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new BrowserError("浏览器会话已结束", 409));
    }
    this.pending.clear();
    this.socket?.close();
    const child = this.child;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
      await this.exited;
      clearTimeout(timer);
    }
    if (this.directory) {
      await rm(this.directory, { recursive: true, force: true }).catch(() => {
        logger.warn("obscura", "process.cleanup_failed", { browserSessionId: this.id });
      });
    }
  }
}
