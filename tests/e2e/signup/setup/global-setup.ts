import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Signup e2e stack (tests/e2e/signup): a throwaway Postgres, the portal built from this checkout
 * (tests/e2e/Dockerfile.e2e), and fake outside services (stub/fake-services.mjs: Resend, the
 * control plane's credit routes, Microsoft's consent screen). Everything runs on its own Docker
 * network with unique container names; the portal and the fakes are published on free random
 * 127.0.0.1 ports. No coordinator, Ollama or agent: the signup path doesn't need them.
 *
 * Env:
 *   E2E_SIGNUP_IMAGE  use this already-built portal image instead of building one (kept after the
 *                     run). Without it, each run builds its own image under a unique tag and
 *                     teardown deletes it, so repeated runs don't fill the disk. To reuse one image:
 *                     docker build -f tests/e2e/Dockerfile.e2e -t edgecoder-signup-e2e:local .
 *                     E2E_SIGNUP_IMAGE=edgecoder-signup-e2e:local npm run test:e2e:signup
 *   E2E_SIGNUP_KEEP=1 leave the containers running after the run (for debugging).
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../../..");
const STUB_DIR = resolve(__dirname, "../stub");
export const CONTEXT_FILE = resolve(__dirname, "../test-context.json");

const POSTGRES_IMAGE = "postgres:16@sha256:5db6dac2ef5dcff512f4f00a009c3c332b9f2f28f24277175bf3e4a3d02ef83a";
const DB_PASSWORD = "e2e-signup-password";
const ADMIN_TOKEN = "e2e-signup-admin-token";
export const WELCOME_GRANT_CSATS = 500;

function docker(args: string[], opts: { quiet?: boolean } = {}): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: opts.quiet ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "inherit"] }).trim();
}

/**
 * Creates a container, copies stub/ into it at /e2e-stub and starts it. Copied rather than
 * bind-mounted: Docker Desktop only shares some host folders (not /private/tmp, for one).
 */
function startWithStubs(name: string, createArgs: string[]): void {
  docker(["create", "--name", name, ...createArgs], { quiet: true });
  docker(["cp", STUB_DIR, `${name}:/e2e-stub`], { quiet: true });
  docker(["start", name], { quiet: true });
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port && port !== 4304 ? resolvePort(port) : freePort().then(resolvePort, reject)));
    });
  });
}

async function waitFor(label: string, check: () => Promise<boolean> | boolean, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`[signup-e2e] ${label} did not become ready within ${timeoutMs}ms`);
}

export default async function globalSetup(): Promise<void> {
  const id = `edgecoder-signup-e2e-${randomBytes(4).toString("hex")}`;
  const names = { network: id, postgres: `${id}-pg`, fake: `${id}-fake`, portal: `${id}-portal` };
  // Written first, so teardown removes whatever got created even if a later step fails.
  const context: Record<string, unknown> = { names, keep: process.env.E2E_SIGNUP_KEEP === "1" };
  const writeContext = () => writeFileSync(CONTEXT_FILE, JSON.stringify(context, null, 2));
  writeContext();

  let image = process.env.E2E_SIGNUP_IMAGE ?? "";
  if (!image) {
    // A tag of its own per run: runs at the same time don't overwrite each other's build, and
    // teardown deletes exactly this image.
    image = `${id}:local`;
    context.builtImage = image;
    writeContext();
    console.log("[signup-e2e] Building the portal image (tests/e2e/Dockerfile.e2e)...");
    execFileSync("docker", ["build", "-q", "-f", "tests/e2e/Dockerfile.e2e", "-t", image, "."], { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit"] });
  }

  docker(["network", "create", names.network], { quiet: true });

  console.log(`[signup-e2e] Starting Postgres (${names.postgres})...`);
  docker(["run", "-d", "--name", names.postgres, "--network", names.network, "-e", "POSTGRES_USER=edgecoder", "-e", `POSTGRES_PASSWORD=${DB_PASSWORD}`, "-e", "POSTGRES_DB=edgecoder", POSTGRES_IMAGE], { quiet: true });

  // The portal always listens on 4310 inside its container; PORTAL_PUBLIC_URL must be the address
  // the browser uses (verification links, the OAuth callback), so the host port is chosen first.
  // The fake consent screen gets it too, and refuses any other redirect_uri.
  const portalPort = await freePort();
  const portalUrl = `http://127.0.0.1:${portalPort}`;

  console.log(`[signup-e2e] Starting fake services (${names.fake})...`);
  let fakePort = await freePort();
  while (fakePort === portalPort) fakePort = await freePort();
  const fakeUrl = `http://127.0.0.1:${fakePort}`;
  startWithStubs(names.fake, [
    "--network", names.network, "--network-alias", "fake",
    "-p", `127.0.0.1:${fakePort}:8080`, "-e", `E2E_ADMIN_TOKEN=${ADMIN_TOKEN}`, "-e", `E2E_PORTAL_URL=${portalUrl}`,
    image, "node", "/e2e-stub/fake-services.mjs",
  ]);
  await waitFor("fake services", async () => (await fetch(`${fakeUrl}/health`)).ok);

  await waitFor("Postgres", () => {
    docker(["exec", names.postgres, "pg_isready", "-U", "edgecoder", "-d", "edgecoder"], { quiet: true });
    return true;
  });

  console.log(`[signup-e2e] Starting the portal (${names.portal}) on ${portalUrl}...`);
  const env: Record<string, string> = {
    NODE_ENV: "test",
    SKIP_OLLAMA: "true",
    CLOUD_BOTS_WORKER: "off",
    NODE_OPTIONS: "--import /e2e-stub/redirect-resend.mjs",
    E2E_RESEND_URL: "http://fake:8080",
    PORTAL_DATABASE_URL: `postgresql://edgecoder:${DB_PASSWORD}@${names.postgres}:5432/edgecoder`,
    PORTAL_PUBLIC_URL: portalUrl,
    PORTAL_SERVICE_TOKEN: "e2e-signup-portal-service-token",
    // The stubbed mail sender (redirect-resend.mjs): set, so the portal sends instead of skipping.
    RESEND_API_KEY: "re_e2e_stub_not_a_real_key",
    RESEND_FROM_EMAIL: "EdgeCoder <no-reply@edgecoder.test>",
    CONTROL_PLANE_URL: "http://fake:8080",
    CONTROL_PLANE_ADMIN_TOKEN: ADMIN_TOKEN,
    WELCOME_GRANT_CSATS: String(WELCOME_GRANT_CSATS),
    // Microsoft single sign-on on, with the fake consent screen (the person taps Cancel).
    OAUTH_MICROSOFT_CLIENT_ID: "e2e-microsoft-client",
    OAUTH_MICROSOFT_CLIENT_SECRET: "e2e-microsoft-secret",
    OAUTH_MICROSOFT_AUTHORIZE_URL: `${fakeUrl}/oauth/microsoft/authorize`,
  };
  startWithStubs(names.portal, [
    "--network", names.network, "-p", `127.0.0.1:${portalPort}:4310`,
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    image, "node", "dist/portal/server.js",
  ]);
  await waitFor("portal", async () => (await fetch(`${portalUrl}/health`)).ok, 120_000);

  Object.assign(context, { portalUrl, fakeUrl, welcomeGrantCsats: WELCOME_GRANT_CSATS });
  writeContext();
  mkdirSync(resolve(__dirname, "../../logs"), { recursive: true });
  console.log("[signup-e2e] Ready.");
}
