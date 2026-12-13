import { Hono } from "hono";
import api from "./routes/api.ts";
import { document, type ClientAssets } from "./document.ts";
import { userscriptRoute } from "./userscript.ts";
import { gateway, isPassthroughRequest } from "./openai-compatible-api/index.ts";

export function createApp(
  assets: ClientAssets,
  loadScript: () => Promise<string>,
) {
  const app = new Hono();
  app.get("/", (c) => {
    c.header("Cache-Control", "no-cache");
    return c.html(document(assets));
  });
  app.get("/login", (c) => c.redirect("/#/login"));
  app.get("/upstream", (c) =>
    c.redirect(`/#/upstream${new URL(c.req.url).search}`),
  );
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
