import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@astryxdesign/core/Badge";
import { Card } from "@astryxdesign/core/Card";
import {
  comparison,
  comparisonDate,
  fetchedTime,
  items,
  priceText,
  todayInShanghai,
  type LatestItem,
} from "@/lib/market";

export function SourceLink({ item, children }: { item: LatestItem; children: ReactNode }) {
  return (
    <a href={item.source_url} target="_blank" rel="noopener noreferrer" className="ax-source-link" title="查看报价来源（新标签页）">
      {children}
      <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}
export function Change({ item }: { item?: LatestItem }) {
  if (!item) return <span className="ax-muted">—</span>;
  const value = comparison(item);
  return <span className={`ax-change ax-change-${value.tone}`} title={value.basis}>{value.text}</span>;
}
export function ComparisonDate({ item }: { item?: LatestItem }) {
  const date = item && comparisonDate(item);
  return date ? <span className="ax-compare-date">对比 {date} · 上一有效数据日</span> : null;
}
export function QuoteDate({ item }: { item: LatestItem }) {
  const old = item.date < todayInShanghai();
  return (
    <span className="ax-quote-date">
      <time dateTime={item.date} title={`抓取于 ${fetchedTime(item.fetched_at)}（北京时间）`}>{item.date}</time>
      {old && <Badge variant="warning" label="非今日数据" />}
    </span>
  );
}

export function Quotes({ quotes, loading, failed }: { quotes: LatestItem[]; loading: boolean; failed: boolean }) {
  const byKey = new Map(quotes.map((item) => [item.item_key, item]));
  const main = byKey.get("sge_au9999");
  const missing = loading ? "正在加载报价…" : failed ? "行情请求失败，请重试" : "该项尚无已入库报价";
  return (
    <section className="ax-quotes" aria-label="基础金价与国际参考" aria-busy={loading}>
      <Card variant="yellow" elevation="low" className="ax-main-quote">
        <div className="ax-card-head">
          <Badge variant="yellow" label="基础金价" />
          {main && <div className="ax-date-block"><span>数据日期</span><QuoteDate item={main} /></div>}
        </div>
        <h2>上金所基础金价 Au99.99</h2>
        <p className="ax-main-price"><strong>{main ? priceText(main.price) : "—"}</strong><span>元/克</span></p>
        <p className="ax-change-line"><span className="ax-muted">较上次统计</span><Change item={main} /></p>
        <ComparisonDate item={main} />
        {!main && <p className="ax-muted ax-small">{missing}</p>}
      </Card>

      {(["xau_cny_g", "china_gold_base"] as const).map((key) => {
        const item = byKey.get(key);
        return (
          <Card key={key} elevation="low" className="ax-side-quote">
            <div className="ax-card-head">
              <h2>{key === "xau_cny_g" ? "国际现货金" : "中国黄金·基础金价"}</h2>
              {item ? <div className="ax-date-block"><span>数据日期</span><QuoteDate item={item} /></div> : <p className="ax-muted ax-small">{missing}</p>}
            </div>
            <p className="ax-side-price"><strong>{item ? priceText(item.price) : "—"}</strong><span>元/克</span></p>
            <p className="ax-muted ax-small">
              {key === "xau_cny_g" ? "国际金价按汇率折算，受汇率与采样时间影响。" : "基础金价单独列示；足金饰品报价见下表。"}
            </p>
          </Card>
        );
      })}
    </section>
  );
}

export interface QuoteTableProps { quotes: LatestItem[]; loading: boolean; failed: boolean; }

function QuoteTable({ quotes, loading, failed }: QuoteTableProps) {
  const byKey = new Map(quotes.map((item) => [item.item_key, item]));
  return (
    <>
      <div className="ax-table-wrap">
        <table className="ax-table" aria-busy={loading}>
          <caption className="ax-sr-only">全部品种最新行情，较上次统计涨跌额单位为元/克；日期不连续时单独标注对比日。</caption>
          <thead>
            <tr><th scope="col">品种</th><th scope="col">价格（元/克）</th><th scope="col">较上次统计涨跌</th><th scope="col">数据日期</th></tr>
          </thead>
          <tbody>
            {items.map(({ key, name }) => {
              const item = byKey.get(key);
              return (
                <tr key={key}>
                  <th scope="row">{item ? <SourceLink item={item}>{name}</SourceLink> : name}</th>
                  <td className="ax-num">
                    {item ? priceText(item.price) : "—"}
                    {!item && <span className="ax-missing">{loading ? "加载中" : failed ? "请求失败" : "暂无数据"}</span>}
                  </td>
                  <td><Change item={item} /><ComparisonDate item={item} /></td>
                  <td>{item ? <QuoteDate item={item} /> : "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="ax-note">“较上次统计”对比上一有效数据日；日期不连续时单独标注对比日。饰品价可能另计工费，以门店实际报价为准。</p>
    </>
  );
}

export function MarketSummary(props: QuoteTableProps) {
  return (
    <section aria-labelledby="market-summary-title" className="ax-summary">
      <div className="ax-section-head">
        <div>
          <h2 id="market-summary-title">全部品种最新行情</h2>
          <p>大盘与品牌报价总览 · 最新行情不随历史区间或图例筛选改变</p>
        </div>
        <Badge variant="neutral" label={`${items.length} 个品种`} />
      </div>
      <QuoteTable {...props} />
    </section>
  );
}
