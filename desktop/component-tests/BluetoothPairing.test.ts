// Allowing a nearby device for Bluetooth offline help first shows the pairing code both screens
// show (src/mesh/ble/ble-pair-code.ts), like Bluetooth pairing; allowed devices keep showing it.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  getBleOfflineSetting: vi.fn(),
  setBleOfflineSetting: vi.fn(),
  listBleNearby: vi.fn(),
}));
vi.mock("../src/lib/api", async (orig) => ({ ...(await orig<typeof import("../src/lib/api")>()), ...api }));

import Settings from "../src/pages/Settings.svelte";

const KEY = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const PHONE = { agentId: "ios-1", name: "EC-ios-1", sealKey: KEY, pairCode: "461 297", model: "qwen2.5-coder:7b", deviceType: "phone" as const, rssi: -50, allowed: false };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
  api.getBleOfflineSetting.mockResolvedValue({ enabled: true, devices: [] });
  api.setBleOfflineSetting.mockImplementation(async (s) => s);
  api.listBleNearby.mockResolvedValue({ peers: [PHONE], available: true, codes: {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Bluetooth pairing codes", () => {
  it("nearby devices show their code, and Allow asks to check it first", async () => {
    render(Settings, {});
    expect(await screen.findByText("Code 461 297")).toBeTruthy();
    const allow = screen.getAllByRole("button", { name: "Allow" });
    await fireEvent.click(allow[0]);
    const confirm = await screen.findByTestId("ble-pair-confirm");
    expect(confirm.textContent).toContain("Code: 461 297 — check the other device shows the same code");
    expect(api.setBleOfflineSetting).not.toHaveBeenCalled();

    await fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("ble-pair-confirm")).toBeNull();
    expect(api.setBleOfflineSetting).not.toHaveBeenCalled();

    await fireEvent.click(screen.getAllByRole("button", { name: "Allow" })[0]);
    await fireEvent.click(within(await screen.findByTestId("ble-pair-confirm")).getByRole("button", { name: "Allow" }));
    expect(api.setBleOfflineSetting).toHaveBeenCalledWith({ enabled: true, devices: [{ agentId: "ios-1", name: "EC-ios-1", sealKey: KEY }] });
  });

  it("allowed devices show their code in the list", async () => {
    api.getBleOfflineSetting.mockResolvedValue({ enabled: true, devices: [{ agentId: "ios-1", name: "My iPhone", sealKey: KEY }] });
    api.listBleNearby.mockResolvedValue({ peers: [{ ...PHONE, pinned: true, keyMatches: true, allowed: true }], available: true, codes: { "ios-1": "461 297" } });
    render(Settings, {});
    expect(await screen.findByText("Code 461 297")).toBeTruthy();
    expect(screen.getByText("My iPhone", { exact: false })).toBeTruthy();
    expect(screen.queryByTestId("ble-pair-confirm")).toBeNull();
  });

  it("a device from an older agent without a code is allowed directly", async () => {
    const { pairCode: _drop, ...old } = PHONE;
    api.listBleNearby.mockResolvedValue({ peers: [old], available: true });
    render(Settings, {});
    await screen.findByText(/no model|qwen2.5-coder/);
    await fireEvent.click(screen.getAllByRole("button", { name: "Allow" })[0]);
    expect(api.setBleOfflineSetting).toHaveBeenCalled();
    expect(screen.queryByTestId("ble-pair-confirm")).toBeNull();
  });
});
