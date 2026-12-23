# gold-price 项目说明书

## 目标与当前状态

面向公众提供中文金价走势页与到价邮件提醒，方便查看基础金价、国际现货金折算参考和品牌足金饰品价，并在双重邮箱确认后接收 Au99.99 越界提醒，无需持有黄金或建立投资账户。

**阶段①–⑥已全部完成**：前端壳与主题系统、本机抓取 adapters、D1/Worker 行情 API、完整行情与 ECharts 历史走势页、GitHub Actions 每日 6 次抓取/保活/CI，以及基于 Resend + Cloudflare Queues + Turnstile 的到价邮件提醒闭环（含 `/alert/confirm`、`/alert/manage`、`/alert/unsubscribe` 独立落地页与 RFC 8058 一键退订）。CVM 只读快照脚本也已保留。[现有七张视觉稿](mockups/) 仅作历史参考，以本文明确的范围与约定为准。

## v1 范围与明确不做

| 范围         | v1 目标                                                      | 当前状态（阶段⑥已实现）                                                                |
| ------------ | ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| 公开行情     | 每日基础金价、国际参考价、品牌价格与数据日期                 | API 与完整行情页已实现                                                                 |
| 历史走势     | 按日记录，7d / 30d / 90d / 365d，ECharts                     | history API 与多品种图表已实现                                                         |
| 更新方式     | GitHub Actions 每天 6 次定时窗口 + 手动补跑，同日条件覆盖    | `scrape.yml` / `keepalive.yml` / `ci.yml` 已实现                                       |
| 到价提醒入口 | 首页「设到价提醒」弹窗 + `/alert/*` 独立落地页               | 已实现订阅弹窗、双确认激活、30 分钟跨设备 Magic Link 管理、页面退订与 RFC 8058 一键退订 |
| 邮箱投递风控 | 发信隔离、人机验证、限流、幂等投递与退信/投诉停发            | Resend 子域名发信 + Turnstile + Rate Limiting + Outbox/Queue/Cron + Svix Webhook 已实现 |

明确不做持仓管理、交易、收益/盈亏计算，不提供买卖建议或成交保障。v1 无实时行情，实时行情属于 v2；无「日内」走势，日级采集不能包装成连续实时曲线。无多语言系统、IP 诊断、测速、Whois、地图、Docker、回复 `TD` 进站收信或无关账户功能。

## 页面与交互（已实现）

### 布局与视觉

桌面为主，兼顾手机。以 one-ip 的 GitHub Primer 亮暗配色、系统字体、细边框、紧凑圆角为视觉底，金色做核心报价与状态点缀。桌面中间内容区约 1000px，两侧保留空白 aside 作为未来插槽，不显示「广告」文字；手机隐藏两侧，改为单栏，避免横向滚动。

右上角仅两个图标按钮：主题切换、GitHub。GitHub 链接为 `https://github.com/tyler4400/gold-price`，新标签打开。无语言切换、无顶部「订阅」文字按钮、无其它工具图标。主题支持 light / dark / system，localStorage 保存偏好；默认跟随系统，系统外观改变时同步。使用圆形 View Transition 扩散，尊重 prefers-reduced-motion，不支持动画时直接切换；图标具备中文可访问名称和键盘焦点样式。

### 上金所基础金价大卡与提醒入口

固定名称「上金所基础金价 Au99.99」，显示元/克价格、较昨日涨跌额及涨跌幅、数据日期。不能称作「官方数据」。页面提供「设到价提醒」按钮，打开原生 `<dialog>` 弹窗（支持「新建提醒订阅」与「管理已有提醒」两个标签、快捷阈值填充与 Cloudflare Turnstile 人机验证）；环境关闭发信（如 Preview）时优雅展示暂未启用说明，不影响行情浏览。

「较昨日」指同一 item 的上一条有数据日期，而非日历昨天；提示中可展示具体比较日期。上涨红色、下跌绿色、持平中性色，同时提供正负号或文字，不只依赖颜色。无前值显示「暂无对比」，不能伪造 0% 或历史价格。

### 国际现货金参考卡

使用新浪 `hf_XAU` 与 `fx_susdcny` 折算人民币元/克：美元/金衡盎司 × 人民币/美元 ÷ 31.1034768。明确标「参考」，展示有效数据日期，解释受汇率与采样时间影响，不与 Au99.99 或品牌零售饰品价混同。任一输入无效时显示暂无数据，不使用常量汇率补齐。

### 历史走势

使用 ECharts，默认展示 Au99.99 的 30d，提供 7d / 30d / 90d / 365d 切换。横轴为日期，纵轴为元/克；按北京时间的日历区间查询，不把 7d 解释为最近七个有效报价。一天最多一个点，不出现「日内」入口。

仅绘制已存数据；缺失日期不补点或补零，说明曲线只反映已采集日。首次上线尚无历史时显示空状态，而不是画模拟走势。切换区间具有加载、错误、重试反馈。

### 品牌表与基础报价补充

品牌表列为「品牌」「足金饰品价（元/克）」「较昨日涨跌」「更新日期」。八个饰品品牌为中国黄金、六福、周生生、周大福、老凤祥、老庙、周大生、菜百首饰。涨跌使用红涨绿跌、中性持平及正负号；日期按每个 item 单独展示，不能统一伪标今日。

中国黄金的两种价格必须分为两行：

- 「中国黄金·基础金价」放在基础报价补充区域，明确类别是基础金价，不混入「足金饰品价」列。
- 「中国黄金·足金饰品」放在品牌表中；其数据来自 `data.accessories`，不能用 `data.cur` 代替。

品牌名或价格可点击跳到对应来源页，新标签链接带安全属性；表格不设「来源」列，所有来源统一置于页脚。表格单元格空值显示「— / 暂无数据」，单个品牌缺失不影响其它品牌展示。手机保留核心字段并允许行内合理换行，不隐藏日期或改变价格类别。

### 页脚与空状态

页脚统一列明新浪转发的上金所数据、国际金价及汇率、中国黄金、六福、周生生、品牌备用页及链接；国际参考值写明折算方式。来源说明不暗示上金所官方授权或第三方商业转载许可。

首次进入时请求 `/api/latest`、`/api/history`。空库、无对比历史、单源失败、旧数据、网络错误有各自明确提示。请求失败不能显示为「暂无交易」，陈旧数据不能冒充今日价；数据日期与抓取时刻分开。阶段①的全站空状态只说明尚未接入，不发起上述 API 请求。

## 提醒规则（阶段⑥已实现）

- 只盯「上金所基础金价 Au99.99」（`sge_au9999`），不以国际折算价或品牌饰品价触发。
- 采用双重确认（Double Opt-In）：未验证、退订、被永久退信/投诉停发或禁用规则不能发信。确认链接 `/alert/confirm#token=...` 一次性消费、24 小时有效，并由用户显式点击按钮提交 POST 激活，防止邮件安全扫描器预取误触发。
- 可只设低于、只设高于，也可同时设置；至少一个有效正数阈值（最多两位小数，`alert_rules` 以 `REAL` 存储，服务端在校验与阈值比较时统一转为整数分避免浮点误差），同时设置时下限严格小于上限。价格严格低于下限或高于上限才命中，恰好等于不命中。
- 同一个用户命中后，北京时间同一天最多一封；同一天后续抓取、队列重试、修改规则或退订重订均不会在当日重复发送。对已向邮件服务商提交但响应超时的未知结果任务保留当日占位，防止改规则后二次发信。
- 规则存 D1，通过 30 分钟有效的跨设备 Magic Link（`/alert/manage#token=...`）读取、修改阈值、暂停/恢复启用或退订；`localStorage` 只用于主题偏好，不存放订阅数据或敏感凭据。
- `last_notified_date` 仅在服务商明确接受投递或已验签 Webhook 确认送达/接受事实时原子写入，发信失败不误记成功；退订同时支持邮件内点击 `/alert/unsubscribe#token=...`（自实际发信起完整 90 天有效，附 60 秒发送准备容差与 24 小时同日重试余量，版本撤销）与 RFC 8058 一键 POST 退订，维护期关闭发信时仍允许有效凭据完成退订与规则管理；以最终 D1 预发送门闸提交为不可撤销的在途边界，门闸提交前的退订/暂停/投诉均确定性阻止发信，提交后竞态到达的撤销立即阻断全部后续重试与未来邮件。
- 发信使用 Resend 独立子域名 `每日金价 <notification@daily-gold.tyler4400.com>`，UTC 每日预算上限 90 封（认证邮件桶 15 封 + 提醒邮件桶 75 封），不提供回复 `TD` 进站退订。

## 数据项与来源、跳转链接

统一单位为 `CNY/g`，页面显示「元/克」。每条记录保留 `source_url`；采集 URL 用于追溯，展示页 URL 用于用户点击，不要求两者相同。具体请求头、编码、解析方法和失败规则见 [架构文档](architecture.md#数据源与-adapter-约定)。

| 数据项                 | item_key                 | 采集来源 / 字段                                                                                            | 点击跳转                                                               |
| ---------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 上金所基础金价 Au99.99 | `sge_au9999`             | [新浪 gds_AU9999](https://hq.sinajs.cn/list=gds_AU9999)，非官方数据声明                                    | [新浪黄金页](https://finance.sina.com.cn/futures/quotes/AU9999.shtml)  |
| 国际现货金参考价       | `xau_cny_g`              | [hf_XAU](https://hq.sinajs.cn/list=hf_XAU) + [fx_susdcny](https://hq.sinajs.cn/list=fx_susdcny)，折算元/克 | [新浪国际现货金](https://finance.sina.com.cn/futures/quotes/XAU.shtml) |
| 中国黄金·基础金价      | `china_gold_base`        | [中国黄金 board](https://www.chnau99999.com/page/board)，POST 的 `data.cur`                                | [中国黄金报价页](https://www.chnau99999.com/page/goldPrice)            |
| 中国黄金·足金饰品      | `china_gold_jewelry`     | 同一 POST 响应的 `data.accessories`                                                                        | [中国黄金报价页](https://www.chnau99999.com/page/goldPrice)            |
| 六福                   | `lukfook_jewelry`        | [goldprice](https://www.lukfook.com/api/goldprice)，内地 `data.cn` 足金999(克)或足金(克)卖出价             | [六福内地金价](https://www.lukfook.com/sc/page/goldprice)                      |
| 周生生                 | `chow_sang_sang_jewelry` | [gold-info](https://cn.chowsangsang.com/gold-info)，HTML 内嵌 prices JSON 的足金饰品卖出价                 | [周生生金价页](https://cn.chowsangsang.com/gold-info)                  |
| 周大福                 | `chow_tai_fook_jewelry`  | huangjinjiage.cn，GBK，精确匹配品牌行                                                                      | [HTTPS 品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)     |
| 老凤祥                 | `lao_feng_xiang_jewelry` | 同备用页，对应品牌行                                                                                       | [HTTPS 品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)     |
| 老庙                   | `lao_miao_jewelry`       | 同备用页，对应品牌行                                                                                       | [HTTPS 品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)     |
| 周大生                 | `chow_tai_seng_jewelry`  | 同备用页，对应品牌行                                                                                       | [HTTPS 品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)     |
| 菜百首饰               | `caibai_jewelry`         | 同备用页，对应品牌行                                                                                       | [HTTPS 品牌备用页](https://www.huangjinjiage.cn/pinpaijinjia.html)     |

阶段②已实现本机抓取与离线样本测试，阶段③已接入 Worker API 和本地 D1；阶段④前端行情展示已实现。六福已核实官网简体金价页包含内地人民币足金卖出价，跳转使用 `https://www.lukfook.com/sc/page/goldprice`，采集仍使用 API。周生生存在 Akamai 反爬风险；huangjinjiage.cn 的转载条款与新浪转发的上金所数据授权需上线前核实，能获取数据不代表获准使用。

## 验收标准

### 阶段①：历史交付边界

- 根目录 AGPL-3.0 LICENSE 与包许可证一致；中文 README 明确 one-ip fork 链和改编范围。
- 可以 pnpm install、dev、lint、typecheck、build；严格 TypeScript，`@/` 别名，Tailwind 4。
- 中文首页壳、约 1000px 中栏、桌面两侧空 aside、手机单栏；右上角只有主题和 GitHub 两个图标。
- 主题偏好持久化、跟随系统、圆形 View Transition、减少动态效果回退；GitHub 链接正确并新标签打开。
- Worker 仅本地静态资源与健康检查，D1 仅配置占位；不包含业务 API、SQL、抓取脚本、adapter、单测或 workflow。
- architecture/spec 记录完整后续设计；`docs/mockups/` 原有七张图及其它已有文件不变。

### 阶段②–③：数据与 API（已实现）

- 每源独立解析与失败处理，中国黄金两类价格不混用；新浪 Referer/GB18030、空 POST 的 Content-Length: 0、备用页 HTTPS/GBK 均按约定处理。
- 六福只读内地足金卖出价，周生生只读足金饰品卖出价；品牌备用页按完整行/列精确匹配，拒绝脆弱数字正则。
- 每条记录有来源与日期，关键源全失败任务非 0；有效源可以独立更新，失败源不置零。
- (`date`, `item_key`) upsert；同日早晚只保留一个点，幂等重试不重复入库，不补造缺失日期。
- latest 返回每项最新价及上一有效日期对比；history 四种范围正确处理空值、顺序、缺日和非法参数；ingest 缺失/错误凭据拒绝写入，secret 不泄露。
- D1 基础三表由阶段③迁移创建，阶段⑥通过 `0002_alert_delivery.sql` 扩展为六表；订阅数据始终与公开只读行情 API 隔离。

本地验收：`pnpm build` → `pnpm db:migrate:local` → `pnpm worker:dev`，通过环境变量配置假密钥后 CLI `--upload` 到本地 Worker，查询 latest/history 并验证错误 token 为 401。原有 Node fixture 测试和 Vitest + Miniflare Worker/D1 测试由 `pnpm test` 一起执行。远端 D1 创建、secret 设置与部署仍由维护者自行操作，见 [README](../README.md)。

### 阶段④：历史验收标准（行情页面基础版）

- 大卡价格、涨跌额/幅、日期齐全；国际价明确参考；品牌表正确区分饰品和基础价格，红涨绿跌并有文字/符号。
- 7d / 30d / 90d / 365d 趋势来自真实日数据；空库、无前值、失败及陈旧数据可辨识，无日内或模拟曲线。
- 来源统一页脚，无来源列；品牌或价格点击正确来源，右上角仍仅两个图标。
- 阻塞脚本在 React 与外部 CSS 加载前应用主题 class、color-scheme 和底色，避免深色首屏白闪。
- `pnpm preview:snapshot` 从本地 Worker 只读导出 latest 与所有 item/range 的 45 份 JSON；默认目录已忽略，不提交真实抓取结果。CVM nginx 映射与本地完整行情查看步骤见 README。

### 阶段⑥：到价邮件提醒（已实现）

- 首页弹窗与 `/alert/confirm`、`/alert/manage`、`/alert/unsubscribe` 独立落地页走通；URL token 仅通过 `#token=` fragment 传入并在 React 挂载前一次性读取并清理地址栏，`/alert/*` 落地页与 API 返回 `Referrer-Policy: no-referrer`，首页 `/` 返回 `strict-origin-when-cross-origin` 以兼容 Turnstile。
- 订阅/申请管理链接受 Turnstile（严格校验 hostname + action）、共享入口限流、120 秒防轰炸冷却与 UTC 每日双桶原子预算保护；防邮箱枚举统一返回中性 `202` 文案。
- `POST /api/ingest` 接收今日有效 `sge_au9999` 报价时，在同一次 D1 `batch()` 事务中为命中规则创建 Outbox 任务，经 Cloudflare Queues 低并发消费 + 每 10 分钟 Cron 恢复租约/漏发/待对账 Webhook。
- Svix 验签处理 Resend Webhook：`Permanent` 退信与 `complained` / `suppressed` 永久停发并撤销旧链接；`Transient` 退信累计达 3 次自动暂停规则；`Undetermined` 仅记录诊断不误封。
- 正式上线前须先对生产库应用 `0002_alert_delivery.sql`、配置 Resend 子域名 DNS 与 5 项 Worker Secrets，并在真实收件箱核对 RFC 8058 原始邮件的 DKIM `h=` 字段覆盖 `List-Unsubscribe` 与 `List-Unsubscribe-Post`。

## 后续计划

阶段②–⑤已完成数据源抓取、D1/Worker API、行情与历史走势前端以及每日 6 次定时抓取、保活与 CI；阶段⑥已完成基于 Resend + Cloudflare Queues + Turnstile 的到价邮件提醒（双确认、跨设备 Magic Link 管理、RFC 8058 一键退订、Transactional Outbox 租约投递与每日双桶预算）。实时行情留待 v2，需另评估数据源授权、更新频率和成本。
