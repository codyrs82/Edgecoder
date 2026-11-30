import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/svelte";
import { get } from "svelte/store";

vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn().mockResolvedValue(undefined) }));
const api = vi.hoisted(() => ({
  DESKTOP_CLIENT: { clientId: "desk-me", kind: "desktop", label: "EdgeCoder app" },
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
import { modelUnavailable, openSettingsRequest, unavailableLine } from "../src/lib/model-unavailable";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const NO_KEY = "Error contacting model: No anthropic key for your account on this computer. Add one in Settings → Frontier models (or `edgecoder keys add anthropic`).";
const NO_HOST = "Error contacting model: No machine on the network has qwen3-coder:30b right now.";

describe("modelUnavailable", () => {
  it("names the model and why, for a missing key and a model no machine serves", () => {
    expect(unavailableLine(modelUnavailable("No anthropic key for your account on this computer. Add one…", "frontier/anthropic/claude-opus-5-5")!)).toBe(
      "Claude Opus 5.5 isn't available: no anthropic key for your account on this computer",
    );
    expect(modelUnavailable("No machine on the network has qwen3-coder:30b right now.")).toEqual({ model: "qwen3-coder:30b", why: "no machine on the network has it right now", frontier: false });
    expect(modelUnavailable("Not enough cSats: balance 0")).toBeNull();
    expect(modelUnavailable("The chosen model (none) isn't available right now.")).toBeNull();
  });
});

describe("ChatMessage: the chosen model can't run", () => {
  it("shows '<model> isn't available' with Use Auto and Add key for a frontier model", async () => {
    const onUseAuto = vi.fn();
    render(ChatMessage, { role: "assistant", content: NO_KEY, model: "frontier/anthropic/claude-opus-5-5", onUseAuto });
    const card = screen.getByTestId("model-unavailable");
    expect(card.textContent).toContain("Claude Opus 5.5 isn't available: no anthropic key for your account on this computer");
    expect(screen.queryByTestId("reply-failure")).toBeNull();
    await fireEvent.click(within(card).getByRole("button", { name: "Use Auto" }));
    expect(onUseAuto).toHaveBeenCalledTimes(1);
    // Add key opens Settings at the frontier keys (App listens).
    await fireEvent.click(within(card).getByRole("button", { name: "Add key" }));
    expect(get(openSettingsRequest)?.section).toBe("general");
  });

  it("offers Use Auto only (no Add key) when no network machine has the model", () => {
    render(ChatMessage, { role: "assistant", content: NO_HOST, onUseAuto: vi.fn() });
    const card = screen.getByTestId("model-unavailable");
    expect(card.textContent).toContain("qwen3-coder:30b isn't available: no machine on the network has it right now");
    expect(within(card).getByRole("button", { name: "Use Auto" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Add key" })).toBeNull();
  });

  it("an older failed reply (no handler) shows the line without Use Auto", () => {
    render(ChatMessage, { role: "assistant", content: NO_HOST });
    expect(within(screen.getByTestId("model-unavailable")).queryByRole("button", { name: "Use Auto" })).toBeNull();
  });
});

describe("LiveSessionPanel: Live badge and Use Auto", () => {
  let emit: (e: Record<string, unknown>) => void = () => undefined;
  beforeEach(() => {
    api.getSession.mockResolvedValue({
      session: { id: "s1", title: "Fee rounding", projectRoot: "/p/site", branch: "main", model: "qwen3-coder:30b", compute: { target: "network" }, published: true, cSats: 0, transcript: [
        { id: "u1", role: "user", content: "Check the fee rounding", at: 1, by: "desktop" },
        { id: "a1", role: "assistant", content: NO_HOST, at: 2, events: [] },
      ] },
      seq: 5, controller: null, clients: [{ clientId: "desk-me", kind: "desktop" }], running: null, pending: [], queue: [],
    });
    api.followSession.mockImplementation((async (_id: string, _since: number, onEvent: (e: Record<string, unknown>) => void) => {
      emit = onEvent;
    }) as never);
  });

  it("isn't Live while idle (only while a turn runs)", async () => {
    render(LiveSessionPanel, { sessionId: "s1" });
    await screen.findByText("Fee rounding");
    expect(screen.queryByText("Live")).toBeNull();
    emit({ seq: 6, type: "agent", turnId: "t9", event: { type: "turn", id: "t9" } });
    emit({ seq: 7, type: "agent", turnId: "t9", event: { type: "text", content: "Working" } });
    expect(await screen.findByText("Live")).toBeTruthy();
  });

  it("Use Auto switches the session to Auto and sends the last message again", async () => {
    render(LiveSessionPanel, { sessionId: "s1" });
    const card = await screen.findByTestId("model-unavailable");
    await fireEvent.click(within(card).getByRole("button", { name: "Use Auto" }));
    await waitFor(() => expect(api.sessionSend).toHaveBeenCalledWith("s1", "Check the fee rounding"));
    expect(api.sessionSettings).toHaveBeenCalledWith("s1", { model: "auto" });
    expect(api.sessionSettings.mock.invocationCallOrder[0]).toBeLessThan(api.sessionSend.mock.invocationCallOrder[0]);
  });
});
