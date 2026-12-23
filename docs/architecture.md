# gold-price 架构设计

## 文档状态与边界

本文记录当前已实现的系统架构。阶段①交付前端壳与配置；阶段②实现本机 adapters、抓取脚本、上报客户端及离线单测；阶段③实现初始三表 SQL 迁移、本地 D1、Worker 行情查询与鉴权 ingest API；阶段④实现前端行情与 CVM 只读预览快照；阶段⑤实现每日 6 次定时抓取、手动补跑、API 保活与 CI；阶段⑥实现 `0002_alert_delivery.sql` 迁移、双确认到价提醒订阅、跨设备 Magic Link 管理、RFC 8058 一键退订、Transactional Outbox + Cloudflare Queues + Cron 恢复投递、UTC 每日双桶预算、Resend 原生 `fetch` 发信与 Svix Webhook 状态对账。

## 数据流

```mermaid
flowchart TD
    Schedule["GitHub Actions schedule<br/>每日 6 次（UTC 01:30–09:30）<br/>北京时间 09:30–17:30"] --> Job["抓取脚本：每源独立 adapter"]
    Manual["workflow_dispatch 手动补跑"] --> Job
    Sources["新浪 / 中国黄金 / 六福 / 周生生<br/>huangjinjiage.cn 品牌备用页"] --> Job
    GHSecret["GitHub Secrets: INGEST_URL / INGEST_TOKEN"] --> Job
    Job -->|"HTTPS POST /api/ingest"| Worker["Cloudflare Worker<br/>静态资源 + 行情/提醒/Webhook/Admin API"]
    Worker -->|"同事务 D1 batch：<br/>daily_prices upsert + Outbox INSERT"| D1[("D1（6 张表）<br/>daily_prices / subscribers / alert_rules<br/>email_messages / email_daily_budget / webhook_events")]
    Worker -->|"ctx.waitUntil 入队"| Queue["Cloudflare Queue<br/>gold-price-alerts (+ DLQ)"]
    Cron["Worker Cron<br/>*/10 * * * * 恢复租约/补队/对账"] --> Worker
    Queue -->|"低并发租约消费"| Worker
    Worker -->|"原生 fetch + Idempotency-Key"| Resend["Resend API<br/>notification@daily-gold.tyler4400.com"]
    Resend -->|"Svix 验签 POST /api/webhooks/resend"| Worker
    Page["浏览器 React 行情页 & /alert/* 落地页"] -->|"同源 HTTPS API + Turnstile"| Worker
    D1 --> Worker
```

抓取任务只负责拉取、校验、归一化、上报；Worker 校验鉴权和请求后在同一 D1 事务中写入 `daily_prices` 并为命中规则写入 `email_messages` Outbox，再经异步 Queue + Cron 投递至 Resend。数据不 commit 回仓库，Worker 托管 Vite `dist/`，浏览器与 API 同源。

### 目录与运行边界

- `src/`：React 行情前端、原生 `<dialog>` 提醒弹窗（`price-alert-modal.tsx`、`turnstile-widget.tsx`）及轻量级 `/alert/*` 独立落地页（`alert-pages.tsx`），ECharts 按需加载；不包含伪造金价。
- `scripts/preview-snapshot.ts`：仅供 CVM 静态预览，GET 本地 Worker 导出 45 份 JSON，默认 `preview-api/` 已忽略；不参与正常 Worker 数据流，不替代阶段⑤调度。
- `ingest/adapters/`：每个来源的独立 adapter；共同输出标准六字段记录。
- `worker/`：零框架原生 TypeScript Worker，包含入口路由与行情 API（`index.ts`、`validation.ts`）、提醒订阅与落地页 API（`subscriptions.ts`、`alert-validation.ts`）、Transactional Outbox / Queue / Cron 状态机（`alerts.ts`、`budget.ts`）、Resend 原生 `fetch` 发信与固定版本模板（`mailer.ts`、`templates.ts`）、Svix Webhook 对账（`webhook.ts`）、HMAC/摘要原语（`crypto.ts`）、Turnstile 与限流（`abuse.ts`）、能力就绪检查（`env.ts`）及最小 Admin 端点（`admin.ts`）。未知 `/api/*` 返回统一 JSON 404。
- `migrations/`：`0001_initial.sql`（基础三表）与 `0002_alert_delivery.sql`（提醒投递扩展字段与 `email_messages`、`email_daily_budget`、`webhook_events`）。
- `wrangler.toml` / `wrangler.preview-migrations.toml`：顶层为生产环境（正式 D1、Queue、Cron、自定义域名）；`[env.local]` 绑定全零占位本地 D1 与显式 `crons = []`；`[previews]` 绑定共享测试库 `test`（`gold_price_migrations`）并显式关闭发信；`wrangler.preview-migrations.toml` 专用于向 Preview `test` 库执行远端迁移。
- `.github/workflows/`：`scrape.yml` 定时抓取/手动补跑、`keepalive.yml` API 保活、`ci.yml` 质量检查。

静态资源路由配置参考 [Cloudflare Assets 配置说明](https://developers.cloudflare.com/workers/static-assets/binding/)；`/api`、`/api/*`、`/healthz` 先交给 Worker，避免 API 被 SPA HTML 掩盖；`/alert/*` 落地页与 API 响应附加 `Referrer-Policy: no-referrer`，首页 `/` 保持 `Referrer-Policy: strict-origin-when-cross-origin` 以兼容 Cloudflare Turnstile 来源校验。

## 数据模型（阶段③ + 阶段⑥，共六张表）

### daily_prices

| 字段         | 类型 / 约束          | 含义                                                            |
| ------------ | ------------------------ | --------------------------------------------------------------- |
| `date`       | TEXT，必填，`YYYY-MM-DD` | 报价数据日期，按 Asia/Shanghai 口径                             |
| `item_key`   | TEXT，必填，白名单       | 稳定数据项标识，见下方数据源清单                                |
| `price`      | REAL，必填，有限且大于 0 | 元/克，入库前统一到两位小数；不接受 NaN、Infinity、空值或零占位 |
| `unit`       | TEXT，固定 `CNY/g`       | 所有入库价格统一人民币元/克                                     |
| `source_url` | TEXT，HTTPS，必填        | 该条记录的来源展示页 URL，服务端限制到对应来源白名单              |
| `fetched_at` | TEXT，UTC ISO 8601，必填 | 实际抓取时刻，区别于报价日期                                    |

唯一键为 **(`date`, `item_key`)**；另建 (`item_key`, `date`) 查询索引。当天早晚两次上报更新同一条记录，不增加日内点。重复上报 upsert 覆盖价格、单位、来源、抓取时刻；完全相同的重试不产生额外行。防止乱序任务把新报价覆盖为旧报价：只有 `fetched_at` 不早于库内值时才更新。

日期优先使用来源明确给出的有效报价日期；无日期时使用抓取时刻的北京时间日期，并在来源说明中交代该限制。源上明确的旧日期不得改成当天。周末、节假日和失败日期允许缺失，不填零、不补造历史。页面显示数据日期，不能拿 `fetched_at` 冒充报价日期。REAL 不用于交易结算；涨跌和阈值比较时统一转为整数分后计算，避免浮点尾差。

### subscribers（阶段⑥扩展）

| 字段                                              | 类型 / 约束          | 含义                                                            |
| ------------------------------------------------- | -------------------- | --------------------------------------------------------------- |
| `id`                                              | TEXT，主键           | 随机订阅者标识                                                  |
| `email`                                           | TEXT，必填           | 邮箱地址，属于个人信息，不进入公开 API、Admin 统计或日志        |
| `email_normalized`                                | TEXT，唯一           | 规范化小写查重值；完整保留 `+` 后缀与点号                       |
| `status`                                          | TEXT                 | `pending` / `active` / `unsubscribed`                           |
| `verified_at`                                     | TEXT，可空           | 邮箱验证成功时间；空值表示未验证                                |
| `verification_token_hash`                         | TEXT，可空           | 确认 Token 的 SHA-256 哈希，绝不保存明文凭据                    |
| `verification_expires_at`                         | TEXT，可空           | 确认凭据有效期（24 小时）                                       |
| `subscription_version`                            | INTEGER，默认 1      | 版本号；确认、退订、永久停发时递增，立即作废旧管理/退订链接     |
| `suppressed_reason`                               | TEXT，可空           | `bounced` / `complained` / `suppressed`，非空时禁止再次发信     |
| `transient_bounce_count` / `last_delivered_event_at` / `last_transient_bounce_at` | INTEGER / TEXT / TEXT | 基于保留的当前版本已应用事件时间戳无序重算的连续临时退信计数（同时间戳送达打断计数；30 天清理保留仍参与活跃连续退信的记录），达 3 次自动暂停规则（`alert_rules.auto_paused_reason = 'transient_bounce'`），仅在真实 `email.delivered` 使计数回落至 `< 3` 时自动恢复因退信暂停的规则并在同批补偿建单 |
| `last_auth_mail_at` / `last_auth_message_id` / `auth_mail_day` / `auth_mail_day_count` | TEXT / TEXT / TEXT / INTEGER | 120 秒防轰炸冷却、绑定当前冷却的消息 ID 与每邮箱 UTC 日最多 5 封认证邮件限额（含跨 UTC 日重试同步校验与确认未消费回退） |
| `created_at`、`updated_at`                        | TEXT，UTC ISO 8601   | 创建与更新时间                                                  |

### alert_rules（阶段⑥扩展）

| 字段                         | 类型 / 约束                 | 含义                                                    |
| ---------------------------- | --------------------------- | ------------------------------------------------------- |
| `id`                         | TEXT，主键                  | 规则标识                                                |
| `subscriber_id`              | TEXT，外键 → subscribers.id | 规则归属                                                |
| `item_key`                   | TEXT，固定 `sge_au9999`     | v1 仅盯上金所基础金价 Au99.99                           |
| `lower_price`、`upper_price` | REAL，可空                  | 下限 / 上限，至少填一项，均为正数；同时填时下限小于上限 |
| `enabled` / `auto_paused_reason` | INTEGER / TEXT          | 用户启停状态与临时退信自动暂停标记（用户主动保存后清空） |
| `rule_version`               | INTEGER，默认 1             | 每次编辑阈值或启停状态递增，隔离新旧版本 Outbox 任务    |
| `last_notified_date`         | TEXT，可空，`YYYY-MM-DD`    | 北京时间最近成功通知日，防止当天重复通知                |
| `created_at`、`updated_at`   | TEXT，UTC ISO 8601          | 创建与更新时间                                          |

### email_messages（Transactional Outbox + 邮件账本）

- 记录全部 `confirm`、`manage`、`alert` 邮件；提醒主键格式 `alert/<rule_id>/<notification_date>/v<sub_ver>-<rule_ver>`，确认邮件主键格式 `confirm/<token_hash前24位>`，管理邮件主键格式 `manage/<uuid>`，每个条目附带独立 `tag_id` 作为 Resend `msg_id` Tag 实现提前到达 Webhook 关联。
- `payload_json` 冻结发信所需完整渲染输入（`templateVersion`、`mailFrom`、`publicBaseUrl`、报价与阈值快照，拒绝非整数或未知 `templateVersion`），`unsubscribe_issued_at_ms` 在最终预算门闸提交后冻结发送时间戳并附 60 秒发送准备容差与 24 小时同日重试余量（保证首发与同日模糊重试自实际发信起均严格满足完整 90 天有效，首发耗时超 55 秒自动重冻且模糊重试逐字节一致），`signing_key_fp` 冻结首次提交所用签名密钥指纹（全链路统一去除密钥首尾空白，支持可选 `SIGNING_SECRET_PREVIOUS` 轮换兼容窗口；确认未消费的 429 释放后同步清空指纹与签发时间，密钥不可复现时停止主动重试），避免 Resend `409 invalid_idempotent_request`。
- `provider_attempted`（0/1）显式区分「尚未向 Resend 提交」与「已提交或结果未知（如响应超时）」：部分唯一索引 `email_messages_active_alert_idx` 覆盖全部 `dispatch_status IN ('pending', 'sending', 'accepted')` 以及**全部 `provider_attempted = 1` 的记录**，确保未知结果任务绝不会在进入 `failed`/`dead_letter`/`cancelled`/`budget_exhausted` 后释放同日占位，并保证迟到的接受证明 Webhook 可安全转入 `accepted` 不触发唯一索引冲突。
- `budget_reserved`（0/1）、`budget_utc_day`、`budget_refunded`（0/1）与 `exhausted_utc_day` 严格分离：仅真正递增过 `email_daily_budget.used` 的任务置 `budget_reserved = 1`，明确未消费时的失败/取消终态与预算退款/冷却释放在同一 D1 `batch()` 内原子提交。

### email_daily_budget 与 webhook_events

- `email_daily_budget`：按 `(utc_day, bucket)` 原子条件递增 `used`，拆分 `auth`（硬上限 15/UTC 日）与 `alert`（硬上限 75/UTC 日），合计 90 封/UTC 日硬上限（环境变量解析强制钳位不超过 15/75）。
- `webhook_events`：以 `svix_id` 为主键幂等去重，保存 `event_type`、`bounce_type`、`email_id`、`tag_id`、`applied`（0/1）与 `applied_token`，确保实时处理、接受后对账与 Cron 补偿扫描共用同一原子状态跃迁；接受后同步对账复用已知邮件元数据、优先处理永久停发事件并限制单次最多 3 条（剩余交由 Cron），Cron 补偿扫描直接 `JOIN email_messages`、永久停发事件优先且不设年龄截断（每次最多 10 条，严守 D1 Free 50 次查询/调用上限）；同时全部 Alert/Auth 资格 SQL 均校验不存在针对当前订阅者的待应用永久停发事件（`NO_PENDING_HARD_SUPPRESS_SQL`），即使对账队列短暂积压也能立即停发；30 天已应用清理保留仍参与活跃连续退信的事件，14 天未应用清理仅删除 `NOT EXISTS` 确实无法关联任何邮件的孤儿事件。

## API 契约（阶段③ + 阶段⑥已实现）

所有 JSON 使用 UTF-8；日期和价格单位采用上文约定。公开接口只读，不返回订阅者数据。未知 item/range 返回 400，不静默替换。错误响应统一为 `{ error: { code, message } }`。

### GET /api/latest

返回 `{ items: [...] }`，每项包含 `item_key`、`date`、`price`、`unit`、`source_url`、`fetched_at`，以及 `previous_date`、`change`、`change_percent`。每个 item 独立取最新数据日期，不能只取全表最大日期，否则单源失败会导致旧但有效的其它品牌消失。

“较昨日”定义为**同一 item 在当前日期之前，上一条有数据的日期**；不是机械的日历前一天，也不是同一天早间抓取值。`change = 最新价 - 前一有效日价`，`change_percent = change / 前一有效日价 × 100`，显示到两位小数，并暴露 `previous_date` 供提示比较基准。没有前值时三项为 null，前端显示「暂无对比」，不显示 0% 来假装持平。空库返回 200 和空 `items`。

### GET /api/history?item=&range=7d|30d|90d|365d

- `item` 必填，为清单中的一个 item_key；`range` 缺省 `30d`，允许 `7d`、`30d`、`90d`、`365d`。
- 范围按北京时间今天结束，包含今天共 N 个日历日，而不是最近 N 个有数据的样本。
- 返回 `{ item_key, unit, range, from, to, points: [{ date, price, source_url, fetched_at }] }`，日期升序，每日最多一点。
- 无数据返回 200 与空 `points`。不补齐节假日或失败日期；前端显式说明缺失，不将图表连线误称连续实测。

### POST /api/ingest

- 生产使用 HTTPS；本地开发允许 localhost/127.0.0.1 的 HTTP origin。请求头 `Authorization: Bearer <INGEST_TOKEN>`、`Content-Type: application/json`。
- body 为 `{ records: [...] }`；每条 records 严格要求 daily_prices 六个字段，不接受其它表或任意 SQL。
- Worker 从 secret 绑定 `env.INGEST_TOKEN` 读取服务端密钥，脚本从进程环境变量 `INGEST_TOKEN` 读取客户端密钥。不得通过 URL 查询参数传 token。
- 缺失或错误凭据返回 401；服务端未配置 secret 时拒绝写入并返回 503，不降级为公开入口。鉴权对两端 token 做 SHA-256 摘要后，以运行时 timingSafeEqual 恒定时间比较固定长度结果；不读取 query token。
- 请求体上限 64 KiB（包括无 Content-Length 的流式请求）、单批 1–100 条；拒绝额外字段。item_key 为白名单，单位固定 CNY/g，价格为正有限数并舍入到分，整数分须在安全整数范围且大于零。报价日期为有效 YYYY-MM-DD、不得早于 2000-01-01 或晚于 fetched_at 的上海日期。source_url 必须精确匹配该 item 在下方清单的 HTTPS 展示页，不允许凭据、额外路径或查询参数。fetched_at 接受 UTC ISO（秒或 1–3 位小数秒，Z 结尾），不得超前服务器时间 5 分钟；入库统一为毫秒精度 UTC ISO，再按时间顺序比较。重复 (`date`, `item_key`) 的歧义批次返回 400；单批任一记录校验失败则整批拒绝，脚本仅提交通过 adapter 校验的记录。
- 验证后使用参数化查询、D1 batch 事务批处理 upsert；同批先读取已有键，再条件写入并通过 RETURNING 统计 accepted 与 updated，避免并发造成计数偏差。依赖 [D1 batch 事务保证](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)，任一 SQL 失败整体回滚；全批成功返回 `{ accepted, updated, ignored }`，其中 accepted 为实际写入/更新总数，updated 为其中更新数，ignored 为因更旧时间戳未写入数。不存在已部分写入却声称全批失败的结果。
- 400 表示请求非法，413 表示过大，429 表示限流，503 表示暂时不可写。重试仅针对网络错误、429、5xx，按 Retry-After 或退避重试；401/400 不盲目重试。日志不打印 Authorization、请求 secret 或完整响应凭据。

### 阶段⑥提醒、Webhook 与管理 API

能力就绪按端点职责拆分，避免维护期误伤退订：
- **新订阅 / 申请管理链接**（`POST /api/alerts/subscribe`、`POST /api/alerts/manage-link`）：要求 `EMAIL_DELIVERY_ENABLED = "true"` 且完整配置 `SIGNING_SECRET`、`RESEND_API_KEY`、`RESEND_WEBHOOK_SECRET`、`TURNSTILE_SECRET_KEY`、`PUBLIC_BASE_URL`、`MAIL_FROM` 及合法 `TURNSTILE_ALLOWED_HOSTNAMES`（非测试模式下 fail-closed）。共享 `auth-entry:<ip>` 限流桶与 Turnstile 校验，返回中性 `202` 防邮箱枚举。单次 D1 `batch()` 原子绑定 `auth` 预算扣减（`budget_reserved = 1`）、订阅状态、无待应用永久停发事件校验、`last_auth_message_id` 更新及邮件账本建立；`deliverAuthMail` 在首次发送与每次重试前均通过统一原子门闸合并校验消息仍处于 `sending`（Webhook 已接受即短路）、实时订阅资格（含待应用永久停发检查）、全局 UTC `auth` 预算与单邮箱 UTC 每日 5 封上限（附提交后实时时钟复核）；跨 UTC 日成功切换新日预算时，如旧日确认无模糊尝试则在同批原子退还旧日未消费预留；确认未触达服务商时在同一 `batch()` 内按实际预留 UTC 日原子退款并解除冷却与日计数（覆盖 `confirm` 与 `manage` 两类邮件）。
- **确认 / 管理 / 退订**（`POST /api/alerts/confirm`、`GET/PUT/DELETE /api/alerts/manage`、`POST /api/alerts/unsubscribe`、`POST /api/alerts/one-click-unsubscribe`）：仅要求配置 `SIGNING_SECRET`（全链路统一规范化并支持可选 `SIGNING_SECRET_PREVIOUS` 轮换验签，维护期关闭发信时依然可用）。管理凭据通过 `Authorization: Bearer <token>` 传递；`PUT` 在同一 D1 `batch()` 内更新规则（清除 `auto_paused_reason`）、同时取消旧版未尝试的 `pending` 与 `sending` 提醒（撤销租约），并仅针对当前规则按当日最新报价立即重评建单入队；`PUT/DELETE` 严格限定原始 `subscription_version` 与 `provider_attempted = 0`，阻断已撤销旧凭据副作用。RFC 8058 端点先验签 Token 再执行 8 KiB 流式上限的表单/multipart 解析。
- **Resend Webhook**（`POST /api/webhooks/resend`）：仅依赖 `RESEND_WEBHOOK_SECRET`，使用 Svix HMAC-SHA256 验签与 ±5 分钟时间窗防重放。重复投递仅当 `applied = 1` 时短路返回 `duplicate: true`；`email.sent` / `email.delivered` / `email.delivery_delayed` 等接受证明事件可将任何非 `accepted` 状态原子回填为 `accepted` 并记录 `alert_rules.last_notified_date`；事件时间单调前进不倒退。退信分类严格区分 `Permanent`（永久停发 `suppressed_reason = 'bounced'`）、`Transient`（基于已应用事件时间戳对同订阅版本进行无序重算，同时间戳送达打断计数，达 3 次自动暂停并记 `auto_paused_reason = 'transient_bounce'`，仅真实 `email.delivered` 使计数降至 `< 3` 时自动恢复并在同批按当日报价补偿重建 Outbox，不永久拉黑）与 `Undetermined`（仅记录诊断）。
- **投递状态机（Outbox → Queue → DLQ → Cron）**：
  - 应用层 `MAX_ATTEMPTS = 4` 与 Queue `max_retries = 3`（首次 + 3 次重试 = 4 次实际发信尝试）对齐，租约有效期 60 秒；抢租约本身不递增 `attempt_count`，仅在通过预算门闸真正发信前递增，UTC 跨日 rollover 被拒绝时（含此前已有模糊尝试 `provider_attempted = 1` 的任务）同样回退本次未实际外发的 `attempt_count` 增量，确保预算耗尽绝不空耗尝试次数。
  - **在途发信与撤销的串行化边界**：最终 D1 预发送门闸提交（Alert 提交 `provider_attempted = 1` / Auth 提交发信门闸）是不可撤销的在途边界。门闸提交前发生的退订、暂停、规则修改或已验签永久停发 Webhook 均会确定性阻断外发（0 次调用，且未尝试任务及确认未消费的 429 / 401 / 配额 / UTC rollover 失败分支会在同批取消旧版、退款并按当前报价补偿建单，普通 429 透传退避时间）；门闸提交后才竞态到达的撤销无法召回已发出的单次 HTTP 请求，但会立即阻断后续所有重试及未来提醒（已尝试任务保留 `provider_attempted = 1` 占位等待 Webhook 对账）。
  - 抢租约、预发送门闸与 `fetch` 前实时时钟复核对**所有尝试（含 `provider_attempted = 1` 重试）**均强制核验实时订阅/规则资格、待应用永久停发事件、北京时间当日未跨日与当前 UTC 日预算；跨 UTC 日前或 D1 等待期间跨过午夜时强制切入新 UTC 日预算门闸或终止过期任务，严格守住北京时间每日一封与 UTC 90 封/日硬上限。
  - 遇到有效租约忙直接 ACK 避免空耗 Queue 重试进入 DLQ；跨北京时间午夜的 Cron 清理与重复消费者均保护未过期有效租约，由租约持有者完成未发送预算回退后再回收；DLQ 仅在无活跃租约且已耗尽重试时标记 `dead_letter`。每 10 分钟 Cron 回收过期租约、淘汰过期版本 `budget_exhausted` 并为更新后的有效规则补建任务、仅刷新唯一的有效候选行（杜绝唯一索引冲突回滚）、清理已跨日非活跃租约任务、标记过期未完成认证邮件、故障隔离地执行永久停发优先且无年龄上限的 `JOIN` 补偿扫描（<=10 条/次），30 天清理保留仍参与活跃连续退信的事件，14 天清理仅删除确实无法关联任何邮件的孤儿 Webhook。
- **最小 Admin 接口**（`GET /api/admin/alerts/stats`、`POST /api/admin/alerts/run`）：独立 `ADMIN_TOKEN` 鉴权，仅返回聚合指标与预算统计（零明文邮箱）；`POST /api/admin/alerts/run` 按原始请求体字节长度（含纯空白与 UTF-8 BOM）判断非空，非 JSON 返回 `415`、空白/BOM JSON 返回 `400`，支持 `recover` 与 `evaluate_today`（含与唯一索引口径一致的 `dry_run` 预估）。

## 数据源与 adapter 约定

以下为已选定的采集方案。阶段②已使用保存的真实响应验证字段、编码、日期与价格，字段索引、时效阈值和运行方法见 [adapter 说明](../ingest/adapters/README.md)。实时可用性仍取决于源站。

| item_key / 页面名称                      | 请求与解析约定                                                                                                                                                                          | 页面跳转                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `sge_au9999` / 上金所基础金价 Au99.99    | `GET https://hq.sinajs.cn/list=gds_AU9999`；Header `Referer: https://finance.sina.com.cn`；按 GB18030 解码后解析赋值字符串中的 CSV。字段映射在阶段②根据响应样本固定，不用任意数字匹配。 | [新浪黄金页](https://finance.sina.com.cn/futures/quotes/AU9999.shtml)  |
| `xau_cny_g` / 国际现货金参考价           | 另取 `https://hq.sinajs.cn/list=hf_XAU` 与 `https://hq.sinajs.cn/list=fx_susdcny`，同 Referer、GB18030 + CSV。两项均有效才折算元/克；仅参考，不混作上金所价格。                         | [新浪国际现货金](https://finance.sina.com.cn/futures/quotes/XAU.shtml) |
| `china_gold_base` / 中国黄金·基础金价    | `POST https://www.chnau99999.com/page/board`，**空 body 且必须带 `Content-Length: 0`**；JSON `data.cur`。                                                                               | [中国黄金报价](https://www.chnau99999.com/page/goldPrice)              |
| `china_gold_jewelry` / 中国黄金·足金饰品 | 同一个响应的 `data.accessories`，与基础金价分为独立记录、独立行，不能混用。                                                                                                             | [中国黄金报价](https://www.chnau99999.com/page/goldPrice)              |
| `lukfook_jewelry` / 六福                 | `GET https://www.lukfook.com/api/goldprice`；限定内地 `data.cn`，精确选择「足金999(克)」或「足金(克)」**卖出价**；两者均有时优先足金999(克)。                                           | [六福内地金价](https://www.lukfook.com/sc/page/goldprice)                      |
| `chow_sang_sang_jewelry` / 周生生        | `GET https://cn.chowsangsang.com/gold-info`；提取 HTML 内嵌 `prices` JSON，选择「足金饰品」→「卖出」，不能取回收价。                                                                    | [周生生金价](https://cn.chowsangsang.com/gold-info)                    |
| `chow_tai_fook_jewelry` / 周大福         | 下述 HTTPS 备用品牌页，精确匹配品牌行并读取足金饰品价、单位、日期。                                                                                                                     | [品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)           |
| `lao_feng_xiang_jewelry` / 老凤祥        | 同备用页，精确品牌行。                                                                                                                                                                  | [品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)           |
| `lao_miao_jewelry` / 老庙                | 同备用页，精确品牌行。                                                                                                                                                                  | [品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)           |
| `chow_tai_seng_jewelry` / 周大生         | 同备用页，精确品牌行。                                                                                                                                                                  | [品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)           |
| `caibai_jewelry` / 菜百首饰              | 同备用页，精确品牌行。                                                                                                                                                                  | [品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)           |

### 国际现货金折算

`人民币元/克 = hf_XAU 的美元/金衡盎司价格 × fx_susdcny 的人民币/美元汇率 ÷ 31.1034768`。先确认字段对应的货币方向及交易时间，保留足够计算精度，最终展示两位小数。汇率缺失、方向不符或任一行情明显陈旧时不生成折算记录，不能回退到硬编码汇率。

`xau_cny_g.source_url` 记录国际金价展示页 URL；汇率输入的来源在该项来源说明和统一页脚中同时列示。参考值的日期采用两输入都有效的报价口径，不把跨日陈旧输入拼成最新值；阶段②要求同报价日期、时差不超过 6 小时、各自不早于抓取时刻 36 小时且不超前 5 分钟；不满足则不产出参考值。

### 备用页与解析边界

备用源固定为 **`https://www.huangjinjiage.cn/pinpaijinjia.html`**，必须 HTTPS，按 GBK 解码。使用 HTML 表格/结构化 DOM 定位，精确匹配品牌行、产品列、单位列和日期列；品牌别名只能通过显式白名单映射。禁止「品牌名后第一个数字」等脆弱正则，防止误读日期、纯度、编号、回收价或邻近品牌报价。

每个源一个 adapter：中国黄金一次请求输出两个 item；新浪 adapter 内分别校验 Au99.99 与国际参考输入；品牌备用页可一次请求解析出五个品牌，逐行校验，不能因一行缺失抹掉其它有效记录。周生生仅对明确提取的 JSON 使用 JSON 解析，禁止 eval 网页脚本。

每条记录都带真实的 `source_url`。采集 URL 与用户跳转 URL 分开管理：前者用于追溯请求，后者用于访问报价页；六福使用已核实的官网简体内地金价展示页 `https://www.lukfook.com/sc/page/goldprice`，页面包含人民币、足金与卖出/克说明；采集仍使用 API。

## 调度、延迟与保活（阶段⑤已实现）

- 每天 6 次 schedule：UTC `01:30 / 02:15 / 03:15`（北京时间 `09:30 / 10:15 / 11:15`）和 UTC `08:15 / 08:45 / 09:30`（北京时间 `16:15 / 16:45 / 17:30`），每组三次机会并避开整点高峰。另设 `workflow_dispatch` 手动补跑；scrape 与 keepalive 都没有 push/PR 触发，合并本身不启动抓取。
- workflow 要位于默认分支才会按 schedule 触发；公开仓库连续 60 天无仓库活动时会自动停用定时工作流。任务高峰期可能延迟，严重时排队任务可能被丢弃，不能承诺准点。上述平台行为见 [GitHub 官方事件说明](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)。
- 产品按可能延迟数小时设计，不把 09:30 / 16:15 描述为已刷新时间；显示真实数据日期和陈旧提示。每组三次窗口均避开整点高峰（原 08:00 已调整为 08:15），用监测与补跑处理延迟。
- Scrape 使用 Ubuntu、pnpm 10.32.1、Node.js 24，冻结锁文件安装后调用现有 `pnpm ingest -- --upload`；仅授予 `contents: read`，超时 15 分钟。所有分支的定时/手动运行共用 `gold-price-scrape` concurrency group，`cancel-in-progress: false`，不取消进行中的上报；按 GitHub 默认队列语义保留一个运行和一个等待，新的等待任务可能替换旧的等待任务。
- Keepalive 每月 1 日 03:17 UTC（北京时间 11:17，`17 3 1 * *`）或手动运行，仅授予 `actions: write`，超时 5 分钟。使用自动提供的工作流 token，分页列出本仓库 workflows，通过 `github.rest.actions.enableWorkflow` 恢复 `disabled_inactivity` 状态；保留维护者手动停用状态。无 checkout、文件写入或保活提交，不修改默认分支历史。
- Keepalive **不能保证自动自愈**：若仓库 60 天无活动，它自身的 schedule 也可能被停用；仅在自身仍能运行时才可重新启用其它 workflow。维护者仍需每月检查最近成功运行与数据日期；自身被停时到 Actions 页面点 Enable，再手动运行 Keepalive 和 Scrape，或做一次真实仓库活动、确认 workflow 已启用后手动触发。不能把查看页面、API 调用或定时运行视为一定重置不活跃计时，不推荐空 commit 保活。
- CI 在所有 `pull_request` 及 `main` 的 `push` 上运行，采用与 Scrape 相同的 Node/pnpm 和冻结安装配置；仅授予 `contents: read`。lint、typecheck、test、build 是独立且失败即红的步骤，无需任何 secret 或 Cloudflare 登录，也不执行抓取上报。
- 运行成功仍不能代表所有来源新鲜；按 item 的最后数据日监测缺失。数据不写回仓库，不能依赖抓价任务自身制造提交来保活。

## 失败处理

1. 各 adapter 独立超时与有限重试，单源失败不影响其它源；响应错误、编码异常、结构改变、空白价或价格异常均按失败处理，不填假值。
2. 将 `sge_au9999` 和 `china_gold_base` 定为关键基础金价项。两项都无法产出有效记录时，GitHub Action job 必须非 0 退出；即使上传了其它有效品牌，也不能把整次任务标为成功。一个关键项成功时可继续上报，失败项写入脱敏摘要。
3. 无有效记录、鉴权失败、上报重试耗尽或 Worker/D1 写入失败也必须非 0。抓到数据但未成功持久化不算成功。
4. 有效记录先组成一批上报。来源失败保留库内历史值，不删除或置零；上报重试通过唯一键和时间戳保护实现幂等。失败摘要包含源、item、失败类别和时间，不包含密钥、邮箱或完整敏感响应。
5. 只读 API 异常时，前端显示错误与重试入口；已有旧数据需保留日期和陈旧提示，不能静默标为今日数据。

## 安全与来源展示

生产 INGEST_TOKEN 只存在 GitHub Actions Secret 和 Worker secret 中，值必须相同；运行时分别从环境变量/Worker 环境绑定读取。GitHub 的 `INGEST_URL` Secret 保存 Worker HTTPS origin（如 `https://YOUR_WORKER_HOST`，无路径、查询参数、片段或凭据），在 scrape job 映射为 `WORKER_BASE_URL`；`INGEST_TOKEN` Secret 映射为同名环境变量。任一为空时，上报前配置检查以非 0 退出，中文提示在仓库 Settings → Secrets and variables → Actions 配置两项，不回显值。前端、VITE_*、Git remote URL、日志、README、issue、构建产物均不得携带 token。所有示例只使用名称或占位符。源 URL 和生产 Worker URL 均使用 HTTPS。本地 Worker 可用 localhost/127.0.0.1 HTTP，并在已忽略的 `.dev.vars` 中放开发用假密钥。

Worker 限定接受的方法、JSON 大小和字段，使用参数化 SQL；写接口进行鉴权及请求体/条数限制；线上请求频率限流留待部署时配置，不因隐藏 URL 就视为安全。前端不直连第三方源，不暴露 ingest secret。公开查询按 item/range 限制，订阅数据不得放入公开接口。

**品牌表不设「来源」列**，所有数据来源统一放页脚；表格中的品牌名或价格可点击打开对应来源页。页脚需列出新浪转发、国际金价/汇率折算、中国黄金、六福、周生生、品牌备用页及原链接；清楚区分转发数据与参考折算值。大卡固定称「上金所基础金价 Au99.99」，不称「官方数据」。

## 部署与密钥配置

完整操作顺序见 [部署文档](deploy.md)：生产站由 Workers Builds 自动部署，远端 D1 迁移（生产库与 Preview 测试库 `wrangler.preview-migrations.toml` 分离）与 Worker Secrets（`INGEST_TOKEN`、`SIGNING_SECRET`、`RESEND_API_KEY`、`RESEND_WEBHOOK_SECRET`、`TURNSTILE_SECRET_KEY`、`ADMIN_TOKEN`）由维护者按序交互设置；首次合并到 `main` 前必须先对生产库应用 `0002_alert_delivery.sql`。

GitHub Actions 使用 `INGEST_URL`、`INGEST_TOKEN` 两个 repository secrets，不再使用仓库变量 `WORKER_BASE_URL`；该名称仅为现有 CLI 的进程环境变量。敏感本地调试配置只能放 `.dev.vars` / `.env`（已忽略），不使用 `VITE_` 前缀。

## 限制与风险

- **转载与商业使用**：huangjinjiage.cn 等第三方页面的可访问性不等于转载、缓存、批量抓取或商业展示授权。上线前需核对适用条款与许可，必要时取得许可或替换来源；预留侧栏也不意味着获准广告变现。
- **上金所授权**：当前方案使用新浪转发的 Au99.99 行情，不能宣称来自上金所官方授权 API；页面名称和页脚来源必须准确。数据授权与 AGPL 代码许可证是两回事。
- **周生生反爬**：Akamai 可能返回挑战页面或阻断云端请求；按失败处理，不能把挑战页解析成价格，也不绕过访问控制。
- **结构与时效**：品牌页可能改版、改字段或按区域报价。抓取日期不保证交易日；品牌挂牌饰品价可能不含工费，不能作为成交承诺。国际参考价有汇率和采样时差。
- **运行可靠性**：GitHub schedule 可能延迟数小时或停用；D1/Worker 的额度、故障和网络限制需上线时另行评估。v1 不提供实时或日内走势，也不承诺准点邮件。

## 后续阶段

阶段②已完成 adapter 与来源样本验证；阶段③已完成上述数据表、迁移、鉴权和 API；阶段④已完成行情卡、ECharts 历史走势、品种总览、来源页脚及只读快照脚本；阶段⑤已完成每日 6 次抓取调度、手动补跑、API 保活和 CI；阶段⑥已完成 `0002_alert_delivery.sql`、Transactional Outbox + Cloudflare Queues 租约投递、Resend 原生 `fetch` 发信与 Svix Webhook 状态回写、Turnstile + Rate Limiting 防滥用、双确认订阅 + 跨设备 Magic Link 管理 + RFC 8058 一键退订及前端弹窗/落地页。实时行情留待 v2。
