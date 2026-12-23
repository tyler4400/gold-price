import type { D1Database } from '@cloudflare/workers-types';

export type BudgetBucket = 'auth' | 'alert';

/**
 * Atomically refunds a message's ACTUALLY reserved budget at most once, and ONLY if no provider send was attempted.
 * Requires budget_reserved = 1 so unreserved budget_exhausted rows can never decrement the daily counter.
 */
export async function refundUnattemptedMessageBudget(
  db: D1Database,
  messageId: string,
  now = new Date(),
): Promise<boolean> {
  const nowIso = now.toISOString();
  const [, marked] = await db.batch<{ id: string }>([
    db
      .prepare(
        `UPDATE email_daily_budget
         SET used = MAX(used - 1, 0), updated_at = ?1
         WHERE (utc_day, bucket) IN (
           SELECT budget_utc_day, budget_bucket
           FROM email_messages
           WHERE id = ?2
             AND budget_utc_day IS NOT NULL
             AND budget_bucket IS NOT NULL
             AND budget_reserved = 1
             AND budget_refunded = 0
             AND provider_attempted = 0
         )`,
      )
      .bind(nowIso, messageId),
    db
      .prepare(
        `UPDATE email_messages
         SET budget_refunded = 1, updated_at = ?1
         WHERE id = ?2
           AND budget_utc_day IS NOT NULL
           AND budget_bucket IS NOT NULL
           AND budget_reserved = 1
           AND budget_refunded = 0
           AND provider_attempted = 0
         RETURNING id`,
      )
      .bind(nowIso, messageId),
  ]);
  return Boolean(marked?.results[0]);
}
