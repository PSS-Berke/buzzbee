// The pages a tagged link or short link can be made for: the list the "Links
// and QR" admin page offers under its page field, and the check behind its
// amber "not on the list" flag.
//
// A short link may point at any address on our own site (lib/link-shapes.ts
// `validateDestination` only keeps it off other sites and off staff pages). So a
// slip of the finger, "/sale-bookng", used to be saved without a word and the
// printed mailer led to the "page not found" page. The list here does not stop
// such a link from being saved. It only lets the page say so.
//
// No database and no server in this file, so the browser and the tests can use it.

/**
 * Pages that exist but are left out of the sitemap on purpose: the landing
 * pages that ads and mailers lead to, which search engines are not meant to
 * list, and a few small pages. The sitemap's own pages are added to these by
 * `linkPages`, so a page added to the sitemap is offered with no change here.
 *
 * tests/tracking-links.spec.ts walks the app folder and fails when a page
 * exists that is neither in the sitemap, nor here, nor on that test's short
 * list of pages no link is made for (the cart, the checkout, "thank you" pages).
 */
export const PAGES_OFF_THE_SITEMAP: readonly string[] = [
  '/sale-booking',
  '/senior-booking',
  '/sleep-tips-booking',
  '/studio-go-booking',
  '/elmhurst-booking',
  '/book-a-fitting',
  '/virtual-consultation',
  '/studio-go',
  '/studio',
  '/shop/sleep-accessories',
  '/linkinbio',
  '/press',
  '/press/one-sheet',
  '/book',
  '/accessibility',
  '/privacy-choices',
];

/** What the page says next to an address that is not on the list. One line, and saving is still allowed. */
export const NOT_LISTED = "Not on this site's page list. Check the spelling.";

/**
 * The page an address names, without what follows a "?" or "#" and without a
 * slash at the end: "/faq/?tab=care#returns" is the page "/faq".
 */
export function pageOf(path: string): string {
  const page = path.split(/[?#]/, 1)[0].replace(/\/+$/, '');
  return page || '/';
}

/**
 * Every page a link can be picked for, in alphabetical order: the sitemap's
 * own pages (given as the full addresses the sitemap lists) and the ones above.
 * An address that cannot be read is left out. Never throws.
 */
export function linkPages(sitemapUrls: readonly string[]): string[] {
  const pages = new Set<string>(PAGES_OFF_THE_SITEMAP);
  for (const url of sitemapUrls) {
    try {
      pages.add(pageOf(new URL(url).pathname));
    } catch {
      /* not an address: nothing to offer */
    }
  }
  return [...pages].sort();
}

/** Is this address one of the listed pages? Letter for letter: the site tells "/FAQ" from "/faq". */
export function isListedPage(path: string, pages: readonly string[]): boolean {
  return pages.includes(pageOf(path.trim()));
}
