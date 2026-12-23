import AdminNavLink from './AdminNavLink';

// The row of links across the top of every admin page (app/admin/layout.tsx),
// so staff can get from any section to any other without the Back button. The
// link to the open section is filled in (AdminNavLink.tsx).

// `exact` is for the two sections whose address is the start of other
// sections' addresses: without it "Admin" would be lit on every page.
const SECTIONS: ReadonlyArray<{ href: string; label: string; exact?: boolean }> = [
  { href: '/admin', label: 'Admin', exact: true },
  { href: '/admin/marketing', label: 'Overview', exact: true },
  { href: '/admin/marketing/bookings', label: 'Bookings' },
  { href: '/admin/marketing/links', label: 'Links and QR' },
  { href: '/admin/marketing/spend', label: 'Ad spend' },
  { href: '/admin/marketing/health', label: 'Tracking health' },
  { href: '/admin/emails', label: 'Emails' },
  { href: '/admin/notifications', label: 'Notifications' },
];

export default function AdminNav() {
  return (
    <nav aria-label="Admin sections" className="bg-gray-50 border-b border-gray-200 font-sans">
      <ul className="max-w-7xl mx-auto px-6 md:px-10 py-3 flex flex-wrap gap-2">
        {SECTIONS.map((s) => (
          <li key={s.href}>
            <AdminNavLink href={s.href} label={s.label} exact={s.exact} />
          </li>
        ))}
      </ul>
    </nav>
  );
}
