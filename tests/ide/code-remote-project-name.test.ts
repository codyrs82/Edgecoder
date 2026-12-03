import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

// The project's name sent off this computer is the folder's last part, on Windows too (never the path).
describe("projectName", () => {
  it("splits on either separator", () => {
    const src = readFileSync(new URL("../../src/apps/ide/code-remote.ts", import.meta.url), "utf8");
    const m = /function projectName\(root: string\): string \{[\s\S]*?return (.*);\n\}/.exec(src);
    expect(m).not.toBeNull();
    const projectName = new Function("root", `return ${m![1]};`) as (root: string) => string;
    expect(projectName("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\work\\site")).toBe("site");
    expect(projectName("/Users/me/Code/site/")).toBe("site");
    expect(projectName("")).toBe("");
  });
});
