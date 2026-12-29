'use client';

import { FormEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, Store, Video } from 'lucide-react';
import { useHeldComparison } from '@/app/compare/heldComparison';
import { sale, seniorDiscount } from '@/data/sale';
import { bookingDateError, earliestBookingDate, formatSlot, latestBookingDate } from '@/lib/slots';
import { openSlotsForDate } from '@/lib/availability';
import { useBookingFunnel } from '@/hooks/useBookingFunnel';
import { offerSurface } from '@/lib/booking-shapes';
import { comparableProducts } from '@/lib/compare';
import { tidyEmail } from '@/lib/plain-email';
import {
  BOOKING_OFFERS,
  type BookingOffer,
  type ConsultMode,
  SOURCE_IN_PERSON,
  SOURCE_VIRTUAL,
} from '@/lib/consult';

const mattressOptions = [
  'Dream',
  'Slumber',
  'Nod',
  'Doze',
  'Studio 10',
  'Studio 12',
  'Studio Hybrid',
  'Studio Hybrid Firm',
  'Not sure yet',
];

/** The address does not change under a form that is on screen, so there is nothing to listen for. */
const neverChanges = () => () => {};
const tryInAddress = () => new URLSearchParams(window.location.search).get('try') ?? '';

/**
 * The beds the address asks this form to tick: "?try=Dream,Studio%20Hybrid",
 * which is how Compare hands over a comparison that was built there. None
 * while the server draws the page, and none when the address names none.
 */
function useBedsInAddress(): string[] {
  const asked = useSyncExternalStore(neverChanges, tryInAddress, () => '');
  return asked.split(',').filter((m) => mattressOptions.includes(m));
}

/**
 * The beds of a comparison that began on Shop by Feel, under the names this
 * form lists them by ("Busby Dream" is "Dream" here). That list is kept in the
 * page's memory and never put in an address (app/compare/heldComparison.ts),
 * so it is read from there. A bed the form does not list (the crib mattress,
 * Studio Go) is left out.
 */
function bedsHeld(held: string[] | null): string[] {
  if (!held) return [];
  return held
    .map((slug) => comparableProducts.find((p) => p.slug === slug)?.name.replace(/^Busby /, ''))
    .filter((name): name is string => name !== undefined && mattressOptions.includes(name));
}

const MODES: {
  value: ConsultMode;
  label: string;
  blurb: string;
  icon: typeof Store;
}[] = [
  {
    value: 'in-person',
    label: 'Come to the showroom',
    blurb: 'Lie on any bed. The place is yours for the hour.',
    icon: Store,
  },
  {
    value: 'virtual',
    label: 'Talk by video first',
    blurb: 'Fifteen minutes with Rob. No drive, no commitment.',
    icon: Video,
  },
];

// No 'success' state — a booking redirects to /appointment/confirmed, so the
// form stays in 'submitting' until the browser leaves the page.
type Status = 'idle' | 'submitting' | 'error';

// Button text on the booking landing pages.
const OFFER_SUBMIT_LABEL: Record<BookingOffer, string> = {
  senior: seniorDiscount.active ? 'Book my visit with $300 off' : 'Book my private visit',
  sale: sale.active ? 'Book my sale visit' : 'Book my private visit',
  local: 'Book my private visit',
  'studio-go': 'Book my visit',
  'sleep-tips': 'Book my free visit',
};

/**
 * `variant` set to a BookingOffer is the form on that booking landing page
 * (e.g. `variant="senior"` on /senior-booking): showroom visits only, saved
 * with that page's source, and the confirmation page is told (`?offer=`) so it
 * tags the conversion as that page's booking. See BOOKING_OFFERS.
 *
 * `inPopup` is the same standard form inside the home page pop-up. It books
 * exactly the same way; the steps are only reported under the pop-up's own
 * name, so its bookings can be told from those made on /appointment.
 */
export default function ReserveForm({
  variant = 'standard',
  inPopup = false,
}: { variant?: 'standard' | BookingOffer; inPopup?: boolean } = {}) {
  const offer = variant === 'standard' ? undefined : variant;
  const isOffer = offer !== undefined;
  const offerSource = offer ? BOOKING_OFFERS[offer].source : undefined;
  // Each step of the form is reported (hooks/useBookingFunnel.ts). The pop-up
  // reports being shown itself, so its form does not report a view as well.
  const funnel = useBookingFunnel(offer ? offerSurface(offer) : inPopup ? 'home_popup' : 'appointment', {
    offer,
    countView: !inPopup,
  });
  // In-person is the default: the showroom is the thing we actually have, and
  // walking in is what has produced sales. Video is the lower-friction fallback
  // for someone who won't commit to a drive.
  const [mode, setMode] = useState<ConsultMode>('in-person');
  const isVirtual = mode === 'virtual';
  const [status, setStatus] = useState<Status>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  // The raw value of the date input. `date` is that value only once it's a
  // bookable day, so an out-of-range pick never loads times or submits.
  const [dateInput, setDateInput] = useState('');
  const dateError = dateInput ? bookingDateError(dateInput) : null;
  const date = dateError ? '' : dateInput;
  const [slot, setSlot] = useState('');
  const [bookedSlots, setBookedSlots] = useState<string[]>([]);
  const [availabilityState, setAvailabilityState] = useState<'idle' | 'loading' | 'error'>('idle');
  // Mattresses to try. The visitor who comes from Compare finds its beds ticked
  // already: the ones named in the address (?try=Dream,Studio%20Hybrid), or,
  // when the address names none, the ones of a comparison that began on Shop
  // by Feel, which is only ever in the page's memory.
  //
  // That second list follows from what the visitor said about their body. It
  // is used for the ticks on screen and nothing else: it is not copied into an
  // address, an event or the browser's storage. The booking itself carries
  // whatever is ticked when the visitor sends the form, as it always has.
  //
  // Only the form on /appointment reads it, which is where Compare's "Try
  // these in the showroom" leads. The list stays in memory for as long as the
  // visitor moves about the site without a full page load, and the home page's
  // pop-up or a landing page's form, opened later, must not come up with beds
  // ticked that nobody asked that form to tick. A visitor who reaches
  // /appointment another way while the list is held (the header's link, say)
  // does find them ticked: it is the page they would have been sent to, the
  // beds are the ones they were just comparing, and every tick is in plain sight.
  const inAddress = useBedsInAddress();
  const held = useHeldComparison();
  const fromShopByFeel = variant === 'standard' && !inPopup ? bedsHeld(held) : [];
  const arrivedWith = inAddress.length ? inAddress : fromShopByFeel;
  // The visitor's own ticks, from the first box they touch. Null until then.
  const [ownTicks, setOwnTicks] = useState<string[] | null>(null);
  const toTry = ownTicks ?? arrivedWith;

  const fetchAvailability = async (forDate: string) => {
    if (!forDate) {
      setBookedSlots([]);
      setAvailabilityState('idle');
      return;
    }
    setAvailabilityState('loading');
    try {
      const res = await fetch(`/api/availability?date=${encodeURIComponent(forDate)}`);
      const json = (await res.json()) as { ok: boolean; booked?: string[] };
      if (json.ok && json.booked) {
        setBookedSlots(json.booked);
        setAvailabilityState('idle');
      } else {
        setBookedSlots([]);
        setAvailabilityState('error');
      }
    } catch {
      setBookedSlots([]);
      setAvailabilityState('error');
    }
  };

  useEffect(() => {
    // Refetch availability and clear the chosen slot whenever the date changes
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchAvailability(date);
    setSlot('');
  }, [date]);

  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    email?: string;
    phone?: string;
  }>({});
  const nameInputRef = useRef<HTMLInputElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const phoneInputRef = useRef<HTMLInputElement>(null);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);

    const name = data.get('name')?.toString().trim() || '';
    const email = tidyEmail(data.get('email')?.toString() ?? '');
    const phone = data.get('phone')?.toString().trim() || '';
    const errors: { name?: string; email?: string; phone?: string } = {};
    if (!name) errors.name = 'Please enter your name.';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errors.email = 'Please enter a valid email address.';
    }
    // Mirrors normalizePhone() on the server — 10 NANP digits, optional +1.
    const phoneDigits = phone.replace(/\D/g, '');
    const phoneNational =
      phoneDigits.length === 11 && phoneDigits.startsWith('1') ? phoneDigits.slice(1) : phoneDigits;
    if (!phone) {
      errors.phone = 'Please enter a phone number.';
    } else if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(phoneNational)) {
      errors.phone = 'Please enter a valid 10-digit US phone number.';
    }
    setFieldErrors(errors);
    if (errors.name || errors.email || errors.phone) {
      funnel.failed('validation', mode);
      (errors.name ? nameInputRef : errors.email ? emailInputRef : phoneInputRef).current?.focus();
      return;
    }

    setStatus('submitting');
    setErrorMsg('');

    const payload = {
      name,
      email,
      phone,
      date,
      timeSlot: slot,
      mattresses: toTry,
      notes: data.get('notes')?.toString() || '',
      bb_check: data.get('bb_check')?.toString() || '',
      source: offerSource ?? (isVirtual ? SOURCE_VIRTUAL : SOURCE_IN_PERSON),
    };

    // Where the visitor came from and the form's own key are added on the way
    // out (lib/booking-client.ts).
    const result = await funnel.send(payload, mode);
    if (result.kind === 'unreachable') {
      setStatus('error');
      setErrorMsg('We couldn’t reach the server. Try once more, or email showroom@mybusby.com.');
      return;
    }
    if (result.kind === 'refused') {
      const taken = result.code === 'slot_taken';
      if (taken) {
        // Someone grabbed the slot between page-load and submit. Refresh
        // availability so the picker greys it out, and prompt user to retry.
        await fetchAvailability(date);
        setSlot('');
      }
      setStatus('error');
      setErrorMsg(
        taken
          ? 'That time was just taken by someone else — your selection was cleared, please pick another slot.'
          : result.error ||
              'Something went wrong on our end. Try once more, or email showroom@mybusby.com.'
      );
      return;
    }
    // Saved. The confirmation page takes it from here, and does the counting.
    funnel.confirm(result.reply, { date: payload.date, slot: payload.timeSlot, mode });
  };

  const canSubmit =
    status !== 'submitting' && date !== '' && slot !== '' && availabilityState !== 'loading';

  // Slots the showroom is open for on the chosen date (schedule layer). Booked
  // slots below are then greyed out of this set.
  const openSlots = date ? openSlotsForDate(date) : [];

  return (
    <form
      onSubmit={handleSubmit}
      action="/api/reserve"
      method="POST"
      className="bg-white rounded-2xl p-6 md:p-8 border-2 border-gold/15 shadow-sm space-y-5"
      aria-live="polite"
      noValidate
      onFocusCapture={funnel.start}
      onChangeCapture={funnel.start}
    >
      <input
        type="hidden"
        name="source"
        value={offerSource ?? (isVirtual ? SOURCE_VIRTUAL : SOURCE_IN_PERSON)}
      />
      <input
        type="checkbox"
        name="bb_check"
        tabIndex={-1}
        aria-hidden="true"
        style={{ position: 'absolute', left: '-9999px', width: 1, height: 1, opacity: 0 }}
      />

      {!isOffer && (
      <fieldset>
        <legend className="block text-sm font-medium text-navy mb-2">
          How would you like to do this?
        </legend>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {MODES.map((m) => {
            const selected = mode === m.value;
            return (
              <button
                key={m.value}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  if (m.value !== mode) funnel.modeToggled(m.value);
                  setMode(m.value);
                }}
                className={[
                  'min-h-11 text-left rounded-xl border-2 px-4 py-3 transition-colors',
                  selected
                    ? 'border-navy bg-navy/[0.03]'
                    : 'border-gray-200 hover:border-navy/40',
                ].join(' ')}
              >
                <span className="flex items-center gap-2 text-sm font-semibold text-navy">
                  <m.icon className="w-4 h-4 text-gold-dark" aria-hidden="true" />
                  {m.label}
                </span>
                <span className="mt-1 block text-xs leading-relaxed text-gray-600">{m.blurb}</span>
              </button>
            );
          })}
        </div>
      </fieldset>
      )}

      {isVirtual && (
        <p className="text-xs leading-relaxed text-gray-600">
          Rob will email you a link to join before your call. If you decide you want to feel the
          beds afterwards, you can book a visit then.
        </p>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        <label className="block">
          <span className="block text-sm font-medium text-navy mb-1.5">Name</span>
          <input
            ref={nameInputRef}
            name="name"
            type="text"
            required
            autoComplete="name"
            aria-invalid={fieldErrors.name ? true : undefined}
            aria-describedby={fieldErrors.name ? 'reserve-name-error' : undefined}
            className="w-full px-4 py-3 border-2 border-gray-200 rounded-xl focus:border-gold transition-colors"
          />
          {fieldErrors.name && (
            <p id="reserve-name-error" className="mt-1.5 text-sm text-red-600">
              {fieldErrors.name}
            </p>
          )}
        </label>
        <label className="block">
          <span className="block text-sm font-medium text-navy mb-1.5">Email</span>
          <input
            ref={emailInputRef}
            name="email"
            type="email"
            required
            inputMode="email"
            autoComplete="email"
            aria-invalid={fieldErrors.email ? true : undefined}
            aria-describedby={fieldErrors.email ? 'reserve-email-error' : undefined}
            className="w-full px-4 py-3 border-2 border-gray-200 rounded-xl focus:border-gold transition-colors"
          />
          {fieldErrors.email && (
            <p id="reserve-email-error" className="mt-1.5 text-sm text-red-600">
              {fieldErrors.email}
            </p>
          )}
        </label>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        <label className="block">
          <span className="block text-sm font-medium text-navy mb-1.5">Phone</span>
          <input
            ref={phoneInputRef}
            name="phone"
            type="tel"
            required
            inputMode="tel"
            autoComplete="tel"
            placeholder="(630) 555-0142"
            aria-invalid={fieldErrors.phone ? true : undefined}
            aria-describedby={fieldErrors.phone ? 'reserve-phone-error' : undefined}
            className="w-full px-4 py-3 border-2 border-gray-200 rounded-xl focus:border-gold transition-colors"
          />
          {fieldErrors.phone && (
            <p id="reserve-phone-error" className="mt-1.5 text-sm text-red-600">
              {fieldErrors.phone}
            </p>
          )}
        </label>
        <label className="block min-w-0">
          <span className="block text-sm font-medium text-navy mb-1.5">Preferred date</span>
          <input
            name="date"
            type="date"
            required
            min={earliestBookingDate()}
            max={latestBookingDate()}
            value={dateInput}
            onChange={(e) => {
              const picked = e.target.value;
              setDateInput(picked);
              if (picked && !bookingDateError(picked)) funnel.datePicked(picked);
            }}
            aria-invalid={dateError ? true : undefined}
            aria-describedby={dateError ? 'reserve-date-error' : undefined}
            className="date-input w-full px-4 py-3 border-2 border-gray-200 rounded-xl focus:border-gold transition-colors"
          />
        </label>
      </div>

      <fieldset>
        <legend className="block text-sm font-medium text-navy mb-2">Pick a time</legend>
        {dateError && (
          <p id="reserve-date-error" role="alert" className="text-sm text-red-600">
            {dateError}
          </p>
        )}
        {!dateInput && (
          <p className="text-sm text-gray-600">Choose a date above to see available times.</p>
        )}
        {date && availabilityState === 'loading' && (
          <p className="text-sm text-gray-600">Loading times…</p>
        )}
        {date && availabilityState === 'error' && openSlots.length > 0 && (
          <p className="text-sm text-red-600">
            Couldn’t load availability. Pick a time anyway and we’ll confirm by email if there’s a clash.
          </p>
        )}
        {date && availabilityState !== 'loading' && openSlots.length === 0 && (
          <p className="text-sm text-gray-600">
            No appointment times are available on this date. Please choose another day.
          </p>
        )}
        {date && openSlots.length > 0 && (
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2">
            {openSlots.map((s) => {
              const taken = bookedSlots.includes(s);
              const selected = slot === s;
              return (
                <button
                  key={s}
                  type="button"
                  disabled={taken}
                  aria-pressed={selected}
                  onClick={() => {
                    funnel.slotPicked(date, s);
                    setSlot(s);
                  }}
                  className={[
                    'min-h-11 px-3 py-2.5 rounded-full border-2 text-sm transition-colors',
                    taken
                      ? 'border-gray-100 bg-gray-50 text-gray-300 line-through cursor-not-allowed'
                      : selected
                        ? 'bg-navy border-navy text-white'
                        : 'border-gray-200 text-gray-700 hover:border-navy',
                  ].join(' ')}
                >
                  {formatSlot(s)}
                </button>
              );
            })}
          </div>
        )}
      </fieldset>

      <fieldset>
        <legend className="block text-sm font-medium text-navy mb-2">
          {isVirtual ? 'Mattresses you’d like to talk through' : 'Mattresses you’d like to try'}
        </legend>
        <div className="flex flex-wrap gap-2">
          {mattressOptions.map((m) => (
            <label
              key={m}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 px-4 py-2.5 rounded-full border-2 border-gray-200 text-sm text-gray-700 transition-colors has-[:checked]:border-gold has-[:checked]:bg-gold has-[:checked]:text-navy has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-navy has-[:focus-visible]:ring-offset-2"
            >
              <input
                type="checkbox"
                name="mattresses"
                value={m}
                checked={toTry.includes(m)}
                onChange={(e) => {
                  const { checked } = e.target;
                  setOwnTicks((own) => {
                    const ticked = own ?? arrivedWith;
                    return checked ? [...ticked, m] : ticked.filter((x) => x !== m);
                  });
                }}
                className="peer sr-only"
              />
              <Check className="hidden w-4 h-4 peer-checked:inline-block" aria-hidden="true" />
              {m}
            </label>
          ))}
        </div>
      </fieldset>

      <label className="block">
        <span className="block text-sm font-medium text-navy mb-1.5">
          Anything we should know? <span className="text-gray-600 font-normal">(optional)</span>
        </span>
        <textarea
          name="notes"
          rows={3}
          placeholder="e.g., side sleeper with shoulder pain"
          className="w-full px-4 py-3 border-2 border-gray-200 rounded-xl focus:border-gold transition-colors resize-none"
        />
      </label>

      {status === 'error' && (
        <p
          className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl p-3"
          role="alert"
        >
          {errorMsg}
        </p>
      )}

      <button
        type="submit"
        disabled={!canSubmit}
        className="w-full bg-gold hover:bg-gold-light disabled:bg-gold/60 disabled:cursor-not-allowed text-navy font-semibold px-8 py-4 rounded-full transition-colors"
      >
        {status === 'submitting'
          ? 'Sending…'
          : !date
            ? 'Pick a date first'
            : !slot
              ? 'Pick a time'
              : offer
                ? OFFER_SUBMIT_LABEL[offer]
                : isVirtual
                  ? 'Book my video call'
                  : 'Reserve my visit'}
      </button>
    </form>
  );
}
