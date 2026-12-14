import { describe, expect, it, vi } from "vitest";
import { controlPlaneAdminUrls, getControlPlaneAdmin, postControlPlaneAdmin, requestControlPlaneAdmin } from "../../src/portal/control-plane-admin.js";

const reply = (statusCode: number, json: unknown = {}) => ({ statusCode, body: { json: async () => json } });

describe("control-plane admin routing", () => {
  it("prefers CONTROL_PLANE_URL, else the CONTROL_PLANE_ADMIN_URLS list", () => {
    const env = { CONTROL_PLANE_ADMIN_URLS: " http://edgecoder-seed.internal:4313/, http://edgecoder-seed-eu.internal:4313 ,nope" };
    expect(controlPlaneAdminUrls("https://control.example", env)).toEqual(["https://control.example"]);
    expect(controlPlaneAdminUrls("", env)).toEqual(["http://edgecoder-seed.internal:4313", "http://edgecoder-seed-eu.internal:4313"]);
    expect(controlPlaneAdminUrls(undefined, {})).toEqual([]);
  });

  it("is not_configured without a URL or a token, and sends nothing", async () => {
    const request = vi.fn();
    expect(await postControlPlaneAdmin({ urls: [], token: "t", path: "/x", body: {}, request })).toMatchObject({ status: 503, reason: "not_configured" });
    expect(await postControlPlaneAdmin({ urls: ["http://a"], token: "", path: "/x", body: {}, request })).toMatchObject({ status: 503, reason: "not_configured" });
    expect(request).not.toHaveBeenCalled();
  });

  it("posts with the admin token and returns the first good answer", async () => {
    const request = vi.fn(async () => reply(200, { status: "granted" }));
    const res = await postControlPlaneAdmin({ urls: ["http://a:4313", "http://b:4313"], token: "tok", path: "/credits/acct-u/plan-grant", body: { credits: 500 }, request });
    expect(res).toEqual({ status: 200, body: { status: "granted" } });
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe("http://a:4313/credits/acct-u/plan-grant");
    expect(init.headers.authorization).toBe("Bearer tok");
    expect(JSON.parse(init.body)).toEqual({ credits: 500 });
  });

  it("moves on after a network error, 404 or 5xx; stops at other 4xx", async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))
      .mockResolvedValueOnce(reply(404))
      .mockResolvedValueOnce(reply(502))
      .mockResolvedValueOnce(reply(200, { ok: true }));
    const res = await postControlPlaneAdmin({ urls: ["http://a", "http://b", "http://c", "http://d"], token: "t", path: "/x", body: {}, request });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(request).toHaveBeenCalledTimes(4);

    const denied = vi.fn(async () => reply(401, { error: "admin_token_required" }));
    expect(await postControlPlaneAdmin({ urls: ["http://a", "http://b"], token: "bad", path: "/x", body: {}, request: denied })).toMatchObject({ status: 401, reason: "http_401" });
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it("reports the last failure when no URL answers", async () => {
    const request = vi.fn().mockResolvedValueOnce(reply(503)).mockRejectedValueOnce(new Error("timeout"));
    expect(await postControlPlaneAdmin({ urls: ["http://a", "http://b"], token: "t", path: "/x", body: {}, request })).toMatchObject({ status: 503, reason: "network_error" });
  });

  it("GETs with the admin token and extra headers, no body, and fails over like POST", async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }))
      .mockResolvedValueOnce(reply(200, { balance: 500 }));
    const res = await getControlPlaneAdmin({ urls: ["http://a:4313", "http://b:4313"], token: "tok", path: "/credits/acct-u/balance", headers: { "x-portal-service-token": "svc", authorization: "Bearer other" }, request });
    expect(res).toEqual({ status: 200, body: { balance: 500 } });
    const [url, init] = request.mock.calls[1] as unknown as [string, { method: string; headers: Record<string, string>; body?: string }];
    expect(url).toBe("http://b:4313/credits/acct-u/balance");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ "x-portal-service-token": "svc", authorization: "Bearer tok" });
    expect(await getControlPlaneAdmin({ urls: [], token: "tok", path: "/x", request })).toMatchObject({ status: 503, reason: "not_configured" });
  });

  it("a non-idempotent call moves on only when the URL was unreachable or 404", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const moved = vi.fn().mockRejectedValueOnce(refused).mockResolvedValueOnce(reply(404)).mockResolvedValueOnce(reply(200, { rolloutId: "r1" }));
    expect(await requestControlPlaneAdmin("POST", { urls: ["http://a", "http://b", "http://c"], token: "t", path: "/orchestration/install-model", body: {}, idempotent: false, request: moved })).toEqual({ status: 200, body: { rolloutId: "r1" } });
    expect(moved).toHaveBeenCalledTimes(3);

    const serverError = vi.fn().mockResolvedValueOnce(reply(500, { error: "boom" })).mockResolvedValueOnce(reply(200));
    expect(await requestControlPlaneAdmin("POST", { urls: ["http://a", "http://b"], token: "t", path: "/x", body: {}, idempotent: false, request: serverError })).toMatchObject({ status: 500, reason: "http_500" });
    expect(serverError).toHaveBeenCalledTimes(1);

    const timedOut = vi.fn().mockRejectedValueOnce(Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" })).mockResolvedValueOnce(reply(200));
    expect(await requestControlPlaneAdmin("POST", { urls: ["http://a", "http://b"], token: "t", path: "/x", body: {}, idempotent: false, request: timedOut })).toMatchObject({ status: 503, reason: "network_error" });
    expect(timedOut).toHaveBeenCalledTimes(1);
  });
});
