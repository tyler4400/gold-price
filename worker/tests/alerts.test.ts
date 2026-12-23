import { readFileSync, readdirSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import type { D1Database, Message, MessageBatch, ScheduledController } from '@cloudflare/workers-types';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { shanghaiDate } from '../../ingest/core.ts';
import { buildAlertOutboxStatement, handleAlertQueueBatch, processAlertMessage, runScheduledRecovery } from '../alerts.ts';
import { refundUnattemptedMessageBudget } from '../budget.ts';
import { signVersionedToken, verifyVersionedToken } from '../crypto.ts';
import { getDailyBudgetLimits, utcDay } from '../env.ts';
import type { AlertQueueMessage, Env } from '../env.ts';
import workerDefault from '../index.ts';
import { deliverAuthMail } from '../subscriptions.ts';
import { reconcilePendingWebhookEvents } from '../webhook.ts';

const INGEST_TOKEN = `ingest-${crypto.randomUUID()}`;
const ADMIN_TOKEN = `admin-${crypto.randomUUID()}`;
const SIGNING_SECRET = `sign-${crypto.randomUUID()}-${crypto.randomUUID()}`;
const SIGNING_SECRET_NEXT = `sign-next-${crypto.randomUUID()}-${crypto.randomUUID()}`;
const RESEND_API_KEY = `re_test_${crypto.randomUUID().replaceAll('-', '')}`;
const WEBHOOK_SECRET_RAW = Buffer.from('gold-price-test-webhook-secret-32b').toString('base64');
const RESEND_WEBHOOK_SECRET = `whsec_${WEBHOOK_SECRET_RAW}`;
const TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';
const TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
const ORIGIN = 'https://daily-gold.tyler4400.com';

interface SentEmailRecord {
  idempotencyKey: string;
  body: {
    from: string;
    to: string[];
    subject: string;
    html: string;
    text: string;
    headers?: Record<string, string>;
    tags?: Array<{ name: string; value: string }>;
  };
  resendId: string;
}

type NodeFetchHandler = (url: string, init?: Parameters<typeof fetch>[1]) => Promise<Response> | Response;

let mf: Miniflare;
let previewMf: Miniflare;
let maintenanceMf: Miniflare;
let strictMf: Miniflare;
let db: D1Database;
let maintenanceDb: D1Database;
let strictDb: D1Database;
let sentEmails: SentEmailRecord[] = [];
let nextResendBehavior: ((idempotencyKey: string, body: unknown) => Response | null) | null = null;
let turnstileMode: 'pass' | 'fail' | 'wrong_action' | 'wrong_host' = 'pass';
let ipCounter = 10;

// Whole-file default-deny Node fetch guard so NO direct consumer/worker call can ever hit external URLs silently.
let originalNodeFetch: typeof fetch;
let activeNodeFetchHandler: NodeFetchHandler | null = null;
let unexpectedExternalUrls: string[] = [];

function nextClientIp(): string {
  ipCounter = (ipCounter % 240) + 10;
  return `203.0.113.${ipCounter}`;
}

function extractFragmentToken(text: string, path: string): string {
  const escaped = path.replaceAll('/', '\\/');
  const match = new RegExp(`${escaped}#token=([A-Za-z0-9_.-]+)`).exec(text);
  if (!match?.[1]) throw new Error(`Missing token for ${path} in email text`);
  return decodeURIComponent(match[1]);
}

function extractOneClickUrl(headers: Record<string, string> | undefined): string {
  const raw = headers?.['List-Unsubscribe'] ?? '';
  const match = /<([^>]+)>/.exec(raw);
  if (!match?.[1]) throw new Error('Missing List-Unsubscribe header URL');
  return match[1];
}

function signSvix(svixId: string, timestampSec: number, rawBody: string): Record<string, string> {
  const key = Buffer.from(WEBHOOK_SECRET_RAW, 'base64');
  const sig = createHmac('sha256', key).update(`${svixId}.${timestampSec}.${rawBody}`).digest('base64');
  return {
    'svix-id': svixId,
    'svix-timestamp': String(timestampSec),
    'svix-signature': `v1,${sig}`,
  };
}

function createMemoryRateLimiter(limit: number) {
  const counts = new Map<string, number>();
  return {
    limit: async ({ key }: { key: string }) => {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { success: next <= limit };
    },
  };
}

function buildDirectEnv(overrides: Partial<Env> = {}, queuedIds: string[] = []): Env {
  return {
    ASSETS: { fetch: async () => new Response('<html>spa</html>', { headers: { 'Content-Type': 'text/html' } }) },
    DB: db,
    INGEST_TOKEN,
    ADMIN_TOKEN,
    SIGNING_SECRET,
    RESEND_API_KEY,
    RESEND_WEBHOOK_SECRET,
    TURNSTILE_SECRET_KEY,
    TURNSTILE_SITE_KEY,
    TURNSTILE_ALLOWED_HOSTNAMES: 'daily-gold.tyler4400.com',
    TURNSTILE_TEST_MODE: 'false',
    PUBLIC_BASE_URL: ORIGIN,
    MAIL_FROM: '每日金价 <notification@daily-gold.tyler4400.com>',
    EMAIL_DELIVERY_ENABLED: 'true',
    DAILY_EMAIL_BUDGET_AUTH: '15',
    DAILY_EMAIL_BUDGET_ALERT: '75',
    SUBSCRIBE_LIMITER: createMemoryRateLimiter(100),
    ALERT_ACTION_LIMITER: createMemoryRateLimiter(100),
    ALERT_QUEUE: {
      send: async (msg: AlertQueueMessage) => {
        queuedIds.push(msg.messageId);
      },
      sendBatch: async (batch: Iterable<{ body: AlertQueueMessage }>) => {
        for (const item of batch) queuedIds.push(item.body.messageId);
      },
    } as unknown as Env['ALERT_QUEUE'],
    ...overrides,
  };
}

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function withNodeFetchHandler<T>(handler: NodeFetchHandler | null, fn: () => Promise<T>): Promise<T> {
  const prev = activeNodeFetchHandler;
  activeNodeFetchHandler = handler;
  try {
    return await fn();
  } finally {
    activeNodeFetchHandler = prev;
  }
}

function createFakeBatch(queueName: string, ids: string[]): {
  batch: MessageBatch<AlertQueueMessage>;
  acked: string[];
  retried: Array<{ id: string; delaySeconds?: number }>;
} {
  const acked: string[] = [];
  const retried: Array<{ id: string; delaySeconds?: number }> = [];
  const messages = ids.map((id, idx) => ({
    id: `q-${idx}`,
    timestamp: new Date(),
    attempts: 1,
    body: { messageId: id },
    ack: () => {
      acked.push(id);
    },
    retry: (opts?: { delaySeconds?: number }) => {
      retried.push({ id, delaySeconds: opts?.delaySeconds });
    },
  })) as unknown as Message<AlertQueueMessage>[];

  const batch = {
    queue: queueName,
    messages,
    ackAll: () => {
      for (const id of ids) acked.push(id);
    },
    retryAll: (opts?: { delaySeconds?: number }) => {
      for (const id of ids) retried.push({ id, delaySeconds: opts?.delaySeconds });
    },
  } as unknown as MessageBatch<AlertQueueMessage>;
  return { batch, acked, retried };
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}, target = mf) {
  return target.dispatchFetch(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': nextClientIp(), ...headers },
    body: JSON.stringify(body),
  });
}

async function ingestTodaySge(price: number, fetchedAt: string, target = mf, today = shanghaiDate(new Date(fetchedAt))) {
  return target.dispatchFetch(`${ORIGIN}/api/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${INGEST_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      records: [
        {
          date: today,
          item_key: 'sge_au9999',
          price,
          unit: 'CNY/g',
          source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml',
          fetched_at: fetchedAt,
        },
      ],
    }),
  });
}

async function subscribeAndConfirm(email: string, lowerPrice: number | null, upperPrice: number | null, target = mf) {
  const prevCount = sentEmails.length;
  const subRes = await postJson(
    '/api/alerts/subscribe',
    {
      email,
      ...(lowerPrice !== null ? { lower_price: lowerPrice } : {}),
      ...(upperPrice !== null ? { upper_price: upperPrice } : {}),
      turnstile_token: 'valid-token',
    },
    {},
    target,
  );
  expect(subRes.status).toBe(202);
  await waitForCondition(() => sentEmails.length > prevCount, 4000, `confirm email for ${email}`);
  const confirmEmail = sentEmails[sentEmails.length - 1]!;
  const confirmToken = extractFragmentToken(confirmEmail.body.text, '/alert/confirm');
  const confirmRes = await postJson('/api/alerts/confirm', { token: confirmToken }, {}, target);
  expect(confirmRes.status).toBe(200);
  const confirmData = (await confirmRes.json()) as {
    status: string;
    email_masked: string;
    manage_token: string;
    rule: { lower_price: number | null; upper_price: number | null; enabled: boolean; last_notified_date: string | null };
  };
  return { confirmToken, confirmData, confirmEmail };
}

async function applyMigrations(targetDb: D1Database) {
  for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
    const statements = readFileSync(`migrations/${file}`, 'utf8')
      .split(';')
      .map(s => s.trim())
      .filter(Boolean);
    await targetDb.batch(statements.map(sql => targetDb.prepare(sql)));
  }
}

async function clearTables(targetDb: D1Database) {
  await targetDb.batch([
    targetDb.prepare('DELETE FROM webhook_events'),
    targetDb.prepare('DELETE FROM email_messages'),
    targetDb.prepare('DELETE FROM email_daily_budget'),
    targetDb.prepare('DELETE FROM alert_rules'),
    targetDb.prepare('DELETE FROM subscribers'),
    targetDb.prepare('DELETE FROM daily_prices'),
  ]);
}

beforeAll(async () => {
  originalNodeFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    // P2-R3-09: Enforce strict URL + method allowlist BEFORE invoking any custom handler so unexpected targets can never be swallowed!
    if (url !== 'https://api.resend.com/emails' || method !== 'POST') {
      unexpectedExternalUrls.push(`${method} ${url}`);
      throw new Error(`Unexpected external fetch blocked by strict allowlist guard: ${method} ${url}`);
    }
    if (activeNodeFetchHandler) {
      return await activeNodeFetchHandler(url, init);
    }
    unexpectedExternalUrls.push(`${method} ${url}`);
    throw new Error(`Unexpected external fetch blocked by whole-file offline guard: ${method} ${url}`);
  }) as typeof fetch;

  const bundle = await build({
    entryPoints: ['worker/index.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    external: ['node:crypto'],
  });
  const script = bundle.outputFiles[0]?.text;
  if (!script) throw new Error('Missing worker bundle');

  const outboundService = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin === 'https://challenges.cloudflare.com' && url.pathname === '/turnstile/v0/siteverify') {
      const form = await request.formData();
      const token = String(form.get('response') ?? '');
      if (turnstileMode === 'fail' || token === 'bad-token') {
        return Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
      }
      if (turnstileMode === 'wrong_host') {
        return Response.json({ success: true, hostname: 'evil.example', action: 'subscribe' });
      }
      if (turnstileMode === 'wrong_action') {
        return Response.json({ success: true, hostname: 'daily-gold.tyler4400.com', action: 'other_action' });
      }
      const action = token === 'manage-token' ? 'manage_link' : 'subscribe';
      return Response.json({ success: true, hostname: 'daily-gold.tyler4400.com', action });
    }

    if (url.origin === 'https://api.resend.com' && url.pathname === '/emails') {
      const idempotencyKey = request.headers.get('idempotency-key') ?? '';
      const body = (await request.json()) as SentEmailRecord['body'];
      if (nextResendBehavior) {
        const custom = nextResendBehavior(idempotencyKey, body);
        if (custom) return custom;
      }
      const existing = sentEmails.find(item => item.idempotencyKey === idempotencyKey);
      if (existing) {
        if (JSON.stringify(existing.body) !== JSON.stringify(body)) {
          return Response.json(
            { name: 'invalid_idempotent_request', message: 'Payload mismatch for idempotency key' },
            { status: 409 },
          );
        }
        return Response.json(
          { id: existing.resendId },
          { status: 200, headers: { 'x-resend-daily-quota': String(sentEmails.length), 'x-resend-monthly-quota': String(sentEmails.length) } },
        );
      }
      const resendId = `re_${crypto.randomUUID()}`;
      sentEmails.push({ idempotencyKey, body, resendId });
      return Response.json(
        { id: resendId },
        { status: 200, headers: { 'x-resend-daily-quota': String(sentEmails.length), 'x-resend-monthly-quota': String(sentEmails.length) } },
      );
    }

    unexpectedExternalUrls.push(request.url);
    throw new Error(`Unexpected external fetch blocked by offline test harness: ${request.url}`);
  };

  const baseOptions = {
    name: 'alerts-test-worker',
    modules: true,
    script,
    compatibilityDate: '2026-09-09',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    serviceBindings: {
      ASSETS: () => new Response('<html>static</html>', { headers: { 'Content-Type': 'text/html' } }),
    },
    outboundService,
  };

  mf = new Miniflare(
    convertV4MiniflareOptions({
      ...baseOptions,
      ratelimits: {
        SUBSCRIBE_LIMITER: { namespace_id: '2901', simple: { limit: 100, period: 60 } },
        ALERT_ACTION_LIMITER: { namespace_id: '2902', simple: { limit: 100, period: 60 } },
      },
      bindings: {
        INGEST_TOKEN,
        ADMIN_TOKEN,
        SIGNING_SECRET,
        RESEND_API_KEY,
        RESEND_WEBHOOK_SECRET,
        TURNSTILE_SECRET_KEY,
        TURNSTILE_SITE_KEY,
        TURNSTILE_ALLOWED_HOSTNAMES: 'daily-gold.tyler4400.com',
        TURNSTILE_TEST_MODE: 'false',
        PUBLIC_BASE_URL: ORIGIN,
        MAIL_FROM: '每日金价 <notification@daily-gold.tyler4400.com>',
        EMAIL_DELIVERY_ENABLED: 'true',
        DAILY_EMAIL_BUDGET_AUTH: '15',
        DAILY_EMAIL_BUDGET_ALERT: '75',
      },
    }),
  );

  previewMf = new Miniflare(
    convertV4MiniflareOptions({
      ...baseOptions,
      bindings: {
        INGEST_TOKEN,
        EMAIL_DELIVERY_ENABLED: 'false',
        TURNSTILE_SITE_KEY,
        TURNSTILE_TEST_MODE: 'true',
      },
    }),
  );

  maintenanceMf = new Miniflare(
    convertV4MiniflareOptions({
      ...baseOptions,
      bindings: {
        INGEST_TOKEN,
        SIGNING_SECRET,
        EMAIL_DELIVERY_ENABLED: 'false',
        PUBLIC_BASE_URL: ORIGIN,
      },
    }),
  );

  strictMf = new Miniflare(
    convertV4MiniflareOptions({
      ...baseOptions,
      ratelimits: {
        SUBSCRIBE_LIMITER: { namespace_id: '2911', simple: { limit: 2, period: 60 } },
        ALERT_ACTION_LIMITER: { namespace_id: '2912', simple: { limit: 50, period: 60 } },
      },
      queueProducers: {
        ALERT_QUEUE: { queueName: 'gold-price-test-alerts' },
      },
      queueConsumers: {
        'gold-price-test-alerts': { maxBatchSize: 2, maxBatchTimeout: 0, maxRetries: 1 },
      },
      bindings: {
        INGEST_TOKEN,
        ADMIN_TOKEN,
        SIGNING_SECRET,
        RESEND_API_KEY,
        RESEND_WEBHOOK_SECRET,
        TURNSTILE_SECRET_KEY,
        TURNSTILE_SITE_KEY,
        TURNSTILE_ALLOWED_HOSTNAMES: 'daily-gold.tyler4400.com',
        TURNSTILE_TEST_MODE: 'false',
        PUBLIC_BASE_URL: ORIGIN,
        MAIL_FROM: '每日金价 <notification@daily-gold.tyler4400.com>',
        EMAIL_DELIVERY_ENABLED: 'true',
        DAILY_EMAIL_BUDGET_AUTH: '15',
        DAILY_EMAIL_BUDGET_ALERT: '75',
      },
    }),
  );

  db = (await mf.getD1Database('DB')) as unknown as D1Database;
  const previewDb = (await previewMf.getD1Database('DB')) as unknown as D1Database;
  maintenanceDb = (await maintenanceMf.getD1Database('DB')) as unknown as D1Database;
  strictDb = (await strictMf.getD1Database('DB')) as unknown as D1Database;

  for (const targetDb of [db, previewDb, maintenanceDb, strictDb]) {
    await applyMigrations(targetDb);
  }
});

beforeEach(async () => {
  sentEmails = [];
  nextResendBehavior = null;
  turnstileMode = 'pass';
  activeNodeFetchHandler = null;
  unexpectedExternalUrls = [];
  await Promise.all([clearTables(db), clearTables(maintenanceDb), clearTables(strictDb)]);
});

afterEach(() => {
  expect(unexpectedExternalUrls).toEqual([]);
});

afterAll(async () => {
  globalThis.fetch = originalNodeFetch;
  await Promise.all([mf?.dispose(), previewMf?.dispose(), maintenanceMf?.dispose(), strictMf?.dispose()]);
});

describe('Preview safety, maintenance mode (P1-08), rate limiting (P2-05), and budget hard clamp (P1-R2-04)', () => {
  it('preview without secrets disables alerts cleanly while keeping market APIs working', async () => {
    const cfgRes = await previewMf.dispatchFetch(`${ORIGIN}/api/alerts/config`);
    expect(cfgRes.status).toBe(200);
    expect(await cfgRes.json()).toEqual({ enabled: false, turnstile_site_key: null, item_key: 'sge_au9999' });

    expect((await postJson('/api/alerts/subscribe', { email: 'a@example.com', lower_price: 600, turnstile_token: 'x' }, {}, previewMf)).status).toBe(503);
    expect((await previewMf.dispatchFetch(`${ORIGIN}/api/latest`)).status).toBe(200);
    expect((await previewMf.dispatchFetch(`${ORIGIN}/alert/confirm`)).headers.get('referrer-policy')).toBe('no-referrer');
    expect((await previewMf.dispatchFetch(`${ORIGIN}/`)).headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');

    expect(getDailyBudgetLimits(buildDirectEnv({ DAILY_EMAIL_BUDGET_AUTH: '999', DAILY_EMAIL_BUDGET_ALERT: '999' }))).toEqual({
      auth: 15,
      alert: 75,
    });
  });

  it('P1-08: maintenance mode blocks new subscriptions but keeps manage, browser unsubscribe, and RFC 8058 working', async () => {
    const nowIso = new Date().toISOString();
    const subId = crypto.randomUUID();
    await maintenanceDb.batch([
      maintenanceDb
        .prepare("INSERT INTO subscribers (id, email, email_normalized, status, subscription_version, created_at, updated_at) VALUES (?1, 'maint@example.com', 'maint@example.com', 'active', 2, ?2, ?2)")
        .bind(subId, nowIso),
      maintenanceDb
        .prepare("INSERT INTO alert_rules (id, subscriber_id, item_key, lower_price, enabled, rule_version, created_at, updated_at) VALUES (?1, ?2, 'sge_au9999', 680, 1, 1, ?3, ?3)")
        .bind(crypto.randomUUID(), subId, nowIso),
    ]);

    expect((await postJson('/api/alerts/subscribe', { email: 'new@example.com', lower_price: 600, turnstile_token: 'ok' }, {}, maintenanceMf)).status).toBe(503);

    const manageToken = await signVersionedToken(SIGNING_SECRET, 'manage', { subscriberId: subId, version: 2, ttlSeconds: 1800 });
    expect((await maintenanceMf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, { method: 'GET', headers: { Authorization: `Bearer ${manageToken}` } })).status).toBe(200);
    expect(
      (
        await maintenanceMf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${manageToken}` },
          body: JSON.stringify({ lower_price: 660, upper_price: null, enabled: false }),
        })
      ).status,
    ).toBe(200);

    const unsubToken = await signVersionedToken(SIGNING_SECRET, 'unsubscribe', { subscriberId: subId, version: 2, ttlSeconds: 3600 });
    expect(
      (
        await maintenanceMf.dispatchFetch(`${ORIGIN}/api/alerts/one-click-unsubscribe?token=${encodeURIComponent(unsubToken)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'List-Unsubscribe=One-Click',
        })
      ).status,
    ).toBe(200);
    expect((await postJson('/api/alerts/unsubscribe', { token: unsubToken }, {}, maintenanceMf)).status).toBe(200);
  });

  it('P2-05: real Miniflare SUBSCRIBE_LIMITER enforces shared 429 limit across subscribe and manage-link', async () => {
    const sharedIp = '198.51.100.77';
    expect((await postJson('/api/alerts/subscribe', { email: 'rl1@example.com', lower_price: 600, turnstile_token: 'ok' }, { 'cf-connecting-ip': sharedIp }, strictMf)).status).toBe(202);
    expect((await postJson('/api/alerts/manage-link', { email: 'rl1@example.com', turnstile_token: 'manage-token' }, { 'cf-connecting-ip': sharedIp }, strictMf)).status).toBe(202);
    expect((await postJson('/api/alerts/subscribe', { email: 'rl2@example.com', lower_price: 600, turnstile_token: 'ok' }, { 'cf-connecting-ip': sharedIp }, strictMf)).status).toBe(429);
  });

  it('enforces exact decimal price parsing, strict lower < upper, and safe email syntax', async () => {
    for (const badBody of [
      { email: 'bad', lower_price: 600, turnstile_token: 'ok' },
      { email: 'Name <a@example.com>', lower_price: 600, turnstile_token: 'ok' },
      { email: 'a@example.com,b@example.com', lower_price: 600, turnstile_token: 'ok' },
      { email: 'a@example.com', turnstile_token: 'ok' },
      { email: 'a@example.com', lower_price: 650.045, turnstile_token: 'ok' },
      { email: 'a@example.com', lower_price: 0.001, turnstile_token: 'ok' },
      { email: 'a@example.com', lower_price: 700, upper_price: 700, turnstile_token: 'ok' },
      { email: 'a@example.com', lower_price: 710, upper_price: 700, turnstile_token: 'ok' },
      { email: 'a@example.com', lower_price: 600, extra: 1, turnstile_token: 'ok' },
    ]) {
      expect((await postJson('/api/alerts/subscribe', badBody)).status).toBe(400);
    }

    turnstileMode = 'wrong_host';
    expect((await postJson('/api/alerts/subscribe', { email: 'a@example.com', lower_price: 600, turnstile_token: 'ok' })).status).toBe(403);
    turnstileMode = 'wrong_action';
    expect((await postJson('/api/alerts/subscribe', { email: 'a@example.com', lower_price: 600, turnstile_token: 'ok' })).status).toBe(403);
    turnstileMode = 'pass';

    const { confirmData } = await subscribeAndConfirm('Alice.Gold+tag@example.com', 650.05, 720.5);
    expect(confirmData.status).toBe('active');
    expect(await db.prepare('SELECT email, email_normalized FROM subscribers').first()).toEqual({
      email: 'Alice.Gold+tag@example.com',
      email_normalized: 'alice.gold+tag@example.com',
    });
  });
});

describe('Auth concurrency (P1-05), auth retry/rollback (P1-09, P1-R2-02, P2-R2-05), and versioned authz (P1-01)', () => {
  it('P1-05: two distinct emails racing the last auth budget slot only send 1 confirm email and keep budget at 15', async () => {
    const todayUtc = utcDay(new Date());
    await db
      .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'auth', 14, ?2)")
      .bind(todayUtc, new Date().toISOString())
      .run();

    const [r1, r2] = await Promise.all([
      postJson('/api/alerts/subscribe', { email: 'distinct1@example.com', lower_price: 640, turnstile_token: 'ok' }),
      postJson('/api/alerts/subscribe', { email: 'distinct2@example.com', lower_price: 630, turnstile_token: 'ok' }),
    ]);
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    await waitForCondition(() => sentEmails.length === 1, 4000, 'single winner confirm email');
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(sentEmails).toHaveLength(1);

    const budget = await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'auth'").bind(todayUtc).first<{ used: number }>();
    expect(budget?.used).toBe(15);

    const winnerEmail = sentEmails[0]!.body.to[0];
    const winnerRule = await db
      .prepare('SELECT r.lower_price FROM alert_rules r JOIN subscribers s ON s.id = r.subscriber_id WHERE s.email = ?1')
      .bind(winnerEmail)
      .first<{ lower_price: number }>();
    expect(sentEmails[0]!.body.text).toContain(winnerRule!.lower_price.toFixed(2));
  });

  it('P2-R2-05 & P1-R2-02: manage mail 401 atomically refunds budget, clears cooldown & day-count; unsubscribing during manage retry stops retry', async () => {
    const { confirmData } = await subscribeAndConfirm('manage-rollback@example.com', 660, null);
    await db.prepare("UPDATE subscribers SET last_auth_mail_at = '2020-01-01T00:00:00.000Z', auth_mail_day_count = 0").run();

    const todayUtc = utcDay(new Date());
    const beforeBudget = (await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'auth'").bind(todayUtc).first<{ used: number }>())?.used ?? 0;

    nextResendBehavior = () => Response.json({ name: 'invalid_api_key', message: 'unauthorized' }, { status: 401 });
    expect((await postJson('/api/alerts/manage-link', { email: 'manage-rollback@example.com', turnstile_token: 'manage-token' })).status).toBe(202);
    await waitForCondition(async () => {
      const row = await db.prepare("SELECT dispatch_status, budget_refunded FROM email_messages WHERE kind = 'manage'").first<{ dispatch_status: string; budget_refunded: number }>();
      return row?.dispatch_status === 'failed' && row?.budget_refunded === 1;
    }, 4000, 'manage 401 atomic rollback');

    const afterBudget = (await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'auth'").bind(todayUtc).first<{ used: number }>())?.used ?? 0;
    expect(afterBudget).toBe(beforeBudget);
    expect(await db.prepare('SELECT last_auth_mail_at, last_auth_message_id, auth_mail_day_count FROM subscribers').first()).toEqual({
      last_auth_mail_at: null,
      last_auth_message_id: null,
      auth_mail_day_count: 0,
    });

    let manageCalls = 0;
    nextResendBehavior = () => {
      manageCalls++;
      return Response.json({ name: 'internal_server_error', message: 'retryable' }, { status: 500 });
    };
    expect((await postJson('/api/alerts/manage-link', { email: 'manage-rollback@example.com', turnstile_token: 'manage-token' })).status).toBe(202);
    await waitForCondition(() => manageCalls === 1, 4000, 'first manage attempt');

    expect((await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, { method: 'DELETE', headers: { Authorization: `Bearer ${confirmData.manage_token}` } })).status).toBe(200);

    await waitForCondition(async () => {
      const row = await db.prepare("SELECT dispatch_status FROM email_messages WHERE kind = 'manage' ORDER BY created_at DESC LIMIT 1").first<{ dispatch_status: string }>();
      return row?.dispatch_status === 'cancelled';
    }, 5000, 'manage retry cancelled after unsubscribe');
    expect(manageCalls).toBe(1);
  });

  it('P1-01: revoked manage token calling PUT or DELETE after re-subscribe returns 401 with zero DB side effects', async () => {
    const { confirmData } = await subscribeAndConfirm('owner@example.com', 660, 720);
    const oldManageToken = confirmData.manage_token;

    await db.prepare("UPDATE subscribers SET last_auth_mail_at = '2020-01-01T00:00:00.000Z'").run();
    expect((await postJson('/api/alerts/subscribe', { email: 'OWNER@example.com', lower_price: 100, upper_price: 999, turnstile_token: 'ok' })).status).toBe(202);
    await waitForCondition(() => sentEmails.length === 2, 4000, 'active resub manage mail');
    const oldUnsubToken = extractFragmentToken(sentEmails[1]!.body.text, '/alert/unsubscribe');

    expect((await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, { method: 'DELETE', headers: { Authorization: `Bearer ${oldManageToken}` } })).status).toBe(200);
    await db.prepare("UPDATE subscribers SET last_auth_mail_at = '2020-01-01T00:00:00.000Z'").run();
    await subscribeAndConfirm('owner@example.com', 700, 760);

    expect((await ingestTodaySge(690, new Date().toISOString())).status).toBe(200);
    const beforeRule = await db.prepare('SELECT lower_price, upper_price, enabled, rule_version FROM alert_rules').first();
    const beforeMsg = await db.prepare("SELECT id, dispatch_status FROM email_messages WHERE kind = 'alert'").first<{ id: string; dispatch_status: string }>();
    expect(beforeMsg?.dispatch_status).toBe('pending');

    expect(
      (
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oldManageToken}` },
          body: JSON.stringify({ lower_price: 500, upper_price: null, enabled: false }),
        })
      ).status,
    ).toBe(401);
    expect((await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, { method: 'DELETE', headers: { Authorization: `Bearer ${oldManageToken}` } })).status).toBe(401);
    expect((await postJson('/api/alerts/unsubscribe', { token: oldUnsubToken })).status).toBe(400);

    expect(await db.prepare('SELECT lower_price, upper_price, enabled, rule_version FROM alert_rules').first()).toEqual(beforeRule);
    expect(await db.prepare("SELECT id, dispatch_status FROM email_messages WHERE kind = 'alert'").first()).toEqual(beforeMsg);
  });

  it('P2-04: RFC 8058 verifies token before parsing body, supports urlencoded/multipart, and rejects >8 KiB multipart with 413', async () => {
    await subscribeAndConfirm('oneclick@example.com', 680, null);
    await db.prepare("UPDATE subscribers SET last_auth_mail_at = '2020-01-01T00:00:00.000Z'").run();
    const prev = sentEmails.length;
    expect((await postJson('/api/alerts/manage-link', { email: 'oneclick@example.com', turnstile_token: 'manage-token' })).status).toBe(202);
    await waitForCondition(() => sentEmails.length > prev, 4000, 'manage link email');
    const unsubToken = extractFragmentToken(sentEmails[sentEmails.length - 1]!.body.text, '/alert/unsubscribe');

    expect(
      (
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/one-click-unsubscribe?token=invalid_token_1234567890`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `List-Unsubscribe=One-Click&pad=${'x'.repeat(12_000)}`,
        })
      ).status,
    ).toBe(400);

    const boundary = '----goldPriceTestBoundary';
    const oversizedMultipart = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="List-Unsubscribe"',
      '',
      'One-Click',
      `--${boundary}`,
      'Content-Disposition: form-data; name="padding"',
      '',
      'a'.repeat(10_000),
      `--${boundary}--`,
      '',
    ].join('\r\n');
    expect(
      (
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/one-click-unsubscribe?token=${encodeURIComponent(unsubToken)}`, {
          method: 'POST',
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
          body: oversizedMultipart,
        })
      ).status,
    ).toBe(413);

    expect((await postJson(`/api/alerts/one-click-unsubscribe?token=${encodeURIComponent(unsubToken)}`, {})).status).toBe(415);

    expect(
      (
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/one-click-unsubscribe?token=${encodeURIComponent(unsubToken)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'List-Unsubscribe=One-Click',
        })
      ).status,
    ).toBe(200);

    const validMultipart = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="List-Unsubscribe"',
      '',
      'One-Click',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    expect(
      (
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/one-click-unsubscribe?token=${encodeURIComponent(unsubToken)}`, {
          method: 'POST',
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
          body: validMultipart,
        })
      ).status,
    ).toBe(200);
  });
});

describe('R2 Core Fixes: unknown-outcome slot lock (P1-R2-01), post-unsubscribe stop (P1-R2-02), direct PUT re-eval (P1-R2-03), cross-UTC hard cap & Cron safety (P1-R2-04..05, P2-R2-01..06)', () => {
  it('P1-R2-01: timeout -> 401 failed (provider_attempted=1) still locks daily slot across rule edit, matches Admin dry_run, and reconciles late delivered webhook', async () => {
    const { confirmData } = await subscribeAndConfirm('p1r201@example.com', 700, null);
    const now = new Date();
    const today = shanghaiDate(now);
    expect((await ingestTodaySge(695, now.toISOString())).status).toBe(200);
    const v1 = await db.prepare("SELECT id, tag_id FROM email_messages WHERE kind = 'alert'").first<{ id: string; tag_id: string }>();

    await withNodeFetchHandler(
      async () => {
        const err = new Error('timeout');
        err.name = 'AbortError';
        throw err;
      },
      async () => {
        expect((await processAlertMessage(buildDirectEnv(), v1!.id, now)).action).toBe('retry');
      },
    );

    const afterBackoff = new Date(now.getTime() + 60_000);
    await withNodeFetchHandler(
      async () => Response.json({ name: 'invalid_api_key', message: 'bad key' }, { status: 401 }),
      async () => {
        expect(await processAlertMessage(buildDirectEnv(), v1!.id, afterBackoff)).toEqual({ action: 'ack', reason: 'invalid_api_key' });
      },
    );
    expect(await db.prepare('SELECT dispatch_status, provider_attempted, budget_refunded FROM email_messages WHERE id = ?1').bind(v1!.id).first()).toEqual({
      dispatch_status: 'failed',
      provider_attempted: 1,
      budget_refunded: 0,
    });

    expect(
      (
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${confirmData.manage_token}` },
          body: JSON.stringify({ lower_price: 720, upper_price: null, enabled: true }),
        })
      ).status,
    ).toBe(200);
    expect((await ingestTodaySge(690, new Date(now.getTime() + 1000).toISOString())).status).toBe(200);
    expect((await db.prepare("SELECT COUNT(*) AS c FROM email_messages WHERE kind = 'alert'").first<{ c: number }>())?.c).toBe(1);

    const dryRes = await postJson('/api/admin/alerts/run', { mode: 'evaluate_today', dry_run: true }, { Authorization: `Bearer ${ADMIN_TOKEN}` });
    expect(await dryRes.json()).toMatchObject({ eligible_rules: 1, already_queued: 1, would_create: 0, created: 0 });
    const realRes = await postJson('/api/admin/alerts/run', { mode: 'evaluate_today', dry_run: false }, { Authorization: `Bearer ${ADMIN_TOKEN}` });
    expect(await realRes.json()).toMatchObject({ created: 0 });

    const nowSec = Math.floor(Date.now() / 1000);
    const deliveredBody = JSON.stringify({
      type: 'email.delivered',
      created_at: new Date().toISOString(),
      data: { email_id: 're_late_p1r201', tags: [{ name: 'msg_id', value: v1!.tag_id }] },
    });
    const whRes = await mf.dispatchFetch(`${ORIGIN}/api/webhooks/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...signSvix('svix_late_p1r201', nowSec, deliveredBody) },
      body: deliveredBody,
    });
    expect(whRes.status).toBe(200);
    expect(await whRes.json()).toEqual({ ok: true, duplicate: false, applied: true });
    expect(await db.prepare('SELECT dispatch_status, resend_email_id FROM email_messages WHERE id = ?1').bind(v1!.id).first()).toEqual({
      dispatch_status: 'accepted',
      resend_email_id: 're_late_p1r201',
    });
    expect((await db.prepare('SELECT last_notified_date FROM alert_rules').first<{ last_notified_date: string | null }>())?.last_notified_date).toBe(today);
  });

  it('P1-R2-02: after timeout, unsubscribing immediately blocks retry with 0 Resend calls while locking slot for late webhook', async () => {
    const { confirmData } = await subscribeAndConfirm('p1r202@example.com', 700, null);
    const now = new Date();
    expect((await ingestTodaySge(695, now.toISOString())).status).toBe(200);
    const v1 = await db.prepare("SELECT id FROM email_messages WHERE kind = 'alert'").first<{ id: string }>();

    await withNodeFetchHandler(
      async () => {
        const err = new Error('timeout');
        err.name = 'AbortError';
        throw err;
      },
      async () => {
        expect((await processAlertMessage(buildDirectEnv(), v1!.id, now)).action).toBe('retry');
      },
    );

    expect((await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, { method: 'DELETE', headers: { Authorization: `Bearer ${confirmData.manage_token}` } })).status).toBe(200);

    let resendCalls = 0;
    const afterBackoff = new Date(now.getTime() + 60_000);
    await withNodeFetchHandler(
      async () => {
        resendCalls++;
        return Response.json({ id: 'should_never_send' }, { status: 200 });
      },
      async () => {
        expect(await processAlertMessage(buildDirectEnv(), v1!.id, afterBackoff)).toEqual({
          action: 'ack',
          reason: 'eligibility_changed_after_attempt',
        });
      },
    );
    expect(resendCalls).toBe(0);
    expect(await db.prepare('SELECT dispatch_status, provider_attempted, budget_refunded FROM email_messages WHERE id = ?1').bind(v1!.id).first()).toEqual({
      dispatch_status: 'cancelled',
      provider_attempted: 1,
      budget_refunded: 0,
    });
  });

  it('P1-R2-03: direct PUT on normal pending v1 atomically cancels v1 and creates v2 outbox for today without affecting other rules', async () => {
    const { confirmData } = await subscribeAndConfirm('p1r203@example.com', 700, null);
    await subscribeAndConfirm('unrelated@example.com', 700, null);
    const now = new Date();
    expect((await ingestTodaySge(690, now.toISOString())).status).toBe(200);

    await db
      .prepare("DELETE FROM email_messages WHERE kind = 'alert' AND subscriber_id = (SELECT id FROM subscribers WHERE email = 'unrelated@example.com')")
      .run();

    expect(
      (
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${confirmData.manage_token}` },
          body: JSON.stringify({ lower_price: 720, upper_price: null, enabled: true }),
        })
      ).status,
    ).toBe(200);

    const rows = await db
      .prepare("SELECT id, dispatch_status FROM email_messages WHERE kind = 'alert' ORDER BY id ASC")
      .all<{ id: string; dispatch_status: string }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results[0]?.id).toContain('/v2-1');
    expect(rows.results[0]?.dispatch_status).toBe('cancelled');
    expect(rows.results[1]?.id).toContain('/v2-2');
    expect(rows.results[1]?.dispatch_status).toBe('pending');
  });

  it('P1-R2-04, P1-R2-05, P2-R2-01..03: cross-UTC-day retry respects hard budget cap, unreserved exhausted never refunds, Cron avoids unique collision across versions, and 429x3+exhausted recovers on Day 2', async () => {
    const { confirmData: u1Confirm } = await subscribeAndConfirm('utc1@example.com', 700, null);
    await subscribeAndConfirm('utc2@example.com', 700, null);
    await subscribeAndConfirm('utc3@example.com', 700, null);

    const utcDay1 = new Date('2026-06-10T23:59:55.000Z');
    const utcDay2 = new Date('2026-06-11T00:05:00.000Z');
    const shDay = shanghaiDate(utcDay1);

    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(shDay, utcDay1.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      {
        date: shDay,
        item_key: 'sge_au9999',
        price: 690,
        unit: 'CNY/g',
        source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml',
        fetched_at: utcDay1.toISOString(),
      },
      shDay,
      utcDay1.toISOString(),
    ).run();

    const rows = (
      await db
        .prepare("SELECT m.id, s.email FROM email_messages m JOIN subscribers s ON s.id = m.subscriber_id WHERE m.kind = 'alert' ORDER BY s.email ASC")
        .all<{ id: string; email: string }>()
    ).results;
    expect(rows).toHaveLength(3);
    const id1 = rows[0]!.id;
    const id2 = rows[1]!.id;
    const id3 = rows[2]!.id;

    const envLimit1 = buildDirectEnv({ DAILY_EMAIL_BUDGET_ALERT: '1' });

    await withNodeFetchHandler(
      async () => {
        const err = new Error('timeout');
        err.name = 'AbortError';
        throw err;
      },
      async () => {
        expect((await processAlertMessage(envLimit1, id2, utcDay1)).action).toBe('retry');
      },
    );

    expect((await processAlertMessage(envLimit1, id1, utcDay1)).reason).toBe('budget_exhausted');
    expect(await db.prepare('SELECT budget_reserved, exhausted_utc_day, attempt_count FROM email_messages WHERE id = ?1').bind(id1).first()).toEqual({
      budget_reserved: 0,
      exhausted_utc_day: '2026-06-10',
      attempt_count: 0,
    });

    expect(
      (
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${u1Confirm.manage_token}` },
          body: JSON.stringify({ lower_price: 720, upper_price: null, enabled: true }),
        })
      ).status,
    ).toBe(200);
    await buildAlertOutboxStatement(
      db,
      {
        date: shDay,
        item_key: 'sge_au9999',
        price: 690,
        unit: 'CNY/g',
        source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml',
        fetched_at: utcDay1.toISOString(),
      },
      shDay,
      utcDay1.toISOString(),
    ).run();
    const u1V2 = await db
      .prepare("SELECT id FROM email_messages WHERE kind = 'alert' AND id LIKE '%/v2-2'")
      .first<{ id: string }>();
    expect(u1V2).toBeTruthy();
    expect((await processAlertMessage(envLimit1, u1V2!.id, utcDay1)).reason).toBe('budget_exhausted');

    await db.prepare('UPDATE email_messages SET attempt_count = 3 WHERE id = ?1').bind(id3).run();
    expect((await processAlertMessage(envLimit1, id3, utcDay1)).reason).toBe('budget_exhausted');
    expect((await db.prepare('SELECT attempt_count FROM email_messages WHERE id = ?1').bind(id3).first<{ attempt_count: number }>())?.attempt_count).toBe(3);

    expect(await refundUnattemptedMessageBudget(db, id1)).toBe(false);
    expect((await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = '2026-06-10' AND bucket = 'alert'").first<{ used: number }>())?.used).toBe(1);

    const recovery = await runScheduledRecovery(envLimit1, utcDay2);
    expect(recovery.refreshedBudgetExhausted).toBe(2);
    expect(recovery.enqueued).toBe(3);
    expect((await db.prepare('SELECT dispatch_status FROM email_messages WHERE id = ?1').bind(id1).first<{ dispatch_status: string }>())?.dispatch_status).toBe('cancelled');

    let day2Sent = 0;
    await withNodeFetchHandler(
      async (url) => {
        if (url === 'https://api.resend.com/emails') {
          day2Sent++;
          return Response.json({ id: `re_day2_${day2Sent}` }, { status: 200 });
        }
        throw new Error(`Unexpected ${url}`);
      },
      async () => {
        expect(await processAlertMessage(envLimit1, id2, utcDay2)).toEqual({ action: 'ack', reason: 'accepted' });
        expect((await processAlertMessage(envLimit1, id3, utcDay2)).reason).toBe('budget_exhausted');
      },
    );
    expect(day2Sent).toBe(1);
    expect((await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = '2026-06-11' AND bucket = 'alert'").first<{ used: number }>())?.used).toBe(1);

    // P1-04: Verify live-lease duplicate ACK and conditional DLQ handling via handleAlertQueueBatch.
    const liveLeaseUntil = new Date(utcDay2.getTime() + 50_000).toISOString();
    await db
      .prepare("UPDATE email_messages SET dispatch_status = 'sending', lease_id = 'active-lease', lease_until = ?1, attempt_count = 1 WHERE id = ?2")
      .bind(liveLeaseUntil, id3)
      .run();
    expect(await processAlertMessage(envLimit1, id3, utcDay2)).toEqual({ action: 'ack', reason: 'lease_active_elsewhere' });

    const dlqLive = createFakeBatch('gold-price-alerts-dlq', [id3]);
    await handleAlertQueueBatch(dlqLive.batch, envLimit1, { now: utcDay2 });
    expect((await db.prepare('SELECT dispatch_status FROM email_messages WHERE id = ?1').bind(id3).first<{ dispatch_status: string }>())?.dispatch_status).toBe('sending');

    await db.prepare("UPDATE email_messages SET lease_until = '2020-01-01T00:00:00.000Z', attempt_count = 1 WHERE id = ?1").bind(id3).run();
    const dlqRecover = createFakeBatch('gold-price-alerts-dlq', [id3]);
    await handleAlertQueueBatch(dlqRecover.batch, envLimit1, { now: utcDay2 });
    expect((await db.prepare('SELECT dispatch_status FROM email_messages WHERE id = ?1').bind(id3).first<{ dispatch_status: string }>())?.dispatch_status).toBe('pending');

    await db.prepare('UPDATE email_messages SET attempt_count = 4 WHERE id = ?1').bind(id3).run();
    const dlqDead = createFakeBatch('gold-price-alerts-dlq', [id3]);
    await handleAlertQueueBatch(dlqDead.batch, envLimit1, { now: utcDay2 });
    expect((await db.prepare('SELECT dispatch_status FROM email_messages WHERE id = ?1').bind(id3).first<{ dispatch_status: string }>())?.dispatch_status).toBe('dead_letter');
  });

  it('P2-R2-06: signing key rotation uses SIGNING_SECRET_PREVIOUS to preserve byte-identical retry payload, or halts retry if unavailable; unknown templateVersion fails cleanly', async () => {
    await subscribeAndConfirm('rotate@example.com', 700, null);
    const now = new Date();
    expect((await ingestTodaySge(690, now.toISOString())).status).toBe(200);
    const task = await db.prepare("SELECT id FROM email_messages WHERE kind = 'alert'").first<{ id: string }>();

    const seenBodies: string[] = [];
    await withNodeFetchHandler(
      async (url, init) => {
        if (url === 'https://api.resend.com/emails') {
          seenBodies.push(String(init?.body ?? ''));
          if (seenBodies.length === 1) {
            return Response.json({ name: 'internal_server_error', message: 'boom' }, { status: 500 });
          }
          return Response.json({ id: 're_rotated_ok' }, { status: 200 });
        }
        throw new Error(`Unexpected ${url}`);
      },
      async () => {
        expect((await processAlertMessage(buildDirectEnv(), task!.id, now)).action).toBe('retry');
        const t2 = new Date(now.getTime() + 60_000);

        const rotatedWithPrev = buildDirectEnv({
          SIGNING_SECRET: SIGNING_SECRET_NEXT,
          SIGNING_SECRET_PREVIOUS: SIGNING_SECRET,
        });
        expect(await processAlertMessage(rotatedWithPrev, task!.id, t2)).toEqual({ action: 'ack', reason: 'accepted' });
        expect(seenBodies).toHaveLength(2);
        expect(seenBodies[0]).toBe(seenBodies[1]);

        const parsed = JSON.parse(seenBodies[1]!) as SentEmailRecord['body'];
        expect(extractOneClickUrl(parsed.headers)).toContain(`${ORIGIN}/api/alerts/one-click-unsubscribe?token=`);
      },
    );

    await db
      .prepare("UPDATE email_messages SET dispatch_status = 'pending', next_attempt_at = NULL, attempt_count = 1 WHERE id = ?1")
      .bind(task!.id)
      .run();
    await db.prepare('UPDATE alert_rules SET last_notified_date = NULL').run();
    const rotatedWithoutPrev = buildDirectEnv({ SIGNING_SECRET: SIGNING_SECRET_NEXT });
    const resNoPrev = await processAlertMessage(rotatedWithoutPrev, task!.id, new Date(now.getTime() + 120_000));
    expect(resNoPrev).toEqual({ action: 'ack', reason: 'signing_key_rotated_after_attempt' });
    expect(await db.prepare('SELECT dispatch_status, provider_attempted FROM email_messages WHERE id = ?1').bind(task!.id).first()).toEqual({
      dispatch_status: 'failed',
      provider_attempted: 1,
    });

    await db
      .prepare("UPDATE email_messages SET dispatch_status = 'pending', provider_attempted = 0, payload_json = json_set(payload_json, '$.templateVersion', 99) WHERE id = ?1")
      .bind(task!.id)
      .run();
    const badTpl = await processAlertMessage(buildDirectEnv(), task!.id, new Date(now.getTime() + 180_000));
    expect(badTpl).toEqual({ action: 'ack', reason: 'unsupported_template_version' });
  });

  it('end-to-end real Miniflare Queue verifies final persisted D1 state (accepted, last_notified_date, budget, cleared lease)', async () => {
    await subscribeAndConfirm('queue-e2e@example.com', 700, null, strictMf);
    const now = new Date();
    const today = shanghaiDate(now);
    const todayUtc = utcDay(now);
    expect((await ingestTodaySge(688, now.toISOString(), strictMf)).status).toBe(200);

    await waitForCondition(async () => {
      const msg = await strictDb
        .prepare("SELECT dispatch_status, lease_id, resend_email_id FROM email_messages WHERE kind = 'alert'")
        .first<{ dispatch_status: string; lease_id: string | null; resend_email_id: string | null }>();
      return msg?.dispatch_status === 'accepted' && msg.lease_id === null && Boolean(msg.resend_email_id);
    }, 5000, 'real Miniflare queue D1 accepted state');

    expect((await strictDb.prepare('SELECT last_notified_date FROM alert_rules').first<{ last_notified_date: string | null }>())?.last_notified_date).toBe(today);
    expect(
      (await strictDb.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert'").bind(todayUtc).first<{ used: number }>())?.used,
    ).toBe(1);

    const env = buildDirectEnv();
    const emptyBatch = createFakeBatch('gold-price-alerts', []);
    await workerDefault.queue(emptyBatch.batch, env);
    await workerDefault.scheduled({ cron: '*/10 * * * *', scheduledTime: now.getTime() } as ScheduledController, env);
  });
});

describe('Webhook starvation/ordering (P1-R2-06, P2-R2-04) and Admin whitespace guard (P2-R2-07)', () => {
  it('P1-R2-06: 55 unmatchable orphan webhook events do NOT starve event #56 in Cron sweep, and old orphans are pruned', async () => {
    await subscribeAndConfirm('starve@example.com', 700, null);
    const msg = await db.prepare("SELECT id, resend_email_id FROM email_messages WHERE kind = 'confirm'").first<{ id: string; resend_email_id: string }>();
    const now = new Date();

    const oldTime = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000).toISOString();
    const recentTime = new Date(now.getTime() - 60_000).toISOString();
    const orphanStmts = Array.from({ length: 55 }, (_, idx) =>
      db
        .prepare("INSERT INTO webhook_events (svix_id, event_type, resend_email_id, applied, received_at) VALUES (?1, 'email.delivered', ?2, 0, ?3)")
        .bind(`orphan_${idx}`, `re_nonexistent_${idx}`, idx < 5 ? oldTime : recentTime),
    );
    await db.batch([
      ...orphanStmts,
      db
        .prepare("INSERT INTO webhook_events (svix_id, event_type, resend_email_id, applied, received_at) VALUES ('real_complaint_56', 'email.complained', ?1, 0, ?2)")
        .bind(msg!.resend_email_id, now.toISOString()),
    ]);

    const summary = await runScheduledRecovery(buildDirectEnv(), now);
    expect(summary.reconciledWebhooks).toBe(1);
    expect(summary.prunedWebhooks).toBe(5);
    expect(await db.prepare('SELECT status, suppressed_reason FROM subscribers').first()).toEqual({
      status: 'unsubscribed',
      suppressed_reason: 'complained',
    });
  });

  it('P2-R2-04: out-of-order older email.delivered across distinct emails never resets newer transient bounce streak', async () => {
    await subscribeAndConfirm('ooo@example.com', 700, null);
    const sub = await db.prepare('SELECT id, subscription_version FROM subscribers').first<{ id: string; subscription_version: number }>();
    const nowIso = new Date().toISOString();

    await db.batch(
      ['m1', 'm2', 'm3', 'm4'].map(k =>
        db
          .prepare("INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, resend_email_id, created_at, updated_at) VALUES (?1, ?2, 'alert', ?3, ?4, 'accepted', 1, ?5, ?6, ?6)")
          .bind(`alert/${k}`, `tag_${k}`, sub!.id, sub!.subscription_version, `re_${k}`, nowIso),
      ),
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const sendWh = async (svixId: string, bodyObj: unknown) => {
      const raw = JSON.stringify(bodyObj);
      const res = await mf.dispatchFetch(`${ORIGIN}/api/webhooks/resend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signSvix(svixId, nowSec, raw) },
        body: raw,
      });
      expect(res.status).toBe(200);
    };

    await sendWh('wh_t2', { type: 'email.bounced', created_at: '2026-06-10T12:02:00.000Z', data: { email_id: 're_m2', bounce: { type: 'Transient' } } });
    await sendWh('wh_t3', { type: 'email.bounced', created_at: '2026-06-10T12:03:00.000Z', data: { email_id: 're_m3', bounce: { type: 'Transient' } } });
    await sendWh('wh_t1', { type: 'email.delivered', created_at: '2026-06-10T12:01:00.000Z', data: { email_id: 're_m1' } });

    expect((await db.prepare('SELECT transient_bounce_count FROM subscribers').first<{ transient_bounce_count: number }>())?.transient_bounce_count).toBe(2);

    await sendWh('wh_t4', { type: 'email.bounced', created_at: '2026-06-10T12:04:00.000Z', data: { email_id: 're_m4', bounce: { type: 'Transient' } } });
    expect(await db.prepare('SELECT status, suppressed_reason, transient_bounce_count FROM subscribers').first()).toEqual({
      status: 'active',
      suppressed_reason: null,
      transient_bounce_count: 3,
    });
    expect((await db.prepare('SELECT enabled FROM alert_rules').first<{ enabled: number }>())?.enabled).toBe(0);

    await sendWh('wh_sup', { type: 'email.suppressed', created_at: '2026-06-10T12:05:00.000Z', data: { email_id: 're_m4' } });
    expect(await db.prepare('SELECT status, suppressed_reason FROM subscribers').first()).toEqual({
      status: 'unsubscribed',
      suppressed_reason: 'suppressed',
    });
  });

  it('P2-R2-07 & P2-R3-06: admin rejects whitespace and UTF-8 BOM-only non-JSON with 415 and JSON with 400', async () => {
    const wsText = await mf.dispatchFetch(`${ORIGIN}/api/admin/alerts/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'text/plain' },
      body: '  ',
    });
    expect(wsText.status).toBe(415);

    const wsJson = await mf.dispatchFetch(`${ORIGIN}/api/admin/alerts/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: '  ',
    });
    expect(wsJson.status).toBe(400);

    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const bomText = await mf.dispatchFetch(`${ORIGIN}/api/admin/alerts/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'text/plain' },
      body: bom,
    });
    expect(bomText.status).toBe(415);

    const bomJson = await mf.dispatchFetch(`${ORIGIN}/api/admin/alerts/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: bom,
    });
    expect(bomJson.status).toBe(400);
  });
});

describe('R3 Convergence Fault Replays (P1-R3-01..04, P2-R3-01..12)', () => {
  it('P1-R3-01: mid-await UTC and Shanghai midnight rollovers never exceed UTC hard cap or Shanghai once-per-day rule', async () => {
    await subscribeAndConfirm('mid-utc1@example.com', 700, null);
    await subscribeAndConfirm('mid-utc2@example.com', 700, null);

    const tBeforeUtc = new Date('2026-06-10T23:59:59.980Z');
    const tAfterUtc = new Date('2026-06-11T00:00:00.020Z');
    const shDay = shanghaiDate(tBeforeUtc);

    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(shDay, tBeforeUtc.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: shDay, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: tBeforeUtc.toISOString() },
      shDay,
      tBeforeUtc.toISOString(),
    ).run();

    const rows = (
      await db
        .prepare("SELECT m.id, s.email FROM email_messages m JOIN subscribers s ON s.id = m.subscriber_id WHERE m.kind = 'alert' ORDER BY s.email ASC")
        .all<{ id: string; email: string }>()
    ).results;
    const id1 = rows[0]!.id;
    const id2 = rows[1]!.id;

    // Advance mock clock across UTC midnight RIGHT DURING the pre-send D1 batch await!
    let mockNow = tBeforeUtc;
    let batchCount = 0;
    const wrappedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'batch') {
          return async (stmts: Parameters<D1Database['batch']>[0]) => {
            batchCount++;
            const res = await target.batch(stmts);
            if (batchCount === 1) mockNow = tAfterUtc;
            return res;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    let day2Sent = 0;
    const envLimit1 = buildDirectEnv({ DB: wrappedDb, DAILY_EMAIL_BUDGET_ALERT: '1' });
    await withNodeFetchHandler(
      async () => {
        day2Sent++;
        return Response.json({ id: `re_roll_${day2Sent}` }, { status: 200 });
      },
      async () => {
        expect(await processAlertMessage(envLimit1, id1, () => mockNow)).toEqual({ action: 'ack', reason: 'accepted' });
        // Second alert on Day 2 MUST hit budget_exhausted (Day 2 hard cap strictly 1, NEVER 2!).
        expect((await processAlertMessage(buildDirectEnv({ DAILY_EMAIL_BUDGET_ALERT: '1' }), id2, () => tAfterUtc)).reason).toBe('budget_exhausted');
      },
    );
    expect(day2Sent).toBe(1);
    expect((await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = '2026-06-11' AND bucket = 'alert'").first<{ used: number }>())?.used).toBe(1);

    // Now test Shanghai midnight rollover mid-await: 2026-06-10T15:59:59.980Z (23:59:59.980 CST) -> 16:00:00.025Z (next CST day).
    await clearTables(db);
    await subscribeAndConfirm('mid-sh@example.com', 700, null);
    const tBeforeSh = new Date('2026-06-10T15:59:59.980Z');
    const tAfterSh = new Date('2026-06-10T16:00:00.025Z');
    const shDayOld = shanghaiDate(tBeforeSh);
    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(shDayOld, tBeforeSh.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: shDayOld, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: tBeforeSh.toISOString() },
      shDayOld,
      tBeforeSh.toISOString(),
    ).run();
    const shTask = await db.prepare("SELECT id FROM email_messages WHERE kind = 'alert'").first<{ id: string }>();

    let shClock = tBeforeSh;
    let shBatchCount = 0;
    const shDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'batch') {
          return async (stmts: Parameters<D1Database['batch']>[0]) => {
            shBatchCount++;
            const res = await target.batch(stmts);
            if (shBatchCount === 1) shClock = tAfterSh;
            return res;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    let shSends = 0;
    await withNodeFetchHandler(
      async () => {
        shSends++;
        return Response.json({ id: 'should_not_send_after_sh_midnight' }, { status: 200 });
      },
      async () => {
        expect(await processAlertMessage(buildDirectEnv({ DB: shDb }), shTask!.id, () => shClock)).toEqual({
          action: 'ack',
          reason: 'date_expired',
        });
      },
    );
    expect(shSends).toBe(0);
    expect((await db.prepare('SELECT dispatch_status, provider_attempted FROM email_messages WHERE id = ?1').bind(shTask!.id).first())).toEqual({
      dispatch_status: 'expired',
      provider_attempted: 0,
    });
  });

  it('P1-R3-02 & P2-R3-01: auth atomic gate stops cross-UTC retry on unsubscribe, short-circuits on webhook acceptance, and enforces per-email 5/day limit', async () => {
    const { confirmData } = await subscribeAndConfirm('auth-gate@example.com', 700, null);
    const sub = await db.prepare('SELECT id, subscription_version FROM subscribers').first<{ id: string; subscription_version: number }>();

    // Seed a manage message on UTC Day 1; simulate 429 on Day 1, then unsubscribe BEFORE Day 2 retry -> 0 Day 2 sends!
    const day1 = new Date('2026-06-10T23:59:59.000Z');
    const day2 = new Date('2026-06-11T00:00:05.000Z');
    await db.batch([
      db.prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES ('2026-06-10', 'auth', 1, ?1)").bind(day1.toISOString()),
      db
        .prepare("INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, attempt_count, budget_utc_day, budget_bucket, budget_reserved, created_at, updated_at) VALUES ('manage/r3-1', 'tag-r3-1', 'manage', ?1, ?2, 'sending', 0, 1, '2026-06-10', 'auth', 1, ?3, ?3)")
        .bind(sub!.id, sub!.subscription_version, day1.toISOString()),
      db
        .prepare("UPDATE subscribers SET last_auth_mail_at = ?1, last_auth_message_id = 'manage/r3-1', auth_mail_day = '2026-06-10', auth_mail_day_count = 1 WHERE id = ?2")
        .bind(day1.toISOString(), sub!.id),
    ]);

    let authClock = day1;
    let calls = 0;
    await withNodeFetchHandler(
      async () => {
        calls++;
        authClock = day2;
        // User unsubscribes immediately after attempt 1 gets 429!
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${confirmData.manage_token}` },
        });
        return Response.json({ name: 'rate_limit_exceeded', message: 'slow down' }, { status: 429 });
      },
      async () => {
        await deliverAuthMail(buildDirectEnv(), {
          messageId: 'manage/r3-1',
          tagId: 'tag-r3-1',
          kind: 'manage',
          to: 'auth-gate@example.com',
          subject: 's',
          html: '<p>h</p>',
          text: 't',
          subscriberId: sub!.id,
          subscriptionVersion: sub!.subscription_version,
          initialUtcDay: '2026-06-10',
          clock: () => authClock,
          retryDelaysMs: [10],
        });
      },
    );
    expect(calls).toBe(1);
    expect((await db.prepare("SELECT dispatch_status FROM email_messages WHERE id = 'manage/r3-1'").first<{ dispatch_status: string }>())?.dispatch_status).toBe('cancelled');
    expect((await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = '2026-06-11' AND bucket = 'auth'").first<{ used: number }>())?.used ?? 0).toBe(0);

    // Sub-case: Webhook accepts message during retry delay -> gate returns already_accepted with 0 second sends & 0 Day 2 budget!
    await clearTables(db);
    await subscribeAndConfirm('auth-wh-acc@example.com', 700, null);
    const subWh = await db.prepare('SELECT id, subscription_version FROM subscribers').first<{ id: string; subscription_version: number }>();
    await db.batch([
      db.prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES ('2026-06-10', 'auth', 1, ?1)").bind(day1.toISOString()),
      db
        .prepare("INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, attempt_count, budget_utc_day, budget_bucket, budget_reserved, created_at, updated_at) VALUES ('manage/r3-wh', 'tag-r3-wh', 'manage', ?1, ?2, 'sending', 0, 1, '2026-06-10', 'auth', 1, ?3, ?3)")
        .bind(subWh!.id, subWh!.subscription_version, day1.toISOString()),
    ]);
    let whCalls = 0;
    let whClock = day1;
    await withNodeFetchHandler(
      async () => {
        whCalls++;
        whClock = day2;
        // Simulate fast webhook marking message 'accepted' during retry delay!
        await db.prepare("UPDATE email_messages SET dispatch_status = 'accepted', resend_email_id = 're_fast_wh' WHERE id = 'manage/r3-wh'").run();
        return Response.json({ name: 'internal_server_error', message: 'timeout' }, { status: 500 });
      },
      async () => {
        await deliverAuthMail(buildDirectEnv(), {
          messageId: 'manage/r3-wh',
          tagId: 'tag-r3-wh',
          kind: 'manage',
          to: 'auth-wh-acc@example.com',
          subject: 's',
          html: '<p>h</p>',
          text: 't',
          subscriberId: subWh!.id,
          subscriptionVersion: subWh!.subscription_version,
          initialUtcDay: '2026-06-10',
          clock: () => whClock,
          retryDelaysMs: [10],
        });
      },
    );
    expect(whCalls).toBe(1);
    expect((await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = '2026-06-11' AND bucket = 'auth'").first<{ used: number }>())?.used ?? 0).toBe(0);

    // P2-R3-01: Cross-UTC retry respects per-email 5/UTC day limit on Day 2!
    await clearTables(db);
    await subscribeAndConfirm('auth-5day@example.com', 700, null);
    const sub2 = await db.prepare('SELECT id, subscription_version FROM subscribers').first<{ id: string; subscription_version: number }>();
    await db.batch([
      db.prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES ('2026-06-10', 'auth', 1, ?1)").bind(day1.toISOString()),
      db
        .prepare("INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, attempt_count, budget_utc_day, budget_bucket, budget_reserved, created_at, updated_at) VALUES ('manage/r3-5day', 'tag-r3-5day', 'manage', ?1, ?2, 'sending', 0, 1, '2026-06-10', 'auth', 1, ?3, ?3)")
        .bind(sub2!.id, sub2!.subscription_version, day1.toISOString()),
      db
        .prepare("UPDATE subscribers SET auth_mail_day = '2026-06-11', auth_mail_day_count = 5, last_auth_message_id = 'manage/r3-5day' WHERE id = ?1")
        .bind(sub2!.id),
    ]);

    let calls2 = 0;
    let clock2 = day1;
    await withNodeFetchHandler(
      async () => {
        calls2++;
        clock2 = day2;
        return Response.json({ name: 'rate_limit_exceeded', message: 'slow down' }, { status: 429 });
      },
      async () => {
        await deliverAuthMail(buildDirectEnv(), {
          messageId: 'manage/r3-5day',
          tagId: 'tag-r3-5day',
          kind: 'manage',
          to: 'auth-5day@example.com',
          subject: 's',
          html: '<p>h</p>',
          text: 't',
          subscriberId: sub2!.id,
          subscriptionVersion: sub2!.subscription_version,
          initialUtcDay: '2026-06-10',
          clock: () => clock2,
          retryDelaysMs: [10],
        });
      },
    );
    expect(calls2).toBe(1);
    expect((await db.prepare("SELECT dispatch_status FROM email_messages WHERE id = 'manage/r3-5day'").first<{ dispatch_status: string }>())?.dispatch_status).toBe('budget_exhausted');
  });

  it('P1-R3-03: PUT racing unattempted sending (with full budget) AND PUT during in-flight 401 fetch both produce v2 without losing today alert', async () => {
    const { confirmData } = await subscribeAndConfirm('p1r303@example.com', 700, null);
    const now = new Date();
    const todayUtc = utcDay(now);
    expect((await ingestTodaySge(690, now.toISOString())).status).toBe(200);
    const v1 = await db.prepare("SELECT id FROM email_messages WHERE kind = 'alert'").first<{ id: string }>();

    // Path 1: v1 is 'sending' (provider_attempted = 0) AND today's alert budget is full (1/1).
    await db.batch([
      db
        .prepare("UPDATE email_messages SET dispatch_status = 'sending', lease_id = 'in-flight-lease', lease_until = ?1, provider_attempted = 0 WHERE id = ?2")
        .bind(new Date(now.getTime() + 50_000).toISOString(), v1!.id),
      db
        .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'alert', 1, ?2) ON CONFLICT DO UPDATE SET used = 1")
        .bind(todayUtc, now.toISOString()),
    ]);

    // User calls PUT raising lower to 720 -> atomically cancels unattempted sending v1 (revoking lease!) AND inserts v2 pending!
    expect(
      (
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${confirmData.manage_token}` },
          body: JSON.stringify({ lower_price: 720, upper_price: null, enabled: true }),
        })
      ).status,
    ).toBe(200);

    const rowsAfterPath1 = (
      await db.prepare("SELECT id, dispatch_status, lease_id FROM email_messages WHERE kind = 'alert' ORDER BY id ASC").all<{ id: string; dispatch_status: string; lease_id: string | null }>()
    ).results;
    expect(rowsAfterPath1).toEqual([
      { id: v1!.id, dispatch_status: 'cancelled', lease_id: null },
      { id: v1!.id.replace('/v2-1', '/v2-2'), dispatch_status: 'pending', lease_id: null },
    ]);

    // Path 2: Reset alert budget to 0/75; v2 enters Resend fetch, during fetch user calls PUT creating v3 (lower 730), then Resend returns 401!
    await db.prepare("UPDATE email_daily_budget SET used = 0 WHERE utc_day = ?1 AND bucket = 'alert'").bind(todayUtc).run();
    const v2Id = rowsAfterPath1[1]!.id;
    await withNodeFetchHandler(
      async () => {
        // Interleave PUT while fetch is in flight!
        await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${confirmData.manage_token}` },
          body: JSON.stringify({ lower_price: 730, upper_price: null, enabled: true }),
        });
        return Response.json({ name: 'invalid_api_key', message: 'bad key' }, { status: 401 });
      },
      async () => {
        expect(await processAlertMessage(buildDirectEnv(), v2Id, now)).toEqual({ action: 'ack', reason: 'invalid_api_key' });
      },
    );

    const v3 = await db.prepare("SELECT id, dispatch_status FROM email_messages WHERE id = ?1").bind(v1!.id.replace('/v2-1', '/v2-3')).first();
    expect(v3).toEqual({ id: v1!.id.replace('/v2-1', '/v2-3'), dispatch_status: 'pending' });
  });

  it('P1-R3-04 & P2-R3-07: 15-day-old matched complaint is still reconciled (never pruned), while orphan is pruned; inline reconcile caps D1 calls', async () => {
    await subscribeAndConfirm('old-complaint@example.com', 700, null);
    const msg = await db.prepare("SELECT id, tag_id, subscriber_id, subscription_version, resend_email_id FROM email_messages WHERE kind = 'confirm'").first<{
      id: string;
      tag_id: string;
      subscriber_id: string;
      subscription_version: number;
      resend_email_id: string;
    }>();
    const now = new Date();
    const day15Ago = new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000).toISOString();

    await db.batch([
      db
        .prepare("INSERT INTO webhook_events (svix_id, event_type, resend_email_id, applied, received_at) VALUES ('matched_15d_complaint', 'email.complained', ?1, 0, ?2)")
        .bind(msg!.resend_email_id, day15Ago),
      db
        .prepare("INSERT INTO webhook_events (svix_id, event_type, resend_email_id, applied, received_at) VALUES ('orphan_15d', 'email.delivered', 're_missing_xyz', 0, ?1)")
        .bind(day15Ago),
    ]);

    const summary = await runScheduledRecovery(buildDirectEnv(), now);
    expect(summary.prunedWebhooks).toBe(1); // ONLY the orphan pruned!
    expect(summary.reconciledWebhooks).toBe(1); // 15-day-old matched complaint STILL reconciled!
    expect(await db.prepare('SELECT status, suppressed_reason FROM subscribers').first()).toEqual({
      status: 'unsubscribed',
      suppressed_reason: 'complained',
    });

    // P2-R3-07: Inline reconciliation with 10 queued events applies strictly `limit: 3` so D1 invocation count stays bounded.
    const batch10 = Array.from({ length: 10 }, (_, idx) =>
      db
        .prepare("INSERT INTO webhook_events (svix_id, event_type, resend_email_id, applied, received_at) VALUES (?1, 'email.sent', ?2, 0, ?3)")
        .bind(`inline_cap_${idx}`, msg!.resend_email_id, now.toISOString()),
    );
    await db.batch(batch10);
    const appliedInline = await reconcilePendingWebhookEvents(db, msg!.resend_email_id, msg!.tag_id, {
      limit: 3,
      matchedMessage: {
        id: msg!.id,
        kind: 'confirm',
        subscriber_id: msg!.subscriber_id,
        rule_id: null,
        subscription_version: msg!.subscription_version,
        notification_date: null,
      },
    });
    expect(appliedInline).toBe(3);
    expect((await db.prepare('SELECT COUNT(*) AS c FROM webhook_events WHERE applied = 0').first<{ c: number }>())?.c).toBe(7);
  });

  it('P2-R3-02: transient bounce streak converges to exact count 2 across out-of-order permutations and auto-unpauses false transient pause', async () => {
    for (const order of [
      ['b1', 'b3', 'd2', 'b4'],
      ['b1', 'b3', 'b4', 'd2'],
    ] as const) {
      await clearTables(db);
      await subscribeAndConfirm('perm@example.com', 700, null);
      const sub = await db.prepare('SELECT id, subscription_version FROM subscribers').first<{ id: string; subscription_version: number }>();
      const nowIso = new Date().toISOString();

      await db.batch(
        ['b1', 'd2', 'b3', 'b4'].map(k =>
          db
            .prepare("INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, resend_email_id, created_at, updated_at) VALUES (?1, ?2, 'alert', ?3, ?4, 'accepted', 1, ?5, ?6, ?6)")
            .bind(`alert/${k}`, `tag_${k}`, sub!.id, sub!.subscription_version, `re_${k}`, nowIso),
        ),
      );

      const events: Record<string, unknown> = {
        b1: { type: 'email.bounced', created_at: '2026-06-10T12:01:00.000Z', data: { email_id: 're_b1', bounce: { type: 'Transient' } } },
        d2: { type: 'email.delivered', created_at: '2026-06-10T12:02:00.000Z', data: { email_id: 're_d2' } },
        b3: { type: 'email.bounced', created_at: '2026-06-10T12:03:00.000Z', data: { email_id: 're_b3', bounce: { type: 'Transient' } } },
        b4: { type: 'email.bounced', created_at: '2026-06-10T12:04:00.000Z', data: { email_id: 're_b4', bounce: { type: 'Transient' } } },
      };

      const nowSec = Math.floor(Date.now() / 1000);
      for (const key of order) {
        const raw = JSON.stringify(events[key]);
        const res = await mf.dispatchFetch(`${ORIGIN}/api/webhooks/resend`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...signSvix(`svix_${order.join('_')}_${key}`, nowSec, raw) },
          body: raw,
        });
        expect(res.status).toBe(200);
      }

      // True streak after d2 is strictly 2 (b3, b4) and rule MUST be enabled in BOTH arrival permutations!
      expect((await db.prepare('SELECT transient_bounce_count FROM subscribers').first<{ transient_bounce_count: number }>())?.transient_bounce_count).toBe(2);
      expect(await db.prepare('SELECT enabled, auto_paused_reason FROM alert_rules').first()).toEqual({
        enabled: 1,
        auto_paused_reason: null,
      });
    }
  });

  it('P2-R3-03, P2-R3-04, P2-R3-05, P2-R3-12: 429 clears fingerprint across key rotation, rejects string/null templateVersion, trims secret uniformly, and grants full 90-day unsubscribe TTL', async () => {
    await subscribeAndConfirm('p2r303@example.com', 700, null);
    const lateEveningCst = new Date('2026-06-10T15:59:59.000Z'); // 2026-06-10 23:59:59 CST
    const shDay = shanghaiDate(lateEveningCst);
    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(shDay, lateEveningCst.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: shDay, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: lateEveningCst.toISOString() },
      shDay,
      lateEveningCst.toISOString(),
    ).run();
    const task = await db.prepare("SELECT id FROM email_messages WHERE kind = 'alert'").first<{ id: string }>();

    const keyA = `${SIGNING_SECRET}\n`; // trailing newline tests P2-R3-05 uniform secret normalization!
    const keyB = SIGNING_SECRET_NEXT;
    const seenBodies: string[] = [];

    await withNodeFetchHandler(
      async (_url, init) => {
        seenBodies.push(String(init?.body ?? ''));
        if (seenBodies.length === 1) {
          return Response.json({ name: 'rate_limit_exceeded', message: 'try later' }, { status: 429 });
        }
        if (seenBodies.length === 2) {
          return Response.json({ name: 'internal_server_error', message: 'ambiguous' }, { status: 500 });
        }
        return Response.json({ id: 're_429_rot_ok' }, { status: 200 });
      },
      async () => {
        // Attempt 1 under Key A -> 429 clears signing_key_fp & unsubscribe_issued_at_ms!
        expect((await processAlertMessage(buildDirectEnv({ SIGNING_SECRET: keyA }), task!.id, lateEveningCst)).action).toBe('retry');
        expect(await db.prepare('SELECT signing_key_fp, unsubscribe_issued_at_ms FROM email_messages WHERE id = ?1').bind(task!.id).first()).toEqual({
          signing_key_fp: null,
          unsubscribe_issued_at_ms: null,
        });

        // Attempt 2 under Key B at 23:59:59 CST (wait: keep same CST date by stepping 0.5s or use 23:55:00 -> 23:56:00).
        const t2 = new Date('2026-06-10T15:59:59.500Z');
        await db.prepare('UPDATE email_messages SET next_attempt_at = NULL WHERE id = ?1').bind(task!.id).run();
        expect((await processAlertMessage(buildDirectEnv({ SIGNING_SECRET: keyB }), task!.id, t2)).action).toBe('retry');

        // Attempt 3 reverts back to Key A WITH SIGNING_SECRET_PREVIOUS = Key B -> MUST reproduce Attempt 2's EXACT body (Key B)!
        await db.prepare('UPDATE email_messages SET next_attempt_at = NULL WHERE id = ?1').bind(task!.id).run();
        const t3 = new Date('2026-06-10T15:59:59.800Z');
        expect(
          await processAlertMessage(buildDirectEnv({ SIGNING_SECRET: keyA, SIGNING_SECRET_PREVIOUS: keyB }), task!.id, t3),
        ).toEqual({ action: 'ack', reason: 'accepted' });
      },
    );

    expect(seenBodies).toHaveLength(3);
    expect(seenBodies[1]).toBe(seenBodies[2]); // Attempt 2 & 3 byte-identical!

    // P2-R3-12 & P2-R3-05: Unsubscribe token from 23:59:59 CST remains valid 89d 23h later AND works with normalized secret!
    const parsed = JSON.parse(seenBodies[2]!) as SentEmailRecord['body'];
    const unsubUrl = new URL(extractOneClickUrl(parsed.headers));
    const unsubToken = unsubUrl.searchParams.get('token')!;
    const after89d23h = new Date('2026-06-10T15:59:59.500Z').getTime() + (89 * 24 + 23) * 3600 * 1000;
    const verified = await verifyVersionedToken(keyB.trim(), 'unsubscribe', unsubToken, after89d23h);
    expect(verified.status).toBe('valid');

    // P2-R3-04: Non-number templateVersion ("v2" and null) rejected without downgrading to V1;
    // unsupported integer version (99) fails BEFORE charging budget and never overwrites a concurrent 'accepted' webhook!
    await db
      .prepare("UPDATE email_messages SET dispatch_status = 'pending', provider_attempted = 0, payload_json = json_set(payload_json, '$.templateVersion', 'v2') WHERE id = ?1")
      .bind(task!.id)
      .run();
    await db.prepare('UPDATE alert_rules SET last_notified_date = NULL').run();
    expect(await processAlertMessage(buildDirectEnv(), task!.id, lateEveningCst)).toEqual({ action: 'ack', reason: 'invalid_payload' });

    await db
      .prepare("UPDATE email_messages SET dispatch_status = 'pending', provider_attempted = 0, payload_json = json_set(payload_json, '$.templateVersion', NULL) WHERE id = ?1")
      .bind(task!.id)
      .run();
    expect(await processAlertMessage(buildDirectEnv(), task!.id, lateEveningCst)).toEqual({ action: 'ack', reason: 'invalid_payload' });

    // Unsupported integer version 99: fails without touching budget AND preserves concurrent 'accepted' status.
    const dayUtc = utcDay(lateEveningCst);
    await db.prepare('DELETE FROM email_daily_budget').run();
    await db
      .prepare("UPDATE email_messages SET dispatch_status = 'pending', provider_attempted = 0, attempt_count = 0, signing_key_fp = NULL, unsubscribe_issued_at_ms = NULL, budget_reserved = 0, budget_utc_day = NULL, payload_json = json_set(payload_json, '$.templateVersion', 99) WHERE id = ?1")
      .bind(task!.id)
      .run();
    expect(await processAlertMessage(buildDirectEnv(), task!.id, lateEveningCst)).toEqual({
      action: 'ack',
      reason: 'unsupported_template_version',
    });
    const budgetAfterUnsupported = await db
      .prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert'")
      .bind(dayUtc)
      .first<{ used: number }>();
    expect(budgetAfterUnsupported?.used ?? 0).toBe(0);

    // Concurrent webhook marking 'accepted' right before unsupported template error write MUST NOT be overwritten!
    await db
      .prepare("UPDATE email_messages SET dispatch_status = 'pending', provider_attempted = 0, attempt_count = 0, signing_key_fp = NULL, payload_json = json_set(payload_json, '$.templateVersion', 99) WHERE id = ?1")
      .bind(task!.id)
      .run();
    const origBatchUnsupported = db.batch.bind(db);
    let flippedToAccepted = false;
    const raceDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'batch') {
          return async (stmts: Parameters<D1Database['batch']>[0]) => {
            if (!flippedToAccepted && stmts.length === 2) {
              flippedToAccepted = true;
              await db.prepare("UPDATE email_messages SET dispatch_status = 'accepted', lease_id = NULL, lease_until = NULL WHERE id = ?1").bind(task!.id).run();
            }
            return origBatchUnsupported(stmts);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    await processAlertMessage(buildDirectEnv({ DB: raceDb }), task!.id, lateEveningCst);
    expect(await db.prepare('SELECT dispatch_status FROM email_messages WHERE id = ?1').bind(task!.id).first()).toEqual({
      dispatch_status: 'accepted',
    });
  });

  it('P1-R4-02: prioritizes permanent suppression webhooks ahead of informational events AND blocks sending while pending suppression is backlogged beyond batch caps', async () => {
    await subscribeAndConfirm('p1r402a@example.com', 700, null);
    const subA = await db.prepare("SELECT id, subscription_version FROM subscribers WHERE email_normalized = 'p1r402a@example.com'").first<{ id: string; subscription_version: number }>();
    const today = shanghaiDate(new Date());
    const nowIso = new Date().toISOString();

    // Replay A: 4 pending email_id-only events arrive before accept: sent, delivery_delayed, delivered, complained.
    await db
      .prepare(
        `INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, resend_email_id, created_at, updated_at)
         VALUES ('manage/p1r402a', 'tag-p1r402a', 'manage', ?1, ?2, 'accepted', 1, 're_p1r402a', ?3, ?3)`,
      )
      .bind(subA!.id, subA!.subscription_version, nowIso)
      .run();
    for (const [idx, evType] of ['email.sent', 'email.delivery_delayed', 'email.delivered', 'email.complained'].entries()) {
      await db
        .prepare(
          `INSERT INTO webhook_events (svix_id, event_type, resend_email_id, tag_id, bounce_type, event_created_at, applied, received_at)
           VALUES (?1, ?2, 're_p1r402a', NULL, NULL, ?3, 0, ?3)`,
        )
        .bind(`svix_r402a_${idx}`, evType, new Date(Date.now() + idx * 1000).toISOString())
        .run();
    }

    // Inline reconcile capped at 3 MUST apply email.complained FIRST!
    const appliedA = await reconcilePendingWebhookEvents(db, 're_p1r402a', 'tag-p1r402a', { limit: 3 });
    expect(appliedA).toBe(3);
    const complainedRow = await db.prepare("SELECT applied FROM webhook_events WHERE svix_id = 'svix_r402a_3'").first<{ applied: number }>();
    expect(complainedRow?.applied).toBe(1);
    const subAState = await db.prepare('SELECT status, suppressed_reason FROM subscribers WHERE id = ?1').bind(subA!.id).first();
    expect(subAState).toEqual({ status: 'unsubscribed', suppressed_reason: 'complained' });

    // Replay B: Backlog of 10 older matched non-suppress events + 11th older email.complained still applied=0 for subB.
    await subscribeAndConfirm('p1r402b@example.com', 700, null);
    const subB = await db.prepare("SELECT id, subscription_version FROM subscribers WHERE email_normalized = 'p1r402b@example.com'").first<{ id: string; subscription_version: number }>();
    await db
      .prepare(
        `INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, resend_email_id, created_at, updated_at)
         VALUES ('manage/p1r402b', 'tag-p1r402b', 'manage', ?1, ?2, 'accepted', 1, 're_p1r402b', ?3, ?3)`,
      )
      .bind(subB!.id, subB!.subscription_version, nowIso)
      .run();
    for (let i = 0; i < 10; i++) {
      await db
        .prepare(
          `INSERT INTO webhook_events (svix_id, event_type, resend_email_id, tag_id, bounce_type, event_created_at, applied, received_at)
           VALUES (?1, 'email.delivery_delayed', 're_p1r402b', NULL, NULL, ?2, 0, ?2)`,
        )
        .bind(`svix_r402b_info_${i}`, new Date(Date.now() - (30 - i) * 60_000).toISOString())
        .run();
    }
    await db
      .prepare(
        `INSERT INTO webhook_events (svix_id, event_type, resend_email_id, tag_id, bounce_type, event_created_at, applied, received_at)
         VALUES ('svix_r402b_comp', 'email.complained', 're_p1r402b', NULL, NULL, ?1, 0, ?1)`,
      )
      .bind(new Date(Date.now() - 16 * 86400 * 1000).toISOString())
      .run();

    // Even BEFORE Cron sweeps webhook_events, Outbox creation & direct processAlertMessage MUST block sending (0 calls)!
    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 680, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(today, nowIso)
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: today, item_key: 'sge_au9999', price: 680, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: nowIso },
      today,
      nowIso,
    ).run();
    const outboxForB = await db
      .prepare("SELECT id FROM email_messages WHERE kind = 'alert' AND subscriber_id = ?1")
      .bind(subB!.id)
      .all<{ id: string }>();
    expect(outboxForB.results).toHaveLength(0);

    // Even if an alert task was ALREADY pending before the complaint arrived, NO_PENDING_HARD_SUPPRESS_SQL halts it with 0 calls!
    const ruleB = await db.prepare('SELECT id, rule_version FROM alert_rules WHERE subscriber_id = ?1').bind(subB!.id).first<{ id: string; rule_version: number }>();
    const preAlertId = `alert/${ruleB!.id}/${today}/v${subB!.subscription_version}-${ruleB!.rule_version}`;
    await db
      .prepare(
        `INSERT INTO email_messages (id, tag_id, kind, subscriber_id, rule_id, subscription_version, rule_version, notification_date, price_date, price_fetched_at, payload_json, dispatch_status, provider_attempted, created_at, updated_at)
         VALUES (?1, 'tag-pre-r402b', 'alert', ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, 'pending', 0, ?7, ?7)`,
      )
      .bind(
        preAlertId,
        subB!.id,
        ruleB!.id,
        subB!.subscription_version,
        ruleB!.rule_version,
        today,
        nowIso,
        JSON.stringify({ price: 680, priceDate: today, today, lowerPrice: 700, upperPrice: null, templateVersion: 1 }),
      )
      .run();

    let resendCalls = 0;
    await withNodeFetchHandler(
      async () => {
        resendCalls++;
        return Response.json({ id: 'should_not_send' }, { status: 200 });
      },
      async () => {
        expect(await processAlertMessage(buildDirectEnv(), preAlertId)).toEqual({ action: 'ack', reason: 'eligibility_changed' });
      },
    );
    expect(resendCalls).toBe(0);

    // And Cron sweep prioritizes #11 complaint ahead of the 10 informational events on the very first run!
    await runScheduledRecovery(buildDirectEnv());
    expect(await db.prepare('SELECT status, suppressed_reason FROM subscribers WHERE id = ?1').bind(subB!.id).first()).toEqual({
      status: 'unsubscribed',
      suppressed_reason: 'complained',
    });
  });

  it('P1-R4-03: normal retryable 429 and UTC rollover eligibility change both atomically cancel v1 and immediately create v2 before later quote changes', async () => {
    // Replay A: Normal 429 with Retry-After=30 after mid-flight PUT (700 -> 720, still crosses 690) -> v2 created immediately BEFORE later 740 ingest!
    const {
      confirmData: { manage_token: tokA },
    } = await subscribeAndConfirm('p1r403a@example.com', 700, null);
    const tA = new Date('2026-06-10T04:00:00.000Z');
    const dayA = shanghaiDate(tA);
    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(dayA, tA.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: dayA, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: tA.toISOString() },
      dayA,
      tA.toISOString(),
    ).run();
    const v1A = await db.prepare("SELECT id, rule_id FROM email_messages WHERE kind = 'alert'").first<{ id: string; rule_id: string }>();

    const queuedA: string[] = [];
    await withNodeFetchHandler(
      async () => {
        // Mid-flight PUT advances rule_version (700 -> 720, still crosses 690) right before provider returns normal 429!
        const putRes = await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${tokA}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ lower_price: '720', upper_price: null, enabled: true }),
        });
        expect(putRes.status).toBe(200);
        return new Response(JSON.stringify({ name: 'rate_limit_exceeded', message: 'slow down' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
        });
      },
      async () => {
        expect(await processAlertMessage(buildDirectEnv({}, queuedA), v1A!.id, tA)).toEqual({
          action: 'ack',
          reason: 'rule_updated_after_429',
        });
      },
    );

    const rowsA = await db
      .prepare("SELECT id, dispatch_status, provider_attempted, next_attempt_at, payload_json FROM email_messages WHERE rule_id = ?1 ORDER BY created_at ASC, id ASC")
      .bind(v1A!.rule_id)
      .all<{ id: string; dispatch_status: string; provider_attempted: number; next_attempt_at: string | null; payload_json: string }>();
    expect(rowsA.results).toHaveLength(2);
    expect(rowsA.results[0]!.dispatch_status).toBe('cancelled');
    expect(rowsA.results[0]!.provider_attempted).toBe(0);
    expect(rowsA.results[1]!.dispatch_status).toBe('pending');
    expect(rowsA.results[1]!.next_attempt_at).toBe(new Date(tA.getTime() + 30_000).toISOString());
    expect((JSON.parse(rowsA.results[1]!.payload_json) as { price: number; lowerPrice: number }).price).toBe(690);
    expect((JSON.parse(rowsA.results[1]!.payload_json) as { price: number; lowerPrice: number }).lowerPrice).toBe(720);
    expect(queuedA).toContain(rowsA.results[1]!.id);

    // Later ingest pushes price to 740 (no longer crosses 720) — v2 MUST STILL deliver after backoff!
    await db
      .prepare("UPDATE daily_prices SET price = 740, fetched_at = ?2 WHERE date = ?1 AND item_key = 'sge_au9999'")
      .bind(dayA, new Date(tA.getTime() + 15_000).toISOString())
      .run();
    await withNodeFetchHandler(
      async () => Response.json({ id: 're_v2_429_ok' }, { status: 200 }),
      async () => {
        expect(await processAlertMessage(buildDirectEnv(), rowsA.results[1]!.id, new Date(tA.getTime() + 31_000))).toEqual({
          action: 'ack',
          reason: 'accepted',
        });
      },
    );

    // Replay B: Cross UTC midnight after Day 1 budget commit + concurrent PUT -> cancels v1, refunds Day 1, creates v2 immediately!
    const {
      confirmData: { manage_token: tokB },
    } = await subscribeAndConfirm('p1r403b@example.com', 700, null);
    const tB1 = new Date('2026-06-11T23:59:59.500Z'); // 2026-06-12 07:59:59.5 CST
    const tB2 = new Date('2026-06-12T00:00:00.500Z'); // 2026-06-12 08:00:00.5 CST (same CST day, next UTC day!)
    const dayB = shanghaiDate(tB1);
    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(dayB, tB1.toISOString())
      .run();
    const subB = await db.prepare("SELECT id FROM subscribers WHERE email_normalized = 'p1r403b@example.com'").first<{ id: string }>();
    const ruleB = await db.prepare('SELECT id FROM alert_rules WHERE subscriber_id = ?1').bind(subB!.id).first<{ id: string }>();
    await buildAlertOutboxStatement(
      db,
      { date: dayB, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: tB1.toISOString() },
      dayB,
      tB1.toISOString(),
      undefined,
      ruleB!.id,
    ).run();
    const v1B = await db.prepare("SELECT id FROM email_messages WHERE rule_id = ?1").bind(ruleB!.id).first<{ id: string }>();

    // Clock advances across UTC midnight right after Day 1 budget gate commits, and PUT updates rule_version before rollover batch!
    let tickB = 0;
    const origBatch = db.batch.bind(db);
    let putTriggered = false;
    const wrappedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'batch') {
          return async (stmts: Parameters<D1Database['batch']>[0]) => {
            const res = await origBatch(stmts);
            if (!putTriggered && stmts.length === 3) {
              putTriggered = true;
              const putRes = await mf.dispatchFetch(`${ORIGIN}/api/alerts/manage`, {
                method: 'PUT',
                headers: { Authorization: `Bearer ${tokB}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ lower_price: '725', upper_price: null, enabled: true }),
              });
              expect(putRes.status).toBe(200);
            }
            return res;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    const queuedB: string[] = [];
    const decisionB = await processAlertMessage(
      buildDirectEnv({ DB: wrappedDb }, queuedB),
      v1B!.id,
      () => {
        tickB++;
        return tickB <= 3 ? tB1 : tB2;
      },
    );
    expect(decisionB).toEqual({ action: 'ack', reason: 'eligibility_changed' });

    const rowsB = await db
      .prepare('SELECT id, dispatch_status, attempt_count, provider_attempted FROM email_messages WHERE rule_id = ?1 ORDER BY id ASC')
      .bind(ruleB!.id)
      .all<{ id: string; dispatch_status: string; attempt_count: number; provider_attempted: number }>();
    expect(rowsB.results).toHaveLength(2);
    expect(rowsB.results[0]).toMatchObject({ dispatch_status: 'cancelled', attempt_count: 0, provider_attempted: 0 });
    expect(rowsB.results[1]).toMatchObject({ dispatch_status: 'pending', attempt_count: 0, provider_attempted: 0 });
    expect(queuedB).toContain(rowsB.results[1]!.id);

    const b1Used = await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert'").bind(utcDay(tB1)).first<{ used: number }>();
    const b2Used = await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert'").bind(utcDay(tB2)).first<{ used: number }>();
    expect(b1Used?.used ?? 0).toBe(0);
    expect(b2Used?.used ?? 0).toBe(0);
  });

  it('P2-R4-01 & P2-R4-02: 30-day pruning retains active-streak bounces, never auto-resumes on a bounce, and late delivery auto-resume atomically rebuilds today Outbox', async () => {
    // Part 1 (P2-R4-01): 2 transient bounces -> 31d prune -> 3rd pauses -> 31d prune -> 4th stays paused!
    await subscribeAndConfirm('p2r401@example.com', 700, null);
    const sub1 = await db.prepare("SELECT id, subscription_version FROM subscribers WHERE email_normalized = 'p2r401@example.com'").first<{ id: string; subscription_version: number }>();
    const day0 = new Date('2026-06-01T10:00:00.000Z');
    for (let i = 1; i <= 4; i++) {
      await db
        .prepare(
          `INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, resend_email_id, created_at, updated_at)
           VALUES (?1, ?2, 'alert', ?3, ?4, 'accepted', 1, ?5, ?6, ?6)`,
        )
        .bind(`alert/p2r401_${i}`, `tag-p2r401-${i}`, sub1!.id, sub1!.subscription_version, `re_p2r401_${i}`, day0.toISOString())
        .run();
    }

    const sendBounce = async (idx: number, createdAtIso: string) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const raw = JSON.stringify({
        type: 'email.bounced',
        created_at: createdAtIso,
        data: { email_id: `re_p2r401_${idx}`, bounce: { type: 'Transient' } },
      });
      const res = await mf.dispatchFetch(`${ORIGIN}/api/webhooks/resend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signSvix(`svix_p2r401_${idx}`, nowSec, raw) },
        body: raw,
      });
      expect(res.status).toBe(200);
    };

    await sendBounce(1, '2026-06-01T10:01:00.000Z');
    await sendBounce(2, '2026-06-01T10:02:00.000Z');
    // Backdate received_at > 30 days and run Cron prune!
    await db.prepare("UPDATE webhook_events SET received_at = '2026-06-01T10:02:00.000Z' WHERE svix_id LIKE 'svix_p2r401_%'").run();
    await runScheduledRecovery(buildDirectEnv(), new Date('2026-07-05T10:00:00.000Z'));

    // Both active-streak transient bounces MUST survive pruning, so bounce #3 pauses!
    await sendBounce(3, '2026-07-05T10:05:00.000Z');
    expect(await db.prepare('SELECT transient_bounce_count FROM subscribers WHERE id = ?1').bind(sub1!.id).first()).toEqual({ transient_bounce_count: 3 });
    expect(await db.prepare('SELECT enabled, auto_paused_reason FROM alert_rules WHERE subscriber_id = ?1').bind(sub1!.id).first()).toEqual({
      enabled: 0,
      auto_paused_reason: 'transient_bounce',
    });

    // Another 31d prune + bounce #4 MUST stay paused (NEVER auto-resume on a bounce)!
    await db.prepare("UPDATE webhook_events SET received_at = '2026-06-01T10:02:00.000Z' WHERE svix_id LIKE 'svix_p2r401_%'").run();
    await runScheduledRecovery(buildDirectEnv(), new Date('2026-08-10T10:00:00.000Z'));
    await sendBounce(4, '2026-08-10T10:05:00.000Z');
    expect(await db.prepare('SELECT transient_bounce_count FROM subscribers WHERE id = ?1').bind(sub1!.id).first()).toEqual({ transient_bounce_count: 4 });
    expect(await db.prepare('SELECT enabled, auto_paused_reason FROM alert_rules WHERE subscriber_id = ?1').bind(sub1!.id).first()).toEqual({
      enabled: 0,
      auto_paused_reason: 'transient_bounce',
    });

    // Part 2 (P2-R4-02): b1, b3, b4 pause rule -> Queue cancels today's alert -> late d2 resumes AND atomically rebuilds today's Outbox!
    await subscribeAndConfirm('p2r402@example.com', 700, null);
    const sub2 = await db.prepare("SELECT id, subscription_version FROM subscribers WHERE email_normalized = 'p2r402@example.com'").first<{ id: string; subscription_version: number }>();
    const rule2 = await db.prepare('SELECT id FROM alert_rules WHERE subscriber_id = ?1').bind(sub2!.id).first<{ id: string }>();
    const todayNow = new Date();
    const today = shanghaiDate(todayNow);
    const todayIso = todayNow.toISOString();

    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 685, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(today, todayIso)
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: today, item_key: 'sge_au9999', price: 685, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: todayIso },
      today,
      todayIso,
      undefined,
      rule2!.id,
    ).run();
    const todayTask = await db.prepare("SELECT id FROM email_messages WHERE rule_id = ?1 AND notification_date = ?2").bind(rule2!.id, today).first<{ id: string }>();

    for (const tag of ['b1', 'd2', 'b3', 'b4']) {
      await db
        .prepare(
          `INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, resend_email_id, created_at, updated_at)
           VALUES (?1, ?2, 'alert', ?3, ?4, 'accepted', 1, ?5, ?6, ?6)`,
        )
        .bind(`alert/p2r402_${tag}`, `tag-p2r402-${tag}`, sub2!.id, sub2!.subscription_version, `re_p2r402_${tag}`, todayIso)
        .run();
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const postEv = async (key: string, body: unknown) => {
      const raw = JSON.stringify(body);
      const res = await mf.dispatchFetch(`${ORIGIN}/api/webhooks/resend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signSvix(`svix_p2r402_${key}`, nowSec, raw) },
        body: raw,
      });
      expect(res.status).toBe(200);
    };

    await postEv('b1', { type: 'email.bounced', created_at: '2026-06-10T01:00:00.000Z', data: { email_id: 're_p2r402_b1', bounce: { type: 'Transient' } } });
    await postEv('b3', { type: 'email.bounced', created_at: '2026-06-10T03:00:00.000Z', data: { email_id: 're_p2r402_b3', bounce: { type: 'Transient' } } });
    await postEv('b4', { type: 'email.bounced', created_at: '2026-06-10T04:00:00.000Z', data: { email_id: 're_p2r402_b4', bounce: { type: 'Transient' } } });
    // Rule is paused -> Queue cancels today's v1 alert.
    expect(await processAlertMessage(buildDirectEnv(), todayTask!.id, todayNow)).toEqual({ action: 'ack', reason: 'eligibility_changed' });

    // Late d2 arrives -> rule auto-resumes AND today's v2 Outbox is atomically created!
    await postEv('d2', { type: 'email.delivered', created_at: '2026-06-10T02:00:00.000Z', data: { email_id: 're_p2r402_d2' } });
    expect(await db.prepare('SELECT enabled, auto_paused_reason FROM alert_rules WHERE id = ?1').bind(rule2!.id).first()).toEqual({
      enabled: 1,
      auto_paused_reason: null,
    });
    const queuedAfterResume: string[] = [];
    const cronRes = await runScheduledRecovery(buildDirectEnv({}, queuedAfterResume), todayNow);
    expect(cronRes.enqueued).toBe(1);
    expect(queuedAfterResume).toHaveLength(1);
  });

  it('P2-R4-03: auth cross-UTC rollover atomically refunds confirmed-unconsumed Day 1 budget (both immediate rollover and Day 1 429 -> Day 2 401)', async () => {
    const day1 = new Date('2026-06-10T23:59:59.000Z');
    const day2 = new Date('2026-06-11T00:00:01.000Z');

    for (const scenario of ['direct_rollover', 'day1_429_then_day2_401'] as const) {
      await db.prepare('DELETE FROM email_daily_budget').run();
      const subId = `sub_r403_${scenario}`;
      const msgId = `manage/r403_${scenario}`;
      await db
        .prepare(
          `INSERT INTO subscribers (id, email, email_normalized, status, subscription_version, last_auth_mail_at, last_auth_message_id, auth_mail_day, auth_mail_day_count, created_at, updated_at)
           VALUES (?1, ?2, ?2, 'active', 2, ?3, ?4, ?5, 1, ?3, ?3)`,
        )
        .bind(subId, `${scenario}@example.com`, day1.toISOString(), msgId, utcDay(day1))
        .run();
      await db
        .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'auth', 1, ?2)")
        .bind(utcDay(day1), day1.toISOString())
        .run();
      await db
        .prepare(
          `INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, budget_utc_day, budget_bucket, budget_reserved, budget_refunded, created_at, updated_at)
           VALUES (?1, ?2, 'manage', ?3, 2, 'sending', 0, ?4, 'auth', 1, 0, ?5, ?5)`,
        )
        .bind(msgId, `tag_${scenario}`, subId, utcDay(day1), day1.toISOString())
        .run();

      let callNum = 0;
      await withNodeFetchHandler(
        async () => {
          callNum++;
          if (scenario === 'day1_429_then_day2_401' && callNum === 1) {
            return Response.json({ name: 'rate_limit_exceeded', message: 'rate limit' }, { status: 429 });
          }
          return Response.json({ name: 'validation_error', message: 'bad api key' }, { status: 401 });
        },
        async () => {
          await deliverAuthMail(buildDirectEnv(), {
            messageId: msgId,
            tagId: `tag_${scenario}`,
            kind: 'manage',
            to: `${scenario}@example.com`,
            subject: 'test',
            html: '<p>t</p>',
            text: 't',
            subscriberId: subId,
            subscriptionVersion: 2,
            initialUtcDay: utcDay(day1),
            retryDelaysMs: [0],
            clock: () => (scenario === 'day1_429_then_day2_401' && callNum === 0 ? day1 : day2),
          });
        },
      );

      const d1 = await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'auth'").bind(utcDay(day1)).first<{ used: number }>();
      const d2 = await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'auth'").bind(utcDay(day2)).first<{ used: number }>();
      const subRow = await db.prepare('SELECT auth_mail_day_count FROM subscribers WHERE id = ?1').bind(subId).first<{ auth_mail_day_count: number }>();
      expect(d1?.used ?? 0).toBe(0);
      expect(d2?.used ?? 0).toBe(0);
      expect(subRow?.auth_mail_day_count ?? 0).toBe(0);
    }
  });

  it('P2-R4-04: concurrent Cron and duplicate consumer across Shanghai midnight protect active leases so lease holder cleanly refunds unattempted budget', async () => {
    await subscribeAndConfirm('p2r404@example.com', 700, null);
    const beforeCstMidnight = new Date('2026-06-10T15:59:59.000Z'); // 2026-06-10 23:59:59 CST
    const afterCstMidnight = new Date('2026-06-10T16:00:05.000Z');  // 2026-06-11 00:00:05 CST (within 60s lease!)
    const day1Cst = shanghaiDate(beforeCstMidnight);

    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(day1Cst, beforeCstMidnight.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: day1Cst, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: beforeCstMidnight.toISOString() },
      day1Cst,
      beforeCstMidnight.toISOString(),
    ).run();
    const task = await db.prepare("SELECT id FROM email_messages WHERE kind = 'alert'").first<{ id: string }>();

    const origBatch = db.batch.bind(db);
    let injected = false;
    const wrappedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'batch') {
          return async (stmts: Parameters<D1Database['batch']>[0]) => {
            const res = await origBatch(stmts);
            // Right after Day 1 budget gate commits (3-stmt batch), simulate concurrent Cron + duplicate consumer across CST midnight!
            if (!injected && stmts.length === 3) {
              injected = true;
              const cronRes = await runScheduledRecovery(buildDirectEnv(), afterCstMidnight);
              expect(cronRes.expired).toBe(0);
              const dupDecision = await processAlertMessage(buildDirectEnv(), task!.id, afterCstMidnight);
              expect(dupDecision).toEqual({ action: 'ack', reason: 'lease_active_elsewhere' });
            }
            return res;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    let tick = 0;
    const decision = await processAlertMessage(buildDirectEnv({ DB: wrappedDb }), task!.id, () => {
      tick++;
      return tick <= 3 ? beforeCstMidnight : afterCstMidnight;
    });
    expect(decision).toEqual({ action: 'ack', reason: 'date_expired' });

    const finalMsg = await db
      .prepare('SELECT dispatch_status, provider_attempted, attempt_count FROM email_messages WHERE id = ?1')
      .bind(task!.id)
      .first();
    expect(finalMsg).toEqual({ dispatch_status: 'expired', provider_attempted: 0, attempt_count: 0 });
    const used = await db
      .prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert'")
      .bind(utcDay(beforeCstMidnight))
      .first<{ used: number }>();
    expect(used?.used ?? 0).toBe(0);
  });

  it('P2-R4-05: rollover budget rejection on already-attempted task undoes unexecuted attempt_count so Cron does not dead-letter it', async () => {
    await subscribeAndConfirm('p2r405@example.com', 700, null);
    const utcDay1 = new Date('2026-06-11T23:59:59.000Z'); // 2026-06-12 07:59:59 CST
    const utcDay2 = new Date('2026-06-12T00:00:01.000Z'); // 2026-06-12 08:00:01 CST (same CST day!)
    const cstDay = shanghaiDate(utcDay1);

    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(cstDay, utcDay1.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: cstDay, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: utcDay1.toISOString() },
      cstDay,
      utcDay1.toISOString(),
    ).run();
    const task = await db.prepare("SELECT id FROM email_messages WHERE kind = 'alert'").first<{ id: string }>();

    // Simulate 3 ambiguous 500 attempts on UTC Day 1 (attempt_count = 3, provider_attempted = 1).
    await withNodeFetchHandler(
      async () => Response.json({ name: 'internal_server_error', message: 'ambiguous' }, { status: 500 }),
      async () => {
        for (let i = 0; i < 3; i++) {
          await db.prepare('UPDATE email_messages SET next_attempt_at = NULL WHERE id = ?1').bind(task!.id).run();
          expect((await processAlertMessage(buildDirectEnv(), task!.id, utcDay1)).action).toBe('retry');
        }
      },
    );
    expect(await db.prepare('SELECT attempt_count, provider_attempted FROM email_messages WHERE id = ?1').bind(task!.id).first()).toEqual({
      attempt_count: 3,
      provider_attempted: 1,
    });

    // Exhaust UTC Day 2 alert budget (75/75), then attempt #4 enters gate on Day 1 and rolls over to Day 2!
    await db
      .prepare("INSERT INTO email_daily_budget (utc_day, bucket, used, updated_at) VALUES (?1, 'alert', 75, ?2)")
      .bind(utcDay(utcDay2), utcDay2.toISOString())
      .run();
    await db.prepare('UPDATE email_messages SET next_attempt_at = NULL WHERE id = ?1').bind(task!.id).run();

    let tick = 0;
    const decision = await processAlertMessage(buildDirectEnv(), task!.id, () => {
      tick++;
      return tick <= 3 ? utcDay1 : utcDay2;
    });
    expect(decision).toEqual({ action: 'ack', reason: 'budget_exhausted' });

    // attempt_count MUST remain 3 (NOT 4!), and Cron MUST NOT dead-letter it!
    expect(await db.prepare('SELECT dispatch_status, attempt_count, provider_attempted FROM email_messages WHERE id = ?1').bind(task!.id).first()).toEqual({
      dispatch_status: 'budget_exhausted',
      attempt_count: 3,
      provider_attempted: 1,
    });
    await runScheduledRecovery(buildDirectEnv(), utcDay2);
    expect(await db.prepare('SELECT dispatch_status, attempt_count FROM email_messages WHERE id = ?1').bind(task!.id).first()).toEqual({
      dispatch_status: 'budget_exhausted',
      attempt_count: 3,
    });
  });

  it('P2-R4-06: unsubscribe link guarantees strictly >= full 90-day TTL from actual send start even across UTC rollover and sub-second boundaries', async () => {
    await subscribeAndConfirm('p2r406@example.com', 700, null);
    const tGate = new Date('2026-06-11T23:59:59.980Z'); // 2026-06-12 07:59:59.980 CST
    const tSend = new Date('2026-06-12T00:00:00.060Z'); // +80ms rollover across UTC midnight!
    const cstDay = shanghaiDate(tGate);

    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(cstDay, tGate.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: cstDay, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: tGate.toISOString() },
      cstDay,
      tGate.toISOString(),
    ).run();
    const task = await db.prepare("SELECT id FROM email_messages WHERE kind = 'alert'").first<{ id: string }>();

    let capturedBody = '';
    let tick = 0;
    await withNodeFetchHandler(
      async (_url, init) => {
        capturedBody = String(init?.body ?? '');
        return Response.json({ id: 're_p2r406_ok' }, { status: 200 });
      },
      async () => {
        expect(
          await processAlertMessage(buildDirectEnv(), task!.id, () => {
            tick++;
            return tick <= 3 ? tGate : tSend;
          }),
        ).toEqual({ action: 'ack', reason: 'accepted' });
      },
    );

    const parsed = JSON.parse(capturedBody) as SentEmailRecord['body'];
    const unsubToken = new URL(extractOneClickUrl(parsed.headers)).searchParams.get('token')!;
    const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;

    // Must be VALID at actualSend + 90d - 1ms AND actualSend + 90d, with genuine non-future iat <= actualSend!
    const verifiedMinus1ms = await verifyVersionedToken(SIGNING_SECRET, 'unsubscribe', unsubToken, tSend.getTime() + ninetyDaysMs - 1);
    expect(verifiedMinus1ms.status).toBe('valid');
    if (verifiedMinus1ms.status === 'valid') {
      expect(verifiedMinus1ms.iat).toBeLessThanOrEqual(Math.floor(tSend.getTime() / 1000));
    }
    const verifiedExact90d = await verifyVersionedToken(SIGNING_SECRET, 'unsubscribe', unsubToken, tSend.getTime() + ninetyDaysMs);
    expect(verifiedExact90d.status).toBe('valid');

    // P2-R5-01: Ambiguous 500 on first attempt followed by retry hours later on the same Shanghai day
    // stays byte-identical AND still guarantees >= full 90 days from the retry's actual send time!
    await subscribeAndConfirm('p2r501@example.com', 700, null);
    const tFirst = new Date('2026-06-12T01:00:00.000Z'); // 09:00 CST
    const tRetry = new Date('2026-06-12T07:30:00.000Z'); // 15:30 CST (6.5h later, same Shanghai day)
    const subRetry = await db.prepare("SELECT id FROM subscribers WHERE email_normalized = 'p2r501@example.com'").first<{ id: string }>();
    const ruleRetry = await db.prepare('SELECT id FROM alert_rules WHERE subscriber_id = ?1').bind(subRetry!.id).first<{ id: string }>();
    await buildAlertOutboxStatement(
      db,
      { date: cstDay, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: tGate.toISOString() },
      cstDay,
      tFirst.toISOString(),
      undefined,
      ruleRetry!.id,
    ).run();
    const retryTask = await db.prepare('SELECT id FROM email_messages WHERE rule_id = ?1').bind(ruleRetry!.id).first<{ id: string }>();
    const retryBodies: string[] = [];
    await withNodeFetchHandler(
      async (_url, init) => {
        retryBodies.push(String(init?.body ?? ''));
        if (retryBodies.length === 1) {
          return Response.json({ name: 'internal_server_error', message: 'ambiguous' }, { status: 500 });
        }
        return Response.json({ id: 're_p2r501_retry_ok' }, { status: 200 });
      },
      async () => {
        expect((await processAlertMessage(buildDirectEnv(), retryTask!.id, tFirst)).action).toBe('retry');
        await db.prepare('UPDATE email_messages SET next_attempt_at = NULL WHERE id = ?1').bind(retryTask!.id).run();
        expect(await processAlertMessage(buildDirectEnv(), retryTask!.id, tRetry)).toEqual({ action: 'ack', reason: 'accepted' });
      },
    );
    expect(retryBodies).toHaveLength(2);
    expect(retryBodies[0]).toBe(retryBodies[1]);
    const retryParsed = JSON.parse(retryBodies[1]!) as SentEmailRecord['body'];
    const retryToken = new URL(extractOneClickUrl(retryParsed.headers)).searchParams.get('token')!;
    expect((await verifyVersionedToken(SIGNING_SECRET, 'unsubscribe', retryToken, tRetry.getTime() + ninetyDaysMs)).status).toBe('valid');
  });

  it('R5 catches: signing crossing Shanghai/UTC midnight by 3ms never fires stale send; late delivery auto-resume before Queue cancels stale v1 and creates v3 atomically', async () => {
    // Case A: Signing advances 3ms across Shanghai midnight (15:59:59.999Z -> 16:00:00.002Z) -> 0 Resend calls, cleanly expired & refunded!
    await subscribeAndConfirm('r5midnight@example.com', 700, null);
    const tBeforeCst = new Date('2026-06-10T15:59:59.999Z'); // 2026-06-10 23:59:59.999 CST
    const tAfterCst = new Date('2026-06-10T16:00:00.002Z');  // 2026-06-11 00:00:00.002 CST (+3ms)
    const cstDay1 = shanghaiDate(tBeforeCst);
    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(cstDay1, tBeforeCst.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: cstDay1, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: tBeforeCst.toISOString() },
      cstDay1,
      tBeforeCst.toISOString(),
    ).run();
    const cstTask = await db.prepare("SELECT id FROM email_messages WHERE kind = 'alert'").first<{ id: string }>();

    let staleCalls = 0;
    let tickA = 0;
    await withNodeFetchHandler(
      async () => {
        staleCalls++;
        return Response.json({ id: 'should_never_send' }, { status: 200 });
      },
      async () => {
        // Ticks 1..4 (start, lease, gate, preFetch) are 15:59:59.999Z; Tick 5 (launchNow right after buildUnsubscribeLinks) crosses CST midnight by 3ms!
        const decision = await processAlertMessage(buildDirectEnv(), cstTask!.id, () => {
          tickA++;
          return tickA <= 4 ? tBeforeCst : tAfterCst;
        });
        expect(decision).toEqual({ action: 'ack', reason: 'date_expired' });
      },
    );
    expect(staleCalls).toBe(0);
    expect(await db.prepare('SELECT dispatch_status, provider_attempted, attempt_count FROM email_messages WHERE id = ?1').bind(cstTask!.id).first()).toEqual({
      dispatch_status: 'expired',
      provider_attempted: 0,
      attempt_count: 0,
    });
    expect((await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert'").bind(utcDay(tBeforeCst)).first<{ used: number }>())?.used ?? 0).toBe(0);

    // Case B: Signing advances 3ms across UTC midnight (same Shanghai day) -> Pass 2 rolls over UTC Day 2, refunds Day 1, re-signs & sends once!
    await subscribeAndConfirm('r5utc@example.com', 700, null);
    const tBeforeUtc = new Date('2026-06-11T23:59:59.999Z'); // 2026-06-12 07:59:59.999 CST
    const tAfterUtc = new Date('2026-06-12T00:00:00.002Z');  // 2026-06-12 08:00:00.002 CST (+3ms, next UTC day)
    const cstDay2 = shanghaiDate(tBeforeUtc);
    const subUtc = await db.prepare("SELECT id FROM subscribers WHERE email_normalized = 'r5utc@example.com'").first<{ id: string }>();
    const ruleUtc = await db.prepare('SELECT id FROM alert_rules WHERE subscriber_id = ?1').bind(subUtc!.id).first<{ id: string }>();
    await db
      .prepare("INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 690, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(cstDay2, tBeforeUtc.toISOString())
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: cstDay2, item_key: 'sge_au9999', price: 690, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: tBeforeUtc.toISOString() },
      cstDay2,
      tBeforeUtc.toISOString(),
      undefined,
      ruleUtc!.id,
    ).run();
    const utcTask = await db.prepare('SELECT id FROM email_messages WHERE rule_id = ?1').bind(ruleUtc!.id).first<{ id: string }>();

    let tickB = 0;
    let utcSentBody = '';
    await withNodeFetchHandler(
      async (_url, init) => {
        utcSentBody = String(init?.body ?? '');
        return Response.json({ id: 're_r5_utc_ok' }, { status: 200 });
      },
      async () => {
        expect(
          await processAlertMessage(buildDirectEnv(), utcTask!.id, () => {
            tickB++;
            return tickB <= 4 ? tBeforeUtc : tAfterUtc;
          }),
        ).toEqual({ action: 'ack', reason: 'accepted' });
      },
    );
    expect((await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert'").bind(utcDay(tBeforeUtc)).first<{ used: number }>())?.used ?? 0).toBe(0);
    expect((await db.prepare("SELECT used FROM email_daily_budget WHERE utc_day = ?1 AND bucket = 'alert'").bind(utcDay(tAfterUtc)).first<{ used: number }>())?.used ?? 0).toBe(1);
    const utcParsed = JSON.parse(utcSentBody) as SentEmailRecord['body'];
    const utcToken = new URL(extractOneClickUrl(utcParsed.headers)).searchParams.get('token')!;
    expect((await verifyVersionedToken(SIGNING_SECRET, 'unsubscribe', utcToken, tAfterUtc.getTime() + 90 * 86400 * 1000)).status).toBe('valid');

    // Case C: Late email.delivered auto-resumes rule BEFORE Queue consumes stale pending v1 -> cancels v1 & creates v3 atomically!
    await subscribeAndConfirm('r5resume@example.com', 700, null);
    const subRes = await db.prepare("SELECT id, subscription_version FROM subscribers WHERE email_normalized = 'r5resume@example.com'").first<{ id: string; subscription_version: number }>();
    const ruleRes = await db.prepare('SELECT id FROM alert_rules WHERE subscriber_id = ?1').bind(subRes!.id).first<{ id: string }>();
    const todayNow = new Date();
    const today = shanghaiDate(todayNow);
    const todayIso = todayNow.toISOString();
    await db
      .prepare("INSERT OR REPLACE INTO daily_prices (date, item_key, price, unit, source_url, fetched_at) VALUES (?1, 'sge_au9999', 685, 'CNY/g', 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', ?2)")
      .bind(today, todayIso)
      .run();
    await buildAlertOutboxStatement(
      db,
      { date: today, item_key: 'sge_au9999', price: 685, unit: 'CNY/g', source_url: 'https://finance.sina.com.cn/futures/quotes/AU9999.shtml', fetched_at: todayIso },
      today,
      todayIso,
      undefined,
      ruleRes!.id,
    ).run();

    for (const tag of ['b1', 'd2', 'b3', 'b4']) {
      await db
        .prepare(
          `INSERT INTO email_messages (id, tag_id, kind, subscriber_id, subscription_version, dispatch_status, provider_attempted, resend_email_id, created_at, updated_at)
           VALUES (?1, ?2, 'alert', ?3, ?4, 'accepted', 1, ?5, ?6, ?6)`,
        )
        .bind(`alert/r5res_${tag}`, `tag-r5res-${tag}`, subRes!.id, subRes!.subscription_version, `re_r5res_${tag}`, todayIso)
        .run();
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const postEv = async (key: string, body: unknown) => {
      const raw = JSON.stringify(body);
      const res = await mf.dispatchFetch(`${ORIGIN}/api/webhooks/resend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signSvix(`svix_r5res_${key}`, nowSec, raw) },
        body: raw,
      });
      expect(res.status).toBe(200);
    };

    // b1, b3, b4 pause rule while v1 is STILL pending (Queue has NOT consumed v1 yet!).
    await postEv('b1', { type: 'email.bounced', created_at: '2026-06-10T01:00:00.000Z', data: { email_id: 're_r5res_b1', bounce: { type: 'Transient' } } });
    await postEv('b3', { type: 'email.bounced', created_at: '2026-06-10T03:00:00.000Z', data: { email_id: 're_r5res_b3', bounce: { type: 'Transient' } } });
    await postEv('b4', { type: 'email.bounced', created_at: '2026-06-10T04:00:00.000Z', data: { email_id: 're_r5res_b4', bounce: { type: 'Transient' } } });

    // Late d2 arrives BEFORE Queue runs -> MUST atomically cancel stale v1 AND insert fresh v3 pending Outbox!
    await postEv('d2', { type: 'email.delivered', created_at: '2026-06-10T02:00:00.000Z', data: { email_id: 're_r5res_d2' } });
    const resRows = await db
      .prepare('SELECT id, rule_version, dispatch_status FROM email_messages WHERE rule_id = ?1 AND notification_date = ?2 ORDER BY rule_version ASC')
      .bind(ruleRes!.id, today)
      .all<{ id: string; rule_version: number; dispatch_status: string }>();
    expect(resRows.results).toHaveLength(2);
    expect(resRows.results[0]).toMatchObject({ rule_version: 1, dispatch_status: 'cancelled' });
    expect(resRows.results[1]).toMatchObject({ rule_version: 3, dispatch_status: 'pending' });
  });
});
