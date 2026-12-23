'use client';

import { useState, useSyncExternalStore } from 'react';
import { closeDebug, recentEvents, subscribe, type Dest, type SentEvent } from '@/lib/tracker';

/**
 * A small on-page list of the events the site just sent, for checking tracking
 * by eye.
 *
 * Each row is one event: where it went, its name, and which details it carried.
 * Pressing a row shows the values. SiteTracker shows this list only after
 * `?bb_debug=1` was used. On the live site the page head accepts that only
 * from a browser that carries the staff cookie, which a browser gets by signing
 * in to the admin and in no other way. A link alone cannot open the list, on
 * any page, so a customer never sees it.
 *
 * Values are shown as plain text and cut short. They can include words taken
 * from the page address (a campaign name), and a link must not be able to put a
 * long message of its own on the screen.
 */

const VALUE_MAX = 60;

const DEST_LABEL: Record<Dest, string> = { google: 'Google', meta: 'Meta', skipped: 'Not sent' };
const DEST_STYLE: Record<Dest, string> = {
  google: 'bg-blue-100 text-blue-900',
  meta: 'bg-indigo-100 text-indigo-900',
  skipped: 'bg-gray-200 text-gray-800',
};

function shown(value: unknown): string {
  let text: string;
  try {
    text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  } catch {
    text = String(value);
  }
  return text.length > VALUE_MAX ? `${text.slice(0, VALUE_MAX)}…` : text;
}

const NO_EVENTS: readonly SentEvent[] = [];

export default function TrackingDebug() {
  // The sender keeps the last 50 events and hands out a new list whenever one is added.
  const events = useSyncExternalStore(subscribe, recentEvents, () => NO_EVENTS);
  const [open, setOpen] = useState<SentEvent | null>(null);

  return (
    <section
      aria-label="Tracking events"
      data-track-off
      className="fixed left-3 z-[60] flex max-h-[40vh] w-72 max-w-[calc(100vw-1.5rem)] flex-col rounded-xl border border-gray-300 bg-white text-xs text-gray-900 shadow-xl"
      // Above the announcement pill and the compare tray, which are fixed along
      // the bottom of the screen: the pill is centred, so on a phone or a tablet
      // it reaches under this corner, and the list must not cover its link.
      style={{ bottom: 'calc(env(safe-area-inset-bottom, 0px) + 5rem)' }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-gray-200 px-3 py-2">
        <h2 className="font-semibold text-navy">Tracking events ({events.length})</h2>
        <button
          type="button"
          onClick={closeDebug}
          aria-label="Close tracking events"
          className="rounded px-2 py-1 font-semibold text-navy underline hover:bg-gray-100"
        >
          Close
        </button>
      </div>
      {events.length === 0 ? (
        <p className="px-3 py-3 text-gray-700">No events yet</p>
      ) : (
        <ol className="overflow-y-auto" aria-label="Events, oldest first">
          {events.map((event, index) => {
            const keys = Object.keys(event.params);
            const expanded = open === event;
            return (
              <li key={`${event.at}-${index}`} className="border-b border-gray-100 last:border-b-0">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setOpen(expanded ? null : event)}
                  className="flex w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1.5 text-left hover:bg-gray-50"
                >
                  <span className={`rounded px-1.5 py-0.5 font-semibold ${DEST_STYLE[event.dest]}`}>
                    {DEST_LABEL[event.dest]}
                  </span>
                  <span className="font-mono font-semibold">{event.name}</span>
                  <span className="w-full break-words text-gray-700">{keys.length ? keys.join(', ') : 'no details'}</span>
                </button>
                {expanded && keys.length > 0 && (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 bg-gray-50 px-3 py-2 font-mono">
                    {keys.map((key) => (
                      <div key={key} className="contents">
                        <dt className="text-gray-700">{key}</dt>
                        <dd className="break-all">{shown(event.params[key])}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
