import 'server-only';
import { Resend } from 'resend';
import { env } from './env';
import { isVirtualSource } from './consult';
import { listNotificationRecipients } from './db';
import { isValidEmail } from './submissions';
import { buildIcs } from './calendar';
import {
  calendarEventFor,
  renderAdminOrderEmail,
  renderAdminReservationEmail,
  renderUserQuizMatchEmail,
  renderUserReminderEmail,
  renderUserReservationEmail,
  renderUserSleepGuideEmail,
  renderUserStartingSoonEmail,
  type OrderPayload,
  type QuizMatchPayload,
  type ReservationPayload,
} from './email-templates';

// Sends the site's emails through Resend. What each email says (subject, HTML,
// plain text) is drawn in lib/email-templates.ts, which needs no server and so
// can be previewed and tested; this file only hands the result to Resend.
//
// The rest of the site keeps importing from here, templates included.
export * from './email-templates';

let _resend: Resend | null = null;

function client(): Resend {
  if (!_resend) _resend = new Resend(env.RESEND_API_KEY);
  return _resend;
}

// The Resend SDK does not throw on API-level failures — send() resolves with
// { data: null, error }. Convert that into a thrown error so callers' existing
// catch/log paths fire; otherwise a rejected send (suppressed recipient, bad
// domain, quota) is silently swallowed and never logged.
function assertSent(result: { error: { name: string; message: string } | null }): void {
  if (result.error) {
    throw new Error(`Resend send failed: ${result.error.name} — ${result.error.message}`);
  }
}

export async function sendUserQuizMatchEmail(payload: QuizMatchPayload): Promise<void> {
  const { subject, html, text, headers } = renderUserQuizMatchEmail(payload);
  assertSent(
    await client().emails.send({
      from: env.EMAIL_FROM,
      to: payload.email,
      subject,
      html,
      text,
      headers,
    })
  );
}

export async function sendUserSleepGuideEmail(toEmail: string): Promise<void> {
  const { subject, html, text, headers } = renderUserSleepGuideEmail(toEmail);
  assertSent(
    await client().emails.send({
      from: env.EMAIL_FROM,
      to: toEmail,
      subject,
      html,
      text,
      headers,
    })
  );
}

export async function sendUserReservationEmail(payload: ReservationPayload): Promise<void> {
  const { subject, html, text } = renderUserReservationEmail(payload);

  // The .ics covers every client the two URL buttons can't — Apple Calendar,
  // Outlook desktop, and the default calendar on both mobile platforms.
  const calEvent = calendarEventFor(payload);
  const ics = calEvent ? buildIcs(calEvent, `${payload.email}|${payload.preferred_date}|${payload.time_slot}`) : null;

  assertSent(
    await client().emails.send({
      from: env.EMAIL_FROM,
      to: payload.email,
      replyTo: env.RESERVATIONS_INBOX_EMAIL,
      subject,
      html,
      text,
      ...(ics
        ? {
            attachments: [
              {
                filename: isVirtualSource(payload.source)
                  ? 'busby-video-call.ics'
                  : 'busby-showroom-visit.ics',
                content: Buffer.from(ics, 'utf8').toString('base64'),
                contentType: 'text/calendar; charset=utf-8; method=PUBLISH',
              },
            ],
          }
        : {}),
    })
  );
}

export async function sendUserReminderEmail(payload: ReservationPayload): Promise<void> {
  const { subject, html, text } = renderUserReminderEmail(payload);
  assertSent(
    await client().emails.send({
      from: env.EMAIL_FROM,
      to: payload.email,
      replyTo: env.RESERVATIONS_INBOX_EMAIL,
      subject,
      html,
      text,
    })
  );
}

export async function sendUserStartingSoonEmail(payload: ReservationPayload): Promise<void> {
  const { subject, html, text } = renderUserStartingSoonEmail(payload);
  assertSent(
    await client().emails.send({
      from: env.EMAIL_FROM,
      to: payload.email,
      replyTo: env.RESERVATIONS_INBOX_EMAIL,
      subject,
      html,
      text,
    })
  );
}

// Recipients for the internal booking notification. Prefer the DB-managed list
// (editable at /admin/notifications); fall back to the RESERVATIONS_INBOX_EMAIL
// env var (comma-separated) whenever the list is empty or unreadable, so alerts
// never silently stop.
async function reservationRecipients(): Promise<string[]> {
  // Validate on every branch: Resend rejects the WHOLE `to` batch if any single
  // address is malformed, so one typo (in the env value or a hand-inserted row)
  // would silently kill alerts to everyone. Drop bad addresses instead.
  try {
    const rows = await listNotificationRecipients();
    const emails = rows.map((r) => r.email.trim()).filter(isValidEmail);
    if (emails.length > 0) return emails;
  } catch (err) {
    console.error('[email] could not load notification recipients; using env fallback', err);
  }
  return env.RESERVATIONS_INBOX_EMAIL.split(',')
    .map((s) => s.trim())
    .filter(isValidEmail);
}

export async function sendAdminReservationEmail(payload: ReservationPayload): Promise<void> {
  const to = await reservationRecipients();
  if (to.length === 0) return;
  const { subject, html, text } = renderAdminReservationEmail(payload);
  assertSent(
    await client().emails.send({
      from: env.EMAIL_FROM,
      to,
      replyTo: payload.email,
      subject,
      html,
      text,
    })
  );
}

/** Email the order to the booking-alert list. `idempotencyKey` stops duplicates for 24h. */
export async function sendAdminOrderEmail(order: OrderPayload, idempotencyKey: string): Promise<void> {
  const to = await reservationRecipients();
  if (to.length === 0) return;
  const { subject, html, text } = renderAdminOrderEmail(order);
  assertSent(
    await client().emails.send(
      {
        from: env.EMAIL_FROM,
        to,
        ...(order.email && isValidEmail(order.email) ? { replyTo: order.email } : {}),
        subject,
        html,
        text,
      },
      { idempotencyKey }
    )
  );
}

/**
 * Email the team the daily "tracking needs a look" note (lib/health-alert.ts),
 * to the same list as the booking and order alerts. `idempotencyKey` stops a
 * second copy for 24 hours if the nightly run fires twice. Returns how many
 * people it went to: 0 when the list is empty.
 */
export async function sendTrackingAlertEmail(
  message: { subject: string; html: string; text: string },
  idempotencyKey: string
): Promise<number> {
  const to = await reservationRecipients();
  if (to.length === 0) return 0;
  assertSent(
    await client().emails.send(
      {
        from: env.EMAIL_FROM,
        to,
        subject: message.subject,
        html: message.html,
        text: message.text,
      },
      { idempotencyKey }
    )
  );
  return to.length;
}
