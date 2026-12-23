'use client';

import { useActionState, useState, type FormEvent } from 'react';
import { Upload } from 'lucide-react';
import {
  SPEND_MAX_CHARS,
  SPEND_MAX_ROWS,
  type SpendGroup,
  type SpendImportState,
  type SpendNoteReason,
  type SpendShape,
  type SpendSkipReason,
} from '@/lib/link-shapes';

// The import form of the "Ad spend" page: paste a spend file or choose one,
// press Import, and see what happened to every line of it: how many rows were
// read and saved, which were skipped and why, which were read differently from
// how they were written or replaced another amount, and the days covered.

const SHAPES: Record<SpendShape, string> = {
  simple: 'Simple list',
  google: 'Google Ads export',
  meta: 'Meta export',
};

const REASONS: Record<SpendSkipReason, string> = {
  total: 'Total line',
  no_date: 'No date',
  no_platform: 'No platform: name it in a platform column',
  no_campaign: 'No campaign',
  no_cost: 'No cost',
  several_days: 'Covers several days: export it by day',
  currency: 'Not in US dollars',
  repeat: 'Same line twice',
  too_many_columns: 'Too many columns: put quotes around a value with a comma',
  has_ids: 'Already imported with campaign ids: export with the Campaign ID column',
};

const NOTES: Record<SpendNoteReason, string> = {
  rounded_id: 'Campaign id damaged by a spreadsheet: matched by campaign name instead',
  new_amount: 'Replaced a different amount already saved',
};

const MAX_KB = Math.floor(SPEND_MAX_CHARS / 1000);

/** The headline of an import: what happened, and in which colour. */
function headline(state: NonNullable<SpendImportState>): { text: string; tone: 'ok' | 'note' | 'bad' } {
  const rows = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'row' : 'rows'}`;
  switch (state.status) {
    case 'saved':
      return { text: `Imported ${rows(state.written ?? state.read)}`, tone: 'ok' };
    case 'not_live':
      return { text: 'Not saved: this is not the live site', tone: 'note' };
    case 'failed':
      return { text: 'Could not save. Import the file again in a minute.', tone: 'bad' };
    case 'nothing':
      return { text: 'Nothing to import: paste a file or choose one', tone: 'bad' };
    case 'too_big':
      return { text: `Too large: ${MAX_KB} KB at most. Import fewer months at a time.`, tone: 'bad' };
    case 'no_heading':
      return { text: 'No heading line found. It needs a date, a campaign and a cost column.', tone: 'bad' };
    case 'no_rows':
      return { text: 'No rows to import', tone: 'bad' };
    case 'too_many':
      return {
        text: `Too many rows: ${SPEND_MAX_ROWS.toLocaleString('en-US')} at most. Import fewer months at a time.`,
        tone: 'bad',
      };
  }
}

const TONES = {
  ok: 'text-green-700 bg-green-50 border-green-200',
  note: 'text-amber-800 bg-amber-50 border-amber-200',
  bad: 'text-red-700 bg-red-50 border-red-200',
};

function fmtDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function ImportReport({ state }: { state: NonNullable<SpendImportState> }) {
  const { text, tone } = headline(state);
  const skippedCount = state.skipped.reduce((sum, g) => sum + g.count, 0);
  const showNumbers = state.shape !== null;
  return (
    <div className="mt-5" data-testid="import-report">
      <p role={tone === 'bad' ? 'alert' : 'status'} className={`text-sm border rounded-xl p-3 ${TONES[tone]}`}>
        {text}
      </p>
      {showNumbers && (
        <dl className="mt-3 grid grid-cols-2 md:grid-cols-4 gap-4 bg-gray-50 border border-gray-200 rounded-lg p-4 text-sm">
          <div>
            <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">Rows read</dt>
            <dd className="text-navy mt-1 font-medium">{state.read.toLocaleString('en-US')}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">Rows skipped</dt>
            <dd className="text-navy mt-1 font-medium">{skippedCount.toLocaleString('en-US')}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">Days covered</dt>
            <dd className="text-navy mt-1 font-medium">
              {state.period
                ? state.period.from === state.period.to
                  ? fmtDay(state.period.from)
                  : `${fmtDay(state.period.from)} to ${fmtDay(state.period.to)}`
                : 'None'}
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">File</dt>
            <dd className="text-navy mt-1 font-medium">{state.shape ? SHAPES[state.shape] : 'Not recognised'}</dd>
          </div>
        </dl>
      )}
      <ReasonTable caption="Skipped rows, by reason" heading="Skipped because" groups={state.skipped} labels={REASONS} />
      <ReasonTable caption="Rows read with a change, by reason" heading="Read with a change" groups={state.noted} labels={NOTES} />
    </div>
  );
}

/** Rows of the import gathered by what happened to them, with the lines to find them by. */
function ReasonTable<Reason extends string>({
  caption,
  heading,
  groups,
  labels,
}: {
  caption: string;
  heading: string;
  groups: SpendGroup<Reason>[];
  labels: Record<Reason, string>;
}) {
  if (!groups.length) return null;
  return (
    // "relative" keeps the hidden caption inside this box. Without it the caption can widen the whole page.
    <div className="relative mt-3 bg-white border border-gray-200 rounded-lg overflow-hidden">
      <table className="w-full text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="bg-gray-50 border-b border-gray-200 text-left">
          <tr>
            <th scope="col" className="px-4 py-2 font-semibold text-navy">{heading}</th>
            <th scope="col" className="px-4 py-2 font-semibold text-navy text-right">Rows</th>
            <th scope="col" className="px-4 py-2 font-semibold text-navy">Lines</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => (
            <tr key={group.reason} className="border-b border-gray-100 last:border-0">
              <td className="px-4 py-2 text-navy">{labels[group.reason]}</td>
              <td className="px-4 py-2 text-gray-600 text-right">{group.count.toLocaleString('en-US')}</td>
              <td className="px-4 py-2 text-gray-600">
                {group.lines.join(', ')}
                {group.count > group.lines.length ? ' and more' : ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function SpendImport({
  action,
}: {
  action: (before: SpendImportState, form: FormData) => Promise<SpendImportState>;
}) {
  const [state, run, running] = useActionState(action, null);
  const [tooBig, setTooBig] = useState(false);
  // Kept here so the pasted text is still in the box after an import that needs a second try.
  const [pasted, setPasted] = useState('');

  // Checked here as well as on the server: a file over the limit would be cut
  // off on its way there, and the page would show an error instead of a reason.
  function check(e: FormEvent<HTMLFormElement>) {
    const file = new FormData(e.currentTarget).get('file');
    // Both travel together, so together they must fit. Counted as it travels, in bytes.
    const big = (file instanceof File ? file.size : 0) + new Blob([pasted]).size > SPEND_MAX_CHARS;
    setTooBig(big);
    if (big) e.preventDefault();
  }

  return (
    <form action={run} onSubmit={check} className="bg-white rounded-xl border border-gray-200 p-5 mb-10">
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-5">
        <label className="block">
          <span className="block text-sm font-medium text-navy mb-1.5">Paste a Google Ads or Meta export, by day</span>
          <textarea
            name="csv"
            rows={7}
            spellCheck={false}
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            placeholder={'date,platform,campaign,cost\n2026-12-01,google,winter-sale-2026,45.12'}
            className="w-full px-4 py-2.5 border-2 border-gray-200 rounded-lg focus:border-gold font-mono text-xs"
          />
        </label>
        <div>
          <label className="block">
            <span className="block text-sm font-medium text-navy mb-1.5">
              Or choose a CSV file <span className="text-gray-600 font-normal">(up to {MAX_KB} KB)</span>
            </span>
            <input
              name="file"
              type="file"
              accept=".csv,.tsv,.txt,text/csv,text/plain"
              className="block w-full text-sm text-gray-600 file:mr-3 file:px-4 file:py-2 file:rounded-full file:border file:border-gray-200 file:bg-white file:text-navy file:text-sm file:font-medium hover:file:bg-gray-50"
            />
          </label>
        </div>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={running}
          className="inline-flex items-center gap-2 px-6 py-2.5 bg-gold hover:bg-gold-light text-navy font-semibold rounded-lg transition-colors whitespace-nowrap disabled:opacity-60"
        >
          <Upload size={18} aria-hidden="true" />
          {running ? 'Importing…' : 'Import'}
        </button>
        {tooBig && (
          <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
            Too large: {MAX_KB} KB at most. Import fewer months at a time.
          </p>
        )}
      </div>

      {state && !tooBig && <ImportReport state={state} />}
    </form>
  );
}
