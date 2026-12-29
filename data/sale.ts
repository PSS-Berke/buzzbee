// Site-wide mattress sale. Turning `active` off puts every bed back at its
// regular price everywhere at once: listings, product pages, cart and Stripe
// checkout all read the price from data/products.ts, which applies this.
//
// Studio Go is never on sale: it is always $599 and never shown slashed.
//
// The booking pages, confirmation page and booking emails also read `active`
// and say nothing about the sale while it is off. Their sale wording names
// December 31, 2026, so update it before turning a new sale on.

export interface Sale {
  active: boolean;
  /** Whole-number percent taken off the regular price. */
  percentOff: number;
  /** Short label for badges and the announcement pill. */
  label: string;
}

export const sale: Sale = {
  active: false,
  percentOff: 30,
  label: '30% off',
};

/**
 * The extra $300 off a showroom bed for guests 65 and older (/senior-booking,
 * its confirmation page and its emails). Printed as ending December 31, 2026.
 * True keeps it going without a sale, with no end date on it.
 */
export const seniorDiscount: { active: boolean } = { active: false };

/**
 * The extra 10% off showroom beds on Wednesdays and Saturdays (/sale-booking).
 * It was an extra on the sale price. True keeps it going without a sale, off
 * the regular price.
 */
export const midweekExtra: { active: boolean } = { active: false };

/** Sale price for a regular price, rounded to the nearest whole dollar. */
export function applySaleDiscount(regular: number): number {
  return Math.round(regular * (1 - sale.percentOff / 100));
}
