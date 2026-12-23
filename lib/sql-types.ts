/**
 * The one shape every database query in the tracking code is written against:
 *
 *   const rows = await q<{ slug: string }>`select slug from short_links where slug = ${slug}`;
 *
 * It is a tagged template, so each `${value}` travels to the database apart from
 * the SQL text and can never be read as SQL.
 *
 * Why it exists: a module that holds SQL takes `q` as its first argument instead
 * of reaching for the database itself. On the site `q` is the live connection
 * (`mq` in lib/marketing-db.ts). In a test it is a real Postgres running inside
 * the test (tests/pg.ts), so every query is run for real before it ships, with no
 * password and no network.
 *
 * Values come back the way the live driver returns them: a bigint and a count(*)
 * are strings, a timestamptz is a Date, jsonb is already parsed.
 */
export type Q = <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T[]>;
