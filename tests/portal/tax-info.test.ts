import Fastify, { type FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { build1099Export, csvCell, profileForYear, reportingThresholdUsd, type AnnualPayoutTotal } from "../../src/portal/tax/export.js";
import { taxGate, taxPolicyFromConfig } from "../../src/portal/tax/policy.js";
import { createPayoutTaxHold, registerTaxInternalRoute, registerTaxRoutes, type TaxCoordinatorClient, type TaxRouteDeps } from "../../src/portal/tax/routes.js";
import { TaxSealer, parseTaxInfoKey } from "../../src/portal/tax/seal.js";
import { MemoryTaxProfileStore, retainUntilMs } from "../../src/portal/tax/store.js";
import { checkEin, checkItin, checkSsn, formExpiresAtMs, validateTaxSubmission } from "../../src/portal/tax/validation.js";
import { registerPayoutRoutes } from "../../src/portal/routes/payouts.js";

/*
 * Host tax info (docs/host-tax-info.md). Test tax IDs are never real: the SSA's reserved
 * advertising range 987-65-4320..4329 (never issued) and EIN prefix 00 (never assigned), which
 * the validator accepts only with allowReservedTestTins. Everything else here is a number the IRS
 * rules make invalid.
 */

const TEST_SSN = "987-65-4321";
const TEST_SSN_DIGITS = "987654321";
const TEST_EIN = "00-1234567";
const TEST_EIN_DIGITS = "001234567";
const ALLOW = { allowReservedTestTins: true };

const w9 = (over: Record<string, unknown> = {}) => ({
  usPerson: true,
  formType: "w9",
  legalName: "Pat Example",
  entityType: "individual",
  address: { line1: "1 Test St", city: "Springfield", region: "IL", postalCode: "62701", country: "US" },
  taxCountry: "US",
  tinKind: "ssn",
  tin: TEST_SSN,
  signature: { name: "Pat Example", certify: true },
  ...over
});
const w8ben = (over: Record<string, unknown> = {}) => ({
  usPerson: false,
  formType: "w8ben",
  legalName: "Ana Beispiel",
  entityType: "individual",
  address: { line1: "Teststrasse 1", city: "Berlin", postalCode: "10115", country: "DE" },
  taxCountry: "DE",
  foreignTin: "TEST-DE-0001",
  signature: { name: "Ana Beispiel", certify: true },
  ...over
});

describe("TIN checks", () => {
  it("refuses SSNs the SSA never issues", () => {
    for (const bad of ["000-12-3456", "666-12-3456", "912-34-5678", "123-00-4567", "123-45-0000", "078-05-1120", "219-09-9999", "111-11-1111", "12345678", "abc-de-fghi"]) {
      expect(checkSsn(bad).ok, bad).toBe(false);
    }
  });
  it("refuses the reserved test range unless tests allow it", () => {
    expect(checkSsn(TEST_SSN)).toMatchObject({ ok: false });
    expect(checkSsn(TEST_SSN, ALLOW)).toEqual({ ok: true, digits: TEST_SSN_DIGITS });
    expect(checkEin(TEST_EIN)).toMatchObject({ ok: false });
    expect(checkEin(TEST_EIN, ALLOW)).toEqual({ ok: true, digits: TEST_EIN_DIGITS });
  });
  it("checks ITIN ranges and EIN prefixes", () => {
    expect(checkItin("123-70-1234").ok).toBe(false); // must start with 9
    expect(checkItin("912-34-5678").ok).toBe(false); // middle 34 is not an ITIN range
    expect(checkItin("912-89-5678").ok).toBe(false); // 89 is not either
    for (const prefix of ["07", "08", "09", "17", "18", "19", "28", "29", "49", "69", "70", "78", "79", "89", "96", "97"]) expect(checkEin(`${prefix}-1234567`).ok, prefix).toBe(false);
  });
});

describe("validateTaxSubmission", () => {
  it("accepts a W-9 and keeps only the last 4 in the plaintext fields", () => {
    const v = validateTaxSubmission(w9(), ALLOW);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.value).toMatchObject({ formType: "w9", formVersion: "W-9 (Rev. March 2024)", usPerson: true, tinKind: "ssn", tinLast4: "4321" });
    const { sealed, ...plain } = v.value;
    expect(JSON.stringify(plain)).not.toContain(TEST_SSN_DIGITS);
    expect(sealed.tin).toBe(TEST_SSN_DIGITS);
    expect(sealed.certificationText).toMatch(/penalties of perjury/);
  });
  it("needs an EIN for corporations and taxed LLCs, the LLC class, and a US address", () => {
    expect(validateTaxSubmission(w9({ entityType: "c_corp", signature: { name: "Pat Example", capacity: "CEO", certify: true } }), ALLOW)).toMatchObject({ ok: false, errors: { tinKind: expect.any(String) } });
    expect(validateTaxSubmission(w9({ entityType: "llc" }), ALLOW)).toMatchObject({ ok: false, errors: { llcTaxClass: expect.any(String) } });
    expect(validateTaxSubmission(w9({ entityType: "llc", llcTaxClass: "disregarded" }), ALLOW).ok).toBe(true);
    expect(validateTaxSubmission(w9({ entityType: "llc", llcTaxClass: "s", tinKind: "ein", tin: TEST_EIN, legalName: "Example LLC", signature: { name: "Pat Example", certify: true } }), ALLOW).ok).toBe(true);
    expect(validateTaxSubmission(w9({ address: { line1: "x", city: "y", region: "", postalCode: "1", country: "DE" } }), ALLOW)).toMatchObject({ ok: false });
  });
  it("refuses backup withholding (no withholding), a wrong signature and a missing certification", () => {
    expect(validateTaxSubmission(w9({ subjectToBackupWithholding: true }), ALLOW)).toMatchObject({ ok: false, errors: { subjectToBackupWithholding: expect.any(String) } });
    expect(validateTaxSubmission(w9({ signature: { name: "Someone Else", certify: true } }), ALLOW)).toMatchObject({ ok: false, errors: { "signature.name": expect.any(String) } });
    expect(validateTaxSubmission(w9({ signature: { name: "Pat Example", certify: false } }), ALLOW)).toMatchObject({ ok: false });
  });
  it("never repeats the TIN in an error", () => {
    const v = validateTaxSubmission(w9({ tin: "666-12-3456" }));
    expect(v.ok).toBe(false);
    expect(JSON.stringify(v)).not.toContain("12-3456");
    expect(JSON.stringify(v)).not.toContain("123456");
    const v2 = validateTaxSubmission(w9({ tin: "x".repeat(41) }));
    expect(JSON.stringify(v2)).not.toContain("xxxx");
  });
  it("W-8BEN: foreign status, a foreign TIN or the reason there is none, an optional treaty claim", () => {
    expect(validateTaxSubmission(w8ben(), ALLOW)).toMatchObject({ ok: true, value: { formType: "w8ben", tinKind: "foreign", tinLast4: "0001" } });
    expect(validateTaxSubmission(w8ben({ foreignTin: "" }), ALLOW)).toMatchObject({ ok: false, errors: { foreignTin: expect.any(String) } });
    expect(validateTaxSubmission(w8ben({ foreignTin: "", foreignTinNotRequired: true }), ALLOW)).toMatchObject({ ok: true, value: { tinKind: "none", tinLast4: null } });
    expect(validateTaxSubmission(w8ben({ taxCountry: "US" }), ALLOW)).toMatchObject({ ok: false });
    expect(validateTaxSubmission(w8ben({ formType: "w9" }), ALLOW)).toMatchObject({ ok: false });
    const treaty = { country: "DE", article: "Article 7", ratePct: 0, incomeType: "Business profits" };
    expect(validateTaxSubmission(w8ben({ treaty }), ALLOW)).toMatchObject({ ok: true, value: { sealed: { treaty: expect.objectContaining({ article: "Article 7" }) } } });
    expect(validateTaxSubmission(w8ben({ treaty: { ...treaty, country: "FR" } }), ALLOW)).toMatchObject({ ok: false });
  });
  it("W-8BEN-E needs an entity status and the signer's capacity", () => {
    const e = w8ben({ formType: "w8ben_e", legalName: "Beispiel GmbH", entityType: "corporation", signature: { name: "Ana Beispiel", certify: true } });
    expect(validateTaxSubmission(e, ALLOW)).toMatchObject({ ok: false, errors: { "signature.capacity": expect.any(String) } });
    expect(validateTaxSubmission({ ...e, signature: { name: "Ana Beispiel", capacity: "Director", certify: true } }, ALLOW).ok).toBe(true);
  });
  it("W-8s expire at the end of the third year after signing; W-9s don't", () => {
    expect(formExpiresAtMs("w9", Date.UTC(2026, 2, 1))).toBeNull();
    expect(new Date(formExpiresAtMs("w8ben", Date.UTC(2026, 2, 1))!).toISOString()).toBe("2029-12-31T23:59:59.999Z");
  });
});

describe("sealing", () => {
  const key = randomBytes(32);
  const sealer = new TaxSealer(key);
  const details = (validateTaxSubmission(w9(), ALLOW) as { ok: true; value: { sealed: never } }).value.sealed;

  it("round-trips, binds to the row and never holds the TIN in the clear", () => {
    const blob = sealer.seal(details, { profileId: "p1", userId: "u1" });
    expect(blob).not.toContain(TEST_SSN_DIGITS);
    expect(Buffer.from(blob.split(".")[3]!, "base64url").toString("latin1")).not.toContain(TEST_SSN_DIGITS);
    expect(sealer.open(blob, { profileId: "p1", userId: "u1" })).toMatchObject({ tin: TEST_SSN_DIGITS });
    expect(sealer.open(blob, { profileId: "p1", userId: "u2" })).toBeNull();
    expect(new TaxSealer(randomBytes(32)).open(blob, { profileId: "p1", userId: "u1" })).toBeNull();
    // Tamper on the decoded bytes, not the base64 text: editing trailing characters can leave the
    // decoded bytes unchanged (unused low bits), so the open would still succeed.
    const flipped = (blobPart: string) => {
      const bytes = Buffer.from(blobPart, "base64url");
      bytes[0] = bytes[0]! ^ 0x01;
      return bytes.toString("base64url");
    };
    for (const i of [3, 2, 1]) {
      const parts = blob.split(".");
      parts[i] = flipped(parts[i]!);
      expect(Buffer.from(parts[i]!, "base64url").equals(Buffer.from(blob.split(".")[i]!, "base64url"))).toBe(false);
      expect(sealer.open(parts.join("."), { profileId: "p1", userId: "u1" })).toBeNull();
    }
    expect(JSON.stringify({ sealer })).not.toContain(key.toString("hex"));
  });
  it("uses its own key: refuses one shared with another portal key", () => {
    const hex = randomBytes(32).toString("hex");
    expect(parseTaxInfoKey({ TAX_INFO_KEY: hex })).toHaveProperty("key");
    expect(parseTaxInfoKey({ TAX_INFO_KEY: hex, PORTAL_CHAT_KEY: hex })).toEqual({ problem: "shared_with_other_key" });
    expect(parseTaxInfoKey({ TAX_INFO_KEY: hex, PORTAL_BOT_SECRETS_KEY: hex })).toEqual({ problem: "shared_with_other_key" });
    expect(parseTaxInfoKey({ TAX_INFO_KEY: "short" })).toEqual({ problem: "malformed" });
    expect(parseTaxInfoKey({})).toEqual({ problem: "unset" });
  });
  it("hashes the signer's IP with a keyed hash", () => {
    expect(sealer.ipHash("203.0.113.7")).toMatch(/^[0-9a-f]{64}$/);
    expect(sealer.ipHash("203.0.113.7")).not.toBe(new TaxSealer(randomBytes(32)).ipHash("203.0.113.7"));
  });
});

describe("the gate", () => {
  const profile = { expiresAtMs: null };
  it("is off by default, has a notice period, then blocks without a valid form", () => {
    const now = Date.UTC(2027, 0, 10);
    expect(taxPolicyFromConfig({})).toEqual({ required: false, enforceFromMs: null });
    expect(taxGate(taxPolicyFromConfig({}), null, now).state).toBe("not_required");
    const notice = taxPolicyFromConfig({ HOST_TAX_INFO_REQUIRED: true, HOST_TAX_INFO_ENFORCE_FROM: "2027-02-01" });
    expect(taxGate(notice, null, now).state).toBe("notice");
    expect(taxGate(notice, null, Date.UTC(2027, 1, 2)).state).toBe("blocked");
    expect(taxGate(notice, profile, now).state).toBe("ok");
    expect(taxGate(taxPolicyFromConfig({ HOST_TAX_INFO_REQUIRED: true }), null, now).state).toBe("blocked");
    expect(taxGate(taxPolicyFromConfig({ HOST_TAX_INFO_REQUIRED: true }), { expiresAtMs: now - 1 }, now)).toMatchObject({ state: "blocked", profile: "expired" });
  });
});

// ── Routes ──

type Harness = { app: FastifyInstance; store: MemoryTaxProfileStore; logs: string[]; audit: Array<Record<string, unknown>>; sealer: TaxSealer };
let apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.map((a) => a.close()));
  apps = [];
});

async function harness(over: Partial<TaxRouteDeps> & { earnings?: boolean | null; totals?: AnnualPayoutTotal[] } = {}): Promise<Harness> {
  const logs: string[] = [];
  const stream = new Writable({ write(chunk, _enc, cb) { logs.push(String(chunk)); cb(); } });
  const app = Fastify({ logger: { level: "trace", stream } });
  apps.push(app);
  const store = new MemoryTaxProfileStore();
  const sealer = new TaxSealer(randomBytes(32));
  const audit: Array<Record<string, unknown>> = [];
  const coordinator: TaxCoordinatorClient = {
    annualTotals: async () => over.totals ?? [],
    annualPayouts: async () => [
      { payoutId: "p1", settledAtMs: Date.UTC(2026, 3, 1), sats: 100_000, btcUsd: 60_000, usd: 60, kind: "auto" },
      { payoutId: "p2", settledAtMs: Date.UTC(2026, 4, 1), sats: 50_000, btcUsd: null, usd: null, kind: "withdraw" }
    ],
    hasEarnings: async () => (over.earnings === undefined ? true : over.earnings)
  };
  const users: Record<string, { userId: string; email: string; admin?: boolean }> = {
    host: { userId: "u-host", email: "host@example.com" },
    buyer: { userId: "u-buyer", email: "buyer@example.com" },
    admin: { userId: "u-admin", email: "admin@example.com", admin: true }
  };
  registerTaxRoutes(app, {
    store,
    sealer,
    keyProblem: null,
    policy: { required: true, enforceFromMs: null },
    coordinator,
    getCurrentUser: async (req) => users[String(req.headers["x-test-user"] ?? "")] ?? null,
    buildAccessContext: async (u) => ({ isSystemAdmin: Boolean((u as { admin?: boolean }).admin) }),
    secondFactor: async (req) => (req.headers["x-test-2fa"] === "ok" ? { ok: true, via: "totp" } : req.headers["x-test-2fa"] === "none" ? { ok: true, via: "not_enabled" } : { ok: false, status: 403, body: { error: "two_factor_required" } }),
    appendAdminAudit: async (e) => (audit.push(e as never), "audit-1"),
    clientIp: () => "203.0.113.7",
    allowReservedTestTins: true,
    ...over
  });
  registerTaxInternalRoute(app, { store, policy: over.policy ?? { required: true, enforceFromMs: null } });
  await app.ready();
  return { app, store, logs, audit, sealer };
}

describe("tax routes", () => {
  it("need a session", async () => {
    const { app } = await harness();
    for (const [method, url] of [["GET", "/portal/api/tax/status"], ["PUT", "/portal/api/tax/profile"], ["GET", "/portal/api/tax/statement?year=2026"], ["POST", "/portal/api/admin/tax/1099-export"]] as const) {
      expect((await app.inject({ method, url, payload: {} })).statusCode, url).toBe(401);
    }
  });

  it("stores the form sealed: no plaintext TIN in the row, the response or the logs", async () => {
    const { app, store, logs } = await harness();
    const r = await app.inject({ method: "PUT", url: "/portal/api/tax/profile", headers: { "x-test-user": "host" }, payload: w9() });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain(TEST_SSN_DIGITS);
    expect(r.body).not.toContain(TEST_SSN);
    expect(r.json().profile).toMatchObject({ form: "W-9", tinLast4: "4321", tinKind: "ssn" });
    expect(store.rows).toHaveLength(1);
    const row = JSON.stringify(store.rows[0]);
    expect(row).not.toContain(TEST_SSN_DIGITS);
    expect(row).not.toContain("Pat Example");
    expect(row).not.toContain("1 Test St");
    expect(row).not.toContain("203.0.113.7");
    const status = await app.inject({ method: "GET", url: "/portal/api/tax/status", headers: { "x-test-user": "host" } });
    expect(status.json()).toMatchObject({ state: "ok", needed: false, show: true, profile: { tinLast4: "4321" } });
    expect(status.body).not.toContain(TEST_SSN_DIGITS);
    const all = logs.join("\n");
    expect(all).not.toContain(TEST_SSN_DIGITS);
    expect(all).not.toContain(TEST_SSN);
    expect(all).toContain("tax_profile_submitted");
  });

  it("a new form supersedes the old one, which is kept for 7 years", async () => {
    const { app, store } = await harness();
    await app.inject({ method: "PUT", url: "/portal/api/tax/profile", headers: { "x-test-user": "host" }, payload: w9() });
    // E6: replacing the form on file needs the second factor (when 2FA is on).
    const refused = await app.inject({ method: "PUT", url: "/portal/api/tax/profile", headers: { "x-test-user": "host" }, payload: w8ben() });
    expect(refused.statusCode).toBe(403);
    expect(store.rows).toHaveLength(1);
    await app.inject({ method: "PUT", url: "/portal/api/tax/profile", headers: { "x-test-user": "host", "x-test-2fa": "ok" }, payload: w8ben() });
    expect(store.rows).toHaveLength(2);
    expect(store.rows[0]!.supersededAtMs).toEqual(expect.any(Number));
    expect(store.rows[0]!.retainUntilMs).toBe(retainUntilMs(store.rows[0]!.supersededAtMs!));
    expect((await store.currentProfile("u-host"))!.formType).toBe("w8ben");
  });

  it("returns field errors without the value", async () => {
    const { app } = await harness();
    const r = await app.inject({ method: "PUT", url: "/portal/api/tax/profile", headers: { "x-test-user": "host" }, payload: w9({ tin: "666-12-3456" }) });
    expect(r.statusCode).toBe(400);
    expect(r.json().errors.tin).toBeTruthy();
    expect(r.body).not.toContain("12-3456");
  });

  it("503 without TAX_INFO_KEY", async () => {
    const { app } = await harness({ sealer: new TaxSealer(null) });
    expect((await app.inject({ method: "PUT", url: "/portal/api/tax/profile", headers: { "x-test-user": "host" }, payload: w9() })).statusCode).toBe(503);
  });

  it("buyers who never earned are never asked", async () => {
    const buyer = await harness({ earnings: false });
    expect((await buyer.app.inject({ method: "GET", url: "/portal/api/tax/status", headers: { "x-test-user": "buyer" } })).json()).toMatchObject({ needed: false, show: false, hasEarnings: false });
    const host = await harness({ earnings: true });
    expect((await host.app.inject({ method: "GET", url: "/portal/api/tax/status", headers: { "x-test-user": "host" } })).json()).toMatchObject({ needed: true, state: "blocked" });
    const unknown = await harness({ earnings: null });
    expect((await unknown.app.inject({ method: "GET", url: "/portal/api/tax/status", headers: { "x-test-user": "host" } })).json()).toMatchObject({ needed: false });
  });

  it("statement: the year's payouts in sats and USD, no TIN", async () => {
    const { app } = await harness();
    await app.inject({ method: "PUT", url: "/portal/api/tax/profile", headers: { "x-test-user": "host" }, payload: w9() });
    const r = await app.inject({ method: "GET", url: "/portal/api/tax/statement?year=2026", headers: { "x-test-user": "host" } });
    expect(r.json()).toMatchObject({ year: 2026, totalSats: 150_000, totalUsd: 60, unpricedPayouts: 1, payee: { name: "Pat Example", form: "W-9", tinLast4: "4321" } });
    expect(r.body).not.toContain(TEST_SSN_DIGITS);
  });

  it("internal tax-status: yes/no only", async () => {
    const { app } = await harness();
    expect((await app.inject({ method: "POST", url: "/internal/payouts/tax-status", payload: { accountId: "acct-u-host" } })).json()).toEqual({ accountId: "acct-u-host", payoutsAllowed: false, state: "blocked", code: "tax_info_required" });
    expect((await app.inject({ method: "POST", url: "/internal/payouts/tax-status", payload: { accountId: "network:fee_pool" } })).json()).toMatchObject({ payoutsAllowed: true });
    await app.inject({ method: "PUT", url: "/portal/api/tax/profile", headers: { "x-test-user": "host" }, payload: w9() });
    const ok = await app.inject({ method: "POST", url: "/internal/payouts/tax-status", payload: { accountId: "acct-u-host" } });
    expect(ok.json()).toEqual({ accountId: "acct-u-host", payoutsAllowed: true, state: "ok" });
    expect(ok.body).not.toContain("4321");
  });
});

describe("withdraw gate", () => {
  async function withdrawApp(policy: { required: boolean; enforceFromMs: number | null }, store = new MemoryTaxProfileStore()) {
    const app = Fastify();
    apps.push(app);
    registerPayoutRoutes(
      app,
      { EXTERNAL_HTTP_TIMEOUT_MS: 1000, PORTAL_SERVICE_TOKEN: "t", discoverCoordinatorUrlsForPortal: async () => [], getCurrentUser: async () => ({ userId: "u-host", email: "host@example.com" }) } as never,
      {
        store: {} as never,
        emailConfigured: false,
        codeTtlMs: 60_000,
        dailyCapSats: 0,
        sendCode: async () => undefined,
        generateSixDigitCode: () => "123456",
        sha256Hex: (v) => v,
        secureCompare: (a, b) => a === b,
        taxHold: createPayoutTaxHold({ store, policy })
      }
    );
    await app.ready();
    return app;
  }
  const payload = { bolt11: "lnbc" + "1".repeat(40) };

  it("off: withdrawals are not gated", async () => {
    const app = await withdrawApp({ required: false, enforceFromMs: null });
    const r = await app.inject({ method: "POST", url: "/wallet/payouts/withdraw", payload });
    expect(r.json().code).not.toBe("tax_info_required");
  });
  it("on: refused with tax_info_required until a form is on file; paid during the notice period", async () => {
    const blocked = await withdrawApp({ required: true, enforceFromMs: null });
    const r = await blocked.inject({ method: "POST", url: "/wallet/payouts/withdraw", payload });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ ok: false, code: "tax_info_required", url: "/portal/settings/tax" });
    const notice = await withdrawApp({ required: true, enforceFromMs: Date.now() + 86_400_000 });
    expect((await notice.inject({ method: "POST", url: "/wallet/payouts/withdraw", payload })).json().code).not.toBe("tax_info_required");
    const store = new MemoryTaxProfileStore();
    const v = validateTaxSubmission(w9(), ALLOW);
    if (!v.ok) throw new Error("fixture");
    await store.insertProfile({ profileId: "p", userId: "u-host", submission: v.value, sealedDetails: "tax1.a.b.c", signedAtMs: Date.now(), signatureIpHash: "h", expiresAtMs: null });
    const filed = await withdrawApp({ required: true, enforceFromMs: null }, store);
    expect((await filed.inject({ method: "POST", url: "/wallet/payouts/withdraw", payload })).json().code).not.toBe("tax_info_required");
  });
});

describe("1099 export", () => {
  const totals: AnnualPayoutTotal[] = [
    { accountId: "acct-u-host", payouts: 3, sats: 1_000_000, usd: 600, unpricedPayouts: 0 },
    { accountId: "acct-u-foreign", payouts: 1, sats: 10_000, usd: 6, unpricedPayouts: 0 },
    { accountId: "acct-u-noform", payouts: 2, sats: 500_000, usd: 599.994, unpricedPayouts: 1 },
    { accountId: "network:fee_pool", payouts: 9, sats: 9, usd: 9, unpricedPayouts: 0 }
  ];

  it("is admin only, needs a second factor (not just a session) and the typed confirmation", async () => {
    const { app } = await harness({ totals });
    const post = (user: string, twofa: string, payload: unknown) => app.inject({ method: "POST", url: "/portal/api/admin/tax/1099-export", headers: { "x-test-user": user, "x-test-2fa": twofa }, payload: payload as never });
    expect((await post("host", "ok", { year: 2026, confirm: "EXPORT 2026" })).statusCode).toBe(403);
    expect((await post("admin", "missing", { year: 2026, confirm: "EXPORT 2026" })).json()).toEqual({ error: "two_factor_required" });
    expect((await post("admin", "none", { year: 2026, confirm: "EXPORT 2026" })).json().error).toBe("two_factor_enrollment_required");
    expect((await post("admin", "ok", { year: 2026, confirm: "yes" })).json().error).toBe("confirm_required");
  });

  it("exports US payees with the full TIN, audits counts only, and flags thresholds", async () => {
    const h = await harness({ totals });
    await h.app.inject({ method: "PUT", url: "/portal/api/tax/profile", headers: { "x-test-user": "host" }, payload: w9() });
    const v = validateTaxSubmission(w8ben(), ALLOW);
    if (!v.ok) throw new Error("fixture");
    await h.store.insertProfile({ profileId: "pf", userId: "u-foreign", submission: v.value, sealedDetails: h.sealer.seal(v.value.sealed, { profileId: "pf", userId: "u-foreign" }), signedAtMs: Date.UTC(2026, 0, 2), signatureIpHash: "h", expiresAtMs: null });
    const r = await h.app.inject({ method: "POST", url: "/portal/api/admin/tax/1099-export", headers: { "x-test-user": "admin", "x-test-2fa": "ok" }, payload: { year: 2026, confirm: "EXPORT 2026" } });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toMatch(/text\/csv/);
    expect(r.headers["cache-control"]).toBe("no-store");
    const lines = r.body.trim().split("\r\n");
    expect(lines).toHaveLength(3); // header, the W-9 payee, the payee with no form; not the W-8 one or the fee pool
    const host = lines.find((l) => l.includes("acct-u-host"))!;
    expect(host).toContain('"987-65-4321"');
    expect(host).toContain('"Pat Example"');
    expect(host).toContain('"600.00"');
    expect(host).toContain('"yes","2000","no"'); // over $600; 2026 threshold $2,000 not met
    const noform = lines.find((l) => l.includes("acct-u-noform"))!;
    expect(noform).toContain('"missing_form"');
    expect(noform).toContain('"599.99"');
    expect(noform).toContain('"no","2000","no"');
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]).toMatchObject({ action: "tax.1099_export", actorUserId: "u-admin", detail: expect.objectContaining({ year: 2026, rows: 2, usPayees: 1, missingForms: 1, foreignPayees: 1, over600: 1 }) });
    expect(JSON.stringify(h.audit)).not.toContain("987");
    expect(h.logs.join("\n")).not.toContain(TEST_SSN);
  });

  it("thresholds, the form in force for the year, and CSV injection", () => {
    expect(reportingThresholdUsd(2025)).toBe(600);
    expect(reportingThresholdUsd(2026)).toBe(2000);
    const p = (createdAtMs: number) => ({ createdAtMs }) as never;
    expect(profileForYear([p(Date.UTC(2025, 5, 1)), p(Date.UTC(2027, 1, 1))], 2026)).toMatchObject({ createdAtMs: Date.UTC(2025, 5, 1) });
    expect(profileForYear([p(Date.UTC(2027, 1, 1))], 2026)).toMatchObject({ createdAtMs: Date.UTC(2027, 1, 1) });
    expect(csvCell("=HYPERLINK(1)")).toBe(`"'=HYPERLINK(1)"`);
    expect(csvCell('a"b')).toBe('"a""b"');
    const sealer = new TaxSealer(randomBytes(32));
    const out = build1099Export({ year: 2026, totals: [{ accountId: "acct-x", payouts: 1, sats: 1, usd: 2000, unpricedPayouts: 0 }], profiles: [], sealer });
    expect(out.summary).toMatchObject({ rows: 1, missingForms: 1, meetsThreshold: 1 });
  });
});

describe("retention", () => {
  it("deleted accounts' forms are kept 7 years, then swept", async () => {
    const store = new MemoryTaxProfileStore();
    const v = validateTaxSubmission(w9(), ALLOW);
    if (!v.ok) throw new Error("fixture");
    const t0 = Date.UTC(2026, 0, 1);
    await store.insertProfile({ profileId: "a", userId: "u1", submission: v.value, sealedDetails: "s", signedAtMs: t0, signatureIpHash: "h", expiresAtMs: null });
    await store.insertProfile({ profileId: "b", userId: "u2", submission: v.value, sealedDetails: "s", signedAtMs: t0, signatureIpHash: "h", expiresAtMs: null });
    expect(store.detachForDeletion("u1", t0)).toBe(1);
    expect(await store.currentProfile("u1")).toBeNull();
    expect(await store.sweepExpired(Date.UTC(2032, 11, 31))).toBe(0);
    expect(await store.sweepExpired(Date.UTC(2033, 0, 2))).toBe(1);
    expect(store.rows.map((r) => r.userId)).toEqual(["u2"]); // a live account's current form is never swept
  });
});
