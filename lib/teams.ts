import 'server-only';
import { chicagoWallClockToUtc, VISIT_MINUTES } from './calendar';

// Creates the Microsoft Teams meeting for a video consultation.
//
// The meeting is an Outlook event on the Busby mailbox's calendar (kiosk@ by
// default) with Teams turned on, created through Microsoft Graph with an app
// registration's own credentials (client-credentials flow, no signed-in user).
// That mailbox owns the meeting, so the team sees every video call on its
// calendar and whoever is signed in as it can let guests in from the lobby.
//
// The customer is NOT added as an attendee. Outlook would then send its own
// invite on top of our confirmation email, and the customer would end up with two
// emails and two calendar entries for one call. Our confirmation already comes
// from Busby and carries the join link and a calendar file.
//
// Everything here is optional. With the MS_* variables unset, or if Microsoft is
// down, createVideoMeeting returns null and the booking goes through exactly as
// before: the team is told to send a link by hand.

const GRAPH = 'https://graph.microsoft.com/v1.0';
const TIMEOUT_MS = 8_000;

interface GraphConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  mailbox: string;
}

function graphConfig(): GraphConfig | null {
  const tenantId = process.env.MS_TENANT_ID?.trim();
  const clientId = process.env.MS_CLIENT_ID?.trim();
  const clientSecret = process.env.MS_CLIENT_SECRET?.trim();
  const mailbox = process.env.MS_MEETING_MAILBOX?.trim() || 'kiosk@mybusby.com';
  if (!tenantId || !clientId || !clientSecret) return null;
  return { tenantId, clientId, clientSecret, mailbox };
}

/** Whether automatic Teams links are configured at all. */
export function teamsMeetingsEnabled(): boolean {
  return graphConfig() !== null;
}

// App tokens last about an hour. Reuse one across requests on a warm instance,
// renewing a minute early so a token never expires mid-request.
let cachedToken: { value: string; expiresAt: number } | null = null;

async function appToken(cfg: GraphConfig): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;

  const res = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(cfg.tenantId)}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials',
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }
  );
  if (!res.ok) {
    throw new Error(`Microsoft sign-in failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  const json = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
  return json.access_token;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Graph wants a zone-less local time plus a zone name; we always send UTC. */
function graphUtc(d: Date): { dateTime: string; timeZone: 'UTC' } {
  return { dateTime: d.toISOString().replace('Z', ''), timeZone: 'UTC' };
}

export interface VideoMeetingInput {
  name: string;
  email: string;
  phone: string | null;
  /** Showroom-local date, YYYY-MM-DD */
  date: string;
  /** Showroom-local slot, HH:MM */
  timeSlot: string;
  mattresses: string[];
  notes: string | null;
}

export interface VideoMeeting {
  joinUrl: string;
  eventId: string;
}

interface GraphEvent {
  id: string;
  onlineMeeting?: { joinUrl?: string | null } | null;
}

/**
 * Create the Teams meeting for a booking. Returns null when the feature is not
 * configured; throws on a Microsoft error so the caller can log it and fall back
 * to the by-hand flow.
 */
export async function createVideoMeeting(input: VideoMeetingInput): Promise<VideoMeeting | null> {
  const cfg = graphConfig();
  if (!cfg) return null;

  const start = chicagoWallClockToUtc(input.date, input.timeSlot);
  if (!start) throw new Error(`Unusable date/slot: ${input.date} ${input.timeSlot}`);
  const end = new Date(start.getTime() + VISIT_MINUTES * 60_000);

  const details = [
    ['Customer', input.name],
    ['Email', input.email],
    ['Phone', input.phone ?? ''],
    ['Mattresses', input.mattresses.join(', ')],
    ['Notes', input.notes ?? ''],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => `<p><strong>${k}:</strong> ${escapeHtml(v).replace(/\n/g, '<br/>')}</p>`)
    .join('');

  const token = await appToken(cfg);
  const mailboxPath = `${GRAPH}/users/${encodeURIComponent(cfg.mailbox)}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const res = await fetch(`${mailboxPath}/events`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      subject: `Busby video consultation — ${input.name}`,
      body: {
        contentType: 'HTML',
        content: `<p>Booked on mybusby.com. The customer has the join link in their confirmation email.</p>${details}`,
      },
      start: graphUtc(start),
      end: graphUtc(end),
      isOnlineMeeting: true,
      onlineMeetingProvider: 'teamsForBusiness',
      allowNewTimeProposals: false,
      // Same booking, same id: if this request is ever retried, Outlook returns
      // the existing event instead of making a second meeting.
      transactionId: `busby-${input.date}-${input.timeSlot}-${input.email}`.slice(0, 255),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Teams meeting create failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }

  const event = (await res.json()) as GraphEvent;
  let joinUrl = event.onlineMeeting?.joinUrl ?? null;

  // The Teams side is provisioned alongside the event and is almost always in
  // the create response. Read it back once in case it lagged.
  if (!joinUrl) {
    await new Promise((r) => setTimeout(r, 1500));
    const again = await fetch(
      `${mailboxPath}/events/${encodeURIComponent(event.id)}?$select=onlineMeeting`,
      { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }
    );
    if (again.ok) joinUrl = ((await again.json()) as GraphEvent).onlineMeeting?.joinUrl ?? null;
  }
  if (!joinUrl) throw new Error(`Event ${event.id} was created without a Teams link`);

  return { joinUrl, eventId: event.id };
}
