import { PGlite } from '@electric-sql/pglite';
import { neon, neonConfig } from '@neondatabase/serverless';
import { BASE_TABLES } from '../lib/base-tables.mjs';
import { MARKETING_TABLES } from '../lib/marketing-tables.mjs';
import { SHOP_TABLES } from '../lib/shop-tables.mjs';
import type { Q } from '../lib/sql-types';

/**
 * A real Postgres for tests, running inside the test itself. Nothing to install,
 * no password, no network.
 *
 *   const db = await makeTestDb();
 *   await db.q`insert into short_links (slug, path) values (${'spring'}, ${'/sale-booking'})`;
 *   const rows = await db.q<{ slug: string }>`select slug from short_links`;
 *   await db.close();
 *
 * Each call makes a new, empty database holding every table of the site
 * (lib/base-tables.mjs, lib/shop-tables.mjs, lib/marketing-tables.mjs), built
 * from the same statements the live database is built from. It takes about two
 * seconds, so make one per spec file in `test.beforeAll`, not one per test.
 *
 * Why queries behave here as they do on the live site: `q` is the site's own
 * database driver. The driver normally posts each query to Neon over the
 * internet. Here its post is answered on the spot by the Postgres inside the
 * test. So the driver still packs every value and unpacks every answer itself:
 *
 * - a bigint, a bigserial id and a count(*) come back as strings, an int as a
 *   number, a timestamptz and a date as a Date, jsonb already parsed;
 * - a JavaScript array is sent as a Postgres array, so for a jsonb column write
 *   `${JSON.stringify(value)}::jsonb`, as lib/db.ts does;
 * - a failed query throws an error with the Postgres `code` on it ("23505" for
 *   a duplicate key, "42P01" for a missing table).
 *
 * One thing differs: this Postgres may be newer than the live one. Keep to SQL
 * that has been in Postgres for years, and a query that passes here will run there.
 */

export interface TestDb {
  /** Run one query, exactly as the site's code does: q`select ... where id = ${id}`. */
  q: Q;
  /** Run plain SQL with no values, several statements at once if wanted. For setting a scene, e.g. moving a timestamp back. */
  exec(sql: string): Promise<void>;
  /** Throw the database away. Call it in `test.afterAll`. */
  close(): Promise<void>;
}

/** The made-up address of each open test database. The driver sends it with every query, which is how the query finds its database. */
const open = new Map<string, { db: PGlite; asText: Record<number, (value: string) => string> }>();
let made = 0;

/** The parts of a Postgres error the live service passes on to the driver. */
const ERROR_FIELDS = [
  'severity',
  'code',
  'detail',
  'hint',
  'position',
  'internalPosition',
  'internalQuery',
  'where',
  'schema',
  'table',
  'column',
  'dataType',
  'constraint',
  'file',
  'line',
  'routine',
] as const;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/**
 * Stands in for the Neon service: takes the driver's post, runs the query in
 * the test database it names, and answers in the form the service uses (every
 * value as text, each row a list). A query for any other database is refused,
 * so nothing in a test can reach a real one.
 */
async function answerDriver(
  _url: unknown,
  init: { body?: unknown; headers?: Record<string, string> }
): Promise<Response> {
  const target = open.get(init.headers?.['Neon-Connection-String'] ?? '');
  if (!target) throw new Error('tests/pg.ts: not a test database, so the query was not sent anywhere.');

  const sent = JSON.parse(String(init.body)) as { query?: string; params?: Array<string | null> };
  if (typeof sent.query !== 'string') {
    return json(400, { message: 'tests/pg.ts runs one query at a time. A batch of queries is not supported.' });
  }
  try {
    const result = await target.db.query<string[]>(sent.query, sent.params ?? [], {
      rowMode: 'array',
      // Values pass through untouched in both directions. The driver has
      // already turned each one into text, and it reads the answers itself.
      parsers: target.asText,
      serializers: target.asText,
    });
    return json(200, {
      fields: result.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      rows: result.rows,
      rowCount: result.rows.length || (result.affectedRows ?? 0),
    });
  } catch (err) {
    const e = (err ?? {}) as Record<string, unknown>;
    const body: Record<string, unknown> = { message: err instanceof Error ? err.message : String(err) };
    for (const field of ERROR_FIELDS) if (e[field] !== undefined) body[field] = e[field];
    return json(400, body);
  }
}

/** A new, empty database with every table of the site created. */
export async function makeTestDb(): Promise<TestDb> {
  // Only this process is affected: the site under test runs in another one.
  neonConfig.fetchFunction = answerDriver;

  const db = await PGlite.create();
  for (const statement of [...BASE_TABLES, ...SHOP_TABLES, ...MARKETING_TABLES]) await db.exec(statement);

  // Every type this Postgres would otherwise convert by itself, set to "leave as text".
  const asText: Record<number, (value: string) => string> = {};
  for (const id of [...Object.keys(db.parsers), ...Object.keys(db.serializers)]) {
    if (/^\d+$/.test(id)) asText[Number(id)] = (value) => value;
  }

  made += 1;
  // ".invalid" can never be a real host, so a slip could not reach anything.
  const address = `postgresql://test@db-${made}.invalid/busby`;
  open.set(address, { db, asText });
  const sql = neon(address);

  return {
    q: async <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) =>
      (await sql(strings, ...values)) as T[],
    exec: async (text: string) => {
      await db.exec(text);
    },
    close: async () => {
      open.delete(address);
      await db.close();
    },
  };
}
