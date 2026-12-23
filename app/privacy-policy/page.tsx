import Link from "next/link";
import { Phone, Mail, MapPin, ArrowRight } from "lucide-react";
import {
  COOKIES,
  INTERNAL_MAX_AGE_SEC,
  MAX_PATH_TOUCHES,
  OPT_OUT_MAX_AGE_SEC,
  RETENTION,
  TOUCH_MAX_AGE_DAYS,
} from "@/lib/tracking-config";

// FOR A LAWYER TO CONFIRM
//
// The "Advertising and Analytics Partners" section, and the two sentences about
// cookies and "do not track" under "Automated Online Information Collection",
// were rewritten to say what the site's code does. They are a description, not
// legal advice. The sentences below are legal statements, so they were left
// word for word as they were, and each needs a lawyer's eye now that the
// description beside them is exact:
//
// 1. "Sleep6, LLC does not sell, rent or trade your personal information to
//    third parties." (How We Share.) The site sends booking and order records
//    to Google and Meta to measure and target ads. Whether that counts as a
//    "sale" or as "sharing" under the state laws that apply is a legal question.
// 2. The names: "Sleep6, LLC", "the Sleep6, LLC Companies", and "This Policy
//    applies to Sleep6.com or any of its affiliates." The site is mybusby.com.
// 3. "If we make material changes, we will notify you by email ... or by means
//    of a notice on this website prior to the change becoming effective."
//    (Privacy Policy Updates.) This rewrite may be such a change, and the site
//    shows no notice of it.
//
// The other old sections (accounts, mobile applications, forums, the Like
// button, driver's licence and Social Security numbers) describe things this
// site does not have. They were not touched here.

// The numbers in the text come from the code that enforces them, so the two
// cannot drift apart. tests/tracking-policy.spec.ts checks they are on the page.
const DAY_SEC = 86_400;
/** How long the "do not share" cookie lasts. */
const OPT_OUT_DAYS = Math.round(OPT_OUT_MAX_AGE_SEC / DAY_SEC);
const OPT_OUT_MONTHS = Math.round(OPT_OUT_DAYS / 30.4);
/** How long a staff browser stays marked. */
const STAFF_DAYS = Math.round(INTERNAL_MAX_AGE_SEC / DAY_SEC);

const LINK = "text-navy underline hover:text-gold-dark";

/** One line of a bulleted list, drawn like the lists in the older sections. */
function Item({ children }: { children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-3 text-gray-600">
      <span className="flex-shrink-0 w-1.5 h-1.5 bg-gold rounded-full mt-2" />
      <span>{children}</span>
    </li>
  );
}

export const metadata = {
  title: "Privacy Policy | Busby",
  description:
    "Learn how Busby collects, uses, shares, and protects your personal information.",
  alternates: { canonical: "/privacy-policy" },
};

const sections = [
  {
    id: "how-we-share",
    label: "Sharing",
    title: "How We Share the Information We Collect",
    content: (
      <>
        <p className="text-gray-600 mb-4">
          Sleep6, LLC does not sell, rent or trade your personal information to
          third parties.
        </p>
        <p className="text-gray-600 mb-4">
          Sleep6, LLC is the parent company of the Sleep6, LLC Companies
          (&ldquo;Sleep6&rdquo;), and as such, if you provide information to any
          of the businesses and websites owned or operated by Sleep6, LLC, this
          information may be combined or shared among current or future Sleep6,
          LLC entities, including affiliates and subsidiaries and will be
          governed by each of their privacy policies, as applicable.
        </p>
        <p className="text-gray-600 mb-3">
          We may share your information with third parties to perform services
          on our behalf such as:
        </p>
        <ul className="space-y-2 mb-4">
          {[
            "Fulfilling orders",
            "Delivering packages",
            "Servicing product(s)",
            "Sending Sleep6, LLC marketing communications",
            "Conducting research and analysis",
            "Providing chat functions",
          ].map((item) => (
            <li key={item} className="flex items-start gap-3 text-gray-600">
              <span className="flex-shrink-0 w-1.5 h-1.5 bg-gold rounded-full mt-2" />
              {item}
            </li>
          ))}
        </ul>
        <p className="text-gray-600 mb-4">
          Sometimes we may be required to share personal information in response
          to a regulation, court order or subpoena. We may also share
          information when we believe it&apos;s necessary to comply with the
          law, to respond to a government request, or when we believe disclosure
          is necessary or appropriate to protect the rights, property or safety
          of Sleep6, LLC, our customers, or others; to prevent harm or loss; or
          in connection with an investigation of suspected or actual unlawful
          activity.
        </p>
        <p className="text-gray-600">
          We may also share personal information in the event of a corporate
          sale, merger, acquisition, dissolution or similar event. You will be
          notified via email and/or a prominent notice on our applicable
          website(s) of any change in ownership, as well as any choices you may
          have regarding your personal information.
        </p>
      </>
    ),
  },
  {
    id: "advertising-partners",
    label: "Advertising",
    title: "Advertising and Analytics Partners",
    content: (
      <>
        <h3 className="text-lg font-semibold text-navy mb-3">
          The tools on this site
        </h3>
        <p className="text-gray-600 mb-4">
          We use Google Analytics, Google Ads and the Meta Pixel (Meta is the
          company behind Facebook and Instagram) to measure visits, bookings
          and orders, and to show our ads to people who may be interested in
          our products. They load only on mybusby.com itself, and only in a
          browser that has not opted out as described under &ldquo;Your
          choices&rdquo; below. When they load, Google and Meta set their own
          cookies and receive the pages you view, your IP address and details
          of your browser, along with steps you take on the site such as
          starting a booking or adding a product to your cart. They may use
          this to provide measurement services and to target ads.
        </p>
        <p className="text-gray-600 mb-4">
          Vercel Analytics counts page views without cookies. It runs for every
          visitor, and the choices below do not change it.
        </p>
        <p className="text-gray-600 mb-6">
          Pages that show our showroom on a map load that map from Google Maps,
          so Google receives your IP address and details of your browser when
          the map loads. The choices below do not change this either.
        </p>

        <h3 className="text-lg font-semibold text-navy mb-3">
          Records we send from our server
        </h3>
        <p className="text-gray-600 mb-3">
          Where we have set this up with Google or Meta, our server also sends
          them a record of the following, so that it is counted even when a
          browser blocks the tools above:
        </p>
        <ul className="space-y-2 mb-4">
          <Item>
            A booking. Google Analytics receives the fact that a booking was
            made, which booking page it came from and whether it is a showroom
            visit or a video call, under the Google Analytics id from your
            browser&apos;s cookie when there is one. Meta receives the same,
            with your IP
            address, your browser type, Meta&apos;s cookie ids from your
            browser, the id of the Meta ad click that brought you if there was
            one, and your name, email address and phone number in hashed form.
          </Item>
          <Item>
            Shopping steps. When you view a product, add it to your cart or
            start checkout, Meta receives the product and its price, your IP
            address, your browser type, Meta&apos;s cookie ids and the id of
            the Meta ad click that brought you, if there was one. If you typed
            your email address on our checkout page, the checkout record
            includes it in hashed form.
          </Item>
          <Item>
            An order. When you pay, Google Analytics receives the order number,
            the products and the amounts, under the Google Analytics id from
            your browser&apos;s cookie when there is one. Meta receives the
            same, with your IP address, browser type and cookie ids as they
            were at checkout, the id of the Meta ad click that brought you if
            there was one, and your name, email address, phone number, city,
            state, ZIP code and country in hashed form. If the order is
            refunded, Google Analytics is told so.
          </Item>
          <Item>
            An email signup. Meta may receive the fact that you signed up and
            which form you used, with the same browser details as for a
            booking and your email address in hashed form.
          </Item>
          <Item>
            A showroom visit or purchase after a booking. Google Analytics may
            receive the fact that you visited and, if you bought, that you
            bought and the amount, under the Google Analytics id saved with
            your booking. If you bought, Meta may receive the amount and date
            of the sale with your name, email address and phone number in
            hashed form and the Meta cookie ids and Meta ad click id saved with
            your booking. The sale may also be given to Google Ads in a file
            that holds the ad click id saved with your booking, the amount and
            date, and your email address and phone number in hashed form.
          </Item>
        </ul>
        <p className="text-gray-600 mb-4">
          On the confirmation page after a booking or an order, the tools in
          your browser may be given contact details too: the Meta Pixel after a
          booking (name, email address and phone number, hashed), and the
          Google Ads tag after a booking (email address and phone number,
          hashed) or an order (name, email address, phone number and street
          address hashed; city, state, ZIP code and country as they are, which
          is the form Google asks for).
        </p>
        <p className="text-gray-600 mb-6">
          Hashed means the detail is scrambled before it leaves our website.
          Google and Meta use it to match your booking or order to an ad.
        </p>

        <h3 className="text-lg font-semibold text-navy mb-3">
          What we remember about how you found us
        </h3>
        <p className="text-gray-600 mb-4">
          When you arrive from an ad, a search or a link, your browser
          remembers how: the campaign tags on the link, the click id the ad
          platform added to it, the site you came from and the page you landed
          on. It keeps up to {MAX_PATH_TOUCHES} such arrivals. An arrival older
          than {TOUCH_MAX_AGE_DAYS} days is no longer used, and is deleted the
          next time you open the site.
        </p>
        <p className="text-gray-600 mb-6">
          When you book, check out or sign up for our emails, those arrivals
          are sent to us with it and stored next to that booking, checkout or
          signup in our database, together with the Google and Meta ids of your
          browser,
          the page you were on, whether you used a phone, tablet or computer,
          and your country and state. After {RETENTION.contextIdsDays} days we
          remove the ad click ids and the Google and Meta ids from that record.
          What is left says which campaign or site brought you, not which
          click. Unless you have opted out, those arrivals are also sent to us
          when you view a product or add one to your cart. Then we keep the
          product, which campaign or site brought you and the page you landed
          on, but not the click id or any id of your browser. Our record of
          what was sent to Google and Meta is cleared after{" "}
          {RETENTION.sendsDays} days.
        </p>

        <h3 className="text-lg font-semibold text-navy mb-3">Your choices</h3>
        <p className="text-gray-600 mb-3">
          You can stop this site from sharing your activity with Google and
          Meta. Any one of these does it:
        </p>
        <ul className="space-y-2 mb-4">
          <Item>
            The switch on{" "}
            <Link href="/privacy-choices" className={LINK}>
              Your privacy choices
            </Link>
            , which is also linked at the bottom of our pages.
          </Item>
          <Item>
            Global Privacy Control, a setting in some browsers and browser
            extensions. We treat its signal as the same choice.
          </Item>
          <Item>
            Being in Europe. We do not ask visitors in Europe for permission
            first, so we treat them as having said no. Your browser goes by the
            time zone your device is set to. Our server goes by the country you
            connect from, and by what your browser decided whenever a booking,
            checkout or signup is sent from it.
          </Item>
          {/* The page head tries the cookie jar and counts a browser that
              hands nothing back as opted out (lib/head-snippet.ts). Without
              this the switch looked as if it worked there and was forgotten
              on the next page. */}
          <Item>
            A browser that keeps no cookies. The switch is remembered with a
            cookie, so such a browser could not hold it. We treat it as having
            said no.
          </Item>
        </ul>
        <p className="text-gray-600 mb-3">
          In your browser, while one of these applies:
        </p>
        {/* The second and third lines hold only while EVERY opted-out page
            load clears the stored ad click ids and the Google and Meta
            cookies stored under mybusby.com: under Global Privacy Control and
            a European time zone too, not only at the moment the switch is
            pressed. The check is "an opted-out page load cleans up after
            earlier visits" in tests/tracking-policy.spec.ts. If the site stops
            doing that, these two lines must change with it.

            The third line stops at what a website can do. It can end the
            cookies kept under its own name. The ones Google and Meta keep
            under their own addresses (doubleclick.net, facebook.com) are out
            of its reach, so the line must never grow back into "the Google
            and Meta cookies are deleted". The ad settings links further down
            do not clear them either, and the line does not say they do. */}
        <ul className="space-y-2 mb-4">
          <Item>
            Google Analytics, Google Ads and the Meta Pixel do not load.
          </Item>
          <Item>
            No new ad click id is stored, and the ones stored before are
            deleted.
          </Item>
          <Item>
            The Google and Meta cookies stored under mybusby.com on earlier
            visits are deleted the next time a page loads. Cookies that Google
            and Meta keep under their own addresses are not ours to delete: you
            can clear them in your browser.
          </Item>
        </ul>
        <p className="text-gray-600 mb-3">
          On our server, while one of these applies:
        </p>
        {/* An order is held to the choice that stood when its payment page was
            opened, not when it was paid. The choice is written onto the
            checkout at that moment (lib/order-shapes.ts `checkoutMetadata`),
            because payment happens on Stripe's page and the order can be
            finished with no browser there to ask. So this line and "The choice
            counts from" further down speak of opening the payment page. */}
        <ul className="space-y-2 mb-4">
          <Item>
            Google and Meta are sent none of the records described above for
            a booking, signup or shopping step you make, or for an order whose
            payment page you open.
          </Item>
          <Item>
            The record we keep of that booking, checkout or signup holds no ad
            click id and no Google or Meta id.
          </Item>
        </ul>
        <p className="text-gray-600 mb-4">
          The switch is remembered with a cookie named {COOKIES.optOut} that
          lasts about {OPT_OUT_MONTHS} months ({OPT_OUT_DAYS} days) and is
          renewed as you keep visiting. Global Privacy Control and a European
          time zone are read again on every page. The choice belongs to the
          browser it was made in: another browser or device needs its own, and
          clearing your cookies removes the switch.
        </p>
        <p className="text-gray-600 mb-4">
          The choice counts from the moment it is made. A booking you made
          before then, or an order whose payment page you had already opened,
          may still be reported as described above. So may a visit to our
          showroom or a purchase there that follows such a booking.
        </p>
        <p className="text-gray-600 mb-6">
          You can also choose how your information is used for ads in your{" "}
          <a href="https://adssettings.google.com" className={LINK}>
            Google ad settings
          </a>
          , in your{" "}
          <a href="https://www.facebook.com/adpreferences" className={LINK}>
            Meta ad preferences
          </a>{" "}
          and at{" "}
          <a href="https://www.aboutads.info/choices" className={LINK}>
            aboutads.info/choices
          </a>
          .
        </p>

        <h3 className="text-lg font-semibold text-navy mb-3">
          Companies that run the site for us
        </h3>
        <ul className="space-y-2">
          <Item>
            Stripe processes payments. You enter your card details on
            Stripe&apos;s own page, and they do not pass through our website.
            With each checkout, paid or not, Stripe also keeps the technical
            details we attach to it, which can include how you found us, your
            ad click id, the Google and Meta ids of your browser, your IP
            address and your browser type. The {RETENTION.contextIdsDays}-day
            removal described above does not reach Stripe&apos;s copy.
          </Item>
          <Item>
            Resend sends our emails: booking confirmations and reminders, the
            sleep guide, quiz results, and the notices our own team gets about
            each booking and order.
          </Item>
          <Item>
            Vercel hosts this website, so every request to it passes through
            Vercel&apos;s servers.
          </Item>
          <Item>
            Neon stores our database of bookings, orders, shopping steps and
            email signups.
          </Item>
          <Item>
            Microsoft provides the video call. For a video booking we may
            create a Microsoft Teams meeting, and the calendar entry for it
            holds your name, email address, phone number and what you wrote on
            the booking form.
          </Item>
        </ul>
      </>
    ),
  },
  {
    id: "information-we-collect",
    label: "Collection",
    title: "Information We Collect",
    content: (
      <>
        <h3 className="text-lg font-semibold text-navy mb-3">
          Information You Provide Us
        </h3>
        <p className="text-gray-600 mb-3">
          We collect and store information you provide through our websites and
          mobile applications — for example, when you place an order, create an
          account, call us with a question, write a review, or use any of our
          services.
        </p>
        <p className="text-gray-600 mb-3">
          The information we collect from you includes things like:
        </p>
        <ul className="space-y-2 mb-6">
          {[
            "Your name",
            "Your mailing address",
            "Your email address",
            "Your phone number",
            "Your credit card number and other payment information",
            "Your driver's license number",
            "Credit application information, such as your Social Security number (if financing any Sleep6 products)",
            "Demographic and lifestyle information, such as age, personal interests and product preferences",
            "Information you give us about other people, such as the name and address of a gift recipient",
          ].map((item) => (
            <li key={item} className="flex items-start gap-3 text-gray-600">
              <span className="flex-shrink-0 w-1.5 h-1.5 bg-gold rounded-full mt-2" />
              {item}
            </li>
          ))}
        </ul>

        <h3 className="text-lg font-semibold text-navy mb-3">
          Information from Other Sources
        </h3>
        <p className="text-gray-600 mb-6">
          We may also receive information about you from other sources,
          including third parties that help us update, expand and analyze our
          records and identify new customers.
        </p>

        <h3 className="text-lg font-semibold text-navy mb-3">
          Automated Online Information Collection
        </h3>
        <p className="text-gray-600 mb-3">
          We collect information related to your interactions with our websites
          and apps to create a superior, personalized shopping experience. This
          includes your IP address, browsing behavior while on our website,
          browser and device characteristics, and referring URLs. This
          information is collected with cookies, your browser&apos;s own
          storage, and the tools named under{" "}
          <a href="#advertising-partners" className={LINK}>
            Advertising and Analytics Partners
          </a>{" "}
          above. Our own code sets three cookies: {COOKIES.optOut}, which
          remembers a choice not to share your activity for about{" "}
          {OPT_OUT_MONTHS} months; {COOKIES.internal}, which marks a browser
          used by our staff for {STAFF_DAYS} days so that its visits are not
          counted; and {COOKIES.jarTest}, which is written and deleted again
          in the same moment to find out whether your browser keeps cookies at
          all, and holds nothing about you. Google&apos;s and Meta&apos;s
          tools set their own cookies when they load.
        </p>
        <p className="text-gray-600 mb-6">
          This website does not act on the older &ldquo;do not track&rdquo;
          browser setting. It does act on Global Privacy Control, as described
          under{" "}
          <a href="#advertising-partners" className={LINK}>
            Advertising and Analytics Partners
          </a>{" "}
          above.
        </p>

        <h3 className="text-lg font-semibold text-navy mb-3">
          Public Forums
        </h3>
        <p className="text-gray-600">
          Our websites offer publicly accessible blogs or community forums. You
          should be aware that any information you provide in these areas may be
          read, collected, and used by others who access them.
        </p>
      </>
    ),
  },
  {
    id: "how-we-use",
    label: "Usage",
    title: "How We Use the Information We Collect",
    content: (
      <>
        <p className="text-gray-600 mb-3">
          We use the information we collect for things like:
        </p>
        <ul className="space-y-2 mb-6">
          {[
            "Fulfilling orders and requests for products, services or information",
            "Processing returns",
            "Tracking and confirming online orders",
            "Delivering product(s)",
            "Marketing and advertising products and services",
            "Conducting research and analysis",
            "Establishing and managing your accounts with us",
            "Communicating things like special events, sweepstakes, promotions and surveys",
            "Identifying you on our websites and tailoring advertisements and offers to you based on your interactions with us online",
            "Facilitating interactions with Sleep6, LLC and others",
            "Operating, evaluating and improving our business",
          ].map((item) => (
            <li key={item} className="flex items-start gap-3 text-gray-600">
              <span className="flex-shrink-0 w-1.5 h-1.5 bg-gold rounded-full mt-2" />
              {item}
            </li>
          ))}
        </ul>
        <h3 className="text-lg font-semibold text-navy mb-3">
          Retention of Data
        </h3>
        <p className="text-gray-600">
          We may retain your information for as long as your account is active
          or as needed to provide you services, comply with our legal
          obligations, resolve disputes, and enforce our agreements.
        </p>
      </>
    ),
  },
  {
    id: "how-we-protect",
    label: "Protection",
    title: "How We Protect the Information We Collect",
    content: (
      <>
        <p className="text-gray-600 mb-4">
          We use reasonable security measures to protect the confidentiality of
          personal information under our control and appropriately limit access
          to it. Sleep6, LLC cannot ensure or warrant the security of any
          information you transmit to us and you do so at your own risk.
        </p>
        <p className="text-gray-600">
          We use a variety of information security measures to protect your
          online transactions with us. The Sleep6, LLC website(s) use encryption
          technology, such as Secure Sockets Layer (SSL), to protect your
          personal information during data transport. SSL protects information
          you submit via our websites such as ordering information, including
          your name, address and credit card number.
        </p>
      </>
    ),
  },
  {
    id: "your-choices",
    label: "Your Choices",
    title: "Your Choices Regarding the Information We Collect",
    content: (
      <>
        <p className="text-gray-600 mb-3">You may choose to:</p>
        <ul className="space-y-2 mb-6">
          {[
            "Stop receiving marketing or promotional emails, direct mail, phone and mobile marketing communications",
            "Update and correct your personal information",
            "Deactivate your account",
            "Request removal of content or personal information posted by you from our website, online service, or mobile application",
          ].map((item) => (
            <li key={item} className="flex items-start gap-3 text-gray-600">
              <span className="flex-shrink-0 w-1.5 h-1.5 bg-gold rounded-full mt-2" />
              {item}
            </li>
          ))}
        </ul>
        <p className="text-gray-600 mb-3">
          Please note: even if we are able to anonymize or make your content or
          information no longer visible, this does not ensure complete or
          comprehensive removal from the Internet as third parties may retain
          cached copies.
        </p>
        <p className="text-gray-600 mb-3">
          To exercise any of these choices, contact us by one of these methods:
        </p>
        <ul className="space-y-2">
          {[
            "Follow the directions in a marketing email or direct mail communication you receive from us",
            "Call (844) 886-1640 with your request and current contact information",
            "Send an email with your request to: info@mybusby.com",
          ].map((item) => (
            <li key={item} className="flex items-start gap-3 text-gray-600">
              <span className="flex-shrink-0 w-1.5 h-1.5 bg-gold rounded-full mt-2" />
              {item}
            </li>
          ))}
        </ul>
      </>
    ),
  },
  {
    id: "children",
    label: "Children",
    title: "Protecting Children's Privacy",
    content: (
      <p className="text-gray-600">
        We are committed to protecting children&apos;s privacy on the Internet
        and we do not knowingly collect personal information from children under
        the age of 13.
      </p>
    ),
  },
  {
    id: "links",
    label: "External Links",
    title: "Links to Other Websites",
    content: (
      <p className="text-gray-600">
        Our websites link to other websites, many of which have their own
        privacy policies. Be sure to review the privacy policy on any website
        you&apos;re visiting.
      </p>
    ),
  },
  {
    id: "social-media",
    label: "Social Media",
    title: "Social Media Widgets",
    content: (
      <p className="text-gray-600">
        Our website includes Social Media Features, such as the Facebook Like
        button and share widgets. These features may collect your IP address,
        the page you are visiting on our website, and may set a cookie to enable
        the feature to function properly. Social Media Features and Widgets are
        either hosted by a third party or hosted directly on our website. Your
        interactions with these features are governed by the privacy policy of
        the company providing them.
      </p>
    ),
  },
  {
    id: "updates",
    label: "Updates",
    title: "Privacy Policy Updates",
    content: (
      <p className="text-gray-600">
        We may need to update our Privacy Policy as Sleep6, LLC and our
        customers grow and evolve. If we make material changes, we will notify
        you by email (sent to the email address specified in your account) or by
        means of a notice on this website prior to the change becoming
        effective, as well as inform you of any choices you may have with
        respect to these changes.
      </p>
    ),
  },
];

export default function PrivacyPolicyPage() {
  return (
    <div className="min-h-screen bg-[#faf8f5] linen-texture relative">
      {/* Warm ambient glow */}
      <div
        className="fixed inset-0 pointer-events-none z-0"
        style={{
          background:
            "radial-gradient(ellipse 100% 60% at 50% 0%, rgba(255, 220, 180, 0.4) 0%, rgba(255, 200, 150, 0.2) 30%, transparent 60%)",
        }}
      />

      <div className="relative z-10">
        {/* Hero */}
        <section className="relative overflow-hidden pt-4 pb-12 md:pt-10 md:pb-20">
          <div className="absolute top-0 right-0 w-[500px] h-[500px] bg-gold/15 blob-shape blur-3xl -translate-y-1/3 translate-x-1/4" />
          <div className="absolute bottom-0 left-0 w-[400px] h-[400px] bg-navy/5 blob-shape-alt blur-3xl translate-y-1/3 -translate-x-1/4" />

          <div className="relative max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
            <div className="max-w-3xl mx-auto text-center">
              <div className="inline-flex items-center gap-2 bg-gold/10 rounded-full px-4 py-2 text-sm text-navy mb-8">
                <span className="w-2 h-2 bg-gold rounded-full" />
                <span>Legal</span>
              </div>

              <h1 className="text-4xl md:text-5xl lg:text-6xl font-serif leading-tight text-navy mb-6">
                Privacy{" "}
                <span className="wavy-underline">Policy</span>
              </h1>

              <p className="text-xl text-gray-600 max-w-2xl mx-auto leading-relaxed">
                We take your privacy seriously. Here&apos;s exactly how we
                collect, use, share, and protect your information.
              </p>
            </div>
          </div>
        </section>

        {/* Intro summary */}
        <section className="pb-6">
          <div className="max-w-3xl mx-auto px-4 sm:px-6">
            <div className="bg-white border-2 border-gold/20 rounded-3xl p-4 md:p-8 shadow-lg shadow-gold/5">
              <p className="text-gray-600 mb-4">
                This Privacy Policy tells you:
              </p>
              <ul className="space-y-2">
                {[
                  "What information we collect",
                  "How we use that information",
                  "How we may share that information",
                  "How we protect your information",
                  "Your choices regarding your personal information",
                ].map((item) => (
                  <li key={item} className="flex items-start gap-3 text-navy font-medium">
                    <span className="flex-shrink-0 w-1.5 h-1.5 bg-gold rounded-full mt-2" />
                    {item}
                  </li>
                ))}
              </ul>
              <p className="text-sm text-gray-600 mt-4">
                This Policy applies to Sleep6.com or any of its affiliates.
              </p>
            </div>
          </div>
        </section>

        {/* Policy sections */}
        <section className="py-10 pb-20">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 space-y-6">
            {sections.map((section) => (
              <div
                key={section.id}
                id={section.id}
                className="bg-white/70 border border-gray-200/60 rounded-3xl p-8"
              >
                <div className="flex items-center gap-3 mb-5">
                  <span className="inline-block bg-gold/15 text-gold-dark font-semibold px-3 py-1 rounded-full text-xs">
                    {section.label}
                  </span>
                </div>
                <h2 className="text-xl md:text-2xl font-serif text-navy mb-5">
                  {section.title}
                </h2>
                <div>{section.content}</div>
              </div>
            ))}
          </div>
        </section>

        {/* Contact card */}
        <section className="py-20 border-t border-gray-200/60">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 text-center">
            <span className="inline-block bg-gold/15 text-gold-dark font-semibold px-4 py-1 rounded-full text-sm mb-6">
              Have Questions?
            </span>
            <h2 className="text-3xl md:text-4xl font-serif text-navy mb-4">
              We&apos;re Here to Help
            </h2>
            <p className="text-gray-600 text-lg mb-10 max-w-xl mx-auto">
              If you have any questions about our Privacy Policy or practices,
              we&apos;ll do our best to answer them.
            </p>

            <div className="grid sm:grid-cols-3 gap-6 mb-10">
              <a
                href="tel:18448861640"
                className="bg-white border-2 border-gold/20 rounded-3xl p-6 shadow-lg shadow-gold/5 flex flex-col items-center gap-3 hover:border-gold transition-colors"
              >
                <div className="w-12 h-12 bg-gold/20 rounded-full flex items-center justify-center">
                  <Phone className="w-5 h-5 text-gold-dark" />
                </div>
                <span className="text-sm text-gray-600">Phone</span>
                <span className="text-navy font-semibold">(844) 886-1640</span>
              </a>

              <a
                href="mailto:support@mybusby.com"
                className="bg-white border-2 border-gold/20 rounded-3xl p-6 shadow-lg shadow-gold/5 flex flex-col items-center gap-3 hover:border-gold transition-colors"
              >
                <div className="w-12 h-12 bg-gold/20 rounded-full flex items-center justify-center">
                  <Mail className="w-5 h-5 text-gold-dark" />
                </div>
                <span className="text-sm text-gray-600">Email</span>
                <span className="text-navy font-semibold">support@mybusby.com</span>
              </a>

              <div className="bg-white border-2 border-gold/20 rounded-3xl p-6 shadow-lg shadow-gold/5 flex flex-col items-center gap-3">
                <div className="w-12 h-12 bg-gold/20 rounded-full flex items-center justify-center">
                  <MapPin className="w-5 h-5 text-gold-dark" />
                </div>
                <span className="text-sm text-gray-600">Address</span>
                <span className="text-navy font-semibold">Sleep6, LLC</span>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-4 justify-center">
              <Link
                href="/shop/mattresses"
                className="inline-flex items-center justify-center gap-2 bg-navy hover:bg-navy-light text-white font-semibold px-8 py-4 rounded-full transition-all duration-300 hover:scale-105"
              >
                Shop Mattresses
                <ArrowRight className="w-5 h-5" />
              </Link>
              <Link
                href="/faq"
                className="inline-flex items-center justify-center gap-2 bg-white border-2 border-navy/20 hover:border-gold text-navy font-semibold px-8 py-4 rounded-full transition-all duration-300"
              >
                View FAQ
              </Link>
            </div>

            <p className="text-sm text-gray-600 mt-10">
              Last Updated: December 23, 2026
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
