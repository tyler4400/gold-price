import type { D1Database, ExecutionContext, MessageBatch, ScheduledController } from '@cloudflare/workers-types';
import { ITEM_KEYS, shanghaiDate } from '../ingest/core.ts';
import type { PriceRecord } from '../ingest/core.ts';
import { handleAdminRun, handleAdminStats } from './admin.ts';
import { buildAlertOutboxStatement, enqueuePendingAlerts, handleAlertQueueBatch, runScheduledRecovery } from './alerts.ts';
import { constantTimeEqualSecret } from './crypto.ts';
import { getPublicBaseUrl, isOutboundMailReady } from './env.ts';
import type { AlertQueueMessage, Env } from './env.ts';
import {
  handleAlertsConfig,
  handleBrowserUnsubscribe,
  handleConfirm,
  handleManageDelete,
  handleManageGet,
  handleManageLink,
  handleManagePut,
  handleOneClickUnsubscribe,
  handleSubscribe,
} from './subscriptions.ts';
import { ApiError, isItem, readJson, validateRecords } from './validation.ts';
import { handleResendWebhook } from './webhook.ts';

export type { Env };

const SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: SECURITY_HEADERS });
}

async function authenticateIngest(request: Request, secret: string | undefined): Promise<void> {
  if (!secret?.trim()) throw new ApiError(503, 'ingest_unavailable', '尚未配置上报密钥');
  const supplied = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
  if (!supplied || !(await constantTimeEqualSecret(secret, supplied))) {
    throw new ApiError(401, 'unauthorized', '上报凭据缺失或无效');
  }
}

async function ingest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  await authenticateIngest(request, env.INGEST_TOKEN);
  const records = validateRecords(await readJson(request));
  const payload = JSON.stringify(records);
  const now = new Date();
  const today = shanghaiDate(now);
  const nowIso = now.toISOString();

  const todaySge = isOutboundMailReady(env)
    ? records.find(record => record.item_key === 'sge_au9999' && record.date === today)
    : undefined;

  // Existence snapshot, conditional price upsert, and (when enabled) transactional alert outbox run in ONE D1 batch.
  const statements = [
    env.DB.prepare(`SELECT date, item_key FROM daily_prices WHERE (date, item_key) IN (
      SELECT json_extract(value, '$.date'), json_extract(value, '$.item_key') FROM json_each(?)
    )`).bind(payload),
    env.DB.prepare(`INSERT INTO daily_prices (date, item_key, price, unit, source_url, fetched_at)
      SELECT json_extract(value, '$.date'), json_extract(value, '$.item_key'),
        json_extract(value, '$.price'), json_extract(value, '$.unit'),
        json_extract(value, '$.source_url'), json_extract(value, '$.fetched_at')
      FROM json_each(?) WHERE true
      ON CONFLICT(date, item_key) DO UPDATE SET price = excluded.price, unit = excluded.unit,
        source_url = excluded.source_url, fetched_at = excluded.fetched_at
      WHERE excluded.fetched_at >= daily_prices.fetched_at
      RETURNING date, item_key`).bind(payload),
  ];

  if (todaySge) {
    statements.push(
      buildAlertOutboxStatement(env.DB, todaySge, today, nowIso, {
        mailFrom: env.MAIL_FROM?.trim(),
        publicBaseUrl: getPublicBaseUrl(env),
      }),
    );
  }

  const results = await env.DB.batch<{ date: string; item_key: string }>(statements);
  const before = results[0];
  const written = results[1];
  if (!before || !written) throw new Error('Missing D1 batch results');

  const existing = new Set(before.results.map(row => `${row.date}/${row.item_key}`));
  const accepted = written.results.length;
  const updated = written.results.filter(row => existing.has(`${row.date}/${row.item_key}`)).length;

  const sgeAccepted = todaySge !== undefined && written.results.some(row => row.item_key === 'sge_au9999' && row.date === today);
  if (sgeAccepted && env.ALERT_QUEUE) {
    const pushPromise = enqueuePendingAlerts(env, now, 100).catch(error => {
      console.error('Failed to enqueue alerts after ingest (Cron will recover)', {
        message: error instanceof Error ? error.message : String(error),
      });
    });
    if (ctx) ctx.waitUntil(pushPromise);
    else await pushPromise;
  }

  return json({ accepted, updated, ignored: records.length - accepted });
}

async function latest(db: D1Database): Promise<Response> {
  const { results } = await db
    .prepare(`WITH ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY item_key ORDER BY date DESC) AS rank FROM daily_prices
    ) SELECT current.date, current.item_key, current.price, current.unit, current.source_url, current.fetched_at,
      previous.date AS previous_date, previous.price AS previous_price
      FROM ranked current LEFT JOIN ranked previous ON current.item_key = previous.item_key AND previous.rank = 2
      WHERE current.rank = 1 ORDER BY current.item_key`)
    .all<PriceRecord & { previous_date: string | null; previous_price: number | null }>();
  return json({
    items: results.map(({ previous_price, ...row }) => {
      const previousCents = previous_price === null ? null : Math.round(previous_price * 100);
      const difference = previousCents === null ? null : Math.round(row.price * 100) - previousCents;
      return {
        ...row,
        change: difference === null ? null : difference / 100,
        change_percent: difference === null || previousCents === null ? null : Math.round((difference / previousCents) * 10_000) / 100,
      };
    }),
  });
}

export function historyBounds(range: string, now = new Date()): { from: string; to: string } {
  const to = shanghaiDate(now);
  const start = new Date(`${to}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - (Number.parseInt(range, 10) - 1));
  return { from: start.toISOString().slice(0, 10), to };
}

async function history(url: URL, db: D1Database): Promise<Response> {
  const item = url.searchParams.get('item');
  const range = url.searchParams.get('range') ?? '30d';
  const all = item === null || item === 'all';
  if ((!all && !isItem(item)) || !['7d', '30d', '90d', '365d'].includes(range)) {
    throw new ApiError(400, 'invalid_query', 'item 必须为有效数据项、all 或省略，range 必须为 7d、30d、90d 或 365d');
  }
  const { from, to } = historyBounds(range);
  if (all) {
    const { results } = await db
      .prepare(`SELECT item_key, date, price, source_url, fetched_at FROM daily_prices
        WHERE date >= ? AND date <= ? ORDER BY item_key, date ASC`)
      .bind(from, to)
      .all<Pick<PriceRecord, 'item_key' | 'date' | 'price' | 'source_url' | 'fetched_at'>>();
    return json({
      unit: 'CNY/g',
      range,
      from,
      to,
      series: ITEM_KEYS.map(item_key => ({
        item_key,
        points: results
          .filter(row => row.item_key === item_key)
          .map(({ date, price, source_url, fetched_at }) => ({ date, price, source_url, fetched_at })),
      })),
    });
  }
  const { results: points } = await db
    .prepare(`SELECT date, price, source_url, fetched_at FROM daily_prices
      WHERE item_key = ? AND date >= ? AND date <= ? ORDER BY date ASC`)
    .bind(item, from, to)
    .all();
  return json({ item_key: item, unit: 'CNY/g', range, from, to, points });
}

const ALLOWED_METHODS: Record<string, readonly string[]> = {
  '/healthz': ['GET'],
  '/api/latest': ['GET'],
  '/api/history': ['GET'],
  '/api/ingest': ['POST'],
  '/api/alerts/config': ['GET'],
  '/api/alerts/subscribe': ['POST'],
  '/api/alerts/confirm': ['POST'],
  '/api/alerts/manage-link': ['POST'],
  '/api/alerts/manage': ['GET', 'PUT', 'DELETE'],
  '/api/alerts/unsubscribe': ['POST'],
  '/api/alerts/one-click-unsubscribe': ['POST'],
  '/api/webhooks/resend': ['POST'],
  '/api/admin/alerts/stats': ['GET'],
  '/api/admin/alerts/run': ['POST'],
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      const allowed = ALLOWED_METHODS[url.pathname];
      if (allowed && !allowed.includes(request.method)) {
        throw new ApiError(405, 'method_not_allowed', `此接口仅支持 ${allowed.join(' / ')}`);
      }
      if (url.pathname === '/healthz') return json({ status: 'ok', stage: 'api' });
      if (url.pathname === '/api/latest') return await latest(env.DB);
      if (url.pathname === '/api/history') return await history(url, env.DB);
      if (url.pathname === '/api/ingest') return await ingest(request, env, ctx);
      if (url.pathname === '/api/alerts/config') return handleAlertsConfig(env);
      if (url.pathname === '/api/alerts/subscribe') return await handleSubscribe(request, env, ctx);
      if (url.pathname === '/api/alerts/confirm') return await handleConfirm(request, env);
      if (url.pathname === '/api/alerts/manage-link') return await handleManageLink(request, env, ctx);
      if (url.pathname === '/api/alerts/manage') {
        if (request.method === 'GET') return await handleManageGet(request, env);
        if (request.method === 'PUT') return await handleManagePut(request, env, ctx);
        return await handleManageDelete(request, env);
      }
      if (url.pathname === '/api/alerts/unsubscribe') return await handleBrowserUnsubscribe(request, env);
      if (url.pathname === '/api/alerts/one-click-unsubscribe') return await handleOneClickUnsubscribe(request, env, url);
      if (url.pathname === '/api/webhooks/resend') return await handleResendWebhook(request, env);
      if (url.pathname === '/api/admin/alerts/stats') return await handleAdminStats(request, env);
      if (url.pathname === '/api/admin/alerts/run') return await handleAdminRun(request, env);

      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        throw new ApiError(404, 'not_found', '接口不存在');
      }
      const assetResponse = await env.ASSETS.fetch(request);
      // Enforce strict no-referrer on /alert/* token landing pages; keep strict-origin-when-cross-origin on / so Turnstile receives origin context.
      if (assetResponse.headers.get('content-type')?.includes('text/html')) {
        const headers = new Headers(assetResponse.headers);
        headers.set(
          'Referrer-Policy',
          url.pathname.startsWith('/alert/') ? 'no-referrer' : 'strict-origin-when-cross-origin',
        );
        return new Response(assetResponse.body, {
          status: assetResponse.status,
          statusText: assetResponse.statusText,
          headers,
        });
      }
      return assetResponse;
    } catch (error) {
      // Never leak raw headers, request body, SQL diagnostics, or secret-bearing exceptions.
      const e = error instanceof ApiError ? error : new ApiError(503, 'service_unavailable', '服务暂时不可用，请稍后重试');
      return json({ error: { code: e.code, message: e.message } }, e.status);
    }
  },

  async queue(batch: MessageBatch<AlertQueueMessage>, env: Env): Promise<void> {
    await handleAlertQueueBatch(batch, env);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const summary = await runScheduledRecovery(env, new Date(controller.scheduledTime));
    console.log('Scheduled alert recovery complete', { cron: controller.cron, ...summary });
  },
};
