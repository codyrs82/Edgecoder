// The open-source license notices (Settings > About in the desktop and iOS apps) are generated from the
// lockfiles. This fails when a lockfile's dependency set changed since they were generated. It parses
// the lockfiles only (no node_modules, cargo or network), and compares package sets rather than raw
// bytes, so a lockfile reformat or a dev-only npm change doesn't trip it but a new or bumped package does.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DESKTOP_OUT, IOS_OUT, LOCKFILES, ROOT, cargoPackageSet, lockfileRecord, npmPackageSet, swiftPackageSet } from "../../scripts/gen-oss-licenses.mjs";

type Notices = {
  lockfiles: Record<string, { sha256: string; packagesSha256: string }>;
  packages: { name: string; version: string; license: string; texts: string[]; note?: string }[];
  texts: Record<string, string>;
};

const load = (rel: string): Notices => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));

describe.each([
  ["desktop", DESKTOP_OUT],
  ["ios", IOS_OUT]
] as const)("%s open-source licenses", (app, out) => {
  const notices = load(out);
  const parsers = LOCKFILES[app] as Record<string, (text: string) => string[]>;

  it.each(Object.keys(parsers))("is up to date with %s", (lockfile) => {
    const recorded = notices.lockfiles[lockfile];
    const current = lockfileRecord(lockfile, parsers[lockfile]);
    expect(
      recorded?.packagesSha256,
      `${lockfile} has different dependencies than ${out} was generated from. Regenerate: npm ci --prefix desktop && npm run licenses:gen (needs cargo; see scripts/gen-oss-licenses.mjs), and commit the result.`
    ).toBe(current.packagesSha256);
  });

  it("references only texts it contains, and every package has a text or a note", () => {
    for (const p of notices.packages) {
      for (const k of p.texts) expect(notices.texts[k], `${p.name}: missing text ${k}`).toBeTypeOf("string");
      expect(p.texts.length > 0 || !!p.note, `${p.name} has neither a license text nor a note`).toBe(true);
      expect(p.license, `${p.name}: license`).not.toBe("");
    }
  });
});

describe("lockfile package sets", () => {
  it("npm: production packages only, deduplicated, links skipped", () => {
    const lock = JSON.stringify({
      packages: {
        "": { name: "app" },
        "node_modules/a": { version: "1.0.0" },
        "node_modules/b": { version: "2.0.0", dev: true },
        "node_modules/x/node_modules/a": { version: "1.0.0" },
        "node_modules/x/node_modules/a2": { version: "0.1.0", name: "a" },
        "node_modules/@scope/c": { version: "3.0.0" },
        "node_modules/@edgecoder/tokens": { resolved: "../packages/tokens", link: true }
      }
    });
    expect(npmPackageSet(lock)).toEqual(["@scope/c@3.0.0", "a@0.1.0", "a@1.0.0"]);
  });

  it("cargo: registry and git crates, not local path crates", () => {
    const lock = `version = 4\n\n[[package]]\nname = "app"\nversion = "1.0.0"\ndependencies = ["serde"]\n\n[[package]]\nname = "serde"\nversion = "1.0.200"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "x"\n`;
    expect(cargoPackageSet(lock)).toEqual(["serde@1.0.200"]);
  });

  it("swift: pins by version, else revision", () => {
    const resolved = JSON.stringify({ pins: [{ identity: "b", state: { revision: "abc" } }, { identity: "a", state: { revision: "def", version: "1.2.0" } }], version: 3 });
    expect(swiftPackageSet(resolved)).toEqual(["a@1.2.0", "b@abc"]);
  });
});
