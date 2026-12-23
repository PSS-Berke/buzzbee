// The email signup forms: the name each one saves a signup under, and the name
// each one is reported under.
//
// The forms (components/forms/EmailCaptureForm.tsx, components/quiz/
// QuizEmailCapture.tsx) and the route that saves a signup
// (app/api/subscribe/route.ts) both read this file, so the browser and the
// server can never disagree about which form a signup came from.
//
// Safe to load in the browser: it reads nothing and loads nothing else.

import type { SignupMethod } from './tracking-config';

/**
 * The value each form sends as `source`, and the `subscribes` table keeps:
 * the sleep guide page, the newsletter box in the footer, and the end of the quiz.
 */
export const SIGNUP_SOURCES = ['sleep-guide-lp', 'footer-newsletter', 'quiz-result'] as const;

export type SignupSource = (typeof SIGNUP_SOURCES)[number];

const KNOWN = new Set<string>(SIGNUP_SOURCES);

/**
 * The source to save for a signup. `source` arrives from the visitor's browser,
 * so anything that is not one of our forms is saved as "unknown" instead of as
 * whatever text was sent.
 */
export function signupSource(raw: unknown): SignupSource | 'unknown' {
  return typeof raw === 'string' && KNOWN.has(raw) ? (raw as SignupSource) : 'unknown';
}

const METHODS: Record<SignupSource, SignupMethod> = {
  'sleep-guide-lp': 'sleep_guide',
  'footer-newsletter': 'newsletter',
  'quiz-result': 'quiz_result',
};

/**
 * The name a signup is reported under (Google Analytics `sign_up`, parameter
 * `method`), from the source it was saved with. A source that is none of our
 * forms has no name, and is not reported at all.
 */
export function signupMethod(source: unknown): SignupMethod | undefined {
  return typeof source === 'string' && KNOWN.has(source) ? METHODS[source as SignupSource] : undefined;
}
