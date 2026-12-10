export const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL ?? 'https://www.mybusby.com';

// The site-wide share image (app/opengraph-image.tsx). A page that sets its own
// `openGraph` object replaces the root one, which drops the root image, so
// pages that set `openGraph` list this image themselves. Without an image,
// Instagram and Facebook link cards fall back to a blurry logo or plain text.
export const DEFAULT_OG_IMAGE = {
  url: '/opengraph-image',
  width: 1200,
  height: 630,
  alt: 'Busby — American-Made Mattresses',
};
