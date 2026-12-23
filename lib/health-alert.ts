import 'server-only';
import { sendTrackingAlertEmail } from './email';
import { configuredPlatforms, failureReasons, recentBookingsWithoutSend, sendStats } from './health';
import { ALERT, trackingAlert, trackingAlertEmail } from './health-shapes';
import { SITE_URL } from './site';
import { REPORT_TZ } from './tracking-config';

// The daily "tracking needs a look" email.
//
// Once a day on the live site (at the end of the nightly order check,
// lib/marketing-jobs.ts) this reads the log of sends to Google and Meta. If a
// platform that is switched on failed or gave no answer three or more times in
// the last 24 hours, or bookings came in over the last 48 hours and one never
// reached a platform that is switched on, it emails the people on the
// notification list: one short email with the counts, the reason the log kept
// most often for the failures, and a link to /admin/marketing/health. Nothing
// to report means no email.
//
// Why an email: nobody opens a health page when nothing looks wrong, so a token
// that expired would otherwise go unnoticed until the ad numbers looked odd
// weeks later.
//
// The rules and the wording are in lib/health-shapes.ts, where tests check them.

const TAG = '[health-alert]';

/** Today's date in the showroom's time zone, e.g. "2026-12-23". One email per such day. */
function showroomDay(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TZ }).format(new Date());
}

/** Check the send log and email the team if something is wrong. Never throws. */
export async function sendTrackingAlert(): Promise<void> {
  // Previews may share the live database. They must not email the team about it.
  if (process.env.VERCEL_ENV !== 'production') return;
  try {
    const configured = configuredPlatforms();
    // Nothing is switched on, so nothing was meant to arrive anywhere.
    if (!configured.length) return;

    const [recent, bookings, reasons] = await Promise.all([
      sendStats(ALERT.failureHours / 24),
      recentBookingsWithoutSend(ALERT.bookingHours),
      failureReasons(ALERT.failureHours),
    ]);
    // Null is "the database could not be read" (already logged). What could be
    // read is still judged; what could not is not guessed at. Without the
    // reasons the email still goes, with the counts alone.
    const findings = trackingAlert({
      configured,
      recent: recent ?? [],
      bookings: bookings ?? [],
      reasons: reasons ?? [],
    });
    if (!findings.length) return;

    const healthUrl = `${SITE_URL.replace(/\/$/, '')}/admin/marketing/health`;
    // The same key all day: if the nightly run fires twice, Resend sends one email.
    const sentTo = await sendTrackingAlertEmail(trackingAlertEmail(findings, healthUrl), `tracking-alert/${showroomDay()}`);
    console.log(`${TAG} ${findings.length} finding(s), emailed ${sentTo} recipient(s)`);
  } catch (err) {
    // Kept short: an error from the mail service can run to a page.
    console.error(`${TAG} failed`, err instanceof Error ? err.message.slice(0, 200) : 'error');
  }
}
