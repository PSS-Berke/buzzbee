import { elmhurstStore, formatAddress } from '@/data/store';
import { studioGoProduct } from '@/data/products';
import { firmnessAnswer, priceAnswer, usd } from '@/lib/site-facts';

export interface FAQ {
  question: string;
  answer: string;
  link?: { text: string; href: string };
}

export const faqs: FAQ[] = [
  {
    question: "How much does a Busby mattress cost?",
    answer: priceAnswer(),
    link: { text: "Shop all mattresses", href: "/products" },
  },
  {
    question: "How firm are Busby mattresses?",
    answer: firmnessAnswer(),
    link: { text: "Shop by feel", href: "/shop-by-feel" },
  },
  {
    question: "Where can I try a Busby mattress near Chicago?",
    answer: `At our showroom in the western suburbs: ${formatAddress(elmhurstStore.address)}, with free parking on site. It is open 24/7, just text to enter, and staffed Mon–Thu, 10 AM–2 PM. Prices there are the same as online.`,
    link: { text: "See the showroom", href: "/locations/elmhurst" },
  },
  {
    question: "How do I book a showroom visit?",
    answer: `You can stop by without booking: the showroom is open 24/7, just text to enter. To have a Sleep Guide meet you at the door, pick a time online for any day, 9 AM–7 PM, at least a day ahead. The fitting is free and there is no obligation to buy. You can also call us at ${elmhurstStore.phone}.`,
    link: { text: "Book a free fitting", href: "/appointment" },
  },
  {
    question: "What is Studio Go?",
    answer: `Studio Go is our online special: an all-foam, medium-firm queen mattress for ${usd(studioGoProduct.price)}, made in the USA. It is sold only on our website. Pick it up at our Elmhurst showroom or have it delivered free.`,
    link: { text: "See Studio Go", href: "/products/studio-go" },
  },
  {
    question: "Do you offer financing?",
    answer:
      "Yes. We offer flexible payment options through Afterpay and Klarna on eligible orders.",
  },
  {
    question: "How long will it take to receive my mattress?",
    answer:
      "Busby mattresses are made to order, with typical delivery in 5–7 business days. Studio Go, our online special, is ready for pickup in 72 hours or delivered in 96.",
  },
  {
    question: "Where are Busby mattresses made?",
    answer:
      "Our adult mattresses are made in Wisconsin, in the USA.",
  },
  {
    question: "Do you offer expedited shipping?",
    answer:
      "Expedited shipping is already included with every order — at no additional charge to our customers.",
  },
  {
    question: "How is a foam core different than a coil mattress?",
    answer:
      "Foam contours to your body and soaks up movement, while coils add support and bounce. We make both: Studio 10, Studio 12 and Studio Go are all foam, and the rest of our beds are hybrids that combine foam with coils.",
  },
  {
    question: "How long will the mattress last?",
    answer:
      "Busby mattresses are built to last well past their 10-year warranty.",
  },
  {
    question: "Can I return the mattress?",
    answer:
      "Yes! All Busby mattresses carry a full 100-night trial with risk-free returns.",
  },
  {
    question: "Do I need to flip my mattress?",
    answer:
      "You will not need to flip your Busby mattress, but we recommend that you rotate it head-to-foot every 6 months.",
  },
  {
    question: "What type of bed frame do I need for my mattress?",
    answer:
      "You can use a standard bed frame, existing box spring, platform, slat bed, or the good ol' floor.",
  },
  {
    question: "How should I decide on a size?",
    answer:
      "Size is a personal choice, but we recommend a Queen if you're not sleeping alone.",
  },
  {
    question: "Do you ship internationally?",
    answer: "Online orders ship to all 50 U.S. states. For delivery outside the U.S., please call us at (844) 886-1640.",
  },
  {
    question: "How do I unbox the mattress?",
    answer:
      "Opening your Busby mattress is easy — just unwrap the tape, pull out the mattress, and use the provided opener to cut it free.",
  },
  {
    question: "What do I do with my old mattress?",
    answer:
      "We recommend you contact a local charity for donation or recycling.",
  },
  {
    question: "Does my mattress come with a warranty?",
    answer:
      "Yes, our mattresses come with a 10-year warranty. Please refer to our warranty page for more details.",
    link: { text: "View warranty details", href: "/warranty" },
  },
  {
    question: "What certifications should I look for when buying a mattress?",
    answer:
      "All mattresses sold in the U.S. must meet the requirements of 16 CFR Parts 1632 and 1633, as regulated by the U.S. Consumer Product Safety Commission. Every Busby mattress meets these flammability standards. Our mattresses also carry CertiPUR-US® certification, meaning the foams do not contain ozone depleters, PBDEs, TDCPP or TCEP flame retardants, mercury, lead, or other heavy metals, formaldehyde, or phthalates. They also meet low VOC emissions for indoor air quality (less than 0.5 parts per million).",
  },
];
