import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTEXT_FILE = resolve(__dirname, "../test-context.json");
const LOGS_DIR = resolve(__dirname, "../../logs");

/** Saves the portal and fake-service logs to tests/e2e/logs/signup-*.log, then removes every container and the network. */
export default async function globalTeardown(): Promise<void> {
  if (!existsSync(CONTEXT_FILE)) return;
  const ctx = JSON.parse(readFileSync(CONTEXT_FILE, "utf8")) as { names?: Record<string, string>; keep?: boolean };
  const names = ctx.names ?? {};
  mkdirSync(LOGS_DIR, { recursive: true });
  for (const svc of ["portal", "fake"] as const) {
    if (!names[svc]) continue;
    try {
      const out = execFileSync("docker", ["logs", names[svc]], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
      writeFileSync(resolve(LOGS_DIR, `signup-${svc}.log`), out);
    } catch {
      // the container never started
    }
  }
  if (ctx.keep) {
    console.log(`[signup-e2e] E2E_SIGNUP_KEEP=1: leaving ${Object.values(names).join(", ")} running.`);
    return;
  }
  for (const name of [names.portal, names.fake, names.postgres]) {
    if (!name) continue;
    try {
      execFileSync("docker", ["rm", "-f", "-v", name], { stdio: "ignore" });
    } catch {
      // Gone already, or Docker refused (a full disk, say): say so, so it isn't left unnoticed.
      if (execFileSync("docker", ["ps", "-aq", "--filter", `name=^${name}$`], { encoding: "utf8" }).trim()) console.warn(`[signup-e2e] Could not remove ${name}; remove it with: docker rm -f -v ${name}`);
    }
  }
  if (names.network) {
    try {
      execFileSync("docker", ["network", "rm", names.network], { stdio: "ignore" });
    } catch {
      console.warn(`[signup-e2e] Could not remove network ${names.network} (already gone, or containers left on it).`);
    }
  }
  unlinkSync(CONTEXT_FILE);
  console.log("[signup-e2e] Teardown complete.");
}
