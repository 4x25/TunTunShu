# 囤囤鼠 · TunTunShu

个人使用的 New API 和 Sub2API 上游管理台。页面按站点 → 账号 → API Key → 上游模型排列，支持跨列搜索、下钻、分页、同步、签到和统一模型映射。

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

如果 npm 镜像尚未同步 `lmfpd-sdk` 的所需版本，可使用 `npm install --registry=https://registry.npmjs.org` 安装依赖。

## 上游录入

新建或编辑站点时，填写 Origin 后点击「自动识别」可同时获取站点类型和名称。迁移版本 4 将已有站点归为 New API。切换站点类型前需要先处理已关联的账号。

展开站点表单底部的「高级设置」，可在「请求头覆盖」中逐行编辑或切换到 JSON 模式，例如 `{"User-Agent":"MyClient/1.0","X-Source":"admin"}`。名称按大小写不敏感匹配，值须为字符串。新站点默认关闭覆盖。右侧开关控制是否使用这些请求头。要清空配置，删除全部行或填写 `{}` 后保存。

同一面板还可开启「自定义签到」，使用 Monaco Editor 编写 TypeScript 的 `supportsCheckin(site, account)`、`isCheckedIn(site, account)` 和 `checkin(site, account)`。三个函数都接收站点与账号的完整数据库记录。`Site`、`Account`、`CheckinResult` 类型会自动补全。脚本默认示例使用 New API 的签到接口；其他上游请按实际协议调整。自定义签到对 New API 和 Sub2API 均生效，关闭开关后恢复站点类型对应的内置行为，已保存脚本仍保留。站点检测调用签到能力判断，账号检测同步今日签到状态，手动和批量签到执行同一组函数。

Monaco 从 `https://g.alicdn.com/code/lib/monaco-editor/0.58.0/min/vs` 按需加载。管理员保存的脚本会由服务端使用 TypeScript 编译，并在 Node.js 进程中直接执行；账号对象包含访问和刷新令牌。脚本可以调用 Node.js 与网络 API，请只运行自己编写并信任的代码。

升级已有数据库时，为 `public.sites` 直接添加以下列；均为向前兼容的可空或带默认值字段，不改写现有站点数据：

```sql
ALTER TABLE public.sites
  ADD COLUMN IF NOT EXISTS custom_checkin_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS custom_checkin_script text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS custom_checkin_supported boolean;
```

管理页通过 `GET /api/sites?includeRequestHeaders=true` 随站点列表读取已保存的请求头和开关状态，编辑时直接使用该行数据。请求头值在列表响应和编辑表单中均为明文，变更 Origin 时请核对接收地址。

「自动识别」使用表单中当前启用的请求头。启用并保存后，管理台服务端对该站点的检测、账号与 Key 操作、签到、令牌续期、模型同步和诊断都会使用这些请求头。

固定 `Authorization` 会覆盖各账号和 Key 自动生成的同名鉴权头。录入 Sub2API 令牌或通过 New API 令牌自动识别用户时，如果覆盖会导致无法核实令牌归属，可先关闭请求头覆盖再录入。

- **New API**：使用访问令牌，旧版令牌需同时填写用户 ID。
- **Sub2API**：填写 `refresh_token` 即可保存，用户 ID 和默认名称由上游返回。余额取自账号资料，已用金额取自累计实际费用。安装最新版囤囤鼠脚本后，点击账号的「登录」，管理页通过 URL 的 `#__tts_upstream_login__?` 片段传递 Access Token。脚本随即清除片段，核对用户身份后进入控制台。每个免登标签页使用自己的 `sessionStorage` 读写登录态和站点偏好，可同时打开同一站点的多个账号，刷新后仍保持隔离；同源 iframe 内嵌页沿用当前标签页的登录态，快捷录入胶囊只在顶层页面显示。令牌过期时，先在管理页检测账号，再点击「登录」。

从后台安装「囤囤鼠脚本」后刷新控制台。脚本请求和自动更新会沿用安装时浏览器地址栏中的协议、域名和端口。若原先装过 2.1.2，升级时在扩展里切换到新版脚本，确保同一页面只有一个脚本实例。

在 Sub2API 页面点击「快捷录入」，脚本会读取当前登录态，确认上游 API Key 列表完整且为空时按可用分组创建默认 Key，再保存站点和账号。囤囤鼠立即返回账号 ID，并在后台同步账号资料、Key 和模型；录入过程留在当前 Sub2API 页面。重复录入同一用户会先确认，再更新保存的 Refresh Token。

## 模型指纹验证

点击上游模型的「指纹验证」后，服务端使用 [Dubias 官方 SDK](https://lm.ikale.io/docs/sdk) 生成三条挑战，按所选协议并发请求当前上游模型，再由 SDK 在本地评分。采样会消耗上游额度。结果展示参考库的日期、模型数和前十名候选。置信度仅在库内比较，库外模型也可能与某个候选高度相似。

首次验证时，SDK 从 `https://lm.ikale.io/data/` 或备用源 `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/` 下载约 7.5 MB 的参考数据。Linux 默认缓存文件为 `~/.cache/lmfpd/data.bin`。容器部署可将 `XDG_CACHE_HOME` 指向可写的持久化目录，SDK 会使用其中的 `lmfpd/data.bin`。

距上次检查满 24 小时后，下一次验证使用已有缓存，同时在后台检查更新。下载成功后，后续验证自动加载新库；检查失败时继续使用已有缓存。首次加载失败时，页面会提示重试，采样请求会等参考库可用后再发送。自动化测试通过开发依赖 `lmfpd-data` 在本地模拟下载。

## 每小时批量任务

外部调度平台使用 `Authorization: Bearer <AUTH_KEY>`，每小时按下表顺序发起 `POST`。每次请求返回 `202` 和 `taskId` 后，轮询 `GET /api/tasks/:taskId`，等 `done` 为 `true` 再启动下一步。结果包含 `total`、`success`、`failed`、`skipped` 和各项 `results`。任务在进程内执行，完成后保留一小时。

| 顺序 | 接口 | 内容 | 并发站点数（默认） |
| --- | --- | --- | --- |
| 1 | `/api/tasks/site-check` | 检测已启用的站点 | `SITE_CHECK_CONCURRENCY=32` |
| 2 | `/api/tasks/account-sync?skipModels=true` | 同步账号、余额、用量和 Key，将模型拉取留给第 4 步 | `ACCOUNT_SYNC_CONCURRENCY=16` |
| 3 | `/api/tasks/account-checkin` | 签到；Sub2API 和当天已签到的 New API 账号计入 `skipped` | `ACCOUNT_CHECKIN_CONCURRENCY=32` |
| 4 | `/api/tasks/key-model-sync` | 拉取已启用 Key 的模型，每个 Key 用一条 SQL 批量写入模型 | `KEY_MODEL_SYNC_CONCURRENCY=8` |

New API 和 Sub2API 都按 Key 同步模型。拉取成功后，系统保留同名模型的映射、端点和启停设置，删除本次列表中缺失的上游模型。成功返回 `{"data":[]}` 时，系统会清空该 Key 下的上游模型。请求失败或响应格式错误时保留原列表。

同一站点的任务按入队顺序执行，不同站点可并发。四类批量任务与单项检测、签到、拉取共用每进程的总上限 `TASK_CONCURRENCY=32`。上表按批量任务类型进一步限制站点数。例如，32 个 New API 站点同时检测时，每站并行获取状态和性能数据，最多可同时发出 64 个 HTTP 请求。账号检测附带的新 Key 模型拉取计入账号检测任务。

`DATABASE_POOL_SIZE` 控制每个进程的 PostgreSQL 连接数上限，默认 10。Sub2API 令牌轮换在开启事务前排队，同时最多使用连接池的一半（向下取整，至少 1 个）。这些环境变量均可选，取正整数，修改后重启服务生效。部署多个进程时，请按数据库总连接配额分配每个进程的上限。

账号检测会按需轮换 Sub2API 的两种令牌。JWT 缺失、过期、剩余有效期达到提前量，或距上次续期已满 22 小时，都会触发续期。提前量取 2 小时和 JWT 有效期一半中的较小值。比如 24 小时有效的 JWT，在第 22 小时开始续期。遇到「登录失败，需人工处理」时，在上游完成验证，再编辑账号填写新的 `refresh_token`。

## OpenAI 兼容网关

`src/server/openai-compatible-api/` 引入自 [4x25/openai-compatible-api](https://github.com/4x25/openai-compatible-api/tree/3303307bfcf53eade48654bc55f606411e9fdb60) 的 Hono 网关，随本应用一起运行。供应商路径为 `inception`、`ifm`、`agnes`、`emrank`，完全透传路径为 `_`。

使用方的 baseURL 支持两种形式：

```text
https://tts.example.com/<provider>/v1
https://tts.example.com/<provider>/https://upstream.example/v1
```

客户端在 baseURL 后追加 `/models`、`/decisions`、`/embeddings`、`/chat/completions`、`/images/generations`、`/images/edits` 或 `/videos`（含任务查询和内容下载），由供应商适配器处理。`/_/https://upstream.example/任意路径` 支持原始请求和响应透传。网关提供 CORS、流式转换和 OpenAI 格式错误。

透传响应附加 `Content-Security-Policy: sandbox`，在浏览器中隔离上游文档与管理页面的凭据。

`/_` 是不要求管理密钥的通用 HTTP(S) 透传代理，会将请求头转发至调用方指定的上游，也可访问内网地址。公网部署时应在反向代理或平台入口处为其配置访问控制。

网关请求携带**上游凭据**：优先读取 `Authorization`，其次读取 `x-api-key`。管理接口 `/api/*` 使用 `AUTH_KEY`。供应商默认地址可通过 `${PROVIDER}_BASE_URL` 覆盖，例如 `IFM_BASE_URL`；`UPSTREAM_TIMEOUT_MS` 默认 `300000` 毫秒。更多供应商参数见[源项目文档](https://github.com/4x25/openai-compatible-api#供应商)。

### EMRank 决策与嵌入

将 OpenAI SDK 的 `baseURL` 设为 `https://tts.example.com/emrank/v1`，`apiKey` 填 EMRank 密钥。上游默认地址为 `https://emrank.tech/v1`，可通过 `EMRANK_BASE_URL` 覆盖。

| 网关接口 | 用法 |
| --- | --- |
| `GET /emrank/v1/models` | 实时拉取当前凭据可见的决策和嵌入模型，使用返回的完整 `id`。 |
| `POST /emrank/v1/decisions` | 接收 [OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions) 请求，转换为上游 `/systemone`。支持在一次请求中混合判断、选择和评分，按提问顺序返回 `answers`。 |
| `POST /emrank/v1/embeddings` | 支持文本、Token ID 序列及两者各自的批量形式。`encoding_format` 可选 `float` 或 `base64`，`dimensions` 由上游模型校验。 |

```ts
import OpenAI from 'openai'

const client = new OpenAI({
  baseURL: 'https://tts.example.com/emrank/v1',
  apiKey: process.env.EMRANK_API_KEY,
})
const models = await client.models.list()
console.log(models.data.map((model) => model.id))

const decision = await client.decisions.create({
  model: 'cloudflare/clef-flash',
  input: '订单重复扣款，请退还多收的金额。',
  questions: [{ type: 'predicate', name: 'refund', instructions: '用户是否在申请退款？' }],
})
const vectors = await client.embeddings.create({
  model: 'Pro/BAAI/bge-m3',
  input: ['重复扣款', '申请退款'],
})
```

Clef 每次可提交 1–64 道题，选择题有 2–255 个选项，评分题有 2–10 个有序等级。`input` 可传文本或消息与工具调用记录，`input_json` 保留结构化数据。图片使用 PNG、JPEG 或 WebP 的 Base64 Data URL，每次最多 4 张。网关按出现顺序将图片放入 System One 的共享 `images`，在原位置以编号引用。决策和嵌入接口均一次返回完整 JSON。

## 数据库迁移

应用使用 PostgreSQL `public` schema。`npm run db:migrate` 初始化版本化结构，服务启动时也会执行。迁移版本、业务记录、任务日志、索引、序列和时间戳触发器均保存在该 schema。

新建数据库会自动创建站点请求头字段。已有数据库升级时，在启动新版服务前执行一次：

```sql
ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS request_headers jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS request_headers_enabled boolean NOT NULL DEFAULT false;
```

从迁移版本 3 起，所有业务表和任务日志的 `created_at`、`updated_at` 均由 PostgreSQL 维护。新增记录默认使用当前时间，之后只有记录内容发生变化时才刷新 `updated_at`。升级已有表时，任务日志沿用创建时间，其余缺失时间用迁移时间补齐。

可使用独立 PostgreSQL 实例验证数据库迁移和上游同步流程。`TTS_TEST_PG_BIN` 指向 PostgreSQL 服务端的 `bin` 目录，测试会在本机临时目录初始化集群、通过 Unix socket 运行，并在结束后清理：

```sh
TTS_TEST_PG_BIN=/path/to/postgresql/bin npm test
```

## 云端浏览器验证

`/#/browser` 是独立的临时浏览器，适合在云机上手动登录和完成人机验证。它与站点、账号和 API Key 管理相互独立。**同一服务进程的所有管理员共享一个画面和登录态**。请通过 HTTPS 访问管理台，完成验证后点击「停止浏览器」。切换页面或退出管理台会保留运行中的会话，停止时会清理临时目录。

### 部署

生产启动前会通过 `scripts/install-obscura.mjs` 自动下载并校验 [Obscura](https://github.com/h4ckf0r0day/obscura/releases) v0.3.0 的官方 Linux x86_64 或 arm64 标准渲染版，保存到用户缓存目录并复用已有可执行文件。运行用户需要有网络访问 GitHub Release、可写的缓存目录和执行权限。也可以通过 `OBSCURA_BIN` 指向云机预装的二进制，跳过自动下载。自编译时在 Obscura 仓库执行 `cargo build --release -p obscura-cli --bin obscura --features render`，推荐在资源充足的机器上构建。所用版本需支持 `serve --ready-file`、CDP Bearer 鉴权和 JPEG 截图（[对照源码](https://github.com/h4ckf0r0day/obscura/tree/d7f03a4f6effda4907c6ea2464120dc30bff32c5)）。

| 配置 | 默认值与作用 |
| --- | --- |
| `OBSCURA_BIN` | 可选。指定预装的 Obscura 命令或绝对路径，设置后跳过自动下载。 |
| `TTS_OBSCURA_INSTALL_DIR` | 可选。自动下载二进制的版本目录父路径，`v0.3.0` 会作为下级目录；默认使用 `$XDG_CACHE_HOME/tuntunshu/obscura` 或 `$HOME/.cache/tuntunshu/obscura`。 |
| `OBSCURA_FONT_DIR` | 可选。中文显示为方框时，指定含中文字体的目录，支持 TTF、TTC、OTF、OTC。目录会递归加载，建议只放需要的字体。 |
| `OBSCURA_V8_FLAGS` | `--max-old-space-size=256 --max-semi-space-size=4 --optimize-for-size`，限制 V8 老生代和新生代半空间，单位为 MiB。 |
| `TTS_BROWSER_IDLE_MS` | `1800000`（30 分钟），最小 `60000`。状态和截图轮询不延长空闲时间。 |
| `TTS_BROWSER_RSS_LIMIT_MB` | `400`。Linux 上每 2 秒采样 Node.js 和 Obscura 的合计 RSS，达到阈值就停止浏览器。 |

生产入口 `npm start` 在管理员点击「启动浏览器」后才创建子进程。Vite 开发入口的启动接口返回 503。每个进程保留一个页面、一个 CDP 连接，使用 1024 × 768 视口和 JPEG 预览。CDP 监听 `127.0.0.1` 的随机端口，每次启动生成独立密钥。导航限公网 HTTP(S) 地址，服务端校验地址和 DNS 结果，同时保留 Obscura 的私网访问保护。多实例部署时，请将同一管理会话的请求路由到同一进程。

### 云机验收

1. 登录管理台，打开「浏览器验证」并启动。可在新会话的空白页点击「检测出口 IP 和 UA」。浏览器和后端将分别访问 `https://www.cloudflare.com/cdn-cgi/trace`；页面显示两项对比结果和时间。浏览器与管理台的上游请求默认共用 `src/server/request-headers.ts` 中的固定 User-Agent，站点启用的自定义同名请求头仍优先。检测结果仅代表当次到 Cloudflare 的链路。
2. 在地址栏输入完整网址并按回车。可在画面上滚动，点击目标输入框后输入或粘贴。按 Tab 或 Esc 退出输入，切换输入框请直接点击。网页切换、画面中断或操作失败时，等待新画面并重新点击输入框。用自己的测试账号手动完成验证和登录，检查前进、后退、刷新及网站正常续期后能否保持登录。具体结果取决于目标站点的会话策略和浏览器兼容性。
3. 点击「会话日志」查看 `process.memory`，停止后查看 `session.stopped` 的 `peakCombinedRssKb`（采样峰值，KiB）。在 512 MB 云机上同时核对平台的内存峰值，给系统、数据库和其他任务预留空间。采样间隔内可能出现更高的瞬时占用。触发 `process.memory_limit` 时可减少字体、并发任务或网页负载。

## 应用日志

`/#/logs` 汇总服务启停、数据库迁移、HTTP、管理 API、任务、网关、Obscura 进程和浏览器操作。可按时间、级别、来源、关键词、请求 ID、任务 ID 和浏览器会话 ID 筛选。管理 API 和网关响应中的 `X-TTS-Request-Id` 可用于定位请求。最新一页实时更新，历史页每页 200 条。浏览器操作只记录类型和耗时，进程输出只统计字节数；密码、令牌、Cookie、浏览器存储、请求正文和键盘输入原文均排除在应用日志之外。

迁移版本 7 创建 `public.application_logs`。`TTS_LOG_LEVEL` 默认为 `info`，可选 `debug`、`info`、`warn`、`error`。成功的高频轮询按 `debug` 记录。服务启动时及之后每小时清理一次，默认保留最近 7 天、最多 50,000 条，可分别设置 `TTS_LOG_RETENTION_DAYS` 和 `TTS_LOG_MAX_ROWS`。数据库暂时不可用时，每个进程在内存中保留最近 1,000 条待写日志，恢复后补写；实时流仍可接收该进程的新事件。

日志接口使用管理 Bearer 鉴权。反向代理需允许 `/api/logs/stream` 持续传输 SSE，关闭响应缓冲。

| 接口 | 用途 |
| --- | --- |
| `GET /api/logs` | 按时间倒序查询，用返回的 `nextCursor` 作为下次查询的 `cursor`。 |
| `GET /api/logs/stream` | 按筛选条件订阅本进程的实时事件。 |
| `GET /api/logs/export` | 按当前筛选导出 JSONL，最多 5,000 条。 |
| `DELETE /api/logs` | 清空全部应用日志；可传 ISO 8601 格式的 `before`，仅清理该时间之前的记录。页面的「清空日志」作用于全部应用日志。 |
