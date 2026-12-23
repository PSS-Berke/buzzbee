import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ['stripe'],
  turbopack: {
    root: process.cwd(),
  },
  // Left on, `npm run dev` writes instructions for AI coding tools into the
  // project (AGENTS.md), and the next commit of everything would carry them along.
  agentRules: false,
  experimental: { agentUpgrade: false },
  async headers() {
    return [
      {
        // The opt-out switch works with one click, so no other site may show
        // this page inside a frame of its own and trick a visitor into pressing it.
        source: '/privacy-choices',
        headers: [{ key: 'Content-Security-Policy', value: "frame-ancestors 'self'" }],
      },
      {
        // The same for every admin screen. One press there can report a sale to
        // Google and Meta for good, or add someone to the booking alerts, so no
        // other site may show an admin screen inside a frame of its own.
        source: '/admin/:path*',
        headers: [{ key: 'Content-Security-Policy', value: "frame-ancestors 'self'" }],
      },
    ];
  },
  async redirects() {
    return [
      {
        source: '/home-line',
        destination: '/shop/mattresses',
        permanent: true,
      },
      {
        // Short alias for the floor tablet. mybusby.com/tv is typeable on an
        // iPad; /showroom/videos is not. Temporary, so the staff page can move
        // later without a permanent redirect cached in everyone's browser.
        source: '/tv',
        destination: '/showroom/videos',
        permanent: false,
      },
      {
        // Studio Go launched as Grab and Go. Keeps ad, social and in-flight
        // Stripe cancel links working; query strings carry over. Temporary, so
        // the name can still change without a redirect cached in browsers.
        source: '/grab-and-go',
        destination: '/studio-go',
        permanent: false,
      },
    ];
  },
};

export default nextConfig;
