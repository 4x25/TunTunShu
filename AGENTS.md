# TunTunShu 开发约定

- **技术栈**：Node.js 24+、Hono、Vite、React 19、React Router HashRouter、HeroUI v3、Tailwind CSS v4、PostgreSQL。Hono 输出 HTML 外壳和同源 API，React 在浏览器渲染。
- **入口**：`src/server/app.ts` 注册页面、管理 API 和脚本下载；Node 入口 `src/server/index.ts`；Vite 开发入口 `src/server/dev.ts`。`src/client/routes` 负责导航和会话校验。
- **兼容网关**：`src/server/openai-compatible-api/` 来自 `4x25/openai-compatible-api`，按 `/<provider>/...` 的端点后缀分流，`/_/*` 透传请求和响应，并附加 CSP sandbox 隔离上游文档。主应用先处理 `/api/*`、页面和脚本，再交给网关。Vite 将网关路径交给 Hono，开发入口兜底服务带查询参数的 public 文件；开发客户端脚本由管理页面 HTML 外壳注入，以保留上游 HTML 原文。
- **EMRank** 的网关前缀为 `/emrank/v1`，默认上游为 `https://emrank.tech/v1`。`/models` 按当前请求凭据动态获取 `decision` 和 `embedding` 模型。`/decisions` 经 `providers/systemone.ts` 转换到上游 `/systemone`，按原题序和选项类型还原答案。`/embeddings` 保留 SDK 选择的向量编码。网关测试通过注入模拟 fetch 验证上游协议。
- **鉴权**：`AUTH_KEY` 是管理密钥。浏览器保存为 `localStorage['tts-auth']`，管理 API 使用 Bearer。退出或当前令牌收到 401 时先清掉令牌再跳转登录。列表只返回脱敏信息，通过按 ID 的鉴权端点读取凭据。
- **数据**：运行时只访问 `tts` schema；`src/server/db/migrate.ts` 保管版本迁移。`src/server/db/import-legacy.ts` 在一致性快照中只读 `public`，按原 ID 导入。最终导入在一个事务内将预览业务表和任务日志归档到 `tts_legacy_preview`，并按旧库最终快照重建 `tts` 业务表；阶段完成标记用于安全重试。
- **new-api**：用户级请求使用 PAT 和兼容头 `New-Api-User`；模型列表使用上游 API Key。同时判断 HTTP 状态和 JSON `success`。Key 状态以上游为准，启停调用上游 `PUT /api/token/?status_only=true`。完整拉取并验证列表后才可清理本地过期快照；仍出现在上游列表的过期 Key 保留。站点和上游模型的启停为本地状态。
- **签到和任务**：直连签到；遇到人机验证先回查签到是否开放，再引导手动完成。任务在进程内按站点串行，单项和批量操作共享 32 个站点的总并发上限；批量站点检测、账号检测、签到、模型拉取的默认上限分别为 32、16、32、8。`src/server/concurrency.ts` 从环境变量读取上限和数据库连接池大小（默认 10），Sub2API 令牌轮换在事务前限流。模型按 Key 批量 UPSERT，保留已有映射、端点和启停状态。前端轮询进度，历史状态日志保存在 `tts.system_task_logs`。
- **上游管理**：`src/client/pages/UpstreamPage` 的四个列表由 URL 决定搜索和选中状态。面板始终横向排列，按屏幕宽度展示一列、两列或四列，横滑停下时吸附到面板边缘。站点、账号、API Key 可整行点选，行内操作独立触发；选中变化只重载查询条件受影响的下级列表。数据库 ID 以字符串传给客户端，避免 JavaScript 数字精度问题。
- **图标**：优先从 `@gravity-ui/icons` 引入，缺少合适图标时使用 `@iconify/react`。禁止手写 SVG；两者都没有合适图标时，及时告知用户，由用户寻找合适的图标库。
- **油猴脚本**：`src/userscript/` 由 `tsconfig.userscript.json` 严格类型检查，Vite 将 `main.ts` 和业务模块打成单文件 IIFE。服务端生成安装元数据和实例配置。新版 PAT 读取上游可授予的权限目录并全选；保留旧版 token 流程。以 `src/shared/script.ts` 为脚本版本的唯一来源。鉴权和免登测试使用合成响应，不调用真实上游。
- **校验**：提交前运行 `npm run typecheck`、`npm run lint`、`npm test`、`npm run build`；测试上游写操作时使用模拟响应或经授权的独立实例。

<!-- hono-cli:start -->
## Hono CLI

- Verify changes with Hono CLI instead of a browser or curl: `npx hono request <path>`, `npx hono batch -` for flows. Run `npx hono --help` first.
<!-- hono-cli:end -->
