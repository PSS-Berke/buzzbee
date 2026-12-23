// Where a visitor came from, in words for people: the "Came from" row of the
// team email and the note saved with a booking or an order.
//
// Server side only. Kept apart from lib/attribution.ts, which every public
// page loads: the plain names ("Instagram ad", "Google search (not an ad)")
// come from lib/channels.ts, and that file with Google's lists of sites is
// some 25 kB no visitor's browser has a use for. Nothing a public page loads
// may load this file (tests/tracking-server-pure.spec.ts checks the imports).
//
// Pure functions, with no 'server-only' mark, so tests can call them with
// plain values.

import { sameArrival, type Attribution, type Touch } from './attribution';
import { channelLabel } from './channels';

function touchDetail(t: Touch): string {
  const parts: string[] = [];
  if (t.utm_campaign) parts.push(`campaign "${t.utm_campaign}"`);
  if (t.utm_content) parts.push(`ad "${t.utm_content}"`);
  if (t.utm_term) parts.push(`keyword "${t.utm_term}"`);
  if (t.landing) parts.push(`landed on ${t.landing}`);
  if (t.at) {
    const d = new Date(t.at);
    if (!Number.isNaN(d.getTime())) {
      parts.push(
        d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Chicago' })
      );
    }
  }
  return parts.join(', ');
}

/**
 * Human summary of a booking's attribution: `lines` for the team email,
 * `oneLine` for the reservation notes. Undefined when nothing was sent (an
 * old cached page, or storage blocked).
 */
export function describeAttribution(
  attr: Attribution | undefined
): { lines: string[]; oneLine: string } | undefined {
  if (!attr || (!attr.first && !attr.last)) return undefined;
  const { first, last } = attr;
  const lines: string[] = [];
  const say = (prefix: string, t: Touch) => {
    const detail = touchDetail(t);
    return `${prefix}${channelLabel(t)}${detail ? ` (${detail})` : ''}`;
  };
  if (last && (!first || !sameArrival(first, last))) {
    lines.push(say('Latest visit: ', last));
    if (first) lines.push(say('First visit: ', first));
  } else if (first) {
    lines.push(say('', first));
  }
  return { lines, oneLine: lines.join('; ') };
}
