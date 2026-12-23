import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { shanghaiDate } from '../ingest/core.ts';
import { readBoundedText } from './alert-validation.ts';
import { verifySvixSignature } from './crypto.ts';
import { getPublicBaseUrl, isOutboundMailReady, isWebhookReady } from './env.ts';
import type { Env } from './env.ts';
import { ApiError } from './validation.ts';

type DeliveryStatus = 'sent' | 'delivery_delayed' | 'delivered' | 'bounced' | 'complained' | 'failed' | 'suppressed';
type NormalizedBounceType = 'permanent' | 'transient' | 'undetermined' | null;

const TRANSIENT_BOUNCE_PAUSE_THRESHOLD = 3;

const STATUS_RANK: Record<DeliveryStatus, number> = {
  sent: 1,
  delivery_delayed: 2,
  delivered: 3,
  bounced: 9,
  complained: 9,
  failed: 9,
  suppressed: 9,
};

const EVENT_TO_STATUS: Record<string, DeliveryStatus> = {
  'email.sent': 'sent',
  'email.delivery_delayed': 'delivery_delayed',
  'email.delivered': 'delivered',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
  'email.failed': 'failed',
  'email.suppressed': 'suppressed',
};

// Events proving Resend accepted the message (used to reconcile ambiguous timeout deliveries atomically).
const ACCEPTANCE_PROVING_EVENTS = new Set([
  'email.sent',
  'email.delivery_delayed',
  'email.delivered',
  'email.bounced',
  'email.complained',
  'email.suppressed',
]);

const HARD_SUPPRESS_EVENTS = new Set(['email.complained', 'email.suppressed']);

/**
 * Shared SQL defense-in-depth predicate (P1-R4-02): blocks alert/auth sending whenever any unapplied
 * permanent suppression webhook (complained, suppressed, or permanent bounce) matches a subscriber's messages,
 * even if inline/Cron reconciliation batches are temporarily backlogged beyond their D1 query caps.
 */
export const NO_PENDING_HARD_SUPPRESS_SQL = `NOT EXISTS (
  SELECT 1
  FROM webhook_events wh_pending
  JOIN email_messages wh_msg
    ON (wh_pending.resend_email_id IS NOT NULL AND wh_msg.resend_email_id = wh_pending.resend_email_id)
    OR (wh_pending.tag_id IS NOT NULL AND wh_msg.tag_id = wh_pending.tag_id)
  WHERE wh_msg.subscriber_id = s.id
    AND wh_pending.applied = 0
    AND (
      wh_pending.event_type IN ('email.complained', 'email.suppressed')
      OR (wh_pending.event_type = 'email.bounced' AND wh_pending.bounce_type = 'permanent')
    )
)`;

interface ResendWebhookPayload {
  type?: unknown;
  created_at?: unknown;
  data?: {
    email_id?: unknown;
    tags?: unknown;
    bounce?: { type?: unknown };
  };
}

function extractMsgTagId(tags: unknown): string | null {
  if (Array.isArray(tags)) {
    for (const item of tags) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const entry = item as Record<string, unknown>;
        if (entry.name === 'msg_id' && typeof entry.value === 'string' && entry.value.trim().length > 0) {
          return entry.value.trim();
        }
      }
    }
    return null;
  }
  if (tags && typeof tags === 'object') {
    const record = tags as Record<string, unknown>;
    if (typeof record.msg_id === 'string' && record.msg_id.trim().length > 0) {
      return record.msg_id.trim();
    }
  }
  return null;
}

function normalizeEventTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = new Date(raw.trim());
  if (!Number.isFinite(parsed.getTime())) return null;
  return parsed.toISOString();
}

function normalizeBounceType(eventType: string, payload: ResendWebhookPayload): NormalizedBounceType {
  if (eventType !== 'email.bounced') return null;
  const raw = typeof payload.data?.bounce?.type === 'string' ? payload.data.bounce.type.trim().toLowerCase() : '';
  if (raw === 'permanent') return 'permanent';
  if (raw === 'transient') return 'transient';
  return 'undetermined';
}

interface StoredWebhookEvent {
  svix_id: string;
  event_type: string;
  resend_email_id: string | null;
  tag_id: string | null;
  bounce_type: NormalizedBounceType;
  event_created_at: string | null;
}

export interface MatchedMessageRow {
  id: string;
  kind: string;
  subscriber_id: string;
  rule_id: string | null;
  subscription_version: number;
  notification_date: string | null;
}

export interface WebhookApplyContext {
  today?: string;
  mailFrom?: string | null;
  publicBaseUrl?: string | null;
  allowOutboxCompensate?: boolean;
}

async function applyStoredEventAtomically(
  db: D1Database,
  ev: StoredWebhookEvent,
  nowIso: string,
  preMatchedMessage?: MatchedMessageRow | null,
  ctx?: WebhookApplyContext,
): Promise<boolean> {
  const status = EVENT_TO_STATUS[ev.event_type];
  if (!status) {
    await db
      .prepare('UPDATE webhook_events SET applied = 1, applied_token = COALESCE(applied_token, ?1) WHERE svix_id = ?2 AND applied = 0')
      .bind(crypto.randomUUID(), ev.svix_id)
      .run();
    return true;
  }

  let message: MatchedMessageRow | null = preMatchedMessage ?? null;
  if (!message && ev.resend_email_id) {
    message = await db
      .prepare('SELECT id, kind, subscriber_id, rule_id, subscription_version, notification_date FROM email_messages WHERE resend_email_id = ?1')
      .bind(ev.resend_email_id)
      .first<MatchedMessageRow>();
  }
  if (!message && ev.tag_id) {
    message = await db
      .prepare('SELECT id, kind, subscriber_id, rule_id, subscription_version, notification_date FROM email_messages WHERE tag_id = ?1')
      .bind(ev.tag_id)
      .first<MatchedMessageRow>();
  }
  if (!message) {
    return false;
  }

  const claimToken = crypto.randomUUID();
  const rank = STATUS_RANK[status];
  const provesAcceptance = ACCEPTANCE_PROVING_EVENTS.has(ev.event_type);
  const effectiveEventAt = ev.event_created_at ?? nowIso;

  const statements: D1PreparedStatement[] = [
    db
      .prepare('UPDATE webhook_events SET applied = 1, applied_token = ?1 WHERE svix_id = ?2 AND applied = 0')
      .bind(claimToken, ev.svix_id),
    db
      .prepare(
        `UPDATE email_messages
         SET resend_email_id = COALESCE(resend_email_id, ?1),
             provider_attempted = CASE WHEN ?8 = 1 THEN 1 ELSE provider_attempted END,
             dispatch_status = CASE
               WHEN ?8 = 1 AND dispatch_status <> 'accepted' THEN 'accepted'
               ELSE dispatch_status
             END,
             lease_id = CASE WHEN ?8 = 1 THEN NULL ELSE lease_id END,
             lease_until = CASE WHEN ?8 = 1 THEN NULL ELSE lease_until END,
             delivery_status = CASE
               WHEN delivery_status IS NULL THEN ?2
               WHEN (CASE delivery_status
                 WHEN 'sent' THEN 1
                 WHEN 'delivery_delayed' THEN 2
                 WHEN 'delivered' THEN 3
                 ELSE 9 END) < ?3 THEN ?2
               ELSE delivery_status
             END,
             last_event_at = CASE
               WHEN ?4 IS NULL THEN last_event_at
               WHEN last_event_at IS NULL OR ?4 > last_event_at THEN ?4
               ELSE last_event_at
             END,
             updated_at = ?5
         WHERE id = ?6
           AND EXISTS (SELECT 1 FROM webhook_events WHERE svix_id = ?7 AND applied_token = ?9)`,
      )
      .bind(
        ev.resend_email_id,
        status,
        rank,
        ev.event_created_at,
        nowIso,
        message.id,
        ev.svix_id,
        provesAcceptance ? 1 : 0,
        claimToken,
      ),
  ];

  if (provesAcceptance && message.kind === 'alert' && message.rule_id && message.notification_date) {
    statements.push(
      db
        .prepare(
          `UPDATE alert_rules
           SET last_notified_date = ?1, updated_at = ?2
           WHERE id = ?3
             AND (last_notified_date IS NULL OR last_notified_date < ?1)
             AND EXISTS (SELECT 1 FROM webhook_events WHERE svix_id = ?4 AND applied_token = ?5)`,
        )
        .bind(message.notification_date, nowIso, message.rule_id, ev.svix_id, claimToken),
    );
  }

  const isPermanentSuppress =
    HARD_SUPPRESS_EVENTS.has(ev.event_type) || (ev.event_type === 'email.bounced' && ev.bounce_type === 'permanent');

  if (isPermanentSuppress) {
    const reason =
      ev.event_type === 'email.complained'
        ? 'complained'
        : ev.event_type === 'email.suppressed'
          ? 'suppressed'
          : 'bounced';
    statements.push(
      db
        .prepare(
          `UPDATE subscribers
           SET status = 'unsubscribed',
               suppressed_reason = COALESCE(suppressed_reason, ?1),
               subscription_version = subscription_version + 1,
               verification_token_hash = NULL,
               verification_expires_at = NULL,
               updated_at = ?2
           WHERE id = ?3
             AND EXISTS (SELECT 1 FROM webhook_events WHERE svix_id = ?4 AND applied_token = ?5)`,
        )
        .bind(reason, nowIso, message.subscriber_id, ev.svix_id, claimToken),
      db
        .prepare(
          `UPDATE email_messages
           SET dispatch_status = 'cancelled', lease_id = NULL, lease_until = NULL, last_error = ?1, updated_at = ?2
           WHERE subscriber_id = ?3
             AND kind = 'alert'
             AND dispatch_status IN ('pending', 'sending')
             AND provider_attempted = 0
             AND EXISTS (SELECT 1 FROM webhook_events WHERE svix_id = ?4 AND applied_token = ?5)`,
        )
        .bind(`webhook_${reason}`, nowIso, message.subscriber_id, ev.svix_id, claimToken),
    );
  } else if (ev.event_type === 'email.delivered' || (ev.event_type === 'email.bounced' && ev.bounce_type === 'transient')) {
    // P2-R3-02, P2-R4-01 & P2-R4-02:
    // - Order-independent streak recomputation from retained active-version transient bounces strictly after latest delivery.
    // - Auto-resume ONLY on an actual email.delivered event (never on another transient bounce, P2-R4-01).
    // - When a late delivery auto-resumes a rule, atomically compensate-create today's Outbox in the same batch (P2-R4-02).
    const isDelivered = ev.event_type === 'email.delivered';
    statements.push(
      db
        .prepare(
          `UPDATE subscribers
           SET last_delivered_event_at = CASE
                 WHEN ?1 = 1 AND (last_delivered_event_at IS NULL OR ?2 > last_delivered_event_at) THEN ?2
                 ELSE last_delivered_event_at
               END,
               last_transient_bounce_at = CASE
                 WHEN ?1 = 0 AND (last_transient_bounce_at IS NULL OR ?2 > last_transient_bounce_at) THEN ?2
                 ELSE last_transient_bounce_at
               END,
               transient_bounce_count = (
                 SELECT COUNT(DISTINCT w.svix_id)
                 FROM webhook_events w
                 JOIN email_messages m
                   ON (w.resend_email_id IS NOT NULL AND m.resend_email_id = w.resend_email_id)
                   OR (
                     w.tag_id IS NOT NULL
                     AND m.tag_id = w.tag_id
                     AND (
                       w.resend_email_id IS NULL
                       OR NOT EXISTS (SELECT 1 FROM email_messages m2 WHERE m2.resend_email_id = w.resend_email_id)
                     )
                   )
                 WHERE w.applied = 1
                   AND w.event_type = 'email.bounced'
                   AND w.bounce_type = 'transient'
                   AND m.subscriber_id = subscribers.id
                   AND m.subscription_version = subscribers.subscription_version
                   AND (
                     (
                       CASE
                         WHEN ?1 = 1 AND (subscribers.last_delivered_event_at IS NULL OR ?2 > subscribers.last_delivered_event_at) THEN ?2
                         ELSE subscribers.last_delivered_event_at
                       END
                     ) IS NULL
                     OR COALESCE(w.event_created_at, w.received_at) > (
                       CASE
                         WHEN ?1 = 1 AND (subscribers.last_delivered_event_at IS NULL OR ?2 > subscribers.last_delivered_event_at) THEN ?2
                         ELSE subscribers.last_delivered_event_at
                       END
                     )
                   )
               ),
               updated_at = ?3
           WHERE id = ?4
             AND subscription_version = ?5
             AND status = 'active'
             AND EXISTS (SELECT 1 FROM webhook_events WHERE svix_id = ?6 AND applied_token = ?7)`,
        )
        .bind(isDelivered ? 1 : 0, effectiveEventAt, nowIso, message.subscriber_id, message.subscription_version, ev.svix_id, claimToken),
    );

    if (isDelivered) {
      // Auto-resume ONLY when an actual email.delivered event drops streak below threshold on a transient-bounce-paused rule!
      statements.push(
        db
          .prepare(
            `UPDATE alert_rules
             SET enabled = 1,
                 auto_paused_reason = NULL,
                 rule_version = rule_version + 1,
                 updated_at = ?1
             WHERE subscriber_id = ?2
               AND item_key = 'sge_au9999'
               AND enabled = 0
               AND auto_paused_reason = 'transient_bounce'
               AND EXISTS (
                 SELECT 1 FROM subscribers
                 WHERE id = ?2 AND subscription_version = ?3 AND status = 'active' AND suppressed_reason IS NULL AND transient_bounce_count < ?4
               )
               AND EXISTS (SELECT 1 FROM webhook_events WHERE svix_id = ?5 AND applied_token = ?6)`,
          )
          .bind(nowIso, message.subscriber_id, message.subscription_version, TRANSIENT_BOUNCE_PAUSE_THRESHOLD, ev.svix_id, claimToken),
      );

      // P2-R4-02 & R5 fix: In the SAME transaction, first cancel any stale unattempted today alert
      // (which would otherwise still hold email_messages_active_alert_idx if Queue hasn't consumed it yet!),
      // then atomically rebuild today's Outbox for the newly auto-resumed rule version!
      if (ctx?.allowOutboxCompensate !== false) {
        const today = ctx?.today ?? shanghaiDate(new Date(nowIso));
        statements.push(
          db
            .prepare(
              `UPDATE email_messages
               SET dispatch_status = 'cancelled',
                   lease_id = NULL,
                   lease_until = NULL,
                   last_error = 'superseded_by_auto_resume',
                   updated_at = ?1
               WHERE subscriber_id = ?2
                 AND kind = 'alert'
                 AND notification_date = ?3
                 AND dispatch_status IN ('pending', 'sending', 'budget_exhausted')
                 AND provider_attempted = 0
                 AND EXISTS (
                   SELECT 1 FROM alert_rules r
                   WHERE r.id = email_messages.rule_id
                     AND r.updated_at = ?1
                     AND r.rule_version > email_messages.rule_version
                 )
                 AND EXISTS (SELECT 1 FROM webhook_events WHERE svix_id = ?4 AND applied_token = ?5)`,
            )
            .bind(nowIso, message.subscriber_id, today, ev.svix_id, claimToken),
          db
            .prepare(
              `INSERT OR IGNORE INTO email_messages (
                 id, tag_id, kind, subscriber_id, rule_id, subscription_version, rule_version,
                 notification_date, price_date, price_fetched_at, payload_json,
                 dispatch_status, provider_attempted, created_at, updated_at
               )
               SELECT
                 'alert/' || r.id || '/' || ?1 || '/v' || s.subscription_version || '-' || r.rule_version,
                 lower(
                   hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' ||
                   substr(hex(randomblob(2)), 2) || '-' ||
                   substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' ||
                   hex(randomblob(6))
                 ),
                 'alert',
                 s.id,
                 r.id,
                 s.subscription_version,
                 r.rule_version,
                 ?1,
                 dp.date,
                 dp.fetched_at,
                 json_object(
                   'price', dp.price,
                   'priceDate', dp.date,
                   'today', ?1,
                   'lowerPrice', r.lower_price,
                   'upperPrice', r.upper_price,
                   'templateVersion', 1,
                   'mailFrom', ?6,
                   'publicBaseUrl', ?7
                 ),
                 'pending',
                 0,
                 ?2,
                 ?2
               FROM alert_rules r
               JOIN subscribers s ON s.id = r.subscriber_id
               JOIN daily_prices dp ON dp.date = ?1 AND dp.item_key = 'sge_au9999'
               WHERE r.subscriber_id = ?3
                 AND r.item_key = 'sge_au9999'
                 AND r.enabled = 1
                 AND r.auto_paused_reason IS NULL
                 AND r.updated_at = ?2
                 AND s.status = 'active'
                 AND s.suppressed_reason IS NULL
                 AND s.subscription_version = ?4
                 AND (r.last_notified_date IS NULL OR r.last_notified_date < ?1)
                 AND (
                   (r.lower_price IS NOT NULL AND CAST(ROUND(dp.price * 100) AS INTEGER) < CAST(ROUND(r.lower_price * 100) AS INTEGER))
                   OR (r.upper_price IS NOT NULL AND CAST(ROUND(dp.price * 100) AS INTEGER) > CAST(ROUND(r.upper_price * 100) AS INTEGER))
                 )
                 AND ${NO_PENDING_HARD_SUPPRESS_SQL}
                 AND EXISTS (SELECT 1 FROM webhook_events WHERE svix_id = ?5 AND applied_token = ?8)`,
            )
            .bind(
              today,
              nowIso,
              message.subscriber_id,
              message.subscription_version,
              ev.svix_id,
              ctx?.mailFrom ?? null,
              ctx?.publicBaseUrl ?? null,
              claimToken,
            ),
        );
      }
    } else {
      // Transient bounce: only auto-pause when streak >= 3 (never auto-resume on a bounce!).
      statements.push(
        db
          .prepare(
            `UPDATE alert_rules
             SET enabled = 0,
                 auto_paused_reason = 'transient_bounce',
                 rule_version = rule_version + 1,
                 updated_at = ?1
             WHERE subscriber_id = ?2
               AND item_key = 'sge_au9999'
               AND enabled = 1
               AND EXISTS (
                 SELECT 1 FROM subscribers
                 WHERE id = ?2 AND subscription_version = ?3 AND status = 'active' AND transient_bounce_count >= ?4
               )
               AND EXISTS (SELECT 1 FROM webhook_events WHERE svix_id = ?5 AND applied_token = ?6)`,
          )
          .bind(nowIso, message.subscriber_id, message.subscription_version, TRANSIENT_BOUNCE_PAUSE_THRESHOLD, ev.svix_id, claimToken),
      );
    }
  }

  await db.batch(statements);
  return true;
}

/**
 * P1-R4-02 & P2-R3-07: Prioritizes permanent suppression events ahead of informational events, reuses pre-matched
 * message metadata, and caps inline reconciliation (default 3) so Queue batches stay well under D1 Free 50-query cap.
 */
export async function reconcilePendingWebhookEvents(
  db: D1Database,
  resendEmailId: string,
  tagId: string,
  options: { matchedMessage?: MatchedMessageRow; limit?: number; applyContext?: WebhookApplyContext } = {},
): Promise<number> {
  const limit = Math.min(Math.max(options.limit ?? 3, 1), 10);
  const { results } = await db
    .prepare(
      `SELECT svix_id, event_type, resend_email_id, tag_id, bounce_type, event_created_at
       FROM webhook_events
       WHERE applied = 0 AND (resend_email_id = ?1 OR tag_id = ?2)
       ORDER BY
         CASE
           WHEN event_type IN ('email.complained', 'email.suppressed')
             OR (event_type = 'email.bounced' AND bounce_type = 'permanent') THEN 0
           ELSE 1
         END ASC,
         received_at ASC
       LIMIT ?3`,
    )
    .bind(resendEmailId, tagId, limit)
    .all<StoredWebhookEvent>();

  if (results.length === 0) return 0;
  const nowIso = new Date().toISOString();
  let count = 0;
  for (const ev of results) {
    if (await applyStoredEventAtomically(db, ev, nowIso, options.matchedMessage, options.applyContext)) count++;
  }
  return count;
}

interface MatchedSweepRow extends StoredWebhookEvent {
  msg_id: string;
  msg_kind: string;
  msg_subscriber_id: string;
  msg_rule_id: string | null;
  msg_subscription_version: number;
  msg_notification_date: string | null;
}

/**
 * P1-R2-06, P1-R3-04 & P1-R4-02: Joins directly against email_messages with NO age cutoff, prioritizes
 * permanent suppression events first, and consumes only 1 D1 batch per matched event (<= 10 per Cron).
 */
export async function sweepPendingWebhookEvents(
  db: D1Database,
  now = new Date(),
  limit = 10,
  applyContext?: WebhookApplyContext,
): Promise<number> {
  const { results } = await db
    .prepare(
      `SELECT
         w.svix_id, w.event_type, w.resend_email_id, w.tag_id, w.bounce_type, w.event_created_at,
         m.id AS msg_id, m.kind AS msg_kind, m.subscriber_id AS msg_subscriber_id,
         m.rule_id AS msg_rule_id, m.subscription_version AS msg_subscription_version,
         m.notification_date AS msg_notification_date
       FROM webhook_events w
       JOIN email_messages m
         ON (w.resend_email_id IS NOT NULL AND m.resend_email_id = w.resend_email_id)
         OR (
           w.tag_id IS NOT NULL
           AND m.tag_id = w.tag_id
           AND (
             w.resend_email_id IS NULL
             OR NOT EXISTS (SELECT 1 FROM email_messages m2 WHERE m2.resend_email_id = w.resend_email_id)
           )
         )
       WHERE w.applied = 0
       ORDER BY
         CASE
           WHEN w.event_type IN ('email.complained', 'email.suppressed')
             OR (w.event_type = 'email.bounced' AND w.bounce_type = 'permanent') THEN 0
           ELSE 1
         END ASC,
         w.received_at ASC
       LIMIT ?1`,
    )
    .bind(limit)
    .all<MatchedSweepRow>();

  const nowIso = now.toISOString();
  const effectiveCtx: WebhookApplyContext = {
    today: shanghaiDate(now),
    ...applyContext,
  };
  let applied = 0;
  for (const row of results) {
    const matched: MatchedMessageRow = {
      id: row.msg_id,
      kind: row.msg_kind,
      subscriber_id: row.msg_subscriber_id,
      rule_id: row.msg_rule_id,
      subscription_version: row.msg_subscription_version,
      notification_date: row.msg_notification_date,
    };
    if (await applyStoredEventAtomically(db, row, nowIso, matched, effectiveCtx)) applied++;
  }
  return applied;
}

export async function handleResendWebhook(request: Request, env: Env): Promise<Response> {
  if (!isWebhookReady(env)) {
    throw new ApiError(503, 'webhook_unavailable', 'Webhook 密钥尚未配置');
  }
  const rawBody = await readBoundedText(request, 64 * 1024);
  const sigCheck = await verifySvixSignature(env.RESEND_WEBHOOK_SECRET!, request.headers, rawBody);
  if (sigCheck !== 'valid') {
    throw new ApiError(401, sigCheck === 'stale' ? 'webhook_stale' : 'webhook_invalid_signature', 'Webhook 签名验证失败');
  }

  const svixId = request.headers.get('svix-id')?.trim() ?? '';
  let payload: ResendWebhookPayload;
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ApiError(400, 'invalid_webhook_body', 'Webhook JSON 格式无效');
    }
    payload = parsed as ResendWebhookPayload;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, 'invalid_webhook_body', 'Webhook JSON 格式无效');
  }

  const eventType = typeof payload.type === 'string' ? payload.type.trim() : '';
  if (!eventType) throw new ApiError(400, 'invalid_webhook_body', '缺少事件类型');

  const eventCreatedAt = normalizeEventTimestamp(payload.created_at);
  const resendEmailId =
    typeof payload.data?.email_id === 'string' && payload.data.email_id.trim().length > 0
      ? payload.data.email_id.trim()
      : null;
  const tagId = extractMsgTagId(payload.data?.tags);
  const bounceType = normalizeBounceType(eventType, payload);
  const now = new Date();
  const nowIso = now.toISOString();

  const inserted = await env.DB.prepare(
    `INSERT INTO webhook_events (svix_id, event_type, resend_email_id, tag_id, bounce_type, event_created_at, applied, received_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)
     ON CONFLICT (svix_id) DO NOTHING
     RETURNING svix_id`,
  )
    .bind(svixId, eventType, resendEmailId, tagId, bounceType, eventCreatedAt, nowIso)
    .first<{ svix_id: string }>();

  let storedEvent: StoredWebhookEvent;
  if (!inserted) {
    const existing = await env.DB.prepare(
      `SELECT svix_id, event_type, resend_email_id, tag_id, bounce_type, event_created_at, applied
       FROM webhook_events WHERE svix_id = ?1`,
    )
      .bind(svixId)
      .first<StoredWebhookEvent & { applied: number }>();

    if (existing && existing.applied === 1) {
      return Response.json(
        { ok: true, duplicate: true },
        { status: 200, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    storedEvent = existing ?? {
      svix_id: svixId,
      event_type: eventType,
      resend_email_id: resendEmailId,
      tag_id: tagId,
      bounce_type: bounceType,
      event_created_at: eventCreatedAt,
    };
  } else {
    storedEvent = {
      svix_id: svixId,
      event_type: eventType,
      resend_email_id: resendEmailId,
      tag_id: tagId,
      bounce_type: bounceType,
      event_created_at: eventCreatedAt,
    };
  }

  const applied = await applyStoredEventAtomically(env.DB, storedEvent, nowIso, null, {
    today: shanghaiDate(now),
    mailFrom: env.MAIL_FROM?.trim() ?? null,
    publicBaseUrl: getPublicBaseUrl(env) || null,
    allowOutboxCompensate: isOutboundMailReady(env),
  });
  return Response.json(
    { ok: true, duplicate: !inserted, applied },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}
