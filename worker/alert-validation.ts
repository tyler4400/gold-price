import { ApiError } from './validation.ts';

const MAX_PRICE_CENTS = 99_999_999; // 999,999.99 CNY/g
const MAX_EMAIL_LENGTH = 254;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], code: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new ApiError(400, code, `请求包含不支持的字段：${key}`);
    }
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeAndValidateEmail(raw: unknown): { email: string; emailNormalized: string } {
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'invalid_email', '请输入有效的邮箱地址');
  }
  // Reject control characters, newlines, display names, or multi-address forms before trimming.
  if (hasControlChar(raw) || /[<>(),;:\\"\s]/.test(raw.trim())) {
    throw new ApiError(400, 'invalid_email', '邮箱格式不正确');
  }
  const email = raw.trim();
  if (email.length < 3 || email.length > MAX_EMAIL_LENGTH) {
    throw new ApiError(400, 'invalid_email', '邮箱格式不正确');
  }
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) {
    throw new ApiError(400, 'invalid_email', '邮箱格式不正确');
  }
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (
    local.length > 64 ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)
  ) {
    throw new ApiError(400, 'invalid_email', '邮箱格式不正确');
  }
  if (domain.length < 3 || domain.length > 253 || !domain.includes('.')) {
    throw new ApiError(400, 'invalid_email', '邮箱格式不正确');
  }
  const labels = domain.split('.');
  const tld = labels[labels.length - 1] ?? '';
  if (
    tld.length < 2 ||
    !/^[A-Za-z]{2,63}$/.test(tld) ||
    labels.some(label => label.length === 0 || label.length > 63 || label.startsWith('-') || label.endsWith('-') || !/^[A-Za-z0-9-]+$/.test(label))
  ) {
    throw new ApiError(400, 'invalid_email', '邮箱格式不正确');
  }
  // Preserve '+' tags and dots; only lowercase for deduplication per architecture spec.
  return { email, emailNormalized: email.toLowerCase() };
}

/**
 * Exact decimal-to-cents parser without floating-point rounding drift.
 * Accepts positive numbers or decimal strings with at most 2 decimal places.
 */
export function parsePriceToCents(raw: unknown, label: string): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  let text: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new ApiError(400, 'invalid_price', `${label}必须是有效正数`);
    }
    text = String(raw);
  } else if (typeof raw === 'string') {
    text = raw.trim();
  } else {
    throw new ApiError(400, 'invalid_price', `${label}必须是有效数字`);
  }

  if (!/^\d+(?:\.\d+)?$/.test(text)) {
    throw new ApiError(400, 'invalid_price', `${label}必须是大于 0 的十进制数字（最多两位小数）`);
  }
  const [wholeRaw = '', fracRaw = ''] = text.split('.');
  if (fracRaw.length > 2) {
    throw new ApiError(400, 'invalid_price', `${label}最多支持两位小数`);
  }
  if (wholeRaw.length > 6) {
    throw new ApiError(400, 'invalid_price', `${label}超出合理范围`);
  }
  const whole = Number.parseInt(wholeRaw, 10);
  const frac = fracRaw.length === 0 ? 0 : fracRaw.length === 1 ? Number.parseInt(fracRaw, 10) * 10 : Number.parseInt(fracRaw, 10);
  const cents = whole * 100 + frac;
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_PRICE_CENTS) {
    throw new ApiError(400, 'invalid_price', `${label}必须大于 0 且不超过 999999.99 元/克`);
  }
  return cents;
}

export interface ValidatedPrices {
  lowerCents: number | null;
  upperCents: number | null;
  lowerPrice: number | null;
  upperPrice: number | null;
}

export function validateRulePrices(lowerRaw: unknown, upperRaw: unknown): ValidatedPrices {
  const lowerCents = parsePriceToCents(lowerRaw, '下限价格');
  const upperCents = parsePriceToCents(upperRaw, '上限价格');
  if (lowerCents === null && upperCents === null) {
    throw new ApiError(400, 'invalid_rule', '低于下限和高于上限至少需要填写一项');
  }
  if (lowerCents !== null && upperCents !== null && lowerCents >= upperCents) {
    throw new ApiError(400, 'invalid_rule', '下限价格必须严格小于上限价格');
  }
  return {
    lowerCents,
    upperCents,
    lowerPrice: lowerCents === null ? null : lowerCents / 100,
    upperPrice: upperCents === null ? null : upperCents / 100,
  };
}

export interface SubscribeInput extends ValidatedPrices {
  email: string;
  emailNormalized: string;
  turnstileToken: string;
}

export function validateSubscribeBody(body: unknown): SubscribeInput {
  if (!isObject(body)) throw new ApiError(400, 'invalid_body', '请求体必须为 JSON 对象');
  rejectUnknownKeys(body, ['email', 'lower_price', 'upper_price', 'turnstile_token'], 'invalid_body');
  const { email, emailNormalized } = normalizeAndValidateEmail(body.email);
  const prices = validateRulePrices(body.lower_price, body.upper_price);
  const turnstileToken = typeof body.turnstile_token === 'string' ? body.turnstile_token.trim() : '';
  return { email, emailNormalized, ...prices, turnstileToken };
}

export interface ManageLinkInput {
  email: string;
  emailNormalized: string;
  turnstileToken: string;
}

export function validateManageLinkBody(body: unknown): ManageLinkInput {
  if (!isObject(body)) throw new ApiError(400, 'invalid_body', '请求体必须为 JSON 对象');
  rejectUnknownKeys(body, ['email', 'turnstile_token'], 'invalid_body');
  const { email, emailNormalized } = normalizeAndValidateEmail(body.email);
  const turnstileToken = typeof body.turnstile_token === 'string' ? body.turnstile_token.trim() : '';
  return { email, emailNormalized, turnstileToken };
}

export interface ManageUpdateInput extends ValidatedPrices {
  enabled: boolean;
}

export function validateManageUpdateBody(body: unknown): ManageUpdateInput {
  if (!isObject(body)) throw new ApiError(400, 'invalid_body', '请求体必须为 JSON 对象');
  rejectUnknownKeys(body, ['lower_price', 'upper_price', 'enabled'], 'invalid_body');
  const prices = validateRulePrices(body.lower_price, body.upper_price);
  const enabled = body.enabled === undefined ? true : body.enabled;
  if (typeof enabled !== 'boolean') {
    throw new ApiError(400, 'invalid_rule', 'enabled 必须为布尔值');
  }
  return { ...prices, enabled };
}

export function validateTokenBody(body: unknown): string {
  if (!isObject(body)) throw new ApiError(400, 'invalid_body', '请求体必须为 JSON 对象');
  rejectUnknownKeys(body, ['token'], 'invalid_body');
  if (typeof body.token !== 'string') throw new ApiError(400, 'invalid_token', '缺少有效凭据');
  const token = body.token.trim();
  if (token.length < 16 || token.length > 1024) throw new ApiError(400, 'invalid_token', '凭据格式无效');
  return token;
}

export async function readBoundedBytes(request: Request, maxBytes = 64 * 1024): Promise<Uint8Array> {
  const tooLarge = () => new ApiError(413, 'payload_too_large', `请求体不能超过 ${Math.floor(maxBytes / 1024)} KiB`);
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > maxBytes) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readBoundedText(request: Request, maxBytes = 64 * 1024): Promise<string> {
  const bytes = await readBoundedBytes(request, maxBytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ApiError(400, 'invalid_encoding', '请求体必须为有效 UTF-8 文本');
  }
}
