'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

// One link in the row across the top of the admin pages (AdminNav.tsx). The link
// to the section that is open is filled in, and marked for screen readers, so
// staff can see where they are without reading the page heading.
//
// It is a separate small piece because only the browser's address says which
// page is open. The row itself stays a plain server component.

const SHAPE =
  'block px-4 py-2 border rounded-full text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy';
const OTHER = 'bg-white border-gray-200 text-navy hover:bg-gray-50';
const OPEN = 'bg-navy border-navy text-white hover:bg-navy/90';

export default function AdminNavLink({
  href,
  label,
  exact = false,
}: {
  href: string;
  label: string;
  /** Open only on this very page, not on the pages below it. For a section whose address is the start of another's. */
  exact?: boolean;
}) {
  const pathname = usePathname();
  const open = pathname === href || (!exact && pathname.startsWith(`${href}/`));
  return (
    <Link href={href} aria-current={open ? 'page' : undefined} className={`${SHAPE} ${open ? OPEN : OTHER}`}>
      {label}
    </Link>
  );
}
