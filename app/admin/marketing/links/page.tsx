import { Archive, Download, Pencil, RotateCcw, TriangleAlert } from 'lucide-react';
import sitemap from '@/app/sitemap';
import { requireAdminPage } from '@/lib/admin-auth';
import { NOT_LISTED, isListedPage, linkPages } from '@/lib/link-pages';
import type { ShortLinkWithClicks } from '@/lib/link-queries';
import { SAMPLE_LINKS } from '@/lib/link-samples';
import { QR_MARGIN, buildTaggedUrl, linkChannel, shortUrl, siteOrigin, validateDestination } from '@/lib/link-shapes';
import { listLinks } from '@/lib/links';
import { groupLabel } from '@/lib/marketing-report-math';
import { qrFor } from '@/lib/qr';
import { sampleMode } from '@/lib/sample-mode';
import { REPORT_TZ } from '@/lib/tracking-config';
import { archiveLinkAction, changeLinkPageAction, createLinkAction, restoreLinkAction } from './actions';
import CopyButton from './CopyButton';
import LinkBuilder from './LinkBuilder';

// Links and QR: make a tagged link for an ad, a flyer or a QR code, get a short
// link (mybusby.com/go/<name>) and its QR code, and see how often each was
// opened. A booking that follows a visit through one of these links is credited
// to it in the reports.
//
// The page a link leads to is picked from the site's own pages (lib/link-pages.ts).
// One that is not among them is flagged in amber, in the form and in the list,
// and a saved link's page can be changed: the printed name and QR code stay.
//
// Staff only, and it reads the database on every visit: never built ahead of
// time. Without a database the list says it could not be loaded and the form
// still previews links. Open it with ?demo=1 anywhere but the live site to see
// made-up links (lib/link-samples.ts).
export const dynamic = 'force-dynamic';

export const metadata = { title: 'Links and QR · Admin · Busby' };

/** The list of pages the "Change page" boxes offer. One for the whole table. */
const PAGES_LIST = 'link-pages';

/** What the page says after "Archive", "Restore" or "Change page" was pressed. */
const DONE: Record<string, { text: string; tone: 'ok' | 'note' | 'bad' }> = {
  archived: { text: 'Link archived. It now leads to the home page.', tone: 'note' },
  restored: { text: 'Link restored.', tone: 'ok' },
  changed: { text: 'Page changed.', tone: 'ok' },
  page: { text: 'Page not changed: only a page on this site, and not a staff page', tone: 'bad' },
  not_live: { text: 'Not saved: this is not the live site', tone: 'note' },
  failed: { text: 'Could not save. Try again in a minute.', tone: 'bad' },
};

const TONES = {
  ok: 'text-green-700 bg-green-50 border-green-200',
  note: 'text-amber-800 bg-amber-50 border-amber-200',
  bad: 'text-red-700 bg-red-50 border-red-200',
};

/**
 * The pages offered under every page field: the sitemap's own, and the landing
 * pages it leaves out on purpose. If the sitemap could ever not be read, the
 * landing pages alone are offered and the page still opens.
 */
function pagesOffered(): string[] {
  try {
    return linkPages(sitemap().map((entry) => entry.url));
  } catch {
    return linkPages([]);
  }
}

function fmtDay(value: Date): string {
  return new Date(value).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: REPORT_TZ,
  });
}

const count = (n: number) => n.toLocaleString('en-US');

/** The QR code of one short link, drawn from its squares. Nothing typed by anyone goes into the drawing. */
function QrCode({ slug }: { slug: string }) {
  const drawing = qrFor(slug);
  if (!drawing) return <span className="text-gray-600">-</span>;
  const side = drawing.size + QR_MARGIN * 2;
  return (
    <svg
      viewBox={`0 0 ${side} ${side}`}
      width={72}
      height={72}
      role="img"
      aria-label={`QR code for ${shortUrl(slug)}`}
      shapeRendering="crispEdges"
      className="border border-gray-200 rounded"
    >
      <rect width={side} height={side} fill="#fff" />
      <path d={drawing.path} fill="#000" />
    </svg>
  );
}

function LinkRow({ link, demo, pages }: { link: ShortLinkWithClicks; demo: boolean; pages: readonly string[] }) {
  const short = shortUrl(link.slug);
  const channel = linkChannel(link);
  const archived = Boolean(link.archived_at);
  const name = link.label || link.utm_campaign || link.slug;
  // A row saved by anything but this page could point somewhere it must not. Such a link leads home; say so.
  const pointsHome = !validateDestination(link.path).ok;
  // The long address, for an ad: it leads straight to the page, with no stop at the short link on the way.
  const tagged = pointsHome ? '' : `${siteOrigin()}${buildTaggedUrl(link)}`;
  return (
    <tr className={`border-b border-gray-100 last:border-0 align-top ${archived ? 'bg-gray-50' : ''}`}>
      <td className="px-4 py-3 max-w-xs">
        <div className="font-medium text-navy break-words">{name}</div>
        <div className="text-xs text-gray-600 mt-0.5 break-all">{link.path}</div>
        <div className="text-xs text-gray-600 mt-0.5 break-words">
          {[link.utm_source, link.utm_medium, link.utm_campaign, link.utm_content, link.utm_term]
            .filter(Boolean)
            .join(' / ')}
        </div>
        {pointsHome ? (
          <div className="text-xs text-red-700 mt-0.5">Page not allowed: leads to the home page</div>
        ) : (
          <>
            {!isListedPage(link.path, pages) && (
              <div className="mt-0.5 flex items-center gap-1 text-xs text-amber-800">
                <TriangleAlert size={12} aria-hidden="true" className="shrink-0" />
                {NOT_LISTED}
              </div>
            )}
            <div className="mt-2">
              <CopyButton text={tagged} shown="link with tags" what={link.slug} />
            </div>
          </>
        )}
        {/* Closed until asked for, so the list stays a list. The name and the QR code do not change. */}
        <details className="mt-2 text-xs">
          <summary className="inline-flex cursor-pointer items-center gap-1 text-gray-600 underline hover:text-navy">
            <Pencil size={12} aria-hidden="true" />
            Change page<span className="sr-only"> of short link {link.slug}</span>
          </summary>
          <form action={changeLinkPageAction} className="mt-2 flex items-center gap-2">
            <input type="hidden" name="slug" value={link.slug} />
            {demo && <input type="hidden" name="demo" value="1" />}
            <input
              name="path"
              type="text"
              required
              maxLength={300}
              autoComplete="off"
              spellCheck={false}
              defaultValue={link.path}
              list={PAGES_LIST}
              aria-label={`Page for short link ${link.slug}`}
              className="min-w-0 flex-1 rounded-lg border-2 border-gray-200 bg-white px-2 py-1.5 text-navy focus:border-gold"
            />
            <button
              type="submit"
              className="rounded-full border border-gray-200 bg-white px-3 py-1.5 font-medium text-navy hover:bg-gray-50"
            >
              Save<span className="sr-only"> page of short link {link.slug}</span>
            </button>
          </form>
        </details>
      </td>
      <td className="px-4 py-3 text-gray-600">
        {/* The same plain name the overview gives this channel. */}
        <div className="font-medium text-navy whitespace-nowrap">{groupLabel(channel.group)}</div>
        <div className="text-xs mt-0.5">{channel.name}</div>
      </td>
      <td className="px-4 py-3">
        <div className="font-mono text-xs text-navy break-words min-w-40">{short.replace(/^https?:\/\//, '')}</div>
        <div className="mt-2">
          <CopyButton text={short} what={`short link ${link.slug}`} />
        </div>
      </td>
      <td className="px-4 py-3">
        <QrCode slug={link.slug} />
        <a
          href={`/api/admin/marketing/qr?slug=${encodeURIComponent(link.slug)}`}
          download={`busby-qr-${link.slug}.svg`}
          className="mt-1 inline-flex items-center gap-1 text-xs text-gray-600 hover:text-navy underline"
        >
          <Download size={12} aria-hidden="true" />
          Download<span className="sr-only"> QR code for {link.slug}</span>
        </a>
      </td>
      <td className="px-4 py-3 text-right text-navy font-medium">{count(link.clicks_30d)}</td>
      <td className="px-4 py-3 text-right text-gray-600">{count(link.clicks_all)}</td>
      <td className="px-4 py-3 text-gray-600 text-xs whitespace-nowrap">{fmtDay(link.created_at)}</td>
      <td className="px-4 py-3 text-right whitespace-nowrap">
        <form action={archived ? restoreLinkAction : archiveLinkAction}>
          <input type="hidden" name="slug" value={link.slug} />
          {demo && <input type="hidden" name="demo" value="1" />}
          {archived && link.archived_at && (
            <div className="text-xs text-gray-600 mb-1">Archived {fmtDay(link.archived_at)}</div>
          )}
          <button
            type="submit"
            className={`inline-flex items-center gap-1 px-2 py-1.5 text-xs hover:underline ${
              archived ? 'text-navy' : 'text-red-700 hover:text-red-800'
            }`}
          >
            {archived ? <RotateCcw size={12} aria-hidden="true" /> : <Archive size={12} aria-hidden="true" />}
            {archived ? 'Restore' : 'Archive'}
            <span className="sr-only"> short link {link.slug}</span>
          </button>
        </form>
      </td>
    </tr>
  );
}

export default async function MarketingLinksPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdminPage();
  const params = await searchParams;
  const demo = sampleMode(params.demo);
  // Only a word this page knows. Looked up plainly, "constructor" would find something every object has.
  const done = typeof params.done === 'string' && Object.hasOwn(DONE, params.done) ? DONE[params.done] : undefined;
  const links = demo ? SAMPLE_LINKS : await listLinks();
  const pages = pagesOffered();

  return (
    <div className="min-h-screen bg-gray-50 p-6 md:p-10 font-sans">
      <div className="max-w-7xl mx-auto">
        <header className="mb-8 flex items-center flex-wrap gap-3">
          <h1 className="text-3xl font-serif text-navy">Links and QR</h1>
          {demo && (
            <span className="px-3 py-1 rounded-full text-xs font-semibold uppercase tracking-wider bg-amber-50 text-amber-800 border border-amber-200">
              Sample data
            </span>
          )}
        </header>

        <h2 className="text-xl font-serif text-navy mb-3">New link</h2>
        <LinkBuilder action={createLinkAction} pages={pages} />

        {done && (
          <p role={done.tone === 'bad' ? 'alert' : 'status'} className={`mb-5 text-sm border rounded-xl p-3 ${TONES[done.tone]}`}>
            {done.text}
          </p>
        )}

        <section className="mb-12">
          <h2 className="text-xl font-serif text-navy mb-3">
            Links <span className="text-gray-600 text-base">({links ? links.length : 'not loaded'})</span>
          </h2>
          {/* "relative" keeps the texts for screen readers inside this scrolling box. Without it they
              sit where the wide table would end and stretch the whole page sideways on a phone. */}
          <div
            tabIndex={0}
            role="region"
            aria-label="Links table"
            className="relative bg-white rounded-xl border border-gray-200 overflow-x-auto"
          >
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Link</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Counts as</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Short link</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">QR code</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy text-right">Clicks, 30 days</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy text-right">Clicks, all time</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Made</th>
                  <th scope="col" className="px-4 py-3">
                    <span className="sr-only">Archive or restore</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {!links?.length && (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-gray-600">
                      {links ? 'No links yet.' : 'The links could not be loaded. Try again in a minute.'}
                    </td>
                  </tr>
                )}
                {links?.map((link) => <LinkRow key={link.slug} link={link} demo={demo} pages={pages} />)}
              </tbody>
            </table>
          </div>
          <datalist id={PAGES_LIST}>
            {pages.map((page) => (
              <option key={page} value={page} />
            ))}
          </datalist>
        </section>
      </div>
    </div>
  );
}
