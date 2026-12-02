import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs release tooling, no type declarations
import { keygen, signMinisign } from "../../scripts/release/minisign.mjs";
// @ts-expect-error plain .mjs release tooling, no type declarations
import { extractVerifier, pinnedNextPublicKey, pinnedPublicKey, pinnedPublicKeys } from "../../scripts/release/verify-with-installer.mjs";
import { RELEASE_PUBKEY, RELEASE_PUBKEY_NEXT, RELEASE_PUBKEYS } from "../../src/install/release-key.js";
import { verifyRelease } from "../../src/install/release-verify.js";

/*
 * edgecoder-install update must accept exactly what deploy/install.sh accepts: the TypeScript port
 * and the installer's embedded verify-release.js get the same fixtures and must give the same
 * verdict, and the key the updater pins must be the installer's key.
 */
const root = resolve(__dirname, "../..");
const installSh = readFileSync(join(root, "deploy/install.sh"), "utf8");
const TAG = "agent-v9.9.9";
const ASSET = `edgecoder-agent-${TAG}-linux-x64.tar.gz`;

let work: string;
let key: { publicKey: string; secretKeyPem: string };
let other: { publicKey: string; secretKeyPem: string };
let next: { publicKey: string; secretKeyPem: string };
let shVerifier: string;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "ec-release-verify-"));
  key = keygen();
  other = keygen();
  next = keygen();
  shVerifier = join(work, "verify-release.js");
  writeFileSync(shVerifier, extractVerifier(installSh));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

function fixture(name: string, opts: { signer?: typeof key; tamper?: "tarball" | "sums" | "comment"; noSig?: boolean; tag?: string } = {}) {
  const dir = mkdtempSync(join(work, `${name}-`));
  const tarball = join(dir, ASSET);
  writeFileSync(tarball, Buffer.from(`release bytes ${name}`));
  const sums = `${createHash("sha256").update(readFileSync(tarball)).digest("hex")}  ${ASSET}\n`;
  let sig = signMinisign(Buffer.from(sums), (opts.signer ?? key).secretKeyPem, `tag:${opts.tag ?? TAG} file:SHA256SUMS commit:abc`);
  writeFileSync(join(dir, "SHA256SUMS"), opts.tamper === "sums" ? sums.replace(/^./, (c) => (c === "0" ? "1" : "0")) : sums);
  if (opts.tamper === "tarball") writeFileSync(tarball, Buffer.from(`tampered ${name}`));
  if (opts.tamper === "comment") sig = sig.replace(`tag:${TAG}`, "tag:agent-v99.0.0");
  writeFileSync(join(dir, "SHA256SUMS.minisig"), opts.noSig ? "" : sig);
  return { dir, tarball, sums: readFileSync(join(dir, "SHA256SUMS")), sig: readFileSync(join(dir, "SHA256SUMS.minisig"), "utf8") };
}

/** Run both verifiers; `pub` is one key or the trusted list (the installer gets it comma-separated). */
function both(f: ReturnType<typeof fixture>, pub: string | string[] = key.publicKey, tag = TAG) {
  const ts = verifyRelease(pub, f.sums, f.sig, f.tarball, tag);
  const sh = spawnSync(process.execPath, [shVerifier, Array.isArray(pub) ? pub.join(",") : pub, join(f.dir, "SHA256SUMS"), join(f.dir, "SHA256SUMS.minisig"), f.tarball, tag], { encoding: "utf8" });
  return { ts, shOk: sh.status === 0, shOut: `${sh.stdout}${sh.stderr}` };
}

describe("release verification (TypeScript port of install.sh's verify-release.js)", () => {
  it("pins the same keys (current and next) as deploy/install.sh, deploy/install.ps1 and docs/install.md", () => {
    expect(RELEASE_PUBKEY).toBe(pinnedPublicKey(installSh));
    expect(RELEASE_PUBKEY_NEXT).toBe(pinnedNextPublicKey(installSh));
    expect([...RELEASE_PUBKEYS]).toEqual(pinnedPublicKeys(installSh));
    expect(RELEASE_PUBKEYS).toEqual([RELEASE_PUBKEY, RELEASE_PUBKEY_NEXT].filter(Boolean));
    expect(Object.isFrozen(RELEASE_PUBKEYS)).toBe(true);
    const ps1 = readFileSync(join(root, "deploy/install.ps1"), "utf8");
    expect(ps1).toContain(`$ReleasePubKey = '${RELEASE_PUBKEY}' # release-pubkey`);
    expect(ps1).toContain(`$ReleasePubKeyNext = '${RELEASE_PUBKEY_NEXT}' # release-pubkey-next`);
    const ts = readFileSync(join(root, "src/install/release-key.ts"), "utf8");
    expect(ts).toMatch(/^export const RELEASE_PUBKEY = "[^"]+"; \/\/ release-pubkey$/m);
    expect(ts).toMatch(/^export const RELEASE_PUBKEY_NEXT: string = "[^"]*"; \/\/ release-pubkey-next$/m);
    const doc = readFileSync(join(root, "docs/install.md"), "utf8");
    const docBlock = (tag: string) => new RegExp(`<!-- ${tag} -->([\\s\\S]*?)<!-- /${tag} -->`).exec(doc)![1];
    expect(docBlock("release-pubkey")).toContain(RELEASE_PUBKEY);
    if (RELEASE_PUBKEY_NEXT) expect(docBlock("release-pubkey-next")).toContain(RELEASE_PUBKEY_NEXT);
    else expect(docBlock("release-pubkey-next")).not.toMatch(/RW[A-Za-z0-9+/]{50,}/);
    // Every pinned key is a well-formed minisign Ed25519 key, and their key IDs differ (the
    // signature's key ID picks the key).
    const ids = RELEASE_PUBKEYS.map((k) => {
      const pk = Buffer.from(k, "base64");
      expect(pk.length).toBe(42);
      expect(pk.toString("latin1", 0, 2)).toBe("Ed");
      return pk.subarray(2, 10).toString("hex");
    });
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("all pins list both keys while a rotation is staged", () => {
    // Step 1 of the 2026-12 rotation: trust 3BB9F7E747849FA9 (signs releases) and 1A387CC504BE4A0D.
    // Step 2 (--promote) drops the first one and updates this test.
    const files = ["deploy/install.sh", "deploy/install.ps1", "src/install/release-key.ts", "docs/install.md"].map((rel) => readFileSync(join(root, rel), "utf8"));
    expect(RELEASE_PUBKEYS).toHaveLength(2);
    for (const k of RELEASE_PUBKEYS) for (const text of files) expect(text).toContain(k);
  });

  it("accepts a good release, with the installer's message", () => {
    const r = both(fixture("good"));
    expect(r.ts.ok).toBe(true);
    expect(r.shOk).toBe(true);
    expect(r.ts.message).toBe(r.shOut.trim());
    expect(r.ts.message).toContain(`signed by release key, tag:${TAG}`);
  });

  describe("with two trusted keys (a key rotation)", () => {
    const trusted = () => [key.publicKey, next.publicKey];
    it("accepts a release signed by the current key", () => {
      const r = both(fixture("rot-old"), trusted());
      expect(r.ts.ok, r.ts.message).toBe(true);
      expect(r.shOk, r.shOut).toBe(true);
      expect(r.ts.message).toBe(r.shOut.trim());
    });
    it("accepts a release signed by the next key", () => {
      const r = both(fixture("rot-new", { signer: next }), trusted());
      expect(r.ts.ok, r.ts.message).toBe(true);
      expect(r.shOk, r.shOut).toBe(true);
      expect(r.ts.message).toBe(r.shOut.trim());
    });
    it("accepts it with the keys in either order, as an array or comma-separated", () => {
      const f = fixture("rot-order", { signer: next });
      expect(both(f, [next.publicKey, key.publicKey]).ts.ok).toBe(true);
      expect(verifyRelease(`${key.publicKey},${next.publicKey}`, f.sums, f.sig, f.tarball, TAG).ok).toBe(true);
    });
    it("refuses a release signed by an unrelated key", () => {
      const r = both(fixture("rot-other", { signer: other }), trusted());
      expect(r.ts.ok).toBe(false);
      expect(r.shOk).toBe(false);
      expect(r.ts.message).toMatch(/signed by a different key/);
      expect(r.ts.message).toBe(r.shOut.trim());
    });
    it("refuses an unsigned release", () => {
      const r = both(fixture("rot-nosig", { noSig: true }), trusted());
      expect(r.ts.ok).toBe(false);
      expect(r.shOk).toBe(false);
      expect(r.ts.message).toMatch(/malformed signature file/);
    });
    it("refuses an unrelated key's signature relabelled with a trusted key ID", () => {
      const f = fixture("rot-relabel", { signer: other });
      const lines = f.sig.split("\n");
      const sig = Buffer.from(lines[1], "base64");
      Buffer.from(next.publicKey, "base64").subarray(2, 10).copy(sig, 2);
      lines[1] = sig.toString("base64");
      writeFileSync(join(f.dir, "SHA256SUMS.minisig"), lines.join("\n"));
      const r = both({ ...f, sig: lines.join("\n") }, trusted());
      expect(r.ts.ok).toBe(false);
      expect(r.shOk).toBe(false);
      expect(r.ts.message).toMatch(/BAD SIGNATURE on SHA256SUMS/);
    });
    it("refuses everything when any pinned key is malformed, and when none is", () => {
      const f = fixture("rot-badpin");
      for (const pins of [[key.publicKey, "not-a-key"], [], [""], ","]) {
        const r = both(f, pins as string[]);
        expect(r.ts.ok).toBe(false);
        expect(r.shOk).toBe(false);
        expect(r.ts.message).toMatch(/no valid release public key/);
      }
    });
    it("the real pinned keys refuse a release signed by a throwaway key", () => {
      const r = both(fixture("rot-real", { signer: next }), [...RELEASE_PUBKEYS]);
      expect(r.ts.ok).toBe(false);
      expect(r.shOk).toBe(false);
      expect(r.ts.message).toMatch(/signed by a different key/);
    });
  });

  const bad: Array<[string, () => ReturnType<typeof both>, RegExp]> = [
    ["a tampered tarball", () => both(fixture("tarball", { tamper: "tarball" })), /CHECKSUM MISMATCH/],
    ["a tampered SHA256SUMS", () => both(fixture("sums", { tamper: "sums" })), /BAD SIGNATURE on SHA256SUMS/],
    ["the wrong key", () => both(fixture("wrongkey", { signer: other })), /signed by a different key/],
    ["a missing signature", () => both(fixture("nosig", { noSig: true })), /malformed signature file/],
    ["a forged trusted comment", () => both(fixture("comment", { tamper: "comment" })), /BAD SIGNATURE on the trusted comment/],
    ["a signature for another tag", () => both(fixture("oldtag", { tag: "agent-v1.0.0" })), /the signature is for .*tag:agent-v1\.0\.0/],
    ["no pinned key", () => both(fixture("nokey"), ""), /no valid release public key/]
  ];
  for (const [name, run, why] of bad) {
    it(`refuses ${name}, as the installer does`, () => {
      const r = run();
      expect(r.ts.ok).toBe(false);
      expect(r.shOk).toBe(false);
      expect(r.ts.message).toMatch(why);
      expect(r.ts.message).toBe(r.shOut.trim());
    });
  }
});
