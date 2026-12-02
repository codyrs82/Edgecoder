import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// EC-02: signing and deploy secrets are reachable only from release jobs.
//   - no pull_request_target trigger anywhere
//   - every remote `uses:` is pinned to a full commit SHA (local ./ actions excepted)
//   - every workflow declares top-level permissions
//   - a job that references any secret other than GITHUB_TOKEN declares `environment: agent-release`,
//     and its workflow triggers only on tags, main or workflow_dispatch
// Parsed with indentation-aware regexes rather than a YAML library to avoid a new dependency; the
// checker is run against small bad fixtures below so a parsing slip cannot pass silently.

const root = resolve(__dirname, "../..");
const dir = resolve(root, ".github/workflows");
const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
const read = (f: string) => readFileSync(resolve(dir, f), "utf8").replace(/\r\n/g, "\n");

/** The lines of a block: everything after the `key:` line at `indent` until the next line at <= indent. */
function block(lines: string[], start: number, indent: number): string[] {
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === "" || /^\s*#/.test(l)) { out.push(l); continue; }
    if (l.length - l.trimStart().length <= indent) break;
    out.push(l);
  }
  return out;
}

function topLevel(yml: string): Map<string, { inline: string; body: string[] }> {
  const lines = yml.split("\n");
  const out = new Map<string, { inline: string; body: string[] }>();
  lines.forEach((l, i) => {
    const m = /^(["']?)([\w-]+)\1:\s*(.*)$/.exec(l);
    if (m) out.set(m[2], { inline: m[3].replace(/\s+#.*$/, "").trim(), body: block(lines, i, 0) });
  });
  return out;
}

/** Direct child keys of a block whose children sit at `indent`. */
function children(body: string[], indent: number): Map<string, { inline: string; body: string[] }> {
  const out = new Map<string, { inline: string; body: string[] }>();
  const re = new RegExp(`^ {${indent}}(["']?)([\\w-]+)\\1:\\s*(.*)$`);
  body.forEach((l, i) => {
    const m = re.exec(l);
    if (m) out.set(m[2], { inline: m[3].replace(/\s+#.*$/, "").trim(), body: block(body, i, indent) });
  });
  return out;
}

const listValues = (inline: string, body: string[]): string[] =>
  inline.startsWith("[")
    ? inline.slice(1, -1).split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean)
    : body.map((l) => /^\s*-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(l)?.[1]).filter((s): s is string => !!s);

/** Why the triggers are not "tags, main or workflow_dispatch only", or null when they are. */
function nonReleaseTrigger(yml: string): string | null {
  const on = topLevel(yml).get("on");
  if (!on) return "no on:";
  if (on.inline && !on.inline.startsWith("{")) return `inline trigger ${on.inline}`;
  for (const [name, t] of children(on.body, 2)) {
    if (name === "workflow_dispatch") continue;
    if (name === "push" || name === "workflow_run") {
      const filters = children(t.body, 4);
      for (const k of filters.keys()) {
        if (!["tags", "branches", "paths", "workflows", "types"].includes(k)) return `${name}.${k}`;
      }
      const branches = filters.get("branches");
      if (branches) {
        const b = listValues(branches.inline, branches.body);
        if (b.length !== 1 || b[0] !== "main") return `${name} on branches ${b.join(",")}`;
      }
      if (name === "push" && !branches && !filters.has("tags")) return "push on every branch";
      if (name === "workflow_run" && !branches) return "workflow_run without branches: [main]";
      continue;
    }
    return name;
  }
  return null;
}

type Job = { workflow: string; name: string; text: string };

function jobs(file: string, yml: string): Job[] {
  const j = topLevel(yml).get("jobs");
  return j ? [...children(j.body, 2)].map(([name, b]) => ({ workflow: file, name, text: b.body.join("\n") })) : [];
}

const secretsUsed = (text: string): string[] => {
  const names = [...text.matchAll(/secrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)|secrets\s*\[\s*['"]([^'"]+)['"]/g)].map((m) => m[1] ?? m[2]);
  if (/secrets:\s*inherit/.test(text)) names.push("inherit");
  return [...new Set(names)].filter((n) => n !== "GITHUB_TOKEN");
};

const environmentOf = (text: string): string | undefined =>
  /^ {4}environment:\s*["']?([\w-]+)["']?\s*$/m.exec(text)?.[1] ??
  /^ {4}environment:\s*\n\s+name:\s*["']?([\w-]+)/m.exec(text)?.[1];

/** Every EC-02 violation in one workflow file. */
function violations(file: string, yml: string): string[] {
  const out: string[] = [];
  if (/^\s*pull_request_target\s*:/m.test(yml) || /\bpull_request_target\b/.test(topLevel(yml).get("on")?.inline ?? "")) {
    out.push(`${file}: pull_request_target`);
  }
  for (const l of yml.split("\n").filter((l) => /^\s*(-\s*)?uses:/.test(l))) {
    const ref = /uses:\s*["']?([^\s"'#]+)/.exec(l)![1];
    if (ref.startsWith("./")) continue;
    if (!/@[0-9a-f]{40}$/.test(ref)) out.push(`${file}: unpinned ${ref}`);
  }
  const top = topLevel(yml);
  if (!top.has("permissions")) out.push(`${file}: no top-level permissions`);
  // Workflow-level env reaches every job, so it must not carry a secret.
  const env = top.get("env");
  if (env && secretsUsed([env.inline, ...env.body].join("\n")).length) out.push(`${file}: secret in workflow-level env`);
  for (const job of jobs(file, yml)) {
    const used = secretsUsed(job.text);
    if (!used.length) continue;
    if (environmentOf(job.text) !== "agent-release") out.push(`${file}/${job.name}: uses ${used.join(",")} without environment: agent-release`);
    const why = nonReleaseTrigger(yml);
    if (why) out.push(`${file}/${job.name}: uses ${used.join(",")} but the workflow triggers on ${why}`);
  }
  return out;
}

describe("workflow secrets confined to release jobs (EC-02)", () => {
  it("finds the workflows and their jobs", () => {
    expect(files.length).toBeGreaterThan(5);
    expect(files.flatMap((f) => jobs(f, read(f))).length).toBeGreaterThan(10);
  });

  it("every workflow passes", () => {
    expect(files.flatMap((f) => violations(f, read(f)))).toEqual([]);
  });

  it("the release jobs that hold signing and deploy secrets use the agent-release environment", () => {
    const withSecrets = files.flatMap((f) => jobs(f, read(f))).filter((j) => secretsUsed(j.text).length);
    const names = withSecrets.map((j) => `${j.workflow}/${j.name}`).sort();
    expect(names).toEqual(expect.arrayContaining(["agent-release.yml/publish", "desktop-release.yml/build", "deploy-workspaces.yml/build"]));
    for (const j of withSecrets) expect(environmentOf(j.text), `${j.workflow}/${j.name}`).toBe("agent-release");
  });

  describe("the checker catches violations", () => {
    const base = (on: string, job: string) =>
      `name: x\non:\n${on}\npermissions:\n  contents: read\njobs:\n  rel:\n    runs-on: ubuntu-latest\n${job}    steps:\n      - uses: actions/checkout@${"a".repeat(40)} # v4\n      - run: echo \${{ secrets.SIGNING_KEY }}\n`;
    const tagOnly = `  push:\n    tags: ["agent-v*"]\n  workflow_dispatch:`;
    const env = "    environment: agent-release\n";

    it("accepts a tag-triggered job in agent-release", () => {
      expect(violations("ok.yml", base(tagOnly, env))).toEqual([]);
      expect(violations("ok.yml", base(`  push:\n    branches: [main]`, env))).toEqual([]);
      expect(violations("ok.yml", base(`  workflow_run:\n    workflows: [ci]\n    branches: [main]`, `    environment:\n      name: agent-release\n`))).toEqual([]);
    });

    it("rejects a secret outside the environment", () => {
      expect(violations("x.yml", base(tagOnly, ""))).toEqual([expect.stringMatching(/without environment: agent-release/)]);
      expect(violations("x.yml", base(tagOnly, "    environment: production\n"))).toHaveLength(1);
    });

    it("rejects a secret in a workflow that runs on PRs or other branches", () => {
      expect(violations("x.yml", base(`  pull_request:\n  push:\n    tags: ["v*"]`, env))).toEqual([expect.stringMatching(/triggers on pull_request/)]);
      expect(violations("x.yml", base(`  push:`, env))).toEqual([expect.stringMatching(/push on every branch/)]);
      expect(violations("x.yml", base(`  push:\n    branches: [main, dev]`, env))).toHaveLength(1);
      expect(violations("x.yml", base(`  push:\n    branches-ignore: [dev]`, env))).toHaveLength(1);
      expect(violations("x.yml", base(`  schedule:\n    - cron: "0 0 * * *"`, env))).toHaveLength(1);
    });

    it("rejects pull_request_target, unpinned actions and missing permissions", () => {
      expect(violations("x.yml", "on:\n  pull_request_target:\npermissions: {}\njobs: {}\n")).toEqual(["x.yml: pull_request_target"]);
      expect(violations("x.yml", "on: [pull_request_target]\npermissions: {}\njobs: {}\n")).toEqual(["x.yml: pull_request_target"]);
      const unpinned = base(tagOnly, env).replace(`@${"a".repeat(40)}`, "@v4");
      expect(violations("x.yml", unpinned)).toEqual(["x.yml: unpinned actions/checkout@v4"]);
      expect(violations("x.yml", base(tagOnly, env).replace("permissions:\n  contents: read\n", ""))).toEqual(["x.yml: no top-level permissions"]);
      expect(violations("x.yml", "on:\n  push:\npermissions: {}\njobs:\n  a:\n    steps:\n      - uses: ./.github/actions/local\n")).toEqual([]);
    });

    it("rejects secrets in workflow-level env and secrets: inherit", () => {
      const wfEnv = base(tagOnly, env).replace("permissions:", "env:\n  K: ${{ secrets.K }}\npermissions:");
      expect(violations("x.yml", wfEnv)).toContain("x.yml: secret in workflow-level env");
      expect(secretsUsed("    secrets: inherit")).toEqual(["inherit"]);
      expect(secretsUsed("x: ${{ secrets.GITHUB_TOKEN }} ${{ secrets['FOO'] }}")).toEqual(["FOO"]);
    });
  });
});
