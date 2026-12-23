import { Activity, Check, ExternalLink, Minus, TriangleAlert, type LucideIcon } from 'lucide-react';
import { requireAdminPage } from '@/lib/admin-auth';
import { identifierCoverage, lastOkByPlatform, recentProblems, sendStats, skipReasons } from '@/lib/health';
import type { IdentifierCoverage, SendProblem, SkipReason } from '@/lib/health-queries';
import {
  HEALTH_SAMPLE,
  PLATFORMS,
  SEND_ENDS,
  UNTAGGED_LABEL,
  coverageRows,
  ownerChecklist,
  platformName,
  reasonName,
  sendName,
  sendTable,
  switchStates,
  type HealthData,
  type SendCounts,
  type SwitchLevel,
} from '@/lib/health-shapes';
import { sampleMode } from '@/lib/sample-mode';
import { REPORT_TZ, RETENTION } from '@/lib/tracking-config';
import CopyButton from '../links/CopyButton';

// Staff only, and it reads the database on every visit: never built ahead of time.
export const dynamic = 'force-dynamic';

export const metadata = { title: 'Tracking health · Admin · Busby' };

// Is the tracking working? Four answers on one page: which parts are switched
// on, how the sends to Google and Meta went and why the ones that went wrong
// did, how many bookings carry something a platform can match, and the account
// settings only the owner can check.
//
// Each part reads the database by itself (lib/health.ts). One that fails says so
// and the rest still show, so the page opens even with no database at all.

/** The window for "Bookings we could match". */
const COVERAGE_DAYS = 30;

/** The longer of the table's two windows. The two lists under the table explain its counts, so they look back as far. */
const LOG_DAYS = 30;

async function load(): Promise<HealthData> {
  const [week, month, lastOk, problems, skips, coverage] = await Promise.all([
    sendStats(7),
    sendStats(LOG_DAYS),
    lastOkByPlatform(),
    recentProblems(LOG_DAYS),
    skipReasons(LOG_DAYS),
    identifierCoverage(COVERAGE_DAYS),
  ]);
  return {
    // Only a state leaves `switchStates`. No setting's value reaches the page.
    switches: switchStates(process.env),
    week,
    month,
    lastOk,
    problems,
    skips,
    coverage,
    // One value is read for the checklist, and it is not a secret: the name the
    // showroom sale files give the conversion, which the owner has to match in Google Ads.
    checklist: ownerChecklist(process.env),
  };
}

function fmtWhen(at: Date): string {
  return new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: REPORT_TZ });
}

const COULD_NOT_LOAD = 'This could not be loaded. Try again in a minute.';

const CARD = 'bg-white rounded-xl border border-gray-200';

// "Check" is a setting that holds a value the site will not use: set, and not working.
const LEVELS: Record<SwitchLevel, { word: string; tone: string; Icon: LucideIcon }> = {
  on: { word: 'On', tone: 'border-green-200 bg-green-50 text-green-800', Icon: Check },
  check: { word: 'Check', tone: 'border-amber-300 bg-amber-50 text-amber-900', Icon: TriangleAlert },
  off: { word: 'Off', tone: 'border-gray-200 bg-gray-100 text-gray-600', Icon: Minus },
};

function Level({ state }: { state: SwitchLevel }) {
  const { word, tone, Icon } = LEVELS[state];
  // A word and an icon as well as a colour, so the state never rests on colour alone.
  return (
    <span
      className={`inline-flex w-20 flex-shrink-0 items-center justify-center gap-1 rounded-full border px-2 py-1 text-xs font-semibold ${tone}`}
    >
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {word}
    </span>
  );
}

/** The four counts of one period, as four cells. A failure or a missing answer stands out; a zero steps back. */
function CountCells({ counts }: { counts: SendCounts }) {
  return (
    <>
      {SEND_ENDS.map(({ state }, i) => {
        const n = counts[state];
        const bad = (state === 'failed' || state === 'unknown') && n > 0;
        return (
          <td
            key={state}
            className={`px-3 py-2.5 text-right tabular-nums ${i === 0 ? 'border-l border-gray-200' : ''} ${
              bad ? 'font-semibold text-red-700' : n > 0 ? 'text-navy' : 'text-gray-600'
            }`}
          >
            {n}
          </td>
        );
      })}
    </>
  );
}

function Tile({ label, value }: { label: string; value: number }) {
  return (
    <div className={`${CARD} px-4 py-3`}>
      <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold text-navy">{value.toLocaleString('en-US')}</dd>
    </div>
  );
}

/**
 * A name, a bar and a figure per row. On a narrow screen the bar drops under the
 * name, so the figure is never pushed off the side.
 */
function CoverageList({ coverage }: { coverage: IdentifierCoverage }) {
  if (coverage.matchable === 0) {
    // The tiles above say why: every booking was opted out, staff, or saved without its origin.
    return <p className={`${CARD} px-4 py-8 text-center text-sm text-gray-600`}>None of these bookings can be matched.</p>;
  }
  return (
    <ul aria-label="What bookings carry" className={`${CARD} divide-y divide-gray-100`}>
      {coverageRows(coverage).map((row) => (
        <li
          key={row.name}
          className="grid grid-cols-[1fr_auto_auto] items-center gap-x-4 gap-y-2 px-4 py-3 text-sm md:grid-cols-[16rem_1fr_3rem_6rem]"
        >
          <span className="font-medium text-navy">{row.name}</span>
          {/* The track is a lighter step of the bar's own colour, so the whole reads as one measure. */}
          <div
            className="col-span-3 row-start-2 h-2 rounded-full bg-navy/15 md:col-span-1 md:col-start-2 md:row-start-1"
            aria-hidden="true"
          >
            <div className="h-2 rounded-full bg-navy" style={{ width: `${row.percent ?? 0}%` }} />
          </div>
          <span className="text-right font-semibold text-navy tabular-nums">{row.percent ?? 0}%</span>
          <span className="text-right text-gray-600 tabular-nums whitespace-nowrap">
            {row.count.toLocaleString('en-US')} of {row.of.toLocaleString('en-US')}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** One reason from the log: its plain name with the stored word beside it, the word alone when it has no plain name. */
function Reason({ reason }: { reason: string | null }) {
  if (!reason) return <span className="text-gray-600">Not recorded</span>;
  const name = reasonName(reason);
  return (
    <>
      {name && <span className="text-navy">{name}</span>}
      <code className={`text-xs text-gray-600 ${name ? 'ml-2' : ''}`}>{reason}</code>
    </>
  );
}

/**
 * The sends behind the red counts, newest first: when, where to, what, how it
 * ended and why. Never which booking or order: the log's own name for that
 * stays in the database.
 */
function ProblemList({ problems }: { problems: SendProblem[] | null }) {
  if (!problems?.length) {
    return (
      <p className={`${CARD} px-4 py-6 text-center text-sm text-gray-600`}>
        {problems ? `None in the last ${LOG_DAYS} days.` : COULD_NOT_LOAD}
      </p>
    );
  }
  const th = 'px-4 py-3 font-semibold text-navy whitespace-nowrap';
  return (
    <div tabIndex={0} role="region" aria-label="Latest failures table" className={`${CARD} overflow-x-auto`}>
      <table className="w-full text-sm">
        <thead className="bg-gray-50 border-b border-gray-200 text-left">
          <tr>
            {['When', 'Sent to', 'What', 'Outcome', 'Status', 'Reason'].map((name) => (
              <th key={name} scope="col" className={th}>
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {problems.map((p, i) => (
            <tr key={i} className="border-b border-gray-100 last:border-0">
              <td className="px-4 py-2.5 text-gray-600 whitespace-nowrap">{fmtWhen(p.at)}</td>
              <td className="px-4 py-2.5 font-medium text-navy whitespace-nowrap">{platformName(p.platform)}</td>
              <td className="px-4 py-2.5 text-gray-600 whitespace-nowrap">
                <span className="text-navy">{sendName(p.platform, p.event) ?? p.event}</span>
                {sendName(p.platform, p.event) && <code className="ml-2 text-xs">{p.event}</code>}
              </td>
              <td className="px-4 py-2.5 font-semibold text-red-700 whitespace-nowrap">
                {SEND_ENDS.find((end) => end.state === p.state)?.name}
              </td>
              <td className="px-4 py-2.5 text-gray-600 tabular-nums whitespace-nowrap">{p.status ?? 'None'}</td>
              <td className="px-4 py-2.5 whitespace-nowrap">
                <Reason reason={p.reason} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** What the "Skipped" column is made of: each reason with its count. */
function SkipList({ skips }: { skips: SkipReason[] | null }) {
  if (!skips?.length) {
    return (
      <p className={`${CARD} px-4 py-6 text-center text-sm text-gray-600`}>
        {skips ? `Nothing skipped in the last ${LOG_DAYS} days.` : COULD_NOT_LOAD}
      </p>
    );
  }
  return (
    <ul aria-label="Skipped sends by reason" className={`${CARD} divide-y divide-gray-100`}>
      {skips.map((s) => (
        <li key={s.reason ?? ''} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
          <span>
            <Reason reason={s.reason} />
          </span>
          <span className="font-semibold text-navy tabular-nums">{s.n.toLocaleString('en-US')}</span>
        </li>
      ))}
    </ul>
  );
}

export default async function MarketingHealthPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdminPage();
  const live = process.env.VERCEL_ENV === 'production';
  // The sample can never show on the live site, whatever the address says.
  const demo = sampleMode((await searchParams).demo);
  const data = demo ? HEALTH_SAMPLE : await load();

  const sends = data.week && data.month ? sendTable(data.week, data.month) : null;
  const coverage = data.coverage;

  return (
    <div className="min-h-screen bg-gray-50 p-6 md:p-10 font-sans">
      <div className="max-w-7xl mx-auto">
        <header className="mb-8 flex items-center justify-between flex-wrap gap-3">
          <h1 className="text-3xl font-serif text-navy">Tracking health</h1>
          <div className="flex items-center flex-wrap gap-3">
            {demo && (
              <span className="rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-sm font-medium text-amber-800">
                Sample data
              </span>
            )}
            {/* The on-page list of every event as it is sent (components/analytics/TrackingDebug.tsx).
                The page head switches it on for this address, and on the live site only for staff.
                A plain link in a new tab, so the list opens on a fresh load of the site. */}
            <a
              href="/?bb_debug=1"
              target="_blank"
              rel="noopener"
              className="inline-flex items-center gap-2 rounded-full border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-navy hover:bg-gray-50"
            >
              <Activity className="h-4 w-4" aria-hidden="true" />
              Watch events on the site
              <ExternalLink className="h-3.5 w-3.5 text-gray-600" aria-hidden="true" />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          </div>
        </header>

        {!live && !demo && (
          <p role="status" className="mb-8 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-4">
            Not the live site. Nothing is sent to Google or Meta from here.
          </p>
        )}

        <section className="mb-12" aria-labelledby="switched-on">
          <h2 id="switched-on" className="text-xl font-serif text-navy mb-3">
            Switched on
          </h2>
          <ul className={`${CARD} grid md:grid-cols-2 md:gap-x-8 px-4 py-1`}>
            {data.switches.map((s) => (
              <li
                key={s.name}
                className="flex items-center gap-3 border-b border-gray-100 py-3 last:border-0 md:[&:nth-last-child(2):nth-child(odd)]:border-0"
              >
                <Level state={s.state} />
                <div className="min-w-0">
                  <div className="font-medium text-navy text-sm">{s.label}</div>
                  <code className="text-xs text-gray-600 break-all">{s.name}</code>
                  {s.note && <div className="mt-0.5 text-xs font-medium text-amber-900 break-words">{s.note}</div>}
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section className="mb-12" aria-labelledby="sends">
          <h2 id="sends" className="text-xl font-serif text-navy mb-3">
            Sends
          </h2>
          <dl className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {PLATFORMS.map((p) => {
              const last = data.lastOk?.find((row) => row.platform === p);
              return (
                <div key={p} className={`${CARD} px-4 py-3`}>
                  <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">
                    {platformName(p)}, last accepted
                  </dt>
                  <dd className="mt-1 text-navy font-medium">
                    {data.lastOk === null
                      ? 'Could not be loaded'
                      : last
                        ? fmtWhen(last.at)
                        : `None in the last ${RETENTION.sendsDays} days`}
                  </dd>
                </div>
              );
            })}
          </dl>
          <div tabIndex={0} role="region" aria-label="Sends table" className={`${CARD} overflow-x-auto`}>
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th rowSpan={2} scope="col" className="px-4 py-3 font-semibold text-navy align-bottom">
                    Sent to
                  </th>
                  <th rowSpan={2} scope="col" className="px-4 py-3 font-semibold text-navy align-bottom">
                    What
                  </th>
                  <th colSpan={SEND_ENDS.length} scope="colgroup" className="px-3 pt-3 pb-1 font-semibold text-navy text-center border-l border-gray-200">
                    Last 7 days
                  </th>
                  <th colSpan={SEND_ENDS.length} scope="colgroup" className="px-3 pt-3 pb-1 font-semibold text-navy text-center border-l border-gray-200">
                    Last 30 days
                  </th>
                </tr>
                <tr>
                  {['7 days', '30 days'].map((span) =>
                    SEND_ENDS.map(({ state, name }, i) => (
                      <th
                        key={`${span}-${state}`}
                        scope="col"
                        className={`px-3 pb-3 pt-1 text-xs font-semibold text-gray-600 text-right whitespace-nowrap ${
                          i === 0 ? 'border-l border-gray-200' : ''
                        }`}
                      >
                        {name}
                      </th>
                    ))
                  )}
                </tr>
              </thead>
              <tbody>
                {!sends?.length && (
                  <tr>
                    <td colSpan={2 + SEND_ENDS.length * 2} className="px-4 py-8 text-center text-gray-600">
                      {sends ? 'Nothing sent yet.' : COULD_NOT_LOAD}
                    </td>
                  </tr>
                )}
                {sends?.map((row) => (
                  <tr key={`${row.platform} ${row.event}`} className="border-b border-gray-100 last:border-0">
                    <th scope="row" className="px-4 py-2.5 text-left font-medium text-navy whitespace-nowrap">
                      {platformName(row.platform)}
                    </th>
                    <td className="px-4 py-2.5 text-gray-600 whitespace-nowrap">
                      <span className="text-navy">{sendName(row.platform, row.event) ?? row.event}</span>
                      {sendName(row.platform, row.event) && <code className="ml-2 text-xs">{row.event}</code>}
                    </td>
                    <CountCells counts={row.week} />
                    <CountCells counts={row.month} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3 className="mt-6 mb-2 font-semibold text-navy">Latest that failed or got no answer</h3>
          <ProblemList problems={data.problems} />

          <h3 className="mt-6 mb-2 font-semibold text-navy">Skipped in the last {LOG_DAYS} days, by reason</h3>
          <SkipList skips={data.skips} />
        </section>

        <section className="mb-12" aria-labelledby="matched">
          <h2 id="matched" className="text-xl font-serif text-navy mb-1">
            Bookings we could match
          </h2>
          <p className="text-sm text-gray-600 mb-3">Last {COVERAGE_DAYS} days</p>
          {!coverage || coverage.bookings === 0 ? (
            <p className={`${CARD} px-4 py-8 text-center text-sm text-gray-600`}>
              {coverage ? `No bookings in the last ${COVERAGE_DAYS} days.` : COULD_NOT_LOAD}
            </p>
          ) : (
            <>
              <dl className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
                <Tile label="Bookings" value={coverage.bookings} />
                <Tile label="Origin saved" value={coverage.saved} />
                <Tile label="Opted out" value={coverage.optedOut} />
                <Tile label="Entered by staff" value={coverage.internal} />
                <Tile label="Can be matched" value={coverage.matchable} />
              </dl>
              <CoverageList coverage={coverage} />
              {/* Meta adds its click id to every link, ads and ordinary posts alike. Without
                  tags the two cannot be told apart, so these are counted by themselves. */}
              <dl className={`${CARD} mt-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm`}>
                <dt className="font-medium text-navy">{UNTAGGED_LABEL}</dt>
                <dd className="text-gray-600 tabular-nums whitespace-nowrap">
                  <span className="font-semibold text-navy">{coverage.untagged.toLocaleString('en-US')}</span> of{' '}
                  {coverage.bookings.toLocaleString('en-US')}
                </dd>
              </dl>
            </>
          )}
        </section>

        <section aria-labelledby="checklist">
          <h2 id="checklist" className="text-xl font-serif text-navy mb-3">
            Account checklist
          </h2>
          <div className="grid gap-4 md:grid-cols-2">
            {data.checklist.map((group) => (
              <div key={group.account} className={`${CARD} min-w-0 p-5`}>
                <h3 className="font-semibold text-navy mb-3">{group.account}</h3>
                <ul className="space-y-3">
                  {group.items.map((item) => (
                    <li key={item.check} className="flex gap-3 text-sm">
                      {/* A plain dot. The page remembers no ticks, so nothing here may look like a box to tick. */}
                      <span className="mt-2 h-1.5 w-1.5 flex-shrink-0 rounded-full bg-navy" aria-hidden="true" />
                      <div className="min-w-0">
                        <div className="text-navy">{item.check}</div>
                        {item.copy && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-2">
                            <code className="min-w-0 select-all break-all rounded bg-gray-100 px-2 py-1 text-xs text-navy">
                              {item.copy.text}
                            </code>
                            <CopyButton text={item.copy.text} what={item.copy.what} />
                          </div>
                        )}
                        <div className="mt-1 text-xs text-gray-600">{item.where}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
