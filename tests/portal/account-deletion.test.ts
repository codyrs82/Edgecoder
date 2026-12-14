import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import {
  AccountDeletion,
  DAY_MS,
  DELETION_GRACE_MS,
  DELETION_LEASE_MS,
  DELETION_MAX_WAIT_MS,
  DELETION_RETRY_MS,
  createDeletionExecutor,
  type DeletionExecutorDeps,
  type DeletionJob,
  type DeletionRows,
  type ExecuteResult
} from "../../src/portal/account-deletion.js";
import { ACCOUNT_DELETION_KEY_PREFIX } from "../../src/portal/account-admin.js";
import { registerAccountDeletionRoutes, type AccountDeletionRouteDeps } from "../../src/portal/routes/account-deletion.js";

/*
 * Self-serve account deletion (src/portal/account-deletion.ts): re-auth, the 7-day grace period
 * and cancel, the run's lease across several portal machines, waiting on payouts, and repeats.
 */

/** portal_onboarding keyed rows in memory, with the store's compare-and-set semantics. */
function memoryRows(): DeletionRows & { rows: Map<string, { state: unknown; version: number }> } {
  const rows = new Map<string, { state: unknown; version: number }>();
  return {
    rows,
    async getKeyedRow(key) {
      const r = rows.get(key);
      return r ? { state: structuredClone(r.state), version: r.version } : null;
    },
    async compareAndSetKeyedRow(key, expected, state, nowMs) {
      const cur = rows.get(key);
      if (expected === null ? !!cur : !cur || cur.version !== expected) return null;
      const version = expected === null ? nowMs : Math.max(nowMs, expected + 1);
      rows.set(key, { state: structuredClone(state), version });
      return version;
    },
    async listKeyedRows(prefix) {
      return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, r]) => ({ key, state: structuredClone(r.state), version: r.version }));
    },
    async deleteKeyedRow(key) {
      rows.delete(key);
    }
  };
}

function clock(start = Date.UTC(2026, 10, 30)) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function service(opts: { rows?: ReturnType<typeof memoryRows>; c?: ReturnType<typeof clock>; instanceId?: string; execute?: (job: DeletionJob, markStarted: () => Promise<boolean>) => Promise<ExecuteResult> } = {}) {
  const rows = opts.rows ?? memoryRows();
  const c = opts.c ?? clock();
  const execute = vi.fn(opts.execute ?? (async (_job: DeletionJob, markStarted: () => Promise<boolean>) => (await markStarted(), { done: true as const })));
  const svc = new AccountDeletion({ rows, execute, instanceId: opts.instanceId ?? "portal-a", now: c.now });
  return { svc, rows, c, execute };
}

describe("schedule, grace period and cancel", () => {
  it("schedules 7 days out, is not due before, and is due after", async () => {
    const { svc, c } = service();
    const r = await svc.schedule("u1", "password");
    expect(r.already).toBe(false);
    expect(r.executeAfterMs - c.now()).toBe(DELETION_GRACE_MS);
    expect(r.cancelToken).toMatch(/^u1\./);
    expect(await svc.status("u1")).toMatchObject({ executeAfterMs: r.executeAfterMs, started: false });
    c.advance(DELETION_GRACE_MS - 1);
    expect(await svc.due()).toEqual([]);
    c.advance(1);
    expect(await svc.due()).toEqual(["u1"]);
  });

  it("a second request keeps the first date and sends no new link", async () => {
    const { svc, c } = service();
    const first = await svc.schedule("u1", "password");
    c.advance(DAY_MS);
    const again = await svc.schedule("u1", "email_code");
    expect(again).toEqual({ executeAfterMs: first.executeAfterMs, cancelToken: null, already: true });
  });

  it("cancels in the grace period (signed in, or by the emailed link once)", async () => {
    const { svc } = service();
    await svc.schedule("u1", "password");
    expect(await svc.cancel("u1")).toBe("cancelled");
    expect(await svc.status("u1")).toBeNull();
    expect(await svc.cancel("u1")).toBe("not_scheduled");

    const { cancelToken } = await svc.schedule("u1", "passkey");
    expect(await svc.cancelByToken(`${cancelToken!}x`)).toEqual({ ok: false, error: "link_invalid" });
    expect(await svc.cancelByToken("u2." + cancelToken!.split(".")[1])).toEqual({ ok: false, error: "link_invalid" });
    expect(await svc.cancelByToken(cancelToken!)).toEqual({ ok: true, userId: "u1" });
    expect(await svc.cancelByToken(cancelToken!)).toEqual({ ok: false, error: "link_invalid" });
    expect(await svc.due()).toEqual([]);
  });

  it("an old link stops working once the deletion is scheduled again", async () => {
    const { svc } = service();
    const { cancelToken: old } = await svc.schedule("u1", "password");
    await svc.cancel("u1");
    await svc.schedule("u1", "password");
    expect(await svc.cancelByToken(old!)).toEqual({ ok: false, error: "link_invalid" });
  });

  it("refuses to cancel once the run has started destroying things", async () => {
    let release!: () => void;
    const { svc, c } = service({
      execute: async (_job, markStarted) => {
        await markStarted();
        await new Promise<void>((r) => (release = r));
        return { wait: "coordinator_down" };
      }
    });
    await svc.schedule("u1", "password");
    c.advance(DELETION_GRACE_MS);
    const run = svc.runOne("u1");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(await svc.cancel("u1")).toBe("in_progress");
    release();
    expect(await run).toBe("waiting");
    // Started stays recorded: still not cancellable after the lease is released.
    expect(await svc.cancel("u1")).toBe("in_progress");
    expect((await svc.status("u1"))?.started).toBe(true);
  });

  it("can still cancel when the run is only waiting (nothing destroyed yet)", async () => {
    const { svc, c } = service({ execute: async () => ({ wait: "pending_payouts" }) });
    await svc.schedule("u1", "password");
    c.advance(DELETION_GRACE_MS);
    expect(await svc.runOne("u1")).toBe("waiting");
    expect(await svc.cancel("u1")).toBe("cancelled");
  });
});

describe("re-authentication state", () => {
  it("the emailed code works once, expires, and locks after five wrong tries", async () => {
    const { svc, c } = service();
    const r = await svc.issueCode("u1");
    if (!r.ok) throw new Error("no code");
    expect(r.code).toMatch(/^\d{6}$/);
    expect(await svc.issueCode("u1")).toEqual({ ok: false, error: "code_recently_sent" });
    expect(await svc.checkCode("u1", r.code)).toBe(true);
    expect(await svc.checkCode("u1", r.code)).toBe(false);

    c.advance(61_000);
    const r2 = await svc.issueCode("u1");
    if (!r2.ok) throw new Error("no code");
    c.advance(10 * 60_000 + 1);
    expect(await svc.checkCode("u1", r2.code)).toBe(false);

    c.advance(61_000);
    const r3 = await svc.issueCode("u1");
    if (!r3.ok) throw new Error("no code");
    const wrong = r3.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect(await svc.checkCode("u1", wrong)).toBe(false);
    expect(await svc.checkCode("u1", r3.code)).toBe(false);
  });

  it("codes are per account", async () => {
    const { svc } = service();
    const r = await svc.issueCode("u1");
    if (!r.ok) throw new Error("no code");
    expect(await svc.checkCode("u2", r.code)).toBe(false);
  });

  it("five wrong passwords in 15 minutes stop further tries for a while", async () => {
    const { svc, c } = service();
    for (let i = 0; i < 5; i++) {
      expect(await svc.passwordAllowed("u1")).toBe(true);
      await svc.recordPasswordFailure("u1");
    }
    expect(await svc.passwordAllowed("u1")).toBe(false);
    c.advance(15 * 60_000 + 1);
    expect(await svc.passwordAllowed("u1")).toBe(true);
  });
});

describe("the run", () => {
  it("runs once across three portal machines ticking at the same time", async () => {
    const rows = memoryRows();
    const c = clock();
    let calls = 0;
    const execute = async (_job: DeletionJob, markStarted: () => Promise<boolean>) => {
      calls++;
      await markStarted();
      await new Promise((r) => setTimeout(r, 5));
      await rows.deleteKeyedRow(`${ACCOUNT_DELETION_KEY_PREFIX}u1`); // the transaction deletes the row
      return { done: true as const };
    };
    const machines = ["a", "b", "c"].map((id) => service({ rows, c, instanceId: `portal-${id}`, execute }).svc);
    await machines[0]!.schedule("u1", "password");
    await machines[0]!.schedule("u2", "password");
    c.advance(DELETION_GRACE_MS);
    const results = await Promise.all(machines.map((m) => m.runDue()));
    expect(calls).toBe(2); // u1 and u2, each once
    expect(results.reduce((n, r) => n + r.deleted, 0)).toBe(2);
    expect(rows.rows.size).toBe(0);
    expect(await Promise.all(machines.map((m) => m.runDue()))).toEqual(machines.map(() => ({ deleted: 0, waiting: 0, failed: 0, skipped: 0 })));
  });

  it("a machine that died mid-run leaves a lease; another takes over after it expires and finishes", async () => {
    const rows = memoryRows();
    const c = clock();
    const steps: string[] = [];
    const a = service({ rows, c, instanceId: "portal-a", execute: async (_j, markStarted) => (await markStarted(), steps.push("a"), new Promise<ExecuteResult>(() => undefined)) }).svc;
    const b = service({ rows, c, instanceId: "portal-b", execute: async (_j, markStarted) => (await markStarted(), steps.push("b"), { done: true }) }).svc;
    await a.schedule("u1", "password");
    c.advance(DELETION_GRACE_MS);
    void a.runOne("u1"); // never finishes
    await vi.waitFor(() => expect(steps).toEqual(["a"]));
    expect(await b.runOne("u1")).toBe("skipped");
    c.advance(DELETION_LEASE_MS + 1);
    expect(await b.runOne("u1")).toBe("deleted");
    expect(steps).toEqual(["a", "b"]);
    expect(rows.rows.size).toBe(0);
  });

  it("a failed run is retried after an hour, and a waiting one too", async () => {
    let n = 0;
    const { svc, c, execute } = service({
      execute: async (_j, markStarted) => {
        n++;
        if (n === 1) throw new Error("fly_api_down");
        if (n === 2) return { wait: "pending_payouts" };
        await markStarted();
        return { done: true };
      }
    });
    await svc.schedule("u1", "password");
    c.advance(DELETION_GRACE_MS);
    expect(await svc.runOne("u1")).toBe("failed");
    expect(await svc.due()).toEqual([]);
    c.advance(DELETION_RETRY_MS);
    expect(await svc.runOne("u1")).toBe("waiting");
    c.advance(DELETION_RETRY_MS);
    expect(await svc.runOne("u1")).toBe("deleted");
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[2]![0]).toMatchObject({ userId: "u1", via: "password", overdue: false });
  });

  it("marks a job overdue past the wait limit", async () => {
    const { svc, c, execute } = service({ execute: async () => ({ wait: "pending_payouts" }) });
    await svc.schedule("u1", "password");
    c.advance(DELETION_GRACE_MS + DELETION_MAX_WAIT_MS + 1);
    await svc.runOne("u1");
    expect(execute.mock.calls[0]![0].overdue).toBe(true);
  });
});

describe("createDeletionExecutor", () => {
  const job = (over: Partial<DeletionJob> = {}): DeletionJob => ({ userId: "u1", requestedAtMs: 1, executeAfterMs: 2, via: "password", overdue: false, ...over });
  function deps(over: Partial<DeletionExecutorDeps> = {}) {
    const calls: string[] = [];
    const d: DeletionExecutorDeps = {
      payouts: async () => ({ complete: true, pendingPayouts: 0, pendingMsat: 0, cSats: 1234 }),
      account: async () => ({ email: "u1@example.com", accountKind: "person", isAdmin: false }),
      destroyWorkspaces: async () => (calls.push("workspaces"), 2),
      unenrollMachines: async () => (calls.push("machines"), 1),
      detachLedger: async () => void calls.push("ledger"),
      deleteRows: async (input) => (calls.push(`rows:${input.balances.cSats}`), { deleted: true }),
      notifyDeleted: async (email) => void calls.push(`mail:${email}`),
      ...over
    };
    return { d, calls };
  }

  it("destroys workspaces, unenrolls machines, detaches the ledger, deletes the rows, then emails, in that order", async () => {
    const { d, calls } = deps();
    const started = vi.fn(async () => true);
    expect(await createDeletionExecutor(d)(job(), started)).toEqual({ done: true });
    expect(started).toHaveBeenCalledOnce();
    expect(calls).toEqual(["workspaces", "machines", "ledger", "rows:1234", "mail:u1@example.com"]);
  });

  it("waits (destroying nothing) while a payout is in flight or a coordinator doesn't answer", async () => {
    for (const p of [{ complete: true, pendingPayouts: 1, pendingMsat: 0, cSats: 0 }, { complete: true, pendingPayouts: 0, pendingMsat: 5000, cSats: 0 }, { complete: false, pendingPayouts: 0, pendingMsat: 0, cSats: 0 }]) {
      const { d, calls } = deps({ payouts: async () => p });
      const started = vi.fn(async () => true);
      const r = await createDeletionExecutor(d)(job(), started);
      expect(r).toEqual({ wait: p.complete ? "pending_payouts" : "balance_unknown" });
      expect(started).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    }
  });

  it("goes ahead past the wait limit", async () => {
    const { d, calls } = deps({ payouts: async () => ({ complete: false, pendingPayouts: 0, pendingMsat: 0, cSats: 0 }) });
    expect(await createDeletionExecutor(d)(job({ overdue: true }), async () => true)).toEqual({ done: true });
    expect(calls).toContain("rows:0");
  });

  it("an account already gone is done; an admin is never deleted", async () => {
    expect(await createDeletionExecutor(deps({ account: async () => null }).d)(job(), async () => true)).toEqual({ done: true });
    const admin = deps({ account: async () => ({ email: "a@example.com", accountKind: "person", isAdmin: true }) });
    expect(await createDeletionExecutor(admin.d)(job(), async () => true)).toEqual({ wait: "admin_account" });
    expect(admin.calls).toEqual([]);
  });

  it("stops when it lost its lease", async () => {
    const { d, calls } = deps();
    expect(await createDeletionExecutor(d)(job(), async () => false)).toEqual({ wait: "lease_lost" });
    expect(calls).toEqual([]);
  });

  it("is safe to repeat after a step failed", async () => {
    let fail = true;
    const { d, calls } = deps({ detachLedger: async () => { calls.push("ledger"); if (fail) throw new Error("control_plane_down"); } });
    const run = createDeletionExecutor(d);
    await expect(run(job(), async () => true)).rejects.toThrow("control_plane_down");
    fail = false;
    expect(await run(job(), async () => true)).toEqual({ done: true });
    expect(calls).toEqual(["workspaces", "machines", "ledger", "workspaces", "machines", "ledger", "rows:1234", "mail:u1@example.com"]);
  });
});

// ── Routes ──

type User = { userId: string; email: string; role?: "user" | "admin"; emailVerified?: boolean; passwordHash?: string };
const USERS: Record<string, User> = {
  "s-user": { userId: "u1", email: "u1@mail.example", emailVerified: true, passwordHash: "hash:right" },
  "s-sso": { userId: "u2", email: "u2@mail.example", emailVerified: true },
  "s-admin": { userId: "a1", email: "admin@mail.example", role: "admin", emailVerified: true, passwordHash: "hash:right" },
  "s-agent": { userId: "g1", email: "agent-g1@agents.invalid", passwordHash: undefined }
};
const cookie = (s: string) => ({ cookie: `edgecoder_portal_session=${s}` });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function routes(over: Partial<AccountDeletionRouteDeps> = {}) {
  const s = service();
  const sent = { codes: [] as Array<{ email: string; code: string }>, scheduled: [] as Array<{ email: string; cancelToken: string }> };
  const cut: Array<{ userId: string; keep: string | null }> = [];
  const passkeyVerify = vi.fn(async (_u: { userId: string }, body: unknown) => ((body as { ok?: boolean })?.ok ? { ok: true as const } : { ok: false as const, status: 401 as const, error: "passkey_verification_failed" }));
  const app = Fastify();
  registerAccountDeletionRoutes(app, {
    deletion: s.svc,
    getCurrentUser: async (req) => {
      const m = /edgecoder_portal_session=([\w-]+)/.exec(String(req.headers.cookie ?? ""));
      return m ? USERS[m[1]!] ?? null : null;
    },
    isAdmin: async (u) => u.role === "admin",
    verifyPassword: async (pw, enc) => enc === `hash:${pw}`,
    countPasskeys: async (userId) => (userId === "u2" ? 1 : 0),
    passkey: { options: async () => ({ ok: true, challengeId: "ch-1", options: { challenge: "abc" } }), verify: passkeyVerify },
    cutAccess: async (userId, keep) => void cut.push({ userId, keep }),
    emailConfigured: true,
    sendCode: async (i) => void sent.codes.push(i),
    sendScheduled: async (i) => void sent.scheduled.push(i),
    ...over
  });
  await app.ready();
  return { app, s, sent, cut, passkeyVerify };
}

describe("deletion routes", () => {
  it("need a signed-in session", async () => {
    const { app } = await routes();
    for (const [method, url] of [["GET", "/portal/api/account/deletion"], ["POST", "/portal/api/account/deletion"], ["POST", "/portal/api/account/deletion/email-code"], ["POST", "/portal/api/account/deletion/passkey-options"], ["POST", "/portal/api/account/deletion/cancel"]] as const) {
      expect((await app.inject({ method, url, payload: method === "POST" ? {} : undefined })).statusCode, url).toBe(401);
    }
  });

  it("report the re-auth methods each account has", async () => {
    const { app } = await routes();
    expect((await app.inject({ method: "GET", url: "/portal/api/account/deletion", headers: cookie("s-user") })).json()).toEqual({ scheduled: null, allowed: true, methods: { password: true, passkey: false, emailCode: true } });
    expect((await app.inject({ method: "GET", url: "/portal/api/account/deletion", headers: cookie("s-sso") })).json().methods).toEqual({ password: false, passkey: true, emailCode: true });
    expect((await app.inject({ method: "GET", url: "/portal/api/account/deletion", headers: cookie("s-agent") })).json().methods.emailCode).toBe(false);
    expect((await app.inject({ method: "GET", url: "/portal/api/account/deletion", headers: cookie("s-admin") })).json().allowed).toBe(false);
  });

  it("refuse without re-auth or confirmation, and with a wrong password", async () => {
    const { app, s } = await routes();
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-user"), payload: { confirm: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-user"), payload: { method: "password", password: "right" } })).statusCode).toBe(400);
    const wrong = await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-user"), payload: { method: "password", password: "nope", confirm: true } });
    expect(wrong.statusCode).toBe(401);
    expect(await s.svc.status("u1")).toBeNull();
    for (let i = 0; i < 4; i++) await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-user"), payload: { method: "password", password: "nope", confirm: true } });
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-user"), payload: { method: "password", password: "right", confirm: true } })).statusCode).toBe(429);
  });

  it("schedules with the password: other sessions and keys cut (this one kept), email with the cancel link", async () => {
    const { app, s, sent, cut } = await routes();
    const r = await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-user"), payload: { method: "password", password: "right", confirm: true } });
    expect(r.statusCode).toBe(200);
    expect(r.json().scheduled.executeAfterMs).toBe(s.c.now() + DELETION_GRACE_MS);
    expect(cut).toEqual([{ userId: "u1", keep: sha("s-user") }]);
    expect(sent.scheduled).toHaveLength(1);
    expect(sent.scheduled[0]!.email).toBe("u1@mail.example");
    expect((await app.inject({ method: "GET", url: "/portal/api/account/deletion", headers: cookie("s-user") })).json().scheduled).toMatchObject({ started: false });
  });

  it("schedules with an emailed code, used once", async () => {
    const { app, sent } = await routes();
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion/email-code", headers: cookie("s-sso"), payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion/email-code", headers: cookie("s-sso"), payload: {} })).statusCode).toBe(429);
    const code = sent.codes[0]!.code;
    expect(sent.codes[0]!.email).toBe("u2@mail.example");
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-sso"), payload: { method: "email_code", code: "999999" === code ? "888888" : "999999", confirm: true } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-sso"), payload: { method: "email_code", code, confirm: true } })).statusCode).toBe(200);
  });

  it("schedules with a passkey assertion", async () => {
    const { app, passkeyVerify } = await routes();
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion/passkey-options", headers: cookie("s-sso"), payload: {} })).json()).toEqual({ challengeId: "ch-1", options: { challenge: "abc" } });
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-sso"), payload: { method: "passkey", passkey: { ok: false }, confirm: true } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-sso"), payload: { method: "passkey", passkey: { ok: true }, confirm: true } })).statusCode).toBe(200);
    expect(passkeyVerify).toHaveBeenLastCalledWith({ userId: "u2" }, { ok: true });
  });

  it("an account without a password can't use one; agent accounts get no email code; admins are refused", async () => {
    const { app } = await routes();
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-sso"), payload: { method: "password", password: "x", confirm: true } })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion/email-code", headers: cookie("s-agent"), payload: {} })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-admin"), payload: { method: "password", password: "right", confirm: true } })).json().error).toBe("admin_account");
  });

  it("cancel while signed in, and by the emailed link (GET only shows a page)", async () => {
    const { app, s, sent } = await routes();
    await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-user"), payload: { method: "password", password: "right", confirm: true } });
    expect((await app.inject({ method: "POST", url: "/portal/api/account/deletion/cancel", headers: cookie("s-user"), payload: {} })).json()).toEqual({ ok: true, cancelled: true });
    expect(await s.svc.status("u1")).toBeNull();

    s.c.advance(16 * 60_000);
    await app.inject({ method: "POST", url: "/portal/api/account/deletion", headers: cookie("s-user"), payload: { method: "password", password: "right", confirm: true } });
    const token = sent.scheduled.at(-1)!.cancelToken;
    const page = await app.inject({ method: "GET", url: `/auth/account-deletion/cancel?token=${encodeURIComponent(token)}` });
    expect(page.statusCode).toBe(200);
    expect(await s.svc.status("u1")).not.toBeNull();
    expect((await app.inject({ method: "POST", url: "/auth/account-deletion/cancel", payload: { token: "u1.wrong-wrong-wrong-wrong" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/auth/account-deletion/cancel", payload: { token } })).statusCode).toBe(200);
    expect(await s.svc.status("u1")).toBeNull();
  });
});
