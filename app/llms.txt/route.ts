// mybusby.com/llms.txt: a short plain-text summary of the shop for AI assistants
// (llmstxt.org). Everything in it comes from the same places the pages read, so
// a price, a phone number or the showroom hours only ever change once.

import { faqs } from '@/data/faqs';
import { showroomFaqs } from '@/data/showroomFaqs';
import { elmhurstStore, formatAddress } from '@/data/store';
import { isStudioGo } from '@/data/products';
import { adultBeds, feelOf, queenPrice, saleNote, usd } from '@/lib/site-facts';
import { SITE_URL } from '@/lib/site';

export const dynamic = 'force-static';

function bedLine(bed: (typeof adultBeds)[number]): string {
  const facts = [
    `queen ${usd(queenPrice(bed))}`,
    bed.type === 'Foam' ? 'all foam' : 'hybrid (foam and coils)',
    feelOf(bed),
    isStudioGo(bed) ? 'queen only, sold online only' : undefined,
  ].filter(Boolean);
  return `- [${bed.name}](${SITE_URL}/products/${bed.slug}): ${facts.join(', ')}`;
}

export function GET(): Response {
  const lines = [
    '# Busby',
    '',
    '> Busby is an American mattress brand with a showroom in Elmhurst, Illinois, in the western suburbs of Chicago. Its adult mattresses are made in Wisconsin. Beds are sold online and in the showroom at the same prices, with free delivery, a 100-night home trial and a 10-year limited warranty.',
    '',
    '## Mattresses',
    '',
    ...adultBeds.map(bedLine),
    `- [Nest crib mattress](${SITE_URL}/products/nest)`,
    '',
    saleNote(),
    '',
    '## Showroom',
    '',
    `- Name: ${elmhurstStore.name}`,
    `- Address: ${formatAddress(elmhurstStore.address)}`,
    `- Hours: ${elmhurstStore.hours}`,
    '- Sleep Guide visits: by appointment, any day, 9 AM–7 PM',
    `- Phone: ${elmhurstStore.phone}`,
    `- Email: ${elmhurstStore.email}`,
    `- [Book a free mattress fitting](${SITE_URL}/appointment)`,
    `- [Showroom details](${SITE_URL}/locations/${elmhurstStore.slug})`,
    '',
    '## Common questions',
    '',
    ...[...faqs.map((f) => [f.question, f.answer]), ...showroomFaqs.map((f) => [f.q, f.a])].flatMap(([q, a]) => [
      `### ${q}`,
      '',
      a,
      '',
    ]),
    '## More pages',
    '',
    `- [All mattresses](${SITE_URL}/products)`,
    `- [Studio line](${SITE_URL}/studio)`,
    `- [Compare beds](${SITE_URL}/compare)`,
    `- [Sleep quiz](${SITE_URL}/quiz)`,
    `- [FAQ](${SITE_URL}/faq)`,
    `- [Warranty](${SITE_URL}/warranty)`,
    `- [About Busby](${SITE_URL}/about)`,
    '',
  ];
  return new Response(lines.join('\n').replace(/\n{3,}/g, '\n\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
