import {
  AlertTriangle,
  ArrowLeft,
  BellOff,
  CheckCircle2,
  Loader2,
  MailCheck,
  PauseCircle,
  PlayCircle,
  ShieldAlert,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { GithubLink } from "@/components/github-link";
import { ThemeToggleButton } from "@/components/theme/theme-toggle-button";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  AlertApiError,
  confirmAlert,
  deleteManagedAlert,
  fetchManagedAlert,
  formatThresholdSummary,
  parseDecimalPriceToCents,
  resolveAlertLandingMode,
  unsubscribeAlert,
  updateManagedAlert,
  type AlertLandingMode,
  type AlertRuleSummary,
  type ConfirmResponse,
  type ManagedAlertResponse,
} from "@/lib/alerts";

export { resolveAlertLandingMode, type AlertLandingMode };

function LandingShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="page-layout">
      <aside className="side-slot" data-slot="left-aside" aria-hidden="true" />
      <div className="content-shell">
        <header className="site-header">
          <a href="/" aria-label="每日金价首页" className="site-logo">
            <img src="/logo.svg" width="32" height="32" alt="" />
            <span className="site-wordmark">每日金价</span>
          </a>
          <nav aria-label="外观与项目" className="flex items-center gap-1">
            <ThemeToggleButton />
            <GithubLink />
          </nav>
        </header>
        <main id="main-content" className="alert-landing-main">
          <a href="/" className="back-home-link">
            <ArrowLeft className="size-4" aria-hidden="true" />
            返回金价行情
          </a>
          {children}
        </main>
        <footer className="sources-footer">
          <div className="footer-bottom">
            <span className="footer-brand">
              <img src="/logo.svg" width="20" height="20" alt="" />
              每日金价 · Au99.99 到价提醒
            </span>
            <span>代码采用 AGPL-3.0</span>
          </div>
        </footer>
      </div>
      <aside className="side-slot" data-slot="right-aside" aria-hidden="true" />
    </div>
  );
}

function ConfirmView({
  initialToken,
  onEnterManage,
}: {
  initialToken: string;
  onEnterManage: (manageToken: string) => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ConfirmResponse | null>(null);

  async function handleConfirm() {
    if (!initialToken) {
      setError("链接中缺少有效确认凭据，请在首页重新提交订阅。");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const data = await confirmAlert(initialToken);
      setResult(data);
    } catch (err: unknown) {
      setError(err instanceof AlertApiError ? err.message : "确认失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card className="alert-landing-card">
      {!initialToken ? (
        <div className="landing-state">
          <ShieldAlert className="size-10 text-[var(--price-up)]" aria-hidden="true" />
          <h1>确认链接无效或缺少凭据</h1>
          <p className="landing-desc">
            当前页面未携带有效确认凭据（可能链接不完整或页面已刷新）。请从确认邮件重新打开链接，或在首页重新提交订阅。
          </p>
          <div className="landing-actions">
            <Button asChild>
              <a href="/?action=subscribe">重新提交订阅</a>
            </Button>
            <Button asChild variant="outline">
              <a href="/">返回首页</a>
            </Button>
          </div>
        </div>
      ) : result ? (
        <div className="landing-state">
          <CheckCircle2 className="size-10 text-[var(--price-down)]" aria-hidden="true" />
          <h1>到价提醒已激活</h1>
          <p className="landing-desc">
            订阅邮箱 <strong>{result.email_masked}</strong> 已完成验证。
          </p>
          {result.rule && (
            <div className="rule-summary-box">
              <span className="eyebrow">当前生效规则 · Au99.99</span>
              <strong>{formatThresholdSummary(result.rule.lower_price, result.rule.upper_price)}</strong>
              <p>严格低于下限或高于上限时触发，北京时间每天最多发送一封提醒邮件。</p>
            </div>
          )}
          <div className="landing-actions">
            <Button type="button" variant="outline" onClick={() => onEnterManage(result.manage_token)}>
              <SlidersHorizontal className="size-4" aria-hidden="true" />
              调整提醒规则
            </Button>
            <Button asChild>
              <a href="/">查看今日金价</a>
            </Button>
          </div>
        </div>
      ) : (
        <div className="landing-state">
          <MailCheck className="size-10 text-[var(--gold)]" aria-hidden="true" />
          <h1>确认订阅金价到价提醒</h1>
          <p className="landing-desc">
            为防止邮箱安全扫描器误触发，请点击下方按钮完成激活。确认后，当上金所基础金价 Au99.99 越过你设置的阈值时，我们将发送邮件通知。
          </p>
          {error && (
            <div className="alert-feedback error" role="alert">
              <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
          <div className="landing-actions">
            <Button type="button" disabled={submitting || !initialToken} onClick={handleConfirm}>
              {submitting ? "正在激活…" : "确认激活订阅"}
            </Button>
            <Button asChild variant="outline">
              <a href="/?action=subscribe">重新提交订阅</a>
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

function UnsubscribeView({ initialToken }: { initialToken: string }) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function handleUnsubscribe() {
    if (!initialToken) {
      setError("退订链接无效或缺少凭据，请在首页申请管理链接进行退订。");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await unsubscribeAlert(initialToken);
      setDone(true);
    } catch (err: unknown) {
      setError(err instanceof AlertApiError ? err.message : "退订失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card className="alert-landing-card">
      {!initialToken ? (
        <div className="landing-state">
          <ShieldAlert className="size-10 text-[var(--price-up)]" aria-hidden="true" />
          <h1>退订链接无效或缺少凭据</h1>
          <p className="landing-desc">
            当前页面未携带有效退订凭据（可能链接不完整或页面已刷新）。请重新点击邮件中的退订链接，或在首页申请管理链接完成退订。
          </p>
          <div className="landing-actions">
            <Button asChild>
              <a href="/?action=manage">申请管理链接退订</a>
            </Button>
            <Button asChild variant="outline">
              <a href="/">返回首页</a>
            </Button>
          </div>
        </div>
      ) : done ? (
        <div className="landing-state">
          <CheckCircle2 className="size-10 text-[var(--price-down)]" aria-hidden="true" />
          <h1>已成功退订</h1>
          <p className="landing-desc">
            我们已停止向你的邮箱发送后续 Au99.99 到价提醒邮件，也不会再发送额外的退订通知（如退订瞬间已有提醒进入最终发信阶段，不会再次重试）。
          </p>
          <div className="landing-actions">
            <Button asChild variant="outline">
              <a href="/?action=subscribe">重新订阅提醒</a>
            </Button>
            <Button asChild>
              <a href="/">返回今日行情</a>
            </Button>
          </div>
        </div>
      ) : (
        <div className="landing-state">
          <BellOff className="size-10 text-[var(--gold)]" aria-hidden="true" />
          <h1>退订金价到价提醒</h1>
          <p className="landing-desc">
            点击下方按钮后将停止发送后续所有到价提醒邮件（如退订瞬间已有提醒进入最终发信阶段，不会再继续重试）；日后如有需要，可随时在首页重新订阅。
          </p>
          {error && (
            <div className="alert-feedback error" role="alert">
              <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
          <div className="landing-actions">
            <Button type="button" disabled={submitting || !initialToken} onClick={handleUnsubscribe}>
              {submitting ? "正在退订…" : "确认退订"}
            </Button>
            <Button asChild variant="outline">
              <a href="/?action=manage">改为调整阈值</a>
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

function ManageView({ token }: { token: string }) {
  const lowerId = useId();
  const upperId = useId();
  const lowerInputRef = useRef<HTMLInputElement>(null);
  const upperInputRef = useRef<HTMLInputElement>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorKind, setLoadErrorKind] = useState<"auth" | "transient" | null>(null);
  const [reloadCount, setReloadCount] = useState(0);
  const [profile, setProfile] = useState<ManagedAlertResponse | null>(null);

  const [lowerPrice, setLowerPrice] = useState("");
  const [upperPrice, setUpperPrice] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [lowerError, setLowerError] = useState<string | null>(null);
  const [upperError, setUpperError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [unsubscribed, setUnsubscribed] = useState(false);

  useEffect(() => {
    if (!token) {
      setLoadError("缺少有效管理凭据，请重新申请管理链接。");
      setLoadErrorKind("auth");
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    setLoadErrorKind(null);
    void fetchManagedAlert(token, controller.signal)
      .then((data) => {
        setProfile(data);
        setLowerPrice(data.rule?.lower_price !== null && data.rule?.lower_price !== undefined ? data.rule.lower_price.toFixed(2) : "");
        setUpperPrice(data.rule?.upper_price !== null && data.rule?.upper_price !== undefined ? data.rule.upper_price.toFixed(2) : "");
        setEnabled(data.rule?.enabled ?? true);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const isAuthError = err instanceof AlertApiError && (err.status === 401 || err.status === 400);
        setLoadErrorKind(isAuthError ? "auth" : "transient");
        setLoadError(
          err instanceof AlertApiError
            ? err.message
            : "网络异常，暂时无法读取你的提醒规则，请稍后重试",
        );
        setLoading(false);
      });
    return () => controller.abort();
  }, [token, reloadCount]);

  async function handleSave(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setActionError(null);
    setActionNotice(null);

    const lParsed = parseDecimalPriceToCents(lowerPrice);
    const uParsed = parseDecimalPriceToCents(upperPrice);
    setLowerError(lParsed.error);
    setUpperError(uParsed.error);

    if (lParsed.error) {
      lowerInputRef.current?.focus();
      return;
    }
    if (uParsed.error) {
      upperInputRef.current?.focus();
      return;
    }
    if (lParsed.cents === null && uParsed.cents === null) {
      setActionError("低于下限和高于上限至少需要填写一项");
      lowerInputRef.current?.focus();
      return;
    }
    if (lParsed.cents !== null && uParsed.cents !== null && lParsed.cents >= uParsed.cents) {
      setActionError("下限价格必须严格小于上限价格");
      lowerInputRef.current?.focus();
      return;
    }

    setSaving(true);
    try {
      const res = await updateManagedAlert(token, {
        lower_price: lowerPrice.trim() || null,
        upper_price: upperPrice.trim() || null,
        enabled,
      });
      const updatedRule: AlertRuleSummary = res.rule;
      setProfile((prev) => (prev ? { ...prev, rule: updatedRule } : prev));
      setLowerPrice(updatedRule.lower_price !== null ? updatedRule.lower_price.toFixed(2) : "");
      setUpperPrice(updatedRule.upper_price !== null ? updatedRule.upper_price.toFixed(2) : "");
      setEnabled(updatedRule.enabled);
      setActionNotice("提醒规则已保存生效（如今日已发送过提醒，修改阈值不会在今天重复发信）。");
    } catch (err: unknown) {
      setActionError(err instanceof AlertApiError ? err.message : "保存失败，请稍后重试");
    } finally {
      setSaving(false);
    }
  }

  async function handleUnsubscribe() {
    setSaving(true);
    setActionError(null);
    try {
      await deleteManagedAlert(token);
      setUnsubscribed(true);
    } catch (err: unknown) {
      setActionError(err instanceof AlertApiError ? err.message : "退订失败，请稍后重试");
    } finally {
      setSaving(false);
    }
  }

  if (unsubscribed) {
    return (
      <Card className="alert-landing-card">
        <div className="landing-state">
          <CheckCircle2 className="size-10 text-[var(--price-down)]" aria-hidden="true" />
          <h1>已退订全部金价提醒</h1>
          <p className="landing-desc">当前管理链接已随之作废，我们将不再发送后续提醒邮件（如退订瞬间已有提醒进入最终发信阶段，不会再次重试）。</p>
          <div className="landing-actions">
            <Button asChild>
              <a href="/">返回今日行情</a>
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  if (loading) {
    return (
      <Card className="alert-landing-card">
        <div className="landing-state" role="status">
          <Loader2 className="size-8 animate-spin text-[var(--gold)]" aria-hidden="true" />
          <p className="landing-desc">正在验证安全链接并加载提醒规则…</p>
        </div>
      </Card>
    );
  }

  if (loadError || !profile) {
    const isTransient = loadErrorKind === "transient" && Boolean(token);
    return (
      <Card className="alert-landing-card">
        <div className="landing-state">
          {isTransient ? (
            <AlertTriangle className="size-10 text-[var(--gold)]" aria-hidden="true" />
          ) : (
            <ShieldAlert className="size-10 text-[var(--price-up)]" aria-hidden="true" />
          )}
          <h1>{isTransient ? "暂时无法加载提醒规则" : "管理链接已失效或过期"}</h1>
          <p className="landing-desc">
            {loadError ?? (isTransient ? "网络或服务暂时波动，当前凭据仍保留在页面中，请直接重试。" : "该链接可能已超过 30 分钟有效期，或你已退订/重新订阅。")}
          </p>
          <div className="landing-actions">
            {isTransient ? (
              <Button type="button" onClick={() => setReloadCount((c) => c + 1)}>
                重新加载
              </Button>
            ) : (
              <Button asChild>
                <a href="/?action=manage">重新申请管理链接</a>
              </Button>
            )}
            <Button asChild variant="outline">
              <a href="/">返回首页</a>
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  const savedEnabled = profile.rule?.enabled ?? true;
  const savedLower =
    profile.rule?.lower_price !== null && profile.rule?.lower_price !== undefined
      ? profile.rule.lower_price.toFixed(2)
      : "";
  const savedUpper =
    profile.rule?.upper_price !== null && profile.rule?.upper_price !== undefined
      ? profile.rule.upper_price.toFixed(2)
      : "";
  const hasUnsavedChanges =
    enabled !== savedEnabled || lowerPrice.trim() !== savedLower || upperPrice.trim() !== savedUpper;

  return (
    <Card className="alert-landing-card manage-card">
      <div className="manage-header">
        <div>
          <span className="eyebrow">跨设备规则管理 · Au99.99</span>
          <h1>管理我的到价提醒</h1>
          <p className="manage-email-line">订阅邮箱：{profile.email_masked}</p>
        </div>
        <div className="manage-status-pills">
          <span className={savedEnabled ? "status-pill active" : "status-pill paused"}>
            {savedEnabled ? "监控生效中" : "已暂停"}
          </span>
          {hasUnsavedChanges && (
            <span className="status-pill unsaved" role="status">
              有未保存更改
            </span>
          )}
        </div>
      </div>

      {profile.rule?.last_notified_date && (
        <p className="last-notified-note">
          最近一次触发提醒日期：{profile.rule.last_notified_date}（北京时间）
        </p>
      )}

      <form className="alert-form" onSubmit={handleSave} noValidate>
        <fieldset className="threshold-fieldset">
          <legend>上金所基础金价 Au99.99 阈值（元/克）</legend>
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
                  placeholder="留空则不设下限"
                  value={lowerPrice}
                  disabled={saving}
                  aria-invalid={lowerError ? "true" : undefined}
                  aria-describedby={lowerError ? `${lowerId}-err` : undefined}
                  onChange={(e) => {
                    setLowerPrice(e.target.value);
                    if (lowerError) setLowerError(null);
                    if (actionError) setActionError(null);
                    if (actionNotice) setActionNotice(null);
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
                  placeholder="留空则不设上限"
                  value={upperPrice}
                  disabled={saving}
                  aria-invalid={upperError ? "true" : undefined}
                  aria-describedby={upperError ? `${upperId}-err` : undefined}
                  onChange={(e) => {
                    setUpperPrice(e.target.value);
                    if (upperError) setUpperError(null);
                    if (actionError) setActionError(null);
                    if (actionNotice) setActionNotice(null);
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
        </fieldset>

        <div className="toggle-row">
          <div>
            <strong>规则启用状态</strong>
            <p>
              {enabled !== savedEnabled
                ? `草稿已切换为「${enabled ? "恢复启用" : "暂停提醒"}」，点击下方「保存修改」后才会生效。`
                : "暂停后将保留你的上下限配置，恢复启用前不会发送后续提醒邮件（已进入最终发信阶段的邮件不会继续重试）。"}
            </p>
          </div>
          {/* P2-R3-10: Action button uses dynamic verb label without contradictory aria-pressed toggle semantics. */}
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={() => {
              setEnabled((v) => !v);
              setActionNotice(null);
            }}
          >
            {enabled ? (
              <>
                <PauseCircle className="size-4" aria-hidden="true" />
                点击暂停
              </>
            ) : (
              <>
                <PlayCircle className="size-4" aria-hidden="true" />
                恢复启用
              </>
            )}
          </Button>
        </div>

        {actionError && (
          <div className="alert-feedback error" role="alert">
            <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
            <span>{actionError}</span>
          </div>
        )}
        {actionNotice && !hasUnsavedChanges && (
          <div className="alert-feedback success" role="status" aria-live="polite">
            <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
            <span>{actionNotice}</span>
          </div>
        )}

        <div className="manage-actions">
          <Button type="submit" disabled={saving}>
            {saving ? "正在保存…" : "保存修改"}
          </Button>
          {!confirmingDelete ? (
            <Button
              type="button"
              variant="ghost"
              className="danger-ghost-btn"
              onClick={() => setConfirmingDelete(true)}
            >
              <BellOff className="size-4" aria-hidden="true" />
              退订全部提醒
            </Button>
          ) : (
            <div className="inline-confirm-delete">
              <span>确定停止所有提醒？</span>
              <Button type="button" variant="outline" onClick={() => setConfirmingDelete(false)} disabled={saving}>
                取消
              </Button>
              <Button
                type="button"
                className="danger-solid-btn"
                onClick={handleUnsubscribe}
                disabled={saving}
              >
                确认退订
              </Button>
            </div>
          )}
        </div>
      </form>
    </Card>
  );
}

export function AlertLandingPage({
  initialMode,
  initialToken,
}: {
  initialMode: AlertLandingMode;
  initialToken: string;
}) {
  const [mode, setMode] = useState<AlertLandingMode>(initialMode);
  const [manageToken, setManageToken] = useState<string>(() => (initialMode === "manage" ? initialToken : ""));

  return (
    <LandingShell>
      {mode === "confirm" && (
        <ConfirmView
          initialToken={initialToken}
          onEnterManage={(token) => {
            setManageToken(token);
            setMode("manage");
            window.history.replaceState(null, "", "/alert/manage");
          }}
        />
      )}
      {mode === "unsubscribe" && <UnsubscribeView initialToken={initialToken} />}
      {mode === "manage" && <ManageView token={manageToken} />}
    </LandingShell>
  );
}
