import type { BookingSurface, SignupMethod } from './tracking-config';

/**
 * Every thing a visitor does that the site reports, other than shopping (that is
 * lib/track.ts): a call or email click, directions, a social link, a button, a
 * video, the quiz, an email signup, each step of a booking, a page not found.
 *
 * One helper per action, so a page says what happened ("the visitor asked for
 * directions") and this file alone decides what Google and Meta are told. No
 * helper takes free text: only short fixed labels, never something a visitor
 * typed.
 *
 * What this module will do (Step B1 fills it in), by helper, as Google Analytics
 * name / Meta name:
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
 *
 * Step A (foundation): the signatures are final. The helpers do nothing yet, so
 * a page can already call them and nothing new reaches Google or Meta early.
 */

/** Placeholder for every helper until Step B1: takes what it is given and sends nothing. */
function notYet(...given: unknown[]): void {
  void given;
}

/** A visitor pressed a phone, text or email link. `target` is the short name of our number or mailbox, never the number itself. */
export function trackContactClick(p: { method: 'phone' | 'sms' | 'email'; target: string; placement: string }): void {
  notYet('contact_click', p);
}

/** A visitor opened directions to the showroom. */
export function trackDirections(p: { placement: string }): void {
  notYet('get_directions', p);
}

/** A visitor followed a link to one of our social pages. */
export function trackSocialClick(p: { network: string; placement: string }): void {
  notYet('social_click', p);
}

/** A visitor pressed a button or link we want counted. `cta` is its fixed name. */
export function trackCta(p: { cta: string; placement: string }): void {
  notYet('cta_click', p);
}

/** A visitor started a video, or watched it to the end. */
export function trackVideo(kind: 'start' | 'complete', p: { video_id: string; placement: string }): void {
  notYet(`video_${kind}`, p);
}

/** Progress through the sleep quiz. Which answers were picked is never reported. */
export function trackQuiz(kind: 'start' | 'step' | 'complete' | 'retake', p?: { step_number?: number }): void {
  notYet(`quiz_${kind}`, p);
}

/** A new email signup. Only for an address that was not already on the list. */
export function trackSignup(p: { method: SignupMethod }): void {
  notYet('sign_up', p);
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

/** One step of a booking form. `surface` says which form; `code` is a fixed error name, never the message shown. */
export function trackBookingStep(
  step: BookingStep,
  p: { surface: BookingSurface; offer?: string; mode?: 'in-person' | 'virtual'; code?: string }
): void {
  notYet(`booking_${step}`, p);
}

/** A visitor reached a page that does not exist. */
export function trackPageNotFound(): void {
  notYet('page_not_found');
}
