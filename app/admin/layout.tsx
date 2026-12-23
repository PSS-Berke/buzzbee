import type { Metadata } from 'next';
import AdminNav from '@/components/admin/AdminNav';

// Every admin page gets the same row of section links above it. The pages are
// for staff only (proxy.ts asks for the password), so search engines are told to
// stay out of all of them here, once.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <AdminNav />
      {children}
    </>
  );
}
