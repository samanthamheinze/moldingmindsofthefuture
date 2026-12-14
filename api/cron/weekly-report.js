import { getSql } from '../_lib/db.js';
import { sendEmail } from '../_lib/email.js';
import { buildWeeklyReport } from '../_lib/weeklyReport.js';

// Runs every Monday morning via the cron in vercel.json and emails the weekly
// growth report to REPORT_TO_EMAIL. Vercel sends "Authorization: Bearer
// <CRON_SECRET>" on cron calls, so nobody else can trigger it.
export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }

  const to = process.env.REPORT_TO_EMAIL;
  if (!to) {
    res.status(500).json({ ok: false, error: 'REPORT_TO_EMAIL not configured' });
    return;
  }

  try {
    const { subject, html } = await buildWeeklyReport(getSql());
    const id = await sendEmail({ to, subject, html });
    res.status(200).json({ ok: true, id });
  } catch (err) {
    console.error('cron/weekly-report failed', err);
    res.status(500).json({ ok: false, error: 'server_error' });
  }
}
