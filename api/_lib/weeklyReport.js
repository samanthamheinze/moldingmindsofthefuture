// Builds the Monday "weekly growth report" email from the Neon data the site
// already collects: signups (leads), where they came from (source + UTM),
// unsubscribes, TPT click-throughs (clicks) and newsletter sends (campaigns).
// Website traffic comes from GA4 (./ga4.js) when GA4_* env vars are set; if
// that fails the report still sends without the website section. TPT sales
// are not available.
import { fetchGa4Weekly } from './ga4.js';

const TZ = 'Asia/Kolkata';
const DAY = 24 * 60 * 60 * 1000;

const SOURCE_LABELS = {
  popup_home: 'Homepage popup',
  free_resources_page_parent: 'Free Resources page (parent form)',
  free_resources_page_educator: 'Free Resources page (educator form)',
  free_resources_page_both: 'Free Resources page (both form)',
  welcome_parent: 'Parent welcome email',
  welcome_educator: 'Educator welcome email',
  campaign: 'Newsletter',
};

function labelSource(s) {
  if (!s) return 'Unknown';
  if (SOURCE_LABELS[s]) return SOURCE_LABELS[s];
  return s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtDate(d) {
  return new Date(d).toLocaleDateString('en-US', { timeZone: TZ, month: 'short', day: 'numeric' });
}

function change(now, before) {
  const diff = now - before;
  if (diff === 0) return { text: 'same as last week', color: '#6b6b6b' };
  const pct = before > 0 ? ` (${diff > 0 ? '+' : ''}${Math.round((diff / before) * 100)}%)` : '';
  return diff > 0
    ? { text: `up ${diff} vs last week${pct}`, color: '#2f7d4f' }
    : { text: `down ${-diff} vs last week${pct}`, color: '#b3402a' };
}

export async function buildWeeklyReport(sql, now = new Date()) {
  const end = now;
  const start = new Date(end.getTime() - 7 * DAY);
  const prevStart = new Date(end.getTime() - 14 * DAY);
  const trendStart = new Date(end.getTime() - 8 * 7 * DAY);

  const [totals] = await sql`
    SELECT
      count(*) FILTER (WHERE status = 'active')::int AS active,
      count(*) FILTER (WHERE status = 'active' AND audience = 'parent')::int AS parent,
      count(*) FILTER (WHERE status = 'active' AND audience = 'educator')::int AS educator,
      count(*) FILTER (WHERE status = 'active' AND audience = 'both')::int AS both,
      count(*) FILTER (WHERE created_at >= ${start} AND created_at < ${end})::int AS new_week,
      count(*) FILTER (WHERE created_at >= ${prevStart} AND created_at < ${start})::int AS new_prev,
      count(*) FILTER (WHERE unsubscribed_at >= ${start} AND unsubscribed_at < ${end})::int AS unsub_week,
      count(*) FILTER (WHERE unsubscribed_at >= ${prevStart} AND unsubscribed_at < ${start})::int AS unsub_prev,
      count(*) FILTER (WHERE welcome_email_error IS NOT NULL AND created_at >= ${start})::int AS welcome_errors
    FROM leads
    WHERE source IS DISTINCT FROM 'qa_test_2026-10-28'
  `;

  const newLeads = await sql`
    SELECT name, audience, source, utm_source, created_at
    FROM leads
    WHERE created_at >= ${start} AND created_at < ${end}
      AND source IS DISTINCT FROM 'qa_test_2026-10-28'
    ORDER BY created_at
  `;

  const channels = await sql`
    SELECT COALESCE(NULLIF(utm_source, ''), 'Direct / unknown') AS channel,
      count(*) FILTER (WHERE created_at >= ${start} AND created_at < ${end})::int AS week,
      count(*) FILTER (WHERE created_at >= ${prevStart} AND created_at < ${start})::int AS prev,
      count(*) FILTER (WHERE status = 'active')::int AS all_time
    FROM leads
    WHERE source IS DISTINCT FROM 'qa_test_2026-10-28'
    GROUP BY 1
    ORDER BY all_time DESC, channel
  `;

  const forms = await sql`
    SELECT source,
      count(*) FILTER (WHERE created_at >= ${start} AND created_at < ${end})::int AS week,
      count(*)::int AS all_time
    FROM leads
    WHERE source IS DISTINCT FROM 'qa_test_2026-10-28'
    GROUP BY 1
    ORDER BY all_time DESC
  `;

  const [clickTotals] = await sql`
    SELECT
      count(*) FILTER (WHERE clicked_at >= ${start} AND clicked_at < ${end})::int AS week,
      count(*) FILTER (WHERE clicked_at >= ${prevStart} AND clicked_at < ${start})::int AS prev,
      count(*)::int AS all_time
    FROM clicks
  `;

  const clickSources = await sql`
    SELECT source, count(*)::int AS n
    FROM clicks
    WHERE clicked_at >= ${start} AND clicked_at < ${end}
    GROUP BY 1 ORDER BY n DESC
  `;

  const campaigns = await sql`
    SELECT c.subject, c.audience, c.recipient_count, c.sent_at,
      (SELECT count(*)::int FROM clicks k WHERE k.campaign_id = c.id) AS clicks
    FROM campaigns c
    WHERE c.status = 'sent' AND c.sent_at >= ${start} AND c.sent_at < ${end}
    ORDER BY c.sent_at
  `;

  const dueDrafts = await sql`
    SELECT subject, scheduled_for
    FROM campaigns
    WHERE status = 'draft' AND scheduled_for IS NOT NULL
      AND scheduled_for <= (${end}::timestamptz AT TIME ZONE ${TZ})::date + 7
    ORDER BY scheduled_for
  `;

  const [lastCampaign] = await sql`
    SELECT sent_at FROM campaigns WHERE status = 'sent' ORDER BY sent_at DESC LIMIT 1
  `;

  const trendRows = await sql`
    SELECT floor(extract(epoch FROM (${end}::timestamptz - created_at)) / ${7 * 86400})::int AS weeks_ago,
      count(*)::int AS n
    FROM leads
    WHERE created_at >= ${trendStart} AND created_at < ${end}
      AND source IS DISTINCT FROM 'qa_test_2026-10-28'
    GROUP BY 1
  `;
  const trend = [];
  for (let i = 7; i >= 0; i--) {
    const row = trendRows.find((r) => r.weeks_ago === i);
    trend.push({ weekStart: new Date(end.getTime() - (i + 1) * 7 * DAY), n: row ? row.n : 0 });
  }

  let ga = null;
  let gaError = null;
  try {
    ga = await fetchGa4Weekly();
  } catch (err) {
    console.error('weeklyReport: GA4 fetch failed', err);
    gaError = true;
  }

  const data = { ga, gaError, start, end, totals, newLeads, channels, forms, clickTotals, clickSources, campaigns, dueDrafts, lastCampaign, trend };
  return { subject: subjectFor(data), html: renderHtml(data), data };
}

function subjectFor({ start, end, totals }) {
  const n = totals.new_week;
  return `Weekly growth report, ${fmtDate(start)} to ${fmtDate(new Date(end.getTime() - 1))}: ${n} new subscriber${n === 1 ? '' : 's'}, ${totals.active} total`;
}

// ---------- HTML (email-safe: tables + inline styles) ----------

const C = { ink: '#263029', muted: '#6b6b6b', line: '#e6e1d6', card: '#faf7f0', accent: '#c2432a', bar: '#7a5bb5' };

function stat(value, label, sub) {
  return `<td width="33%" style="padding:6px;vertical-align:top">
    <div style="background:${C.card};border:1px solid ${C.line};border-radius:10px;padding:14px 12px;text-align:center">
      <div style="font-size:28px;font-weight:700;color:${C.ink};line-height:1.1">${esc(value)}</div>
      <div style="font-size:13px;color:${C.ink};margin-top:4px">${esc(label)}</div>
      ${sub ? `<div style="font-size:12px;color:${sub.color};margin-top:4px">${esc(sub.text)}</div>` : ''}
    </div></td>`;
}

function section(title, body) {
  return `<tr><td style="padding:22px 24px 4px">
    <div style="font-size:16px;font-weight:700;color:${C.ink};border-bottom:2px solid ${C.ink};padding-bottom:6px;margin-bottom:10px">${esc(title)}</div>
    ${body}</td></tr>`;
}

function table(headers, rows, emptyText) {
  if (!rows.length) return `<p style="margin:6px 0;color:${C.muted};font-size:14px">${esc(emptyText)}</p>`;
  const th = headers.map((h, i) => `<th align="${i ? 'right' : 'left'}" style="font-size:12px;color:${C.muted};font-weight:600;padding:6px 4px;border-bottom:1px solid ${C.line}">${esc(h)}</th>`).join('');
  const tr = rows.map((r) => '<tr>' + r.map((c, i) => `<td align="${i ? 'right' : 'left'}" style="font-size:14px;color:${C.ink};padding:7px 4px;border-bottom:1px solid ${C.line}">${esc(c)}</td>`).join('') + '</tr>').join('');
  return `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>${th}</tr>${tr}</table>`;
}

function trendChart(trend) {
  const max = Math.max(1, ...trend.map((t) => t.n));
  const cells = trend.map((t, i) => {
    const h = Math.round((t.n / max) * 80);
    const isThis = i === trend.length - 1;
    return `<td align="center" valign="bottom" style="padding:0 3px;width:12.5%">
      <div style="font-size:12px;color:${C.ink};margin-bottom:3px">${t.n}</div>
      <div style="height:${Math.max(h, 2)}px;background:${isThis ? C.accent : C.bar};border-radius:3px 3px 0 0;font-size:0;line-height:0">&nbsp;</div>
      <div style="font-size:11px;color:${C.muted};margin-top:4px">${esc(fmtDate(t.weekStart))}</div>
    </td>`;
  }).join('');
  return `<table width="100%" cellpadding="0" cellspacing="0"><tr style="height:110px">${cells}</tr></table>
    <p style="margin:6px 0 0;font-size:12px;color:${C.muted}">New subscribers per week, last 8 weeks (each bar is the week starting on that date; this week in red).</p>`;
}

function takeaways(d) {
  const out = [];
  const { totals, channels, clickTotals, lastCampaign, end, dueDrafts, ga } = d;
  if (ga) {
    const v = ga.totals.week.visitors;
    out.push(`${v} visitor${v === 1 ? '' : 's'} on your website this week (${ga.totals.prev.visitors} the week before).`);
    const topCh = ga.channels.find((c) => c.week > 0);
    if (topCh) out.push(`Most visits came from ${topCh.channel.toLowerCase()} (${topCh.week} of ${ga.totals.week.sessions}).`);
    if (v > 0) out.push(`${Math.round((totals.new_week / v) * 1000) / 10}% of visitors signed up for your emails.`);
  }
  if (totals.new_week === 0) out.push('No new sign-ups this week. A Pinterest pin or Instagram post pointing to the Free Resources page is the quickest way to restart the flow.');
  else if (totals.new_week > totals.new_prev) out.push(`Sign-ups grew this week (${totals.new_week} vs ${totals.new_prev}).`);
  else if (totals.new_week < totals.new_prev) out.push(`Sign-ups slowed this week (${totals.new_week} vs ${totals.new_prev}).`);
  const top = channels.filter((c) => c.week > 0).sort((a, b) => b.week - a.week)[0];
  if (top) out.push(`Best channel this week: ${top.channel} (${top.week} sign-up${top.week === 1 ? '' : 's'}).`);
  if (totals.unsub_week > 0) out.push(`${totals.unsub_week} person${totals.unsub_week === 1 ? '' : 's'} unsubscribed this week.`);
  if (clickTotals.week > 0) out.push(`${clickTotals.week} click${clickTotals.week === 1 ? '' : 's'} from your emails through to TPT this week.`);
  const daysSince = lastCampaign ? Math.floor((end - new Date(lastCampaign.sent_at)) / DAY) : null;
  if (daysSince === null) out.push(`You haven't sent a newsletter yet. ${totals.active} people are waiting to hear from you, and you can send one from the admin page.`);
  else if (daysSince > 21) out.push(`Your last newsletter went out ${daysSince} days ago.`);
  if (dueDrafts.length) out.push(`${dueDrafts.length} newsletter draft${dueDrafts.length === 1 ? ' is' : 's are'} scheduled for this coming week.`);
  if (totals.welcome_errors > 0) out.push(`${totals.welcome_errors} welcome email${totals.welcome_errors === 1 ? '' : 's'} failed to send this week. Ask Claude to check.`);
  return out;
}

const CHANNEL_NOTES = {
  'Organic Search': 'Google and other search engines',
  'Direct': 'typed your address or used a bookmark',
  'Organic Social': 'Pinterest, Instagram, Facebook',
  'Referral': 'links on other websites',
  'Email': 'your emails',
  'Unassigned': "Google couldn't tell",
};

function websiteSection(d) {
  const { ga, totals } = d;
  if (!ga) return '';
  const w = ga.totals.week;
  const p = ga.totals.prev;
  const rate = w.visitors > 0 ? `${Math.round((totals.new_week / w.visitors) * 1000) / 10}%` : '0%';
  const stats = `<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 -6px"><tr>
      ${stat(w.visitors, 'Visitors', change(w.visitors, p.visitors))}
      ${stat(w.pageViews, 'Page views', change(w.pageViews, p.pageViews))}
      ${stat(rate, 'Visitors who subscribed', { text: `${w.newVisitors} first-time visitors`, color: C.muted })}
    </tr></table>`;
  const channels = table(['How people found you', 'This week', 'Last week'],
    ga.channels.map((c) => [CHANNEL_NOTES[c.channel] ? `${c.channel} (${CHANNEL_NOTES[c.channel]})` : c.channel, c.week, c.prev]),
    'No visits recorded.');
  const sources = table(['Top sites sending visitors', 'Visits'],
    ga.sources.map((s) => [s.source === '(direct)' ? 'Direct' : s.source, s.sessions]), 'No visits recorded.');
  const pages = table(['Most viewed pages', 'Views'],
    ga.pages.map((x) => [x.page === '/' ? 'Home (/)' : x.page, x.views]), 'No page views recorded.');
  return section('Website visitors', stats + '<div style="height:12px"></div>' + channels +
    '<div style="height:12px"></div>' + sources + '<div style="height:12px"></div>' + pages);
}

function renderHtml(d) {
  const { start, end, totals, newLeads, channels, forms, clickTotals, clickSources, campaigns, dueDrafts, trend } = d;
  const net = totals.new_week - totals.unsub_week;
  const site = process.env.SITE_URL || 'https://moldingmindsofthefuture.com';
  const audienceLabel = { parent: 'Parent', educator: 'Educator', both: 'Both' };

  const tips = takeaways(d).map((t) => `<li style="margin:0 0 6px">${esc(t)}</li>`).join('');

  const rows = [
    `<tr><td style="padding:24px 24px 6px">
      <div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;color:${C.accent};font-weight:700">Molding Minds of the Future</div>
      <div style="font-size:24px;font-weight:700;color:${C.ink};margin-top:4px">Weekly growth report</div>
      <div style="font-size:14px;color:${C.muted};margin-top:2px">${esc(fmtDate(start))} to ${esc(fmtDate(new Date(end.getTime() - 1)))}</div>
    </td></tr>`,
    `<tr><td style="padding:10px 18px 0"><table width="100%" cellpadding="0" cellspacing="0"><tr>
      ${stat(totals.new_week, 'New subscribers', change(totals.new_week, totals.new_prev))}
      ${stat(totals.active, 'Total subscribers', { text: `net ${net >= 0 ? '+' : ''}${net} this week`, color: C.muted })}
      ${stat(clickTotals.week, 'Clicks to TPT', change(clickTotals.week, clickTotals.prev))}
    </tr><tr>
      ${stat(totals.parent, 'Parents', null)}
      ${stat(totals.educator, 'Educators', null)}
      ${stat(totals.both, 'Both lists', null)}
    </tr></table></td></tr>`,
    websiteSection(d),
    section('What stands out', `<ul style="margin:0;padding-left:20px;font-size:14px;color:${C.ink};line-height:1.5">${tips}</ul>`),
    section('Sign-up trend', trendChart(trend)),
    section('Channels: where subscribers came from',
      table(['Channel', 'This week', 'Last week', 'Active, all time'],
        channels.map((c) => [c.channel, c.week, c.prev, c.all_time]), 'No subscribers yet.') +
      `<p style="margin:6px 0 0;font-size:12px;color:${C.muted}">The channel comes from the link someone clicked to reach your site (for example, links tagged for Pinterest). "Direct / unknown" means the link wasn't tagged. Tag the links you share to see which posts work.</p>`),
    section('Sign-up forms that worked',
      table(['Form', 'This week', 'All time'], forms.map((f) => [labelSource(f.source), f.week, f.all_time]), 'No sign-ups yet.')),
    section('New subscribers this week',
      table(['Name', 'List', 'Came from', 'Date'],
        newLeads.map((l) => [l.name || '(no name)', audienceLabel[l.audience] || l.audience, l.utm_source || labelSource(l.source), fmtDate(l.created_at)]),
        'Nobody new this week.')),
    section('Clicks through to TPT',
      table(['Clicked from', 'This week'], clickSources.map((c) => [labelSource(c.source), c.n]), 'No tracked clicks this week.') +
      `<p style="margin:6px 0 0;font-size:12px;color:${C.muted}">These are clicks on TPT links in your emails. All time: ${clickTotals.all_time}.</p>`),
    section('Newsletters',
      table(['Sent this week', 'To', 'Recipients', 'Clicks'],
        campaigns.map((c) => [c.subject, c.audience, c.recipient_count, c.clicks]), 'No newsletter went out this week.') +
      (dueDrafts.length ? `<p style="margin:10px 0 0;font-size:14px;color:${C.ink}">Coming up: ${dueDrafts.map((x) => `${esc(x.subject)} (${esc(String(x.scheduled_for).slice(0, 10))})`).join('; ')}</p>` : '')),
    section('Unsubscribes', `<p style="margin:0;font-size:14px;color:${C.ink}">${totals.unsub_week} this week (${totals.unsub_prev} the week before).</p>`),
    `<tr><td style="padding:22px 24px 26px;font-size:12px;color:${C.muted};line-height:1.5">
      Website numbers come from Google Analytics and cover the 7 days up to yesterday.${d.ga ? '' : ' (Google Analytics data was unavailable this week.)'} Not included: TPT sales and Pinterest or Instagram reach.<br>
      Full subscriber list: <a href="${esc(site)}/admin/" style="color:${C.accent}">${esc(site.replace(/^https?:\/\//, ''))}/admin</a>
    </td></tr>`,
  ];

  return `<!doctype html><html><body style="margin:0;padding:0;background:#f1ede4">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1ede4"><tr><td align="center" style="padding:20px 10px">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;font-family:Helvetica,Arial,sans-serif">
${rows.join('\n')}
</table></td></tr></table></body></html>`;
}
