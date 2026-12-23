// "Sample data" mode for the admin screens. Each /admin/marketing screen can be
// opened with ?demo=1 to show made-up rows, so its layout can be checked
// without a database, and the download of showroom sales offers a made-up file
// the same way. Every screen that shows a sample says "Sample data" at the top.
//
// The rule is here once, for all of them: never on the live site, whatever the
// address says. A staff member who opens the live admin must only ever see
// real numbers.
//
// No 'server-only' on purpose: tests/tracking-policy.spec.ts checks the rule
// with plain values.

/** What the address said about `demo`, as a page or a route reads it. */
export type SampleAsked = string | readonly string[] | boolean | null | undefined;

/**
 * True when made-up sample rows should be shown.
 *
 * `asked` is the `demo` part of the address as it arrived, or a plain yes or no
 * where the address was already read. Only "1", given once, asks for the
 * sample: "true", "yes" and a doubled `demo=1&demo=1` do not.
 *
 * `env` is the server's settings. Vercel names the live site "production"
 * there, and on the live site the answer is always no.
 */
export function sampleMode(asked: SampleAsked, env: Record<string, string | undefined> = process.env): boolean {
  if (env.VERCEL_ENV?.trim() === 'production') return false;
  // A route reads a list even for one value. A page gets a list only when the address repeats the word.
  const said = typeof asked === 'object' && asked !== null ? (asked.length === 1 ? asked[0] : undefined) : asked;
  return said === true || said === '1';
}
