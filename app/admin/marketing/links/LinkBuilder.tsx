'use client';

import { startTransition, useActionState, useId, useState, type FormEvent } from 'react';
import { Link2, TriangleAlert } from 'lucide-react';
import { NOT_LISTED, isListedPage } from '@/lib/link-pages';
import {
  OTHER,
  SLUG_MAX,
  buildTaggedUrl,
  linkChannel,
  shortUrl,
  siteOrigin,
  tagValue,
  validateDestination,
  type DestinationProblem,
  type LinkField,
  type LinkSaveState,
} from '@/lib/link-shapes';
import { groupLabel } from '@/lib/marketing-report-math';
import { UTM_VOCAB } from '@/lib/tracking-config';
import CopyButton from './CopyButton';

// The form that makes a tagged link and its short link. As the fields are
// filled in it shows the finished link and the channel a visit through it will
// be counted under, worked out in the browser with the same rules the server
// uses (lib/link-shapes.ts, lib/channels.ts). Nothing is sent anywhere until
// the button is pressed.
//
// The page field offers the site's own pages to pick from (lib/link-pages.ts).
// An address that is not among them can still be saved, since the list cannot
// know every page, but it is flagged in amber first: a slip of the finger
// printed on a mailer leads to "page not found".

const PATH_PROBLEMS: Record<DestinationProblem, string> = {
  empty: 'Enter a page, such as /sale-booking',
  too_long: 'Too long: 300 characters at most',
  not_a_path: 'Start with one slash, such as /sale-booking',
  characters: 'No spaces, backslashes or special characters',
  off_site: 'Only pages on this site',
  closed: 'Staff pages and short links cannot be used',
};

const MISSING: Record<Exclude<LinkField, 'path' | 'slug'>, string> = {
  source: 'Choose a source',
  medium: 'Choose a medium',
  campaign: 'Enter a campaign',
};

const SLUG_PROBLEM = `3 to ${SLUG_MAX} letters, digits or hyphens`;

/** The message for the field the server refused, if any. */
function serverProblem(state: LinkSaveState, field: LinkField): string | undefined {
  if (state?.status === 'taken' && field === 'slug') return 'That short name is already in use';
  if (state?.status !== 'invalid' || state.field !== field) return undefined;
  if (field === 'path') return PATH_PROBLEMS[state.problem as DestinationProblem] ?? PATH_PROBLEMS.not_a_path;
  if (field === 'slug') return SLUG_PROBLEM;
  return MISSING[field];
}

const LABEL = 'block text-sm font-medium text-navy mb-1.5';
const INPUT = 'w-full px-4 py-2.5 border-2 border-gray-200 rounded-lg focus:border-gold bg-white';
const BAD = 'border-red-600';
const HINT = 'mt-1 text-xs text-red-700';
const NOTE = 'mt-1 flex items-center gap-1 text-xs text-amber-800';
const OPTIONAL = <span className="text-gray-600 font-normal"> (optional)</span>;

// How the seven fields share the form's width. On a wide screen the page and
// the two pick-lists take a third each and the four short fields a quarter
// each; below that everything sits two to a row. A quarter of the form is too
// narrow for a pick-list: its longest choice ("Busby: emails and texts to our
// list") was cut off in the closed box.
const WIDE = 'xl:col-span-4';
const NARROW = 'xl:col-span-3';

export default function LinkBuilder({
  action,
  pages,
}: {
  action: (before: LinkSaveState, form: FormData) => Promise<LinkSaveState>;
  /** The site's pages, offered under the page field (lib/link-pages.ts `linkPages`). */
  pages: readonly string[];
}) {
  const [state, save, saving] = useActionState(action, null);
  const [path, setPath] = useState('');
  const [source, setSource] = useState('');
  const [sourceOther, setSourceOther] = useState('');
  const [medium, setMedium] = useState('');
  const [mediumOther, setMediumOther] = useState('');
  const [campaign, setCampaign] = useState('');
  const [content, setContent] = useState('');
  const [label, setLabel] = useState('');
  const [slug, setSlug] = useState('');
  const id = useId();

  const tags = {
    utm_source: source === OTHER ? sourceOther : source,
    utm_medium: medium === OTHER ? mediumOther : medium,
    utm_campaign: campaign,
    utm_content: content,
  };
  const destination = validateDestination(path.trim());
  const typedPathProblem = path.trim() && !destination.ok ? PATH_PROBLEMS[destination.problem] : undefined;
  const preview = destination.ok ? `${siteOrigin()}${buildTaggedUrl({ path: destination.path, ...tags })}` : '';
  const channel = tagValue(tags.utm_source) || tagValue(tags.utm_medium) ? linkChannel(tags) : null;

  const problems = {
    path: typedPathProblem ?? serverProblem(state, 'path'),
    source: serverProblem(state, 'source'),
    medium: serverProblem(state, 'medium'),
    campaign: serverProblem(state, 'campaign'),
    slug: serverProblem(state, 'slug'),
  };
  // Not a mistake the form refuses, only one it points out: the address is fine, but no page we know has it.
  const notListed = destination.ok && !problems.path && !isListedPage(destination.path, pages);
  const described = (field: LinkField) => (problems[field] ? `${id}-${field}-problem` : undefined);
  const hint = (field: LinkField) =>
    problems[field] ? (
      <p id={`${id}-${field}-problem`} className={HINT}>
        {problems[field]}
      </p>
    ) : null;

  const savedUrl = state?.status === 'saved' ? shortUrl(state.slug) : '';

  // Sent by hand instead of as the form's own action: React empties a form after
  // its action has run, and the two pick-lists would jump back to "Choose"
  // while the link shown below still used the old choice.
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const sent = new FormData(e.currentTarget);
    startTransition(() => save(sent));
  }

  return (
    <form onSubmit={submit} className="bg-white rounded-xl border border-gray-200 p-5 mb-10">
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-12 gap-4">
        <div className={`md:col-span-2 ${WIDE}`}>
          {/* Named by "for", not by wrapping: the list of pages and the amber note below are not part of the name. */}
          <label className={LABEL} htmlFor={`${id}-path`}>
            Page on this site
          </label>
          <input
            id={`${id}-path`}
            name="path"
            type="text"
            required
            maxLength={300}
            autoComplete="off"
            spellCheck={false}
            placeholder="/sale-booking"
            list={`${id}-pages`}
            value={path}
            onChange={(e) => setPath(e.target.value)}
            aria-invalid={problems.path ? true : undefined}
            aria-describedby={notListed ? `${id}-path-note` : described('path')}
            className={`${INPUT} ${problems.path ? BAD : ''}`}
          />
          <datalist id={`${id}-pages`}>
            {pages.map((page) => (
              <option key={page} value={page} />
            ))}
          </datalist>
          {hint('path')}
          {notListed && (
            <p id={`${id}-path-note`} className={NOTE} data-testid="page-not-listed">
              <TriangleAlert size={14} aria-hidden="true" className="shrink-0" />
              {NOT_LISTED}
            </p>
          )}
        </div>

        <div className={WIDE}>
          {/* Named by "for", not by wrapping: a label around a pick-list would be read out with every choice in it. */}
          <label className={LABEL} htmlFor={`${id}-source`}>
            Source
          </label>
          <div>
            <select
              id={`${id}-source`}
              name="source"
              required
              value={source}
              onChange={(e) => setSource(e.target.value)}
              aria-invalid={problems.source ? true : undefined}
              aria-describedby={described('source')}
              className={`${INPUT} ${problems.source ? BAD : ''}`}
            >
              <option value="">Choose…</option>
              {UTM_VOCAB.sources.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
              <option value={OTHER}>Other</option>
            </select>
          </div>
          {source === OTHER && (
            <label className="block mt-2">
              <span className="sr-only">Other source</span>
              <input
                name="source_other"
                type="text"
                required
                maxLength={64}
                autoComplete="off"
                placeholder="Other source"
                value={sourceOther}
                onChange={(e) => setSourceOther(e.target.value)}
                className={INPUT}
              />
            </label>
          )}
          {hint('source')}
        </div>

        <div className={WIDE}>
          <label className={LABEL} htmlFor={`${id}-medium`}>
            Medium
          </label>
          <div>
            <select
              id={`${id}-medium`}
              name="medium"
              required
              value={medium}
              onChange={(e) => setMedium(e.target.value)}
              aria-invalid={problems.medium ? true : undefined}
              aria-describedby={described('medium')}
              className={`${INPUT} ${problems.medium ? BAD : ''}`}
            >
              <option value="">Choose…</option>
              {UTM_VOCAB.mediums.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
              <option value={OTHER}>Other</option>
            </select>
          </div>
          {medium === OTHER && (
            <label className="block mt-2">
              <span className="sr-only">Other medium</span>
              <input
                name="medium_other"
                type="text"
                required
                maxLength={64}
                autoComplete="off"
                placeholder="Other medium"
                value={mediumOther}
                onChange={(e) => setMediumOther(e.target.value)}
                className={INPUT}
              />
            </label>
          )}
          {hint('medium')}
        </div>

        <label className={`block ${NARROW}`}>
          <span className={LABEL}>Campaign</span>
          <input
            name="campaign"
            type="text"
            required
            maxLength={64}
            autoComplete="off"
            placeholder="winter-sale-2026"
            value={campaign}
            onChange={(e) => setCampaign(e.target.value)}
            aria-invalid={problems.campaign ? true : undefined}
            aria-describedby={described('campaign')}
            className={`${INPUT} ${problems.campaign ? BAD : ''}`}
          />
          {hint('campaign')}
        </label>

        <label className={`block ${NARROW}`}>
          <span className={LABEL}>Content{OPTIONAL}</span>
          <input
            name="content"
            type="text"
            maxLength={64}
            autoComplete="off"
            placeholder="postcard-a"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            className={INPUT}
          />
        </label>

        <label className={`block ${NARROW}`}>
          <span className={LABEL}>Name in this list{OPTIONAL}</span>
          <input
            name="label"
            type="text"
            maxLength={80}
            autoComplete="off"
            placeholder="Winter sale mailer"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className={INPUT}
          />
        </label>

        <div className={NARROW}>
          <label className={LABEL} htmlFor={`${id}-slug`}>
            Short name{OPTIONAL}
          </label>
          <div
            className={`flex items-stretch border-2 rounded-lg bg-white focus-within:border-gold ${problems.slug ? BAD : 'border-gray-200'}`}
          >
            <span className="pl-3 pr-1 flex items-center text-sm text-gray-600 whitespace-nowrap" aria-hidden="true">
              /go/
            </span>
            <input
              id={`${id}-slug`}
              name="slug"
              type="text"
              maxLength={SLUG_MAX}
              autoComplete="off"
              spellCheck={false}
              placeholder="random"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              aria-invalid={problems.slug ? true : undefined}
              aria-describedby={described('slug')}
              className="w-full min-w-0 py-2.5 pr-3 rounded-lg bg-transparent"
            />
          </div>
          {hint('slug')}
        </div>
      </div>

      <dl className="mt-5 grid grid-cols-1 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-4 bg-gray-50 border border-gray-200 rounded-lg p-4 text-sm">
        <div className="min-w-0">
          <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">Link with tags</dt>
          <dd className="mt-1 flex items-start gap-3">
            <span className="min-w-0 flex-1 break-all font-mono text-xs text-navy" data-testid="tagged-link">
              {preview || <span className="text-gray-600 font-sans">Shown once the page is filled in</span>}
            </span>
            <CopyButton text={preview} what="link with tags" disabled={!preview} />
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">Counts as</dt>
          <dd className="mt-1 text-navy" data-testid="counts-as">
            {channel ? (
              <>
                {/* The same plain name the overview and the list below give this channel. */}
                <span className="font-semibold">{groupLabel(channel.group)}</span>
                <span className="block text-xs text-gray-600 mt-0.5">{channel.name}</span>
                {channel.group === 'Own' && (
                  <span className="block text-xs text-gray-600 mt-0.5">Credit stays with the ad that came first</span>
                )}
              </>
            ) : (
              <span className="text-gray-600">Shown once source and medium are chosen</span>
            )}
          </dd>
        </div>
      </dl>

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-2 px-6 py-2.5 bg-gold hover:bg-gold-light text-navy font-semibold rounded-lg transition-colors whitespace-nowrap disabled:opacity-60"
        >
          <Link2 size={18} aria-hidden="true" />
          {saving ? 'Saving…' : 'Make short link and QR code'}
        </button>

        {state?.status === 'saved' && (
          <p role="status" className="flex flex-wrap items-center gap-3 text-sm text-green-700 bg-green-50 border border-green-200 rounded-xl px-3 py-2">
            <span>
              Saved: <span className="font-mono text-xs">{savedUrl}</span>
            </span>
            <CopyButton text={savedUrl} what={`short link ${state.slug}`} />
          </p>
        )}
        {state?.status === 'not_live' && (
          <p role="status" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
            Not saved: this is not the live site
          </p>
        )}
        {state?.status === 'failed' && (
          <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
            Could not save. Try again in a minute.
          </p>
        )}
        {(state?.status === 'invalid' || state?.status === 'taken') && (
          <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
            Not saved: check the marked field
          </p>
        )}
      </div>
    </form>
  );
}
