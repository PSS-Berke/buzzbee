import type { Touch } from './attribution';
import { standsBack } from './channels';

/**
 * How the credit for one booking or order is shared between the visits that led
 * to it. A report can show "the last ad or link", "the first visit", or an equal
 * share for each.
 *
 * Three kinds of visit stand back whenever anything else is in the path: a
 * direct visit (typed the address, a bookmark), a link in our own emails or
 * printed pieces, and a return from a payment page (lib/channels.ts
 * `standsBack`). Without that rule the ad that found a customer would lose the
 * sale to the bookmark they came back through, to our own reminder email, or to
 * the payment company they paid with.
 *
 * One entry of a saved list is never in the running at all: the visitor's
 * first visit, when it was put in front of the arrivals only so the days from
 * first visit to booking can be counted (`date_only`, written by
 * lib/request-shapes.ts `contextRowFrom`). The browser's own list of arrivals
 * leaves a first visit out when it came from nowhere, and the credit was
 * always shared over that list. It still is: with that entry or without it,
 * the same arrivals get the same shares.
 */

export type AttributionModel = 'first' | 'last' | 'linear';

/**
 * Which visits in `path` (oldest first) get credit, as positions in the path
 * with a share each. The shares add up to 1. An empty path gives an empty list.
 */
export function creditPath(path: Touch[], model: AttributionModel): Array<{ index: number; weight: number }> {
  if (!path.length) return [];

  const earned: number[] = [];
  const listed: number[] = [];
  path.forEach((touch, index) => {
    // There for its date only: not an arrival of the list the credit is shared over.
    if (touch.date_only) return;
    listed.push(index);
    if (!standsBack(touch)) earned.push(index);
  });
  // Nothing but visits that stand back: then they are all there is to credit.
  // (A list of nothing but a dated first visit is never saved. If one turns up
  // all the same, it gets the credit rather than nobody.)
  const eligible = earned.length ? earned : listed.length ? listed : path.map((_, index) => index);

  if (model === 'first') return [{ index: eligible[0], weight: 1 }];
  if (model === 'last') return [{ index: eligible[eligible.length - 1], weight: 1 }];

  const share = 1 / eligible.length;
  return eligible.map((index, i) => ({
    index,
    // The last one takes whatever is left, so rounding can never make the total 0.9999.
    weight: i === eligible.length - 1 ? 1 - share * (eligible.length - 1) : share,
  }));
}
