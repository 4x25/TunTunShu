import { Hono } from "hono";
import { scriptVersion } from "../shared/script.ts";
import { adminKeyMatcher } from "./auth.ts";
import { originInput } from "./newapi.ts";

export function userscriptRoute(loadScript: () => Promise<string>) {
  const app = new Hono();
  const matches = adminKeyMatcher(process.env.AUTH_KEY ?? "");
  app.get("/tuntunshu.user.js", async (c) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    const key = c.req.query("key") ?? "";
    if (!matches(key)) return c.text("Forbidden", 403);
    const baseUrl = originInput.parse(
      process.env.PUBLIC_ORIGIN ?? new URL(c.req.url).origin,
    );
    const url = `${baseUrl}/tuntunshu.user.js?${new URLSearchParams({ key })}`;
    const metadata = [
      "// ==UserScript==",
      "// @name         囤囤鼠脚本",
      "// @namespace    tuntunshu",
      `// @version      ${scriptVersion}`,
      "// @description  快捷录入 new-api 站点与账号",
      "// @match        *://*/*",
      "// @grant        GM_xmlhttpRequest",
      "// @grant        unsafeWindow",
      `// @connect      ${new URL(baseUrl).hostname}`,
      `// @updateURL    ${url}`,
      `// @downloadURL  ${url}`,
      "// @inject-into  page",
      "// @run-at       document-start",
      "// @noframes",
      "// ==/UserScript==",
    ].join("\n");
    const script = await loadScript();
    c.header("Content-Type", "text/javascript; charset=utf-8");
    return c.body(
      `${metadata}\n(() => {\nconst TTS_CONFIG = ${JSON.stringify({ baseUrl, key })};\n${script}\n})();\n`,
    );
  });
  return app;
}
