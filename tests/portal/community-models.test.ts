import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerCommunityModelsInternalRoute, registerCommunityModelsRoutes, userIdForAccount } from "../../src/portal/routes/community-models.js";
import { mergeInferenceModels } from "../../src/portal/coordinator-fanout.js";
import { swarmModelsFromInference } from "../../src/portal/network-models.js";
import { computeOptions } from "../../src/portal/routes/compute.js";
import { COMMUNITY_ASK_JS } from "../../src/portal/pages/community-ask.js";
import { COMMUNITY_MODELS_SCRIPT } from "../../src/portal/pages/settings.js";

const COMMUNITY = "eriktonon/qwen3-coder-uncensored:latest";

function setup() {
  const flags = new Map<string, { allow: boolean; at: number }>();
  const store = {
    getCommunityModels: async (userId: string) => {
      const f = flags.get(userId);
      return { allowCommunityModels: f?.allow ?? false, updatedAtMs: f?.at ?? null };
    },
    setCommunityModels: async (userId: string, allow: boolean, atMs = 0) => void flags.set(userId, { allow, at: atMs }),
  };
  const app = Fastify();
  registerCommunityModelsRoutes(app, {
    store,
    getCurrentUser: async (req: { headers: Record<string, unknown> }) => {
      const m = /sess=(\w+)/.exec(String(req.headers.cookie ?? ""));
      return m ? { userId: m[1] } : null;
    },
  });
  registerCommunityModelsInternalRoute(app, { store });
  return { app, flags };
}

describe("GET/PUT /me/community-models", () => {
  it("is off by default and can be turned on and off, per user", async () => {
    const { app } = setup();
    const get = async (u: string) => (await app.inject({ method: "GET", url: "/me/community-models", headers: { cookie: `sess=${u}` } })).json();
    expect(await get("u1")).toEqual({ allowCommunityModels: false, updatedAtMs: null });
    const on = await app.inject({ method: "PUT", url: "/me/community-models", headers: { cookie: "sess=u1" }, payload: { allowCommunityModels: true } });
    expect(on.statusCode).toBe(200);
    expect((await get("u1")).allowCommunityModels).toBe(true);
    expect((await get("u2")).allowCommunityModels).toBe(false);
    await app.inject({ method: "PUT", url: "/me/community-models", headers: { cookie: "sess=u1" }, payload: { allowCommunityModels: false } });
    expect((await get("u1")).allowCommunityModels).toBe(false);
  });

  it("needs a signed-in user and a boolean", async () => {
    const { app } = setup();
    expect((await app.inject({ method: "GET", url: "/me/community-models" })).statusCode).toBe(401);
    const bad = await app.inject({ method: "PUT", url: "/me/community-models", headers: { cookie: "sess=u1" }, payload: { allowCommunityModels: "yes" } });
    expect(bad.statusCode).toBe(400);
  });

  it("the coordinators' internal lookup maps acct-<userId>; anything else is not allowed", async () => {
    const { app, flags } = setup();
    flags.set("u9", { allow: true, at: 1 });
    expect((await app.inject({ method: "GET", url: "/internal/community-models/acct-u9" })).json()).toEqual({ accountId: "acct-u9", allowCommunityModels: true });
    expect((await app.inject({ method: "GET", url: "/internal/community-models/acct-u8" })).json().allowCommunityModels).toBe(false);
    expect((await app.inject({ method: "GET", url: "/internal/community-models/agent-123" })).json().allowCommunityModels).toBe(false);
    expect(userIdForAccount("acct-")).toBeNull();
  });
});

describe("portal model lists carry the curated flag", () => {
  it("merge: set on every row; an older coordinator without it is judged by the name; any curated: true wins", () => {
    const merged = mergeInferenceModels([
      { models: [{ model: COMMUNITY, agents: 1, classes: ["gpu"] }, { model: "qwen3:8b", agents: 1, classes: ["cpu"] }, { model: "custom-cloud", agents: 1, classes: ["cloud"], cloudRank: 3 }] },
      { models: [{ model: "house-model", agents: 1, classes: ["cpu"], curated: true }] },
    ]);
    const by = Object.fromEntries(merged.models.map((m) => [m.model, m.curated]));
    expect(by).toEqual({ [COMMUNITY]: false, "qwen3:8b": true, "custom-cloud": true, "house-model": true });
  });

  it("/portal/api/models swarm rows (the iPhone's list) say curated", () => {
    const rows = swarmModelsFromInference([{ model: COMMUNITY, agents: 1 }, { model: "qwen3:8b", agents: 2, curated: true }]);
    expect(rows.map((r) => [r.model, r.curated])).toEqual([[COMMUNITY, false], ["qwen3:8b", true]]);
  });

  it("compute options mark community network rows; your own machines are not tagged", () => {
    const opts = computeOptions([{ model: COMMUNITY, agents: 1, classes: ["gpu"], curated: false }, { model: "qwen3:8b", agents: 1, classes: ["gpu"], curated: true }], {}, [], Date.now());
    const net = opts.filter((o) => o.group === "network");
    expect(net.filter((o) => o.compute.model === COMMUNITY).every((o) => o.community === true)).toBe(true);
    expect(net.filter((o) => o.compute.model === "qwen3:8b").some((o) => o.community)).toBe(false);
    expect(opts.filter((o) => o.group === "mine").some((o) => o.community)).toBe(false);
  });
});

describe("web: the prompt and the settings switch", () => {
  it("both scripts parse", () => {
    expect(() => new Function("api", COMMUNITY_ASK_JS)).not.toThrow();
    expect(() => new Function(COMMUNITY_MODELS_SCRIPT)).not.toThrow();
    expect(COMMUNITY_ASK_JS).toContain("This model was added by a host and isn't reviewed by EdgeCoder.");
    expect(COMMUNITY_ASK_JS).toContain("Allow community models");
    expect(COMMUNITY_ASK_JS).toContain("Cancel");
  });

  it("askCommunityModel: no prompt when the setting is on", async () => {
    const calls: string[] = [];
    const api = async (path: string) => { calls.push(path); return { allowCommunityModels: true }; };
    const ask = new Function("api", "document", COMMUNITY_ASK_JS + "; return askCommunityModel;")(api, {}) as (m: string) => Promise<boolean>;
    expect(await ask(COMMUNITY)).toBe(true);
    expect(calls).toEqual(["/me/community-models"]);
  });

  it("askCommunityModel: off → a dialog; Allow turns the setting on, Cancel keeps it off", async () => {
    const puts: unknown[] = [];
    const api = async (path: string, options?: { method?: string; body?: string }) => {
      if (options?.method === "PUT") { puts.push(JSON.parse(options.body!)); return { allowCommunityModels: true }; }
      return { allowCommunityModels: false };
    };
    // A minimal DOM: one dialog with its buttons, clicked by the test.
    let dialog: any;
    const makeEl = () => {
      const listeners: Record<string, Array<(e: any) => unknown>> = {};
      const el: any = {
        hidden: false, textContent: "", disabled: false, className: "", innerHTML: "",
        setAttribute() {}, focus() {}, close() {}, remove() {}, showModal() {},
        addEventListener: (t: string, fn: (e: any) => unknown) => (listeners[t] ??= []).push(fn),
        fire: (t: string) => Promise.all((listeners[t] ?? []).map((fn) => fn({ currentTarget: el, preventDefault() {} }))),
      };
      return el;
    };
    const parts: Record<string, any> = {};
    const document = {
      createElement: () => {
        dialog = makeEl();
        dialog.querySelector = (sel: string) => (parts[sel] ??= makeEl());
        return dialog;
      },
      body: { appendChild() {} },
    };
    const run = () => new Function("api", "document", COMMUNITY_ASK_JS + "; return askCommunityModel;")(api, document) as (m: string) => Promise<boolean>;

    const cancelAsk = run();
    const cancelled = cancelAsk(COMMUNITY);
    await new Promise((r) => setTimeout(r, 0));
    expect(parts["#communityAskText"].textContent).toMatch(/added by a host and isn't reviewed by EdgeCoder/);
    await parts["[data-community-cancel]"].fire("click");
    expect(await cancelled).toBe(false);
    expect(puts).toEqual([]);

    for (const k of Object.keys(parts)) delete parts[k];
    const allowAsk = run();
    const allowed = allowAsk(COMMUNITY);
    await new Promise((r) => setTimeout(r, 0));
    await parts["[data-community-allow]"].fire("click");
    expect(await allowed).toBe(true);
    expect(puts).toEqual([{ allowCommunityModels: true }]);
  });
});
