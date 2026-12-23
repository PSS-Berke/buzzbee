import type { Metadata } from 'next';
import PrivacyChoices from '@/components/privacy/PrivacyChoices';

export const metadata: Metadata = {
  title: 'Your privacy choices | Busby',
  description: 'Choose whether Busby shares your activity on this site with Google and Meta.',
  alternates: { canonical: '/privacy-choices' },
};

/**
 * The opt-out switch on a page of its own, so it has an address that the
 * privacy policy and an email can link to. The same switch opens from "Your
 * privacy choices" in every footer.
 */
export default function PrivacyChoicesPage() {
  return (
    <div className="min-h-screen bg-[#faf8f5]">
      <div className="max-w-xl mx-auto px-4 sm:px-6 lg:px-8 pt-10 pb-20">
        <h1 className="text-3xl md:text-4xl font-serif text-navy mb-8">Your privacy choices</h1>
        <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
          <PrivacyChoices variant="panel" />
        </div>
      </div>
    </div>
  );
}
