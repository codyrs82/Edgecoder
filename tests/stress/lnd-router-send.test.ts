// The stress harness's LND client pays over SendPaymentV2 (POST /v2/router/send, NDJSON).
// LND v0.21 removed SendPaymentSync (/v1/channels/transactions). Issue #261. No real payments:
// a local HTTP server stands in for LND.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDispatchers } from "../../scripts/stress/lib/http.js";
import { LndClient, interpretRouterSendStream, payOutcomeUnconfirmed } from "../../scripts/stress/lib/lnd.js";

const preimage = "11".repeat(32);
const hash = createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex");
const line = (o: object) => `${JSON.stringify(o)}\n`;

describe("interpretRouterSendStream", () => {
  it("accepts a final SUCCEEDED whose preimage hashes to the payment hash", () => {
    const body = line({ result: { status: "IN_FLIGHT", payment_hash: hash } }) + line({ result: { status: "SUCCEEDED", payment_hash: hash, payment_preimage: preimage } });
    expect(interpretRouterSendStream(body)).toEqual({ ok: true, preimageHex: preimage, paymentHashHex: hash });
  });

  it("rejects SUCCEEDED with a preimage that does not match", () => {
    const r = interpretRouterSendStream(line({ result: { status: "SUCCEEDED", payment_hash: hash, payment_preimage: "22".repeat(32) } }));
    expect(r).toMatchObject({ ok: false, error: "lnd_pay_preimage_mismatch" });
  });

  it("reports FAILED with its reason", () => {
    const r = interpretRouterSendStream(line({ result: { status: "FAILED", payment_hash: hash, failure_reason: "FAILURE_REASON_NO_ROUTE" } }));
    expect(r).toEqual({ ok: false, paymentHashHex: hash, error: "lnd_pay_failed:FAILURE_REASON_NO_ROUTE" });
  });

  it("reports an error line", () => {
    expect(interpretRouterSendStream(line({ error: { code: 2, message: "invoice is already paid" } }))).toMatchObject({ ok: false, error: "lnd_pay_error:invoice is already paid" });
  });

  it("reports an error after an update as an unconfirmed stream error", () => {
    const r = interpretRouterSendStream(line({ result: { status: "IN_FLIGHT", payment_hash: hash } }) + line({ error: { code: 14, message: "transport is closing" } }));
    expect(r).toEqual({ ok: false, paymentHashHex: hash, error: "lnd_pay_stream_error:transport is closing" });
    expect(payOutcomeUnconfirmed(r.error)).toBe(true);
    expect(payOutcomeUnconfirmed("lnd_pay_error:invoice is already paid")).toBe(false);
    expect(payOutcomeUnconfirmed("lnd_pay_failed:FAILURE_REASON_NO_ROUTE")).toBe(false);
  });

  it("accepts base64 and upper-case hex hashes like LndRestProvider", () => {
    const b64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");
    expect(interpretRouterSendStream(line({ result: { status: "SUCCEEDED", payment_hash: b64(hash), payment_preimage: b64(preimage) } }))).toEqual({ ok: true, preimageHex: preimage, paymentHashHex: hash });
    expect(interpretRouterSendStream(line({ result: { status: "SUCCEEDED", payment_hash: hash.toUpperCase(), payment_preimage: preimage.toUpperCase() } }))).toEqual({ ok: true, preimageHex: preimage, paymentHashHex: hash });
  });

  it("never treats a truncated stream as paid", () => {
    expect(interpretRouterSendStream(line({ result: { status: "IN_FLIGHT", payment_hash: hash } }) + '{"result":{"status":"SUCC')).toEqual({ ok: false, paymentHashHex: hash, error: "lnd_pay_unconfirmed:IN_FLIGHT" });
    expect(interpretRouterSendStream("")).toEqual({ ok: false, error: "lnd_pay_no_result" });
  });
});

describe("LndClient.payInvoice against a mocked /v2/router/send", () => {
  let server: Server;
  let base = "";
  const seen: Array<{ url?: string; method?: string; macaroon?: string; body: any }> = [];
  let reply: { status: number; body: string } = { status: 200, body: "" };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen.push({ url: req.url, method: req.method, macaroon: req.headers["grpc-metadata-macaroon"] as string, body: raw ? JSON.parse(raw) : undefined });
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(reply.body);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await closeDispatchers();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const client = () => new LndClient({ restUrl: base, macaroonHex: "abcd", tlsCertBase64: "" }, null);

  it("posts SendPaymentV2 with a fee cap, timeout and no in-flight updates, and returns the preimage", async () => {
    reply = { status: 200, body: line({ result: { status: "SUCCEEDED", payment_hash: hash, payment_preimage: preimage } }) };
    const r = await client().payInvoice("lnbcrt1test", { feeLimitSats: 7, timeoutSeconds: 30 });
    expect(r).toMatchObject({ ok: true, preimageHex: preimage, paymentHashHex: hash });
    const req = seen.at(-1)!;
    expect(req.url).toBe("/v2/router/send");
    expect(req.method).toBe("POST");
    expect(req.macaroon).toBe("abcd");
    expect(req.body).toEqual({ payment_request: "lnbcrt1test", fee_limit_sat: "7", timeout_seconds: 30, no_inflight_updates: true });
  });

  it("is not ok on an HTTP error", async () => {
    reply = { status: 404, body: JSON.stringify({ code: 5, message: "Not Found" }) };
    const r = await client().payInvoice("lnbcrt1test");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^404/);
  });

  it("is not ok on a FAILED final update", async () => {
    reply = { status: 200, body: line({ result: { status: "FAILED", payment_hash: hash, failure_reason: "FAILURE_REASON_TIMEOUT" } }) };
    expect(await client().payInvoice("lnbcrt1test")).toMatchObject({ ok: false, error: "lnd_pay_failed:FAILURE_REASON_TIMEOUT" });
  });
});
