import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTEXT_FILE = resolve(__dirname, "../test-context.json");
const LOGS_DIR = resolve(__dirname, "../../logs");

/** True when Docker still lists a container with this exact name, or can't answer (so the warning still shows). */
function containerExists(name: string): boolean {
  try {
    return !!execFileSync("docker", ["ps", "-aq", "--filter", `name=^${name}$`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return true;
  }
}

/**
 * Saves the portal and fake-service logs to tests/e2e/logs/signup-*.log, then removes every
 * container, the network and the portal image this run built (not one passed in E2E_SIGNUP_IMAGE).
 * Never throws: a failed step is reported with the command to finish it by hand, and
 * test-context.json is always removed so the next run doesn't aim at stale names.
 */
export default async function globalTeardown(): Promise<void> {
  if (!existsSync(CONTEXT_FILE)) return;
  try {
    removeStack();
  } finally {
    try {
      unlinkSync(CONTEXT_FILE);
    } catch {
      // already gone
    }
  }
}

function removeStack(): void {
  let ctx: { names?: Record<string, string>; keep?: boolean; builtImage?: string };
  try {
    ctx = JSON.parse(readFileSync(CONTEXT_FILE, "utf8"));
  } catch {
    console.warn(`[signup-e2e] Could not read ${CONTEXT_FILE}; nothing removed.`);
    return;
  }
  const names = ctx.names ?? {};
  try {
    mkdirSync(LOGS_DIR, { recursive: true });
  } catch {
    // a full disk: skip the logs, still remove the stack
  }
  for (const svc of ["portal", "fake"] as const) {
    if (!names[svc]) continue;
    try {
      const out = execFileSync("docker", ["logs", names[svc]], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
      writeFileSync(resolve(LOGS_DIR, `signup-${svc}.log`), out);
    } catch {
      // the container never started, or the log couldn't be written
    }
  }
  if (ctx.keep) {
    console.log(`[signup-e2e] E2E_SIGNUP_KEEP=1: leaving ${Object.values(names).join(", ")} running${ctx.builtImage ? ` and image ${ctx.builtImage}` : ""}.`);
    return;
  }
  for (const name of [names.portal, names.fake, names.postgres]) {
    if (!name) continue;
    try {
      execFileSync("docker", ["rm", "-f", "-v", name], { stdio: "ignore" });
    } catch {
      // Gone already, or Docker refused (a full disk, say): say so, so it isn't left unnoticed.
      if (containerExists(name)) console.warn(`[signup-e2e] Could not remove ${name}; remove it with: docker rm -f -v ${name}`);
    }
  }
  if (names.network) {
    try {
      execFileSync("docker", ["network", "rm", names.network], { stdio: "ignore" });
    } catch {
      console.warn(`[signup-e2e] Could not remove network ${names.network} (already gone, or containers left on it); remove it with: docker network rm ${names.network}`);
    }
  }
  if (ctx.builtImage) {
    try {
      execFileSync("docker", ["rmi", ctx.builtImage], { stdio: "ignore" });
    } catch {
      console.warn(`[signup-e2e] Could not remove image ${ctx.builtImage}; remove it with: docker rmi ${ctx.builtImage}`);
    }
  }
  console.log("[signup-e2e] Teardown complete.");
}
