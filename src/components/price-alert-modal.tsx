import { Bell, CheckCircle2, Info, Mail, ShieldCheck, SlidersHorizontal, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { TurnstileWidget } from "@/components/turnstile-widget";
import {
  AlertApiError,
  fetchAlertConfig,
  parseDecimalPriceToCents,
  requestManageLink,
  subscribeAlert,
  validateEmailInput,
  type AlertConfig,
} from "@/lib/alerts";
import { priceText } from "@/lib/market";

export type AlertModalTab = "subscribe" | "manage";

interface PriceAlertModalProps {
  open: boolean;
  initialTab: AlertModalTab;
  currentPrice?: number;
  priceDate?: string;
  onClose: () => void;
}

export function PriceAlertModal({
  open,
  initialTab,
  currentPrice,
  priceDate,
  onClose,
}: PriceAlertModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const lowerInputRef = useRef<HTMLInputElement>(null);
  const upperInputRef = useRef<HTMLInputElement>(null);
  const subscribeTabRef = useRef<HTMLButtonElement>(null);
  const manageTabRef = useRef<HTMLButtonElement>(null);
  const sessionIdRef = useRef(0);

  const titleId = useId();
  const subscribeTabId = useId();
  const manageTabId = useId();
  const subscribePanelId = useId();
  const managePanelId = useId();
  const emailId = useId();
  const lowerId = useId();
  const upperId = useId();
  const manageEmailId = useId();

  const [tab, setTab] = useState<AlertModalTab>(initialTab);
  const [config, setConfig] = useState<AlertConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [lowerPrice, setLowerPrice] = useState("");
  const [upperPrice, setUpperPrice] = useState("");
  const [manageEmail, setManageEmail] = useState("");
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileReset, setTurnstileReset] = useState(0);

  const [emailError, setEmailError] = useState<string | null>(null);
  const [lowerError, setLowerError] = useState<string | null>(null);
  const [upperError, setUpperError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  useEffect(() => {
    sessionIdRef.current += 1;
    if (open) {
      setTab(initialTab);
    } else {
      setEmail("");
      setLowerPrice("");
      setUpperPrice("");
      setManageEmail("");
      setEmailError(null);
      setLowerError(null);
      setUpperError(null);
      setFormError(null);
      setSuccessMessage(null);
      setTurnstileToken("");
      setSubmitting(false);
      setConfigError(null);
    }
  }, [initialTab, open]);

  // Open/close native <dialog> via showModal() so browser manages top layer, inert backdrop, Esc, and focus return.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback for browsers without native closedby="any" (e.g. Safari): require pointerdown & pointerup outside.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom;
    };
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) dialog.close();
      pressedOutside = false;
    };
    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setConfigLoading(true);
    setConfigError(null);
    void fetchAlertConfig(controller.signal)
      .then((data) => {
        setConfig(data);
        setConfigLoading(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setConfigError(error instanceof Error ? error.message : "无法读取提醒服务配置");
        setConfigLoading(false);
      });
    return () => controller.abort();
  }, [open]);

  function switchTab(next: AlertModalTab) {
    if (submitting || next === tab) return;
    sessionIdRef.current += 1;
    setTab(next);
    setEmailError(null);
    setLowerError(null);
    setUpperError(null);
    setFormError(null);
    setSuccessMessage(null);
    setTurnstileToken("");
    setTurnstileReset((n) => n + 1);
  }

  function handleTabKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (submitting) return;
    let next: AlertModalTab | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      next = tab === "subscribe" ? "manage" : "subscribe";
    } else if (e.key === "Home") {
      next = "subscribe";
    } else if (e.key === "End") {
      next = "manage";
    }
    if (!next) return;
    e.preventDefault();
    switchTab(next);
    if (next === "subscribe") subscribeTabRef.current?.focus();
    else manageTabRef.current?.focus();
  }

  function applyQuickOffset(direction: "lower" | "upper", delta: number) {
    if (currentPrice === undefined) return;
    const target = Math.max(0.01, Math.round((currentPrice + delta) * 100) / 100);
    if (direction === "lower") {
      setLowerPrice(target.toFixed(2));
      setLowerError(null);
    } else {
      setUpperPrice(target.toFixed(2));
      setUpperError(null);
    }
    setFormError(null);
  }

  async function handleSubscribeSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setFormError(null);
    setSuccessMessage(null);

    const eErr = validateEmailInput(email);
    const lParsed = parseDecimalPriceToCents(lowerPrice);
    const uParsed = parseDecimalPriceToCents(upperPrice);

    setEmailError(eErr);
    setLowerError(lParsed.error);
    setUpperError(uParsed.error);

    if (eErr) {
      emailInputRef.current?.focus();
      return;
    }
    if (lParsed.error) {
      lowerInputRef.current?.focus();
      return;
    }
    if (uParsed.error) {
      upperInputRef.current?.focus();
      return;
    }
    if (lParsed.cents === null && uParsed.cents === null) {
      setFormError("请至少设置「低于下限」或「高于上限」中的一项");
      lowerInputRef.current?.focus();
      return;
    }
    if (lParsed.cents !== null && uParsed.cents !== null && lParsed.cents >= uParsed.cents) {
      setFormError("下限价格必须严格小于上限价格");
      lowerInputRef.current?.focus();
      return;
    }
    if (!turnstileToken) {
      setFormError("请先完成下方人机验证");
      return;
    }

    const reqSession = sessionIdRef.current;
    setSubmitting(true);
    try {
      const res = await subscribeAlert({
        email,
        lower_price: lowerPrice.trim() || null,
        upper_price: upperPrice.trim() || null,
        turnstile_token: turnstileToken,
      });
      if (sessionIdRef.current !== reqSession) return;
      setSuccessMessage(res.message);
      setTurnstileReset((n) => n + 1);
    } catch (error: unknown) {
      if (sessionIdRef.current !== reqSession) return;
      setFormError(error instanceof AlertApiError ? error.message : "提交失败，请稍后重试");
      setTurnstileReset((n) => n + 1);
    } finally {
      if (sessionIdRef.current === reqSession) {
        setSubmitting(false);
      }
    }
  }

  async function handleManageLinkSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setFormError(null);
    setSuccessMessage(null);

    const eErr = validateEmailInput(manageEmail);
    setEmailError(eErr);
    if (eErr) {
      emailInputRef.current?.focus();
      return;
    }
    if (!turnstileToken) {
      setFormError("请先完成下方人机验证");
      return;
    }

    const reqSession = sessionIdRef.current;
    setSubmitting(true);
    try {
      const res = await requestManageLink({
        email: manageEmail,
        turnstile_token: turnstileToken,
      });
      if (sessionIdRef.current !== reqSession) return;
      setSuccessMessage(res.message);
      setTurnstileReset((n) => n + 1);
    } catch (error: unknown) {
      if (sessionIdRef.current !== reqSession) return;
      setFormError(error instanceof AlertApiError ? error.message : "发送失败，请稍后重试");
      setTurnstileReset((n) => n + 1);
    } finally {
      if (sessionIdRef.current === reqSession) {
        setSubmitting(false);
      }
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="alert-dialog"
      {...({ closedby: "any" } as Record<string, string>)}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = "";
        onClose();
      }}
    >
      <div className="alert-dialog-surface">
        <div className="alert-dialog-header">
          <div className="alert-dialog-title-wrap">
            <span className="alert-dialog-badge" aria-hidden="true">
              <Bell className="size-4" />
            </span>
            <div>
              <h1 id={titleId} className="alert-dialog-title">
                Au99.99 到价邮件提醒
              </h1>
              <p className="alert-dialog-subtitle">
                仅监控上金所基础金价 Au99.99 · 严格越过阈值触发 · 北京时间每日最多一封
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="关闭弹窗"
            onClick={() => dialogRef.current?.close()}
          >
            <X />
          </Button>
        </div>

        {currentPrice !== undefined && (
          <div className="alert-price-banner">
            <div>
              <span className="alert-price-banner-label">当前最新参考价</span>
              <div className="alert-price-banner-value">
                <strong>{priceText(currentPrice)}</strong>
                <span>元/克</span>
                {priceDate && <time dateTime={priceDate}>({priceDate})</time>}
              </div>
            </div>
            {tab === "subscribe" && (
              <div className="alert-quick-chips" aria-label="快捷填充阈值">
                <button type="button" className="quick-chip" disabled={submitting} onClick={() => applyQuickOffset("lower", -10)}>
                  低于 −10
                </button>
                <button type="button" className="quick-chip" disabled={submitting} onClick={() => applyQuickOffset("upper", 10)}>
                  高于 +10
                </button>
              </div>
            )}
          </div>
        )}

        <div className="alert-tabs" role="tablist" aria-label="提醒操作模式">
          <button
            ref={subscribeTabRef}
            id={subscribeTabId}
            type="button"
            role="tab"
            aria-selected={tab === "subscribe"}
            aria-controls={subscribePanelId}
            tabIndex={tab === "subscribe" ? 0 : -1}
            disabled={submitting}
            className={tab === "subscribe" ? "alert-tab active" : "alert-tab"}
            onClick={() => switchTab("subscribe")}
            onKeyDown={handleTabKeyDown}
          >
            <Bell className="size-3.5" aria-hidden="true" />
            新建提醒订阅
          </button>
          <button
            ref={manageTabRef}
            id={manageTabId}
            type="button"
            role="tab"
            aria-selected={tab === "manage"}
            aria-controls={managePanelId}
            tabIndex={tab === "manage" ? 0 : -1}
            disabled={submitting}
            className={tab === "manage" ? "alert-tab active" : "alert-tab"}
            onClick={() => switchTab("manage")}
            onKeyDown={handleTabKeyDown}
          >
            <SlidersHorizontal className="size-3.5" aria-hidden="true" />
            管理已有提醒
          </button>
        </div>

        {/* P2-R2-10: Keep both tabpanels mounted with stable IDs so every tab's aria-controls resolves to a real DOM node. */}
        <div
          role="tabpanel"
          id={subscribePanelId}
          aria-labelledby={subscribeTabId}
          hidden={tab !== "subscribe"}
          className="alert-tabpanel"
        >
          {tab === "subscribe" && (
            configLoading ? (
              <p className="alert-panel-state" role="status">
                正在检查提醒服务状态…
              </p>
            ) : configError ? (
              <div className="alert-feedback error" role="alert">
                <Info className="size-4 shrink-0" aria-hidden="true" />
                <span>{configError}</span>
              </div>
            ) : !config?.enabled || !config.turnstile_site_key ? (
              <div className="alert-feedback info" role="status">
                <Info className="size-4 shrink-0" aria-hidden="true" />
                <div>
                  <strong>到价邮件提醒当前暂未启用</strong>
                  <p>当前环境（如分支预览或维护期）未开启真实发信，行情查看不受影响。</p>
                </div>
              </div>
            ) : successMessage ? (
              <div className="alert-success-card" role="status" aria-live="polite">
                <CheckCircle2 className="size-7 text-[var(--price-down)]" aria-hidden="true" />
                <h2>请查收你的邮箱</h2>
                <p>{successMessage}</p>
                <div className="alert-success-actions">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setSuccessMessage(null);
                      setFormError(null);
                    }}
                  >
                    继续操作
                  </Button>
                  <Button type="button" onClick={() => dialogRef.current?.close()}>
                    完成并返回行情
                  </Button>
                </div>
              </div>
            ) : (
              <form className="alert-form" onSubmit={handleSubscribeSubmit} noValidate>
            <div className="form-field">
              <label htmlFor={emailId}>
                接收邮箱 <span className="required-mark" aria-hidden="true">*</span>
              </label>
              <div className="input-with-icon">
                <Mail className="size-4 input-leading-icon" aria-hidden="true" />
                <input
                  ref={emailInputRef}
                  id={emailId}
                  name="email"
                  type="email"
                  autoComplete="email"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="next"
                  required
                  disabled={submitting}
                  placeholder="you@example.com"
                  value={email}
                  aria-invalid={emailError ? "true" : undefined}
                  aria-describedby={emailError ? `${emailId}-err` : `${emailId}-hint`}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (emailError) setEmailError(null);
                  }}
                  onBlur={() => {
                    if (email.trim()) setEmailError(validateEmailInput(email));
                  }}
                />
              </div>
              {emailError ? (
                <span id={`${emailId}-err`} className="field-error" role="alert">
                  {emailError}
                </span>
              ) : (
                <span id={`${emailId}-hint`} className="field-hint">
                  需点击确认邮件中的链接后才会激活提醒；邮箱仅用于发送通知。
                </span>
              )}
            </div>

            <fieldset className="threshold-fieldset">
              <legend>价格触发条件（至少填一项，元/克）</legend>
              <div className="threshold-grid">
                <div className="form-field">
                  <label htmlFor={lowerId}>低于此价提醒</label>
                  <div className="input-with-unit">
                    <input
                      ref={lowerInputRef}
                      id={lowerId}
                      name="lower_price"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      enterKeyHint="next"
                      disabled={submitting}
                      placeholder={currentPrice ? (currentPrice - 10).toFixed(2) : "如 680.00"}
                      value={lowerPrice}
                      aria-invalid={lowerError ? "true" : undefined}
                      aria-describedby={lowerError ? `${lowerId}-err` : undefined}
                      onChange={(e) => {
                        setLowerPrice(e.target.value);
                        if (lowerError) setLowerError(null);
                        if (formError) setFormError(null);
                      }}
                      onBlur={() => {
                        if (lowerPrice.trim()) setLowerError(parseDecimalPriceToCents(lowerPrice).error);
                      }}
                    />
                    <span className="input-unit">元/克</span>
                  </div>
                  {lowerError && (
                    <span id={`${lowerId}-err`} className="field-error" role="alert">
                      {lowerError}
                    </span>
                  )}
                </div>

                <div className="form-field">
                  <label htmlFor={upperId}>高于此价提醒</label>
                  <div className="input-with-unit">
                    <input
                      ref={upperInputRef}
                      id={upperId}
                      name="upper_price"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      enterKeyHint="done"
                      disabled={submitting}
                      placeholder={currentPrice ? (currentPrice + 10).toFixed(2) : "如 750.00"}
                      value={upperPrice}
                      aria-invalid={upperError ? "true" : undefined}
                      aria-describedby={upperError ? `${upperId}-err` : undefined}
                      onChange={(e) => {
                        setUpperPrice(e.target.value);
                        if (upperError) setUpperError(null);
                        if (formError) setFormError(null);
                      }}
                      onBlur={() => {
                        if (upperPrice.trim()) setUpperError(parseDecimalPriceToCents(upperPrice).error);
                      }}
                    />
                    <span className="input-unit">元/克</span>
                  </div>
                  {upperError && (
                    <span id={`${upperId}-err`} className="field-error" role="alert">
                      {upperError}
                    </span>
                  )}
                </div>
              </div>
              <p className="field-hint">
                严格低于下限或高于上限时命中（恰好等于不触发）；支持每天 6 次公开抓取窗口评估。
              </p>
            </fieldset>

            {open && (
              <TurnstileWidget
                siteKey={config.turnstile_site_key}
                action="subscribe"
                resetSignal={turnstileReset}
                onToken={setTurnstileToken}
              />
            )}

            {formError && (
              <div className="alert-feedback error" role="alert">
                <Info className="size-4 shrink-0" aria-hidden="true" />
                <span>{formError}</span>
              </div>
            )}

              <div className="alert-form-footer">
                <span className="security-note">
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                  支持随时一键退订
                </span>
                <Button type="submit" disabled={submitting} className="submit-cta">
                  {submitting ? "正在提交…" : "发送确认邮件"}
                </Button>
              </div>
            </form>
            )
          )}
        </div>

        <div
          role="tabpanel"
          id={managePanelId}
          aria-labelledby={manageTabId}
          hidden={tab !== "manage"}
          className="alert-tabpanel"
        >
          {tab === "manage" && (
            configLoading ? (
              <p className="alert-panel-state" role="status">
                正在检查提醒服务状态…
              </p>
            ) : configError ? (
              <div className="alert-feedback error" role="alert">
                <Info className="size-4 shrink-0" aria-hidden="true" />
                <span>{configError}</span>
              </div>
            ) : !config?.enabled || !config.turnstile_site_key ? (
              <div className="alert-feedback info" role="status">
                <Info className="size-4 shrink-0" aria-hidden="true" />
                <div>
                  <strong>到价邮件提醒当前暂未启用</strong>
                  <p>当前环境（如分支预览或维护期）未开启真实发信，行情查看不受影响。</p>
                </div>
              </div>
            ) : successMessage ? (
              <div className="alert-success-card" role="status" aria-live="polite">
                <CheckCircle2 className="size-7 text-[var(--price-down)]" aria-hidden="true" />
                <h2>请查收你的邮箱</h2>
                <p>{successMessage}</p>
                <div className="alert-success-actions">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setSuccessMessage(null);
                      setFormError(null);
                    }}
                  >
                    继续操作
                  </Button>
                  <Button type="button" onClick={() => dialogRef.current?.close()}>
                    完成并返回行情
                  </Button>
                </div>
              </div>
            ) : (
              <form className="alert-form" onSubmit={handleManageLinkSubmit} noValidate>
            <p className="manage-intro">
              输入你已订阅的邮箱，我们会发送一封包含 30 分钟有效管理链接的邮件，支持跨设备查看或修改阈值、暂停提醒或一键退订。
            </p>
            <div className="form-field">
              <label htmlFor={manageEmailId}>
                已订阅邮箱 <span className="required-mark" aria-hidden="true">*</span>
              </label>
              <div className="input-with-icon">
                <Mail className="size-4 input-leading-icon" aria-hidden="true" />
                <input
                  ref={emailInputRef}
                  id={manageEmailId}
                  name="manage_email"
                  type="email"
                  autoComplete="email"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="done"
                  required
                  disabled={submitting}
                  placeholder="you@example.com"
                  value={manageEmail}
                  aria-invalid={emailError ? "true" : undefined}
                  aria-describedby={emailError ? `${manageEmailId}-err` : undefined}
                  onChange={(e) => {
                    setManageEmail(e.target.value);
                    if (emailError) setEmailError(null);
                  }}
                  onBlur={() => {
                    if (manageEmail.trim()) setEmailError(validateEmailInput(manageEmail));
                  }}
                />
              </div>
              {emailError && (
                <span id={`${manageEmailId}-err`} className="field-error" role="alert">
                  {emailError}
                </span>
              )}
            </div>

            {open && (
              <TurnstileWidget
                siteKey={config.turnstile_site_key}
                action="manage_link"
                resetSignal={turnstileReset}
                onToken={setTurnstileToken}
              />
            )}

            {formError && (
              <div className="alert-feedback error" role="alert">
                <Info className="size-4 shrink-0" aria-hidden="true" />
                <span>{formError}</span>
              </div>
            )}

              <div className="alert-form-footer">
                <span className="security-note">
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                  免密码安全链接 · 30 分钟有效
                </span>
                <Button type="submit" disabled={submitting} className="submit-cta">
                  {submitting ? "正在发送…" : "发送管理链接"}
                </Button>
              </div>
            </form>
            )
          )}
        </div>
      </div>
    </dialog>
  );
}
