import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CLIENT_ESCAPE_JS } from "../../src/portal/pages/escape.js";
import { CLIENT_SAFE_MARKDOWN_JS } from "../../src/portal/pages/safe-markdown.js";
import { CODE_COMMON_JS } from "../../src/portal/pages/code-common.js";
import { CODE_SESSION_JS } from "../../src/portal/pages/code-session.js";
import { sleekClientJs } from "../../src/portal/pages/sleek.js";
import { capacityFallbackBrowserLib } from "../../src/common/capacity-fallback.js";

/*
 * A coding reply on the web Code page reads like other coding agents: the model's notes and steps
 * fold into one "Worked for …" line (a <details>, opened on click), the answer stays full size, and
 * edits and failures stay in view. Running, the newest step is a quiet polite live line.
 */
function ctx(): vm.Context {
  const c = vm.createContext({});
  const icons = { tool: "<svg></svg>", chevron: "<svg></svg>", copy: "", check: "", down: "" };
  vm.runInContext(CLIENT_ESCAPE_JS + CLIENT_SAFE_MARKDOWN_JS + CODE_COMMON_JS + sleekClientJs(icons) + CODE_SESSION_JS, c);
  return c;
}

const notes = "Let me search for the tab:\n\nLet me read <b>a.swift</b>:";
const answer = "\n\nThe tab is in RootTabView.swift.";
const steps = [
  { tool: "search_files", detail: "Tab", status: "ok" },
  { tool: "read_file", detail: "a.swift", status: "ok" },
  { tool: "edit_file", detail: "b.swift", status: "ok" },
  { tool: "read_file", detail: "gone.swift", status: "error" },
];

describe("the web Code page: a reply's work folds into one line", () => {
  it("done: \"Worked for …\", the notes and steps inside, the answer full size, edits and failures in view", () => {
    const c = ctx();
    c.list = [
      { id: "u", role: "user", content: "where?", at: 1_000 },
      { id: "a", role: "assistant", content: notes + answer, answerAt: notes.length, at: 131_000, steps },
    ];
    const html = vm.runInContext("messageHtml(list[1], 1, list)", c) as string;
    expect(html).toContain("<span>Worked for 2m 10s · ");
    const details = /<details class="tool-line steps-d work"[^>]*>([\s\S]*?)<\/details>/.exec(html)![1];
    expect(details).toContain("Let me search for the tab:");
    expect(details).toContain("&lt;b&gt;a.swift&lt;/b&gt;");
    expect(details).toContain("search_files");
    expect(details).not.toContain("b.swift<");
    const after = html.slice(html.indexOf("</details>"));
    expect(after).toContain("edit_file");
    expect(after).toContain("gone.swift");
    expect(after).toContain('<div class="msg-body">');
    expect(after).toContain("The tab is in RootTabView.swift.");
    expect(after).not.toContain("Let me search");
    expect(html).not.toContain("work-latest");
  });

  it("an older Mac (no answerAt): the whole text stays the answer", () => {
    const c = ctx();
    c.m = { id: "a", role: "assistant", content: "Let me look:\n\nDone.", steps: [steps[0]] };
    const html = vm.runInContext("messageHtml(m, 0, [m])", c) as string;
    expect(html.slice(html.indexOf('class="msg-body"'))).toContain("Let me look:");
  });

  it("running: Working… with the counts and a polite live line for the newest note", () => {
    const c = ctx();
    c.text = notes + "\n\nLet me re-read c.swift:";
    const run = vm.runInContext("splitReply(text, " + notes.length + ", [{ tool: 'read_file', detail: 'a.swift', status: 'ok' }], true)", c) as { notes: string; answer: string; live: string };
    expect(run.answer).toBe("");
    expect(run.live).toBe("Let me re-read c.swift:");
    c.run = run;
    const html = vm.runInContext("workHtml([{ tool: 'read_file', detail: 'a.swift', status: 'ok' }], run.notes, 'k', true, 0, run.live)", c) as string;
    expect(html).toMatch(/<span>Working… · /);
    expect(html).toContain('<div class="work-latest" role="status" aria-live="polite">Let me re-read c.swift:</div>');
  });
});

describe("the web Code page: the thread scrolls like a chat", () => {
  const act = (m: Record<string, unknown>) => {
    const c = ctx();
    c.m = { first: false, keepOffset: false, atBottom: false, newRun: false, kick: 0, ...m };
    return vm.runInContext("codeScrollAction(m)", c) as string;
  };
  it("opens at the latest output; older messages loaded above keep the reader's place", () => {
    expect(act({ first: true })).toBe("bottom");
    expect(act({ keepOffset: true, atBottom: true })).toBe("keep");
  });
  it("follows a running turn's output while the reader is at the bottom, however long it gets", () => {
    expect(act({ atBottom: true, newRun: true })).toBe("bottom");
    // Later redraws of the same turn (new steps, "Updated to origin/main …", more text) keep following.
    expect(act({ atBottom: true })).toBe("bottom");
    // A turn just sent from here is followed even if the composer's growth left the view a bit above.
    expect(act({ newRun: true, kick: 4 })).toBe("bottom");
  });
  it("leaves a reader who scrolled up where they are", () => {
    expect(act({})).toBe("stay");
    expect(act({ newRun: true })).toBe("stay");
  });
});

describe("the web Code page: Try with <fallback> after a no-capacity failure", () => {
  function page(session: Record<string, unknown>, last: string, running = false) {
    const c = ctx();
    vm.runInContext(capacityFallbackBrowserLib("glm-5.3"), c);
    c.snapshot = {
      session: { model: "network/qwen3-coder:30b@gpu", mode: "ask", running, ...session },
      running: running ? { turnId: "t", text: "", steps: [] } : null,
      pending: [], queue: [],
      tail: [{ id: "u", role: "user", content: "Fix it", at: 1 }, { id: "a", role: "assistant", content: last, at: 2 }],
    };
    vm.runInContext('cs.snap = snapshot; cs.machine = { controls: "on", online: true };', c);
    return vm.runInContext("fallbackHtml()", c) as string;
  }
  const BUSY = "Error contacting model: Every machine that runs qwen3-coder:30b is busy.";

  it("a newer Mac: the button, named after the Mac's fallback", () => {
    const html = page({ turnModel: true, fallbackModel: "kimi-k3" }, BUSY);
    expect(html).toContain("data-try-fallback");
    expect(html).toContain("Try with kimi-k3");
  });

  it("an older Mac: a line saying to update it, no button", () => {
    const html = page({}, BUSY);
    expect(html).not.toContain("data-try-fallback");
    expect(html).toContain("Update the EdgeCoder app on this Mac to try glm-5.3 from here.");
  });

  it("nothing for a running turn, another failure, Auto, or a failure on the fallback itself", () => {
    expect(page({ turnModel: true }, BUSY, true)).toBe("");
    expect(page({ turnModel: true }, "Error contacting model: Not enough cSats")).toBe("");
    expect(page({ turnModel: true, model: "auto" }, BUSY)).toBe("");
    expect(page({ turnModel: true }, "Error contacting model: Every machine that runs glm-5.3 is busy.")).toBe("");
  });
});
