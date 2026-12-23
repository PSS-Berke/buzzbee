// Staff only, and it will read the database on every visit: never built ahead of time.
export const dynamic = 'force-dynamic';

export const metadata = { title: 'Marketing overview · Admin · Busby' };

export default function MarketingOverviewPage() {
  return (
    <div className="min-h-screen bg-gray-50 p-6 md:p-10 font-sans">
      <div className="max-w-7xl mx-auto">
        <h1 className="text-3xl font-serif text-navy">Marketing overview</h1>
      </div>
    </div>
  );
}
