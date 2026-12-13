import { html } from "hono/html";
import type { Manifest } from "vite";

export interface ClientAssets {
  script: string;
  styles: string[];
  dev?: boolean;
}

export function clientAssets(manifest: Manifest): ClientAssets {
  const entry = manifest["src/client/index.tsx"];
  if (!entry?.isEntry) throw new Error("前端构建清单缺少管理页面入口");
  return {
    script: `/${entry.file}`,
    styles: (entry.css ?? []).map((file) => `/${file}`),
  };
}

// Only the document shell lives on the server. React renders in the browser.
export function document({ script, styles, dev = false }: ClientAssets) {
  return html`<!DOCTYPE html>
    <html lang="zh-CN">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>囤囤鼠 · 上游管理</title>
        ${styles.map((href) => html`<link rel="stylesheet" href="${href}" />`)}${dev ? html`<script type="module" src="/@vite/client"></script>` : ""}
      </head>
      <body>
        <div id="root"></div>
        <script type="module" src="${script}"></script>
      </body>
    </html>`;
}
