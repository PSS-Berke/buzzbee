// One-time schema setup for the leads/reservations DB.
// Idempotent — uses CREATE TABLE IF NOT EXISTS so it's safe to re-run.
//
// Run with:  node --env-file=.env.local scripts/init-db.mjs

import { neon } from '@neondatabase/serverless';
import { BASE_TABLES } from '../lib/base-tables.mjs';
import { MARKETING_TABLES } from '../lib/marketing-tables.mjs';
import { SHOP_TABLES } from '../lib/shop-tables.mjs';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Did you pass --env-file=.env.local?');
  process.exit(1);
}

const sql = neon(process.env.DATABASE_URL);

// The tables themselves live in lib/base-tables.mjs, lib/shop-tables.mjs and
// lib/marketing-tables.mjs, so the tests build their own database from exactly
// the same statements. The live site also creates the shop and marketing tables
// by itself the first time it needs them; running this first just saves it the work.
const statements = [...BASE_TABLES, ...SHOP_TABLES, ...MARKETING_TABLES];

for (const stmt of statements) {
  const label = stmt.split('\n')[0].trim().slice(0, 80);
  process.stdout.write(`→ ${label}… `);
  await sql.query(stmt);
  console.log('ok');
}

const tables = await sql.query(
  `select table_name from information_schema.tables where table_schema='public' order by table_name`
);
console.log('\nPublic tables:', tables.map((r) => r.table_name).join(', '));
