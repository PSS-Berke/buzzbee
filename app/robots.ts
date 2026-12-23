import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/site';

export default function robots(): MetadataRoute.Robots {
  // Block crawlers on Vercel preview deployments so they don't index
  // duplicate content under preview URLs.
  if (process.env.VERCEL_ENV === 'preview') {
    return {
      rules: { userAgent: '*', disallow: '/' },
    };
  }

  return {
    rules: {
      userAgent: '*',
      allow: '/',
      // "/go/" is the short links (app/go/[slug]/route.ts). They only pass a
      // visitor on to a page that is listed under its own address, and a crawler
      // following them would arrive tagged as a flyer or an ad.
      disallow: ['/cart', '/checkout', '/api/', '/go/'],
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
