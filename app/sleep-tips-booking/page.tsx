import Image from 'next/image';
import { ArrowRight, CalendarCheck, CheckCircle, MapPin, Moon, Phone, Timer, Sun, BedDouble } from 'lucide-react';
import { elmhurstStore, formatAddress } from '@/data/store';
import ReserveForm from '@/components/locations/ReserveForm';
import BookingPageView from '@/components/booking/BookingPageView';

// Sleep Tips Booking: landing page for the boosted Instagram post about a TV in
// the bedroom. The hook is "Want more sleep tips from Robert?" and the next
// step is a free showroom visit. Bookings made here are saved with source
// `sleep-tips-booking` and tagged on /appointment/confirmed (?offer=sleep-tips),
// so the boost's bookings count on their own.

const tips = [
  {
    icon: Timer,
    title: 'Set a sleep timer',
    body: 'If you drift off with the TV on, the light and sound keep going all night. A timer turns it off once you are out.',
  },
  {
    icon: Sun,
    title: 'Dim it after dark',
    body: 'A bright screen late at night makes it harder to wind down. Turn the brightness down or switch on night mode for the last show.',
  },
  {
    icon: BedDouble,
    title: 'Skip the pillow pile',
    body: 'Watching from bed? An adjustable base raises your head and knees so your neck is not propped on pillows, then lowers flat when it is time to sleep.',
  },
];

const visit = [
  {
    title: 'Bring every question',
    body: 'Neck pain, a partner who runs hot, a TV at the foot of the bed. Ask anything about sleep and your setup.',
  },
  {
    title: 'Try it lying down',
    body: 'Raise an adjustable base, lie on every bed you like, and feel the difference for yourself.',
  },
  {
    title: 'The showroom to yourself',
    body: 'We book one visit at a time. No crowd, no rush and no pressure to buy.',
  },
  {
    title: 'Free, with free parking',
    body: 'The visit costs nothing. Park right outside the door on North Avenue in Elmhurst.',
  },
];

export default function SleepTipsBookingPage() {
  return (
    <div className="min-h-screen bg-[#faf8f5]">
      <BookingPageView offer="sleep-tips" />

      {/* Hero: the hook, Robert, one button */}
      <section className="relative bg-navy text-white overflow-hidden">
        <div
          className="absolute top-0 right-0 w-[420px] h-[420px] bg-gold/10 blur-3xl rounded-full -translate-y-1/3 translate-x-1/4"
          aria-hidden="true"
        />
        <div className="relative max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 pt-12 pb-14 md:pt-20 md:pb-20 grid grid-cols-1 lg:grid-cols-[1.15fr_1fr] gap-10 items-center">
          <div>
            <div className="inline-flex items-center gap-2 bg-gold text-navy rounded-full px-4 py-1.5 text-sm font-bold uppercase tracking-wider mb-5">
              <Moon className="w-4 h-4" aria-hidden="true" />
              <span>Sleep tips from Robert</span>
            </div>
            <h1 className="text-4xl sm:text-5xl lg:text-6xl font-serif leading-tight">
              Want more sleep tips from <span className="text-gold">Robert?</span>
            </h1>
            <p className="text-lg md:text-xl text-gray-300 max-w-xl leading-relaxed mt-5">
              Robert Taglianetti has spent more than 25 years making mattresses and helping people
              sleep better. Book a free visit to our Elmhurst showroom and bring every sleep
              question you have.
            </p>
            <div className="mt-8">
              <a
                href="#book"
                className="inline-flex items-center justify-center gap-2 bg-gold text-navy font-semibold rounded-full px-8 py-4 text-lg hover:bg-gold-light transition-colors"
              >
                <CalendarCheck className="w-5 h-5" aria-hidden="true" />
                Book my free visit
                <ArrowRight className="w-5 h-5" aria-hidden="true" />
              </a>
              <p className="text-sm text-gray-400 mt-3">Takes about a minute. No obligation.</p>
            </div>
          </div>

          <div className="relative max-w-sm mx-auto lg:max-w-none w-full">
            <div className="rounded-3xl overflow-hidden border-2 border-gold/30 shadow-2xl aspect-[4/5]">
              <Image
                src="/images/team/robert-taglianetti.jpg"
                alt="Robert Taglianetti, founder of Sleep6 and Busby"
                width={2419}
                height={3226}
                priority
                sizes="(min-width: 1024px) 480px, 90vw"
                className="w-full h-full object-cover object-top"
              />
            </div>
            <div className="absolute -bottom-6 left-4 right-4 sm:left-8 sm:right-auto bg-[#faf8f5] text-navy rounded-2xl shadow-xl border-2 border-gold px-6 py-4">
              <p className="font-serif text-xl leading-tight">Robert Taglianetti</p>
              <p className="text-sm text-gray-600">Founder of Sleep6 and Busby, 25+ years in sleep</p>
            </div>
          </div>
        </div>
      </section>

      {/* The tips from the post */}
      <section className="pt-20 pb-12">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8">
          <h2 className="text-2xl md:text-3xl font-serif text-navy mb-2 text-center">
            A TV in the bedroom? Three quick fixes.
          </h2>
          <p className="text-gray-600 text-center max-w-2xl mx-auto mb-10 leading-relaxed">
            You don&rsquo;t have to give up your shows. A few small changes help the room work for
            sleep too.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {tips.map((t) => (
              <div key={t.title} className="bg-white rounded-2xl p-6 border-2 border-gold/15 shadow-sm">
                <t.icon className="w-7 h-7 text-gold-dark mb-3" aria-hidden="true" />
                <h3 className="font-semibold text-navy text-lg mb-1.5">{t.title}</h3>
                <p className="text-gray-600 text-sm leading-relaxed">{t.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Booking form + what the visit is */}
      <section className="py-14 md:py-20 border-t border-gold/10">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 grid grid-cols-1 lg:grid-cols-2 gap-10 items-start">
          <div id="book" className="scroll-mt-28">
            <h2 className="text-2xl md:text-3xl font-serif text-navy mb-2">
              Get the rest in person
            </h2>
            <p className="text-gray-600 mb-5 leading-relaxed">
              Pick a day and time for your free visit. You&rsquo;ll get a confirmation by email
              straight away and a reminder before you come.
            </p>
            <ReserveForm variant="sleep-tips" />
          </div>

          <div className="lg:sticky lg:top-28 space-y-6">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {visit.map((v) => (
                <div key={v.title} className="bg-white rounded-2xl p-5 border-2 border-gold/15">
                  <CheckCircle className="w-5 h-5 text-gold mb-2" aria-hidden="true" />
                  <p className="font-semibold text-navy mb-1">{v.title}</p>
                  <p className="text-gray-600 text-sm leading-relaxed">{v.body}</p>
                </div>
              ))}
            </div>

            <div className="bg-white rounded-2xl p-6 border-2 border-gold/15 shadow-sm space-y-4">
              <h2 className="text-2xl font-serif text-navy">Where to find us</h2>
              <a
                href={elmhurstStore.mapsLink}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-start gap-3 text-gray-600 hover:text-gold-dark transition-colors"
              >
                <MapPin className="w-5 h-5 text-gold flex-shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {formatAddress(elmhurstStore.address)}
                  <span className="sr-only"> (opens Google Maps in a new tab)</span>
                </span>
              </a>
              <p className="text-gray-600 text-sm">{elmhurstStore.parking}</p>
              <a
                href={`tel:${elmhurstStore.phoneE164}`}
                className="flex items-start gap-3 text-navy font-semibold hover:text-gold-dark transition-colors"
              >
                <Phone className="w-5 h-5 text-gold flex-shrink-0 mt-0.5" aria-hidden="true" />
                <span>Rather book by phone? Call {elmhurstStore.phone}</span>
              </a>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
