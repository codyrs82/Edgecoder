import { describe, expect, it } from "vitest";
import { buildIdeAgentSystemPrompt } from "../../src/model/system-prompt.js";

// Small local models copy a concrete example plan word for word and, given a plan format, write
// plans instead of calling tools. Native-tool prompts carry no plan format; text-mode ones use
// placeholders.
const ctx = {
  activeModel: "qwen2.5-coder:7b",
  activeModelParamSize: 7,
  installedModels: [],
  swarmModels: [],
  ollamaHealthy: true,
  queueDepth: 0,
  connectedAgents: 0,
};
const prompt = (toolFormat: "native" | "text") => buildIdeAgentSystemPrompt(ctx, "/p", "", toolFormat);

describe("IDE agent system prompt", () => {
  it("has no example task text a model could copy", () => {
    for (const f of ["native", "text"] as const) {
      expect(prompt(f)).not.toContain("Edit the function to fix the bug");
    }
  });
  it("asks native-tool models to act, without a text plan format", () => {
    expect(prompt("native")).not.toContain("## Plan Format");
    expect(prompt("native")).toContain("Act, don't narrate");
  });
  it("keeps the plan format for text-mode tools", () => {
    expect(prompt("text")).toContain("## Plan Format");
  });
  it("asks for no narration before each tool call and a short closing summary", () => {
    for (const f of ["native", "text"] as const) {
      const p = prompt(f);
      expect(p).not.toContain("before each tool call.");
      expect(p).toContain("Don't narrate tool calls");
      expect(p).toContain("end with a short summary");
    }
  });
  it("asks to check the checkout first, work on a branch, commit progress and never git stash", () => {
    const p = prompt("native");
    expect(p).toContain("Check the checkout is current first");
    expect(p).toContain("Work on a branch, commit progress");
    expect(p).toContain("Never use git stash");
  });
});

describe("IDE agent system prompt: harness rules (docs/harness-tuning.md)", () => {
  it("is a coding agent, not the chat's conversational assistant", () => {
    const p = prompt("native");
    expect(p).toContain("You are EdgeCoder, an autonomous coding agent");
    expect(p).not.toContain("Give thorough answers");
    expect(p).toContain("--- About EdgeCoder ---");
  });
  it("asks to finish the task, verify by running, and keep text short", () => {
    for (const f of ["native", "text"] as const) {
      const p = prompt(f);
      expect(p).toContain("Finish the task");
      expect(p).toContain("Verify by running, not by assuming");
      expect(p).toContain("100 words or less");
    }
  });
  it("tells unattended runs not to ask questions; interactive ones don't get that rule", () => {
    expect(buildIdeAgentSystemPrompt(ctx, "/p", "", "native", { unattended: true })).toContain("Nobody is watching this run");
    expect(prompt("native")).not.toContain("Nobody is watching this run");
  });
  it("doesn't change with the queue or the swarm's size (the cached conversation stays usable)", () => {
    const busy = buildIdeAgentSystemPrompt({ ...ctx, queueDepth: 7, connectedAgents: 12 }, "/p", "", "native");
    expect(busy).toBe(prompt("native"));
    expect(busy).not.toContain("Queue depth");
  });
});
