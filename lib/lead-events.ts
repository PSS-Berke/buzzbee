import 'server-only';
import { metaConfigured, sendMeta } from './meta-server';
import { recordSkip, sendOnce } from './send-once';
import { reportSignupWith, type NewSignup } from './signup-steps';

// Tells Meta about a new email signup, as a "Lead", so ads can be judged by the
// signups they bring and not only by clicks.
//
// Why from the server only: Google Analytics already hears about a signup from
// the browser (`sign_up`, lib/events.ts). Meta is told here instead, with the
// email as a hash, which is what lets Meta tie the signup to the ad that was
// clicked. There is no browser copy, so nothing can be counted twice.
//
// Switched on with TRACK_SIGNUP_LEADS=on, and it also needs META_CAPI_TOKEN.
// Without both, nothing is sent and nothing is written. The rules for who is
// reported are in lib/lead-shapes.ts `leadDecision`: never a quiz signup, never
// a visitor who opted out, staff or a robot, never off the live site.
//
// Each signup is sent once (lib/send-once.ts), keyed by its `subscribes` id.
//
// The steps themselves (decide, write down a skip, send once) are in
// lib/signup-steps.ts, where tests run them against a real database. This file
// gives them the owner's switch, the live log of sends and Meta's sender.

/**
 * Report one new signup to Meta, if it may be. Call it after the customer has
 * their answer (inside `after()`), and only for a signup that was just saved
 * for the first time. Never throws.
 */
export async function reportSignup(signup: NewSignup): Promise<void> {
  return reportSignupWith(
    {
      switchedOn: () => process.env.TRACK_SIGNUP_LEADS?.trim() === 'on',
      metaReady: metaConfigured,
      recordSkip,
      sendOnce,
      sendMeta,
    },
    signup
  );
}
