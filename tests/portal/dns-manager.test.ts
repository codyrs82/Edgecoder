import { describe, it, expect } from "vitest";
import { sanitizeNodeIdForDns } from "../../src/portal/dns-manager.js";

// ---------------------------------------------------------------------------
// sanitizeNodeIdForDns
// ---------------------------------------------------------------------------
describe("sanitizeNodeIdForDns", () => {
  it("lowercases", () => {
    expect(sanitizeNodeIdForDns("MyNode-01")).toBe("mynode-01");
  });

  it("replaces non-alphanumeric (except hyphen) with hyphen", () => {
    expect(sanitizeNodeIdForDns("my_node.test")).toBe("my-node-test");
  });

  it("collapses consecutive hyphens", () => {
    expect(sanitizeNodeIdForDns("my--node---01")).toBe("my-node-01");
  });

  it("strips leading/trailing hyphens", () => {
    expect(sanitizeNodeIdForDns("-my-node-")).toBe("my-node");
  });

  it("truncates to 63 chars", () => {
    const long = "a".repeat(100);
    expect(sanitizeNodeIdForDns(long).length).toBeLessThanOrEqual(63);
  });

  it("returns fallback for empty result", () => {
    expect(sanitizeNodeIdForDns("---")).toBe("node");
    expect(sanitizeNodeIdForDns("")).toBe("node");
    expect(sanitizeNodeIdForDns("___")).toBe("node");
  });

  it("handles mixed special characters", () => {
    expect(sanitizeNodeIdForDns("my@node#01!")).toBe("my-node-01");
  });

  it("handles already-valid DNS labels", () => {
    expect(sanitizeNodeIdForDns("my-node-01")).toBe("my-node-01");
  });

  it("preserves digits", () => {
    expect(sanitizeNodeIdForDns("node123")).toBe("node123");
  });

  it("handles single character", () => {
    expect(sanitizeNodeIdForDns("a")).toBe("a");
  });

  it("strips trailing hyphens after truncation", () => {
    const input = "a".repeat(62) + "-b";
    const result = sanitizeNodeIdForDns(input);
    expect(result.length).toBeLessThanOrEqual(63);
    expect(result.endsWith("-")).toBe(false);
  });
});
