import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/hooks/use-theme";

interface TurnstileApi {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      action?: string;
      theme?: "light" | "dark" | "auto";
      size?: "normal" | "compact" | "flexible";
      language?: string;
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: (errorCode?: string) => void;
    },
  ): string;
  reset(widgetId?: string): void;
  remove(widgetId?: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_LOAD_TIMEOUT_MS = 12_000;
let scriptLoadPromise: Promise<TurnstileApi> | null = null;

function loadTurnstileScript(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptLoadPromise) return scriptLoadPromise;

  scriptLoadPromise = new Promise<TurnstileApi>((resolve, reject) => {
    // Remove any previously failed/stale script element before injecting a fresh one.
    for (const stale of document.querySelectorAll<HTMLScriptElement>('script[data-turnstile-script="true"]')) {
      stale.remove();
    }

    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.dataset.turnstileScript = "true";

    const fail = (message: string) => {
      window.clearTimeout(timer);
      script.remove();
      scriptLoadPromise = null;
      reject(new Error(message));
    };

    const timer = window.setTimeout(() => {
      fail("人机验证组件加载超时，请点击下方重新加载");
    }, SCRIPT_LOAD_TIMEOUT_MS);

    script.onload = () => {
      window.clearTimeout(timer);
      if (window.turnstile) {
        resolve(window.turnstile);
      } else {
        script.remove();
        scriptLoadPromise = null;
        reject(new Error("人机验证组件初始化异常，请点击下方重新加载"));
      }
    };

    script.onerror = () => {
      fail("人机验证组件加载失败，请检查网络或广告拦截设置后重试");
    };

    document.head.appendChild(script);
  });

  return scriptLoadPromise;
}

export function TurnstileWidget({
  siteKey,
  action,
  resetSignal,
  onToken,
}: {
  siteKey: string;
  action: "subscribe" | "manage_link";
  resetSignal: number;
  onToken: (token: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;

  const { resolvedTheme } = useTheme();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [compact, setCompact] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 360 : false,
  );

  // P2-R2-09: Dynamically switch between compact and normal Turnstile size whenever container width crosses 300px.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth || el.parentElement?.clientWidth || window.innerWidth;
      if (width > 0) {
        setCompact(width < 300);
      }
    };
    measure();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let rafId: number | null = null;
    let mountedWidgetId: string | null = null;
    setLoadError(null);
    onTokenRef.current("");

    void loadTurnstileScript()
      .then((api) => {
        if (cancelled) return;
        // Wait one frame so parent <dialog>.showModal() completes top-layer layout before Turnstile initializes.
        rafId = window.requestAnimationFrame(() => {
          if (cancelled || !containerRef.current) return;
          containerRef.current.innerHTML = "";
          const availableWidth =
            containerRef.current.clientWidth ||
            containerRef.current.parentElement?.clientWidth ||
            window.innerWidth;
          const size: "normal" | "compact" = compact || (availableWidth > 0 && availableWidth < 300) ? "compact" : "normal";

          const isActive = () => !cancelled && mountedWidgetId !== null && widgetIdRef.current === mountedWidgetId;

          mountedWidgetId = api.render(containerRef.current, {
            sitekey: siteKey,
            action,
            theme: resolvedTheme,
            size,
            language: "zh-cn",
            callback: (token) => {
              if (!isActive()) return;
              setLoadError(null);
              onTokenRef.current(token);
            },
            "expired-callback": () => {
              if (!isActive()) return;
              onTokenRef.current("");
            },
            "error-callback": (errorCode?: string) => {
              if (!isActive()) return;
              onTokenRef.current("");
              const codeSuffix = errorCode ? `（错误码 ${errorCode}）` : "";
              console.warn("Turnstile verification failed", { errorCode });
              setLoadError(`人机验证未通过${codeSuffix}，如开启了代理、广告拦截或浏览器调试请尝试切换网络或无痕窗口后重试`);
            },
          });
          widgetIdRef.current = mountedWidgetId;
        });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : "人机验证加载失败");
        }
      });

    return () => {
      cancelled = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      const toRemove = mountedWidgetId ?? widgetIdRef.current;
      if (widgetIdRef.current === toRemove) {
        widgetIdRef.current = null;
      }
      if (toRemove && window.turnstile) {
        try {
          window.turnstile.remove(toRemove);
        } catch {
          // Ignore unmount cleanup errors.
        }
      }
    };
  }, [siteKey, action, resolvedTheme, compact, retryCount]);

  useEffect(() => {
    if (resetSignal === 0) return;
    onTokenRef.current("");
    if (widgetIdRef.current && window.turnstile) {
      try {
        window.turnstile.reset(widgetIdRef.current);
      } catch {
        // Ignore reset failures if unmounted.
      }
    }
  }, [resetSignal]);

  return (
    <div className="turnstile-box">
      <div ref={containerRef} className="turnstile-mount" />
      {loadError && (
        <div className="turnstile-retry-row" role="alert">
          <p className="field-error">{loadError}</p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setLoadError(null);
              setRetryCount((n) => n + 1);
            }}
          >
            重新加载人机验证
          </Button>
        </div>
      )}
    </div>
  );
}
