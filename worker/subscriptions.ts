import type { ExecutionContext } from '@cloudflare/workers-types';
import { shanghaiDate } from '../ingest/core.ts';
import { clientIp, enforceRateLimit, verifyTurnstileToken } from './abuse.ts';
import {
  readBoundedBytes,
  validateManageLinkBody,
  validateManageUpdateBody,
  validateSubscribeBody,
  validateTokenBody,
} from './alert-validation.ts';
import { buildRuleTodayOutboxStatement, enqueuePendingAlerts } from './alerts.ts';
import type { Clock } from './alerts.ts';
import { randomToken, sha256Hex, signVersionedToken, verifyVersionedToken } from './crypto.ts';
import type { TokenPurpose, VerifiedTokenResult } from './crypto.ts';
import {
  getDailyBudgetLimits,
  getPreviousSigningSecret,
  getPublicBaseUrl,
  getSigningSecret,
  isAlertsServiceReady,
  isNonEmpty,
  isOutboundMailReady,
  isSigningReady,
  maskEmail,
  utcDay,
} from './env.ts';
import type { Env } from './env.ts';
import { sendResendEmail } from './mailer.ts';
import { confirmMail, manageMail } from './templates.ts';
import { ApiError, readJson } from './validation.ts';
import { NO_PENDING_HARD_SUPPRESS_SQL, reconcilePendingWebhookEvents } from './webhook.ts';

const CONFIRM_TTL_MS = 24 * 60 * 60 * 1000;
const MANAGE_TTL_SECONDS = 30 * 60;
const UNSUBSCRIBE_TTL_SECONDS = 90 * 24 * 60 * 60;
// Bounded 60s send-prep grace (matching 60s alert lease window) for first-attempt refreeze threshold,
// plus 24h same-Shanghai-day retry grace so byte-identical ambiguous retries still guarantee >= 90 full days from actual send (P2-R4-06, P2-R5-01).
export const UNSUBSCRIBE_PREP_GRACE_SECONDS = 60;
const UNSUBSCRIBE_RETRY_GRACE_SECONDS = 24 * 60 * 60;
const AUTH_MAIL_COOLDOWN_MS = 120 * 1000;
const AUTH_MAIL_DAILY_LIMIT = 5;
const MAX_ONE_CLICK_BYTES = 8 * 1024;
const AUTH_RETRY_DELAYS_MS = [1200, 2400];

const GENERIC_ACCEPTED_MESSAGE = '如果该邮箱可正常接收邮件，几分钟内会收到一封操作邮件，请查收收件箱或垃圾邮件夹。';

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

function assertSubscribeReady(env: Env): void {
  if (!isAlertsServiceReady(env)) {
    throw new ApiError(503, 'alerts_unavailable', '到价邮件提醒服务暂未启用或配置未完成');
  }
}

function assertSigningReady(env: Env): void {
  if (!isSigningReady(env)) {
    throw new ApiError(503, 'alerts_unavailable', '到价邮件提醒服务暂未启用');
  }
}

async function verifyTokenWithRotation(env: Env, purpose: TokenPurpose, token: string): Promise<VerifiedTokenResult> {
  const primarySecret = getSigningSecret(env);
  if (!primarySecret) return { status: 'invalid' };
  const primary = await verifyVersionedToken(primarySecret, purpose, token);
  if (primary.status !== 'invalid') return primary;
  const previousSecret = getPreviousSigningSecret(env);
  if (!previousSecret) return primary;
  return verifyVersionedToken(previousSecret, purpose, token);
}

export function buildConfirmUrl(env: Env, token: string): string {
  return `${getPublicBaseUrl(env)}/alert/confirm#token=${encodeURIComponent(token)}`;
}

export async function buildManageUrl(
  env: Env,
  subscriberId: string,
  version: number,
  issuedAtMs?: number,
): Promise<{ url: string; token: string }> {
  const secret = getSigningSecret(env);
  if (!secret) throw new ApiError(503, 'alerts_unavailable', '到价邮件提醒服务暂未启用');
  const token = await signVersionedToken(secret, 'manage', {
    subscriberId,
    version,
    ttlSeconds: MANAGE_TTL_SECONDS,
    issuedAtMs,
  });
  return { token, url: `${getPublicBaseUrl(env)}/alert/manage#token=${encodeURIComponent(token)}` };
}

export async function buildUnsubscribeLinks(
  env: Env,
  subscriberId: string,
  version: number,
  issuedAtMs?: number,
  publicBaseOverride?: string,
  signingSecretOverride?: string,
): Promise<{ token: string; pageUrl: string; oneClickUrl: string }> {
  const secret = signingSecretOverride?.trim() || getSigningSecret(env);
  if (!secret) {
    throw new ApiError(503, 'alerts_unavailable', '到价邮件提醒服务暂未启用');
  }
  const token = await signVersionedToken(secret, 'unsubscribe', {
    subscriberId,
    version,
    ttlSeconds: UNSUBSCRIBE_TTL_SECONDS + UNSUBSCRIBE_RETRY_GRACE_SECONDS + UNSUBSCRIBE_PREP_GRACE_SECONDS,
    issuedAtMs,
  });
  const base = (publicBaseOverride ?? getPublicBaseUrl(env)).replace(/\/+$/, '');
  const encoded = encodeURIComponent(token);
  return {
    token,
    pageUrl: `${base}/alert/unsubscribe#token=${encoded}`,
    oneClickUrl: `${base}/api/alerts/one-click-unsubscribe?token=${encoded}`,
  };
}

export function buildOneClickHeaders(oneClickUrl: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${oneClickUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

type AuthSendGateDecision =
  | { status: 'proceed'; budgetUtcDay: string }
  | { status: 'already_accepted' }
  | { status: 'ineligible' }
  | { status: 'budget_exhausted'; exhaustedUtcDay: string };

/**
 * P1-R3-01, P1-R3-02 & P2-R3-01: Unified atomic pre-send gate for BOTH first attempt AND retries of auth emails.
 * Combines dispatch_status='sending' check (halts if webhook already accepted), live subscriber eligibility,
 * global UTC auth budget (<=15/day), and per-email UTC auth daily limit (<=5/day) into ONE conditional transaction,
 * with a post-commit wall-clock verification immediately before fetch().
 */
async function prepareAuthSendGate(
  env: Env,
  params: {
    messageId: string;
    kind: 'confirm' | 'manage';
    subscriberId: string;
    subscriptionVersion: number;
    confirmTokenHash?: string;
    currentBudgetUtcDay: string;
    hadAmbiguousAttempt: boolean;
    clock: Clock;
  },
): Promise<AuthSendGateDecision> {
  let budgetDay = params.currentBudgetUtcDay;

  for (let pass = 0; pass < 2; pass++) {
    const stepNow = params.clock();
    const stepIso = stepNow.toISOString();
    const stepUtcDay = utcDay(stepNow);

    if (stepUtcDay === budgetDay) {
      // Same UTC day: atomically verify message is still 'sending', subscriber is eligible, AND no pending hard-suppress webhook exists (P1-R4-02).
      const eligibilitySql =
        params.kind === 'confirm'
          ? `SELECT 1 FROM subscribers s
             WHERE s.id = ?3
               AND s.status = 'pending'
               AND s.suppressed_reason IS NULL
               AND ${NO_PENDING_HARD_SUPPRESS_SQL}
               AND s.verification_token_hash = ?4
               AND s.verification_expires_at > ?1`
          : `SELECT 1 FROM subscribers s
             WHERE s.id = ?3
               AND s.status = 'active'
               AND s.suppressed_reason IS NULL
               AND ${NO_PENDING_HARD_SUPPRESS_SQL}
               AND s.subscription_version = ?4`;

      const checked = await env.DB.prepare(
        `UPDATE email_messages
         SET updated_at = ?1
         WHERE id = ?2
           AND dispatch_status = 'sending'
           AND EXISTS (${eligibilitySql})
         RETURNING id`,
      )
        .bind(
          stepIso,
          params.messageId,
          params.subscriberId,
          params.kind === 'confirm' ? (params.confirmTokenHash ?? '') : params.subscriptionVersion,
        )
        .first<{ id: string }>();

      if (!checked) {
        const msgRow = await env.DB.prepare('SELECT dispatch_status FROM email_messages WHERE id = ?1')
          .bind(params.messageId)
          .first<{ dispatch_status: string }>();
        if (msgRow?.dispatch_status === 'accepted') return { status: 'already_accepted' };
        return { status: 'ineligible' };
      }
    } else {
      // Crossed UTC midnight: atomically enforce eligibility + NO_PENDING_HARD_SUPPRESS_SQL + global & per-email limits,
      // AND refund confirmed-unconsumed old UTC day budget in the SAME batch (P2-R4-03)!
      const authLimit = getDailyBudgetLimits(env).auth;
      if (authLimit <= 0) return { status: 'budget_exhausted', exhaustedUtcDay: stepUtcDay };

      const eligibilitySql =
        params.kind === 'confirm'
          ? `s.status = 'pending' AND ${NO_PENDING_HARD_SUPPRESS_SQL} AND s.verification_token_hash = ?6 AND s.verification_expires_at > ?2`
          : `s.status = 'active' AND ${NO_PENDING_HARD_SUPPRESS_SQL} AND s.subscription_version = ?6`;

      const rolloverStmts = [
        env.DB
          .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'auth', 0, ?2) ON CONFLICT (utc_day, bucket) DO NOTHING")
          .bind(stepUtcDay, stepIso),
        env.DB
          .prepare(
            `UPDATE email_messages
             SET budget_utc_day = ?1,
                 budget_bucket = 'auth',
                 budget_reserved = 1,
                 budget_refunded = 0,
                 updated_at = ?2
             WHERE id = ?3
               AND dispatch_status = 'sending'
               AND EXISTS (SELECT 1 FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'auth' AND used < ?4)
               AND EXISTS (
                 SELECT 1 FROM subscribers s
                 WHERE s.id = ?5
                   AND s.suppressed_reason IS NULL
                   AND ${eligibilitySql}
                   AND (s.auth_mail_day IS NULL OR s.auth_mail_day <> ?1 OR s.auth_mail_day_count < ?7)
               )
             RETURNING id`,
          )
          .bind(
            stepUtcDay,
            stepIso,
            params.messageId,
            authLimit,
            params.subscriberId,
            params.kind === 'confirm' ? (params.confirmTokenHash ?? '') : params.subscriptionVersion,
            AUTH_MAIL_DAILY_LIMIT,
          ),
        env.DB
          .prepare(
            `UPDATE subscribers
             SET auth_mail_day = ?1,
                 auth_mail_day_count = CASE WHEN auth_mail_day = ?1 THEN auth_mail_day_count + 1 ELSE 1 END,
                 last_auth_message_id = ?3,
                 updated_at = ?2
             WHERE id = ?4
               AND EXISTS (SELECT 1 FROM email_messages WHERE id = ?3 AND budget_utc_day = ?1 AND updated_at = ?2)`,
          )
          .bind(stepUtcDay, stepIso, params.messageId, params.subscriberId),
        env.DB
          .prepare(
            `UPDATE email_daily_budget
             SET used = used + 1, updated_at = ?2
             WHERE utc_day = ?1 AND bucket = 'auth'
               AND EXISTS (SELECT 1 FROM email_messages WHERE id = ?3 AND budget_utc_day = ?1 AND updated_at = ?2)`,
          )
          .bind(stepUtcDay, stepIso, params.messageId),
      ];

      // P2-R4-03: Refund old UTC day's unconsumed reservation atomically when no ambiguous attempt occurred on the old day!
      if (!params.hadAmbiguousAttempt) {
        rolloverStmts.push(
          env.DB
            .prepare(
              `UPDATE email_daily_budget
               SET used = MAX(used - 1, 0), updated_at = ?2
               WHERE utc_day = ?1 AND bucket = 'auth'
                 AND EXISTS (
                   SELECT 1 FROM email_messages
                   WHERE id = ?3 AND budget_utc_day = ?4 AND provider_attempted = 0 AND updated_at = ?2
                 )`,
            )
            .bind(budgetDay, stepIso, params.messageId, stepUtcDay),
        );
      }

      const [, reserved] = await env.DB.batch<{ id: string }>(rolloverStmts);

      if (!reserved?.results[0]) {
        const diagEligibilitySql =
          params.kind === 'confirm'
            ? `s.status = 'pending' AND ${NO_PENDING_HARD_SUPPRESS_SQL} AND s.verification_expires_at > ?2 AND s.verification_token_hash = ?3`
            : `s.status = 'active' AND ${NO_PENDING_HARD_SUPPRESS_SQL} AND s.subscription_version = ?2`;
        const [msgRow, eligibleRow] = await env.DB.batch<{ dispatch_status?: string; ok?: number }>([
          env.DB.prepare('SELECT dispatch_status FROM email_messages WHERE id = ?1').bind(params.messageId),
          env.DB
            .prepare(
              `SELECT 1 AS ok FROM subscribers s
               WHERE s.id = ?1 AND s.suppressed_reason IS NULL AND ${diagEligibilitySql}`,
            )
            .bind(
              params.subscriberId,
              ...(params.kind === 'confirm'
                ? [stepIso, params.confirmTokenHash ?? '']
                : [params.subscriptionVersion]),
            ),
        ]);
        if (msgRow?.results[0]?.dispatch_status === 'accepted') return { status: 'already_accepted' };
        if (!eligibleRow?.results[0]) return { status: 'ineligible' };
        return { status: 'budget_exhausted', exhaustedUtcDay: stepUtcDay };
      }
      budgetDay = stepUtcDay;
    }

    const postUtc = utcDay(params.clock());
    if (postUtc === budgetDay) {
      return { status: 'proceed', budgetUtcDay: budgetDay };
    }
  }

  return { status: 'budget_exhausted', exhaustedUtcDay: utcDay(params.clock()) };
}

export async function deliverAuthMail(
  env: Env,
  params: {
    messageId: string;
    tagId: string;
    kind: 'confirm' | 'manage';
    to: string;
    subject: string;
    html: string;
    text: string;
    confirmTokenHash?: string;
    subscriberId: string;
    subscriptionVersion: number;
    initialUtcDay: string;
    clock?: Clock;
    retryDelaysMs?: readonly number[];
  },
): Promise<void> {
  const clock: Clock = params.clock ?? (() => new Date());
  const retryDelays = params.retryDelaysMs ?? AUTH_RETRY_DELAYS_MS;
  let hadAmbiguousAttempt = false;
  let currentBudgetUtcDay = params.initialUtcDay;
  let stoppedForIneligibility = false;
  let stoppedForCrossDayBudget = false;
  let lastResult: Awaited<ReturnType<typeof sendResendEmail>> | null = null;

  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    if (attempt > 0) {
      await new Promise(resolve => setTimeout(resolve, retryDelays[attempt - 1]!));
    }

    // Run unified atomic gate BEFORE EVERY attempt (including attempt 0!) to seal cross-midnight & post-unsubscribe races.
    let gate = await prepareAuthSendGate(env, {
      messageId: params.messageId,
      kind: params.kind,
      subscriberId: params.subscriberId,
      subscriptionVersion: params.subscriptionVersion,
      confirmTokenHash: params.confirmTokenHash,
      currentBudgetUtcDay,
      hadAmbiguousAttempt,
      clock,
    });

    // Guard the microtask boundary between prepareAuthSendGate resolution and synchronous sendResendEmail launch.
    if (gate.status === 'proceed' && utcDay(clock()) !== gate.budgetUtcDay) {
      currentBudgetUtcDay = gate.budgetUtcDay;
      gate = await prepareAuthSendGate(env, {
        messageId: params.messageId,
        kind: params.kind,
        subscriberId: params.subscriberId,
        subscriptionVersion: params.subscriptionVersion,
        confirmTokenHash: params.confirmTokenHash,
        currentBudgetUtcDay,
        hadAmbiguousAttempt,
        clock,
      });
    }

    if (gate.status === 'already_accepted') {
      return;
    }
    if (gate.status === 'ineligible') {
      stoppedForIneligibility = true;
      break;
    }
    if (gate.status === 'budget_exhausted' || utcDay(clock()) !== gate.budgetUtcDay) {
      stoppedForCrossDayBudget = true;
      break;
    }
    currentBudgetUtcDay = gate.budgetUtcDay;

    lastResult = await sendResendEmail(env, {
      kind: params.kind,
      tagId: params.tagId,
      idempotencyKey: params.messageId,
      to: params.to,
      subject: params.subject,
      html: params.html,
      text: params.text,
    });

    if (lastResult.outcome !== 'retryable_error') {
      break;
    }
    if (lastResult.ambiguousDelivery) {
      hadAmbiguousAttempt = true;
    }
    if (attempt < retryDelays.length) {
      await env.DB.prepare(
        `UPDATE email_messages
         SET provider_attempted = CASE WHEN ?1 = 1 THEN 1 ELSE provider_attempted END,
             attempt_count = attempt_count + 1,
             last_error = ?2,
             updated_at = ?3
         WHERE id = ?4 AND dispatch_status = 'sending'`,
      )
        .bind(hadAmbiguousAttempt ? 1 : 0, `${lastResult.code}: ${lastResult.message}`.slice(0, 240), clock().toISOString(), params.messageId)
        .run();
    }
  }

  const nowIso = clock().toISOString();

  if (!stoppedForIneligibility && !stoppedForCrossDayBudget && lastResult?.outcome === 'accepted') {
    await env.DB.prepare(
      `UPDATE email_messages
       SET dispatch_status = 'accepted',
           provider_attempted = 1,
           resend_email_id = COALESCE(resend_email_id, ?1),
           delivery_status = COALESCE(delivery_status, 'sent'),
           last_error = NULL,
           updated_at = ?2
       WHERE id = ?3`,
    )
      .bind(lastResult.resendId, nowIso, params.messageId)
      .run();
    await reconcilePendingWebhookEvents(env.DB, lastResult.resendId, params.tagId, {
      limit: 3,
      matchedMessage: {
        id: params.messageId,
        kind: params.kind,
        subscriber_id: params.subscriberId,
        rule_id: null,
        subscription_version: params.subscriptionVersion,
        notification_date: null,
      },
      applyContext: {
        today: shanghaiDate(clock()),
        mailFrom: env.MAIL_FROM?.trim() ?? null,
        publicBaseUrl: getPublicBaseUrl(env) || null,
        allowOutboxCompensate: isOutboundMailReady(env),
      },
    });
    return;
  }

  if (lastResult?.outcome === 'retryable_error' && lastResult.ambiguousDelivery) {
    hadAmbiguousAttempt = true;
  }

  const confirmedNeverSubmitted =
    !hadAmbiguousAttempt &&
    (stoppedForIneligibility ||
      stoppedForCrossDayBudget ||
      lastResult?.outcome === 'quota_exceeded' ||
      (lastResult?.outcome === 'permanent_error' && lastResult.confirmedUnconsumed) ||
      (lastResult?.outcome === 'retryable_error' && !lastResult.ambiguousDelivery));

  const resultCode = !lastResult ? 'aborted' : lastResult.outcome === 'accepted' ? 'accepted' : lastResult.code;
  const resultMessage = !lastResult || lastResult.outcome === 'accepted' ? '' : lastResult.message;
  const finalStatus = stoppedForIneligibility
    ? 'cancelled'
    : stoppedForCrossDayBudget || lastResult?.outcome === 'quota_exceeded'
      ? 'budget_exhausted'
      : 'failed';
  const errorNote = stoppedForIneligibility
    ? 'eligibility_changed_before_send'
    : stoppedForCrossDayBudget
      ? 'cross_utc_auth_budget_exhausted'
      : `${resultCode}: ${resultMessage}`.slice(0, 240);

  if (confirmedNeverSubmitted) {
    // P2-R2-02, P2-R2-05 & P2-R3-01: Atomically commit terminal status, refund ACTUAL reserved UTC day budget,
    // and release cooldown/day-count on currentBudgetUtcDay for BOTH confirm and manage emails!
    await env.DB.batch([
      env.DB
        .prepare(
          `UPDATE email_daily_budget
           SET used = MAX(used - 1, 0), updated_at = ?1
           WHERE (utc_day, bucket) IN (
             SELECT budget_utc_day, budget_bucket
             FROM email_messages
             WHERE id = ?2
               AND dispatch_status IN ('pending', 'sending')
               AND budget_reserved = 1
               AND budget_refunded = 0
               AND provider_attempted = 0
               AND budget_utc_day IS NOT NULL
               AND budget_bucket IS NOT NULL
           )`,
        )
        .bind(nowIso, params.messageId),
      env.DB
        .prepare(
          `UPDATE email_messages
           SET dispatch_status = CASE WHEN dispatch_status IN ('pending', 'sending') THEN ?1 ELSE dispatch_status END,
               provider_attempted = 0,
               budget_refunded = CASE WHEN budget_reserved = 1 THEN 1 ELSE budget_refunded END,
               last_error = ?2,
               updated_at = ?3
           WHERE id = ?4`,
        )
        .bind(finalStatus, errorNote, nowIso, params.messageId),
      env.DB
        .prepare(
          `UPDATE subscribers
           SET last_auth_mail_at = NULL,
               last_auth_message_id = NULL,
               auth_mail_day_count = CASE
                 WHEN auth_mail_day = ?1 THEN MAX(auth_mail_day_count - 1, 0)
                 ELSE auth_mail_day_count
               END,
               updated_at = ?2
           WHERE id = ?3 AND last_auth_message_id = ?4`,
        )
        .bind(currentBudgetUtcDay, nowIso, params.subscriberId, params.messageId),
    ]);
  } else {
    await env.DB.prepare(
      `UPDATE email_messages
       SET dispatch_status = CASE WHEN dispatch_status IN ('pending', 'sending') THEN ?1 ELSE dispatch_status END,
           provider_attempted = 1,
           last_error = ?2,
           updated_at = ?3
       WHERE id = ?4`,
    )
      .bind(finalStatus, errorNote, nowIso, params.messageId)
      .run();
  }

  console.error('Auth mail dispatch failed', {
    kind: params.kind,
    code: stoppedForIneligibility ? 'eligibility_changed' : stoppedForCrossDayBudget ? 'budget_exhausted' : resultCode,
    ambiguous: hadAmbiguousAttempt,
  });
}

export function handleAlertsConfig(env: Env): Response {
  const enabled = isAlertsServiceReady(env);
  return json({
    enabled,
    turnstile_site_key: enabled && isNonEmpty(env.TURNSTILE_SITE_KEY) ? env.TURNSTILE_SITE_KEY.trim() : null,
    item_key: 'sge_au9999',
  });
}

export async function handleSubscribe(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  assertSubscribeReady(env);
  const ip = clientIp(request);
  await enforceRateLimit(env.SUBSCRIBE_LIMITER, `auth-entry:${ip}`, {
    requireBinding: env.TURNSTILE_TEST_MODE !== 'true',
  });
  const input = validateSubscribeBody(await readJson(request));
  await verifyTurnstileToken(env, input.turnstileToken, ip, 'subscribe');

  const now = new Date();
  const nowIso = now.toISOString();
  const todayUtc = utcDay(now);
  const cooldownCutoff = new Date(now.getTime() - AUTH_MAIL_COOLDOWN_MS).toISOString();
  const authLimit = getDailyBudgetLimits(env).auth;
  if (authLimit <= 0) return json({ message: GENERIC_ACCEPTED_MESSAGE }, 202);

  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(now.getTime() + CONFIRM_TTL_MS).toISOString();
  const newSubscriberId = crypto.randomUUID();
  const newRuleId = crypto.randomUUID();
  const confirmMessageId = `confirm/${tokenHash.slice(0, 24)}`;
  const confirmTagId = crypto.randomUUID();

  const [, subUpsert, , confirmLedger] = await env.DB.batch<{ id: string; email?: string; subscription_version?: number }>([
    env.DB
      .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'auth', 0, ?2) ON CONFLICT (utc_day, bucket) DO NOTHING")
      .bind(todayUtc, nowIso),
    env.DB
      .prepare(
        `INSERT INTO subscribers (
           id, email, email_normalized, status,
           verification_token_hash, verification_expires_at,
           subscription_version, last_auth_mail_at, last_auth_message_id, auth_mail_day, auth_mail_day_count,
           created_at, updated_at
         )
         SELECT ?1, ?2, ?3, 'pending', ?4, ?5, 1, ?6, ?11, ?7, 1, ?6, ?6
         WHERE EXISTS (
           SELECT 1 FROM email_daily_budget WHERE utc_day = ?7 AND bucket = 'auth' AND used < ?10
         )
         ON CONFLICT (email_normalized) DO UPDATE SET
           email = excluded.email,
           status = 'pending',
           verification_token_hash = excluded.verification_token_hash,
           verification_expires_at = excluded.verification_expires_at,
           last_auth_mail_at = excluded.last_auth_mail_at,
           last_auth_message_id = excluded.last_auth_message_id,
           auth_mail_day = excluded.auth_mail_day,
           auth_mail_day_count = CASE WHEN subscribers.auth_mail_day = excluded.auth_mail_day THEN subscribers.auth_mail_day_count + 1 ELSE 1 END,
           updated_at = excluded.updated_at
         WHERE subscribers.status <> 'active'
           AND subscribers.suppressed_reason IS NULL
           AND NOT EXISTS (
             SELECT 1
             FROM webhook_events wh_pending
             JOIN email_messages wh_msg
               ON (wh_pending.resend_email_id IS NOT NULL AND wh_msg.resend_email_id = wh_pending.resend_email_id)
               OR (wh_pending.tag_id IS NOT NULL AND wh_msg.tag_id = wh_pending.tag_id)
             WHERE wh_msg.subscriber_id = subscribers.id
               AND wh_pending.applied = 0
               AND (
                 wh_pending.event_type IN ('email.complained', 'email.suppressed')
                 OR (wh_pending.event_type = 'email.bounced' AND wh_pending.bounce_type = 'permanent')
               )
           )
           AND (subscribers.last_auth_mail_at IS NULL OR subscribers.last_auth_mail_at <= ?8)
           AND (subscribers.auth_mail_day IS NULL OR subscribers.auth_mail_day <> ?7 OR subscribers.auth_mail_day_count < ?9)
         RETURNING id, email, subscription_version`,
      )
      .bind(
        newSubscriberId,
        input.email,
        input.emailNormalized,
        tokenHash,
        expiresAt,
        nowIso,
        todayUtc,
        cooldownCutoff,
        AUTH_MAIL_DAILY_LIMIT,
        authLimit,
        confirmMessageId,
      ),
    env.DB
      .prepare(
        `INSERT INTO alert_rules (id, subscriber_id, item_key, lower_price, upper_price, enabled, rule_version, auto_paused_reason, created_at, updated_at)
         SELECT ?1, id, 'sge_au9999', ?2, ?3, 1, 1, NULL, ?4, ?4
         FROM subscribers
         WHERE email_normalized = ?5 AND status = 'pending' AND verification_token_hash = ?6
         ON CONFLICT (subscriber_id, item_key) DO UPDATE SET
           lower_price = excluded.lower_price,
           upper_price = excluded.upper_price,
           enabled = 1,
           auto_paused_reason = NULL,
           rule_version = alert_rules.rule_version + 1,
           updated_at = excluded.updated_at
         WHERE EXISTS (
           SELECT 1 FROM subscribers
           WHERE id = alert_rules.subscriber_id AND status = 'pending' AND verification_token_hash = ?6
         )`,
      )
      .bind(newRuleId, input.lowerPrice, input.upperPrice, nowIso, input.emailNormalized, tokenHash),
    env.DB
      .prepare(
        `INSERT INTO email_messages (
           id, tag_id, kind, subscriber_id, subscription_version,
           dispatch_status, provider_attempted, attempt_count,
           budget_utc_day, budget_bucket, budget_reserved, created_at, updated_at
         )
         SELECT ?1, ?2, 'confirm', id, subscription_version, 'sending', 0, 1, ?3, 'auth', 1, ?4, ?4
         FROM subscribers
         WHERE email_normalized = ?5 AND status = 'pending' AND verification_token_hash = ?6 AND last_auth_message_id = ?1
         RETURNING id`,
      )
      .bind(confirmMessageId, confirmTagId, todayUtc, nowIso, input.emailNormalized, tokenHash),
    env.DB
      .prepare(
        `UPDATE email_daily_budget
         SET used = used + 1, updated_at = ?1
         WHERE utc_day = ?2 AND bucket = 'auth'
           AND EXISTS (SELECT 1 FROM email_messages WHERE id = ?3)`,
      )
      .bind(nowIso, todayUtc, confirmMessageId),
  ]);

  const pendingRow = subUpsert?.results[0];
  if (pendingRow && confirmLedger?.results[0]) {
    const content = confirmMail({
      confirmUrl: buildConfirmUrl(env, token),
      lowerPrice: input.lowerPrice,
      upperPrice: input.upperPrice,
    });
    ctx.waitUntil(
      deliverAuthMail(env, {
        messageId: confirmMessageId,
        tagId: confirmTagId,
        kind: 'confirm',
        to: pendingRow.email ?? input.email,
        ...content,
        confirmTokenHash: tokenHash,
        subscriberId: pendingRow.id,
        subscriptionVersion: pendingRow.subscription_version ?? 1,
        initialUtcDay: todayUtc,
      }),
    );
    return json({ message: GENERIC_ACCEPTED_MESSAGE }, 202);
  }

  const manageMessageId = `manage/${crypto.randomUUID()}`;
  const manageTagId = crypto.randomUUID();
  const [, manageLedger, activeUpdated] = await env.DB.batch<{ id: string; email?: string; subscription_version?: number }>([
    env.DB
      .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'auth', 0, ?2) ON CONFLICT (utc_day, bucket) DO NOTHING")
      .bind(todayUtc, nowIso),
    env.DB
      .prepare(
        `INSERT INTO email_messages (
           id, tag_id, kind, subscriber_id, subscription_version,
           dispatch_status, provider_attempted, attempt_count,
           budget_utc_day, budget_bucket, budget_reserved, created_at, updated_at
         )
         SELECT ?1, ?2, 'manage', s.id, s.subscription_version, 'sending', 0, 1, ?3, 'auth', 1, ?4, ?4
         FROM subscribers s
         WHERE s.email_normalized = ?5
           AND s.status = 'active'
           AND s.suppressed_reason IS NULL
           AND ${NO_PENDING_HARD_SUPPRESS_SQL}
           AND (s.last_auth_mail_at IS NULL OR s.last_auth_mail_at <= ?6)
           AND (s.auth_mail_day IS NULL OR s.auth_mail_day <> ?3 OR s.auth_mail_day_count < ?7)
           AND EXISTS (
             SELECT 1 FROM email_daily_budget WHERE utc_day = ?3 AND bucket = 'auth' AND used < ?8
           )
         RETURNING id`,
      )
      .bind(
        manageMessageId,
        manageTagId,
        todayUtc,
        nowIso,
        input.emailNormalized,
        cooldownCutoff,
        AUTH_MAIL_DAILY_LIMIT,
        authLimit,
      ),
    env.DB
      .prepare(
        `UPDATE subscribers
         SET last_auth_mail_at = ?1,
             last_auth_message_id = ?4,
             auth_mail_day = ?2,
             auth_mail_day_count = CASE WHEN auth_mail_day = ?2 THEN auth_mail_day_count + 1 ELSE 1 END,
             updated_at = ?1
         WHERE email_normalized = ?3
           AND EXISTS (SELECT 1 FROM email_messages WHERE id = ?4)
         RETURNING id, email, subscription_version`,
      )
      .bind(nowIso, todayUtc, input.emailNormalized, manageMessageId),
    env.DB
      .prepare(
        `UPDATE email_daily_budget
         SET used = used + 1, updated_at = ?1
         WHERE utc_day = ?2 AND bucket = 'auth'
           AND EXISTS (SELECT 1 FROM email_messages WHERE id = ?3)`,
      )
      .bind(nowIso, todayUtc, manageMessageId),
  ]);

  const activeRow = activeUpdated?.results[0];
  if (activeRow && manageLedger?.results[0] && activeRow.email && activeRow.subscription_version !== undefined) {
    const [{ url: manageUrl }, { pageUrl: unsubscribeUrl }] = await Promise.all([
      buildManageUrl(env, activeRow.id, activeRow.subscription_version, now.getTime()),
      buildUnsubscribeLinks(env, activeRow.id, activeRow.subscription_version, now.getTime()),
    ]);
    const content = manageMail({ manageUrl, unsubscribeUrl, alreadyActive: true });
    ctx.waitUntil(
      deliverAuthMail(env, {
        messageId: manageMessageId,
        tagId: manageTagId,
        kind: 'manage',
        to: activeRow.email,
        ...content,
        subscriberId: activeRow.id,
        subscriptionVersion: activeRow.subscription_version,
        initialUtcDay: todayUtc,
      }),
    );
  }
  return json({ message: GENERIC_ACCEPTED_MESSAGE }, 202);
}

export async function handleConfirm(request: Request, env: Env): Promise<Response> {
  assertSigningReady(env);
  await enforceRateLimit(env.ALERT_ACTION_LIMITER, `confirm:${clientIp(request)}`);
  const token = validateTokenBody(await readJson(request));
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const nowIso = now.toISOString();

  const activated = await env.DB.prepare(
    `UPDATE subscribers
     SET status = 'active',
         verified_at = ?1,
         transient_bounce_count = 0,
         last_delivered_event_at = NULL,
         last_transient_bounce_at = NULL,
         subscription_version = subscription_version + 1,
         verification_token_hash = NULL,
         verification_expires_at = NULL,
         updated_at = ?1
     WHERE verification_token_hash = ?2
       AND verification_expires_at > ?1
       AND status = 'pending'
       AND suppressed_reason IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM webhook_events wh_pending
         JOIN email_messages wh_msg
           ON (wh_pending.resend_email_id IS NOT NULL AND wh_msg.resend_email_id = wh_pending.resend_email_id)
           OR (wh_pending.tag_id IS NOT NULL AND wh_msg.tag_id = wh_pending.tag_id)
         WHERE wh_msg.subscriber_id = subscribers.id
           AND wh_pending.applied = 0
           AND (
             wh_pending.event_type IN ('email.complained', 'email.suppressed')
             OR (wh_pending.event_type = 'email.bounced' AND wh_pending.bounce_type = 'permanent')
           )
       )
     RETURNING id, email, subscription_version`,
  )
    .bind(nowIso, tokenHash)
    .first<{ id: string; email: string; subscription_version: number }>();

  if (!activated) {
    throw new ApiError(400, 'invalid_or_expired_token', '确认链接无效、已被使用或已过期，请重新提交订阅');
  }

  const rule = await env.DB.prepare(
    `SELECT lower_price, upper_price, enabled, last_notified_date
     FROM alert_rules
     WHERE subscriber_id = ?1 AND item_key = 'sge_au9999'`,
  )
    .bind(activated.id)
    .first<{ lower_price: number | null; upper_price: number | null; enabled: number; last_notified_date: string | null }>();

  const { token: manageToken } = await buildManageUrl(env, activated.id, activated.subscription_version, now.getTime());

  return json({
    status: 'active',
    email_masked: maskEmail(activated.email),
    rule: rule
      ? {
          lower_price: rule.lower_price,
          upper_price: rule.upper_price,
          enabled: rule.enabled === 1,
          last_notified_date: rule.last_notified_date,
        }
      : null,
    manage_token: manageToken,
  });
}

export async function handleManageLink(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  assertSubscribeReady(env);
  const ip = clientIp(request);
  await enforceRateLimit(env.SUBSCRIBE_LIMITER, `auth-entry:${ip}`, {
    requireBinding: env.TURNSTILE_TEST_MODE !== 'true',
  });
  const input = validateManageLinkBody(await readJson(request));
  await verifyTurnstileToken(env, input.turnstileToken, ip, 'manage_link');

  const now = new Date();
  const nowIso = now.toISOString();
  const todayUtc = utcDay(now);
  const cooldownCutoff = new Date(now.getTime() - AUTH_MAIL_COOLDOWN_MS).toISOString();
  const authLimit = getDailyBudgetLimits(env).auth;
  if (authLimit <= 0) return json({ message: GENERIC_ACCEPTED_MESSAGE }, 202);

  const manageMessageId = `manage/${crypto.randomUUID()}`;
  const manageTagId = crypto.randomUUID();
  const [, manageLedger, activeUpdated] = await env.DB.batch<{ id: string; email?: string; subscription_version?: number }>([
    env.DB
      .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'auth', 0, ?2) ON CONFLICT (utc_day, bucket) DO NOTHING")
      .bind(todayUtc, nowIso),
    env.DB
      .prepare(
        `INSERT INTO email_messages (
           id, tag_id, kind, subscriber_id, subscription_version,
           dispatch_status, provider_attempted, attempt_count,
           budget_utc_day, budget_bucket, budget_reserved, created_at, updated_at
         )
         SELECT ?1, ?2, 'manage', s.id, s.subscription_version, 'sending', 0, 1, ?3, 'auth', 1, ?4, ?4
         FROM subscribers s
         WHERE s.email_normalized = ?5
           AND s.status = 'active'
           AND s.suppressed_reason IS NULL
           AND ${NO_PENDING_HARD_SUPPRESS_SQL}
           AND (s.last_auth_mail_at IS NULL OR s.last_auth_mail_at <= ?6)
           AND (s.auth_mail_day IS NULL OR s.auth_mail_day <> ?3 OR s.auth_mail_day_count < ?7)
           AND EXISTS (
             SELECT 1 FROM email_daily_budget WHERE utc_day = ?3 AND bucket = 'auth' AND used < ?8
           )
         RETURNING id`,
      )
      .bind(
        manageMessageId,
        manageTagId,
        todayUtc,
        nowIso,
        input.emailNormalized,
        cooldownCutoff,
        AUTH_MAIL_DAILY_LIMIT,
        authLimit,
      ),
    env.DB
      .prepare(
        `UPDATE subscribers
         SET last_auth_mail_at = ?1,
             last_auth_message_id = ?4,
             auth_mail_day = ?2,
             auth_mail_day_count = CASE WHEN auth_mail_day = ?2 THEN auth_mail_day_count + 1 ELSE 1 END,
             updated_at = ?1
         WHERE email_normalized = ?3
           AND EXISTS (SELECT 1 FROM email_messages WHERE id = ?4)
         RETURNING id, email, subscription_version`,
      )
      .bind(nowIso, todayUtc, input.emailNormalized, manageMessageId),
    env.DB
      .prepare(
        `UPDATE email_daily_budget
         SET used = used + 1, updated_at = ?1
         WHERE utc_day = ?2 AND bucket = 'auth'
           AND EXISTS (SELECT 1 FROM email_messages WHERE id = ?3)`,
      )
      .bind(nowIso, todayUtc, manageMessageId),
  ]);

  const activeRow = activeUpdated?.results[0];
  if (activeRow && manageLedger?.results[0] && activeRow.email && activeRow.subscription_version !== undefined) {
    const [{ url: manageUrl }, { pageUrl: unsubscribeUrl }] = await Promise.all([
      buildManageUrl(env, activeRow.id, activeRow.subscription_version, now.getTime()),
      buildUnsubscribeLinks(env, activeRow.id, activeRow.subscription_version, now.getTime()),
    ]);
    const content = manageMail({ manageUrl, unsubscribeUrl, alreadyActive: false });
    ctx.waitUntil(
      deliverAuthMail(env, {
        messageId: manageMessageId,
        tagId: manageTagId,
        kind: 'manage',
        to: activeRow.email,
        ...content,
        subscriberId: activeRow.id,
        subscriptionVersion: activeRow.subscription_version,
        initialUtcDay: todayUtc,
      }),
    );
  }

  return json({ message: GENERIC_ACCEPTED_MESSAGE }, 202);
}

async function authenticateManageBearer(request: Request, env: Env): Promise<{ subscriberId: string; version: number }> {
  assertSigningReady(env);
  await enforceRateLimit(env.ALERT_ACTION_LIMITER, `manage:${clientIp(request)}`);
  const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
  if (!token) {
    throw new ApiError(401, 'invalid_token', '管理凭据缺失或无效，请重新申请管理链接');
  }
  const checked = await verifyTokenWithRotation(env, 'manage', token);
  if (checked.status === 'expired') {
    throw new ApiError(401, 'token_expired', '管理链接已过期（有效期 30 分钟），请重新申请');
  }
  if (checked.status !== 'valid') {
    throw new ApiError(401, 'invalid_token', '管理凭据无效，请重新申请管理链接');
  }
  return { subscriberId: checked.subscriberId, version: checked.version };
}

export async function handleManageGet(request: Request, env: Env): Promise<Response> {
  const { subscriberId, version } = await authenticateManageBearer(request, env);
  const row = await env.DB.prepare(
    `SELECT s.email, s.status, s.subscription_version, r.lower_price, r.upper_price, r.enabled, r.last_notified_date, r.updated_at
     FROM subscribers s
     LEFT JOIN alert_rules r ON r.subscriber_id = s.id AND r.item_key = 'sge_au9999'
     WHERE s.id = ?1 AND s.status = 'active' AND s.subscription_version = ?2 AND s.suppressed_reason IS NULL`,
  )
    .bind(subscriberId, version)
    .first<{
      email: string;
      status: string;
      subscription_version: number;
      lower_price: number | null;
      upper_price: number | null;
      enabled: number | null;
      last_notified_date: string | null;
      updated_at: string | null;
    }>();

  if (!row) {
    throw new ApiError(401, 'token_revoked', '该管理链接已失效（可能已退订或重新订阅），请重新申请');
  }

  return json({
    email_masked: maskEmail(row.email),
    status: row.status,
    rule:
      row.lower_price !== null || row.upper_price !== null
        ? {
            lower_price: row.lower_price,
            upper_price: row.upper_price,
            enabled: row.enabled === 1,
            last_notified_date: row.last_notified_date,
            updated_at: row.updated_at,
          }
        : null,
  });
}

export async function handleManagePut(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const { subscriberId, version } = await authenticateManageBearer(request, env);
  const input = validateManageUpdateBody(await readJson(request));
  const now = new Date();
  const nowIso = now.toISOString();
  const today = shanghaiDate(now);
  const shouldEvaluateToday = input.enabled && isOutboundMailReady(env);

  const statements = [
    // Never reset last_notified_date when editing thresholds; clear any auto_paused_reason on explicit user save.
    env.DB
      .prepare(
        `INSERT INTO alert_rules (id, subscriber_id, item_key, lower_price, upper_price, enabled, rule_version, auto_paused_reason, created_at, updated_at)
         SELECT ?1, id, 'sge_au9999', ?2, ?3, ?4, 1, NULL, ?5, ?5
         FROM subscribers
         WHERE id = ?6 AND status = 'active' AND subscription_version = ?7 AND suppressed_reason IS NULL
         ON CONFLICT (subscriber_id, item_key) DO UPDATE SET
           lower_price = excluded.lower_price,
           upper_price = excluded.upper_price,
           enabled = excluded.enabled,
           auto_paused_reason = NULL,
           rule_version = alert_rules.rule_version + 1,
           updated_at = excluded.updated_at
         WHERE EXISTS (
           SELECT 1 FROM subscribers
           WHERE id = alert_rules.subscriber_id AND status = 'active' AND subscription_version = ?7 AND suppressed_reason IS NULL
         )
         RETURNING lower_price, upper_price, enabled, last_notified_date, updated_at`,
      )
      .bind(crypto.randomUUID(), input.lowerPrice, input.upperPrice, input.enabled ? 1 : 0, nowIso, subscriberId, version),
    // P1-01, P1-02 & P1-R3-03: Cancel BOTH pending AND unattempted sending alerts for this exact active version and older rule_version,
    // revoking any unattempted lease so the v2 Outbox immediately claims the unique index slot!
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'cancelled', lease_id = NULL, lease_until = NULL, last_error = 'rule_updated', updated_at = ?1
         WHERE subscriber_id = ?2
           AND kind = 'alert'
           AND dispatch_status IN ('pending', 'sending')
           AND provider_attempted = 0
           AND subscription_version = ?3
           AND EXISTS (
             SELECT 1 FROM subscribers
             WHERE id = ?2 AND status = 'active' AND subscription_version = ?3 AND suppressed_reason IS NULL
           )
           AND rule_version < (
             SELECT rule_version FROM alert_rules WHERE subscriber_id = ?2 AND item_key = 'sge_au9999'
           )`,
      )
      .bind(nowIso, subscriberId, version),
  ];

  // P1-R2-03 & P1-R3-03: Immediately evaluate today's latest quote for the updated rule inside the same transaction.
  if (shouldEvaluateToday) {
    statements.push(
      buildRuleTodayOutboxStatement(env.DB, {
        subscriberId,
        subscriptionVersion: version,
        today,
        nowIso,
        mailFrom: env.MAIL_FROM?.trim(),
        publicBaseUrl: getPublicBaseUrl(env),
      }),
    );
  }

  const results = await env.DB.batch<{
    id?: string;
    lower_price?: number | null;
    upper_price?: number | null;
    enabled?: number;
    last_notified_date?: string | null;
    updated_at?: string;
  }>(statements);

  const rule = results[0]?.results[0];
  if (!rule) {
    throw new ApiError(401, 'token_revoked', '该管理链接已失效，请重新申请');
  }

  const createdOutbox = shouldEvaluateToday && Boolean(results[2]?.results[0]);
  if (createdOutbox && env.ALERT_QUEUE) {
    const push = enqueuePendingAlerts(env, now, 20).catch(error => {
      console.error('Failed to enqueue re-evaluated alert after rule update (Cron will recover)', {
        message: error instanceof Error ? error.message : String(error),
      });
    });
    if (ctx) ctx.waitUntil(push);
    else await push;
  }

  return json({
    rule: {
      lower_price: rule.lower_price ?? null,
      upper_price: rule.upper_price ?? null,
      enabled: rule.enabled === 1,
      last_notified_date: rule.last_notified_date ?? null,
      updated_at: rule.updated_at ?? nowIso,
    },
  });
}

export async function handleManageDelete(request: Request, env: Env): Promise<Response> {
  const { subscriberId, version } = await authenticateManageBearer(request, env);
  const nowIso = new Date().toISOString();

  const [updated] = await env.DB.batch<{ id: string }>([
    env.DB
      .prepare(
        `UPDATE subscribers
         SET status = 'unsubscribed',
             subscription_version = subscription_version + 1,
             verification_token_hash = NULL,
             verification_expires_at = NULL,
             updated_at = ?1
         WHERE id = ?2 AND status = 'active' AND subscription_version = ?3
         RETURNING id`,
      )
      .bind(nowIso, subscriberId, version),
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'cancelled', lease_id = NULL, lease_until = NULL, last_error = 'unsubscribed', updated_at = ?1
         WHERE subscriber_id = ?2
           AND kind = 'alert'
           AND dispatch_status IN ('pending', 'sending')
           AND provider_attempted = 0
           AND subscription_version = ?3
           AND EXISTS (
             SELECT 1 FROM subscribers
             WHERE id = ?2 AND status = 'unsubscribed' AND subscription_version = ?4 AND updated_at = ?1
           )`,
      )
      .bind(nowIso, subscriberId, version, version + 1),
  ]);

  if (!updated?.results[0]) {
    throw new ApiError(401, 'token_revoked', '该管理链接已失效或已退订');
  }

  return json({ status: 'unsubscribed' });
}

async function verifyUnsubscribeTokenOnly(env: Env, token: string): Promise<{ subscriberId: string; version: number }> {
  assertSigningReady(env);
  const checked = await verifyTokenWithRotation(env, 'unsubscribe', token);
  if (checked.status === 'expired') {
    throw new ApiError(400, 'token_expired', '退订链接已过期，请在首页申请新的管理链接退订');
  }
  if (checked.status !== 'valid') {
    throw new ApiError(400, 'invalid_token', '退订链接无效');
  }
  return { subscriberId: checked.subscriberId, version: checked.version };
}

async function applyVerifiedUnsubscribe(
  env: Env,
  verified: { subscriberId: string; version: number },
): Promise<{ status: 'unsubscribed' }> {
  const nowIso = new Date().toISOString();
  const [updated, existing] = await env.DB.batch<{ id: string; status?: string; subscription_version?: number }>([
    env.DB
      .prepare(
        `UPDATE subscribers
         SET status = 'unsubscribed',
             subscription_version = subscription_version + 1,
             verification_token_hash = NULL,
             verification_expires_at = NULL,
             updated_at = ?1
         WHERE id = ?2 AND status <> 'unsubscribed' AND subscription_version = ?3
         RETURNING id`,
      )
      .bind(nowIso, verified.subscriberId, verified.version),
    env.DB.prepare('SELECT id, status, subscription_version FROM subscribers WHERE id = ?1').bind(verified.subscriberId),
    env.DB
      .prepare(
        `UPDATE email_messages
         SET dispatch_status = 'cancelled', lease_id = NULL, lease_until = NULL, last_error = 'unsubscribed', updated_at = ?1
         WHERE subscriber_id = ?2
           AND kind = 'alert'
           AND dispatch_status IN ('pending', 'sending')
           AND provider_attempted = 0
           AND subscription_version = ?3
           AND EXISTS (
             SELECT 1 FROM subscribers
             WHERE id = ?2 AND status = 'unsubscribed' AND subscription_version = ?4 AND updated_at = ?1
           )`,
      )
      .bind(nowIso, verified.subscriberId, verified.version, verified.version + 1),
  ]);

  if (updated?.results[0]) return { status: 'unsubscribed' };
  const row = existing?.results[0];
  if (!row) throw new ApiError(400, 'invalid_token', '退订链接无效');
  if (row.status === 'unsubscribed') return { status: 'unsubscribed' };
  throw new ApiError(400, 'token_revoked', '该退订链接已因重新订阅而失效，请使用最新邮件中的链接');
}

export async function handleBrowserUnsubscribe(request: Request, env: Env): Promise<Response> {
  assertSigningReady(env);
  await enforceRateLimit(env.ALERT_ACTION_LIMITER, `unsubscribe:${clientIp(request)}`);
  const token = validateTokenBody(await readJson(request));
  const verified = await verifyUnsubscribeTokenOnly(env, token);
  return json(await applyVerifiedUnsubscribe(env, verified));
}

export async function handleOneClickUnsubscribe(request: Request, env: Env, url: URL): Promise<Response> {
  assertSigningReady(env);
  await enforceRateLimit(env.ALERT_ACTION_LIMITER, `oneclick:${clientIp(request)}`);
  const token = url.searchParams.get('token')?.trim() ?? '';
  if (token.length < 16 || token.length > 1024) {
    throw new ApiError(400, 'invalid_token', '缺少有效退订凭据');
  }
  const verified = await verifyUnsubscribeTokenOnly(env, token);

  const rawContentType = request.headers.get('content-type') ?? '';
  const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== 'application/x-www-form-urlencoded' && mediaType !== 'multipart/form-data') {
    throw new ApiError(415, 'unsupported_media_type', 'RFC 8058 一键退订仅支持表单 POST 请求');
  }

  const boundedBytes = await readBoundedBytes(request, MAX_ONE_CLICK_BYTES);
  if (mediaType === 'application/x-www-form-urlencoded') {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(boundedBytes);
    } catch {
      throw new ApiError(400, 'invalid_one_click', '表单编码无效');
    }
    const params = new URLSearchParams(text);
    if (params.get('List-Unsubscribe') !== 'One-Click') {
      throw new ApiError(400, 'invalid_one_click', '缺少 List-Unsubscribe=One-Click 参数');
    }
  } else {
    let form: FormData;
    try {
      const synthetic = new Request(url.toString(), {
        method: 'POST',
        headers: { 'content-type': rawContentType },
        body: boundedBytes,
      });
      form = await synthetic.formData();
    } catch {
      throw new ApiError(400, 'invalid_one_click', '无法解析表单数据');
    }
    if (form.get('List-Unsubscribe') !== 'One-Click') {
      throw new ApiError(400, 'invalid_one_click', '缺少 List-Unsubscribe=One-Click 参数');
    }
  }

  return json(await applyVerifiedUnsubscribe(env, verified), 200);
}
