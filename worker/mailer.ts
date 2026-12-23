import type { Env } from './env.ts';
import { isNonEmpty } from './env.ts';

export type MailKind = 'confirm' | 'manage' | 'alert';

export interface ResendSendParams {
  kind: MailKind;
  tagId: string;
  idempotencyKey: string;
  from?: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

export type ResendSendOutcome =
  | {
      outcome: 'accepted';
      resendId: string;
      dailyQuotaUsed: number | null;
      monthlyQuotaUsed: number | null;
    }
  | {
      outcome: 'quota_exceeded';
      code: string;
      message: string;
    }
  | {
      outcome: 'permanent_error';
      code: string;
      message: string;
      confirmedUnconsumed: boolean;
    }
  | {
      outcome: 'retryable_error';
      code: string;
      message: string;
      delaySeconds: number;
      ambiguousDelivery: boolean;
    };

function parseHeaderInt(headers: Headers, name: string): number | null {
  const raw = headers.get(name)?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseRetryAfter(headers: Headers, fallbackSeconds: number): number {
  const raw = headers.get('retry-after')?.trim();
  if (!raw) return fallbackSeconds;
  if (/^\d+$/.test(raw)) {
    const secs = Number.parseInt(raw, 10);
    return Math.min(Math.max(secs, 5), 600);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const secs = Math.ceil((dateMs - Date.now()) / 1000);
    return Math.min(Math.max(secs, 5), 600);
  }
  return fallbackSeconds;
}

interface ResendApiBody {
  id?: string;
  name?: string;
  message?: string;
}

export async function sendResendEmail(env: Env, params: ResendSendParams): Promise<ResendSendOutcome> {
  const from = params.from?.trim() || env.MAIL_FROM?.trim() || '';
  if (!isNonEmpty(env.RESEND_API_KEY) || !from) {
    return {
      outcome: 'permanent_error',
      code: 'missing_mail_config',
      message: '未配置发信密钥或发件人地址',
      confirmedUnconsumed: true,
    };
  }

  let response: Response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': params.idempotencyKey,
      },
      body: JSON.stringify({
        from,
        to: [params.to],
        subject: params.subject,
        html: params.html,
        text: params.text,
        ...(params.headers ? { headers: params.headers } : {}),
        tags: [
          { name: 'app', value: 'gold-price' },
          { name: 'kind', value: params.kind },
          { name: 'msg_id', value: params.tagId },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    return {
      outcome: 'retryable_error',
      code: 'network_error',
      message: error instanceof Error ? error.name : 'network_error',
      delaySeconds: 15,
      ambiguousDelivery: true,
    };
  }

  let body: ResendApiBody = {};
  try {
    const parsed = (await response.json()) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as ResendApiBody;
    }
  } catch {
    // Keep empty body and classify strictly by HTTP status.
  }

  const dailyQuotaUsed = parseHeaderInt(response.headers, 'x-resend-daily-quota');
  const monthlyQuotaUsed = parseHeaderInt(response.headers, 'x-resend-monthly-quota');

  if (response.ok && typeof body.id === 'string' && body.id.trim().length > 0) {
    return {
      outcome: 'accepted',
      resendId: body.id.trim(),
      dailyQuotaUsed,
      monthlyQuotaUsed,
    };
  }

  const errorName = typeof body.name === 'string' ? body.name : `http_${response.status}`;
  const errorMessage = typeof body.message === 'string' ? body.message.slice(0, 200) : `HTTP ${response.status}`;

  if (response.status === 429) {
    if (errorName === 'daily_quota_exceeded' || errorName === 'monthly_quota_exceeded') {
      return { outcome: 'quota_exceeded', code: errorName, message: errorMessage };
    }
    return {
      outcome: 'retryable_error',
      code: errorName,
      message: errorMessage,
      delaySeconds: parseRetryAfter(response.headers, 10),
      ambiguousDelivery: false,
    };
  }

  if (response.status === 409) {
    if (errorName === 'concurrent_idempotent_requests') {
      return {
        outcome: 'retryable_error',
        code: errorName,
        message: errorMessage,
        delaySeconds: 10,
        ambiguousDelivery: true,
      };
    }
    return {
      outcome: 'permanent_error',
      code: errorName,
      message: errorMessage,
      confirmedUnconsumed: false,
    };
  }

  if (response.status >= 500) {
    return {
      outcome: 'retryable_error',
      code: errorName,
      message: errorMessage,
      delaySeconds: 20,
      ambiguousDelivery: true,
    };
  }

  if (response.status === 400 || response.status === 422 || response.status === 401 || response.status === 403) {
    return {
      outcome: 'permanent_error',
      code: errorName,
      message: errorMessage,
      confirmedUnconsumed: true,
    };
  }

  return {
    outcome: 'retryable_error',
    code: errorName,
    message: errorMessage,
    delaySeconds: 20,
    ambiguousDelivery: true,
  };
}
