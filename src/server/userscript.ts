import { Hono } from "hono";
import { scriptPath, scriptUrl, scriptVersion } from "../shared/script.ts";
import { adminKeyMatcher } from "./auth.ts";

export function userscriptRoute(loadScript: () => Promise<string>) {
  const app = new Hono();
  const matches = adminKeyMatcher(process.env.AUTH_KEY ?? "");
  app.get(scriptPath, async (c) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    const key = c.req.query("key") ?? "";
    if (!matches(key)) return c.text("Forbidden", 403);
    const requestUrl = new URL(c.req.url);
    const httpsOrigin = new URL(`https://${requestUrl.host}`).origin;
    // 旧版更新链接只带 key，默认用 HTTPS，避免把代理内部的 HTTP 写入脚本。
    const baseUrl = c.req.query("origin") ?? httpsOrigin;
    if (baseUrl !== requestUrl.origin && baseUrl !== httpsOrigin)
      return c.text("Invalid origin", 400);
    const devInstall = c.req.query("dev") === "1";
    if (devInstall && !["localhost", "127.0.0.1", "[::1]"].includes(requestUrl.hostname))
      return c.notFound();
    const url = scriptUrl(baseUrl, key);
    if (devInstall) url.searchParams.set("dev", "1");
    const metadata = [
      "// ==UserScript==",
      `// @name         囤囤鼠脚本${devInstall ? "（本地开发）" : ""}`,
      `// @namespace    tuntunshu${devInstall ? ".development" : ""}`,
      `// @version      ${scriptVersion}`,
      "// @description  快捷录入 New API 和 Sub2API 站点与账号",
      "// @match        *://*/*",
      "// @grant        GM_xmlhttpRequest",
      "// @grant        unsafeWindow",
      `// @connect      ${url.hostname}`,
      `// @updateURL    ${url}`,
      `// @downloadURL  ${url}`,
      "// @inject-into  page",
      "// @run-at       document-start",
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
