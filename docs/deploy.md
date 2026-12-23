# 部署与 GitHub Actions

生产站由 [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) 连接本仓库，在 push 到默认分支 `main` 时自动构建并部署。这条线和合成大模型（`tyler4400/merge-models`）相同：不经过 GitHub Actions 推代码，也不使用 Actions 部署 Worker。仓库里的 Actions 只负责 CI、定时抓取和保活。

线上 Worker 名称为 `gold-price`，生产域名是 [`https://daily-gold.tyler4400.com/`](https://daily-gold.tyler4400.com/)，已在 `wrangler.toml` 用 `[[routes]]`（`custom_domain = true`）声明。workers.dev 地址 `https://gold-price.tyler4400g.workers.dev` 仍指向同一 Worker，`workers_dev` 与 `preview_urls` 均保持开启。本文不再使用 `YOUR_WORKER_HOST`、`YOUR_D1_DATABASE_ID` 占位符。不要把 token 或 `INGEST_TOKEN` 写入仓库、issue、日志或 `.dev.vars`。

## 1. Workers Builds

Git 集成已连接到 `tyler4400/gold-price`，生产分支为 `main`。配置与合成大模型对齐，并按本仓库的包管理器改用 pnpm：

| 项 | gold-price | 对照：merge-models |
| --- | --- | --- |
| 生产分支 | `main` | `master` |
| 根目录 | `/` | `/` |
| 构建命令 | `pnpm run build` | `npm run build` |
| 部署命令 | `npx wrangler deploy` | `npx wrangler deploy` |
| 预览命令 | `npx wrangler preview` | `npx wrangler preview` |
| 构建缓存 | 开启 | 开启 |
| 路径过滤 | 包含 `*`，无排除 | 包含 `*`，无排除 |
| 预览构建 | 开启（其它分支） | 开启 |

合并到 `main` 会触发生产构建；其它分支的 push 只更新 Preview，不影响线上。不要新增 GitHub Actions 部署 workflow。构建使用的是已有账号级 Workers Builds token（与 one-ip 共用），不是仓库 secret。

`wrangler.toml` 的 `[[previews.d1_databases]]` 指向共享测试 D1 `test`（`migrations_table = "gold_price_migrations"`），并与生产隔离（D1 绑定不会自动继承到 `[previews]`，必须显式声明）。预览环境显式设置 `EMAIL_DELIVERY_ENABLED = "false"`，不挂 Queue/Cron、不配生产邮件或签名密钥，行情只读接口正常可用，提醒写接口优雅返回 503。预览构建跑 `npx wrangler preview`，不影响 `main` 上的 `npx wrangler deploy`。

构建命令会执行 `pnpm typecheck && vite build`，产物在 `dist/`。Wrangler 按 `wrangler.toml` 的 `[assets]` 把静态资源和 Worker API 一起发布。本地校验可用：

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

`pnpm run deploy`（`wrangler deploy`）仅在明确需要手动补发时使用，日常发布以 Workers Builds 为准。

## 2. D1

生产数据库名称是 `gold-price`，`database_id` 已写入顶层 `wrangler.toml` 的 `[[d1_databases]]`。保留 `binding = "DB"`、`database_name = "gold-price"` 和 `migrations_dir = "migrations"`。不要替换 `env.local` 的全零占位 ID。

D1 database ID 是资源标识，不是鉴权密钥。任何情况下都不能把 token 写入 `wrangler.toml`。

初始迁移 `0001_initial.sql` 已在远端生产库应用，并由 Wrangler 的 `d1_migrations` 表跟踪。后续新增 `migrations/` 中的 SQL（如 `0002_alert_delivery.sql`）后，在可信环境分别对生产库与预览测试库执行：

```bash
# 1) 生产库 gold-price（必须先于合并部署执行）
pnpm exec wrangler d1 migrations apply DB --remote

# 2) 分支预览共享测试库 test（使用独立配置与独立跟踪表 gold_price_migrations，不干扰同库其它表）
pnpm exec wrangler d1 migrations apply PREVIEW_DB --remote --config wrangler.preview-migrations.toml
```

确认目标数据库再执行。`pnpm db:migrate:local` 只改本地 `.wrangler/` 库；`[env.local.triggers]` 已显式设置 `crons = []`，避免继承顶层 Cron。命令说明见 [Wrangler D1 文档](https://developers.cloudflare.com/workers/wrangler/commands/d1/) 与 [Workers Previews D1 迁移说明](https://developers.cloudflare.com/workers/previews/resources/#d1-migrations)。

## 3. Worker 与 GitHub secrets

`INGEST_TOKEN` 同时存在于 Worker secret 和 GitHub 仓库的 Actions secret；两端必须相同。`INGEST_URL` 只在 GitHub 仓库 secret 中，值为任意指向该 Worker 的 HTTPS origin（不带 `/api/ingest`、路径、查询参数、片段或凭据），例如 `https://daily-gold.tyler4400.com` 或 `https://gold-price.tyler4400g.workers.dev`。scrape job 把 `INGEST_URL` 映射为 `WORKER_BASE_URL`，把 `INGEST_TOKEN` 映射为同名环境变量。

轮换时在可信环境生成新的高强度随机值，同步更新 Worker secret 与 GitHub `INGEST_TOKEN`，再手动补跑 Scrape 验证。不要把值放在命令参数、文档、issue、日志、Git URL、前端代码或任何 `VITE_*` 变量中。不要把生产值写入 `.dev.vars`。不需要向 CI 提供 Cloudflare 凭据，也不需要名为 `WORKER_BASE_URL` 的仓库变量。

如需手动更新：

```bash
pnpm exec wrangler secret put INGEST_TOKEN
# 仅在交互提示中输入值
printf '%s' "$INGEST_TOKEN" | gh secret set INGEST_TOKEN --repo tyler4400/gold-price
printf '%s' 'https://daily-gold.tyler4400.com' | gh secret set INGEST_URL --repo tyler4400/gold-price
```

`wrangler secret put` 会立即创建一个新版本并部署，不要在即将被构建覆盖的窗口里误改其它绑定。

## 4. 验收

```bash
curl --fail-with-body 'https://daily-gold.tyler4400.com/healthz'
curl --fail-with-body 'https://daily-gold.tyler4400.com/api/latest'
```

健康检查应返回 `status: "ok"`；尚未抓取时 latest 的 `items` 为空属于正常情况。构建产物 `dist/`、`.wrangler/`、本地密钥文件和 `preview-api/` 均不提交到仓库。

在 **Actions → Scrape → Run workflow** 选择 `main` 并运行。合并本身只触发 CI 和（若有代码变更）Workers Builds，不触发 scrape 或 keepalive。

在运行详情中检查 **Check ingest secrets** 和 **Scrape and upload**：

- 任一 secret 为空，配置检查以非 0 退出，中文日志指向仓库 Settings 并说明 `INGEST_URL`、`INGEST_TOKEN` 的配置方式；不回显值，不执行抓取上报。
- CLI JSON 日志的 `summary.uploaded` 应为 `true`、`exit_code` 为 `0`，并包含 `accepted`、`updated`、`ignored` 计数。失败时查看 `error`、逐项 `failures` 或 `upload_error` 的脱敏摘要。
- 失败判定沿用现有 CLI：`sge_au9999` 和 `china_gold_base` 两项都失败、无有效记录或上报失败均退出非 0；一个关键项成功且上报成功即可通过，个别品牌失败不补造数据。

随后再查 `/api/latest`，确认 `items` 非空，包含 `sge_au9999`、`china_gold_base` 两个关键项，核对各项 `date`、`fetched_at` 和价格。若某关键项缺失，即使 job 因另一项成功而通过，也应按失败摘要排查对应来源并手动补跑。已有旧数据不会因源失败被删除，所以“存在该项”不等于“本轮刷新成功”；要同时检查日期和本轮摘要。节假日或源站未更新时不要把旧报价日期当作今天。

上报失败时先核对 URL 格式与两端密钥一致性、Worker secret 是否存在及远端迁移是否完成；401 常为鉴权不匹配，503 需检查服务端配置或数据库。修复后重新 **Run workflow**。不要将完整敏感配置贴入 issue 或日志。

## 5. 自定义域名与可观测性

生产自定义域名 `daily-gold.tyler4400.com` 已绑定，并写在 `wrangler.toml` 的 `[[routes]]` 中（`custom_domain = true`），后续 `wrangler deploy` 会保留该绑定。`workers_dev` 与 `preview_urls` 保持开启，workers.dev 与分支预览地址仍可用。说明见 [Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)。

Workers Observability 也写在 `wrangler.toml`：生产与分支预览都开启日志（含 invocation logs）和追踪，采样率为 1（全量）。仅设置 `[observability] enabled = true` 只开日志，追踪需要 `observability.traces.enabled = true`。配置在合并到 `main` 并由 Workers Builds 部署后生效。可在 Cloudflare 控制台该 Worker 的 Observability 页查看日志和追踪。说明见 [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) 与 [Traces](https://developers.cloudflare.com/workers/observability/traces/)。自 2026-12-01 起，持久化的 traces 会计入 [Cloudflare Observability 用量](https://developers.cloudflare.com/observability/pricing/)。

## 6. 调度、CI 与保活

| Workflow | 触发条件 | 权限与行为 |
| --- | --- | --- |
| Scrape | 每日 UTC 01:30 / 02:15 / 03:15、08:15 / 08:45 / 09:30（北京时间 09:30 / 10:15 / 11:15、16:15 / 16:45 / 17:30）；`workflow_dispatch` | `contents: read`；15 分钟超时；运行 `pnpm ingest -- --upload` |
| CI | 所有 `pull_request`；向 `main` 的 `push` | `contents: read`；依次执行 lint、typecheck、test、build，任一步失败即红；无需 secrets、Cloudflare 登录或上报 |
| Keepalive | 每月 1 日 `17 3 1 * *`（03:17 UTC / 北京时间 11:17）；`workflow_dispatch` | 仅 `actions: write`；5 分钟超时；列出本仓库所有 workflows，重新启用 `disabled_inactivity` 项 |

Scrape 与 CI 使用 Ubuntu runner、pnpm 10.32.1、Node.js 24 和 `pnpm install --frozen-lockfile`。Scrape/Keepalive 都没有 `push` 或 `pull_request` 触发。schedule 仅在默认分支生效，并可能延迟或因高负载丢失，不能承诺准点刷新；详见 [GitHub schedule 说明](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)。

每组时段有三次独立抓取机会（cron 分别为 `30 1`、`15 2`、`15 3`、`15 8`、`45 8`、`30 9`，其余字段均为 `*`），均避开整点高峰；原 08:00 调整为 08:15。备用时段始终运行，前次成功也会刷新，不依赖前次 workflow 是否触发。每天由 2 次增为 6 次；本公开仓库使用标准 `ubuntu-latest` runner，额外 Actions 运行分钟仍[免费](https://docs.github.com/en/actions/concepts/billing-and-usage)。

重复上报是幂等的：D1 的 `PRIMARY KEY (date, item_key)` 和 Worker 的 `ON CONFLICT ... DO UPDATE` 保证同日同项只存一行；仅接受 `fetched_at` 不早于现有记录的价格，延迟补跑不会用旧抓取回滚新抓取。周生生每次请求超时为 30 秒，网络/超时最多尝试 3 次、退避 1/2 秒；重试耗尽或解析失败只记录 failure，不上传失败项，因此不会抹去已有价格。

所有分支的定时与手动 scrape 共用 `gold-price-scrape` concurrency group，`cancel-in-progress: false`，不会因后到任务而取消正在上报的任务。后到任务进入等待；按 GitHub 默认队列语义，同组最多一个运行、一个等待，更新的等待任务可能替换旧的等待任务，并非无限 FIFO 队列。详见 [GitHub concurrency 说明](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)。

Keepalive 使用 GitHub 自动提供的工作流 token，通过 `github.rest.actions.enableWorkflow` 调用官方 `PUT /repos/{owner}/{repo}/actions/workflows/{workflow_id}/enable`，无需自行设置额外 secret。它不 checkout、不写保活文件、不创建空 commit、不修改默认分支历史，也不重新启用维护者手动停用的 workflow。API 权限见 [启用 workflow](https://docs.github.com/en/rest/actions/workflows#enable-a-workflow)。重新启用不会立即补抓数据，需要另行手动触发 Scrape。

**这不能保证 100% 自动自愈。** 公开仓库连续约 60 天没有仓库活动时，GitHub 会停用 scheduled workflows，Keepalive 自身也可能被停用。它只能在自身仍能运行时恢复其它因不活跃停用的 workflow，不能将 API 调用或定时运行视为一定重置不活跃计时。详见 [GitHub 停用说明](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)。

维护者仍应每月检查最近成功运行时间和最新数据日期。若 Keepalive 也被停，在 Actions 页面选择该 workflow 并点 **Enable workflow**，再手动运行 Keepalive 与 Scrape；也可先做一次真实仓库活动，检查并启用仍被停用的 workflow 后手动触发。仅浏览 Actions 页面不保证恢复调度，不使用空 commit 或虚假数据文件保活。

## 7. 到价邮件提醒上线配置顺序

> ⚠️ **上线顺序务必先迁移再合码部署**：`main` 合并后 Workers Builds 会立即执行 `npx wrangler deploy`；如果生产库尚未跑完 `0002_alert_delivery.sql` 而 `EMAIL_DELIVERY_ENABLED = "true"` 已生效，`POST /api/ingest` 的同事务 Outbox SQL 会报错。

### 7.1 已创建的 Cloudflare 基础设施
- Queues：`gold-price-alerts`（主队列，低并发慢速消费）与 `gold-price-alerts-dlq`（死信队列）
- Turnstile Widget：`gold-price`（Managed，已绑定 `daily-gold.tyler4400.com` 与 `gold-price.tyler4400g.workers.dev`，Site Key 已写入 `wrangler.toml`）

### 7.2 维护者按序执行的线上准备
1. **在 Resend 控制台添加并验证子域名 `daily-gold.tyler4400.com`**（与顶级域名 `tyler4400.com` 隔离信誉）：
   - 按 Resend 提示在 Cloudflare DNS 添加 `send.daily-gold.tyler4400.com` / `rsend.daily-gold.tyler4400.com`（MX/SPF/CNAME 须灰云 `DNS Only`）与 `resend._domainkey.daily-gold.tyler4400.com`（DKIM TXT）；
   - **切勿开启 Resend Receiving / Inbound**，并保持**关闭 Open/Click Tracking**；
   - 建议在 Cloudflare DNS 追加 `_dmarc.daily-gold.tyler4400.com` TXT：`v=DMARC1; p=none;`；
   - 创建仅限 `daily-gold.tyler4400.com` 且权限为 **Sending access** 的 API Key；
   - 在 Resend → Webhooks 创建 Endpoint：`https://daily-gold.tyler4400.com/api/webhooks/resend`，勾选 `email.sent`、`email.delivered`、`email.delivery_delayed`、`email.bounced`、`email.complained`、`email.failed`、`email.suppressed`，复制 Signing Secret（`whsec_...`）。
2. **先执行远端 D1 迁移**（生产库 `gold-price` 与预览用测试库 `test` 分开执行，**生产库 `0002_alert_delivery.sql` 必须在合并到 `main` 前完成**）：
   ```bash
   # 生产库 gold-price
   pnpm exec wrangler d1 migrations apply DB --remote

   # 预览共享测试库 test（使用 wrangler.preview-migrations.toml 与 gold_price_migrations，不干扰同库 lab_* 表）
   pnpm exec wrangler d1 migrations apply PREVIEW_DB --remote --config wrangler.preview-migrations.toml
   ```
3. **写入生产 Worker Secrets**（仅在交互提示中输入值，绝不提交到仓库）：
   ```bash
   pnpm exec wrangler secret put SIGNING_SECRET         # 32+ 字节高强度随机串（如 openssl rand -base64 32）
   pnpm exec wrangler secret put RESEND_API_KEY         # Resend 发送专用 API Key
   pnpm exec wrangler secret put RESEND_WEBHOOK_SECRET  # Resend Webhook Signing Secret (whsec_...)
   pnpm exec wrangler secret put TURNSTILE_SECRET_KEY   # CF Turnstile Widget 'gold-price' 的 Secret Key
   pnpm exec wrangler secret put ADMIN_TOKEN            # 独立于 INGEST_TOKEN 的管理接口密钥
   ```
4. **合并至 `main` 触发 Workers Builds 部署并验收**：
   - `GET https://daily-gold.tyler4400.com/api/alerts/config` 应返回 `enabled: true` 与对应 `turnstile_site_key`；
   - 用自己邮箱走通「首页订阅 → 查收确认邮件 → `/alert/confirm` 激活 → `/alert/manage` 改阈值 → 手动/触发提醒 → RFC 8058 或退订页退订」；**RFC 8058 最终验收务必在收件箱查看原始邮件源码**，确认有效 `DKIM-Signature` 的 `h=` 字段覆盖了 `List-Unsubscribe` 与 `List-Unsubscribe-Post`；
   - `GET https://daily-gold.tyler4400.com/api/admin/alerts/stats`（带 `Authorization: Bearer <ADMIN_TOKEN>`）核对聚合计数与双桶预算（默认 `auth: 15`、`alert: 75`，合计 90 封/UTC 日）。
