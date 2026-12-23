# D1 迁移

- `0001_initial.sql`：创建 `daily_prices`、`subscribers`、`alert_rules` 及基础约束/索引。
- `0002_alert_delivery.sql`：在 `subscribers` 与 `alert_rules` 上追加版本化字段、停发原因与防轰炸冷却计数，并新建 `email_messages`（Transactional Outbox + 邮件账本）、`email_daily_budget`（UTC 日双桶原子预算）与 `webhook_events`（Svix 事件去重与延迟对账）。

本地运行 `pnpm build`、`pnpm db:migrate:local`、`pnpm worker:dev`；迁移和 Worker 使用相同 `local` 环境与 `.wrangler/` 持久目录。测试会按文件名顺序自动在临时 Miniflare D1 中执行全部迁移。

分支预览（`[previews]`）绑定共享测试库 `test`，并使用独立迁移跟踪表 `gold_price_migrations` 避免与同库其他实验项目的迁移记录冲突；生产库与预览测试库须分别执行迁移（`0002_alert_delivery.sql` 须在合并到 `main` 前先对生产库生效）：

```bash
# 1) 生产库 gold-price
pnpm exec wrangler d1 migrations apply DB --remote

# 2) 分支预览共享测试库 test（使用独立配置 wrangler.preview-migrations.toml）
pnpm exec wrangler d1 migrations apply PREVIEW_DB --remote --config wrangler.preview-migrations.toml
```

远端迁移与部署均需由维护者按 [部署文档](../docs/deploy.md) 顺序执行。
