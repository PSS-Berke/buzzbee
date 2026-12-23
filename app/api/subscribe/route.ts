import { after, NextRequest, NextResponse } from 'next/server';
import { claimWelcome, insertSubscribe } from '@/lib/db';
import { sendUserQuizMatchEmail, sendUserSleepGuideEmail } from '@/lib/email';
import { reportSignup } from '@/lib/lead-events';
import type { SignupBody } from '@/lib/lead-shapes';
import { recordContext } from '@/lib/marketing-db';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import { contextRow, requestContext } from '@/lib/request-context';
import { signupWith, type SignupAnswer } from '@/lib/signup-steps';

export const runtime = 'nodejs';

/**
 * Saves an email signup from the sleep guide page, the newsletter box in the
 * footer, or the end of the quiz, and sends the email that form promised.
 *
 * The answer is `{ ok, inserted }`. `inserted` is true only the first time an
 * address signs up through a form, and that is the only time the browser counts
 * a signup (`sign_up`, lib/events.ts). A repeat, and a robot caught by the
 * hidden box, both get `inserted: false`: the visitor sees the same thank-you
 * and nothing is counted.
 *
 * A form posted without JavaScript is answered with a redirect to the thank-you
 * page instead.
 *
 * Everything in the request comes from the visitor's browser, so every field is
 * checked and trimmed before it is used (lib/lead-shapes.ts).
 *
 * This file only reads the request and writes the response. What happens in
 * between is in lib/signup-steps.ts `signupWith`, which is handed the live
 * database, the email sender and the tracking here. Tests hand it their own,
 * so a whole signup is run for real before it ships.
 */

function isFormPost(req: NextRequest): boolean {
  return (req.headers.get('content-type') ?? '').includes('form');
}

/** What the form sent. Undefined when it cannot be read at all. */
async function readBody(req: NextRequest, formPost: boolean): Promise<SignupBody | undefined> {
  try {
    if (formPost) {
      const form = await req.formData();
      const text = (name: string) => {
        const value = form.get(name);
        return typeof value === 'string' ? value : undefined;
      };
      return {
        email: text('email'),
        source: text('source'),
        utm_source: text('utm_source'),
        utm_medium: text('utm_medium'),
        utm_campaign: text('utm_campaign'),
        bb_check: text('bb_check'),
      };
    }
    const json: unknown = await req.json();
    return json && typeof json === 'object' && !Array.isArray(json) ? (json as SignupBody) : undefined;
  } catch {
    return undefined;
  }
}

/** Send a form posted without JavaScript on to the thank-you page. */
function thanks(req: NextRequest, params: { error?: string; source?: string }): NextResponse {
  const url = new URL('/sleep-guide/thanks', req.url);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return NextResponse.redirect(url, 303);
}

/** The response for what the steps decided. */
function respond(req: NextRequest, answer: SignupAnswer): NextResponse {
  if (answer.kind === 'thanks') return thanks(req, answer.params);
  const headers =
    answer.status === 429 && answer.retryAfterSec !== undefined
      ? { 'Retry-After': String(answer.retryAfterSec) }
      : undefined;
  return NextResponse.json(answer.body, { status: answer.status, headers });
}

export async function POST(req: NextRequest) {
  const formPost = isFormPost(req);
  const body = await readBody(req, formPost);

  const answer = await signupWith(
    {
      rateLimit: () => rateLimit('subscribe', getClientIp(req)),
      context: (sent) => requestContext(req, { attribution: sent.attribution, optedOut: sent.optedOut }),
      insert: insertSubscribe,
      claimWelcome,
      // Counted by inbox, not by visitor: the limit is on what one address can be sent.
      quizEmailAllowed: async (emailCanonical) => (await rateLimit('quizEmail', emailCanonical)).allowed,
      sendQuizMatch: sendUserQuizMatchEmail,
      sendGuide: sendUserSleepGuideEmail,
      // Work the customer does not wait for.
      later: (work) => after(work),
      // Only on the live site under its own name, like a booking and a checkout.
      saveContext: (kind, ref, ctx) => (ctx.live ? recordContext(contextRow(kind, ref, ctx)) : Promise.resolve(false)),
      report: reportSignup,
    },
    { body, formPost }
  );
  return respond(req, answer);
}
