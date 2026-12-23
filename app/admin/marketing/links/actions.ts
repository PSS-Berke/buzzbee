'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/admin-auth';
import {
  DESTINATION_MAX,
  formText,
  isSlug,
  parseLinkForm,
  validateDestination,
  type LinkSaveState,
} from '@/lib/link-shapes';
import { createLink, setLinkArchived, setLinkPage } from '@/lib/links';

// What the buttons on the "Links and QR" admin page do. Each one first checks
// that the request carries the admin password and came from our own admin page
// (lib/admin-auth.ts), then reads the form as plain short text and nothing else.
//
// Saving happens on the live site only. Anywhere else each button answers "not
// saved, this is not the live site" and the database is left alone.

const PATH = '/admin/marketing/links';

// A field longer than this was not typed into our form.
const FIELD_MAX = 200;

/** Save the link the builder form describes. The answer goes back to the form, which shows it. */
export async function createLinkAction(_before: LinkSaveState, form: FormData): Promise<LinkSaveState> {
  await requireAdmin();

  const fields = {
    path: formText(form, 'path', DESTINATION_MAX + 20),
    source: formText(form, 'source', FIELD_MAX),
    sourceOther: formText(form, 'source_other', FIELD_MAX),
    medium: formText(form, 'medium', FIELD_MAX),
    mediumOther: formText(form, 'medium_other', FIELD_MAX),
    campaign: formText(form, 'campaign', FIELD_MAX),
    content: formText(form, 'content', FIELD_MAX),
    label: formText(form, 'label', FIELD_MAX),
    slug: formText(form, 'slug', FIELD_MAX),
  };
  // Not text, or far too long: not something our form sends.
  if (fields.path === null) return { status: 'invalid', field: 'path', problem: 'too_long' };
  if (fields.source === null || fields.sourceOther === null) return { status: 'invalid', field: 'source', problem: 'missing' };
  if (fields.medium === null || fields.mediumOther === null) return { status: 'invalid', field: 'medium', problem: 'missing' };
  if (fields.campaign === null) return { status: 'invalid', field: 'campaign', problem: 'missing' };
  if (fields.slug === null) return { status: 'invalid', field: 'slug', problem: 'slug' };

  const checked = parseLinkForm({
    path: fields.path,
    source: fields.source,
    sourceOther: fields.sourceOther,
    medium: fields.medium,
    mediumOther: fields.mediumOther,
    campaign: fields.campaign,
    content: fields.content ?? '',
    label: fields.label ?? '',
    slug: fields.slug,
  });
  if (!checked.ok) return { status: 'invalid', field: checked.field, problem: checked.problem };

  const saved = await createLink(checked.link, checked.slug);
  if (saved.status !== 'saved') return { status: saved.status };
  revalidatePath(PATH);
  return { status: 'saved', slug: saved.slug };
}

/** Back to the page with a word about how it went. Sample mode stays on. */
function backWith(done: string, form: FormData): never {
  const demo = form.get('demo') === '1' ? '&demo=1' : '';
  redirect(`${PATH}?done=${done}${demo}`);
}

/** Switch one link off or back on, then go back to the page. The caller has already checked who is asking. */
async function switchLink(form: FormData, archived: boolean): Promise<never> {
  const slug = form.get('slug');
  if (!isSlug(slug)) backWith('failed', form);
  const status = await setLinkArchived(slug, archived);
  if (status === 'saved') revalidatePath(PATH);
  backWith(status === 'saved' ? (archived ? 'archived' : 'restored') : status, form);
}

/** Switch a short link off: it leads to the home page from now on and counts nothing. */
export async function archiveLinkAction(form: FormData): Promise<void> {
  await requireAdmin();
  await switchLink(form, true);
}

/** Switch an archived short link back on. */
export async function restoreLinkAction(form: FormData): Promise<void> {
  await requireAdmin();
  await switchLink(form, false);
}

/**
 * Point a saved short link at another page, for the typo found after the
 * mailer was printed. The printed name and its QR code stay as they are.
 */
export async function changeLinkPageAction(form: FormData): Promise<void> {
  await requireAdmin();
  const slug = form.get('slug');
  if (!isSlug(slug)) backWith('failed', form);
  // The same check a new link gets: a page of our own site, and not a staff page.
  const typed = formText(form, 'path', DESTINATION_MAX + 20);
  const destination = validateDestination(typed?.trim());
  if (!destination.ok) backWith('page', form);
  const status = await setLinkPage(slug, destination.path);
  if (status === 'saved') revalidatePath(PATH);
  backWith(status === 'saved' ? 'changed' : status, form);
}
