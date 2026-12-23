import type { RateLimit } from '@cloudflare/workers-types';
import type { Env } from './env.ts';
import { isNonEmpty } from './env.ts';
import { ApiError } from './validation.ts';

interface SiteverifyResponse {
  success: boolean;
  hostname?: string;
  action?: string;
  'error-codes'?: string[];
}

export function clientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
}

export async function enforceRateLimit(
  limiter: RateLimit | undefined,
  key: string,
  options: { requireBinding?: boolean } = {},
): Promise<void> {
  if (!limiter) {
    if (options.requireBinding) {
      throw new ApiError(503, 'alerts_unavailable', '限流配置未就绪，请稍后重试');
    }
    return;
  }
  const { success } = await limiter.limit({ key });
  if (!success) {
    throw new ApiError(429, 'rate_limited', '操作过于频繁，请稍后再试');
  }
}

export async function verifyTurnstileToken(
  env: Env,
  token: string,
  remoteIp: string,
  expectedAction: 'subscribe' | 'manage_link',
): Promise<void> {
  if (!isNonEmpty(env.TURNSTILE_SECRET_KEY)) {
    throw new ApiError(503, 'alerts_unavailable', '提醒服务暂不可用');
  }
  const testMode = env.TURNSTILE_TEST_MODE === 'true';
  const allowedHostnames = (env.TURNSTILE_ALLOWED_HOSTNAMES ?? '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  if (!testMode && allowedHostnames.length === 0) {
    throw new ApiError(503, 'alerts_unavailable', '人机验证域名白名单尚未配置');
  }

  if (!token || token.length > 2048) {
    throw new ApiError(403, 'turnstile_required', '请先完成人机验证');
  }

  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET_KEY);
  form.append('response', token);
  if (remoteIp && remoteIp !== 'unknown') form.append('remoteip', remoteIp);

  let data: SiteverifyResponse;
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new ApiError(403, 'turnstile_failed', '人机验证服务异常，请稍后重试');
    }
    data = (await response.json()) as SiteverifyResponse;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // Fail-closed: reject requests if Turnstile verification cannot be completed.
    throw new ApiError(403, 'turnstile_failed', '人机验证未能通过，请刷新重试');
  }

  if (!data || data.success !== true) {
    throw new ApiError(403, 'turnstile_failed', '人机验证未通过，请重新验证');
  }

  if (testMode) return;

  const host = (data.hostname ?? '').trim().toLowerCase();
  if (!host || !allowedHostnames.includes(host)) {
    throw new ApiError(403, 'turnstile_failed', '人机验证来源不匹配，请刷新页面重试');
  }

  if (data.action !== expectedAction) {
    throw new ApiError(403, 'turnstile_failed', '人机验证动作不匹配，请刷新页面重试');
  }
}
