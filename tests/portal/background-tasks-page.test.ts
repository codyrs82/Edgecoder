import vm from "node:vm";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerPortalPages } from "../../src/portal/pages/index.js";
import { CLIENT_ESCAPE_JS } from "../../src/portal/pages/escape.js";
import { BG_TASKS_JS, bgTasksHtml } from "../../src/portal/pages/background-tasks.js";

/*
 * The web's "N running tasks" link and its sheet (pages/background-tasks.ts) on the chat and Code
 * session pages: the markup is there, every script parses, the list draws from what a server sent
 * (escaped), and a stop asks first unless it only removes a queued message.
 */
async function page(url: string) {
  const app = Fastify();
  registerPortalPages(app);
  const res = await app.inject({ url });
  await app.close();
  return res;
}
const scripts = (html: string) => [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter((m) => !/\bsrc=/.test(m[1])).map((m) => m[2]);

/** Just the elements bgTasks touches. */
function el() {
  const handlers: Record<string, Array<(e: unknown) => unknown>> = {};
  return {
    hidden: false, textContent: "", innerHTML: "", value: "running", open: false,
    handlers,
    addEventListener(type: string, fn: (e: unknown) => unknown) { (handlers[type] ??= []).push(fn); },
    showModal() { this.open = true; },
    close() { this.open = false; for (const f of handlers.close ?? []) f({}); },
  };
}

function mount(confirmAnswer: boolean, onStop?: (t: { id: string }) => void) {
  const els: Record<string, ReturnType<typeof el>> = {};
  for (const id of ["csTasksLink", "csTasksDialog", "csTasksList", "csTasksFilter", "csTasksClose"]) els[id] = el();
  const asked: string[] = [];
  const ctx = vm.createContext({
    document: { getElementById: (id: string) => els[id] },
    confirm: (q: string) => (asked.push(q), confirmAnswer),
    setInterval: () => 1, clearInterval: () => undefined, Date, Promise,
    stopped: [] as string[],
  });
  vm.runInContext(CLIENT_ESCAPE_JS + BG_TASKS_JS, ctx);
  ctx.onStopHook = (t: { id: string }) => onStop?.(t);
  const ui = vm.runInContext(`bgTasks({ prefix: "cs", onStop: function(t) { onStopHook(t); return Promise.resolve(); }, loadLog: function(t) { return Promise.resolve(t.log || []); } })`, ctx) as { set: (tasks: unknown[], now?: number) => void };
  const click = async (attr: string, id: string) => {
    for (const f of els.csTasksList.handlers.click) await f({ target: { closest: () => ({ getAttribute: (a: string) => (a === attr ? id : null), hasAttribute: (a: string) => a === attr }) } });
  };
  return { els, ui, asked, click };
}

describe("background tasks on the web", () => {
  it("the chat and Code session pages carry the link and the sheet; every script parses", async () => {
    for (const url of ["/portal/chat", "/portal/code/mac-1/11111111-1111-4111-8111-111111111111"]) {
      const html = (await page(url)).body;
      const p = url.includes("code") ? "cs" : "chat";
      for (const id of [`${p}TasksLink`, `${p}TasksDialog`, `${p}TasksList`, `${p}TasksFilter`]) expect(html, `${url} ${id}`).toContain(`id="${id}"`);
      expect(html).toContain("function bgTasks(");
      for (const s of scripts(html)) expect(() => new vm.Script(s), url).not.toThrow();
    }
    expect(bgTasksHtml("c<s")).toContain('id="csTasksLink"');
  });

  it("the link counts running tasks and hides at 0; cards are escaped; Finished shows the rest", () => {
    const { els, ui } = mount(true);
    const now = Date.now();
    ui.set([
      { id: "tc_1", kind: "shell", title: "npm test <b>x</b>", startedAt: now - 61_000, state: "running", stop: "task" },
      { id: "t1234567", kind: "agent", title: "Write tests", startedAt: now - 2_000, state: "running", stop: "task", transcript: true, cSats: 1.25 },
      { id: "tc_0", kind: "shell", title: "ls", startedAt: now - 9_000, endedAt: now - 8_000, state: "failed" },
      { id: "bad", kind: "nope", title: "x", startedAt: 1, state: "running" },
    ], now);
    expect(els.csTasksLink.hidden).toBe(false);
    expect(els.csTasksLink.textContent).toBe("2 running tasks");
    for (const f of els.csTasksLink.handlers.click) f({});
    const html = els.csTasksList.innerHTML;
    expect(html).toContain("npm test &lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
    expect(html).toMatch(/Shell · 1m 0[12]s/);
    expect(html).toMatch(/Agent · [23]s · 1\.3 cSats/);
    expect(html).toContain("View transcript");
    expect(html).not.toContain("ls</p>");
    els.csTasksFilter.value = "finished";
    for (const f of els.csTasksFilter.handlers.change) f({});
    expect(els.csTasksList.innerHTML).toContain("Failed");
    ui.set([]);
    expect(els.csTasksLink.hidden).toBe(true);
  });

  it("a stop asks first (no: nothing stops); a queued message goes at once; a helper's transcript shows its lines", async () => {
    const stopped: string[] = [];
    const now = Date.now();
    const tasks = [
      { id: "tc_1", kind: "shell", title: "sleep 30", startedAt: now, state: "running", stop: "task" },
      { id: "q1", kind: "queued", title: "then docs", startedAt: now, state: "running", stop: "task" },
      { id: "t1234567", kind: "agent", title: "Helper", startedAt: now, state: "running", stop: "task", transcript: true, log: [{ at: now, text: "edit_file <project>/a.ts" }] },
    ];
    const no = mount(false, (t) => stopped.push(t.id));
    no.ui.set(tasks, now);
    await no.click("data-bgt-stop", "tc_1");
    expect(no.asked).toEqual(["Stop this command?"]);
    expect(stopped).toEqual([]);
    await no.click("data-bgt-stop", "q1");
    expect(stopped).toEqual(["q1"]);

    const yes = mount(true, (t) => stopped.push(t.id));
    yes.ui.set(tasks, now);
    for (const f of yes.els.csTasksLink.handlers.click) f({});
    await yes.click("data-bgt-stop", "tc_1");
    expect(stopped).toEqual(["q1", "tc_1"]);
    await yes.click("data-bgt-log", "t1234567");
    expect(yes.els.csTasksList.innerHTML).toContain("edit_file &lt;project&gt;/a.ts");
  });
});
