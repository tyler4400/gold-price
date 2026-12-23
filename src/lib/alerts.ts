export interface AlertConfig {
  enabled: boolean;
  turnstile_site_key: string | null;
  item_key: "sge_au9999";
}

export interface AlertRuleSummary {
  lower_price: number | null;
  upper_price: number | null;
  enabled: boolean;
  last_notified_date: string | null;
  updated_at?: string | null;
}

export interface ConfirmResponse {
  status: "active";
  email_masked: string;
  rule: AlertRuleSummary | null;
  manage_token: string;
}

export interface ManagedAlertResponse {
  email_masked: string;
  status: string;
  rule: AlertRuleSummary | null;
}

export class AlertApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const REQUEST_TIMEOUT_MS = 15_000;

function createRequestSignal(externalSignal?: AbortSignal | null): { signal: AbortSignal; cleanup: () => void } {
  if (!externalSignal) {
    return { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cleanup: () => {} };
  }
  if (typeof AbortSignal.any === "function") {
    return {
      signal: AbortSignal.any([externalSignal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      cleanup: () => {},
    };
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal.reason);
  if (externalSignal.aborted) {
    controller.abort(externalSignal.reason);
  } else {
    externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), REQUEST_TIMEOUT_MS);
  return {
    signal: controller.signal,
    cleanup: () => {
      globalThis.clearTimeout(timer);
      externalSignal.removeEventListener("abort", onAbort);
    },
  };
}

async function requestAlertJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const { signal, cleanup } = createRequestSignal(init.signal);
  // P2-R3-08: Keep timeout & abort listeners active through BOTH fetch() AND response.json() body reading.
  try {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        cache: "no-store",
        headers: {
          Accept: "application/json",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
        signal,
      });
    } catch {
      if (init.signal?.aborted) {
        throw new AlertApiError(0, "aborted", "请求已取消");
      }
      throw new AlertApiError(0, "network_error", "网络连接超时或暂时异常，请稍后重试");
    }

    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      if (init.signal?.aborted) {
        throw new AlertApiError(0, "aborted", "请求已取消");
      }
      if (signal.aborted) {
        throw new AlertApiError(0, "network_error", "网络连接超时或暂时异常，请稍后重试");
      }
      if (!response.ok) {
        throw new AlertApiError(response.status, "http_error", `请求失败（HTTP ${response.status}），请稍后重试`);
      }
      throw new AlertApiError(500, "invalid_json", "服务响应格式异常，请稍后重试");
    }

    if (!response.ok) {
      const err =
        payload && typeof payload === "object" && "error" in payload
          ? (payload as { error?: { code?: string; message?: string } }).error
          : undefined;
      throw new AlertApiError(
        response.status,
        err?.code ?? "http_error",
        err?.message ?? `请求失败（HTTP ${response.status}），请稍后重试`,
      );
    }
    return payload as T;
  } finally {
    cleanup();
  }
}

export function fetchAlertConfig(signal?: AbortSignal): Promise<AlertConfig> {
  return requestAlertJson<AlertConfig>("/api/alerts/config", { method: "GET", signal });
}

export function subscribeAlert(params: {
  email: string;
  lower_price?: string | number | null;
  upper_price?: string | number | null;
  turnstile_token: string;
}): Promise<{ message: string }> {
  const body: Record<string, unknown> = {
    email: params.email.trim(),
    turnstile_token: params.turnstile_token,
  };
  if (params.lower_price !== undefined && params.lower_price !== null && params.lower_price !== "") {
    body.lower_price = params.lower_price;
  }
  if (params.upper_price !== undefined && params.upper_price !== null && params.upper_price !== "") {
    body.upper_price = params.upper_price;
  }
  return requestAlertJson<{ message: string }>("/api/alerts/subscribe", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function requestManageLink(params: {
  email: string;
  turnstile_token: string;
}): Promise<{ message: string }> {
  return requestAlertJson<{ message: string }>("/api/alerts/manage-link", {
    method: "POST",
    body: JSON.stringify({
      email: params.email.trim(),
      turnstile_token: params.turnstile_token,
    }),
  });
}

export function confirmAlert(token: string): Promise<ConfirmResponse> {
  return requestAlertJson<ConfirmResponse>("/api/alerts/confirm", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export function unsubscribeAlert(token: string): Promise<{ status: "unsubscribed" }> {
  return requestAlertJson<{ status: "unsubscribed" }>("/api/alerts/unsubscribe", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export function fetchManagedAlert(token: string, signal?: AbortSignal): Promise<ManagedAlertResponse> {
  return requestAlertJson<ManagedAlertResponse>("/api/alerts/manage", {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
}

export function updateManagedAlert(
  token: string,
  params: {
    lower_price?: string | number | null;
    upper_price?: string | number | null;
    enabled: boolean;
  },
): Promise<{ rule: AlertRuleSummary }> {
  const body: Record<string, unknown> = { enabled: params.enabled };
  if (params.lower_price !== undefined && params.lower_price !== null && params.lower_price !== "") {
    body.lower_price = params.lower_price;
  } else {
    body.lower_price = null;
  }
  if (params.upper_price !== undefined && params.upper_price !== null && params.upper_price !== "") {
    body.upper_price = params.upper_price;
  } else {
    body.upper_price = null;
  }
  return requestAlertJson<{ rule: AlertRuleSummary }>("/api/alerts/manage", {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

export function deleteManagedAlert(token: string): Promise<{ status: "unsubscribed" }> {
  return requestAlertJson<{ status: "unsubscribed" }>("/api/alerts/manage", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
}

export function parseDecimalPriceToCents(raw: string): { cents: number | null; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { cents: null, error: null };
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return { cents: null, error: "请输入大于 0 的数字（最多两位小数）" };
  }
  const [wholeRaw = "", fracRaw = ""] = trimmed.split(".");
  if (fracRaw.length > 2) return { cents: null, error: "最多支持两位小数" };
  if (wholeRaw.length > 6) return { cents: null, error: "输入价格超出合理范围" };
  const whole = Number.parseInt(wholeRaw, 10);
  const frac = fracRaw.length === 0 ? 0 : fracRaw.length === 1 ? Number.parseInt(fracRaw, 10) * 10 : Number.parseInt(fracRaw, 10);
  const cents = whole * 100 + frac;
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > 99_999_999) {
    return { cents: null, error: "价格须大于 0 且不超过 999999.99" };
  }
  return { cents, error: null };
}

export function validateEmailInput(raw: string): string | null {
  const email = raw.trim();
  if (!email) return "请输入邮箱地址";
  if (email.length > 254 || /[\s<>(),;:\\"]/.test(email)) return "邮箱格式不正确";
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@")) return "邮箱格式不正确";
  const domain = email.slice(at + 1);
  if (!domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")) return "邮箱格式不正确";
  return null;
}

/**
 * Extracts token strictly from URI fragment (#token=...), then immediately scrubs
 * any fragment or accidental query token from the browser address bar without touching localStorage.
 */
export function extractAndClearLocationToken(
  loc: Pick<Location, "hash" | "search" | "pathname"> = window.location,
  hist: Pick<History, "replaceState"> = window.history,
): string {
  const hash = loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
  const hashParams = new URLSearchParams(hash);
  const token = hashParams.get("token")?.trim() ?? "";

  const searchParams = new URLSearchParams(loc.search);
  const hadQueryToken = searchParams.has("token");
  if (hadQueryToken) {
    searchParams.delete("token");
  }

  if (token || hashParams.has("token") || hadQueryToken) {
    const cleanSearch = searchParams.toString();
    hist.replaceState(null, "", `${loc.pathname}${cleanSearch ? `?${cleanSearch}` : ""}`);
  }
  return token;
}

export type AlertLandingMode = "confirm" | "manage" | "unsubscribe";

export function resolveAlertLandingMode(pathname: string): AlertLandingMode | null {
  const normalized = pathname.replace(/\/+$/, "");
  if (normalized === "/alert/confirm") return "confirm";
  if (normalized === "/alert/manage") return "manage";
  if (normalized === "/alert/unsubscribe") return "unsubscribe";
  return null;
}

export function formatThresholdSummary(lower: number | null, upper: number | null): string {
  const parts: string[] = [];
  if (lower !== null) parts.push(`低于 ${lower.toFixed(2)} 元/克`);
  if (upper !== null) parts.push(`高于 ${upper.toFixed(2)} 元/克`);
  return parts.join(" 或 ") || "未设置";
}
