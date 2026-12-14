import { describe, expect, it } from "vitest";
import { cloudSystemPrompt } from "../../src/portal/cloud-workspaces/agent.js";
import { FOR_MAC_TEXT } from "../../src/portal/cloud-workspaces/code-failover.js";
import { continuingText } from "../../src/portal/cloud-workspaces/logic.js";

// Owner rule: bits, chats and Code sessions are account items; no machine names in their notices.
const NAME = "MAW-MB-02";

describe("Code session cloud copy never names the machine", () => {
  it("the notice for a message that waits for its computer", () => {
    expect(FOR_MAC_TEXT).toBe("This needs its computer; it will run once that computer is back online.");
  });

  it("the continuing notice", () => {
    expect(continuingText({ machineName: NAME, branch: "main", ahead: 2, dirty: true })).not.toContain(NAME);
  });

  it("the cloud turn's system prompt (the model would repeat it)", () => {
    const p = cloudSystemPrompt({ machineName: NAME, repo: "o/r", branch: "edgecoder/cloud/x", mode: "auto", fullAccess: false, shell: true });
    expect(p).not.toContain(NAME);
    expect(p).toContain("while its computer is away");
  });
});
