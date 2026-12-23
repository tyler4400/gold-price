import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AlertApiError,
  extractAndClearLocationToken,
  fetchAlertConfig,
  formatThresholdSummary,
  parseDecimalPriceToCents,
  resolveAlertLandingMode,
  validateEmailInput,
} from "./alerts";

vi.mock("@/hooks/use-theme", () => ({
  useTheme: () => ({ theme: "light", resolvedTheme: "light", cycleTheme: () => {} }),
}));
vi.mock("@/components/theme/theme-toggle-button", () => ({
  ThemeToggleButton: () => null,
}));

const { AlertLandingPage } = await import("../components/alert-pages");
const { PriceAlertModal } = await import("../components/price-alert-modal");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("client alert helpers", () => {
  it("parses exact decimal prices up to 2 decimal places without float drift", () => {
    expect(parseDecimalPriceToCents("")).toEqual({ cents: null, error: null });
    expect(parseDecimalPriceToCents("650")).toEqual({ cents: 65000, error: null });
    expect(parseDecimalPriceToCents("650.5")).toEqual({ cents: 65050, error: null });
    expect(parseDecimalPriceToCents("650.05")).toEqual({ cents: 65005, error: null });
    expect(parseDecimalPriceToCents("650.045").error).toBeTruthy();
    expect(parseDecimalPriceToCents("0").error).toBeTruthy();
    expect(parseDecimalPriceToCents("-10").error).toBeTruthy();
    expect(parseDecimalPriceToCents("abc").error).toBeTruthy();
  });

  it("validates email syntax safely", () => {
    expect(validateEmailInput("user+gold@example.com")).toBeNull();
    expect(validateEmailInput("first.last@sub.example.cn")).toBeNull();
    expect(validateEmailInput("")).toBeTruthy();
    expect(validateEmailInput("Name <a@example.com>")).toBeTruthy();
    expect(validateEmailInput("a@b")).toBeTruthy();
  });

  it("formats rule threshold summaries and resolves landing page routes", () => {
    expect(formatThresholdSummary(650, 720.5)).toBe("低于 650.00 元/克 或 高于 720.50 元/克");
    expect(formatThresholdSummary(650, null)).toBe("低于 650.00 元/克");
    expect(formatThresholdSummary(null, 720)).toBe("高于 720.00 元/克");

    expect(resolveAlertLandingMode("/alert/confirm")).toBe("confirm");
    expect(resolveAlertLandingMode("/alert/manage/")).toBe("manage");
    expect(resolveAlertLandingMode("/alert/unsubscribe")).toBe("unsubscribe");
    expect(resolveAlertLandingMode("/")).toBeNull();
  });

  it("extracts token strictly from URI fragment and scrubs fragment and accidental query token", () => {
    const replaced: string[] = [];
    const hist = {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
        replaced.push(String(url ?? ""));
      },
    };

    const tok1 = extractAndClearLocationToken(
      { pathname: "/alert/confirm", search: "", hash: "#token=abc.def_123" },
      hist,
    );
    expect(tok1).toBe("abc.def_123");
    expect(replaced).toEqual(["/alert/confirm"]);

    replaced.length = 0;
    const tok2 = extractAndClearLocationToken(
      { pathname: "/alert/manage", search: "?token=leaked&from=mail", hash: "" },
      hist,
    );
    expect(tok2).toBe("");
    expect(replaced).toEqual(["/alert/manage?from=mail"]);

    replaced.length = 0;
    const tok3 = extractAndClearLocationToken(
      { pathname: "/alert/unsubscribe", search: "", hash: "" },
      hist,
    );
    expect(tok3).toBe("");
    expect(replaced).toEqual([]);
  });

  it("P2-R2-11: wraps network errors cleanly and composes external AbortSignal with timeout", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      seenSignal = init?.signal ?? undefined;
      throw new TypeError("fetch failed");
    });

    await expect(fetchAlertConfig(controller.signal)).rejects.toMatchObject({
      status: 0,
      code: "network_error",
    });
    expect(seenSignal).toBeDefined();
    expect(seenSignal).not.toBe(controller.signal);

    await fetchAlertConfig(controller.signal).catch((err: unknown) => {
      expect(err).toBeInstanceOf(AlertApiError);
    });
  });

  it("P2-R3-08 & P2-R4-07: classifies body-read timeout as network_error and external AbortController cancellation as aborted", async () => {
    // 1. Timeout during body reading -> AlertApiError(0, "network_error")
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return {
        ok: true,
        status: 200,
        json: async () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
      } as unknown as Response;
    });

    const timedOut = new AbortController();
    timedOut.abort(new DOMException("Timeout", "TimeoutError"));
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timedOut.signal);

    await expect(fetchAlertConfig()).rejects.toMatchObject({
      status: 0,
      code: "network_error",
    });

    vi.restoreAllMocks();

    // 2. Real external AbortController cancellation during hanging response.json() -> AlertApiError(0, "aborted")
    const bodyAbortController = new AbortController();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sig = init?.signal;
      return {
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            sig?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          }),
      } as unknown as Response;
    });

    const bodyReadPromise = fetchAlertConfig(bodyAbortController.signal);
    queueMicrotask(() => bodyAbortController.abort());
    await expect(bodyReadPromise).rejects.toMatchObject({
      status: 0,
      code: "aborted",
    });
    expect(bodyAbortController.signal.aborted).toBe(true);

    // 3. External AbortController cancellation during fetch() -> AlertApiError(0, "aborted")
    const fetchAbortController = new AbortController();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const sig = init?.signal;
      return new Promise((_resolve, reject) => {
        sig?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    const fetchPromise = fetchAlertConfig(fetchAbortController.signal);
    queueMicrotask(() => fetchAbortController.abort());
    await expect(fetchPromise).rejects.toMatchObject({
      status: 0,
      code: "aborted",
    });
  });

  it("P2-R2-10: PriceAlertModal renders valid matching tabpanels for every tab aria-controls", () => {
    for (const initialTab of ["subscribe", "manage"] as const) {
      const html = renderToStaticMarkup(
        createElement(PriceAlertModal, {
          open: true,
          initialTab,
          currentPrice: 700,
          priceDate: "2026-06-10",
          onClose: () => {},
        }),
      );
      const controls = [...html.matchAll(/aria-controls="([^"]+)"/g)].map((m) => m[1]);
      expect(controls).toHaveLength(2);
      for (const id of controls) {
        expect(html).toContain(`role="tabpanel" id="${id}"`);
      }
    }
  });

  it("P2-11: confirm and unsubscribe landing pages render explicit error guidance when token is missing", () => {
    const confirmHtml = renderToStaticMarkup(
      createElement(AlertLandingPage, { initialMode: "confirm", initialToken: "" }),
    );
    expect(confirmHtml).toContain("确认链接无效或缺少凭据");
    expect(confirmHtml).toContain("/?action=subscribe");

    const unsubHtml = renderToStaticMarkup(
      createElement(AlertLandingPage, { initialMode: "unsubscribe", initialToken: "" }),
    );
    expect(unsubHtml).toContain("退订链接无效或缺少凭据");
    expect(unsubHtml).toContain("/?action=manage");
  });
});
