#!/usr/bin/env node
// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1
//
// Account sync smoke test against a REAL portal (production included), with TEST accounts only.
// The production counterpart of tests/e2e/account-identity.test.ts: "the signed-in account is the
// identity", proven on the live portal rather than a simulation.
//
//   node --import tsx scripts/ops/account-sync-smoke.mjs --portal https://edgecoder.io
//   (npm run ops:account-sync-smoke -- --portal https://edgecoder.io)
//
// What it does:
//   - signs in to test account A (web client: cookie; two apps: Bearer sessions) and test account B;
//   - starts two headless desktop providers (src/apps/ide/provider-server.ts) on random loopback
//     ports (never 4304), each with its own temporary HOME, EDGECODER_SESSIONS_DIR and trust file,
//     no network agent and a dead Ollama address (nothing touches this Mac's EdgeCoder app);
//   - tells each provider A is signed in (PUT /v1/ide/app/identity), provider 1 naming a hosting
//     agent enrolled to B as its computer's agent (the owner's setup: a Mac whose agent is on another
//     account);
//   - on each provider: creates a bit and a Code session, and a chat on A as that provider's app;
//   - checks, printing PASS/FAIL per check:
//       lists      the web and both apps get identical bits, chats and sessions from the portal,
//                  every created item included, and each app's own lists (desktop/src/lib/sync-check.ts,
//                  the Settings Sync check) match them;
//       round trip a web message reaches provider 1's session and its bit;
//       concurrent both providers take a web message at the same time;
//       isolation  B sees none of A's items and can't drive A's apps;
//   - deletes everything it created (sessions, bits, chats, the apps' devices, its sign-ins) and
//     checks the account's lists no longer show any of it.
//
// Accounts. Only the loadgen test accounts cody+st1..st10@sixthirty.ai are accepted; anything else
// (the owner's own accounts in particular) is refused before any request is made.
//   SMOKE_A / SMOKE_B          test account names (default st1 / st2), read from
//   SMOKE_ACCOUNTS_DIR         (default ~/.config/edgecoder/e2e/accounts: stN.json { email, password, nodes })
// or explicitly:
//   SMOKE_A_EMAIL, SMOKE_A_PASSWORD, SMOKE_B_EMAIL, SMOKE_B_PASSWORD
//   SMOKE_B_AGENT_ID           a node id enrolled to B (default: the first in stB.json's nodes)
// Other:
//   SMOKE_PORTAL_URL           instead of --portal
//   SMOKE_TIMEOUT_MS           how long lists may take to converge (default 45000)
// Exit code 0 when every check passed, 1 otherwise, 2 for bad input.

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const env = process.env;
const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

/** Only the loadgen test accounts. The owner's personal accounts are refused by name too. */
export const TEST_EMAIL = /^cody\+st([1-9]|10)@sixthirty\.ai$/i;
const OWNER_ACCOUNTS = [/^cody\.smith@bigdigital\.energy$/i, /^codyrs82(\+[^@]*)?@/i, /^cody@rightwaymgmt\.com$/i, /^cody@sixthirty\.ai$/i];
export function assertTestAccount(email) {
  if (typeof email !== "string" || !email) throw new Error("missing test account email");
  if (OWNER_ACCOUNTS.some((r) => r.test(email))) throw new Error(`${email} is one of the owner's own accounts: refused`);
  if (!TEST_EMAIL.test(email)) throw new Error(`${email} is not a loadgen test account (cody+st1..st10@sixthirty.ai): refused`);
}

function account(which) {
  const W = which.toUpperCase();
  const name = env[`SMOKE_${W}`] ?? (which === "a" ? "st1" : "st2");
  let email = env[`SMOKE_${W}_EMAIL`];
  let password = env[`SMOKE_${W}_PASSWORD`];
  let nodes = {};
  const file = join(env.SMOKE_ACCOUNTS_DIR ?? join(homedir(), ".config/edgecoder/e2e/accounts"), `${name}.json`);
  if ((!email || !password) && existsSync(file)) {
    const j = JSON.parse(readFileSync(file, "utf8"));
    email ??= j.email;
    password ??= j.password;
    nodes = j.nodes ?? {};
  }
  if (!email || !password) throw new Error(`no credentials for test account ${W}: set SMOKE_${W}_EMAIL and SMOKE_${W}_PASSWORD, or put ${name}.json in SMOKE_ACCOUNTS_DIR`);
  assertTestAccount(email);
  const agentId = env[`SMOKE_${W}_AGENT_ID`] ?? Object.values(nodes).map((n) => n?.nodeId).find((x) => typeof x === "string");
  return { name, email, password, agentId };
}

// ------------------------------------------------------------------------------------- output
const results = [];
function report(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    report(name, true, typeof detail === "string" ? detail : "");
  } catch (e) {
    report(name, false, String(e?.message ?? e).slice(0, 300));
  }
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------- HTTP
async function http(method, url, { headers = {}, body } = {}) {
  const r = await fetch(url, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20_000) });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: r.status, json };
}

/** A portal client: "web" sends the session as a cookie, "app" as Bearer (the desktop app's way). */
function portalClient(portal, token, style) {
  const headers = style === "web" ? { cookie: `__Host-edgecoder_portal_session=${token}`, origin: portal } : { authorization: `Bearer ${token}`, "user-agent": "EdgeCoder-Desktop-Smoke" };
  return (method, path, body) => http(method, `${portal}${path}`, { headers, body });
}

async function signIn(portal, acct) {
  const r = await http("POST", `${portal}/auth/login`, { headers: { origin: portal }, body: { email: acct.email, password: acct.password } });
  if (r.status !== 200 || typeof r.json?.sessionToken !== "string") throw new Error(`sign-in as ${acct.name} failed: HTTP ${r.status} ${r.json?.error ?? ""}`);
  return { token: r.json.sessionToken, userId: r.json.user?.userId };
}

// ----------------------------------------------------------------------------------- providers
function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => (port === 4304 ? freePort().then(res, rej) : res(port)));
    });
  });
}

export async function startProvider(tmp, name) {
  const port = await freePort();
  const previewPort = await freePort();
  const home = join(tmp, name, "home");
  const root = join(tmp, name, "work", "SmokeProject");
  mkdirSync(home, { recursive: true });
  mkdirSync(root, { recursive: true });
  const childEnv = { ...env, HOME: home, USERPROFILE: home, IDE_PROVIDER_PORT: String(port), IDE_PROVIDER_HOST: "127.0.0.1", IDE_PREVIEW_PORT: String(previewPort), EDGECODER_SESSIONS_DIR: join(tmp, name, "sessions"), EDGECODER_TRUST_FILE: join(tmp, name, "trusted.json"), EDGECODER_BOTS_FILE: join(home, ".edgecoder", "bots.json"), OLLAMA_HOST: "http://127.0.0.1:9", LOG_LEVEL: "warn", EDGECODER_BRIEFING: "0" };
  for (const k of ["SWARM_VIA_LOCAL_AGENT_URL", "EDGECODER_API_KEY", "EDGECODER_API_KEY_FILE", "IDE_PROVIDER_TOKEN", "IDE_PROVIDER_URL", "AGENT_ID", "AGENT_ACCOUNT_ID"]) delete childEnv[k];
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/apps/ide/provider-server.ts")], { cwd: ROOT, env: childEnv, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr = (stderr + c).slice(-2000)));
  const base = `http://127.0.0.1:${port}`;
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`provider ${name} exited: ${stderr.slice(-400)}`);
    const ok = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok).catch(() => false);
    if (ok) break;
    await sleep(500);
  }
  const tokenFile = join(home, ".edgecoder", "ide-token");
  expect(existsSync(tokenFile), `provider ${name} did not start in time: ${stderr.slice(-400)}`);
  const ideToken = readFileSync(tokenFile, "utf8").trim();
  const call = (method, path, body) => http(method, `${base}${path}`, { headers: { authorization: `Bearer ${ideToken}` }, body });
  return { name, port, base, child, call, root, deviceId: `d_smoke_${name}_${randomBytes(4).toString("hex")}` };
}

// ---------------------------------------------------------------------------------------- lists
async function accountLists(client, lib) {
  const [bots, chats, code] = await Promise.all([client("GET", "/portal/api/bots"), client("GET", "/portal/api/conversations/index"), client("GET", "/portal/api/code/machines")]);
  for (const [n, r] of [["bots", bots], ["chats", chats], ["code", code]]) expect(r.status === 200, `GET ${n}: HTTP ${r.status}`);
  return { raw: { bots: bots.json, chats: chats.json, code: code.json }, lists: lib.portalLists(bots.json, chats.json, code.json) };
}
const ids = (l) => ({ bits: l.bits.map((i) => i.id).sort(), chats: l.chats.map((i) => i.id).sort(), sessions: l.sessions.map((i) => i.id).sort() });
const same = (a, b) => JSON.stringify(ids(a)) === JSON.stringify(ids(b));

/** A provider's app lists by the desktop app's own logic (the Settings Sync check). */
async function providerAppLists(p, raw, lib, chatsHere) {
  const bots = (await p.call("GET", "/v1/ide/bots")).json?.bots ?? [];
  const published = (await p.call("GET", "/v1/ide/sessions?published=1")).json?.sessions ?? [];
  const all = (await p.call("GET", "/v1/ide/sessions")).json?.sessions ?? [];
  return lib.appLists({
    localBits: bots.map((b) => ({ id: b.id, name: b.name })),
    account: raw.bots,
    deviceId: p.deviceId,
    // The app's chat list after ChatCloud's start: its own chats plus every account chat it pulled.
    chats: [...chatsHere, ...(raw.chats?.conversations ?? []).map((c) => ({ id: c.conversationId, title: c.title, messages: [{}], source: c.source ?? "chat" }))],
    otherAccountChats: new Set(),
    localSessions: published.map((s) => ({ id: s.id, title: s.title })),
    allLocalSessionIds: new Set(all.map((s) => s.id)),
    code: raw.code,
    thisAgentId: p.agentId ?? null,
  });
}

// ----------------------------------------------------------------------------------------- main
async function main() {
  const portal = (arg("portal") ?? env.SMOKE_PORTAL_URL ?? "").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(portal)) {
    console.error("usage: node --import tsx scripts/ops/account-sync-smoke.mjs --portal <https://portal>  (see the header for the account env vars)");
    return 2;
  }
  let A, B;
  try {
    A = account("a");
    B = account("b");
    expect(A.email.toLowerCase() !== B.email.toLowerCase(), "SMOKE_A and SMOKE_B must be two different test accounts");
  } catch (e) {
    console.error(String(e.message ?? e));
    return 2;
  }
  const lib = await import("../../desktop/src/lib/sync-check.ts").catch((e) => {
    throw new Error(`run with tsx: node --import tsx scripts/ops/account-sync-smoke.mjs (${e.message})`);
  });
  const timeout = Number(env.SMOKE_TIMEOUT_MS) || 45_000;
  const run = randomUUID().slice(0, 8);
  console.log(`account sync smoke ${run}: ${portal}, A=${A.name}, B=${B.name}${B.agentId ? `, B's agent ${B.agentId}` : ""}`);
  const tmp = mkdtempSync(join(tmpdir(), "ec-account-sync-smoke-"));
  const providers = [];
  const sessions = [];
  const made = { bits: [], chats: [], sessions: [] };
  let web, webB, apps = [];
  const signIns = [];

  const cleanup = async () => {
    for (const s of made.sessions) await s.p.call("POST", `/v1/ide/sessions/${s.id}/delete`, { clientId: "smoke" }).catch(() => undefined);
    for (const b of made.bits) await b.p.call("DELETE", `/v1/ide/bots/${b.id}`).catch(() => undefined);
    for (const c of made.chats) await web?.("DELETE", `/portal/api/conversations/${c.id}`).catch(() => undefined);
    // Signing the apps out takes their devices off A's lists (DELETE /portal/api/app/devices/:id).
    for (const p of providers) await p.call("DELETE", "/v1/ide/app/identity").catch(() => undefined);
  };
  const shutdown = async () => {
    for (const s of signIns) await http("POST", `${portal}/auth/logout`, { headers: { authorization: `Bearer ${s}`, origin: portal } }).catch(() => undefined);
    for (const p of providers) p.child.kill("SIGTERM");
    await sleep(300);
    for (const p of providers) if (p.child.exitCode === null) p.child.kill("SIGKILL");
    rmSync(tmp, { recursive: true, force: true });
  };
  process.once("SIGINT", () => void cleanup().then(shutdown).then(() => process.exit(130)));

  try {
    // Sign-ins: A's web, A's two apps (each its own session, as real apps), B's web.
    const aWeb = await signIn(portal, A);
    const aApp1 = await signIn(portal, A);
    const aApp2 = await signIn(portal, A);
    const bWeb = await signIn(portal, B);
    signIns.push(aWeb.token, aApp1.token, aApp2.token, bWeb.token);
    report("sign in to the test accounts", true, `A ${A.email}, B ${B.email}`);
    web = portalClient(portal, aWeb.token, "web");
    webB = portalClient(portal, bWeb.token, "web");
    apps = [portalClient(portal, aApp1.token, "app"), portalClient(portal, aApp2.token, "app")];

    const p1 = await startProvider(tmp, "p1");
    const p2 = await startProvider(tmp, "p2");
    providers.push(p1, p2);
    p1.agentId = B.agentId;
    report("start two headless providers", true, `ports ${p1.port}, ${p2.port}`);

    // Each app says A is signed in; provider 1's computer has a hosting agent enrolled to B.
    for (const [p, s] of [[p1, aApp1], [p2, aApp2]]) {
      const r = await p.call("PUT", "/v1/ide/app/identity", { portalUrl: portal, token: s.token, accountId: `acct-${aWeb.userId}`, deviceId: p.deviceId, machineName: `Smoke ${p.name} ${run}`, ...(p === p1 && B.agentId ? { agentId: B.agentId } : {}) });
      expect(r.status === 200, `PUT identity on ${p.name}: HTTP ${r.status} ${JSON.stringify(r.json)}`);
    }

    // A bit, a session and a chat on each provider.
    const chatsHere = [];
    for (const [i, p] of [p1, p2].entries()) {
      const bit = await p.call("POST", "/v1/ide/bots", { name: `Smoke bit ${p.name} ${run}`, role: "Smoke test", projectRoot: p.root });
      expect(bit.status === 200 && bit.json?.bot?.id, `create bit on ${p.name}: HTTP ${bit.status} ${JSON.stringify(bit.json).slice(0, 200)}`);
      made.bits.push({ p, id: bit.json.bot.id });
      const s = await p.call("POST", "/v1/ide/sessions", { clientId: "smoke", kind: "desktop", projectRoot: p.root, title: `Smoke session ${p.name} ${run}`, published: true, mode: "ask" });
      expect(s.status === 200 && s.json?.session?.id, `create session on ${p.name}: HTTP ${s.status} ${JSON.stringify(s.json).slice(0, 200)}`);
      made.sessions.push({ p, id: s.json.session.id });
      // The project is trusted on this desktop, so its sessions are open to the account's other devices.
      const t = await p.call("POST", `/v1/ide/sessions/${s.json.session.id}/trust`, { clientId: "smoke", kind: "desktop", trusted: true });
      expect(t.status === 200, `trust the project on ${p.name}: HTTP ${t.status}`);
      sessions.push(s.json.session.id);
      const chatId = randomUUID();
      const now = Date.now();
      const c = await apps[i]("PUT", `/portal/api/conversations/${chatId}/sync`, { source: "chat", title: `Smoke chat ${p.name} ${run}`, createdAtMs: now, messages: [{ messageId: `${run}-${p.name}-1`, role: "user", content: `Smoke question from ${p.name}`, createdAtMs: now, updatedAtMs: now }] });
      expect(c.status === 200, `create chat as ${p.name}'s app: HTTP ${c.status} ${c.json?.error ?? ""}${c.json?.error === "e2e_required" ? " (chat end-to-end encryption is on for A: use a test account without it)" : ""}`);
      made.chats.push({ id: chatId });
      chatsHere.push({ id: chatId, title: `Smoke chat ${p.name} ${run}`, messages: [{}], source: "chat" });
    }
    report("create a bit, a session and a chat on each provider", true);

    // ------------------------------------------------------------------------- identical lists
    const want = { bits: made.bits.map((b) => b.id), chats: made.chats.map((c) => c.id), sessions: made.sessions.map((s) => s.id) };
    let views = [];
    const deadline = Date.now() + timeout;
    let converged = false;
    while (Date.now() < deadline) {
      views = await Promise.all([web, ...apps].map((c) => accountLists(c, lib)));
      const all = views.map((v) => ids(v.lists));
      converged = all.every((l) => ["bits", "chats", "sessions"].every((k) => want[k].every((id) => l[k].includes(id)))) && views.every((v) => same(v.lists, views[0].lists));
      if (converged) break;
      await sleep(1500);
    }
    await check("the web and both apps get the same bits, chats and sessions from the portal, every created item included", () => {
      const l = ids(views[0].lists);
      for (const k of ["bits", "chats", "sessions"]) for (const id of want[k]) expect(l[k].includes(id), `the web is missing ${k} ${id}`);
      views.forEach((v, i) => expect(same(v.lists, views[0].lists), `${i === 0 ? "web" : `app ${i}`} differs: ${JSON.stringify(ids(v.lists))} vs ${JSON.stringify(l)}`));
      return `${l.bits.length} bits, ${l.chats.length} chats, ${l.sessions.length} sessions`;
    });
    await check("one row per created item (no double listing)", () => {
      const rows = [...(views[0].raw.bots.bots ?? []), ...(views[0].raw.bots.desktopBits ?? [])].map((b) => b.id);
      const sessionRows = (views[0].raw.code.machines ?? []).flatMap((m) => (m.sessions ?? []).map((s) => s.sessionId));
      for (const id of want.bits) expect(rows.filter((x) => x === id).length === 1, `bit ${id} listed ${rows.filter((x) => x === id).length} times`);
      for (const id of want.sessions) expect(sessionRows.filter((x) => x === id).length === 1, `session ${id} listed ${sessionRows.filter((x) => x === id).length} times`);
    });
    await check("each app's own lists match the account (Settings Sync check: In sync)", async () => {
      for (const [i, p] of [p1, p2].entries()) {
        const here = await providerAppLists(p, views[i + 1].raw, lib, chatsHere);
        const r = lib.compareLists(views[i + 1].lists, here);
        expect(r.inSync, `${p.name}: ${lib.syncCheckLines(r).join("; ")}`);
      }
    });
    await check("the agent enrolled to B is not listed for A", () => {
      if (!B.agentId) return "skipped: no agent id for B (SMOKE_B_AGENT_ID)";
      expect(!(views[0].raw.code.machines ?? []).some((m) => m.agentId === B.agentId), `${B.agentId} is listed for A`);
    });

    // -------------------------------------------------------------------- web -> provider
    const dev = (p) => `app-${p.deviceId}`;
    const codeDone = async (client, id) => {
      for (let i = 0; i < 120; i++) {
        const st = (await client("GET", `/portal/api/code/commands/${id}`)).json;
        if (st?.status && st.status !== "pending") return st;
        await sleep(500);
      }
      return { status: "timeout" };
    };
    const transcriptHas = async (p, sessionId, text) => {
      for (let i = 0; i < 40; i++) {
        const snap = (await p.call("GET", `/v1/ide/sessions/${sessionId}`)).json;
        const entries = [...(snap?.session?.transcript ?? []), ...(snap?.queue ?? [])];
        if (entries.some((e) => typeof (e?.content ?? e?.text) === "string" && String(e.content ?? e.text).includes(text))) return true;
        await sleep(250);
      }
      return false;
    };
    await check("a web message reaches provider 1's session", async () => {
      const text = `Smoke round trip ${run}`;
      const sent = await web("POST", `/portal/api/code/${dev(p1)}/commands`, { action: "message", sessionId: sessions[0], text });
      expect(sent.status === 202 || sent.status === 200, `send: HTTP ${sent.status} ${JSON.stringify(sent.json)}`);
      const st = await codeDone(web, sent.json.commandId);
      expect(st.status === "done", `command ${st.status} ${JSON.stringify(st.result ?? st).slice(0, 200)}`);
      expect(await transcriptHas(p1, sessions[0], text), "the message is not in the session's transcript");
    });
    await check("a web message reaches provider 1's bit", async () => {
      const content = `Smoke bit message ${run}`;
      const bitId = made.bits[0].id;
      const sent = await web("POST", `/portal/api/bots/${dev(p1)}/${bitId}/commands`, { action: "message", args: { content } });
      expect(sent.status === 200, `send: HTTP ${sent.status} ${JSON.stringify(sent.json)}`);
      let st = {};
      for (let i = 0; i < 120 && st?.result?.status !== "done" && !["failed", "refused", "expired"].includes(st?.status); i++) {
        st = (await web("GET", `/portal/api/bots/${dev(p1)}/commands/${sent.json.commandId}`)).json ?? {};
        if (st?.result?.status !== "done") await sleep(500);
      }
      expect(st?.result?.status === "done", `command ${JSON.stringify(st).slice(0, 200)}`);
      const msgs = (await p1.call("GET", `/v1/ide/bots/${bitId}/messages`)).json?.messages ?? [];
      expect(msgs.some((m) => m.role === "user" && m.content === content), "the message is not in the bit's conversation");
    });
    await check("both providers take web messages at the same time", async () => {
      const t0 = Date.now();
      const [c1, c2] = await Promise.all([p1, p2].map((p, i) => web("POST", `/portal/api/code/${dev(p)}/commands`, { action: "message", sessionId: sessions[i], text: `Smoke concurrent ${p.name} ${run}` })));
      for (const c of [c1, c2]) expect(c.status === 202 || c.status === 200, `send: HTTP ${c.status} ${JSON.stringify(c.json)}`);
      const [r1, r2] = await Promise.all([codeDone(web, c1.json.commandId), codeDone(web, c2.json.commandId)]);
      expect(r1.status === "done" && r2.status === "done", `results ${r1.status} / ${r2.status}`);
      const [h1, h2] = await Promise.all([transcriptHas(p1, sessions[0], `Smoke concurrent p1 ${run}`), transcriptHas(p2, sessions[1], `Smoke concurrent p2 ${run}`)]);
      expect(h1 && h2, `transcripts: p1 ${h1}, p2 ${h2}`);
      return `both done in ${((Date.now() - t0) / 1000).toFixed(1)} s`;
    });

    // ---------------------------------------------------------------------------- isolation
    await check("B sees none of A's items", async () => {
      const b = ids((await accountLists(webB, lib)).lists);
      for (const k of ["bits", "chats", "sessions"]) for (const id of want[k]) expect(!b[k].includes(id), `B lists ${k} ${id}`);
    });
    await check("B can't drive A's apps", async () => {
      const r = await webB("POST", `/portal/api/code/${dev(p1)}/commands`, { action: "message", sessionId: sessions[0], text: "from B" });
      expect(r.status === 403 || r.status === 404, `HTTP ${r.status}`);
      const r2 = await webB("POST", `/portal/api/bots/${dev(p1)}/${made.bits[0].id}/commands`, { action: "message", args: { content: "from B" } });
      expect(r2.status === 403 || r2.status === 404, `bit: HTTP ${r2.status}`);
    });
  } catch (e) {
    report("setup", false, String(e?.message ?? e).slice(0, 400));
  } finally {
    await cleanup();
    if (web && (made.bits.length || made.chats.length || made.sessions.length)) {
      await sleep(3000);
      await check("cleanup: none of the created items is listed any more", async () => {
        const l = ids((await accountLists(web, lib)).lists);
        const left = [...made.bits.map((b) => b.id).filter((id) => l.bits.includes(id)), ...made.chats.map((c) => c.id).filter((id) => l.chats.includes(id)), ...made.sessions.map((s) => s.id).filter((id) => l.sessions.includes(id))];
        expect(left.length === 0, `still listed: ${left.join(", ")}`);
      });
    }
    await shutdown();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed ? "FAIL" : "PASS"}: ${results.length - failed}/${results.length} checks passed`);
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
