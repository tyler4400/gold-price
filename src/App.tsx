import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { PriceAlertButton } from "@/components/price-alert-button";
import { GithubLink } from "@/components/github-link";
import { ThemeToggleButton } from "@/components/theme/theme-toggle-button";
import { Quotes } from "@/components/quotes";
import { HistoryChart } from "@/components/history-chart";
import { SourcesFooter } from "@/components/sources-footer";
import { Loading, RequestError } from "@/components/market-status";
import { useMarket } from "@/hooks/use-market";
import { parseLatest } from "@/lib/market";

export function App() {
  const latest = useMarket("/api/latest", parseLatest);
  const quotes = latest.data?.items ?? [];
  const mainQuote = quotes.find((item) => item.item_key === "sge_au9999");

  return (
    <div className="ax-page">
      <a className="ax-skip" href="#main-content">跳至行情内容</a>
      <header className="ax-topbar">
        <a href="/" aria-label="每日金价首页" className="ax-brand">
          <img src="/logo.svg" width="34" height="34" alt="" />
          <span>每日金价</span>
        </a>
        <nav aria-label="外观与项目" className="ax-top-actions">
          <ThemeToggleButton />
          <GithubLink />
        </nav>
      </header>

      <main id="main-content" className="ax-main">
        <section className="ax-hero">
          <div className="ax-hero-copy">
            <Badge variant="yellow" label="公开金价 · 每日记录" />
            <h1>让金价变化，一目了然。</h1>
            <p>汇总上金所基础金价 Au99.99、国际现货折算参考与主流品牌足金饰品价，支持设置到价邮件提醒。</p>
          </div>
          <div className="ax-hero-action">
            <PriceAlertButton currentPrice={mainQuote?.price} priceDate={mainQuote?.date} />
          </div>
        </section>

        {latest.loading && <Loading>正在加载最新行情…</Loading>}
        {latest.error && (
          <RequestError
            message={`${latest.error}${latest.data ? " 以下保留上次成功读取的报价，请留意日期。" : ""}`}
            retry={latest.retry}
          />
        )}
        {!latest.loading && !latest.error && quotes.length === 0 && (
          <Banner status="info" title="行情库暂为空" description="还没有已入库的报价。后续采集入库后，可刷新查看。" />
        )}

        <Quotes quotes={quotes} loading={latest.loading} failed={Boolean(latest.error)} />
        <HistoryChart quotes={quotes} loading={latest.loading} failed={Boolean(latest.error)} />
      </main>
      <SourcesFooter />
    </div>
  );
}
