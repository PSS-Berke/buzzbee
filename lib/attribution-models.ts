import type { Touch } from './attribution';

/**
 * How the credit for one booking or order is shared between the visits that led
 * to it. A report can show "the last ad or link", "the first visit", or an equal
 * share for each.
 *
 * What this module will do (Step B2 fills it in): `first`, `last` and `linear`
 * (equal shares). Direct visits and links in our own emails only get credit when
 * nothing else is in the path, so an ad is not robbed by the visitor coming back
 * through a bookmark.
 *
 * Step A (foundation): the signature is final. Until then every model gives all
 * the credit to the latest visit.
 */

export type AttributionModel = 'first' | 'last' | 'linear';

/**
 * Which visits in `path` (oldest first) get credit, as positions in the path
 * with a share each. The shares add up to 1. An empty path gives an empty list.
 */
export function creditPath(path: Touch[], model: AttributionModel): Array<{ index: number; weight: number }> {
  void model;
  if (!path.length) return [];
  return [{ index: path.length - 1, weight: 1 }];
}
