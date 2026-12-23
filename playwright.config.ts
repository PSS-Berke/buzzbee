import { defineConfig } from '@playwright/test';

// The port the built site is served on. Set PW_PORT to run two test runs on one
// machine without them sharing (and so testing) each other's server.
const PORT = Number(process.env.PW_PORT ?? 3000);

// The admin pages sit behind a sign-in. The test server gets a name and password
// made up for the tests (never the real ones), so admin screens can be opened and
// checked like any other page. Both the server started below and every test read
// them from here (tests/helpers.ts ADMIN). Start a run with PW_NO_ADMIN=1 to test
// a server that has no admin password set up.
if (!process.env.PW_NO_ADMIN) {
  process.env.ADMIN_USER ||= 'test-admin';
  process.env.ADMIN_PASSWORD ||= 'test-admin-password';
}

export default defineConfig({
  testDir: './tests',
  timeout: 60_000,
  fullyParallel: true,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    launchOptions: {
      args: [
        // The tracking tests open the local server under the live site's name
        // (tests/helpers.ts LIVE), because the site only reports on mybusby.com.
        // These names never leave this machine.
        //
        // The rules after those make every other name fail to resolve, so the
        // test browser cannot reach Google, Meta, Stripe or the real site at all.
        // This holds for every spec, including one that skips tests/helpers.ts
        // or opens its own browser window. Only this machine stays reachable.
        '--host-resolver-rules=MAP www.mybusby.com 127.0.0.1, MAP mybusby.com 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
        // A proxy set on the machine would look names up on the browser's behalf
        // and carry the request out anyway, so the test browser uses none.
        '--no-proxy-server',
        // Plain http under that name would otherwise lose the browser features
        // that need https (random ids, hashing), which the live site has.
        `--unsafely-treat-insecure-origin-as-secure=http://www.mybusby.com:${PORT}`,
      ],
    },
  },
  webServer: {
    // Requires a prior `npm run build`
    command: `npm run start -- -p ${PORT}`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
