// Stands in for the live database when tests/tracking-admin-actions.spec.ts
// starts the built site a second time, with proxy.ts taken out of the way, to
// see that each admin page still shows nothing without the password.
//
// Loaded before the site starts (node --import), it answers every statement the
// site sends to its database and sends nothing anywhere. One table holds a row,
// the list of who gets the booking alerts, so there is somebody's address to
// leak. Every other table is empty.
//
// Each statement is also written to the file named in ADMIN_PAGES_DB_LOG, one
// line each and before it is answered. So once a page has answered, the file
// says whether that page read anything.

import { appendFileSync } from 'node:fs';

const TEXT = 25;
const NUMBER = 23;
const TIME = 1184;
const RECIPIENTS = {
  fields: [
    { name: 'id', dataTypeID: NUMBER },
    { name: 'email', dataTypeID: TEXT },
    { name: 'label', dataTypeID: TEXT },
    { name: 'created_at', dataTypeID: TIME },
  ],
  rows: [['1', 'front.desk@example.com', 'Front desk', '2026-12-01 15:00:00+00']],
  rowCount: 1,
};
const NOTHING = { fields: [], rows: [], rowCount: 0 };

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const sent = new Headers(init?.headers);
  // The database driver's own post. The site asks for nothing else while its admin pages are opened.
  if (!sent.has('Neon-Connection-String')) return realFetch(input, init);
  const { query } = JSON.parse(String(init.body));
  appendFileSync(process.env.ADMIN_PAGES_DB_LOG, `${String(query).replace(/\s+/g, ' ').trim()}\n`);
  const answer = /\bfrom notification_recipients\b/.test(query) ? RECIPIENTS : NOTHING;
  return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
