'use client';

import { FormEvent, useEffect, useId, useRef, useState } from 'react';
import { readAttribution } from '@/lib/attribution';
import { optOutNote } from '@/lib/privacy';
import { trackSignup } from '@/lib/events';
import { tidyEmail } from '@/lib/plain-email';
import { signupMethod, type SignupSource } from '@/lib/signup-shapes';

interface Props {
  /** Which form this is. Saved with the signup, and decides the name it is counted under. */
  source: SignupSource;
  buttonLabel?: string;
  placeholder?: string;
  /** layout style — 'inline' for footer-style horizontal, 'stacked' for hero LP */
  layout?: 'inline' | 'stacked';
  /** Where on the page the form sits. Still accepted from the pages that pass it; no longer reported. */
  formPosition?: 'hero' | 'mid-page' | 'footer';
  microcopy?: string;
  successHeading?: string;
  successBody?: string;
}

type Status = 'idle' | 'submitting' | 'success' | 'error';

export default function EmailCaptureForm({
  source,
  buttonLabel = 'Send me the guide',
  placeholder = 'your@email.com',
  layout = 'stacked',
  microcopy = 'We won’t spam you. Unsubscribe anytime.',
  successHeading = 'Check your inbox.',
  successBody = 'Your Sleep Guide is on its way. (Subject line: “Your Busby Sleep Guide.”) If you don’t see it in 5 minutes, peek in spam or support@mybusby.com will sort it out.',
}: Props) {
  const [status, setStatus] = useState<Status>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  // useId keeps label/input association unique even when the same form is
  // mounted twice on one page (e.g. hero + mid-page on the sleep-guide LP)
  const inputId = useId();
  const errorId = `${inputId}-error`;
  const successHeadingRef = useRef<HTMLHeadingElement>(null);

  // Announce success by moving focus to the confirmation heading
  useEffect(() => {
    if (status === 'success') successHeadingRef.current?.focus();
  }, [status]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setStatus('submitting');
    setErrorMsg('');

    const formData = new FormData(e.currentTarget);
    const email = tidyEmail(formData.get('email')?.toString() ?? '');
    const honeypot = (formData.get('bb_check') as string)?.trim();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setStatus('error');
      setErrorMsg('That email doesn’t look right — could you double-check?');
      return;
    }

    const params = new URLSearchParams(window.location.search);
    const payload = {
      email,
      source,
      bb_check: honeypot || undefined,
      utm_source: params.get('utm_source') ?? undefined,
      utm_medium: params.get('utm_medium') ?? undefined,
      utm_campaign: params.get('utm_campaign') ?? undefined,
    };

    try {
      const res = await fetch('/api/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // With where this visitor came from (the ad or link, and the pages
        // they arrived on), saved next to the signup.
        body: JSON.stringify({ ...payload, attribution: readAttribution(), ...optOutNote() }),
      });
      const json = (await res.json()) as { ok: boolean; inserted?: boolean; error?: string };
      if (!json.ok) {
        setStatus('error');
        setErrorMsg(
          json.error ||
            'Something on our end. Try once more, or email newsletter@mybusby.com and we’ll add you manually.'
        );
        return;
      }
      // Counted only when the server says this address is new on this form. A
      // repeat, or a robot caught by the hidden box, gets the same thank-you
      // below and is not counted again.
      const method = signupMethod(source);
      if (json.inserted === true && method) trackSignup({ method });
      setStatus('success');
    } catch {
      setStatus('error');
      setErrorMsg(
        'We couldn’t reach the server. Try once more, or email newsletter@mybusby.com.'
      );
    }
  };

  if (status === 'success') {
    return (
      <div className="text-left" role="status">
        <h3 ref={successHeadingRef} tabIndex={-1} className="text-2xl font-serif text-navy mb-3">
          {successHeading}
        </h3>
        <p className="text-gray-600 leading-relaxed">{successBody}</p>
      </div>
    );
  }

  if (layout === 'inline') {
    return (
      <form
        onSubmit={handleSubmit}
        action="/api/subscribe"
        method="POST"
        className="flex flex-wrap gap-2 w-full md:w-auto"
        noValidate
      >
        <input type="hidden" name="source" value={source} />
        <input
          type="checkbox"
          name="bb_check"
          tabIndex={-1}
          aria-hidden="true"
          style={{ position: 'absolute', left: '-9999px', width: 1, height: 1, opacity: 0 }}
        />
        <label htmlFor={inputId} className="sr-only">
          Email
        </label>
        <input
          id={inputId}
          name="email"
          type="email"
          required
          inputMode="email"
          autoComplete="email"
          placeholder={placeholder}
          aria-invalid={status === 'error' ? true : undefined}
          aria-describedby={status === 'error' ? errorId : undefined}
          className="flex-1 md:w-64 px-4 py-2.5 rounded-full bg-navy-light border border-navy-light text-white placeholder-gray-200 focus:border-gold"
        />
        <button
          type="submit"
          disabled={status === 'submitting'}
          className="bg-gold hover:bg-gold-light disabled:bg-gold/60 text-navy font-semibold px-6 py-2.5 rounded-full transition-colors"
        >
          {status === 'submitting' ? 'Sending…' : buttonLabel}
        </button>
        <span role="status" className="sr-only">
          {status === 'submitting' ? 'Sending…' : ''}
        </span>
        {status === 'error' && (
          <p id={errorId} role="alert" className="w-full text-sm text-red-300">
            {errorMsg}
          </p>
        )}
      </form>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      action="/api/subscribe"
      method="POST"
      className="w-full max-w-md"
      noValidate
    >
      <input type="hidden" name="source" value={source} />
      <input
        type="checkbox"
        name="bb_check"
        tabIndex={-1}
        aria-hidden="true"
        style={{ position: 'absolute', left: '-9999px', width: 1, height: 1, opacity: 0 }}
      />
      <label htmlFor={inputId} className="sr-only">
        Email
      </label>
      <div className="flex flex-col sm:flex-row gap-3 mb-3">
        <input
          id={inputId}
          name="email"
          type="email"
          required
          inputMode="email"
          autoComplete="email"
          placeholder={placeholder}
          aria-invalid={status === 'error' ? true : undefined}
          aria-describedby={status === 'error' ? errorId : undefined}
          className="flex-1 px-5 py-3.5 rounded-full border-2 border-gray-200 bg-white focus:border-gold transition-colors text-base"
        />
        <button
          type="submit"
          disabled={status === 'submitting'}
          className="bg-gold hover:bg-gold-light disabled:bg-gold/60 text-navy font-semibold px-7 py-3.5 rounded-full transition-colors whitespace-nowrap"
        >
          {status === 'submitting' ? 'Sending…' : buttonLabel}
        </button>
      </div>
      <span role="status" className="sr-only">
        {status === 'submitting' ? 'Sending…' : ''}
      </span>
      {status === 'error' && (
        <p id={errorId} role="alert" className="text-sm text-red-600 mb-2">
          {errorMsg}
        </p>
      )}
      <p className="text-xs text-gray-600">{microcopy}</p>
    </form>
  );
}
