// Open-source license notices for the desktop and iOS apps (Settings > About > Open-source licenses).
//
//   npm run licenses:gen                         # regenerate both (= node scripts/gen-oss-licenses.mjs)
//   node scripts/gen-oss-licenses.mjs desktop    # or just one: desktop | ios
//
// Desktop: the production npm packages in desktop/package-lock.json (license texts from
// desktop/node_modules, so run `npm ci --prefix desktop` first) and the Rust crates the app links
// (`cargo metadata` on desktop/src-tauri; texts from the crate sources cargo downloads).
// iOS: the Swift packages pinned in the Xcode project's Package.resolved (texts from a checkout in
// DerivedData/SourcePackages when there is one, else MANUAL_SWIFT below) plus what they bundle.
//
// Outputs (checked in): desktop/src/lib/oss-licenses.json and
// ios/EdgeCoderIOS/EdgeCoderIOS/Settings/OSSLicenses.json. Each records, per lockfile, its sha256 and
// a digest of the package set parsed from it; tests/common/oss-licenses.test.ts recomputes the digest
// and fails when a lockfile's dependencies changed without a regeneration.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const NPM_LOCK = "desktop/package-lock.json";
export const CARGO_LOCK = "desktop/src-tauri/Cargo.lock";
export const SWIFT_RESOLVED = "ios/EdgeCoderIOS/EdgeCoderIOS.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved";
export const DESKTOP_OUT = "desktop/src/lib/oss-licenses.json";
export const IOS_OUT = "ios/EdgeCoderIOS/EdgeCoderIOS/Settings/OSSLicenses.json";

// ---- Package sets parsed from lockfiles (no node_modules or cargo needed; the test uses these) ----

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** npm: the packages installed for production (not `dev`), as name@version. Links (our workspace) excluded. */
export function npmPackageSet(lockText) {
  const lock = JSON.parse(lockText);
  const out = new Set();
  for (const [path, p] of Object.entries(lock.packages ?? {})) {
    if (!path.includes("node_modules/") || p.dev || p.link) continue;
    out.add(`${npmName(path, p)}@${p.version}`);
  }
  return [...out].sort();
}

function npmName(path, p) {
  return p.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
}

/** Cargo.lock: every crate from a registry or git (local path crates have no `source`). */
export function cargoPackageSet(lockText) {
  const out = new Set();
  for (const block of lockText.split(/^\[\[package\]\]$/m).slice(1)) {
    const name = /^name = "([^"]+)"/m.exec(block)?.[1];
    const version = /^version = "([^"]+)"/m.exec(block)?.[1];
    if (name && version && /^source = /m.test(block)) out.add(`${name}@${version}`);
  }
  return [...out].sort();
}

/** Package.resolved: each pin as identity@version (or @revision when unversioned). */
export function swiftPackageSet(resolvedText) {
  const pins = JSON.parse(resolvedText).pins ?? [];
  return pins.map((p) => `${p.identity}@${p.state?.version ?? p.state?.revision}`).sort();
}

export function lockfileRecord(relPath, parse) {
  const text = readFileSync(join(ROOT, relPath), "utf8");
  return { sha256: sha256(text), packagesSha256: sha256(parse(text).join("\n")) };
}

export const LOCKFILES = {
  desktop: { [NPM_LOCK]: npmPackageSet, [CARGO_LOCK]: cargoPackageSet },
  ios: { [SWIFT_RESOLVED]: swiftPackageSet }
};

// ---- License texts ----

// ThirdPartyNotices: monaco-editor lists the code it bundles there.
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense|third[-_]?party[-_]?notices?)([-._].*)?$/i;

/** Store each distinct text once; packages reference it by key. */
class TextStore {
  texts = {};
  add(text) {
    const norm = text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
    if (!norm) return null;
    const key = sha256(norm).slice(0, 12);
    this.texts[key] = norm;
    return key;
  }
  sorted() {
    return Object.fromEntries(Object.entries(this.texts).sort(([a], [b]) => a.localeCompare(b)));
  }
}

/** License/notice files at the top of a package directory, in name order. */
function licenseFilesIn(dir, extra = []) {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((n) => LICENSE_FILE.test(n) && statSync(join(dir, n)).isFile());
  for (const e of extra) if (e && existsSync(join(dir, e)) && !names.includes(e)) names.push(e);
  return names.sort().map((n) => readFileSync(join(dir, n), "utf8"));
}

const NO_TEXT_NOTE = "The package ships no license file; its license is the one named here (see its repository).";

function repoUrl(repo) {
  if (!repo) return undefined;
  let url = typeof repo === "string" ? repo : repo.url;
  if (!url) return undefined;
  url = url.replace(/^git\+/, "").replace(/\.git$/, "").replace(/^git:\/\//, "https://").replace(/^ssh:\/\/git@/, "https://");
  if (/^github:/.test(url)) url = url.replace(/^github:/, "https://github.com/");
  else if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
  return url;
}

// ---- Desktop ----

/** Targets the desktop app is built for (desktop-release.yml: macOS arm64, Windows x64; Linux builds). */
const DESKTOP_TARGETS = ["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu"];

function desktopNpm(store) {
  const lock = JSON.parse(readFileSync(join(ROOT, NPM_LOCK), "utf8"));
  const seen = new Set();
  const out = [];
  let missing = 0;
  for (const [path, p] of Object.entries(lock.packages ?? {})) {
    if (!path.includes("node_modules/") || p.dev || p.link) continue;
    const name = npmName(path, p);
    if (seen.has(`${name}@${p.version}`)) continue;
    seen.add(`${name}@${p.version}`);
    const dir = join(ROOT, "desktop", path);
    let pkgJson = {};
    if (existsSync(join(dir, "package.json"))) pkgJson = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    else missing++;
    const texts = licenseFilesIn(dir).map((t) => store.add(t)).filter(Boolean);
    const entry = {
      name,
      version: p.version,
      license: normalizeSpdx(p.license ?? pkgJson.license ?? (texts.length === 1 && /^MIT License\b/.test(store.texts[texts[0]]) ? "MIT" : "UNKNOWN")),
      repository: repoUrl(pkgJson.repository) ?? `https://www.npmjs.com/package/${name}`,
      ecosystem: "npm",
      texts
    };
    if (!texts.length) entry.note = NO_TEXT_NOTE;
    out.push(entry);
  }
  if (missing) console.warn(`[oss-licenses] ${missing} npm packages not installed: run \`npm ci --prefix desktop\` for their license texts`);
  return out;
}

function normalizeSpdx(s) {
  return String(s).replace(/^\((.*)\)$/, "$1");
}

function desktopCargo(store) {
  const manifest = join(ROOT, "desktop/src-tauri/Cargo.toml");
  const platforms = DESKTOP_TARGETS.flatMap((t) => ["--filter-platform", t]);
  const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", ...platforms, "--manifest-path", manifest], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  // Walk normal (runtime) dependencies from the app; build-only and dev-only crates are left out.
  const reach = new Set();
  const stack = [meta.resolve.root];
  while (stack.length) {
    const id = stack.pop();
    if (reach.has(id)) continue;
    reach.add(id);
    for (const d of nodes.get(id)?.deps ?? []) {
      if (d.dep_kinds.some((k) => k.kind === null)) stack.push(d.pkg);
    }
  }
  const out = [];
  for (const id of reach) {
    const p = byId.get(id);
    if (!p || !p.source) continue; // the app itself and local path crates
    const texts = licenseFilesIn(dirname(p.manifest_path), [p.license_file]).map((t) => store.add(t)).filter(Boolean);
    const entry = {
      name: p.name,
      version: p.version,
      license: p.license ?? (p.license_file ? "SEE LICENSE FILE" : "UNKNOWN"),
      repository: repoUrl(p.repository) ?? `https://crates.io/crates/${p.name}`,
      ecosystem: "cargo",
      texts
    };
    if (!texts.length) entry.note = NO_TEXT_NOTE;
    out.push(entry);
  }
  return out;
}

// ---- iOS ----

const MIT_BODY = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * The Swift packages we pin, for when no checkout is on this machine (CI, a fresh clone), and what
 * each bundles that has no Package.resolved entry of its own. Add an entry when a pin is added.
 */
const MANUAL_SWIFT = {
  "swift-llama-cpp": {
    name: "swift-llama-cpp",
    license: "MIT",
    text: `MIT License\n\nCopyright (c) 2025 Piotr Gorzelany\n\n${MIT_BODY}`,
    // Package.swift downloads llama.cpp's xcframework (llama + ggml) as a binary target.
    bundles: {
      "1.2.0": [
        {
          name: "llama.cpp (llama, ggml)",
          version: "b6102",
          license: "MIT",
          repository: "https://github.com/ggml-org/llama.cpp",
          text: `MIT License\n\nCopyright (c) 2023-2024 The ggml authors\n\n${MIT_BODY}`
        }
      ]
    }
  }
};

/** A DerivedData checkout of this pin at the pinned revision, if Xcode has resolved packages here. */
function swiftCheckout(identity, revision) {
  const dd = join(homedir(), "Library/Developer/Xcode/DerivedData");
  if (!existsSync(dd)) return null;
  for (const d of readdirSync(dd).filter((n) => n.startsWith("EdgeCoderIOS-")).sort()) {
    const sp = join(dd, d, "SourcePackages");
    try {
      const ws = JSON.parse(readFileSync(join(sp, "workspace-state.json"), "utf8"));
      const dep = ws.object?.dependencies?.find((x) => x.packageRef?.identity === identity);
      if (dep?.state?.checkoutState?.revision === revision) {
        const dir = join(sp, "checkouts", dep.subpath ?? identity);
        if (existsSync(dir)) return dir;
      }
    } catch {
      /* not a resolved workspace */
    }
  }
  return null;
}

function iosPackages(store) {
  const pins = JSON.parse(readFileSync(join(ROOT, SWIFT_RESOLVED), "utf8")).pins ?? [];
  const out = [];
  for (const pin of pins) {
    const version = pin.state?.version ?? pin.state?.revision?.slice(0, 7);
    const manual = MANUAL_SWIFT[pin.identity];
    const checkout = swiftCheckout(pin.identity, pin.state?.revision);
    let texts = checkout ? licenseFilesIn(checkout).map((t) => store.add(t)).filter(Boolean) : [];
    if (!texts.length && manual?.text) texts = [store.add(manual.text)];
    const entry = {
      name: manual?.name ?? pin.identity,
      version,
      license: manual?.license ?? "UNKNOWN",
      repository: pin.location.replace(/\.git$/, ""),
      ecosystem: "swift",
      texts
    };
    if (!manual) console.warn(`[oss-licenses] ${pin.identity}: add it to MANUAL_SWIFT in scripts/gen-oss-licenses.mjs (license id, text)`);
    if (!texts.length) entry.note = NO_TEXT_NOTE;
    out.push(entry);
    for (const b of manual?.bundles?.[pin.state?.version] ?? []) {
      out.push({ name: b.name, version: b.version, license: b.license, repository: b.repository, ecosystem: "swift", texts: [store.add(b.text)] });
    }
    if (manual?.bundles && !manual.bundles[pin.state?.version]) {
      console.warn(`[oss-licenses] ${pin.identity} ${pin.state?.version}: check what it bundles and update MANUAL_SWIFT.bundles`);
    }
  }
  return out;
}

// ---- Output ----

const byName = (a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version, undefined, { numeric: true });

function write(relOut, lockfiles, packages, store) {
  const doc = {
    generatedBy: "node scripts/gen-oss-licenses.mjs",
    lockfiles: Object.fromEntries(Object.entries(lockfiles).map(([path, parse]) => [path, lockfileRecord(path, parse)])),
    packages: packages.sort(byName),
    texts: store.sorted()
  };
  const json = JSON.stringify(doc, null, 1) + "\n";
  writeFileSync(join(ROOT, relOut), json);
  console.log(`[oss-licenses] ${relOut}: ${packages.length} packages, ${Object.keys(doc.texts).length} distinct texts, ${(json.length / 1024).toFixed(0)} KiB`);
}

export function generate(which = ["desktop", "ios"]) {
  if (which.includes("desktop")) {
    const store = new TextStore();
    write(DESKTOP_OUT, LOCKFILES.desktop, [...desktopNpm(store), ...desktopCargo(store)], store);
  }
  if (which.includes("ios")) {
    const store = new TextStore();
    write(IOS_OUT, LOCKFILES.ios, iosPackages(store), store);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  generate(args.length ? args : undefined);
}
