import {
  CONSENT_TZ_EXACT,
  CONSENT_TZ_PREFIXES,
  COOKIES,
  GA_MEASUREMENT_ID,
  GOOGLE_ADS_ID,
  HASH_RE,
  INTERNAL_MAX_AGE_SEC,
  INTERNAL_PATH_PREFIXES,
  LIVE_HOST_RE,
  META_PIXEL_ID,
  PAYMENT_HOSTS,
  STORAGE,
} from './tracking-config';

/**
 * The small script that runs in the page head before anything else.
 *
 * It works out the switches for this page load (`window.__bb`: live site, staff,
 * opted out), tells Google the visitor's consent, and loads the Google and Meta
 * tags only when all of that allows it. For a visitor who opted out, a staff
 * browser, a preview or a local run, no tag is ever requested.
 *
 * It has to be plain script text in the page itself, not part of the app: it
 * must run before the tags do, and the pages must stay static (the server cannot
 * look at each visitor's cookies without giving that up). So it is written by
 * hand in old-style JavaScript that every browser runs, it is the same text for
 * every visitor, and everything it knows comes from lib/tracking-config.ts.
 *
 * Nothing in it may break the page: each read that a browser can refuse (cookies,
 * storage, the time zone) is guarded, and if the switches cannot be worked out
 * the tags stay off.
 */

// The floor tablet has no sign-in, so its own page marks the browser as staff.
// (/admin is marked by the server once the password is given, proxy.ts.)
const TABLET_PATH: (typeof INTERNAL_PATH_PREFIXES)[number] = '/showroom/videos';

/** The confirmation page, where the pixel is given the hashed contact details of the booking just made. */
const CONFIRMED_PATH = '/appointment/confirmed';

/** A booking's details are used for 30 minutes (lib/handoff.ts), in milliseconds. */
const HANDOFF_MAX_AGE_MS = 30 * 60 * 1000;

/** A value written into the script. "<" is escaped, so no value can close the script element early. */
function js(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function headSnippet(): string {
  const config = js({
    ga: GA_MEASUREMENT_ID,
    ads: GOOGLE_ADS_ID,
    pixel: META_PIXEL_ID,
    gtagSrc: `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`,
    pixelSrc: 'https://connect.facebook.net/en_US/fbevents.js',
    live: LIVE_HOST_RE.source,
    hash: HASH_RE.source,
    optOut: COOKIES.optOut,
    internal: COOKIES.internal,
    internalAge: INTERNAL_MAX_AGE_SEC,
    staffPaths: INTERNAL_PATH_PREFIXES,
    tablet: TABLET_PATH,
    confirmed: CONFIRMED_PATH,
    handoffAge: HANDOFF_MAX_AGE_MS,
    tzPrefixes: CONSENT_TZ_PREFIXES,
    tzExact: CONSENT_TZ_EXACT,
    pay: PAYMENT_HOSTS,
    debug: STORAGE.debug,
    booked: STORAGE.booked,
  });

  return [
    '(function(w,d){',

    // (a) Google's queue. It must hold the `arguments` object itself: the Google
    // tag ignores a plain list. It is set on `window` because this code runs
    // inside a function, where a plain `function gtag` would stay private.
    'w.dataLayer=w.dataLayer||[];',
    'w.gtag=function(){w.dataLayer.push(arguments)};',
    'var gtag=w.gtag,C=' + config + ',L=w.location,i;',

    // (b) The switches. They start as "nothing allowed" and `tags` is set last,
    // so an error part-way leaves the tags off.
    'var bb=w.__bb={live:false,internal:false,gpc:false,consentRegion:false,optedOut:false,tags:false};',
    'try{',
    // A browser that will not show its cookies cannot say whether this visitor
    // opted out, so for it the tags stay off (`ck` stays null).
    "var path=L.pathname||'/',ck=null;",
    "try{ck=d.cookie||''}catch(e){}",
    "var has=function(n){return ck!==null&&('; '+ck+';').indexOf('; '+n+'=1;')!==-1};",
    "var under=function(p){return path===p||path.indexOf(p+'/')===0};",
    'bb.live=new RegExp(C.live).test(L.hostname);',
    'var staff=has(C.internal);',
    'for(i=0;i<C.staffPaths.length;i++)if(under(C.staffPaths[i]))staff=true;',
    // The tablet marks itself for a year, so its later visits to other pages are not counted either.
    "if(under(C.tablet)){try{d.cookie=C.internal+'=1; Path=/; Max-Age='+C.internalAge+'; SameSite=Lax'+(L.protocol==='https:'?'; Secure':'')}catch(e){}}",
    'bb.internal=staff;',
    'bb.gpc=w.navigator.globalPrivacyControl===true;',
    // The browser cannot see the visitor's country, only the time zone the device is set to.
    "var tz='';try{tz=Intl.DateTimeFormat().resolvedOptions().timeZone||''}catch(e){}",
    'var region=C.tzExact.indexOf(tz)!==-1;',
    'for(i=0;i<C.tzPrefixes.length;i++)if(tz.indexOf(C.tzPrefixes[i])===0)region=true;',
    'bb.consentRegion=region;',
    'bb.optedOut=bb.gpc||region||has(C.optOut);',
    'bb.tags=bb.live&&!bb.internal&&!bb.optedOut&&ck!==null;',
    '}catch(e){bb.tags=false}',

    // (c) The on-page event list, switched on with ?bb_debug=1 and off with
    // ?bb_debug=0. Never for a customer on the live site: there the parameter
    // does nothing, so a link cannot put a panel on a customer's screen. The
    // parameter is taken out of the address so it is not copied or reported.
    'try{if(!bb.live||bb.internal){',
    "var q=L.search?L.search.slice(1).split('&'):[],keep=[],flag;",
    "for(i=0;i<q.length;i++){if(q[i].split('=')[0]==='bb_debug')flag=q[i].split('=')[1];else keep.push(q[i])}",
    "if(flag==='1'||flag==='0'){",
    "try{if(flag==='1')w.sessionStorage.setItem(C.debug,'1');else w.sessionStorage.removeItem(C.debug)}catch(e){}",
    "w.history.replaceState(w.history.state,'',L.pathname+(keep.length?'?'+keep.join('&'):'')+L.hash);",
    '}}}catch(e){}',

    // (d) Tell Google what this visitor allows, before anything else is queued.
    // With no tag loaded this does nothing; it is here so that a tag can never
    // start without it.
    "var o=bb.optedOut?'denied':'granted';",
    "gtag('consent','default',{ad_storage:o,ad_user_data:o,ad_personalization:o,personalization_storage:o,analytics_storage:'granted',functionality_storage:'granted',security_storage:'granted'});",
    "if(bb.optedOut){gtag('set','ads_data_redaction',true);gtag('set','allow_ad_personalization_signals',false)}",

    // (e) Everything below asks Google or Meta for a file. Stop unless allowed.
    'if(!bb.tags)return;',
    'try{',

    // (f) Google Analytics and Google Ads. Coming back from a payment page keeps
    // the visit's original source instead of naming the payment company.
    'var pay=false;',
    "try{var rh=d.referrer?new URL(d.referrer).hostname.toLowerCase():'';",
    "for(i=0;i<C.pay.length;i++){var ph=C.pay[i];if(rh===ph||rh.slice(-ph.length-1)==='.'+ph)pay=true}}catch(e){}",
    "var g=d.createElement('script');g.async=true;g.src=C.gtagSrc;d.head.appendChild(g);",
    "gtag('js',new Date());",
    "gtag('config',C.ga,pay?{ignore_referrer:'true'}:{});",
    "gtag('config',C.ads);",

    // (g) The Meta pixel: Meta's own loader, unchanged.
    '!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};',
    "if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;",
    "s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(w,d,'script',C.pixelSrc);",
    // Before the pixel starts: it must not read buttons and page text by itself.
    "w.fbq('set','autoConfig',false,C.pixel);",
    // On the confirmation page the pixel is started with the hashed contact
    // details of the booking just made, so Meta can match it to an ad. Only real
    // hashes are passed on, and only while the booking is fresh.
    'var um=null;',
    "if(path.replace(/\\/+$/,'')===C.confirmed){try{",
    "var note=JSON.parse(w.sessionStorage.getItem(C.booked)||'null'),m=note&&note.match,hash=new RegExp(C.hash),keys=['em','ph','fn','ln'];",
    "if(m&&typeof m==='object'&&!(typeof note.at==='number'&&new Date().getTime()-note.at>C.handoffAge)){",
    "for(i=0;i<keys.length;i++){var v=m[keys[i]];if(typeof v==='string'&&hash.test(v)){um=um||{};um[keys[i]]=v}}",
    '}}catch(e){um=null}}',
    "if(um)w.fbq('init',C.pixel,um);else w.fbq('init',C.pixel);",
    "w.fbq('track','PageView');",

    '}catch(e){}',
    '})(window,document);',
  ].join('\n');
}
