import { describe, expect, it } from "vitest";
import { cloudSystemPrompt } from "../../src/portal/cloud-workspaces/agent.js";
import { keptText, noRepoText } from "../../src/portal/cloud-workspaces/code-failover.js";
import { continuingText } from "../../src/portal/cloud-workspaces/logic.js";

// Owner rule: bits, chats and Code sessions are account items; no machine names in their notices.
const NAME = "MAW-MB-02";

describe("Code session cloud copy never names the machine", () => {
  it("the notice for a message a billing limit keeps: the limit and its fix, never a wait for its computer", () => {
    expect(keptText("unfunded")).toBe("Add cSats to continue in the cloud. Your message is kept.");
    expect(keptText("budget")).not.toMatch(/computer|back online/);
  });

  it("the first line of a reply that ran without the repo", () => {
    expect(noRepoText("https://edgecoder.io/")).toBe("The repo isn't in the cloud yet, so this ran without its files. [Connect GitHub](https://edgecoder.io/portal/settings#profile) to work on it here.");
    expect(noRepoText("https://edgecoder.io", false)).not.toContain(NAME);
  });

  it("the continuing notice", () => {
    expect(continuingText({ machineName: NAME, branch: "main", ahead: 2, dirty: true })).not.toContain(NAME);
  });

  it("the cloud turn's system prompt (the model would repeat it)", () => {
    const p = cloudSystemPrompt({ machineName: NAME, repo: "o/r", branch: "edgecoder/cloud/x", mode: "auto", fullAccess: false, shell: true });
    expect(p).not.toContain(NAME);
    expect(p).toContain("while its computer is away");
    const repoless = cloudSystemPrompt({ machineName: NAME, repo: "", repoMissing: "o/r", branch: "edgecoder/cloud/x", mode: "auto", fullAccess: false, shell: true });
    expect(repoless).not.toContain(NAME);
    expect(repoless).toContain("isn't in the cloud yet");
  });
});
