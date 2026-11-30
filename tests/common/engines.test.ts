import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// #8: fail fast if CI or an image regresses to an EOL Node.
describe("Node runtime", () => {
  it("runs on Node >= 22", () => {
    expect(Number(process.versions.node.split(".")[0])).toBeGreaterThanOrEqual(22);
  });

  // .nvmrc (CI, the desktop's bundled Node) and the Docker images are Node 26; engines keeps the
  // 22.12 floor that installed agents still run (NODE_VERSION in deploy/install.sh).
  it(".nvmrc is Node 26 and package.json engines allows it with a 22.12 floor", () => {
    const nvmrc = readFileSync(new URL("../../.nvmrc", import.meta.url), "utf8").trim();
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(nvmrc).toBe("26");
    expect(pkg.engines?.node).toBe(">=22.12 <27");
  });
});
