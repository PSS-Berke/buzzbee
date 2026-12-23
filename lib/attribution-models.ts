import type { Touch } from './attribution';
import { isDirect, isOwned } from './channels';

/**
 * How the credit for one booking or order is shared between the visits that led
 * to it. A report can show "the last ad or link", "the first visit", or an equal
 * share for each.
 *
 * Two kinds of visit stand back whenever anything else is in the path: a direct
 * visit (typed the address, a bookmark) and a link in our own emails or printed
 * pieces. Without that rule the ad that found a customer would lose the sale to
 * the bookmark they came back through, or to our own reminder email.
 */

export type AttributionModel = 'first' | 'last' | 'linear';

/**
 * Which visits in `path` (oldest first) get credit, as positions in the path
 * with a share each. The shares add up to 1. An empty path gives an empty list.
 */
export function creditPath(path: Touch[], model: AttributionModel): Array<{ index: number; weight: number }> {
  if (!path.length) return [];

  const earned: number[] = [];
  path.forEach((touch, index) => {
    if (!isDirect(touch) && !isOwned(touch)) earned.push(index);
  });
  // Nothing but direct visits and our own links: then they are all there is to credit.
  const eligible = earned.length ? earned : path.map((_, index) => index);

  if (model === 'first') return [{ index: eligible[0], weight: 1 }];
  if (model === 'last') return [{ index: eligible[eligible.length - 1], weight: 1 }];

  const share = 1 / eligible.length;
  return eligible.map((index, i) => ({
    index,
    // The last one takes whatever is left, so rounding can never make the total 0.9999.
    weight: i === eligible.length - 1 ? 1 - share * (eligible.length - 1) : share,
  }));
}
