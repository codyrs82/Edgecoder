import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NewProjectError, createNewProject, createScratchProject, isScratchProject, moveScratchProject, projectSlug, templateFiles } from "../../src/apps/ide/new-project.js";

const TOKEN = "new-project-test-token";
process.env.IDE_PROVIDER_TOKEN = TOKEN;
delete process.env.IDE_PROVIDER_HOST;
delete process.env.MESH_AUTH_TOKEN;
const { ideProviderServer: app } = await import("../../src/apps/ide/provider-server.js");
const headers = { host: "127.0.0.1:4304", authorization: `Bearer ${TOKEN}` };

let home: string;
beforeAll(async () => {
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "projects-"));
  process.env.EDGECODER_PROJECTS_DIR = home;
});
afterEach(() => {
  delete process.env.EDGECODER_PROJECTS_DIR;
  rmSync(home, { recursive: true, force: true });
});

describe("new projects", () => {
  it("names the folder from the request", () => {
    expect(projectSlug("Lets build a new webpage")).toBe("webpage");
    expect(projectSlug("Create a todo app with React and a dark theme")).toBe("todo-app-react-dark");
    expect(projectSlug("!!!")).toBe("project");
  });
  it("creates a unique git repository under the projects folder", () => {
    const a = createNewProject("Lets build a new webpage");
    const b = createNewProject("build a webpage");
    expect(a).toBe(join(home, "webpage"));
    expect(b).toBe(join(home, "webpage-2"));
    expect(existsSync(join(a, ".git"))).toBe(true);
  });
  it("uses an exact folder name and location, and refuses one that exists", () => {
    const parent = join(home, "elsewhere");
    mkdirSync(parent);
    const dir = createNewProject("", { folder: "My.Site_2", parentDir: parent });
    expect(dir).toBe(join(parent, "My.Site_2"));
    expect(() => createNewProject("", { folder: "My.Site_2", parentDir: parent })).toThrow(NewProjectError);
  });
  it.each(["../escape", "a/b", "-rf", ".", ".."])("refuses the folder name %j", (folder) => {
    expect(() => createNewProject("", { folder })).toThrow(/isn't a usable folder name/);
  });
  it("refuses a relative or missing location", () => {
    expect(() => createNewProject("x", { parentDir: "relative/dir" })).toThrow(NewProjectError);
    expect(() => createNewProject("x", { parentDir: join(home, "missing") })).toThrow(/isn't a folder/);
  });
  it("writes a template's starter files, and can skip git", () => {
    const web = createNewProject("", { folder: "site", template: "web" });
    expect(readFileSync(join(web, "index.html"), "utf8")).toContain("<title>site</title>");
    expect(existsSync(join(web, "styles.css"))).toBe(true);
    const node = createNewProject("", { folder: "Tool", template: "node", git: false });
    expect(JSON.parse(readFileSync(join(node, "package.json"), "utf8")).name).toBe("tool");
    expect(existsSync(join(node, ".git"))).toBe(false);
    expect(templateFiles("empty", "x")).toEqual({});
  });
});

describe("POST /v1/ide/projects/new", () => {
  const post = (payload: unknown) => app.inject({ method: "POST", url: "/v1/ide/projects/new", headers, payload: payload as object });

  it("creates the project from the sheet's fields and opens it", async () => {
    const r = await post({ name: "Website", folder: "website", template: "web" });
    expect(r.statusCode).toBe(200);
    expect(r.json().projectRoot).toBe(join(home, "website"));
    expect(existsSync(join(home, "website", "index.html"))).toBe(true);
    const open = await app.inject({ method: "GET", url: "/v1/ide/project", headers });
    expect(open.json().projectRoot).toBe(join(home, "website"));
  });
  it("still takes a bare name from chat", async () => {
    const r = await post({ name: "build me a snake game" });
    expect(r.json().projectRoot).toBe(join(home, "snake-game"));
  });
  it("answers 409 for a folder that exists and 400 for bad input", async () => {
    await post({ folder: "dup" });
    const dup = await post({ folder: "dup" });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ error: "exists" });
    expect((await post({ folder: "../x" })).statusCode).toBe(400);
    expect((await post({ template: "rails" })).statusCode).toBe(400);
    expect((await post({ parentDir: "not/absolute" })).statusCode).toBe(400);
  });
});

describe("missing project folders", () => {
  it("POST /v1/ide/project says not_found for a folder that's gone", async () => {
    const r = await app.inject({ method: "POST", url: "/v1/ide/project", headers, payload: { projectRoot: join(home, "gone") } });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ error: "not_found" });
  });
  it("POST /v1/ide/projects/exists answers per folder", async () => {
    mkdirSync(join(home, "here"));
    const r = await app.inject({ method: "POST", url: "/v1/ide/projects/exists", headers, payload: { roots: [join(home, "here"), join(home, "gone")] } });
    expect(r.statusCode).toBe(200);
    expect(r.json().exists).toEqual({ [join(home, "here")]: true, [join(home, "gone")]: false });
  });
});

describe("scratch projects (a Code session with no project)", () => {
  it("POST /v1/ide/projects/new with scratch: <projects>/Scratch/<id>, a git repo, one per call", async () => {
    const a = await app.inject({ method: "POST", url: "/v1/ide/projects/new", headers, payload: { scratch: true } });
    const b = await app.inject({ method: "POST", url: "/v1/ide/projects/new", headers, payload: { scratch: true } });
    expect(a.statusCode).toBe(200);
    const ra = a.json().projectRoot as string;
    const rb = b.json().projectRoot as string;
    expect(ra).not.toBe(rb);
    expect(ra.startsWith(join(home, "Scratch") + sep)).toBe(true);
    expect(isScratchProject(ra)).toBe(true);
    expect(existsSync(join(ra, ".git"))).toBe(true);
    expect(isScratchProject(join(home, "webpage"))).toBe(false);
  });

  it("Choose project: moves only a scratch folder, to a new folder name", async () => {
    const from = createScratchProject();
    writeFileSync(join(from, "index.html"), "<h1>hi</h1>");
    const dest = join(home, "dest");
    mkdirSync(dest);
    mkdirSync(join(dest, "taken"));
    const bad = await app.inject({ method: "POST", url: "/v1/ide/projects/move-scratch", headers, payload: { from: join(home, "webpage"), parentDir: dest, folder: "x" } });
    expect(bad.statusCode).toBe(400);
    expect(() => moveScratchProject(from, dest, "taken")).toThrow(NewProjectError);
    expect(() => moveScratchProject(from, dest, "../up")).toThrow(NewProjectError);
    const r = await app.inject({ method: "POST", url: "/v1/ide/projects/move-scratch", headers, payload: { from, parentDir: dest, folder: "landing" } });
    expect(r.statusCode).toBe(200);
    expect(r.json().projectRoot).toBe(join(dest, "landing"));
    expect(readFileSync(join(dest, "landing", "index.html"), "utf8")).toBe("<h1>hi</h1>");
    expect(existsSync(join(dest, "landing", ".git"))).toBe(true);
    expect(existsSync(from)).toBe(false);
  });
});
