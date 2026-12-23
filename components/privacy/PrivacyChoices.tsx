'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { bbState, setOptOut } from '@/lib/privacy';

/**
 * The visitor's own switch for sharing their activity with Google and Meta.
 *
 * As a `link` it is the "Your privacy choices" line in a footer, which opens a
 * small dialog with the one switch. As a `panel` it is the same switch laid out
 * on the /privacy-choices page.
 *
 * The switch shows what is really happening on this page load, as the page head
 * worked it out (lib/head-snippet.ts). When the browser sends Global Privacy
 * Control, or the visitor is in Europe, sharing is already off and cannot be
 * turned on here, and the switch says why. Turning it saves the choice and
 * reloads the page (lib/privacy.ts `setOptOut`), because only a fresh page can
 * start without the tags.
 */

/** Is sharing on, off by the visitor's own choice, or off for a reason this switch cannot change? */
type Sharing = 'on' | 'off' | 'gpc' | 'europe';

function readSharing(): Sharing {
  const state = bbState();
  if (state.gpc) return 'gpc';
  if (state.consentRegion) return 'europe';
  return state.optedOut ? 'off' : 'on';
}

// The answer is fixed for a page load: changing it reloads the page.
const never = () => () => {};

/** Only the browser knows. The server draws the common case, and the page corrects itself as it starts. */
function useSharing(): Sharing {
  return useSyncExternalStore(never, readSharing, () => 'on');
}

const WHY_OFF: Partial<Record<Sharing, string>> = {
  gpc: "Your browser's Global Privacy Control is on",
  europe: 'Off for visitors in Europe',
};

function Control({ sharing }: { sharing: Sharing }) {
  const [saving, setSaving] = useState(false);
  const labelId = useId();
  const statusId = useId();
  const locked = sharing === 'gpc' || sharing === 'europe';
  // Move at once when pressed; the page reloads a moment later with the saved choice.
  const on = saving ? sharing !== 'on' : sharing === 'on';
  const status = WHY_OFF[sharing] ?? (saving ? 'Saving' : '');

  return (
    <div>
      <div className="flex items-center justify-between gap-4">
        <span id={labelId} className="font-semibold text-navy">
          Share my activity with Google and Meta
        </span>
        <span className="flex flex-shrink-0 items-center gap-2">
          <span aria-hidden="true" className="w-6 text-right text-sm text-gray-700">
            {on ? 'On' : 'Off'}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-labelledby={labelId}
            aria-describedby={statusId}
            disabled={locked || saving}
            onClick={() => {
              setSaving(true);
              // Sharing on means the press is an opt-out, and the other way round.
              void setOptOut(sharing === 'on');
            }}
            className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy disabled:cursor-not-allowed disabled:opacity-60 ${
              on ? 'bg-navy' : 'bg-gray-500'
            }`}
          >
            <span
              aria-hidden="true"
              className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                on ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </span>
      </div>
      <p id={statusId} role="status" className="mt-2 min-h-5 text-sm text-gray-700">
        {status}
      </p>
      <Link href="/privacy-policy" className="mt-3 inline-block text-sm text-navy underline hover:text-gold-dark">
        Privacy policy
      </Link>
    </div>
  );
}

function ChoicesDialog({ sharing, onClose }: { sharing: Sharing; onClose: () => void }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useFocusTrap<HTMLDivElement>(true);
  const titleId = useId();

  // The page behind must not scroll while the dialog is open.
  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, []);

  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [onClose]);

  // While open, nothing outside the dialog can be focused or read by a screen
  // reader (the same way the cart and the booking pop-up do it).
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const others = Array.from(document.body.children).filter(
      (el): el is HTMLElement =>
        el instanceof HTMLElement &&
        el !== root &&
        !el.contains(root) &&
        el.tagName !== 'SCRIPT' &&
        !el.hasAttribute('data-live-region') &&
        !el.hasAttribute('inert')
    );
    others.forEach((el) => el.setAttribute('inert', ''));
    return () => others.forEach((el) => el.removeAttribute('inert'));
  }, []);

  // Drawn at the end of the page, not inside the footer: the footer sits under
  // the sticky header, and the dialog must sit over everything.
  return createPortal(
    <div ref={rootRef} className="fixed inset-0 z-[70] overflow-y-auto" data-track-off>
      {/* The backdrop is a convenience for a mouse or a finger. Keyboard users
          close with Escape or the Close button. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
      <div className="fixed inset-0 bg-navy/40 backdrop-blur-sm" onClick={onClose} />
      <div className="relative flex min-h-full items-center justify-center p-4 pointer-events-none">
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          className="pointer-events-auto relative w-full max-w-md rounded-2xl bg-white p-6 text-left shadow-2xl"
        >
          <button
            type="button"
            onClick={onClose}
            data-autofocus
            aria-label="Close"
            className="absolute right-3 top-3 rounded-full p-2.5 text-navy transition-colors hover:bg-gray-100"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
          <h2 id={titleId} className="mb-5 pr-10 font-serif text-2xl text-navy">
            Your privacy choices
          </h2>
          <Control sharing={sharing} />
        </div>
      </div>
    </div>,
    document.body
  );
}

export default function PrivacyChoices({ variant }: { variant: 'link' | 'panel' }) {
  const sharing = useSharing();
  const [open, setOpen] = useState(false);

  if (variant === 'panel') return <Control sharing={sharing} />;

  return (
    <>
      {/* Takes its size and colour from the footer row it is placed in. */}
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className="cursor-pointer text-left underline-offset-4 hover:underline"
      >
        {sharing === 'gpc' ? 'Your privacy choices: opt-out signal honored' : 'Your privacy choices'}
      </button>
      {open && <ChoicesDialog sharing={sharing} onClose={() => setOpen(false)} />}
    </>
  );
}
