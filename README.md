# 囤囤鼠 · TunTunShu

个人使用的 new-api 上游管理台。页面按站点 → 账号 → API Key → 上游模型排列，支持跨列搜索、下钻、分页、同步、签到和统一模型映射。「囤囤鼠脚本」提供快捷录入和上游账号登录。

## 开发和构建

需要 Node.js 24+ 和 PostgreSQL。把 `.env.example` 复制为 `.env`，填写 `AUTH_KEY`、`DATABASE_DSN`。`PORT` 默认 `4025`，`TZ` 默认 `Asia/Shanghai`；反向代理部署可用 `PUBLIC_ORIGIN` 指定脚本安装和更新使用的外部地址。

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

## 旧库导入与切换

新应用使用 PostgreSQL `tts` schema。`npm run db:migrate` 初始化版本化结构，服务启动也会执行。旧 `public` 数据只在导入时读取。业务记录保留原 ID，新系统只记录自己的任务日志。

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

从新版后台安装「囤囤鼠脚本」3.0.0 后刷新控制台。若原先装过 2.1.2，升级时在扩展里切换到新版脚本，确保同一页面只有一个脚本实例。
