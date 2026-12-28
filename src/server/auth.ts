import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { matchedRoutes } from "hono/route";
import { getConnInfo } from "@hono/node-server/conninfo";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { log, requestLogId } from "./logging.ts";

export function adminKeyMatcher(key: string) {
  if (!key.trim()) throw new Error("AUTH_KEY is required");
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const expected = digest(key);
  return (value: string) => timingSafeEqual(expected, digest(value));
}

export function adminApi(key: string) {
  const matches = adminKeyMatcher(key);
  const failures = new Map<string, { count: number; until: number }>();
  const api = new Hono();
  api.use("*", async (c, next) => {
    const requestId = randomUUID();
    const started = performance.now();
    c.header("X-TTS-Request-Id", requestId);
    await requestLogId.run(requestId, next);
    const path = matchedRoutes(c).find(route => route.method === c.req.method)?.path ?? "unknown";
    const polling = c.req.method === "GET" && /\/(?:browser\/session(?:\/screenshot)?|logs(?:\/stream)?|tasks\/:id)$/.test(path);
    log({
      level: c.res.status >= 500 ? "error" : c.res.status >= 400 ? "warn" : polling ? "debug" : "info",
      source: "api",
      event: "request.completed",
      requestId,
      context: {
        method: c.req.method,
        path,
        status: c.res.status,
        durationMs: Math.round(performance.now() - started),
      },
    });
  });
  api.post(
    "/auth/login",
    zValidator("json", z.object({ authKey: z.string().min(1) })),
    (c) => {
      c.header("Cache-Control", "no-store");
      let ip = "local";
      try {
        ip = getConnInfo(c).remote.address ?? ip;
      } catch {
        /* in-process requests */
      }
      const now = Date.now();
      for (const [address, attempt] of failures)
        if (attempt.until <= now) failures.delete(address);
      const attempt = failures.get(ip) ?? { count: 0, until: now + 600_000 };
      if (attempt.count >= 10)
        return c.json({ error: "尝试过于频繁，请稍后再试" }, 429);
      if (!matches(c.req.valid("json").authKey)) {
        failures.set(ip, { ...attempt, count: attempt.count + 1 });
        return c.json({ error: "访问密钥不正确" }, 401);
      }
      failures.delete(ip);
      return c.json({ success: true });
    },
  );
  api.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const token = /^Bearer (.+)$/i.exec(
      c.req.header("Authorization") ?? "",
    )?.[1];
    if (!token || !matches(token))
      return c.json({ error: "Unauthorized" }, 401);
    await next();
  });
  return api;
}
