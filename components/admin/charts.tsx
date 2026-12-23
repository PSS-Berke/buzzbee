import { useId } from 'react';
import {
  WAIT_DESCRIBED_AS,
  WAIT_TABLE_HEAD,
  WEEKDAY_NAMES,
  fmtCount,
  fmtDay,
  fmtHour,
  fmtSpan,
  type Grain,
  type TimeGrid,
  type Trend,
  type TrendPoint,
  type WaitChart,
} from '@/lib/marketing-report-math';

// The three charts of the marketing overview (/admin/marketing).
//
// Each one is drawn on the server as plain SVG shapes: no script runs in the
// browser, no chart library is loaded, and nothing is ever written into the
// page as ready-made markup, so a label can only ever be shown as text.
//
// Every chart can be read without telling colours apart: the two trend lines
// have a panel each, the bars and the busy hours carry their number, and the
// busy hours go from light to dark in one colour. Each chart also has a short
// description and a plain table of the same numbers for screen readers, and
// hovering over a point, a bar or an hour shows its exact number.

// Colours. The two line colours are the brand's lighter navy and darker gold.
// The pair was checked with a colour-blindness simulation (they stay apart for
// both common kinds) and each stands out from white by more than 3 to 1. Before
// changing one, check the new pair the same way.
const BOOKINGS = '#2A63A9';
const ORDERS = '#A85A0A';
const INK = '#203552';
const SOFT_INK = '#4a5568';
const GRID = '#e2e8f0';
const BASELINE = '#cbd5e0';
const SURFACE = '#ffffff';
/**
 * Quiet to busy in one colour, lightest first, each step clearly darker than
 * the one before. An hour with no bookings is `HEAT_NONE`.
 */
const HEAT = ['#9bb7d9', '#819fca', '#2e5c9b', '#27477a', '#203552'] as const;
const HEAT_NONE = '#edf2f7';
/** Navy numbers on the two light steps, white on the three dark ones, so each stays readable. */
const HEAT_TEXT = [INK, INK, SURFACE, SURFACE, SURFACE] as const;

function plural(n: number, one: string, many: string): string {
  return `${fmtCount(n)} ${n === 1 ? one : many}`;
}

/**
 * A table of the chart's numbers, for screen readers only. The chart itself is
 * the picture of it. The hiding is done by a box around the table: a table
 * cannot be squeezed to nothing by itself, and would push the page wide.
 */
function NumbersTable({ caption, head, rows }: { caption: string; head: string[]; rows: Array<Array<string | number>> }) {
  return (
    <div className="sr-only">
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) =>
                j === 0 ? (
                  <th key={j} scope="row">
                    {cell}
                  </th>
                ) : (
                  <td key={j}>{cell}</td>
                )
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A wide chart keeps its width on a phone and scrolls sideways there, the way
 * the admin tables do. Shrinking it to fit would make its labels unreadable.
 */
function Scroller({ label, minWidth, children }: { label: string; minWidth: number; children: React.ReactNode }) {
  return (
    <div tabIndex={0} role="region" aria-label={label} className="relative overflow-x-auto">
      <div style={{ minWidth }}>{children}</div>
    </div>
  );
}

// ── Bookings and online orders per day, week or month ───────────────────────

/** Round steps for the upright scale: whole numbers only, at most four steps. */
function scaleSteps(max: number): number[] {
  const top = Math.max(1, Math.ceil(max));
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((s) => top / s <= 4) ?? Math.ceil(top / 4);
  const steps: number[] = [];
  for (let v = 0; v < top + step; v += step) steps.push(v);
  return steps;
}

/** The trend chart's name for each way of adding up. Also the page's heading for it. */
export const TREND_TITLES: Record<Grain, string> = {
  day: 'Bookings and online orders per day',
  week: 'Bookings and online orders per week',
  month: 'Bookings and online orders per month',
};

const GRAIN_HEAD: Record<Grain, string> = { day: 'Day', week: 'Week', month: 'Month' };

/**
 * Which points get their dates written under them. Days: all of a week, one a
 * week for a month. Weeks and months: every second one, with both its ends
 * ("Nov 27–Dec 3"), so the scale itself says what one point adds up. Counted
 * from the newest point, so that one always has its date.
 */
function dateMarks(points: TrendPoint[], grain: Grain): Array<{ index: number; label: string }> {
  const n = points.length;
  const every = grain === 'day' ? (n <= 10 ? 1 : 7) : n <= 8 ? 1 : 2;
  return points
    .map((p, index) => ({ index, label: fmtSpan(p.from, p.to, { short: true }) }))
    .filter((p) => (n - 1 - p.index) % every === 0);
}

/** One point in words: "Thu, Dec 3" for a day, "Nov 27 to Dec 3" for a week or a month, and how many days when it came up short. */
function pointName(p: TrendPoint, grain: Grain, year = false): string {
  if (grain === 'day') return fmtDay(p.to, { weekday: true, year });
  return `${fmtSpan(p.from, p.to, { year })}${p.short ? ` (${p.days} days)` : ''}`;
}

interface Panel {
  name: string;
  one: string;
  many: string;
  colour: string;
  values: number[];
}

const TREND = { width: 960, left: 44, right: 16, panelTop: 44, panelHeight: 112, panelGap: 6, dates: 26 };

export function TrendChart({ trend }: { trend: Trend }) {
  const id = useId();
  const { points, grain } = trend;
  const title = TREND_TITLES[grain];
  const panels: Panel[] = [
    { name: 'Bookings', one: 'booking', many: 'bookings', colour: BOOKINGS, values: points.map((p) => p.bookings) },
    { name: 'Online orders', one: 'online order', many: 'online orders', colour: ORDERS, values: points.map((p) => p.orders) },
  ];

  const { width, left, right, panelTop, panelHeight, panelGap, dates } = TREND;
  const plotWidth = width - left - right;
  const band = plotWidth / Math.max(1, points.length);
  const x = (i: number) => left + band * (i + 0.5);
  const panelSpan = panelTop + panelHeight;
  const height = panels.length * panelSpan + (panels.length - 1) * panelGap + dates;

  const summary = panels
    .map((p) => {
      const total = p.values.reduce((a, b) => a + b, 0);
      const peak = Math.max(0, ...p.values);
      const peakPoint = points[p.values.indexOf(peak)];
      return peak > 0 && peakPoint
        ? `${plural(total, p.one, p.many)}, the most in one ${grain} ${fmtCount(peak)} (${pointName(peakPoint, grain)}).`
        : `No ${p.many}.`;
    })
    .join(' ');
  const first = points[0]?.from;
  const last = points[points.length - 1]?.to;

  return (
    <figure className="m-0">
      <Scroller label={`${title} chart`} minWidth={760}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-labelledby={`${id}-title ${id}-desc`}
          className="block w-full h-auto font-sans"
        >
          <title id={`${id}-title`}>{title}</title>
          <desc id={`${id}-desc`}>
            {first && last ? `${fmtSpan(first, last, { year: true })}. ` : ''}
            {summary}
          </desc>

          {panels.map((p, pi) => {
            const top = pi * (panelSpan + panelGap) + panelTop;
            const base = top + panelHeight;
            const steps = scaleSteps(Math.max(0, ...p.values));
            const scaleTop = steps[steps.length - 1];
            const y = (v: number) => base - (v / scaleTop) * panelHeight;
            const line = p.values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
            const peak = Math.max(0, ...p.values);
            const peakAt = p.values.indexOf(peak);
            return (
              <g key={p.name}>
                {/* The panel's name, with a stroke of its line beside it. */}
                <line x1={left} x2={left + 18} y1={top - 32} y2={top - 32} stroke={p.colour} strokeWidth={2} strokeLinecap="round" />
                <text x={left + 26} y={top - 28} fontSize={13} fontWeight={700} fill={INK}>
                  {p.name}
                </text>

                {steps.map((v) => (
                  <g key={v}>
                    <line x1={left} x2={width - right} y1={y(v)} y2={y(v)} stroke={v === 0 ? BASELINE : GRID} strokeWidth={1} />
                    <text x={left - 8} y={y(v) + 4} fontSize={12} textAnchor="end" fill={SOFT_INK} className="tabular-nums">
                      {v}
                    </text>
                  </g>
                ))}

                {points.length > 0 && (
                  <>
                    <path
                      d={`${line} L${x(points.length - 1).toFixed(1)},${base} L${x(0).toFixed(1)},${base} Z`}
                      fill={p.colour}
                      fillOpacity={0.1}
                    />
                    <path d={line} fill="none" stroke={p.colour} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                  </>
                )}
                {p.values.map((v, i) => (
                  <circle key={i} cx={x(i)} cy={y(v)} r={4} fill={p.colour} stroke={SURFACE} strokeWidth={2} />
                ))}

                {/* Only the busiest point gets its number written on the chart. The scale carries the rest. */}
                {peak > 0 && (
                  <text
                    x={Math.min(Math.max(x(peakAt), left + 10), width - right - 10)}
                    y={y(peak) - 9}
                    fontSize={12}
                    fontWeight={700}
                    textAnchor="middle"
                    fill={INK}
                    className="tabular-nums"
                  >
                    {fmtCount(peak)}
                  </text>
                )}
              </g>
            );
          })}

          {dateMarks(points, grain).map(({ index, label }) => {
            // A long date at either end is moved in just enough to stay inside the picture. About 3.5 wide per letter, each side.
            const half = label.length * 3.5 + 2;
            return (
              <text
                key={index}
                x={Math.min(Math.max(x(index), half), width - half)}
                y={height - 8}
                fontSize={12}
                textAnchor="middle"
                fill={SOFT_INK}
              >
                {label}
              </text>
            );
          })}

          {/* One strip per point over both panels: hovering anywhere on it shows that day's, week's or month's numbers. */}
          {points.map((p, i) => (
            <rect
              key={p.to}
              x={left + band * i}
              y={0}
              width={band}
              height={height - dates}
              className="fill-transparent hover:fill-navy/10"
            >
              <title>
                {`${pointName(p, grain)}: ${plural(p.bookings, 'booking', 'bookings')}, ${plural(p.orders, 'online order', 'online orders')}`}
              </title>
            </rect>
          ))}
        </svg>
      </Scroller>
      <NumbersTable
        caption={title}
        head={[GRAIN_HEAD[grain], 'Bookings', 'Online orders']}
        rows={points.map((p) => [pointName(p, grain, true), p.bookings, p.orders])}
      />
    </figure>
  );
}

// ── Days from first visit to booking ────────────────────────────────────────
// Counted from the first visit on record (`daysToBook` in
// lib/marketing-report-math.ts says what that is), and worded that way: the
// three wordings come from that file, so the screen and the sum cannot drift.

const WAIT = { width: 360, labels: 118, right: 44, row: 32, bar: 16, top: 6 };

/** A bar that is square where it starts and rounded where it ends. */
function barPath(x: number, y: number, length: number, thickness: number): string {
  const r = Math.min(4, length, thickness / 2);
  return `M${x},${y} h${length - r} a${r},${r} 0 0 1 ${r},${r} v${thickness - 2 * r} a${r},${r} 0 0 1 ${-r},${r} H${x} Z`;
}

export function WaitBars({ chart }: { chart: WaitChart }) {
  const id = useId();
  const title = 'Days from first visit to booking';
  const { width, labels, right, row, bar, top } = WAIT;
  const longest = Math.max(1, ...chart.buckets.map((b) => b.count));
  const room = width - labels - right;
  const height = top * 2 + chart.buckets.length * row;
  const share = (count: number) => (chart.counted ? `${Math.round((count / chart.counted) * 100)}%` : '0%');
  const most = chart.buckets.reduce((a, b) => (b.count > a.count ? b : a), chart.buckets[0]);

  return (
    <figure className="m-0">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-labelledby={`${id}-title ${id}-desc`}
        className="block w-full h-auto font-sans"
        style={{ maxWidth: 440 }}
      >
        <title id={`${id}-title`}>{title}</title>
        <desc id={`${id}-desc`}>
          {`${WAIT_DESCRIBED_AS}, for ${plural(chart.counted, 'booking', 'bookings')}. Most common: ${most.label}, ${share(most.count)}.`}
        </desc>
        <line x1={labels} x2={labels} y1={top} y2={height - top} stroke={BASELINE} strokeWidth={1} />
        {chart.buckets.map((b, i) => {
          const y = top + i * row;
          const length = (b.count / longest) * room;
          return (
            <g key={b.label}>
              <text x={labels - 10} y={y + row / 2 + 4} fontSize={13} textAnchor="end" fill={INK}>
                {b.label}
              </text>
              {b.count > 0 && <path d={barPath(labels, y + (row - bar) / 2, length, bar)} fill={BOOKINGS} />}
              <text
                x={labels + length + 8}
                y={y + row / 2 + 4}
                fontSize={13}
                fontWeight={700}
                fill={INK}
                className="tabular-nums"
              >
                {fmtCount(b.count)}
              </text>
              <rect x={0} y={y} width={width} height={row} className="fill-transparent hover:fill-navy/10">
                <title>{`${b.label}: ${plural(b.count, 'booking', 'bookings')}, ${share(b.count)}`}</title>
              </rect>
            </g>
          );
        })}
      </svg>
      <NumbersTable
        caption={title}
        head={[WAIT_TABLE_HEAD, 'Bookings', 'Share']}
        rows={chart.buckets.map((b) => [b.label, b.count, share(b.count)])}
      />
    </figure>
  );
}

// ── When people book ────────────────────────────────────────────────────────

const GRID_BOX = { width: 720, labels: 44, top: 22, cell: 28, gap: 2, key: 34 };

/** How dark an hour is drawn: the busiest hour is the darkest step, an hour with no bookings is none. */
function heatStep(count: number, max: number): number {
  if (count <= 0 || max <= 0) return -1;
  return Math.min(HEAT.length - 1, Math.ceil((count / max) * HEAT.length) - 1);
}

export function BookingTimes({ grid }: { grid: TimeGrid }) {
  const id = useId();
  const title = 'When people book';
  const { width, labels, top, cell, gap, key } = GRID_BOX;
  const height = top + WEEKDAY_NAMES.length * cell + key;
  const size = cell - gap;

  const busy: Array<{ day: string; hour: number; count: number }> = [];
  grid.cells.forEach((hours, d) =>
    hours.forEach((count, hour) => {
      if (count > 0) busy.push({ day: WEEKDAY_NAMES[d], hour, count });
    })
  );
  const busiest = busy.reduce<(typeof busy)[number] | undefined>((a, b) => (!a || b.count > a.count ? b : a), undefined);
  const keyTop = top + WEEKDAY_NAMES.length * cell + 12;

  return (
    <figure className="m-0">
      <Scroller label={`${title} chart`} minWidth={600}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-labelledby={`${id}-title ${id}-desc`}
          className="block w-full h-auto font-sans"
        >
          <title id={`${id}-title`}>{title}</title>
          <desc id={`${id}-desc`}>
            {`Bookings made in each hour of each weekday, Chicago time. ${plural(grid.total, 'booking', 'bookings')} in all.`}
            {busiest ? ` Busiest: ${busiest.day} at ${fmtHour(busiest.hour)}, ${plural(busiest.count, 'booking', 'bookings')}.` : ''}
          </desc>

          {[0, 3, 6, 9, 12, 15, 18, 21].map((hour) => (
            <text key={hour} x={labels + hour * cell} y={top - 8} fontSize={12} fill={SOFT_INK}>
              {fmtHour(hour)}
            </text>
          ))}

          {grid.cells.map((hours, d) => (
            <g key={WEEKDAY_NAMES[d]}>
              <text x={labels - 10} y={top + d * cell + size / 2 + 4} fontSize={12} textAnchor="end" fill={INK}>
                {WEEKDAY_NAMES[d].slice(0, 3)}
              </text>
              {hours.map((count, hour) => {
                const step = heatStep(count, grid.max);
                const cx = labels + hour * cell;
                const cy = top + d * cell;
                return (
                  <g key={hour}>
                    <title>{`${WEEKDAY_NAMES[d]}, ${fmtHour(hour)}: ${plural(count, 'booking', 'bookings')}`}</title>
                    <rect x={cx} y={cy} width={size} height={size} rx={3} fill={step < 0 ? HEAT_NONE : HEAT[step]} />
                    {step >= 0 && (
                      <text
                        x={cx + size / 2}
                        y={cy + size / 2 + 4}
                        fontSize={12}
                        fontWeight={700}
                        textAnchor="middle"
                        fill={HEAT_TEXT[step]}
                        className="tabular-nums"
                      >
                        {fmtCount(count)}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          ))}

          {/* What the shades mean. */}
          <text x={labels} y={keyTop + 12} fontSize={12} fill={SOFT_INK}>
            Fewer
          </text>
          {HEAT.map((colour, i) => (
            <rect key={colour} x={labels + 44 + i * 20} y={keyTop} width={18} height={16} rx={3} fill={colour} />
          ))}
          <text x={labels + 44 + HEAT.length * 20 + 6} y={keyTop + 12} fontSize={12} fill={SOFT_INK}>
            More
          </text>
        </svg>
      </Scroller>
      <NumbersTable
        caption={`${title}, Chicago time`}
        head={['Weekday', 'Hour', 'Bookings']}
        rows={busy.map((b) => [b.day, fmtHour(b.hour), b.count])}
      />
    </figure>
  );
}
