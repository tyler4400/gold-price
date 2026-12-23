export interface MailContent {
  subject: string;
  html: string;
  text: string;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatCny(price: number): string {
  return price.toFixed(2);
}

function formatThresholdsText(lowerPrice: number | null, upperPrice: number | null): string {
  const parts: string[] = [];
  if (lowerPrice !== null) parts.push(`低于 ${formatCny(lowerPrice)} 元/克`);
  if (upperPrice !== null) parts.push(`高于 ${formatCny(upperPrice)} 元/克`);
  return parts.join(' 或 ');
}

function wrapLayout(title: string, bodyHtml: string, footerHtml: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:24px 16px;background:#f5f1e8;color:#28241c;font-family:system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.65">
  <div style="max-width:520px;margin:0 auto;background:#fffdf8;border:1px solid #d8ccb5;border-radius:12px;overflow:hidden">
    <div style="padding:18px 24px;background:#1c1912;color:#f4dfae;font-size:15px;font-weight:600;letter-spacing:0.06em">每日金价 · 到价提醒</div>
    <div style="padding:24px">${bodyHtml}</div>
    <div style="padding:14px 24px;background:#f0e9dc;border-top:1px solid #d8ccb5;color:#6b604e;font-size:12px;line-height:1.6">${footerHtml}</div>
  </div>
</body>
</html>`;
}

export function confirmMail(params: {
  confirmUrl: string;
  lowerPrice: number | null;
  upperPrice: number | null;
}): MailContent {
  const ruleText = formatThresholdsText(params.lowerPrice, params.upperPrice);
  const subject = '请确认你的每日金价到价提醒订阅';
  const html = wrapLayout(
    subject,
    `<h1 style="margin:0 0 12px;font-size:19px;color:#1c1912">确认订阅 Au99.99 到价提醒</h1>
<p style="margin:0 0 12px;font-size:14px">你正在为 <strong>上金所基础金价 Au99.99</strong> 订阅每日到价邮件提醒，确认后将启用以下规则：</p>
<p style="margin:0 0 18px;padding:12px 14px;background:#f4ecdc;border-left:3px solid #79581f;border-radius:6px;font-size:14px;font-weight:600;color:#1c1912">${escapeHtml(ruleText)}</p>
<p style="margin:0 0 18px"><a href="${escapeHtml(params.confirmUrl)}" style="display:inline-block;padding:11px 22px;background:#1c1912;color:#f4dfae;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600">前往确认订阅</a></p>
<p style="margin:0;font-size:12px;color:#6b604e">链接 24 小时内一次性有效。价格严格低于下限或高于上限时触发，北京时间每天最多提醒一封。如非本人操作，忽略本邮件即可。</p>`,
    '本邮件由每日金价系统自动发送，请勿直接回复。',
  );
  const text = [
    '你正在为上金所基础金价 Au99.99 订阅到价邮件提醒。',
    `将启用的阈值规则：${ruleText}`,
    `确认订阅（24 小时内一次性有效）：${params.confirmUrl}`,
    '价格严格低于下限或高于上限时触发，北京时间每天最多一封。如非本人操作，忽略本邮件即可。',
    '本邮件由系统自动发送，请勿直接回复。',
  ].join('\n');
  return { subject, html, text };
}

export function manageMail(params: {
  manageUrl: string;
  unsubscribeUrl: string;
  alreadyActive: boolean;
}): MailContent {
  const subject = params.alreadyActive ? '你已订阅金价提醒 · 点击管理规则' : '管理你的每日金价提醒规则';
  const lead = params.alreadyActive
    ? '该邮箱已在订阅中，刚刚的提交未修改你的现有提醒规则。如需调整上下限、暂停或退订，请通过下方链接操作：'
    : '你申请了跨设备管理每日金价提醒规则。通过下方链接可查看或修改上下限、暂停提醒或退订：';
  const html = wrapLayout(
    subject,
    `<h1 style="margin:0 0 12px;font-size:19px;color:#1c1912">${escapeHtml(subject)}</h1>
<p style="margin:0 0 18px;font-size:14px">${escapeHtml(lead)}</p>
<p style="margin:0 0 18px"><a href="${escapeHtml(params.manageUrl)}" style="display:inline-block;padding:11px 22px;background:#1c1912;color:#f4dfae;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600">打开提醒管理页</a></p>
<p style="margin:0;font-size:12px;color:#6b604e">管理链接 30 分钟内有效，请勿转发给他人。如不想继续接收提醒，可直接 <a href="${escapeHtml(params.unsubscribeUrl)}" style="color:#79581f">前往退订</a>。</p>`,
    '本邮件由每日金价系统自动发送，请勿直接回复。',
  );
  const text = [
    lead,
    `打开管理页（30 分钟内有效）：${params.manageUrl}`,
    `退订提醒：${params.unsubscribeUrl}`,
    '如非本人操作，忽略本邮件即可。本邮件由系统自动发送，请勿直接回复。',
  ].join('\n');
  return { subject, html, text };
}

export function alertMailV1(params: {
  price: number;
  priceDate: string;
  lowerPrice: number | null;
  upperPrice: number | null;
  manageEntryUrl: string;
  unsubscribeUrl: string;
}): MailContent {
  const priceCents = Math.round(params.price * 100);
  const hitUpper = params.upperPrice !== null && priceCents > Math.round(params.upperPrice * 100);
  const reason =
    hitUpper && params.upperPrice !== null
      ? `高于你设置的上限 ${formatCny(params.upperPrice)} 元/克`
      : params.lowerPrice !== null
        ? `低于你设置的下限 ${formatCny(params.lowerPrice)} 元/克`
        : '触发了你设置的到价条件';
  const priceStr = formatCny(params.price);
  const subject = `金价提醒：Au99.99 ${priceStr} 元/克（${reason}）`;
  const html = wrapLayout(
    subject,
    `<h1 style="margin:0 0 10px;font-size:19px;color:#1c1912">上金所基础金价 Au99.99 已到价</h1>
<p style="margin:0 0 16px;font-size:13px;color:#6b604e">报价日期：${escapeHtml(params.priceDate)}（新浪转发公开行情，非实时成交价）</p>
<div style="margin:0 0 18px;padding:16px 18px;background:#f4ecdc;border:1px solid #c9b283;border-radius:10px">
  <div style="font-size:28px;font-weight:700;color:#1c1912;letter-spacing:-0.02em">${escapeHtml(priceStr)} <span style="font-size:13px;font-weight:400;color:#6b604e">元/克</span></div>
  <div style="margin-top:6px;font-size:14px;color:#513812">${escapeHtml(reason)}</div>
</div>
<p style="margin:0 0 18px"><a href="${escapeHtml(params.manageEntryUrl)}" style="display:inline-block;padding:10px 20px;background:#1c1912;color:#f4dfae;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600">查看今日走势 / 调整阈值</a></p>
<p style="margin:0;font-size:12px;color:#6b604e">同一规则北京时间每天最多发送一封提醒。仅供参考，不构成投资建议。</p>`,
    `本邮件由每日金价系统自动发送，请勿直接回复。不再需要提醒？<a href="${escapeHtml(params.unsubscribeUrl)}" style="color:#79581f">点击退订</a>。`,
  );
  const text = [
    `${params.priceDate} 上金所基础金价 Au99.99 最新报价 ${priceStr} 元/克，${reason}。`,
    '同一规则北京时间每天最多发送一封提醒。数据来源于公开行情转发，仅供参考，不构成投资建议。',
    `查看走势或调整阈值：${params.manageEntryUrl}`,
    `一键退订：${params.unsubscribeUrl}`,
    '本邮件由系统自动发送，请勿直接回复。',
  ].join('\n');
  return { subject, html, text };
}

export function isSupportedAlertTemplateVersion(templateVersion: number): boolean {
  return templateVersion === 1;
}

export function renderAlertMail(
  templateVersion: number,
  params: {
    price: number;
    priceDate: string;
    lowerPrice: number | null;
    upperPrice: number | null;
    manageEntryUrl: string;
    unsubscribeUrl: string;
  },
): MailContent {
  if (templateVersion === 1) {
    return alertMailV1(params);
  }
  throw new Error(`Unsupported alert mail template version: ${templateVersion}`);
}
