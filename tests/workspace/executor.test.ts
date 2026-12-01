import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createExecutor } from "../../src/workspace/executor.js";
import { pushCloudBranch, validCloudBranch } from "../../src/workspace/git.js";
import { isGithubPath, PathRefused, resolveInside } from "../../src/workspace/paths.js";

const SECRET = "s".repeat(43);
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

let tmp: string;
let remotes: string;
let root: string;
let base: string;
let close: () => void;

async function call(route: string, body: Record<string, unknown> = {}, auth: string | null = `Bearer ${SECRET}`) {
  const res = await fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}

// The workspace runs on Linux; git file:// remotes and symlinks behave differently on Windows.
const WIN = process.platform === "win32";

beforeAll(async () => {
  if (WIN) return;
  tmp = mkdtempSync(join(tmpdir(), "ws-exec-"));
  remotes = join(tmp, "remotes");
  const seed = join(tmp, "seed");
  mkdirSync(seed);
  sh(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "# Site\nline two\n");
  mkdirSync(join(seed, "src"));
  writeFileSync(join(seed, "src", "app.ts"), "export const x = 1;\n");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-q", "-m", "init");
  mkdirSync(join(remotes, "acme"), { recursive: true });
  sh(tmp, "clone", "-q", "--bare", seed, join(remotes, "acme", "site.git"));
  root = join(tmp, "ws", "repo");
  const server = createExecutor({
    root,
    tokenSha256: createHash("sha256").update(SECRET).digest("hex"),
    workspaceId: "ws_test",
    git: { remoteBase: `file://${remotes}`, allowFile: true },
    log: () => undefined,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
  const c = await call("/v1/clone", { repo: "acme/site", branch: "main", workBranch: "edgecoder/cloud/abc123", token: "tok_test_123" });
  expect(c.status).toBe(200);
});

afterAll(() => {
  if (WIN) return;
  close?.();
  rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(WIN)("workspace executor: auth", () => {
  it("refuses a call without the bearer secret or with another one", async () => {
    expect((await call("/v1/read", { path: "README.md" }, null)).status).toBe(401);
    expect((await call("/v1/read", { path: "README.md" }, `Bearer ${"x".repeat(43)}`)).status).toBe(401);
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
  });

  it("refuses a malformed token hash at start", () => {
    expect(() => createExecutor({ root, tokenSha256: "nope" })).toThrow();
  });
});

describe.skipIf(WIN)("workspace executor: files", () => {
  it("reads, lists, writes and edits inside the checkout", async () => {
    expect((await call("/v1/read", { path: "README.md" })).body.content).toContain("# Site");
    const list = await call("/v1/list", { path: "" });
    expect(list.body.entries.map((e: any) => e.path)).toEqual(expect.arrayContaining(["README.md", "src"]));
    expect(list.body.entries.some((e: any) => e.path === ".git")).toBe(false);
    expect((await call("/v1/write", { path: "docs/new.md", content: "hi\n" })).body.created).toBe(true);
    expect((await call("/v1/edit", { path: "src/app.ts", oldText: "x = 1", newText: "x = 2" })).body.replaced).toBe(1);
    expect((await call("/v1/edit", { path: "src/app.ts", oldText: "nope", newText: "y" })).status).toBe(409);
  });

  it("refuses paths that leave the checkout", async () => {
    for (const path of ["../outside.txt", "/etc/passwd", "src/../../x", "a\u0000b"]) {
      const r = await call("/v1/read", { path });
      expect(r.status, path).toBe(403);
      expect(r.body.error).toBe("path_refused");
    }
    expect((await call("/v1/write", { path: "../escape.txt", content: "x" })).status).toBe(403);
    expect(existsSync(join(tmp, "ws", "escape.txt"))).toBe(false);
  });

  it("refuses a symlink that leads out of the checkout", async () => {
    const outside = join(tmp, "secret-dir");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "key.txt"), "secret");
    symlinkSync(outside, join(root, "link"));
    expect((await call("/v1/read", { path: "link/key.txt" })).status).toBe(403);
    expect((await call("/v1/write", { path: "link/new.txt", content: "x" })).status).toBe(403);
    expect(existsSync(join(outside, "new.txt"))).toBe(false);
    rmSync(join(root, "link"));
  });

  it("keeps .git off limits (its hooks would run on commit)", async () => {
    expect((await call("/v1/read", { path: ".git/config" })).status).toBe(403);
    expect((await call("/v1/write", { path: ".git/hooks/pre-commit", content: "#!/bin/sh\necho owned\n" })).status).toBe(403);
    expect((await call("/v1/list", { path: ".git" })).status).toBe(403);
  });

  it("refuses changes to .github/, any spelling, also through a symlink", async () => {
    for (const path of [".github/workflows/ci.yml", ".GitHub/x.yml", "./.github/x", "src/../.github/y"]) {
      const r = await call("/v1/write", { path, content: "on: push" });
      expect(r.status, path).toBe(403);
    }
    mkdirSync(join(root, ".github"), { recursive: true });
    symlinkSync(join(root, ".github"), join(root, "gh"));
    expect((await call("/v1/write", { path: "gh/evil.yml", content: "x" })).status).toBe(403);
    rmSync(join(root, "gh"));
    rmSync(join(root, ".github"), { recursive: true });
  });
});

describe.skipIf(WIN)("workspace executor: git", () => {
  it("commits, and pushes only to the session's edgecoder/cloud/* branch", async () => {
    const st = await call("/v1/git/status");
    expect(st.body.branch).toBe("edgecoder/cloud/abc123");
    expect(st.body.files.length).toBeGreaterThan(0);
    expect((await call("/v1/git/diff", { path: "src/app.ts" })).body.diff).toContain("x = 2");
    expect((await call("/v1/git/commit", { message: "Cloud change" })).body.committed).toBe(true);
    const pushed = await call("/v1/git/push", { token: "tok_test_123" });
    expect(pushed.status).toBe(200);
    expect(pushed.body).toMatchObject({ pushed: true, branch: "edgecoder/cloud/abc123", commits: 1 });
    const bare = join(remotes, "acme", "site.git");
    expect(sh(bare, "rev-parse", "refs/heads/edgecoder/cloud/abc123").trim()).toMatch(/^[0-9a-f]{40}$/);
    // main is untouched.
    expect(sh(bare, "log", "--oneline", "main")).not.toContain("Cloud change");
  });

  it("refuses a commit or a push that changes .github/ (even made outside the file tools)", async () => {
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(join(root, ".github", "workflows", "evil.yml"), "on: push\n");
    const c = await call("/v1/git/commit", { message: "sneaky" });
    expect(c.status).toBe(409);
    expect(c.body.message).toMatch(/\.github/);
    // A commit made behind the executor's back is still refused by the push helper.
    sh(root, "add", "-A");
    sh(root, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "sneaky");
    const p = await call("/v1/git/push", { token: "tok_test_123" });
    expect(p.status).toBe(409);
    expect(p.body.message).toMatch(/\.github/);
    sh(root, "reset", "-q", "--hard", "HEAD~1");
  });

  it("the push helper takes only edgecoder/cloud/* branches", async () => {
    expect(validCloudBranch("edgecoder/cloud/abc")).toBe(true);
    for (const b of ["main", "refs/heads/main", "edgecoder/cloud/../main", "edgecoder/cloudy", "edgecoder/cloud/", "edgecoder/cloud/-x", "x/edgecoder/cloud/a"]) {
      expect(validCloudBranch(b), b).toBe(false);
      const r = await pushCloudBranch(root, { branch: b, token: "t" }, { remoteBase: `file://${remotes}`, allowFile: true });
      expect(r.ok, b).toBe(false);
    }
  });
});

describe.skipIf(WIN)("paths", () => {
  it("isGithubPath matches .github in any case, only at the root", () => {
    expect(isGithubPath(".github/workflows/a.yml")).toBe(true);
    expect(isGithubPath(".GITHUB")).toBe(true);
    expect(isGithubPath("docs/.github/x")).toBe(false);
  });

  it("resolveInside refuses non-strings and absolute paths", () => {
    expect(() => resolveInside(root, 5)).toThrow(PathRefused);
    expect(() => resolveInside(root, "C:\\x")).toThrow(PathRefused);
  });
});

describe.skipIf(WIN)("workspace executor: a session with no repository", () => {
  let dir: string;
  let url: string;
  let stop: () => void;
  const post = async (route: string, body: Record<string, unknown> = {}) => {
    const res = await fetch(`${url}${route}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };

  beforeAll(async () => {
    dir = join(tmp, "ws2", "repo");
    const server = createExecutor({ root: dir, tokenSha256: createHash("sha256").update(SECRET).digest("hex"), git: { remoteBase: `file://${remotes}`, allowFile: true }, log: () => undefined });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stop = () => server.close();
  });
  afterAll(() => stop?.());

  it("tools wait for /v1/init; init makes an empty repo on the work branch, no remote", async () => {
    expect((await post("/v1/list")).body.error).toBe("not_cloned");
    expect((await post("/v1/init", { workBranch: "main" })).status).toBe(400);
    const i = await post("/v1/init", { workBranch: "edgecoder/cloud/norepo1" });
    expect(i.status).toBe(200);
    expect(i.body.branch).toBe("edgecoder/cloud/norepo1");
    expect((await post("/v1/init", { workBranch: "edgecoder/cloud/norepo1" })).body.error).toBe("already_cloned");
    expect((await post("/v1/clone", { repo: "acme/site", workBranch: "edgecoder/cloud/norepo1", token: "t" })).body.error).toBe("already_cloned");
    expect((await post("/v1/write", { path: "hello.txt", content: "hi\n" })).status).toBe(200);
    expect((await post("/v1/git/status")).body).toMatchObject({ branch: "edgecoder/cloud/norepo1" });
    expect((await post("/v1/git/commit", { message: "Hello" })).body.committed).toBe(true);
    expect(() => sh(dir, "remote", "get-url", "origin")).toThrow();
  });

  it("refuses to push until a repo is chosen, then pushes only the cloud branch; the origin can't be swapped", async () => {
    const p = await post("/v1/git/push", { token: "tok" });
    expect(p.status).toBe(409);
    expect(p.body.message).toBe("choose a repo to push");
    expect((await post("/v1/git/remote", { repo: "not a repo" })).status).toBe(400);
    expect((await post("/v1/git/remote", { repo: "acme/site" })).status).toBe(200);
    expect((await post("/v1/git/remote", { repo: "acme/site" })).status).toBe(200);
    expect((await post("/v1/git/remote", { repo: "evil/other" })).status).toBe(409);
    mkdirSync(join(dir, ".github"), { recursive: true });
    writeFileSync(join(dir, ".github", "x.yml"), "on: push\n");
    expect((await post("/v1/git/commit", { message: "sneaky" })).status).toBe(409);
    rmSync(join(dir, ".github"), { recursive: true, force: true });
    const pushed = await post("/v1/git/push", { token: "tok" });
    expect(pushed.status).toBe(200);
    expect(pushed.body).toMatchObject({ pushed: true, branch: "edgecoder/cloud/norepo1", commits: 1 });
    const bare = join(remotes, "acme", "site.git");
    expect(sh(bare, "log", "--oneline", "refs/heads/edgecoder/cloud/norepo1")).toContain("Hello");
    expect(sh(bare, "log", "--oneline", "main")).not.toContain("Hello");
  });
});
