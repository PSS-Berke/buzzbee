'use server';

import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/admin-auth';
import {
  SPEND_MAX_CHARS,
  SPEND_MAX_ROWS,
  decodeCsvBytes,
  parseSpendCsv,
  savedSpendReport,
  spendReport,
  type SpendImportState,
} from '@/lib/link-shapes';
import { saveSpend } from '@/lib/spend';

// The "Import" button on the "Ad spend" admin page. It first checks that the
// request carries the admin password and came from our own admin page
// (lib/admin-auth.ts), then reads the pasted text or the uploaded file as a
// spend file (lib/link-shapes.ts `parseSpendCsv`) and saves its rows.
//
// The answer goes back to the form, which shows how many rows were read and
// saved, which were skipped and why, and the days covered. Off the live site
// the file is still read and reported on, and nothing is saved.
//
// Some rows are only found out when saving: a row that names its campaign by
// name, on a day that already holds the same campaign under its id, is left
// out so the day is not counted twice. Those rows join the skipped ones in the
// report, and the ones that replaced a different amount are noted in it
// (lib/link-shapes.ts `savedSpendReport`).

const PATH = '/admin/marketing/spend';

const nothing = (status: NonNullable<SpendImportState>['status']): SpendImportState => ({
  status,
  shape: null,
  read: 0,
  written: null,
  period: null,
  skipped: [],
  noted: [],
});

export async function importSpendAction(_before: SpendImportState, form: FormData): Promise<SpendImportState> {
  await requireAdmin();

  // A chosen file wins over pasted text. Anything that is neither is ignored.
  let text = '';
  const file = form.get('file');
  if (file instanceof File && file.size > 0) {
    if (file.size > SPEND_MAX_CHARS) return nothing('too_big');
    try {
      text = decodeCsvBytes(new Uint8Array(await file.arrayBuffer()));
    } catch {
      return nothing('no_heading');
    }
  } else {
    const pasted = form.get('csv');
    if (typeof pasted === 'string') text = pasted;
  }
  if (text.length > SPEND_MAX_CHARS) return nothing('too_big');
  if (!text.trim()) return nothing('nothing');

  const parsed = parseSpendCsv(text);
  const report = spendReport(parsed);
  if (!parsed.shape) return { ...report, status: 'no_heading' };
  if (!parsed.rows.length) return { ...report, status: 'no_rows' };
  if (parsed.rows.length > SPEND_MAX_ROWS) return { ...report, status: 'too_many' };

  const saved = await saveSpend(parsed.rows);
  if (saved.status !== 'saved') return { ...report, status: saved.status };
  revalidatePath(PATH);
  return savedSpendReport(parsed, saved);
}
