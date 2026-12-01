// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * New projects: <projects folder>/<name> (default ~/EdgeCoder), a fresh git repository.
 * Started from chat (a folder name made from the request) or from the desktop's New project
 * sheet (an exact folder name, a location, a starter template, and whether to init git).
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { gitExecEnv, hardenedGitArgs } from "./git-safe.js";
import { validFolderName } from "./git-setup.js";
import { getProjectsFolder } from "./repo-connect.js";

/** The projects folder (Settings → General), default ~/EdgeCoder. */
export function projectsHome(): string {
  return getProjectsFolder().path;
}

/** A folder name from the user's words: lowercase, dashes, a few words. */
export function projectSlug(text: string): string {
  const stop = new Set(["a", "an", "the", "me", "us", "lets", "let's", "please", "build", "create", "make", "new", "write", "code", "generate", "for", "my", "i", "want", "to", "can", "you", "start", "with", "that", "of", "and", "in", "using", "simple", "some"]);
  const words = text.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/).filter((w) => w && !stop.has(w));
  return words.slice(0, 4).join("-").slice(0, 40).replace(/-+$/, "") || "project";
}

export const PROJECT_TEMPLATES = ["empty", "web", "node"] as const;
export type ProjectTemplate = (typeof PROJECT_TEMPLATES)[number];

export interface NewProjectOptions {
  /** Where the folder goes (an existing absolute folder). Default: the projects folder. */
  parentDir?: string;
  /** The exact folder name. Without it the name comes from `name` (projectSlug) and is made unique. */
  folder?: string;
  /** Starter files. Default: empty. */
  template?: ProjectTemplate;
  /** `git init` on main. Default: true. */
  git?: boolean;
}

export class NewProjectError extends Error {
  constructor(readonly code: "invalid" | "exists", message: string) {
    super(message);
  }
}

/** Starter files for each template, by project-relative path. */
export function templateFiles(template: ProjectTemplate, title: string): Record<string, string> {
  const readme = `# ${title}\n`;
  if (template === "web") {
    return {
      "README.md": `${readme}\nA static website. Open index.html in a browser, or use the preview in EdgeCoder.\n`,
      "index.html": `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n    <title>${title}</title>\n    <link rel="stylesheet" href="styles.css" />\n  </head>\n  <body>\n    <main>\n      <h1>${title}</h1>\n    </main>\n    <script src="script.js"></script>\n  </body>\n</html>\n`,
      "styles.css": "body {\n  margin: 0;\n  font-family: system-ui, sans-serif;\n}\n\nmain {\n  max-width: 720px;\n  margin: 0 auto;\n  padding: 48px 24px;\n}\n",
      "script.js": "",
    };
  }
  if (template === "node") {
    const pkgName = title.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+/, "") || "project";
    return {
      "README.md": `${readme}\nRun it with \`npm start\`.\n`,
      "package.json": `${JSON.stringify({ name: pkgName, version: "0.1.0", private: true, type: "module", scripts: { start: "node index.js", test: "node --test" } }, null, 2)}\n`,
      "index.js": 'console.log("Hello from ' + pkgName + '");\n',
      ".gitignore": "node_modules/\n.env\n",
    };
  }
  return {};
}

/** Create the folder, add the template's files, `git init` it; returns its absolute path. */
export function createNewProject(name: string, opts: NewProjectOptions = {}): string {
  let home: string;
  if (opts.parentDir !== undefined) {
    if (!isAbsolute(opts.parentDir)) throw new NewProjectError("invalid", "Pick a folder for the project.");
    if (!existsSync(opts.parentDir) || !statSync(opts.parentDir).isDirectory()) throw new NewProjectError("invalid", `${opts.parentDir} isn't a folder.`);
    home = opts.parentDir;
  } else {
    home = projectsHome();
    mkdirSync(home, { recursive: true });
  }
  let dir: string;
  if (opts.folder !== undefined) {
    if (!validFolderName(opts.folder)) throw new NewProjectError("invalid", `"${opts.folder}" isn't a usable folder name. Use letters, numbers, dots, dashes and underscores.`);
    dir = join(home, opts.folder);
    if (existsSync(dir)) throw new NewProjectError("exists", `${dir} already exists. Pick another name.`);
  } else {
    const base = projectSlug(name);
    dir = join(home, base);
    for (let n = 2; existsSync(dir); n++) dir = join(home, `${base}-${n}`);
  }
  mkdirSync(dir);
  const title = opts.folder ?? (name.trim() || "project");
  for (const [rel, content] of Object.entries(templateFiles(opts.template ?? "empty", title))) {
    writeFileSync(join(dir, rel), content);
  }
  if (opts.git !== false) {
    try {
      execFileSync("git", hardenedGitArgs(["init", "-q", "-b", "main"]), { env: gitExecEnv(), cwd: dir, stdio: "ignore", timeout: 10_000 });
    } catch {
      // git missing: still a usable folder
    }
  }
  return dir;
}

/** The folder scratch sessions live in: <projects folder>/Scratch. */
export function scratchHome(): string {
  return join(projectsHome(), "Scratch");
}

/** True for a folder made by createScratchProject (directly under scratchHome()). */
export function isScratchProject(root: string): boolean {
  // Exactly one level under scratchHome(), on any platform's separators.
  return dirname(resolve(root)) === resolve(scratchHome()) && /^[a-z0-9]{6,12}$/.test(basename(root));
}

/**
 * A Code session started with no project: a fresh, git-initialized folder of its own,
 * <projects folder>/Scratch/<short id>. It can be moved to a real folder later (the session follows).
 */
export function createScratchProject(): string {
  const home = scratchHome();
  mkdirSync(home, { recursive: true });
  let dir = "";
  for (let i = 0; i < 20; i++) {
    const id = randomBytes(6).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
    if (id.length < 6) continue;
    dir = join(home, id);
    if (!existsSync(dir)) break;
    dir = "";
  }
  if (!dir) throw new NewProjectError("exists", "Couldn't pick a name for the scratch folder.");
  return createNewProject("", { parentDir: home, folder: dir.slice(home.length + 1), template: "empty", git: true });
}

/**
 * "Choose project" for a session that started in a scratch folder: move the folder (its files and
 * git history) to <parentDir>/<folder>. Only scratch folders move this way; the caller moves the
 * chats and sessions with it (sessions/reroot). Returns the new folder.
 */
export function moveScratchProject(from: string, parentDir: string, folder: string): string {
  if (!isScratchProject(from) || !existsSync(from) || !statSync(from).isDirectory()) throw new NewProjectError("invalid", "Only a scratch folder can be moved this way.");
  if (!isAbsolute(parentDir) || !existsSync(parentDir) || !statSync(parentDir).isDirectory()) throw new NewProjectError("invalid", "Pick a folder to move it to.");
  if (!validFolderName(folder)) throw new NewProjectError("invalid", `"${folder}" isn't a usable folder name. Use letters, numbers, dots, dashes and underscores.`);
  const to = join(parentDir, folder);
  if (existsSync(to)) throw new NewProjectError("exists", `${to} already exists. Pick another name.`);
  if (resolve(to).startsWith(resolve(from) + sep)) throw new NewProjectError("invalid", "Pick a folder outside the scratch folder.");
  try {
    renameSync(from, to);
  } catch (err) {
    // Another disk: copy, then remove the scratch folder.
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    cpSync(from, to, { recursive: true, preserveTimestamps: true });
    rmSync(from, { recursive: true, force: true });
  }
  return to;
}
