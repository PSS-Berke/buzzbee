// The two files that carry showroom sales to Google Ads by hand. A sale made at
// the counter never passes through the website, so Google only learns that an
// ad led to it when the owner uploads it.
//
//   Google Ads file     Goals > Conversions > Uploads. One row per sale that
//                       began with a Google ad click (it needs the click id).
//   Data Manager file   Google Ads Data Manager. One row per sale, matched by
//                       click id or by the buyer's hashed email and phone.
//
// Pure functions: sales in, file text out, so tests can check every character.
// lib/outcome-queries.ts `soldForExport` reads the sales.
//
// A file like this is read by a machine, so a value cannot be made safe with a
// leading apostrophe, the way the other downloads do it (lib/csv.ts). Instead
// every value is one this code made itself (a time, an amount, a hash) or one
// that was checked first (a click id), and a sale whose click id does not look
// like one is left out and counted.

import { rawCell, toCsv } from './csv';
import { googleContact } from './order-events';
import type { SoldRow } from './outcome-queries';
import {
  SALE_MAX_CENTS,
  SALE_MIN_CENTS,
  chicagoOffsetStamp,
  chicagoStamp,
  isRealDate,
  saleOrderId,
  saleTime,
  storedPath,
} from './outcome-shapes';
import { HASH_RE, REPORT_TZ } from './tracking-config';

/** The name of the conversion in Google Ads, unless GOOGLE_ADS_SALE_CONVERSION_NAME gives another. Must match Google Ads letter for letter. */
export const DEFAULT_CONVERSION_NAME = 'Showroom sale';

export const GOOGLE_ADS_HEADERS = [
  'Google Click ID',
  'Conversion Name',
  'Conversion Time',
  'Conversion Value',
  'Conversion Currency',
  'Order ID',
];

export const DATA_MANAGER_HEADERS = [
  'Conversion Name',
  'Conversion Time',
  'Conversion Value',
  'Conversion Currency',
  'Order ID',
  'GCLID',
  'GBRAID',
  'WBRAID',
  'Email',
  'Phone',
];

/** Google's three ids for an ad click: the usual one, and the two iPhone ones. */
const GOOGLE_CLICK_KEYS = ['gclid', 'gbraid', 'wbraid'] as const;
type GoogleClickKey = (typeof GOOGLE_CLICK_KEYS)[number];

/**
 * What a click id is made of: letters, digits, dots, underscores and dashes,
 * and never a dash or a dot in front. Anything else is not one, and goes in no
 * file.
 *
 * The first character matters because the id comes from a visitor's address
 * bar and is written into the file as it is. Opened in a spreadsheet before
 * the upload, a cell that starts with "-" or "." is read as a sum ("-A1"
 * becomes "minus cell A1"), and the id is garbled. Google's own ids start
 * with a letter or a digit.
 */
const CLICK_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** Google does not take a sale more than 90 days after the click that led to it. */
export const MAX_CLICK_AGE_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FileOptions {
  /** GOOGLE_ADS_SALE_CONVERSION_NAME, if set. */
  conversionName?: string | null;
  /** The time the file is made. Passed in so tests can fix the clock. */
  now: Date;
}

export interface OfflineFile {
  /** The file's text. */
  csv: string;
  /** How many sales are in it. */
  rows: number;
  /** Sales that are not in it, by reason. */
  leftOut: {
    /** Paid on the website, opted out, a staff booking, or no amount or date. */
    notEligible: number;
    /** No Google click id, or (Data Manager) nothing at all to match on. Most sales did not start with a Google ad. */
    noClickId: number;
    /** A click id that does not look like one. */
    badClickId: number;
    /** The click was 90 days or more before the sale, or before today. */
    clickTooOld: number;
  };
}

/** Which of the two files: it decides how a time is written, and what "nothing to match on" means. */
export type FileFormat = 'google-ads' | 'data-manager';

/**
 * The conversion name to write. It comes from a setting, not from a visitor,
 * but it still must not be something a spreadsheet would run as a formula, or
 * break the file's lines. Anything like that falls back to the default name.
 */
export function conversionName(setting: string | null | undefined): string {
  const name = (setting ?? '').trim();
  // No control characters (a line break would split the row), nothing a spreadsheet runs.
  const control = Array.from(name).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
  const plain = !control && !/^[=+\-@]/.test(name);
  return name && name.length <= 100 && plain ? name : DEFAULT_CONVERSION_NAME;
}

/** Whether a sale may go in a file at all. The query already leaves the others out; this is the second lock. */
export function exportable(row: SoldRow): boolean {
  return (
    row.paid_via === 'showroom' &&
    row.opted_out === false &&
    row.internal === false &&
    Number.isInteger(row.sale_cents) &&
    row.sale_cents >= SALE_MIN_CENTS &&
    row.sale_cents <= SALE_MAX_CENTS &&
    isRealDate(row.sold_on) &&
    Number.isInteger(row.reservation_id) &&
    row.reservation_id > 0
  );
}

/**
 * When the click behind a click id happened: the time of the latest arrival
 * that carried it. Unknown (an arrival with no time, or none with this id)
 * counts as "at the time of booking", the latest it can have been. Google
 * itself turns away a click that proves older.
 */
function clickTime(row: SoldRow, key: GoogleClickKey, id: string): number {
  let latest = NaN;
  // Cleaned first: a saved arrival that is not what it should be counts as no arrival.
  for (const t of storedPath(row.touches)) {
    if (t[key] !== id || !t.at) continue;
    const at = Date.parse(t.at);
    if (!Number.isNaN(at) && (Number.isNaN(latest) || at > latest)) latest = at;
  }
  return Number.isNaN(latest) ? row.booked_at.getTime() : latest;
}

type ClickCheck = { state: 'none' } | { state: 'bad' } | { state: 'old' } | { state: 'ok'; id: string };

/** One of a sale's Google click ids: missing, not a click id, too old to count, or good. */
function checkClick(row: SoldRow, key: GoogleClickKey, soldMs: number, nowMs: number): ClickCheck {
  const id = row.click_ids?.[key];
  if (id === undefined || id === null || id === '') return { state: 'none' };
  if (typeof id !== 'string' || id.length > 500 || !CLICK_ID_RE.test(id)) return { state: 'bad' };
  const clickedMs = clickTime(row, key, id);
  const limit = MAX_CLICK_AGE_DAYS * DAY_MS;
  // Google counts the 90 days up to the upload, so a click that was fresh on
  // the day of the sale can still be too old by the time the file is made.
  if (soldMs - clickedMs >= limit || nowMs - clickedMs >= limit) return { state: 'old' };
  return { state: 'ok', id };
}

/**
 * What every row of both files starts from: when, how much, and the sale's own
 * id. `stamp` writes the time the way that file's reader takes it.
 */
function saleCells(row: SoldRow, opts: FileOptions, stamp: (at: Date) => string): { soldMs: number; cells: Record<string, unknown> } {
  const sold = saleTime({ soldOn: row.sold_on, slot: row.time_slot, bookedAt: row.booked_at, now: opts.now });
  return {
    soldMs: sold.getTime(),
    cells: {
      'Conversion Name': rawCell(conversionName(opts.conversionName)),
      'Conversion Time': rawCell(stamp(sold)),
      'Conversion Value': rawCell((row.sale_cents / 100).toFixed(2)),
      'Conversion Currency': rawCell('USD'),
      'Order ID': rawCell(saleOrderId(row.reservation_id)),
    },
  };
}

function emptyCounts(): OfflineFile['leftOut'] {
  return { notEligible: 0, noClickId: 0, badClickId: 0, clickTooOld: 0 };
}

/**
 * The file for Google Ads' own upload page (Goals > Conversions > Uploads).
 * Its first line tells Google the times are the showroom's, so each time is
 * written as the showroom's clock showed it, with no zone of its own. Only
 * sales that began with a Google ad click whose id we hold can go in it.
 */
export function googleAdsFile(sales: SoldRow[], opts: FileOptions): OfflineFile {
  const leftOut = emptyCounts();
  const rows: Array<Record<string, unknown>> = [];
  for (const sale of sales) {
    if (!exportable(sale)) {
      leftOut.notEligible += 1;
      continue;
    }
    const { soldMs, cells } = saleCells(sale, opts, chicagoStamp);
    const click = checkClick(sale, 'gclid', soldMs, opts.now.getTime());
    if (click.state === 'none') leftOut.noClickId += 1;
    else if (click.state === 'bad') leftOut.badClickId += 1;
    else if (click.state === 'old') leftOut.clickTooOld += 1;
    else rows.push({ ...cells, 'Google Click ID': rawCell(click.id) });
  }
  return { csv: `Parameters:TimeZone=${REPORT_TZ}\r\n${toCsv(GOOGLE_ADS_HEADERS, rows)}`, rows: rows.length, leftOut };
}

/** A hash from lib/order-events.ts, checked once more before it goes in a file. */
function hashCell(value: unknown): unknown {
  return typeof value === 'string' && HASH_RE.test(value) ? rawCell(value) : '';
}

/**
 * The file for Google Ads Data Manager. Every showroom sale can go in it: a
 * sale with no click id is matched by the buyer's email and phone, which are
 * written as SHA-256 hashes of Google's tidied form, never as typed.
 *
 * This file has no line that names a time zone, so every time carries its own:
 * the showroom's clock with how far it is from UTC, "2026-12-20T14:30:00-06:00"
 * (one of the forms Data Manager lists). Data Manager skips a row with no zone
 * unless a zone is chosen at upload, and reads every sale hours off if the
 * wrong one is chosen. Written this way there is nothing to choose.
 */
export function dataManagerFile(sales: SoldRow[], opts: FileOptions): OfflineFile {
  const leftOut = emptyCounts();
  const rows: Array<Record<string, unknown>> = [];
  for (const sale of sales) {
    if (!exportable(sale)) {
      leftOut.notEligible += 1;
      continue;
    }
    const { soldMs, cells } = saleCells(sale, opts, chicagoOffsetStamp);
    const clicks = GOOGLE_CLICK_KEYS.map((key) => checkClick(sale, key, soldMs, opts.now.getTime()));
    // One id that is not a click id means the visitor's address was tampered
    // with. The whole sale stays out rather than guessing which part to trust.
    if (clicks.some((c) => c.state === 'bad')) {
      leftOut.badClickId += 1;
      continue;
    }
    const [gclid, gbraid, wbraid] = clicks.map((c) => (c.state === 'ok' ? rawCell(c.id) : ''));
    const contact = googleContact({ email: sale.email, phone: sale.phone });
    const email = hashCell(contact?.sha256_email_address);
    const phone = hashCell(contact?.sha256_phone_number);
    if (!gclid && !gbraid && !wbraid && !email && !phone) {
      // Nothing Google could match on. An old click with no contact details is counted as what it is.
      if (clicks.some((c) => c.state === 'old')) leftOut.clickTooOld += 1;
      else leftOut.noClickId += 1;
      continue;
    }
    rows.push({ ...cells, GCLID: gclid, GBRAID: gbraid, WBRAID: wbraid, Email: email, Phone: phone });
  }
  return { csv: toCsv(DATA_MANAGER_HEADERS, rows), rows: rows.length, leftOut };
}

/** How many sales a file left out because something was wrong with them, not merely because no Google ad was involved. */
export function leftOutCount(file: OfflineFile): number {
  return file.leftOut.badClickId + file.leftOut.clickTooOld;
}

/**
 * Why sales are missing from a file, in a few words each, with how many: only
 * the reasons that apply. For the download button's title, so "1 left out" can
 * be looked up without opening the file.
 *
 * The first two are the ones `leftOutCount` counts: something was wrong with
 * the sale's ad click. The others are sales the file was never going to hold.
 * The third is worded by file. The Google Ads file needs a Google click id.
 * The Data Manager file also takes a sale by the buyer's email or phone, so
 * there a sale is only left out when it has none of the three.
 */
export function leftOutReasons(file: OfflineFile, format: FileFormat): string[] {
  const { badClickId, clickTooOld, noClickId, notEligible } = file.leftOut;
  const reasons: Array<[count: number, words: string]> = [
    [badClickId, 'broken click id'],
    [clickTooOld, `ad click over ${MAX_CLICK_AGE_DAYS} days old`],
    [noClickId, format === 'google-ads' ? 'no Google click id' : 'no click id, email or phone'],
    [notEligible, 'not a showroom sale to report'],
  ];
  return reasons.filter(([count]) => count > 0).map(([count, words]) => `${words} (${count})`);
}
