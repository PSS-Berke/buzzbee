import { after, NextRequest, NextResponse } from 'next/server';
import { claimWelcome, insertSubscribe } from '@/lib/db';
import { sendUserQuizMatchEmail, sendUserSleepGuideEmail } from '@/lib/email';
import { reportSignup } from '@/lib/lead-events';
import { honeypotTripped, quizMatch, signupEmail, signupTags, type SignupBody } from '@/lib/lead-shapes';
import { recordContext } from '@/lib/marketing-db';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import { contextRow, requestContext, type RequestContext } from '@/lib/request-context';
import { signupMethod, signupSource } from '@/lib/signup-shapes';
import { canonicalizeEmail } from '@/lib/submissions';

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

/** Who sent this request and where they came from. Undefined if it cannot be read: a signup must not fail over it. */
function readContext(req: NextRequest, body: SignupBody): RequestContext | undefined {
  try {
    return requestContext(req, { attribution: body.attribution });
  } catch (err) {
    console.error('[subscribe] could not read the request context', err instanceof Error ? err.name : 'error');
    return undefined;
  }
}

function thanks(req: NextRequest, params: Record<string, string> = {}): NextResponse {
  const url = new URL('/sleep-guide/thanks', req.url);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return NextResponse.redirect(url, 303);
}

export async function POST(req: NextRequest) {
  const formPost = isFormPost(req);
  const body = await readBody(req, formPost);

  // Honeypot: a robot filled the hidden field. Pretend success, do nothing.
  // `inserted: false` so the page counts no signup for it.
  if (honeypotTripped(body?.bb_check)) {
    if (formPost) return thanks(req);
    return NextResponse.json({ ok: true, inserted: false });
  }

  const rl = await rateLimit('subscribe', getClientIp(req));
  if (!rl.allowed) {
    if (formPost) return thanks(req, { error: 'rate' });
    return NextResponse.json(
      { ok: false, error: 'Too many requests. Please wait a bit and try again.' },
      { status: 429, headers: { 'Retry-After': String(rl.resetSec) } }
    );
  }

  const email = signupEmail(body?.email);
  if (!body || !email) {
    if (formPost) return thanks(req, { error: 'email' });
    return NextResponse.json(
      { ok: false, error: 'Please enter a valid email address.' },
      { status: 400 }
    );
  }

  // One of our three forms, or "unknown". Never the text that was sent.
  const source = signupSource(body.source);

  // Decided before the insert, because it changes whether we consume this
  // inbox's once-ever guide welcome. Only the quiz form can ask for a match,
  // and only for a bed and a firmness the quiz could have given. Anything else
  // is an ordinary signup.
  const quiz = source === 'quiz-result' ? quizMatch(body.quiz) : undefined;

  const ctx = readContext(req, body);
  const tags = signupTags(body, ctx?.credited);

  let inserted = false;
  let shouldWelcome = false;
  try {
    const saved = await insertSubscribe({ email, source, ...tags });
    inserted = saved.inserted;

    // Where this signup came from, saved next to it, and the report to Meta if
    // that is switched on. Both wait until the customer has their answer, and
    // only a new signup has either: a repeat was saved and counted the first time.
    if (saved.inserted && saved.id !== null && ctx) {
      const id = saved.id;
      after(async () => {
        try {
          await Promise.all([
            recordContext(contextRow('signup', String(id), ctx)),
            reportSignup({ ctx, id, email, method: signupMethod(source) }),
          ]);
        } catch (err) {
          console.error('[subscribe] signup tracking failed', err instanceof Error ? err.name : 'error');
        }
      });
    }

    // Atomically claim the once-ever welcome for this inbox (canonical form, so
    // source rotation and gmail aliases can't re-trigger it). Race-proof: only
    // the first caller for a brand-new address gets `true`.
    // Skipped for quiz signups: they get their match instead of the guide, so
    // burning the claim here would silently deny them the guide later.
    if (!quiz) {
      shouldWelcome = await claimWelcome(canonicalizeEmail(email));
    }
  } catch (err) {
    console.error('[subscribe] db insert failed', err);
    if (formPost) return thanks(req, { error: 'server' });
    return NextResponse.json(
      { ok: false, error: 'Something on our end. Try again in a moment.' },
      { status: 500 }
    );
  }

  // A quiz signup gets the thing it was promised, their match, not the generic
  // guide. It is NOT gated on `shouldWelcome`: someone who took the quiz twice
  // asked for their result twice. The once-ever guide welcome is deliberately
  // left unclaimed here, so a quiz taker can still request the guide later and
  // actually receive it.
  if (quiz) {
    await sendUserQuizMatchEmail({ email, ...quiz }).catch((err) =>
      console.error('[subscribe] quiz match email failed', err)
    );
  } else if (shouldWelcome) {
    // Welcome email fires at most once per inbox, ever. Failures are logged, not fatal.
    await sendUserSleepGuideEmail(email).catch((err) =>
      console.error('[subscribe] user email failed', err)
    );
  }

  if (formPost) return thanks(req, { source });

  return NextResponse.json({ ok: true, inserted });
}
