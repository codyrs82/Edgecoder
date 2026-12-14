import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LndRestProvider, lndDispatcher } from "../../src/economy/lightning.js";

/*
 * #98 / #47 acceptance: a settled invoice is detected against a real (regtest) LND node.
 * Gated: runs only with LND_REGTEST=1 and the node details scripts/e2e/lnd-regtest.sh exports
 * after starting tests/e2e/docker-compose.lnd-regtest.yml and opening a bob -> alice channel.
 * `npm test` never includes tests/e2e, and `npm run test:integration` skips this without the gate.
 */
const enabled = process.env.LND_REGTEST === "1";

function nodeEnv(prefix: "ALICE" | "BOB"): { url: string; macaroon: string; cert: string } {
  const url = process.env[`LND_REGTEST_${prefix}_URL`];
  const macaroon = process.env[`LND_REGTEST_${prefix}_MACAROON`];
  const cert = process.env[`LND_REGTEST_${prefix}_TLS_CERT_BASE64`];
  if (!url || !macaroon || !cert) throw new Error(`LND_REGTEST_${prefix}_{URL,MACAROON,TLS_CERT_BASE64} must be set (run scripts/e2e/lnd-regtest.sh)`);
  return { url, macaroon, cert };
}

function node(prefix: "ALICE" | "BOB"): LndRestProvider {
  const { url, macaroon, cert } = nodeEnv(prefix);
  // The pinned tls.cert is the only CA trusted for the connection, as in production.
  return new LndRestProvider(url, macaroon, lndDispatcher(cert));
}

describe.skipIf(!enabled)("LND regtest settlement (#98)", { timeout: 120_000 }, () => {
  it("detects a settled invoice paid from a second node, with a preimage that hashes to the payment hash", async () => {
    const alice = node("ALICE");

    const invoice = await alice.createInvoice({ amountSats: 1_000, memo: "edgecoder #98 regtest", expiresInSeconds: 600 });
    expect(invoice.invoiceRef).toMatch(/^lnbcrt/);
    expect(invoice.paymentHash).toMatch(/^[0-9a-f]{64}$/);

    // Unpaid: an open invoice must not count as settled.
    expect(await alice.checkSettlement(invoice.invoiceRef, invoice.paymentHash)).toEqual({ settled: false });

    // Bob pays through the production payout path: LndRestProvider.payInvoice, which uses
    // routerrpc.SendPaymentV2 (POST /v2/router/send) since #261 (SendPaymentSync is gone in v0.21).
    const paid = await node("BOB").payInvoice({ bolt11: invoice.invoiceRef, maxFeeSats: 10, timeoutSeconds: 60 });
    expect(paid.status, paid.error).toBe("succeeded");
    expect(paid.paymentHash).toBe(invoice.paymentHash);
    expect(paid.amountMsat).toBe(1_000_000);

    // payInvoice returns once the HTLC settles; poll briefly in case the invoice DB lags.
    let settlement = await alice.checkSettlement(invoice.invoiceRef, invoice.paymentHash);
    for (let i = 0; i < 20 && !settlement.settled; i++) {
      await new Promise((r) => setTimeout(r, 500));
      settlement = await alice.checkSettlement(invoice.invoiceRef, invoice.paymentHash);
    }
    expect(settlement.settled).toBe(true);
    expect(settlement.paymentHash).toBe(invoice.paymentHash);
    expect(settlement.preimage).toMatch(/^[0-9a-f]{64}$/);
    expect(createHash("sha256").update(Buffer.from(settlement.preimage!, "hex")).digest("hex")).toBe(invoice.paymentHash);
    // The payer's proof of payment is the same preimage.
    expect(paid.preimage).toBe(settlement.preimage);
  });

  it("does not report a different invoice as settled", async () => {
    const alice = node("ALICE");
    const other = await alice.createInvoice({ amountSats: 500, memo: "edgecoder #98 unpaid", expiresInSeconds: 600 });
    expect(await alice.checkSettlement(other.invoiceRef, other.paymentHash)).toEqual({ settled: false });
  });
});
