import { GA_MEASUREMENT_ID, GOOGLE_ADS_ID, META_PIXEL_ID } from './tracking-config';

/**
 * The small script that runs in the page head before anything else.
 *
 * What this module will do (Step B1 fills it in): work out the switches for this
 * page load (`window.__bb`: live site, staff, opted out), tell Google the
 * visitor's consent, and load the Google and Meta tags only when all of that
 * allows it. It has to be plain script text in the page itself, not part of the
 * app: it must run before the tags do, and the pages must stay static (the
 * server cannot look at each visitor's cookies without giving that up).
 *
 * Step A (foundation): the signature is final. The script returned does exactly
 * what the two inline scripts in app/layout.tsx do today: load the Google tag
 * for Analytics and Ads, load the Meta pixel and count the page view. It is not
 * used by the layout yet; Step B1 swaps it in.
 */
export function headSnippet(): string {
  const ga = JSON.stringify(GA_MEASUREMENT_ID);
  const ads = JSON.stringify(GOOGLE_ADS_ID);
  const pixel = JSON.stringify(META_PIXEL_ID);
  const gtagSrc = JSON.stringify(`https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`);
  return `
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());
// Back from Stripe's payment page: keep the original source, not "stripe.com".
gtag('config', ${ga}, /^https:\\/\\/([a-z0-9-]+\\.)*stripe\\.com(\\/|$)/.test(document.referrer) ? { ignore_referrer: 'true' } : {});
gtag('config', ${ads});
(function(d){var s=d.createElement('script');s.async=true;s.src=${gtagSrc};d.head.appendChild(s);})(document);
!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window, document,'script',
'https://connect.facebook.net/en_US/fbevents.js');
fbq('init', ${pixel});
fbq('track', 'PageView');
`;
}
