# 囤囤鼠 · TunTunShu

个人使用的 new-api 上游管理台。页面按站点 → 账号 → API Key → 上游模型排列，支持跨列搜索、下钻、分页、同步、签到和统一模型映射。「囤囤鼠脚本」提供快捷录入和上游账号登录。

## 开发和构建

需要 Node.js 24+ 和 PostgreSQL。把 `.env.example` 复制为 `.env`，填写 `AUTH_KEY`、`DATABASE_DSN`。`PORT` 默认 `4025`，`TZ` 默认 `Asia/Shanghai`。

```sh
npm install
npm run dev
npm run typecheck
npm run lint
npm test
npm run build
npm start
```

开发用 Vite，生产用 Node.js 加载 `dist/server/index.mjs`。构建输出 `dist/client`、`dist/server` 和 `dist/userscript`；部署时一起上传，并通过运行环境注入配置。管理页在 `/#/upstream`，登录页在 `/#/login`。

## OpenAI 兼容网关

`src/server/openai-compatible-api/` 引入自 [4x25/openai-compatible-api](https://github.com/4x25/openai-compatible-api/tree/3303307bfcf53eade48654bc55f606411e9fdb60) 的 Hono 网关，随本应用一起运行。供应商路径为 `inception`、`ifm`、`agnes`，完全透传路径为 `_`。

使用方的 baseURL 支持两种形式：

```text
https://tts.example.com/<provider>/v1
https://tts.example.com/<provider>/https://upstream.example/v1
```

客户端在 baseURL 后追加 `/models`、`/chat/completions`、`/images/generations`、`/images/edits` 或 `/videos`（含任务查询和内容下载），由供应商适配器处理。`/_/https://upstream.example/任意路径` 支持原始请求和响应透传。网关提供 CORS、流式转换和 OpenAI 格式错误。

透传响应附加 `Content-Security-Policy: sandbox`，在浏览器中隔离上游文档与管理页面的凭据。

`/_` 是不要求管理密钥的通用 HTTP(S) 透传代理，会将请求头转发至调用方指定的上游，也可访问内网地址。公网部署时应在反向代理或平台入口处为其配置访问控制。

网关请求携带**上游凭据**：优先读取 `Authorization`，其次读取 `x-api-key`。管理接口 `/api/*` 使用 `AUTH_KEY`。供应商默认地址可通过 `${PROVIDER}_BASE_URL` 覆盖，例如 `IFM_BASE_URL`；`UPSTREAM_TIMEOUT_MS` 默认 `300000` 毫秒。更多供应商参数见[源项目文档](https://github.com/4x25/openai-compatible-api#供应商)。

## 旧库导入与切换

新应用使用 PostgreSQL `tts` schema。`npm run db:migrate` 初始化版本化结构，服务启动也会执行。旧 `public` 数据只在导入时读取。业务记录保留原 ID，新系统只记录自己的任务日志。

从迁移版本 3 起，`tts` 下所有表都由 PostgreSQL 维护 `created_at` 和 `updated_at`。新增记录默认使用当前时间，之后只有记录内容发生变化时才刷新 `updated_at`。升级已有 `tts` 数据时，任务日志沿用创建时间，导入记录沿用导入时间，其余缺失时间用迁移时间补齐。导入旧 `public` 数据时保留原始时间，只有一个时间时用它补齐另一个，两者都缺失时用导入时间。

```sh
# 迁移预览：先停止新版实例，旧服务仍可使用 public
npm run db:import-legacy

# 正式切换：先停止旧服务与预览实例，再导入最终快照，然后启动新版
npm run db:import-legacy -- --final
```

预览和最终导入各执行一次，成功后重试会跳过。最终导入在同一个事务里把预览业务表和任务日志移到 `tts_legacy_preview`，再从一致的旧库快照重建 `tts` 业务表。新版只查询 `tts`，因此旧服务在预览后删掉的记录只留在归档里。预览期间在新版做的业务修改也随预览表归档，正式切换后的任务日志从空表开始。旧 `public` 表保留原样；导入失败时，有效表、归档和完成标记一起回滚。

可用独立的临时 PostgreSQL 实例验证导入流程。`TTS_TEST_PG_BIN` 指向 PostgreSQL 服务端的 `bin` 目录，测试会在本机临时目录初始化集群、通过 Unix socket 运行，并在结束后清理：

```sh
TTS_TEST_PG_BIN=/path/to/postgresql/bin npm test -- src/server/db/import-legacy.test.ts
```

从后台安装「囤囤鼠脚本」后刷新控制台。脚本请求和自动更新会沿用安装时浏览器地址栏中的协议、域名和端口。若原先装过 2.1.2，升级时在扩展里切换到新版脚本，确保同一页面只有一个脚本实例。
