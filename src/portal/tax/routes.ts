// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Host tax info routes (docs/host-tax-info.md):
 *   GET  /portal/api/tax/status              the account's form on file (no TIN: form, last 4, dates) and whether payouts need it
 *   PUT  /portal/api/tax/profile             submit a W-9 / W-8BEN / W-8BEN-E (sealed with TAX_INFO_KEY; nothing is echoed back)
 *   GET  /portal/api/tax/statement?year=     the payee's annual earnings statement (payouts in sats and USD; no TIN)
 *   POST /portal/api/admin/tax/1099-export   system admins, with a second factor: the year's 1099 CSV (TINs), audited
 *   POST /internal/payouts/tax-status        coordinators: may this account be paid? (yes/no only, never tax details)
 *
 * A TIN is accepted once and never leaves the portal again except in the admin export: responses
 * carry only its last 4, error messages never repeat it, and nothing here logs request bodies.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { WALLET_RATE_LIMIT } from "../security.js";
import type { SecondFactorGate } from "../routes/account-security.js";
import type { AdminAuditEntry } from "../account-admin.js";
import { build1099Export, roundUsd, type AnnualPayoutTotal } from "./export.js";
import { TAX_INFO_URL, taxGate, taxInfoRequiredBody, type TaxGate, type TaxPolicy } from "./policy.js";
import type { TaxKeyProblem, TaxSealer } from "./seal.js";
import type { TaxProfileRow, TaxProfileStore } from "./store.js";
import { TAX_FORM_LABELS, formExpiresAtMs, validateTaxSubmission } from "./validation.js";

type User = { userId: string; email: string };

/** One paid payout in a year, as the coordinator reports it. */
export interface AnnualPayoutLine {
  payoutId: string;
  settledAtMs: number;
  sats: number;
  btcUsd: number | null;
  usd: number | null;
  kind: string;
}

/** What the routes need from the coordinator (portal service token; src/swarm/coordinator/routes/economy.ts). */
export interface TaxCoordinatorClient {
  /** Paid payouts per account in the year; null when no coordinator answered. */
  annualTotals(year: number): Promise<AnnualPayoutTotal[] | null>;
  /** One account's paid payouts in the year; null when no coordinator answered. */
  annualPayouts(year: number, accountId: string): Promise<AnnualPayoutLine[] | null>;
  /** Whether the account ever earned (earned or paid sats > 0); null when unknown. */
  hasEarnings(accountId: string): Promise<boolean | null>;
}

export interface TaxRouteDeps {
  store: TaxProfileStore | null;
  sealer: TaxSealer;
  keyProblem: TaxKeyProblem | null;
  policy: TaxPolicy;
  coordinator: TaxCoordinatorClient;
  getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<User | null>;
  buildAccessContext: (user: User) => Promise<{ isSystemAdmin: boolean }>;
  secondFactor: SecondFactorGate | null;
  appendAdminAudit: ((e: Omit<AdminAuditEntry, "auditId" | "atMs">) => Promise<string>) | null;
  clientIp: (req: FastifyRequest) => string;
  /** Tests only: accept the never-issued test TINs (src/portal/tax/validation.ts). */
  allowReservedTestTins?: boolean;
  now?: () => number;
}

/** The form on file, as the account may see it. */
export function publicProfile(p: TaxProfileRow | null) {
  if (!p) return null;
  return {
    formType: p.formType,
    form: TAX_FORM_LABELS[p.formType],
    formVersion: p.formVersion,
    usPerson: p.usPerson,
    entityType: p.entityType,
    taxCountry: p.taxCountry,
    tinKind: p.tinKind,
    tinLast4: p.tinLast4,
    signedAtMs: p.signedAtMs,
    expiresAtMs: p.expiresAtMs
  };
}

/** The account's gate (flag, notice period, form on file). */
export async function accountTaxGate(d: Pick<TaxRouteDeps, "store" | "policy" | "now">, userId: string): Promise<TaxGate> {
  const now = (d.now ?? Date.now)();
  if (!d.policy.required) return taxGate(d.policy, null, now);
  const profile = d.store ? await d.store.currentProfile(userId) : null;
  return taxGate(d.policy, profile, now);
}

/** For the withdraw route: the refusal when the account's payouts are blocked, else null. */
export function createPayoutTaxHold(d: Pick<TaxRouteDeps, "store" | "policy" | "now">) {
  return async (userId: string): Promise<{ status: number; body: Record<string, unknown> } | null> => {
    if (!d.policy.required) return null;
    const gate = await accountTaxGate(d, userId);
    return gate.state === "blocked" ? { status: 403, body: taxInfoRequiredBody(gate) } : null;
  };
}

const yearQuery = z.object({ year: z.coerce.number().int().min(2020).max(2100) });
const exportBody = z.object({ year: z.number().int().min(2020).max(2100), confirm: z.string().max(40) });

export function registerTaxRoutes(app: FastifyInstance, d: TaxRouteDeps): void {
  const now = () => (d.now ?? Date.now)();

  async function signedIn(req: FastifyRequest, reply: FastifyReply): Promise<User | null> {
    const user = await d.getCurrentUser(req as never);
    if (!user) {
      reply.code(401).send({ error: "not_authenticated" });
      return null;
    }
    return user;
  }

  app.get("/portal/api/tax/status", async (req, reply) => {
    const user = await signedIn(req, reply);
    if (!user) return reply;
    const profile = d.store ? await d.store.currentProfile(user.userId) : null;
    const gate = taxGate(d.policy, profile, now());
    // Buyers who never earned are never asked: "needed" only for an account with earnings.
    const hasEarnings = d.policy.required && gate.profile !== "valid" ? await d.coordinator.hasEarnings(`acct-${user.userId}`).catch(() => null) : null;
    const needed = (gate.state === "notice" || gate.state === "blocked") && hasEarnings === true;
    return reply.header("cache-control", "no-store").send({
      required: d.policy.required,
      state: gate.state,
      profileState: gate.profile,
      enforceFromMs: gate.enforceFromMs,
      hasEarnings,
      needed,
      /** Whether the apps show a "Tax info" row: a form is on file, or one is needed. */
      show: Boolean(profile) || needed,
      configured: d.sealer.enabled && Boolean(d.store),
      profile: publicProfile(profile),
      url: TAX_INFO_URL
    });
  });

  app.put("/portal/api/tax/profile", { config: { rateLimit: WALLET_RATE_LIMIT } }, async (req, reply) => {
    const user = await signedIn(req, reply);
    if (!user) return reply;
    if (!d.store || !d.sealer.enabled) {
      req.log.warn({ problem: d.keyProblem ?? "no_store" }, "tax_info_not_configured");
      return reply.code(503).send({ error: "tax_info_not_configured", detail: "Tax info can't be saved on this server yet. Try again later." });
    }
    // E6: replacing a form already on file (where 1099 income is reported) needs the second factor when 2FA is on.
    if (d.secondFactor && (await d.store.currentProfile(user.userId))) {
      const check = await d.secondFactor(req, user);
      if (!check.ok) return reply.code(check.status).send(check.body);
    }
    const v = validateTaxSubmission(req.body ?? {}, { allowReservedTestTins: d.allowReservedTestTins });
    if (!v.ok) return reply.code(400).send({ error: "invalid_tax_info", errors: v.errors });
    const profileId = randomUUID();
    const signedAtMs = now();
    const sealedDetails = d.sealer.seal(v.value.sealed, { profileId, userId: user.userId });
    await d.store.insertProfile({
      profileId,
      userId: user.userId,
      submission: v.value,
      sealedDetails,
      signedAtMs,
      signatureIpHash: d.sealer.ipHash(d.clientIp(req)),
      expiresAtMs: formExpiresAtMs(v.value.formType, signedAtMs)
    });
    // Logged without any detail of the form.
    req.log.info({ userId: user.userId, form: v.value.formType }, "tax_profile_submitted");
    const profile = await d.store.currentProfile(user.userId);
    return reply.header("cache-control", "no-store").send({ ok: true, profile: publicProfile(profile) });
  });

  app.get("/portal/api/tax/statement", async (req, reply) => {
    const user = await signedIn(req, reply);
    if (!user) return reply;
    const q = yearQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "invalid_year" });
    const lines = await d.coordinator.annualPayouts(q.data.year, `acct-${user.userId}`);
    if (!lines) return reply.code(502).send({ error: "payouts_unavailable", detail: "Could not load your payouts. Try again later." });
    const profile = d.store ? await d.store.currentProfile(user.userId) : null;
    const details = profile ? d.sealer.open(profile.sealedDetails, { profileId: profile.profileId, userId: user.userId }) : null;
    const priced = lines.filter((l) => l.usd !== null);
    return reply.header("cache-control", "no-store").send({
      year: q.data.year,
      payee: { name: details?.businessName || details?.legalName || null, form: profile ? TAX_FORM_LABELS[profile.formType] : null, tinLast4: profile?.tinLast4 ?? null },
      payouts: lines.map((l) => ({ settledAtMs: l.settledAtMs, sats: l.sats, btcUsd: l.btcUsd, usd: l.usd === null ? null : roundUsd(l.usd), kind: l.kind })),
      totalSats: lines.reduce((a, l) => a + l.sats, 0),
      totalUsd: roundUsd(priced.reduce((a, l) => a + (l.usd ?? 0), 0)),
      unpricedPayouts: lines.length - priced.length
    });
  });

  app.post("/portal/api/admin/tax/1099-export", { config: { rateLimit: WALLET_RATE_LIMIT } }, async (req, reply) => {
    const user = await signedIn(req, reply);
    if (!user) return reply;
    if (!(await d.buildAccessContext(user)).isSystemAdmin) return reply.code(403).send({ error: "admin_only" });
    if (!d.store || !d.sealer.enabled || !d.appendAdminAudit) return reply.code(503).send({ error: "tax_info_not_configured" });
    // Re-auth: TINs leave only with a second factor, even inside the admin step-up window rules.
    if (!d.secondFactor) return reply.code(503).send({ error: "two_factor_not_configured" });
    const check = await d.secondFactor(req, user);
    if (!check.ok) return reply.code(check.status).send(check.body);
    if (check.via === "not_enabled") {
      return reply.code(403).send({ error: "two_factor_enrollment_required", detail: "Turn on two-factor authentication (Settings > Profile) to export tax IDs." });
    }
    const parsed = exportBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", detail: "Send { year, confirm: \"EXPORT <year>\" }." });
    const { year } = parsed.data;
    if (parsed.data.confirm !== `EXPORT ${year}`) return reply.code(400).send({ error: "confirm_required", detail: `Type EXPORT ${year} to confirm.` });
    const totals = await d.coordinator.annualTotals(year);
    if (!totals) return reply.code(502).send({ error: "payouts_unavailable" });
    const { csv, summary } = build1099Export({ year, totals, profiles: await d.store.listAllProfiles(), sealer: d.sealer });
    // Audited before the file leaves (counts only, never names or TINs).
    const auditId = await d.appendAdminAudit({ actorUserId: user.userId, actorEmail: user.email, action: "tax.1099_export", targetUserId: null, targetEmailHint: null, detail: { ...summary, via: check.via } });
    req.log.info({ auditId, year, rows: summary.rows }, "tax_1099_export");
    return reply
      .header("cache-control", "no-store")
      .header("content-disposition", `attachment; filename="edgecoder-1099-${year}.csv"`)
      .header("x-audit-id", auditId)
      .type("text/csv; charset=utf-8")
      .send(csv);
  });
}

/** Coordinators ask before paying an account (src/swarm/coordinator/payouts.ts). Registered in the /internal plugin. */
export function registerTaxInternalRoute(internal: FastifyInstance, d: Pick<TaxRouteDeps, "store" | "policy" | "now">): void {
  internal.post("/internal/payouts/tax-status", async (req, reply) => {
    const parsed = z.object({ accountId: z.string().min(6).max(140) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const { accountId } = parsed.data;
    // Only portal accounts are gated (system accounts such as the fee pool are not people).
    if (!accountId.startsWith("acct-")) return reply.send({ accountId, payoutsAllowed: true, state: "not_applicable" });
    if (d.policy.required && !d.store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const gate = await accountTaxGate(d, accountId.slice(5));
    const allowed = gate.state !== "blocked";
    return reply.send({ accountId, payoutsAllowed: allowed, state: gate.state, ...(allowed ? {} : { code: "tax_info_required" }) });
  });
}
