import { shanghaiDate } from '../ingest/core.ts';
import type { PriceRecord } from '../ingest/core.ts';
import { clientIp, enforceRateLimit } from './abuse.ts';
import { buildAlertOutboxStatement, enqueuePendingAlerts, runScheduledRecovery } from './alerts.ts';
import { readBoundedBytes } from './alert-validation.ts';
import { constantTimeEqualSecret } from './crypto.ts';
import { getDailyBudgetLimits, getPublicBaseUrl, isAlertsServiceReady, isNonEmpty, utcDay } from './env.ts';
import type { Env } from './env.ts';
import { ApiError } from './validation.ts';
import { NO_PENDING_HARD_SUPPRESS_SQL } from './webhook.ts';

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function authenticateAdmin(request: Request, env: Env): Promise<void> {
  if (!isNonEmpty(env.ADMIN_TOKEN)) {
    throw new ApiError(503, 'admin_unavailable', '管理接口密钥尚未配置');
  }
  await enforceRateLimit(env.ALERT_ACTION_LIMITER, `admin:${clientIp(request)}`);
  const supplied = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
  if (!supplied || !(await constantTimeEqualSecret(env.ADMIN_TOKEN, supplied))) {
    throw new ApiError(401, 'unauthorized', '管理凭据缺失或无效');
  }
}

export async function handleAdminStats(request: Request, env: Env): Promise<Response> {
  await authenticateAdmin(request, env);
  const now = new Date();
  const todayShanghai = shanghaiDate(now);
  const todayUtc = utcDay(now);
  const limits = getDailyBudgetLimits(env);

  const [subsByStatus, suppressedCount, activeRulesCount, budgetRows, todayAlertsByStatus, pendingWebhooks] = await env.DB.batch([
    env.DB.prepare('SELECT status, COUNT(*) AS count FROM subscribers GROUP BY status'),
    env.DB.prepare('SELECT COUNT(*) AS count FROM subscribers WHERE suppressed_reason IS NOT NULL'),
    env.DB.prepare(
      `SELECT COUNT(*) AS count
       FROM alert_rules r
       JOIN subscribers s ON s.id = r.subscriber_id
       WHERE r.item_key = 'sge_au9999' AND r.enabled = 1 AND s.status = 'active' AND s.suppressed_reason IS NULL`,
    ),
    env.DB.prepare('SELECT bucket, used FROM email_daily_budget WHERE utc_day = ?1').bind(todayUtc),
    env.DB.prepare(
      `SELECT dispatch_status, COUNT(*) AS count
       FROM email_messages
       WHERE kind = 'alert' AND notification_date = ?1
       GROUP BY dispatch_status`,
    ).bind(todayShanghai),
    env.DB.prepare('SELECT COUNT(*) AS count FROM webhook_events WHERE applied = 0'),
  ]);

  const subscribers: Record<string, number> = { pending: 0, active: 0, unsubscribed: 0 };
  for (const row of (subsByStatus?.results ?? []) as Array<{ status: string; count: number }>) {
    subscribers[row.status] = row.count;
  }

  const budgetUsed: Record<string, number> = { auth: 0, alert: 0 };
  for (const row of (budgetRows?.results ?? []) as Array<{ bucket: string; used: number }>) {
    budgetUsed[row.bucket] = row.used;
  }

  const todayAlerts: Record<string, number> = {};
  for (const row of (todayAlertsByStatus?.results ?? []) as Array<{ dispatch_status: string; count: number }>) {
    todayAlerts[row.dispatch_status] = row.count;
  }

  return json({
    alerts_enabled: isAlertsServiceReady(env),
    shanghai_today: todayShanghai,
    utc_today: todayUtc,
    subscribers: {
      ...subscribers,
      suppressed: (suppressedCount?.results[0] as { count?: number } | undefined)?.count ?? 0,
    },
    active_rules: (activeRulesCount?.results[0] as { count?: number } | undefined)?.count ?? 0,
    daily_budget: {
      auth: { used: budgetUsed.auth ?? 0, limit: limits.auth },
      alert: { used: budgetUsed.alert ?? 0, limit: limits.alert },
    },
    today_alerts: todayAlerts,
    pending_webhooks: (pendingWebhooks?.results[0] as { count?: number } | undefined)?.count ?? 0,
  });
}

export async function handleAdminRun(request: Request, env: Env): Promise<Response> {
  await authenticateAdmin(request, env);
  let mode: 'recover' | 'evaluate_today' = 'recover';
  let dryRun = false;

  // P2-R3-06: Inspect raw byteLength BEFORE UTF-8 decoding (with ignoreBOM: true) so BOM-only or whitespace bodies never bypass validation.
  const rawBytes = await readBoundedBytes(request, 16 * 1024);
  if (rawBytes.byteLength > 0) {
    const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mediaType !== 'application/json') {
      throw new ApiError(415, 'unsupported_media_type', '非空请求体仅接受 application/json');
    }
    let rawText: string;
    try {
      rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBytes);
    } catch {
      throw new ApiError(400, 'invalid_json', '请求体 UTF-8 编码无效');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
    } catch {
      throw new ApiError(400, 'invalid_json', '请求体必须为有效 JSON');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(400, 'invalid_body', '请求体必须为 JSON 对象');
    }
    const body = raw as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (key !== 'mode' && key !== 'dry_run') {
        throw new ApiError(400, 'invalid_body', `不支持的字段：${key}`);
      }
    }
    if (body.mode !== undefined) {
      if (body.mode !== 'recover' && body.mode !== 'evaluate_today') {
        throw new ApiError(400, 'invalid_body', 'mode 必须为 recover 或 evaluate_today');
      }
      mode = body.mode;
    }
    if (body.dry_run !== undefined) {
      if (typeof body.dry_run !== 'boolean') {
        throw new ApiError(400, 'invalid_body', 'dry_run 必须为布尔值');
      }
      dryRun = body.dry_run;
    }
  }

  const now = new Date();
  const today = shanghaiDate(now);
  console.log('Admin alerts run requested', { mode, dryRun, today });

  if (mode === 'recover') {
    if (dryRun) {
      const [pending, pendingWebhooks] = await env.DB.batch<{ count: number }>([
        env.DB
          .prepare(
            `SELECT COUNT(*) AS count FROM email_messages
             WHERE kind = 'alert' AND dispatch_status IN ('pending', 'sending') AND notification_date = ?1`,
          )
          .bind(today),
        env.DB.prepare('SELECT COUNT(*) AS count FROM webhook_events WHERE applied = 0'),
      ]);
      return json({
        mode,
        dry_run: true,
        today,
        pending_today: pending?.results[0]?.count ?? 0,
        pending_webhooks: pendingWebhooks?.results[0]?.count ?? 0,
      });
    }
    const recovery = await runScheduledRecovery(env, now);
    return json({ mode, dry_run: false, ...recovery });
  }

  const latestSge = await env.DB.prepare(
    `SELECT date, item_key, price, unit, source_url, fetched_at
     FROM daily_prices
     WHERE item_key = 'sge_au9999' AND date = ?1`,
  )
    .bind(today)
    .first<PriceRecord>();

  if (!latestSge) {
    return json({ mode, dry_run: dryRun, today, skipped: '今日尚无 Au99.99 报价', eligible_rules: 0, already_queued: 0, would_create: 0, created: 0, enqueued: 0 });
  }

  const priceCents = Math.round(latestSge.price * 100);
  if (dryRun) {
    // P2-06: Distinguish eligible rules, rules already occupying an active/unknown slot, and tasks that would actually be created.
    const counts = await env.DB.prepare(
      `SELECT
         COUNT(*) AS eligible_rules,
         SUM(CASE WHEN EXISTS (
           SELECT 1 FROM email_messages m
           WHERE m.kind = 'alert'
             AND m.rule_id = r.id
             AND m.notification_date = ?1
             AND (
               m.dispatch_status IN ('pending', 'sending', 'accepted')
               OR m.provider_attempted = 1
               OR m.id = 'alert/' || r.id || '/' || ?1 || '/v' || s.subscription_version || '-' || r.rule_version
             )
         ) THEN 1 ELSE 0 END) AS already_queued
       FROM alert_rules r
       JOIN subscribers s ON s.id = r.subscriber_id
       WHERE r.item_key = 'sge_au9999'
         AND r.enabled = 1
         AND s.status = 'active'
         AND s.suppressed_reason IS NULL
         AND ${NO_PENDING_HARD_SUPPRESS_SQL}
         AND (r.last_notified_date IS NULL OR r.last_notified_date < ?1)
         AND (
           (r.lower_price IS NOT NULL AND ?2 < CAST(ROUND(r.lower_price * 100) AS INTEGER))
           OR (r.upper_price IS NOT NULL AND ?2 > CAST(ROUND(r.upper_price * 100) AS INTEGER))
         )`,
    )
      .bind(today, priceCents)
      .first<{ eligible_rules: number; already_queued: number | null }>();
    const eligible = counts?.eligible_rules ?? 0;
    const queued = counts?.already_queued ?? 0;
    return json({
      mode,
      dry_run: true,
      today,
      price: latestSge.price,
      eligible_rules: eligible,
      already_queued: queued,
      would_create: Math.max(eligible - queued, 0),
      created: 0,
    });
  }

  const outboxRes = await buildAlertOutboxStatement(env.DB, latestSge, today, now.toISOString(), {
    mailFrom: env.MAIL_FROM?.trim(),
    publicBaseUrl: getPublicBaseUrl(env),
  }).run();
  const enqueued = await enqueuePendingAlerts(env, now, 100);
  return json({
    mode,
    dry_run: false,
    today,
    price: latestSge.price,
    created: outboxRes.meta.changes ?? 0,
    enqueued,
  });
}
