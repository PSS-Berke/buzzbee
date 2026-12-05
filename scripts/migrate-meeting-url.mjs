// Adds the Teams meeting link (and its Outlook event id) to reservations, for
// video bookings that get an automatic meeting. Idempotent — safe to re-run.
//
// Run this BEFORE deploying the code that reads these columns: the reminder
// crons select meeting_url and would fail on a database without it.
//
// Run with:  node --env-file=.env.local scripts/migrate-meeting-url.mjs

import { neon } from '@neondatabase/serverless';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Did you pass --env-file=.env.local?');
  process.exit(1);
}

const sql = neon(process.env.DATABASE_URL);

const statements = [
  `alter table reservations add column if not exists meeting_url text`,
  `alter table reservations add column if not exists meeting_event_id text`,
];

for (const stmt of statements) {
  process.stdout.write(`→ ${stmt}… `);
  await sql.query(stmt);
  console.log('ok');
}
