import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerPortalPages } from "../../src/portal/pages/index.js";
import { CLOUD_FAILOVER_SCRIPT } from "../../src/portal/pages/settings.js";

/*
 * Settings > General > Bits > Continue in the cloud: the account's cloud failover switch
 * (GET/PUT /portal/api/cloud-failover), shown only when the server has failover on.
 */

type Reply = { ok: boolean; status: number; json: any };

class El {
  checked = false;
  disabled = true;
  textContent = "";
  hidden = new Set<string>(["hidden"]);
  classList = { remove: (c: string) => this.hidden.delete(c), add: (c: string) => this.hidden.add(c) };
  listeners: Record<string, Array<() => unknown>> = {};
  addEventListener(type: string, fn: () => unknown) { (this.listeners[type] ??= []).push(fn); }
  fire(type: string) { return Promise.all((this.listeners[type] ?? []).map((fn) => fn())); }
}

function runScript(replies: Array<Reply | Error>) {
  const group = new El();
  const box = new El();
  const status = new El();
  const calls: Array<{ path: string; options?: { method?: string; body?: string } }> = [];
  const toasts: Array<{ msg: string; error: boolean }> = [];
  const els: Record<string, El> = { cloudFailoverGroup: group, cloudFailoverToggle: box, cloudFailoverStatus: status };
  const document = { getElementById: (id: string) => els[id] ?? null };
  const call = async (path: string, options?: { method?: string; body?: string }) => {
    calls.push({ path, options });
    const r = replies.shift();
    if (!r) throw new Error("unexpected call " + path);
    if (r instanceof Error) throw r;
    return r;
  };
  const showToast = (msg: string, error = false) => void toasts.push({ msg, error });
  new Function("document", "call", "showToast", CLOUD_FAILOVER_SCRIPT)(document, call, showToast);
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const toggle = () => { box.checked = !box.checked; return box.fire("change"); };
  return { group, box, status, calls, toasts, settle, toggle };
}

const ok = (enabled: boolean, serverEnabled = true): Reply => ({ ok: true, status: 200, json: { serverEnabled, enabled, github: true, graceMinutes: 10, messageGraceMinutes: 2 } });

describe("Settings > Continue in the cloud", () => {
  it("renders one switch with a short line, hidden until the server says failover is on", async () => {
    const app = Fastify();
    registerPortalPages(app);
    const html = (await app.inject({ url: "/portal/settings" })).body;
    await app.close();
    expect(html).toContain('<div id="cloudFailoverGroup" class="hidden">');
    expect(html).toContain('<input id="cloudFailoverToggle" type="checkbox" role="switch" aria-label="Continue in the cloud"');
    expect(html).toContain("When your Mac is away, its bits and Code sessions keep working on GitHub in the cloud.");
    expect(html).toContain("/portal/api/cloud-failover");
  });

  it("shows the saved value when the server has it on", async () => {
    const t = runScript([ok(true)]);
    await t.settle();
    expect(t.calls[0].path).toBe("/portal/api/cloud-failover");
    expect(t.group.hidden.has("hidden")).toBe(false);
    expect(t.box).toMatchObject({ checked: true, disabled: false });
    expect(t.status.textContent).toBe("On");
  });

  it("stays hidden when the server has it off or the call fails", async () => {
    for (const r of [ok(true, false), { ok: false, status: 401, json: {} }, new Error("offline")]) {
      const t = runScript([r]);
      await t.settle();
      expect(t.group.hidden.has("hidden")).toBe(true);
      expect(t.box.disabled).toBe(true);
    }
  });

  it("turns it off and on; a failed save puts it back", async () => {
    const t = runScript([ok(true), ok(false), { ok: false, status: 409, json: { error: "busy", message: "Try again." } }]);
    await t.settle();
    await t.toggle();
    expect(t.calls[1]).toEqual({ path: "/portal/api/cloud-failover", options: { method: "PUT", body: JSON.stringify({ enabled: false }) } });
    expect(t.box.checked).toBe(false);
    expect(t.status.textContent).toBe("Off");
    await t.toggle();
    expect(t.box.checked).toBe(false);
    expect(t.toasts.at(-1)).toEqual({ msg: "Could not save: Try again.", error: true });
  });
});
