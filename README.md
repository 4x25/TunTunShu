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

新应用使用 PostgreSQL `tts` schema。`npm run db:migrate` 初始化版本化结构，服务启动也会执行。旧 `public` 数据只在导入时读取。业务记录保留原 ID；新系统任务日志从空表开始。

```sh
# 迁移预览：旧服务仍可使用 public
npm run db:import-legacy

# 正式切换：先停止旧服务与预览实例，再导入最终快照，然后启动新版
npm run db:import-legacy -- --final
```

预览和最终导入各执行一次，成功后重试会跳过。最终导入按 ID 合并仍在旧库的记录，两次快照间仅存在于预览的数据会保留。预览期间应避免新增或修改将要从旧库导入的记录，以免 ID 冲突或被最终快照覆盖。旧 `public` 表继续保留。

从新版后台安装「囤囤鼠脚本」3.0.0 后刷新控制台。若原先装过 2.1.2，升级时在扩展里切换到新版脚本，确保同一页面只有一个脚本实例。
