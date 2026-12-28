import type { Metadata, Viewport } from "next";
import { SITE_URL } from "@/lib/site";
import { elmhurstStore } from "@/data/store";
import localFont from "next/font/local";
import "./globals.css";
import Header from "@/components/layout/Header";
import Footer from "@/components/layout/Footer";
import AnnouncementBar from "@/components/layout/AnnouncementBar";
import { CartProvider } from "@/contexts/CartContext";
import CartDrawer from "@/components/cart/CartDrawer";
import ScrollToTop from "@/components/layout/ScrollToTop";
import { Analytics } from "@vercel/analytics/next";
import SiteTracker from "@/components/analytics/SiteTracker";
import { headSnippet } from "@/lib/head-snippet";

// The three typefaces, served from this repository (app/fonts) and not fetched
// from Google Fonts while the site is being built. Google now and then answers
// with font addresses this version of Next cannot read, and the whole build
// failed whenever it did. These are the same files Google served, Latin letters
// only, which covers everything the site says.
const lato = localFont({
  variable: "--font-lato",
  src: [
    { path: "./fonts/lato-300.woff2", weight: "300", style: "normal" },
    { path: "./fonts/lato-400.woff2", weight: "400", style: "normal" },
    { path: "./fonts/lato-700.woff2", weight: "700", style: "normal" },
    { path: "./fonts/lato-900.woff2", weight: "900", style: "normal" },
  ],
  display: "swap",
  adjustFontFallback: "Arial",
});

// One file holds every weight of these two. Each weight the site uses is
// listed on its own, as before, so the weights in between still round to the
// same one.
const josefinSans = localFont({
  variable: "--font-josefin",
  src: [
    { path: "./fonts/josefin-sans.woff2", weight: "300", style: "normal" },
    { path: "./fonts/josefin-sans.woff2", weight: "400", style: "normal" },
    { path: "./fonts/josefin-sans.woff2", weight: "600", style: "normal" },
    { path: "./fonts/josefin-sans.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  // The stand-in shown for the instant before this font arrives is sized in
  // app/globals.css ("Josefin Sans Fallback"). Left to itself Next would size
  // it from the file's thinnest weight and the text would jump when the real
  // font swaps in.
  adjustFontFallback: false,
  fallback: ["Josefin Sans Fallback"],
});

const playfairDisplay = localFont({
  variable: "--font-playfair",
  src: [
    { path: "./fonts/playfair-display.woff2", weight: "400", style: "normal" },
    { path: "./fonts/playfair-display.woff2", weight: "500", style: "normal" },
    { path: "./fonts/playfair-display.woff2", weight: "600", style: "normal" },
    { path: "./fonts/playfair-display.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  adjustFontFallback: "Times New Roman",
});

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
};

export const metadata: Metadata = {
  title: "Busby | American-Made Mattresses | Premium Sleep",
  description:
    "Discover Busby - premium mattresses handcrafted in the USA with 25+ years of expertise. The perfect night's sleep. Free delivery, financing available, 10-year warranty.",
  keywords: [
    "American made mattress",
    "USA mattress",
    "direct to consumer mattress",
    "handcrafted mattress",
    "luxury mattress",
  ],
  metadataBase: new URL(SITE_URL),
  alternates: {
    canonical: "/",
  },
  openGraph: {
    type: "website",
    siteName: "Busby",
    title: "Busby | American-Made Mattresses | Premium Sleep",
    description:
      "Premium mattresses handcrafted in the USA with 25+ years of expertise. Free delivery, financing available, 10-year warranty.",
    url: SITE_URL,
  },
  twitter: {
    card: "summary_large_image",
    title: "Busby | American-Made Mattresses | Premium Sleep",
    description:
      "Premium mattresses handcrafted in the USA with 25+ years of expertise. Free delivery, financing available, 10-year warranty.",
  },
};

const organizationSchema = {
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: 'Busby',
  url: SITE_URL,
  logo: `${SITE_URL}/logo-busby-footer.svg`,
  description: 'Premium American-made mattresses handcrafted with 25+ years of expertise.',
  telephone: elmhurstStore.phoneE164,
  contactPoint: {
    '@type': 'ContactPoint',
    telephone: elmhurstStore.phoneE164,
    contactType: 'customer service',
    areaServed: 'US',
    availableLanguage: 'English',
  },
  sameAs: [
    'https://www.facebook.com/mybusby',
    'https://www.instagram.com/my_busby',
    'https://x.com/Sleep6Mattress',
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <head>
        {/* Works out who may be tracked, then loads the Google and Meta tags
            only for them. Plain script text, so every page stays static. */}
        <script dangerouslySetInnerHTML={{ __html: headSnippet() }} />
      </head>
      <body className={`${lato.variable} ${josefinSans.variable} ${playfairDisplay.variable} antialiased`}>
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-full focus:bg-navy focus:px-5 focus:py-3 focus:font-semibold focus:text-white focus:shadow-lg"
        >
          Skip to main content
        </a>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationSchema) }}
        />
        {/* Quilted wave pattern overlay */}
        <div className="quilted-wave-overlay" aria-hidden="true" />
        {/* Before the pages: it records where the visitor came from, and a page's
            own first event must find that already done. */}
        <SiteTracker />
        <CartProvider>
          <ScrollToTop />
          <Header />
          <main id="main" tabIndex={-1}>{children}</main>
          <Footer />
          <AnnouncementBar />
          <CartDrawer />
        </CartProvider>
        <Analytics />
      </body>
    </html>
  );
}
