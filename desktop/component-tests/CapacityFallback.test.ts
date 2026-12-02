import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/svelte";

vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn().mockResolvedValue(undefined) }));
const api = vi.hoisted(() => ({
  DESKTOP_CLIENT: { clientId: "desk-me", kind: "desktop", label: "EdgeCoder app" },
  // The network's models: the rank-1 cloud model is the fallback.
  computeOverview: vi.fn(async () => ({ models: [
    { model: "glm-5.3", agents: 1, classes: ["cloud"], cloudRank: 2 },
    { model: "deepseek-v4.1-flash", agents: 1, classes: ["cloud"], cloudRank: 1 },
    { model: "eriktonon/qwen3-coder-uncensored:latest", agents: 1, classes: ["gpu"] },
  ] })),
  getSession: vi.fn(),
  followSession: vi.fn(async () => undefined),
  sessionSend: vi.fn(async () => ({ turnId: "t2" })),
  sessionSettings: vi.fn(async () => ({})),
  sessionApprove: vi.fn(async () => ({})),
  sessionUnqueue: vi.fn(async () => ({})),
  sessionCancel: vi.fn(async () => ({})),
  sessionCompact: vi.fn(async () => ({})),
  sessionApprovePlan: vi.fn(async () => ({})),
  sessionTentacles: vi.fn(async () => ({ config: { enabled: false }, spentCSats: 0, tentacles: [] })),
  tentacleCancel: vi.fn(async () => ({})),
  tentacleMerge: vi.fn(async () => ({})),
  fsFind: vi.fn(async () => []),
  ideTurnChanges: vi.fn(async () => []),
  ideRevertTurn: vi.fn(async () => ({})),
  FsError: class extends Error {},
}));
vi.mock("../src/lib/api", () => api);

import ChatMessage from "../src/components/ChatMessage.svelte";
import LiveSessionPanel from "../src/components/LiveSessionPanel.svelte";
import { fallbackChoice, fallbackModelOf, isNoCapacity } from "../src/lib/capacity-fallback";
import { splitModelError } from "../src/lib/failures";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const RAW = "Error contacting model: Network request failed: no_capacity";
const BUSY = "Error contacting model: Every machine that runs eriktonon/qwen3-coder-uncensored:latest is busy and none could start this request in time. Nothing was charged; try again in 15 s.";
const PIN = "network/eriktonon/qwen3-coder-uncensored:latest";

describe("capacity fallback (lib)", () => {
  it("knows a no-capacity failure from others", () => {
    expect(isNoCapacity("Network request failed: no_capacity")).toBe(true);
    expect(isNoCapacity(BUSY)).toBe(true);
    expect(isNoCapacity("No machine on the network has qwen3-coder:30b right now.")).toBe(true);
    expect(isNoCapacity("Not enough cSats: balance 0")).toBe(false);
    expect(isNoCapacity("boom")).toBe(false);
  });

  it("the fallback is the rank-1 cloud model, only for a network model that isn't it", () => {
    expect(fallbackModelOf([{ model: "glm-5.3", cloudRank: 2 }, { model: "deepseek-v4.1-flash", cloudRank: 1 }, { model: "x" }])).toBe("deepseek-v4.1-flash");
    expect(fallbackChoice(PIN, "deepseek-v4.1-flash")).toBe("network/deepseek-v4.1-flash");
    expect(fallbackChoice("network/qwen3-coder:30b@gpu", "deepseek-v4.1-flash")).toBe("network/deepseek-v4.1-flash");
    for (const c of [undefined, "auto", "qwen3.5:9b", "mine/qwen3-coder:30b", "frontier/anthropic/claude-opus-5-5", "reserved/r1/m", "network/deepseek-v4.1-flash"]) {
      expect(fallbackChoice(c, "deepseek-v4.1-flash")).toBeUndefined();
    }
  });

  it("an error glued onto streamed text still splits off as the failure", () => {
    expect(splitModelError("Let me look.Error contacting model: The machine running m reported: XML syntax error on line 3: unexpected EOF")).toEqual({
      text: "Let me look.",
      error: "The machine running m reported: XML syntax error on line 3: unexpected EOF",
    });
  });
});

describe("ChatMessage: Try with <fallback>", () => {
  it("offers the default cloud model on a no-capacity failure and sends that choice", async () => {
    const onTryFallback = vi.fn();
    render(ChatMessage, { role: "assistant", content: RAW, model: PIN, onTryFallback });
    const card = screen.getByTestId("reply-failure");
    const btn = await within(card).findByRole("button", { name: "Try with deepseek-v4.1-flash" });
    await fireEvent.click(btn);
    expect(onTryFallback).toHaveBeenCalledWith("network/deepseek-v4.1-flash");
  });

  it("offers it after a host glitch that failed its retry too", async () => {
    const onTryFallback = vi.fn();
    render(ChatMessage, { role: "assistant", content: "Let me look.\n\nError contacting model: The machine running m reported: XML syntax error on line 3: unexpected EOF", model: PIN, onTryFallback });
    expect(await screen.findByRole("button", { name: "Try with deepseek-v4.1-flash" })).toBeTruthy();
  });

  it("not for Auto, a frontier model, or another kind of failure", async () => {
    render(ChatMessage, { role: "assistant", content: RAW, model: "auto", onTryFallback: vi.fn() });
    render(ChatMessage, { role: "assistant", content: RAW, model: "frontier/anthropic/claude-opus-5-5", onTryFallback: vi.fn() });
    render(ChatMessage, { role: "assistant", content: "Error contacting model: boom", model: PIN, onTryFallback: vi.fn() });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("try-fallback")).toBeNull();
  });
});

describe("LiveSessionPanel: Try with <fallback>", () => {
  beforeEach(() => {
    api.getSession.mockResolvedValue({
      session: { id: "s1", title: "Fee rounding", projectRoot: "/p/site", branch: "main", model: "eriktonon/qwen3-coder-uncensored:latest", compute: { target: "network" }, published: true, cSats: 0, transcript: [
        { id: "u1", role: "user", content: "Check the fee rounding", at: 1, by: "desktop" },
        { id: "a1", role: "assistant", content: RAW, at: 2, events: [] },
      ] },
      seq: 5, controller: null, clients: [{ clientId: "desk-me", kind: "desktop" }], running: null, pending: [], queue: [],
    });
  });

  it("sends the last message again on the fallback for that turn, without changing the session's model", async () => {
    render(LiveSessionPanel, { sessionId: "s1" });
    const btn = await screen.findByRole("button", { name: "Try with deepseek-v4.1-flash" });
    await fireEvent.click(btn);
    await waitFor(() => expect(api.sessionSend).toHaveBeenCalledWith("s1", "Check the fee rounding", { model: "network/deepseek-v4.1-flash" }));
    expect(api.sessionSettings).not.toHaveBeenCalled();
  });
});
