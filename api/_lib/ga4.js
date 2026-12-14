import crypto from 'crypto';

// Minimal Google Analytics Data API client for the weekly report. Auth uses
// the "weekly-report" service account (Viewer on the GA4 property), whose
// JSON key is stored base64-encoded in GA4_SA_KEY_B64. No extra npm deps.

function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function getAccessToken(key) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: key.client_email,
    scope: 'https://www.googleapis.com/auth/analytics.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const signature = crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(key.private_key);
  const assertion = `${header}.${claims}.${b64url(signature)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  if (!res.ok) throw new Error(`ga4: token request failed ${res.status}: ${await res.text()}`);
  return (await res.json()).access_token;
}

const THIS_WEEK = { startDate: '7daysAgo', endDate: 'yesterday', name: 'week' };
const LAST_WEEK = { startDate: '14daysAgo', endDate: '8daysAgo', name: 'prev' };

// Returns null when GA4 isn't configured, so the report still sends without it.
export async function fetchGa4Weekly() {
  const propertyId = process.env.GA4_PROPERTY_ID;
  const keyB64 = process.env.GA4_SA_KEY_B64;
  if (!propertyId || !keyB64) return null;

  const key = JSON.parse(Buffer.from(keyB64, 'base64').toString('utf8'));
  const token = await getAccessToken(key);

  async function run(body) {
    const res = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`ga4: runReport failed ${res.status}: ${await res.text()}`);
    return res.json();
  }

  const num = (row, i) => Number(row?.metricValues?.[i]?.value || 0);

  // With 2 date ranges GA adds a "dateRange" dimension to every row.
  const [totalsRes, channelsRes, pagesRes, sourcesRes] = await Promise.all([
    run({
      dateRanges: [THIS_WEEK, LAST_WEEK],
      metrics: [{ name: 'activeUsers' }, { name: 'newUsers' }, { name: 'sessions' }, { name: 'screenPageViews' }],
    }),
    run({
      dateRanges: [THIS_WEEK, LAST_WEEK],
      dimensions: [{ name: 'sessionDefaultChannelGroup' }],
      metrics: [{ name: 'sessions' }],
    }),
    run({
      dateRanges: [THIS_WEEK],
      dimensions: [{ name: 'hostName' }, { name: 'pagePath' }],
      metrics: [{ name: 'screenPageViews' }],
      orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
      limit: 30,
    }),
    run({
      dateRanges: [THIS_WEEK],
      dimensions: [{ name: 'sessionSource' }],
      metrics: [{ name: 'sessions' }],
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit: 8,
    }),
  ]);

  const totals = { week: {}, prev: {} };
  for (const row of totalsRes.rows || []) {
    const range = row.dimensionValues?.[0]?.value === 'prev' ? 'prev' : 'week';
    totals[range] = { visitors: num(row, 0), newVisitors: num(row, 1), sessions: num(row, 2), pageViews: num(row, 3) };
  }
  for (const r of ['week', 'prev']) {
    totals[r] = { visitors: 0, newVisitors: 0, sessions: 0, pageViews: 0, ...totals[r] };
  }

  const channelMap = {};
  for (const row of channelsRes.rows || []) {
    const name = row.dimensionValues[0].value;
    const range = row.dimensionValues[1]?.value === 'prev' ? 'prev' : 'week';
    channelMap[name] = channelMap[name] || { channel: name, week: 0, prev: 0 };
    channelMap[name][range] = num(row, 0);
  }
  const channels = Object.values(channelMap).sort((a, b) => b.week - a.week || b.prev - a.prev);

  // Merge the same page seen on different hostnames (www, previews, etc.);
  // the student subdomain is kept separate so its use stays visible.
  const pageMap = new Map();
  for (const row of pagesRes.rows || []) {
    const host = row.dimensionValues[0].value;
    const path = row.dimensionValues[1].value;
    const page = host.startsWith('grocerystore.') ? `grocerystore subdomain ${path}` : path;
    pageMap.set(page, (pageMap.get(page) || 0) + num(row, 0));
  }
  const pages = [...pageMap].map(([page, views]) => ({ page, views }))
    .sort((a, b) => b.views - a.views).slice(0, 8);

  const sources = (sourcesRes.rows || []).map((row) => ({ source: row.dimensionValues[0].value, sessions: num(row, 0) }));

  return { totals, channels, pages, sources };
}
