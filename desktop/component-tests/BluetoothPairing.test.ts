// Allowing a nearby device for Bluetooth offline help first runs the pairing exchange
// (src/mesh/ble/ble-pair.ts) and shows the code both screens show; a device the other side asked
// to pair shows "Allow <name>? Code ..." here. A device without the exchange is allowed without a code.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  getBleOfflineSetting: vi.fn(),
  setBleOfflineSetting: vi.fn(),
  listBleNearby: vi.fn(),
  startBlePair: vi.fn(),
  listBlePairIncoming: vi.fn(),
  confirmBlePair: vi.fn(),
}));
vi.mock("../src/lib/api", async (orig) => ({ ...(await orig<typeof import("../src/lib/api")>()), ...api }));

import Settings from "../src/pages/Settings.svelte";

const KEY = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const PHONE = { agentId: "ios-1", name: "EC-ios-1", sealKey: KEY, pair: 2, model: "qwen2.5-coder:7b", deviceType: "phone" as const, rssi: -50, allowed: false };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
  api.getBleOfflineSetting.mockResolvedValue({ enabled: true, devices: [] });
  api.setBleOfflineSetting.mockImplementation(async (s) => s);
  api.listBleNearby.mockResolvedValue({ peers: [PHONE], available: true });
  api.listBlePairIncoming.mockResolvedValue({ incoming: [] });
  api.startBlePair.mockResolvedValue({ ok: true, pairId: "p1", code: "461 297", expiresAtMs: Date.now() + 60_000 });
  api.confirmBlePair.mockResolvedValue({ enabled: true, devices: [{ agentId: "ios-1", name: "EC-ios-1", sealKey: KEY }] });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const allowButton = () => screen.getAllByRole("button", { name: "Allow" })[0];

describe("Bluetooth pairing codes", () => {
  it("Allow shows the exchanged code; Cancel drops it, Allow confirms it", async () => {
    render(Settings, {});
    await screen.findByText(/qwen2.5-coder/);
    expect(screen.queryByText(/461 297/)).toBeNull();
    await fireEvent.click(allowButton());
    const confirm = await screen.findByTestId("ble-pair-confirm");
    await within(confirm).findByText("461 297");
    expect(confirm.textContent).toContain("Code: 461 297 — check the other device shows the same code");
    expect(api.startBlePair).toHaveBeenCalledWith("ios-1");

    await fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(api.confirmBlePair).toHaveBeenCalledWith("p1", false, undefined);

    await fireEvent.click(allowButton());
    const again = await screen.findByTestId("ble-pair-confirm");
    await within(again).findByText("461 297");
    await fireEvent.click(within(again).getByRole("button", { name: "Allow" }));
    expect(api.confirmBlePair).toHaveBeenLastCalledWith("p1", true, undefined);
    expect(api.setBleOfflineSetting).not.toHaveBeenCalled();
  });

  it("a code that didn't check out allows nothing", async () => {
    api.startBlePair.mockResolvedValue({ ok: false, error: "mismatch" });
    render(Settings, {});
    await screen.findByText(/qwen2.5-coder/);
    await fireEvent.click(allowButton());
    expect((await screen.findByTestId("ble-pair-confirm")).textContent).toContain("didn't check out");
    expect(api.confirmBlePair).not.toHaveBeenCalled();
    expect(api.setBleOfflineSetting).not.toHaveBeenCalled();
  });

  it("a device without the exchange: allowed without a code, after a one-line note", async () => {
    const { pair: _drop, ...old } = PHONE;
    api.listBleNearby.mockResolvedValue({ peers: [old], available: true });
    render(Settings, {});
    await screen.findByText(/qwen2.5-coder/);
    await fireEvent.click(allowButton());
    const note = await screen.findByTestId("ble-pair-confirm");
    expect(note.textContent).toContain("Can't confirm this device's code");
    expect(api.startBlePair).not.toHaveBeenCalled();
    await fireEvent.click(within(note).getByRole("button", { name: "Allow" }));
    expect(api.setBleOfflineSetting).toHaveBeenCalledWith({ enabled: true, devices: [{ agentId: "ios-1", name: "EC-ios-1", sealKey: KEY }] });
  });

  it("another device asking to pair shows its code here to allow or cancel", async () => {
    api.listBleNearby.mockResolvedValue({ peers: [], available: true });
    api.listBlePairIncoming.mockResolvedValue({ incoming: [{ pairId: "p9", agentId: "mac-2", name: "Cody's Mac", code: "123 456", expiresAtMs: Date.now() + 60_000 }] });
    render(Settings, {});
    const row = await screen.findByTestId("ble-pair-incoming");
    expect(row.textContent).toContain("Allow Cody's Mac? Code 123 456");
    await fireEvent.click(within(row).getByRole("button", { name: "Allow" }));
    expect(api.confirmBlePair).toHaveBeenCalledWith("p9", true, undefined);
  });
});
