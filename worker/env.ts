import type { D1Database, Queue, RateLimit } from '@cloudflare/workers-types';

export interface AlertQueueMessage {
  messageId: string;
}

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: D1Database;
  INGEST_TOKEN?: string;
  ADMIN_TOKEN?: string;
  SIGNING_SECRET?: string;
  SIGNING_SECRET_PREVIOUS?: string;
  RESEND_API_KEY?: string;
  RESEND_WEBHOOK_SECRET?: string;
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_ALLOWED_HOSTNAMES?: string;
  TURNSTILE_TEST_MODE?: string;
  PUBLIC_BASE_URL?: string;
  MAIL_FROM?: string;
  EMAIL_DELIVERY_ENABLED?: string;
  DAILY_EMAIL_BUDGET_AUTH?: string;
  DAILY_EMAIL_BUDGET_ALERT?: string;
  SUBSCRIBE_LIMITER?: RateLimit;
  ALERT_ACTION_LIMITER?: RateLimit;
  ALERT_QUEUE?: Queue<AlertQueueMessage>;
}

export function isNonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isEmailDeliveryFlagOn(env: Env): boolean {
  return env.EMAIL_DELIVERY_ENABLED === 'true';
}

export function isSigningReady(env: Env): boolean {
  return isNonEmpty(env.SIGNING_SECRET);
}

/**
 * Single normalized secret reader used uniformly across token signing, verification, and key fingerprinting (P2-R3-05).
 */
export function getSigningSecret(env: Env): string | null {
  return isNonEmpty(env.SIGNING_SECRET) ? env.SIGNING_SECRET.trim() : null;
}

export function getPreviousSigningSecret(env: Env): string | null {
  return isNonEmpty(env.SIGNING_SECRET_PREVIOUS) ? env.SIGNING_SECRET_PREVIOUS.trim() : null;
}

export function isWebhookReady(env: Env): boolean {
  return isNonEmpty(env.RESEND_WEBHOOK_SECRET);
}

export function isOutboundMailReady(env: Env): boolean {
  return (
    isEmailDeliveryFlagOn(env) &&
    isNonEmpty(env.RESEND_API_KEY) &&
    isNonEmpty(env.MAIL_FROM) &&
    isNonEmpty(env.PUBLIC_BASE_URL) &&
    isSigningReady(env) &&
    isWebhookReady(env)
  );
}

/**
 * Full readiness gate for starting new subscriptions or sending auth emails.
 * Unsubscribe & existing rule management only require signing readiness so maintenance never traps users.
 */
export function isAlertsServiceReady(env: Env): boolean {
  const testMode = env.TURNSTILE_TEST_MODE === 'true';
  const hasAllowedHosts = testMode || isNonEmpty(env.TURNSTILE_ALLOWED_HOSTNAMES);
  return (
    isOutboundMailReady(env) &&
    isNonEmpty(env.TURNSTILE_SITE_KEY) &&
    isNonEmpty(env.TURNSTILE_SECRET_KEY) &&
    hasAllowedHosts
  );
}

export function getPublicBaseUrl(env: Env): string {
  return (env.PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, '');
}

export const MAX_DAILY_EMAIL_BUDGET_AUTH = 15;
export const MAX_DAILY_EMAIL_BUDGET_ALERT = 75;

function parseBoundedNonNegativeInt(value: string | undefined, fallback: number, max: number): number {
  if (!isNonEmpty(value) || !/^\d+$/.test(value.trim())) return fallback;
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return fallback;
  return Math.min(parsed, max);
}

export function getDailyBudgetLimits(env: Env): { auth: number; alert: number } {
  return {
    auth: parseBoundedNonNegativeInt(env.DAILY_EMAIL_BUDGET_AUTH, MAX_DAILY_EMAIL_BUDGET_AUTH, MAX_DAILY_EMAIL_BUDGET_AUTH),
    alert: parseBoundedNonNegativeInt(env.DAILY_EMAIL_BUDGET_ALERT, MAX_DAILY_EMAIL_BUDGET_ALERT, MAX_DAILY_EMAIL_BUDGET_ALERT),
  };
}

export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length <= 2) return `${local[0] ?? '*'}***@${domain}`;
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}
