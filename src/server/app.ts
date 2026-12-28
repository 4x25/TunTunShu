import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { matchedRoutes } from "hono/route";
import { log } from "./logging.ts";
import api from "./routes/api.ts";
import { document, type ClientAssets } from "./document.ts";
import { userscriptRoute } from "./userscript.ts";
import { gateway, isPassthroughRequest } from "./openai-compatible-api/index.ts";

export function createApp(
  assets: ClientAssets,
  loadScript: () => Promise<string>,
) {
  const app = new Hono();
  // Hono's default error handler prints the original exception, which may contain
  // request data. The completion record below already includes the failing route.
  app.onError((error, c) => error instanceof HTTPException ? error.getResponse() : c.text("Internal Server Error", 500));
  app.use("*", async (c, next) => {
    const started = performance.now();
    await next();
    // API and gateway middleware provide their own structured request records.
    const path = matchedRoutes(c).find(route => route.method === c.req.method)?.path;
    if (c.res.headers.has("x-tts-request-id")) return;
    log({
      level: c.res.status >= 500 ? "error" : c.res.status >= 400 ? "warn" : path ? "info" : "debug",
      source: "server",
      event: "http.completed",
      context: { method: c.req.method, path: path ?? "static", status: c.res.status, durationMs: Math.round(performance.now() - started) },
    });
  });
  app.get("/", (c) => {
    c.header("Cache-Control", "no-cache");
    return c.html(document(assets));
  });
  app.get("/login", (c) => c.redirect("/#/login"));
  app.get("/upstream", (c) =>
    c.redirect(`/#/upstream${new URL(c.req.url).search}`),
  );
  app.get("/browser", (c) => c.redirect(`/#/browser${new URL(c.req.url).search}`));
  app.get("/logs", (c) => c.redirect(`/#/logs${new URL(c.req.url).search}`));
  app.route("/api", api);
  app.all("/api/*", (c) => c.notFound());
  app.route("/", userscriptRoute(loadScript));
  // Management routes take precedence over the gateway's endpoint suffixes.
  app.use("*", async (c, next) => {
    await next();
    if (isPassthroughRequest(c.req.url)) {
      // Upstream documents must be isolated from the admin page's origin/storage.
      c.header("Content-Security-Policy", "sandbox", { append: true });
    }
  });
  app.use("*", gateway());
  return app;
}
