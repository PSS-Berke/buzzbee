import type { Metadata, Viewport } from "next";
import { SITE_URL } from "@/lib/site";
import { Lato, Josefin_Sans, Playfair_Display } from "next/font/google";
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

const lato = Lato({
  variable: "--font-lato",
  subsets: ["latin"],
  weight: ["300", "400", "700", "900"],
});

const josefinSans = Josefin_Sans({
  variable: "--font-josefin",
  subsets: ["latin"],
  weight: ["300", "400", "600", "700"],
});

const playfairDisplay = Playfair_Display({
  variable: "--font-playfair",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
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
  telephone: '+18443753376',
  contactPoint: {
    '@type': 'ContactPoint',
    telephone: '+18443753376',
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
