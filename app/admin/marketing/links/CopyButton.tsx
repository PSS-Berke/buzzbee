'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

// A small "Copy" button for a link on the admin pages. Pressing it puts the
// text on the clipboard and the button says "Copied" for two seconds, to the
// eye and to a screen reader alike.

/** For a page not served over https, where the browser's clipboard is switched off. */
function copyTheOldWay(text: string): boolean {
  const box = document.createElement('textarea');
  box.value = text;
  box.setAttribute('readonly', '');
  box.style.position = 'fixed';
  box.style.opacity = '0';
  document.body.appendChild(box);
  box.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  box.remove();
  return ok;
}

export default function CopyButton({
  text,
  what,
  shown,
  disabled = false,
}: {
  /** What lands on the clipboard. */
  text: string;
  /** Read out after "Copy", so two buttons on one page can be told apart: "short link winter-sale". */
  what: string;
  /** Words shown after "Copy", for a place with two copy buttons side by side: "link with tags". Read out before `what`. */
  shown?: string;
  disabled?: boolean;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  async function copy() {
    let ok: boolean;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = copyTheOldWay(text);
    }
    setState(ok ? 'copied' : 'failed');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 2000);
  }

  const word = state === 'copied' ? 'Copied' : state === 'failed' ? 'Not copied' : 'Copy';
  return (
    <>
      <button
        type="button"
        onClick={copy}
        disabled={disabled}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white border border-gray-200 text-navy rounded-full text-xs font-medium hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
      >
        {state === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        <span>{shown ? `${word} ${shown}` : word}</span>
        <span className="sr-only"> {what}</span>
      </button>
      {/* Outside the button, so the announcement is not read as part of its name. */}
      <span role="status" className="sr-only">
        {state === 'copied' ? 'Copied to the clipboard' : state === 'failed' ? 'Could not copy' : ''}
      </span>
    </>
  );
}
