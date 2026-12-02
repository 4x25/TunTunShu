import { Hono } from "hono";
import api from "./routes/api.ts";
import { document, type ClientAssets } from "./document.ts";
import { userscriptRoute } from "./userscript.ts";

export function createApp(
  assets: ClientAssets,
  loadScript: () => Promise<string>,
) {
  const app = new Hono();
  app.get("/", (c) => c.html(document(assets)));
  app.get("/login", (c) => c.redirect("/#/login"));
  app.get("/upstream", (c) =>
    c.redirect(`/#/upstream${new URL(c.req.url).search}`),
  );
  app.route("/api", api);
  app.route("/", userscriptRoute(loadScript));
  return app;
}
