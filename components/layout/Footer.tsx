'use client';

import { Fragment } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import Image from 'next/image';
import { Phone, Mail, Facebook, Twitter, Instagram, MapPin, Clock, ArrowRight } from 'lucide-react';
import EmailCaptureForm from '@/components/forms/EmailCaptureForm';
import PrivacyChoices from '@/components/privacy/PrivacyChoices';
import { elmhurstStore, formatAddress } from '@/data/store';

const shopLinks = [
  { name: 'All Mattresses', href: '/products' },
  { name: 'Artisan Collection', href: '/shop/mattresses' },
  { name: 'Studio Collection', href: '/studio' },
  { name: 'Shop by Feel', href: '/shop-by-feel' },
  { name: 'Compare Mattresses', href: '/compare' },
];

const companyLinks = [
  { name: 'About Us', href: '/about' },
  { name: 'Sleep Quiz', href: '/quiz' },
  { name: 'Press', href: '/press' },
  { name: 'Warranty', href: '/warranty' },
  { name: 'Terms & Conditions', href: '/terms' },
  { name: 'Privacy Policy', href: '/privacy-policy' },
  { name: 'Accessibility', href: '/accessibility' },
];

export default function Footer() {
  const pathname = usePathname();
  if (pathname?.startsWith('/sleep-guide') || pathname === '/linkinbio') {
    return null;
  }
  return (
    <footer className="bg-navy text-white relative z-10">
      {/* Main footer */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-2 pb-12">
        <div className="grid grid-cols-1 md:grid-cols-5 gap-6 md:gap-10">
          {/* Brand block */}
          <div className="md:col-span-2">
            <Link href="/" className="inline-block mb-4">
              <Image
                src="/4.svg"
                alt="Busby - American Made Mattresses"
                width={200}
                height={200}
                unoptimized
                className="h-20 w-auto"
              />
            </Link>
            <p className="text-gray-300 text-sm mb-6">
              Better sleep changes everything.
            </p>
            <div className="space-y-3">
              <a
                href="tel:18448861640"
                className="flex items-center gap-2 text-gray-300 hover:text-gold transition-colors text-sm"
              >
                <Phone className="w-4 h-4" />
                <span>(844) 886-1640</span>
              </a>
              <a
                href="mailto:wholesale@mybusby.com"
                className="flex items-center gap-2 text-gray-300 hover:text-gold transition-colors text-sm"
              >
                <Mail className="w-4 h-4" />
                <span>wholesale@mybusby.com</span>
              </a>
              <a
                href="mailto:press@mybusby.com"
                className="flex items-center gap-2 text-gray-300 hover:text-gold transition-colors text-sm"
              >
                <Mail className="w-4 h-4" />
                <span>press@mybusby.com</span>
              </a>
              <a
                href="mailto:support@mybusby.com"
                className="flex items-center gap-2 text-gray-300 hover:text-gold transition-colors text-sm"
              >
                <Mail className="w-4 h-4" />
                <span>support@mybusby.com</span>
              </a>
            </div>
            <div className="flex items-center gap-2 mt-4">
              <a
                href="https://www.facebook.com/mybusby"
                target="_blank"
                rel="noopener noreferrer"
                className="p-2 text-gray-300 hover:text-gold transition-colors"
                aria-label="Facebook (opens in new tab)"
              >
                <Facebook className="w-5 h-5" />
              </a>
              <a
                href="https://x.com/Sleep6Mattress"
                target="_blank"
                rel="noopener noreferrer"
                className="p-2 text-gray-300 hover:text-gold transition-colors"
                aria-label="X (Twitter) (opens in new tab)"
              >
                <Twitter className="w-5 h-5" />
              </a>
              <a
                href="https://www.instagram.com/my_busby"
                target="_blank"
                rel="noopener noreferrer"
                className="p-2 text-gray-300 hover:text-gold transition-colors"
                aria-label="Instagram (opens in new tab)"
              >
                <Instagram className="w-5 h-5" />
              </a>
            </div>
          </div>

          {/* Shop links */}
          <nav aria-label="Footer – Shop" className="pt-0 md:pt-16">
            <h2 className="font-semibold mb-4 text-sm uppercase tracking-wider text-gray-400">Shop</h2>
            <ul className="space-y-2">
              {shopLinks.map((link) => (
                <li key={link.name}>
                  <Link
                    href={link.href}
                    className="text-gray-300 hover:text-gold text-sm transition-colors"
                  >
                    {link.name}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>

          {/* Visit Us */}
          <div className="pt-0 md:pt-16">
            <h2 className="font-semibold mb-4 text-sm uppercase tracking-wider text-gray-400">Visit Us</h2>
            <p className="font-semibold text-white text-sm mb-2">{elmhurstStore.shortName}</p>
            <address className="not-italic text-gray-300 text-sm space-y-2 mb-3">
              <a
                href={elmhurstStore.mapsLink}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-start gap-2 hover:text-gold transition-colors"
              >
                <MapPin className="w-4 h-4 flex-shrink-0 mt-0.5" />
                <span>
                  {formatAddress(elmhurstStore.address)}
                  <span className="sr-only"> (opens Google Maps in a new tab)</span>
                </span>
              </a>
              <div className="flex items-start gap-2">
                <Clock className="w-4 h-4 flex-shrink-0 mt-0.5" />
                <span>{elmhurstStore.hours}</span>
              </div>
            </address>
            <Link
              href="/locations"
              className="inline-flex items-center gap-1 text-sm text-gold hover:text-gold-light transition-colors"
            >
              Find a Showroom
              <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>

          {/* Company links */}
          <nav aria-label="Footer – Company" className="pt-0 md:pt-16">
            <h2 className="font-semibold mb-4 text-sm uppercase tracking-wider text-gray-400">Company</h2>
            <ul className="space-y-2">
              {companyLinks.map((link) => (
                <Fragment key={link.name}>
                  <li>
                    <Link
                      href={link.href}
                      className="text-gray-300 hover:text-gold text-sm transition-colors"
                    >
                      {link.name}
                    </Link>
                  </li>
                  {/* The opt-out switch sits with the policy it belongs to. */}
                  {link.href === '/privacy-policy' && (
                    <li>
                      <span className="text-gray-300 hover:text-gold text-sm transition-colors">
                        <PrivacyChoices variant="link" />
                      </span>
                    </li>
                  )}
                </Fragment>
              ))}
            </ul>
          </nav>
        </div>
      </div>

      {/* Newsletter */}
      <div className="border-t border-navy-light">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
          <div className="flex flex-col md:flex-row items-center justify-between gap-6">
            <div>
              <h2 className="font-semibold text-lg">Sleep tips, early access, showroom invites.</h2>
              <p className="text-gray-300 text-sm">About two emails a month. Unsubscribe in one click.</p>
            </div>
            <EmailCaptureForm
              source="footer-newsletter"
              layout="inline"
              buttonLabel="Subscribe"
              placeholder="Enter your email"
              formPosition="footer"
            />
          </div>
        </div>
      </div>

      {/* Bottom bar */}
      <div className="border-t border-navy-light">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
          <p className="text-sm text-gray-400 text-center md:text-left">
            &copy; {new Date().getFullYear()} Busby. All rights reserved.
          </p>
        </div>
      </div>
    </footer>
  );
}
