import { google, label, meta } from './tracker';
import { META_CONTACT_TARGETS, type BookingSurface, type SignupMethod } from './tracking-config';

/**
 * Every thing a visitor does that the site reports, other than shopping (that is
 * lib/track.ts): a call or email click, directions, a social link, a button, a
 * video, the quiz, an email signup, each step of a booking, a page not found.
 *
 * One helper per action, so a page says what happened ("the visitor asked for
 * directions") and this file alone decides what Google and Meta are told. No
 * helper takes free text: every word sent is a short fixed label, checked by
 * `label()`, and anything else is left out. So nothing a visitor typed, no phone
 * number and no address can reach Google or Meta through here.
 *
 * By helper, as Google Analytics name / Meta name:
 *   trackContactClick   contact_click / Contact (calls, texts, customer mailboxes)
 *   trackDirections     get_directions / FindLocation
 *   trackSocialClick    social_click
 *   trackCta            cta_click
 *   trackVideo          video_start, video_complete
 *   trackQuiz           quiz_start, quiz_step, quiz_complete, quiz_retake
 *   trackSignup         sign_up
 *   trackBookingStep    booking_view, booking_form_start, booking_mode_toggle,
 *                       booking_date_pick, booking_slot_pick, booking_submit,
 *                       booking_error, booking_popup_shown, booking_popup_dismissed
 *                       / BookingFormStart on offer pages
 *   trackPageNotFound   page_not_found
 */

type Params = Record<string, string | number>;

/** Keep the labels that pass the check and whole numbers; leave everything else out. */
function safe(given: Record<string, unknown>): Params {
  const out: Params = {};
  for (const [key, value] of Object.entries(given)) {
    if (typeof value === 'number') {
      if (Number.isInteger(value) && value >= 0 && value <= 1000) out[key] = value;
      continue;
    }
    const text = label(value);
    if (text) out[key] = text;
  }
  return out;
}

/** A visitor pressed a phone, text or email link. `target` is the short name of our number or mailbox, never the number itself. */
export function trackContactClick(p: { method: 'phone' | 'sms' | 'email'; target: string; placement: string }): void {
  const params = safe({ method: p.method, target: p.target, placement: p.placement });
  google('contact_click', params);
  // For Meta a "Contact" is a customer reaching out: every call and text, and
  // mail to the showroom or support. Press and wholesale mail is not a customer.
  if (p.method === 'phone' || p.method === 'sms' || META_CONTACT_TARGETS.has(p.target)) {
    meta('Contact', params);
  }
}

/** A visitor opened directions to the showroom. */
export function trackDirections(p: { placement: string }): void {
  const params = safe({ placement: p.placement });
  google('get_directions', params);
  meta('FindLocation', params);
}

/** A visitor followed a link to one of our social pages. */
export function trackSocialClick(p: { network: string; placement: string }): void {
  google('social_click', safe({ network: p.network, placement: p.placement }));
}

/** A visitor pressed a button or link we want counted. `cta` is its fixed name. */
export function trackCta(p: { cta: string; placement: string }): void {
  google('cta_click', safe({ cta: p.cta, placement: p.placement }));
}

/** A visitor started a video, or watched it to the end. */
export function trackVideo(kind: 'start' | 'complete', p: { video_id: string; placement: string }): void {
  google(kind === 'complete' ? 'video_complete' : 'video_start', safe({ video_id: p.video_id, placement: p.placement }));
}

const QUIZ_EVENTS = {
  start: 'quiz_start',
  step: 'quiz_step',
  complete: 'quiz_complete',
  retake: 'quiz_retake',
} as const;

/** Progress through the sleep quiz. Which answers were picked is never reported. */
export function trackQuiz(kind: 'start' | 'step' | 'complete' | 'retake', p?: { step_number?: number }): void {
  const name = QUIZ_EVENTS[kind];
  if (name) google(name, safe({ step_number: p?.step_number }));
}

/** A new email signup. Only for an address that was not already on the list. */
export function trackSignup(p: { method: SignupMethod }): void {
  google('sign_up', safe({ method: p.method }));
}

export type BookingStep =
  | 'view'
  | 'form_start'
  | 'mode_toggle'
  | 'date_pick'
  | 'slot_pick'
  | 'submit'
  | 'error'
  | 'popup_shown'
  | 'popup_dismissed';

const BOOKING_STEPS: ReadonlySet<string> = new Set<BookingStep>([
  'view',
  'form_start',
  'mode_toggle',
  'date_pick',
  'slot_pick',
  'submit',
  'error',
  'popup_shown',
  'popup_dismissed',
]);

const OFFER_PREFIX = 'offer:';

/** One step of a booking form. `surface` says which form; `code` is a fixed error name, never the message shown. */
export function trackBookingStep(
  step: BookingStep,
  p: { surface: BookingSurface; offer?: string; mode?: 'in-person' | 'virtual'; code?: string }
): void {
  if (!BOOKING_STEPS.has(step)) return;
  google(`booking_${step}`, safe({ booking_page: p.surface, offer: p.offer, booking_type: p.mode, error_code: p.code }));
  // Meta hears about one step only, and only on the ad landing pages: someone
  // began the form. `booking_page` is the offer's name, as it has always been
  // sent, so audiences built on it keep working.
  if (step === 'form_start' && typeof p.surface === 'string' && p.surface.startsWith(OFFER_PREFIX)) {
    meta('BookingFormStart', safe({ booking_page: p.offer ?? p.surface.slice(OFFER_PREFIX.length) }), { custom: true });
  }
}

/** A visitor reached a page that does not exist. */
export function trackPageNotFound(): void {
  google('page_not_found');
}
