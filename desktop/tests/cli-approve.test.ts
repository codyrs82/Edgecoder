import { describe, expect, it, vi } from "vitest";
import { answerCliLogin, cliAnswerText, nextCliApprove, samePortal, type CliApproveDeps } from "../src/lib/cli-approve";
import { portalApp } from "../../tests/portal/fixtures/cli-portal.js";

/* The desktop side of `edgecoder login` (src/lib/cli-approve.ts): take the code the shell kept, ack it, approve on the portal. */
const PORTAL = "https://portal.test";

function deps(over: Partial<CliApproveDeps> & { taken?: unknown } = {}) {
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const d: CliApproveDeps = {
    invoke: (async (cmd: string, args?: Record<string, unknown>) => {
      calls.push([cmd, args]);
      if (cmd === "take_cli_approve") return over.taken === undefined ? { userCode: "ABCD-EFGH", portalUrl: PORTAL } : over.taken;
      return null;
    }) as CliApproveDeps["invoke"],
    fetch: vi.fn() as unknown as typeof fetch,
    portal: `${PORTAL}/`,
    sessionToken: "browser-u1",
    ...over,
  };
  return { d, calls };
}

describe("nextCliApprove", () => {
  it("takes the waiting terminal's code and tells the terminal the app answered", async () => {
    const { d, calls } = deps();
    expect(await nextCliApprove(d)).toEqual({ userCode: "ABCD-EFGH", portalUrl: PORTAL });
    expect(calls).toEqual([["take_cli_approve", undefined], ["ack_cli_approve", { code: "ABCD-EFGH" }]]);
  });

  it("doesn't answer for another portal, when signed out, or with nothing waiting (the terminal opens the browser)", async () => {
    for (const over of [{ taken: { userCode: "ABCD-EFGH", portalUrl: "http://localhost:4310" } }, { sessionToken: null }, { taken: null }]) {
      const { d, calls } = deps(over);
      expect(await nextCliApprove(d)).toBeNull();
      expect(calls.some(([c]) => c === "ack_cli_approve")).toBe(false);
    }
    expect(await nextCliApprove(null)).toBeNull();
  });

  it("compares portals by origin", () => {
    expect(samePortal("https://edgecoder.io", "https://edgecoder.io/")).toBe(true);
    expect(samePortal("https://edgecoder.io", "https://evil.example")).toBe(false);
    expect(samePortal("not a url", "not a url")).toBe(false);
  });
});

describe("answerCliLogin", () => {
  it("approves the terminal's code on the portal with the app's session", async () => {
    const p = await portalApp();
    await p.addUser("u1", "st1@example.test", "browser-u1");
    const start = (await p.app.inject({ method: "POST", url: "/portal/api/cli/login", payload: {} })).json();
    const f = (async (url: string, init?: RequestInit) => {
      const r = await p.app.inject({ method: "POST", url: url.replace(PORTAL, ""), headers: init?.headers as Record<string, string>, payload: String(init?.body) });
      return new Response(r.body, { status: r.statusCode });
    }) as typeof fetch;
    const d = { ...deps().d, fetch: f };
    expect(await answerCliLogin(start.userCode, false, d)).toBe("ok");
    const done = await p.app.inject({ method: "POST", url: "/portal/api/cli/login/token", payload: { deviceCode: start.deviceCode } });
    expect(done.json()).toMatchObject({ accountId: "acct-u1", email: "st1@example.test" });
    // Used up: a second answer finds nothing.
    expect(await answerCliLogin(start.userCode, false, d)).toBe("expired");
    expect(await answerCliLogin(start.userCode, false, { ...d, sessionToken: "not-a-session" })).toBe("signed_out");
  });

  it("denies, and reports a network failure as retryable", async () => {
    const p = await portalApp();
    await p.addUser("u1", "st1@example.test", "browser-u1");
    const start = (await p.app.inject({ method: "POST", url: "/portal/api/cli/login", payload: {} })).json();
    const f = (async (url: string, init?: RequestInit) => {
      const r = await p.app.inject({ method: "POST", url: url.replace(PORTAL, ""), headers: init?.headers as Record<string, string>, payload: String(init?.body) });
      return new Response(r.body, { status: r.statusCode });
    }) as typeof fetch;
    expect(await answerCliLogin(start.userCode, true, { ...deps().d, fetch: f })).toBe("ok");
    expect((await p.app.inject({ method: "POST", url: "/portal/api/cli/login/token", payload: { deviceCode: start.deviceCode } })).json()).toEqual({ error: "access_denied" });
    const down = (async () => { throw new TypeError("offline"); }) as typeof fetch;
    expect(await answerCliLogin("ABCD-EFGH", false, { ...deps().d, fetch: down })).toBe("error");
  });

  it("says what happened in a short line", () => {
    expect(cliAnswerText("ok", false)).toEqual({ text: "Terminal signed in.", kind: "success" });
    expect(cliAnswerText("ok", true).kind).toBe("info");
    expect(cliAnswerText("expired", false).text).toMatch(/edgecoder login/);
  });
});
