import { defineConfig } from "@playwright/test";

/**
 * Signup e2e (#827-#830): phone-width sign-up, validation errors, the emailed verification link
 * (stubbed mail sender), welcome cSats granted once, a cancelled Microsoft sign-in.
 * Run with `npm run test:e2e:signup`. Its own stack (setup/global-setup.ts): a throwaway Postgres,
 * the portal and fake outside services on random ports; no coordinator or Ollama.
 * Every request comes from one client IP, and each /auth/* route allows 10 a minute per IP
 * (src/portal/security.ts): the specs make 9 POST /auth/signup calls in all, so a new sign-up in
 * a spec may need a fresh stack or a pause.
 */
export default defineConfig({
  testDir: "./flows",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: [["html", { open: "never", outputFolder: "../playwright-report/signup" }], ["list"]],
  outputDir: "../test-results/signup",
  globalSetup: "./setup/global-setup.ts",
  globalTeardown: "./setup/global-teardown.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    // baseURL comes from the `test` in helpers.ts (test-context.json): the portal's port is random.
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "portal-phone",
      use: {
        browserName: "chromium",
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 3,
      },
    },
  ],
});
