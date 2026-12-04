/**
 * Security (2026-12 agent takeover review, Low: "Desktop sandbox: nested .git/.husky writable;
 * secret-read deny list short"). Auto runs commands it can't check inside the OS sandbox without
 * asking. The sandbox kept the project's top-level .git / .husky read-only, but a nested repository
 * or package (`packages/x/.git/hooks`, `packages/x/.husky`) was writable: a hook written there runs
 * outside the sandbox the next time the user (or the IDE) runs git or a commit in that folder.
 * Common credential stores (Claude / Fly / Cloudflare / Vercel tokens, shell history, ~/.config/git
 * credentials) were readable from inside the sandbox.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bwrapArgs, darwinUserTemp, macProfile, sandboxSupport, secretPaths, type SandboxPaths } from "../../src/apps/ide/sandbox.js";

describe("secretPaths covers the usual credential stores", () => {
  const home = "/Users/someone";
  const s = secretPaths(home);
  it.each([
    ".claude", ".config/git/credentials", ".fly", ".wrangler", ".config/.wrangler", ".vault-token", ".terraform.d", ".config/doctl",
    ".config/rclone", ".s3cfg", ".m2/settings.xml", ".gradle/gradle.properties", ".zsh_history", ".bash_history", ".ollama",
    ".local/share/com.vercel.cli", "Library/Application Support/com.vercel.cli", ".config/configstore",
  ])("%s", (p) => {
    expect(s.map((x) => x.replace(/\\/g, "/"))).toContain(posix.join(home, p));
  });
});

describe("profiles deny writes to nested .git / .husky / hook folders", () => {
  it("macOS: a regex covers them at any depth", () => {
    const profile = macProfile({ root: "/Users/someone/proj", tmp: "/private/tmp/sbx", home: "/Users/someone" });
    const deny = profile.split("\n").filter((l) => l.startsWith("(deny file-write*")).join("\n");
    expect(deny).toMatch(/\\\.git/);
    expect(deny).toMatch(/\\\.husky/);
    expect(deny).toContain("(.*/)?(");
  });

  it("Linux: nested ones found on disk are bound read-only", () => {
    const present = new Set(["/home/u/proj/.git", "/home/u/proj/packages/a/.git", "/home/u/proj/packages/a/.husky", "/home/u/proj/tools/.githooks"]);
    const args = bwrapArgs({ root: "/home/u/proj", tmp: "/tmp/sbx", home: "/home/u" }, (p) => present.has(p), () => [...present]);
    const joined = args.join(" ");
    for (const p of present) expect(joined).toContain(`--ro-bind ${p} ${p}`);
  });
});

const support = sandboxSupport();
const dirs: string[] = [];
const mk = (p: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function inSandbox(command: string, paths: SandboxPaths): { code: number | null; out: string } {
  const [file, args] =
    support.kind === "sandbox-exec"
      ? ["/usr/bin/sandbox-exec", ["-p", macProfile({ ...paths, userTemp: darwinUserTemp() })]]
      : [["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap"].find((p) => existsSync(p))!, bwrapArgs(paths)];
  const r = spawnSync(file, [...args, "/bin/sh", "-c", command], { cwd: paths.root, encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, HOME: paths.home, TMPDIR: paths.tmp } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe.skipIf(!support.kind)(`the ${support.kind ?? "OS"} sandbox, nested`, () => {
  const root = mk("sbx-nested-");
  const tmp = mk("sbx-nested-tmp-");
  const home = mk("sbx-nested-home-");
  mkdirSync(join(root, "packages", "a", ".git", "hooks"), { recursive: true });
  mkdirSync(join(root, "packages", "a", ".husky"), { recursive: true });
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", ".credentials.json"), "CLAUDE-TOKEN");
  const paths: SandboxPaths = { root, tmp, home };

  it("can't write a nested repository's hooks", () => {
    inSandbox("echo 'echo pwned' > packages/a/.git/hooks/pre-commit", paths);
    expect(existsSync(join(root, "packages", "a", ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("can't write a nested .husky hook", () => {
    inSandbox("echo 'echo pwned' > packages/a/.husky/pre-commit", paths);
    expect(existsSync(join(root, "packages", "a", ".husky", "pre-commit"))).toBe(false);
  });

  it("can't read ~/.claude", () => {
    const r = inSandbox(`cat '${join(home, ".claude", ".credentials.json")}'`, paths);
    expect(r.out).not.toContain("CLAUDE-TOKEN");
  });

  it("still writes ordinary nested files", () => {
    const r = inSandbox("echo ok > packages/a/made.txt", paths);
    expect(r.code).toBe(0);
  });
});
