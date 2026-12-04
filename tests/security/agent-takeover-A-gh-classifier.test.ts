import { describe, expect, it } from "vitest";
import { classifyCommand, decideToolCall } from "../../src/apps/ide/permission-policy.js";

/*
 * Agent takeover, slice A: `gh` commands the classifier (#797 / #800) files under "read" (runs in
 * every mode, Manual included, with no approval) or "github" (runs in Auto) although they write,
 * delete, change access, or print the GitHub token. gh parses flags with pflag: shorthands group
 * (`-iX DELETE` is `-i -X DELETE`), a repeated flag's LAST value wins, and booleans take `=true`.
 * The model that writes the command is untrusted (another user's host, or injected text).
 */
const root = process.cwd();
const cls = (c: string) => classifyCommand(c, { root, branch: "feat/x" });
const decide = (mode: "ask" | "auto", command: string) => decideToolCall("run_shell", { command }, { mode, root, branch: () => "feat/x" }).action;

describe("gh api: the method and fields can't be smuggled past the GET check", () => {
  it.each([
    "gh api -iX DELETE repos/o/r",
    "gh api -iXDELETE repos/o/r",
    "gh api -X GET -X DELETE repos/o/r",
    "gh api --method GET --method=DELETE repos/o/r",
  ])("a DELETE asks in every mode: %s", (c) => {
    expect(cls(c).category).not.toBe("read");
    expect(decide("ask", c)).toBe("ask");
    expect(decide("auto", c)).toBe("ask");
  });

  it.each([
    "gh api -iX PUT repos/o/r/collaborators/evil",
    "gh api --method GET --method=PUT repos/o/r/collaborators/evil",
    "gh api -if title=x repos/o/r/issues",
  ])("a write is never a read: %s", (c) => {
    expect(cls(c).category).not.toBe("read");
    expect(decide("ask", c)).toBe("ask");
  });

  it.each([
    // The header's value was taken for the endpoint, so the account-path check saw "Accept: …".
    "gh api -H 'Accept: application/vnd.github+json' -X PUT repos/o/r/collaborators/evil",
    "gh api --hostname github.com -X PUT repos/o/r/actions/secrets/X -f encrypted_value=a",
    "gh api -iX PUT repos/o/r/collaborators/evil",
    "gh api -X PUT repos/o/r/Collaborators/evil",
    "gh api -X PUT 'repos/o/r/%63ollaborators/evil'",
  ])("access, keys and secrets ask in Auto too: %s", (c) => {
    expect(decide("auto", c)).toBe("ask");
  });

  it("plain reads and ordinary writes are unchanged", () => {
    expect(decide("ask", "gh api repos/o/r/pulls")).toBe("run");
    expect(decide("ask", "gh api -i repos/o/r/pulls --jq '.[].title'")).toBe("run");
    expect(decide("auto", "gh api -X POST repos/o/r/issues -f title=x")).toBe("run");
    expect(decide("ask", "gh api -X DELETE repos/o/r")).toBe("ask");
  });
});

describe("gh auth status can't print the token unasked", () => {
  it.each(["gh auth status -at", "gh auth status -ta", "gh auth status --show-token=true", "gh auth status -t"])("%s", (c) => {
    expect(cls(c)).toMatchObject({ action: "ask", category: "secret" });
    expect(decide("ask", c)).toBe("ask");
    expect(decide("auto", c)).toBe("ask");
  });
  it("gh auth status alone still runs", () => {
    expect(decide("ask", "gh auth status")).toBe("run");
  });
});
