import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// desktop/tests import the desktop app's packages (svelte, @tauri-apps/*). Without
// `npm ci --prefix desktop` they can't load, so a fresh clone (or an agent hook running `npm test`)
// skips them instead of failing; CI installs them and runs them.
const desktopDeps = existsSync("desktop/node_modules/svelte");
if (!desktopDeps) console.warn("[vitest] desktop/tests skipped: run `npm ci --prefix desktop` to include them");

export default defineConfig({
  test: {
    // desktop/tests: framework-free desktop modules (endpoints, CSP) run in the root suite.
    include: ["tests/**/*.test.ts", "src/**/__tests__/*.test.ts", ...(desktopDeps ? ["desktop/tests/**/*.test.ts"] : []), "packages/*/tests/**/*.test.ts"],
    // #7: e2e/integration harnesses (docker compose, Playwright, long simulations)
    // run via `npm run test:integration` / `npm run test:e2e`, not in unit CI.
    exclude: ["dist/**", "node_modules/**", "tests/e2e/**"],
    testTimeout: 15_000,
    // Coordinator fixtures use made-up model names ("m:7b", "openmodel:1b"), which are community
    // models (src/common/model-curation.ts). The gate is off here; tests/swarm/community-models.test.ts turns it on.
    env: { COMMUNITY_MODELS_ENFORCE: "false" },
    // #17: coverage. Off unless `--coverage` is passed (`npm run test:coverage`), so `npm test`
    // neither loads nor needs the provider package (@vitest/coverage-v8, same version as vitest).
    coverage: {
      provider: "v8",
      // text-summary: the totals in the job log. lcov: for upload and editors. json-summary: for scripts.
      reporter: ["text-summary", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      // Every source file counts, including ones no test imports.
      include: ["src/**/*.ts"],
      exclude: ["src/**/__tests__/**", "src/**/*.test.ts", "src/**/*.d.ts"],
      // Floor: the measured value minus 2 points (2026-11-14: statements 67.6, branches 60.8,
      // functions 65.8, lines 70.0). Raise it as coverage grows; it only ever stops a drop.
      thresholds: { statements: 65, branches: 58, functions: 63, lines: 67 }
    }
  }
});
