import type { D1Database, D1PreparedStatement, MessageBatch } from '@cloudflare/workers-types';
import { shanghaiDate } from '../ingest/core.ts';
import type { PriceRecord } from '../ingest/core.ts';
import { sha256Hex } from './crypto.ts';
import {
  getDailyBudgetLimits,
  getPreviousSigningSecret,
  getPublicBaseUrl,
  getSigningSecret,
  isOutboundMailReady,
  utcDay,
} from './env.ts';
import type { AlertQueueMessage, Env } from './env.ts';
import { sendResendEmail } from './mailer.ts';
import { buildOneClickHeaders, buildUnsubscribeLinks, UNSUBSCRIBE_PREP_GRACE_SECONDS } from './subscriptions.ts';
import { isSupportedAlertTemplateVersion, renderAlertMail } from './templates.ts';
import { NO_PENDING_HARD_SUPPRESS_SQL, reconcilePendingWebhookEvents, sweepPendingWebhookEvents } from './webhook.ts';

const LEASE_DURATION_MS = 60 * 1000;
// Aligned with wrangler.toml queue max_retries = 3 (1 initial delivery + 3 retries = 4 total send attempts).
const MAX_ATTEMPTS = 4;

export type Clock = () => Date;

function resolveClock(nowOrClock?: Date | Clock): Clock {
  if (typeof nowOrClock === 'function') return nowOrClock;
  if (nowOrClock instanceof Date) return () => nowOrClock;
  return () => new Date();
}

const UNSUBSCRIBE_REFREEZE_THRESHOLD_MS = (UNSUBSCRIBE_PREP_GRACE_SECONDS - 5) * 1000;

export interface FrozenAlertPayload {
  price: number;
  priceDate: string;
  today: string;
  lowerPrice: number | null;
  upperPrice: number | null;
  templateVersion: number;
  mailFrom?: string;
  publicBaseUrl?: string;
}

/**
 * Builds a single transactional Outbox statement to run inside the same D1 batch as daily_prices upsert.
 * Only creates pending tasks if the exact sge_au9999 record for today was actually accepted by daily_prices.
 */
export function buildAlertOutboxStatement(
  db: D1Database,
  sgeRecord: PriceRecord,
  today: string,
  nowIso: string,
  frozenConfig?: { mailFrom?: string; publicBaseUrl?: string },
  onlyRuleId?: string,
): D1PreparedStatement {
  const priceCents = Math.round(sgeRecord.price * 100);
  const ruleFilter = onlyRuleId ? 'AND r.id = ?9' : '';
  const stmt = db.prepare(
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
       ?2,
       ?3,
       json_object(
         'price', ?4,
         'priceDate', ?2,
         'today', ?1,
         'lowerPrice', r.lower_price,
         'upperPrice', r.upper_price,
         'templateVersion', 1,
         'mailFrom', ?7,
         'publicBaseUrl', ?8
       ),
       'pending',
       0,
       ?5,
       ?5
     FROM alert_rules r
     JOIN subscribers s ON s.id = r.subscriber_id
     WHERE r.item_key = 'sge_au9999'
       AND r.enabled = 1
       AND s.status = 'active'
       AND s.suppressed_reason IS NULL
       AND ${NO_PENDING_HARD_SUPPRESS_SQL}
       AND (r.last_notified_date IS NULL OR r.last_notified_date < ?1)
       AND (
         (r.lower_price IS NOT NULL AND ?6 < CAST(ROUND(r.lower_price * 100) AS INTEGER))
         OR (r.upper_price IS NOT NULL AND ?6 > CAST(ROUND(r.upper_price * 100) AS INTEGER))
       )
       AND EXISTS (
         SELECT 1 FROM daily_prices dp
         WHERE dp.date = ?2 AND dp.item_key = 'sge_au9999' AND dp.fetched_at = ?3
       )
       ${ruleFilter}`,
  );
  const args = [
    today,
    sgeRecord.date,
    sgeRecord.fetched_at,
    sgeRecord.price,
    nowIso,
    priceCents,
    frozenConfig?.mailFrom ?? null,
    frozenConfig?.publicBaseUrl ?? null,
  ];
  return onlyRuleId ? stmt.bind(...args, onlyRuleId) : stmt.bind(...args);
}

/**
 * Builds an atomic Outbox statement scoped to ONE specific active subscriber/rule using today's latest quote in daily_prices.
 * Used inside handleManagePut and post-release compensation batches so rule updates never lose today's alert (P1-R2-03, P1-R3-03, P1-R4-03).
 */
export function buildRuleTodayOutboxStatement(
  db: D1Database,
  params: {
    subscriberId?: string;
    subscriptionVersion?: number;
    ruleId?: string;
    minRuleVersionExclusive?: number;
    today: string;
    nowIso: string;
    mailFrom?: string;
    publicBaseUrl?: string;
    initialStatus?: 'pending' | 'budget_exhausted';
    exhaustedUtcDay?: string | null;
    initialNextAttemptAt?: string | null;
  },
): D1PreparedStatement {
  const filters: string[] = [];
  const extraBinds: unknown[] = [];
  let nextIdx = 8;

  if (params.subscriberId !== undefined) {
    filters.push(`AND r.subscriber_id = ?${nextIdx++}`);
    extraBinds.push(params.subscriberId);
  }
  if (params.subscriptionVersion !== undefined) {
    filters.push(`AND s.subscription_version = ?${nextIdx++}`);
    extraBinds.push(params.subscriptionVersion);
  }
  if (params.ruleId !== undefined) {
    filters.push(`AND r.id = ?${nextIdx++}`);
    extraBinds.push(params.ruleId);
  }
  if (params.minRuleVersionExclusive !== undefined) {
    filters.push(`AND r.rule_version > ?${nextIdx++}`);
    extraBinds.push(params.minRuleVersionExclusive);
  }

  return db
    .prepare(
      `INSERT OR IGNORE INTO email_messages (
         id, tag_id, kind, subscriber_id, rule_id, subscription_version, rule_version,
         notification_date, price_date, price_fetched_at, payload_json,
         dispatch_status, provider_attempted, next_attempt_at, exhausted_utc_day, created_at, updated_at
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
           'mailFrom', ?3,
           'publicBaseUrl', ?4
         ),
         ?5,
         0,
         ?7,
         ?6,
         ?2,
         ?2
       FROM alert_rules r
       JOIN subscribers s ON s.id = r.subscriber_id
       JOIN daily_prices dp ON dp.date = ?1 AND dp.item_key = 'sge_au9999'
       WHERE r.item_key = 'sge_au9999'
         AND r.enabled = 1
         AND s.status = 'active'
         AND s.suppressed_reason IS NULL
         AND ${NO_PENDING_HARD_SUPPRESS_SQL}
         AND (r.last_notified_date IS NULL OR r.last_notified_date < ?1)
         AND (
           (r.lower_price IS NOT NULL AND CAST(ROUND(dp.price * 100) AS INTEGER) < CAST(ROUND(r.lower_price * 100) AS INTEGER))
           OR (r.upper_price IS NOT NULL AND CAST(ROUND(dp.price * 100) AS INTEGER) > CAST(ROUND(r.upper_price * 100) AS INTEGER))
         )
         ${filters.join(' ')}
       RETURNING id`,
    )
    .bind(
      params.today,
      params.nowIso,
      params.mailFrom ?? null,
      params.publicBaseUrl ?? null,
      params.initialStatus ?? 'pending',
      params.exhaustedUtcDay ?? null,
      params.initialNextAttemptAt ?? null,
      ...extraBinds,
    );
}

export async function enqueuePendingAlerts(env: Env, nowOrClock?: Date | Clock, limit = 100): Promise<number> {
  if (!env.ALERT_QUEUE || !isOutboundMailReady(env)) return 0;
  const now = resolveClock(nowOrClock)();
  const today = shanghaiDate(now);
  const nowIso = now.toISOString();

  const { results } = await env.DB.prepare(
    `SELECT id FROM email_messages
     WHERE kind = 'alert'
       AND dispatch_status = 'pending'
       AND notification_date = ?1
       AND attempt_count < ?2
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?3)
     ORDER BY created_at ASC
     LIMIT ?4`,
  )
    .bind(today, MAX_ATTEMPTS, nowIso, limit)
    .all<{ id: string }>();

  if (results.length === 0) return 0;
  const messages = results.map(row => ({ body: { messageId: row.id } satisfies AlertQueueMessage }));
  for (let i = 0; i < messages.length; i += 100) {
    await env.ALERT_QUEUE.sendBatch(messages.slice(i, i + 100));
  }
  return results.length;
}

export type ProcessMessageDecision =
  | { action: 'ack'; reason: string }
  | { action: 'retry'; delaySeconds: number; reason: string };

interface AlertOutboxRow {
  id: string;
  tag_id: string;
  subscriber_id: string;
  rule_id: string | null;
  subscription_version: number;
  rule_version: number | null;
  notification_date: string | null;
  payload_json: string | null;
  signing_key_fp: string | null;
  unsubscribe_issued_at_ms: number | null;
  dispatch_status: string;
  provider_attempted: number;
  lease_until: string | null;
  attempt_count: number;
  next_attempt_at: string | null;
  budget_utc_day: string | null;
  budget_reserved: number;
  email: string;
}

function parseFrozenPayload(raw: string | null): FrozenAlertPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<FrozenAlertPayload>;
    if (
      typeof parsed.price !== 'number' ||
      !Number.isFinite(parsed.price) ||
      typeof parsed.priceDate !== 'string' ||
      typeof parsed.today !== 'string' ||
      typeof parsed.templateVersion !== 'number' ||
      !Number.isInteger(parsed.templateVersion)
    ) {
      return null;
    }
    return {
      price: parsed.price,
      priceDate: parsed.priceDate,
      today: parsed.today,
      lowerPrice: typeof parsed.lowerPrice === 'number' ? parsed.lowerPrice : null,
      upperPrice: typeof parsed.upperPrice === 'number' ? parsed.upperPrice : null,
      templateVersion: parsed.templateVersion,
      mailFrom: typeof parsed.mailFrom === 'string' && parsed.mailFrom.trim() ? parsed.mailFrom.trim() : undefined,
      publicBaseUrl:
        typeof parsed.publicBaseUrl === 'string' && parsed.publicBaseUrl.trim() ? parsed.publicBaseUrl.trim() : undefined,
    };
  } catch {
    return null;
  }
}

async function cancelUnattemptedAndReevaluateAtomically(
  env: Env,
  params: {
    messageId: string;
    ruleId: string | null;
    today: string;
    now: Date;
    leaseId: string | null;
    reason?: string;
    revertAttempt?: boolean;
  },
): Promise<boolean> {
  const nowIso = params.now.toISOString();
  const reason = params.reason ?? 'eligibility_changed';
  const budgetGuard = params.leaseId ? 'AND lease_id = ?3' : "AND dispatch_status = 'pending'";
  const updateGuard = params.leaseId ? 'AND lease_id = ?4' : "AND dispatch_status = 'pending'";

  const statements: D1PreparedStatement[] = [
    env.DB
      .prepare(
        `UPDATE email_daily_budget
         SET used = MAX(used - 1, 0), updated_at = ?1
         WHERE (utc_day, bucket) IN (
           SELECT budget_utc_day, budget_bucket
           FROM email_messages
           WHERE id = ?2
             ${budgetGuard}
             ${params.revertAttempt ? '' : 'AND provider_attempted = 0'}
             AND budget_reserved = 1
             AND budget_refunded = 0
             AND budget_utc_day IS NOT NULL
             AND budget_bucket IS NOT NULL
         )`,
      )
      .bind(...(params.leaseId ? [nowIso, params.messageId, params.leaseId] : [nowIso, params.messageId])),
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'cancelled',
             provider_attempted = 0,
             attempt_count = ${params.revertAttempt ? 'MAX(attempt_count - 1, 0)' : 'attempt_count'},
             signing_key_fp = NULL,
             unsubscribe_issued_at_ms = NULL,
             budget_reserved = 0,
             budget_utc_day = NULL,
             budget_bucket = NULL,
             budget_refunded = CASE WHEN budget_reserved = 1 THEN 1 ELSE budget_refunded END,
             lease_id = NULL,
             lease_until = NULL,
             last_error = ?3,
             updated_at = ?1
         WHERE id = ?2
           ${updateGuard}
           ${params.revertAttempt ? '' : 'AND provider_attempted = 0'}
         RETURNING id`,
      )
      .bind(...(params.leaseId ? [nowIso, params.messageId, reason, params.leaseId] : [nowIso, params.messageId, reason])),
  ];

  const canReeval = Boolean(params.ruleId && isOutboundMailReady(env));
  if (canReeval && params.ruleId) {
    statements.push(
      buildRuleTodayOutboxStatement(env.DB, {
        ruleId: params.ruleId,
        today: params.today,
        nowIso,
        mailFrom: env.MAIL_FROM?.trim(),
        publicBaseUrl: getPublicBaseUrl(env),
      }),
    );
  }

  const results = await env.DB.batch<{ id: string }>(statements);
  const cancelled = Boolean(results[1]?.results[0]);
  const createdNew = canReeval && Boolean(results[2]?.results[0]);
  if (createdNew && env.ALERT_QUEUE) {
    await enqueuePendingAlerts(env, params.now, 20);
  }
  return cancelled;
}

async function resolveSigningKeyForAttempt(
  env: Env,
  storedKeyFp: string | null,
): Promise<{ secret: string; fingerprint: string } | null> {
  const currentSecret = getSigningSecret(env);
  if (!currentSecret) return null;
  const currentFp = (await sha256Hex(currentSecret)).slice(0, 16);
  if (!storedKeyFp || storedKeyFp === currentFp) {
    return { secret: currentSecret, fingerprint: currentFp };
  }
  const prevSecret = getPreviousSigningSecret(env);
  if (prevSecret) {
    const prevFp = (await sha256Hex(prevSecret)).slice(0, 16);
    if (storedKeyFp === prevFp) {
      return { secret: prevSecret, fingerprint: prevFp };
    }
  }
  return null;
}

async function expireHoldingLeaseAtomically(
  db: D1Database,
  params: {
    messageId: string;
    leaseId: string;
    nowIso: string;
    revertAttempt: boolean;
    undoAttemptCountOnly?: boolean;
  },
): Promise<void> {
  if (params.revertAttempt) {
    await db.batch([
      db
        .prepare(
          `UPDATE email_daily_budget
           SET used = MAX(used - 1, 0), updated_at = ?1
           WHERE (utc_day, bucket) IN (
             SELECT budget_utc_day, budget_bucket
             FROM email_messages
             WHERE id = ?2 AND lease_id = ?3 AND budget_reserved = 1 AND budget_refunded = 0
           )`,
        )
        .bind(params.nowIso, params.messageId, params.leaseId),
      db
        .prepare(
          `UPDATE email_messages
           SET dispatch_status = 'expired',
               provider_attempted = 0,
               attempt_count = MAX(attempt_count - 1, 0),
               signing_key_fp = NULL,
               unsubscribe_issued_at_ms = NULL,
               budget_reserved = 0,
               budget_utc_day = NULL,
               budget_bucket = NULL,
               budget_refunded = 0,
               lease_id = NULL,
               lease_until = NULL,
               updated_at = ?1
           WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
        )
        .bind(params.nowIso, params.messageId, params.leaseId),
    ]);
  } else {
    await db
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'expired',
             attempt_count = ${params.undoAttemptCountOnly ? 'MAX(attempt_count - 1, 0)' : 'attempt_count'},
             lease_id = NULL,
             lease_until = NULL,
             updated_at = ?1
         WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
      )
      .bind(params.nowIso, params.messageId, params.leaseId)
      .run();
  }
}

export async function processAlertMessage(
  env: Env,
  messageId: string,
  nowOrClock?: Date | Clock,
): Promise<ProcessMessageDecision> {
  const clock = resolveClock(nowOrClock);
  const startNow = clock();
  const startIso = startNow.toISOString();
  const startToday = shanghaiDate(startNow);

  const row = await env.DB.prepare(
    `SELECT
       m.id, m.tag_id, m.subscriber_id, m.rule_id, m.subscription_version, m.rule_version,
       m.notification_date, m.payload_json, m.signing_key_fp, m.unsubscribe_issued_at_ms,
       m.dispatch_status, m.provider_attempted,
       m.lease_until, m.attempt_count, m.next_attempt_at, m.budget_utc_day, m.budget_reserved,
       s.email
     FROM email_messages m
     JOIN subscribers s ON s.id = m.subscriber_id
     WHERE m.id = ?1 AND m.kind = 'alert'`,
  )
    .bind(messageId)
    .first<AlertOutboxRow>();

  if (!row) return { action: 'ack', reason: 'not_found' };
  if (row.dispatch_status === 'accepted') return { action: 'ack', reason: 'already_accepted' };
  if (
    row.dispatch_status === 'cancelled' ||
    row.dispatch_status === 'expired' ||
    row.dispatch_status === 'failed' ||
    row.dispatch_status === 'budget_exhausted' ||
    row.dispatch_status === 'dead_letter'
  ) {
    return { action: 'ack', reason: `terminal_${row.dispatch_status}` };
  }

  // P2-R4-04: Respect active leases BEFORE expiring across Shanghai midnight so lease holder can cleanly revert its own unattempted budget!
  if (row.dispatch_status === 'sending' && row.lease_until && row.lease_until > startIso) {
    return { action: 'ack', reason: 'lease_active_elsewhere' };
  }

  if (!row.notification_date || row.notification_date !== startToday) {
    await env.DB.prepare(
      `UPDATE email_messages
       SET dispatch_status = 'expired', lease_id = NULL, lease_until = NULL, updated_at = ?1
       WHERE id = ?2
         AND dispatch_status IN ('pending', 'sending')
         AND (dispatch_status <> 'sending' OR lease_until IS NULL OR lease_until <= ?1)`,
    )
      .bind(startIso, row.id)
      .run();
    return { action: 'ack', reason: 'date_expired' };
  }

  if (row.dispatch_status === 'pending' && row.next_attempt_at && row.next_attempt_at > startIso) {
    const remaining = Math.ceil((Date.parse(row.next_attempt_at) - startNow.getTime()) / 1000);
    return { action: 'retry', delaySeconds: Math.min(Math.max(remaining, 5), 600), reason: 'backoff_not_elapsed' };
  }

  if (row.attempt_count >= MAX_ATTEMPTS) {
    await env.DB.prepare(
      `UPDATE email_messages
       SET dispatch_status = 'dead_letter', lease_id = NULL, lease_until = NULL, last_error = COALESCE(last_error, 'max_attempts'), updated_at = ?1
       WHERE id = ?2
         AND dispatch_status IN ('pending', 'sending')
         AND (dispatch_status <> 'sending' OR lease_until IS NULL OR lease_until <= ?1)`,
    )
      .bind(startIso, row.id)
      .run();
    return { action: 'ack', reason: 'max_attempts_dead_letter' };
  }

  if (!isOutboundMailReady(env)) {
    return { action: 'retry', delaySeconds: 60, reason: 'service_not_ready' };
  }

  const payload = parseFrozenPayload(row.payload_json);
  if (!payload) {
    await env.DB.prepare(
      `UPDATE email_messages
       SET dispatch_status = 'failed', lease_id = NULL, lease_until = NULL, last_error = 'invalid_payload', updated_at = ?1
       WHERE id = ?2 AND dispatch_status IN ('pending', 'sending')`,
    )
      .bind(startIso, row.id)
      .run();
    return { action: 'ack', reason: 'invalid_payload' };
  }

  // Acquire lease ONLY when live eligibility holds AND no pending permanent-suppression webhook exists (P1-R4-02).
  const leaseNow = clock();
  const leaseIso = leaseNow.toISOString();
  const leaseToday = shanghaiDate(leaseNow);
  const leaseId = crypto.randomUUID();
  const leaseUntil = new Date(leaseNow.getTime() + LEASE_DURATION_MS).toISOString();

  const leased = await env.DB.prepare(
    `UPDATE email_messages
     SET dispatch_status = 'sending',
         lease_id = ?1,
         lease_until = ?2,
         updated_at = ?3
     WHERE id = ?4
       AND kind = 'alert'
       AND notification_date = ?5
       AND attempt_count < ?6
       AND (
         (dispatch_status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?3))
         OR (dispatch_status = 'sending' AND (lease_until IS NULL OR lease_until <= ?3))
       )
       AND EXISTS (
         SELECT 1
         FROM subscribers s
         JOIN alert_rules r ON r.subscriber_id = s.id AND r.id = email_messages.rule_id
         WHERE s.id = email_messages.subscriber_id
           AND s.status = 'active'
           AND s.suppressed_reason IS NULL
           AND ${NO_PENDING_HARD_SUPPRESS_SQL}
           AND s.subscription_version = email_messages.subscription_version
           AND r.enabled = 1
           AND r.rule_version = email_messages.rule_version
           AND (r.last_notified_date IS NULL OR r.last_notified_date < email_messages.notification_date)
       )
     RETURNING id, attempt_count, budget_utc_day, budget_reserved, provider_attempted, signing_key_fp, unsubscribe_issued_at_ms`,
  )
    .bind(leaseId, leaseUntil, leaseIso, row.id, leaseToday, MAX_ATTEMPTS)
    .first<{
      id: string;
      attempt_count: number;
      budget_utc_day: string | null;
      budget_reserved: number;
      provider_attempted: number;
      signing_key_fp: string | null;
      unsubscribe_issued_at_ms: number | null;
    }>();

  if (!leased) {
    const checkNow = clock();
    const checkIso = checkNow.toISOString();
    const checkToday = shanghaiDate(checkNow);
    const latestRow = await env.DB.prepare(
      'SELECT dispatch_status, lease_until, next_attempt_at, provider_attempted, notification_date FROM email_messages WHERE id = ?1',
    )
      .bind(row.id)
      .first<{
        dispatch_status: string;
        lease_until: string | null;
        next_attempt_at: string | null;
        provider_attempted: number;
        notification_date: string | null;
      }>();

    if (!latestRow) return { action: 'ack', reason: 'not_found' };
    if (latestRow.dispatch_status !== 'pending' && latestRow.dispatch_status !== 'sending') {
      return { action: 'ack', reason: `terminal_${latestRow.dispatch_status}` };
    }
    if (latestRow.dispatch_status === 'sending' && latestRow.lease_until && latestRow.lease_until > checkIso) {
      return { action: 'ack', reason: 'lease_active_elsewhere' };
    }
    if (!latestRow.notification_date || latestRow.notification_date !== checkToday) {
      await env.DB.prepare(
        `UPDATE email_messages SET dispatch_status = 'expired', lease_id = NULL, lease_until = NULL, updated_at = ?1
         WHERE id = ?2
           AND dispatch_status IN ('pending', 'sending')
           AND (dispatch_status <> 'sending' OR lease_until IS NULL OR lease_until <= ?1)`,
      )
        .bind(checkIso, row.id)
        .run();
      return { action: 'ack', reason: 'date_expired' };
    }
    if (latestRow.dispatch_status === 'pending' && latestRow.next_attempt_at && latestRow.next_attempt_at > checkIso) {
      const remaining = Math.ceil((Date.parse(latestRow.next_attempt_at) - checkNow.getTime()) / 1000);
      return { action: 'retry', delaySeconds: Math.min(Math.max(remaining, 5), 600), reason: 'backoff_not_elapsed' };
    }

    if (latestRow.provider_attempted === 0) {
      if (latestRow.dispatch_status === 'pending') {
        await cancelUnattemptedAndReevaluateAtomically(env, {
          messageId: row.id,
          ruleId: row.rule_id,
          today: checkToday,
          now: checkNow,
          leaseId: null,
        });
      }
      return { action: 'ack', reason: 'eligibility_changed' };
    }

    await env.DB.prepare(
      `UPDATE email_messages
       SET dispatch_status = 'cancelled',
           lease_id = NULL,
           lease_until = NULL,
           last_error = 'eligibility_changed_after_attempt',
           updated_at = ?1
       WHERE id = ?2
         AND provider_attempted = 1
         AND (dispatch_status = 'pending' OR (dispatch_status = 'sending' AND (lease_until IS NULL OR lease_until <= ?1)))`,
    )
      .bind(checkIso, row.id)
      .run();
    return { action: 'ack', reason: 'eligibility_changed_after_attempt' };
  }

  const wasAlreadyAttempted = leased.provider_attempted === 1;

  // Validate signing key & supported template version BEFORE touching budget (P2-R3-03, P2-R3-04, P2-R4-06).
  const signingKey = await resolveSigningKeyForAttempt(env, leased.signing_key_fp);
  if (!signingKey) {
    await env.DB.prepare(
      `UPDATE email_messages
       SET dispatch_status = 'failed', lease_id = NULL, lease_until = NULL,
           last_error = 'signing_key_rotated_after_attempt', updated_at = ?1
       WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
    )
      .bind(clock().toISOString(), row.id, leaseId)
      .run();
    return { action: 'ack', reason: 'signing_key_rotated_after_attempt' };
  }

  if (!isSupportedAlertTemplateVersion(payload.templateVersion)) {
    const failIso = clock().toISOString();
    if (!wasAlreadyAttempted) {
      await env.DB.batch([
        env.DB
          .prepare(
            `UPDATE email_daily_budget
             SET used = MAX(used - 1, 0), updated_at = ?1
             WHERE (utc_day, bucket) IN (
               SELECT budget_utc_day, budget_bucket
               FROM email_messages
               WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'
                 AND provider_attempted = 0 AND budget_reserved = 1 AND budget_refunded = 0
             )`,
          )
          .bind(failIso, row.id, leaseId),
        env.DB
          .prepare(
            `UPDATE email_messages
             SET dispatch_status = 'failed',
                 lease_id = NULL,
                 lease_until = NULL,
                 budget_refunded = CASE WHEN budget_reserved = 1 THEN 1 ELSE budget_refunded END,
                 last_error = 'unsupported_template_version',
                 updated_at = ?1
             WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
          )
          .bind(failIso, row.id, leaseId),
      ]);
    } else {
      await env.DB.prepare(
        `UPDATE email_messages
         SET dispatch_status = 'failed', lease_id = NULL, lease_until = NULL,
             last_error = 'unsupported_template_version', updated_at = ?1
         WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
      )
        .bind(failIso, row.id, leaseId)
        .run();
    }
    return { action: 'ack', reason: 'unsupported_template_version' };
  }

  // Final atomic pre-send gate (serialization boundary for P1-R4-01; includes NO_PENDING_HARD_SUPPRESS_SQL for P1-R4-02).
  let currentGateNow = clock();
  let currentGateIso = currentGateNow.toISOString();
  let currentGateToday = shanghaiDate(currentGateNow);
  let currentUtcDay = utcDay(currentGateNow);
  if (row.notification_date !== currentGateToday) {
    await expireHoldingLeaseAtomically(env.DB, { messageId: row.id, leaseId, nowIso: currentGateIso, revertAttempt: false });
    return { action: 'ack', reason: 'date_expired' };
  }

  let frozenIssuedAtMs = leased.unsubscribe_issued_at_ms ?? currentGateNow.getTime();
  const alertLimit = getDailyBudgetLimits(env).alert;
  const needsCurrentUtcBudget = leased.budget_reserved === 0 || leased.budget_utc_day !== currentUtcDay;
  let effectiveAttemptCount = leased.attempt_count;
  let reservedThisInvocationUtcDay: string | null = null;

  if (needsCurrentUtcBudget) {
    if (alertLimit <= 0) {
      await env.DB.prepare(
        `UPDATE email_messages
         SET dispatch_status = 'budget_exhausted',
             exhausted_utc_day = ?1,
             lease_id = NULL,
             lease_until = NULL,
             last_error = 'daily_alert_budget_exhausted',
             updated_at = ?2
         WHERE id = ?3 AND lease_id = ?4 AND dispatch_status = 'sending'`,
      )
        .bind(currentUtcDay, currentGateIso, row.id, leaseId)
        .run();
      return { action: 'ack', reason: 'budget_exhausted' };
    }

    const [, committed] = await env.DB.batch<{ id: string; attempt_count: number }>([
      env.DB
        .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'alert', 0, ?2) ON CONFLICT (utc_day, bucket) DO NOTHING")
        .bind(currentUtcDay, currentGateIso),
      env.DB
        .prepare(
          `UPDATE email_messages
           SET provider_attempted = 1,
               attempt_count = attempt_count + 1,
               signing_key_fp = COALESCE(signing_key_fp, ?6),
               unsubscribe_issued_at_ms = COALESCE(unsubscribe_issued_at_ms, ?8),
               budget_utc_day = ?1,
               budget_bucket = 'alert',
               budget_reserved = 1,
               budget_refunded = 0,
               exhausted_utc_day = NULL,
               updated_at = ?2
           WHERE id = ?3
             AND lease_id = ?4
             AND dispatch_status = 'sending'
             AND notification_date = ?9
             AND attempt_count < ?7
             AND EXISTS (
               SELECT 1 FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert' AND used < ?5
             )
             AND EXISTS (
               SELECT 1
               FROM subscribers s
               JOIN alert_rules r ON r.subscriber_id = s.id AND r.id = email_messages.rule_id
               WHERE s.id = email_messages.subscriber_id
                 AND s.status = 'active'
                 AND s.suppressed_reason IS NULL
                 AND ${NO_PENDING_HARD_SUPPRESS_SQL}
                 AND s.subscription_version = email_messages.subscription_version
                 AND r.enabled = 1
                 AND r.rule_version = email_messages.rule_version
                 AND (r.last_notified_date IS NULL OR r.last_notified_date < email_messages.notification_date)
             )
           RETURNING id, attempt_count`,
        )
        .bind(currentUtcDay, currentGateIso, row.id, leaseId, alertLimit, signingKey.fingerprint, MAX_ATTEMPTS, frozenIssuedAtMs, currentGateToday),
      env.DB
        .prepare(
          `UPDATE email_daily_budget
           SET used = used + 1, updated_at = ?1
           WHERE utc_day = ?2 AND bucket = 'alert'
             AND EXISTS (
               SELECT 1 FROM email_messages
               WHERE id = ?3 AND lease_id = ?4 AND budget_utc_day = ?2 AND budget_reserved = 1 AND updated_at = ?1
             )`,
        )
        .bind(currentGateIso, currentUtcDay, row.id, leaseId),
    ]);

    const committedRow = committed?.results[0];
    if (!committedRow) {
      const [msgState, eligibleCheck] = await env.DB.batch<{ dispatch_status?: string; lease_id?: string | null; ok?: number }>([
        env.DB.prepare('SELECT dispatch_status, lease_id FROM email_messages WHERE id = ?1').bind(row.id),
        env.DB
          .prepare(
            `SELECT 1 AS ok
             FROM email_messages m
             JOIN subscribers s ON s.id = m.subscriber_id
             JOIN alert_rules r ON r.subscriber_id = s.id AND r.id = m.rule_id
             WHERE m.id = ?1
               AND s.status = 'active'
               AND s.suppressed_reason IS NULL
               AND ${NO_PENDING_HARD_SUPPRESS_SQL}
               AND s.subscription_version = m.subscription_version
               AND r.enabled = 1
               AND r.rule_version = m.rule_version
               AND (r.last_notified_date IS NULL OR r.last_notified_date < m.notification_date)`,
          )
          .bind(row.id),
      ]);
      const currentMsg = msgState?.results[0];
      if (!currentMsg || currentMsg.dispatch_status !== 'sending' || currentMsg.lease_id !== leaseId) {
        return { action: 'ack', reason: 'lease_superseded' };
      }

      if (!eligibleCheck?.results[0]) {
        if (!wasAlreadyAttempted) {
          await cancelUnattemptedAndReevaluateAtomically(env, {
            messageId: row.id,
            ruleId: row.rule_id,
            today: currentGateToday,
            now: currentGateNow,
            leaseId,
          });
          return { action: 'ack', reason: 'eligibility_changed' };
        }
        await env.DB.prepare(
          `UPDATE email_messages
           SET dispatch_status = 'cancelled', lease_id = NULL, lease_until = NULL,
               last_error = 'eligibility_changed_after_attempt', updated_at = ?1
           WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
        )
          .bind(currentGateIso, row.id, leaseId)
          .run();
        return { action: 'ack', reason: 'eligibility_changed_after_attempt' };
      }

      await env.DB.prepare(
        `UPDATE email_messages
         SET dispatch_status = 'budget_exhausted',
             exhausted_utc_day = ?1,
             lease_id = NULL,
             lease_until = NULL,
             last_error = 'daily_alert_budget_exhausted',
             updated_at = ?2
         WHERE id = ?3 AND lease_id = ?4 AND dispatch_status = 'sending'`,
      )
        .bind(currentUtcDay, currentGateIso, row.id, leaseId)
        .run();
      return { action: 'ack', reason: 'budget_exhausted' };
    }
    effectiveAttemptCount = committedRow.attempt_count;
    reservedThisInvocationUtcDay = currentUtcDay;
  } else {
    const confirmed = await env.DB.prepare(
      `UPDATE email_messages
       SET provider_attempted = 1,
           attempt_count = attempt_count + 1,
           signing_key_fp = COALESCE(signing_key_fp, ?4),
           unsubscribe_issued_at_ms = COALESCE(unsubscribe_issued_at_ms, ?6),
           updated_at = ?1
       WHERE id = ?2
         AND lease_id = ?3
         AND dispatch_status = 'sending'
         AND notification_date = ?7
         AND attempt_count < ?5
         AND EXISTS (
           SELECT 1
           FROM subscribers s
           JOIN alert_rules r ON r.subscriber_id = s.id AND r.id = email_messages.rule_id
           WHERE s.id = email_messages.subscriber_id
             AND s.status = 'active'
             AND s.suppressed_reason IS NULL
             AND ${NO_PENDING_HARD_SUPPRESS_SQL}
             AND s.subscription_version = email_messages.subscription_version
             AND r.enabled = 1
             AND r.rule_version = email_messages.rule_version
             AND (r.last_notified_date IS NULL OR r.last_notified_date < email_messages.notification_date)
         )
       RETURNING id, attempt_count`,
    )
      .bind(currentGateIso, row.id, leaseId, signingKey.fingerprint, MAX_ATTEMPTS, frozenIssuedAtMs, currentGateToday)
      .first<{ id: string; attempt_count: number }>();

    if (!confirmed) {
      if (!wasAlreadyAttempted) {
        await cancelUnattemptedAndReevaluateAtomically(env, {
          messageId: row.id,
          ruleId: row.rule_id,
          today: currentGateToday,
          now: currentGateNow,
          leaseId,
        });
        return { action: 'ack', reason: 'eligibility_changed' };
      }
      await env.DB.prepare(
        `UPDATE email_messages
         SET dispatch_status = 'cancelled', lease_id = NULL, lease_until = NULL,
             last_error = 'eligibility_changed_after_attempt', updated_at = ?1
         WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
      )
        .bind(currentGateIso, row.id, leaseId)
        .run();
      return { action: 'ack', reason: 'eligibility_changed_after_attempt' };
    }
    effectiveAttemptCount = confirmed.attempt_count;
  }

  // Post-gate wall-clock verification & signing loop with ZERO awaits between the final synchronous clock check and sendResendEmail()
  // (P1-R3-01, P1-R4-03, P2-R4-05, P2-R4-06, R5 signing-midnight guard).
  const frozenBaseUrl = payload.publicBaseUrl ?? getPublicBaseUrl(env);
  const frozenMailFrom = payload.mailFrom ?? env.MAIL_FROM;
  const manageEntryUrl = `${frozenBaseUrl.replace(/\/+$/, '')}/?action=manage`;
  let unsub!: Awaited<ReturnType<typeof buildUnsubscribeLinks>>;
  let mail!: ReturnType<typeof renderAlertMail>;
  let readyToSend = false;

  for (let prepPass = 0; prepPass < 2; prepPass++) {
    const preFetchNow = clock();
    const preFetchIso = preFetchNow.toISOString();
    const preFetchToday = shanghaiDate(preFetchNow);
    const preFetchUtcDay = utcDay(preFetchNow);

    if (row.notification_date !== preFetchToday) {
      await expireHoldingLeaseAtomically(env.DB, {
        messageId: row.id,
        leaseId,
        nowIso: preFetchIso,
        revertAttempt: !wasAlreadyAttempted,
        undoAttemptCountOnly: wasAlreadyAttempted,
      });
      return { action: 'ack', reason: 'date_expired' };
    }

    if (preFetchUtcDay !== currentUtcDay) {
      const newIssuedAtMs = !wasAlreadyAttempted ? preFetchNow.getTime() : frozenIssuedAtMs;
      const rolloverBatch: D1PreparedStatement[] = [
        env.DB
          .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'alert', 0, ?2) ON CONFLICT (utc_day, bucket) DO NOTHING")
          .bind(preFetchUtcDay, preFetchIso),
        env.DB
          .prepare(
            `UPDATE email_messages
             SET budget_utc_day = ?1,
                 budget_bucket = 'alert',
                 budget_reserved = 1,
                 budget_refunded = 0,
                 unsubscribe_issued_at_ms = CASE WHEN ?7 = 0 THEN ?8 ELSE unsubscribe_issued_at_ms END,
                 updated_at = ?2
             WHERE id = ?3
               AND lease_id = ?4
               AND dispatch_status = 'sending'
               AND notification_date = ?5
               AND EXISTS (SELECT 1 FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert' AND used < ?6)
               AND EXISTS (
                 SELECT 1
                 FROM subscribers s
                 JOIN alert_rules r ON r.subscriber_id = s.id AND r.id = email_messages.rule_id
                 WHERE s.id = email_messages.subscriber_id
                   AND s.status = 'active'
                   AND s.suppressed_reason IS NULL
                   AND ${NO_PENDING_HARD_SUPPRESS_SQL}
                   AND s.subscription_version = email_messages.subscription_version
                   AND r.enabled = 1
                   AND r.rule_version = email_messages.rule_version
                   AND (r.last_notified_date IS NULL OR r.last_notified_date < email_messages.notification_date)
               )
             RETURNING id`,
          )
          .bind(preFetchUtcDay, preFetchIso, row.id, leaseId, preFetchToday, alertLimit, wasAlreadyAttempted ? 1 : 0, newIssuedAtMs),
        env.DB
          .prepare(
            `UPDATE email_daily_budget
             SET used = used + 1, updated_at = ?1
             WHERE utc_day = ?2 AND bucket = 'alert'
               AND EXISTS (SELECT 1 FROM email_messages WHERE id = ?3 AND lease_id = ?4 AND budget_utc_day = ?2 AND updated_at = ?1)`,
          )
          .bind(preFetchIso, preFetchUtcDay, row.id, leaseId),
      ];
      if (!wasAlreadyAttempted && reservedThisInvocationUtcDay === currentUtcDay) {
        rolloverBatch.push(
          env.DB
            .prepare(
              `UPDATE email_daily_budget
               SET used = MAX(used - 1, 0), updated_at = ?1
               WHERE utc_day = ?2 AND bucket = 'alert'
                 AND EXISTS (SELECT 1 FROM email_messages WHERE id = ?3 AND lease_id = ?4 AND budget_utc_day = ?5 AND updated_at = ?1)`,
            )
            .bind(preFetchIso, currentUtcDay, row.id, leaseId, preFetchUtcDay),
        );
      }

      const rolloverResults = await env.DB.batch<{ id: string }>(rolloverBatch);
      if (!rolloverResults[1]?.results[0]) {
        // P1-R4-03 (Replay B) & P2-R4-05: Distinguish lease superseded vs eligibility changed vs Day 2 budget exhaustion,
        // ALWAYS undoing this unexecuted attempt's attempt_count increment!
        const [msgState, eligibleCheck] = await env.DB.batch<{ dispatch_status?: string; lease_id?: string | null; ok?: number }>([
          env.DB.prepare('SELECT dispatch_status, lease_id FROM email_messages WHERE id = ?1').bind(row.id),
          env.DB
            .prepare(
              `SELECT 1 AS ok
               FROM email_messages m
               JOIN subscribers s ON s.id = m.subscriber_id
               JOIN alert_rules r ON r.subscriber_id = s.id AND r.id = m.rule_id
               WHERE m.id = ?1
                 AND s.status = 'active'
                 AND s.suppressed_reason IS NULL
                 AND ${NO_PENDING_HARD_SUPPRESS_SQL}
                 AND s.subscription_version = m.subscription_version
                 AND r.enabled = 1
                 AND r.rule_version = m.rule_version
                 AND (r.last_notified_date IS NULL OR r.last_notified_date < m.notification_date)`,
            )
            .bind(row.id),
        ]);
        const currentMsg = msgState?.results[0];
        if (!currentMsg || currentMsg.dispatch_status !== 'sending' || currentMsg.lease_id !== leaseId) {
          return { action: 'ack', reason: 'lease_superseded' };
        }

        if (!eligibleCheck?.results[0]) {
          if (!wasAlreadyAttempted) {
            await cancelUnattemptedAndReevaluateAtomically(env, {
              messageId: row.id,
              ruleId: row.rule_id,
              today: preFetchToday,
              now: preFetchNow,
              leaseId,
              revertAttempt: true,
            });
            return { action: 'ack', reason: 'eligibility_changed' };
          }
          await env.DB.prepare(
            `UPDATE email_messages
             SET dispatch_status = 'cancelled',
                 attempt_count = MAX(attempt_count - 1, 0),
                 lease_id = NULL,
                 lease_until = NULL,
                 last_error = 'eligibility_changed_after_attempt',
                 updated_at = ?1
             WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
          )
            .bind(preFetchIso, row.id, leaseId)
            .run();
          return { action: 'ack', reason: 'eligibility_changed_after_attempt' };
        }

        if (!wasAlreadyAttempted) {
          await env.DB.batch([
            env.DB
              .prepare(
                `UPDATE email_daily_budget
                 SET used = MAX(used - 1, 0), updated_at = ?1
                 WHERE (utc_day, bucket) IN (
                   SELECT budget_utc_day, budget_bucket
                   FROM email_messages
                   WHERE id = ?2 AND lease_id = ?3 AND budget_reserved = 1 AND budget_refunded = 0
                 )`,
              )
              .bind(preFetchIso, row.id, leaseId),
            env.DB
              .prepare(
                `UPDATE email_messages
                 SET dispatch_status = 'budget_exhausted',
                     provider_attempted = 0,
                     attempt_count = MAX(attempt_count - 1, 0),
                     signing_key_fp = NULL,
                     unsubscribe_issued_at_ms = NULL,
                     budget_reserved = 0,
                     budget_utc_day = NULL,
                     budget_bucket = NULL,
                     budget_refunded = 0,
                     exhausted_utc_day = ?1,
                     lease_id = NULL,
                     lease_until = NULL,
                     last_error = 'daily_alert_budget_exhausted',
                     updated_at = ?2
                 WHERE id = ?3 AND lease_id = ?4 AND dispatch_status = 'sending'`,
              )
              .bind(preFetchUtcDay, preFetchIso, row.id, leaseId),
          ]);
        } else {
          // P2-R4-05: Undo ONLY this unexecuted attempt's attempt_count increment while preserving provider_attempted = 1 & frozen body inputs!
          await env.DB.prepare(
            `UPDATE email_messages
             SET dispatch_status = 'budget_exhausted',
                 attempt_count = MAX(attempt_count - 1, 0),
                 exhausted_utc_day = ?1,
                 lease_id = NULL,
                 lease_until = NULL,
                 last_error = 'daily_alert_budget_exhausted',
                 updated_at = ?2
             WHERE id = ?3 AND lease_id = ?4 AND dispatch_status = 'sending'`,
          )
            .bind(preFetchUtcDay, preFetchIso, row.id, leaseId)
            .run();
        }
        return { action: 'ack', reason: 'budget_exhausted' };
      }
      currentUtcDay = preFetchUtcDay;
      currentGateNow = preFetchNow;
      currentGateIso = preFetchIso;
      currentGateToday = preFetchToday;
      frozenIssuedAtMs = newIssuedAtMs;
      reservedThisInvocationUtcDay = preFetchUtcDay;
    } else if (!wasAlreadyAttempted && preFetchNow.getTime() - frozenIssuedAtMs > UNSUBSCRIBE_REFREEZE_THRESHOLD_MS) {
      // P2-R4-06: If same-day gate await exceeded the bounded prep tolerance, re-freeze right before signing so TTL >= full 90 days!
      frozenIssuedAtMs = preFetchNow.getTime();
      await env.DB.prepare(
        `UPDATE email_messages SET unsubscribe_issued_at_ms = ?1, updated_at = ?2
         WHERE id = ?3 AND lease_id = ?4 AND dispatch_status = 'sending'`,
      )
        .bind(frozenIssuedAtMs, preFetchIso, row.id, leaseId)
        .run();
    }

    // Render email AFTER budget gate & rollover using the finalized frozenIssuedAtMs (P2-R4-06).
    unsub = await buildUnsubscribeLinks(
      env,
      row.subscriber_id,
      row.subscription_version,
      frozenIssuedAtMs,
      frozenBaseUrl,
      signingKey.secret,
    );
    mail = renderAlertMail(payload.templateVersion, {
      price: payload.price,
      priceDate: payload.priceDate,
      lowerPrice: payload.lowerPrice,
      upperPrice: payload.upperPrice,
      manageEntryUrl,
      unsubscribeUrl: unsub.pageUrl,
    });

    // Final SYNCHRONOUS wall-clock verification immediately after async signing (ZERO awaits before sendResendEmail).
    const launchNow = clock();
    const launchToday = shanghaiDate(launchNow);
    const launchUtcDay = utcDay(launchNow);
    if (row.notification_date !== launchToday) {
      await expireHoldingLeaseAtomically(env.DB, {
        messageId: row.id,
        leaseId,
        nowIso: launchNow.toISOString(),
        revertAttempt: !wasAlreadyAttempted,
        undoAttemptCountOnly: wasAlreadyAttempted,
      });
      return { action: 'ack', reason: 'date_expired' };
    }
    if (
      launchUtcDay === currentUtcDay &&
      (wasAlreadyAttempted || launchNow.getTime() - frozenIssuedAtMs <= UNSUBSCRIBE_REFREEZE_THRESHOLD_MS)
    ) {
      readyToSend = true;
      break;
    }
  }

  if (!readyToSend) {
    const abortIso = clock().toISOString();
    if (!wasAlreadyAttempted) {
      await env.DB.batch([
        env.DB
          .prepare(
            `UPDATE email_daily_budget
             SET used = MAX(used - 1, 0), updated_at = ?1
             WHERE (utc_day, bucket) IN (
               SELECT budget_utc_day, budget_bucket
               FROM email_messages
               WHERE id = ?2 AND lease_id = ?3 AND budget_reserved = 1 AND budget_refunded = 0
             )`,
          )
          .bind(abortIso, row.id, leaseId),
        env.DB
          .prepare(
            `UPDATE email_messages
             SET dispatch_status = 'pending',
                 provider_attempted = 0,
                 attempt_count = MAX(attempt_count - 1, 0),
                 signing_key_fp = NULL,
                 unsubscribe_issued_at_ms = NULL,
                 budget_reserved = 0,
                 budget_utc_day = NULL,
                 budget_bucket = NULL,
                 budget_refunded = 0,
                 lease_id = NULL,
                 lease_until = NULL,
                 next_attempt_at = ?1,
                 updated_at = ?1
             WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
          )
          .bind(abortIso, row.id, leaseId),
      ]);
    } else {
      await env.DB.prepare(
        `UPDATE email_messages
         SET dispatch_status = 'pending',
             attempt_count = MAX(attempt_count - 1, 0),
             lease_id = NULL,
             lease_until = NULL,
             next_attempt_at = ?1,
             updated_at = ?1
         WHERE id = ?2 AND lease_id = ?3 AND dispatch_status = 'sending'`,
      )
        .bind(abortIso, row.id, leaseId)
        .run();
    }
    return { action: 'retry', delaySeconds: 5, reason: 'clock_boundary_retry' };
  }

  const sendResult = await sendResendEmail(env, {
    kind: 'alert',
    tagId: row.tag_id,
    idempotencyKey: row.id,
    from: frozenMailFrom,
    to: row.email,
    ...mail,
    headers: buildOneClickHeaders(unsub.oneClickUrl),
  });

  const doneNow = clock();
  const doneIso = doneNow.toISOString();
  const doneToday = shanghaiDate(doneNow);

  if (sendResult.outcome === 'accepted') {
    const [acceptedRow] = await env.DB.batch<{ id: string }>([
      env.DB
        .prepare(
          `UPDATE email_messages
           SET dispatch_status = 'accepted',
               resend_email_id = COALESCE(resend_email_id, ?1),
               delivery_status = COALESCE(delivery_status, 'sent'),
               lease_id = NULL,
               lease_until = NULL,
               last_error = NULL,
               updated_at = ?2
           WHERE id = ?3 AND lease_id = ?4
           RETURNING id`,
        )
        .bind(sendResult.resendId, doneIso, row.id, leaseId),
      env.DB
        .prepare(
          `UPDATE alert_rules
           SET last_notified_date = ?1, updated_at = ?2
           WHERE id = ?3 AND (last_notified_date IS NULL OR last_notified_date < ?1)`,
        )
        .bind(row.notification_date, doneIso, row.rule_id),
    ]);
    if (!acceptedRow?.results[0]) {
      await env.DB.prepare(
        `UPDATE email_messages
         SET dispatch_status = 'accepted',
             resend_email_id = COALESCE(resend_email_id, ?1),
             delivery_status = COALESCE(delivery_status, 'sent'),
             lease_id = NULL,
             lease_until = NULL,
             updated_at = ?2
         WHERE id = ?3`,
      )
        .bind(sendResult.resendId, doneIso, row.id)
        .run();
    }
    await reconcilePendingWebhookEvents(env.DB, sendResult.resendId, row.tag_id, {
      limit: 3,
      matchedMessage: {
        id: row.id,
        kind: 'alert',
        subscriber_id: row.subscriber_id,
        rule_id: row.rule_id,
        subscription_version: row.subscription_version,
        notification_date: row.notification_date,
      },
      applyContext: {
        today: doneToday,
        mailFrom: env.MAIL_FROM?.trim() ?? null,
        publicBaseUrl: getPublicBaseUrl(env) || null,
        allowOutboxCompensate: isOutboundMailReady(env),
      },
    });
    if (sendResult.dailyQuotaUsed !== null) {
      console.log('Resend alert accepted', {
        dailyQuotaUsed: sendResult.dailyQuotaUsed,
        monthlyQuotaUsed: sendResult.monthlyQuotaUsed,
      });
    }
    return { action: 'ack', reason: 'accepted' };
  }

  if (sendResult.outcome === 'quota_exceeded') {
    const errMsg = `${sendResult.code}: ${sendResult.message}`.slice(0, 240);
    if (!wasAlreadyAttempted) {
      const quotaStmts: D1PreparedStatement[] = [
        env.DB
          .prepare(
            `UPDATE email_daily_budget
             SET used = MAX(used - 1, 0), updated_at = ?1
             WHERE (utc_day, bucket) IN (
               SELECT budget_utc_day, budget_bucket
               FROM email_messages
               WHERE id = ?2 AND lease_id = ?3 AND budget_reserved = 1 AND budget_refunded = 0
             )`,
          )
          .bind(doneIso, row.id, leaseId),
        env.DB
          .prepare(
            `UPDATE email_messages
             SET dispatch_status = CASE
                   WHEN EXISTS (
                     SELECT 1 FROM alert_rules r
                     WHERE r.id = email_messages.rule_id AND r.rule_version > email_messages.rule_version
                   ) THEN 'cancelled'
                   ELSE 'budget_exhausted'
                 END,
                 provider_attempted = 0,
                 attempt_count = MAX(attempt_count - 1, 0),
                 signing_key_fp = NULL,
                 unsubscribe_issued_at_ms = NULL,
                 budget_reserved = 0,
                 budget_utc_day = NULL,
                 budget_bucket = NULL,
                 budget_refunded = 0,
                 exhausted_utc_day = ?1,
                 lease_id = NULL,
                 lease_until = NULL,
                 last_error = ?2,
                 updated_at = ?3
             WHERE id = ?4 AND lease_id = ?5`,
          )
          .bind(currentUtcDay, errMsg, doneIso, row.id, leaseId),
      ];
      if (row.rule_id && row.rule_version !== null && row.notification_date === doneToday && isOutboundMailReady(env)) {
        quotaStmts.push(
          buildRuleTodayOutboxStatement(env.DB, {
            ruleId: row.rule_id,
            minRuleVersionExclusive: row.rule_version,
            today: doneToday,
            nowIso: doneIso,
            mailFrom: env.MAIL_FROM?.trim(),
            publicBaseUrl: getPublicBaseUrl(env),
            initialStatus: 'budget_exhausted',
            exhaustedUtcDay: currentUtcDay,
          }),
        );
      }
      await env.DB.batch(quotaStmts);
    } else {
      await env.DB.prepare(
        `UPDATE email_messages
         SET dispatch_status = 'budget_exhausted',
             exhausted_utc_day = ?1,
             lease_id = NULL,
             lease_until = NULL,
             last_error = ?2,
             updated_at = ?3
         WHERE id = ?4 AND lease_id = ?5`,
      )
        .bind(currentUtcDay, errMsg, doneIso, row.id, leaseId)
        .run();
    }
    return { action: 'ack', reason: sendResult.code };
  }

  if (sendResult.outcome === 'permanent_error') {
    const canRefund = !wasAlreadyAttempted && sendResult.confirmedUnconsumed;
    const errMsg = `${sendResult.code}: ${sendResult.message}`.slice(0, 240);
    if (canRefund) {
      const failStmts: D1PreparedStatement[] = [
        env.DB
          .prepare(
            `UPDATE email_daily_budget
             SET used = MAX(used - 1, 0), updated_at = ?1
             WHERE (utc_day, bucket) IN (
               SELECT budget_utc_day, budget_bucket
               FROM email_messages
               WHERE id = ?2 AND lease_id = ?3 AND budget_reserved = 1 AND budget_refunded = 0
             )`,
          )
          .bind(doneIso, row.id, leaseId),
        env.DB
          .prepare(
            `UPDATE email_messages
             SET dispatch_status = 'failed',
                 provider_attempted = 0,
                 signing_key_fp = NULL,
                 unsubscribe_issued_at_ms = NULL,
                 budget_refunded = 1,
                 lease_id = NULL,
                 lease_until = NULL,
                 last_error = ?1,
                 updated_at = ?2
             WHERE id = ?3 AND lease_id = ?4`,
          )
          .bind(errMsg, doneIso, row.id, leaseId),
      ];
      const canCompensate = Boolean(row.rule_id && row.rule_version !== null && row.notification_date === doneToday && isOutboundMailReady(env));
      if (canCompensate && row.rule_id && row.rule_version !== null) {
        failStmts.push(
          buildRuleTodayOutboxStatement(env.DB, {
            ruleId: row.rule_id,
            minRuleVersionExclusive: row.rule_version,
            today: doneToday,
            nowIso: doneIso,
            mailFrom: env.MAIL_FROM?.trim(),
            publicBaseUrl: getPublicBaseUrl(env),
          }),
        );
      }
      const failResults = await env.DB.batch<{ id: string }>(failStmts);
      if (canCompensate && failResults[2]?.results[0] && env.ALERT_QUEUE) {
        await enqueuePendingAlerts(env, doneNow, 20);
      }
    } else {
      await env.DB.prepare(
        `UPDATE email_messages
         SET dispatch_status = 'failed',
             lease_id = NULL,
             lease_until = NULL,
             last_error = ?1,
             updated_at = ?2
         WHERE id = ?3 AND lease_id = ?4`,
      )
        .bind(errMsg, doneIso, row.id, leaseId)
        .run();
    }
    return { action: 'ack', reason: sendResult.code };
  }

  const markUnattempted = !wasAlreadyAttempted && !sendResult.ambiguousDelivery;
  if (effectiveAttemptCount >= MAX_ATTEMPTS) {
    const errMsg = `max_attempts: ${sendResult.code}`.slice(0, 240);
    if (markUnattempted) {
      const deadStmts: D1PreparedStatement[] = [
        env.DB
          .prepare(
            `UPDATE email_daily_budget
             SET used = MAX(used - 1, 0), updated_at = ?1
             WHERE (utc_day, bucket) IN (
               SELECT budget_utc_day, budget_bucket
               FROM email_messages
               WHERE id = ?2 AND lease_id = ?3 AND budget_reserved = 1 AND budget_refunded = 0
             )`,
          )
          .bind(doneIso, row.id, leaseId),
        env.DB
          .prepare(
            `UPDATE email_messages
             SET dispatch_status = 'dead_letter',
                 provider_attempted = 0,
                 signing_key_fp = NULL,
                 unsubscribe_issued_at_ms = NULL,
                 budget_refunded = 1,
                 lease_id = NULL,
                 lease_until = NULL,
                 last_error = ?1,
                 updated_at = ?2
             WHERE id = ?3 AND lease_id = ?4`,
          )
          .bind(errMsg, doneIso, row.id, leaseId),
      ];
      const canCompensate = Boolean(row.rule_id && row.rule_version !== null && row.notification_date === doneToday && isOutboundMailReady(env));
      if (canCompensate && row.rule_id && row.rule_version !== null) {
        deadStmts.push(
          buildRuleTodayOutboxStatement(env.DB, {
            ruleId: row.rule_id,
            minRuleVersionExclusive: row.rule_version,
            today: doneToday,
            nowIso: doneIso,
            mailFrom: env.MAIL_FROM?.trim(),
            publicBaseUrl: getPublicBaseUrl(env),
          }),
        );
      }
      const deadResults = await env.DB.batch<{ id: string }>(deadStmts);
      if (canCompensate && deadResults[2]?.results[0] && env.ALERT_QUEUE) {
        await enqueuePendingAlerts(env, doneNow, 20);
      }
    } else {
      await env.DB.prepare(
        `UPDATE email_messages
         SET dispatch_status = 'dead_letter',
             lease_id = NULL,
             lease_until = NULL,
             last_error = ?1,
             updated_at = ?2
         WHERE id = ?3 AND lease_id = ?4`,
      )
        .bind(errMsg, doneIso, row.id, leaseId)
        .run();
    }
    return { action: 'ack', reason: 'max_attempts_dead_letter' };
  }

  const delaySeconds = Math.min(Math.max(sendResult.delaySeconds * effectiveAttemptCount, 10), 600);
  const nextAttemptAt = new Date(doneNow.getTime() + delaySeconds * 1000).toISOString();
  if (markUnattempted) {
    // P1-R4-03 (Replay A) & P2-R3-03: Confirmed unconsumed 429: atomically release budget & frozen inputs;
    // if rule_version already advanced mid-flight, cancel v1 and immediately create v2 (inheriting Retry-After backoff)
    // using today's CURRENT crossing quote before any later ingest can overwrite it!
    const retry429Stmts: D1PreparedStatement[] = [
      env.DB
        .prepare(
          `UPDATE email_daily_budget
           SET used = MAX(used - 1, 0), updated_at = ?1
           WHERE (utc_day, bucket) IN (
             SELECT budget_utc_day, budget_bucket
             FROM email_messages
             WHERE id = ?2 AND lease_id = ?3 AND budget_reserved = 1 AND budget_refunded = 0
           )`,
        )
        .bind(doneIso, row.id, leaseId),
      env.DB
        .prepare(
          `UPDATE email_messages
           SET dispatch_status = CASE
                 WHEN EXISTS (
                   SELECT 1 FROM alert_rules r
                   WHERE r.id = email_messages.rule_id AND r.rule_version > email_messages.rule_version
                 ) THEN 'cancelled'
                 ELSE 'pending'
               END,
               provider_attempted = 0,
               signing_key_fp = NULL,
               unsubscribe_issued_at_ms = NULL,
               budget_utc_day = NULL,
               budget_bucket = NULL,
               budget_reserved = 0,
               budget_refunded = 0,
               lease_id = NULL,
               lease_until = NULL,
               next_attempt_at = ?1,
               last_error = ?2,
               updated_at = ?3
           WHERE id = ?4 AND lease_id = ?5
           RETURNING dispatch_status`,
        )
        .bind(nextAttemptAt, `${sendResult.code}: ${sendResult.message}`.slice(0, 240), doneIso, row.id, leaseId),
    ];

    const canCompensate = Boolean(row.rule_id && row.rule_version !== null && row.notification_date === doneToday && isOutboundMailReady(env));
    if (canCompensate && row.rule_id && row.rule_version !== null) {
      retry429Stmts.push(
        buildRuleTodayOutboxStatement(env.DB, {
          ruleId: row.rule_id,
          minRuleVersionExclusive: row.rule_version,
          today: doneToday,
          nowIso: doneIso,
          mailFrom: env.MAIL_FROM?.trim(),
          publicBaseUrl: getPublicBaseUrl(env),
          initialNextAttemptAt: nextAttemptAt,
        }),
      );
    }

    const retry429Results = await env.DB.batch<{ dispatch_status?: string; id?: string }>(retry429Stmts);
    if (retry429Results[1]?.results[0]?.dispatch_status === 'cancelled') {
      const createdV2Id = canCompensate ? retry429Results[2]?.results[0]?.id : undefined;
      if (createdV2Id && env.ALERT_QUEUE) {
        try {
          await env.ALERT_QUEUE.send({ messageId: createdV2Id }, { delaySeconds });
        } catch {
          // Pending v2 row is already durably persisted in D1; Cron recovery will enqueue it.
        }
      }
      return { action: 'ack', reason: 'rule_updated_after_429' };
    }
  } else {
    await env.DB.prepare(
      `UPDATE email_messages
       SET dispatch_status = 'pending',
           lease_id = NULL,
           lease_until = NULL,
           next_attempt_at = ?1,
           last_error = ?2,
           updated_at = ?3
       WHERE id = ?4 AND lease_id = ?5`,
    )
      .bind(nextAttemptAt, `${sendResult.code}: ${sendResult.message}`.slice(0, 240), doneIso, row.id, leaseId)
      .run();
  }

  return { action: 'retry', delaySeconds, reason: sendResult.code };
}

export async function handleAlertQueueBatch(
  batch: MessageBatch<AlertQueueMessage>,
  env: Env,
  options: { pacingMs?: number; now?: Date | Clock } = {},
): Promise<void> {
  const isDlq = batch.queue.endsWith('-dlq');
  const clock = resolveClock(options.now);

  if (isDlq) {
    const nowIso = clock().toISOString();
    for (const message of batch.messages) {
      const id = message.body?.messageId;
      if (typeof id === 'string' && id.length > 0) {
        await env.DB.batch([
          env.DB
            .prepare(
              `UPDATE email_messages
               SET dispatch_status = 'dead_letter',
                   lease_id = NULL,
                   lease_until = NULL,
                   last_error = COALESCE(last_error, 'queue_dead_letter'),
                   updated_at = ?1
               WHERE id = ?2
                 AND dispatch_status IN ('pending', 'sending')
                 AND (dispatch_status <> 'sending' OR lease_until IS NULL OR lease_until <= ?1)
                 AND attempt_count >= ?3`,
            )
            .bind(nowIso, id, MAX_ATTEMPTS),
          env.DB
            .prepare(
              `UPDATE email_messages
               SET dispatch_status = 'pending',
                   lease_id = NULL,
                   lease_until = NULL,
                   next_attempt_at = COALESCE(next_attempt_at, ?1),
                   updated_at = ?1
               WHERE id = ?2
                 AND dispatch_status = 'sending'
                 AND (lease_until IS NULL OR lease_until <= ?1)
                 AND attempt_count < ?3`,
            )
            .bind(nowIso, id, MAX_ATTEMPTS),
        ]);
        console.error('Alert reached DLQ', { messageId: id, attempts: message.attempts });
      }
      message.ack();
    }
    return;
  }

  const pacingMs = options.pacingMs ?? 550;
  let sentOrAttempted = 0;

  for (const message of batch.messages) {
    const id = message.body?.messageId;
    if (typeof id !== 'string' || id.length === 0) {
      message.ack();
      continue;
    }
    if (sentOrAttempted > 0 && pacingMs > 0) {
      await new Promise(resolve => setTimeout(resolve, pacingMs));
    }
    const decision = await processAlertMessage(env, id, clock);
    sentOrAttempted++;
    if (decision.action === 'ack') {
      message.ack();
    } else {
      message.retry({ delaySeconds: decision.delaySeconds });
    }
  }
}

export interface RecoverySummary {
  today: string;
  expired: number;
  reclaimedLeases: number;
  refreshedBudgetExhausted: number;
  enqueued: number;
  reconciledWebhooks: number;
  prunedWebhooks: number;
}

export async function runScheduledRecovery(env: Env, nowOrClock?: Date | Clock): Promise<RecoverySummary> {
  const clock = resolveClock(nowOrClock);
  const now = clock();
  const today = shanghaiDate(now);
  const currentUtc = utcDay(now);
  const nowIso = now.toISOString();
  const appliedWebhookCutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const orphanWebhookCutoff = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const authStaleCutoff = new Date(now.getTime() - 10 * 60 * 1000).toISOString();

  const [expiredRes, , , reclaimedRes, , , budgetRefreshRes, , prunedAppliedRes, prunedOrphanRes] = await env.DB.batch([
    // P2-R4-04: Never strip an active lease during Shanghai midnight expiration; let the lease holder revert cleanly!
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'expired', lease_id = NULL, lease_until = NULL, updated_at = ?1
         WHERE kind = 'alert'
           AND dispatch_status IN ('pending', 'sending', 'budget_exhausted')
           AND notification_date < ?2
           AND (dispatch_status <> 'sending' OR lease_until IS NULL OR lease_until <= ?1)`,
      )
      .bind(nowIso, today),
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'dead_letter', lease_id = NULL, lease_until = NULL, last_error = COALESCE(last_error, 'lease_max_attempts'), updated_at = ?1
         WHERE kind = 'alert'
           AND dispatch_status = 'sending'
           AND lease_until IS NOT NULL
           AND lease_until <= ?1
           AND attempt_count >= ?2`,
      )
      .bind(nowIso, MAX_ATTEMPTS),
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'dead_letter', lease_id = NULL, lease_until = NULL, last_error = COALESCE(last_error, 'exhausted_max_attempts'), updated_at = ?1
         WHERE kind = 'alert'
           AND dispatch_status = 'budget_exhausted'
           AND attempt_count >= ?2`,
      )
      .bind(nowIso, MAX_ATTEMPTS),
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'pending', lease_id = NULL, lease_until = NULL, next_attempt_at = ?1, updated_at = ?1
         WHERE kind = 'alert'
           AND dispatch_status = 'sending'
           AND notification_date = ?2
           AND lease_until IS NOT NULL
           AND lease_until <= ?1
           AND attempt_count < ?3`,
      )
      .bind(nowIso, today, MAX_ATTEMPTS),
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'cancelled', last_error = 'stale_before_budget_refresh', updated_at = ?1
         WHERE kind = 'alert'
           AND dispatch_status = 'budget_exhausted'
           AND provider_attempted = 0
           AND notification_date = ?2
           AND NOT EXISTS (
             SELECT 1
             FROM subscribers s
             JOIN alert_rules r ON r.subscriber_id = s.id AND r.id = email_messages.rule_id
             WHERE s.id = email_messages.subscriber_id
               AND s.status = 'active'
               AND s.suppressed_reason IS NULL
               AND ${NO_PENDING_HARD_SUPPRESS_SQL}
               AND s.subscription_version = email_messages.subscription_version
               AND r.enabled = 1
               AND r.rule_version = email_messages.rule_version
               AND (r.last_notified_date IS NULL OR r.last_notified_date < email_messages.notification_date)
           )`,
      )
      .bind(nowIso, today),
    env.DB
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
             'mailFrom', ?3,
             'publicBaseUrl', ?4
           ),
           'pending',
           0,
           ?2,
           ?2
         FROM alert_rules r
         JOIN subscribers s ON s.id = r.subscriber_id
         JOIN daily_prices dp ON dp.date = ?1 AND dp.item_key = 'sge_au9999'
         WHERE r.item_key = 'sge_au9999'
           AND r.enabled = 1
           AND s.status = 'active'
           AND s.suppressed_reason IS NULL
           AND ${NO_PENDING_HARD_SUPPRESS_SQL}
           AND (r.last_notified_date IS NULL OR r.last_notified_date < ?1)
           AND (
             (r.lower_price IS NOT NULL AND CAST(ROUND(dp.price * 100) AS INTEGER) < CAST(ROUND(r.lower_price * 100) AS INTEGER))
             OR (r.upper_price IS NOT NULL AND CAST(ROUND(dp.price * 100) AS INTEGER) > CAST(ROUND(r.upper_price * 100) AS INTEGER))
           )
           AND EXISTS (
             SELECT 1 FROM email_messages old_m
             WHERE old_m.rule_id = r.id
               AND old_m.notification_date = ?1
               AND old_m.dispatch_status = 'cancelled'
               AND old_m.last_error = 'stale_before_budget_refresh'
               AND old_m.updated_at = ?2
           )`,
      )
      .bind(today, nowIso, env.MAIL_FROM?.trim() ?? null, getPublicBaseUrl(env) || null),
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'pending',
             exhausted_utc_day = NULL,
             next_attempt_at = ?1,
             last_error = NULL,
             updated_at = ?1
         WHERE kind = 'alert'
           AND dispatch_status = 'budget_exhausted'
           AND notification_date = ?2
           AND attempt_count < ?4
           AND exhausted_utc_day IS NOT NULL
           AND exhausted_utc_day < ?3
           AND EXISTS (
             SELECT 1
             FROM subscribers s
             JOIN alert_rules r ON r.subscriber_id = s.id AND r.id = email_messages.rule_id
             WHERE s.id = email_messages.subscriber_id
               AND s.status = 'active'
               AND s.suppressed_reason IS NULL
               AND ${NO_PENDING_HARD_SUPPRESS_SQL}
               AND s.subscription_version = email_messages.subscription_version
               AND r.enabled = 1
               AND r.rule_version = email_messages.rule_version
               AND (r.last_notified_date IS NULL OR r.last_notified_date < email_messages.notification_date)
           )
           AND NOT EXISTS (
             SELECT 1 FROM email_messages other
             WHERE other.id <> email_messages.id
               AND other.kind = 'alert'
               AND other.rule_id = email_messages.rule_id
               AND other.notification_date = email_messages.notification_date
               AND (
                 other.dispatch_status IN ('pending', 'sending', 'accepted')
                 OR other.provider_attempted = 1
               )
           )`,
      )
      .bind(nowIso, today, currentUtc, MAX_ATTEMPTS),
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'failed', last_error = COALESCE(last_error, 'worker_interrupted'), updated_at = ?1
         WHERE kind IN ('confirm', 'manage')
           AND dispatch_status = 'sending'
           AND updated_at <= ?2`,
      )
      .bind(nowIso, authStaleCutoff),
    // P2-R4-01: Preserve applied transient bounce rows that still participate in an active subscriber's unbroken streak!
    env.DB
      .prepare(
        `DELETE FROM webhook_events
         WHERE applied = 1
           AND received_at < ?1
           AND NOT (
             event_type = 'email.bounced'
             AND bounce_type = 'transient'
             AND EXISTS (
               SELECT 1
               FROM email_messages m
               JOIN subscribers s ON s.id = m.subscriber_id
               WHERE (
                 (webhook_events.resend_email_id IS NOT NULL AND m.resend_email_id = webhook_events.resend_email_id)
                 OR (webhook_events.tag_id IS NOT NULL AND m.tag_id = webhook_events.tag_id)
               )
                 AND s.status = 'active'
                 AND s.subscription_version = m.subscription_version
                 AND (
                   s.last_delivered_event_at IS NULL
                   OR COALESCE(webhook_events.event_created_at, webhook_events.received_at) > s.last_delivered_event_at
                 )
             )
           )`,
      )
      .bind(appliedWebhookCutoff),
    env.DB
      .prepare(
        `DELETE FROM webhook_events
         WHERE applied = 0
           AND received_at < ?1
           AND NOT EXISTS (
             SELECT 1 FROM email_messages m
             WHERE (webhook_events.resend_email_id IS NOT NULL AND m.resend_email_id = webhook_events.resend_email_id)
                OR (webhook_events.tag_id IS NOT NULL AND m.tag_id = webhook_events.tag_id)
           )`,
      )
      .bind(orphanWebhookCutoff),
  ]);

  let reconciledWebhooks = 0;
  try {
    reconciledWebhooks = await sweepPendingWebhookEvents(env.DB, clock(), 10, {
      today,
      mailFrom: env.MAIL_FROM?.trim() ?? null,
      publicBaseUrl: getPublicBaseUrl(env) || null,
      allowOutboxCompensate: isOutboundMailReady(env),
    });
  } catch (error) {
    console.error('Webhook reconciliation sweep failed (alert enqueue will still continue)', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const enqueued = await enqueuePendingAlerts(env, clock, 100);

  return {
    today,
    expired: expiredRes?.meta.changes ?? 0,
    reclaimedLeases: reclaimedRes?.meta.changes ?? 0,
    refreshedBudgetExhausted: budgetRefreshRes?.meta.changes ?? 0,
    enqueued,
    reconciledWebhooks,
    prunedWebhooks: (prunedAppliedRes?.meta.changes ?? 0) + (prunedOrphanRes?.meta.changes ?? 0),
  };
}
